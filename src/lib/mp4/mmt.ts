/**
 * 4K の放送 (MMT/TLV) の HEVC と AAC を、**エンコードせずに** fragmented MP4 に詰め替える。
 *
 * MPEG-2 TS の局は ffmpeg が TS を読んで fMP4 を出すが、4K の局は TS を経由しない。
 * `@danything/arib/mmt-media` が取り出したアクセスユニットを、ここで直に `moof` + `mdat` にする。
 * 出すものは ffmpeg の fMP4 を割ったもの (`ts/fmp4.ts` の `Fmp4Splitter`) と同じ形 (init と media) で、
 * MSE にも ffmpeg の入力にも渡せる。
 *
 * - **時刻 0 は、最初に使う映像の頭出しできるコマの DTS。** それより前の音声は捨てる。字幕も同じ 0 で数える (`origin`)
 * - 断片は映像の MPU (頭出しできる所から次の頭出しできる所まで) ごとに 1 つ出す。音声は、映像の断片の終わりまでのぶんを一緒に出す
 * - 初期化セグメントは、映像の VPS・SPS・PPS と、音声の設定がそろったときに 1 回だけ出す。入れ物の名前は `hvc1` で、
 *   VPS・SPS・PPS は `hvcC` にだけ置く (Safari は `hev1` を受け取らない)。
 *   そろう前に映像の MPU が終わったら、それまでのコマを捨て、次の頭出しできるコマから始め直す (時刻 0 もそのコマにする)。
 *   アセットが変わったら (`MediaEvent` の `assets`) 作り直すのは使う側
 */

import { concatBytes } from "@danything/arib/bytes";
import type {
  AudioUnit,
  MediaAsset,
  VideoUnit,
} from "@danything/arib/mmt-media";

import {
  type AudioTrack,
  type Fmp4Segment,
  initSegment,
  mediaSegment,
  type Mp4Sample,
  type VideoTrack,
} from "./fmp4";
import {
  hvcC,
  isParameterSet,
  NAL_PPS,
  NAL_SPS,
  NAL_VPS,
  nalType,
  parseSps,
  sameBytes,
  sampleData,
} from "./hevc";

const VIDEO_TRACK = 1;
const AUDIO_TRACK = 2;

/**
 * 頭出しできるコマの VPS・SPS・PPS から、映像のトラックを作る。そろっていなければ null。
 * `parameterSets` は `hvcC` に入れたもの (サンプルから外すものを決める。`MmtFmp4.push`)
 */
function videoTrack(
  unit: VideoUnit,
): { track: VideoTrack; parameterSets: Uint8Array[] } | null {
  const all = (type: number) =>
    unit.nals.filter((nal) => nalType(nal) === type);
  const vps = all(NAL_VPS);
  const sps = all(NAL_SPS);
  const pps = all(NAL_PPS);
  if (vps.length === 0 || sps.length === 0 || pps.length === 0) return null;
  const info = parseSps(sps[0]!);
  if (info === null) return null;
  return {
    track: {
      kind: "video",
      id: VIDEO_TRACK,
      width: info.width,
      height: info.height,
      hvcC: hvcC(info, { vps, sps, pps }),
    },
    parameterSets: [...vps, ...sps, ...pps],
  };
}

interface Pending {
  /** DTS (90 kHz、放送の時刻のまま) */
  dts: number;
  sample: Mp4Sample;
  /** どの MPU から来たか (`mpuSequenceNumber`)。MPU の変わり目で区切る */
  mpu: number;
}

/**
 * アクセスユニット (`MmtMediaReader` が返す映像と音声) を受けて、fMP4 のセグメントを返す。
 * 字幕は受けない (`ttml.ts` で文字の配置にして別に送る。時刻は `origin` からの差にする)
 */
export class MmtFmp4 {
  /** 時刻 0 に当たる放送の時刻 (90 kHz)。最初の頭出しできるコマ (映像が無ければ最初の音声) を受けるまでは null。設定がそろう前に映像の MPU が終わると null に戻す */
  origin: number | null = null;
  private readonly hasVideo: boolean;
  private readonly hasAudio: boolean;
  private video: VideoTrack | null = null;
  /** `hvcC` に入れた VPS・SPS・PPS */
  private parameterSets: Uint8Array[] = [];
  /**
   * init に書いたものと違う設定が来た (`hvcC` に無いパラメータセットか、構成の違う音声。`push`)。ライブはこれを見て作り直す。
   * 音声の設定は init にだけあるので、作り直さないと、ステレオから 5.1ch に替わったあとの音声をデコードできない
   */
  parametersChanged = false;
  private audio: AudioTrack | null = null;
  private started = false;
  private sequence = 1;
  private videoSamples: Pending[] = [];
  private audioSamples: Pending[] = [];

  /**
   * @param assets `MmtMediaReader` が選んだアセット。映像も音声も無ければ何も出さない
   * @param base 出す時刻の 0 に当てる放送の時刻 (90 kHz)。省けば `origin`。4K の録画 (`.mmts`) を途中から読むとき、
   *   録画の先頭の時刻を渡して、録画の物差しの時刻で出す (`server/mmts.ts`)
   */
  constructor(
    assets: readonly MediaAsset[],
    private readonly base: number | null = null,
  ) {
    this.hasVideo = assets.some((a) => a.kind === "video");
    this.hasAudio = assets.some((a) => a.kind === "audio");
  }

  /** 出す時刻の 0 に当たる放送の時刻 (90 kHz)。`base` か、無ければ `origin` */
  get zero(): number | null {
    return this.base ?? this.origin;
  }

  push(unit: VideoUnit | AudioUnit): Fmp4Segment[] {
    const out: Fmp4Segment[] = [];
    if (unit.kind === "video") {
      if (!this.hasVideo) return out;
      const last = this.videoSamples.at(-1);
      if (last !== undefined && last.mpu !== unit.mpuSequenceNumber)
        out.push(...this.cut(unit.dts));
      if (this.video === null) {
        // 頭出しできるコマから始める。それまでのコマは前のコマが無いとデコードできない
        if (!unit.keyframe) return out;
        const made = videoTrack(unit);
        if (made === null) return out;
        this.video = made.track;
        this.parameterSets = made.parameterSets;
        this.origin = unit.dts;
      }
      /*
       * **`hvcC` に入れたパラメータセットはサンプルから外す** (`hvc1`。`hevc.hvcC`)。違うものが来たら (番組が替わって
       * 符号化の設定が変わった、など) サンプルに残し、`parametersChanged` を立てる。デコーダはサンプルの中のもので切り替えられる。
       * ライブは init から作り直す (`server/live-mmt.ts`)。録画は 1 本の fMP4 にするので、そのまま続ける (`server/mmts.ts`)
       *
       * 比べるのは種類と中身で、NAL ヘッダー (2 バイト) は比べない。放送は同じ PPS でも、ヘッダーの `nuh_temporal_id_plus1` を
       * コマの階層ごとに変えて送ってくる (MusiQ-DA さんが BS4K で確かめた)
       */
      const nals = unit.nals.filter((nal) => {
        if (!isParameterSet(nal)) return true;
        if (
          this.parameterSets.some(
            (known) =>
              nalType(known) === nalType(nal) &&
              sameBytes(known.subarray(2), nal.subarray(2)),
          )
        )
          return false;
        this.parametersChanged = true;
        return true;
      });
      this.videoSamples.push({
        dts: unit.dts,
        mpu: unit.mpuSequenceNumber,
        sample: {
          data: sampleData(nals),
          duration: unit.duration,
          offset: unit.pts - unit.dts,
          keyframe: unit.keyframe,
        },
      });
    } else {
      if (!this.hasAudio) return out;
      this.audio ??= {
        kind: "audio",
        id: AUDIO_TRACK,
        sampleRate: unit.config.sampleRate,
        channels: unit.config.channels,
        audioSpecificConfig: unit.config.audioSpecificConfig,
      };
      if (
        !sameBytes(
          this.audio.audioSpecificConfig,
          unit.config.audioSpecificConfig,
        )
      )
        this.parametersChanged = true;
      // 映像が無ければ、最初の音声の DTS が 0
      if (!this.hasVideo) this.origin ??= unit.dts;
      if (this.origin === null || unit.dts < this.origin) return out;
      const last = this.audioSamples.at(-1);
      if (
        !this.hasVideo &&
        last !== undefined &&
        last.mpu !== unit.mpuSequenceNumber
      )
        out.push(...this.cut(unit.dts));
      this.audioSamples.push({
        dts: unit.dts,
        mpu: unit.mpuSequenceNumber,
        sample: {
          data: unit.frame,
          duration: unit.duration,
          offset: 0,
          keyframe: true,
        },
      });
    }
    return out;
  }

  /** 溜めているぶんを全部出す (終わるとき) */
  flush(): Fmp4Segment[] {
    return this.cut(Infinity);
  }

  /** `until` (90 kHz) より前の DTS のコマを、1 つのメディアセグメントにする */
  private cut(until: number): Fmp4Segment[] {
    const out: Fmp4Segment[] = [];
    const ready =
      (!this.hasVideo || this.video !== null) &&
      (!this.hasAudio || this.audio !== null);
    if (this.origin === null) return out;
    if (!ready) {
      // 設定がそろう前のコマは溜め続けずに捨て、次の頭出しできるコマから始め直す (時刻 0 もそのコマにする)
      this.videoSamples = [];
      this.audioSamples = [];
      this.video = null;
      this.parameterSets = [];
      this.origin = null;
      return out;
    }
    if (!this.started) {
      this.started = true;
      const tracks = [this.video, this.audio].filter((t) => t !== null);
      out.push({ kind: "init", data: initSegment(tracks) });
    }
    const parts: Uint8Array[] = [];
    const take = (list: Pending[], trackId: number): Pending[] => {
      const index = list.findIndex((p) => p.dts >= until);
      const taken = index < 0 ? list : list.slice(0, index);
      if (taken.length > 0)
        parts.push(
          mediaSegment(
            this.sequence++,
            trackId,
            taken[0]!.dts - this.zero!,
            // 捨てられたコマがあれば、手前のコマを次の DTS まで伸ばす (trun は長さを足して並べるので、詰めると後ろが早い時刻になる)
            taken.map(({ dts, sample }, i) => {
              const next = taken[i + 1];
              return next !== undefined && next.dts > dts
                ? { ...sample, duration: next.dts - dts }
                : sample;
            }),
          ),
        );
      return index < 0 ? [] : list.slice(index);
    };
    this.videoSamples = take(this.videoSamples, VIDEO_TRACK);
    this.audioSamples = take(this.audioSamples, AUDIO_TRACK);
    if (parts.length > 0)
      out.push({
        kind: "media",
        data: concatBytes(parts),
      });
    return out;
  }
}

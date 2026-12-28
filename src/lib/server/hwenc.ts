import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  CODEC_LABEL,
  HW_CODECS,
  HW_KIND_LABEL,
  HW_KINDS,
  type HwCodec,
  type HwKind,
} from "../hw";
import { escapeRegExp } from "../redact";
import { config } from "./config";
import { run } from "./stream";

/**
 * **GPU でエンコードできるか、起動時に ffmpeg に確かめさせる。**
 *
 * `ffmpeg -encoders` に載っているかでは「動くか」は分からないので、`HW_DEVICES`
 * (既定 `/dev/dri/renderD*`) に当たるデバイスを全部探し、**デバイスごとに** VA-API で
 * 3 つのコーデックを `nullsrc` の短い素材 (`PROBE_SOURCE`) で実際にエンコードして確かめる。結果は
 * 設定の「エンコード」に出る。どれを使うかは、測った結果と設定 `hwChoice` (録画)・`liveHwChoice` (ライブ) で決める
 * (`encode-choice.ts`)。**Linux では Intel も VA-API だけで、QSV は使わない。** QSV は VA-API の上に
 * かぶさる層で速さは同じ。QSV にしか無い先読みなどは使っておらず、Tiger Lake より前の世代では
 * QSV のランタイムが動かない (docs/encode.md「QSV を使わない理由」)。
 *
 * **Rockchip (RK3588 / RK3588S) は別のデバイス** (`/dev/mpp_service`。`config.rkmppDevice`)。あれば
 * そのデバイスで h264_rkmpp / hevc_rkmpp を同じく試しにエンコードする (RK3588 は AV1 をエンコードできないので H.264 と H.265 だけ)。
 * 画質の決め方は `hwBitrate`。
 *
 * **NVIDIA の GPU も別のデバイス** (`/dev/nvidia0`・`/dev/nvidia1` …。`config.nvidiaDir`)。あれば
 * 1 枚ごとに h264_nvenc / hevc_nvenc / av1_nvenc を同じく試しにエンコードする (AV1 は RTX 40 以降だけで、通るかは試しのエンコードで決まる)。
 * ffmpeg は GPU を番号 (`-gpu N`) で受けるので、番号はデバイスファイルの並びから決める (`findNvidia`)。
 * 消費者向けの GPU は同時に開けるエンコードの数に上限がある (`nvencBusy`)。
 *
 * **Windows は OS が別なので、探し方も方式も別** (`probeWindows`)。VA-API も `/dev` のデバイスファイルも無く、
 * GPU の作り手ごとのエンコーダを番号 (`-gpu`・Direct3D 11 のアダプタ) で試す。NVIDIA は NVENC (Linux と同じ引数)、
 * Intel は QSV (libvpl)、AMD は AMF。**Linux の Intel で QSV を使わない理由は、Windows には当てはまらない**
 * (Windows の Intel の GPU で使えるエンコーダは QSV だけ。docs/encode.md「Windows でエンコードする」)。
 *
 * **Mac は VideoToolbox だけ** (`probeMac`)。ハードウェアのエンコーダ (Apple Silicon のメディアエンジン、Intel の Mac は Intel の GPU か T2) は 1 つの方式 (`videotoolbox`) で、
 * 番号もデバイスファイルも無い。H.264 と H.265 を試しにエンコードする (VideoToolbox に AV1 のエンコーダは無い。
 * docs/encode.md「Mac でエンコードする」)。
 *
 * **Android は MediaCodec だけ** (`probeAndroid`)。Mac と同じく 1 つの方式 (`mediacodec`) で、アプリが
 * `MediaCodecList` で集めたハードウェアのエンコーダの名前 (`config.mediacodecEncoders`) があるコーデックだけを、
 * その名前を指定して試しにエンコードする (docs/encode.md「Android でエンコードする」)。
 *
 * **V4L2 M2M (Raspberry Pi 4 などの SBC) も 1 つの方式で 1 行** (`v4l2m2m`)。`/dev/video*` が 1 つでもあれば H.264 と H.265 を試しにエンコードする。
 * FFmpeg の h264_v4l2m2m・hevc_v4l2m2m は、`/dev` の `video*` を自分で順に開いて、そのコーデックをエンコードできる最初のデバイスを使う
 * (デバイスを指定する引数が無い)。通ったものが無ければ行を作らない (カメラなど、エンコーダでない `/dev/video*` しか無い機械のため。
 * docs/encode.md「V4L2 M2M でエンコードする」)。
 *
 * **録画の H.265 (`hevc`) は GPU でだけエンコードする。** 試しのエンコードは AV1・H.264 と同じく方式ごとにする。
 * 録画はソフトウェアのエンコーダを使わない。ライブは、GPU に載るか、ソフトウェアの x265 で流せると測ったときだけ H.265 を出す (`live.liveHevc`)。
 * 追っかけ・その場の変換は段 0 で H.265 を出さない (回線に合わせて段を下げるときは、GPU かソフトウェアで出せれば出す。`live.rungCodec`)。
 *
 * **ライブ・追っかけ・その場の変換は、録画と別の設定で GPU に載る** (`liveHw`。設定 `liveHwChoice`)。
 * 録画とライブで使う GPU を分けられ、エンコーダをソフトウェアにすれば CPU に戻る。
 * 全体の話は docs/encode.md「GPU でエンコードする」
 */

/** 1 つのデバイス (GPU) で何がエンコードできるか */
export interface HwDevice {
  /** `/dev/dri/renderD128` や `/dev/mpp_service` のようなデバイス */
  path: string;
  /** 画面に出す名前。`renderD128 (Intel)` のように、デバイスの名前と作り手 */
  label: string;
  /** VA-API でエンコードできたコーデック */
  vaapi: HwCodec[];
  /** Rockchip MPP でエンコードできたコーデック (`/dev/mpp_service` のときだけ。H.264 と H.265 だけ試す) */
  rkmpp: HwCodec[];
  /** NVENC でエンコードできたコーデック (`/dev/nvidia0` などのときだけ。Windows では `nvidia0`) */
  nvenc: HwCodec[];
  /** QSV でエンコードできたコーデック (Windows の `qsv0` などのときだけ) */
  qsv: HwCodec[];
  /** AMF でエンコードできたコーデック (Windows の `amf0` などのときだけ) */
  amf: HwCodec[];
  /** VideoToolbox でエンコードできたコーデック (Mac の `videotoolbox` のときだけ。H.264 と H.265 だけ試す) */
  videotoolbox: HwCodec[];
  /** MediaCodec でエンコードできたコーデック (Android の `mediacodec` のときだけ) */
  mediacodec: HwCodec[];
  /** V4L2 M2M でエンコードできたコーデック (Linux の `v4l2m2m` のときだけ。H.264 と H.265 だけ試す) */
  v4l2m2m: HwCodec[];
  /**
   * MediaCodec のエンコーダの名前 (`c2.qti.avc.encoder` など)。試しのエンコードが通ったコーデックだけ。
   * Android の `mediacodec` のときだけある (`probeAndroid`)
   */
  mediacodecNames?: Partial<Record<HwCodec, string>>;
  /**
   * GPU の番号。NVENC は ffmpeg の `-gpu` (Linux は `findNvidia` の並び、Windows は番号を順に試したもの)、
   * QSV・AMF は Direct3D 11 のアダプタの番号 (Windows。`probeWindows`)。それぞれのデバイスにだけある
   */
  gpu?: number;
  /**
   * VA-API の AV1 が **ICQ で通らず CQP でだけエンコードできた**とき `["av1"]`。
   * i965・Mesa は ICQ を持たない (`hwArgs`)。H.264・H.265 はいつも CQP なので入らない
   */
  cqp: HwCodec[];
  /** VA-API で `-b_depth 2` が落ち、`-b_depth 1` でだけエンコードできたコーデック (`probeLinux`)。H.264・H.265 が入る */
  bDepth1: HwCodec[];
  /**
   * VA-API で **低電力のエンコーダ (`-low_power 1`) でエンコードできた**コーデック (`probeLinux`)。
   * Intel の Gen12 (N100 など) は低電力 (VDEnc) とシェーダ (PAK + VME) の両方を持ち、FFmpeg は指定が無いとシェーダを選ぶ (`hwArgs`)
   */
  lowPower: HwCodec[];
  /**
   * 低電力ではデコードから GPU に通せず、**指定なしでなら通せた**コーデック (`probeFull`)。録画と CPU でデコードするライブは
   * 低電力のまま、デコードから GPU のライブだけ指定なしでエンコードする (`liveHw`)
   */
  fullPlain: HwCodec[];
  /**
   * AMF の高画質の指定 (`-usage high_quality -quality high_quality`) が通らず、**古い世代向けの指定
   * (`-usage transcoding -quality quality`) でだけエンコードできた**コーデック (`probeWindows`)。
   * VCN 1.0 (Raven Ridge) のような古い世代と古いドライバ向け (`hwArgs`)
   */
  amfTranscoding: HwCodec[];
  /**
   * QSV で、**フレームを GPU のメモリへ移す形 (`hwupload`) が落ち、CPU のメモリのまま渡す形でだけエンコードできた**コーデック
   * (`probeWindows`)。Kaby Lake (HD Graphics 620) と古いドライバでは、Direct3D 11 の入れ物を作れずに `hwupload` が落ちる
   * (`Could not create the texture (80070057)`。#2342)。そのときはランタイムが自分で GPU へ移す (`hwArgs`)
   */
  qsvSystem: HwCodec[];
  /**
   * VA-API・QSV のうち、**放送の MPEG-2 を GPU でデコードして、GPU でインタレ解除してエンコードできる**と
   * 確かめられたコーデック (`probeFull`)。ライブはこれなら CPU へフレームを移さない (`liveHwArgs`)。
   * 1 つのデバイスは VA-API (Linux) か QSV (Windows) のどちらかなので、どちらの方式のものかはデバイスで決まる
   */
  full: HwCodec[];
}

export interface HwEncode {
  /** 一度でも確かめ終わったか。false のうちは画面が `probe()` を待つ (settings/recording/+page.server.ts) */
  probed: boolean;
  /** 見つかったデバイス、Linux では `HW_DEVICES` に当たった順 (そのあとに NVIDIA の GPU、Rockchip MPP、V4L2 M2M は最後)。Windows・Mac・Android は `probeWindows`・`probeMac`・`probeAndroid` が並べた順。空なら GPU が見えていない */
  devices: HwDevice[];
  /** 画面に出す一言。何が使えて、使えないなら何が理由か */
  message: string;
}

/** エンコードする 1 回ぶんの方式。どのデバイスを、どちらの方式で */
export interface HwWay {
  device: string;
  kind: HwKind;
  /** VA-API の AV1 を ICQ ではなく CQP で指定する (`HwDevice.cqp`)。試しのエンコードの結果から `hwChain` が付ける */
  cqp?: true;
  /** VA-API に `-b_depth 1` を渡す (`HwDevice.bDepth1`)。試しのエンコードの結果から `hwChain` が付ける */
  bDepth1?: true;
  /** VA-API に `-low_power 1` を渡す (`HwDevice.lowPower`)。試しのエンコードの結果から `hwChain` が付ける */
  lowPower?: true;
  /** AMF を古い世代向けの指定でエンコードする (`HwDevice.amfTranscoding`)。試しのエンコードの結果から `hwChain` が付ける */
  amfTranscoding?: true;
  /** QSV に CPU のメモリのままフレームを渡す (`HwDevice.qsvSystem`)。試しのエンコードの結果から `hwChain` が付ける */
  qsvSystem?: true;
  /** GPU の番号 (`HwDevice.gpu`)。NVENC・QSV・AMF のときだけ */
  gpu?: number;
  /** MediaCodec のエンコーダの名前 (`HwDevice.mediacodecNames`)。MediaCodec のときだけ */
  codecName?: string;
}

let state: HwEncode = { probed: false, devices: [], message: "" };
let running: Promise<HwEncode> | null = null;

/** いまの見立て。`probe()` が終わるまでは `probed: false` */
export function hwEncode(): HwEncode {
  return state;
}

/**
 * **このコーデックを GPU でエンコードするときに試す方式、順に。** 使える (試しのエンコードが通った)
 * もの。`devices` は使ってよいデバイスに絞って渡す (`encode-choice.ts`)。空ならソフトウェアだけ。
 *
 * **デバイスは `turn` で回す。** GPU が 2 枚あって両方が同じコーデックをエンコードできるなら、
 * 1 本エンコードするごとに先頭を入れ替えて、2 本並べてエンコードするとき片方に寄らないようにする。
 * 同じデバイスの中では `HW_KINDS` の順
 */
export function hwChain(
  codec: HwCodec,
  turn = 0,
  devices: readonly HwDevice[] = state.devices,
): HwWay[] {
  const perDevice = devices
    .map((device) =>
      HW_KINDS.filter((kind) => device[kind].includes(codec)).map((kind) =>
        wayOf(device, kind, codec),
      ),
    )
    .filter((ways) => ways.length > 0);
  if (perDevice.length === 0) return [];
  const start = turn % perDevice.length;
  return [...perDevice.slice(start), ...perDevice.slice(0, start)].flat();
}

/**
 * そのデバイスでの方式。AV1 の ICQ が通らなかった VA-API には CQP の印を付ける (`HwDevice.cqp`)。
 * NVENC・QSV・AMF には GPU の番号を添え、高画質の指定が通らなかった AMF には古い世代向けの印を付ける
 * (`HwDevice.amfTranscoding`)。GPU のメモリへ移せなかった QSV には CPU のメモリのまま渡す印を付ける (`HwDevice.qsvSystem`)。
 * `-b_depth 2` が落ちた VA-API には `-b_depth 1` の印を付ける (`HwDevice.bDepth1`)。MediaCodec にはエンコーダの名前を添える (`HwDevice.mediacodecNames`)
 */
function wayOf(device: HwDevice, kind: HwKind, codec: HwCodec): HwWay {
  if (kind === "mediacodec") {
    const codecName = device.mediacodecNames?.[codec];
    return codecName === undefined
      ? { device: device.path, kind }
      : { device: device.path, kind, codecName };
  }
  if (kind === "qsv" && device.qsvSystem.includes(codec))
    return { device: device.path, kind, gpu: device.gpu ?? 0, qsvSystem: true };
  if (kind === "amf" && device.amfTranscoding.includes(codec))
    return {
      device: device.path,
      kind,
      gpu: device.gpu ?? 0,
      amfTranscoding: true,
    };
  if (
    (kind === "nvenc" || kind === "qsv" || kind === "amf") &&
    device.gpu !== undefined
  )
    return { device: device.path, kind, gpu: device.gpu };
  if (kind === "vaapi" && device.lowPower.includes(codec))
    return { device: device.path, kind, lowPower: true };
  if (kind === "vaapi" && device.bDepth1.includes(codec))
    return { device: device.path, kind, bDepth1: true };
  return kind === "vaapi" && device.cqp.includes(codec)
    ? { device: device.path, kind, cqp: true }
    : { device: device.path, kind };
}

/**
 * **ffmpeg に渡す、方式ごとの引数** (hwenc と encoder.buildArgs で同じものを使う)。
 *
 * - `device` … 入力より前に置く。GPU のデバイスを開ける
 * - `filter` … 映像フィルタの最後に足す。CPU で作ったフレームを渡すので nv12 に
 *   そろえる。VA-API は GPU へ転送しないので `hwupload` まで付ける
 * - `encoder` … `-c:v` に続くもの
 *
 * **VA-API の画質は、H.264・H.265 は CQP (`-qp`)、AV1 は ICQ (`-global_quality`)。** どちらも
 * ビットレートを決めずに画質で指定する。CQP は量子化の幅を固定し (0〜51)、ICQ は x264 の crf に当たる
 * 「この画質で」の指定 (1〜51)。**値はコーデックごとに、ソフトウェアのエンコードと同じ画質になる所**
 * (`VAAPI_QP`・`AV1_ICQ`)。H.264・H.265 は **qp 24**、AV1 は **ICQ 26** で、どれも下の `VAAPI_SLOW` を足して
 * Arc A310 (iHD) の XPSNR で決めた。H.264・H.265 は同じ XPSNR で CQP のほうが小さく、AV1 は ICQ のほうが良い。
 * 測った値と測り方は docs/encode.md「GPU でエンコードする (VA-API)」
 *
 * **`-global_quality` は `:v` を付けて映像にだけ効かせる。** 付けないとどのストリームにも効き、音のエンコーダが
 * 画質での指定として受け取る。libopus は「画質での指定はできない」で開けずに失敗し、aac は VBR に切り替わる
 * (GPU を挿してエンコードし始めたら、AV1 + Opus の録画とライブが通らなかった)
 *
 * ## 録画は遅くても小さく (`VAAPI_SLOW`)
 *
 * 録画は急がないので、同じ画質で小さくなる指定を足す。**ライブには足さない** (`liveHwArgs`)。
 *
 * - `-compression_level:v 1` … ドライバの品質と速さの段 (iHD は 1〜7 で、渡さないときは 4 と同じ出力)。
 *   1 がいちばん小さい。**これも `:v` を付ける。** 付けないと音のエンコーダにも効き、
 *   libopus はこれを計算の手間 (complexity) として読み、10 から 1 に落とす
 * - `-bf 3 -b_depth 2 -b_qfactor` (H.264・H.265 だけ) … B フレームを 3 枚にして、真ん中の B を
 *   残りの B の参照にするピラミッドにし、B の qp を P の 1.3 倍 (H.265 は 1.4 倍。どちらも +1.25) にする。同じ qp では XPSNR が
 *   少し下がるので、qp を 25 から 24 に上げてある。**`-bf 7 -b_depth 3` は映像が壊れる** (A310 で XPSNR が
 *   14〜35 dB に落ちた) ので使わない。AV1 は B フレームの数や GOP の長さを変えると、大きくなるか
 *   場所によって良し悪しが割れたので既定のまま
 *
 * **`-b_depth 2` のほかは、ドライバが持たなくても落ちない指定なので、試しのエンコード (`probeOnce`) はこのまま試す。**
 * FFmpeg は `-compression_level` を、ドライバが段を持たなければ警告して無視し、段より大きければ丸める
 * (vaapi_encode.c の `vaapi_encode_init_quality`)。B フレームを持たないドライバでは `-bf` を捨てて I と P だけにする。
 * 落ちうるのは段の問い合わせ (`vaGetConfigAttributes`) そのものが失敗したときだけで、同じ問い合わせは
 * レート制御を決めるときにもするので、それが通るドライバなら通る。
 * `-b_depth 2` は B フレームを L1 の参照にできないドライバ (Radeon 610M の Mesa 25.3.6) で落ちるので、H.264・H.265 は `-b_depth 1` でも試す (`probeLinux`)。
 *
 * ## Intel の H.265 は低電力のエンコーダを使う (`-low_power 1`)
 *
 * **値を決めた Arc A310 (DG2) は、低電力のエンコーダ (VDEnc。`VAEntrypointEncSliceLP`) しか持たない。**
 * Gen12 の TGL・ADL (N100 など) は、それとシェーダのエンコーダ (PAK + VME。`VAEntrypointEncSlice`) の両方を持ち、
 * FFmpeg は `-low_power` が無いとシェーダのほうを選ぶ (vaapi_encode.c の `vaapi_encode_entrypoints_normal`)。
 * シェーダは GPU の EU を使うので遅く、N100 では動きの多い放送の H.265 が実時間の 0.74 倍だった。低電力なら 2.06 倍で、
 * qp 24 の XPSNR と大きさはどちらもほぼ同じ (#3820)。
 *
 * **H.265 は、指定なしの試しのエンコードが通ったら低電力でも試し、通れば録画もライブも全部低電力でエンコードする。**
 * 低電力では録画の CQP とライブの段を下げた VBR の両方を試す (`lowPowerWorks`)。デコードから GPU に通す
 * ライブの試し (`probeFull`) が低電力で落ちたら指定なしで試し、通ればデコードから GPU のライブだけ指定なしにする (録画は低電力のまま)。
 * デコードから GPU の試しは、低電力なら段を下げた VBR (GPU で縮める) も試す。低電力を持たないドライバ (AMD の Mesa・ICL より前の Intel) は
 * 低電力の試しが落ちて、指定なしで今までどおり動く。MTL 以降の Intel は 2 つが 1 つの入口 (中身は低電力) に
 * まとまっているので、同じく指定なしで動くはず (実機では確かめていない)。
 *
 * **H.264 には付けない。** N100 の H.264 は指定なしで実時間の 2 倍出ていて、ICL より前の Intel の低電力の H.264 は
 * B フレームを使えないことがあり、測っていない
 *
 * ## ICQ を持たないドライバの AV1 は CQP で指定する
 *
 * **i965 (Gemini Lake などの古い Intel)・Mesa (AMD) は ICQ を持たない。** ICQ で試すと落ちて
 * 「エンコードできない」に見えていた (issue #417)。AV1 は ICQ が落ちたら CQP でも試し (`probeOnce`)、
 * 通ればそちらでエンコードする (`HwWay.cqp`)。H.264・H.265 は初めから CQP なので落ちない。
 * **av1_vaapi は `-qp` を受けず、`-global_quality` で量子化の値 (0〜255) を受ける。** `-qp` はエラーにならずに無視され、
 * 既定の値で 9〜12 Mbps も出ていた (前の `-qp 120` がそれ。HuC の無い A310 の録画が 2.5GB になった)。
 * 値は **75** (`AV1_CQP`)。
 *
 * **AV1 の CQP は、同じ画質で ICQ より 5 割ほど大きい。** FFmpeg の av1_vaapi は CQP のとき CDEF を使わず
 * (vaapi_encode_av1.c が `enable_cdef` を立てるのは CQP でないときだけ)、ループフィルタの強さも渡さない
 * (ICQ ではドライバのレート制御が決める)。A310 で CQP にすると、CDEF もループフィルタも全部のコマで 0 だった。
 * 75 は ICQ 26 とほぼ同じ XPSNR になる値 (測った値は docs/encode.md)。それでも Mesa (AMD) で AV1 を
 * エンコードできるように残す。**直すには FFmpeg の側を変える必要がある** (CQP でもフィルタを使うように)。
 * CQP は場面に応じて量を変えないので、動きの多い場面で ICQ より大きく、静かな場面で小さくなる
 *
 * ## Rockchip MPP はビットレートで指定する
 *
 * 本家 FFmpeg の h264_rkmpp / hevc_rkmpp は画質での指定 (CQP・qp) を持たず、レート制御は `-rc` の
 * vbr / cbr / avbr だけ。**AVBR** (動きの少ない場面では量を下げる VBR) で、出す映像の大きさと
 * コマ数ごとに決めたビットレートを渡す (`hwBitrate`)。デバイスは開かない (MPP が自分で
 * `/dev/mpp_service` を開く)。CPU で作ったフレームを nv12 で渡す。`-g 250` は x264 の既定の
 * キーフレームの間隔 (keyint 250) に合わせたもの。渡さないと libavcodec の既定の 12 コマになる
 *
 * ## NVENC は画質で指定する
 *
 * NVENC は `-global_quality` (ICQ) を受けない (FFmpeg の nvenc.c が断る) が、**`-cq` (画質で指定する VBR) は受ける。**
 * 録画は `-rc vbr -cq <値> -b:v 0` で渡す (`NVENC_CQ`。値の決め方は docs/encode.md「NVIDIA でエンコードする」)。
 * 平均のビットレートを渡すと、必要な量が素材で 3.4 倍違うために軽い素材で大きく、重い素材で画質が落ちる。
 * **ライブは今までどおりビットレートを渡す** (`liveHwArgs` の `vbrRate`)。低遅延の設定で `-cq` を測っておらず、
 * 回線に合わせて段を下げたときは上限 (`-maxrate`) を段の値で止める必要がある。
 * GPU は番号 (`-gpu`) で選び、デバイスは開かない。CPU で作ったフレームを nv12 で渡す。`-g 250` は x264 の既定の
 * キーフレームの間隔に合わせたもの。`-preset p4` は 7 段 (p1〜p7) の真ん中。遅い段は録画の時間が延びるので、
 * p7 などへ変えるなら実機で測ってから別の変更にする。
 *
 * **cq の表は RTX 5090 だけで測った** (VMAF で判定した)。RTX 30 (Ampere) と RTX 40 (Ada) で測ったのは
 * XPSNR の頃の値で、この表には使っていない。
 * **720p と 480p は値が違う** (`NVENC_CQ` の `p720`・`p480`)。720p は 1080p の値では過剰品質なので上げ、
 * 480p 以下は 1080p の値では重い素材で目標を外れるので下げる。
 * **どちらもコマ数に関係なく同じ値にする** (60 コマの 1080p の値では大きく外れた)。
 * **60 コマの値は、測った中でいちばん厳しい素材に合わせている** (`NVENC_CQ`)
 *
 * ## Windows の Intel (QSV) は ICQ で指定する
 *
 * QSV は `-global_quality` を ICQ (画質で指定。x264 の crf に当たる 1〜51) として受ける。**`-preset veryslow`** (QSV の
 * target usage でいちばん画質が良い段。7 段のうち 1) を付け、値は H.264・H.265 が **23** (ソフトウェアの H.264 の crf 23 と同じ数)、
 * AV1 が **26** (VA-API の AV1 の ICQ と同じ数。`QSV_ICQ`)。**どれも実機では測っていない。**
 * GPU はアダプタの番号で選び (`-init_hw_device qsv=…,child_device=<番号>,child_device_type=d3d11va`)、CPU で作ったフレームを
 * `hwupload` で GPU に渡す (`format=qsv`)。`-global_quality` は `:v` を付けて映像にだけ効かせる (VA-API と同じ理由)。
 * 先読み (`look_ahead`) は H.264 だけで、Arc A310 で足しても変わらなかったので使わない
 * (docs/encode.md「QSV を使わない理由」。Linux の話で、Windows の Intel のドライバでは測っていない)
 *
 * ## Windows の AMD (AMF) はビットレートで指定する
 *
 * h264_amf・hevc_amf・av1_amf にも CQP と QVBR (画質で指定) はあるが、値と画質の対応を実機で測れていないので、
 * NVENC と同じ表のビットレートを渡す。**`-usage high_quality`** (高画質の変換向け)・**`-quality high_quality`** (画質のプリセット)・
 * **`-rc vbr_peak`** (ピークを抑えた VBR。目標は平均、上限は目標の 2 倍)。GPU の世代で落ちうる指定 (`hqvbr`・先読み) は渡さない。
 *
 * **高画質の指定が通らない世代には、古い世代向けの指定 `-usage transcoding -quality quality` を渡す** (`HwWay.amfTranscoding`)。
 * `high_quality` は usage も quality も AMF の SDK にあとから足された値で (FFmpeg の選択肢でも後ろにある)、VCN 1.0 (Ryzen 5 2500U などの
 * Raven Ridge) では GPU があるのに「GPU がありません」と出たと報告があった (同じ PC で VCEEnc は使えていた)。`transcoding` は usage の最初の値 (録画のような変換向け)、
 * `quality` は `high_quality` の無い頃からある画質寄りの段で、FFmpeg 9.0.2 の h264_amf・hevc_amf・av1_amf のどれも持つ。
 * レート制御 (`vbr_peak`) とビットレートは同じ。**画質を取るため、古い世代向けの指定は高画質の指定で試しのエンコードが
 * 落ちたときだけ使う** (`probeWindows`)
 *
 * GPU は Direct3D 11 のアダプタの番号 (`-init_hw_device d3d11va=…:<番号>`。AMF のエンコーダが、その場にあるデバイスを使う)。
 * CPU で作ったフレームは nv12 で渡す。`-g 250` は同じ。**実機では測っていない** (手元に AMD の GPU が無い)
 *
 * ## Mac (VideoToolbox) もビットレートで指定する
 *
 * VideoToolbox にも画質での指定 (`-q:v`。Apple Silicon の constant quality) はあるが、値と画質の対応を測れていないので、
 * AMF と同じく NVENC と同じ表のビットレートを渡す (`vtRate`。平均を表の値に、上限を 2 倍に)。
 * **`-prio_speed 0`** (速さより画質を取る。macOS 13 から) を付ける。H.264 は **`-profile:v high`**
 * (B フレームと CABAC を使える段。渡さないと何を選ぶかはエンコーダ任せ)。**`-bf 2`** で B フレームを使わせる
 * (同じビットレートで画質が上がる。FFmpeg は枚数を渡さず、使うかどうかだけを VideoToolbox に渡す。既定の 0 では使わない)。
 * **ハードウェアでだけエンコードする。** FFmpeg の videotoolboxenc.c は `-allow_sw` を渡さなければ
 * ハードウェアのエンコーダを求め (`RequireHardwareAcceleratedVideoEncoder`)、無ければ開けずに落ちる。
 * Apple のソフトウェアのエンコーダには切り替わらず、試しのエンコードが落ちて x264 に戻る。
 * デバイスは開かない (VideoToolbox が自分でメディアエンジンを選ぶ)。CPU で作ったフレームを nv12 で渡す。
 * `-g 250` は同じ。**画質と大きさは測っていない** (CI の Mac のランナーで試しのエンコードが通り、放送に似せた素材をエンコードできるところまで見ている)
 *
 * ## Android (MediaCodec) もビットレートで指定する
 *
 * MediaCodec にも画質での指定 (`-bitrate_mode cq`) はあるが、持つかどうかが端末で違い、値と画質の対応も測れていないので、
 * NVENC と同じ表のビットレートを **VBR** (`-bitrate_mode vbr`) で渡す。MediaCodec に上限の指定は無い (FFmpeg の mediacodecenc.c が
 * `-maxrate` を渡さない) ので、平均だけ。
 *
 * - **エンコーダは名前で指定する** (`-codec_name`。`HwWay.codecName`)。FFmpeg は名前が無ければ MIME の種類で選び、
 *   ハードウェアのエンコーダが無い端末ではソフトウェアの `c2.android.*` を開いて通ってしまう。名前はアプリが
 *   `MediaCodecInfo.isHardwareAccelerated` で選んで渡したもの (`config.mediacodecEncoders`)
 * - `-ndk_codec 1` で NDK の AMediaCodec を使う。bun から起動した ffmpeg には JVM が無い
 * - H.264 は `-profile:v high` (VideoToolbox と同じ理由。渡さないと何を選ぶかはエンコーダ任せ)。
 *   持たないエンコーダは開けずに落ち、試しのエンコードが落ちてソフトウェアに戻る
 * - B フレームは使わない (FFmpeg は `-strict experimental` を付けないと B フレームを断る。出したパケットに DTS が無いため)
 * - `-g 250` は FFmpeg が秒に直して `i-frame-interval` に渡す (30 コマなら 8 秒)
 * - デバイスは開かない。CPU で作ったフレームを nv12 で渡す (MediaCodec の `COLOR_FormatYUV420SemiPlanar`。yuv420p を受けない端末がある)。
 *   **画質と大きさは測っていない** (実機で試していない)
 *
 * ## V4L2 M2M もビットレートで指定する
 *
 * FFmpeg の v4l2m2m のエンコーダ (v4l2_m2m_enc.c) がドライバに渡すのは、ビットレート (`-b:v`)・キーフレームの間隔 (`-g`)・
 * H.264 のプロファイル・qp の上下限・コマ数だけで、画質での指定もレート制御の方式 (VBR・CBR) も上限も渡さない。
 * そこで NVENC と同じ表のビットレートを平均として渡し、方式はドライバの既定に任せる。
 *
 * - **`-b:v` は必ず渡す。** 渡さないと libavcodec の既定の 200 kbit/s がそのままドライバに渡る
 * - **フレームは yuv420p で渡す** (`format=yuv420p`)。FFmpeg はドライバが受ける形式のうち、こちらが渡す形式と同じものを選び、
 *   無ければ開けずに落ちる (`Encoder requires … pixel format`)。Raspberry Pi 4 の bcm2835-codec は yuv420p と nv12 のどちらも受ける
 *   (推定)。放送の MPEG-2 のデコードと bwdif が出すのは yuv420p なので、nv12 にするより CPU の変換が 1 つ減る
 * - H.264 は `-profile:v high` (VideoToolbox と同じ理由)。ドライバが受けなければ FFmpeg は警告するだけでエンコードは続く
 *   (v4l2_m2m_enc.c の `v4l2_set_ext_ctrl` は、コントロールを置けなくても警告を出して戻るだけ)
 * - B フレームは作らない。FFmpeg は B フレームの時刻を組めず、ドライバが B フレームを作ると開けずに落ちる (`-bf` の既定 0 のまま)
 * - `-g 250` は MPP と同じ
 * - デバイスは開かない (FFmpeg が `/dev/video*` から選ぶ)。**SPS・PPS を extradata に出さない** (`lacksExtradata`)。
 *   **実機では確かめていない**
 */
export function hwArgs(
  way: HwWay,
  codec: HwCodec,
  picture: Picture = LARGEST,
): { device: string[]; filter: string[]; encoder: string[] } {
  if (way.kind === "rkmpp") {
    return {
      device: [],
      filter: ["format=nv12"],
      encoder: [
        `${codec}_rkmpp`,
        ...rkmppRate(hwBitrate(codec, picture)),
        "-g",
        "250",
      ],
    };
  }
  if (way.kind === "nvenc") {
    return {
      device: [],
      filter: ["format=nv12"],
      encoder: [
        `${codec}_nvenc`,
        ...nvencGpu(way),
        "-preset",
        "p4",
        ...nvencQuality(codec, picture),
        "-g",
        "250",
      ],
    };
  }
  if (way.kind === "qsv") {
    return {
      device: qsvDevice(way),
      filter: way.qsvSystem === true ? QSV_SYSTEM_FILTER : QSV_FILTER,
      encoder: [
        `${codec}_qsv`,
        "-preset:v",
        "veryslow",
        "-global_quality:v",
        String(QSV_ICQ[codec]),
        "-g",
        "250",
      ],
    };
  }
  if (way.kind === "amf") {
    return {
      device: amfDevice(way),
      filter: ["format=nv12"],
      encoder: [
        `${codec}_amf`,
        ...amfPreset(way),
        ...vbrRate("vbr_peak", hwBitrate(codec, picture)),
        "-g",
        "250",
      ],
    };
  }
  if (way.kind === "videotoolbox") {
    return {
      device: [],
      filter: ["format=nv12"],
      encoder: [
        `${codec}_videotoolbox`,
        ...highProfile(codec),
        "-prio_speed",
        "0",
        "-bf",
        "2",
        ...vtRate(hwBitrate(codec, picture)),
        "-g",
        "250",
      ],
    };
  }
  if (way.kind === "mediacodec") {
    return {
      device: [],
      filter: ["format=nv12"],
      encoder: [
        `${codec}_mediacodec`,
        ...mediacodecName(way),
        ...highProfile(codec),
        "-bitrate_mode",
        "vbr",
        "-b:v",
        String(hwBitrate(codec, picture)),
        "-g",
        "250",
      ],
    };
  }
  if (way.kind === "v4l2m2m") {
    return {
      device: [],
      filter: ["format=yuv420p"],
      encoder: [
        `${codec}_v4l2m2m`,
        ...highProfile(codec),
        "-b:v",
        String(hwBitrate(codec, picture)),
        "-g",
        "250",
      ],
    };
  }
  return {
    device: [
      "-init_hw_device",
      `vaapi=va:${way.device}`,
      "-filter_hw_device",
      "va",
    ],
    filter: ["format=nv12", "hwupload"],
    encoder: [
      `${codec}_vaapi`,
      ...lowPower(way),
      ...vaapiQuality(way, codec, VAAPI_QP),
      ...VAAPI_SLOW(way)[codec],
    ],
  };
}

/** 低電力のエンコーダを使う指定 (`hwArgs` の説明)。録画とライブで同じ */
function lowPower(way: HwWay): string[] {
  return way.lowPower === true ? ["-low_power", "1"] : [];
}

/** VA-API の H.264・H.265 の録画の CQP の qp (0〜51)。決め方は `hwArgs` の説明 */
const VAAPI_QP: Record<Exclude<HwCodec, "av1">, number> = {
  h264: 24,
  hevc: 24,
};

/**
 * ライブの qp。H.265 も H.264 と同じ値 (H.265 では測っていない)。**25 のまま**。25 は B フレームを
 * 2 枚作る FFmpeg の既定で、目標の XPSNR にそろっていた値 (前の録画の値)。ライブは B フレームを作らず
 * (`liveHwArgs`)、どのコマも P の qp で出るので、それより画質が落ちることはない
 */
const LIVE_QP: Record<Exclude<HwCodec, "av1">, number> = {
  h264: 25,
  hevc: 25,
};

/**
 * 録画だけに足す、遅くても小さくなる指定 (`hwArgs` の説明)。`-compression_level` は音のエンコーダも
 * 読むので `:v` を付ける。`-bf`・`-b_depth`・`-b_qfactor` は音のエンコーダが読まない。
 *
 * `-b_qfactor` はコーデックごとに、qp 24 で目標の内でいちばん小さくなる値 (H.264 は 1.3、H.265 は 1.4。
 * 比べた値は docs/encode.md「GPU でエンコードする (VA-API)」)
 */
const VAAPI_SLOW = (way: HwWay): Record<HwCodec, readonly string[]> => ({
  h264: [
    "-compression_level:v",
    "1",
    "-bf",
    "3",
    "-b_depth",
    way.bDepth1 === true ? "1" : "2",
    "-b_qfactor",
    "1.3",
  ],
  hevc: [
    "-compression_level:v",
    "1",
    "-bf",
    "3",
    "-b_depth",
    way.bDepth1 === true ? "1" : "2",
    "-b_qfactor",
    "1.4",
  ],
  av1: ["-compression_level:v", "1"],
});

/** VA-API の AV1 の ICQ の値。AV1 は CQP より ICQ のほうがはっきり良い (`hwArgs` の説明) */
const AV1_ICQ = 26;

/**
 * ICQ を持たないドライバ (i965・Mesa) で AV1 に渡す CQP の量子化の値 (0〜255)。A310 では ICQ 26 と
 * ほぼ同じ XPSNR (b_qfactor 1.1 で測った) で、FFmpeg が CQP で CDEF とループフィルタを使わないぶん 1.5 倍大きい (`hwArgs` の説明)
 */
const AV1_CQP = 75;

/**
 * VA-API の画質の指定方法。H.264・H.265 は CQP (qp は録画とライブで別。`qp`)、AV1 は ICQ
 * (持たないドライバには CQP)
 */
function vaapiQuality(
  way: HwWay,
  codec: HwCodec,
  qp: Record<Exclude<HwCodec, "av1">, number>,
): string[] {
  if (codec !== "av1") return ["-rc_mode", "CQP", "-qp", String(qp[codec])];
  // AV1 は `-qp` を受けない (エラーにならずに無視される)。量子化の値は `-global_quality` で渡す
  return way.cqp === true
    ? ["-rc_mode", "CQP", "-global_quality:v", String(AV1_CQP)]
    : ["-rc_mode", "ICQ", "-global_quality:v", String(AV1_ICQ)];
}

/**
 * 出す映像の大きさとコマ数。Rockchip MPP・AMF・VideoToolbox・MediaCodec・V4L2 M2M のビットレート (`hwBitrate`) と、
 * NVENC の画質 (`NVENC_CQ`) を決める。VA-API・QSV は画質の値を決め打ちで渡すので見ない
 */
export interface Picture {
  /** 出す映像の高さ (画素を正方形に直したあと) */
  height: number;
  /** 60 コマで出す (`encoder.measureSmoothMotion`)。false なら 30 コマ */
  smooth: boolean;
}

/**
 * 大きさが分からないとき。**放送でいちばん重い 1080 の 60 コマ**。小さい映像に多めに渡しても
 * AVBR が静かな場面で量を下げるだけで、足りないよりよい。ライブとその場の変換もこれ
 * (映像が来る前に引数を決めるので大きさが分からない)
 */
const LARGEST: Picture = { height: 1080, smooth: true };

/**
 * **Rockchip MPP・AMF・VideoToolbox・MediaCodec・V4L2 M2M に渡すビットレート (bit/s)。** H.264 は、今の CPU の H.264 (libx264 medium crf 23) と
 * 同じくらいの画質になる値を、放送を使わずに公開のテスト映像で測って決めた。測り方と測った値は
 * docs/encode.md「画質はビットレートで決める」。**実機の h264_rkmpp・h264_nvenc では測っていない。**
 * **録画の NVENC はビットレートではなく画質 (`NVENC_CQ` の `-cq`) で指定するので、ここを読まない** (ライブは読む)。
 *
 * AV1 は `AV1_KBPS`、H.265 (hevc_rkmpp) は `HEVC_KBPS`
 */
export function hwBitrate(codec: HwCodec, picture: Picture): number {
  const table =
    codec === "av1" ? AV1_KBPS : codec === "hevc" ? HEVC_KBPS : H264_KBPS;
  // 高さが測れていない (NaN) ときはどの行にも当たらないので、いちばん上 (`LARGEST` と同じ考え)
  const row = table.find((r) => picture.height >= r.height) ?? table[0];
  return (picture.smooth ? row.smooth : row.frame) * 1000;
}

/** H.264 の高さごとの kbit/s (`hwBitrate`)。上から順に、高さがこれ以上なら使う */
const H264_KBPS = [
  { height: 1080, frame: 9000, smooth: 10500 },
  { height: 720, frame: 5500, smooth: 6500 },
  { height: 0, frame: 2500, smooth: 3000 },
] as const;

/**
 * **AV1 と H.265 の高さごとの kbit/s。いまは H.264 と同じ値で、どちらも何も測っていない。**
 * 表はいちばん重い素材で決めていて、下げる根拠が無いため (docs/encode.md「NVIDIA でエンコードする」)。
 * ファイルは H.264 とほぼ同じ大きさになり、浮くぶんは画質に回る。小さくしたいなら、実機で測ってからここを下げる。
 * **録画の NVENC はこの表を使わず、画質 (`NVENC_CQ`) で指定する** (ライブの NVENC と Rockchip MPP はこの表)
 */
const AV1_KBPS = H264_KBPS;
const HEVC_KBPS = H264_KBPS;

/**
 * h264_rkmpp / hevc_rkmpp のレート制御の引数。**上限と下限も渡す。** MPP の VBR / AVBR が実際に目指すのは
 * 上限 (`rc:bps_max`) で、渡さないと MPP の既定 (2 Mbit/s の ±25%) のまま残る。
 * 上限は目標の 17/16、下限は 1/16 (MPP のテスト用のコード `mpi_enc_utils.c` が VBR / AVBR に置く値)。
 * AVBR は動きの無い場面で上限に対する下限の割合まで量を下げる
 */
function rkmppRate(bps: number): string[] {
  return [
    "-rc",
    "avbr",
    "-b:v",
    String(bps),
    "-maxrate",
    String(Math.round((bps * 17) / 16)),
    "-minrate",
    String(Math.round(bps / 16)),
  ];
}

/**
 * NVENC と AMF のレート制御の引数。**VBR で、平均を表の値に寄せる** (MPP の VBR と違い、平均を目指す)。
 * `rc` は NVENC が `vbr`、AMF がピークを抑えた `vbr_peak`。
 * 上限 (`peak`) は既定で目標の 2 倍。動きの多い場面に量を寄せられる幅として置いたもので、測っていない。
 * 段を下げたライブでは段の値を渡す (`liveHwArgs` の `cap`)。
 * バッファは上限と同じ (FFmpeg の nvenc.c が何も渡さないときに置く値は平均の 2 倍で、それと同じ)
 */
function vbrRate(
  rc: "vbr" | "vbr_peak",
  bps: number,
  peak = bps * 2,
): string[] {
  return [
    "-rc",
    rc,
    "-b:v",
    String(bps),
    "-maxrate",
    String(peak),
    "-bufsize",
    String(peak),
  ];
}

/** NVENC で使う GPU (`HwWay.gpu`)。番号が無ければ 0 (1 枚目) */
function nvencGpu(way: HwWay): string[] {
  return ["-gpu", String(way.gpu ?? 0)];
}

/**
 * 録画の NVENC に渡す `-cq` の値 (1〜51)。決め方は `hwArgs` の説明。
 * `frame` は 30 コマ以下 (`smooth` が false)、`smooth` は 60 コマ。`p720` は 720p、`p480` は 480p 以下。
 *
 * 値は **VMAF の 4 指標 (平均・下位 1%・NEG 平均・NEG 下位 1%) が基準 (平均 −1.0・下位 1% −2.0・
 * NEG 平均 −1.0・NEG 下位 1% −2.0) を全素材で満たす最大の値** (RTX 5090 で測った。docs/encode.md)。
 *
 * **60 コマはコーデックごとに値が違う。** H.264 は `cq29` でスポーツ (`uvg-readysetgo60`) が
 * VMAF −1.99 で外れるので 28。H.265 は `cq29` で全素材 PASS (最厳 `readysetgo` で −0.07)。
 * AV1 は `cq37` で全素材 PASS (同 −0.13)。
 *
 * **720p は `cq30`/`cq30`/`cq38`。** `cq31` で `bbb60-720p` が外れるので 30 が上限。
 * AV1 は `cq39` でも通るが `tos24-720p` の CAMBI が悪化するので 38 で止める。旧値の 26/26/30 は過剰品質だった。
 * **480p 以下は `cq26`/`cq26`/`cq34`。** `cq26` で全素材 PASS (`tos24-480i` で H.264 +1.74、H.265 +1.70)。
 * `cq27` と AV1 の `cq36` は測っていない。
 */
const NVENC_CQ: Record<
  HwCodec,
  { frame: number; smooth: number; p720: number; p480: number }
> = {
  h264: { frame: 28, smooth: 28, p720: 30, p480: 26 },
  hevc: { frame: 28, smooth: 29, p720: 30, p480: 26 },
  av1: { frame: 36, smooth: 37, p720: 38, p480: 34 },
};

/** 720p 以下の大きさと見なす高さ。`hwBitrate` の表の 720 と同じ */
const NVENC_SMALL_HEIGHT = 720;

/** 480p 以下の大きさと見なす高さ。480p と 720p を分けるため (`NVENC_CQ` の `p480`・`p720`) */
const NVENC_SD_HEIGHT = 480;

/**
 * 高さが 720 以下か。**高さを読めないとき (`NaN`) と 0 以下は 1080p として扱う**
 * (放送でいちばん重い 1080 に寄せる。`hwBitrate` の `LARGEST` と同じ考え)。
 * `nvencCq` と `nvencQuality` の `-level` の判定で同じ値を使う
 */
function isSmall(picture: Picture): boolean {
  return picture.height > 0 && picture.height <= NVENC_SMALL_HEIGHT;
}

export function nvencCq(codec: HwCodec, picture: Picture): number {
  const row = NVENC_CQ[codec];
  if (isSmall(picture))
    return picture.height <= NVENC_SD_HEIGHT ? row.p480 : row.p720;
  return picture.smooth ? row.smooth : row.frame;
}

/**
 * 録画の NVENC のレート制御の引数。**画質で指定する VBR。** `-b:v 0` を添えると、平均のビットレートを目指さずに
 * `-cq` の画質で出す (`-b:v` を渡すと、その量に寄せるために画質を動かす)
 *
 * **1080p の H.265 にだけ `-level 4.1` を渡す。** Level は HEVC が扱える上限 (解像度・コマ数・ビットレート)
 * を宣言する値で、4.0 は Main Tier の 12 Mbit/s、4.1 は Main Tier の 20 Mbit/s まで。FFmpeg は `-level` を
 * 渡さないと映像から Level を選ぶので 1080p 30 コマは 4.0 になり、低い `-cq` では 12 Mbit/s で頭打ちになる
 * (`tos24-1080i` の cq10 で 9714 kbit/s・Level 4.0 と 16192 kbit/s・Level 4.1。採用値の cq28 ではどちらも 3451 kbit/s)。
 * 激しい素材で `-cq` を下げても Level 4.0 で止まらないように 4.1 にする。
 *
 * **`-level 4.1` と `-maxrate` は同時に渡せない。** 渡すと `invalid param (8): Invalid Level.` で落ちる。
 *
 * **`-maxrate` は渡さない。** 渡すと出力ストリームの Level と Tier が意図と逆に動く。`-maxrate 50M` を付けると
 * HEVC は 480p でも High Tier (`general_tier_flag=1`)・Level 4.1 になり、AV1 は 1080p/720p が Level 5.0
 * High Tier (`seq_level_idx=12`)、480p が `seq_level_idx=31` (Level 指定なし) になる。渡さなければ HEVC 1080p は
 * Main Tier・Level 4.0、AV1 1080p は Level 4.0 Main Tier のまま (RTX 5090 の出力を `trace_headers` で確認)。
 * Main Tier にしか対応していないデコーダでは High Tier の映像を再生できないので、渡さない方が安全。渡さなくても推奨 `-cq` では
 * 頭打ちは起きない (1080p 60 コマは NVENC が自動で Level 4.1 Main 20 Mbit/s を選ぶ)
 */
function nvencQuality(codec: HwCodec, picture: Picture): string[] {
  const args = [
    "-rc",
    "vbr",
    "-cq",
    String(nvencCq(codec, picture)),
    "-b:v",
    "0",
  ];
  // 1080p の H.265 だけ Level 4.1 Main Tier (20 Mbit/s) にする。
  // 高さを読めないときも 1080p として扱う (`isSmall`。`nvencCq` と同じ判定)
  if (codec === "hevc" && !isSmall(picture)) {
    args.push("-level", "4.1");
  }
  return args;
}

/** QSV の ICQ の値 (1〜51)。決め方は `hwArgs` の説明。測っていない */
const QSV_ICQ: Record<HwCodec, number> = { h264: 23, hevc: 23, av1: 26 };

/**
 * QSV に CPU のフレームを渡す映像フィルタ。`hwupload` が `-filter_hw_device` の QSV のデバイスへ転送する。
 * **`extra_hw_frames` は渡さない** (フレームを入れる領域を先に決めない。FFmpeg 7 からの QSV は、Direct3D 11 で
 * 1 フレームずつ作る)。先に 64 や 16 フレーム分を取ると、N100 では Direct3D 11 のテクスチャを作れずに
 * `Could not create the texture (80070057)` で落ち、CPU のメモリから渡す方式に切り替わっていた。渡さなければ通り、
 * 試験の映像の 1080p60 で CPU のメモリから渡す方式より 15% ほど速かった (#3364。報告者が確かめた)
 */
const QSV_FILTER = ["format=nv12", "hwupload", "format=qsv"];

/**
 * QSV に CPU のメモリのままフレームを渡す映像フィルタ (`HwWay.qsvSystem`)。GPU のメモリへ移すのはランタイムがする。
 * デバイスは同じ引数で開ける (`qsvDevice`。エンコーダは `-filter_hw_device` のデバイスを使う)
 */
const QSV_SYSTEM_FILTER = ["format=nv12"];

/**
 * QSV のデバイスを開ける引数。GPU は Direct3D 11 のアダプタの番号 (`HwWay.gpu`。無ければ 0) で選ぶ。
 * libvpl は渡したアダプタに合うランタイムだけを選ぶので、Intel でないアダプタの番号では開けずに落ちる
 */
function qsvDevice(way: HwWay): string[] {
  return [
    "-init_hw_device",
    `qsv=${QSV_NAME},child_device=${way.gpu ?? 0},child_device_type=d3d11va`,
    "-filter_hw_device",
    QSV_NAME,
  ];
}

/** ffmpeg の中で QSV のデバイスに付ける名前 (`qsvDevice`)。デコードから GPU のときは `-hwaccel_device` にも渡す */
const QSV_NAME = "qs";

/**
 * デコードから QSV のライブで、表示の縦横比を 16:9 にするフィルタ (`liveHwArgs` の「`full`」)。
 * `mpeg2_qsv` が SAR をコマに付けないので、ここで付ける
 */
const QSV_SAR = "setsar=16*h/(9*w)";

/**
 * AMF のデバイスを開ける引数。AMF のエンコーダは、開いてある Direct3D 11 のデバイスを使う
 * (ffmpeg が `-init_hw_device` で開いたデバイスを、エンコーダが対応する型から選ぶ)。アダプタの番号は `HwWay.gpu`
 */
function amfDevice(way: HwWay): string[] {
  return ["-init_hw_device", `d3d11va=d3d:${way.gpu ?? 0}`];
}

/** AMF の usage と画質の段。高画質の指定を持たない世代には古い世代向けの指定 (`hwArgs` の説明) */
function amfPreset(way: HwWay): string[] {
  return way.amfTranscoding === true
    ? ["-usage", "transcoding", "-quality", "quality"]
    : ["-usage", "high_quality", "-quality", "high_quality"];
}

/** VideoToolbox・MediaCodec・V4L2 M2M の H.264 は High にする (`hwArgs` の説明)。H.265 と AV1 はエンコーダの既定のまま */
function highProfile(codec: HwCodec): string[] {
  return codec === "h264" ? ["-profile:v", "high"] : [];
}

/**
 * **エンコーダが SPS・PPS (H.265 は VPS も) を extradata に出さない方式か。** いまは V4L2 M2M だけ。
 *
 * FFmpeg の v4l2m2m のエンコーダは、ドライバに SPS・PPS を別のバッファで出させ (`HEADER_MODE_SEPARATE`)、それをパケットとして
 * そのまま流す。extradata には入れず、入れ物の求めるグローバルヘッダ (`AV_CODEC_FLAG_GLOBAL_HEADER`) も見ない。そのため
 *
 * - **fMP4** (ライブ・その場の変換) は moov を先に書くと avcC・hvcC が空になる。mp4 の muxer は extradata が無ければ最初のパケットから
 *   avcC・hvcC を作るので、`delay_moov` で moov を最初の塊のあとに書かせる (`live.encodeArgs`・`playback`)
 * - **録画の Matroska** は CodecPrivate が空になり、NAL も長さ付きでなく開始コードのまま入る。エンコードし終えたら `-c copy` で
 *   書き直す (`encoder.ts` の `finish`)。読む側の ffmpeg がストリームから extradata を取り出し、muxer が avcC・hvcC と長さ付きの NAL に直す
 *
 * どちらも実機では確かめていない。FFmpeg の v4l2m2m がグローバルヘッダを出すようになれば要らなくなる
 */
export function lacksExtradata(way: HwWay | null | undefined): boolean {
  return way?.kind === "v4l2m2m";
}

/**
 * MediaCodec のエンコーダを名前で開く引数 (`hwArgs` の説明)。**名前が無ければ例外にする。** 名前を渡さないと FFmpeg は
 * MIME の種類で選び、ソフトウェアのエンコーダを開くことがあるため。名前は `probeAndroid` と `wayOf` が付ける
 */
function mediacodecName(way: HwWay): string[] {
  if (way.codecName === undefined)
    throw new Error("MediaCodec のエンコーダの名前がありません");
  return ["-ndk_codec", "1", "-codec_name", way.codecName];
}

/**
 * **アプリが渡した MediaCodec のエンコーダの名前を読む** (`config.mediacodecEncoders`。`h264=c2.qti.avc.encoder,hevc=…`)。
 * `HW_CODECS` に無いコーデックと、名前に使わない文字 (英数字・`.`・`_`・`-` のほか) を含むものは捨てる。同じコーデックが 2 つあれば先のもの
 * (アプリは `MediaCodecList` の並び、つまり端末が勧める順で先のものを書く)
 */
export function parseMediacodecEncoders(
  value: string,
): Partial<Record<HwCodec, string>> {
  const out: Partial<Record<HwCodec, string>> = {};
  for (const item of value.split(",")) {
    const at = item.indexOf("=");
    if (at < 0) continue;
    const codec = item.slice(0, at).trim();
    const name = item.slice(at + 1).trim();
    if (!/^[A-Za-z0-9._-]+$/.test(name)) continue;
    const known = HW_CODECS.find((c) => c === codec);
    if (known !== undefined && out[known] === undefined) out[known] = name;
  }
  return out;
}

/**
 * VideoToolbox のレート制御の引数。**平均を表の値に寄せ、上限 (`peak`) を既定で 2 倍に** (NVENC と同じ幅で、測っていない。段を下げたライブは段の値)。
 * `-maxrate` は FFmpeg が VideoToolbox の `DataRateLimits` (1 秒あたりのバイト数) に渡す。
 * FFmpeg の videotoolboxenc.c は `-bufsize` を読まないので渡さない
 */
function vtRate(bps: number, peak = bps * 2): string[] {
  return ["-b:v", String(bps), "-maxrate", String(peak)];
}

/**
 * **NVENC が同時に開けるエンコードの数を超えて失敗したか** (ffmpeg の標準エラーの全文か 1 行)。
 *
 * 消費者向けの GeForce は、システム全体で同時に開けるエンコードの数に上限がある (いまの NVIDIA の
 * 一覧では 12)。超えるとドライバはエンコードを開くところ (`nvEncOpenEncodeSessionEx`) で断り、FFmpeg の
 * nvenc.c は `OpenEncodeSessionEx failed: <理由> (<番号>): …` と出す。理由はドライバで違い、新しいものは
 * `out of memory` (NV_ENC_ERR_OUT_OF_MEMORY)、古いものは `incompatible client key`
 * (NV_ENC_ERR_INCOMPATIBLE_CLIENT_KEY) を返す。本当に GPU のメモリが尽きたときも前者になるが、
 * どちらも「空けば通る」ので同じに扱ってよい。
 *
 * **これで失敗したものは GPU の故障ではない。** その 1 本だけソフトウェアでエンコードし、
 * 方式を覚えて外すことはしない (`live.ts` の `blameLiveHw`)。録画は今までどおり次の方式へ切り替えるだけ
 * (`encoder.ts` は落ちた方式を覚えない)。**実機の上限で確かめてはいない** (手元に NVIDIA の GPU が無い)
 */
export function nvencBusy(stderr: string): boolean {
  return NVENC_BUSY.test(stderr);
}

const NVENC_BUSY =
  /OpenEncodeSessionEx failed: (out of memory|incompatible client key)/;

/** ライブで GPU を使うときの方式。`full` ならデコードとインタレ解除まで GPU (`liveHwArgs`) */
export interface LiveHw {
  way: HwWay;
  full: boolean;
  /**
   * デコードから GPU に通すときだけ、低電力をやめて指定なしでエンコードする (`HwDevice.fullPlain`)。
   * `full` が false (CPU でデコード) なら見ない
   */
  fullPlain?: true;
}

/**
 * **ライブをどの GPU でエンコードするか。** 無ければ null (ソフトウェア)。
 *
 * 録画と同じ `hwChain` で、デバイスは呼ぶ側 (`live.pickLiveHw`) がライブの選び方で絞って渡す (`encode-choice.liveDevices`)。そのうえで
 * **デコードから GPU で通せる方式 (`HwDevice.full`) があれば先に採る。** エンコードするところだけ GPU に
 * 移しても、CPU に残るデコード・bwdif・nv12 への変換で非力な機材は 3 本目が間に合わない
 * (issue #417 の実測: Celeron J4125 で 3 本同時、エンコードするだけ GPU 0.76x / 全部 GPU 1.2x)
 */
export function liveHw(
  codec: HwCodec,
  turn = 0,
  devices: readonly HwDevice[] = state.devices,
): LiveHw | null {
  const chain = hwChain(codec, turn, devices);
  const full = chain.find(
    (way) =>
      (way.kind === "vaapi" || way.kind === "qsv") &&
      devices.some((d) => d.path === way.device && d.full.includes(codec)),
  );
  if (full !== undefined) {
    // 低電力ではデコードから GPU に通せなかったデバイスは、デコードから GPU のときだけ指定なしでエンコードする
    const plain = devices.some(
      (d) => d.path === full.device && d.fullPlain.includes(codec),
    );
    return plain
      ? { way: full, full: true, fullPlain: true }
      : { way: full, full: true };
  }
  const first = chain[0];
  return first === undefined ? null : { way: first, full: false };
}

/**
 * **ライブで GPU にエンコードさせる引数。** 録画の `hwArgs` との違いは遅れを作らないこと。
 *
 * - `-bf 0` … B フレームを作らない。作ると必ず 1 枚以上待つ (x264 の `zerolatency` と同じ狙い)
 * - `-async_depth 1` … GPU に先積みしない。既定 (2) のぶんだけ映像が遅れて出る
 * - 録画の遅くても小さくする指定 (`VAAPI_SLOW`。`-compression_level 1` と B フレームのピラミッド) は足さない。
 *   B フレームを作らないので qp は録画の 24 ではなく前のままの 25 (`LIVE_QP`)。AV1 は録画と同じ (`AV1_ICQ`・`AV1_CQP`)。
 *   ライブのソフトウェア (x264 ultrafast・crf 23) とは画質を見比べていない
 *
 * `-g` はライブの側 (`live.ts` の `videoArgs`) が足す。
 *
 * **Rockchip MPP は録画と同じ AVBR を、いちばん重い映像の値で** (`LARGEST`。ライブはコマ数と
 * 大きさが映像の来る前に決まらない)。`-async_depth` は持たない (渡すと使われない引数として
 * ffmpeg が失敗する)。MPP の H.264 は B フレームを作らないので `-bf` も要らない。
 *
 * **NVENC も同じ表の、いちばん重い映像の値を VBR で。** 遅れを作らない引数は NVENC の引数で渡す。
 * `-async_depth` は持たず (渡すと失敗する)、代わりに `-delay 0` (出来たコマを溜めずにすぐ出す。既定は
 * 作業用の面の数 − 1 コマぶん溜める)。`-tune ll` (低遅延向けの調整)、`-zerolatency 1` (並べ替えの待ちを作らない)、
 * `-bf 0`。preset は `p2` (7 段の速いほうから 2 つ目)。**どれも実機では見ていない**。
 * デコードとインタレ解除を GPU に寄せる (`full`) のは VA-API と QSV だけで、NVENC は実機で確かめてから
 *
 * **QSV・AMF (Windows) は低遅延の速い段で。** QSV は `-preset veryfast -bf 0 -async_depth 1` (ICQ は録画と同じ値、
 * 段を下げたときは `-b:v` と `-maxrate` に段の値。2 つが同じなので CBR)、AMF は `-usage ultralowlatency -quality speed -rc vbr_latency -async_depth 1`。**どちらも Windows の実機では見ていない。**
 * AMF は CPU のデコードのまま。QSV はデコードから GPU で通せればそうする (下の「`full`」)。
 * AMF のライブの指定は `high_quality` の無い頃からある値なので、録画が古い世代向けの指定になった GPU (`HwWay.amfTranscoding`) にも同じものを渡す。
 * 落ちればソフトウェアでエンコードし直し、その方式を 15 分外す (`live.ts` の `blameLiveHw`)
 *
 * **VideoToolbox (Mac) も低遅延の指定で、CPU のデコードのまま。** `-realtime 1` (実時間でエンコードする)・
 * `-prio_speed 1` (画質より速さ)・`-bf 0`。ビットレートは録画と同じ表の、いちばん重い映像の値。段を下げたときは平均も上限も段の値にする。
 * **実機では見ていない**
 *
 * **MediaCodec (Android) も CPU のデコードのまま。** 録画と同じ名前・プロファイルで、ビットレートは同じ表の、いちばん重い映像の値を VBR で。
 * B フレームは録画と同じく作らない。MediaCodec には上限の指定が無いので、**段を下げたときは CBR** (`-bitrate_mode cbr`) にして段の値を渡す。
 * 低遅延の指定 (MediaCodec の `latency`・`priority`) は FFmpeg が渡さない。**実機では見ていない**
 *
 * **V4L2 M2M も CPU のデコードのまま。** 録画と同じプロファイルとフレームの形式で、ビットレートは同じ表の、いちばん重い映像の値。
 * 低遅延の指定も B フレームの指定も FFmpeg に無い (B フレームは録画と同じく作らない)。**実機では見ていない**
 *
 * ## `full`: デコードとインタレ解除も GPU (VA-API・QSV)
 *
 * `-hwaccel vaapi -hwaccel_output_format vaapi` で放送の MPEG-2 を GPU でデコードし、フレームを GPU に
 * 置いたまま `deinterlace_vaapi=rate=field` (フィールドごとに 1 コマ。bwdif の既定と同じ
 * 59.94p) に通して、そのままエンコードする。**CPU のフィルタは 1 つも挟めない。** 挟むなら
 * `hwdownload` が要り、CPU へ移したぶんだけ遅くなる。ライブの映像のフィルタはインタレ解除だけ
 * なので挟むものは無い (`-fpsmax` はコマを間引くだけでフィルタではなく、字幕と音声は
 * 別のストリーム)。インタレ解除の映像は bwdif と少し変わる (Arc A310 で
 * bwdif との XPSNR が 47 dB。docs/encode.md の実測の表)。
 *
 * **QSV (Windows) も同じ形にする。** 違うのは 3 つ。
 *
 * - **デコーダを名指しする** (`-c:v mpeg2_qsv`)。QSV のデコードは `-hwaccel qsv` だけでは選ばれない。
 *   名指しするのは MPEG-2 だけで足りる。デコードから GPU に載せるのは MPEG-2 の局だけ (4K の局の HEVC は
 *   CPU でデコードする。`live.ts` の `uhdVideoArgs`)。デバイスは録画と同じ (`qsvDevice`) で、`-hwaccel_device` に同じ名前を渡す
 * - **インタレ解除は `vpp_qsv=deinterlace=advanced`。** `deinterlace_qsv` はいつもフィールドごとに 1 コマで出し、
 *   30 コマ (`half`・段を下げた変換) にできない。`vpp_qsv` は `rate=field|frame` を持ち、縮めるのも同じフィルタでできる
 *   (`w=-1:h=<段の高さ>`。幅は縦横比から決まる)。`advanced` は動きを見てフィールドを補う方式で、
 *   `deinterlace_vaapi` の既定 (ドライバが持ついちばん良い方式) が Intel の GPU で選ぶものと同じ。
 *   Arc A310 では、`deinterlace_vaapi` と同じ映像を出した (bwdif との XPSNR がどちらも 47.06 dB)
 * - **最後に `setsar=16*h/(9*w)` を付ける** (`QSV_SAR`)。`mpeg2_qsv` は画素の縦横比 (SAR) をコマに付けない (FFmpeg の qsvdec.c は
 *   `sample_aspect_ratio` に何も書かない)。ffmpeg は入力の解析で読んだ SAR で補うが、ライブは `-probesize` を削ってあり、
 *   補われないことがある。地上波の 1440x1080 (SAR 4:3) が SAR 無しのままエンコードされ、4:3 で表示された (issue #3440)。
 *   Arc A310 (Linux の QSV) で地上波を GOP の途中から 6 か所読むと、先頭の 100 KB にシーケンスヘッダが無かった 4 か所で SAR 1:1 (DAR 4:3) になり、
 *   これを付けると 6 か所とも SAR 4:3 (DAR 16:9) になった (段を下げた 960x720 も同じ)。
 *   VA-API はデコーダが FFmpeg の mpeg2video なので、SAR はコマに付いて `scale_vaapi` まで通る
 *
 *   ISDB の HD (1440x1080・1920x1080) はいつも 16:9 なので、表示の縦横比を 16:9 と決め、SAR を (16/9) ÷ (幅/高さ) にする
 *   (1440x1080 は 4:3、1920x1080 は 1:1、縮めた 960x720 は 4:3)。`setsar` は SAR を書き換えるだけでフレームに触らないので、
 *   GPU のフレームのまま通る。`setdar=16/9` でないのは、組んでいるフィルタが `setsar` だけのため (Dockerfile の `--enable-filter`)。
 *   SD (720x480) の局も 16:9 として扱う。4:3 の SD の放送は横に伸びて表示される
 *
 * `filter` は「デコードのあとに通すもの全部」。`full` でなければインタレ解除は含まないので、
 * 呼ぶ側が CPU の bwdif を前に足す
 *
 * ## 段を下げた変換 (`cap`)
 *
 * 回線に合わせて下げた段 (`#lib/rungs.ts`) では、`cap` に段の高さとビットレートの上限を渡す。
 *
 * **どの GPU も、ピーク (`-maxrate`) を段の値で止める** (x264 の `-maxrate`・`-bufsize` と同じ)。段の値は回線に収まる量なので、
 * 2 倍まで許すと動きの多い場面で回線を超える。平均 (`-b:v`) も段の値にする (MPP だけは下のとおり 16/17)。
 * 例外は V4L2 M2M で、FFmpeg が上限もレート制御の方式も渡さないので平均だけを段の値にする
 *
 * - NVENC・AMF は同じ VBR のまま、平均と上限に段の値を渡す (NVENC は `vbrRate` の `peak`、AMF は `-maxrate`)
 * - Rockchip MPP は上限 (`rc:bps_max`) を目指すので、上限が段の値になるように目標を 16/17 にする (`rkmppRate`)
 * - QSV は ICQ をやめて、`-b:v` と `-maxrate` に段の値を渡す。FFmpeg の qsvenc.c は 2 つが同じだと CBR を選ぶ
 * - VA-API は CQP をやめて **VBR で上限を決める** (`-b:v` と `-maxrate:v` に同じ値)。CQP は量を場面に任せるので、回線に収まる保証が無い
 * - VideoToolbox も `-b:v` と `-maxrate` に段の値を渡す
 * - MediaCodec は上限を持たないので、CBR で段の値を渡す
 * - V4L2 M2M は `-b:v` に段の値を渡すだけ (上のとおり)
 * - `full` なら GPU の上でインタレ解除して 30 コマにし (`rate=frame`)、そのまま `scale_vaapi` (QSV は `vpp_qsv` の `w`・`h`) で縮める。
 *   フレームを CPU へ移さない。`full` でなければ、縮めるのは呼ぶ側の CPU の `scale` (`live.ts` の `rungVideo`)
 *
 * `half` はエンコードが遅れたときの 30 コマ (`live.ts` の `videoArgs`)。`full` なら GPU のインタレ解除を `rate=frame` にする
 *
 * VA-API の `rate=frame` は、QSV の `rate=frame` と bwdif より 1 フィールド (16.7 ms) 前の瞬間を出す (Arc A310 の実測。
 * 59.94p にしたものの偶数番目と同じコマ)。1 コマの映像は同じと見ている (推定) ので、インタレ解除が倍になる `rate=field` と `fps` には変えない
 * (docs/encode.md「デコードから VA-API の 29.97p が低く出るのは」)
 */
export function liveHwArgs(
  hw: LiveHw,
  codec: HwCodec,
  cap: RungCap | null = null,
  half = false,
): { input: string[]; filter: string[]; encoder: string[] } {
  const way: HwWay =
    hw.full && hw.fullPlain === true
      ? { device: hw.way.device, kind: hw.way.kind }
      : hw.way;
  const base = hwArgs(way, codec);
  const bps = cap?.bps ?? hwBitrate(codec, LARGEST);
  /** ピーク。段を下げたら段の値で止める (上の「段を下げた変換」)。段 0 は平均の 2 倍まで */
  const peak = cap === null ? bps * 2 : bps;
  if (way.kind === "rkmpp") {
    return {
      input: base.device,
      filter: base.filter,
      encoder: [
        `${codec}_rkmpp`,
        ...rkmppRate(cap === null ? bps : Math.round((bps * 16) / 17)),
      ],
    };
  }
  if (way.kind === "qsv") {
    // 録画の遅くても画質を取る指定 (`-preset veryslow`) はやめ、速い段にして先積みを止める。ICQ は録画と同じ値
    const encoder = [
      `${codec}_qsv`,
      "-preset:v",
      "veryfast",
      ...(cap === null
        ? ["-global_quality:v", String(QSV_ICQ[codec])]
        : ["-b:v", String(bps), "-maxrate", String(peak)]),
      "-bf",
      "0",
      "-async_depth",
      "1",
    ];
    if (!hw.full) return { input: base.device, filter: base.filter, encoder };
    return {
      // 録画と同じデバイス (`qsvDevice`) で、QSV のデコーダを名指しする (下の「`full`」)
      input: [
        ...base.device,
        "-hwaccel",
        "qsv",
        "-hwaccel_output_format",
        "qsv",
        "-hwaccel_device",
        QSV_NAME,
        "-c:v",
        "mpeg2_qsv",
      ],
      filter: [
        cap === null
          ? `vpp_qsv=deinterlace=advanced:rate=${half ? "frame" : "field"}`
          : `vpp_qsv=deinterlace=advanced:rate=frame:w=-1:h=${cap.height}`,
        // mpeg2_qsv は画素の縦横比を出さない。16:9 で表示させる (下の「`full`」)
        QSV_SAR,
      ],
      encoder,
    };
  }
  if (way.kind === "amf") {
    return {
      input: base.device,
      filter: base.filter,
      encoder: [
        `${codec}_amf`,
        "-usage",
        "ultralowlatency",
        "-quality",
        "speed",
        "-rc",
        "vbr_latency",
        "-b:v",
        String(bps),
        "-maxrate",
        String(peak),
        "-async_depth",
        "1",
      ],
    };
  }
  if (way.kind === "videotoolbox") {
    return {
      input: base.device,
      filter: base.filter,
      encoder: [
        `${codec}_videotoolbox`,
        ...highProfile(codec),
        "-realtime",
        "1",
        "-prio_speed",
        "1",
        ...vtRate(bps, peak),
        "-bf",
        "0",
      ],
    };
  }
  if (way.kind === "mediacodec") {
    return {
      input: base.device,
      filter: base.filter,
      encoder: [
        `${codec}_mediacodec`,
        ...mediacodecName(way),
        ...highProfile(codec),
        "-bitrate_mode",
        cap === null ? "vbr" : "cbr",
        "-b:v",
        String(bps),
      ],
    };
  }
  if (way.kind === "v4l2m2m") {
    return {
      input: base.device,
      filter: base.filter,
      encoder: [`${codec}_v4l2m2m`, ...highProfile(codec), "-b:v", String(bps)],
    };
  }
  if (way.kind === "nvenc") {
    return {
      input: base.device,
      filter: base.filter,
      encoder: [
        `${codec}_nvenc`,
        ...nvencGpu(way),
        "-preset",
        "p2",
        "-tune",
        "ll",
        ...vbrRate("vbr", bps, peak),
        "-bf",
        "0",
        "-zerolatency",
        "1",
        "-delay",
        "0",
      ],
    };
  }
  // 録画の遅くても小さくする指定 (`VAAPI_SLOW`) は足さない
  const encoder = [
    `${codec}_vaapi`,
    ...lowPower(way),
    ...(cap === null
      ? vaapiQuality(way, codec, LIVE_QP)
      : ["-rc_mode", "VBR", "-b:v", String(bps), "-maxrate:v", String(bps)]),
    "-bf",
    "0",
    "-async_depth",
    "1",
  ];
  if (!hw.full) return { input: base.device, filter: base.filter, encoder };
  return {
    input: [
      "-init_hw_device",
      `vaapi=va:${way.device}`,
      "-hwaccel",
      "vaapi",
      "-hwaccel_output_format",
      "vaapi",
      "-hwaccel_device",
      "va",
    ],
    filter:
      cap === null
        ? [`deinterlace_vaapi=rate=${half ? "frame" : "field"}`]
        : ["deinterlace_vaapi=rate=frame", `scale_vaapi=w=-2:h=${cap.height}`],
    encoder,
  };
}

/** 段を下げた変換で GPU に渡すもの (`liveHwArgs`)。映像の高さと、ビットレートの上限 (bit/s) */
interface RungCap {
  height: number;
  bps: number;
}

/**
 * 試しのエンコードの結果。`missing`・`rate`・`l1` は VA-API のドライバの返事から分かる、決まった理由で使えないもの。
 *
 * - `missing` … ドライバにそのコーデックのエンコードが無い (Arc より前の Intel の AV1 など)
 * - `rate` … ドライバにそのレート制御が無い (i965・Mesa の ICQ)
 * - `l1` … B フレームを L1 の参照にできない (Mesa の radeonsi。`-b_depth 1` で試し直す)
 * - `failed` … それ以外で落ちた
 * - `noAdapter` … 指定した Direct3D 11 のアダプタの番号が無く、ffmpeg が既定のアダプタで開いた (`missingAdapter`)。
 *   通っていても使わない
 */
type Trial = "ok" | "missing" | "rate" | "l1" | "failed" | "noAdapter";

/** 1 本だけ試しにエンコードして、通ったかを返す (`trial`) */
async function tryEncode(args: string[], label: string): Promise<boolean> {
  return (await trial(args, label)) === "ok";
}

/** GPU の試しのエンコード 1 本に待つ上限 (ms)。ドライバが固まっても起動が止まらないように */
const HW_PROBE_TIMEOUT = 20_000;

/**
 * 1 本だけ試しにエンコードする。**時間で切る。** ドライバが固まって返ってこないとき
 * (実機で見たことはないが) に起動が止まらないように。
 *
 * **落ちたら ffmpeg のエラーの行をログに出す** (`label` はエンコーダとデバイス)。何が原因で
 * 落ちたか (ドライバが無い・オプションを受け付けない・時間切れ) を、報告のログから読めるように。
 * ffmpeg は `-v repeat+level+verbose` で起動し、行ごとの段 (`[error]` など) からエラーの行を選ぶ (`readTrialLog`)。
 * verbose にするのは、VA-API のドライバの名前 (`VAAPI driver: …`) を添えるため。`repeat` は、段の印の付かない
 * `Last message repeated` を出させないため。
 *
 * **決まった理由で使えないもの (`missing`・`rate`・`l1`) は警告にしない。** GPU の世代で決まっていて、
 * 起動のたびに同じ警告が出るだけになるため。無いアダプタの番号 (`noAdapter`) も同じく警告にしない。
 * `quiet` なら何もログに出さない (落ちても別の指定で試し直す、低電力のエンコーダの試し)
 */
async function trial(
  args: string[],
  label: string,
  quiet = false,
): Promise<Trial> {
  const result = await run(
    [
      config.ffmpeg,
      "-v",
      "repeat+level+verbose",
      "-nostdin",
      ...args,
      "-f",
      "null",
      "-",
    ],
    { timeoutMs: HW_PROBE_TIMEOUT, stderr: true },
  );
  if (quiet) return result.code === 0 ? "ok" : "failed";
  const absent = missingAdapter(result.stderr);
  if (absent !== null) {
    console.log(
      `[hwenc] ${label} は使いません。Direct3D 11 のアダプタ ${absent} 番が無く、ffmpeg が既定のアダプタで開いたためです`,
    );
    return "noAdapter";
  }
  if (result.code === 0) return "ok";
  const log = readTrialLog(result.stderr);
  const driver = log.driver === null ? "" : ` (ドライバ: ${log.driver})`;
  const none = log.errors.find((line) => V4L2_NONE.test(line));
  if (none !== undefined) {
    console.log(
      `[hwenc] ${label} は使えません。このコーデックをエンコードできる V4L2 のデバイスが見つかりません (開く権限が無いときも同じ): ${none}`,
    );
    return "missing";
  }
  const missing = log.errors.find((line) => VAAPI_MISSING.test(line));
  if (missing !== undefined) {
    console.log(
      `[hwenc] ${label} は使えません。ドライバにこのコーデックのエンコードがありません: ${missing}${driver}`,
    );
    return "missing";
  }
  const rate = log.errors.find((line) => VAAPI_RATE.test(line));
  if (rate !== undefined) {
    console.log(
      `[hwenc] ${label} は使えません。ドライバにこのレート制御がありません: ${rate}${driver}`,
    );
    return "rate";
  }
  const l1 = log.errors.find((line) => VAAPI_L1.test(line));
  if (l1 !== undefined) {
    console.log(
      `[hwenc] ${label} は -b_depth 2 では使えません: ${l1}${driver}`,
    );
    return "l1";
  }
  console.warn(
    `[hwenc] ${label} の試しのエンコードが落ちました (終了コード ${result.code}): ${errorTail(log.errors)}${driver}`,
  );
  return "failed";
}

/**
 * VA-API のドライバにそのコーデックのエンコードが無いときの FFmpeg のエラー (vaapi_encode.c の
 * `vaapi_encode_profile_entrypoint`。どちらも ENOSYS で開けない)
 */
const VAAPI_MISSING = /No usable encoding (profile|entrypoint) found/;

/**
 * VA-API のドライバに指定したレート制御が無いときの FFmpeg のエラー (vaapi_encode.c の
 * `vaapi_encode_init_rate_control`。ドライバが持つものを `supported modes: …` に並べる)
 */
const VAAPI_RATE = /Driver does not support (\S+|any) RC mode/;

/**
 * V4L2 M2M で、そのコーデックをエンコードできるデバイスが `/dev/video*` に無いときの FFmpeg のエラー (v4l2_m2m.c の
 * `ff_v4l2_m2m_codec_init`)。カメラなどエンコーダでないデバイスしか無い機械と、H.265 を持たないエンコーダ (Raspberry Pi 4) でこうなる。
 * 機械で決まっているので、起動のたびに警告しない
 */
const V4L2_NONE = /Could not find a valid device/;

/**
 * **番号を指定して Direct3D 11 のデバイスを開いたときの FFmpeg の行** (hwcontext_d3d11va.c の `d3d11va_device_create`)。
 * 番号があればいつも `Selecting d3d11va adapter <番号>` (verbose) を出し、`IDXGIFactory2_EnumAdapters` でその番号の
 * アダプタを取れたときだけ `Using device <ベンダー>:<デバイス> (<名前>).` (info) を出す
 */
const D3D11_SELECT = /Selecting d3d11va adapter (\d+)/;
const D3D11_USING = /Using device [0-9a-f]{4}:[0-9a-f]{4} /i;

/**
 * **指定した Direct3D 11 のアダプタの番号が無かったか** (QSV の `child_device`・AMF の `d3d11va=…:<番号>`)。無ければその番号、
 * あった・番号を指定していないときは null。`trial` の標準エラー (`-v repeat+level+verbose`) から読む。
 *
 * FFmpeg は、番号のアダプタを `EnumAdapters` で取れないと黙って `D3D11CreateDevice` に既定のハードウェアのアダプタを開かせる。
 * そのため GPU が 1 枚の機械でも、無い番号 (N100 で 2 番・3 番) の試しのエンコードが 0 番と同じ GPU で通り、
 * 同じ GPU が `qsv0`・`qsv2`・`qsv3` の 3 行に出て、その場の変換の本数を 3 倍に数えていた (#3615)。
 * 番号を選んだ行の数が、アダプタを取れた行より多ければ、無い番号だったと読む。
 * 同じ型の GPU を 2 枚挿したときは、どちらの番号もアダプタを取れるので、2 行のまま残る。
 * 行の形式が変わって `Selecting …` が出ないときは、外さずに今までどおり使う
 */
export function missingAdapter(stderr: string): number | null {
  let selected: number | null = null;
  let selects = 0;
  let uses = 0;
  for (const line of stderr.split(/\r?\n/)) {
    const select = D3D11_SELECT.exec(line);
    if (select !== null) {
      selects++;
      selected = Number(select[1]);
    } else if (D3D11_USING.test(line)) uses++;
  }
  return selected !== null && selects > uses ? selected : null;
}

/** B フレームを L1 の参照にできないドライバのエラー (Mesa の radeonsi。`-b_depth 2` で落ちる。#3376) */
const VAAPI_L1 = /B-frame as L1 reference not supported/;

/**
 * 原因を持たない ffmpeg の行。エンコーダを開けないと ffmpeg 9 はこう並べ、最後の数行がこれで埋まる。
 * フィルタの側で開けずに落ちたあと、エンコードの側は開いていないまま終わりを受け取って EINVAL で終わる
 * (fftools の ffmpeg_enc.c の `Could not open encoder before EOF`)。そのため最後の行は、開けなかった本当の理由に
 * かかわらず `-22 (Invalid argument)` になる。
 * 同梱の Windows の ffmpeg は同じ行を `Task finished with error: Invalid argument`・`Terminating thread with error: …` と書く
 * (#3364。この 2 行が最後の数行を埋め、開けなかった理由がログから消えていた)
 */
const GENERIC_ERRORS = [
  /Task finished with error/,
  /Terminating thread with (?:return code|error)/,
  /Nothing was written into output file/,
  /Could not open encoder before EOF/,
  /Error while opening encoder - maybe incorrect parameters/,
  /^Conversion failed!$/,
];

/** 試しのエンコードの標準エラーから読んだもの */
interface TrialLog {
  /** エラーの段の行 (段の印は外す)。段の印の無い行もエラーとして扱う */
  errors: string[];
  /** VA-API のドライバの名前 (`VAAPI driver: …` の行)。無ければ null */
  driver: string | null;
}

/**
 * `[ctx @ 0x…] [error] message` の段の印。中身の無い行 (`[verbose]` だけ。#3364 の Windows の ffmpeg) は、
 * 行の端の空白を落としたあとは印の後ろに空白が無いので、行の終わりも印の終わりとして読む
 */
const LEVEL_TAG =
  /\[(trace|debug|verbose|info|warning|error|fatal|panic)\](?: |$)/;

/** 試しのエンコードの標準エラー (`-v repeat+level+verbose`) を読む */
function readTrialLog(stderr: string): TrialLog {
  const errors: string[] = [];
  let driver: string | null = null;
  for (const raw of stderr.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") continue;
    const tag = LEVEL_TAG.exec(line);
    const text =
      tag === null
        ? line
        : `${line.slice(0, tag.index)}${line.slice(tag.index + tag[0].length)}`;
    const named = /VAAPI driver: (.*?)\.?$/.exec(text);
    if (named !== null) driver = named[1] ?? null;
    // 中身の無い行は段にかかわらず外す (最後の数行を空で埋めないように)
    if (
      text.trim() !== "" &&
      (tag === null || ["error", "fatal", "panic"].includes(tag[1] ?? ""))
    )
      errors.push(text);
  }
  return { errors, driver };
}

/** ログに出す ffmpeg のエラーの行数 */
const ERROR_LINES = 3;

/**
 * ffmpeg のエラーの最後の数行を 1 行にまとめる。原因を持たない行 (`GENERIC_ERRORS`) は外し、
 * 外して何も残らなければ外さずに使う。何も出していなければそう書く
 */
function errorTail(errors: string[]): string {
  const telling = errors.filter(
    (line) => !GENERIC_ERRORS.some((generic) => generic.test(line)),
  );
  const lines = telling.length > 0 ? telling : errors;
  return lines.length === 0
    ? "(エラーの出力はありません)"
    : lines.slice(-ERROR_LINES).join(" / ");
}

/**
 * **試しのエンコードの素材は、録画がふだんエンコードする大きさ (1920x1080) にする。** 小さな試験映像では、録画の大きさなら
 * エンコードできるのに試しだけ落ちる GPU がある。RX 9070 XT の av1_amf は 256x256 を `encoder->Init() failed with error 5`
 * (AMF_OUT_OF_RANGE) で開けず、同じ指定の 1920x1080 は通った (報告者が確かめた)。256x256 は AMF の資料にある AV1 の範囲
 * (幅 256〜・高さ 128〜) に入っているので、この GPU の下限は資料より大きいと推定している (下限そのものは確かめていない。
 * docs/encode.md「試しのエンコードの大きさ」)。
 * コマは短いまま (30 コマ/秒で 0.2 秒 = 6 コマ)。何が使えるかを見るだけで、速さは測らない
 */
export const PROBE_SIZE = "1920x1080";

/** 試しのエンコードの素材 (`PROBE_SIZE` の 6 コマ) */
export const PROBE_SOURCE = [
  "-f",
  "lavfi",
  "-i",
  `nullsrc=s=${PROBE_SIZE}:r=30:d=0.2`,
];

/** PCI の作り手の番号 → 名前。sysfs から読めたときだけ添える */
const VENDOR: Record<string, string> = {
  "0x8086": "Intel",
  "0x1002": "AMD",
  "0x10de": "NVIDIA",
};

/** デバイスの名前。`renderD128 (Intel)`。作り手は `/sys/class/drm/<デバイス>/device/vendor` から */
function labelOf(path: string): string {
  const name = basename(path);
  try {
    const vendor = readFileSync(
      `/sys/class/drm/${name}/device/vendor`,
      "utf8",
    ).trim();
    return `${name} (${VENDOR[vendor] ?? vendor})`;
  } catch {
    return name;
  }
}

/**
 * `HW_DEVICES` に当たるデバイス。名前順 (renderD128, renderD129, …)。
 * 印は最後の段の `*` だけ (デバイスの名前は決まっている)。**readdir で探す。**
 * デバイスは普通のファイルでもフォルダでもないので、glob の関数は使わない
 */
export function findDevices(pattern = config.hwDevices): string[] {
  const dir = dirname(pattern);
  // nosemgrep: javascript_dos_rule-non-literal-regexp -- 管理者の設定 HW_DEVICES から作り、* のほかはエスケープしてある
  const name = new RegExp(
    `^${basename(pattern).split("*").map(escapeRegExp).join(".*")}$`,
  );
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .filter((entry) => name.test(entry))
    .sort()
    .map((entry) => `${dir}/${entry}`);
}

/**
 * **NVIDIA の GPU のデバイスファイル** (`nvidia0`・`nvidia1` …。`nvidiactl` や `nvidia-uvm` は GPU ではないので外す)。
 * 番号の小さい順に並べ、**並びの位置をそのまま ffmpeg に渡す GPU の番号にする** (`HwDevice.gpu`)。
 *
 * ファイル名の数字は渡さない。コンテナに一部の GPU だけ渡すと (`nvidia1` だけ、など)、CUDA はコンテナから
 * 見える GPU だけを 0 から数え直す。並びが CUDA の数え方とそろうのは、イメージが `CUDA_DEVICE_ORDER=PCI_BUS_ID`
 * (Dockerfile) で CUDA を PCI のバスの順にしていて、ドライバがデバイスファイルの番号もバスの順に振るため
 * (ふつうはそうなるが、2 枚挿しの実機では確かめていない)
 */
export function findNvidia(dir = config.nvidiaDir): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .filter((entry) => /^nvidia\d+$/.test(entry))
    .sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)))
    .map((entry) => `${dir}/${entry}`);
}

/**
 * 探し直す。同時に 2 回押されても ffmpeg は 1 組しか動かさない
 */
export function probe(): Promise<HwEncode> {
  if (running !== null) return running;
  // 終わったら null に戻す。**probeOnce の中で null にしない**。待たずに終わる場合 (デバイスが無い) では
  // 代入より先に終わってしまい、済んだ promise を持ったままになる
  running = probeOnce().finally(() => {
    running = null;
  });
  return running;
}

/**
 * **一度は確かめ終わった見立て。** まだなら (起動した直後) 確かめ終わるのを待つ。確かめ終わっていれば探し直さない。
 * 録画のエンコードはこれを待ってからコーデックと方式を決める (`encoder.ts`)。待たずに決めると、
 * 起動した直後に溜まっていたジョブが確かめ終わる前に始まり、GPU が無いものとして H.265 を飛ばし、
 * H.264 を CPU でエンコードしてしまう (起動は確かめを待たずに進む。`runtime.ts`)
 */
export function hwReady(): Promise<HwEncode> {
  return state.probed ? Promise.resolve(state) : probe();
}

/** 何も試していないデバイス */
function emptyDevice(path: string, label: string): HwDevice {
  return {
    path,
    label,
    vaapi: [],
    rkmpp: [],
    nvenc: [],
    qsv: [],
    amf: [],
    videotoolbox: [],
    mediacodec: [],
    v4l2m2m: [],
    cqp: [],
    amfTranscoding: [],
    qsvSystem: [],
    bDepth1: [],
    lowPower: [],
    fullPlain: [],
    full: [],
  };
}

/** Rockchip MPP で試すコーデック。RK3588 は AV1 をエンコードできない (並びは HW_CODECS と同じ) */
const RKMPP_CODECS = ["hevc", "h264"] as const;

/** VideoToolbox で試すコーデック。VideoToolbox に AV1 のエンコーダは無い (並びは HW_CODECS と同じ) */
const VIDEOTOOLBOX_CODECS = ["hevc", "h264"] as const;

/** V4L2 M2M で試すコーデック。FFmpeg に AV1 の v4l2m2m のエンコーダは無い (並びは HW_CODECS と同じ) */
const V4L2_CODECS = ["hevc", "h264"] as const;

async function probeOnce(): Promise<HwEncode> {
  const devices =
    process.platform === "win32"
      ? await probeWindows()
      : process.platform === "darwin"
        ? await probeMac()
        : process.platform === "android"
          ? await probeAndroid()
          : await probeLinux();
  await probeFull(devices);
  const next: HwEncode = { probed: true, devices, message: describe(devices) };
  state = next;
  console.log(`[hwenc] ${next.message}`);
  return next;
}

/**
 * **Mac は VideoToolbox で H.264 と H.265 を試しにエンコードする。** 行は `videotoolbox` の 1 つだけ
 * (ハードウェアのエンコーダは VideoToolbox が選ぶので、番号もデバイスファイルも無い)。
 * どちらも落ちれば (ハードウェアのエンコーダが見えない) 行は 0 になり、ソフトウェアでエンコードする (Windows と同じ)
 */
async function probeMac(): Promise<HwDevice[]> {
  const path = "videotoolbox";
  const device = emptyDevice(path, `${path} (Apple)`);
  for (const codec of VIDEOTOOLBOX_CODECS) {
    if (await tryWay({ device: path, kind: "videotoolbox" }, codec))
      device.videotoolbox.push(codec);
  }
  return device.videotoolbox.length > 0 ? [device] : [];
}

/**
 * **Android は MediaCodec で、アプリが名前を渡したコーデックだけ試しにエンコードする。** 行は `mediacodec` の 1 つだけ (Mac と同じ)。
 *
 * FFmpeg の MediaCodec のエンコーダは、名前が無ければ MIME の種類で選ぶ。ハードウェアのエンコーダが無い端末でもソフトウェアの
 * `c2.android.*` が開いて試しのエンコードが通ってしまうので、名前を指定して試す。名前は、アプリ (Kotlin) が `MediaCodecList` の
 * `isHardwareAccelerated` でハードウェアのものを選んで `MEDIACODEC_ENCODERS` に書く (NDK でエンコーダの一覧を引けるのは API 36 から)。
 * 名前が 1 つも無いか、どれも落ちれば行は 0 になり、ソフトウェアでエンコードする。/dev の探し方 (VA-API・NVENC・Rockchip MPP) は使わない
 */
async function probeAndroid(): Promise<HwDevice[]> {
  const names = parseMediacodecEncoders(config.mediacodecEncoders);
  const path = "mediacodec";
  const device: HwDevice = {
    ...emptyDevice(path, `${path} (Android)`),
    mediacodecNames: {},
  };
  for (const codec of HW_CODECS) {
    const codecName = names[codec];
    if (codecName === undefined) continue;
    if (await tryWay({ device: path, kind: "mediacodec", codecName }, codec)) {
      device.mediacodec.push(codec);
      device.mediacodecNames = {
        ...device.mediacodecNames,
        [codec]: codecName,
      };
    }
  }
  return device.mediacodec.length > 0 ? [device] : [];
}

/** Windows で試す GPU の番号の数。NVENC は ffmpeg の `-gpu`、QSV・AMF は Direct3D 11 のアダプタの番号 */
const WINDOWS_GPUS = 4;

/**
 * **Windows は NVENC・QSV・AMF を、番号ごとに試す。** Windows には `/dev` のデバイスファイルが無く、GPU の一覧を
 * ffmpeg に問い合わせる方法も無いので、番号 0 から順に試しにエンコードして、通った番号だけを行にする
 * (`nvidia0`・`qsv0`・`amf0`。Linux の NVIDIA の行 `nvidia0` と同じ名前)。
 *
 * - 番号ごとに **まず H.264 を試し**、落ちたらその番号に GPU は無いとして、AV1・H.265 は試さない。
 *   どのエンコーダも H.264 は持つので、無駄な起動を減らすため。通ったら AV1・H.265 を試す
 * - NVENC は番号がつながっている (0 のあとは 1) ので、落ちた番号で止める。
 *   QSV・AMF は Direct3D 11 のアダプタの番号で、Intel でも AMD でもないアダプタ (NVIDIA・ソフトウェア) が先頭にあることがあるので、
 *   落ちても `WINDOWS_GPUS` 番まで試す
 * - **QSV・AMF は、無いアダプタの番号を外す** (`missingAdapter`)。FFmpeg は無い番号を既定のアダプタで開くので、
 *   試しのエンコードが通るかだけで見ると、GPU が 1 枚でも同じ GPU が番号の数だけ行に出る (#3615)
 * - **AMF は高画質の指定で落ちたら、古い世代向けの指定でもう一度試す** (`hwArgs` の説明)。通ったらそのコーデックに
 *   印を付け (`HwDevice.amfTranscoding`)、録画もその指定でエンコードする。NVENC は同じ仕組みに乗せない。
 *   NVENC はドライバが FFmpeg の求める API のバージョンを持たなければどの指定でも開けず、指定を替えても通らない
 * - **QSV は GPU のメモリへ移す形 (`hwupload`) で落ちたら、CPU のメモリのまま渡す形でもう一度試す** (`HwDevice.qsvSystem`)。
 *   指定 (`-preset`・ICQ) は替えない。`-preset` (target usage) はランタイムへの希望で、持たない段は近い段に寄せて受ける
 * - どの番号も落ちた (ドライバが無い・GPU が無い・ffmpeg にエンコーダが無い) ときは行が 0 になり、ソフトウェアでエンコードする
 */
async function probeWindows(): Promise<HwDevice[]> {
  const devices: HwDevice[] = [];
  const makers = [
    { kind: "nvenc", prefix: "nvidia", label: "NVIDIA" },
    { kind: "qsv", prefix: "qsv", label: "Intel" },
    { kind: "amf", prefix: "amf", label: "AMD" },
  ] as const;
  for (const { kind, prefix, label } of makers) {
    for (let gpu = 0; gpu < WINDOWS_GPUS; gpu++) {
      const path = `${prefix}${gpu}`;
      const device = { ...emptyDevice(path, `${path} (${label})`), gpu };
      if (!(await tryOn(device, kind, "h264"))) {
        if (kind === "nvenc") break;
        continue;
      }
      const ok = new Set<HwCodec>(["h264"]);
      for (const codec of HW_CODECS) {
        if (codec !== "h264" && (await tryOn(device, kind, codec)))
          ok.add(codec);
      }
      device[kind] = HW_CODECS.filter((codec) => ok.has(codec));
      // 試した順 (H.264 が先) ではなく、`device[kind]` と同じ HW_CODECS の順にそろえる
      device.amfTranscoding = HW_CODECS.filter((codec) =>
        device.amfTranscoding.includes(codec),
      );
      device.qsvSystem = HW_CODECS.filter((codec) =>
        device.qsvSystem.includes(codec),
      );
      devices.push(device);
    }
  }
  return devices;
}

/**
 * Windows のデバイスで試しにエンコードする。QSV は GPU のメモリへ移す形が落ちたら CPU のメモリのまま渡す形でも試し (`HwDevice.qsvSystem`)、
 * AMF は高画質の指定が落ちたら古い世代向けの指定でも試し、
 * そちらで通ったコーデックに印を付ける (`HwDevice.amfTranscoding`)
 */
async function tryOn(
  device: HwDevice,
  kind: "nvenc" | "qsv" | "amf",
  codec: HwCodec,
): Promise<boolean> {
  const way: HwWay = { device: device.path, kind, gpu: device.gpu ?? 0 };
  const first = await tryWayFor(way, codec);
  if (first === "ok") return true;
  // 無いアダプタの番号は、指定を替えても同じ既定のアダプタで開くだけなので試し直さない
  if (first === "noAdapter") return false;
  if (kind === "qsv") {
    if (!(await tryWay({ ...way, qsvSystem: true }, codec))) return false;
    console.log(
      `[hwenc] ${codec}_qsv (${device.path}) は GPU のメモリへ移せなかったため、CPU のメモリのまま渡してエンコードします`,
    );
    device.qsvSystem.push(codec);
    return true;
  }
  if (kind !== "amf") return false;
  if (!(await tryWay({ ...way, amfTranscoding: true }, codec))) return false;
  // 直前の警告 (高画質の指定で落ちた) のあとに、古い世代向けの指定で使えることを出す
  console.log(
    `[hwenc] ${codec}_amf (${device.path}) は古い世代向けの指定でエンコードできました。この指定で使います`,
  );
  device.amfTranscoding.push(codec);
  return true;
}

/**
 * **低電力のエンコーダで、録画の指定 (CQP) とライブの段を下げた指定 (VBR) の両方が通るか** (`HwDevice.lowPower`)。
 * 低電力を使うと決めたら、録画もライブもどの段も低電力でエンコードするので、両方を確かめる。
 * 持たないドライバ (AMD・ICL より前の Intel) では落ちるのが決まっているので、ログに出さない
 */
async function lowPowerWorks(path: string, codec: HwCodec): Promise<boolean> {
  const way: HwWay = { device: path, kind: "vaapi", lowPower: true };
  if ((await tryWayFor(way, codec, true)) !== "ok") return false;
  const live = liveHwArgs({ way, full: false }, codec, LOW_POWER_RUNG);
  const vbr = await trial(
    [
      ...live.input,
      ...PROBE_SOURCE,
      "-vf",
      live.filter.join(","),
      "-c:v",
      ...live.encoder,
    ],
    `${live.encoder[0]} (${path}、-low_power 1、VBR)`,
    true,
  );
  return vbr === "ok";
}

/** 低電力の VBR を試す段 (`lowPowerWorks`)。通るかを見るだけなので値は何でもよい */
const LOW_POWER_RUNG: RungCap = { height: 720, bps: 3_000_000 };

async function probeLinux(): Promise<HwDevice[]> {
  const devices: HwDevice[] = [];
  for (const path of findDevices()) {
    const device = emptyDevice(path, labelOf(path));
    for (const codec of HW_CODECS) {
      // H.264・H.265 は初めから CQP で、AV1 は ICQ で試す (`hwArgs` の説明)
      const first = await tryWayFor({ device: path, kind: "vaapi" }, codec);
      if (first === "ok") {
        device.vaapi.push(codec);
        // H.265 は低電力のエンコーダでも試し、通ればそちらを使う (`hwArgs` の説明)
        if (codec === "hevc" && (await lowPowerWorks(path, codec)))
          device.lowPower.push(codec);
        continue;
      }
      // AV1 はエンコードがあれば CQP で、B フレームを L1 の参照にできないドライバの H.264・H.265 は -b_depth 1 で試し直す (docs/encode.md)
      const way: HwWay | null =
        codec === "av1" && first !== "missing"
          ? { device: path, kind: "vaapi", cqp: true }
          : first === "l1"
            ? { device: path, kind: "vaapi", bDepth1: true }
            : null;
      if (way === null) continue;
      if (await tryWay(way, codec)) {
        const note = wayNote(way).slice(1);
        console.log(
          `[hwenc] ${codec}_vaapi (${path}) は ${note} でエンコードできました。${note} で使います`,
        );
        device.vaapi.push(codec);
        device[codec === "av1" ? "cqp" : "bDepth1"].push(codec);
      }
    }
    devices.push(device);
  }
  /*
   * **NVIDIA の GPU は 1 枚ずつ、NVENC だけ試す。** renderD* の行とは別にする。NVIDIA のドライバが
   * renderD* も作っていても、イメージに NVIDIA の VA-API ドライバは無く、そちらの行は使えないと出るだけ。
   * AV1 は RTX 40 以降だけで、それより前の GPU は AV1 の試しのエンコードが落ちて H.264・H.265 だけになる
   */
  for (const [gpu, path] of findNvidia().entries()) {
    const device: HwDevice = {
      ...emptyDevice(path, `${basename(path)} (NVIDIA)`),
      gpu,
    };
    for (const codec of HW_CODECS) {
      if (await tryWay({ device: path, kind: "nvenc", gpu }, codec))
        device.nvenc.push(codec);
    }
    devices.push(device);
  }
  /*
   * **Rockchip MPP は `/dev/mpp_service` があるときだけ、H.264 と H.265 だけ試す** (RK3588 は AV1 をエンコードできない)。
   * renderD* の行とは別の 1 行にする (同じエンコーダが GPU の行にも並ばないように)。
   * あっても MPP が開けなければ (BSP でないカーネル・権限) 試しのエンコードが落ちて、使わないだけ
   */
  if (existsSync(config.rkmppDevice)) {
    const path = config.rkmppDevice;
    const device = emptyDevice(path, `${basename(path)} (Rockchip)`);
    for (const codec of RKMPP_CODECS) {
      if (await tryWay({ device: path, kind: "rkmpp" }, codec))
        device.rkmpp.push(codec);
    }
    devices.push(device);
  }
  /*
   * **V4L2 M2M は `/dev/video*` があるときだけ、H.264 と H.265 だけ試す。** 行は `v4l2m2m` の 1 つだけ
   * (どのデバイスを使うかは FFmpeg が選ぶ。Mac の `videotoolbox` と同じ持ち方)。
   * どれも落ちたら行を作らない。カメラやキャプチャのように、エンコーダでない `/dev/video*` はよくあるため
   */
  if (findV4l2().length > 0) {
    const path = "v4l2m2m";
    const device = emptyDevice(path, `${path} (V4L2)`);
    for (const codec of V4L2_CODECS) {
      if (await tryWay({ device: path, kind: "v4l2m2m" }, codec))
        device.v4l2m2m.push(codec);
    }
    if (device.v4l2m2m.length > 0) devices.push(device);
  }
  return devices;
}

/**
 * **V4L2 のデバイスファイル** (`video0`・`video11` …)。FFmpeg の v4l2m2m が探すのと同じ名前 (`video` で始まるもの) を数える。
 * 1 つも無ければ V4L2 M2M は試さない (ffmpeg を起動するまでもなく落ちるため)
 */
export function findV4l2(dir = config.v4l2Dir): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.startsWith("video"))
    .sort()
    .map((entry) => `${dir}/${entry}`);
}

/** 録画と同じ引数で試しにエンコードして、通ったかを返す */
async function tryWay(way: HwWay, codec: HwCodec): Promise<boolean> {
  return (await tryWayFor(way, codec)) === "ok";
}

/** 録画と同じ引数で試しにエンコードする。落ちた理由も返す (`Trial`) */
function tryWayFor(way: HwWay, codec: HwCodec, quiet = false): Promise<Trial> {
  const hw = hwArgs(way, codec);
  return trial(
    [
      ...hw.device,
      ...PROBE_SOURCE,
      "-vf",
      hw.filter.join(","),
      "-c:v",
      ...hw.encoder,
    ],
    `${hw.encoder[0]} (${way.device}${wayNote(way)})`,
    quiet,
  );
}

/** ログに添える、試した指定の違い */
function wayNote(way: HwWay): string {
  if (way.cqp === true) return "、CQP";
  if (way.bDepth1 === true) return "、-b_depth 1";
  if (way.lowPower === true) return "、-low_power 1";
  if (way.amfTranscoding === true) return "、古い世代向けの指定";
  if (way.qsvSystem === true) return "、CPU のメモリから渡す";
  if (way.codecName !== undefined) return `、${way.codecName}`;
  return "";
}

/** デコードから GPU で通せるかを確かめる方式 (`probeFull`) */
const FULL_KINDS = ["vaapi", "qsv"] as const;

/**
 * **デコードから GPU で通せるか** (`HwDevice.full`)。VA-API・QSV でエンコードできたコーデックだけ確かめる。
 *
 * 素材は放送と同じ **インタレの MPEG-2** を、その場で CPU で作る (`nullsrc` を
 * `mpeg2video` で。一時ファイルに置くのは、`run` が標準入力を渡さないため)。
 * それをライブと同じ引数 (`liveHwArgs` の `full`) でデコードして、インタレ解除して、エンコードする。
 *
 * **GPU でデコードできなかったら必ず落ちる。** VA-API は、ffmpeg が `-hwaccel` を使えないとエラーにせず CPU で
 * デコードするが、そのフレームは GPU に無いので `deinterlace_vaapi` が受け取れずに失敗する。
 * QSV はデコーダ (`mpeg2_qsv`) を名指しするので、GPU で開けなければデコーダが開けずに失敗する。
 * どちらも「通った = GPU でデコードできた」と読んでよい
 */
async function probeFull(devices: HwDevice[]): Promise<void> {
  if (!devices.some((d) => FULL_KINDS.some((kind) => d[kind].length > 0)))
    return;
  let dir: string;
  try {
    dir = mkdtempSync(join(tmpdir(), "denpa-hw-"));
  } catch (error) {
    // 一時フォルダの空きが無いなど。例外のままにすると確かめ終わらず、録画のエンコードが全部失敗する (`hwReady`)
    console.warn(
      `[hwenc] 一時フォルダを作れなかったので、デコードから GPU は使いません: ${error}`,
    );
    return;
  }
  try {
    const sample = join(dir, "mpeg2.ts");
    const made = await run(
      [
        config.ffmpeg,
        "-v",
        "error",
        "-nostdin",
        "-f",
        "lavfi",
        "-i",
        // 放送と同じ大きさ (小さいと開けない GPU がある。`PROBE_SIZE`)
        `nullsrc=s=${PROBE_SIZE}:r=30000/1001:d=0.3`,
        "-c:v",
        "mpeg2video",
        "-flags",
        "+ilme+ildct",
        "-f",
        "mpegts",
        sample,
      ],
      { timeoutMs: HW_PROBE_TIMEOUT },
    );
    if (made.code !== 0) {
      console.warn(
        "[hwenc] MPEG-2 の試し素材を作れなかったので、デコードから GPU は使いません",
      );
      return;
    }
    for (const device of devices) {
      for (const kind of FULL_KINDS) {
        for (const codec of device[kind]) {
          const once = (way: HwWay, cap: RungCap | null) => {
            const hw = liveHwArgs({ way, full: true }, codec, cap);
            return tryEncode(
              [
                ...hw.input,
                "-i",
                sample,
                "-vf",
                hw.filter.join(","),
                "-c:v",
                ...hw.encoder,
              ],
              `${hw.encoder[0]} (${device.path}${wayNote(way)}${cap === null ? "" : "、VBR"}、デコードから GPU)`,
            );
          };
          // 低電力は、段を下げた VBR (GPU で縮める) も試す。指定なしで動いていた経路で、低電力では試していないため
          const full = async (way: HwWay) =>
            (await once(way, null)) &&
            (way.lowPower !== true || (await once(way, LOW_POWER_RUNG)));
          const way = wayOf(device, kind, codec);
          if (await full(way)) {
            device.full.push(codec);
            continue;
          }
          /*
           * 低電力でデコードから GPU に通せなければ、指定なしで試す。通ればデコードから GPU のライブだけ指定なしにする
           * (`HwDevice.fullPlain`)。録画は低電力のまま
           */
          if (way.lowPower !== true) continue;
          if (!(await full({ device: way.device, kind: way.kind }))) continue;
          device.full.push(codec);
          device.fullPlain.push(codec);
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * デバイスごとの一言。「VA-API: AV1 (CQP) / H.264」か「GPU でエンコードできません」。
 * ICQ を持たないドライバで AV1 を CQP に落としたときだけ (CQP) を、AMF を古い世代向けの指定にしたときは
 * (古い世代向けの指定) を、QSV で CPU のメモリから渡すもの (`qsvSystem`) は (CPU のメモリから渡す) を、`-b_depth 1` にしたものは (B フレームの参照を浅く) を添え
 * (H.264・H.265 はいつも CQP)、デコードから GPU で
 * 通せるもの (ライブで使う) は最後に分けて書く
 */
export function describeDevice(device: HwDevice): string {
  const parts = HW_KINDS.filter((kind) => device[kind].length > 0).map(
    (kind) =>
      `${HW_KIND_LABEL[kind]}: ${device[kind]
        .map((c) =>
          kind === "vaapi" && device.cqp.includes(c)
            ? `${CODEC_LABEL[c]} (CQP)`
            : kind === "amf" && device.amfTranscoding.includes(c)
              ? `${CODEC_LABEL[c]} (古い世代向けの指定)`
              : kind === "qsv" && device.qsvSystem.includes(c)
                ? `${CODEC_LABEL[c]} (CPU のメモリから渡す)`
                : kind === "vaapi" && device.bDepth1.includes(c)
                  ? `${CODEC_LABEL[c]} (B フレームの参照を浅く)`
                  : kind === "vaapi" && device.lowPower.includes(c)
                    ? `${CODEC_LABEL[c]} (低電力)`
                    : CODEC_LABEL[c],
        )
        .join(" / ")}`,
  );
  if (device.full.length > 0) {
    parts.push(
      `ライブはデコードから GPU: ${device.full.map((c) => CODEC_LABEL[c]).join(" / ")}`,
    );
  }
  return parts.length > 0
    ? parts.join("、")
    : "GPU でエンコードできません (ドライバが合っていないか、権限がありません)";
}

function describe(devices: HwDevice[]): string {
  if (devices.length === 0) {
    if (process.platform === "win32")
      return "GPU (NVENC・QSV・AMF) でエンコードできるものが見つかりません (ドライバが入っていないか、GPU がありません)。ソフトウェアでエンコードします";
    if (process.platform === "darwin")
      return "VideoToolbox のハードウェアのエンコーダでエンコードできません。ソフトウェアでエンコードします";
    if (process.platform === "android")
      return Object.keys(parseMediacodecEncoders(config.mediacodecEncoders))
        .length === 0
        ? "MediaCodec のハードウェアのエンコーダが見つかりません。ソフトウェアでエンコードします"
        : "MediaCodec のハードウェアのエンコーダでエンコードできません。ソフトウェアでエンコードします";
    return `GPU が見つかりません (${config.hwDevices} に該当するデバイスも、NVIDIA の GPU (${config.nvidiaDir}/nvidia0 など) も、${config.rkmppDevice} も、V4L2 M2M のエンコーダもありません)。ソフトウェアでエンコードします`;
  }
  const usable = devices.filter((d) =>
    HW_KINDS.some((kind) => d[kind].length > 0),
  ).length;
  if (usable === 0)
    return `デバイスが ${devices.length} 個見つかりましたが、どれも GPU でエンコードできません。ソフトウェアでエンコードします`;
  return `デバイスが ${devices.length} 個見つかり、${usable} 個で GPU エンコードできます`;
}

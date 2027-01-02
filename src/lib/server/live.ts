/**
 * ライブ視聴。**チューナーを開いて、エンコードして、繋いでいる人に配る。**
 *
 *     エージェント (MPEG-TS) → ffmpeg (fMP4) → 割る → WebSocket → MSE
 *
 * [stream-history.md](../../../docs/stream-history.md#実装の順序) の 1 番目にあたる。**字幕も同じ
 * ffmpeg から写して受け、同じ WebSocket で一緒に送る** (`captions.ts`)。別々に
 * 起こすと時刻が揃わないため。データ放送 (docs/stream.md#データ放送の統合) も同じ WebSocket で一緒に送る (`databroadcast.ts`)。
 *
 * ## 同じチャンネルは 1 本でエンコードする
 *
 * 2 人が同じチャンネルを見ても、チューナーも ffmpeg も 1 つで足りる。
 * **数えているのは見ている人の数**で、0 になったら終える。エージェント側でも
 * 同じチャンネルは選局を共有するが、こちらで終えないと ffmpeg が残り続ける。
 *
 * ## 途中から入ってきた人
 *
 * MSE は init セグメントを先に受け取らないと**中身を 1 バイトも読まない**ので、
 * 最後に流した init を持っておいて、繋いできた人に真っ先に渡す。
 */

import {
  type Ait,
  AitReader,
  APPLICATION_TYPE_HTML5,
  CONTROL,
} from "@danything/arib/ait";
import { pmtAudios } from "@danything/arib/bml";
import type { ResponseMessage } from "@danything/arib/bml-protocol";
import { concatBytes } from "@danything/arib/bytes";
import {
  CAPTION_TEXT_VERSION,
  type CaptionLanguage,
} from "@danything/arib/caption-text";
import { PresentFollowing } from "@danything/arib/eit";
import { MmtPresentFollowing } from "@danything/arib/mh-eit";
import { MmtServiceFilter } from "@danything/arib/mmt-service-filter";
import { PacketStream } from "@danything/arib/psi";
import { ServiceFilter, StreamsWatch } from "@danything/arib/service-filter";
import { and, eq, gt, lte } from "drizzle-orm";

import {
  type Audio,
  type AudioTrack,
  audioTracks,
  broadcastTrack,
  parseAudios,
  pickTrack,
} from "#lib/arib.js";
import { CODEC_LABEL } from "#lib/hw.js";
import { LIGHT_NOTE } from "#lib/live-adapt.js";
import {
  autoOrder,
  type BroadcastCodec,
  broadcastCodec,
  type LiveFormat,
} from "#lib/live-choice.js";
import {
  type CaptionTrack,
  CHANNEL,
  BROADCAST_HEVC,
  broadcastHevc,
  codecsFor,
  type HybridcastLink,
  type LiveCodec,
  type Notice,
} from "#lib/live.js";
import type { Fmp4Segment } from "#lib/mp4/fmp4.js";
import { Hvc1Fmp4 } from "#lib/mp4/hvc1.js";
import {
  busyNote,
  encodeSlow,
  parseRung,
  type Rung,
  RUNG_AUDIO_KBPS,
  RUNG_SPECS,
  SOURCE_GAP,
} from "#lib/rungs.js";
import { recordedTransport, tsPathOf } from "#lib/source.js";
import {
  type Anchor,
  BroadcastClock,
  parseStart,
  PCR_WRAP,
  stcUnixMs,
} from "#lib/ts/clock.js";
import { Fmp4Splitter, videoCodecOf } from "#lib/ts/fmp4.js";
import { KeyGate } from "#lib/ts/key-gate.js";
import { MkvSplitter } from "#lib/ts/mkv.js";
import { BUSY, NO_FORMAT } from "#lib/ts/playback.js";
import {
  type ServiceVideo,
  type Transport,
  undecodableReason,
} from "#lib/types.js";

import { cardIdOf } from "./agent-cards";
import { placesOfService, serviceChannel } from "./agent-channels";
import type { Place } from "./agent-order";
import {
  captionFeed,
  CaptionFlush,
  type CaptionOut,
  captionOutput,
  type CaptionShown,
  CaptionText,
  dataFeed,
  NO_SUBTITLE,
  peekPmt,
  PMT_WAIT,
  programSpec,
  PsiHead,
  rawCaptionArgs,
  textFrame,
  TrackList,
  worthLogging,
} from "./captions";
import {
  chasePlan,
  chaseReadHeld,
  type ChaseResume,
  followFile,
  recordedSec,
  resumeFrom,
  resumePlan,
  tlvStart,
  tsFileHead,
} from "./chase";
import { config } from "./config";
import { scrambledLiveNotice } from "./contracts";
import { AutoStartWatch, DataBroadcast } from "./databroadcast";
import { orm } from "./db";
import { type Held, holdUse } from "./device-use";
import { liveDevices, queuePressure } from "./encode-choice";
import { CPU } from "./encode-room";
import { aribServiceId, deinterlace } from "./encoder";
import { followOnAir } from "./epg";
import { emit, type Yielded } from "./events";
import { pruneExpired } from "./expiring";
import {
  type HwDevice,
  hwEncode,
  lacksExtradata,
  type LiveHw,
  liveHw,
  liveHwArgs,
  nvencBusy,
} from "./hwenc";
import { softwareRungs, type UseForm } from "./live-load";
import { MmtLive, type MmtOut } from "./live-mmt";
import { tunerOf, yieldedTo } from "./live-yield";
import { measureYield } from "./measure-signals";
import {
  InputGaps,
  PACE_CHECK,
  PaceMeter,
  SpeedMeter,
  timedInput,
  VideoLength,
} from "./pace";
import { PmtWatch } from "./pmt-watch";
import { liveWatching } from "./ranking-watch";
import {
  broadcastDecided,
  learnBroadcast,
  recordedBroadcast,
  recordedMedia,
} from "./recorded-broadcast";
import { recordingSize } from "./recording-io";
import { hasVideo, programs, recordings, services } from "./schema";
import { LastingScramble, mediaPids } from "./scramble";
import { settings } from "./settings";
import { chunks, endInput, lines, sideOutput } from "./stream";
import { perDevice, transcodeRoom } from "./transcode";
import {
  openWhenFree,
  pinGone,
  type StreamUse,
  TransportChangedError,
  TuneError,
  TunerBusyError,
  tunersOf,
} from "./tuner";
import { HLG_TO_SDR, UHD_HEIGHT } from "./uhd";
import { type Connection, openConnections } from "./ws";

/**
 * セッションのエンコード方式。画面が選ぶのは LiveCodec だけで、`audio` は外から使う API
 * (`/api/services/<id>/live?audio=only`) の**音声だけ**。映像も字幕もエンコードせず、AAC の fMP4 を出す
 */
type StreamCodec = LiveCodec | "audio";

/**
 * エンコード方式。**方式は見ている人が選ぶ** (`LiveCodec`)。
 *
 * どのエンコード方式でも共通なのはここ。それぞれの中身は `videoArgs` / `audioArgs`。
 *
 * - `-fflags nobuffer` は**付けない** (下の「入力の解析で読んだぶんを捨てさせない」)
 * - `-probesize` … **開いてから映像が出るまでの待ちの、削れる部分。**
 *   渡す前に 1 局へ絞ってあるが、**字幕まで見つけさせる**ので 100KB 採る
 *   (下の「局を名指しで選ぶ」に実測)
 * - `-frag_duration` … 0.05 秒ぶんずつ moof/mdat を出す。既定では ffmpeg が
 *   数秒溜めてから出すので、その場でライブでなくなる
 * - `-copyts` は**付けない**。付けると放送の絶対時刻が mp4 の muxer まで届き、
 *   あれが 0 に詰め直すので受け側から見た 0 の意味が分からなくなる。
 *   付けないと ffmpeg が入力で 1 回だけ 0 に寄せ、**その寄せが字幕の出力にも
 *   同じだけ効く**。映像と字幕が同じ物差しに乗る (`captions.ts` に実測)
 *
 * ## コマごとに切らない
 *
 * `frag_every_frame` にすると、**映像だけ・音声だけの塊が交互に並ぶ**。
 * mp4 の多重化はトラックごとにコマの来る間隔が違うためで、受け側の MSE は
 * その 1 つ 1 つを別の区切りとして扱う。結果、映像と音声が別々に並べ直されて、
 * 映像は絶えず引っかかり、音はずれる。時間で切れば 1 つの塊に両方入る。
 *
 * **どこまで細かくできるかは音声のコマが決める。** AAC は 1024 標本 = 48kHz で
 * 約 21ms、Opus は 20ms なので、どちらでも同じところに下限がある。それより
 * 短く切ると音声の入らない塊が出る。実機で数えた
 * 「塊あたりのトラック数」(2.00 が両方入っている状態):
 *
 *     0.20 秒 → 毎秒 6 個  1.93      0.05 秒 → 毎秒 21 個  1.94
 *     0.10 秒 → 毎秒 11 個 1.93      0.033 秒→ 毎秒 32 個  1.94
 *                                  0.016 秒→ 毎秒 64 個  1.74 ← 崩れる
 *
 * 0.05 秒を採る。0.033 秒でも保つが、音声のコマ (21ms) に近すぎる。
 *
 * ## 入力の解析で読んだぶんを捨てさせない
 *
 * `-fflags nobuffer` を付けると、ffmpeg は入力の解析 (`-probesize`) の間に読んだパケットを
 * 取っておかずに捨てる。**その間に放送の I フレームが来ていると、それも捨てて次の GOP
 * (約 0.5 秒先) を待つ。** 解析は 100KB 読むので、開いた位置によっては (調べたときは約 1 割の回)
 * 最初の映像が 0.45〜0.5 秒遅れていた。
 *
 * 合成の TS (1080i の MPEG-2・GOP 0.5 秒) を実時間で流し込み、最初の moof が出るまでを
 * 8 回ずつ測った。
 *
 *     I フレームが先頭から 40ms     付けると 781〜803ms   外すと 270〜291ms
 *     I フレームの位置がばらばら  どちらも約 300〜710ms (I フレームまでの距離 + 約 240ms)
 *
 * **外しても遅れは増えない。** 1 秒ぶんの映像が出そろう時刻はどちらも 1031〜1131ms で、
 * 捨てずに取っておいたぶんは、出てくるのが早まるだけ。遅れを詰めるのは放送そのままで送る経路
 * (`src/lib/raw`) の仕事で、エンコードする経路は開くまでの速さを採る
 *
 * ## `-flags low_delay` は付けない
 *
 * `-i` より前に書くと**エンコーダではなくデコーダに効く**。放送の MPEG-2 には
 * B フレームがあるので、この指定を受けたデコーダは表示順ではなく**デコード順**で
 * フレームを出す。結果、1 枚進んでは戻るように見える。
 *
 * 実測 (NHK総合の高校野球・本物の 60i): 隣り合うコマの差が交互に大小し、
 * その比は 2.17。外すと 1.11 に落ち、元の素材のフィールドを直に測った
 * 値 (1.02) に並ぶ。エンコーダ側の遅れは `-tune zerolatency` で抑える。
 *
 * **インタレ解除には録画と同じフィルタを使う** (`encoder.deinterlace`)。放送は 1080i
 * なので、デコードせずにブラウザへ渡すと動きのある場面が櫛状になる。録画と違って
 * コマ数は 60 から始める (下の `-vf` の説明)。
 *
 * ## 字幕も同じ ffmpeg から受ける。**出力を 2 つ持つ**
 *
 * 映像は `pipe:1` に fMP4、字幕は `pipe:3` に Matroska (デコードせずに写したもの。
 * [captions.ts](captions.ts) の `captionOutput`)。**時刻を揃えるにはこうするしか
 * なかった**。理由と実測は captions.ts の冒頭。引き換えに、字幕を選び直すと映像ごと起こし直しになる。
 *
 * **`-loglevel` は下げない。** 選べる字幕は入力の見出しから読み取っていて
 * (`TrackList`)、あれは info で出る。騒がしいぶんは読む側で落とす (`watch`)。
 * 数字の進み具合だけは要らないので `-nostats` で止める。
 *
 * ## 局を名指しで選ぶ。**渡す前にも絞る**
 *
 * **1 つの物理チャンネルに複数の局が入っている。** `0:v:0` は「最初に見つけた
 * 映像」でしかないので、MX2 を選んでも MX1 の映像が出うる。実機の T26 を調べると
 * 局が 4 つ (Eテレ1/2/3 と**ワンセグ**) 並んでいて、ワンセグは 320x180 の H.264 で、
 * それを選んでしまうこともある。`0:p:<局>:v:0` なら選んだ局の中から選ぶ。
 *
 * **名指しだけでは足りない。** ffmpeg はその局を `-probesize` のぶん読む間に
 * 見つけられなければ、**そのまま終了する**。実機の tvk (T15) は tvk1/2/3 +
 * ワンセグ + データで、局ごとに 14 本以上のストリームがあり、400KB では
 * 読み切れずに失敗して終了していた。
 *
 *     Failed to set value '0:p:24632:v:0' for option 'map': Invalid argument
 *
 * わざと probesize を下げて、その T15 で測ったもの (3 回ずつ):
 *
 *     probesize  20KB   丸ごと 0/3 通る    1 局に絞る 3/3
 *     probesize  50KB   丸ごと 0/3 通る    1 局に絞る 3/3
 *     probesize 120KB   丸ごと 1/3 通る    1 局に絞る 3/3
 *     probesize 400KB   丸ごと 3/3 通る    1 局に絞る 3/3
 *
 * **渡す前に 1 局へ絞れば 20KB でも通る。** 録画と同じ `ServiceFilter` を通すだけで、
 * ffmpeg が受け取るのは局が 1 つだけの TS になる。局を探す仕事が消える。
 *
 * 映像だけをエンコードしていた頃は 20KB まで下げてあった。6 回ずつ測った差は次のとおり。
 *
 *     100KB   最短 474ms  中央 839ms  (6/6 通る)
 *      20KB   最短 441ms  中央 752ms  (6/6 通る)
 *
 * **中央値の差はばらつき** (放送の GOP 待ち 0〜501ms) で、**最短どうしの
 * 33ms が固定の費用**。いまは 100KB に戻してある。**字幕まで見つけさせる**
 * ので、映像だけのときの値では足りない (字幕だけを別の ffmpeg で取っていた
 * 頃も 100KB を使っていた)。33ms は、字幕が丸ごと出ないことと引き換えにできる
 * 額ではない
 *
 * 名指し (`0:p:<局>`) はそのまま残す。絞ったものに万一違う局が入っていたら、
 * **黙って別の局を映すより、そこで落ちるほうがいい**。
 *
 * ## 多重音声
 *
 * 「多重音声」と呼ばれるものは 2 通りある。**どちらも、エンコードするときに 1 本へ決める。**
 *
 * - **デュアルモノ** … 音声は 1 本で、左に主音声・右に副音声 (ARIB STD-B32)。
 *   そのままステレオにすると両方同時に鳴るので、選ばれた側を両耳へ配り直す
 *   (`pan`)。**録画と同じ見分け方** (`arib.ts` の `DUAL_MONO`)。録画は左右を
 *   2 トラックに分けるが、こちらは出す音声トラックが 1 つなので片方を採る
 * - **複数の音声** … 音声そのものが 2 本以上入っている (解説放送など)。
 *   `-map` で何本目かを名指しする
 *
 * 選べるものを組み立てるのは `arib.audioTracks`。**画面には平らな一覧に見せる**。
 * 見ている人にとってはどちらも「音声を選ぶ」1 つの操作でしかない。
 *
 * @param program 放送が名乗っている番号 (`NowPlaying.program`)。0 以下なら
 *   最初に見つけた映像
 * @param audio どの音声を、どちら側で出すか
 * @param caption 何本目の字幕を出すか。**null なら字幕の出力を付けない**。
 *   字幕を持たない放送で字幕を求めると ffmpeg は組み立ての時点で失敗して終了するので、
 *   そうと分かったらこちらで再エンコードする (`Session.runEncode`)
 * @param hw GPU でエンコードするならその経路 (`hwenc.liveHw`)。null ならソフトウェア (`videoArgs`)
 * @param rung 回線に合わせて下げた段 (`#lib/rungs.ts`)。0 なら下げない
 * @param half エンコードが遅れたので 30 コマにするか (`videoArgs` の `half`。`Session` の `lighten`)
 * @param side 字幕を書き出す先 (`stream.sideOutput` の `url`)
 * @param transport 伝送の形式。`tlv` (4K の局) の入力は denpa が詰め替えた fMP4 (`live-mmt.ts`) で、局は 1 つ、字幕は入っていない
 *   (字幕は denpa が TTML から作る)。映像は縮めて SDR にする (`uhdVideoArgs`)
 * @param video 放送の映像のコーデック (`#lib/live-choice.ts` の `BroadcastCodec`)。`hevc` の TS (TS に HEVC を入れて送る 4K の局) は、
 *   `hevc` なら映像を写し (`HEVC_COPY`)、ほかのコーデックなら 4K の局と同じく縮めて SDR にする (`uhdVideoArgs`)
 * @param silent 映像も音声も無い局 (データ放送だけの局) か (`Session.silent`)。true なら TS を読まずに無音を流す (`silentArgs`)
 */
export function encodeArgs(
  program: number,
  audio: AudioTrack,
  codec: StreamCodec = "h264",
  caption: number | null = 0,
  hw: LiveHw | null = null,
  rung: Rung = 0,
  half = false,
  side = "pipe:3",
  transport: Transport = "ts",
  video: BroadcastCodec = broadcastCodec(transport),
  silent = false,
): string[] {
  if (silent) return silentArgs(rung);
  const uhd = transport === "tlv";
  const copy = copiesVideo(transport, video, codec);
  const picture =
    codec === "audio"
      ? null
      : copy
        ? HEVC_COPY
        : video === "hevc"
          ? uhdVideoArgs(codec, hw, rung, half)
          : videoArgs(codec, hw, true, rung, null, half);
  // 4K の局の fMP4 には番組の番号が無い (局は 1 つだけ)
  const from = uhd ? "0" : programSpec(program);
  return [
    "-hide_banner",
    // 字幕の出力が名前付きパイプ (Windows) でも、あるかを確かめさせない (`stream.sideOutput`)
    "-y",
    // 数字の進み具合だけ止める。`-loglevel` は下げられない (上の説明)
    "-nostats",
    // `-fflags nobuffer` は付けない。解析の間に読んだ I フレームを捨てて次の GOP を待つ (上の説明)
    // 1 局に絞ってあるが、字幕まで見つけさせるぶん要る (上の説明)。映像を写すときは多く読む (`HEVC_COPY_PROBE`)
    "-probesize",
    copy ? HEVC_COPY_PROBE : "100000",
    // GPU デバイスを開く。デコードから GPU なら `-hwaccel` もここ (入力より前でないと効かない)
    ...(picture?.input ?? []),
    "-i",
    "pipe:0",
    // 音声だけなら映像はエンコードしない (StreamCodec)
    ...(picture !== null
      ? [
          /*
           * インタレ解除 (上の説明)。**ライブは 60 コマから始める。** エンコードが遅れたとき (`half`) と
           * 段 1〜3 は 30 コマ (`videoArgs`)。録画は本編映像から実測して 30 に落とすことがあるが
           * (`encoder.measureSmoothMotion`)、ライブは映像が来る前に決めないといけない。60 に倒しておけば
           * 動きは落ちない (アニメで無駄が出るだけ)。映像を写すときはフィルタを付けない (ffmpeg は写す映像にフィルタを指定すると止まる)
           */
          ...(copy ? [] : ["-vf", picture.filter]),
          "-map",
          `${from}:v:0`,
          /*
           * **コマ数の上限を指定しておく。**
           *
           * `-probesize` を大きくは取らないので、ffmpeg は入力でコマ数を読み切れず、
           * 時間の刻み (90kHz) から**でたらめな値**を起こすことがある。x264 はそのまま
           * 受けるが、**SVT-AV1 はエラーにする**。
           *
           *     Svt[error]: Instance 1: The maximum allowed frame rate is 240 fps
           *     [libsvtav1] Error setting encoder parameters: bad parameter
           *
           * 実機で probesize を 20KB まで下げて AV1 を選ぶと 0/3、この上限を付けると 3/3 通った。
           *
           * **固定 (`-r`) ではなく上限 (`-fpsmax`) にする。** 固定すると、放送が
           * 本当に 59.94p だったとき (720p の局) にコマを落とす。上限なら、
           * まともな値のときは何も起きず、でたらめな値のときだけ抑える。
           *
           * 値はインタレ解除の出方そのままで、29.97 のインタレのフィールドを
           * 起こすので 59.94。映像を写すときはエンコーダが無いので付けない
           */
          ...(copy ? [] : ["-fpsmax", "60000/1001"]),
          ...picture.encoder,
        ]
      : []),
    // 何本目の音声か。複数入っている放送では 0 が主とは限らない。データ放送が選んだ音声 (`N:es`) は PMT を見ずに受けるので、
    // 無い ES なら音声無しで続ける (`?`。番組が替わって ES が減った直後など。ffmpeg を落とさない)
    "-map",
    `${from}:a:${audio.stream}${broadcastTrack(audio.id) === undefined ? "" : "?"}`,
    ...panArgs(audio),
    ...audioArgs(codec, rung),
    "-f",
    "mp4",
    "-movflags",
    // 映像を写すときは、moov を最初の映像のパケットを見てから書く (`HEVC_COPY_PROBE`)。
    // SPS・PPS を extradata に出さないエンコーダ (V4L2 M2M) も同じ (`hwenc.lacksExtradata`)
    copy || (picture !== null && lacksExtradata(hw?.way))
      ? "+empty_moov+default_base_moof+delay_moov"
      : "+empty_moov+default_base_moof",
    // 0.05 秒ぶんずつ。これ以上細かくすると音声の入らない塊が出る (上の説明)
    "-frag_duration",
    "50000",
    "-flush_packets",
    "1",
    "pipe:1",
    // **2 つ目の出力。** 字幕をそのまま、映像と同じ物差しの時刻付きで出す
    ...(caption === null || picture === null || uhd
      ? []
      : captionOutput(from, caption, side)),
  ];
}

/**
 * **無音の音声を作る lavfi の入力** (`silentArgs`・観る画面の `playback.audioOnlyArgs`)。周波数 0 の `sine` は 0 だけを出す。
 * `anullsrc` はイメージの ffmpeg に組んでいないので、組んである `sine` を使う (Dockerfile の `--enable-filter`)
 */
export const SILENCE = "sine=frequency=0:sample_rate=48000";

/**
 * **映像も音声も無い局 (データ放送だけの局) のライブの ffmpeg** (`encodeArgs` の `silent`)。TS は読まず、無音の AAC を実時間で
 * (`-re`) 音声だけの fMP4 にする。画面は音声だけの局と同じく受け取り (黒い画面のまま)、データ放送は TS から denpa が分けて送る (`Session.tap`)。
 * 無音の時刻は放送の時刻と結び付かないが、データ放送は時刻を合わせずに描く (docs/stream.md)
 */
function silentArgs(rung: Rung = 0): string[] {
  return [
    "-hide_banner",
    "-y",
    "-nostats",
    "-re",
    "-f",
    "lavfi",
    "-i",
    SILENCE,
    "-map",
    "0:a",
    ...audioArgs("audio", rung),
    "-f",
    "mp4",
    "-movflags",
    "+empty_moov+default_base_moof",
    "-frag_duration",
    "50000",
    "-flush_packets",
    "1",
    "pipe:1",
  ];
}

/**
 * **ffmpeg で映像を写すか** (`encodeArgs`)。TS に HEVC を入れて送る 4K の局 (`video` が `hevc`) の `hevc` だけ。
 * 4K の局 (`tlv`) の `hevc` も写すが、ffmpeg を通さずに denpa が詰め替える (`Session.runMmt`)
 */
export function copiesVideo(
  transport: Transport,
  video: BroadcastCodec,
  codec: StreamCodec,
): boolean {
  return transport === "ts" && video === "hevc" && codec === "hevc";
}

/**
 * **TS に HEVC を入れて送る 4K の局の `hevc`。映像はエンコードせずに写す** (docs/stream.md「TS で送る 4K の局」)。
 * コンテナ内のタグは `hvc1` (Safari は `hev1` を受け取らない)。音声は AAC の LATM で、MSE は受け取らないので
 * H.265 と同じ AAC にエンコードする (`audioArgs`)。GPU も、その場で変換する本数の枠も使わない。その局の録画を観る画面 (`playback.tsTranscodeArgs`) も同じ
 */
export const HEVC_COPY: {
  readonly input: readonly string[];
  readonly filter: string;
  readonly encoder: readonly string[];
} = {
  input: [],
  filter: "",
  encoder: ["-c:v", "copy", "-tag:v", "hvc1"],
};

/**
 * **H.265 にエンコードするときのタグ。** ffmpeg には `hev1` で書かせ、サーバが `hvc1` にして配る (`mp4/hvc1.ts`。#3377)。
 * Safari は `hev1` を受け取らない (`#lib/live.ts` の `codecsFor`)
 */
const HEV1: readonly string[] = ["-tag:v", "hev1"];

/** ffmpeg の引数が `HEV1` を含むか (出力を `mp4/hvc1.ts` に通す) */
export function writesHev1(argv: readonly string[]): boolean {
  return argv.some((arg, i) => arg === HEV1[0] && argv[i + 1] === HEV1[1]);
}

/**
 * 映像を写すときの `-probesize` (バイト)。ffmpeg の既定と同じ 5MB。
 * 写すときは、mp4 のマルチプレクサが映像の大きさと VPS・SPS・PPS (`hvcC`) を読んでから書き始める必要がある。
 * 4K の HEVC は 1 局で約 33Mbit/s あり、エンコードするときの 100KB では 30ms ぶんにも足りず、頭出しできるコマを見ないまま
 * 読み終える (推定。実際の放送では測っていない)。5MB は 1 秒ぶんほどで、ffmpeg は映像の大きさが分かったところで読むのをやめる。
 * 読み切れなかったときのために、moov は最初の映像のパケットを見てから書く (`delay_moov`)
 */
const HEVC_COPY_PROBE = "5000000";

/** デュアルモノは片側だけを両耳へ。そのままだと左右から別の言語が同時に鳴る */
export function panArgs(audio: AudioTrack): string[] {
  if (audio.side === "main") return ["-af", "pan=stereo|c0=c0|c1=c0"];
  if (audio.side === "sub") return ["-af", "pan=stereo|c0=c1|c1=c1"];
  return [];
}

/**
 * 放送 (インタレ) のインタレ解除。**30 コマにするとき (`smooth` が false) は、そのあとで 29.97p にそろえる。**
 * `bwdif` の 1 コマずつの出し方はプログレッシブのコマをそのまま通すので、720p (59.94p) の局は 60 コマのままになる。
 * 1080i はもう 29.97p なので、そろえても何も変わらない
 */
function broadcastFilters(smooth: boolean): string[] {
  return smooth ? [deinterlace(true)] : [deinterlace(false), "fps=30000/1001"];
}

/**
 * 映像のエンコード方式。**見ている人が選べる** (`LiveCodec`)。
 *
 * ## H.264
 *
 * `-tune zerolatency` で B フレームを作らない (作ると必ず遅れる)。
 * **どの端末でも出る**ので、未対応の指示の受け皿 (`parseCommand`)。
 *
 * ## AV1
 *
 * 設計 (stream.md#前提) が最初から狙っていた方式。実機は HW エンコーダを持たない
 * (`ffmpeg -hwaccels` が空) が、**44 スレッドあるので間に合う**。同じ電波を
 * 40 秒ずつ通した実測 (1080i をデコードして 60 コマ/秒):
 *
 *     x264 veryfast   1 バイト目 729ms   エンコードできた尺 38.5 秒/41 秒
 *     AV1 preset 12   1 バイト目 1177ms  エンコードできた尺 39.1 秒/41 秒
 *
 * **確かなのは「実時間から遅れない」ことだけ** (エンコードできた尺が実時間に付いていっている)。
 * 立ち上がりは 0.45 秒ぶん遅い。
 *
 * **量は中身次第で、まだ何とも言えない。** どちらも品質を指定してエンコードしている
 * (ビットレートを決めていない) ので、出てくる量は場面で動く。実測も揃わなかった。
 *
 *     ある 40 秒   x264 3.3 Mbit/s   AV1 2.8 Mbit/s   ← AV1 が 15% 小さい
 *     別の 25 秒   x264 11.6 Mbit/s  AV1 11.4 Mbit/s  ← ほぼ同じ
 *
 * 音声は Opus に替える (`audioArgs`)。
 *
 * `lookahead=0` が要る。SVT-AV1 は既定で先を読むぶん貯めるので、付けないと
 * そのぶんの待ちがそのまま遅れになる。preset は 12。これより速い 13 はもう
 * 目に見えて粗く、遅い 10 は間に合わなくなる。
 *
 * **付けてもまだ溜め込む。** 電波が届いてから塊が出るまで H.264 の 0.24〜0.49 秒
 * に対し **1.1〜1.5 秒**。低遅延指定 (`pred-struct=1`) は
 * 実時間に間に合わなくなるので使えない。**AV1 を選ぶと放送の今から 1 秒ぶん
 * 離れる** (切り替えの画面には出していない)。
 *
 * ## GPU
 *
 * ライブのエンコーダに GPU を選んであれば、**GPU でエンコードする**。録画とは別に選ぶ (`liveHwChoice`)
 * (`hwenc.liveHw`。低遅延の引数とインタレ解除まで GPU に寄せる話は `hwenc.liveHwArgs`)。
 * 非力な機材 (Celeron J4125) では x264 ultrafast で 2 本目から追いつかなくなるため (issue #417)。
 * GPU が映像を 1 つも出さずに失敗したら、ソフトウェアで再エンコードする (`Session.runEncode`)
 *
 * ## H.265
 *
 * GPU があれば GPU で、無ければソフトウェアの x265 でエンコードする (`softwareArgs`。AV1 を再生できない端末にだけ)。ソフトウェアで流してよいかは選ぶ所
 * (`softwareEncodes`) が決め、引数を組む所は決めない。測る側が、測る前に全部の候補の引数を組むため (`encode-measure.ts`)。
 * コンテナ内のタグは、ffmpeg には `hev1` で書かせ、サーバが `hvc1` にして配る (`HEV1`)。
 * 音声は H.264 と同じ AAC (`audioArgs`)
 *
 * ## 録画をその場で変換するときも同じエンコード方法
 *
 * `/api/recordings/<id>/stream` (`server/playback.ts`) もここを使う。元がエンコード済み
 * (インタレ解除が済んでいる) なら `interlaced` を false にする。インタレ解除を挟まず、
 * GPU もデコードからは載せない (`full` は放送の MPEG-2 を GPU でデコードする経路)
 *
 * ## 回線に合わせて下げた段
 *
 * `rung` が 1〜3 なら、段の表 (`#lib/rungs.ts`) の高さ・30 コマ以下・ビットレートの上限で変換する (`rungVideo`)。
 * 0 なら上のとおり
 *
 * ## エンコードが遅れたときの 30 コマ (`half`)
 *
 * サーバのエンコードが実時間に追いつかないとき、段 0 の放送を 60 コマではなく 30 コマにする (`Session` の `lighten`)。
 * インタレ解除を 1 コマずつの出し方 (`bwdif=mode=send_frame`・`deinterlace_vaapi=rate=frame`・`vpp_qsv` の `rate=frame`) にするだけで、
 * エンコードするコマが半分になる。キーフレームは 1 秒ごとのまま (`-g 30`)。段 1〜3 はもともと 30 コマなので効かない
 *
 * @param fps 元のコマ数 (エンコード済みを ffprobe で読んだもの)。分からなければ null。段を下げるときだけ使う
 * @param half 段 0 の放送を 30 コマにするか (上の説明)
 * @returns `input` は `-i` より前、`filter` は `-vf` (無ければ空)、`encoder` は `-c:v` から
 */
export function videoArgs(
  codec: LiveCodec,
  hw: LiveHw | null,
  interlaced = true,
  rung: Rung = 0,
  fps: number | null = null,
  half = false,
): { input: string[]; filter: string; encoder: string[] } {
  if (rung !== 0) return rungVideo(codec, hw, interlaced, rung, fps);
  const smooth = !(half && interlaced);
  // キーフレームは放送 (60 コマ。半分に間引けば 30 コマ) で 1 秒ごと。合流の待ちはキーフレームの間隔で決まる。
  // エンコード済みの録画の変換 (`interlaced` が false) は元のコマ数に関係なく 60 コマごと
  const gop = smooth ? "60" : "30";
  if (hw !== null) {
    const gpu = liveHwArgs(
      interlaced ? hw : { ...hw, full: false },
      codec,
      null,
      !smooth,
    );
    return {
      input: gpu.input,
      // デコードから GPU なら CPU のインタレ解除は挟まない (挟むとフレームを GPU から CPU へ移すことになる)
      filter: (hw.full && interlaced
        ? gpu.filter
        : [...(interlaced ? broadcastFilters(smooth) : []), ...gpu.filter]
      ).join(","),
      // -g はソフトウェアと揃える
      encoder: [
        "-c:v",
        ...gpu.encoder,
        "-g",
        gop,
        ...(codec === "hevc" ? HEV1 : []),
      ],
    };
  }
  return {
    input: [],
    filter: interlaced ? broadcastFilters(smooth).join(",") : "",
    encoder: softwareArgs(codec, gop),
  };
}

/**
 * ソフトウェアでエンコードするときの `-c:v` から (上の説明)。`cap` は段を下げたときのビットレートの上限 (bit/s。`rungVideo`)。
 * 段 0 は null。H.264 の段 1〜3 は `rungX264` で、ここには来ない
 */
function softwareArgs(
  codec: LiveCodec,
  gop = "60",
  cap: number | null = null,
): string[] {
  if (codec === "av1") {
    /*
     * -g は H.264 と揃える。合流の待ちはキーフレームの間隔で決まる。段 1〜3 は同じ preset と `lookahead=0` に、録画と同じ crf 37 と
     * 段の上限を付ける (上限つきの crf。SVT-AV1 の `mbr`)。preset 12 は録画の preset 8 と画質が違い、画質は測っていない
     */
    return [
      "-c:v",
      "libsvtav1",
      "-preset",
      "12",
      ...(cap === null ? [] : ["-crf", "37", "-maxrate", String(cap)]),
      "-g",
      gop,
      "-svtav1-params",
      "lookahead=0",
    ];
  }
  if (codec === "hevc") {
    /*
     * **x265 は AV1 を再生できない端末のためのもの** (docs/encode.md)。x264 の段 0 と同じ考え方で、`-tune zerolatency` で
     * B フレーム・先読み・フレームのスレッドを切る。フレームのスレッドを切ると並列は行 (WPP) だけになり速さが落ちるが、
     * 戻すと遅れが数コマ増える。間に合うかは測った結果で決める。`open-gop=0` はキーフレームを IDR にするため
     * (共有しているライブに途中から入る人はキーフレームから受け取る)。`repeat-headers=1` はパラメータセットをキーフレームごとに
     * ストリームにも入れ、`mp4/hvc1.ts` が GPU と同じく `hvcC` を作り直せるようにする。`lookahead-slices=0` は、`-tune zerolatency` で先読みを切ってあり使わないもの。720p より低い段で x265 が切ると警告を出すため、先に切る。`log-level=warning` は info の数行を減らすため
     * (ライブは入力の情報を ffmpeg の info の出力から読む)。crf 28 は x265 の既定で、段 1〜3 だけ段の上限と組む
     */
    return [
      "-c:v",
      "libx265",
      "-preset",
      "ultrafast",
      "-tune",
      "zerolatency",
      "-x265-params",
      "open-gop=0:repeat-headers=1:lookahead-slices=0:log-level=warning",
      ...(cap === null
        ? []
        : ["-crf", "28", "-maxrate:v", String(cap), "-bufsize:v", String(cap)]),
      "-g",
      gop,
      ...HEV1,
    ];
  }
  /*
   * **H.264 は量を捨てて速さを採る。** AV1 と役割を分けてあり、あちらが
   * 「小さく」、こちらが「速く」。
   *
   * `ultrafast` は x264 がいちばん処理を省く設定。**画質は据え置き** (`-crf` を
   * 付けない = 既定の 23) なので、**出てくる映像は今までと同じ**で、量だけ増える。
   *
   * 実機で 6 回ずつ測ったもの。ばらつきは放送の GOP 待ち (0〜501ms) なので、
   * **短いほうの 2 つ**を見る。
   *
   *     veryfast  既定      最短 438ms  2 番目 535ms   2.5 Mbit/s  ← 前
   *     ultrafast 既定      最短 386ms  2 番目 429ms   8.2 Mbit/s  ← これ
   *     ultrafast crf 20    最短 524ms  2 番目 584ms  10.7 Mbit/s
   *     ultrafast crf 18    最短 478ms  2 番目 511ms  14.6 Mbit/s
   *     superfast crf 18    最短 599ms  2 番目 615ms   8.6 Mbit/s
   *
   * **画質を上げると必ず遅くなる。** 最初の 1 枚が太り、書き出すのに時間が
   * かかるため。`crf 14` は 35.9 Mbit/s で最短 586ms、本当の無劣化 (`-qp 0`)
   * に至っては 235.7 Mbit/s で 643ms だった。**速さが目的なら上げてはいけない。**
   *
   * ## 山は抑えない (`-maxrate` を付けない)
   *
   * 上の 8.2 Mbit/s は**動きの少ない場面での値**で、高校野球の中継を 25 分
   * 受けたときの平均は 14.5 Mbit/s だった (素の WebSocket で 2.3GB)。
   * `-maxrate 8M -bufsize 8M` を入れれば 8.4 Mbit/s まで削れる。**入れていない。**
   *
   * **ライブは宅内で見るもの**という前提で決めている。宅内なら帯域は余って
   * いて、削って得るものが無い一方、**削るのは動きの多い場面の映像**で、
   * いちばん要るところが荒れる。宅外や細い経路では、**段を下げる** (`rungVideo`。
   * 上限つきの crf) か **AV1 にする** (`LIVE_CODECS`。削るのではなく、同じ映像を小さく詰める)。
   *
   * **一度入れて、外して、戻して、また外した。** 「一瞬止まって遅延が増えて
   * いく」を流量の話だと見立てて入れたが、原因は受け側の貯め方だった
   * ([stream.md](../../../docs/stream.md#一瞬止まって遅延が増えていく))。そのあと実機で「映像だけ遅れる」が
   * 出たので流量を疑って戻したが、そちらは**デコード**の話で
   * (`player/core.svelte.ts` の `unslip`)、やはり山とは関係が無かった。
   * **2 回とも、症状から流量を疑ったのが外れている**
   */
  return [
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-tune",
    "zerolatency",
    "-g",
    gop,
  ];
}

/**
 * **回線に合わせて下げた段の映像** (`videoArgs` の `rung`。段の表は `#lib/rungs.ts`)。
 *
 * - **30 コマ以下にして縮める。** 放送 (インタレ) は `bwdif` を 1 コマずつの出し方 (`encoder.deinterlace(false)`) にして 29.97p にする。
 *   60 コマにするのに比べてエンコードが半分で、1 コマに使えるビットが倍になる。エンコード済み (インタレではない) は、元が 30 コマを
 *   超えるとき (60 コマでエンコードした録画) だけ `fps` で 29.97 に間引く。元が 30 コマ以下 (24 コマ・29.97 コマ) ならそのままのコマ数で
 *   縮める。同じコマを足して 29.97 にすると、エンコードが増えるうえに 1 コマに使えるビットが減る。元のコマ数が分からなければ
 *   29.97 にそろえる (60 コマのまま出すと、段の上限の中で 1 コマに使えるビットが半分になる)。
 *   高さは段の値、幅は縦横比を保って偶数にする (`scale=-2:H`)
 * - **キーフレームは 1 秒ごと** (`-g` に出すコマ数を丸めたもの。24 コマなら 24)。今の段 0 と同じ間隔で、共有しているライブに入る人の待ちも同じ
 * - **x264 は上限つきの crf** (`-crf 23 -maxrate T -bufsize T`。T は段のビットレート)。静かな場面は crf のぶんだけ小さく、
 *   動きの多い場面は回線に収まるように上限で抑える。preset は `veryfast`。`ultrafast` は CABAC とデブロックを切るので、
 *   低いビットレートでは粗さが目立つ。`-tune zerolatency` は段 0 と同じ (B フレームを作らない)
 * - **GPU** は段の上限を渡す (`hwenc.liveHwArgs` の `cap`)。デコードから GPU に載せる VA-API・QSV は GPU の上で縮め (`scale_vaapi`・`vpp_qsv`)、
 *   それ以外は CPU で縮めてから渡す
 * - **SVT-AV1 と x265 は段 0 の引数に段の上限を付ける** (`softwareArgs`)。引数はどのコーデックでも組み、ソフトウェアで流してよいかは
 *   選ぶ所 (`softwareEncodes`) が決める。コーデックの選び方は `rungCodec`
 */
function rungVideo(
  codec: LiveCodec,
  hw: LiveHw | null,
  interlaced: boolean,
  rung: Exclude<Rung, 0>,
  fps: number | null,
): { input: string[]; filter: string; encoder: string[] } {
  const spec = RUNG_SPECS[rung];
  const bps = spec.videoKbps * 1000;
  // 元のコマ数のまま出すか (エンコード済みで、元が段のコマ数以下)
  const keep = !interlaced && fps !== null && fps > 0 && fps <= spec.fps;
  const gop = ["-g", String(keep ? Math.max(1, Math.round(fps)) : spec.fps)];
  const cpu = [
    ...(interlaced
      ? broadcastFilters(false)
      : keep
        ? []
        : [`fps=${spec.fps * 1000}/1001`]),
    `scale=-2:${spec.height}`,
  ];
  if (hw !== null) {
    const full = hw.full && interlaced;
    const gpu = liveHwArgs({ ...hw, full }, codec, {
      height: spec.height,
      bps,
    });
    return {
      input: gpu.input,
      filter: (full ? gpu.filter : [...cpu, ...gpu.filter]).join(","),
      encoder: [
        "-c:v",
        ...gpu.encoder,
        ...gop,
        ...(codec === "hevc" ? HEV1 : []),
      ],
    };
  }
  return {
    input: [],
    filter: cpu.join(","),
    encoder:
      codec === "h264" ? rungX264(bps, gop) : softwareArgs(codec, gop[1]!, bps),
  };
}

/** 段を下げた変換のソフトウェアの H.264 (`rungVideo` の説明。上限つきの crf) */
function rungX264(bps: number, gop: string[]): string[] {
  return [
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-tune",
    "zerolatency",
    "-crf",
    "23",
    "-maxrate:v",
    String(bps),
    "-bufsize:v",
    String(bps),
    ...gop,
  ];
}

/**
 * **4K の局の映像** (`encodeArgs` の `video` が `hevc`)。入力は放送の HEVC (2160p・59.94 コマ・10 ビット・HLG) を詰め替えた fMP4 (`tlv`) か、
 * HEVC が入った TS (TS で送る 4K の局)。
 *
 * - **TS で送る 4K の局も、MPEG-2 の局のインタレ解除と GPU のデコードを通さない。** 通していた頃は、VA-API の経路が
 *   `Error reinitializing filters` で止まり、ソフトウェアに切り替わっていた (issue #2729。10 ビットのコマを `deinterlace_vaapi` と
 *   8 ビットのエンコーダに渡していたためと見ている。推定)
 * - **縮めてから SDR に直す** (`HLG_TO_SDR`)。段 0 は 1080p、段 1〜3 は段の高さ。色を直すのは縮めたあと (画素が 1/4 で済む)。
 *   ライブは 8 ビットで出す決まり (`softwareArgs`・GPU) のまま
 * - インタレ解除は要らない (プログレッシブ)。段 0 は 60 コマ、遅れたとき (`half`) と段 1〜3 は 29.97 コマに間引く
 * - デコードは CPU。GPU でエンコードするときも、縮めて直したものを渡す (`liveHwArgs` の `full` を外す)。
 *   HEVC 10 ビットの 4K を実時間でデコードできるかはサーバの CPU で決まり、遅れたら今の決まり (`lighten`) で軽くする
 * - エンコーダは TS の局と同じ (段 0 はソフトウェアの x264 か SVT-AV1、段 1〜3 は上限つきの x264 か SVT-AV1)。4K の局は
 *   ソフトウェアの AV1 を段 1〜3 で選ばない (`softwareFits`) が、引数を組む所でもコーデックを取り違えない。H.265 にはエンコードしない
 *   (4K の局の `hevc` は詰め替えだけ。`#lib/live-choice.ts` の `BroadcastCodec`)
 */
export function uhdVideoArgs(
  codec: LiveCodec,
  hw: LiveHw | null,
  rung: Rung,
  half: boolean,
): { input: string[]; filter: string; encoder: string[] } {
  if (codec === "hevc")
    throw new Error("4K の局の映像は H.265 にエンコードしません");
  const spec = rung === 0 ? null : RUNG_SPECS[rung];
  const smooth = spec === null && !half;
  const gop = smooth ? "60" : "30";
  const cpu = [
    ...(smooth ? [] : ["fps=30000/1001"]),
    `scale=-2:${spec?.height ?? UHD_HEIGHT}`,
    ...HLG_TO_SDR,
  ];
  const cap =
    spec === null ? null : { height: spec.height, bps: spec.videoKbps * 1000 };
  if (hw !== null) {
    const gpu = liveHwArgs({ ...hw, full: false }, codec, cap, !smooth);
    return {
      input: gpu.input,
      filter: [...cpu, ...gpu.filter].join(","),
      encoder: ["-c:v", ...gpu.encoder, "-g", gop],
    };
  }
  // 段 1〜3 は `rungVideo` と同じく、H.264 は上限つきの x264、AV1 は SVT-AV1 に段の上限を付ける
  if (cap !== null)
    return {
      input: [],
      filter: cpu.join(","),
      encoder:
        codec === "h264"
          ? rungX264(cap.bps, ["-g", gop])
          : softwareArgs(codec, gop, cap.bps),
    };
  return {
    input: [],
    filter: cpu.join(","),
    encoder: softwareArgs(codec, gop),
  };
}

/**
 * 段を下げた変換のコーデックをどこでエンコードできるか (`rungCodec` の `pick`)。GPU ならその経路、ソフトウェアなら `"software"`、
 * 使えなければ null
 */
type RungWay = LiveHw | "software" | null;

/** 段を下げた変換のコーデックの選び方 (`rungCodec`) */
export interface RungChoice {
  /** 下げた段 */
  rung: Rung;
  /**
   * 端末が送ってきた再生できるコーデック (`parsePlayable`)。送っていなければ null で、ソフトウェアの H.265 を選ばない (`softwareFor`)。
   * 省けば `rungCodec` に渡した並び
   */
  stated?: readonly LiveCodec[] | null;
  /** 残りに数えないもの (先回りしただけのセッション。録画を観る画面では、抜ける今の変換も) */
  except?: readonly Held[];
  /** 同じ局・同じ段・そのコーデックのセッションがもう動いているか (共有すれば何も使わない)。録画を観る画面は省く */
  shared?: (codec: LiveCodec) => boolean;
  /** どこでエンコードできるかの引き方。テストで差し替えるときだけ渡す */
  pick?: (codec: LiveCodec, interlaced: boolean, rung: Rung) => RungWay;
}

/**
 * **段を下げた変換のコーデック。** `autoOrder` (エンコード済みの順。AV1 → H.265 → H.264) のうち、端末が再生できて (`playable`)、
 * 変換の残りのある GPU でエンコードできるか、ソフトウェアでエンコードしてよくて (`softwareFor`) CPU に残りがあるか同じセッションが
 * もう動いている、最初のもの (`roomyLiveHw`)。無ければ H.264 (残りのある GPU か、ソフトウェア。`rungVideo`)。
 *
 * 回線が細いときの話なので、同じ画質で小さい順に採る。RK3588 なら AV1 はエンコードできないので飛ばし、端末が H.265 を
 * 再生できれば hevc_rkmpp、できなければ h264_rkmpp になる。GPU が録画とライブで埋まっていれば、AV1 と H.265 は飛ばす
 * (空きの無い GPU を選ぶと、段を下げられないか 503 になる)。残りは `except` を除いて見る
 */
export function rungCodec(
  playable: readonly LiveCodec[],
  interlaced: boolean,
  choice: RungChoice,
): LiveCodec {
  const pick =
    choice.pick ??
    ((codec: LiveCodec, progressive: boolean, rung: Rung) =>
      roomyLiveHw(codec, progressive, rung, {
        except: choice.except ?? [],
        playable: choice.stated === undefined ? playable : choice.stated,
        shared: choice.shared,
      }));
  for (const codec of autoOrder("encoded")) {
    if (
      playable.includes(codec) &&
      pick(codec, interlaced, choice.rung) !== null
    )
      return codec;
  }
  return "h264";
}

/**
 * **ライブで段を下げるときのコーデック** (選局の `attend`、HTTP の `viewing.askedFormat`)。MPEG-2 の局は放送 (インタレ) の `rungCodec`。
 * 4K の局 (`broadcast` が `hevc`。TLV と、TS で送る局) は H.265 にエンコードしないので `playable` から外し (`uhdVideoArgs`)、
 * プログレッシブとして選ぶ。端末が 4K の HEVC を再生できても、段を下げるなら AV1 か H.264 に移る
 */
export function liveRungCodec(
  playable: readonly LiveCodec[],
  broadcast: BroadcastCodec,
  choice: RungChoice,
): LiveCodec {
  return broadcast === "hevc"
    ? rungCodec(
        playable.filter((codec) => codec !== "hevc"),
        false,
        choice,
      )
    : rungCodec(playable, true, choice);
}

/**
 * **TS で送る 4K の局と PMT で分かったあとのコーデック** (`Session.runEncode`)。4K の局として出せないものを選び直す。
 *
 * - 段を下げた H.265 と、GPU に載らない段を下げた AV1 は、4K の局として段を下げるコーデックに選び直す (`liveRungCodec`)。
 *   4K の局の H.265 は放送の HEVC を写すもので段を下げられず、ソフトウェアの AV1 は 4K の局で使わない (`softwareFits`)
 * - GPU に載らない段 0 の AV1 は、端末が H.264 を再生できるか分からない (`playable` が null) か再生できるなら H.264。
 *   H.264 を再生できない端末には AV1 のまま (今までどおりソフトウェアの SVT-AV1)
 *
 * `playable` が null (端末が送っていない) なら、段を下げたものも H.264。追っかけ (`live` が false) とほかの形式はそのまま。
 * `gpu` はテストで差し替えるときだけ渡す
 */
export function hevcTsCodec(
  codec: StreamCodec,
  rung: Rung,
  live: boolean,
  playable: readonly LiveCodec[] | null,
  choice: Omit<RungChoice, "rung" | "stated"> = {},
  gpu: (codec: LiveCodec) => boolean = (c) =>
    liveHwAvailable(c, false) !== null,
): StreamCodec {
  if (!live || (codec !== "hevc" && codec !== "av1")) return codec;
  if (codec === "av1" && gpu("av1")) return codec;
  if (rung !== 0)
    return liveRungCodec(playable ?? [], "hevc", {
      ...choice,
      rung,
      stated: playable,
    });
  if (codec === "av1" && (playable === null || playable.includes("h264")))
    return "h264";
  return codec;
}

/**
 * 端末が再生できるコーデック (`tune`・`chase` の `playable`、HTTP の `?playable=`)。配列でも `,` 区切りでもよい。
 * ほかの値は捨てる。**省かれたら null** (分からない)。null のままソフトウェアの H.265 を選ばない所 (`softwareFor`) に渡し、
 * 段を下げるコーデックを選ぶ所にはリクエストされたコーデックと H.264 で埋めて渡す (`playableOr`)
 */
export function parsePlayable(value: unknown): LiveCodec[] | null {
  const listed = Array.isArray(value)
    ? value
    : typeof value === "string" && value !== ""
      ? value.split(",").map((item) => item.trim())
      : null;
  if (listed === null) return null;
  const known = listed.filter(
    (item): item is LiveCodec =>
      item === "h264" || item === "hevc" || item === "av1",
  );
  return [...new Set(known)];
}

/** 端末が送ってこなかった再生できるコーデックを、リクエストされたコーデックと H.264 で埋める (H.264 はどの端末でも再生できる) */
export function playableOr(
  playable: readonly LiveCodec[] | null,
  codec: LiveCodec,
): LiveCodec[] {
  return playable === null
    ? [...new Set([codec, "h264" as const])]
    : [...playable];
}

/**
 * **段を下げたライブのセッションに要る枠** (`transcode.ts`)。段 0 と、もう動いている同じ段のセッションに入るとき (`shared`) は
 * 使わない (`NO_SLOT`)。段 1〜3 を新しくエンコードするときは 1 本ぶん取り (`hold`。ふつうは `holdTranscode`)、どこにも残りが無ければ null。
 * 段 0 のライブは枠を取らない (断らない)
 */
export function rungSlot(
  rung: Rung,
  shared: boolean,
  hold: () => Slot | null,
): Slot | null {
  if (rung === 0 || shared) return NO_SLOT;
  return hold();
}

/**
 * **段を下げた新しいエンコードの枠をどう取るか** (`attend`)。枠を取る前に決める。いったん抜けてから取れなかった、
 * を起こさないため (抜けると映像が切れ、今の段にも戻れない)。
 *
 * - `hold` … 同じ段を共有するか、枠が空いている。そのまま取る
 * - `leave` … 空いていないが、観ているのが自分だけのセッションから移り、抜ければ空く (`afterLeaving`)。抜けてから取る
 * - `stay` … 空かない。段を下げずに今のまま
 *
 * @param room いま空いている本数 (`transcode.transcodeRoom`)
 * @param afterLeaving 今のセッションから抜けたときに空いている本数。抜けられない (ほかの人も観ている) なら null
 */
export function rungPlan(o: {
  shared: boolean;
  room: number;
  afterLeaving: number | null;
}): "hold" | "leave" | "stay" {
  if (o.shared || o.room > 0) return "hold";
  if (o.afterLeaving !== null && o.afterLeaving > 0) return "leave";
  return "stay";
}

/**
 * **このコーデックと段を、ソフトウェアで流せるか** (測った結果で決まり、CPU とメモリの残りは見ない)。
 * メニューと自動に並べるもの (`liveRealtime`。GPU に載るもののあとに並べる) はこれだけを見る。いま始めてよいかは、始める所が CPU の残りで決める (`transcodeRoom`)。
 *
 * - H.264 はいつも真
 * - AV1・H.265 は、1080i の MPEG-2 を変換するとき (`interlaced`) だけ。4K の局とエンコード済みの録画は偽 (測ったのは 1080i の MPEG-2 で、
 *   HEVC・AV1 をデコードする重さは入っていない)
 * - 測った結果で使える段 (`live-load.softwareRungs`。設定の「詳しく」と同じ決まり)。H.265 は「使わない」を選んでおらず、
 *   同じ段で AV1 を GPU かソフトウェアで出せる段だけ
 *
 * `devices` はテストで差し替えるときだけ渡す
 */
export function softwareFits(
  codec: LiveCodec,
  rung: Rung,
  interlaced: boolean,
  devices: HwDevice[] = hwEncode().devices,
): boolean {
  if (codec === "h264") return true;
  if (!interlaced) return false;
  return softwareRungs(
    codec,
    devices,
    () => liveHwAvailable("av1", true, devices) !== null,
  ).usable.has(rung);
}

/**
 * **このコーデックをソフトウェアでエンコードしてよいか。** H.264 はいつも、AV1 は段 0 ならいつも (今までの SVT-AV1。速さは見ない)、
 * ほかは流せると測った段だけ (`softwareFits`。段を下げた AV1 と H.265)。使えないものは GPU が失敗してもソフトウェアに切り替えず、
 * そこで止めて失敗した方式を覚える (`Session.runEncode`・`server/playback.ts` の `withFallback`)
 */
export function softwareEncodes(
  codec: LiveCodec,
  rung: Rung,
  interlaced: boolean,
): boolean {
  return (
    codec === "h264" ||
    (codec === "av1" && rung === 0) ||
    softwareFits(codec, rung, interlaced)
  );
}

/**
 * **この端末へ、このコーデックをソフトウェアでエンコードして送ってよいか。** `softwareEncodes` に、H.265 なら端末が AV1 を再生できない
 * (`playable` に AV1 が無い) ことを足したもの。`playable` が分からない (null) ときはソフトウェアの H.265 を選ばない。
 * AV1 を再生できる端末にソフトウェアの H.265 を出さないため (そのときは H.264)。段を下げるコーデック (`rungCodec`)、
 * 枠を取る場所 (`transcodePlaces`)、GPU が失敗したときのソフトウェアへの切り替え (`Session.runEncode`・`withFallback`) が読む
 */
export function softwareFor(
  codec: LiveCodec,
  rung: Rung,
  interlaced: boolean,
  playable: readonly LiveCodec[] | null,
): boolean {
  if (!softwareEncodes(codec, rung, interlaced)) return false;
  return codec !== "hevc" || (playable !== null && !playable.includes("av1"));
}

/**
 * **この設計で新しくソフトウェアで流すようにしたものか** (段を下げた AV1 と H.265)。始める前に CPU の残りと、録画のエンコードを
 * 先にするか (`encode-choice.queuePressure`) を見る。H.264 と段 0 の AV1 は今までどおり見ない
 */
function newSoftware(codec: StreamCodec, rung: Rung): boolean {
  return codec === "hevc" || (codec === "av1" && rung !== 0);
}

/**
 * 音声のエンコード方式。**AV1 と組むときは Opus。**
 *
 * 設計 (stream.md#前提) が狙っていた組み合わせで、**録画と同じ扱い**でもある
 * (`encoder.ts` は前から `libopus -b:a 256k`)。同じ音質なら AAC より小さく、
 * ブラウザは MSE で受け取れる (Chromium で `av01…,Opus` を確かめ済み。codecs の書き方は `codecsFor`)。
 *
 * **256k は放送に合わせた値。** 元の放送が AAC 256kbps なので、録画側は
 * そこへ揃えてある。ライブだけ 192k で低かったのを、こちらへ寄せる。
 *
 * H.264 は AAC のまま。**どの端末でも出る**ための方式なので、
 * 音声まで新しいものに替える理由が無い。
 *
 * どちらも 2ch に落とす。デュアルモノの配り直し (`-af pan=…`) はこの手前で
 * 効いているので、ここへ来るのは既に「出したい音」1 本ぶん
 *
 * **回線に合わせて下げた段 (`rung` が 1〜3) は 96k** (`#lib/rungs.ts` の `RUNG_AUDIO_KBPS`)。256k は 2.4 Mbit/s の回線の 1 割を使う
 */
export function audioArgs(codec: StreamCodec, rung: Rung = 0): string[] {
  const rate = rung === 0 ? "256k" : `${RUNG_AUDIO_KBPS}k`;
  return codec === "av1"
    ? ["-c:a", "libopus", "-b:a", rate, "-ac", "2"]
    : ["-c:a", "aac", "-b:a", rate, "-ac", "2"];
}

/**
 * 「放送休止」と読める番組名。
 *
 * 番組表にそう書いてある局は、**電波そのものを止めていることがある**。
 * 実機の NHK総合 (T27) は保守の晩に停波していて、その間の選局は必ず
 * 同期しない。同じ NHK でも Eテレ (T26) は休止中も搬送波を出したままで、
 * 一度も同期に失敗していない (48 時間の記録)
 */
const RESTING = /休止|停波|放送終了/;

/**
 * いま放送休止なら、明ける時刻 (ms)。そうでなければ null。
 *
 * **番組表に書いてあることしか見ない。** 電波の有無は測れないので、
 * 使えなかったときの言い換えにだけ使う (`whyNotTuned`)
 */
function resting(serviceId: number): number | null {
  if (!Number.isFinite(serviceId)) return null;
  const program = orm()
    .select({ name: programs.name, end_at: programs.end_at })
    .from(programs)
    .where(airingAt(serviceId))
    .get();
  if (program === undefined || !RESTING.test(program.name)) return null;
  return program.end_at;
}

/**
 * 使えなかったことを、**画面に出す言葉にする。**
 *
 * エージェントが返した理由 (「電波が来ていないか、その周波数に放送がありません」) は
 * 言い切りとしては正しいが、**アンテナや配線を疑わせる文面**になる。放送そのものが
 * 止まっているだけのときは、そうと言えるほうがいい。denpa は番組表を持っていて、
 * エージェントは持っていないので、言い換えられるのはこちらだけ。
 *
 * **言い換えるのは「同期しなかった」ときだけ。** チューナーが塞がっていたときや
 * ffmpeg が失敗して終了したときに「放送休止です」と出すと、今度は誤った理由を出すことになる
 *
 * @param why エージェントから返ってきた理由
 * @param until 放送休止が明ける時刻 (ms)。休止でなければ null
 */
export function whyNotTuned(why: string, until: number | null): string {
  if (until === null || !why.includes("同期しませんでした"))
    return "選局できませんでした";
  // プロセスの TZ は Asia/Tokyo (`server/library.ts`)
  const clock = new Date(until).toLocaleTimeString("ja-JP", {
    hour: "2-digit",
    minute: "2-digit",
  });
  return `いまは放送休止です (${clock} まで)`;
}

/**
 * **名指し (デバッグ用。docs/agent.md「デバッグ用の名指し」) の選局を断られたときの文面。** ほかのチューナーに替えないので、
 * エージェントの理由と、自動に戻す場所を出す。名指しのチューナーが一覧にもう無ければ、画面が自動に戻す (`unpin`)
 *
 * @param reason エージェントが返した理由。読めなければ `whyNotTuned` の文面
 * @param gone 名指しのチューナーがエージェントの一覧に無い
 */
export function pinnedNotTuned(
  pin: string,
  reason: string,
  gone: boolean,
): string {
  return gone
    ? `ライブのチューナーに選んだ ${pin} が見つからないため、自動に戻しました`
    : `ライブのチューナーに選んだ ${pin} で選局できませんでした。${reason}。設定の「その他」で「自動」に戻せます`;
}

/**
 * **ライブの選局で、エージェントの答えを待つ上限 (ms)。** エージェントは TS が 30 秒届かなければ自分で選局を終えて理由を返す
 * (`TunerPool.FirstTsWait`)。同期しなかったときに別のチューナーで選局し直すぶん (同期の待ちは機材によって 5〜15 秒) を足しても収まる長さ。
 * エージェントが答えを返さないまま止まっても、画面を「読み込み中」のままにしない
 */
const LIVE_ANSWER_WAIT = 60_000;

interface Viewer {
  /** 送り先。WebSocket の視聴者は Connection、HTTP の視聴者は映像か字幕だけを流すエンドポイント (`sessionStream`・`liveCaptions`) */
  connection: Pick<Connection, "send"> & Partial<Pick<Connection, "congested">>;
  /** init を渡したか。渡す前に中身を送っても MSE は捨てる */
  ready: boolean;
  /** 画面から送るのを止める指示を受けているか (`{ type: 'hold' }`。追っかけを元の TS で受けているときだけ効く) */
  held?: boolean;
  /** データ放送を出しているか。**求めた人にだけ配る** */
  wantsData: boolean;
  /**
   * **脇から字幕かデータ放送だけ受け取っている** (アプリ向けの字幕とデータ放送のエンドポイント。`liveCaptions`・`liveData`)。
   * いてもセッションを終える判断には数えない。映像を観ている人がいなくなったら、字幕やデータ放送のためだけに
   * チューナーを使い続けない。終えたら `ended` を伝えて閉じさせる
   */
  side?: boolean;
  /** 字幕の第何言語を出すか (1〜8)。省けば第 1 言語。**その人の選んだもの**で、局を変えても続く */
  language?: number;
  /**
   * 詰まって映像の塊を捨てたあと、次のキーフレームまで渡さない係 (`hand`)。捨てていなければ undefined
   */
  resume?: KeyGate | undefined;
}

/**
 * 字幕を持っていないと分かった局。**同じ間違いを繰り返さないため。**
 *
 * 字幕を出させた ffmpeg は、その放送に字幕が無いと**組み立ての時点で失敗して終了する**。
 * 映像も出ない。1 回目は字幕なしで再エンコードして繋ぐが (`Session.runEncode`)、覚えて
 * おかないと選局のたびに 2 回起こすことになる。
 *
 * **番組が変われば付くことがある**ので、しばらくしたら忘れる
 */
const captionless = new Map<number, number>();
/** 4K の型に収まらない局 (8K) の映像の codec (`Session.learnVideo`)。4K の局は入れない */
const broadcastVideos = new Map<number, string>();
/** `captionless`・`gpuFailed` を忘れるまで (ms)。番組の変わり目より短く採る */
const FORGET = 15 * 60_000;

/** 覚えてから `FORGET` が過ぎていないか */
function remembered<K>(memo: Map<K, number>, key: K): boolean {
  const at = memo.get(key);
  return at !== undefined && Date.now() - at < FORGET;
}

/**
 * **エンコードが遅れたので軽くしたもの** (`Session` の `lighten`)。
 *
 * - `half` … 段 0 の放送を 30 コマにした (`videoArgs` の `half`)
 * - `gpu` … ソフトウェアから GPU に移した (GPU を 1 回試した。また失敗してソフトウェアに戻っても、もう試さない)
 */
export interface Light {
  half: boolean;
  gpu: boolean;
}
type LightStep = keyof Light;

/**
 * GPU のエンコーダを開く前に、止めたエンコーダの測定 (`encode-measure.ts`) が終わるのを待つ上限 (ms)。
 * 殺した ffmpeg はふつう 1 秒かからずに終わる。ドライバで固まっても、ライブを開かないままにしない
 */
export const MEASURE_YIELD_WAIT = 3_000;

/** 遅れがこれだけ続いたら軽くする (ms)。画面の断り書き (`adapt.ts` の `ENCODE_LAG`) より長く、1 回の重さでは動かない */
export const LIGHT_LAG = 5_000;
/** 軽くしたものを、作り直した次のセッションへ受け継ぐ期限 (ms)。画面がリクエストし直すまでの間 */
const LIGHT_CARRY = 30_000;
/**
 * セッションの目印 (`key`) → 軽くしたもの。次のセッションが作られたら消す。
 * 受け取られないまま期限を過ぎたもの (作り直す前に観る人がいなくなった) は、次に預けるときに捨てる
 */
const lightened = new Map<string, { light: Light; at: number }>();

/** 作り直す前のセッションが、軽くしたものを次のセッションへ預ける */
export function keepLight(id: string, light: Light, now = Date.now()): void {
  pruneExpired(lightened, (held) => held.at + LIGHT_CARRY, now);
  lightened.set(id, { light, at: now });
}

/** 新しいセッションが、預けられた軽くしたものを受け取る (1 回だけ)。無い・期限 (`LIGHT_CARRY`) を過ぎたなら null */
export function takeLight(id: string, now = Date.now()): Light | null {
  const held = lightened.get(id);
  lightened.delete(id);
  return held !== undefined && now - held.at < LIGHT_CARRY ? held.light : null;
}

/**
 * **次に何を軽くするか。** 順に 60 コマ → 30 コマ (段 0 だけ。段 1〜3 はもう 30 コマ)、ソフトウェア → GPU (同じコーデックを
 * GPU でエンコードできるときだけ)。どれも済んでいれば null (断り書きだけ)。
 * 30 コマを先にするのは、コーデックとエンコーダを替えずに済み、GPU が失敗する心配が無いため。
 * `gpuReady` は GPU でエンコードできるか (`liveHwAvailable`。振り分けの順は進めない)。GPU に移せるときだけ呼ぶ
 */
export function nextLight(o: {
  codec: StreamCodec;
  rung: Rung;
  light: Light;
  software: boolean;
  gpuReady: () => boolean;
}): LightStep | null {
  if (o.codec === "audio") return null;
  if (o.rung === 0 && !o.light.half) return "half";
  if (o.software && !o.light.gpu && o.gpuReady()) return "gpu";
  return null;
}

/** 軽くしたときに観ている人へ送るもの。断り書きを先に、そのあと全員にリクエストし直させる (`restart`) */
export function lightNotices(step: LightStep): Notice[] {
  return [{ type: "notice", message: LIGHT_NOTE[step] }, { type: "restart" }];
}

/**
 * セッションのエンコードの速さ (`Pace.speed`)。放送そのまま (エンコードしない) と音声だけは null。
 * 速さは出した映像の長さで測る (`pace.ts` の `VideoLength`) ので、映像の無い音声だけでは 0 になり、画面が
 * 「サーバのエンコードが追いつかないため、再生が止まります」を出していた (手元で 0.25 Mbit/s に絞って音声だけにしたとき)
 */
export function encodeSpeed(
  raw: boolean,
  codec: StreamCodec,
  measure: () => number | null,
): number | null {
  return raw || codec === "audio" ? null : measure();
}

/**
 * **エンコードの遅れを数えて、軽くするかを決める** (`Session.lighten`)。時刻と速さは引数で受け取る (単体で確かめられる)。
 * 速さが `ENCODE_SLOW` (`#lib/rungs.ts`。画面と同じ値) を切ったまま `LIGHT_LAG` 続いたら、1 回だけ答えを返す。
 * 0 は画面 (`adapt.ts`) と同じく測れていない値とみなす (映像のトラックを読めない init では 0 になる)。
 * 速さを測る窓の中でチューナーから届かない間があった (`gap` が `SOURCE_GAP` 以上) ときも数え直す。届かない間は ffmpeg が
 * 出すものも止まるので速さが下がるが、軽くしても直らない (数えていた頃は、チューナーが途切れても 30 コマへ作り直していた)
 *
 * - `{ step, light }` … 軽くする。`light` は受け継がせるもの (`keepLight`)
 * - `"heavy"` … 遅れているが、これより軽くできない (書き残すだけ)
 * - null … まだ何もしない
 */
export class EncodeLag {
  private slowSince: number | null = null;
  private decided = false;

  /** ffmpeg を起こし直した。前の ffmpeg の遅れは数えない */
  reset(): void {
    this.slowSince = null;
  }

  tick(
    now: number,
    speed: number | null,
    state: Parameters<typeof nextLight>[0],
    gap: number | null = null,
  ): { step: LightStep; light: Light } | "heavy" | null {
    if (this.decided) return null;
    if (!encodeSlow(speed) || (gap ?? 0) >= SOURCE_GAP) {
      this.slowSince = null;
      return null;
    }
    this.slowSince ??= now;
    if (now - this.slowSince < LIGHT_LAG) return null;
    this.decided = true;
    const step = nextLight(state);
    if (step === null) return "heavy";
    return { step, light: { ...state.light, [step]: true } };
  }
}

/**
 * GPU でライブをエンコードできなかった経路と、その時刻。**しばらくはソフトウェアでエンコードする** (`pickLiveHw`)。
 *
 * 落ちる GPU は選局のたびに落ちるので、覚えておかないと毎回「GPU で起こして失敗して
 * 再エンコードする」ぶん待たせ、毎回断り書きを出すことになる。ドライバや素材が変われば
 * 通ることもあるので、字幕と同じくしばらくしたら忘れる
 */
const gpuFailed = new Map<string, number>();
/** GPU デバイスを使う順番。録画と同じく、セッションごとに先頭のデバイスを入れ替える (`hwenc.hwChain`) */
let liveTurn = 0;

/** GPU からソフトウェアに切り替えたときに画面へ出す一行 */
const GPU_GAVE_UP =
  "GPU でエンコードできないため、ソフトウェアでエンコードしています";
/** NVENC の同時に開ける数を超えて失敗したとき (`hwenc.nvencBusy`)。覚えないので、次の選局はまた GPU から試す */
const GPU_BUSY =
  "GPU が同時にエンコードできる数を超えたため、ソフトウェアでエンコードしています";

/**
 * H.265 を GPU でエンコードできずに失敗したときの文面。画面はこれを受けると H.265 をやめて次の形式に替える
 * (`player/core.svelte.ts`。文面は見ず、H.265 をリクエストしていて失敗したことで決める)
 */
const HEVC_GAVE_UP = "H.265 を GPU でエンコードできませんでした";
/** 段を下げた AV1 を GPU でエンコードできずに失敗したときの文面 (`Session.runEncode`) */
const AV1_GAVE_UP = "AV1 を GPU でエンコードできませんでした";
/**
 * 追っかけの段を下げた H.265 を、開いたあとで 4K の局の録画と分かって止めたときの文面 (`Session.runEncode`)。
 * 画面は「。ほかの形式に切り替えました」を足して出し、H.265 を外してリクエストし直す
 */
const UHD_RUNG_HEVC = "4K の録画は H.265 のまま画質を下げられません";

/** 映像も音声も無い録画 (データ放送だけの局) の追っかけを断る文面 (`openChase`)。録り終えれば観る画面で観られる */
const NO_MEDIA_CHASE =
  "映像も音声も無い録画は追っかけ再生できません。録画が終わると観られます";

/**
 * **局の映像・音声・字幕がスクランブルされたまま届いていないかを、これだけのパケットずつ数えて決める** (`Session.tap`。`LastingScramble`)。
 *
 * カードが鍵を返さない局 (未契約) は、ずっとスクランブルされたまま届く。それを ffmpeg に渡すと、局の ES を読み取れずに
 * `Failed to set value '0:p:201:s:0' for option 'map'` で失敗して終了する (BS10プレミアムをケーブルで受けたときに実機で出た)。
 * 復号できる局でも、選局したての数百パケットはスクランブルされたまま届くことがあるので、先頭の 500 個だけでは決めない
 * (本番の地上波で、無料の局を「契約されていない」として止めた)。500 個は BS の 1 局で 0.05 秒ほど
 */
const SCRAMBLE_PACKETS = 500;
/**
 * スクランブルされたまま届くのがこれだけ続いたら、スクランブルされたままと決める (ミリ秒)。エージェントは鍵を受け取れなかった ECM を
 * 2 秒ほどたってから問い合わせ直す (`Descrambler.RetryPackets`) ので、それより長くする。未契約の局は、たいてい ffmpeg がこれより先に失敗して終了し、
 * そこで決まる (`SCRAMBLE_LEAST`)。ffmpeg を通さない放送のままの経路では、未契約の局を止めるまでにこの長さがかかる
 */
const SCRAMBLE_LASTING_MS = 3000;
/** ffmpeg が決まる前に終了したら、いちばん新しく数えたぶんがここまであれば決める (契約の復号テストと同じ 50 個) */
const SCRAMBLE_LEAST = 50;

/** ffmpeg が局の映像・音声を指定できなかったときの行 (`Failed to set value '0:p:1032:v:0' for option 'map'`) */
const MAP_FAILED = /Failed to set value '[^']*:([va]):\d+\??' for option 'map'/;

/**
 * **ffmpeg が局の映像か音声を見つけられずに失敗した行か。** 見つけられなかったほうを返す。字幕 (`:s:`) は
 * 字幕なしで起こし直すので、ここでは見ない (`NO_SUBTITLE`)
 */
export function missingMedia(line: string): "映像" | "音声" | null {
  const kind = MAP_FAILED.exec(line)?.[1];
  return kind === "v" ? "映像" : kind === "a" ? "音声" : null;
}

/** `missingMedia` のときに画面へ出す文 */
export function missingMediaMessage(kind: "映像" | "音声"): string {
  return `この局の放送から${kind}を見つけられなかったため、映像を出せませんでした`;
}

function hwKey(codec: StreamCodec, hw: LiveHw): string {
  return `${codec}:${hw.way.device}:${hw.way.kind}:${hw.full}`;
}

/**
 * このセッションを GPU でエンコードするか。ライブの選び方 (`encode-choice.liveDevices`。手で選んだ `liveHwChoice` か、
 * 測った結果で実時間に間に合う GPU。録画の `hwChoice` は見ない) と試しのエンコード (`hwenc.liveHw`)、最近落ちたか。
 * 追っかけと録画のその場の変換 (`server/playback.ts`) も使う。元がエンコード済みなら `interlaced` を false
 * (デコードからは GPU に載せない。`videoArgs`)。`devices` はテストで差し替えるときだけ渡す
 */
export function pickLiveHw(
  codec: LiveCodec,
  interlaced = true,
  devices: HwDevice[] = hwEncode().devices,
): LiveHw | null {
  return findLiveHw(codec, interlaced, liveTurn++, devices);
}

/**
 * **ライブで H.265 を出せるか。** ライブの選び方で GPU に載っていて最近落ちていないか、ソフトウェアの x265 で段 0 を流せる
 * (`softwareFits`) とき。画面のメニューと「自動」(`viewing.viewingOptions`)、HTTP の `codec=hevc` (`viewing.askedFormat`) が使う。
 * 順番 (`liveTurn`) は進めない
 */
export function liveHevc(devices: HwDevice[] = hwEncode().devices): boolean {
  return (
    liveHwAvailable("hevc", true, devices) !== null ||
    softwareFits("hevc", 0, true, devices)
  );
}

/**
 * **ライブでその場でエンコードできるコーデック。GPU に載るものが先で、ソフトウェアはそのあと。** それぞれの中はエンコード済みの順
 * (`autoOrder("encoded")`。AV1 → H.265 → H.264)。GPU は、ライブの選び方で GPU に載って最近落ちていないもの。ソフトウェアは、
 * 段 0 を流せるもの (`softwareFits`。H.264 はいつも)。
 * GPU を先にするのは、CPU を録画のエンコードに残すため。ソフトウェアの SVT-AV1 は 1 本だけで測ると間に合っても、録画のエンコードと並ぶと遅れる
 * (issue #3615。Intel N100 で QSV の H.265・H.264 より前に SVT-AV1 を並べ、メニューに AV1 だけが出た)。
 * CPU の残りは見ない (メニューが残りで揺れず、残りが無いときも動いている同じセッションに入れるため)。
 * 先頭がコーデックのメニューに並ぶ候補 (`#lib/live-choice.ts` の `shownCodec`・`hiddenCodecs`。`viewing.viewingOptions` が渡す)。
 * 外と互換モードの「自動」も、この並びの順に選ぶ (`autoCodec`)。順番 (`liveTurn`) は進めない。`devices` はテストで差し替えるときだけ渡す
 */
export function liveRealtime(
  devices: HwDevice[] = hwEncode().devices,
): LiveCodec[] {
  const order = autoOrder("encoded");
  const gpu = order.filter(
    (codec) => liveHwAvailable(codec, true, devices) !== null,
  );
  const software = order.filter(
    (codec) => !gpu.includes(codec) && softwareFits(codec, 0, true, devices),
  );
  return [...gpu, ...software];
}

/**
 * **4K の局でその場でエンコードできるコーデック** (`liveRealtime` の 4K の局の並び)。GPU に載る AV1・H.264 と、ソフトウェアの H.264。
 * 4K の局はソフトウェアの AV1 を使わず (`softwareFits`)、H.265 にはエンコードしない (`uhdVideoArgs`)。画面は AV1 が GPU か
 * ソフトウェアかを区別できないので、サーバが並びを分けて渡す (`viewing.viewingOptions` の `uhdCodecs`)
 */
export function uhdRealtime(
  devices: HwDevice[] = hwEncode().devices,
): LiveCodec[] {
  return autoOrder("encoded").filter(
    (codec) =>
      codec === "h264" ||
      (codec === "av1" && liveHwAvailable(codec, false, devices) !== null),
  );
}

/**
 * **GPU でエンコードできるかだけを見る** (`liveCodec`・遅れたときに軽くするかの判定 `lighten`・観る画面の `playback.missingStart` など)。
 * `pickLiveHw` と同じ決め方だが、順番 (`liveTurn`) は進めない。見るたびに進めると、実際に起こすエンコードの GPU の振り分けがずれる
 */
export function liveHwAvailable(
  codec: LiveCodec,
  interlaced = true,
  devices: HwDevice[] = hwEncode().devices,
): LiveHw | null {
  return findLiveHw(codec, interlaced, 0, devices);
}

/** `pickLiveHw` と `liveHwAvailable` の中身。`turn` は同じ種類の GPU が複数あるときの振り分けの順 */
function findLiveHw(
  codec: LiveCodec,
  interlaced: boolean,
  turn: number,
  devices: HwDevice[],
): LiveHw | null {
  return usableHw(
    codec,
    interlaced,
    liveHw(codec, turn, liveDevices(codec, devices)),
  );
}

/** 見つけた経路を入力に合わせ (エンコード済みならデコードからは GPU に載せない)、最近落ちていなければ返す */
function usableHw(
  codec: LiveCodec,
  interlaced: boolean,
  found: LiveHw | null,
): LiveHw | null {
  if (found === null) return null;
  const hw = interlaced ? found : { ...found, full: false };
  return liveHwFailed(codec, hw) ? null : hw;
}

/** 数える場所 (`transcode.ts`)。GPU ならデバイスの path、ソフトウェアなら CPU */
function placeOf(hw: LiveHw | null): string {
  return hw?.way.device ?? CPU;
}

/**
 * **そのデバイスでライブのエンコードができるか。** ライブの選び方で使ってよい GPU (`encode-choice.liveDevices`) に入っていて、
 * 試しのエンコードが通り、最近落ちていないとき。できなければ null
 */
function hwOn(
  codec: LiveCodec,
  interlaced: boolean,
  path: string,
): LiveHw | null {
  const device = liveDevices(codec).find((d) => d.path === path);
  if (device === undefined) return null;
  return usableHw(codec, interlaced, liveHw(codec, 0, [device]));
}

/**
 * **変換を始められる場所の候補、順に。** ライブと同じ順 (ライブの選び方で使ってよい GPU を `turn` から回した順 → ソフトウェア)。
 * ソフトウェアは、その端末へそのコーデックと段をソフトウェアで送ってよいときだけ (`softwareFor`)。段を下げた AV1 と H.265 は、
 * 録画のエンコードを先にしている間 (`queuePressure`) は CPU を候補に入れない
 */
function transcodePlaces(
  codec: LiveCodec,
  rung: Rung,
  interlaced: boolean,
  turn: number,
  playable: readonly LiveCodec[] | null,
): { place: string; hw: LiveHw | null }[] {
  const devices = liveDevices(codec);
  const out: { place: string; hw: LiveHw | null }[] = [];
  for (let i = 0; i < devices.length; i++) {
    const device = devices[(turn + i) % devices.length]!;
    const hw = hwOn(codec, interlaced, device.path);
    if (hw !== null) out.push({ place: hw.way.device, hw });
  }
  if (
    softwareFor(codec, rung, interlaced, playable) &&
    !(newSoftware(codec, rung) && queuePressure())
  )
    out.push({ place: CPU, hw: null });
  return out;
}

/** 段を下げた変換の残りを見るときのコーデック・段・1080i か (`transcode.transcodeRoom` の `form`) */
function rungForm(
  codec: LiveCodec,
  rung: Rung,
  interlaced: boolean,
): { codec: LiveCodec; rung: Rung; interlaced: boolean; use: "transcode" } {
  return { codec, rung, interlaced, use: "transcode" };
}

/**
 * **段を下げた変換をどこでエンコードするかを、残りのある場所から選ぶ** (`rungCodec` の既定)。残りのある GPU、無ければソフトウェアで
 * 送ってよくて (`transcodePlaces`) CPU に残りがあるか同じセッションがもう動いていれば `"software"`。
 * どこにも残りが無ければ残りで選ばない (使える最初の GPU)。選び方が替わると、同じ段のセッションを共有できなくなるため
 * (断るかは `attend` が決める)。順番 (`liveTurn`) は進めない
 */
function roomyLiveHw(
  codec: LiveCodec,
  interlaced: boolean,
  rung: Rung,
  o: {
    except: readonly Held[];
    playable: readonly LiveCodec[] | null;
    shared?: ((codec: LiveCodec) => boolean) | undefined;
  },
): RungWay {
  const form = rungForm(codec, rung, interlaced);
  const places = transcodePlaces(codec, rung, interlaced, 0, o.playable);
  const gpus = places.filter((p) => p.hw !== null);
  const roomy = gpus.find((p) => transcodeRoom(p.place, form, o.except) > 0);
  if (roomy !== undefined) return roomy.hw;
  if (
    (o.shared?.(codec) === true &&
      softwareFor(codec, rung, interlaced, o.playable)) ||
    (places.some((p) => p.hw === null) &&
      transcodeRoom(CPU, form, o.except) > 0)
  )
    return "software";
  return transcodeRoom(CPU, rungForm("h264", rung, interlaced), o.except) > 0
    ? null
    : (gpus[0]?.hw ?? null);
}

/** そのコーデックと段の変換を、あと何本始められるか (場所ごとの残りのいちばん大きいもの。`attend` の `rungPlan`) */
function transcodeRoomFor(
  codec: LiveCodec,
  rung: Rung,
  interlaced: boolean,
  except: readonly Held[],
  playable: readonly LiveCodec[] | null,
): number {
  let best = -Infinity;
  const form = rungForm(codec, rung, interlaced);
  for (const p of transcodePlaces(codec, rung, interlaced, 0, playable))
    best = Math.max(best, transcodeRoom(p.place, form, except));
  return best === -Infinity ? 0 : best;
}

/**
 * **変換の枠。** その場の変換・追っかけ・段を下げたライブが取る (`transcode.ts` の `transcode`)。`release` で返す (何度呼んでも 1 回だけ)。
 * `place`・`hw` は枠を取ったときに選んだ場所で、エンコードするときはそこを先に試す。`move` で、実際に使う場所へ数えた場所を移す
 * (重さは移した場所とコーデック・段で決め直す。`device-use.Held.move`)
 */
export interface Slot {
  /** 枠を取っているか (段 0 のライブ・共有するセッションは取らない) */
  readonly held: boolean;
  readonly place: string | null;
  /** 数えているもの (枠を取っていなければ null)。抜けたときの残りを出すのに使う (`attend`) */
  readonly own: Held | null;
  readonly hw: LiveHw | null;
  move(hw: LiveHw | null, form: UseForm): void;
  release(): void;
  /** 変換に譲る測定が終わるまで。GPU のエンコーダを開く前に待つ */
  settled: Promise<void>;
}

/** 枠を取らないもの (段 0 のライブ・共有するセッション) */
export const NO_SLOT: Slot = {
  held: false,
  place: null,
  hw: null,
  own: null,
  move: () => undefined,
  release: () => undefined,
  settled: Promise.resolve(),
};

/** 数えたもの (`device-use.holdUse`) を枠にする */
function slotOf(held: Held, hw: LiveHw | null): Slot {
  return {
    held: true,
    get place() {
      return held.place;
    },
    hw,
    own: held,
    move: (next, form) => held.move(placeOf(next), form),
    release: () => held.release(),
    settled: held.settled,
  };
}

/**
 * **変換の枠を 1 つ取る。** ライブと同じ順 (間に合う GPU → ソフトウェア) で、残り (`transcode.transcodeRoom`) のある場所を選んで数える。
 * どこにも残りが無ければ null (呼ぶ側が断る)。GPU の振り分けの順 (`liveTurn`) を進める。
 * `playable` は端末が送ってきた再生できるコーデック (送っていなければ null)。ソフトウェアを候補に入れるかに使う (`softwareFor`)
 */
export function holdTranscode(
  codec: LiveCodec,
  rung: Rung = 0,
  interlaced = true,
  playable: readonly LiveCodec[] | null = null,
  /** 数えないもの (`attend` の先回りしただけのセッション。`idleWarmUses`) */
  except: readonly Held[] = [],
): Slot | null {
  const form = rungForm(codec, rung, interlaced);
  const pick = transcodePlaces(
    codec,
    rung,
    interlaced,
    liveTurn++,
    playable,
  ).find((p) => transcodeRoom(p.place, form, except) > 0);
  if (pick === undefined) return null;
  return slotOf(
    holdUse(pick.place, "transcode", { codec, rung, interlaced }),
    pick.hw,
  );
}

/** しばらくソフトウェアにしている (`blameLiveHw` で覚えた) 経路か */
export function liveHwFailed(codec: StreamCodec, hw: LiveHw): boolean {
  return remembered(gpuFailed, hwKey(codec, hw));
}

/**
 * GPU でエンコードできなかった経路を覚える。しばらくは `pickLiveHw` がソフトウェアを返す。
 *
 * **同時に開ける数を超えて失敗しただけ (`busy`。`hwenc.nvencBusy`) なら覚えない。** GPU は壊れておらず、
 * 空けば通る。覚えると、ほかの選局まで 15 分ソフトウェアになる。失敗した 1 本だけがソフトウェアで続く。
 * 覚えたら true
 */
export function blameLiveHw(
  codec: StreamCodec,
  hw: LiveHw,
  busy: boolean,
): boolean {
  if (busy) return false;
  gpuFailed.set(hwKey(codec, hw), Date.now());
  return true;
}

/** 覚えた GPU の失敗を忘れる。設定で GPU を確かめ直したとき、直した GPU を次の選局から使えるように */
export function forgetLiveHwFailures(): void {
  gpuFailed.clear();
}

/** 放送の実時刻を配り直す間隔 (ms)。配り続ける理由は `Session.tellClock` */
const CLOCK_EVERY = 5_000;

/**
 * 放送の「いま・次」を、変わっていなくても番組表と突き合わせ直す間隔 (ms。`Session.tap`)。
 *
 * **番組表を集め直すと、写した p/f が予定の時刻で上書きされることがある** (同じ番組を
 * schedule が後から運んでくる)。p/f が次に変わるのを待つと、延長の間ずっと予定に戻ったままになる。
 * 突き合わせは番組 2 つぶんの主キー引きで、違っていなければ何も書かない
 */
const ON_AIR_EVERY = 60_000;

/** 通知・データ放送は JSON にして運ぶ */
function json(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

/**
 * 出す字幕の言語。**選んだ言語が載っていなければ第 1 言語**。前の番組で英語を選んだまま、英語の無い局へ
 * 移ったときに何も出なくならないように (画面は通知を見て選び直す)
 */
function pickLanguage(languages: CaptionLanguage[], wanted: number): number {
  return languages.length === 0 || languages.some((l) => l.index === wanted)
    ? wanted
    : 1;
}

/**
 * 選べる字幕の通知。**言語は受け取る人に出しているもの**なので、全員に同じものは送れない。
 * 言語がまだ分からない (字幕管理データが届いていない) ときは `languages` を省く
 */
function captionsNotice(
  tracks: CaptionTrack[],
  track: number,
  languages: CaptionLanguage[],
  language: number,
): Notice {
  return {
    type: "captions",
    tracks,
    track,
    ...(languages.length === 0 ? {} : { languages, language }),
  };
}

/**
 * 字幕だけを写す ffmpeg を起こす (`rawCaptionArgs`)。字幕は 4 本目の出力 (`stream.sideOutput`) に出て、`pipe` で受ける。
 * 標準出力には何も出さないはずだが、**汲まずに放っておくと詰まったときに止まる**ので読み捨てる
 */
function spawnCaptioner(
  program: number,
  track: number,
): { proc: ReturnType<typeof Bun.spawn>; pipe: ReadableStream<Uint8Array> } {
  const side = sideOutput();
  const proc = Bun.spawn(
    [config.ffmpeg, ...rawCaptionArgs(program, track, side.url)],
    { stdio: ["pipe", "pipe", "pipe", ...side.stdio] as never },
  );
  const pipe = side.read(proc as never);
  void (async () => {
    for await (const _ of chunks(proc.stdout as ReadableStream<Uint8Array>)) {
      // 読み捨てる
    }
  })().catch(() => undefined);
  return { proc, pipe };
}

/**
 * **開くまでの内訳** (セッションを作ってからのミリ秒)。最初の fMP4 が出たときに 1 行残す (`openingLine`)。
 * 放送のままの経路は、最初の TS を画面へ送ったときに残す (`rawOpeningLine`)。
 * エージェントの「送り出し」の行と合わせると、選局からブラウザに渡すまでを本番の記録で割れる
 * (docs/stream.md「開いてから映像が出るまでの内訳」)
 */
type Opening = {
  /** エージェントが選局を受けて応答を返した (`openWhenFree` が返った) */
  tuned?: number;
  /** エージェントから最初のバイトが届いた */
  firstByte?: number;
  /** 最初の fMP4 を出した ffmpeg を起こした */
  spawned?: number;
  /** その ffmpeg が init を出した */
  init?: number;
  /** その ffmpeg が最初の moof+mdat を出した */
  media?: number;
  /** 放送のままの経路で、局に絞った TS を最初に画面へ送った (`runRaw`) */
  sent?: number;
};

/** `Opening` の時刻を 1 項目にする。まだ来ていないものは `-` */
const openingMs = (ms: number | undefined) =>
  ms === undefined ? "-" : `${Math.round(ms)}ms`;

/** 開くまでの内訳の 1 行の、どの経路でも同じ前半 (選局と最初のバイト) */
const openingHead = (label: string, marks: Opening) =>
  `[live] ${label}: 開くまで 選局 ${openingMs(marks.tuned)} / 最初のバイト ${openingMs(marks.firstByte)} / `;

/** 開くまでの内訳の 1 行。`way` はエンコード方式 (`h264` / `hevc` / `av1` / `audio`、GPU ならその種類) */
export function openingLine(
  label: string,
  marks: Opening,
  way: string,
): string {
  return (
    openingHead(label, marks) +
    `ffmpeg ${openingMs(marks.spawned)} / init ${openingMs(marks.init)} / 最初の fMP4 ${openingMs(marks.media)} (${way})`
  );
}

/** 放送のままの経路の、開くまでの内訳の 1 行 (ffmpeg を起こさないので、映像の項目は最初の送信だけ) */
export function rawOpeningLine(label: string, marks: Opening): string {
  return `${openingHead(label, marks)}最初の送信 ${openingMs(marks.sent)} (放送のまま)`;
}

/**
 * **選局したエージェントのカードの番号を覚えて、観ている人に知らせる** (`Notice` の `card`。`Session.learnCard`)。
 * データ放送の `getIRDID` に渡すもの。待たずに選局を進め、分かったら知らせる
 */
export class CardNumber {
  /** いまのエージェントが復号に使うカードの番号。分からなければ null */
  id: string | null = null;

  constructor(
    /** エージェントにカードの番号を問い合わせる (`cardIdOf`) */
    private readonly lookup: (agent: number) => Promise<string | null>,
    /** 双方向がオンか (`settings().bmlNetwork`) */
    private readonly network: () => boolean,
    /** いま選局しているエージェント (`Session.agent`) */
    private readonly current: () => number | null,
    private readonly tell: (id: string) => void,
  ) {}

  /** エージェント `agent` で選局した。返す Promise は、応答を受けて知らせるか捨てるかを決めたところで解決する */
  learn(agent: number): Promise<void> {
    // 別のエージェントで選局し直したら、前のカードの番号は渡さない (取れなければ渡さないまま)
    this.id = null;
    // 双方向がオフなら知らせない。データ放送に渡すのは双方向がオンのときだけ (`DataBroadcast.svelte` の `cardId`)
    if (!this.network()) return Promise.resolve();
    return this.lookup(agent)
      .then((id) => {
        // 応答を待つ間に別のエージェントで選局し直していたら、古いほうは捨てる
        if (id === null || this.current() !== agent || id === this.id) return;
        this.id = id;
        this.tell(id);
      })
      .catch(() => undefined);
  }
}

class Session {
  private readonly viewers = new Set<Viewer>();
  /**
   * 放送の時計 (PCR) を、受け取った時刻と組にする ([ts/clock.ts](../ts/clock.ts))。
   *
   * **データ放送と違って、いつでも読みます。** 誰も見ていなくても 1 局ぶんの
   * TS は流れているし、読むのは PCR だけで安い。**受け取った時刻で組にする**
   * ので、ここより手前で溜めると、そのぶん遅れて見える
   */
  private readonly clock = new BroadcastClock();
  /**
   * 4K の局の時計 (`clockNotice`)。`pcr` は詰め替えた fMP4 の時刻 (秒)、`unixMs` は放送がそのコマを出す時刻 (MPU の提示時刻。NTP)。
   * ffmpeg に渡すときも同じ fMP4 なので、`start:` を引けばエンコードしたものの物差しになる
   */
  private mmtAnchor: Anchor | null = null;
  /** 絞ったあとを 188 バイトに切るもの。データ放送・時計・Hybridcast・EIT[p/f]・自動起動の指定・PMT の音声・スクランブルの判定・PAT と PMT (`psi`) で分け合う (`tap`) */
  private readonly packets = new PacketStream();
  /**
   * 入口の部品に自動起動の指定があるか (`tap`。ライブだけ)。PMT だけ読み、決まったときと変わったときに `autoStart` で知らせる。
   * 途中から入ってきた人には `add` で渡す
   */
  private autoStart: AutoStartWatch | null = null;
  /**
   * PMT の音声の ES の部品タグ (`tap`。ライブだけ)。**選べる音声の並びと本数はこれで決める** (`arib.audioTracks` の `pmt`)。
   * 番組表には載っていない副音声の ES が、PMT にだけあることがある。読むまでは null
   */
  private audioWatch: PmtAudioWatch | null = null;
  /** いまの PAT と PMT (`tap`。放送のままの経路だけ)。字幕を写す ffmpeg の入力の先頭に置く (`runRaw`) */
  private psi: PsiHead | null = null;
  /** ffmpeg が入力で 0 に寄せたぶん (秒)。`start:` から読み取る */
  private startPts = Number.NaN;
  /** `startPts` を読み取った時刻 (unix ms)。出力の時刻がどこまで進んだかの目安にする (`clockAt`) */
  private startAt = 0;
  /** 最後に時計を配った時刻 (`tellClock`) */
  private toldClockAt = 0;
  /**
   * いまの ffmpeg が映像の中身 (init の次の塊) を 1 つでも出したか。
   * **GPU からソフトウェアに切り替えてよいのは出す前だけ** (`runEncode`)。出したあとで落ちたのは GPU のせいとは限らない
   */
  private produced = false;
  /**
   * GPU からソフトウェアに切り替えたときの断り書き。**途中から入ってきた人にも渡す** (`add`)
   */
  private note: Notice | null = null;
  /**
   * ソフトウェアで再エンコードしている GPU の経路と、同時に開ける数を超えて失敗したか (`busy`)。
   * **ソフトウェアで映像が出たら** GPU のせいだったと決めて覚え、断り書きを出す (`blameGpu`)
   */
  private blame: { hw: LiveHw; busy: boolean } | null = null;
  /** いまの ffmpeg が、NVENC の同時に開ける数を超えたと出力したか (`hwenc.nvencBusy`) */
  private busy = false;
  /** 選べる字幕 (ffmpeg の入力の見出しから)。放送そのままの経路で字幕の ffmpeg を起こし直したら作り直す (`captions`) */
  private list: TrackList;
  private readonly aborter = new AbortController();
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  /** 最後に流した init。途中から入ってきた人に真っ先に渡す */
  private init: Uint8Array | null = null;
  /**
   * いま出ている字幕。**途中から入ってきた人に真っ先に渡す。**
   *
   * 字幕は次が来るまで出しっぱなしなので、渡さないとその人には
   * 次の字幕まで何も出ない (数十秒あく)
   */
  private readonly showing = new Map<number, CaptionShown>();
  /** いまの字幕のストリームに載っている言語 (`CaptionText.languages`)。届くまでは空 */
  private languages: CaptionLanguage[] = [];
  /** ffmpeg が字幕が無いと出力したか (`NO_SUBTITLE`)。出力したら字幕なしで再エンコードする */
  private noSubtitle = false;
  /** いまの ffmpeg が、局の映像か音声を見つけられずに失敗したか (`missingMedia`) */
  private noMedia: "映像" | "音声" | null = null;
  /** 局の映像・音声・字幕がスクランブルされたまま届いていないかを数える (`tap`。ライブだけ)。決めたら null */
  private scramble: LastingScramble | null = new LastingScramble(
    SCRAMBLE_PACKETS,
    SCRAMBLE_LASTING_MS,
  );
  /**
   * スクランブルされたまま届いたので、理由を伝えて終えている最中 (`endScrambled`)。
   * そのあいだに ffmpeg が終了しても、ほかの理由 (`died`) は伝えない
   */
  private ending: Promise<void> | null = null;
  /**
   * データ放送をデコードする側。**求められてから作り、誰も出していなければ破棄する**
   * (理由と引き換えは databroadcast.ts の冒頭)
   */
  private data: DataBroadcast | null = null;
  /**
   * Hybridcast を見つける側 (`packages/arib/src/ait.ts`)。**押されなくても読む。**
   *
   * データ放送と違ってデコードする量がほとんど無い。PMT に印が無ければ AIT を
   * 待つこともしないので、載っていない局では**表を 1 枚も組み立てません**。
   * 求められてから読むようにすると「押すまで在ることが分からない」になり、
   * 出したいもの (在るという事実) がそのまま出せなくなります
   */
  private ait: AitReader | null = null;
  /**
   * 放送が送る「いま」と「次」(EIT[p/f]) を読む側 (`packages/arib/src/eit.ts`)。**ライブのときだけ。**
   *
   * 番組が切り替わった・延びたのを番組表に写し、画面に読み直させる (`epg.followOnAir`)。
   * 予定の時刻だけで追うと、延長・繰り下げで取り違える。追っかけ (`source`) は録画の
   * ファイルを読んでいて、流れている p/f は過去のものなので読まない
   */
  private onAir: PresentFollowing | null = null;
  /** 4K の局 (`tlv`) の「いま」と「次」(MH-EIT[p/f]) を読む側 (`packages/arib/src/mh-eit.ts`)。読み方のほかは `onAir` と同じ (`followTlv`) */
  private mmtOnAir: MmtPresentFollowing | null = null;
  /** 最後に番組表と突き合わせた時刻 (`ON_AIR_EVERY`) */
  private followedAt = 0;
  /**
   * 追っかけと段を下げたライブが取った変換の枠 (`holdTranscode`)。枠を取ったときに選んだ場所でエンコードし、
   * 使えなければ選び直して、数えた場所を移す。段 0 のライブは枠を取らない (`NO_SLOT`)
   */
  slot: Slot = NO_SLOT;

  /**
   * **ffmpeg 1 本ぶんの変換を数える。** 枠を取ったセッションは、数えた場所を実際に使う場所 (`hw`) へ移すだけ。
   * 段 0 のライブはその場所に `live` として数える。ソフトウェアの AV1・H.265 を始めると決めた時点で取った予約 (`reserved`) があれば、
   * ソフトウェアで始めるあいだ使い回す。映像を変換しないなら数えない (予約も返す)
   */
  private convert(
    hw: LiveHw | null,
    interlaced: boolean,
  ): { release: () => void; settled: Promise<void> } | null {
    if (this.codec === "audio" || this.copied || this.silent) {
      this.dropReserved();
      return null;
    }
    const form = { codec: this.codec, rung: this.rung, interlaced };
    if (this.slot.held) {
      this.slot.move(hw, form);
      return { release: () => undefined, settled: measureYield() };
    }
    if (this.reserved !== null) {
      if (hw === null) {
        this.reserved.move(CPU, form);
        return { release: () => undefined, settled: measureYield() };
      }
      this.dropReserved();
    }
    const held = holdUse(placeOf(hw), "live", form);
    this.lives.add(held);
    return {
      release: () => {
        this.lives.delete(held);
        held.release();
      },
      settled: held.settled,
    };
  }

  /** 段 0 のライブとして変換を数えている ffmpeg (`convert`) */
  private readonly lives = new Set<Held>();

  /**
   * **段 0 のソフトウェアの AV1・H.265 を始めると決めた時点で取った CPU の予約** (`attend`・`liveStream`)。残りを見ることと数えることの
   * 間に、ほかのリクエストを挟まないため。ffmpeg を作り直しても返さずに使い回し (`convert`)、セッションを止めるときに返す
   */
  reserved: Held | null = null;

  /** 予約を返す (`reserved`) */
  private dropReserved(): void {
    this.reserved?.release();
    this.reserved = null;
  }

  /** このセッションが数えているもの (段 0 のライブの変換と予約、段を下げた枠)。抜けたときの残りを出すのに使う (`attend` の `rungPlan`) */
  get counted(): Held[] {
    return [
      ...this.lives,
      ...(this.reserved === null ? [] : [this.reserved]),
      ...(this.slot.own === null ? [] : [this.slot.own]),
    ];
  }

  /** このセッションをどこでエンコードするか。枠を取ったセッションは、枠を取ったときに選んだ場所を先に試す */
  private pickHw(codec: LiveCodec, interlaced: boolean): LiveHw | null {
    const place = this.slot.place;
    if (this.slot.held && place !== null) {
      if (place === CPU) {
        if (softwareFor(codec, this.rung, interlaced, this.codecPlayable))
          return null;
      } else {
        const hw = hwOn(codec, interlaced, place);
        if (hw !== null) return hw;
      }
    }
    // 予約したものは GPU に載らないと決めたもの (4K の局と分かって H.264 に選び直したものは GPU も試す)
    if (this.reserved !== null && codec !== "h264") return null;
    return pickLiveHw(codec, interlaced);
  }

  /**
   * **ソフトウェアで新しく始めてよいか** (段を下げた AV1 と H.265。`newSoftware`)。GPU が失敗したときと、GPU を選べなかったとき
   * (`Session.runEncode`)。録画のエンコードを先にしている間は始めない。CPU の残りは、自分が枠で数えているぶん (段 1〜3) を除いて見る。
   * 段 0 の GPU の `live` は ffmpeg が終了したときに返しているので除くものは無い
   */
  private softwareRoom(interlaced: boolean): boolean {
    if (this.codec === "audio" || !newSoftware(this.codec, this.rung))
      return true;
    if (this.reserved !== null) return true;
    if (queuePressure()) return false;
    return (
      transcodeRoom(
        CPU,
        {
          codec: this.codec,
          rung: this.rung,
          interlaced,
          use: this.rung === 0 ? "live" : "transcode",
        },
        this.slot.own === null ? [] : [this.slot.own],
      ) > 0
    );
  }
  /** 最後に伝えた Hybridcast。**同じものを伝え直さない** */
  private toldApps = "";
  /** 最後に伝えた番組。**同じものを伝え直さない** (`programInfo`) */
  private toldEvent: number | null | undefined;
  /** 最後に伝えた中継の番号。**遅れて分かるので、分かった時点で伝え直す** */
  private toldTsid: number | null | undefined;
  /**
   * PAT に書いてある中継の番号 (`ServiceFilter`)。**読めるまでは null。**
   * データ放送に渡すためだけに覚える (`programInfo`)
   */
  private tsid: number | null = null;
  private stopped = false;
  /**
   * 自分の利用者がいるチューナー (エージェントと、その一覧の `index`)。使えたら覚える (`locate`)。
   * **取り上げられたら、このチューナーにいる録画が取り上げた相手** (`live-yield.ts`)。取り上げられたあとでは自分の利用者が
   * 一覧から消えているので、前に覚えておくしかない
   */
  private tuner: { agent: number; index: number } | null = null;
  /** チューナーを調べている最中 (`locate`)。外されたときは、調べ終わるのを待ってから読む (`lose`) */
  private locating: Promise<void> = Promise.resolve();
  /** チューナーから 1 塊でも届いたか。届く前に途切れたのは選局の失敗で、届いたあとなら外された (`lose`) */
  private fed = false;
  /** チューナーからのストリームが、こちらが終える前に途切れた (取り上げられた・繋ぎが切れた) */
  private cut = false;
  /** 開くまでの内訳の物差しの 0 (セッションを作った = 選局を求められた時刻。`Opening`) */
  private readonly began = performance.now();
  private readonly opening: Opening = {};
  /** いまの ffmpeg のエンコード方式 (`openingLine` の `way`) */
  private way = "";

  /** セッションを作ってからのミリ秒 (`Opening`) */
  private since(): number {
    return performance.now() - this.began;
  }

  constructor(
    readonly channelType: string,
    readonly channel: string,
    /** 局の内部 ID (`services.id`)。共有の目印に使う */
    readonly serviceId: number,
    /** 放送が名乗っている番号。**ffmpeg に渡すのはこちら** (NowPlaying の説明) */
    readonly program: number,
    /** どの音声を、どちら側で出すか */
    readonly audio: AudioTrack,
    /**
     * どの方式でエンコードするか。**見ている人が選ぶ**。TS で送る 4K の局の放送のまま (`raw`) は、PMT を読んでから HEVC の詰め替えなどに
     * 替える (`servedFormat`。替えたら `tuned` で知らせる)。リクエストされたもの (共有の目印) は `asked`
     */
    public codec: StreamCodec,
    /** その局の中で何本目の字幕を出すか */
    readonly track: number,
    /**
     * **エンコードせずに放送そのままの TS を配るか** (stream.md#放送そのままmpeg-2を送る。`runRaw`)。音声もエンコード方式も画面が
     * 決めるので、共有の目印からも外れる (`key`)
     */
    public raw: boolean,
    /**
     * 入力の差し替え。無ければチューナーから (ライブ)。
     * 追っかけ再生はこれで録画中のファイルを渡す (`openChase`)。
     * 呼ぶたびに読み直したストリームを返すこと。起こし直す (字幕なし・ソフトウェア) たびに先頭から読む
     */
    private readonly source?: () => ReadableStream<Uint8Array>,
    /**
     * 追っかけで、番組が替わって作り直した (`restart`)。`consumed` は `source` の先頭から読んだ量 (バイト)。
     * 作り直したところを覚えるのに使う (`chase.ts` の `resumeFrom`)
     */
    private readonly restarted?: (consumed: number) => void,
    /**
     * **デバッグ用にチューナーを名指しする** (エージェントの `tuner`)。名指しのセッションは名指しでない人と共有しない (`key`)。
     * 無ければエージェントが選ぶ
     */
    readonly pin: string | null = null,
    /** 回線に合わせて下げた段 (`#lib/rungs.ts`)。0 なら下げない。放送そのまま (`raw`) は 0 */
    readonly rung: Rung = 0,
    /**
     * 伝送の形式 (`services.transport`)。`tlv` は 4K の局で、TS を経由せずに読む (`live-mmt.ts`)。`hevc` は放送の HEVC の
     * 詰め替え (`runMmt`)、ほかのコーデックは詰め替えた fMP4 を ffmpeg でエンコードする (`runEncode`)、`raw` は 1 局に絞った TLV (`runRaw`)
     */
    readonly transport: Transport = "ts",
    /**
     * **放送のままを元の TS のまま送るか** (HTTP の `codec=raw` で `?playable=` が無いもの。`httpWant`)。TS で送る 4K の局でも
     * HEVC の詰め替えに替えない (`readsVideo`)。替えるセッションと共有しないように、目印も分ける (`key`)
     */
    readonly keepsTs = false,
    /**
     * 開く前に分かっている放送の映像のコーデック。TS の局は PMT を読んだら決め直す (`runEncode`)。
     * 追っかけは録画の PMT を読んでから開くので (`recorded-broadcast.ts`)、TS で送る 4K の局の録画は初めから `hevc`
     */
    private readonly broadcast: BroadcastCodec = broadcastCodec(transport),
  ) {
    this.list = new TrackList(program);
    this.id = key(
      channelType,
      channel,
      serviceId,
      audio,
      raw ? "raw" : codec,
      track,
      pin,
      rung,
      keepsTs,
    );
    this.asked = { codec, raw };
    // エンコードが遅れて作り直した前のセッションから、軽くしたものを受け継ぐ (`lighten`)
    this.light = takeLight(this.id) ?? this.light;
    if (this.passthrough && this.source === undefined)
      this.broadcastVideo = broadcastVideos.get(serviceId) ?? null;
  }

  /** リクエストされた形式 (共有の目印 `id` と同じもの)。送っている形式 (`codec`・`raw`) と違うことがある (`servedFormat`) */
  readonly asked: { codec: StreamCodec; raw: boolean };

  /** 選べる音声 (`NowPlaying.audios`)。形式を替えたときの `tuned` に入れる (`switchFormat`) */
  audios: AudioTrack[] = [];

  /**
   * 最初にリクエストした人の端末が再生できると送ってきたもの (`servedFormat`)。送っていなければ null。
   * TS で送る 4K の局の放送のままを、HEVC の詰め替えにするかエンコードするかを決めるのに使う
   */
  playable: readonly LiveFormat[] | null = null;

  /**
   * 始めた端末が送ってきた再生できるコーデック (WebSocket の `playable`、HTTP の `?playable=`)。送っていなければ null。
   * TS で送る 4K の局と分かったあとの選び直し (`hevcTsCodec`) と、ソフトウェアに切り替えてよいか (`softwareFor`) が読む。
   * `playable` に入れないのは、あちらは TS で送る 4K の局の放送のまま (`servedFormat`) を替えるのに使うため
   */
  codecPlayable: readonly LiveCodec[] | null = null;

  /**
   * PMT を読んで、TS に HEVC を入れて送る 4K の局と分かったか。分かったあとの `tuned` に `broadcast` を付ける
   * (画面はそれで「放送のまま」を HEVC と読む)
   */
  hevcVideo = false;

  /**
   * 映像のある局 (と録画) か。false なら音声だけ (`AUDIO_FORM`) で送っていて、`tuned` に `video: false` を付ける
   * (画面は段を動かさない)。作ったところ (`begin`・`openChase`) が決める
   */
  video = true;

  /**
   * **映像も音声も無い局 (データ放送だけの局) の無音を流しているか** (`encodeArgs` の `silent`)。映像の無い局の PMT に
   * 音声が無ければ立てる (`runEncode`)。立っている間は TS を ffmpeg に渡さず、データ放送などへ分けるだけ (`pump`)。
   * PMT に音声の ES が載っていても中身が流れていない局 (BS 朝日のデータ放送の局) は、ffmpeg が音声を見つけられずに失敗したときに立てて
   * 起こし直す。どちらも、このセッションの間は立てたままにする
   */
  private silent = false;

  /**
   * **追っかけを元の TS で送る前に、録画のストリームから PMT を読むか** (`readsVideo`)。読むときは、読めた放送のコーデックを受け取るもの。
   * 録り始めたばかりで開く前に録画の PMT を読めなかった追っかけだけ (`openChase`。`recorded-broadcast.broadcastDecided`)。
   * 映像が HEVC なら、4K の局の録画と同じく放送の HEVC を写したものに替える (`chaseRawServed`)
   */
  learnsBroadcast: ((broadcast: BroadcastCodec) => void) | null = null;

  /** エンコードが遅れたので軽くしたもの (`lighten`)。作ったときに前のセッションから受け継ぐ */
  private light: Light = { half: false, gpu: false };
  /** いまの ffmpeg がソフトウェアでエンコードしているか (`lighten` で GPU に移せるかを見る) */
  private software = false;
  /** エンコードの遅れを数える (`lighten`) */
  private readonly lag = new EncodeLag();

  /** 出した映像の長さ (`pace` の `speed`)。ffmpeg ごとに init から読み直す (`drain`) */
  private readonly length = new VideoLength();
  /** 速さを測る点。ffmpeg ごとに作り直す (`runEncode`。起こし直すまでの空きを遅れに数えない) */
  private meter = new SpeedMeter();
  /** 出した映像の長さの合計 (秒) */
  private media = 0;
  /**
   * チューナーから届くのを待った間 (`pace` の `gap`)。チューナーから読むたびに数える。`SOURCE_GAP` 以上待ったら
   * ライブだけログに出力する (追っかけは録画の書き込みを待つので数えない)
   */
  private readonly input = new InputGaps((ms) => {
    if (this.source === undefined)
      console.warn(
        `[live] ${this.channelType}:${this.channel}: チューナーから ${(ms / 1000).toFixed(1)} 秒届きませんでした (USB の電力不足・接続の抜け・チューナーの取りこぼしで起きることがあります)`,
      );
  });

  /** チューナーから届かなかったいちばん長い間 (ms。`InputGaps.longest`)。追っかけ・まだ届いていなければ null */
  get gap(): number | null {
    return this.source !== undefined ? null : this.input.longest(Date.now());
  }

  /**
   * **エンコードの速さ** (出した映像の時刻の進み ÷ 実時間。`#lib/rungs.ts` の `Pace`)。ライブは実時間で届くので、
   * 追いついていれば 1 前後で、`ENCODE_SLOW` (0.95) を下回り続けたらエンコードが遅れている。追っかけは倍速で読むので 2 前後まで出る。
   * 放送そのまま (エンコードしない。4K の局の詰め替えと、映像を写す `copied` も)・音声だけ・測れるまでは null (`encodeSpeed`)
   */
  get speed(): number | null {
    return encodeSpeed(
      this.raw || this.passthrough || this.copied,
      this.codec,
      () => this.meter.speed(Date.now()),
    );
  }

  /**
   * いまの ffmpeg が映像をエンコードせずに写しているか (TS で送る 4K の局の `hevc`。`copiesVideo`)。
   * 映像のコーデックは PMT を読んでから決まるので、ffmpeg を起こすたびに決め直す (`runEncode`)
   */
  private copied = false;

  /** 4K の局の放送の HEVC を、エンコードせずに詰め替えて配るか (`runMmt`)。4K の局の `hevc` はこれだけを指す */
  get passthrough(): boolean {
    return this.transport === "tlv" && this.codec === "hevc";
  }

  /**
   * 詰め替えて配る HEVC の、fMP4 から読んだ映像の codec (`passthrough`)。`tuned` の codecs に使う (`#lib/live.ts` の `broadcastHevc`)。
   * 前にこの局を開いたときに読んだもの (`broadcastVideos`) から始め、init を配る前に確かめ直す (`learnVideo`)。無ければ null (4K の型)
   */
  broadcastVideo: string | null = null;

  /** 一覧 (`sessions`) での目印。**作ったときに決めて、終えるときも同じものを消す** */
  readonly id: string;

  /**
   * 番組ランキングに数える、映像を観ている人がいるか (`ranking-watch.liveWatching`)。変わったときだけ伝える。
   * 追っかけ (`source`) は録画を読んでいるので数えない (タイムシフトとして観る画面と同じく再生位置で数える)
   */
  private watching = false;
  private noteWatching(): void {
    const on = this.source === undefined && !this.stopped && !this.empty;
    if (on === this.watching) return;
    this.watching = on;
    liveWatching(this.serviceId, on);
  }

  get empty(): boolean {
    // 脇から字幕かデータ放送だけ受け取っている人は数えない (`Viewer.side`)
    for (const viewer of this.viewers) if (viewer.side !== true) return false;
    return true;
  }

  /** 映像を観ているのがこの人だけか (`empty` と同じく脇から受け取っている人は数えない)。抜ければ終わる */
  alone(viewer: Viewer): boolean {
    for (const other of this.viewers)
      if (other !== viewer && other.side !== true) return false;
    return this.viewers.has(viewer);
  }

  /**
   * まだエンコードしているか。**終えたものを持ったままにしないため。**
   *
   * ffmpeg が終了するとセッションも終わって一覧から消えるが、**繋いでいる側は同じものを
   * 指したまま**になる。同じ局を選び直しても「もう見ている」と見なされて
   * 何も起きず、**「再試行」を押しても直らない**
   */
  get alive(): boolean {
    return !this.stopped;
  }

  add(viewer: Viewer): void {
    this.viewers.add(viewer);
    this.noteWatching();
    // そのままの TS に init は無い。**どこから受け取っても先頭から読める** (PAT/PMT は繰り返し来る)
    if (this.raw) viewer.ready = true;
    if (this.init !== null) this.hand(viewer, CHANNEL.videoInit, this.init);
    // 選べる字幕と、いま出ている 1 枚。**どちらも待たせない**
    if (this.list.tracks.length > 0)
      this.tellCaptions(viewer, this.list.tracks);
    const showing = this.showing.get(this.languageOf(viewer));
    if (showing !== undefined) this.handText(viewer, showing);
    // **待たせない。** 途中から来た人にも、分かっているぶんはその場で渡す
    if (this.toldApps !== "") {
      this.tellOne(viewer, {
        type: "hybridcast",
        apps: JSON.parse(this.toldApps),
      });
    }
    // 自動で受信する端末は、これを見て受信をリクエストする (`data-receive.ts` の `wantsData`)
    const autoStart = this.autoStart?.value ?? null;
    if (autoStart !== null)
      this.tellOne(viewer, { type: "autoStart", on: autoStart });
    // **出したままの人は、局を変えても出したまま** (`refreshData`)
    if (viewer.wantsData) this.refreshData(viewer);
    const clock = this.clockNotice();
    if (clock !== null) this.tellOne(viewer, clock);
    if (this.note !== null) this.tellOne(viewer, this.note);
    if (this.card.id !== null)
      this.tellOne(viewer, { type: "card", id: this.card.id });
  }

  /**
   * 受け取った時刻と、エンコードしたものの物差しの対応。**両方そろってから。**
   *
   * `start:` は ffmpeg が入力を読み終えるまで出ないので、選局してすぐは
   * `null` です。画面は届いてから出す作りにしてあります
   */
  private clockNotice(): Notice | null {
    // 4K の局は放送の時計 (PCR) を持たない。映像のコマの時刻と提示時刻 (NTP) の組を使う (`live-mmt.ts` の `anchor`)
    const anchor =
      this.transport === "tlv" ? this.mmtAnchor : this.clock.anchor;
    /*
     * **放送そのままの経路では寄せない。** 受け側の物差しは放送の PTS そのもの (自分で PES から読む)
     * なので、PCR をそのまま渡せば比べられる。ffmpeg の `start:` を待つ必要も無い
     */
    const shift = this.raw || this.passthrough ? 0 : this.startPts;
    if (anchor === null || !Number.isFinite(shift)) return null;
    const at = anchor.pcr - shift;
    // 追っかけは止めておけるので、出力の時刻が受け取った時刻と同じだけ進むとは限らない。そのまま配る
    const live = !this.raw && !this.passthrough && this.source === undefined;
    return {
      type: "clock",
      at: live ? clockAt(at, (anchor.unixMs - this.startAt) / 1000) : at,
      unixMs: anchor.unixMs,
      now: Date.now(),
    };
  }

  /**
   * 時計を配り直す。**塊を配るついでに、数秒に 1 回だけ** (ずれる速さではない)。
   *
   * 配り続ける理由は 2 つで、選局の直後はまだ TDT が来ておらず配れないことと、
   * **端末とサーバの時計のずれを測り直せる**ことです (`now`)
   */
  private tellClock(): void {
    const now = Date.now();
    if (now - this.toldClockAt < CLOCK_EVERY) return;
    const notice = this.clockNotice();
    if (notice === null) return;
    this.toldClockAt = now;
    this.tell(notice);
  }

  /** データ放送を出す・やめる。**求めた人のぶんだけ。** */
  wantData(viewer: Viewer, on: boolean): void {
    if (viewer.wantsData === on) return;
    viewer.wantsData = on;
    this.refreshData(viewer);
  }

  /**
   * いまデコードする必要があるかを見直す。**誰も出していなければ破棄する。**
   *
   * `Viewer.wantsData` は**その人の意思**で、局を変えても消えない
   * (セッションは作り直しになるが、押した本人にとっては同じ「出したまま」)。
   * デコードするかどうかはそのつど数え直す。
   *
   * @param viewer 出すと言った本人。**いま揃っているものをまとめて渡す**。
   *   カルーセルは回り続けるのでそのうち揃うが、`pmt` だけは 1 回しか来ないので、
   *   逃すと何番のコンポーネントを出すかが分からないまま待つことになる
   */
  private refreshData(viewer?: Viewer): void {
    if (![...this.viewers].some((held) => held.wantsData)) {
      this.data?.close();
      this.data = null;
      return;
    }
    if (this.data === null) {
      /*
       * NPT 参照の時刻は、時計の通知 (`clockNotice`) と同じ組 (PCR とサーバが受け取った時刻) から出す。画面は映しているコマの
       * 時刻を同じ組から出すので、NPT がコマに合う。
       * 参照を送るとき、組はもうできている。`BmlDecoder` は PCR を読んでから参照を送り、時計も同じパケットから PCR を読む (`tap`)。
       * いまの時刻を返すのは組が無いときの備えで、組の時刻と物差しが違いうる
       */
      this.data = new DataBroadcast(
        (message) => this.handData(message),
        (stc) => {
          const anchor = this.clock.anchor;
          return anchor === null ? Date.now() : stcUnixMs(anchor, stc);
        },
      );
    }
    if (viewer?.wantsData !== true) return;
    /*
     * **番組を先に伝える。** 描く側は入口の BML を開く前にこれを待つので、
     * 後回しにすると画面が出ない (`programInfo` の説明)
     */
    const program = this.programInfo();
    if (program?.type === "programInfo") {
      this.toldEvent = program.eventId;
      this.toldTsid = program.transportStreamId;
      this.tellData(viewer, program);
    }
    for (const message of this.data.replay()) this.tellData(viewer, message);
  }

  remove(viewer: Viewer): void {
    this.viewers.delete(viewer);
    this.noteWatching();
    // 出していた人が抜けたら、誰も出していないかを見直す (意思は消さない)
    this.refreshData();
  }

  /**
   * 1 つ渡す。**init を渡す前に中身を送らない** (MSE が捨てる)。
   *
   * 中身は詰まったら捨ててよい。**遅れて全部届くより、飛んで今が映るほうがいい**。
   * 放送は待ってくれないので、積むと際限なく太る。init は捨てない
   * (捨てるとその人には以降ずっと映像が出ない)。
   *
   * **そのままの TS も捨ててよい。** 欠けた PES は受け側のデコーダが次の I フレームで立ち直る。
   * 1 局 15Mbit/s を積み続けると、詰まった客 1 人でサーバの手元が数秒で数十 MB 太る。
   * **ただし追っかけの TS は捨てない。** 欠けたら観ていない先が飛ぶ。詰まったら録画のファイルを読むほうを止める
   * (`openChase` の `stopReading`)
   */
  private hand(viewer: Viewer, kind: number, data: Uint8Array): void {
    if (kind === CHANNEL.videoInit) {
      viewer.ready = true;
      viewer.resume = undefined;
    } else if (!viewer.ready) return;
    /*
     * **捨てたあとは、次のキーフレームの塊まで捨て続ける。** 塊には映像と音声が両方入っているので、途中を捨てると
     * 続きの映像はキーフレームが来るまでデコードできない。そのまま渡すと Chromium は音だけ先に鳴らし、
     * 映像はキーフレームまで止まって、音と映像がずれる (`ts/key-gate.ts`)。映像の入らない塊は渡す
     */
    if (kind === CHANNEL.videoMedia && this.init !== null) {
      if (viewer.connection.congested === true) {
        if (viewer.resume === undefined) {
          viewer.resume = new KeyGate();
          viewer.resume.init(this.init);
        }
      } else if (viewer.resume !== undefined) {
        if (!viewer.resume.pass(data)) return;
        viewer.resume = undefined;
      }
    }
    viewer.connection.send(
      kind,
      0n,
      data,
      kind === CHANNEL.videoMedia ||
        (kind === CHANNEL.rawTs && this.source === undefined),
    );
  }

  /** エンコードし始める。**終えるまで戻らない** */
  async run(): Promise<void> {
    const label = `${this.channelType}:${this.channel}`;
    // ケーブルの TS の局のライブの放送のままは、PMT を読んでから形式を決める (`runRaw`)
    if (!this.readsVideo()) this.formatKnown();
    if (this.raw) return this.runRaw(label);
    if (this.passthrough) return this.runMmt(label);
    return this.runEncode(label);
  }

  /**
   * 送る形式を PMT で映像のコーデックを見てから決めるか。ケーブル (`CATV`) の TS の局のライブで、次のどちらかのときだけ。
   *
   * - 放送のまま (`runRaw`)。元の TS のまま送るもの (`keepsTs`) は除く
   * - 段を下げた H.265 と、GPU に載らない AV1・H.265 (`runEncode`)。4K の局と分かったら、4K の局で出せるものに選び直す (`hevcTsCodec`)
   *
   * TS に HEVC を入れて送る 4K の局はケーブルにしか無く、ほかの局は HTTP の応答ヘッダを PMT まで待たせない (`liveServed`)
   *
   * 追っかけは、元の TS で送るもののうち、開く前に録画の PMT を読めなかったものだけ (`learnsBroadcast`)
   */
  private readsVideo(): boolean {
    if (this.source !== undefined)
      return (
        this.learnsBroadcast !== null &&
        this.raw &&
        this.transport === "ts" &&
        this.program > 0
      );
    return (
      ((this.raw && !this.keepsTs) ||
        (!this.raw &&
          ((this.codec === "hevc" && this.rung !== 0) ||
            ((this.codec === "av1" || this.codec === "hevc") &&
              liveHwAvailable(this.codec, false) === null)))) &&
      this.channelType === "CATV" &&
      this.transport === "ts" &&
      this.program > 0
    );
  }

  /** 送る形式が決まったら呼ぶもの (`decided` を解決する) */
  private formatKnown: () => void = () => undefined;

  /**
   * **送る形式が決まった。** ケーブルの TS の局のライブの放送のままは、PMT を読んでから決まる (`readsVideo`・`servedFormat`)。
   * ほかは作ったときに決まっている。HTTP のライブはこれを待ってから応答ヘッダ (`X-Denpa-Codec`・Content-Type) を返す (`liveServed`)。
   * 終えたときも解決する
   */
  readonly decided: Promise<void> = new Promise((resolve) => {
    this.formatKnown = resolve;
  });

  /**
   * **送る形式を替えて、観ている人に `tuned` で知らせ直す** (`runRaw`。TS で送る 4K の局の放送のまま)。
   * 画面は答えの形式で受け取り直す (MPEG-2 のデコーダから MSE へ)。まだ何も送っていないので、init から渡す
   */
  private switchFormat(served: { codec: StreamCodec; raw: boolean }): void {
    this.codec = served.codec;
    this.raw = served.raw;
    this.hevcVideo = true;
    console.log(
      `[live] ${this.id}: TS に HEVC が入っているので、放送のままを ${served.codec} で送ります`,
    );
    this.retell();
    this.formatKnown();
  }

  /** 観ている人に、いま送っている形式の `tuned` を送り直す。次の init から受け取らせる (`switchFormat`・`runEncode`) */
  private retell(): void {
    const notice = this.tunedNotice();
    for (const viewer of this.viewers) {
      if (viewer.side === true) continue;
      viewer.ready = false;
      this.tellOne(viewer, notice);
    }
  }

  /** いま送っている形式の `tuned` (`switchFormat`。形式を替えたセッションに入る人へは `attend`) */
  tunedNotice(): Extract<Notice, { type: "tuned" }> {
    const hevc = this.hevcVideo || this.passthrough;
    return {
      type: "tuned",
      channelType: this.channelType,
      // 追っかけの目印は `<録画の ID>@<開いた位置>` (`openChase`)。答えには録画の ID だけを入れる
      channel:
        this.source === undefined
          ? this.channel
          : (this.channel.split("@")[0] ?? this.channel),
      // 受けた局はライブの答えだけに載せる (追っかけには付けない)
      ...(this.source === undefined ? { serviceId: this.serviceId } : {}),
      codecs: codecsFor(
        this.codec,
        hevc ? "hevc" : "mpeg2",
        this.broadcastVideo,
      ),
      codec: this.codec,
      raw: this.raw,
      rung: this.rung,
      audio: this.audio.id,
      audios: this.audios,
      ...(hevc ? { broadcast: "hevc" as const } : {}),
      ...(this.video ? {} : { video: false as const }),
    };
  }

  /**
   * ffmpeg でエンコードする (映像を写すときも)。**終えるまで戻らない。**
   * @param opened 選局して PMT まで読んだチューナーの TS (`runRaw` が形式を替えたとき)。無ければここで選局する
   */
  private async runEncode(
    label: string,
    opened?: AsyncGenerator<Uint8Array>,
  ): Promise<void> {
    try {
      // 追っかけ (`source`) はチューナーを使わない。電波は録画が受けている
      const tuned =
        this.source !== undefined || opened !== undefined
          ? null
          : await this.tune();
      if (tuned !== null) this.opening.tuned = this.since();

      /*
       * **字幕なしで再エンコードできるようにしておく。**
       *
       * 字幕を持たない放送に `[0:p:X:s:0]` を指定すると、ffmpeg は組み立ての
       * 時点で失敗して終了する。**映像も出ない**。そうと分かったら字幕を外して
       * もう一度起こす。TS は流れ続けているので、取り直しは要らない。
       * ふだんは起こす前に PMT で字幕の有無を見るので (下の `peekPmt`)、ここへ来るのは
       * 読めなかったときと、ffmpeg が字幕とみなさなかったとき
       */
      // 音声だけなら字幕は出さない。4K の局の字幕は ffmpeg を通さない (TTML を denpa が読む。`pump`)
      let wanted =
        this.codec === "audio" ||
        this.transport === "tlv" ||
        remembered(captionless, this.serviceId)
          ? null
          : this.track;
      /*
       * 放送の映像のコーデック。開く前に分かっているもの (ライブの TS の局は MPEG-2、追っかけは録画の PMT から) で始め、
       * PMT を読んだら決め直す (下の `peekPmt`)。
       * TS で送る 4K の局 (`hevc`) は、`hevc` なら映像を写し、ほかは 4K の局と同じく縮めて SDR にする
       */
      let video = this.broadcast;
      /**
       * PMT を読むか (`peekPmt`)。4K の局 (`tlv`) の入力は TS ではなく、字幕も映像も別に読む。
       * 音声だけでも、映像の無い局は読む (音声も無ければ無音を流す。`silent`)
       */
      const peeks =
        this.program > 0 &&
        this.transport === "ts" &&
        (this.codec !== "audio" || !this.video);
      // GPU でエンコードするか (`pickLiveHw`)。失敗したらソフトウェアで再エンコードする (下)。
      // 4K の局はデコードを GPU に載せない (`uhdVideoArgs`) ので、失敗したときに覚える経路もそれに合わせる。映像を写すなら GPU は使わない
      const pickHw = () =>
        this.codec === "audio" || copiesVideo(this.transport, video, this.codec)
          ? null
          : this.pickHw(this.codec, video !== "hevc");
      let hw = pickHw();
      /*
       * ソフトウェアでエンコードしてはいけないもの (`softwareFor`。4K の局の段を下げた AV1、流せると測っていない H.265 など) は
       * ソフトウェアに切り替えられない。画面はその形式をやめて次の形式をリクエストし直す (`player/core.svelte.ts`)。
       * 段を下げたときは、同じ段をリクエストし直すと次のコーデックになる (`rungCodec`)。
       * 段を下げた AV1 と H.265 は、ソフトウェアで流せても CPU に残りが無い・録画のエンコードを先にしているなら同じく止める (`softwareRoom`)
       */
      // コーデックと放送の映像は PMT を読んだあとで替わることがある (下の 4K の局) ので、そのつど見る
      const gpuOnly = () =>
        this.codec !== "audio" &&
        !softwareFor(
          this.codec,
          this.rung,
          video !== "hevc",
          this.codecPlayable,
        );
      const gaveUp = () => (this.codec === "hevc" ? HEVC_GAVE_UP : AV1_GAVE_UP);
      const noGpu = () =>
        hw === null &&
        !copiesVideo(this.transport, video, this.codec) &&
        (gpuOnly() || !this.softwareRoom(video !== "hevc"));
      // PMT を読むなら、映像のコーデックが分かってから決める (下。TS で送る 4K の局の `hevc` は GPU を使わない)
      if (!peeks && noGpu()) {
        this.died(label, `${this.codec} を GPU でエンコードできない`, gaveUp());
        return;
      }
      /*
       * **ライブの TS はリーダーを 1 つだけ作って、起こし直しても使い回す。**
       *
       * リーダー (`getReader`) は 1 人しか持てない。ffmpeg ごとに作ると、前の流し込みが
       * 手放すまで次が読めない。手放すのは相手が終了したあと次の塊の書き込みが失敗したとき
       * だが、書き込みは返ってこないこともある (下の「終わりは ffmpeg の終了で見る」)。
       * 使い回せば前の流し込みは何も握っていない。追っかけは読み直すので毎回作る
       */
      let feed = opened ?? (tuned === null ? null : chunks(tuned));
      /** PMT を読んで字幕の本数と映像のコーデックを見たか (`peekPmt`)。見るのは最初の 1 回だけ */
      let peeked = false;
      for (;;) {
        // ライブは同じ TS が流れ続けている。追っかけは再エンコードのたびに読み直す
        let stream =
          feed ??
          (this.source === undefined ? undefined : chunks(this.source()));
        if (stream === undefined) return;
        /** 読み出し側のストリーム。PMT を読むと `stream` は読んだぶんを先頭に戻したものに替わるので、閉じるときはこちらを閉じる */
        const read = stream;
        /*
         * **字幕があるかは起こす前に PMT で見る。** 無い放送に字幕の出力を指定すると、ffmpeg が入力を
         * 探り終えてから失敗して終了し、起こし直すぶん映像が 1.5 秒ほど遅れる。読めなければ今までどおり指定して、
         * 失敗したら字幕なしで起こし直す (下)。映像のコーデックも同じ PMT で見る
         */
        if (!peeked && peeks) {
          peeked = true;
          const head = await peekPmt(
            stream,
            this.program,
            PMT_WAIT,
            feed === null
              ? undefined
              : () => {
                  this.opening.firstByte ??= this.since();
                },
          );
          stream = head.stream;
          // 読んだぶんは返ってきたストリームの先頭にある。ライブは起こし直してもこちらを使う
          if (feed !== null) feed = head.stream;
          /*
           * 映像の無い局の PMT に音声も無い (データ放送だけの局)。ffmpeg に TS を渡さず、無音を流す (`encodeArgs` の `silent`)。
           * PMT が変われば作り直す (`restart`) ので、音声が付けば次のセッションで下ろす。読めなかった (`null`) なら音声があるものとして渡す
           */
          const silent = !this.video && head.audio === false;
          if (silent)
            console.log(
              `[live] ${this.id}: 映像も音声も無い局なので、無音を流します`,
            );
          this.silent = silent;
          /*
           * 指定した本数目が無ければ指定しない。`captionless` には覚えない。毎回 PMT を読むので、
           * 番組が替わって字幕が付けばすぐ出せる
           */
          if (head.count !== null && wanted !== null && head.count <= wanted)
            wanted = null;
          if (head.video === "hevc") {
            video = "hevc";
            /*
             * **ライブの段を下げた H.265 は、4K の局として段を下げるコーデックを選び直す** (`liveRungCodec`)。4K の局の H.265 は
             * 放送の HEVC を写すもので段を下げられず、そのままだと 4K の HEVC を送ってしまう。選局の時点では MPEG-2 の局として
             * 選んでいる (画面に HEVC と分かっていない初回と、HTTP の `?codec=hevc&rung=`)。追っかけは選局の答えを出さないので替えない。
             * 端末が再生できる形式を送っていなければ (`?playable=` の無い HTTP)、どの端末でも再生できる H.264
             */
            const was = this.codec;
            /*
             * 先回りしただけのセッションが残っていれば、GPU の残りに数えない (`idleWarmUses`)。
             * HTTP のライブも通るが、先回りしたものは `WARM_WAIT` (8 秒) で終わるので、ずれるのはその間だけ
             */
            this.codec = hevcTsCodec(
              this.codec,
              this.rung,
              this.source === undefined,
              this.codecPlayable,
              {
                except: [
                  ...idleWarmUses(this.serviceId, this),
                  ...this.counted,
                ],
              },
            );
            const lowered = this.codec !== was;
            if (lowered) {
              console.log(
                `[live] ${this.id}: TS に HEVC が入っているので、段 ${this.rung} を ${this.codec} でエンコードします`,
              );
            }
            // デコードを GPU に載せない経路で選び直す。映像を写すなら GPU は使わない
            hw = pickHw();
            /*
             * 選局の答えを MPEG-2 の局として出していたら、答え直す (`tuned` の `broadcast`。H.265 なら codecs も
             * 放送の HEVC のものになる)。まだ何も送っていない。追っかけは選局の答えを出さない
             */
            const found = !this.hevcVideo;
            this.hevcVideo = true;
            if ((found || lowered) && this.source === undefined) this.retell();
          }
          // HTTP のライブは、段を下げた H.265 の形式が決まるまで応答ヘッダを待っている (`readsVideo`)
          this.formatKnown();
          /*
           * **追っかけの段を下げた H.265 は、映像を写さない** (写すと段を見ずに 4K の HEVC を送る)。追っかけは開く前に録画の PMT を読んで
           * 4K の局と分かれば H.265 を選ばない (`chaseForm`) ので、ここへ来るのは録り始めたばかりで開く前に PMT を読めなかったときだけ。
           * 選局の答えを出し直す仕組みは持たないので止める。画面は段を下げた H.265 が失敗したときと同じく、H.265 を外して
           * 同じ段をリクエストし直す (`player/core.svelte.ts` の `rungOff`)
           */
          const lateHevc =
            this.source !== undefined &&
            this.rung !== 0 &&
            copiesVideo(this.transport, video, this.codec);
          if (this.stopped || noGpu() || lateHevc) {
            /*
             * 追っかけは読み元を閉じる (`stream.chunks` が cancel する)。返ってきた `head.stream` はまだ読み始めて
             * いないので、閉じても中の finally が走らない。元の `read` を閉じる。読みかけがあると
             * それが届くまで閉じられないので、待たない
             */
            if (feed === null) void read.return(undefined);
            if (this.stopped) return;
            if (lateHevc)
              this.died(
                label,
                "開いたあとで録画の映像が HEVC と分かり、段を下げた H.265 を写せない",
                UHD_RUNG_HEVC,
              );
            // GPU で出せず、ソフトウェアでも出さない (`noGpu`。ソフトウェアで送ってはいけないか、CPU に残りが無いか、録画のエンコードを先にしている)
            else
              this.died(
                label,
                `${this.codec} を GPU でエンコードできない`,
                gaveUp(),
              );
            return;
          }
        }
        this.produced = false;
        this.busy = false;
        this.noMedia = null;
        this.copied = copiesVideo(this.transport, video, this.codec);
        this.software = hw === null && !this.copied;
        // 遅れと速さは ffmpeg ごとに数え直す (前の ffmpeg の遅れと、起こし直した直後の速さを合わせない)
        this.lag.reset();
        this.meter = new SpeedMeter();
        // 選べる字幕も ffmpeg ごとに数え直す。新しい ffmpeg も同じ見出しを出すので、続けて数えると同じ字幕が 2 本並ぶ
        this.list = new TrackList(this.program);
        /*
         * **0 に寄せた量 (`start:`) も ffmpeg ごとに読み直す。** 新しい ffmpeg は mp4 の時刻を 0 から数え直し
         * (受け側は init で作り直す)、そのとき寄せる量は起こし直した時点の PTS になる。前の値のまま
         * 時計 (`clockNotice`) を配ると、起こし直すまでに流れた秒数だけ放送時刻がずれる
         * (放送からの遅れの表示・実況のコメント)。読めるまでは時計を配らない
         */
        this.startPts = Number.NaN;
        /*
         * **映像を変換するなら、エンコーダを測る処理に知らせる** (`measure-signals.ts`)。GPU でエンコードするなら、測っている ffmpeg が
         * 終わるのを待ってから開く (GPU のセッションを取り合わない。変換する経路は遅れを詰めない方針なので待ってよい)。
         * 段 0 のライブは、使うデバイスに `live` として 1 本数える (`transcode.ts`)。数えるのは ffmpeg が終わるまで。起こせなかったときはその場で返す。
         * 追っかけと段を下げたライブは、枠 (`holdTranscode`) を取ったときにもう数えているので、数えた場所を実際に使う場所へ移すだけにする
         * (2 本に数えない)
         */
        const conversion = this.convert(hw, video !== "hevc");
        if (conversion !== null && hw !== null) {
          /*
           * 待つのは `MEASURE_YIELD_WAIT` まで。止めた ffmpeg は殺したのですぐ終わるはずだが、GPU のドライバで固まっても
           * ライブを開かないままにしない (そのときは測る ffmpeg と並んで開く)
           */
          await Promise.race([
            conversion.settled,
            Bun.sleep(MEASURE_YIELD_WAIT),
          ]);
          // 待っている間に止められた。追っかけは読み出し側のストリームを閉じる (下の PMT を読んだあとと同じ)
          if (this.stopped) {
            conversion.release();
            if (feed === null) void read.return(undefined);
            return;
          }
        }
        // 字幕の出口は待ったあとで開く (止められて抜けたとき、Windows の名前付きパイプを開いたままにしない)
        let side: ReturnType<typeof sideOutput> | null = null;
        const spawnEncode = () =>
          Bun.spawn(
            [
              config.ffmpeg,
              ...encodeArgs(
                this.program,
                this.audio,
                this.codec,
                wanted,
                hw,
                this.rung,
                this.light.half,
                side?.url,
                this.transport,
                video,
                this.silent,
              ),
            ],
            // 字幕は 4 本目の出力 (stream.sideOutput) へ出させる。**stdio の配列でしか増やせない**
            {
              stdio: ["pipe", "pipe", "pipe", ...(side?.stdio ?? [])] as never,
            },
          );
        let proc: ReturnType<typeof spawnEncode>;
        try {
          side = wanted === null ? null : sideOutput();
          proc = spawnEncode();
        } catch (error) {
          conversion?.release();
          throw error;
        }
        this.proc = proc;
        if (conversion !== null) void proc.exited.finally(conversion.release);
        // 開くまでの内訳は、最初の fMP4 を出した ffmpeg のぶん (起こし直したら測り直す)
        if (this.opening.media === undefined) {
          this.opening.spawned = this.since();
          delete this.opening.init;
          this.way = this.copied
            ? `${this.codec}・詰め替え`
            : `${this.codec}${hw === null ? "" : `・GPU ${hw.way.kind}`}${this.light.half ? "・30 コマ" : ""}`;
        }

        /*
         * **流し込みと汲み出しを同時に回す。** 順にやると、ffmpeg の
         * 出力を誰も読まないまま入力を書き続けることになり、パイプが詰まって
         * 両方止まる (放送は止まってくれない)。**字幕のパイプも汲み続ける**。
         * 片方を放っておくと、そこが詰まったときに映像まで止まる。
         *
         * **終わりは ffmpeg の終了で見る。** 汲み出しは相手が終了すれば
         * すぐ終わるが、**流し込みは終わらない**。書き込み先が閉じても
         * 例外にならないことがあり、放送は止まらないので回り続ける。
         * 揃うのを待っていると、終了したことをいつまでも検出できない
         */
        let trouble: unknown = null;
        const watching = this.watch(proc);
        const running = Promise.all([
          this.pump(stream, proc, feed === null, side !== null),
          this.drain(proc),
          watching,
          side === null ? Promise.resolve() : this.subtitles(side.read(proc)),
        ]).catch((error: unknown) => {
          // 相手が終了したあとの EPIPE。**ここで受け止めないと再エンコードに来られない**
          trouble = error;
        });
        await Promise.race([running, proc.exited]);
        if (this.stopped) return;
        // チューナーから外された。ffmpeg が終了したのは入力が尽きたからで、エンコード方式のせいではない
        if (this.cut && this.fed) return await this.lose(label);
        /*
         * **局の映像・音声がスクランブルされたまま届いていたら、それが失敗した理由。** エンコード方式のせいでも
         * 字幕のせいでもないので、起こし直さない (`SCRAMBLE_LEAST`。伝えるのは `endScrambled`)
         */
        if (
          this.ending !== null ||
          (!this.produced && this.judgeScrambled(SCRAMBLE_LEAST))
        )
          return;
        /*
         * **終了した理由を読み終えてから決める。** `proc.exited` は最後の
         * 行より先に来るので、待たずに見ると「字幕が無い」を取り
         * こぼして、**再エンコードに来られない**。標準エラーは相手が終了すれば
         * 必ず閉じるので、ここで待つのは安全 (流し込みのほうは閉じても
         * 例外にならないことがあるので待てない)。映像を出す前に終了したときは、局の映像・音声を
         * 見つけられなかった行 (`missingMedia`) も取りこぼさないように待つ
         */
        if (wanted !== null || hw !== null || !this.produced)
          await watching.catch(() => undefined);
        /*
         * 追っかけが**録れているところまで読み切った** (ffmpeg が入力を
         * 読み終えて 0 で終わる)。終わりであってエラーではない。
         * 画面はこれで MediaSource を閉じる (`MediaSource.endOfStream`)
         */
        if (this.source !== undefined && (await proc.exited) === 0) {
          this.tell({ type: "ended" });
          return;
        }
        /*
         * **GPU が映像を 1 つも出さずに失敗したら、ソフトウェアで再エンコードする。**
         *
         * 試しのエンコードが通っても、放送の素材 (大きさ・途中の切り替わり) で GPU が
         * 失敗することはある。出す前なら見ている人はまだ何も受け取っていないので、
         * 経路を替えて起こし直すだけで済む。字幕が無くて失敗したのなら GPU のせいではない
         * ので先にそちらを直す (下)。**替えたことは一行で伝える**。遅れ・CPU の重さが
         * 変わるので、設定の印を外すかどうか決める手がかりになる
         */
        if (
          hw !== null &&
          !this.produced &&
          this.noMedia === null &&
          !(wanted !== null && this.noSubtitle)
        ) {
          /*
           * ソフトウェアでエンコードしてはいけないもの (`softwareFor`) と、ソフトウェアで流せても CPU に残りが無い段を下げた AV1・H.265
           * (`softwareRoom`。自分が枠で数えているぶんは除く) はソフトウェアに切り替えない。記録して (同時に開ける数を超えただけなら
           * 記録しない) 止める。画面は次の形式をリクエストし直す。段を下げたときは、同じ段をリクエストし直すと次のコーデックになる (`rungCodec`)
           */
          if (gpuOnly() || !this.softwareRoom(video !== "hevc")) {
            blameLiveHw(this.codec, hw, this.busy);
            this.died(
              label,
              `GPU (${hw.way.device} の ${hw.way.kind}) で ${this.codec} (段 ${this.rung}) をエンコードできなかった`,
              gaveUp(),
            );
            return;
          }
          console.warn(
            `[live] ${label}: GPU (${hw.way.device} の ${hw.way.kind}${hw.full ? "・デコードから" : ""}) でエンコードできなかったので、ソフトウェアで再エンコードします${this.busy ? " (同時に開ける数を超えた。方式は覚えない)" : ""}`,
          );
          this.blame = { hw, busy: this.busy };
          hw = null;
          continue;
        }
        /*
         * **局の映像か音声を指定できずに失敗した。** 字幕を外しても、エンコード方式を替えても同じところで失敗するので、
         * 起こし直さずに理由を伝える (映像の無い局・`-probesize` のうちに見つけられなかった局)
         */
        if (this.noMedia === "音声" && !this.video && !this.silent) {
          console.log(
            `[live] ${label}: 映像の無い局の音声が流れていないので、無音を流して起こし直します`,
          );
          // PMT を読んで決めるのは最初の 1 回だけ (`peeked`) なので、ここで立てる。次の周の `encodeArgs` が無音にする
          this.silent = true;
          continue;
        }
        if (this.noMedia !== null) {
          this.died(
            label,
            `ffmpeg が局の${this.noMedia}を指定できずに終了しました`,
            missingMediaMessage(this.noMedia),
          );
          return;
        }
        if (wanted === null || !this.noSubtitle) {
          // ここまで来たのは ffmpeg が自分で終了したとき
          this.died(
            label,
            trouble === null
              ? `ffmpeg が終了しました (${proc.exitCode ?? "不明"})`
              : String(trouble),
            "映像を出せませんでした",
          );
          return;
        }
        console.warn(
          `[live] ${label}: 字幕が無いので字幕なしで再エンコードします`,
        );
        captionless.set(this.serviceId, Date.now());
        wanted = null;
      }
    } catch (error) {
      if (this.source === undefined) await this.notTuned(label, error);
      else this.died(label, String(error), "録画を読めませんでした");
    } finally {
      // スクランブルの理由を伝え終えてから終える (`endScrambled`)
      await this.ending;
      this.stop();
    }
  }

  /**
   * エンコードできなくなったことを、**見ている人に伝える。** 何も伝えずに終えると前の映像が
   * `HOLD_MOST` (6 秒) 貼られて黒くなるだけで、失敗に見えなかった (tvk T15 で
   * `-map 0:p:…` を解決できずに ffmpeg が失敗して終了していた)。こちらから終えたとき (`stop`) は言わない
   */
  private died(
    label: string,
    why: string,
    message: string,
    unpin = false,
  ): void {
    if (this.stopped || this.ending !== null) return;
    console.warn(`[live] ${label}: ${why}`);
    this.tell(
      unpin
        ? { type: "error", message, unpin: true }
        : { type: "error", message },
    );
  }

  /**
   * 選局できなかったことを伝える (`died`)。**名指し (`pin`) の選局でエージェントが断ったなら、その理由を出す**
   * (docs/watch.md「使えないときは、ほかのチューナーに替えずに理由を出します」)。
   * 名指しのチューナーがエージェントの一覧にもう無ければ、画面に自動へ戻させる (`unpin`)。
   * 一覧を取得できなければ、無くなったとはみなさない
   */
  private async notTuned(label: string, error: unknown): Promise<void> {
    const why = String(error);
    // 形式が変わったのはスキャンし直せば直るので、そう伝える (番組表の取得・録画と同じ文)
    const plain =
      error instanceof TransportChangedError
        ? error.message
        : whyNotTuned(why, resting(this.serviceId));
    const pin = this.pin;
    if (
      pin === null ||
      !(error instanceof TuneError || error instanceof TunerBusyError)
    ) {
      this.died(label, why, plain);
      return;
    }
    const gone = await pinGone(pin);
    this.died(
      label,
      why,
      pinnedNotTuned(pin, error.reason ?? plain, gone),
      gone,
    );
  }

  /**
   * **局の映像・音声・字幕がスクランブルされたまま届いているかを決める** (`LastingScramble`)。掛かったままなら
   * 理由を伝えて終える処理を始め (`endScrambled`)、true を返す。いちばん新しく数えたぶんが `least` 個に満たなければ決めずに数え続ける。
   * 掛かっていないと決まったら、あとは数えない
   */
  private judgeScrambled(least: number): boolean {
    const watch = this.scramble;
    if (watch === null) return false;
    if (watch.verdict === "clear") this.scramble = null;
    if (!watch.stillScrambled(least)) return false;
    this.scramble = null;
    const count = watch.newest(least);
    this.ending = this.endScrambled(count?.scrambled ?? 0, count?.total ?? 0);
    return true;
  }

  /**
   * **スクランブルされたまま届いたことを、理由を添えて伝えて終える。** ffmpeg の指定の失敗
   * (`Failed to set value … for option 'map'`) や「映像を出せませんでした」では、契約が無いことが分からない。
   * 理由はカードと契約の状態から決める (`contracts.scrambledLiveNotice`)
   */
  private async endScrambled(scrambled: number, total: number): Promise<void> {
    // 4K の局のスクランブルは ACAS で、まだ復号できない (`types.DESCRAMBLABLE`)。カードと契約の状態は関係ない
    const message =
      this.transport === "tlv"
        ? undecodableReason(this.channelType, "tlv")
        : await scrambledLiveNotice(this.serviceId, this.agent).catch(
            () => "スクランブルを復号できませんでした",
          );
    if (this.stopped) return;
    console.warn(
      `[live] ${this.channelType}:${this.channel}: 局の映像・音声がスクランブルされたまま届きました (${scrambled} / ${total} パケット): ${message}`,
    );
    this.tell({ type: "error", message });
    this.stop();
  }

  /** エージェントに名乗る利用者の印。同じ局を観ている人どうしで同じになる (チューナーも共有) */
  private get use(): StreamUse {
    return `live ${this.channelType}/${this.channel}`;
  }

  /**
   * チューナーを使う。**空きが無ければ待って掛け直す** (チャンネルを変える一瞬は 2 台要る)。
   * 使えたら、どのチューナーに入ったかを覚えておく (`locate`。待たない)。
   *
   * **観る局 (`program`) を渡す。** 1 局に絞って流すので、エージェントはその局の PMT と鍵がそろえば
   * ほかの局 (ワンセグ・データ放送の局) の PMT を待たずに流し始める (docs/agent.md「B25 の復号もカードリーダーも自前」)
   */
  private async tune(): Promise<ReadableStream<Uint8Array>> {
    // どのエージェントに送るかは選局ごとに決まる (`tuner.openChannel`)。送った所は `place` で返る
    const { stream, place } = await openWhenFree(
      this.channelType,
      placesOfService(this.serviceId),
      this.aborter.signal,
      this.use,
      config.priority.live,
      () => this.stopped,
      this.transport,
      this.pin,
      this.program > 0 ? this.program : null,
      LIVE_ANSWER_WAIT,
      this.serviceId,
    );
    this.agent = place.agent;
    this.learnCard(place.agent);
    this.locating = this.locate(place);
    this.settle();
    return stream;
  }

  /** チューナーを使えたか、使えずに終えたら呼ぶもの (`whenTuned`) */
  private readonly tuning: (() => void)[] = [];
  /** 送ったエージェント (`agents.id`)。スクランブルされたまま届いた理由を、そのエージェントのカードで決める (`endScrambled`) */
  private agent: number | null = null;
  /** そのエージェントが復号に使うカードの番号 (`learnCard`) */
  private readonly card = new CardNumber(
    cardIdOf,
    () => settings().bmlNetwork,
    () => this.agent,
    (id) => this.tell({ type: "card", id }),
  );
  private settled = false;

  /**
   * **選局したエージェントのカードの番号を、観ている人に知らせる** (`CardNumber`)。途中から来た人には `add` で渡す
   */
  private learnCard(agent: number): void {
    void this.card.learn(agent);
  }

  /**
   * チューナーを使えたら呼ぶ。使えずに終えたときも呼ぶ。もうどちらかになっていればその場で。
   * 先回りしたセッションを終えるのに使う (`dropWarm`)
   */
  whenTuned(fn: () => void): void {
    if (this.settled || this.stopped) fn();
    else this.tuning.push(fn);
  }

  private settle(): void {
    this.settled = true;
    for (const fn of this.tuning.splice(0)) fn();
  }

  /** 自分の利用者がいるチューナーを覚える。一覧を取得できなければ覚えないまま (取り上げられても録画を名指しできないだけ) */
  private async locate(place: Place): Promise<void> {
    try {
      const index = tunerOf(
        await tunersOf(place.agent),
        this.channelType,
        place.channel,
        this.use,
      );
      this.tuner = index === null ? null : { agent: place.agent, index };
    } catch {
      this.tuner = null;
    }
  }

  /** 放送のままの経路 (`runRaw`・`readTlv`) が読み終えたあとの扱い (`rawEnding`) */
  private async endRaw(label: string, chase: boolean): Promise<void> {
    switch (rawEnding({ chase, fed: this.fed, stopped: this.stopped })) {
      case "ended":
        this.tell({ type: "ended" });
        return;
      case "lost":
        return await this.lose(label);
      case "died":
        this.died(label, "放送が途切れました", "映像を出せませんでした");
        return;
      case "quiet":
        return;
    }
  }

  /**
   * **チューナーから外された。** セッションを終えて、見ている人にリクエストし直させる (`lost`)。
   *
   * ここで取り直さないのは、エンコードしたものを途中から作り直すと受け側のバッファ (MSE・テレビの fMP4) が
   * 続きとして読めないため。リクエストし直せばバッファごと作り直しになり、同じ局のライブとしてそのまま繋がる。
   * リクエストし直すときの使い方はいつもの選局と同じ (`openWhenFree`)。約束どおり使ってよいチューナーがあればそこに入る。
   *
   * 録画にチューナーを取り上げられたのなら、その録画を添える (`live-yield.ts`)。画面は**リクエストし直しても入れなかったとき
   * だけ**それの追っかけに切り替える。HTTP で観ているもの (テレビのアプリ) にはストリームの中で伝えられ
   * ないので、同じものを通知 (`yielded`) でも流す
   */
  private async lose(label: string): Promise<void> {
    /*
     * 使った直後に取り上げられたら、調べた答えがまだ戻っていないことがある。待ってから読む。
     * それでも一覧から自分が消えたあとに一覧を取得していたら覚えられない (録画を名指しできず、リクエストし直すだけになる)
     */
    await this.locating;
    const where = this.tuner;
    const recording =
      where === null
        ? null
        : await yieldedTo(where.index, () => tunersOf(where.agent));
    if (this.stopped) return;
    console.warn(
      `[live] ${label}: チューナーから外されました${recording === null ? "" : ` (録画 ${recording.id} に譲った)`}`,
    );
    if (recording !== null)
      emit("yielded", {
        serviceId: this.serviceId,
        recording,
      } satisfies Yielded);
    this.tell({ type: "lost", recording });
  }

  /**
   * **番組が替わって映像・音声・字幕の並び (PMT) が変わった。** セッションを終えて、見ている人にリクエストし直させる (`restart`)。
   *
   * ffmpeg は起きたときの並びのまま音声・字幕を選んでいて (`encodeArgs` の `-map`)、音声の本数や字幕の PID が
   * 変わっても追従しない。その場で ffmpeg を起こし直さないのは `lose` と同じ理由で、時刻が 0 から数え直しになり、
   * 受け側のバッファ (MSE・テレビの fMP4) が続きとして読めない。画面はすぐリクエストし直す (音声を選び直した
   * ときと同じ。途切れるのはエンコードし始めのぶん)。新しい ffmpeg は新しい並びで起きる。
   *
   * **追っかけも同じ** (`source`)。ちがうのは、観ている側が届いたぶんを観終えてから、観ていた位置を
   * リクエストし直すこと (観ていない先を飛ばさない)。その近くをリクエストされたら変わったところのバイトから
   * 読むので (`restarted`・`chase.ts` の `resumePlan`)、前の番組の並びを読み直して作り直しを繰り返すことはない
   *
   * @param consumed 追っかけで、`source` の先頭から読んだ量 (バイト)
   */
  private restart(consumed: number): void {
    if (this.stopped) return;
    console.log(
      `[live] ${this.id}: 番組が替わって音声・字幕の構成が変わったので、作り直します`,
    );
    this.restarted?.(consumed);
    this.tell({ type: "restart" });
    this.stop();
  }

  /**
   * 届いた塊を 1 局に絞り (`pump` の説明)、**絞ったあとを** データ放送・時計・
   * Hybridcast・EIT[p/f]・自動起動の指定 (`AutoStartWatch`)・PMT の音声 (`PmtAudioWatch`)・スクランブルの判定・PAT と PMT (`psi`) の読み取りへ分ける。データ放送は誰も出していなければデコードしない (`wantData`)
   */
  private tap(filter: ServiceFilter | null, chunk: Uint8Array): Uint8Array {
    const out = filter === null ? chunk : filter.filter(chunk);
    if (filter !== null) this.tsid = filter.transportStreamId;
    if (out.length === 0) return out;
    // **188 バイトに切るのは 1 回だけ** (すべての読み取りで使い回す。ライブの処理でいちばん重いところ)
    const receivedAt = Date.now();
    const data = this.data;
    const ait =
      this.program > 0 ? (this.ait ??= new AitReader(this.program)) : null;
    if (this.program > 0 && this.source === undefined) {
      this.onAir ??= new PresentFollowing(this.program);
      this.autoStart ??= new AutoStartWatch(this.program);
      this.audioWatch ??= new PmtAudioWatch(this.program);
    }
    const onAir = this.onAir;
    const autoStart = this.autoStart;
    const audioWatch = this.audioWatch;
    let audiosChanged = false;
    let autoStartChanged = false;
    let switched = false;
    const found: Ait[] = [];
    // 追っかけ (録画のファイル) は数えない。掛かったまま録れていても、録画のほうで復号する (`encoder.ts`)
    const scramble =
      filter !== null && this.source === undefined ? this.scramble : null;
    const media =
      filter === null || scramble === null ? null : mediaPids(filter.streams);
    for (const packet of this.packets.feed(out)) {
      if (media !== null) scramble?.feed(packet, media, receivedAt);
      this.psi?.feedPacket(packet);
      data?.feedPacket(packet);
      this.clock.feedPacket(packet, receivedAt);
      ait?.feedPacket(packet, found);
      if (onAir?.feedPacket(packet) === true) switched = true;
      if (autoStart?.feedPacket(packet) === true) autoStartChanged = true;
      if (audioWatch?.feedPacket(packet) === true) audiosChanged = true;
    }
    const startsNow = autoStartChanged ? (autoStart?.value ?? null) : null;
    if (startsNow !== null) this.tell({ type: "autoStart", on: startsNow });
    if (found.length > 0) this.findHybridcast(found);
    if (scramble !== null && scramble.verdict !== null)
      this.judgeScrambled(SCRAMBLE_PACKETS);
    if (
      onAir !== null &&
      (switched || receivedAt - this.followedAt >= ON_AIR_EVERY)
    ) {
      this.followOnAir(onAir);
    }
    // 番組が替わったら、番組表の音声 (名前・デュアルモノか) も替わる
    if (audiosChanged || switched) this.followAudios();
    return out;
  }

  /** PMT の音声の ES の部品タグ。読むまでは null (`audioWatch`)。同じ局を選局する人の `nowPlaying` も使う (`pmtSeen`) */
  get pmtAudioTags(): readonly (number | null)[] | null {
    return this.audioWatch?.value ?? null;
  }

  /**
   * **選べる音声を、PMT と番組表から組み直す。変わったら `audios` で知らせる。**
   *
   * 選局の答え (`tuned`) は PMT を読む前に出すので、番組表だけで組んだ一覧になっている。番組表に無い副音声の ES は
   * そこに入らず、番組が替わっても選局し直すまで前の番組の一覧が残っていた。エンコードしている音声 (`audio`) は替えない
   */
  private followAudios(): void {
    const tags = this.pmtAudioTags;
    if (tags === null || this.transport === "tlv") return;
    const next = nowPlaying(this.serviceId, this.audio.id, false, tags).audios;
    if (JSON.stringify(next) === JSON.stringify(this.audios)) return;
    this.audios = next;
    this.tell({ type: "audios", audios: next });
  }

  /**
   * 放送の「いま」と「次」が変わった (か、しばらく突き合わせていない)。
   * **番組表に写す** (`epg.followOnAir`)。
   *
   * 書けなくても映像は止めない。番組表が予定のままになるだけで、次の突き合わせでまた写す
   */
  private followOnAir(onAir: PresentFollowing): void {
    this.followedAt = Date.now();
    const events = [onAir.present, onAir.following].filter(
      (event) => event !== null,
    );
    try {
      followOnAir(events, this.channelType);
    } catch (error) {
      console.warn(
        `[live] ${this.channelType}:${this.channel}: いまの番組を番組表に写せませんでした: ${error}`,
      );
    }
  }

  /**
   * 4K の局の、1 局に絞った TLV を MH-EIT[p/f] の読み取りへ渡す (`tap` の EIT[p/f] と同じ扱い)。
   * 詰め替え (`runMmt`)・エンコード (`pump`)・HTTP の `raw` (`relayTlv`) のどれでも読む。追っかけ (`source`) は読まない (`onAir` の説明)
   */
  private followTlv(tlv: Uint8Array): void {
    if (tlv.length === 0 || this.program <= 0 || this.source !== undefined)
      return;
    const onAir = (this.mmtOnAir ??= new MmtPresentFollowing(this.program));
    if (onAir.feed(tlv) || Date.now() - this.followedAt >= ON_AIR_EVERY)
      this.followOnAir(onAir);
  }

  /**
   * エージェントから来た TS を ffmpeg へ。**その局のぶんだけ渡す。**
   *
   * 録画と同じ絞り方 (`packages/arib/src/service-filter.ts`)。丸ごと渡すと、局が 3 つ入っている TS で
   * ffmpeg が局を見つけられずに失敗して終了する (`encodeArgs` の説明)。
   *
   * **量はほとんど減らない。** 実測は tvk で 17.6 → 16.8 Mbit/s、日テレで
   * 17.3 → 14.5 Mbit/s。同じ TS に入っている局は**同じ ES を指している**ことが
   * 多いので (tvk1/2/3 は同じ中継を流している)、落ちるのは他局ぶんの表と
   * 詰め物だけ。狙いは量ではなく、**ffmpeg に局を探させないこと**。
   *
   * **放送の番号が分からないときは絞らない。** 絞りようが無いので、
   * 丸ごと渡して ffmpeg に最初の映像を採らせる (`encodeArgs` も同じ判断)
   *
   * ## `write` の返りを待つ。**待たないとサーバごと落ちる**
   *
   * bun の `FileSink.write` は、**捌けなければ Promise を返す**
   * (捌けたときは書けた数)。放っておくと、ffmpeg が終了したあとの
   * EPIPE が**受け取る先の無い失敗**になり、bun はそれで
   * **プロセスを終わらせる**。ライブ 1 本の後始末で、録画まで止まる。
   *
   * `try`/`catch` では止まらない。例外が送出されるのではなく、捨てた Promise が
   * あとから reject されるため。実機で落ちた (字幕だけ別の ffmpeg でエンコードしていた頃の
   * 流し込みで EPIPE、終了コード 1)。同じ状況を作って数えた。
   *
   *     write を待たない   15 回中 8 回 落ちる
   *     write を待つ       15 回中 0 回
   *
   * 待つのは詰まりへの対処にもなる。捌けるまで読むのを止めれば
   * いいだけで、放送を落とすことにはならない (汲み出しは別に回っている)
   */
  private async pump(
    stream: AsyncGenerator<Uint8Array>,
    proc: ReturnType<typeof Bun.spawn>,
    /** リーダーを自分で閉じるか。ライブは起こし直しても使い回すので閉じない (`runEncode`) */
    own: boolean,
    /** この ffmpeg に字幕の出口があるか。あれば字幕を押し出すものを足す (`CaptionFlush`) */
    captions: boolean,
  ): Promise<void> {
    const writer = proc.stdin as import("bun").FileSink;
    // この ffmpeg が無音を流しているか。起こし直して切り替わっても、止めるのはこの ffmpeg のときの値で決める (`finally`)
    const silent = this.silent;
    /*
     * 4K の局は TS を経由しない。1 局に絞って詰め替えた fMP4 を渡す (`live-mmt.ts`)。ffmpeg ごとに作り直す
     * (fMP4 は init から出し直し、時刻 0 も数え直す。ffmpeg の `start:` もそこから読み直す)
     */
    const mmt = this.transport === "tlv" ? new MmtLive(this.program) : null;
    const filter =
      mmt === null && this.program > 0 ? new ServiceFilter(this.program) : null;
    const flush =
      captions && filter !== null ? new CaptionFlush(this.program) : null;
    /** この ffmpeg を起こしてから、映像・音声・字幕の並びが変わったか */
    const streams = new StreamsWatch();
    /** 先頭から読んだ量 (バイト)。追っかけで作り直したところを覚えるのに使う (`restart`) */
    let consumed = 0;
    try {
      for (;;) {
        // `for await` にしない。抜けるとリーダーごと閉じてしまう (使い回せなくなる)
        let next: IteratorResult<Uint8Array>;
        const waiting = this.input.begin(Date.now());
        try {
          next = await stream.next();
          this.input.end(waiting, Date.now());
        } catch (error) {
          // 待ちとして数え続けないよう捨てる (`InputGaps.cancel`)
          this.input.cancel(waiting);
          // チューナーのストリームが例外で切れた (エージェントが落ちた・取り上げられた)。追っかけのファイルは数えない
          if (!own) this.cut = true;
          throw error;
        }
        if (next.done === true) {
          if (!own) this.cut = true;
          break;
        }
        if (!own) {
          this.fed = true;
          this.opening.firstByte ??= this.since();
        }
        /*
         * 起こし直したあとの古い流し込みは抜ける。その 1 塊は捨てるが、次の ffmpeg は
         * どのみちキーフレームから始めるので欠けは見えない
         */
        if (this.stopped || this.proc !== proc) break;
        consumed += next.value.length;
        if (mmt !== null) {
          const read = mmt.feed(next.value);
          if (!this.takeMmt(read, mmt, consumed)) break;
          for (const segment of read.segments) {
            await writer.write(segment.data);
            await writer.flush();
          }
          continue;
        }
        const out = this.tap(filter, next.value);
        if (filter !== null && streams.changed(filter)) {
          this.restart(consumed);
          break;
        }
        // 無音を流しているときは、ffmpeg は TS を読まない (`encodeArgs` の `silent`)。データ放送などへ分けるだけ
        if (out.length === 0 || silent) continue;
        // **書けたことを待つ** (上の説明)。待たないと、失敗したときに受け止める先がない
        await writer.write(flush === null ? out : flush.feed(out));
        await writer.flush();
      }
    } finally {
      if (own) await stream.return(undefined);
      endInput(proc);
      /*
       * 無音を流している ffmpeg は TS を読まないので、入力を閉じても終わらない。止めないと、チューナーから外されたときも
       * 終わるのを待ったまま (`runEncode`) になり、セッションが終わらない
       */
      if (silent) proc.kill();
    }
  }

  /**
   * GPU のせいだったと決める。**ソフトウェアに替えて映像が出たときだけ**。選局直後で
   * 映像がまだ来ていない・入力が途切れた、のように GPU と関係なく失敗したのなら、
   * ソフトウェアでも出ずに「映像を出せませんでした」になる。そのとき GPU を 15 分
   * 外したり「GPU でエンコードできなかった」と出したりすると、誤った理由になる。
   * 同時に開ける数を超えただけなら覚えず (`blameLiveHw`)、断り書きもその文にする (`GPU_BUSY`)
   */
  private blameGpu(): void {
    if (this.blame === null) return;
    const kept = blameLiveHw(this.codec, this.blame.hw, this.blame.busy);
    this.blame = null;
    this.note = { type: "notice", message: kept ? GPU_GAVE_UP : GPU_BUSY };
    this.tell(this.note);
  }

  /**
   * **エンコードが実時間に追いつかなければ、軽い組み合わせで作り直す** (docs/stream.md「エンコードが遅れたとき」)。
   * 映像の塊を出すたびに呼ぶ。速さ (`speed`) が `ENCODE_SLOW` を切ったまま `LIGHT_LAG` 続いたら、`nextLight` の順で 1 つ軽くする。
   *
   * - **決めるのはサーバ。** 速さはこのセッションのエンコードの値で、観ている人の端末の都合ではない。画面は指示を送らない
   * - **観ている人全員に効く。** 同じセッションを共有している人は、同じ遅れを受けている。軽くしたものは受け継がせ
   *   (`lightened`)、`restart` で全員にリクエストし直させる (番組が替わったときと同じ。途切れるのはエンコードし始めのぶん)。
   *   作り直した新しいセッションは、閉じるまで軽いまま (戻さない)
   * - **ライブだけ。** 追っかけは録画の書き込みを待つ間も速さが 1 を割るので、エンコードの遅れと読み分けられない
   * - コーデックを替える軽くし方 (ソフトウェアの AV1 → GPU の H.264 など) はしない。セッションの目印 (`key`) が変わるので、
   *   画面がコーデックを選び直す
   */
  private lighten(now: number): void {
    if (this.source !== undefined || this.stopped) return;
    const speed = this.speed;
    const codec = this.codec;
    const verdict = this.lag.tick(
      now,
      speed,
      {
        codec,
        rung: this.rung,
        light: this.light,
        software: this.software,
        gpuReady: () =>
          codec !== "audio" &&
          // 起こすときと同じ経路で引く (`runEncode` の `pickHw`。映像が HEVC ならデコードを GPU に載せない)
          liveHwAvailable(
            codec,
            this.broadcast !== "hevc" && !this.hevcVideo,
          ) !== null,
      },
      this.gap,
    );
    if (verdict === null) return;
    if (verdict === "heavy") {
      console.warn(
        `[live] ${this.id}: エンコードが実時間に追いつきません (${speed} 倍)。これより軽い組み合わせはありません`,
      );
      return;
    }
    keepLight(this.id, verdict.light);
    console.warn(
      `[live] ${this.id}: エンコードが実時間に追いつかない (${speed} 倍) ので、${verdict.step === "half" ? "30 コマ" : "GPU"} で作り直します`,
    );
    for (const notice of lightNotices(verdict.step)) this.tell(notice);
    this.stop();
  }

  /**
   * ffmpeg が出した fMP4 を割って配る。**割る道具は ffmpeg ごとに作り**、起こし直したとき
   * (`runEncode`)、前の ffmpeg の書きかけを次へ持ち越さない。H.265 の `hev1` は `hvc1` にしてから配る (`mp4/hvc1.ts`)
   */
  private async drain(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
    const splitter = new Fmp4Splitter();
    const hvc1 = new Hvc1Fmp4();
    for await (const chunk of chunks(
      proc.stdout as ReadableStream<Uint8Array>,
    )) {
      // 起こし直したあとに届いた前の ffmpeg の残りは数えない
      for (const segment of splitter.feed(chunk).flatMap((s) => hvc1.push(s)))
        this.deliver(segment, this.proc === proc);
    }
  }

  /**
   * **詰め替えた映像が `tuned` で答えた型に収まらなければ、init を配る前に答え直す** (8K の局。`#lib/live.ts` の `broadcastHevc`)。
   * 答えるときはまだ映像を読んでいないので、サーバが起動してから初めて開いた 8K の局だけで起きる。次からは覚えた型で答える
   */
  private learnVideo(init: Uint8Array): void {
    const video = videoCodecOf(init);
    if (
      video === null ||
      broadcastHevc(video) === broadcastHevc(this.broadcastVideo)
    )
      return;
    this.broadcastVideo = video;
    if (this.source === undefined) {
      if (broadcastHevc(video) === BROADCAST_HEVC)
        broadcastVideos.delete(this.serviceId);
      else broadcastVideos.set(this.serviceId, video);
    }
    console.log(`[live] ${this.id}: 映像は ${video} なので、答え直します`);
    this.retell();
  }

  /**
   * fMP4 の init か media を 1 つ配る (`drain` が ffmpeg の出力を割ったもの、`runMmt` が詰め替えたもの)。
   * `current` はいまの ffmpeg (詰め替えはいつも) が出したものか。違えば開くまでの内訳と速さに数えない
   */
  private deliver(segment: Fmp4Segment, current: boolean): void {
    if (segment.kind === "init") {
      if (this.passthrough) this.learnVideo(segment.data);
      this.init = segment.data;
      if (current) {
        this.length.init(segment.data);
        this.opening.init ??= this.since();
      }
      for (const viewer of this.viewers)
        this.hand(viewer, CHANNEL.videoInit, segment.data);
      return;
    }
    if (current && !this.produced) {
      this.produced = true;
      this.blameGpu();
      if (this.opening.media === undefined) {
        this.opening.media = this.since();
        console.log(
          openingLine(
            `${this.channelType}:${this.channel}`,
            this.opening,
            this.way,
          ),
        );
      }
    }
    if (current) {
      this.media += this.length.media(segment.data);
      const now = Date.now();
      this.meter.record(now, this.media, now);
      this.lighten(now);
    }
    for (const viewer of this.viewers)
      this.hand(viewer, CHANNEL.videoMedia, segment.data);
    this.tellClock();
  }

  /**
   * 4K の局の塊を読んだ結果のうち、fMP4 のほかのもの (`live-mmt.ts`)。字幕の文字の配置を配り、時計の組を覚え、MH-EIT[p/f] を読む (`followTlv`)。
   * 続けてよければ true。番組が替わってアセットの並びが変わったら作り直す (`restart`。false)。映像・音声がスクランブルされたまま
   * 届き続けていたら理由を伝えて終える (`judgeScrambled`。終わるまでは読み続ける)
   */
  private takeMmt(read: MmtOut, mmt: MmtLive, consumed: number): boolean {
    if (read.changed) {
      this.restart(consumed);
      return false;
    }
    /*
     * スクランブルは TS の局と同じ決まりで決める (`LastingScramble`。窓ごとに数え、掛かったままの窓が 3 秒続いたら理由を伝えて終える)。
     * 追っかけ (録画のファイル) は数えない
     */
    if (this.source === undefined && this.scramble !== null) {
      this.scramble.add(read.media.total, read.media.scrambled, Date.now());
      if (this.scramble.verdict !== null) this.judgeScrambled(SCRAMBLE_PACKETS);
    }
    this.followTlv(read.tlv);
    if (mmt.hasCaptions && this.list.add(null))
      for (const viewer of this.viewers)
        this.tellCaptions(viewer, this.list.tracks);
    if (read.anchor !== null)
      this.mmtAnchor = { pcr: read.anchor.media, unixMs: read.anchor.unixMs };
    /*
     * 字幕の時刻は詰め替えた fMP4 の物差し。ffmpeg に渡したときは、ffmpeg が入力で 0 に寄せたぶん (`start:`) を引くと
     * 出力の物差しになる (時計と同じ。`clockNotice`)。読めるまでは寄せていないとみる (fMP4 の始まりは 0 の近く)
     */
    const shift =
      this.passthrough || !Number.isFinite(this.startPts) ? 0 : this.startPts;
    for (const caption of read.captions)
      this.deliverText({
        at: Math.max(0, caption.at - shift * 1000),
        page: caption.page,
        language: 1,
      });
    return true;
  }

  /**
   * ffmpeg が出した字幕を割って配る。**時刻はコマに付いてくる。**
   *
   * コンテナは Matroska ([ts/mkv.ts](../ts/mkv.ts))。並べただけでは
   * 時刻が乗らず、別の ffmpeg で出させると入力の寄せ幅が違ってずれる (`captions.ts`)
   */
  private async subtitles(pipe: ReadableStream<Uint8Array>): Promise<void> {
    // 割る道具もデコードする側も ffmpeg ごと (`drain` と同じ理由。デコードする側は書式を字幕文を跨いで持つ)
    const frames = new MkvSplitter();
    const text = new CaptionText();
    for await (const chunk of chunks(pipe)) {
      for (const found of frames.feed(chunk)) {
        for (const shown of text.feed(found)) this.deliverText(shown);
        // 載っている言語が分かった・変わった。選べるように知らせ直す
        if (text.languagesChanged) {
          const before = new Map(
            [...this.viewers].map((viewer) => [
              viewer,
              this.languageOf(viewer),
            ]),
          );
          this.languages = text.languages;
          for (const viewer of this.viewers) {
            this.tellCaptions(viewer, this.list.tracks);
            // 出す言語が変わった人 (選んだ言語がこの番組に無い) には、その言語でいま出ている 1 枚を渡す
            if (before.get(viewer) !== this.languageOf(viewer))
              this.handShowing(viewer);
          }
        }
      }
    }
  }

  /** 文字の配置を 1 枚配る。**デコードして出てくるのは変わったときだけ**なので、間引かない */
  private deliverText(shown: CaptionShown): void {
    this.showing.set(shown.language, shown);
    for (const viewer of this.viewers) {
      if (this.languageOf(viewer) === shown.language)
        this.handText(viewer, shown);
    }
  }

  /** 選べる字幕を 1 人に知らせる (`captionsNotice`。言語はその人の `Viewer.language`) */
  private tellCaptions(viewer: Viewer, tracks: CaptionTrack[]): void {
    this.tellOne(
      viewer,
      captionsNotice(
        tracks,
        this.track,
        this.languages,
        this.languageOf(viewer),
      ),
    );
  }

  /** その人に出す言語 (`pickLanguage`) */
  private languageOf(viewer: Viewer): number {
    return pickLanguage(this.languages, viewer.language ?? 1);
  }

  /**
   * 字幕の言語を選び直す (`{ type: 'language' }`)。**再エンコードしない**。全部の言語をデコードしているので、
   * 出すものを替えて、その言語でいま出ている 1 枚を渡すだけ (無ければ空の 1 枚で前の言語の字幕を消す)
   */
  setLanguage(viewer: Viewer, language: number): void {
    viewer.language = language;
    if (!this.viewers.has(viewer)) return;
    if (this.list.tracks.length > 0)
      this.tellCaptions(viewer, this.list.tracks);
    this.handShowing(viewer);
  }

  /** その人の言語でいま出ている 1 枚を渡す。無ければ空の 1 枚で、前の言語の字幕を消す */
  private handShowing(viewer: Viewer): void {
    const showing = this.showing.get(this.languageOf(viewer));
    if (showing !== undefined) {
      this.handText(viewer, showing);
      return;
    }
    // 時刻はいま出ている中でいちばん新しいものに揃える (受け側はその位置で前の 1 枚を置き換える)
    const at = Math.max(0, ...[...this.showing.values()].map((s) => s.at));
    this.handText(viewer, {
      at,
      page: {
        v: CAPTION_TEXT_VERSION,
        plane: [960, 540],
        duration: null,
        runs: [],
      },
    });
  }

  /**
   * データ放送を配る。**中身は JSON** で、組み立て終わったモジュールの中の画像や音は
   * base64 で入っている (デコードする `packages/arib/src/bml.ts` がそう出す)。
   *
   * 映像と違って**捨てない**。落とすと、そのモジュールが次に回ってくるまで
   * 画面が欠けたままになる (カルーセルは数秒から数十秒で一周する)
   */
  private handData(message: ResponseMessage): void {
    const wanting = [...this.viewers].filter((viewer) => viewer.wantsData);
    if (wanting.length === 0) return;
    /*
     * **番組が変わったら伝え直す。** カルーセルの一覧が来るたびに見る
     * (数十秒に 1 回)。そのために時計を 1 つ増やすほどのことではない
     */
    if (message.type === "moduleListUpdated") {
      const program = this.programInfo();
      if (
        program?.type === "programInfo" &&
        (this.toldEvent !== program.eventId ||
          this.toldTsid !== program.transportStreamId)
      ) {
        this.toldEvent = program.eventId;
        this.toldTsid = program.transportStreamId;
        for (const viewer of wanting) this.tellData(viewer, program);
      }
    }
    // **JSON にするのは 1 回だけ。** 人数ぶん JSON にすると、人が増えたぶんだけ同じ変換を繰り返す
    const data = json(message);
    for (const viewer of wanting)
      viewer.connection.send(CHANNEL.data, 0n, data);
  }

  private tellData(viewer: Viewer, message: ResponseMessage): void {
    viewer.connection.send(CHANNEL.data, 0n, json(message));
  }

  /**
   * いま流れている番組を、データ放送の側に伝える。**自前の番組表から作る。**
   *
   * 描く側 (`bml/resources.ts`) は局が替わったかの判断や `browser.getProgramID` などに使う。
   * 放送の EIT/SDT/NIT から組み立てることもできるが、denpa は同じものを
   * **もっと確かな形式で持っている** (番組表は溜め込んであり、放送を待たなくていい)。
   *
   * **`transportStreamId` だけは放送から取得します** (`ServiceFilter` が絞るときに
   * 読んだ PAT の値)。番組表には要らないので集めていませんが、**データ放送が
   * 受信機に問い合わせます**。テレ朝の TVer リンクは `browser.getProgramID(4)` で
   * これを取り、TVer のサーバへ機器の識別子と並べて送る。`null` のままだと
   * 文字の "null" が飛んで、あちらが `e` を返し、画面には
   * 「情報を取得することができませんでした。[エラーコード:DT-RE]」とだけ出ます
   * (実機で再現。`DT` は dtoken_common、`RE` は返り `e` の意味)。
   *
   * **PAT を読むまでは null のまま伝わります**。読めた時点で伝え直すので
   * (`handData` の `toldTsid`)、押すのが早すぎても待っていれば揃います
   */
  private programInfo(): ResponseMessage | null {
    const service = serviceOf(this.serviceId);
    if (service === undefined) return null;
    const program = orm()
      .select({
        event_id: programs.event_id,
        name: programs.name,
        start_at: programs.start_at,
        end_at: programs.end_at,
      })
      .from(programs)
      .where(airingAt(this.serviceId))
      .get();
    return {
      type: "programInfo",
      originalNetworkId: service.network_id,
      networkId: service.network_id,
      transportStreamId: this.tsid,
      serviceId: service.service_id,
      eventId: program?.event_id ?? null,
      eventName: program?.name ?? null,
      startTimeUnixMillis: program?.start_at ?? null,
      durationSeconds:
        program === undefined
          ? null
          : Math.round((program.end_at - program.start_at) / 1000),
      indefiniteDuration: false,
    };
  }

  private handText(
    viewer: Viewer,
    shown: Pick<CaptionShown, "at" | "page">,
  ): void {
    const { kind, pts, data } = textFrame(shown);
    viewer.connection.send(kind, pts, data);
  }

  /**
   * ffmpeg の標準エラーから、**選べる字幕と失敗**を読み取る。
   *
   * エンコードできない理由 (音声が無い・解像度が変わった) はここにしか出ない。
   * 捨てていると「映像が出ない」としか分からなくなる。
   *
   * `-loglevel` は下げられない (選べる字幕が info で出る) ので、要らない行も
   * 流れてくる。**残すのは本当に失敗した行だけ** (`worthLogging`)。放送の
   * 欠けは日常的にあってデコーダがそのたびに警告を出力するので、そこまで残すと
   * **本当の失敗が埋もれる**
   */
  private async watch(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
    /*
     * **起きたときの一覧に数える。** 放送のままの経路で字幕の ffmpeg を起こし直したら (`captions`)、
     * 古いほうの残りの行は新しい一覧にも「字幕が無い」にも入れない
     */
    const list = this.list;
    for await (const line of lines(proc.stderr as ReadableStream<Uint8Array>)) {
      if (list !== this.list) return;
      /*
       * **選べる字幕は入力の見出しに出ている。** 1 枚も来ていなくても
       * 分かるので、画面は待たずに切り替えを出せる (間隔の空く番組で
       * ボタンが出なかったのはこれを見ていなかったため)
       */
      if (list.feed(line)) {
        for (const viewer of this.viewers)
          this.tellCaptions(viewer, list.tracks);
        continue;
      }
      // 入力の見出しに出ている「0 に寄せたぶん」。時計を配るのに要る
      if (!Number.isFinite(this.startPts) && line.includes("start:")) {
        this.startPts = parseStart(line);
        this.startAt = Date.now();
        // 起こし直したあとの新しい対応は、次の塊で配る (`CLOCK_EVERY` を待たない)
        this.toldClockAt = 0;
      }
      // 字幕が無い放送。**映像ごと落ちる**ので、字幕なしで再エンコードする (`runEncode`)
      const noSubtitle = NO_SUBTITLE.test(line);
      if (noSubtitle) this.noSubtitle = true;
      // 局の映像か音声が無い。字幕なしで起こし直しても同じところで失敗する (`runEncode`)
      this.noMedia ??= missingMedia(line);
      // NVENC の同時に開ける数を超えた。GPU からソフトウェアに切り替えても方式は覚えない (`runEncode`・`blameGpu`)
      if (nvencBusy(line)) this.busy = true;
      // 字幕を指定できなかった行も残す。字幕なしで起動し直した理由 (`runEncode`・`captions`) をログから追えるように
      if (worthLogging(line) || noSubtitle) {
        console.warn(
          `[live] ${this.channelType}:${this.channel} ffmpeg: ${line.trim()}`,
        );
      }
    }
  }

  /**
   * Hybridcast が載っていれば、在ることと行き先を伝える。
   *
   * **同じものは伝え直さない。** 放送は同じ表を数秒ごとに繰り返し流すので、
   * そのまま配ると毎秒の通知になる。
   *
   * `autostart` のものだけ出す判断はしません。テレビが勝手に始めるかどうかの
   * 違いでしかなく、`present` (人が呼んだら始めるもの) も**在ることに変わりは
   * ない**ためです。押したときの言い方だけ変えます
   */
  private findHybridcast(found: Ait[]): void {
    for (const ait of found) {
      if (ait.applicationType !== APPLICATION_TYPE_HTML5) continue;
      const apps: HybridcastLink[] = ait.applications
        .filter(
          (app) =>
            app.controlCode === CONTROL.autostart ||
            app.controlCode === CONTROL.present,
        )
        .map((app) => ({
          name: app.name,
          url: app.url,
          organisationId: app.organisationId,
          applicationId: app.applicationId,
          autostart: app.controlCode === CONTROL.autostart,
        }));
      const mark = JSON.stringify(apps);
      if (mark === this.toldApps) continue;
      this.toldApps = mark;
      // 行き先をログにも出す。画面のボタンは window.open で URL をコピーできず、
      // WS はバイナリ多重化なので DevTools でも読みにくい。切り分け (疎通確認など) に要る
      for (const app of apps)
        console.log(`[hybridcast] ${app.name || "(名前なし)"}: ${app.url}`);
      this.tell({ type: "hybridcast", apps });
    }
  }

  private tell(notice: Notice): void {
    for (const viewer of this.viewers) this.tellOne(viewer, notice);
  }

  private tellOne(viewer: Viewer, notice: Notice): void {
    viewer.connection.send(CHANNEL.control, 0n, json(notice));
  }

  /** 終えたときに呼ぶもの (`whenStopped`) */
  private readonly stopping: (() => void)[] = [];

  /** 終えたら呼ぶ。取った枠を返す (`watch`・`openChase`) のと、先回りしたものを外す (`warm`) のに使う。もう終えていればその場で */
  whenStopped(fn: () => void): void {
    if (this.stopped) fn();
    else this.stopping.push(fn);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.noteWatching();
    this.aborter.abort();
    this.proc?.kill();
    /*
     * 段 0 の変換の数えはここで返す (ffmpeg が終わるのを待たない)。待つと、ひとりで観ている段 0 から段を下げるとき、
     * 抜けた直後に取る枠 (`attend` の `rungPlan`) が古い変換をまだ数えていて断られる。返すのは 1 回だけ (`Held.release`)。
     * 前は段 0 の変換を枠に数えていなかったので、終わりかけの ffmpeg と次の変換が短い間重なるのは前と同じ
     */
    for (const held of this.lives) held.release();
    this.lives.clear();
    this.dropReserved();
    this.data?.close();
    // 脇から字幕かデータ放送だけ受け取っている人は、映像が終わったことを知らないので伝えて閉じさせる
    for (const viewer of this.viewers)
      if (viewer.side === true) this.tellOne(viewer, { type: "ended" });
    // 選び直しで同じ目印の新しいものが載っていたら、そちらは消さない
    if (sessions.get(this.id) === this) sessions.delete(this.id);
    for (const fn of this.stopping.splice(0)) fn();
    this.settle();
    this.formatKnown();
  }

  /**
   * **エンコードせずに、1 局に絞った TS をそのまま配る** (stream.md#放送そのままmpeg-2を送る)。
   *
   *     エージェント → 1 局に絞る → WebSocket (`CHANNEL.rawTs`) → ブラウザが自分でデコードする
   *
   * 映像の ffmpeg は起こさない。立ち上がりの 40〜270 ms も、エンコードしているぶんの遅れも、サーバの
   * CPU (350〜470%) も消える。**起こすのは字幕を写す ffmpeg だけ** (`rawCaptionArgs`)。
   * 字幕は denpa がデコードして文字の配置にする (エンコードの経路と同じ)。
   *
   * **字幕の ffmpeg は PAT と PMT を読んでから起こす** (`PsiHead`)。PMT に字幕が無ければ起こさない。
   * **字幕の ffmpeg が失敗しても映像は止めない。** エンコードの経路と違って、映像はそもそも
   * ffmpeg を通っていない。字幕を見つけられずに失敗したら、覚えておいて (`captionless`)
   * 次からは起こさない
   *
   * **追っかけも同じ** (`source`。録画中のファイルを読む)。違うのは終わり方だけで、読み切ったら `ended` を伝えて閉じる
   * (エンコードの経路と同じ)。番組が替わっても作り直さないので `restart` は無い
   */
  private async runRaw(label: string): Promise<void> {
    let captioner: RawCaptions | null = null;
    const chase = this.source !== undefined;
    try {
      const tuned = this.source?.() ?? (await this.tune());
      if (!chase) this.opening.tuned = this.since();
      // 4K の局は 1 局に絞った TLV をそのまま流す (HTTP の `codec=raw` だけ。画面の「放送のまま」は詰め替えの `runMmt`)
      if (this.transport === "tlv") return await this.relayTlv(label, tuned);
      let input = chunks(tuned);
      /*
       * **ライブは、送り始める前に PMT で映像のコーデックを見る。** TS に HEVC を入れて送る 4K の局なら、画面の MPEG-2 の
       * デコーダでは観られないので、HEVC の詰め替え (端末が HEVC を再生できなければエンコード) に替えて、エンコードの経路へ
       * 渡す (`servedFormat`・`switchFormat`)。絞る側 (`ServiceFilter`) も PMT を読むまで何も出さないので、待っても遅れない
       */
      /*
       * **追っかけも、開く前に録画の PMT を読めなかったもの (録り始めたばかり) も、送る前に PMT を読む** (`learnsBroadcast`)。
       * 録画の先頭にはすぐ PMT が書かれるので、伸びている録画のストリームから読む。HEVC なら 4K の局の録画と同じく
       * 放送の HEVC を写したものに替え (`chaseRawServed`)、読み直したストリームでエンコードの経路へ渡す
       * (追っかけは ffmpeg を起こすたびに `source` から読み直す。読んだぶんは閉じる)。読めた答えは録画ごとに覚える
       */
      if (this.readsVideo()) {
        // `head.stream` はまだ読み始めていないので、閉じても中の finally が走らない。追っかけの録画は元の `read` で閉じる
        const read = input;
        const head = await peekPmt(read, this.program, PMT_WAIT);
        input = head.stream;
        if (this.stopped) {
          if (chase) void read.return(undefined);
          return;
        }
        if (chase && head.count !== null)
          this.learnsBroadcast?.(head.video === "hevc" ? "hevc" : "mpeg2");
        const served = chase
          ? chaseRawServed(this.asked, head.video)
          : servedFormat(this.asked, head.video, this.playable);
        if (served === null) {
          this.died(label, "playable に HEVC・H.264・AV1 が無い", NO_FORMAT);
          return;
        }
        if (!served.raw) {
          this.switchFormat(served);
          if (!chase) return await this.runEncode(label, input);
          void read.return(undefined);
          return await this.runEncode(label);
        }
      }
      this.formatKnown();
      const filter = this.program > 0 ? new ServiceFilter(this.program) : null;
      const streams = new StreamsWatch();
      /*
       * **字幕を写す ffmpeg は、PAT と PMT を読んでから起こす** (`PsiHead`)。入力の先頭にその 2 つを置くので、ffmpeg は
       * ストリームのどこから受け取っても局の字幕を指定できる。PMT に字幕が無ければ起こさない。
       * 局の番号が分からない (0 以下) なら絞らないので、初めから起こす
       */
      this.psi = filter === null ? null : new PsiHead(this.program);
      /** 字幕を写す ffmpeg をまだ起こしていないか。PMT を読んで決めたら false。番組が替わったら決め直す */
      let undecided = !remembered(captionless, this.serviceId);
      if (undecided && this.psi === null) {
        captioner = this.captions(null);
        undecided = false;
      }
      try {
        for await (const chunk of timedInput(input, this.input)) {
          if (this.stopped) break;
          this.fed = true;
          if (!chase) this.opening.firstByte ??= this.since();
          const out = this.tap(filter, chunk);
          /*
           * **番組が替わって並びが変わったら、字幕の ffmpeg だけ起こし直す** (`StreamsWatch`)。
           * 映像と音声は受け側が PMT を読んで自分で追う (`packages/arib/src/pes.ts` の `PesDemuxer`)。字幕は放送の
           * PTS のまま写すので (`-copyts`)、起こし直しても時刻は続く。字幕が無かった局にも増えて
           * いるかもしれないので、覚えていた「字幕が無い」は忘れて起こす
           */
          if (filter !== null && streams.changed(filter)) {
            console.log(
              `[live] ${this.id}: 番組が替わって音声・字幕の構成が変わったので、字幕を写し直します`,
            );
            captioner?.stop();
            captioner = null;
            captionless.delete(this.serviceId);
            // 選べる字幕は新しい ffmpeg の見出しから数え直す。前の番組の字幕は残さない
            this.showing.clear();
            this.languages = [];
            for (const viewer of this.viewers) this.tellCaptions(viewer, []);
            undecided = true;
          }
          /*
           * 並びが変わった PMT は、`tap` が同じ `out` のパケットとして `psi` にも渡し終えている (`ServiceFilter` が通した PMT のパケットが `out` に入る)。
           * そのため、いつも新しい PMT で決める
           */
          const start = undecided
            ? (this.psi?.captionStart(this.track) ?? null)
            : null;
          if (start !== null) {
            undecided = false;
            if (start !== false) captioner = this.captions(start);
            else
              console.log(
                `[live] ${this.id}: PMT に ${this.track + 1} 本目の字幕が無いので、字幕を写す ffmpeg を起動しません`,
              );
          }
          if (out.length === 0) continue;
          if (this.opening.sent === undefined) {
            this.opening.sent = this.since();
            console.log(
              rawOpeningLine(
                `${this.channelType}:${this.channel}`,
                this.opening,
              ),
            );
          }
          // ライブは詰まったら捨てる。追っかけは捨てずに読むほうを止める (`hand` の説明)
          for (const viewer of this.viewers)
            this.hand(viewer, CHANNEL.rawTs, out);
          this.tellClock();
          captioner?.feed(out);
        }
      } catch (error) {
        // 届く前に切れたのは選局の失敗 (下の catch)。届いたあとなら外された
        if (!this.fed || chase) throw error;
      }
      return await this.endRaw(label, chase);
    } catch (error) {
      if (chase) this.died(label, String(error), "録画を読めませんでした");
      else await this.notTuned(label, error);
    } finally {
      captioner?.stop();
      // スクランブルの理由を伝え終えてから終える (`endScrambled`)
      await this.ending;
      this.stop();
    }
  }

  /**
   * **4K の局の放送の HEVC と AAC を、エンコードせずに fMP4 に詰め替えて配る** (`passthrough`。docs/stream.md「4K の局のライブ」)。
   *
   *     エージェント (TLV) → 1 局に絞る → 映像・音声を取り出して fMP4 に詰め替える (`live-mmt.ts`) → WebSocket → MSE
   *
   * ffmpeg は起こさない。字幕も denpa が TTML から作る。途切れたときの扱いは放送そのまま (`runRaw`) と同じ。
   * **追っかけも同じ** (`source`。4K の局の録画 `.mmts` を読む)。読み切ったら `ended` を伝えて閉じる
   */
  private async runMmt(label: string): Promise<void> {
    const chase = this.source !== undefined;
    try {
      const tuned = this.source?.() ?? (await this.tune());
      if (!chase) this.opening.tuned = this.since();
      this.way = "hevc・詰め替え";
      const mmt = new MmtLive(this.program);
      let consumed = 0;
      await this.readTlv(label, tuned, (chunk) => {
        consumed += chunk.length;
        const read = mmt.feed(chunk);
        if (!this.takeMmt(read, mmt, consumed)) return false;
        for (const segment of read.segments) this.deliver(segment, true);
        return true;
      });
    } catch (error) {
      if (chase) this.died(label, String(error), "録画を読めませんでした");
      else await this.notTuned(label, error);
    } finally {
      this.stop();
    }
  }

  /** 4K の局の、1 局に絞った TLV をそのまま配る (HTTP の `codec=raw`。`runRaw`) */
  private relayTlv(
    label: string,
    tuned: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const filter = new MmtServiceFilter(this.program);
    return this.readTlv(label, tuned, (chunk) => {
      const out = filter.filter(chunk);
      this.followTlv(out);
      if (out.length > 0)
        for (const viewer of this.viewers)
          this.hand(viewer, CHANNEL.rawTs, out);
      return true;
    });
  }

  /**
   * チューナーの TLV を塊ごとに `each` へ渡す (4K の局。`runMmt`・`relayTlv`)。`each` が false を返したら抜ける。
   * 尽きたら放送そのままの経路と同じく、外されたならリクエストし直させ、何も届かずに途切れたなら理由を伝える (`rawEnding`)
   */
  private async readTlv(
    label: string,
    tuned: ReadableStream<Uint8Array>,
    each: (chunk: Uint8Array) => boolean,
  ): Promise<void> {
    // 追っかけ (`source`) は録画のファイルを読む。読み切ったら終わり (`rawEnding`)
    const chase = this.source !== undefined;
    let left = false;
    try {
      for await (const chunk of timedInput(chunks(tuned), this.input)) {
        if (this.stopped) break;
        this.fed = true;
        if (!chase) this.opening.firstByte ??= this.since();
        if (!each(chunk)) {
          left = true;
          break;
        }
      }
    } catch (error) {
      // 届く前に切れたのは選局の失敗 (呼ぶ側の catch)。届いたあとなら外された。追っかけは読めなかった
      if (!this.fed || chase) throw error;
    }
    // 作り直す (`restart`)・終える (`takeMmt`) と決めて抜けたなら、終わりの扱いはそちらで済んでいる
    if (left) return;
    await this.endRaw(label, chase);
  }

  /**
   * 放送そのままの経路の字幕の ffmpeg を起こす (`rawCaptionArgs`)。**字幕のパイプと見出しを汲み続ける。**
   * 選べる字幕と「字幕が無い」もここの見出しから読み取る。**起こし直したら数え直す** (`runRaw`。番組が替わった)。
   * 起こせなければ null (字幕を出さずに映像を流し続ける)
   */
  private captions(head: Uint8Array | null): RawCaptions | null {
    this.list = new TrackList(this.program);
    this.noSubtitle = false;
    let started: ReturnType<typeof spawnCaptioner>;
    try {
      started = spawnCaptioner(this.program, this.track);
    } catch (error) {
      console.warn(
        `[live] ${this.id}: 字幕を写す ffmpeg を起動できないので、字幕を出しません (映像は止めません): ${error}`,
      );
      return null;
    }
    const { proc, pipe } = started;
    const list = this.list;
    void this.watch(proc)
      .then(() => {
        // 起こし直されたあとの古いものは、「字幕が無い」を覚えさせない
        if (list !== this.list || !this.noSubtitle) return;
        console.warn(
          `[live] ${this.id}: 字幕を写す ffmpeg が局の字幕を見つけられずに終了したので、この局の字幕は ${FORGET / 60_000} 分写しません (番組が替われば起動し直します。映像は止めません)`,
        );
        captionless.set(this.serviceId, Date.now());
      })
      .catch(() => undefined);
    void this.subtitles(pipe).catch(() => undefined);
    return new RawCaptions(proc, this.program, head);
  }
}

/**
 * 放送そのままの経路で字幕を写させている ffmpeg への流し込み。**映像を待たせない。**
 *
 * エンコードの経路では書き込みが捌けるまで待つ (`Session.pump`)。そうしないと失敗したときに
 * サーバごと落ちるため。ここでも待つが、**待っている間に来た塊は字幕の側には渡さない**。
 * 映像はブラウザへ直に流れているので、字幕のために読むのを止めると映像まで止まる。
 * 取りこぼした塊で字幕が 1 枚欠けることはありうるが、映像が止まるよりずっといい
 */
class RawCaptions {
  private busy = false;
  private dead = false;
  /** 字幕を押し出すものを足す (`CaptionFlush`)。書かずに捨てる塊も通して、PES の切れ目を数え続ける */
  private readonly flush: CaptionFlush;

  /**
   * @param head 最初の塊の前に書く PAT と PMT (`PsiHead`)。ffmpeg が入力を探る間に読めるように、ストリームのどこから渡しても先頭に置く
   */
  constructor(
    private readonly proc: ReturnType<typeof Bun.spawn>,
    program: number,
    private head: Uint8Array | null,
  ) {
    this.flush = new CaptionFlush(program);
  }

  feed(chunk: Uint8Array): void {
    if (this.dead) return;
    const flushed = this.flush.feed(chunk);
    if (this.busy) return;
    this.busy = true;
    const data =
      this.head === null ? flushed : concatBytes([this.head, flushed]);
    this.head = null;
    const writer = this.proc.stdin as import("bun").FileSink;
    // **返りは必ず受ける** (捨てた Promise が reject されると bun ごと落ちる。`Session.pump`)
    Promise.resolve()
      .then(() => writer.write(data))
      .then(() => writer.flush())
      .then(
        () => {
          this.busy = false;
        },
        () => {
          this.dead = true;
        },
      );
  }

  stop(): void {
    this.dead = true;
    endInput(this.proc);
    this.proc.kill();
  }
}

/**
 * エンコードしているものの目印。**局・音声・エンコード方式・字幕まで含める。**
 *
 * 1 つの物理チャンネルに複数の局が入っているので、チャンネルだけでは足りない。
 * 局を名指しで選んでいる以上、出てくる映像が局ごとに違う。**音声も同じ**で、
 * 二カ国語を主音声で見ている人と副音声で見ている人は別のものをエンコードしている。
 * **エンコード方式 (H.264 / H.265 / AV1) も同じ**で、選んだ方式が違えば別のものになる。
 * 混ぜると片方が意図しないものを見ることになる。チューナーはエージェント側で
 * 共有になるので、増えるのは ffmpeg だけ。
 *
 * **字幕も入る。** 映像と同じ ffmpeg から写すので、何本目の字幕を
 * 出すかが違えば別のものになる (`encodeArgs`)。言語が複数ある放送でしか
 * 動かないところなので、そのために起こし直すのは年に数回のこと。
 *
 * 名指しのチューナー (`pin`) も入る (下の引数の説明)。
 *
 * **回線に合わせて下げた段 (`rung`) も入る。** 段は固定の表 (`#lib/rungs.ts`) なので、同じ段の人どうしは共有できる
 */
export const key = (
  type: string,
  channel: string,
  serviceId: number,
  audio: AudioTrack,
  form: StreamCodec | "raw",
  track: number,
  // **放送そのままでは音声で分けない**。全部の音声を送って画面が選ぶ (`TuneCommand.raw`)
  // **チューナーを名指ししているものは別のセッションにする**。名指しでない人と混ぜると、指定のチューナーで選局されない
  pin: string | null = null,
  rung: Rung = 0,
  // **元の TS のまま送るもの (`Session.keepsTs`) は、HEVC の詰め替えに替えるものと分ける**
  keepsTs = false,
) =>
  `${type}:${channel}:${serviceId}:${form === "raw" ? "*" : audio.id}:${form}:${track}${pin === null ? "" : `@${pin}`}${rung === 0 ? "" : `~${rung}`}${keepsTs ? "!ts" : ""}`;
const sessions = new Map<string, Session>();

/**
 * ライブのセッションが 1 つでもあるか (観る人を待って先に開いておくものも数える。追っかけは数えない)。
 * Windows と Mac をスリープさせないかを決める (`power.ts`)
 */
export function hasLiveViewers(): boolean {
  return sessions.size > 0;
}

/**
 * **入れ替えで止まることを、開いている全部の接続 (ライブ・追っかけ) に知らせる** (`Notice` の `restarting`)。
 * 止まる直前 (録画を待ち終えたあと。`runtime.ts` の `stop`) に呼ぶ。画面はこのあとの途切れを回線の細さに数えない
 */
export function announceRestart(): void {
  const notice: Notice = { type: "restarting" };
  for (const connection of openConnections()) {
    try {
      connection.send(CHANNEL.control, 0n, json(notice));
    } catch {
      // 閉じかけの接続。知らせられなくても、画面は切れたことで同じく扱う
    }
  }
}

/** ライブで観るもの (`begin`・`sharedSession`・`watch`)。目印 (`key`) が同じなら同じセッションを共有する */
interface Want {
  channelType: string;
  channel: string;
  serviceId: number;
  now: NowPlaying;
  codec: StreamCodec;
  /** その局の中で何本目の字幕を出すか */
  track: number;
  raw: boolean;
  /** デバッグ用に名指ししたチューナー (`Session.pin`)。無ければ null */
  pin: string | null;
  rung: Rung;
  /**
   * 端末が再生できると送ってきた形式 (HTTP の `?playable=`)。TS で送る 4K の局の放送のままを、HEVC の詰め替えにするか
   * エンコードするかを決める (`servedFormat`)。送ってこなければ省く (画面の WebSocket は、受け取れなければ自分で次の形式に移る)
   */
  playable?: readonly LiveFormat[];
  /** 放送のままを元の TS のまま送るか (`Session.keepsTs`。HTTP の `codec=raw` で `?playable=` が無いもの) */
  keepsTs?: boolean;
  /** 端末が送ってきた再生できるコーデック (`Session.codecPlayable`)。送ってこなければ null か省く */
  codecPlayable?: readonly LiveCodec[] | null;
  /** 映像のある局か (`schema.hasVideo`)。false なら `codec` は `audio` (`AUDIO_FORM`)。省けば映像のある局 */
  video?: boolean;
}

/** エンコードし始めて一覧に載せる。終えるのは見ている人がいなくなったとき。ここでは待たない */
function begin(
  want: Want,
  slot: Slot = NO_SLOT,
  reserved: Held | null = null,
): Session {
  const session = new Session(
    want.channelType,
    want.channel,
    want.serviceId,
    want.now.program,
    want.now.audio,
    want.codec,
    want.track,
    want.raw,
    undefined,
    undefined,
    want.pin,
    want.rung,
    want.now.transport,
    want.keepsTs === true,
  );
  session.audios = want.now.audios;
  session.playable = want.playable ?? null;
  session.codecPlayable = want.codecPlayable ?? null;
  session.slot = slot;
  session.reserved = reserved;
  session.video = want.video !== false;
  sessions.set(session.id, session);
  void session.run();
  return session;
}

/** いま同じもの (段まで同じ) をエンコードしているセッション。段を下げるときに枠が要るかを決める (`rungSlot`) */
function sharedSession(want: Want): Session | undefined {
  return sessions.get(
    key(
      want.channelType,
      want.channel,
      want.serviceId,
      want.now.audio,
      want.raw ? "raw" : want.codec,
      want.track,
      want.pin,
      want.rung,
      want.keepsTs === true,
    ),
  );
}

/**
 * 見に行く。既に同じものをエンコードしていれば、そのセッションを共有する。
 *
 * `slot` は段を下げたもの (`rung` が 1〜3) のために呼ぶ側が取った枠 (`rungSlot`)。新しくエンコードし始めたら
 * そのセッションが使い (`Session.slot`)、終えたときに返す。共有したならその場で返す。
 * `reserved` は段 0 のソフトウェアの AV1・H.265 の CPU の予約 (`Session.reserved`)。枠と同じく、共有したならその場で返す
 */
function watch(
  want: Want,
  viewer: Viewer,
  slot: Slot = NO_SLOT,
  reserved: Held | null = null,
): Session {
  const shared = sharedSession(want);
  const session = shared ?? begin(want, slot, reserved);
  if (shared === undefined) session.whenStopped(() => slot.release());
  else {
    slot.release();
    reserved?.release();
  }
  session.add(viewer);
  return session;
}

/** HTTP のライブで、読まれずに溜まってよい量 (バイト)。超えたら閉じる */
export const LIVE_STREAM_BACKLOG = 32 * 1024 * 1024;

/**
 * HTTP の追っかけで、読まれずに溜まったら**元の TS の送り込みを止める**量 (バイト)。
 * 追っかけは倍速で送り込むので、相手が観る速さでしか読まなければ溜まり続け、
 * いずれ上の上限で閉じてしまう。ライブと違って入力 (伸びているファイル) は待てるので、
 * 止めて待つ (`chase.ts` の `followFile` の `hold`)。
 *
 * **閉じる上限 (`LIVE_STREAM_BACKLOG`) より必ず小さくする。** 逆だと止める前に閉じて
 * しまい、止める意味が無い。エンコードした映像は塊で届くので、間を十分あけておく (live.test.ts で固定)
 */
export const CHASE_STREAM_HOLD = 4 * 1024 * 1024;

/**
 * **HTTP で流すライブ** (`GET /api/services/<id>/live`)。画面の外のもの
 * (テレビのアプリ・Home Assistant の Cast) 向けに、画面と同じエンコード方式の fMP4 をそのまま流す。
 *
 * `raw` ならエンコードせずに、1 局に絞っただけの TS をそのまま流す (画面の「MPEG-2」と同じ経路)。
 * `audio` なら音声だけ (AAC の fMP4。画面の無いスピーカーへの Cast 向け)。
 *
 * `audio` はエンコードする音声 (`AudioTrack.id`。画面の `TuneCommand.audio` と同じもの)。無いもの・省けば主音声。
 * 放送そのままでは効かない (全部の音声を送り、アプリが選ぶ)。
 *
 * 画面の視聴者と同じ取り合いに加わる。同じ局・同じエンコード方式・**同じ音声**を誰かが見ていれば
 * 共有し (`key`)、最後の 1 人が抜けたら終える。局が無ければ null。
 *
 * `rung` は回線に合わせて下げた段 (`#lib/rungs.ts`。コーデックは呼ぶ側が `viewing.askedFormat`・`liveAudioOnly` で決めて `codec` に渡す)。
 * 放送そのままでは効かない。音声だけは画面の WebSocket と同じく音声のビットレートだけを下げ (`audioArgs`)、枠は使わない。
 * 映像を段を下げてエンコードするなら、同じ段を誰も観ていなければ枠を使い (`rungSlot`)、埋まっていれば `'busy'`
 */
export function liveStream(
  serviceId: number,
  codec: StreamCodec | "raw",
  audio?: string,
  rung: Rung = 0,
  playable: readonly LiveFormat[] | null = null,
): ReadableStream<Uint8Array> | null | "busy" {
  const want = httpWant(serviceId, codec, audio, rung, playable !== null);
  if (want === null) return null;
  if (playable !== null) want.playable = playable;
  const codecs =
    playable === null
      ? null
      : playable.filter((format): format is LiveCodec => format !== "raw");
  want.codecPlayable = codecs;
  const lowered = want.codec === "audio" ? 0 : want.rung;
  const interlaced = want.now.transport !== "tlv";
  /*
   * **段 0 の AV1・H.265 は、出せるか・CPU の残りがあるかを見て決める** (`liveCodec`。WebSocket の `attend` と同じ)。
   * リクエストされた形式の目印で共有を探したあとで決め、替えたら替えた目印でもう一度探す。替えたことは `X-Denpa-Codec` で伝わる
   * (`liveServed`)。4K の局の `hevc` は詰め替えなので決めない
   */
  let reserve = false;
  if (
    lowered === 0 &&
    !want.raw &&
    (want.codec === "av1" || want.codec === "hevc") &&
    !(want.now.transport === "tlv" && want.codec === "hevc")
  ) {
    const decided = liveCodec({
      codec: want.codec,
      interlaced,
      playable: codecs,
      room: { use: "live", except: [] },
      shared: () => sharedSession(want) !== undefined,
    });
    want.codec = decided.codec;
    reserve = decided.software && sharedSession(want) === undefined;
  }
  const release = rungSlot(lowered, sharedSession(want) !== undefined, () =>
    holdTranscode(want.codec as LiveCodec, lowered, interlaced, codecs),
  );
  if (release === null) return "busy";
  // 段 0 のソフトウェアの AV1・H.265 は、決めたその場で CPU に予約を取る (`Session.reserved`)
  const reserved = reserve
    ? holdUse(CPU, "live", { codec: want.codec, rung: 0, interlaced })
    : null;
  const opened: { session?: Session } = {};
  const stream = sessionStream((viewer) => {
    opened.session = watch(want, viewer, release, reserved);
    return opened.session;
  });
  if (opened.session !== undefined) httpSessions.set(stream, opened.session);
  return stream;
}

/** HTTP のライブの応答と、それを流すセッション (`liveServed`) */
const httpSessions = new WeakMap<ReadableStream<Uint8Array>, Session>();

/**
 * **HTTP のライブが実際に流す形式** (`liveStream` が返したもの)。TS で送る 4K の局の放送のままは、PMT を読んでから
 * HEVC の詰め替えかエンコードに替わる (`servedFormat`)。決まるまで待つ。応答ヘッダの `X-Denpa-Codec` と Content-Type に使う。
 * `liveStream` が返したものでなければ null
 */
export async function liveServed(
  stream: ReadableStream<Uint8Array>,
): Promise<{ codec: StreamCodec; raw: boolean } | null> {
  const session = httpSessions.get(stream);
  if (session === undefined) return null;
  await session.decided;
  return { codec: session.codec, raw: session.raw };
}

/**
 * **HTTP のライブで、その局・コーデック・音声・段のセッションがもう動いているか** (`viewing.askedFormat` の `shared`)。
 * 段を下げるコーデックを選ぶとき、共有すれば何も使わないので、残りが無くても選べる (`rungCodec`)。
 * `stated` は端末が `?playable=` を送ってきたか (`httpWant`。目印を `liveStream` と同じにする)
 */
export function liveShared(
  serviceId: number,
  codec: LiveCodec,
  audio: string | undefined,
  rung: Rung,
  stated: boolean,
): boolean {
  const want = httpWant(serviceId, codec, audio, rung, stated);
  return want !== null && sharedSession(want) !== undefined;
}

/**
 * HTTP のライブ (`liveStream`・`liveCaptions`) が観るもの。字幕は 1 本目で、チューナーは名指ししない。
 * 放送そのままでは段を下げない。4K の局の `hevc` (放送の HEVC の詰め替え) も段を下げない (下げるコーデックは呼ぶ側が決めて渡す)。
 * 局が無いか、局のチャンネルが分からなければ null
 */
function httpWant(
  serviceId: number,
  form: StreamCodec | "raw",
  audio: string | undefined,
  rung: Rung,
  /** 端末が再生できる形式を送ってきたか (`?playable=`)。送ってこない `raw` は元の TS のまま送る (`Session.keepsTs`) */
  stated = true,
): Want | null {
  const row = serviceOf(serviceId);
  // チャンネルの分からない局 (エージェントの控えの写しがまだ無い) は選局できない
  if (row === undefined || row.channel === null) return null;
  // 映像の無い局は、どの形式をリクエストされても音声だけ (`AUDIO_FORM`)
  if (!hasVideo(row.service_type))
    return {
      channelType: row.type,
      channel: row.channel,
      serviceId,
      now: nowPlaying(serviceId, audio),
      codec: AUDIO_FORM.codec,
      track: 0,
      raw: false,
      pin: null,
      rung: 0,
      video: false,
    };
  const raw = form === "raw";
  const whole = row.transport === "tlv" && form === "hevc";
  return {
    channelType: row.type,
    channel: row.channel,
    serviceId,
    now: nowPlaying(serviceId, audio, whole),
    codec: raw ? "h264" : form,
    track: 0,
    raw,
    pin: null,
    rung: raw || whole ? 0 : rung,
    // TS で送る 4K の局があるのはケーブルだけ。ほかの局は分けずに共有する
    keepsTs: raw && !stated && row.type === "CATV" && row.transport === "ts",
  };
}

/**
 * **HTTP で流す追っかけ再生** (`GET /api/recordings/<id>/chase`)。テレビのアプリ向け。
 *
 * - `raw` … 録画中の元の TS を、`at` 秒に当たるところから**そのまま**流し、伸びるのを追い読みする
 *   (位置の当て方は `chasePlan` のバイト比例)。録り終えて末尾まで読んだら閉じる
 * - `h264` / `av1` (段を下げたときは `hevc` も) … 画面の追っかけ (`openChase`) と同じ再エンコードを、WebSocket ではなく
 *   HTTP の fMP4 で流す。4K の局の録画の段 0 の `hevc` は、放送の HEVC を写す。読み切ったら (`ended`) 閉じる
 * - `audio` … 音声だけの fMP4 (`?audio=only`。画面の追っかけの `codec: "audio"` と同じ)。変換の枠を使わない
 *
 * シークは `at` を変えてリクエストし直す (画面の追っかけと同じく、位置ごとに立て直す)。
 * `audio` はエンコードする音声 (`AudioTrack.id`)。無いもの・省けば主音声で、放送そのままでは効かない。
 * 録画が無い・まだ何も録れていなければ null。再エンコードでその場の変換の枠 (`transcode.ts`) が
 * 埋まっていれば `'busy'`。
 *
 * `rung` は回線に合わせて下げた段 (`#lib/rungs.ts`。コーデックは呼ぶ側が `viewing.askedFormat` で決めて `codec` に渡す)。
 * 追っかけはもともと枠を使うので、段を下げても使う枠は 1 つのまま。`raw` では効かない
 */
export function chaseStream(
  recordingId: number,
  codec: LiveCodec | "raw" | "audio",
  at: number,
  audio?: string,
  rung: Rung = 0,
  /** 端末が送ってきた再生できるコーデック (`?playable=`)。送ってこなければ null */
  playable: readonly LiveCodec[] | null = null,
):
  | { stream: ReadableStream<Uint8Array>; codec: LiveCodec | "raw" | "audio" }
  | null
  | "busy" {
  const source = chaseSource(recordingId);
  if (source === undefined || source.size === 0) return null;
  if (codec === "raw") {
    const { rec, path, size } = source;
    const plan = chasePlan(size, recordedSec(rec, path), at);
    // 4K の局の録画 (TLV) は、パケットの先頭から送る (`tlvStart`)
    const offset =
      recordedTransport(path) === "tlv"
        ? tlvStart(path, plan.offset)
        : plan.offset;
    return {
      // 録り終えて末尾まで読んだら `followFile` が閉じる。その時点で数から外す
      stream: counted((ended) =>
        followFile(path, offset, plan.paceBytesPerSec, () => {
          if (!recordingDone(rec.id)) return false;
          ended();
          return true;
        }),
      ),
      codec,
    };
  }
  // 4K の局の録画の H.265 は放送の HEVC を写す (`chaseForm`)。エンコードしないので枠を使わない。音声だけと映像の無い録画も使わない
  const program = aribServiceId(source.rec.service_id);
  const broadcast = recordedBroadcast(source.path, program);
  const transport = recordedTransport(source.path);
  // 音声だけは映像のコーデックを選ばないので、再生できるコーデックを渡さない
  const stated: readonly LiveCodec[] | null = codec === "audio" ? [] : playable;
  const form = chaseForm(
    { codec, raw: false, rung, playable: stated },
    transport,
    broadcast,
  );
  const video = recordedMedia(source.path, program).video;
  /*
   * 段 0 の AV1 は、出せるか・CPU の残りがあるかを見て決める (`liveCodec`。WebSocket の追っかけと同じ)。
   * 追っかけは変換の枠で数えるので、変換の下限込みの残りで見る。残りが無ければ断らずに H.264。
   * ほかは `chaseForm` が決めたもの (MPEG-2 の録画の段 0 の `hevc` は H.264)。枠と `X-Denpa-Codec` を送るものに合わせる
   */
  const served: StreamCodec =
    form.codec !== "audio" &&
    video &&
    !form.copy &&
    form.rung === 0 &&
    form.codec === "av1"
      ? liveCodec({
          codec: "av1",
          interlaced: broadcast === "mpeg2" && transport === "ts",
          playable,
          room: { use: "transcode", except: [] },
        }).codec
      : form.codec;
  const release =
    served === "audio" || form.copy || !video
      ? NO_SLOT
      : holdTranscode(served, rung, broadcast !== "hevc", playable);
  if (release === null) return "busy";
  return {
    stream: sessionStream((viewer, hold) =>
      openChase(
        {
          type: "chase",
          recordingId,
          at,
          audio,
          codec: served,
          caption: 0,
          language: undefined,
          // 元の TS は上で直に流す (このストリームでは字幕を運ばない)
          raw: false,
          rung,
          playable: stated,
        },
        viewer,
        hold,
        release,
      ),
    ),
    // 映像の無い録画は音声だけの fMP4 になる (ライブの `liveServed` と同じ)
    codec: video ? served : "audio",
  };
}

/**
 * **アプリ向けのライブの字幕と時計** (`GET /api/services/<id>/captions`。docs/api.md)。ライブの映像 (`liveStream`) を
 * 観ているアプリに、字幕 (文字の配置 0x22) と時計 (`clock` の通知) を、**その映像と同じ物差しの時刻のまま**流す。
 *
 * - `raw` (既定) … そのままの TS。時刻は放送の PTS (ブラウザで放送そのままを送る経路と同じ。stream.md#放送のままのときの字幕)
 * - `h264` / `av1` / `hevc` … 変換したライブ。時刻は ffmpeg が付けた fMP4 の時刻 (ブラウザが MSE に積むものと同じ)。
 *   `audio` は映像に渡したものと同じものを渡す (同じ局・同じ形式・同じ音声のセッションだけを共有するので、違えば別の映像になる。`key`)
 *   `rung` も映像に渡したものと同じ段を渡す (段ごとに別のセッション。`raw` では効かない)
 *
 * **いま流しているセッションを脇から共有する**だけで、チューナーもエンコードも増やさない (ブラウザで同じものを観ていればそれも共有する)。
 * 共有する相手が無ければ null なので、映像 (`live`) を先に開いてからリクエストすること。映像が終われば閉じる (`Viewer.side`)
 */
export function liveCaptions(
  serviceId: number,
  language = 1,
  form: LiveCodec | "raw" = "raw",
  audio?: string,
  rung: Rung = 0,
): ReadableStream<Uint8Array> | null {
  const session = sideSession(serviceId, form, audio, rung);
  if (session === undefined) return null;
  return captionFeed((out) => {
    const viewer: Viewer = {
      connection: { send: out.send },
      ready: false,
      wantsData: false,
      side: true,
      // 第何言語を流すか (`?language=`)。省けば第 1 言語 (今までどおり)
      language,
    };
    session.add(viewer);
    return () => depart(session, viewer);
  });
}

/**
 * **アプリ向けのライブのデータ放送** (`GET /api/services/<id>/data`。docs/api.md)。ライブの映像 (`liveStream`) を観ているアプリに、
 * データ放送 (0x30。ブラウザが WebSocket で受けるものと同じ JSON) と、描く側が使う通知 (`card`・`hybridcast`) を流す。
 *
 * セッションの探し方と引数は字幕 (`liveCaptions`) と同じで、**いま流しているセッションを脇から共有する**だけ (`Viewer.side`)。
 * 繋いでいる間が受信の意思で、受信をリクエストした人として入る (`wantsData`)。入ったときに、覚えているものを先に配り直す
 * (`Session.add` の `refreshData`)。抜けたら、ほかに受信している人がいなければデコードをやめる (`Session.remove`)。
 * 共有する相手が無ければ null。映像が終われば閉じる。4K の局 (TLV) はデータ放送をデコードしないので、何も来ない
 */
export function liveData(
  serviceId: number,
  form: LiveCodec | "raw" = "raw",
  audio?: string,
  rung: Rung = 0,
): ReadableStream<Uint8Array> | null {
  const session = sideSession(serviceId, form, audio, rung);
  if (session === undefined) return null;
  return dataFeed((out) => {
    const viewer: Viewer = {
      connection: { send: out.send },
      ready: false,
      wantsData: true,
      side: true,
    };
    session.add(viewer);
    return () => depart(session, viewer);
  });
}

/**
 * アプリ向けの字幕とデータ放送 (`liveCaptions`・`liveData`) が脇から共有するセッション。映像 (`liveStream`) に渡したものと同じ
 * `form`・`audio`・`rung` で探す。無いか、もう終えていれば undefined
 */
function sideSession(
  serviceId: number,
  form: LiveCodec | "raw",
  audio: string | undefined,
  rung: Rung,
): Session | undefined {
  // 映像 (`liveStream`) と同じ決め方で目印を作る。放送そのままの目印は音声で分けない (`key`)
  /*
   * ケーブルの局の `raw` は、元の TS のまま送るもの (`?playable=` の無い映像) を先に探し、無ければ HEVC の詰め替えに替えうるもの
   * (`?playable=` の付いた映像) を探す (`Session.keepsTs`)。ほかの局はどちらも同じ目印になる
   */
  const want = httpWant(serviceId, form, audio, rung, false);
  /*
   * PMT を読んで TS で送る 4K の局と分かり、送る形式を替えたものは、応答の `X-Denpa-Codec` で来る。目印はリクエストされた形式の
   * ままなので、その目印で探して送っている形式を比べる。替わるのは、`codec=auto` で選ばれた放送のまま (`servedFormat`) と、
   * 段を下げた H.265、GPU に載らない AV1 (`hevcTsCodec`)。当てはまるものがいくつもあれば、どの映像のものか決められず、
   * 時刻の違う映像に繋ぎうるので、繋がない
   */
  const switched = (): Session | undefined => {
    if (form === "raw") return undefined;
    const found = new Set<Session>();
    for (const asked of ["raw", "hevc", "av1"] as const) {
      const wanted = httpWant(serviceId, asked, audio, rung);
      const shared = wanted === null ? undefined : sharedSession(wanted);
      if (shared !== undefined && !shared.raw && shared.codec === form)
        found.add(shared);
    }
    // 放送のままの目印は段で分けないので、同じ段のものを先に選ぶ
    const same = [...found].filter((session) => session.rung === rung);
    const fits = same.length > 0 ? same : [...found];
    return fits.length === 1 ? fits[0] : undefined;
  };
  /*
   * AV1・H.265 の目印で見つからなければ、同じ局・音声・段の H.264 も探す。CPU に残りが無いなどで映像を H.264 に替えたもの
   * (`liveCodec`) は H.264 の目印で動いている
   */
  const downgraded = (): Session | undefined =>
    want === null || (form !== "av1" && form !== "hevc")
      ? undefined
      : sharedSession({ ...want, codec: "h264" });
  const session =
    want === null
      ? undefined
      : (sharedSession(want) ??
        sharedSession({ ...want, keepsTs: false }) ??
        switched() ??
        downgraded());
  return session?.alive === true ? session : undefined;
}

/** 録画の字幕を、求められた位置のどれだけ手前から読むか (秒)。**いま出ている字幕も出すため** (字幕は次が来るまで出しっぱなし) */
const CAPTION_LEAD = 10;

/** 観ている位置より先に読んでおく量 (秒)。先頭のここまでは倍速の縛りを掛けずに読む (`followFile` の `burst`) */
const CAPTION_AHEAD = 10;

/**
 * 1 本の録画に同時に起こしておく字幕の ffmpeg の数。**超えたら古いものから止める。**
 *
 * アプリはシークのたびにリクエストし直すので、前の繋ぎが切れたと分かるのが遅れる (前段の nginx 越しなど) と
 * 一時的に何本も並ぶ。古いほどもう観ていない位置なので、新しいものを断るより古いものを止める
 */
export const CAPTION_PER_RECORDING = 3;

/** 録画ごとに、いま起こしている字幕の ffmpeg の止め方 (古い順) */
const recordingCaptioners = new Map<number, (() => void)[]>();

/**
 * **アプリ向けの録画の字幕** (`GET /api/recordings/<id>/captions?from=<秒>`。docs/api.md)。
 * 元の TS (録画中の追っかけ `chase?codec=raw` と、録り終えた `file?source=ts`) を観ているアプリに、
 * 字幕 (文字の配置) を放送の PTS のまま流す。
 *
 * 字幕だけを写す ffmpeg (`rawCaptionArgs`) を 1 本起こし、録画の元の TS を `from` の
 * `CAPTION_LEAD` 秒手前から流し込む。位置の当て方は追っかけと同じバイト比例 (`chasePlan`)。
 * 当たりがずれても受け側は PTS で突き合わせるので、手前に読んだぶんは「いま出ている字幕」になるだけ。
 *
 * **録り終えた録画でも、まるごと返さずに流す。** 1 時間の BS は 7GB あり、字幕を全部抜くには
 * それを読み切る必要がある (観はじめが待たされる)。流すなら観る位置から読むだけで済み、
 * 追っかけと同じ仕組みで両方に答えられる。送り込みは追っかけと同じ倍速まで (先頭の
 * `CAPTION_LEAD + CAPTION_AHEAD` 秒ぶんは縛らず読んで、観ている位置を追い越しておく)。受け側が
 * 読まなくなったら (アプリは先読みする枚数に上限がある) 録画を読むのも止める。
 * シークしたら `from` を変えてリクエストし直す
 */
export function recordingCaptions(
  recordingId: number,
  at: number,
  language = 1,
): ReadableStream<Uint8Array> | null {
  const source = chaseSource(recordingId);
  if (source === undefined || source.size === 0) return null;
  const { rec, path, size } = source;
  // 4K の局の元の録画 (`.mmts`) は TLV で、TS の字幕の読み取りも ffmpeg も読めない (空のまま 200 にしない)
  if (recordedTransport(path) === "tlv") return null;
  const recorded = recordedSec(rec, path);
  const plan = chasePlan(size, recorded, Math.max(0, at - CAPTION_LEAD));
  const burst = Math.round(
    (size / Math.max(1, recorded)) * (CAPTION_LEAD + CAPTION_AHEAD),
  );
  const program = aribServiceId(rec.service_id);
  const label = `rec ${rec.id}`;

  return captionFeed((out) => {
    const reader = followFile(
      path,
      plan.offset,
      plan.paceBytesPerSec,
      () => recordingDone(rec.id),
      // 受け側が読まなくなったら、録画を読むのも止める (作った字幕が溜まり続けないように)
      out.backedUp,
      burst,
    ).getReader();
    let stopped = false;
    /** いま写させている ffmpeg。番組が替わって並びが変わったら起こし直す (下の流し込み) */
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = spawnRecordingCaptioner(program, label, language, out, () => proc);
    } catch (error) {
      // ffmpeg を起こせなかった。読み始めた録画を閉じる (残すと、ずっと読み続ける)
      reader.cancel().catch(() => undefined);
      throw error;
    }
    const stop = () => {
      if (stopped) return;
      stopped = true;
      reader.cancel().catch(() => undefined);
      proc.kill();
      const rest = (recordingCaptioners.get(rec.id) ?? []).filter(
        (held) => held !== stop,
      );
      if (rest.length > 0) recordingCaptioners.set(rec.id, rest);
      else recordingCaptioners.delete(rec.id);
    };
    // 多すぎたら古いものから止める (`CAPTION_PER_RECORDING`)。止めた接続は ffmpeg が終了して閉じる
    const held = recordingCaptioners.get(rec.id) ?? [];
    for (const old of held.slice(
      0,
      Math.max(0, held.length - CAPTION_PER_RECORDING + 1),
    ))
      old();
    recordingCaptioners.set(rec.id, [
      ...(recordingCaptioners.get(rec.id) ?? []),
      stop,
    ]);

    /*
     * 流し込み。**書けたことを待つ** (ffmpeg が詰まったら読むのも止まる)。
     *
     * **番組が替わって並びが変わったら、ffmpeg を起こし直す** (`StreamsWatch`)。字幕は放送の PTS のまま
     * 写すので (`-copyts`)、起こし直しても時刻は続く。録画の TS は 1 局に絞ってあるが、並びを読むのに通す
     */
    const filter = program > 0 ? new ServiceFilter(program) : null;
    const streams = new StreamsWatch();
    // 字幕を押し出すものを足す (`CaptionFlush`。追っかけで録れているところまで読みきったとき、次の字幕まで待たせない)
    const flush = new CaptionFlush(program);
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done || stopped) break;
          filter?.filter(value);
          if (filter !== null && streams.changed(filter)) {
            console.log(
              `[captions] ${label}: 番組が替わって音声・字幕の構成が変わったので、字幕を写し直します`,
            );
            const old = proc;
            proc = spawnRecordingCaptioner(
              program,
              label,
              language,
              out,
              () => proc,
            );
            // 読みかけの PES を忘れる (前の ffmpeg のぶんとして数えたまま、新しい ffmpeg に足さない)。パケットの切れ目は覚えたまま。
            // ここは本物の ffmpeg を起こすので単体テストでは通さない。押し出す側の数え方は captions.test.ts で見ている
            flush.reset();
            endInput(old);
            old.kill();
          }
          const writer = proc.stdin as import("bun").FileSink;
          await writer.write(flush.feed(value));
          await writer.flush();
        }
      } finally {
        endInput(proc);
      }
    })().catch(() => undefined);
    return stop;
  });
}

/**
 * 録画の字幕を写す ffmpeg を 1 本起こし (`spawnCaptioner`)、選べる字幕と文字の配置を `out` へ送らせる。
 * **読み切ったら閉じる** (字幕を持たない録画なら、ffmpeg が組み立てで失敗して終了する)。ただし起こし直された
 * あとの古いもの (`current` が自分でない) は閉じない
 */
function spawnRecordingCaptioner(
  program: number,
  label: string,
  language: number,
  out: CaptionOut,
  current: () => ReturnType<typeof Bun.spawn>,
): ReturnType<typeof Bun.spawn> {
  const { proc, pipe } = spawnCaptioner(program, 0);
  // 選べる字幕は入力の見出しから (`TrackList`)。ffmpeg ごとに数え直す。失敗は残す
  const list = new TrackList(program);
  const text = new CaptionText();
  const effective = () => pickLanguage(text.languages, language);
  const tell = () =>
    out.send(
      CHANNEL.control,
      0n,
      json(captionsNotice(list.tracks, 0, text.languages, effective())),
    );
  void (async () => {
    for await (const line of lines(proc.stderr as ReadableStream<Uint8Array>)) {
      if (list.feed(line)) {
        tell();
      } else if (worthLogging(line) && !NO_SUBTITLE.test(line)) {
        console.warn(`[captions] ${label} ffmpeg: ${line.trim()}`);
      }
    }
  })().catch(() => undefined);

  // 字幕。文字の配置は変わったときしか出てこないので、間引かない
  const frames = new MkvSplitter();
  const captions = (async () => {
    for await (const chunk of chunks(pipe)) {
      for (const frame of frames.feed(chunk)) {
        for (const shown of text.feed(frame)) {
          // 求められた言語だけ (`?language=`)
          if (shown.language !== effective()) continue;
          const { kind, pts, data } = textFrame(shown);
          out.send(kind, pts, data);
        }
        if (text.languagesChanged && list.tracks.length > 0) tell();
      }
    }
  })().catch(() => undefined);

  void Promise.all([captions, proc.exited]).then(() => {
    if (current() === proc) out.close();
  });
  return proc;
}

/**
 * エンコードしたもの (`Session`) を HTTP の応答に流すところ。ライブと追っかけで共通。
 *
 * 流すのは映像のコンテナ (init + 中身) と元の TS だけで、字幕・データ放送・通知は捨てる。
 * エンコードできなくなったら・読み切ったら・チューナーから外されたら・番組が替わって作り直すなら (`error` / `ended` / `lost` / `restart`) 応答を閉じる。読むのが追いつかない
 * 相手も閉じる (溜め続けるとメモリが増え続け、fMP4 は途中を捨てると壊れる)。
 * `hold` は溜まりすぎて送り込みを止めたいか (追っかけだけが使う。`CHASE_STREAM_HOLD`)
 */
export function sessionStream(
  open: (viewer: Viewer, hold: () => boolean) => Session | null,
): ReadableStream<Uint8Array> {
  let session: Session | null = null;
  /** もう閉じたか。加えている最中 (watch の中) に閉じることがあるので、戻ってから見る */
  let closed = false;
  const viewer: Viewer = {
    connection: { send: () => {} },
    ready: false,
    wantsData: false,
  };
  const leave = () => {
    if (session !== null) depart(session, viewer);
    session = null;
  };
  return counted(
    (ended) =>
      new ReadableStream<Uint8Array>(
        {
          start(controller) {
            const close = () => {
              closed = true;
              leave();
              controller.close();
              ended();
            };
            viewer.connection = {
              send(kind, _pts, payload) {
                if (closed) return;
                if (
                  kind === CHANNEL.videoInit ||
                  kind === CHANNEL.videoMedia ||
                  kind === CHANNEL.rawTs
                ) {
                  if ((controller.desiredSize ?? 0) < -LIVE_STREAM_BACKLOG)
                    return close();
                  controller.enqueue(payload);
                  return;
                }
                if (kind !== CHANNEL.control) return;
                const notice = JSON.parse(
                  new TextDecoder().decode(payload),
                ) as Notice;
                // 外された (`lost`)・作り直す (`restart`) ときも閉じる。リクエストし直すのは観ている側 (テレビのアプリは閉じたらリクエストし直す)
                if (
                  notice.type === "error" ||
                  notice.type === "ended" ||
                  notice.type === "lost" ||
                  notice.type === "restart"
                )
                  close();
              },
            };
            session = open(
              viewer,
              () => (controller.desiredSize ?? 0) < -CHASE_STREAM_HOLD,
            );
            if (closed) leave();
          },
          cancel() {
            closed = true;
            leave();
          },
        },
        new ByteLengthQueuingStrategy({ highWaterMark: 1024 * 1024 }),
      ),
  );
}

/** HTTP で流しているライブと追っかけの応答の数 (`counted`・`watchingNow`) */
let httpStreams = 0;

/**
 * HTTP の応答を、中のストリームが終わるか応答を閉じるまで `httpStreams` に数える。読まれた分だけ中から読む (`highWaterMark` 0) ので、
 * 中のストリームの溜まり方 (`sessionStream` の `hold`・閉じる量、`followFile` の待ち) は変わらない。
 *
 * 中のストリームが閉じても、残りを相手が読み切るまでは `reader.closed` が決まらない。読まずに止まっている相手のために、
 * 中を作る側が終えた時点で `ended` を呼ぶ。エラーは `reader.closed` がすぐ失敗するので、そこで外す
 */
function counted(
  open: (ended: () => void) => ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  let counting = true;
  httpStreams++;
  const end = () => {
    if (!counting) return;
    counting = false;
    httpStreams--;
  };
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = open(end).getReader();
  } catch (error) {
    // 開けなかった。応答は返らないので、数えたままにしない
    end();
    throw error;
  }
  reader.closed.then(end, end);
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (error) {
          controller.error(error);
        }
      },
      cancel(reason) {
        end();
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * **ライブ視聴か追っかけを観ている人がいるか。** 画面の WebSocket と、テレビのアプリの HTTP のライブ・追っかけ (`counted`)。
 * 先回りして開いておくだけのセッション (`warm`) と、脇から字幕・データ放送だけを受ける応答は数えない。
 * 保存先の切り替えは、これが偽になるまで再起動を待つ (`storage-move.waitingFor`)
 */
export function watchingNow(): boolean {
  return openConnections().size > 0 || httpStreams > 0;
}

/**
 * 誰も繋いでこなかったときに終えるまで (ms)。
 *
 * **画面はすぐ来る**。実測で、ページを組みはじめてから WebSocket が繋がる
 * まで 160ms。それでも来ないなら開いたそばから離れた人なので、使ったままに
 * しない (チューナーが足りないときはライブを録画の次に先にするので、放っておくと番組表の取得からチューナーを取り上げ続ける)。
 */
const WARM_WAIT = 8_000;

/** 先回りして始めたセッション (`warm`)。終えたら外す。誰も来ていないかは `Session.empty` で見る */
const warmed = new Set<Session>();

/**
 * **その局を先回りしただけで、まだ誰も観ていないセッション** (`warm`)。脇から字幕かデータ放送だけ受け取っている人は数えない
 * (`Session.empty`)。先回りしていない普通のセッションは、映像を観る人が抜けても含めない
 */
function idleWarm(serviceId: number): Session[] {
  return [...warmed].filter(
    (session) =>
      session.serviceId === serviceId && session.alive && session.empty,
  );
}

/**
 * **先回りしただけのセッションが数えている変換** (`Session.counted`)。段を下げた変換の枠を数えるときに除く (`attend`・
 * `Session.runEncode`)。先回りしたものは画面へ送っておらず、画面のリクエストがチューナーを使えた時点で終える (`dropWarm`) ので、
 * 枠を使っているものとして数えると、変換の枠が小さい機械では開いた直後に段を下げられず、GPU も埋まって見えて
 * ソフトウェアの H.264 を選ぶ。終えるまで、長くても誰も来ないときに終える `WARM_WAIT` (8 秒) までは ffmpeg が重なる
 */
function idleWarmUses(serviceId: number, besides?: Session): Held[] {
  return idleWarm(serviceId)
    .filter((session) => session !== besides)
    .flatMap((session) => session.counted);
}

/**
 * **画面が先回りと違う形式をリクエストしたら、先回りしたセッションを終える。**
 *
 * 先回りの形式はサーバの推定 (`viewing.warmFormat`) で、画面が決めた形式と食い違うことがある (MPEG-2 をデコードできない
 * 端末の自動は H.264)。誰も来ないセッションも、終えるまでの 8 秒 (`WARM_WAIT`) はチューナーを使ったままで、その間に別の局を
 * 選ぶと、空いているチューナーがほかに無ければ入れなかった。
 *
 * 終えるのは、リクエストされたセッションがチューナーを使えてから (使えずに終えたときも)。先回りしたものと同じチャンネルなので
 * 選局を共有でき、先に終えるとチューナーが選局し直しになる。間に別の局を選べば、リクエストされたセッションが終わった時点で終える
 *
 * @param by 画面がリクエストしたセッション。先回りしたものに入ったのなら、それは誰かが観ているので終えない
 */
function dropWarm(serviceId: number, by: Session): void {
  const idle = idleWarm(serviceId).filter((session) => session !== by);
  if (idle.length === 0) return;
  by.whenTuned(() => {
    for (const session of idle) if (session.empty) session.stop();
  });
}

/**
 * **リクエストされたコーデックを H.264 に替えた理由** (`liveCodec`)。`unable` はサーバがそのコーデックを実時間でエンコードできない
 * (GPU に載らず、ソフトウェアで流せると測っていない)、`cpu` は CPU かメモリに残りが無い、`record` は録画のエンコードを先にする
 * (`encode-choice.queuePressure`)。端末に合わせて替えたとき (`playable` が分からない・AV1 を再生できる端末が H.265 を求めた) は理由を付けない
 */
interface Downgrade {
  from: LiveCodec;
  why: "unable" | "cpu" | "record";
}

/** H.264 に替えたときの断り書き (`attend`・`openChase`)。段 0 だけ出す */
export function downgradeNote(downgrade: Downgrade): string {
  switch (downgrade.why) {
    case "unable":
      return `サーバでは ${CODEC_LABEL[downgrade.from]} を実時間でエンコードできないため、H.264 に切り替えました`;
    case "cpu":
      return "サーバの CPU に空きが無いため、H.264 に切り替えました";
    case "record":
      return "録画のエンコードを先にするため、H.264 に切り替えました";
  }
}

/** `liveCodec` が決めたもの */
interface CodecDecision {
  codec: LiveCodec;
  /** H.264 に替えたときの理由。替えていないか、端末に合わせて替えたなら null */
  downgraded: Downgrade | null;
  /**
   * CPU の残りを見て、ソフトウェアの AV1・H.265 を新しく始めると決めたか。段 0 のライブは、共有するセッションが無ければ
   * その場で予約を取る (`Session.reserved`)
   */
  software: boolean;
}

/**
 * **リクエストされた段 0 のコーデックを、出せるものに決める** (WebSocket のライブ `attend`、HTTP のライブ `liveStream`、
 * 追っかけ `openChase`・`chaseStream`、先回り `warm` が通る 1 つの決まり)。段 0 だけを決める。
 * 4K の局の `hevc` (放送の HEVC を写す) と段を下げたものは、呼ぶ側が別に決める (`liveForm`・`rungCodec`)。
 *
 * - H.264 と、GPU に載るものはそのまま
 * - 同じものがもう動いていれば (`shared`)、替えずに入る (何も新しく始めない)。ただしソフトウェアの H.265 は、
 *   この端末へ送ってよいとき (`softwareFor`) だけ
 * - 端末が H.264 を再生できない AV1 は替えない (今までどおり、残りを見ずにソフトウェアの SVT-AV1)
 * - ソフトウェアで流せない (`softwareFits` が偽。4K の局はいつも偽) なら H.264 (`unable`)
 * - 端末に送ってよくない (`softwareFor` が偽。`playable` が分からないか AV1 を再生できる端末の H.265) なら H.264 (理由なし)
 * - `room` を渡したら、新しく始める残りも見る。録画のエンコードを先にしている (`record`) か、CPU とメモリの残りが重さに足りない (`cpu`)
 *   なら H.264。追っかけ (`transcode`) は変換の下限込みの残りで見る (`encode-room.transcodeRoom`)
 *
 * 決めるだけで、何も数えない (予約は呼ぶ側が共有を探したあとで取る)。`gpu` はテストで差し替えるときだけ渡す
 */
export function liveCodec(o: {
  codec: LiveCodec;
  interlaced: boolean;
  playable: readonly LiveCodec[] | null;
  room: { use: "live" | "transcode"; except: readonly Held[] } | null;
  shared?: (codec: LiveCodec) => boolean;
  gpu?: (codec: LiveCodec) => boolean;
}): CodecDecision {
  const keep: CodecDecision = {
    codec: o.codec,
    downgraded: null,
    software: false,
  };
  if (o.codec === "h264") return keep;
  const gpu =
    o.gpu ?? ((codec) => liveHwAvailable(codec, o.interlaced) !== null);
  if (gpu(o.codec)) return keep;
  const allowed = softwareFor(o.codec, 0, o.interlaced, o.playable);
  if (o.shared?.(o.codec) === true && (o.codec !== "hevc" || allowed))
    return keep;
  if (o.codec === "av1" && o.playable !== null && !o.playable.includes("h264"))
    return keep;
  const h264 = (why: Downgrade["why"] | null): CodecDecision => ({
    codec: "h264",
    downgraded: why === null ? null : { from: o.codec, why },
    software: false,
  });
  if (!softwareFits(o.codec, 0, o.interlaced)) return h264("unable");
  if (!allowed) return h264(null);
  if (o.room === null) return { ...keep, software: true };
  if (queuePressure()) return h264("record");
  const room = transcodeRoom(
    CPU,
    { codec: o.codec, rung: 0, interlaced: o.interlaced, use: o.room.use },
    o.room.except,
  );
  return room > 0 ? { ...keep, software: true } : h264("cpu");
}

/**
 * **リクエストされた形式を、局の放送のコーデックに合わせて決め直す** (選局の `attend`・先回りの `warm`)。
 *
 * - 4K の局 (`broadcast` が `hevc`。TLV と、TS で送る局) の放送のまま (`raw`) は、放送の HEVC の詰め替え (`hevc`)。
 *   画面に送る放送のままはこれだけ。1 局に絞った TLV (`raw`) は HTTP の `codec=raw` だけが流す (TS で送る 4K の局の HTTP の `raw` も詰め替え。`servedFormat`)。
 *   4K の局の `hevc` は詰め替えなので GPU は要らない。4K の局の AV1 は GPU に載らなければ H.264 (ソフトウェアの AV1 を 4K の局で使わない。
 *   ただし H.264 を再生できない端末には今までどおり)
 * - MPEG-2 の局の AV1・H.265 は、出せるか (`liveCodec`。残りは `room` を渡したときだけ見る) で決める。出せなければ H.264 にする (`downgraded`)
 */
export function liveForm<C extends StreamCodec>(
  broadcast: BroadcastCodec,
  codec: C,
  raw: boolean,
  o: {
    playable: readonly LiveCodec[] | null;
    room?: { use: "live" | "transcode"; except: readonly Held[] } | null;
    shared?: (codec: LiveCodec) => boolean;
    gpu?: (codec: LiveCodec) => boolean;
  } = { playable: null },
): {
  codec: C | LiveCodec;
  raw: boolean;
  downgraded: Downgrade | null;
  software: boolean;
} {
  const plain = { codec, raw, downgraded: null, software: false };
  if (broadcast === "hevc" && raw)
    return { codec: "hevc", raw: false, downgraded: null, software: false };
  if (raw || (codec !== "av1" && codec !== "hevc")) return plain;
  if (broadcast === "hevc" && codec === "hevc") return { ...plain, raw: false };
  const decided = liveCodec({
    codec,
    interlaced: broadcast !== "hevc",
    playable: o.playable,
    room: o.room ?? null,
    ...(o.shared === undefined ? {} : { shared: o.shared }),
    ...(o.gpu === undefined ? {} : { gpu: o.gpu }),
  });
  return { ...decided, raw: false };
}

/**
 * **映像の無い局 (ラジオ・データ放送。`schema.hasVideo`) と映像の無い録画の追っかけで送る形式。** どの形式をリクエストされても音声だけ (AAC の fMP4)。
 * 放送のままの TS は送らない (画面の MPEG-2 のデコーダに映像の無い TS を渡すことを確かめていない)。音声だけは枠を使わない。
 * 音声も無い局 (データ放送だけの局) は無音を流す (`Session.silent`)。
 * 答え (`tuned`) には `video: false` を付け、画面は回線に合わせて段を動かさない (`player/core.svelte.ts`)
 */
export const AUDIO_FORM = {
  codec: "audio",
  raw: false,
  downgraded: null,
  software: false,
} as const;

/**
 * **追っかけで送る形式と段** (`openChase`・`chaseStream`)。`broadcast` は録画の放送のコーデック (`recorded-broadcast.ts`)。
 *
 * - MPEG-2 の局の録画の H.265 は段 0 では作らない (`#lib/live.ts` の `LiveCodec`) ので H.264 にする。元の TS (`raw`) はそのまま
 * - 4K の局の録画 (`.mmts` と、TS で送る 4K の局の `.m2ts`) の放送のまま (`raw`) と段 0 の `hevc` は、放送の HEVC を写す (`copy`)。
 *   `.mmts` は詰め替え (`Session.runMmt`)、`.m2ts` は ffmpeg で写す (`copiesVideo`)。どちらも変換の枠を使わない。
 *   `raw` で来るのは画面の WebSocket だけ (HTTP の `codec=raw` は元の録画を直に流す)
 * - 4K の局の録画の段を下げた `hevc` は、H.265 にエンコードしないので `playable` から選び直す (`liveRungCodec`)。
 *   HTTP は呼ぶ側が 4K の局の決め方で選んである (`viewing.askedFormat`)
 * - 音声だけ (`audio`) は、どの録画でも音声だけの fMP4 (変換の枠を使わない)
 */
export function chaseForm(
  asked: Pick<ChaseAsked, "codec" | "raw" | "rung" | "playable">,
  transport: Transport,
  broadcast: BroadcastCodec,
  /** どこでエンコードできるかの引き方 (`rungCodec`)。テストで差し替えるときだけ渡す */
  pick?: RungChoice["pick"],
): { codec: StreamCodec; raw: boolean; rung: Rung; copy: boolean } {
  // 音声だけは、どの録画でも映像を扱わない (ライブの音声だけと同じ `encodeArgs`)。段は音声のビットレートにだけ効く
  if (asked.codec === "audio")
    return { codec: "audio", raw: false, rung: asked.rung, copy: false };
  const lowered = asked.rung !== 0 && !asked.raw;
  if (broadcast === "mpeg2" && transport === "ts")
    return {
      codec: asked.codec === "hevc" && !lowered ? "h264" : asked.codec,
      raw: asked.raw,
      rung: asked.raw ? 0 : asked.rung,
      copy: false,
    };
  if (asked.raw || (asked.codec === "hevc" && !lowered))
    return { codec: "hevc", raw: false, rung: 0, copy: true };
  return {
    codec:
      asked.codec === "hevc"
        ? liveRungCodec(playableOr(asked.playable, asked.codec), "hevc", {
            rung: asked.rung,
            stated: asked.playable,
            ...(pick === undefined ? {} : { pick }),
          })
        : asked.codec,
    raw: false,
    rung: asked.rung,
    copy: false,
  };
}

/**
 * **画面が繋いでくる前にエンコードし始める。**
 *
 * 開いてから映像が出るまでを実機で割ると ([stream.md](../../../docs/stream.md#開いてから映像が出るまでの内訳)):
 *
 *     画面が動き出してから WebSocket が繋がるまで   160ms (チケットを別に取っていた頃の値)
 *     ffmpeg の立ち上がり (固定の部分)                40〜270ms
 *     放送の I フレーム待ち                          0〜501ms
 *
 * **前の 160ms は後ろと重ねられる。** これから開くのがどの局かは、画面を
 * 組む時点で分かっている。番組表から名指しで来たか (`?service=`)、画面が
 * 覚えている前回の局か (`LAST_COOKIE`)、一覧の先頭。
 *
 * **1 枚も出ないうちに繋がるので、合流の待ちは付かない。** エンコードしたものは
 * キーフレームから始まるが、それが出るのは選局・エージェントのバッファ・ffmpeg の立ち上がりの
 * あとなので、160ms で来る画面はまだ何も渡されていない状態で繋がる。
 *
 * 待たず、例外も出さない。使えなくても画面はいつもどおり繋いでくるので、
 * そのとき改めて開くだけ。
 */
export function warm(
  channelType: string,
  channel: string,
  serviceId: number,
  audio?: string,
  codec: LiveCodec = "h264",
  /**
   * 放送そのままで温めるか。**前回も放送そのままで見ていたときだけ** (呼ぶ側が決める)。
   * 放送そのままは ffmpeg を待たないぶん、削れるのはチューナーを取る時間だけだが、それでも 160ms は重なる
   */
  raw = false,
): void {
  if (channelType === "" || channel === "" || !Number.isFinite(serviceId))
    return;
  /*
   * 選局の指示と同じ決まり (`liveForm`) で温める。4K の局の放送のままは詰め替え。**ソフトウェアの AV1・H.265 になるときは
   * いつも H.264** で温める。CPU を予約して、ほかの端末のリクエストを H.264 に落とさないため
   */
  const row = serviceOf(serviceId);
  const transport = row?.transport ?? "ts";
  // 映像の無い局は、選局の指示と同じく音声だけで温める (`AUDIO_FORM`)
  const video = row === undefined || hasVideo(row.service_type);
  const decided = video
    ? liveForm(broadcastCodec(transport), codec, raw)
    : AUDIO_FORM;
  const form = decided.software
    ? { ...decided, codec: "h264" as const }
    : decided;
  raw = form.raw;
  /*
   * **誰かがもうこの局を観ていれば温めない。** 画面は番組が切り替わるたびに読み直す
   * (`routes/live/+page.svelte`) ので、観ている最中にも何度もここへ来る。下の目印は
   * 音声と字幕まで含むので、番組が替わって主音声の決まり方が変わった・2 本目の字幕を
   * 出している、だけで外れて、**誰も来ない ffmpeg を毎回起こしてしまう**。
   * 観ている人がいるなら、それは開き直しではなく読み直しのことが多い。別の端末が同じ局を
   * 別のエンコード方式で観ているときに開いた人は 160ms 削れなくなるだけで、選局はいつもどおり進む
   */
  for (const session of sessions.values()) {
    if (session.serviceId === serviceId && !session.empty) return;
  }

  // 字幕は 1 本目で温める。**選び直す人は稀**で、そのときは再エンコードになる
  const want: Want = {
    channelType,
    channel,
    serviceId,
    now: nowPlaying(
      serviceId,
      audio,
      transport === "tlv" && form.codec === "hevc",
    ),
    codec: form.codec,
    track: 0,
    raw,
    pin: null,
    rung: 0,
    video,
  };
  // 既にエンコードしていれば何もしない。開き直すたびに増やさない
  if (sharedSession(want) !== undefined) return;
  const session = begin(want);
  warmed.add(session);
  session.whenStopped(() => warmed.delete(session));

  /*
   * **誰も来なければ自分で終える。** 見ている人がいなくなったら終える仕掛け
   * (`depart`) は、**1 人も来なかった場合には動かない**
   */
  const timer = setTimeout(() => {
    if (session.empty) session.stop();
  }, WARM_WAIT);
  timer.unref?.();
}

/** 画面からの指示 (`#lib/live` の `Command`) を、省かれたところを既定で埋めて読んだもの */
type Asked =
  | { type: "data"; on: boolean }
  | { type: "language"; language: number }
  | { type: "hold"; on: boolean }
  | {
      type: "tune";
      channelType: string;
      channel: string;
      serviceId: number;
      /** 省かれていれば主音声 (`nowPlaying` が決める) */
      audio: string | undefined;
      /** `audio` は音声だけ (回線に合わせて下げる最後の手。`TuneCommand.codec`) */
      codec: StreamCodec;
      caption: number;
      /** 字幕の第何言語か。省かれていれば前のまま (`Viewer.language`) */
      language: number | undefined;
      /** 放送そのままをリクエストされたか */
      raw: boolean;
      /** デバッグ用に名指しされたチューナー (エージェントの `tuner`)。無ければ名指ししない */
      tuner: string | null;
      /** 回線に合わせて下げた段 (`#lib/rungs.ts`)。読めなければ 0 */
      rung: Rung;
      /** 端末が再生できるコーデック (`parsePlayable`)。送ってこなければ null。段 0 と段を下げるときのコーデックを選ぶ (`liveCodec`・`rungCodec`) */
      playable: readonly LiveCodec[] | null;
      /**
       * 画面が前の答え (`tuned` の `broadcast`) で受け取った放送のコーデック (`Tuned.broadcast`)。TS で送る 4K の局と分かっていれば `hevc` で、
       * 「放送のまま」を選局の前から HEVC の詰め替えとして受ける (`liveForm`)。確かめるのは PMT を読んでから
       */
      broadcast: BroadcastCodec;
    }
  | ChaseAsked;

type ChaseAsked = {
  type: "chase";
  /** 整数でないものもここまでは来る。断るのは `openChase` (見ている人に理由を返すため) */
  recordingId: number;
  at: number;
  audio: string | undefined;
  /** `audio` は音声だけ (回線に合わせて下げる最後の手。選局の `codec` と同じ) */
  codec: StreamCodec;
  caption: number;
  language: number | undefined;
  /** 元の TS をリクエストされたか (`codec` は効かない) */
  raw: boolean;
  /** 回線に合わせて下げた段 (`#lib/rungs.ts`)。読めなければ 0。`raw` では効かない */
  rung: Rung;
  /** 端末が再生できるコーデック (`parsePlayable`)。送ってこなければ null。段 0 と段を下げるときのコーデックを選ぶ (`liveCodec`・`rungCodec`) */
  playable: readonly LiveCodec[] | null;
};

/**
 * 画面から来た JSON を読む。**画面から来る値をそのまま使わない**。ほかの値の
 * エンコード方式は H.264 に、数でないものは 0 に落とす。読めないもの (ほかの type、
 * 局の名指しが無い tune) は null で、何も返さずに捨てる。
 *
 * 選局と追っかけで読むのをここ 1 箇所にしてある (両方に足すものが片方だけにならないように)
 */
export function parseCommand(message: Record<string, unknown>): Asked | null {
  const audio =
    typeof message["audio"] === "string" ? message["audio"] : undefined;
  const asked = message["codec"];
  const codec: LiveCodec = asked === "av1" || asked === "hevc" ? asked : "h264";
  // **字幕も映像と同じ ffmpeg**。選び直すと再エンコードになる (`encodeArgs`)
  const caption = Number.isInteger(message["caption"])
    ? Math.max(0, Number(message["caption"]))
    : 0;
  // 字幕の言語 (データグループの番号 1〜8)。それ以外は聞かなかったことにする
  const number = Number(message["language"]);
  const language =
    Number.isInteger(number) && number >= 1 && number <= 8 ? number : undefined;
  // 段 (`#lib/rungs.ts`)。ほかの値は 0 (下げない)
  const rung = parseRung(message["rung"]);
  switch (message["type"]) {
    case "data":
      return { type: "data", on: message["on"] === true };
    case "language":
      return language === undefined ? null : { type: "language", language };
    case "hold":
      return { type: "hold", on: message["on"] === true };
    case "chase": {
      const at = Number(message["at"]);
      /*
       * 追っかけは段 0 では H.265 にエンコードしない (`#lib/live.ts` の `LiveCodec`)。段を下げるときは `playable` から選ぶ。
       * 4K の局の録画の H.265 は放送の HEVC の詰め替えなので通す (MPEG-2 の局の録画では `chaseForm` が H.264 に読み替える)。
       * 音声だけは選局と同じに受ける
       */
      return {
        type: "chase",
        recordingId: Number(message["recordingId"]),
        at: Number.isFinite(at) ? Math.max(0, at) : 0,
        audio,
        codec: asked === "audio" ? "audio" : codec,
        caption,
        language,
        raw: message["raw"] === true,
        rung,
        playable: parsePlayable(message["playable"]),
      };
    }
    case "tune": {
      const channelType = message["channelType"];
      const channel = message["channel"];
      if (typeof channelType !== "string" || channelType === "") return null;
      if (typeof channel !== "string" || channel === "") return null;
      return {
        type: "tune",
        channelType,
        channel,
        serviceId: Number(message["serviceId"]),
        audio,
        codec: asked === "audio" ? "audio" : codec,
        caption,
        language,
        raw: message["raw"] === true,
        tuner:
          typeof message["tuner"] === "string" && message["tuner"] !== ""
            ? message["tuner"]
            : null,
        rung,
        playable: parsePlayable(message["playable"]),
        // 画面が前の答えで受け取った放送のコーデック (`Tuned.broadcast`)。ほかの値は MPEG-2
        broadcast: message["broadcast"] === "hevc" ? "hevc" : "mpeg2",
      };
    }
    default:
      return null;
  }
}

/** 見ている人を外す。**最後の 1 人が抜けたら終える**。残すとチューナーを使ったままになる */
function depart(session: Session, viewer: Viewer): void {
  session.remove(viewer);
  if (session.empty) session.stop();
}

/**
 * 接続 1 本ぶんの受け持ち。**繋いでいる間だけチューナーを使う。**
 *
 * 接続そのものが在席の印になる (stream.md#入っているもの の終え方)。
 * HTTP のストリームだと切断の検出が遅れるが、WebSocket なら閉じた時点で分かる。
 */
export function attend(connection: Connection): void {
  const viewer: Viewer = { connection, ready: false, wantsData: false };
  let current: Session | null = null;

  const leave = () => {
    if (current !== null) depart(current, viewer);
    current = null;
  };

  connection.onmessage = (message) => {
    const asked = parseCommand(message);
    if (asked === null) return;
    /*
     * **データ放送は求められてからデコードする** (`Session.wantData`)。選局の指示とは
     * 別に受ける。押すたびに再エンコードしていたら映像が途切れる
     */
    if (asked.type === "data") {
      // 何も観ていない間 (追っかけを断ったあと) は意思だけを覚える。次に入るセッションが見る (`Session.add`)
      if (current === null) viewer.wantsData = asked.on;
      else current.wantData(viewer, asked.on);
      return;
    }
    // 字幕の言語は再エンコードせずに替える (`Session.setLanguage`)
    if (asked.type === "language") {
      if (current === null) viewer.language = asked.language;
      else current.setLanguage(viewer, asked.language);
      return;
    }
    // 追っかけの元の TS を送るのを止める・続ける。読む側 (`openChase` の `stopReading`) が見る
    if (asked.type === "hold") {
      viewer.held = asked.on;
      return;
    }
    if (asked.language !== undefined) viewer.language = asked.language;
    /*
     * **追っかけ再生** (issue #16)。シークも同じ指示の送り直しで、
     * そのたびに再エンコードする (ライブの選局し直しと同じ流儀)
     */
    if (asked.type === "chase") {
      leave();
      viewer.ready = false;
      // 止める指示を受けていたのは前の位置のぶん。新しい位置は送り始める (画面も止めた印を戻している)
      viewer.held = false;
      // 段を下げるなら、コーデックはサーバが録画の放送のコーデックに合わせて選ぶ (`openChase`。答えの `tuned` で知らせる)。音声だけは段で音声のビットレートだけを下げる
      const lowered = asked.rung !== 0 && !asked.raw;
      current = openChase({ ...asked, rung: lowered ? asked.rung : 0 }, viewer);
      return;
    }
    const { channelType, channel, serviceId, audio, caption, tuner } = asked;
    // 復号できない局 (`services.decodable`) は選局しない。流してもスクランブルされたままで映らない (HTTP のライブも同じに断る)
    const row = serviceOf(serviceId);
    if (row !== undefined && !row.decodable) {
      connection.send(
        CHANNEL.control,
        0n,
        json({
          type: "error",
          message: undecodableReason(row.type, row.transport),
        } satisfies Notice),
      );
      return;
    }
    const transport = row?.transport ?? "ts";
    /*
     * 放送のコーデック。TS で送る 4K の局は、この局を開いている画面が前の答え (`tuned` の `broadcast`) で HEVC と受け取って
     * いれば、選局の指示に付けてくる (`asked.broadcast`)。付けてこなければ MPEG-2 として受け、PMT を読んでから決める (`servedFormat`)
     */
    const broadcast: BroadcastCodec =
      transport === "tlv" || asked.broadcast === "hevc" ? "hevc" : "mpeg2";
    /*
     * **AV1・H.265 を出せなければ H.264 にする** (`liveForm`。GPU に載らず、ソフトウェアで流せると測っていない・「使わない」を選んだ・
     * 最近落ちた・端末に合わせて替えた)。画面は答え (`tuned`) のコーデックで受け取るので、そのまま観られる。替えたことは断り書きで伝える。
     * ここでは CPU の残りを見ない。残りは段 0 で始めると決める所 (`decideStart`) だけで見る。
     * 4K の局の放送のままは、放送の HEVC の詰め替え (`liveForm`)
     */
    // 映像の無い局は、どの形式をリクエストされても音声だけ (`AUDIO_FORM`)。段も下げない
    const video = row === undefined || hasVideo(row.service_type);
    const form = video
      ? liveForm(broadcast, asked.codec, asked.raw, {
          playable: asked.playable,
        })
      : AUDIO_FORM;
    const { raw } = form;
    let downgrade = form.downgraded;
    const plain = form.codec;
    /*
     * 段を下げるなら、コーデックはサーバが選ぶ (`rungCodec`)。放送そのままでは下げない。
     * 音声だけは段で音声のビットレートだけを下げる (`audioArgs`)。映像をエンコードしないので枠は使わない
     */
    let rung: Rung = raw || !video ? 0 : asked.rung;
    /*
     * 先回りしただけのセッションが数えている変換は、段を下げた変換の枠に数えない (`idleWarmUses`)。開いた直後に段を下げても
     * 断られず、GPU も埋まって見えない。いま観ているセッションが先回りしたものなら、観ている人がいるので含めない
     */
    const idle = rung === 0 ? [] : idleWarmUses(serviceId);
    // 4K の局の段を下げたものは H.265 にしないので、詰め替えの音声を選ぶのは段 0 の `hevc` だけ
    const playing = (codec: StreamCodec, rung: Rung) =>
      nowPlaying(
        serviceId,
        audio,
        transport === "tlv" && codec === "hevc" && rung === 0,
      );
    let now = playing(plain, rung);
    /** そのコーデックと段の目印で、同じものがもう動いているか (`rungCodec`・`liveCodec` の `shared`) */
    const sharing = (codec: LiveCodec, rung: Rung) =>
      sharedSession({
        channelType,
        channel,
        serviceId,
        now,
        codec,
        track: caption,
        raw,
        pin: tuner,
        rung,
        video,
      }) !== undefined;
    /** いま観ていて、このリクエストのあとで止めるもの (ひとりで観ている今のセッション) が数えているもの */
    const leaving = (): Held[] =>
      current !== null && current.alive && current.alone(viewer)
        ? current.counted
        : [];
    let codec: StreamCodec =
      rung === 0 || plain === "audio"
        ? plain
        : liveRungCodec(
            playableOr(
              asked.playable,
              asked.codec === "audio" ? "h264" : asked.codec,
            ),
            broadcast,
            {
              rung,
              stated: asked.playable,
              except: idle,
              shared: (c) => sharing(c, asked.rung),
            },
          );

    /*
     * **同じものをエンコードしているなら、再エンコードしない。**
     *
     * ただし**終わっていないことを確かめる**。ffmpeg が終了したセッションを
     * 指したままだと「もう見ている」と見なされ、選び直しても「再試行」を
     * 押しても新しく起こさない。画面は待ち続けるだけになる。
     * `form` を省くと、段とコーデックは見ずに局・音声・字幕だけを比べる (下の枠の話)
     */
    const sameAs = (form?: { codec: StreamCodec; rung: Rung }): boolean =>
      current?.alive === true &&
      current.channelType === channelType &&
      current.channel === channel &&
      current.serviceId === serviceId &&
      current.asked.raw === raw &&
      current.pin === tuner &&
      (raw ||
        (current.audio.id === now.audio.id &&
          (form === undefined ||
            ((current.asked.codec === form.codec ||
              current.codec === form.codec) &&
              current.rung === form.rung)))) &&
      current.track === caption;
    let same = sameAs({ codec, rung });

    /*
     * **段 0 でソフトウェアの AV1・H.265 を始めるなら、CPU の残りを見て決める** (`liveCodec`)。段 0 のリクエストと、段を下げられずに
     * 段 0 で開くときの 2 か所だけ。いま観ているのと同じなら見ない (止めずにそのまま入る)。残りは、このリクエストのあとで止めるもの
     * (ひとりで観ている今のセッションと、先回りしただけのセッション) を除いて見る。決めるだけで何も数えず、予約は共有を探したあとで取る
     */
    let reserve = false;
    const decideStart = (): void => {
      if (
        !form.software ||
        (plain !== "av1" && plain !== "hevc") ||
        sameAs({ codec: plain, rung: 0 })
      )
        return;
      const decided = liveCodec({
        codec: plain,
        interlaced: true,
        playable: asked.playable,
        room: {
          use: "live",
          except: [...leaving(), ...idleWarmUses(serviceId)],
        },
        shared: (c) => sharing(c, 0),
      });
      codec = decided.codec;
      downgrade = decided.downgraded;
      reserve = decided.software;
      same = sameAs({ codec, rung });
    };
    if (rung === 0) decideStart();

    /*
     * **段を下げた新しいエンコードには、その場で変換する本数の枠を 1 つ使う** (`rungSlot`)。同じ段をもう誰かが観ていれば
     * 共有するので使わない。観ているのが自分だけの段を下げたセッションから移るなら、抜ければ枠が 1 つ空くので、抜けてから取る。
     * 抜けるかは枠を取る前に決める (`rungPlan`)。抜けたあとで取れないと、映像が切れたうえに今の段にも戻れない。
     * **空かなければ段を下げない。** いま同じ局を観ていればその段のまま、そうでなければ段 0 で開き、理由を断り書きで伝える
     */
    const want = (): Want => ({
      channelType,
      channel,
      serviceId,
      now,
      codec,
      track: caption,
      raw,
      pin: tuner,
      rung,
      video,
      codecPlayable: asked.playable,
    });
    let release: Slot | null = NO_SLOT;
    let refused = false;
    if (rung !== 0 && !same && codec !== "audio") {
      const shared = () => sharedSession(want()) !== undefined;
      const lowered = codec;
      const interlaced = broadcast !== "hevc";
      const plan = rungPlan({
        shared: shared(),
        // 選べる場所 (GPU・ソフトウェア) ごとの残りのいちばん大きいもの
        room: transcodeRoomFor(lowered, rung, interlaced, idle, asked.playable),
        /*
         * 抜けたときの残り。段を下げたセッションは枠が空き、段 0 のライブも、並べられる本数を測ったあとはそのエンコードが空く
         * (数えないと、本数が小さい機械で段 0 のライブが残りを使い切り、回線が悪くても段を下げられない)。
         * 抜けても空かないこともある (CPU に残す 2 本が段を下げた変換で埋まっている) ので、残りは抜けたことにして出し直す。
         * 音声だけ (`codec: "audio"`) は段を下げても枠を使わないので、抜けても空かない
         */
        afterLeaving:
          current !== null &&
          current.codec !== "audio" &&
          current.alone(viewer) &&
          (current.rung !== 0 || perDevice())
            ? transcodeRoomFor(
                lowered,
                rung,
                interlaced,
                [...current.counted, ...idle],
                asked.playable,
              )
            : null,
      });
      if (plan === "leave") leave();
      const rungNow = rung;
      release =
        plan === "stay"
          ? null
          : rungSlot(rungNow, shared(), () =>
              holdTranscode(lowered, rungNow, interlaced, asked.playable, idle),
            );
      if (release === null) {
        refused = true;
        release = NO_SLOT;
        const kept = current;
        // 選べる音声は送る形式で替わる (`playing`)。留まれるかは今のセッションの形式で見て、留まらなければ段 0 で開く形式で選び直す
        if (kept !== null) now = playing(kept.asked.codec, kept.rung);
        /*
         * 音声だけからは段 0 へ戻す。その段の映像を枠なしでエンコードし始めないため。
         * 今のセッションのリクエストされた形式 (`asked`) に合わせる。送っている形式 (`codec`) は PMT を読んで替わることがあり
         * (`hevcTsCodec`)、そちらに合わせると目印が今のセッションと食い違い、枠なしで段を下げた新しいエンコードを始めてしまう。
         * H.265 をやめたリクエストなら、段 0 の H.265 には合わせない。再生できずにやめた画面 (`giveUpCodec`) に、同じ形式を返し続けるため
         */
        if (
          kept !== null &&
          kept.asked.codec !== "audio" &&
          !(
            kept.rung === 0 &&
            kept.asked.codec === "hevc" &&
            plain !== "hevc"
          ) &&
          sameAs()
        ) {
          codec = kept.asked.codec;
          rung = kept.rung;
          same = sameAs({ codec, rung });
        } else {
          codec = plain;
          rung = 0;
          now = playing(codec, rung);
          same = sameAs({ codec, rung });
          decideStart();
        }
        // 段を下げられなかった断り書き (`busyNote`) だけを出す。H.264 に替えても、替えた理由は重ねない
        downgrade = null;
      }
    }

    /*
     * **知らせるのも印を戻すのも、共有する前に済ませる。**
     *
     * `watch` は既に誰かが見ているチャンネルなら、その場で持っている init を
     * 渡す (`Session.add`)。そのあとで `ready` を戻していた頃は、**渡した直後の
     * init を無かったことにして**いた。以降の中身が全部 `hand` で止まり、
     * 共有したときだけ映像が出ない。
     *
     * `tuned` も先に出す。MediaSource を作るのは画面側で、init はそれより先には使えない。
     */
    viewer.ready = false;
    /*
     * 入るセッションが PMT を読んで形式を替えていたら (TS で送る 4K の局の放送のまま。`servedFormat`)、送っている形式で答える。
     * まだ読んでいなければリクエストどおりに答え、替えたときにセッションが答え直す (`switchFormat`)
     */
    const joined = same && current !== null ? current : sharedSession(want());
    const notice: Notice =
      joined?.hevcVideo === true
        ? { ...joined.tunedNotice(), audio: now.audio.id, audios: now.audios }
        : {
            type: "tuned",
            channelType,
            channel,
            serviceId,
            codecs: codecsFor(
              codec,
              broadcast,
              broadcastVideos.get(serviceId) ?? null,
            ),
            codec,
            raw,
            rung,
            audio: now.audio.id,
            audios: now.audios,
            ...(video ? {} : { video: false as const }),
          };
    connection.send(CHANNEL.control, 0n, json(notice));
    if (downgrade !== null && rung === 0 && codec === "h264")
      connection.send(
        CHANNEL.control,
        0n,
        json({
          type: "notice",
          message: downgradeNote(downgrade),
        } satisfies Notice),
      );
    if (refused)
      connection.send(
        CHANNEL.control,
        0n,
        json({ type: "notice", message: busyNote(true) } satisfies Notice),
      );

    /*
     * **再エンコードしなくても、リクエストされたら必ず答える。**
     *
     * 何も送らずに返していた頃は、**いま映している局をもう一度押すと映像が止まった**。
     * 画面側は `tune` のたびに MediaSource を捨てる作りで (`player/core.svelte.ts` の
     * `forget`)、`tuned` と init が来て初めて作り直す。何も変わらないからと
     * 答えないと、**捨てたきり二度と作られない**。塊は届き続けるので、
     * エラーも出ないまま黒い画面で止まる (実機で起きた)。
     *
     * 答えるだけなら再エンコードにはならない。`add` は持っている init を
     * その場で渡すので、映像は 0.2 秒ほどで戻る
     */
    if (same && current !== null) {
      release.release();
      current.add(viewer);
      return;
    }

    /*
     * 段 0 のソフトウェアの AV1・H.265 を新しく始めるなら、決めた時点の残りのまま CPU に予約を取る (`Session.reserved`)。
     * 共有したセッションに入るなら取らない (`watch` も、共有したら返す)
     */
    const reserved =
      reserve && joined === undefined
        ? holdUse(CPU, "live", { codec, rung: 0, interlaced: true })
        : null;
    leave();
    current = watch(want(), viewer, release, reserved);
    dropWarm(serviceId, current);
  };

  /*
   * **送り出しの具合を知らせる** (`pace`。`server/pace.ts`)。バッファの量と捨てた塊は接続ごと、エンコードの速さはいま観ているセッションのもの。
   * 何も観ていない間は送らない
   */
  const meter = new PaceMeter();
  const pacing = setInterval(() => {
    if (current === null) return;
    const pace = meter.next(
      Date.now(),
      connection.backlog,
      connection.dropped,
      current.speed,
      current.gap,
    );
    if (pace !== null)
      connection.send(
        CHANNEL.control,
        0n,
        json({ type: "pace", ...pace } satisfies Notice),
      );
  }, PACE_CHECK);
  pacing.unref?.();

  connection.onclose = () => {
    clearInterval(pacing);
    leave();
  };
}

/**
 * 追っかけで番組が替わって作り直したところ (`chase.ts` の `ChaseResume`)。録画ごとに最後の 1 つ。
 * 期限を過ぎたものは、次に覚えるときに消す (`rememberResume`)
 */
const chaseResumes = new Map<number, ChaseResume>();

function rememberResume(recordingId: number, resume: ChaseResume): void {
  pruneExpired(chaseResumes, (held) => held.until, Date.now());
  chaseResumes.set(recordingId, resume);
}

/**
 * 追っかけ再生を 1 本起こす。**録画中の録画を、いま録れているところまで観る**
 * ([issue #16](https://github.com/danything/denpa/issues/16))。
 *
 * チューナーは使わない。録画が書き足している元の TS を追い読みして (`chase.ts`)、
 * ライブと同じ `Session` に流し込む。**共有はしない**。観る位置が人ごとに
 * 違うので、同じものを観る 2 人はほぼ起きない。セッションの一覧 (`sessions`) にも
 * 載せない (見ている人が選び直すか抜ければ `leave` が終える)。
 *
 * シークの当たりの付け方は `chasePlan` (chase.ts の冒頭)。
 *
 * **その場の変換の枠を 1 つ使う** (`transcode.ts`)。埋まっていれば断る。終えたら返す。
 * HTTP のエンドポイント (`chaseStream`) は先に取って `held` で渡す (断るのを 503 にするため)。
 * 放送の HEVC を写すもの (`chaseForm` の `copy`) と、映像の無い録画の音声だけは枠を使わない
 *
 * **元の TS で送るとき (`raw`) は枠を使わない。** ffmpeg は字幕を写すものだけ (`Session.runRaw`。ライブの MPEG-2 と同じ)。
 * 倍速の送り込みはそのままで、捨てずに読むほうを止める。止めるのは画面から止める指示を受けたとき (`Viewer.held`) と、
 * 送り先が詰まっているとき (`Connection.congested`)。画面が再生位置を出せるよう、録画の先頭の PTS を `timeline` に載せる
 */
function openChase(
  asked: ChaseAsked,
  viewer: Viewer,
  hold?: () => boolean,
  held?: Slot,
): Session | null {
  const tell = (notice: Notice) =>
    viewer.connection.send(CHANNEL.control, 0n, json(notice));
  const refuse = (text: string): null => {
    tell({ type: "error", message: text });
    return null;
  };
  const refuseHeld = (text: string): null => {
    held?.release();
    return refuse(text);
  };

  const { recordingId, at, audio: wanted, caption } = asked;
  const source = Number.isInteger(recordingId)
    ? chaseSource(recordingId)
    : undefined;
  if (source === undefined) return refuseHeld("録画が見つかりません");
  const { rec, path, size } = source;
  if (size === 0) return refuseHeld("まだ何も録画されていません");
  /*
   * **4K の局の録画 (`.mmts`) は TS を経由しない** (`Session.transport`。ライブの 4K の局と同じ)。放送のままは放送の HEVC の詰め替えで
   * (`passthrough`。ffmpeg も枠も使わない)、エンコードするときは詰め替えた fMP4 を ffmpeg に渡す。
   * TS で送る 4K の局の録画は、開く前に録画の PMT を読んで 4K の局として形式を決める (`recordedBroadcast`・`chaseForm`)
   */
  const transport = recordedTransport(path);
  // ffmpeg に名指しさせる放送の番号。録画 TS は絞ってあるが、探させない理屈はライブと同じ
  const program = aribServiceId(rec.service_id);
  const broadcast = recordedBroadcast(path, program);
  /*
   * **映像の無い録画 (ラジオ・データ放送の局) は音声だけ** (`AUDIO_FORM`。ライブと同じ)。音声も無い録画は追っかけない
   * (流すものが無い。録り終えれば観る画面で無音とデータ放送を流す)。PMT をまだ読めない録り始めは映像のある録画として開く
   */
  const media = recordedMedia(path, program);
  if (!media.video && !media.audio) return refuseHeld(NO_MEDIA_CHASE);
  /*
   * WebSocket の追っかけ (`held` が無い) は、ここで録画の放送のコーデックに合わせてコーデックを決める。段を下げるなら `liveRungCodec`、
   * 段 0 の AV1 は出せるか・CPU の残り (変換の下限込み) があるかを見る (`liveCodec`)。HTTP (`chaseStream`) は呼ぶ側が決めてある。
   * 音声だけはコーデックを選ばない (段は音声のビットレートにだけ効く。`chaseForm`)
   */
  const interlaced = broadcast === "mpeg2" && transport === "ts";
  let downgrade: Downgrade | null = null;
  let picked = asked;
  if (
    held === undefined &&
    media.video &&
    !asked.raw &&
    asked.codec !== "audio"
  ) {
    if (asked.rung !== 0)
      picked = {
        ...asked,
        codec: liveRungCodec(
          playableOr(asked.playable, asked.codec),
          broadcast,
          { rung: asked.rung, stated: asked.playable },
        ),
      };
    else if (asked.codec === "av1") {
      const decided = liveCodec({
        codec: "av1",
        interlaced,
        playable: asked.playable,
        room: { use: "transcode", except: [] },
      });
      picked = { ...asked, codec: decided.codec };
      downgrade = decided.downgraded;
    }
  }
  const { codec, raw, rung, copy } = media.video
    ? chaseForm(picked, transport, broadcast)
    : // 音声だけをリクエストされていれば段も残す (音声のビットレート。応答の `X-Denpa-Rung` と合わせる)
      {
        ...AUDIO_FORM,
        rung: asked.codec === "audio" ? asked.rung : (0 as Rung),
        copy: false,
      };
  // 段を下げた追っかけも使う枠は 1 つ (下げないときと同じ)。コーデックは上 (HTTP は `chaseStream`) と `chaseForm` が選んである。音声だけは枠を使わない
  const release =
    raw || copy || codec === "audio"
      ? (held ?? NO_SLOT)
      : (held ??
        holdTranscode(codec, rung, broadcast !== "hevc", asked.playable));
  if (release === null) return refuse(BUSY);
  /*
   * **終えたら読むのをやめる** (`session.whenStopped` で立てる)。止めている間 (`hold`) に終わると、`followFile` は
   * 止めたまま回り続け、録画のファイルと字幕の ffmpeg (`runRaw` の finally に来ない) が残っていた
   */
  const reading = { stopped: false };
  // 元の TS で開いても、録画の PMT を読んで HEVC の写しに替えることがある (`Session.learnsBroadcast`)。そのときの形式で見る
  const stopReading = () =>
    !reading.stopped &&
    (session.raw
      ? chaseReadHeld({
          asked: viewer.held === true,
          congested: viewer.connection.congested === true,
          outside: hold?.() === true,
        })
      : hold?.() === true);

  const finished = rec.finished_at !== null;
  // 番組が替わって作り直したところの近くなら、そのバイトから (`chase.ts` の `resumePlan`)
  const plan = resumePlan(
    chasePlan(size, recordedSec(rec, path), at),
    chaseResumes.get(rec.id),
  );

  const all = audioTracks(parseAudios(rec));
  // 4K の局の録画も、ライブの 4K の局と同じ音声だけ (詰め替えたものに入れる音声は 1 本)
  const tracks = transport === "tlv" ? uhdTracks(all, copy) : all;
  const audio = pickTrack(tracks, wanted);

  tell({
    type: "tuned",
    channelType: "chase",
    channel: String(rec.id),
    codecs: codecsFor(codec, broadcast),
    codec,
    raw,
    rung,
    audio: audio.id,
    audios: tracks,
    ...(media.video ? {} : { video: false as const }),
  });
  const timeline: Extract<Notice, { type: "timeline" }> = {
    type: "timeline",
    at: plan.at,
    recordedSec: plan.recordedSec,
    // バーの全長。予定 (終わりのマージン込み) と録れたぶんの長いほう
    totalSec: Math.max(
      plan.recordedSec,
      (rec.end_at + config.endMargin - rec.created_at) / 1000,
    ),
    finished,
  };
  if (!raw) tell(timeline);
  if (downgrade !== null && codec === "h264")
    tell({ type: "notice", message: downgradeNote(downgrade) });

  let session: Session;
  try {
    session = new Session(
      "chase",
      `${rec.id}@${Math.round(plan.at)}`,
      rec.service_id,
      program,
      audio,
      codec,
      caption,
      raw,
      () =>
        followFile(
          path,
          plan.offset,
          plan.paceBytesPerSec,
          () => reading.stopped || recordingDone(rec.id),
          stopReading,
        ),
      (consumed) => rememberResume(rec.id, resumeFrom(plan, consumed)),
      null,
      rung,
      transport,
      false,
      broadcast,
    );
  } catch (failure) {
    // 起こせなかった。取った枠は返す
    release.release();
    throw failure;
  }
  session.slot = release;
  session.codecPlayable = asked.playable;
  session.whenStopped(() => release.release());
  session.whenStopped(() => {
    reading.stopped = true;
  });
  session.video = media.video;
  // 答え直す `tuned` (`Session.switchFormat`・`learnVideo`) に、選べる音声も入れる
  session.audios = tracks;
  /*
   * **録り始めたばかりで開く前に PMT を読めなかった録画を元の TS で送るときは、送る前に録画のストリームから PMT を読む**
   * (`Session.learnsBroadcast`)。TS で送る 4K の局の録画なら、画面の MPEG-2 のデコーダは HEVC をデコードできないので、
   * 放送の HEVC を写したものに替えて答え直す。読めた答えは覚え、次に開くときはそれで形式を決める
   */
  if (raw && transport === "ts" && !broadcastDecided(path)) {
    session.learnsBroadcast = (found) => learnBroadcast(path, found);
  }
  session.add(viewer);
  if (!raw) {
    void session.run();
    return session;
  }
  /*
   * **元の TS は、録画の先頭の PTS を読んでから流し始める** (`timeline` の `origin`。読むのは非同期で、読めたものは覚える)。
   * 先に流すと、画面は物差しの 0 が分からないまま再生位置を出すことになる。読み終える前に選び直された (終わった) ら流さない
   */
  void tsFileHead(path).then((origin) => {
    if (!session.alive) return;
    tell(origin === null ? timeline : { ...timeline, origin });
    void session.run();
  });
  return session;
}

/**
 * 追っかけ・録画の字幕で読む録画と、その元の TS (`tsPathOf`。「エンコードしない」録画は置き場の TS)。
 * 消した・元の TS が無いものは undefined。`size` は元の TS のいまの大きさで、読めなければ 0 (まだ何も録画されていない)
 */
function chaseSource(
  recordingId: number,
):
  | { rec: typeof recordings.$inferSelect; path: string; size: number }
  | undefined {
  const rec = orm()
    .select()
    .from(recordings)
    .where(eq(recordings.id, recordingId))
    .get();
  const path = rec === undefined ? null : tsPathOf(rec);
  if (rec === undefined || rec.deleted_at !== null || path === null)
    return undefined;
  return { rec, path, size: recordingSize(path) ?? 0 };
}

/**
 * 追っかけで読む録画の伝送の形式 (`recordedTransport`) と放送のコーデック (`recordedBroadcast`)。HTTP の追っかけが使う。
 * 伝送の形式は `codec=raw` の Content-Type を決め (TS は `video/mp2t`、4K の局は 1 局に絞った TLV の `application/x-arib-tlv`)、
 * 放送のコーデックは `auto` と段の選び方を決める (`viewing.askedFormat`)。録画が無ければ TS の MPEG-2
 */
export function chaseMedia(recordingId: number): {
  transport: Transport;
  broadcast: BroadcastCodec;
} {
  const source = chaseSource(recordingId);
  if (source === undefined) return { transport: "ts", broadcast: "mpeg2" };
  return {
    transport: recordedTransport(source.path),
    broadcast: recordedBroadcast(
      source.path,
      aribServiceId(source.rec.service_id),
    ),
  };
}

/** もう書き足されないか。録り終えたら (行が消えたときも)、末尾に着いた時点で読み終わり */
function recordingDone(id: number): boolean {
  const row = orm()
    .select({ finished_at: recordings.finished_at })
    .from(recordings)
    .where(eq(recordings.id, id))
    .get();
  return row === undefined || row.finished_at !== null;
}

interface NowPlaying {
  /**
   * 放送が名乗っている番号 (ARIB の service_id = TS の program_number)。
   * **`services.id` とは別物**。あちらは `network_id * 100000 + service_id` の
   * 内部 ID で、TS の中には出てこない。**内部 ID を渡すと** ffmpeg はその番号の局を
   * 探して見つけられず、**映像も音も出ない** (実機で確かめた)。ffmpeg に渡すのはこちら
   */
  program: number;
  /** 選べる音声。画面へそのまま送る */
  audios: AudioTrack[];
  /** そのうちエンコードするもの */
  audio: AudioTrack;
  /** 伝送の形式 (`services.transport`)。`tlv` は 4K の局 (`Session.transport`) */
  transport: Transport;
}

/**
 * **4K の局 (`tlv`) と、その録画で選べる音声は 1 本目だけ** (詰め替えるのは MPT の最初の音声のアセット。`mmt-media.ts`)。
 * デュアルモノの左右は選べる (ffmpeg でエンコードするときに配り直す)。放送の HEVC を詰め替えて送るとき (`whole`) は
 * 音声も放送のままなので、選べるものは「そのまま」1 つ
 */
export function uhdTracks(all: AudioTrack[], whole: boolean): AudioTrack[] {
  return whole ? audioTracks([]) : all.filter((track) => track.stream === 0);
}

/**
 * いま流れている番組から、ffmpeg に渡す局の番号と音声を決める。**番組表と、読んであれば PMT から決める。**
 *
 * - 局の番号 … ffmpeg に名指しさせる `program_number` (`NowPlaying.program`)
 * - 音声 … 番組表の `audios` から、選べるものを組み立てる (`arib.audioTracks`)。PMT を読んであれば、並びと本数は PMT に従う。
 *   **古い行には `audios` が入っていない**ので、そのときは `audio_type` だけで
 *   デュアルモノかどうかを見る。どちらも無ければ「そのまま出す」1 つ
 *
 * 4K の局 (`tlv`) は 1 本目の音声だけ (`uhdTracks`)
 *
 * @param serviceId 局の内部 ID (`services.id`)。画面から届くのはこれ
 * @param wanted 画面が求めてきた音声 (`AudioTrack.id`)。無いものなら先頭
 * @param whole 4K の局の放送の HEVC と AAC を、エンコードせずに詰め替えて送るか (`Session.passthrough`)
 * @param pmt PMT の音声の ES の部品タグ (`Session.pmtAudioTags`)。省けば、同じ局を流しているセッションが読んだもの (`pmtSeen`)。
 *   どれも読んでいなければ番組表だけで決める
 */
function nowPlaying(
  serviceId: number,
  wanted: string | undefined,
  whole = false,
  pmt = pmtSeen(serviceId),
): NowPlaying {
  const row = Number.isFinite(serviceId) ? serviceOf(serviceId) : undefined;
  const transport = row?.transport ?? "ts";
  const decide = (program: number, audios: Audio[]): NowPlaying => {
    const all = audioTracks(audios, transport === "tlv" ? undefined : pmt);
    const tracks = transport === "tlv" ? uhdTracks(all, whole) : all;
    const audio = pickTrack(tracks, wanted);
    return {
      program,
      // データ放送が選んだ音声 (`arib.broadcastTrack`) は番組表の一覧に無いので、選んでいる間は足して画面の「音声」に出す
      audios: tracks.includes(audio) ? tracks : [...tracks, audio],
      audio,
      transport,
    };
  };

  if (row === undefined) return decide(0, []);
  const program = orm()
    .select({ audio_type: programs.audio_type, audios: programs.audios })
    .from(programs)
    .where(airingAt(serviceId))
    .get();
  return decide(row.service_id, parseAudios(program));
}

/**
 * **いま同じ局を流しているセッションが読んだ PMT の音声** (`Session.pmtAudioTags`)。どれも読んでいなければ undefined。
 *
 * 流れているものだけを見る。止まったセッションの PMT は番組が替わったあとも残るので、PMT に無くなった音声を
 * 選ばせると、ffmpeg は音声を指定できずに終了する。音声を選び直すと、選局し直す前のセッションがまだ流れているので、そちらの PMT が使える
 */
function pmtSeen(serviceId: number): readonly (number | null)[] | undefined {
  for (const session of sessions.values()) {
    if (session.serviceId !== serviceId || !session.alive) continue;
    const tags = session.pmtAudioTags;
    if (tags !== null) return tags;
  }
  return undefined;
}

/** PMT の音声の ES の部品タグを読む (`Session.audioWatch`)。**並びが初めて決まったか変わったら** `feedPacket` が true を返す */
export class PmtAudioWatch extends PmtWatch<readonly (number | null)[]> {
  /** @param program 放送の番号 (program_number。`NowPlaying.program`) */
  constructor(program: number) {
    super(program, pmtAudios);
  }
}

/** その局でいま流れている番組 (`programs` の絞り込み) */
function airingAt(serviceId: number, at = Date.now()) {
  return and(
    eq(programs.service_id, serviceId),
    lte(programs.start_at, at),
    gt(programs.end_at, at),
  );
}

/** 局の行のうち、選局と放送の番号に要るぶん */
function serviceOf(serviceId: number) {
  return orm()
    .select({
      type: services.type,
      channel: serviceChannel(),
      service_id: services.service_id,
      network_id: services.network_id,
      decodable: services.decodable,
      transport: services.transport,
      service_type: services.service_type,
    })
    .from(services)
    .where(eq(services.id, serviceId))
    .get();
}

/**
 * **TS の局の PMT を読んだあとで、実際に送る形式を決める** (`Session.runRaw`)。
 *
 * TS に HEVC を入れて送る 4K の局 (`video` が `hevc`) の放送のまま (`raw`) は、元の TS ではなく HEVC の詰め替え (`hevc`)。
 * 画面の MPEG-2 のデコーダ (WASM) は HEVC をデコードできない。端末が送ってきた再生できる形式に HEVC が無ければ
 * (`playable` に `hevc` が無い)、4K の局と同じく縮めて SDR にした H.264 (それも無ければ AV1)。どれも無ければ null
 * (呼ぶ側が「再生できる形式がありません」で終える)。`playable` が null なら送ってきていない。
 * それ以外 (MPEG-2 の局・放送のままでない) は、リクエストされたまま
 */
export function servedFormat(
  asked: { codec: StreamCodec; raw: boolean },
  video: ServiceVideo | null,
  playable: readonly LiveFormat[] | null,
): { codec: StreamCodec; raw: boolean } | null {
  if (video !== "hevc" || !asked.raw) return asked;
  if (playable === null || playable.includes("hevc"))
    return { codec: "hevc", raw: false };
  if (playable.includes("h264")) return { codec: "h264", raw: false };
  if (playable.includes("av1")) return { codec: "av1", raw: false };
  return null;
}

/**
 * **元の TS で開いた追っかけが、録画のストリームの PMT を読んだあとで実際に送る形式** (`Session.runRaw`)。
 * 開く前に録画の PMT を読めなかった (録り始めたばかり) ので、MPEG-2 の局の録画として元の TS で開いている。
 * 映像が HEVC なら、4K の局の録画の放送のまま (`chaseForm`) と同じく放送の HEVC を写したもの (`copiesVideo`。変換の枠を使わない)。
 * HEVC を再生できない端末は、答え (`tuned` の `broadcast`) を見て自分で次の形式に移る。それ以外はリクエストされたまま
 */
export function chaseRawServed(
  asked: { codec: StreamCodec; raw: boolean },
  video: ServiceVideo | null,
): { codec: StreamCodec; raw: boolean } {
  if (video !== "hevc" || !asked.raw) return asked;
  return { codec: "hevc", raw: false };
}

/**
 * 放送の時計 (PCR) から `start:` を引いた値 `at` (秒) を、エンコードしたものの時刻に直す (`Session.clockNotice`)。
 * PCR は 26.5 時間で一周して 0 に戻るが、ffmpeg の出力の時刻は増え続ける。一周ずつ足し引きして、ffmpeg が読み始めてからの
 * 時間 `elapsed` (秒) にいちばん近い値にする。一周の直前に読み始めた ffmpeg は `start:` を負の数で出すので、引くこともある
 */
export function clockAt(at: number, elapsed: number): number {
  return at + Math.round((elapsed - at) / PCR_WRAP) * PCR_WRAP;
}

/**
 * **元の TS を配る経路 (`Session.runRaw`) が、入力が尽きたあとにすること。**
 *
 * - `ended` … 追っかけが録れているところまで読み切った。終わりであってエラーではない (エンコードの経路と同じく `ended` を伝える)
 * - `lost` … ライブで、届いたあとに途切れた (チューナーから外された)。リクエストし直させる (`lose`)
 * - `died` … ライブで、何も届かないまま途切れた。理由を伝える
 * - `quiet` … もう終えている (選び直された・抜けた)。何も伝えない
 */
export function rawEnding(o: {
  chase: boolean;
  fed: boolean;
  stopped: boolean;
}): "ended" | "lost" | "died" | "quiet" {
  if (o.stopped) return "quiet";
  if (o.chase) return "ended";
  return o.fed ? "lost" : "died";
}

/** 字幕とデータ放送の API (`liveCaptions`・`liveData`) の `?codec=`。省けば `raw`。ほかの値は null (呼ぶ側が 400 で返す) */
export function sideForm(value: string | null): LiveCodec | "raw" | null {
  const form = value ?? "raw";
  return form === "raw" || form === "h264" || form === "av1" || form === "hevc"
    ? form
    : null;
}

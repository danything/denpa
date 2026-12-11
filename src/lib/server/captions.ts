/**
 * 字幕 (ライブ・録画)。**映像と同じ ffmpeg から放送の字幕をそのまま受け取り、denpa がデコードして
 * 「文字の配置」にして配る** ([caption-text.ts](../../../packages/arib/src/caption-text.ts))。描くのは受け側。
 *
 *     エージェント (MPEG-TS) → ffmpeg ┬→ fMP4 (映像・音声)              → WebSocket → MSE
 *                                     └→ mkv  (字幕そのまま S_ARIBSUB)  → デコードする (packages/arib/src/b24caption.ts)
 *                                                                        → WebSocket (0x22 JSON) → canvas
 *
 * 放送に画像は流れてこない。入っているのは文字と「どこに・どの大きさで・何色で」という
 * 指定で、テレビはそれを読んで毎回描いている。**置き場所を決めるところまではサーバで、
 * 描くのは受け側で。** 画面の画素で描けるので全画面でも字が粗くならず、
 * 配る量は数百バイト/枚、サーバは画像を描かない (実測は docs/stream.md#字幕)。
 *
 * ## 映像と同じ ffmpeg で受ける。**それが時刻を揃える唯一の方法**
 *
 * ffmpeg は入力で時刻を 0 に寄せ直すが、その寄せ幅は**プロセスごとに違う**。
 * 別々に起動した 2 本はエンコードを始めたときのキーフレームが 0〜0.5 秒ずれる (仕掛けを 5 通り作って
 * -60〜+450 ms とばらけた)。`-copyts` で放送の絶対時刻を保っても、**mp4 のマルチプレクサが
 * その時刻を 0 に詰め直す**ので、受け側から見た 0 がどの放送時刻かは外から知りようがない。
 * 1 本にすれば入力の寄せが 1 回だけになって両方の出力に効く (実機で 1 ms 以内で一致)。
 *
 * 字幕は**デコードせずに写す** (`-c:s copy`)。ffmpeg に字幕のデコーダは要らない。
 *
 * ## 時刻は字幕と一緒に運ばせる
 *
 * Matroska で受ける ([ts/mkv.ts](../ts/mkv.ts)) と時刻がコマそのものに付いてくる。
 * ffmpeg の Matroska は ARIB の字幕を `S_ARIBSUB` としてそのまま入れられる。
 */

import { B24CaptionDecoder, isManagement } from "@danything/arib/b24caption";
import { concatBytes } from "@danything/arib/bytes";
import {
  CAPTION_TEXT_VERSION,
  type CaptionLanguage,
  type CaptionLanguagePages,
  type CaptionPage,
  type CaptionPages,
} from "@danything/arib/caption-text";
import { LANGUAGE } from "@danything/arib/language";
import { CLOCK } from "@danything/arib/pes";
import {
  componentTagOf,
  packetPid,
  PacketStream,
  PID_PAT,
  pmtStreams,
  PmtTracker,
  SectionAssembler,
  TABLE_PAT,
  TABLE_PMT,
} from "@danything/arib/psi";

import { type CaptionTrack, CHANNEL, type Notice } from "#lib/live.js";
import { type MkvFrame, MkvSplitter } from "#lib/ts/mkv.js";
import type { ServiceVideo } from "#lib/types.js";

import { PmtWatch } from "./pmt-watch";

/** 失敗を示す行。**それ以外は入力の説明なので捨てる** */
const TROUBLE = /error|Error|failed|Failed|Cannot|Unable|No such|Invalid data/;

/**
 * 放送の欠けのたびに出力される行。**残さない。**
 *
 * 電波の欠けは日常的にあり、デコーダはそのたびに「直した」「捨てた」をログに出力する
 * (選べる字幕を入力の見出しから読み取るためにログは info まで開けてある)。
 * 弱い局では毎秒何行も出て、**本当の失敗がその中に埋もれる**。
 *
 * 消すのは「1 パケットぶんの取りこぼし」だけ。組み立てやエンコーダの失敗
 * (`Error opening output`, `Error binding filtergraph`) は残る
 */
const NOISE =
  /concealing|Error submitting packet to decoder|Decode error rate|Last message repeated/;

/** その行を記録に残すか */
export function worthLogging(line: string): boolean {
  return TROUBLE.test(line) && !NOISE.test(line);
}

/**
 * 字幕を**デコードせずに写す**出力。映像とは別の出力 (`pipe:3`) に出す。
 *
 * - `-c:s copy` … 字幕の PES の中身をそのまま (`S_ARIBSUB`)。デコードするのは denpa (`CaptionText`)
 * - `matroska` … **時刻をコマと一緒に運ぶコンテナ**。塊の上限を最小にして、
 *   1 枚ごとに書き出させる (溜められるとそのぶん遅れる)。それでも 1 枚は次の字幕のパケットが来るまで書き出されないので、
 *   入力に中身の無い字幕を足して押し出す (`CaptionFlush`)
 *
 * @param from ffmpeg に渡す局の指定 (`0:p:<局>` か `0`)
 * @param track その局の中で何本目の字幕を出すか。**言語が複数ある放送**では
 *   2 本以上入っている (`TrackList`)
 * @param out 書き出す先 (`stream.sideOutput` の `url`。Windows では名前付きパイプ)
 */
export function captionOutput(
  from: string,
  track: number,
  out = "pipe:3",
): string[] {
  return [
    "-map",
    `${from}:s:${track}`,
    "-c:s",
    "copy",
    "-cluster_time_limit",
    "1",
    "-cluster_size_limit",
    "1",
    "-flush_packets",
    "1",
    "-f",
    "matroska",
    out,
  ];
}

/** ffmpeg に名指しさせる入力。局の番号が分からなければ (0 以下) 入力そのもの */
export function programSpec(program: number): string {
  return Number.isFinite(program) && program > 0 ? `0:p:${program}` : "0";
}

/**
 * **放送そのままで送る経路の字幕** (docs/stream.md#放送そのままmpeg-2を送る)。映像はエンコードしないので、ffmpeg には字幕だけを
 * 写させる。
 *
 * エンコードの経路で「同じ ffmpeg に両方エンコードさせる」のは、ffmpeg が入力で時刻を 0 に寄せ、その
 * 寄せ幅がプロセスごとに違うからだった (上の説明)。放送そのままの経路では**寄せない** (`-copyts`)。
 * 受け側が合わせる相手は放送の PTS そのもの (ブラウザが自分で PES から読む) なので、
 * 字幕も放送の PTS のまま出せば突き合わせられる。mp4 のマルチプレクサが時刻を 0 に詰め直す
 * 問題は、字幕の出力 (Matroska) には無い。実機の録画で、出てきた字幕の時刻が元の TS の
 * 字幕 PES の PTS と 1 ms 単位で一致した (71759.734333 → 71759.734)。
 *
 * **`-copyts` を外すと合わない。** 映像を出さない ffmpeg は寄せ幅を入力の `start:` とは
 * 違う値にし (同じ録画で 0.3〜0.7 秒ずれた)、それを外から知る方法が無い。
 *
 * 映像をデコードしない (字幕の ES だけを読む) ので、エンコードする ffmpeg と違って CPU はほとんど使わない
 * (字幕もデコードせずに写すだけ)
 *
 * @param program ffmpeg に名指しさせる局の番号 (0 以下なら最初の局)
 * @param track その局の中で何本目の字幕か
 * @param out 字幕を書き出す先 (`captionOutput`)
 */
export function rawCaptionArgs(
  program: number,
  track: number,
  out = "pipe:3",
): string[] {
  const from = programSpec(program);
  return [
    "-hide_banner",
    // 出力が名前付きパイプ (Windows) でも、あるかを確かめさせない (`stream.sideOutput`)
    "-y",
    "-nostats",
    "-fflags",
    "nobuffer",
    "-probesize",
    "100000",
    "-copyts",
    "-i",
    "pipe:0",
    ...captionOutput(from, track, out),
  ];
}

/**
 * 字幕を押し出すために足す PES の中身。データ識別 (0x80)・私的ストリーム識別 (0xFF)・PES データパケットヘッダ長 (0) だけで、
 * データグループを持たない。ffmpeg はこれをそのまま写すので、Matroska のコマの中身もこの 3 バイトになる (`CaptionText` が読み捨てる)
 */
export const FLUSH_DATA = Uint8Array.from([0x80, 0xff, 0xf0]);

/** 字幕を押し出すために足したコマか (`FLUSH_DATA`) */
const isFlush = (data: Uint8Array): boolean =>
  data.length === FLUSH_DATA.length &&
  data.every((byte, i) => byte === FLUSH_DATA[i]);

/** 字幕の PES の stream_id (private_stream_1) */
const PRIVATE_STREAM_1 = 0xbd;

/**
 * **字幕を写させる ffmpeg への入力に、字幕の PES が 1 つ届き終わるたびに、中身の無い字幕の PES を 1 つ足す。**
 *
 * ffmpeg の Matroska のマルチプレクサは、パケットを塊 (Cluster) に入れておき、**次のパケットが来たときに**塊を閉じて書き出す
 * (libavformat/matroskaenc.c の `mkv_write_packet`。`-cluster_size_limit 1` でも同じ)。字幕の出口に入るのは字幕だけなので、
 * 1 枚は次の字幕のパケットが届くまで ffmpeg の中に残る。偽の放送で 1 秒ごとに字幕を流すと、どの 1 枚も次の 1 枚と同時に
 * 書き出され、1 秒遅れた (`-f data` で出させると届いてすぐ出る)。字幕の間が空く番組では、そのぶん遅れる。
 * 映像を変換せずに送る経路 (テレビのアプリは 0.25 秒しか溜めない) では、映像より後に届いて遅れて出る。
 *
 * ffmpeg の CLI には、パケットごとに塊を閉じさせる指定が無い。そこで、字幕の PES が終わったところ (PES_packet_length で数える) に、
 * 同じ PID・同じ PTS で中身の無い字幕の PES (`FLUSH_DATA`) を 1 つ足し、ffmpeg に次のパケットを渡す。
 * 足した 1 枚は次の字幕まで ffmpeg の中に残るが、読み捨てるので、デコードの結果は変わらない。
 *
 * - 足すのは PMT で字幕と分かる PID (`captionPids`) だけ。字幕の PMT を読むまでは何もしない
 * - 足すパケットは適応フィールドの不連続の印を立て、連続性カウンタをその PID の直前のものと同じにする。
 *   ffmpeg の TS のデマルチプレクサは、印のあるパケットでは連続性カウンタを数え直し (ISO/IEC 13818-1 の discontinuity_indicator。
 *   libavformat/mpegts.c の `handle_packet`。ffmpeg 9.1 で確かめた)、次の元のパケットを続きとして読む。元のパケットは書き換えない
 * - PTS の無い PES と、長さが 0 (長さを書いていない) の PES には足さない
 * - 塊は TS のパケットの切れ目で割れていなくてよい。届いたバイトはその場で返し、足すのはパケットが終わったところ
 * - 足すものが無い塊は、渡されたものをそのまま返す (新しく作らない)
 */
export class CaptionFlush {
  private readonly pmt: PmtWatch<number[]>;
  /** 読みかけのパケット (前の塊の末尾)。`filled` バイトまで入っている */
  private readonly partial = new Uint8Array(PACKET_SIZE);
  private filled = 0;
  /** 字幕の PID ごとの、読みかけの PES (残りのバイト数と PTS) */
  private readonly open = new Map<number, { rest: number; pts: number }>();
  /** 局が分からず、何も足さない */
  private readonly off: boolean;

  /**
   * @param program 放送が名乗っている番号。その局の PMT から字幕の PID を読む。0 以下 (局が分からない) なら何も足さない
   */
  constructor(program: number) {
    this.pmt = new PmtWatch(program, captionPids);
    this.off = program <= 0;
  }

  /**
   * 読みかけの PES を忘れる (字幕を写す ffmpeg を起こし直したとき)。パケットの切れ目 (読みかけのパケット) は覚えたままにする。
   * 途中から読む塊はパケットの切れ目から始まるとは限らないので、作り直すと同期バイトを探し直すことになる
   */
  reset(): void {
    this.open.clear();
  }

  feed(chunk: Uint8Array): Uint8Array {
    if (this.off) return chunk;
    /** 足すパケットと、塊の中で足す位置 (その位置のバイトの前) */
    const inserts: [number, Uint8Array][] = [];
    let at = 0;
    while (at < chunk.length) {
      if (this.filled === 0) {
        // パケットの先頭から読む。同期バイトでなければ 1 バイトずつ進める (ffmpeg の TS のデマルチプレクサも同期バイトを再探索する)
        if (chunk[at] !== SYNC_BYTE) {
          at++;
          continue;
        }
        if (chunk.length - at >= PACKET_SIZE) {
          const added = this.packet(chunk.subarray(at, at + PACKET_SIZE));
          at += PACKET_SIZE;
          if (added !== null) inserts.push([at, added]);
          continue;
        }
      }
      const take = Math.min(PACKET_SIZE - this.filled, chunk.length - at);
      this.partial.set(chunk.subarray(at, at + take), this.filled);
      this.filled += take;
      at += take;
      if (this.filled < PACKET_SIZE) break;
      this.filled = 0;
      const added = this.packet(this.partial);
      if (added !== null) inserts.push([at, added]);
    }
    if (inserts.length === 0) return chunk;
    const parts: Uint8Array[] = [];
    let from = 0;
    for (const [to, added] of inserts) {
      parts.push(chunk.subarray(from, to), added);
      from = to;
    }
    parts.push(chunk.subarray(from));
    return concatBytes(parts);
  }

  /** パケットを 1 つ読む。字幕の PES がここで終わったら、足すパケットを返す */
  private packet(packet: Uint8Array): Uint8Array | null {
    this.pmt.feedPacket(packet);
    const pid = ((packet[1]! & 0x1f) << 8) | packet[2]!;
    const pids = this.pmt.value;
    if (pids === null || !pids.includes(pid)) return null;
    const control = (packet[3]! >> 4) & 0x03;
    // 中身の無いパケット (適応フィールドだけ) は PES を進めない
    if ((control & 0x01) === 0) return null;
    const start = control & 0x02 ? 5 + packet[4]! : 4;
    if (start >= PACKET_SIZE) return null;
    const payload = packet.subarray(start);
    if ((packet[1]! & 0x40) !== 0) {
      this.open.delete(pid);
      const begun = pesStart(payload);
      if (begun === null) return null;
      this.open.set(pid, {
        rest: begun.length - payload.length,
        pts: begun.pts,
      });
    } else {
      const reading = this.open.get(pid);
      if (reading === undefined) return null;
      reading.rest -= payload.length;
    }
    const reading = this.open.get(pid)!;
    if (reading.rest > 0) return null;
    this.open.delete(pid);
    return flushPacket(pid, packet[3]! & 0x0f, reading.pts);
  }
}

/** TS のパケットの大きさと同期バイト */
const PACKET_SIZE = 188;
const SYNC_BYTE = 0x47;

/** PMT にある字幕の ES の PID (`captionStreams` と同じ数え方) */
function captionPids(section: Uint8Array): number[] {
  const pids: number[] = [];
  for (const [type, pid, info] of pmtStreams(section)) {
    if (type !== STREAM_PRIVATE_DATA) continue;
    const tag = componentTagOf(info);
    if (tag !== null && isCaptionTag(tag)) pids.push(pid);
  }
  return pids;
}

/**
 * PES の先頭を読む。字幕の PES (private_stream_1) で、長さと PTS が書いてあれば、PES ぜんたいの長さ (先頭の 6 バイトを含む) と PTS。
 * そうでなければ null (足さない)
 */
function pesStart(payload: Uint8Array): { length: number; pts: number } | null {
  if (payload.length < 14) return null;
  if (payload[0] !== 0 || payload[1] !== 0 || payload[2] !== 1) return null;
  if (payload[3] !== PRIVATE_STREAM_1) return null;
  const length = (payload[4]! << 8) | payload[5]!;
  if (length === 0) return null;
  if ((payload[7]! & 0x80) === 0) return null;
  const p = payload.subarray(9, 14);
  const pts =
    ((p[0]! >> 1) & 0x07) * 2 ** 30 +
    ((p[1]! << 7) | (p[2]! >> 1)) * 2 ** 15 +
    ((p[3]! << 7) | (p[4]! >> 1));
  return { length: length + 6, pts };
}

/**
 * 字幕を押し出すために足すパケット。PES (`FLUSH_DATA`) を 1 つ、適応フィールドで詰めて 188 バイトにする。
 * 不連続の印を立て、連続性カウンタは直前のパケットと同じ `counter` にする (`CaptionFlush` の説明)
 */
function flushPacket(pid: number, counter: number, pts: number): Uint8Array {
  const header = [
    0x80,
    0x80,
    5,
    0x21 | ((Math.floor(pts / 2 ** 30) & 0x07) << 1),
    Math.floor(pts / 2 ** 22) & 0xff,
    ((Math.floor(pts / 2 ** 15) & 0x7f) << 1) | 1,
    Math.floor(pts / 2 ** 7) & 0xff,
    ((pts & 0x7f) << 1) | 1,
  ];
  const length = header.length + FLUSH_DATA.length;
  const pes = [
    0x00,
    0x00,
    0x01,
    PRIVATE_STREAM_1,
    length >> 8,
    length & 0xff,
    ...header,
    ...FLUSH_DATA,
  ];
  const packet = new Uint8Array(PACKET_SIZE).fill(0xff);
  packet[0] = SYNC_BYTE;
  packet[1] = 0x40 | ((pid >> 8) & 0x1f);
  packet[2] = pid & 0xff;
  packet[3] = 0x30 | counter;
  // 適応フィールドの長さ (この 1 バイトを除く)。フラグは不連続の印だけ、残りは 0xFF で詰める
  packet[4] = PACKET_SIZE - 5 - pes.length;
  packet[5] = 0x80;
  packet.set(pes, PACKET_SIZE - pes.length);
  return packet;
}

/**
 * 字幕がその放送に無いときに ffmpeg が出力する行。
 *
 * 字幕を持たない局はある (ショッピングやサブチャンネル)。そこに
 * `0:p:X:s:0` を要求すると、ffmpeg は**組み立ての時点で終了する**。つまり
 * **映像も出ない**。そうと分かったら字幕なしで起動し直す (`Session.runEncode`)。
 *
 * ffmpeg は `Stream map '' matches no streams.` と出力し、そのあとに `Failed to set value '0:p:X:s:0' for option 'map': Invalid argument`
 * が続く。前の行は `worthLogging` の言葉を含まないので、ライブはこれに当たる行も別に記録に残す (`live.ts` の `Session.watch`)。
 * 字幕を持つ局でも、ffmpeg が入力を探る間に PMT を読めないと同じ行で終了する (`PsiHead`)
 *
 * 起動する前に PMT を読んで、字幕が無ければ初めから要求しない (`peekPmt`・`PsiHead`)。これは PMT を読めなかった
 * ときと、ffmpeg と見立てが食い違ったときの備え
 */
export const NO_SUBTITLE = /matches no streams/;

/** 字幕の ES の stream_type (PES の private_data) */
const STREAM_PRIVATE_DATA = 0x06;

/**
 * 字幕の部品タグ (component_tag)。ffmpeg が字幕として扱うのと同じ範囲 (libavformat/mpegts.c)。
 * 0x30〜0x37 がふつうの字幕、0x87 がワンセグの字幕。0x38〜0x3F の文字スーパーは ffmpeg が字幕と
 * みなさないので数えない
 */
const isCaptionTag = (tag: number) =>
  (tag >= 0x30 && tag <= 0x37) || tag === 0x87;

/**
 * **PMT に字幕の ES が何本あるか。** ffmpeg が `0:p:<局>:s:<n>` で数えるものと揃える。
 *
 * ffmpeg はデータ符号化方式記述子 (0xFD) の data_component_id も見るが、ここでは見ない。
 * 多く数えても困るのは ffmpeg が終了するときだけで、そこは `NO_SUBTITLE` で字幕なしに戻せる。
 * 少なく数えると字幕を出せる放送で出さなくなる
 */
export function captionStreams(section: Uint8Array): number {
  let count = 0;
  for (const [type, , info] of pmtStreams(section)) {
    if (type !== STREAM_PRIVATE_DATA) continue;
    const tag = componentTagOf(info);
    if (tag !== null && isCaptionTag(tag)) count++;
  }
  return count;
}

/**
 * 映像の stream_type と、そのコーデック。ffmpeg と同じく、PMT に並んだ最初の映像を局の映像とみなす。
 * ケーブルの 4K の局には、TS に HEVC (0x24) を入れて送る局がある (docs/stream.md「TS で送る 4K の局」)
 */
const VIDEO_STREAMS: ReadonlyMap<number, ServiceVideo> = new Map([
  [0x02, "mpeg2"],
  [0x1b, "h264"],
  [0x24, "hevc"],
]);

/** **PMT から局の映像のコーデックを読む** (`VIDEO_STREAMS`)。映像が無ければ null */
export function pmtVideo(section: Uint8Array): ServiceVideo | null {
  for (const [type] of pmtStreams(section)) {
    const video = VIDEO_STREAMS.get(type);
    if (video !== undefined) return video;
  }
  return null;
}

/** 音声の stream_type (MPEG-1・MPEG-2 の音声、ADTS と LATM の AAC)。放送の音声は ADTS の AAC (0x0F) */
const AUDIO_STREAMS: ReadonlySet<number> = new Set([0x03, 0x04, 0x0f, 0x11]);

/** **PMT に音声があるか** (`AUDIO_STREAMS`)。データ放送だけの局は映像も音声も無い */
function pmtAudio(section: Uint8Array): boolean {
  for (const [type] of pmtStreams(section))
    if (AUDIO_STREAMS.has(type)) return true;
  return false;
}

/**
 * TS を少しずつ渡して、その局の PMT から字幕の本数 (`captionStreams`)・映像のコーデック (`pmtVideo`)・音声があるか (`pmtAudio`) を読む
 */
export class PmtPeek {
  private readonly packets = new PacketStream();
  private readonly pmt: PmtWatch<{
    count: number;
    video: ServiceVideo | null;
    audio: boolean;
  }>;
  /** 読んだ PMT にある映像のコーデック。まだ読んでいないか、映像が無ければ null */
  video: ServiceVideo | null = null;
  /** 読んだ PMT に音声があるか。まだ読んでいなければ null */
  audio: boolean | null = null;

  /** @param program 放送が名乗っている番号 */
  constructor(program: number) {
    this.pmt = new PmtWatch(program, (section) => ({
      count: captionStreams(section),
      video: pmtVideo(section),
      audio: pmtAudio(section),
    }));
  }

  /** 塊を 1 つ。**PMT を読めたら字幕の本数**、まだなら null。映像のコーデックは `video`、音声があるかは `audio` に入れる */
  feed(chunk: Uint8Array): number | null {
    for (const packet of this.packets.feed(chunk)) {
      if (!this.pmt.feedPacket(packet)) continue;
      const read = this.pmt.value;
      if (read === null) continue;
      this.video = read.video;
      this.audio = read.audio;
      return read.count;
    }
    return null;
  }
}

/** セクション 1 本を TS パケットに詰める。最初のパケットに pointer_field (0) を付け、余りは 0xFF で詰める */
function sectionPackets(pid: number, section: Uint8Array): Uint8Array {
  const payload = concatBytes([Uint8Array.of(0), section]);
  const room = PACKET_SIZE - 4;
  const count = Math.ceil(payload.length / room);
  const out = new Uint8Array(count * PACKET_SIZE).fill(0xff);
  for (let i = 0; i < count; i++) {
    const at = i * PACKET_SIZE;
    out[at] = SYNC_BYTE;
    out[at + 1] = (i === 0 ? 0x40 : 0) | ((pid >> 8) & 0x1f);
    out[at + 2] = pid & 0xff;
    out[at + 3] = 0x10 | (i & 0x0f);
    out.set(payload.subarray(i * room, (i + 1) * room), at + 4);
  }
  return out;
}

/**
 * **1 局に絞った TS から、いまの PAT と PMT を持っておく。** 放送のままの経路で、字幕を写す ffmpeg の入力の先頭に置く
 * (`live.ts` の `Session.runRaw`)。
 *
 * ffmpeg は入力を探る間 (`-probesize` の 100 KB) に PAT と PMT を読めないと、局の字幕を指定できずに終了する
 * (`Failed to set value '0:p:X:s:0' for option 'map'`)。字幕を持つ局でも同じ。ffmpeg 9.0 に合成の TS を渡して、
 * PAT から 60 KB 後の PMT は読め、150 KB 後の PMT は読めずに終了した。放送の PMT は 100 ms ごと (1 局で 200 KB 以上) なので、
 * ストリームの途中から渡すと読めないことがある。字幕の ffmpeg は番組が替わるとストリームの途中で起動し直し、書き込みが捌けない間に来た塊を
 * 渡さない (`RawCaptions`) ので、PMT の載った塊を渡さないこともある (#3619 の間欠的な失敗はこのどちらかと推定。実機では確かめていない)。
 * 先頭に置けば、どこから渡しても最初に読める。
 *
 * 置く PAT と PMT の連続性カウンタは 0 から数えるので、あとに続く元のパケットとは揃わない。ffmpeg 9.0 に、先頭に置いたあと
 * 元のカウンタの PAT・PMT が続く合成の TS を渡して、警告も出さずに字幕を写せた
 */
export class PsiHead {
  private readonly pat = new SectionAssembler(PID_PAT);
  private readonly pmt: PmtTracker;
  private patSection: Uint8Array | null = null;
  private pmtSection: Uint8Array | null = null;

  /** @param program 放送が名乗っている番号 */
  constructor(program: number) {
    this.pmt = new PmtTracker(program);
  }

  /** 1 局に絞った TS のパケットを 1 つ */
  feedPacket(packet: Uint8Array): void {
    const pid = packetPid(packet);
    if (pid === PID_PAT)
      for (const section of this.pat.feed(packet))
        if (section[0] === TABLE_PAT) this.patSection = section;
    for (const section of this.pmt.feed(packet, pid))
      if (section[0] === TABLE_PMT) this.pmtSection = section;
  }

  /** 最後に読んだ PMT にある字幕の本数 (`captionStreams`)。PAT と PMT を読むまでは null */
  get captions(): number | null {
    return this.patSection === null || this.pmtSection === null
      ? null
      : captionStreams(this.pmtSection);
  }

  /** PAT と PMT を詰めた TS パケット。両方を読むまでは null */
  get head(): Uint8Array | null {
    if (
      this.patSection === null ||
      this.pmtSection === null ||
      this.pmt.pid === null
    )
      return null;
    return concatBytes([
      sectionPackets(PID_PAT, this.patSection),
      sectionPackets(this.pmt.pid, this.pmtSection),
    ]);
  }

  /**
   * **字幕を写す ffmpeg を起動するか** (`Session.runRaw`)。PAT と PMT を読むまでは null (まだ決めない)。
   * 最後に読んだ PMT に `track` 本目の字幕があれば、入力の先頭に置く PAT と PMT (`head`)。無ければ false (起動しない)
   * @param track その局の中で何本目の字幕か
   */
  captionStart(track: number): Uint8Array | false | null {
    const count = this.captions;
    const head = this.head;
    if (count === null || head === null) return null;
    return count > track ? head : false;
  }
}

/**
 * PMT を待つ長さ (ms)。本物の電波は PMT を 100 ms ごとに流すので、届き始めればすぐ読める。
 *
 * **待っても映像は遅れない。** ffmpeg へ渡すものは局に絞っていて、絞る側 (`ServiceFilter`) は
 * PMT を読むまで 1 バイトも出さない。ここで区切るのは、その局の PMT が来ない放送で待ち続けないため
 */
export const PMT_WAIT = 3_000;

/**
 * **ffmpeg を起動する前に、字幕があるかと映像のコーデック・音声があるかを TS の先頭から読む。**
 *
 * 字幕を持たない放送に字幕の出力を要求すると ffmpeg は入力を探り終えてから終了し、起動し直すぶん
 * 映像が 1.5 秒ほど遅れる (`NO_SUBTITLE`)。PMT には ES が全部並んでいるので、起動する前に分かる。
 * ffmpeg の `-map …?` (無ければ飛ばす) では足りない。字幕の出力に何も無いと、それで終了する
 *
 * 映像のコーデックは、TS に HEVC を入れて送る 4K の局を、MPEG-2 の局と分けてエンコードするのに使う (`live.encodeArgs` の `video`)。
 *
 * **読んだ塊は捨てない。** 返すストリームの先頭から同じものが出てくる
 *
 * @param program 放送が名乗っている番号
 * @param wait これだけ待って PMT を読めなければ、字幕の本数・映像のコーデック・音声があるかは null (分からない)
 * @param onChunk 塊が届くたびに呼ぶ (開くまでの内訳の「最初のバイト」)
 */
export async function peekPmt(
  stream: AsyncGenerator<Uint8Array>,
  program: number,
  wait: number,
  onChunk?: () => void,
): Promise<{
  stream: AsyncGenerator<Uint8Array>;
  count: number | null;
  video: ServiceVideo | null;
  /** PMT に音声があるか。読めなければ null */
  audio: boolean | null;
}> {
  const counter = new PmtPeek(program);
  const head: Uint8Array[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), wait);
  });
  /** 読みかけ。待ちきれずに抜けたら、返すストリームがこれを最初に受け取る */
  let pending: Promise<IteratorResult<Uint8Array>> | null = null;
  let count: number | null = null;
  try {
    for (;;) {
      pending = stream.next();
      // 失敗はここでは受けない。返すストリームを読んだ側に同じ失敗が届く (`replay`)
      const next = await Promise.race([pending, late]).catch(
        () => "late" as const,
      );
      if (next === "late") break;
      pending = null;
      if (next.done === true) {
        pending = Promise.resolve(next);
        break;
      }
      onChunk?.();
      head.push(next.value);
      count = counter.feed(next.value);
      if (count !== null) break;
    }
  } finally {
    clearTimeout(timer);
  }
  return {
    stream: replay(head, pending, stream),
    count,
    video: counter.video,
    audio: counter.audio,
  };
}

/** 読んでおいた塊、読みかけの 1 つ、残り、の順に出す */
async function* replay(
  head: Uint8Array[],
  pending: Promise<IteratorResult<Uint8Array>> | null,
  rest: AsyncGenerator<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  try {
    yield* head;
    if (pending !== null) {
      const first = await pending;
      if (first.done === true) return;
      yield first.value;
    }
    for (;;) {
      const next = await rest.next();
      if (next.done === true) return;
      yield next.value;
    }
  } finally {
    await rest.return(undefined);
  }
}

/** ffmpeg が入力の見出しに書く行 */
const PROGRAM = /^\s*Program (\d+)/;
const STREAM = /^\s*Stream #0:(\d+)\[0x[0-9a-f]+\](?:\((\w+)\))?: (\w+):/;

/**
 * ffmpeg の入力の見出しから、その局の字幕ストリームを読み取る。
 *
 * **字幕が 1 枚も来ていなくても、あることは分かる** (字幕の間隔が空く番組でも切り替えを出せる)。
 *
 * ついでに**何本あるか**も分かる。言語が複数ある放送はここで 2 本になる。
 */
export class TrackList {
  private inProgram = false;
  private readonly found: CaptionTrack[] = [];

  /** @param program 放送が名乗っている番号。0 以下なら最初に見つけた 1 本 */
  constructor(private readonly program: number) {}

  /** 1 行渡す。**中身が増えたら true** */
  feed(line: string): boolean {
    const program = line.match(PROGRAM);
    if (program !== null) {
      this.inProgram = Number(program[1]) === this.program;
      return false;
    }
    const stream = line.match(STREAM);
    if (stream === null || stream[3] !== "Subtitle") return false;
    // 局を名指ししないときは、最初に見つけた 1 本だけ
    if (this.program > 0 ? !this.inProgram : this.found.length > 0)
      return false;

    const lang = stream[2] ?? null;
    const index = this.found.length;
    this.found.push({ index, lang, label: label(index, lang) });
    return true;
  }

  /**
   * ffmpeg を通さずに分かった字幕を 1 本足す (4K の局の TTML。`live-mmt.ts` の `hasCaptions`)。
   * もう 1 本あれば足さない。**足したら true**
   */
  add(lang: string | null): boolean {
    if (this.found.length > 0) return false;
    this.found.push({ index: 0, lang, label: label(0, lang) });
    return true;
  }

  get tracks(): CaptionTrack[] {
    return this.found;
  }
}

function label(index: number, lang: string | null): string {
  const head = index === 0 ? "字幕" : `字幕 ${index + 1}`;
  if (lang === null) return head;
  return `${head} (${LANGUAGE[lang] ?? lang})`;
}

/** 文字の配置の 1 枚と、出す時刻 (ミリ秒。コンテナのコマの時刻そのまま) と、第何言語か */
export interface CaptionShown {
  at: number;
  page: CaptionPage;
  /** 第何言語か (1〜8)。たいていは 1 */
  language: number;
}

/**
 * 写してきた字幕 (`S_ARIBSUB` のコマ) をデコードして、文字の配置にする。**字幕のストリーム 1 本に 1 つ。**
 * 書式や位置は字幕文を跨いで続くので、ffmpeg を起動し直したら作り直す。
 *
 * **載っている言語は全部読む。** 字幕のストリーム 1 本に最大 8 言語が入っていて (データグループの番号)、
 * 言語ごとに書式も位置も別に続くので、言語ごとにデコーダを 1 つずつ持つ。第 2 言語から後ろは
 * 字幕管理データに出てきてから作り、最後の字幕管理データを先に渡す (書式と外字を揃える)。
 * どの言語を誰に出すかは使う側 (ライブは視聴者ごとに `Viewer.language`) が決める
 */
export class CaptionText {
  private readonly decoders = new Map<number, B24CaptionDecoder>([
    [1, new B24CaptionDecoder(1)],
  ]);
  /** 最後に来た字幕管理データ。あとから作るデコーダに先に渡す */
  private management: Uint8Array | null = null;
  /** 読めなかったとログに出力したか。**1 回だけ出力する** (壊れた放送は続けて壊れていることが多い) */
  private told = false;
  /** 載っている言語。変わったら `languagesChanged` が立つ */
  languages: CaptionLanguage[] = [];
  /** 前の `feed` で言語の顔ぶれが変わったか */
  languagesChanged = false;

  /**
   * 出すもの (言語ごとに 0 か 1 枚)。字幕管理データ・送り直し・待ちだけのコマは何も出さない。
   * 字幕を押し出すために足したコマ (`CaptionFlush`) は読み捨てる。
   * **読めないコマは捨てて続ける。** 例外を送出すると、受けている側 (ライブの字幕 API) ごと止まる
   */
  feed(frame: MkvFrame): CaptionShown[] {
    const out: CaptionShown[] = [];
    this.languagesChanged = false;
    if (isFlush(frame.data)) return out;
    if (isManagement(frame.data)) this.management = frame.data;
    for (const [language, decoder] of this.decoders) {
      const page = this.decode(decoder, frame.data);
      if (page !== null) out.push({ at: frame.at, page, language });
    }
    // 言語の顔ぶれは字幕管理データでしか変わらない
    const listed = this.decoders.get(1)?.languages ?? [];
    if (
      isManagement(frame.data) &&
      listed.map((l) => `${l.index}:${l.code}`).join() !==
        this.languages.map((l) => `${l.index}:${l.code}`).join()
    ) {
      this.languages = listed;
      this.languagesChanged = true;
      for (const { index } of listed) {
        if (this.decoders.has(index)) continue;
        const decoder = new B24CaptionDecoder(index);
        if (this.management !== null) this.decode(decoder, this.management);
        this.decoders.set(index, decoder);
      }
    }
    return out;
  }

  private decode(
    decoder: B24CaptionDecoder,
    data: Uint8Array,
  ): CaptionPage | null {
    try {
      return decoder.decode(data);
    } catch (error) {
      if (!this.told)
        console.warn(
          `[captions] 字幕を 1 コマ読めませんでした: ${String(error)}`,
        );
      this.told = true;
      return null;
    }
  }
}

/**
 * 送る形式にする。**中身は JSON** (`CaptionPage`)、先頭の時刻は映像と同じ物差し (90 kHz。stream.md#websocket-プロトコル)。
 * 前の 1 枚を丸ごと置き換えるので、消すのも同じ種別 (`runs` が空) で送る
 */
export function textFrame(shown: Pick<CaptionShown, "at" | "page">): {
  kind: number;
  pts: bigint;
  data: Uint8Array;
} {
  return {
    kind: CHANNEL.captionText,
    pts: BigInt(Math.max(0, Math.round((shown.at * CLOCK) / 1000))),
    data: new TextEncoder().encode(JSON.stringify(shown.page)),
  };
}

/**
 * **アプリ向けの字幕 API** (`GET /api/services/<id>/captions`・`GET /api/recordings/<id>/captions`。
 * docs/api.md) の 1 フレーム。WebSocket の 1 フレーム (stream.md#websocket-プロトコル) の先頭に、後ろの長さを足しただけ。
 *
 *     [4:後ろの長さ (BE)][1:種別][8:時刻 (90kHz, BE)][中身...]
 *
 * **WebSocket と同じバイトにしたのは、受け側の読み方を 1 つにするため。** 字幕 (`0x22`) も
 * 通知 (`0x40`) も JSON のまま。
 *
 * **長さを付けるのは、HTTP には区切りが無いから。** WebSocket はフレームの区切りを運んでくれるが、
 * チャンク転送のチャンクの区切りは受け側 (HttpURLConnection など) から見えない。
 * Server-Sent Events より、行に割って読む手間が要らないぶん軽い
 */
export function appFrame(
  kind: number,
  pts: bigint,
  payload: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(4 + 1 + 8 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, 1 + 8 + payload.length);
  view.setUint8(4, kind);
  view.setBigUint64(5, pts);
  out.set(payload, 13);
  return out;
}

/** 読まれないまま溜まってよい量 (バイト)。超えたら閉じる (受け側はリクエストし直す) */
export const CAPTION_FEED_BACKLOG = 8 * 1024 * 1024;

/**
 * データ放送の API (`dataFeed`) で、読まれないまま溜まってよい量 (バイト)。**字幕より大きく採る。**
 *
 * 繋いだときに、覚えているモジュール (`ts/carousel.ts` の `KEEP_MODULES`。256 個まで) をまとめて配り直す。
 * 配り直すのは応答を返す前 (受け側が読み始める前) なので、全部が一度に溜まる。実機のテレビ朝日では 1 個が約 90 KB で、
 * 256 個を base64 にすると約 31 MB になる。その倍を採り、繋いだそばから閉じないようにする。
 * 映像と違って捨てない (落とすと、そのモジュールが次に回ってくるまで画面が欠ける) ので、超えたら閉じてリクエストし直させる
 */
export const DATA_FEED_BACKLOG = 64 * 1024 * 1024;

/**
 * 読まれないまま溜まったら、作る側を**待たせる**量 (バイト)。録画の字幕は録画を読む速さで
 * 作れるので、受け側が先読みを止めたら (アプリは持つ枚数に上限がある) 録画を読むのも止める
 * (`CaptionOut.backedUp`)。閉じる量より必ず小さくする
 */
export const CAPTION_FEED_HOLD = 1024 * 1024;

/**
 * 何も届かなくても送る間 (ms)。**字幕の無い時間は数分続く**ので、何も送らないと前段
 * (nginx の既定は 60 秒) や受け側の読みの時間切れに切られる
 */
const CAPTION_PING_MS = 20_000;

const PING = new TextEncoder().encode(JSON.stringify({ type: "ping" }));

/** アプリ向けの字幕 API・データ放送の API に流し込む側 (`captionFeed`・`dataFeed`) */
export interface CaptionOut {
  /** WebSocket と同じ形式で 1 フレーム渡す。**API ごとに決めた種別と通知だけ通す** (`FeedRule`) */
  send(kind: number, pts: bigint, payload: Uint8Array): void;
  /** 終わり (録画を読み切った・セッションが終わった) */
  close(): void;
  /** 読まれずに溜まっているか (`CAPTION_FEED_HOLD`)。作る側が待てるなら待つ */
  backedUp(): boolean;
}

/** アプリ向けの API が通すもの (`appFeed`)。`error` / `ended` の通知は、どの API でも閉じる合図として受ける */
interface FeedRule {
  /** 通す種別 (`CHANNEL`)。通知 (`control`) は `notices` で決める */
  kinds: readonly number[];
  /** 通す通知の `type` */
  notices: readonly string[];
  /** 読まれないまま溜まってよい量 (バイト) */
  backlog: number;
}

/**
 * 字幕の API が通すもの。字幕 (文字の配置 `0x22`)、選べる字幕の通知 (`captions`)、時計の通知 (`clock`。ライブだけが送る)、
 * データ放送の入口の自動起動の指定 (`autoStart`。ライブだけが送る)。データ放送を自動で受信する端末は、`autoStart` を見て
 * データ放送の API を開くかを決める
 */
const CAPTION_RULE: FeedRule = {
  kinds: [CHANNEL.captionText],
  notices: ["captions", "clock", "autoStart"],
  backlog: CAPTION_FEED_BACKLOG,
};

/**
 * データ放送の API が通すもの。データ放送 (`0x30`。`ResponseMessage` の JSON) と、描く側が使う通知の
 * カードの番号 (`card`。`getIRDID` に渡す) と Hybridcast (`hybridcast`)
 */
const DATA_RULE: FeedRule = {
  kinds: [CHANNEL.data],
  notices: ["card", "hybridcast"],
  backlog: DATA_FEED_BACKLOG,
};

/**
 * アプリ向けの字幕 API を作る。中身を作る側 (`open`) は、閉じるときの後始末を返す。
 *
 * 通すのは `CAPTION_RULE` のものだけ。`error` / `ended` の通知が来たら閉じる。ほかの通知・データ放送・映像は捨てる
 * (映像は同じ URL の隣のエンドポイント (ライブの `live`、追っかけの `chase`) で受け取っている)
 */
export function captionFeed(
  open: (out: CaptionOut) => () => void,
): ReadableStream<Uint8Array> {
  return appFeed(open, CAPTION_RULE);
}

/**
 * アプリ向けのデータ放送の API (`GET /api/services/<id>/data`。`live.ts` の `liveData`) を作る。
 * 通すのは `DATA_RULE` のものだけで、ほかは `captionFeed` と同じ
 */
export function dataFeed(
  open: (out: CaptionOut) => () => void,
): ReadableStream<Uint8Array> {
  return appFeed(open, DATA_RULE);
}

function appFeed(
  open: (out: CaptionOut) => () => void,
  rule: FeedRule,
): ReadableStream<Uint8Array> {
  let closed = false;
  let detach: (() => void) | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  const finish = () => {
    closed = true;
    clearInterval(timer);
    const leave = detach;
    detach = null;
    leave?.();
  };
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        // 読まない相手に積み続けない。閉じれば受け側はリクエストし直す
        const push = (kind: number, pts: bigint, payload: Uint8Array) => {
          if ((controller.desiredSize ?? 0) < -rule.backlog) return out.close();
          controller.enqueue(appFrame(kind, pts, payload));
        };
        const out: CaptionOut = {
          send(kind, pts, payload) {
            if (closed) return;
            if (kind === CHANNEL.control) {
              const notice = JSON.parse(
                new TextDecoder().decode(payload),
              ) as Notice;
              if (notice.type === "error" || notice.type === "ended")
                return out.close();
              if (!rule.notices.includes(notice.type)) return;
            } else if (!rule.kinds.includes(kind)) {
              return;
            }
            push(kind, pts, payload);
          },
          close() {
            if (closed) return;
            finish();
            controller.close();
          },
          backedUp: () => (controller.desiredSize ?? 0) < -CAPTION_FEED_HOLD,
        };
        timer = setInterval(() => {
          if (!closed) push(CHANNEL.control, 0n, PING);
        }, CAPTION_PING_MS);
        let leave: () => void;
        try {
          leave = open(out);
        } catch (error) {
          // 起こせなかった (ffmpeg が無いなど)。間を埋める送信を止めてから伝える
          finish();
          throw error;
        }
        // 作っている最中に閉じた (セッションがもう終わっていた) ら、すぐ後始末する
        if (closed) leave();
        else detach = leave;
      },
      cancel() {
        if (!closed) finish();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: 256 * 1024 }),
  );
}

/**
 * エンコードしたもの (mkv) から取り出した字幕のトラックをデコードする。**入っているのが ARIB の字幕 (`S_ARIBSUB`) の
 * ときだけ。** 前にエンコードした録画は画像 (PGS) が入っていることがあり、それはもう読まない
 * (字幕なしとして扱う。元の TS が残っていれば再エンコードすると ARIB の字幕が入る)
 *
 * @param data ffmpeg に `-map 0:s:0 -c:s copy -f matroska` で取り出させたもの
 * @returns ARIB の字幕でなければ null
 */
export function pagesFromMkv(data: Uint8Array): CaptionPages | null {
  const splitter = new MkvSplitter();
  const frames = splitter.feed(data);
  if (splitter.codecs[0] !== "S_ARIBSUB") return null;
  const text = new CaptionText();
  const byLanguage = new Map<number, CaptionPages["pages"]>([[1, []]]);
  // 録画の途中で言語の顔ぶれが変わることがある (番組の境目)。出てきた言語は全部残す
  const seen = new Map<number, CaptionLanguage>();
  for (const frame of frames) {
    const shownAll = text.feed(frame);
    for (const l of text.languages)
      if (!seen.has(l.index)) seen.set(l.index, l);
    for (const shown of shownAll) {
      const list = byLanguage.get(shown.language) ?? [];
      byLanguage.set(shown.language, list);
      list.push({ at: shown.at / 1000, page: shown.page });
    }
  }
  // 第 1 言語は今までどおり `pages`。第 2 言語から後ろは載っているときだけ `others` に (バージョンは上げない)
  const first = seen.get(1);
  const others: CaptionLanguagePages[] = [...seen.values()]
    .sort((a, b) => a.index - b.index)
    .filter((l) => l.index !== 1)
    .map((l) => ({ ...l, pages: byLanguage.get(l.index) ?? [] }));
  return {
    v: CAPTION_TEXT_VERSION,
    pages: byLanguage.get(1) ?? [],
    ...(first === undefined ? {} : { language: first }),
    ...(others.length === 0 ? {} : { others }),
  };
}

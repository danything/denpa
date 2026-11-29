/**
 * **録画の TS の中で、時刻からバイトの位置を引く** (`/api/recordings/<id>/stream` で元の TS を流す経路)。
 *
 * TS には索引が無い。位置を当てるには中を読むしかないが、先頭から読むと 1 時間の BS で 7 GB になる。
 * そこで**決まった位置の PES の PTS を見て二分探索する** (1 回に読むのは数百 KB、30 回ほどで当たる)。
 * 追っかけの当て方 (`server/chase.ts` の `chasePlan`。バイト比例) より正確で、録り終えた録画なら末尾まで使える。
 *
 * ## 時刻の物差し
 *
 * **先頭 (`head`) は入れ物の始まり。** ffmpeg (ffprobe) が `start_time` と呼ぶもの。映像と音声の
 * 最初の PTS のうち早いほうで、CM の区間 (`recordings.cm_ranges`) もエンコードしたときに先頭で捨てた長さ
 * (`encode_skip`) もこれから数えている (`server/cm.ts` の `probeVideo` の `formatStart`)。
 * 同じものを ffprobe 無しで出す (`tsHead`)。
 *
 * PTS は 33 ビットで 26.5 時間ごとに 0 へ戻る。**先頭から数えた差を一周の中で取る** (`sinceHead`)。録画は
 * 26.5 時間より短いので、一周をまたいでも差は増え続ける。先頭より少し前 (B フレームの並べ替え、
 * 音声と映像の先頭のずれ) は負の小さな数にする
 *
 * DOM もファイルも触らない (読む関数は受け取る) ので、合成した TS で確かめられる (`seek.test.ts`)
 */

import { u16 } from "@danything/arib/bytes";
import { CLOCK, readStamp, WRAP } from "@danything/arib/pes";
import { findSync, PACKET, SYNC } from "@danything/arib/psi";

/** PES の先頭の印 (stream_id)。映像 0xE0〜0xEF、音声 0xC0〜0xDF、字幕などは private_stream_1 (0xBD) */
const isVideo = (id: number) => id >= 0xe0 && id <= 0xef;
const isAudio = (id: number) => id >= 0xc0 && id <= 0xdf;
const PRIVATE_1 = 0xbd;

/** 先頭より前とみなす幅 (秒)。これより手前に見えるものは、一周したのではなく先頭の少し前 */
const BEFORE_HEAD = 600;

/** 見つけた PES の先頭 */
interface PesMark {
  /** stream_id */
  id: number;
  /** 90 kHz。一周の中 */
  pts: number;
  /** その PES が始まる TS パケットの位置 (渡したバイト列の先頭から) */
  at: number;
}

/**
 * PTS の付いた PES の先頭を順に出す。**誤りの印・スクランブルの残るパケットは読まない**。
 * 切れ目が見つからなければ何も出さない
 */
export function* pesMarks(bytes: Uint8Array): Generator<PesMark> {
  const start = findSync(bytes);
  if (start < 0) return;
  for (let at = start; at + PACKET <= bytes.length; at += PACKET) {
    if (bytes[at] !== SYNC) {
      // 切れ目を見失った (途中が欠けている)。探し直す
      const next = findSync(bytes, at + 1);
      if (next < 0) return;
      at = next - PACKET;
      continue;
    }
    const mark = pesMark(bytes, at);
    if (mark !== null) yield mark;
  }
}

/**
 * `at` から始まる TS パケット 1 つが PTS の付いた PES の先頭なら、その印。**誤りの印・スクランブルの残るパケットは読まない**。
 * 切り分け済みのパケットを 1 つずつ見るとき (`ts-head.ts`) にも使う
 */
export function pesMark(bytes: Uint8Array, at = 0): PesMark | null {
  if (at + PACKET > bytes.length || bytes[at] !== SYNC) return null;
  const b1 = bytes[at + 1]!;
  const b3 = bytes[at + 3]!;
  // 先頭 (payload_unit_start) だけ。誤り・スクランブルは読まない
  if (!(b1 & 0x40) || b1 & 0x80 || b3 & 0xc0) return null;
  const control = (b3 >> 4) & 0x03;
  if (!(control & 0x01)) return null;
  const offset = at + 4 + (control & 0x02 ? 1 + bytes[at + 4]! : 0);
  // 先頭の 9 バイト + PTS の 5 バイトがパケットの中に収まっていること
  if (offset + 14 > at + PACKET) return null;
  // PES の先頭 (00 00 01) で、PTS が付いているもの
  if (u16(bytes, offset) !== 0 || bytes[offset + 2] !== 1) return null;
  if (!(bytes[offset + 7]! & 0x80)) return null;
  return { id: bytes[offset + 3]!, pts: readStamp(bytes, offset + 9), at };
}

/** 0〜一周の手前に置き直す (90 kHz) */
export const inWrap = (value: number) => ((value % WRAP) + WRAP) % WRAP;

/** 一周の中の差 `a - b` を、-半周〜+半周に置き直す (90 kHz) */
export function delta(a: number, b: number): number {
  const d = inWrap(a - b);
  return d >= WRAP / 2 ? d - WRAP : d;
}

/** **入れ物の始まり (90 kHz)。** 録画の先頭のバイト列から。読めなければ null。決め方は `HeadPts` */
export function tsHead(bytes: Uint8Array): number | null {
  const head = new HeadPts();
  for (const mark of pesMarks(bytes)) head.add(mark.id, mark.pts);
  return head.value;
}

/**
 * **入れ物の始まりを、PES を見た順に絞る** (`tsHead` と、録りながら測る `ts-head.ts` で同じ決め方にする)。
 *
 * ffmpeg の `start_time` と同じ決め方 (libavformat の `update_stream_timings`)。
 * 映像と音声の最初の PTS のうち早いほう。字幕などの PTS は、それより 1 秒以内に早いときだけ使う
 * (`start_time - start_time_text < AV_TIME_BASE`)。映像は B フレームのぶん後の PES に
 * 早い PTS があるので、見えた中でいちばん早いものを採る
 */
export class HeadPts {
  private ref: number | null = null;
  private av: number | null = null;
  private text: number | null = null;

  /** PTS の付いた PES の先頭を 1 つ (`pesMarks` の `id` と `pts`) */
  add(id: number, pts: number): void {
    this.ref ??= pts;
    const d = delta(pts, this.ref);
    if (isVideo(id) || isAudio(id))
      this.av = this.av === null ? d : Math.min(this.av, d);
    else if (id === PRIVATE_1)
      this.text = this.text === null ? d : Math.min(this.text, d);
  }

  /** 入れ物の始まり (90 kHz。一周の中)。映像か音声の PES をまだ見ていなければ null */
  get value(): number | null {
    const { ref, av, text } = this;
    if (ref === null || av === null) return null;
    const first = text !== null && text < av && av - text < CLOCK ? text : av;
    return inWrap(ref + first);
  }
}

/** 先頭から数えた秒。一周をまたいでも増え続ける (録画は一周より短い)。先頭の少し前は負 */
export function sinceHead(pts: number, head: number): number {
  const d = inWrap(pts - head);
  return (d > WRAP - BEFORE_HEAD * CLOCK ? d - WRAP : d) / CLOCK;
}

/**
 * 映像の PES の、いちばん後ろの PTS。録画の末尾のバイト列から尺を出すのに使う。
 * **映像の PES が 1 つも無ければ音声の PES のもの** (映像の無い局の録画。ラジオ)。どちらも無ければ null
 */
export function lastMediaPts(bytes: Uint8Array): number | null {
  let video: number | null = null;
  let audio: number | null = null;
  for (const mark of pesMarks(bytes)) {
    if (isVideo(mark.id)) video = mark.pts;
    else if (isAudio(mark.id)) audio = mark.pts;
  }
  return video ?? audio;
}

/** ファイルを少しずつ読む関数。`length` より短く返ってよい (末尾) */
export type ReadAt = (offset: number, length: number) => Promise<Uint8Array>;

/** 先頭の PTS を探すのに読む量。映像と音声の最初の PES が必ず入る長さ */
export const HEAD_BYTES = 4 * 1024 * 1024;

/** **録画の先頭を読んで、入れ物の始まり (`tsHead`) を返す。** 読めなければ null */
export async function readHead(read: ReadAt): Promise<number | null> {
  return tsHead(await read(0, HEAD_BYTES));
}

/** 1 回に読む量。放送の 1 秒ぶん (地上波 17 Mbps ≒ 2 MB) より短い間に映像の PES は何度も来る */
const WINDOW = 256 * 1024;
/** PES を探して読み進める上限。これだけ読んで無ければ、その位置には無いことにする */
const SEARCH = 4 * 1024 * 1024;
/** これより狭くなったら二分探索をやめる。数十 ms ぶん */
const NARROW = PACKET * 256;

/**
 * `offset` から先で最初の `clock` (映像か音声) の PES。`at` はファイルの先頭からの位置。無ければ null
 */
async function pesAt(
  read: ReadAt,
  offset: number,
  clock: (id: number) => boolean,
): Promise<PesMark | null> {
  for (let from = offset; from < offset + SEARCH; from += WINDOW - PACKET * 3) {
    const bytes = await read(from, WINDOW);
    for (const mark of pesMarks(bytes)) {
      if (clock(mark.id)) return { ...mark, at: from + mark.at };
    }
    if (bytes.length < WINDOW) return null;
  }
  return null;
}

/**
 * **先頭から `target` 秒のところを読みはじめる位置。** その時刻より前で、いちばん近い映像の PES の先頭。
 *
 * 決まった位置を読み、そこから先で最初に来る映像の PES の PTS で比べる二分探索。映像があれば時刻は映像の
 * PES だけで見る (音声は映像より 0.数秒ずれて多重化されている)。先頭より前を指定されたら先頭から。
 * **先頭に映像の PES が無ければ音声の PES で比べる** (映像の無い局の録画。ラジオ)。どちらも無ければ null
 *
 * @param size ファイルの大きさ (バイト)
 * @param head 入れ物の始まり (`tsHead`)
 */
export async function seekTs(
  read: ReadAt,
  size: number,
  head: number,
  target: number,
): Promise<PesMark | null> {
  let clock = isVideo;
  let first = await pesAt(read, 0, clock);
  if (first === null) {
    clock = isAudio;
    first = await pesAt(read, 0, clock);
  }
  if (first === null) return null;
  if (target <= sinceHead(first.pts, head)) return first;
  let best = first;
  let lo = first.at;
  let hi = size;
  while (hi - lo > NARROW) {
    const mid = lo + Math.floor((hi - lo) / 2 / PACKET) * PACKET;
    const mark = await pesAt(read, mid, clock);
    if (mark === null || mark.at >= hi) {
      hi = mid;
      continue;
    }
    if (sinceHead(mark.pts, head) <= target) {
      best = mark;
      lo = mark.at + PACKET;
    } else {
      hi = mid;
    }
  }
  // 狭めた残りは順に読んで、いちばん近い映像 (映像の無い録画は音声) の PES まで詰める
  const base = best.at;
  for (const mark of pesMarks(await read(base, hi - base + WINDOW))) {
    if (!clock(mark.id)) continue;
    if (sinceHead(mark.pts, head) > target) break;
    best = { ...mark, at: base + mark.at };
  }
  return best;
}

/**
 * **1 局に絞った TS から、映像と音声の PES を取り出す** (denpa のライブを変換せずに送る経路。docs/stream.md#放送そのままmpeg-2を送る)。
 *
 * エンコードする経路では ffmpeg が PES を取り出す。変換せずに送ると TS がそのままブラウザへ来るので、
 * 映像も音声も WASM のデコーダ (denpa の `wasm/decoder.c`) に渡す前に、
 * こちらで PES に戻す。サーバが 1 局に絞ってある (`ServiceFilter`) ので PAT に
 * 載っている局は 1 つだけで、その PMT を読んで映像 1 本と音声 (並んだ順) を取り出す。
 *
 * DOM も WASM も触らないので、ここだけ単体で確かめられる (`pes.test.ts`)。
 */

import { concatBytes, u16 } from "./bytes.js";
import {
  PACKET,
  packetPid,
  PacketStream,
  PID_PAT,
  pmtStreams,
  PmtTracker,
  STREAM_AAC,
} from "./psi.js";

/** PTS・PCR の刻み (90kHz)。denpa の取り決めの時刻もこの刻み (docs/stream.md#websocket-プロトコル) */
export const CLOCK = 90_000;
/** PTS の一周 (33 ビット)。26.5 時間。PCR の基準部とデータ放送の NPT も同じ (`bml.ts`) */
export const WRAP = 2 ** 33;

/**
 * 1 パケットの適応フィールドから PCR の基準部 (90 kHz) を読む。無ければ null。
 * 拡張部 (27 MHz の端数) は使わない。秒に直すと 1/27,000,000 で要らない
 */
export function pcrBase(packet: Uint8Array): number | null {
  if (packet.length < 12 || packet[0] !== 0x47) return null;
  // 適応フィールドを持つか (2 = 適応のみ、3 = 適応 + 中身)
  if ((packet[3]! & 0x20) === 0) return null;
  if (packet[4]! < 7 || (packet[5]! & 0x10) === 0) return null;
  return (
    packet[6]! * 2 ** 25 +
    packet[7]! * 2 ** 17 +
    packet[8]! * 2 ** 9 +
    packet[9]! * 2 +
    (packet[10]! >> 7)
  );
}

/** PMT の stream_type。**放送の映像は MPEG-2、音声は ADTS の AAC** (ARIB STD-B32。AAC は psi.ts の `STREAM_AAC`) */
const STREAM_MPEG2 = 0x02;

export interface Pes {
  pid: number;
  kind: "video" | "audio";
  /** 90kHz。無ければ null */
  pts: number | null;
  /** 90kHz。PTS と同じなら書かれないので、そのときは PTS を入れる */
  dts: number | null;
  /** PES の中身 (ES) */
  data: Uint8Array;
}

/** PMT から分かったこと。**音声は並んだ順** (画面の「何本目の音声」`AudioTrack.stream` と揃う) */
export interface Streams {
  video: number | null;
  audio: number[];
}

/** 5 バイトの PTS / DTS を読む (ISO/IEC 13818-1 2.4.3.7) */
export function readStamp(data: Uint8Array, at: number): number {
  return (
    ((data[at]! >> 1) & 0x07) * 2 ** 30 +
    (data[at + 1]! << 22) +
    ((data[at + 2]! >> 1) << 15) +
    (data[at + 3]! << 7) +
    (data[at + 4]! >> 1)
  );
}

/** PES のヘッダを読んで中身を切り出す。**壊れていれば null** (先頭の 00 00 01 が無いなど) */
export function parsePes(
  data: Uint8Array,
): { pts: number | null; dts: number | null; data: Uint8Array } | null {
  if (data.length < 9 || data[0] !== 0 || data[1] !== 0 || data[2] !== 1)
    return null;
  const flags = data[7]! >> 6;
  const headerLength = data[8]!;
  const start = 9 + headerLength;
  if (start > data.length) return null;
  const length = u16(data, 4);
  // 長さが書いてあればそこまで (後ろに詰め物が付くことがある)。0 は「次の PES の先頭まで」
  const end = length === 0 ? data.length : Math.min(data.length, 6 + length);
  const pts = flags & 0x02 && data.length >= 14 ? readStamp(data, 9) : null;
  const dts = flags === 0x03 && data.length >= 19 ? readStamp(data, 14) : pts;
  return { pts, dts, data: data.subarray(start, end) };
}

/** 長さの分からない PES (映像) のバッファの最初の大きさ。1 コマの多くはこれに収まる */
const PES_START = 64 * 1024;

/**
 * 組み立てかけの PES。**1 つのバッファに続けてコピーする** (パケットごとにコピーして最後に繋ぐと、1 コマで 2 回コピーするうえ、
 * 184 バイトの切れ端を何百も作る)。足りなくなったら倍に広げる
 */
interface Partial {
  buffer: Uint8Array;
  size: number;
  /** 書いてある長さ (先頭の 6 バイトを含む)。0 なら次の PES の先頭まで */
  expected: number;
}

/**
 * TS を渡すと PES を返す。**選局し直したら作り直す** (前の局の切れ端を持ち越さない)。
 *
 * 映像は長さ 0 (次の PES の先頭で終わりが分かる) なので 1 フレームぶん遅れて出るが、受け側が貯めるぶんに収まる。
 * 音声は長さが書いてあるので揃った時点で出す
 */
export class PesDemuxer {
  private readonly packets = new PacketStream();
  /** 絞ってあるので局は 1 つだけのはず。万一複数あっても先頭を採る */
  private readonly pmt = new PmtTracker();
  private readonly partial = new Map<number, Partial>();
  /** いま分かっている ES。**変わったら `feed` の戻り値 (`changed`) で知らせる** */
  streams: Streams = { video: null, audio: [] };
  /** デコードする音声の PID。**選ばれた 1 本だけ**組み立てる (他は捨てる) */
  audioPid: number | null = null;
  /** 何本目の音声を取り出すか (`AudioTrack.stream`)。無ければ先頭の音声にする */
  audioIndex = 0;

  feed(chunk: Uint8Array): { pes: Pes[]; changed: boolean } {
    const out: Pes[] = [];
    let changed = false;
    for (const packet of this.packets.feed(chunk)) {
      // 誤りの印が立っているもの・スクランブルが残っているものは読まない
      if (packet[1]! & 0x80 || packet[3]! & 0xc0) continue;
      const pid = packetPid(packet);
      if (pid === PID_PAT || pid === this.pmt.pid) {
        for (const section of this.pmt.feed(packet, pid))
          changed = this.readPmt(section) || changed;
        continue;
      }
      if (pid === this.streams.video) this.collect(packet, pid, "video", out);
      else if (pid === this.audioPid) this.collect(packet, pid, "audio", out);
    }
    return { pes: out, changed };
  }

  /** 音声を選び直す。**組み立てかけのものは捨てる** (前の音声の続きになる) */
  selectAudio(index: number): void {
    this.audioIndex = index;
    const next = this.streams.audio[index] ?? this.streams.audio[0] ?? null;
    if (next !== this.audioPid && this.audioPid !== null)
      this.partial.delete(this.audioPid);
    this.audioPid = next;
  }

  private readPmt(section: Uint8Array): boolean {
    let video: number | null = null;
    const audio: number[] = [];
    for (const [type, pid] of pmtStreams(section)) {
      if (type === STREAM_MPEG2 && video === null) video = pid;
      else if (type === STREAM_AAC) audio.push(pid);
    }
    const same =
      video === this.streams.video &&
      audio.length === this.streams.audio.length &&
      audio.every((pid, i) => pid === this.streams.audio[i]);
    if (same) return false;
    this.streams = { video, audio };
    this.partial.clear();
    this.selectAudio(this.audioIndex);
    return true;
  }

  private collect(
    packet: Uint8Array,
    pid: number,
    kind: Pes["kind"],
    out: Pes[],
  ): void {
    const control = (packet[3]! >> 4) & 0x03;
    if (control === 0 || control === 2) return;
    let offset = 4;
    if (control === 3) offset += 1 + packet[4]!;
    if (offset >= PACKET) return;
    const payload = packet.subarray(offset);

    if (packet[1]! & 0x40) {
      // 次の PES の先頭が来た。**長さ 0 の PES (映像) はここで終わりが分かる**
      this.finish(pid, kind, out);
      const expected = payload.length >= 6 ? 6 + u16(payload, 4) : 0;
      const known = expected === 6 ? 0 : expected;
      // 長さが書いてあればちょうどの大きさ (音声はほぼこれ)、無ければ映像向けに大きめ
      const buffer = new Uint8Array(
        Math.max(known > 0 ? known : PES_START, payload.length),
      );
      // 溜めるものはコピーする。パケットは届いたチャンクの一部を指し、チャンクのバッファは使い回される (psi.ts の PacketStream)
      buffer.set(payload);
      this.partial.set(pid, { buffer, size: payload.length, expected: known });
    } else {
      const partial = this.partial.get(pid);
      // 先頭を見ていない続きは捨てる (途中から受け取った)
      if (partial === undefined) return;
      const end = partial.size + payload.length;
      if (end > partial.buffer.length) {
        const wider = new Uint8Array(Math.max(end, partial.buffer.length * 2));
        wider.set(partial.buffer.subarray(0, partial.size));
        partial.buffer = wider;
      }
      partial.buffer.set(payload, partial.size);
      partial.size = end;
    }
    const partial = this.partial.get(pid);
    if (
      partial !== undefined &&
      partial.expected > 0 &&
      partial.size >= partial.expected
    ) {
      this.finish(pid, kind, out);
    }
  }

  private finish(pid: number, kind: Pes["kind"], out: Pes[]): void {
    const partial = this.partial.get(pid);
    if (partial === undefined) return;
    this.partial.delete(pid);
    // 余りが大きければ詰めて返す。返したものはキューに積まれたり worker へ送られたりするので、
    // 広げたバッファの余り (最大で倍近く) まで抱えさせない
    const { buffer, size } = partial;
    const parsed = parsePes(
      size * 1.25 < buffer.length
        ? buffer.slice(0, size)
        : buffer.subarray(0, size),
    );
    if (parsed === null || parsed.data.length === 0) return;
    out.push({ pid, kind, ...parsed });
  }
}

/** ADTS のサンプリング周波数の表 (ISO/IEC 14496-3 表 1.18) */
export const ADTS_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025,
  8000, 7350,
];

export interface AdtsFrame {
  /** ヘッダ (7 か 9 バイト) ごと。WASM の AAC デコーダは ADTS のまま受け取る */
  data: Uint8Array;
  /** 90kHz */
  pts: number;
  sampleRate: number;
  channels: number;
  /** このフレームの長さ (90kHz)。AAC は 1 フレーム 1024 サンプル */
  duration: number;
}

/**
 * PES の中身を ADTS のフレームに割る。**フレームは PES をまたぐことがある**ので、余りは持ち越す。
 *
 * 時刻は PES の PTS を**その PES の中で始まる最初のフレーム**に付け、続くフレームには 1 フレームぶんずつ足す。
 * 持ち越した余りから始まるフレームは、前の続きの時刻になる。どの PES もフレームの途中から始まる放送で PES が落ちても、
 * 次の PES で時刻が元に戻る
 */
export class AdtsSplitter {
  private rest = new Uint8Array(0);
  private next: number | null = null;

  feed(data: Uint8Array, pts: number | null): AdtsFrame[] {
    /** PES の時刻をまだ付けていない。`carried` より前から始まるフレームは余りの続きなので付けない */
    let stamp = pts;
    const carried = this.rest.length;
    const buffer =
      this.rest.length === 0 ? data : concatBytes([this.rest, data]);
    const out: AdtsFrame[] = [];
    let at = 0;
    while (at + 7 <= buffer.length) {
      if (buffer[at] !== 0xff || (buffer[at + 1]! & 0xf6) !== 0xf0) {
        at++;
        continue;
      }
      const length =
        ((buffer[at + 3]! & 0x03) << 11) |
        (buffer[at + 4]! << 3) |
        (buffer[at + 5]! >> 5);
      if (length < 7) {
        at++;
        continue;
      }
      if (stamp !== null && at >= carried) {
        this.next = stamp;
        stamp = null;
      }
      if (at + length > buffer.length) break;
      const rate = ADTS_RATES[(buffer[at + 2]! >> 2) & 0x0f] ?? 48000;
      const channels = ((buffer[at + 2]! & 0x01) << 2) | (buffer[at + 3]! >> 6);
      const duration = Math.round((1024 * CLOCK) / rate);
      if (this.next !== null) {
        out.push({
          data: buffer.slice(at, at + length),
          pts: this.next,
          sampleRate: rate,
          // 0 は「中身に書いてある」(PCE)。放送のデュアルモノはここに来るので、2 チャンネルとみなす
          channels: channels === 0 ? 2 : channels,
          duration,
        });
        this.next += duration;
      }
      at += length;
    }
    // 最後のフレームのヘッダが途中で切れていて、その前に始まったフレームが無い
    if (stamp !== null && at >= carried && at < buffer.length)
      this.next = stamp;
    this.rest = buffer.slice(at);
    // 同期が取れないまま溜め込まない
    if (this.rest.length > 8192) this.rest = new Uint8Array(0);
    if (pts !== null && this.rest.length === 0 && out.length === 0)
      this.next = pts;
    return out;
  }

  reset(): void {
    this.rest = new Uint8Array(0);
    this.next = null;
  }
}

/**
 * **33 ビットで一周する時刻を、基準の時刻にいちばん近い周に置き直す。**
 *
 * PTS は 26.5 時間で 0 に戻る。受け側は「いま鳴らしている時刻」を一周をまたいでも
 * 増え続ける数で持つので、届いた時刻 (字幕・時計の通知・次の PES) は**それにいちばん近い周**に
 * 置き直して比べる
 *
 * @param pts 届いた時刻 (90kHz。一周の中)
 * @param near 基準の時刻 (90kHz。一周をまたいでも増え続ける数)
 */
export function unwrap(pts: number, near: number): number {
  return pts + Math.round((near - pts) / WRAP) * WRAP;
}

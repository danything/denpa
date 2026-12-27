/// <reference lib="webworker" />
/**
 * **エンコードしたもの (fMP4) を canvas に描く**、worker の中の半分 (`messages.ts` の `fmp4`)。
 *
 *     fMP4 ─→ ボックスを読む (ts/fmp4.ts) ┬→ 映像: WebCodecs の VideoDecoder → 2D で描く
 *                                   └→ 音声: AAC は ADTS のヘッダを付けて / Opus はそのまま → WASM (worker.ts)
 *
 * **<video> の再生が止まる端末のための経路。** テスラの車載ブラウザは停車中でも <video> を
 * 止めるが、canvas に描くものは止めない。放送のままの MPEG-2 (worker.ts) と同じ考えで、時計は画面が
 * 鳴らしている音 (`playout.ts`)、ここは番が来たコマを出すだけ。
 *
 * MPEG-2 の経路とは次の点が違う。
 *
 * - **デコードするのはブラウザ** (VideoDecoder)。たいてい GPU 経由で、デコードしたフレームは VideoFrame
 *   (GPU の上のフレーム) として出てくる。**描いたらすぐ閉じる**。閉じずに持つと、デコーダの
 *   フレームの置き場が尽きて止まる (`DECODED_MOST` 枚より先にはデコードさせない)
 * - 描くのは 2D (`drawImage`)。インタレ解除はサーバが済ませている
 * - 時刻は MP4 の物差し (0 から数える。一周しない)。字幕・時計の通知も同じ物差しで来る
 * - 間に合っているかは VideoDecoder の詰まりと遅れで見る (`budget.ts` の `timed: false`)
 *
 * サーバは受け取りの詰まった接続には映像の塊を捨てて送る (`server/live.ts` の `hand`) ので、**コマの時刻が
 * 飛んだら次のキーフレームまで捨てる**。参照するコマが欠けたまま渡すと、デコーダは崩れたフレームを
 * 出すか失敗する。失敗したら (`error`) 開き直してキーフレームから入り直し、続けて失敗するなら打ち切る。
 */

import { concatBytes } from "@danything/arib/bytes";
import { CLOCK } from "@danything/arib/pes";

import {
  adtsHeader,
  type Fmp4Sample,
  type Fmp4Track,
  hasBox,
  opusHead,
  readFragment,
  readInit,
} from "#lib/ts/fmp4.js";

import { downscale } from "./downscale";
import type { GrabSize } from "./messages";

/** 番のこれだけ前からデコードする (90 kHz)。`worker.ts` の MPEG-2 も同じ (重いコマでもデコードは 10 ms 近く) */
export const AHEAD = 0.3 * CLOCK;
/**
 * デコードできたフレームと、渡したまま出てきていないフレームを合わせてこれだけまで (VideoFrame は GPU の置き場を使う)。
 * **少なすぎても多すぎても止まる**。実測 (`tests/bench`。docs/stream.md#デコードしたフレームを持つ数) では、GPU で
 * デコードする H.264 (B フレームあり) は 4 以下だとデコーダが次を出せずに毎秒 30〜40 コマまで落ち、12 にすると
 * GPU の置き場が尽きてデコーダが止まった (「再生が追いつきません」)。数えていない手前の分を含めると、
 * 実際に抱えるのはこれより 2 枚ほど多い
 */
const DECODED_MOST = 8;
/** 圧縮のまま持っておく上限 (90 kHz)。止めている間に溜め込まない。`worker.ts` の MPEG-2 も同じ */
export const PENDING_MOST = 8 * CLOCK;
/** これだけ遅れたら、デコードしながら追いつくのをやめてキーフレーム (MPEG-2 は I フレーム) まで飛ぶ (90 kHz)。`worker.ts` も同じ */
export const BEHIND_MOST = 0.5 * CLOCK;
/** 1 コマの長さの目安 (90 kHz)。59.94 コマ。実際の間隔が分かればそれを使う */
const FRAME = 1501;
/**
 * 追っかけ・録画 (`follow`) で圧縮のまま持っておく上限。**時間 (90 kHz) とバイト数の小さいほう**。
 * サーバは倍速で送り込んでくるので、観ている先が伸び続ける。超えたら受け取るのをやめて
 * `full` を返し、画面が手元の尽きる前に再生している位置からリクエストし直す (エンコードする経路の MSE の `BUDGET` と同じ量)
 */
const FOLLOW_AHEAD_MOST = 120 * CLOCK;
/** 追っかけ・録画で圧縮のまま持っておくバイト数の上限 (`FOLLOW_AHEAD_MOST` と組で使う)。MPEG-2 の worker (`worker.ts`) も同じ量で切る */
export const FOLLOW_BYTES_MOST = 120 * 1024 * 1024;
/** デコーダが失敗しても開き直す回数。**これより続けて失敗したら打ち切る** (1 コマでも描ければ数え直す) */
const ERRORS_MOST = 3;

/**
 * 音のトラックを WASM (`wasm-audio.ts`) で開くときの形式。Opus は OpusHead を添える (dOps なら組み直す。`opusHead`)。
 * **Opus でなければ AAC として開く。** OpusHead を組めなければ null
 */
export function audioCodec(
  track: Fmp4Track,
): { codec: "aac" | "opus"; config: Uint8Array | null } | null {
  if (track.codec !== "opus") return { codec: "aac", config: null };
  const config = opusHead(track.config);
  return config === null ? null : { codec: "opus", config };
}

/** 音の 1 コマをデコーダへ渡せるようにする。AAC は ADTS のヘッダを付ける (デコーダは ADTS として読む)。付けられなければ null */
export function audioFrame(
  track: Fmp4Track,
  data: Uint8Array,
): Uint8Array | null {
  if (track.codec === "opus") return data;
  const head = adtsHeader(track.config, data.length);
  return head === null ? null : concatBytes([head, data]);
}

/** 音の 1 フレームを画面へ渡す関数 (WASM でデコードするのは worker.ts) */
interface AudioSink {
  /** 開き直す。`opus` のときは OpusHead を渡す。**開けなければ false** */
  open(codec: "aac" | "opus", config: Uint8Array | null): boolean;
  /** 1 コマデコードして画面へ。時刻は 90 kHz */
  push(data: Uint8Array, pts: number): void;
}

export interface Fmp4Host {
  audio: AudioSink;
  /** 1 コマ描いた (小窓へ写す・数える)。`first` は選局し直してから最初の 1 枚 */
  drew(first: boolean): void;
  fail(reason: string): void;
  /** 1 コマをデコードするのに掛かった時間 (ms。渡してから出てくるまで) */
  record(ms: number): void;
  /** 抱えきれなくなって、届いたものを捨て始めた (`follow` のときだけ) */
  full(): void;
}

interface Pending {
  pts: number;
  dts: number;
  duration: number;
  key: boolean;
  data: Uint8Array;
}

/**
 * 映像のコマの dts が、前のコマ (`expected` = 前の dts + 長さ) から飛んだか (90 kHz)。1 コマぶんまでは揺れとして許す。
 * 飛んでいたら受け取る側はキーフレームまで捨てる (`Fmp4Video.queue`)
 */
export function jumped(
  expected: number,
  dts: number,
  duration: number,
): boolean {
  return Math.abs(dts - expected) > duration + 2;
}

/**
 * 圧縮の待ち (デコードする順) のうち、dts が `target` までで、いちばん新しいキーフレーム (MPEG-2 は I フレーム) の位置。
 * **先頭か、見つからなければ 0 以下** (飛ばなくてよい)。`worker.ts` の MPEG-2 も同じものを使う
 */
export function newestKey(
  pending: readonly { dts: number; key: boolean }[],
  target: number,
): number {
  let found = -1;
  for (let i = 0; i < pending.length; i++) {
    if (pending[i]!.dts > target) break;
    if (pending[i]!.key) found = i;
  }
  return found;
}

/**
 * **デコードを待たせている圧縮のコマ (デコードする順)。** fMP4 (`Fmp4Video`) と MPEG-2 (`worker.ts`) で同じもの。
 * 持っている長さ (先頭から末尾までの dts) とバイト数を数える。溜まりすぎたら新しいキーフレームから持ち直す (`skipTo`)
 */
export class PendingQueue<
  T extends { dts: number; key: boolean; data: Uint8Array },
> {
  private items: T[] = [];
  private size = 0;

  get length(): number {
    return this.items.length;
  }
  get first(): T | undefined {
    return this.items[0];
  }
  get last(): T | undefined {
    return this.items.at(-1);
  }

  push(item: T): void {
    this.items.push(item);
    this.size += item.data.length;
  }

  /** 先頭を 1 つ取り出す。空なら呼ばない */
  shift(): T {
    const item = this.items.shift() as T;
    this.size -= item.data.length;
    return item;
  }

  /** 先頭から末尾までの長さ (90 kHz) が `span` を超えたか、バイト数が `bytes` を超えたか */
  over(span: number, bytes = Number.POSITIVE_INFINITY): boolean {
    const first = this.items[0];
    const last = this.items.at(-1);
    if (first === undefined || last === undefined) return false;
    return last.dts - first.dts > span || this.size > bytes;
  }

  /**
   * `target` より手前でいちばん新しいキーフレームから先だけ残す (`newestKey`)。**捨てたら true**。
   * 呼ぶ側はデコーダを開き直す (捨てたコマを参照するフレームを出させないため)
   */
  skipTo(target: number): boolean {
    const found = newestKey(this.items, target);
    if (found <= 0) return false;
    this.keep(this.items.slice(found));
    return true;
  }

  /** 最初のキーフレームから先だけ残す。**キーフレームが無ければ空にして false** */
  fromFirstKey(): boolean {
    const key = this.items.findIndex((item) => item.key);
    this.keep(key < 0 ? [] : this.items.slice(key));
    return key >= 0;
  }

  clear(): void {
    this.keep([]);
  }

  private keep(items: T[]): void {
    this.items = items;
    this.size = items.reduce((sum, item) => sum + item.data.length, 0);
  }
}

/** 90 kHz に直す */
function ticks(value: number, timescale: number): number {
  return Math.round((value * CLOCK) / timescale);
}

/** 90 kHz を µs (WebCodecs の時刻) に直す */
function micros(value: number): number {
  return Math.round((value * 1_000_000) / CLOCK);
}

export class Fmp4Video {
  private readonly context: OffscreenCanvasRenderingContext2D;
  private tracks: Fmp4Track[] = [];
  private video: Fmp4Track | null = null;
  private decoder: VideoDecoder | null = null;
  private config: VideoDecoderConfig | null = null;
  /** 圧縮のまま待たせている映像 (デコードする順) */
  private readonly pending = new PendingQueue<Pending>();
  /** デコードできたフレーム (見せる順)。**描いたら閉じる** */
  private frames: VideoFrame[] = [];
  /** キーフレームを待っているか。開き直した・時刻が飛んだ・選局し直した */
  private needKey = true;
  /** 次に来るはずのコマの時刻 (90 kHz)。**飛んだらキーフレームまで捨てる** */
  private expected: number | null = null;
  /** 渡した時刻 (µs → performance.now())。デコードするのに掛かった時間を測る */
  private readonly started = new Map<number, number>();
  private errors = 0;
  /** 追っかけ・録画で抱えきれなくなったか。**リクエストし直して reset が来るまで、届いたものは捨てる** */
  private overflowed = false;
  private shownSinceReset = false;
  /**
   * 飛び先 (µs。`reset` の `from`)。**これより前に出てきたフレームは描かずに閉じる**。録画のサーバは
   * 飛び先の手前のキーフレームから流してくる。最初の 1 枚を描いたら外す
   */
  private floor: number | null = null;
  /** ここから先 (µs。`stopAt`) のフレームは描かない。次の CM の先頭。`reset` で外す */
  private ceiling: number | null = null;
  /** 最後の刻みの時計 (µs)。`held` が使う */
  private clockAt: number | null = null;
  /** 最後の刻みの時計 (90 kHz)。映像のトラックが無くても刻む (`audioOverflow`) */
  private heardAt: number | null = null;
  private lastPts: number | null = null;
  /** もう届かない (`finish`)。デコーダに渡す前のチャンクをすべて渡したら、デコーダに残ったフレームを出させる */
  private ending = false;
  /** 末尾で `flush` を呼んだ (開き直したら、また呼ぶ) */
  private flushed = false;
  /** いま出しているコマの時刻 (90 kHz) */
  current: number | null = null;
  frameTicks = FRAME;
  dropped = 0;

  /**
   * @param follow 放送の今を追わない (追っかけ・録画)。溜まっても先へ飛ばず、溢れそうなら
   *   受け取るのをやめる (`messages.ts` の `follow`)
   */
  constructor(
    private readonly canvas: OffscreenCanvas,
    private readonly host: Fmp4Host,
    private readonly follow = false,
  ) {
    const context = canvas.getContext("2d", { alpha: false });
    if (context === null) throw new Error("2D で描けません");
    this.context = context;
  }

  /** 渡したまま出てきていない枚数 (`budget.ts`) */
  get queued(): number {
    return this.decoder?.decodeQueueSize ?? 0;
  }

  /** デコードできて待っているフレームの数。**0 のまま表示時刻を過ぎていれば遅れている** */
  get waiting(): number {
    return this.frames.length;
  }

  /** ボックスを 1 つぶん (init か媒体)。サーバはボックスの切れ目で送ってくる */
  feed(bytes: Uint8Array): void {
    // init (ftyp + moov)。**来るたびに開き直す**。選局し直し・音声やコーデックの選び直しで中身が変わる
    if (hasBox(bytes, "moov")) {
      this.configure(readInit(bytes));
      return;
    }
    if (this.tracks.length === 0) return;
    this.push(readFragment(bytes, this.tracks));
  }

  /**
   * 読めたコマを渡す (時刻はそのトラックの刻み)。**fMP4 でなくても同じ入口**。端末に保存した録画の
   * Matroska も、読んだコマをここへ渡す (`mkv.ts`)
   */
  push(samples: readonly Fmp4Sample[]): void {
    if (this.tracks.length === 0 || this.overflowed) return;
    if (
      this.follow &&
      this.pending.over(FOLLOW_AHEAD_MOST, FOLLOW_BYTES_MOST)
    ) {
      this.overflowed = true;
      this.host.full();
      return;
    }
    for (const sample of samples) {
      const track = this.tracks.find((t) => t.id === sample.track);
      if (track === undefined) continue;
      const pts = ticks(sample.pts, track.timescale);
      if (track === this.video) {
        this.queue({
          pts,
          dts: ticks(sample.dts, track.timescale),
          duration: ticks(sample.duration, track.timescale),
          key: sample.key,
          data: sample.data,
        });
      } else {
        if (this.audioOverflow(pts)) return;
        const frame = audioFrame(track, sample.data);
        if (frame !== null) this.host.audio.push(frame, pts);
      }
    }
  }

  /**
   * **音声だけの追っかけで、鳴らしている位置より `FOLLOW_AHEAD_MOST` 先の音が届いたか。** 届いたら受け取るのをやめて `full` を返す。
   * 音はデコードして鳴らす側 (`playout.ts`) へすぐ渡り、追っかけでは捨てないので、映像の圧縮のキュー (`pending`) が無いと
   * 倍速で読む録画のぶんだけ溜まり続ける。**鳴らし始める前は見ない。** 観る画面は始めに先をまとめて読む (`canvas-player.ts` の `EARLY_BYTES`。
   * 96k の音声だけなら 11 分ほど) ので、届いたものどうしで比べると、遅い端末では鳴らす前に読み直しになる。
   * 鳴らす前に受け取る量は、観る画面は `EARLY_BYTES`、追っかけは worker の `FOLLOW_BYTES_MOST` が抑える
   */
  private audioOverflow(pts: number): boolean {
    if (!this.follow || this.video !== null || this.heardAt === null)
      return false;
    if (pts - this.heardAt <= FOLLOW_AHEAD_MOST) return false;
    this.overflowed = true;
    this.host.full();
    return true;
  }

  /** 映像・音声の形式を受け取って開き直す (fMP4 の init。Matroska は Tracks から組む) */
  configure(tracks: Fmp4Track[]): void {
    this.tracks = tracks;
    // 読めるトラックが 1 つも無い (壊れた moov・知らない形式)。待っても何も出ないので、次の方式に移らせる
    if (tracks.length === 0) {
      this.host.fail("再生できない形式です");
      return;
    }
    const video = tracks.find((t) => t.kind === "video") ?? null;
    const audio = tracks.find((t) => t.kind === "audio") ?? null;
    if (audio !== null) {
      const open = audioCodec(audio);
      if (open === null || !this.host.audio.open(open.codec, open.config)) {
        this.host.fail("音声を再生できません");
        return;
      }
    }
    this.video = video;
    if (video === null) return;
    this.config = {
      codec: video.codec,
      description: video.config,
      codedWidth: video.width,
      codedHeight: video.height,
      optimizeForLatency: true,
    };
    this.open();
  }

  /** VideoDecoder を開く (開き直す)。**キーフレームから入り直す** */
  private open(): void {
    this.dropFrames();
    this.started.clear();
    this.needKey = true;
    this.flushed = false;
    const config = this.config;
    if (config === null) return;
    if (this.decoder === null || this.decoder.state === "closed") {
      this.decoder = new VideoDecoder({
        output: (frame) => this.output(frame),
        error: () => this.broke(),
      });
    }
    try {
      this.decoder.configure(config);
    } catch {
      this.host.fail("再生できない形式です");
    }
  }

  /** 失敗した (壊れたコマ・端末の都合)。**開き直してキーフレームから入り直す**。続けて失敗するなら打ち切る */
  private broke(): void {
    if (++this.errors > ERRORS_MOST) {
      this.host.fail("映像を再生できません");
      return;
    }
    /*
     * 作り直す。`error` で来たときのデコーダは閉じているが、`decode` が投げたとき (`decode` の `catch`) は
     * 開いたまま。閉じずに手放すと、GPU の置き場を持ったまま残り、渡してあったコマのフレームも `output` に出てくる
     */
    if (this.decoder !== null && this.decoder.state !== "closed")
      this.decoder.close();
    this.decoder = null;
    this.open();
    /*
     * **待たせている圧縮の先頭も、次のキーフレームまで捨てる。** 開き直したデコーダに差分のコマから
     * 渡すと、また失敗する (`ERRORS_MOST` を使い切って打ち切ってしまう)。キーフレームが無ければこれから来るぶんを待つ
     */
    this.needKey = !this.pending.fromFirstKey();
  }

  private queue(item: Pending): void {
    // 時刻が飛んだ (サーバが詰まって捨てた)。**次のキーフレームまで捨てる** (上の説明)
    if (
      this.expected !== null &&
      jumped(this.expected, item.dts, item.duration)
    )
      this.needKey = true;
    this.expected = item.dts + item.duration;
    if (this.needKey) {
      if (!item.key) return;
      this.needKey = false;
    }
    this.pending.push(item);
    // 持ちすぎた (止めている・裏に回っている)。いちばん新しいキーフレームから持ち直す。追っかけ・録画は捨てない (溢れたら `push` が `full` を返す)
    if (!this.follow && this.pending.over(PENDING_MOST))
      this.skipTo(Number.POSITIVE_INFINITY);
  }

  /**
   * `target` より手前でいちばん新しいキーフレームまで飛ぶ。**デコーダも開き直す**。
   * 飛ばしたコマを参照するフレームを出させないため
   */
  private skipTo(target: number): void {
    if (!this.pending.skipTo(target)) return;
    this.decoder?.reset();
    this.open();
    // 開き直すとキーフレームを待つ印が立つが、先頭はキーフレームなのでそのまま渡せる
    this.needKey = false;
  }

  private decode(item: Pending): void {
    const decoder = this.decoder;
    if (decoder === null || decoder.state !== "configured") return;
    const timestamp = micros(item.pts);
    this.started.set(timestamp, performance.now());
    try {
      decoder.decode(
        new EncodedVideoChunk({
          type: item.key ? "key" : "delta",
          timestamp,
          duration: micros(item.duration),
          // 届いた ArrayBuffer の一部 (共有のメモリではない)
          data: item.data as Uint8Array<ArrayBuffer>,
        }),
      );
    } catch {
      this.broke();
    }
  }

  private output(frame: VideoFrame): void {
    const began = this.started.get(frame.timestamp);
    if (began !== undefined) {
      this.started.delete(frame.timestamp);
      this.host.record(performance.now() - began);
    }
    // 飛び先より前 (参照に使うためデコードしただけ)
    if (this.floor !== null && frame.timestamp < this.floor) {
      frame.close();
      return;
    }
    // 出てくるのは見せる順。念のため並べ直す (同じ時刻の後ろへ)
    let at = this.frames.length;
    while (at > 0 && this.frames[at - 1]!.timestamp > frame.timestamp) at--;
    this.frames.splice(at, 0, frame);
  }

  /** 刻むたびに呼ぶ。番の近いものを渡し、番が来たコマを描く。`at` は時計 (90 kHz。止まっていれば null) */
  tick(at: number | null): void {
    if (at !== null) this.heardAt = at;
    const decoder = this.decoder;
    if (decoder === null || decoder.state !== "configured") return;

    /*
     * **新しい局の 1 枚目は、デコードできたらすぐ出して待つ** (worker.ts の MPEG-2 と同じ理由)。
     * 録画で飛んだあと (`floor`) は、飛び先より前をデコードして捨てながら進むので、詰められるだけ渡す
     */
    if (!this.shownSinceReset) {
      if (this.floor !== null) {
        while (
          this.frames.length === 0 &&
          this.pending.length > 0 &&
          decoder.decodeQueueSize < DECODED_MOST
        ) {
          this.decode(this.pending.shift());
        }
      } else if (
        this.frames.length === 0 &&
        decoder.decodeQueueSize === 0 &&
        this.pending.length > 0
      ) {
        this.decode(this.pending.shift());
      }
      // 描かない所 (`beyond`) のフレームは 1 枚目でも描かない
      const first = this.frames[0];
      if (first !== undefined && !this.beyond(first.timestamp))
        this.draw(this.frames.shift() as VideoFrame);
    }
    if (at === null) return;

    // 大きく遅れている (裏から戻った・止めていた)。デコードしながら追うよりキーフレームまで飛ぶ
    const head = this.pending.first;
    if (
      head !== undefined &&
      head.dts < at - BEHIND_MOST &&
      this.frames.length === 0
    )
      this.skipTo(at);

    while (
      this.pending.length > 0 &&
      this.frames.length + decoder.decodeQueueSize < DECODED_MOST &&
      this.pending.first!.dts <= at + AHEAD
    ) {
      this.decode(this.pending.shift());
    }
    /*
     * 末尾まで渡しきった。B フレームを並べ替えるデコーダは、最後の数枚を次のコマが来るまで持っている
     * (H.264)。もう次は来ないので、`flush` で出させる。呼ばないと録画の最後の数コマが描かれない
     */
    if (this.ending && !this.flushed && this.pending.length === 0) {
      this.flushed = true;
      decoder.flush().catch(() => undefined);
    }

    const now = micros(at);
    this.clockAt = now;
    // 次のフレームがもう表示時刻を迎えているなら、手前のフレームは描かずに捨てる。描かない所 (`beyond`) のフレームは数えない
    while (this.frames.length >= 2 && this.frames[1]!.timestamp <= now) {
      const frame = this.frames.shift()!;
      if (!this.beyond(frame.timestamp)) this.dropped++;
      frame.close();
    }
    const next = this.frames[0];
    // 描かない所のフレームは描かない。いま出ているフレーム (本編の最後のコマ) のまま
    if (
      next !== undefined &&
      next.timestamp <= now &&
      !this.beyond(next.timestamp)
    )
      this.draw(this.frames.shift() as VideoFrame);
  }

  /** 描かない所 (`stopAt`) のフレームか */
  private beyond(timestamp: number): boolean {
    return this.ceiling !== null && timestamp >= this.ceiling;
  }

  /** 時計が描かない所に入っていて、前のフレームのまま止めているか。止めているぶんは遅れに数えない (`worker.ts` の `tickFmp4`) */
  get held(): boolean {
    return this.clockAt !== null && this.beyond(this.clockAt);
  }

  /** `at` (90 kHz) から先のフレームを描かない。null で外す (`messages.ts` の `stop`) */
  stopAt(at: number | null): void {
    this.ceiling = at === null ? null : micros(at);
  }

  /**
   * 1 コマ描いて閉じる。**大きさは pasp を掛けた幅** (`Fmp4Track.displayWidth`)。無ければフレームに合わせる。
   *
   * **フレームの見せる大きさ (`displayWidth`) は当てにしない。** Safari の VideoDecoder は画素の数を
   * そのまま返し、H.264 の SAR も、VideoDecoderConfig の `displayAspectWidth` も見ない (WebKit の
   * `WebCodecsVideoDecoder.cpp`)。1440x1080 の放送が 4:3 に縮んで出る。AV1 は映像の中に SAR が無いので、
   * どのブラウザでも pasp を読まないと分からない。MPEG-2 の経路も、見せる幅はこちらで出している (worker.ts)
   */
  private draw(frame: VideoFrame): void {
    const video = this.video;
    const width = video?.displayWidth ?? frame.displayWidth;
    const height =
      video?.displayWidth === undefined ? frame.displayHeight : video.height;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.context.drawImage(frame, 0, 0, width, height);
    const pts = ticks(frame.timestamp, 1_000_000);
    frame.close();
    if (this.lastPts !== null) {
      const gap = pts - this.lastPts;
      if (gap > 0 && gap < 6 * FRAME) this.frameTicks = gap;
    }
    this.lastPts = pts;
    this.current = pts;
    this.errors = 0;
    const first = !this.shownSinceReset;
    this.shownSinceReset = true;
    // 飛び先に着いた。ここから先は見せる順に出るので、もう比べない
    this.floor = null;
    this.host.drew(first);
  }

  /** もう届かない (録画の末尾まで読んだ。`messages.ts` の `end`)。デコーダに渡す前のチャンクをすべて渡したら `flush` する (`tick`) */
  finish(): void {
    this.ending = true;
  }

  /** いま出しているコマ (切り抜き)。2D は描いたものが残るので、そのまま写す。`size` があれば縮めて (`messages.ts` の `grab`) */
  async grab(size?: GrabSize): Promise<ImageBitmap | null> {
    if (this.current === null) return null;
    return size === undefined
      ? createImageBitmap(this.canvas)
      : downscale(this.canvas, this.canvas.width, this.canvas.height, size);
  }

  /**
   * 選局し直した・録画で飛んだ。**前の局のものは全部捨てる** (出ているフレームは次が出るまで残る)。
   * `from` (90 kHz) を渡すと、それより前のフレームは描かない (`floor`)
   */
  reset(from: number | null = null): void {
    this.floor = from === null ? null : micros(from);
    this.ceiling = null;
    this.clockAt = null;
    this.heardAt = null;
    this.pending.clear();
    this.overflowed = false;
    this.ending = false;
    this.flushed = false;
    this.dropFrames();
    this.started.clear();
    this.tracks = [];
    this.video = null;
    this.config = null;
    this.expected = null;
    this.needKey = true;
    this.shownSinceReset = false;
    this.lastPts = null;
    this.current = null;
    this.errors = 0;
    // 次の init で開き直す。開いたままのデコーダの中身は捨てる
    if (this.decoder !== null && this.decoder.state === "configured")
      this.decoder.reset();
  }

  private dropFrames(): void {
    for (const frame of this.frames) frame.close();
    this.frames = [];
  }
}

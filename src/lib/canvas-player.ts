/**
 * **録画を canvas に描いて観る**。観る画面が `<video>` を使わずに観るときのプレイヤー。
 *
 * 使うのは、`<video>` の再生が止まる端末 (テスラの車載ブラウザ) の互換モード (`canvas-video.ts`) と、
 * 元の TS (MPEG-2) で観るとき (選んだときと、エンコード済みの無い録画を家の中の自動で開いたとき)。サーバへのリクエストの仕方は `<video>` で
 * その場で流すとき (`remux-player.ts`) と同じ `/api/recordings/<id>/stream` で、届いたものを MSE ではなく
 * ライブ・追っかけと同じエンジン (`raw/engine.ts`) へ流す。
 *
 * - `fmp4` … H.264 / AV1 の fMP4。時刻はページの物差しのまま (`PlayAxis`)。ボックスの切れ目で割ってから渡す
 *   (`ts/fmp4.ts` の `Fmp4Splitter`。worker はボックスごとに受け取る)
 * - `ts-mpeg2` … 元の TS (MPEG-2)。時刻は放送の PTS なので、応答の `X-Denpa-Origin` (物差しの 0 にあたる PTS)
 *   を引いて物差しに直す (`ts/seek.ts` の `sinceHead`)
 * - `mkv` … **端末に保存した録画** (エンコード済みの Matroska)。サーバではなく Blob を切り出して読む
 *   (`mkv-source.ts`)。時刻はエンコード済みの物差しのまま
 *
 * 決め方は追っかけと同じ `follow` (`raw/playout.ts`)。止めたら位置を保ち、そこから再開し、今へは飛ばない。
 * 録画のために足したものは次のとおり。
 *
 * - **飛ぶ** … 持っているものを捨てて、飛び先からリクエストし直す (`seek`)。サーバは飛び先の少し手前 (キーフレーム・
 *   1 秒前) から流すので、手前は鳴らさず描かない (`RawEngine.reset` の `from`)。描けるまでは前の映像のまま
 * - **先へ読みすぎない** … 手元が `AHEAD` 秒を超えたら読むのを待つ。どこまで渡したかをサーバに知らせ、
 *   その少し先で送るのを止めさせる (`stream-window.ts`)。デコードし始める前 (デコーダの読み込み中) はバイト数で区切る (`EARLY_BYTES`)
 * - **終わり** … 末尾まで読んだら `finish`。残りを鳴らしきったら `ended`
 * - **切れたら** リクエストし直す (`remux-player.ts` と同じ数)。混んでいて断られたらリクエストし直さない。
 *   元の TS は**持っているものを捨てずに、受け取ったバイトの続きから**リクエストする (`ts/raw-resume.ts`)。
 *   手元のぶんを再生している間に続きが届けば止まらない。fMP4 と保存した録画は観ていた位置から読み直す
 *   (fMP4 はサーバがその場で作るので、同じバイト列の続きを出せない。保存した録画は端末の中を読むので切れない)
 * - **受け取りの速さを測る** (`ts/meter.ts`。`remux-player.ts` と同じく読んでいる間だけ)。観る画面が回線に合わせて段を
 *   上げ下げするのに使う (`#lib/watch-adapt.ts`)。継ぎ目なく替える経路は無いので、段を替えるときは観る画面がプレイヤーを作り直す
 *
 * 速さは等速だけ (音を自前で鳴らしている)。DOM はエンジン (`RawEngine`) が触る canvas と `<audio>` だけ
 */

import { CLOCK } from "@danything/arib/pes";

import type { AudioSide } from "#lib/arib.js";
import { HOLD_ABOVE } from "#lib/live-chase.js";
import { openCanvas } from "#lib/player/canvas-sink.js";
import type { RawEngine } from "#lib/raw/engine.js";
import type { GrabSize, RawInput } from "#lib/raw/messages.js";
import { mayRead } from "#lib/read-ahead.js";
import { heardOf, type StreamHeard } from "#lib/remux-player.js";
import { StreamReceipt } from "#lib/stream-window.js";
import { Fmp4Splitter } from "#lib/ts/fmp4.js";
import { Meter } from "#lib/ts/meter.js";
import {
  busyAnswer,
  ORIGIN_HEADER,
  retryable,
  StreamRetry,
  type StreamState,
} from "#lib/ts/playback.js";
import { RawCursor, rawHeard } from "#lib/ts/raw-resume.js";
import { inWrap, sinceHead } from "#lib/ts/seek.js";

/** 鳴らし始めるまでに貯める長さ (秒) */
const TARGET = 1;
/**
 * 先へ読む上限 (秒。手元の音の尺)。元の TS は重い (1 秒 2〜3 MB) ので、worker が圧縮のまま持てる 30 秒・120 MB
 * (`raw/worker.ts` の `FOLLOW_PENDING_MOST`・`FOLLOW_BYTES_MOST`) の手前で止める。追っかけで送るのを止めさせる量
 * (`live-chase.ts` の `HOLD_ABOVE`) と同じ。切れたときに続きが届くまで再生し続けられる長さでもある
 */
const AHEAD: Record<RawInput, number> = {
  fmp4: 30,
  mkv: 30,
  "ts-mpeg2": HOLD_ABOVE,
};
/** デコードし始める前に渡しておく上限 (バイト)。デコーダを読み終えるまでは、手元の尺で測れない */
const EARLY_BYTES = 8 * 1024 * 1024;
/** `bytesPerSecond` で抑えるときも、ここまでは読む (バイト。先頭と最初のキーフレームが入る量) */
const RATE_FLOOR = 2 * 1024 * 1024;
/** 読むのを待つときの間 (ms) */
const WAIT = 100;
/** 時計を画面へ配る間 (ms)。字幕の貼り直し・CM の跨ぎ・データ放送はこれで回る */
const TICK = 40;
/** 末尾からこれより手前へ飛んだら、リクエストせずに終わりにする (秒) */
const END_EDGE = 0.5;

interface CanvasOptions {
  /** 映像の入れ物。canvas はここに入る (データ放送が入れ物ごと動かす) */
  host: HTMLElement;
  /** この前に差し込む (字幕の canvas より下に来るように) */
  before: Element | null;
  input: RawInput;
  /**
   * `from` 秒から、`audio` (`playback` の `audios` の `id`) の音声でリクエストする。サーバの `/stream` は fetch、
   * 端末に保存した録画は Blob を切り出したもの (`mkv-source.ts`)。どちらも Response で返す。
   * `offset` は元の TS の続きをリクエストするときだけ渡す (`?offset=`。そのとき `from` は使わない)
   */
  request(
    from: number,
    audio: string,
    signal: AbortSignal,
    offset?: number,
  ): Promise<Response>;
  /**
   * 尺 (秒)。**ここまで飛んだらリクエストせずに終わりにする** (`<video>` が末尾へ飛ぶと `ended` になるのと同じ)。
   * 0 は尺が分からないとき。終わりは届いたストリームの終わりで決める
   */
  duration: number;
  /**
   * 読み込み元の平均の速さ (バイト/秒)。読むのが速すぎる元 (端末に保存した録画の Blob) だけ渡す。
   * 渡すと、観ている位置より `AHEAD` 秒ぶん (の 1.5 倍) 先までしか読まない (`room`)
   */
  bytesPerSecond?: number;
  /** 観はじめる位置 (秒) */
  start: number;
  audio: string;
  /** 「再生する音」として鳴らすか (バックグラウンド再生・小窓。`RawEngine.background`) */
  background: boolean;
  /** 音を消したまま始めるか。あとから変えるときは `mute` */
  muted: boolean;
  /** 音量 (%。`#lib/volume.ts`)。null は放送のまま。あとから変えるときは `volume` */
  volume: number | null;
  /** 繋ぎ直している・打ち切った・戻った・混んでいて断られた */
  state(state: StreamState): void;
  /** 描けなくなった (間に合わない・デコーダが失敗し続ける・音が来ない)。**画面がほかの方式へ移す**。`slow` は `RawEvents.gaveUp` と同じ */
  gaveUp(reason: string, slow?: string): void;
  /** 外 (ロック画面・車の操作) から止められた・再開された */
  remote(paused: boolean): void;
  /** バッファを使い切って止まった / また流れ出した (読み込み中の輪) */
  waiting(on: boolean): void;
  /** 終わりまで鳴らした */
  ended(): void;
  /** 刻み (`TICK`)。いまの位置で字幕などを合わせる */
  tick(): void;
  /** 応答を受けるたびに、ヘッダから読んだ中身のコーデック・段・送り出しの具合を渡す (`remux-player.ts` と同じ形) */
  heard?(stream: StreamHeard): void;
}

export interface CanvasPlayer {
  /** いまの位置 (秒。物差しの上)。止めている・貯めている間は最後の位置 (飛んだら飛び先) */
  readonly currentTime: number;
  readonly paused: boolean;
  /** 鳴らしているか (止めている・貯めている・飛んだ直後は false) */
  readonly flowing: boolean;
  /** 音を鳴らせていない (自動再生を断られた)。押して `unmute` してもらう */
  readonly blocked: boolean;
  /** 飛ぶ。**持っているものを捨てて、そこからリクエストし直す** */
  seek(to: number): void;
  play(): void;
  pause(): void;
  mute(on: boolean): void;
  /** 音量 (%。`#lib/volume.ts`)。null は放送のまま。消音とは別 */
  volume(level: number | null): void;
  /**
   * 音声を選び直す。fMP4 は選んだ 1 本だけ流れているのでリクエストし直す、元の TS はエンジンの中で選び直す。
   * 保存した録画はトラックを選び直してから読み直す
   */
  setAudio(id: string): void;
  /** 「再生する音」として鳴らすか */
  background(on: boolean): void;
  /**
   * `at` 秒 (物差しの上) から先のコマを描かない。null で外す。CM を飛ばすとき、次の CM の先頭を渡す
   * (画面の刻みが遅れて飛ぶのが間に合わなくても、CM の 1 コマ目を描かない)。飛んだあとも、飛び先より後ろなら持ち越す
   */
  stopAt(at: number | null): void;
  /** いまのコマ。`size` を付けると縮めたもの (`RawEngine.grab`) */
  grab(size?: GrabSize): Promise<ImageBitmap | null>;
  pipStream(): MediaStream | null;
  pipFlow(on: boolean): void;
  /** 受け取りの速さ (bit/s。`ts/meter.ts`)。まだ測れていなければ null */
  throughput(): number | null;
  /** 速さを測れる前に、先が上限まで埋まったか末尾まで読み終えたことがあるか。回線が足りている印 (`remux-player.ts` の `filled` と同じ) */
  filled(): boolean;
  /** 手元に溜まっている長さ (秒。音の尺) */
  readonly lead: number;
  destroy(): void;
}

/** 元の TS の音声の名指し (`0:main` / `1`) を、何本目かとどちら側かに */
function tsTrack(id: string): { stream: number; side: AudioSide } {
  const match = /^(\d+)(?::(main|sub|both))?$/.exec(id);
  if (match === null) return { stream: 0, side: "both" };
  return {
    stream: Number(match[1]),
    side: (match[2] as AudioSide | undefined) ?? "both",
  };
}

/**
 * 元の TS と保存した録画の音声を、エンジンの中で選ぶ (fMP4 は選んだ 1 本だけがリクエストで届くので要らない)。
 * 保存した録画は何本目かだけ (デュアルモノの片側はない)
 */
function selectIn(engine: RawEngine, input: RawInput, id: string): void {
  const track = tsTrack(id);
  engine.selectAudio(track.stream, input === "mkv" ? "both" : track.side);
}

/** 写さずに worker へ渡せるようにする (塊が大きな ArrayBuffer の一部なら写す) */
function own(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
  )
    return bytes.buffer;
  return bytes.slice().buffer;
}

/**
 * エンジンを作って (`player/canvas-sink.ts` の `openCanvas`)、`start` からリクエストし始める。
 * **エンジンを作れなければ例外を投げる** (呼ぶ側が理由を出す)
 */
export function canvasPlayer(options: CanvasOptions): CanvasPlayer {
  const { input } = options;
  let paused = false;
  let ended = false;
  /** 最後に分かった位置 (秒)。止めている・貯めている間はこれを返す */
  let time = Math.max(0, options.start);
  /** 元の TS の物差しの 0 (PTS)。ストリームごとに応答で知る */
  let origin = 0;
  /** 元の TS の物差しの 0 を応答で知ったか。知るまでは PTS に直せない (`stopAt`) */
  let heardOrigin = input !== "ts-mpeg2";
  /** ここから先のコマを描かない位置 (秒。`stopAt`) */
  let stop: number | null = null;
  let audio = options.audio;
  let run = 0;
  let controller: AbortController | null = null;
  const retry = new StreamRetry((state) => options.state(state));
  let closed = false;
  /** リクエストし直してから渡したバイト数 (デコードし始める前の区切り。`EARLY_BYTES`) */
  let fed = 0;
  /** リクエストし直した位置 (秒)。そこから観た長さぶんだけ先へ読む (`bytesPerSecond`) */
  let loadedFrom = options.start;
  /** バッファを使い切って止まっているか (読み込み中の輪) */
  let starving = false;
  const meter = new Meter();
  /** 先が上限 (`AHEAD`) まで埋まったか、末尾まで読み終えたことがあるか (`CanvasPlayer.filled`) */
  let filled = false;
  /** 元の TS をどこまで受け取ったか。切れたら続きをここからリクエストする */
  const cursor = new RawCursor();

  const made = openCanvas({
    host: options.host,
    before: options.before,
    target: TARGET,
    input,
    follow: true,
    muted: options.muted,
    volume: options.volume,
    playback: options.background,
    events: {
      shown: () => undefined,
      stalled: () => {
        if (paused || ended) return;
        starving = true;
        options.waiting(true);
        // 続きを待ちながら手元を再生していて、使い切った。ここから「繋ぎ直しています」を出す
        retry.starved();
      },
      gaveUp: (reason, slow) => {
        if (!closed) options.gaveUp(reason, slow);
      },
      remote: (stop) => {
        if (stop === paused) return;
        options.remote(stop);
      },
      // 抱えきれなくなった (読む側が読みすぎないようにしているので、ふつうは来ない)。いまの位置からリクエストし直す
      full: () => {
        if (!closed) void load(position());
      },
      ended: () => finished(),
    },
  });
  if (typeof made === "string") throw new Error(made);
  const engine = made;
  // 選んでいる音声で始める (選び直して作り直したとき・デュアルモノの片側)。fMP4 はリクエストに載せる
  if (input !== "fmp4") selectIn(engine, input, audio);

  /** 終わりまで観た。止めて、次の再生は先頭から (`play`) */
  function finished(): void {
    ended = true;
    paused = true;
    engine.pause();
    unstarve();
    options.ended();
  }

  /** 読み込み中の輪を引っ込める */
  function unstarve(): void {
    if (!starving) return;
    starving = false;
    options.waiting(false);
  }

  /** いまの位置 (秒)。鳴らしていなければ最後の位置 */
  function position(): number {
    const at = engine.position;
    if (at === null) return time;
    const pts = Math.round(at * CLOCK);
    // 元の TS の先頭の少し前 (音と映像の先頭のずれ) は負になる。物差しの先頭に揃える
    time = Math.max(
      0,
      input === "ts-mpeg2" ? sinceHead(pts, origin) : pts / CLOCK,
    );
    return time;
  }

  /** 物差しの上の秒を、届くものの PTS (90 kHz。元の TS なら一周の中) に。`reset` の `from` と同じ */
  function ptsOf(seconds: number): number {
    const pts = Math.round(seconds * CLOCK);
    return input === "ts-mpeg2" ? inWrap(origin + pts) : pts;
  }

  /** 描かない位置 (`stop`) をエンジンへ渡す。PTS に直せないうちは渡さず、物差しの 0 を知ったところで渡す (`read`) */
  function sendStop(): void {
    if (heardOrigin) engine.stopAt(stop === null ? null : ptsOf(stop));
  }

  /**
   * 先へ読んでよいか。**手元の尺が `AHEAD` を超えたら待つ** (デコードし始める前はバイト数で)。
   *
   * **端末に保存した録画はバイト数でも抑える** (`bytesPerSecond`)。手元の尺は worker がデコードして返してから
   * 伸びるので、ネットワークより速く読める Blob はその前に末尾まで読めてしまう。900 MB を一度に worker へ
   * 渡すと、返ってくる音の通知で画面の処理が詰まって描き直せず (音は途切れる)、映像が溜まりすぎて `full`
   * になり、同じ所から読み直していた (iPhone で真っ黒のまま音だけ進んだ)
   */
  async function room(mine: number): Promise<void> {
    const rate = options.bytesPerSecond;
    for (;;) {
      if (mine !== run) return;
      const ok = mayRead({
        lead: engine.lead,
        ahead: AHEAD[input],
        fed,
        early: EARLY_BYTES,
        played: Math.max(0, position() - loadedFrom),
        bytesPerSecond: rate,
        floor: RATE_FLOOR,
      });
      if (ok) return;
      // デコードし始める前のバイト数で待つときは、まだ何も再生できていないので数えない
      if (engine.lead >= AHEAD[input]) filled = true;
      // 待つ間は速さを数えない (`remux-player.ts` の `sleep` と同じ)
      meter.pause();
      await new Promise((resolve) => setTimeout(resolve, WAIT));
    }
  }

  /** `from` 秒からリクエストし直す。持っていたものは捨てる */
  async function load(from: number): Promise<void> {
    const mine = ++run;
    controller?.abort();
    retry.cancel();
    // 飛んだ。前の音はすぐ止める (映像は次が描けるまで前のまま)
    engine.reset();
    time = from;
    loadedFrom = from;
    fed = 0;
    cursor.clear();
    meter.pause();
    /*
     * **末尾 (の手前 `END_EDGE`) へ飛んだらリクエストせずに終わり**。最後が CM の録画で CM を飛ばした・シークバーを
     * 右端まで動かした。サーバは末尾の先からは流せない (`<video>` も末尾へ飛ぶと `ended` になる)
     */
    if (options.duration > 0 && from >= options.duration - END_EDGE) {
      time = options.duration;
      finished();
      return;
    }
    await read(mine, from, null);
  }

  /**
   * 元の TS の続きを、バイト位置 `at` からリクエストする (`ts/raw-resume.ts`)。**持っているものは捨てない。**
   * 続きが届くまでは手元のぶんを再生し続ける
   */
  function resume(at: number): void {
    const mine = ++run;
    controller?.abort();
    // 続きを読み始めた。手元を使い切っていても、デコードし始める前と同じくバイト数で区切って読む (`room`)
    fed = 0;
    meter.pause();
    void read(mine, position(), at);
  }

  /**
   * リクエストして、届いたものをエンジンへ渡す。`at` は元の TS の続きをリクエストするバイト位置で、
   * 飛んだあとの最初のリクエストなら null (`from` 秒から。エンジンは `load` が空にしてある)
   */
  async function read(
    mine: number,
    from: number,
    at: number | null,
  ): Promise<void> {
    const abort = new AbortController();
    controller = abort;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      const response = await options.request(
        from,
        audio,
        abort.signal,
        at ?? undefined,
      );
      if (mine !== run) return;
      if (response.status === 503 && (await busyAnswer(response))) {
        if (mine === run) options.state("busy");
        return;
      }
      // 続きを出せない (ファイルが替わった・消えた)。観ていた位置から読み直す (そこでも出せなければ打ち切る)
      if (at !== null && response.status >= 400 && response.status < 500) {
        void load(position());
        return;
      }
      if (!response.ok || response.body === null)
        throw new Error(`HTTP ${response.status}`);
      options.heard?.(heardOf(response));
      if (input === "ts-mpeg2") {
        const heard = rawHeard(response.headers);
        // 物差しに直せない。何度リクエストしても同じ
        if (heard === null) throw new Error(`${ORIGIN_HEADER} がありません`);
        if (!cursor.open(heard, at)) {
          void response.body.cancel().catch(() => undefined);
          void load(position());
          return;
        }
        if (at === null) {
          origin = heard.origin;
          heardOrigin = true;
          engine.reset(ptsOf(from));
        }
      } else engine.reset(ptsOf(from));
      // `reset` で外れた描かない位置を渡し直す。飛び先より手前のもの (跨いだ CM の先頭) は捨てる
      if (at === null && stop !== null) {
        if (stop <= from) stop = null;
        else sendStop();
      }
      const splitter = input === "fmp4" ? new Fmp4Splitter() : null;
      reader = response.body.getReader();
      const receipt = new StreamReceipt(response.url, abort.signal);
      for (;;) {
        await room(mine);
        if (mine !== run) {
          void reader.cancel().catch(() => undefined);
          return;
        }
        const asked = performance.now();
        const { done, value } = await receipt.next(reader);
        if (mine !== run) {
          void reader.cancel().catch(() => undefined);
          return;
        }
        if (done) break;
        meter.add(value.byteLength, asked, performance.now());
        // `feed` は中身を worker へ移すので、渡したあとの `value.length` は 0 になる。先に控える
        const size = value.length;
        fed += size;
        cursor.take(size);
        if (splitter === null) engine.feed(own(value), 0);
        else
          for (const segment of splitter.feed(value))
            engine.feed(own(segment.data), 0);
        receipt.take(size);
        retry.flowing();
      }
      // 末尾まで読んだ。残りを鳴らしきったら終わり
      filled = true;
      engine.finish();
    } catch (error) {
      // 読みかけのストリームは手放す (リクエストし直すときは新しく読む)
      void reader?.cancel().catch(() => undefined);
      if (mine !== run || closed) return;
      // 繋がらない・途中で落ちた・サーバの 5xx ならリクエストし直す。4xx・読めない中身は何度やっても同じ
      if (!retryable(error)) {
        console.warn("[canvas] 流せませんでした", error);
        options.state("failed");
        return;
      }
      /*
       * 切れた。倍々に待ってリクエストし直す。元の TS は受け取ったバイトの続きから (手元のぶんは再生し続け、
       * 使い切るまでは「繋ぎ直しています」を出さない)。続きの位置が分からなければ観ていた位置から
       */
      const next = cursor.resumeAt;
      if (next !== null) retry.schedule(() => resume(next), engine.lead > 0);
      else retry.schedule(() => void load(position()));
    }
  }

  const ticker = setInterval(() => {
    if (engine.playing) {
      position();
      /*
       * 貯め直して流れ出した。**流れ出した瞬間ではなく、鳴っているかで見る**。エンジンの刻みのほうが細かいので、
       * 使い切ってから流れ出すまでがこの刻みの間に収まると (読み始めの、音がまとめてデコードされてくるとき)
       * 止まったところを見ないまま、読み込み中の輪が出たままになっていた。止めている間は立てない (`stalled`)
       */
      unstarve();
    }
    options.tick();
  }, TICK);

  void load(time);

  return {
    get currentTime() {
      return engine.playing ? position() : time;
    },
    get paused() {
      return paused;
    },
    get flowing() {
      return engine.playing;
    },
    get blocked() {
      return engine.blocked;
    },
    seek(to: number): void {
      if (closed) return;
      ended = false;
      unstarve();
      void load(Math.max(0, to));
    },
    stopAt(at: number | null): void {
      if (closed || at === stop) return;
      stop = at;
      sendStop();
    },
    play(): void {
      if (closed || !paused) return;
      paused = false;
      engine.resume();
      // 終わりまで観たあとの再生は先頭から (`<video>` と同じ)
      if (ended) {
        ended = false;
        void load(0);
      }
    },
    pause(): void {
      if (closed || paused) return;
      position();
      paused = true;
      engine.pause();
      unstarve();
    },
    mute(on: boolean): void {
      if (on) engine.mute();
      else engine.unmute();
    },
    volume(level: number | null): void {
      engine.volume = level;
    },
    setAudio(id: string): void {
      if (id === audio) return;
      audio = id;
      if (input === "fmp4") {
        void load(position());
        return;
      }
      selectIn(engine, input, id);
      // 保存した録画はトラックを選び直して、いまの位置から読み直す (音のデコーダを開き直すため)
      if (input === "mkv") void load(position());
    },
    background(on: boolean): void {
      engine.background = on;
    },
    grab: (size) => engine.grab(size),
    pipStream: () => engine.pipStream(),
    pipFlow: (on) => engine.pipFlow(on),
    throughput: () => meter.bps(),
    filled: () => filled,
    get lead() {
      return engine.lead;
    },
    destroy(): void {
      if (closed) return;
      closed = true;
      run++;
      controller?.abort();
      retry.cancel();
      clearInterval(ticker);
      engine.destroy();
    },
  };
}

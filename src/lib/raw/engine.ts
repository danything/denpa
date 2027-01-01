/**
 * **変換せずに送られてきた TS を見せる**、画面の側の半分 (docs/stream.md#放送そのままmpeg-2を送る)。
 *
 * デコードして描くのは worker (`worker.ts`)。ここが持つのは、Web Audio でしか触れない
 * **音を鳴らすことと、時計** (`playout.ts`)。時計はいま鳴っている音の PTS で、
 * それを worker へ流して映像を合わせさせる。
 *
 * `player/core.svelte.ts` からは、MSE の代わりにこれを使う。`<video>` の代わりに
 * canvas を 1 枚、映像の入れ物の中に差し込む。字幕・データ放送・操作バーはエンコードする経路と同じもの
 * がそのまま重なる。
 *
 * **エンコードしたもの (fMP4) も同じ入口で受ける** (互換モード。`input` が `fmp4`)。<video> の再生が止まる
 * 端末 (テスラの車載ブラウザ) で、ライブ・追っかけの H.264 / AV1 を canvas に描く。違うのは worker の中だけ
 * (`fmp4.ts`) で、音・時計・小窓・切り抜きはここのまま。
 *
 * **録画の観る画面も同じ仕組みで描く** (`canvas-player.ts`。互換モードと MPEG-2)。`/stream` を fetch で読んで `feed` し、
 * 飛ぶたびに `reset(from)`、末尾まで読んだら `finish`
 */

import { resolve } from "$app/paths";
import { CLOCK, unwrap } from "@danything/arib/pes";

import type { AudioSide } from "#lib/arib.js";
import { Outlet, playbackSession } from "#lib/sound.js";

import { downmix } from "./downmix";
import type { FromWorker, GrabSize, RawInput, ToWorker } from "./messages";
import { type Chunk, Playout, type Scheduled } from "./playout";
import { audioContext, Seam } from "./seam";

/** 刻み (ms)。音の予約と時計の配り直しをここで回す */
const TICK = 20;
/** 映像は出ているのに音が来ないまま、これだけたったら打ち切る (ms) */
const NO_AUDIO = 5_000;
/** 切り抜きの返事を待つ上限 (ms)。1080 の 1 枚を読み出して渡すのは数十 ms */
const GRAB_WAIT = 2_000;
/** デコーダの置き場 (`routes/api/live/mpeg2`) */
const DECODER = "/api/live/mpeg2";

/** デコーダの置き場の URL (置いたパスの下) */
function decoderBase(): string {
  return `${resolve("")}${DECODER.slice(1)}`;
}
/**
 * **`<audio>` を通したとき、出口から耳までの遅れの見込み (秒)** (`Outlet.route`)。
 *
 * ストリーム (MediaStream) へ出した音は、Web Audio が組んだその場でストリームに乗る。ページから直に
 * 鳴らすときの出口の遅れ (`baseLatency + outputLatency`。`latencyHint: 'playback'` で
 * 大きめ) を通らず、代わりに `<audio>` の側の出口を通る。その遅れはページから読めないので
 * 見込みで置く。**少なめに置く**。外れても「音が映像より遅れる」側にずれる (人は音が先に
 * 来るほうに気づきやすい)。Windows の Vivaldi のトレースでは、組んでから鳴るまで 106〜116 ms だった (#3721)。
 * 実測は docs/stream.md#時計は鳴っている音-リップシンク
 */
const STREAM_OUT = 0.09;

interface AudioChunk extends Chunk {
  sampleRate: number;
  /** チャンネルの並び (FFmpeg の `AV_CH_*` の和。`downmix.ts`) */
  layout: number;
  planes: Float32Array[];
}

export interface RawEvents {
  /** 選局し直してから最初のフレームが出た */
  shown(): void;
  /** バッファを使い切って止まった (エンコードする経路の `waiting` にあたる) */
  stalled(): void;
  /**
   * **使えなくなった。** 次の方式に移るか止まるかは画面が決める (理由は画面に出す)。`slow` は間に合わずに打ち切ったときだけ付く、
   * 掛かった条件 (`DecodeBudget.why`)
   */
  gaveUp(reason: string, slow?: string): void;
  /**
   * 外から止められた・再開された (`paused`)。**`<audio>` を鳴らしている間 (バックグラウンド再生・小窓) だけ**。
   * ロック画面・車のハンドルの再生ボタン・ブラウザの再生中の通知は `<audio>` を直に
   * 止めるので、画面の「止めているか」をそれに合わせる (`Outlet.route`)
   */
  remote(paused: boolean): void;
  /**
   * 抱えきれなくなって、届いたものを捨て始めた (`follow` のときだけ)。**手元が尽きる前に、再生している位置から
   * リクエストし直してもらう**
   */
  full(): void;
  /** 終わりまで鳴らした (`finish` のあと。録画・追っかけ) */
  ended(): void;
}

export class RawEngine {
  readonly canvas: HTMLCanvasElement;
  private readonly worker: Worker;
  private readonly context: AudioContext;
  /** 音を消す (`mute`)。この後ろが音量・リミッタ・鳴らす先 (`outlet`) */
  private readonly gain: GainNode;
  /** 音量・リミッタ・鳴らす先 (`#lib/sound.ts`)。バックグラウンド再生・小窓では、裏に回ったら `<audio>` を通す */
  private readonly outlet: Outlet;
  private readonly playout: Playout<AudioChunk>;
  private readonly nodes = new Set<AudioBufferSourceNode>();
  /** 予約したコマを継ぎ目なく並べる (`seam.ts`)。止めたら保持していた終わりを破棄する (`stopAll`) */
  private readonly seam: Seam;
  private readonly timer: ReturnType<typeof setInterval>;
  /** 画面の切り替わりを worker へ知らせる requestAnimationFrame (`cadence.ts`) */
  private frame = 0;
  /** 壁時計を時計にしているか。**音を鳴らせない間 (自動再生を断られた) はこちら** */
  private wall: boolean;
  /** 選局し直してから音が来たか。来ないまま映像だけ出ているなら打ち切る (`NO_AUDIO`) */
  private heardAt = 0;
  private shownAt = 0;
  /** 最後に届いた描いたコマ数 (`stats`) */
  private shownCount = 0;
  /**
   * 描いたコマ数が最後に増えた時刻 (ms。`stats` は 1 秒ごと)。まだ描いていなければ 0。選局し直したら 0 に戻す。
   * 再開したとき・裏から戻ったときも 0 に戻す (描いていなかった間を、映像だけ止まっていたと数えない)。
   * 画面が「音は進むのに映像だけ止まっている」を詰まりに数えるのに使う (`player/core.svelte.ts` の `stuckNow`)
   */
  frameAt = 0;
  /** デコードできた音のコマ数 (選局からの通しではなく、このエンジンを作ってからの通し) */
  private heard = 0;
  private gone = false;
  /** worker がデコーダを読み終えたか (`ready`)。それまでは末尾まで読んでも終わりにしない (`finish`) */
  private ready = false;
  /** デコーダを読み終える前に末尾まで読んだ。読み終えたら `Playout` に伝える */
  private finishing = false;
  /** デュアルモノのどちらを両耳へ配るか (`AudioTrack.side`) */
  private side: AudioSide = "both";
  /** 最後に知った PTS。字幕や時計の通知を伸ばすのに使う (`unwrap`) */
  private near: number | null = null;
  /**
   * 返事 (`reset`) をまだ受け取っていない `reset` の数。**0 になるまで届いた音・`shown`・`full` は前の局 (録画なら飛ぶ前) のもの**で、捨てる。
   * worker は渡したものを順にデコードしていて、`reset` を送った時点で前の局の音がこちらへ向かっていることがある。
   * それを `Playout` に入れると、新しい局の音の時刻が前の局より小さいとき、追い越すまで全部捨てられて鳴り出さない
   */
  private resetting = 0;
  /** 鳴らし始める所 (`reset` の `from`。一周の中)。最初の音のコマで伸ばして `Playout` に渡す */
  private aim: number | null = null;
  /** 切り抜きの返事待ち (`grab`)。id ごと */
  private readonly grabs = new Map<
    number,
    (bitmap: ImageBitmap | null) => void
  >();
  private grabbed = 0;
  /** 描かれずに捨てたコマ (worker が数える) */
  dropped = 0;
  /** 1 コマをデコードする時間の 95 パーセンタイル (ms) */
  decodeMs = 0;
  /** 間に合わないので B フレームを飛ばしているか (`worker.ts` の `thin`) */
  thinned = false;

  /**
   * @param host 映像の入れ物。canvas はここに入る (**データ放送が入れ物ごと動かす**ので中に置く)
   * @param before この前に差し込む (字幕の canvas より下に来るように)
   * @param target どれだけ貯めるか (秒)。あとから変えるときは `target`
   * @param background 「再生する音」だと言うか (`playbackSession`・`Outlet.route`)。あとから変えるときは `background`
   * @param input 何を受け取るか (`messages.ts` の `RawInput`)。元の TS、エンコードしたもの (fMP4。互換モード)、端末に保存した録画 (Matroska)
   * @param chase 追っかけ・録画。放送の今を追わない。溜まっても飛ばず、止めて再開は止めた所から
   *   (`playout.ts` と worker の `follow`)。録画 (`canvas-player.ts`) は飛ぶ先 (`reset` の `from`) と終わり
   *   (`finish`) も使う
   */
  constructor(
    host: HTMLElement,
    before: Element | null,
    target: number,
    private readonly events: RawEvents,
    background: boolean,
    input: RawInput,
    chase: boolean,
  ) {
    this.playout = new Playout(target);
    this.playout.follow = chase;
    this.canvas = document.createElement("canvas");
    this.canvas.setAttribute("data-testid", "live-raw");
    this.canvas.setAttribute("aria-hidden", "true");
    this.canvas.dataset["input"] = input;
    // 押すのは下の <video> (押されたときの処理がそこに付いている。`MediaStack`)
    this.canvas.style.cssText =
      "position:absolute; inset:0; width:100%; height:100%; object-fit:contain; background:#000; pointer-events:none;";
    host.insertBefore(this.canvas, before);

    // 途中で失敗したら (呼ぶ側がエンコードしたものに戻す) 作ったものを残さない
    let context: AudioContext | null = null;
    let worker: Worker | null = null;
    let outlet: Outlet | null = null;
    try {
      /*
       * **「再生する音」だと言うのはバックグラウンド再生をオンにしているときと、押して小窓を開いている間だけ**
       * (`background`)。切っているのに言うと、裏で鳴らす音として扱われる
       */
      playbackSession(background, this);
      this.context = context = audioContext("playback");
      this.seam = new Seam(context.sampleRate);
      this.gain = context.createGain();
      this.outlet = outlet = new Outlet(
        context,
        (audio) => this.canvas.after(audio),
        (paused) => {
          if (!this.gone) this.events.remote(paused);
        },
        "live-raw-audio",
      );
      this.gain.connect(this.outlet.input);
      this.wall = context.state !== "running";
      // 押される前でも鳴らせることがある (前に押したことのあるサイト)。駄目なら押すまで壁時計
      void context.resume().catch(() => undefined);
      context.onstatechange = () => this.follow();

      this.worker = worker = new Worker(
        new URL("./worker.ts", import.meta.url),
        { type: "module" },
      );
      worker.onmessage = (event: MessageEvent<FromWorker>) =>
        this.receive(event.data);
      worker.onerror = () =>
        this.giveUp(
          input !== "ts-mpeg2"
            ? "再生が止まりました"
            : "MPEG-2 の再生が止まりました",
        );
      const offscreen = this.canvas.transferControlToOffscreen();
      this.send(
        {
          type: "init",
          canvas: offscreen,
          decoder: decoderBase(),
          input,
          follow: chase,
        },
        [offscreen],
      );
    } catch (error) {
      worker?.terminate();
      outlet?.destroy();
      void context?.close().catch(() => undefined);
      playbackSession(false, this);
      this.canvas.remove();
      throw error;
    }

    this.timer = setInterval(() => this.tick(), TICK);
    /*
     * **画面の切り替わりの時刻を worker へ流す。** worker は次の切り替わりの時点で出すフィールドを
     * 選ぶ (`cadence.ts`)。worker の rAF は描いたものが画面に出る速さに引っ張られるので、画面のものを使う
     */
    const onFrame = (at: number) => {
      if (this.gone) return;
      this.send({ type: "vsync", at: performance.timeOrigin + at });
      this.frame = requestAnimationFrame(onFrame);
    };
    this.frame = requestAnimationFrame(onFrame);
    document.addEventListener("visibilitychange", this.onVisibility);
    this.onVisibility();
    this.outlet.want(background);
  }

  /** 見えているかを worker へ (`visible`)。見えていない間は映像をデコードしない (放送のままの MPEG-2 のとき) */
  private readonly onVisibility = (): void => {
    const on = document.visibilityState === "visible";
    if (on) this.frameAt = 0;
    this.send({ type: "visible", on });
  };

  /** どれだけ貯めるか (秒)。**決めるのはエンコードする経路と同じ `pacing.nextTarget`** (`player/clock-live.svelte.ts`) */
  set target(seconds: number) {
    this.playout.target = seconds;
  }

  /**
   * 「再生する音」だと言うか (`playbackSession`)、`<audio>` を通すか (`Outlet.route`)。
   * バックグラウンド再生・小窓の出し入れで変わる
   */
  set background(on: boolean) {
    if (this.gone) return;
    playbackSession(on, this);
    this.outlet.want(on);
  }

  /** 音量 (%。`#lib/volume.ts`)。null は放送のまま。**消音 (`mute`) とは別**。消しても音量はそのまま */
  set volume(level: number | null) {
    this.outlet.level = level;
  }

  /** 音を鳴らせていないか (自動再生を断られた)。**押して `unmute` してもらう** */
  get blocked(): boolean {
    return this.context.state !== "running";
  }

  /** 届いたものを `offset` から渡す (`messages.ts` の `data`)。**写さずに worker へ移す** (1 局 15 Mbit/s ぶんを毎秒写さない) */
  feed(buffer: ArrayBuffer, offset: number): void {
    this.send({ type: "data", buffer, offset }, [buffer]);
  }

  /**
   * 選局し直した・録画で飛んだ。**前の局の音も映像の待ちも捨てる** (いま出ているフレームは、次が出るまで残る)。
   *
   * `from` (90 kHz。届くものの PTS の物差し。元の TS なら一周の中) を渡すと、そこから鳴らし・描き始める
   * (録画。`canvas-player.ts`)。サーバは飛び先の少し手前から流すので、手前のコマは描かずに捨て、
   * 音もそこから鳴らす。一周をまたぐかもしれないので、届いた最初のコマの近くに伸ばしてから決める
   */
  reset(from: number | null = null): void {
    this.stopAll();
    this.playout.reset();
    this.aim = from;
    this.near = null;
    this.heardAt = 0;
    this.shownAt = 0;
    this.shownCount = 0;
    this.frameAt = 0;
    this.finishing = false;
    if (!this.gone) this.resetting++;
    this.send({ type: "reset", from });
  }

  /**
   * 録画で、`at` (90 kHz。`reset` の `from` と同じ物差し) から先のコマを描かない。null で外す。`reset` でも外れる
   * (`canvas-player.ts` の `stopAt`。CM の手前で止める)
   */
  stopAt(at: number | null): void {
    this.send({ type: "stop", at });
  }

  /**
   * いま出ているフレームを隠す (映像の無い局を開いた)。**次のコマを描いたら (`shown`) また出す**。
   * フレームは worker の canvas にあって画面の側から消せないので、canvas ごと見えなくする
   */
  hide(): void {
    this.canvas.style.visibility = "hidden";
  }

  /**
   * もう届かない (録画の末尾まで読んだ)。残りを鳴らしきったら `ended`。
   *
   * **デコーダを読み終えるまでは `Playout` に伝えない。** 伝えると「末尾まで読んだのに鳴らすものが無い」が
   * `LAST_WAIT` (2 秒) 続いた時点で終わりになる。残りが短い (短い録画・末尾の近くへ飛んだ) と、読み込みの間に
   * 末尾まで読み切ってしまい、遅い回線でデコーダが 2 秒より遅れると、1 コマも出さずに「観終わった」になっていた
   */
  finish(): void {
    if (this.ready) this.playout.finish();
    else this.finishing = true;
    this.send({ type: "end" });
  }

  /**
   * 音声を選ぶ。**再エンコードにならない**。元の TS には全部の音声が入っているので、
   * どれをデコードするか (worker) と、デュアルモノのどちら側を両耳へ配るか (ここ) を変えるだけ
   */
  selectAudio(stream: number, side: AudioSide): void {
    this.side = side;
    this.send({ type: "audio", index: stream });
  }

  /**
   * 止める。**再開は放送の今から** (MPEG-2 では遡れるだけ持っていない。stream.md#放送そのままmpeg-2を送る)。
   * 追っかけ (`follow`) は止めた所から (`playout.ts`)
   */
  pause(): void {
    this.playout.hold(this.now());
    this.stopAll();
    this.tellClock();
    if (!this.gone) this.outlet.hold(true);
  }

  resume(): void {
    this.playout.resume();
    this.frameAt = 0;
    this.send({ type: "resume" });
    if (!this.gone) this.outlet.hold(false);
  }

  /** 音を消す。**消すのは音量の前の GainNode**。`<audio>` を通していてもいなくても同じ所で効く */
  mute(): void {
    this.gain.gain.value = 0;
  }

  /** 音を出す。**押されて呼ばれる**。自動再生で断られていても、ここなら鳴らせる (`<audio>` も) */
  unmute(): void {
    this.gain.gain.value = 1;
    void this.context.resume().catch(() => undefined);
    if (!this.gone) this.outlet.route();
  }

  /** いま出している PTS (秒、伸ばしたもの)。**鳴らしていなければ null** */
  get position(): number | null {
    const at = this.clock();
    return at === null ? null : at.pts / CLOCK;
  }

  /** 届いた音の端 (PTS の秒、伸ばしたもの)。放送に対する遅れを測るのに使う (`live-adapt.ts` の `LagMeter`)。まだ無ければ null */
  get edge(): number | null {
    const newest = this.playout.newest;
    return newest === null ? null : newest / CLOCK;
  }

  /** 手元にあと何秒ぶん持っているか (エンコードする経路の `buffered.end - currentTime`) */
  get lead(): number {
    return this.playout.lead(this.now());
  }

  get playing(): boolean {
    return this.playout.playing;
  }

  /** 放送の PTS (90 kHz、一周の中) を、いま出しているものの近くへ伸ばす。**字幕と時計の通知用** */
  unwrap(pts: number): number {
    return this.near === null ? pts : unwrap(pts, this.near);
  }

  /**
   * いま出しているコマを 1 枚 (切り抜き)。**映像は worker の canvas にある**ので、
   * リクエストして返してもらう。返事が来ない (worker が詰まっている) ときは打ち切って null。
   * `size` を付けると worker の中で縮めたものが返る (アンビエントモード)
   */
  grab(size?: GrabSize): Promise<ImageBitmap | null> {
    if (this.gone) return Promise.resolve(null);
    const id = ++this.grabbed;
    return new Promise((resolve) => {
      const timer = setTimeout(() => settle(null), GRAB_WAIT);
      const settle = (bitmap: ImageBitmap | null) => {
        clearTimeout(timer);
        this.grabs.delete(id);
        resolve(bitmap);
      };
      this.grabs.set(id, settle);
      this.send(
        size === undefined ? { type: "grab", id } : { type: "grab", id, size },
      );
    });
  }

  /**
   * 小窓 (PiP) へ出す映像ストリーム。**Chrome は worker が描いたコマを直に書き込む**
   * (`MediaStreamTrackGenerator`。`worker.ts` の `toPip`)。canvas の画面への更新から取る
   * (`captureStream`) と、窓が隠れて画面の更新が止まったとき映像も止まる。
   *
   * 書き込む API が無い Safari は `captureStream` (iPhone で小窓に出せている)。
   * Firefox はどちらも無い (worker に渡した canvas からはストリームを取れない) ので null
   */
  pipStream(): MediaStream | null {
    const Generator = (
      globalThis as {
        MediaStreamTrackGenerator?: new (init: {
          kind: "video";
        }) => MediaStreamTrack & { writable: WritableStream<VideoFrame> };
      }
    ).MediaStreamTrackGenerator;
    try {
      if (typeof Generator === "function") {
        const generator = new Generator({ kind: "video" });
        this.send({ type: "pip", writable: generator.writable }, [
          generator.writable,
        ]);
        return new MediaStream([generator]);
      }
      return this.canvas.captureStream();
    } catch {
      return null;
    }
  }

  /** 小窓へ書き込むか (`pipStream` の直に書き込む経路だけ)。出していない間は写さない */
  pipFlow(on: boolean): void {
    this.send({ type: "pipFlow", on });
  }

  destroy(): void {
    if (this.gone) return;
    this.gone = true;
    for (const settle of [...this.grabs.values()]) settle(null);
    clearInterval(this.timer);
    cancelAnimationFrame(this.frame);
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.stopAll();
    this.worker.terminate();
    this.outlet.destroy();
    void this.context.close().catch(() => undefined);
    playbackSession(false, this);
    this.canvas.remove();
  }

  private send(message: ToWorker, transfer: Transferable[] = []): void {
    if (!this.gone) this.worker.postMessage(message, transfer);
  }

  private giveUp(reason: string, slow?: string): void {
    if (this.gone) return;
    this.events.gaveUp(reason, slow);
  }

  private receive(message: FromWorker): void {
    // 前の局・飛ぶ前の通知 (`resetting`)
    if (
      this.resetting > 0 &&
      (message.type === "audio" ||
        message.type === "shown" ||
        message.type === "full")
    )
      return;
    switch (message.type) {
      case "reset":
        this.resetting--;
        break;
      case "audio": {
        if (this.heardAt === 0) this.heardAt = Date.now();
        this.heard++;
        const chunk: AudioChunk = message;
        this.near = message.pts;
        if (this.aim !== null) {
          this.playout.aim(unwrap(this.aim, message.pts));
          this.aim = null;
        }
        const scheduled = this.playout.push(chunk, this.now());
        if (scheduled !== null) this.play(scheduled);
        break;
      }
      case "ready":
        this.ready = true;
        if (this.finishing) {
          this.finishing = false;
          this.playout.finish();
        }
        break;
      case "shown":
        this.shownAt = Date.now();
        // 映像の無い局で隠した canvas を、映像のある局の 1 枚目で出し直す (`hide`)
        this.canvas.style.visibility = "";
        this.events.shown();
        break;
      case "size":
        // 映像の縦横比。枠 (`PlayerStage`) がこれを読んで、同じ縦横比になる
        this.canvas.dataset["aspect"] = `${message.width} / ${message.height}`;
        break;
      case "stats":
        // 描いたコマ数が進んだ時刻 (`frameAt`)。音は進むのにコマが増えなければ、映像だけ止まっている。
        // 数は選局し直しても 0 に戻らないので、この選局の 1 枚目 (`shownAt`) を描くまでは進んだことにしない
        if (this.shownAt > 0 && message.shown > this.shownCount)
          this.frameAt = Date.now();
        this.shownCount = message.shown;
        this.dropped = message.dropped;
        this.decodeMs = message.p95;
        this.thinned = message.thinned;
        /*
         * **外から読めるように出しておく。** 映像は worker の canvas にあって、画面の側からは
         * 画素を読めない。描いたコマ数とデコードできた音のコマ数が進んでいれば、変換しない経路は動いている
         * (E2E が見る。手元で切り分けるときも DevTools で読める)
         */
        this.canvas.dataset["shown"] = String(message.shown);
        this.canvas.dataset["audio"] = String(this.heard);
        this.canvas.dataset["thinned"] = String(message.thinned);
        break;
      case "fail":
        this.giveUp(message.reason, message.slow);
        break;
      case "full":
        if (!this.gone) this.events.full();
        break;
      case "frame": {
        const settle = this.grabs.get(message.id);
        // 待ちきれずに打ち切ったあとに届いたもの。持たずに捨てる
        if (settle === undefined) message.bitmap?.close();
        else settle(message.bitmap);
        break;
      }
    }
  }

  /** 時計の秒。**音が鳴っていれば音の時間、鳴らせなければ壁時計** */
  private now(): number {
    return this.wall ? performance.now() / 1000 : this.context.currentTime;
  }

  /**
   * いま耳に届いている PTS と、それが届いた時刻 (performance の ms)。
   * **音の時間は「いま予約している位置」なので、出口までの遅れを引く** (`getOutputTimestamp`)
   *
   * **`<audio>` を通している間は、引くものを差し替える** (`Outlet.route`)。音は組んだその場でストリームに
   * 乗るので、ページの出口の遅れ (`baseLatency + outputLatency`) は掛からず、`<audio>` の
   * 出口の遅れ (`STREAM_OUT`) が掛かる。滑らかさは `getOutputTimestamp` の組のまま使い、
   * PTS をその差だけずらす (負なら後ろへ)。`<audio>` から直に戻した直後は、直の音を遅らせている (`Outlet.lag`) ので、そのぶん後ろへずらす
   */
  private clock(): { pts: number; at: number } | null {
    if (this.wall) {
      const at = performance.now();
      const pts = this.playout.position(at / 1000);
      return pts === null ? null : { pts, at };
    }
    const page =
      (this.context.baseLatency || 0) + (this.context.outputLatency || 0);
    const ahead = this.outlet.through ? page - STREAM_OUT : -this.outlet.lag;
    const stamp = this.context.getOutputTimestamp();
    const contextTime = stamp.contextTime ?? 0;
    if (contextTime > 0 && stamp.performanceTime !== undefined) {
      const pts = this.playout.position(contextTime + ahead);
      return pts === null ? null : { pts, at: stamp.performanceTime };
    }
    const latency = this.outlet.through ? STREAM_OUT : page + this.outlet.lag;
    const pts = this.playout.position(this.context.currentTime - latency);
    return pts === null ? null : { pts, at: performance.now() };
  }

  private tellClock(): void {
    const at = this.clock();
    this.send(
      at === null
        ? { type: "clock", pts: null, at: 0 }
        : { type: "clock", pts: at.pts, at: performance.timeOrigin + at.at },
    );
  }

  private tick(): void {
    const decided = this.playout.tick(this.now());
    const { kind } = decided;
    if (kind === "stall" || kind === "jump" || kind === "end") this.stopAll();
    if (decided.kind === "start" || decided.kind === "jump")
      for (const scheduled of decided.schedule) this.play(scheduled);
    if (kind === "stall") this.events.stalled();
    else if (kind === "end") this.events.ended();
    this.tellClock();
    // 映像は出ているのに音が来ない。**音の出ない MPEG-2 より、エンコードしたもののほうがいい**
    if (
      this.shownAt > 0 &&
      this.heardAt === 0 &&
      Date.now() - this.shownAt > NO_AUDIO
    ) {
      this.giveUp("音声を再生できません");
    }
  }

  /**
   * 時計を替える。**鳴っている位置はそのまま。** 自動再生の許可が出たら音へ、音が止められたら
   * (出口が外れた・OS に止められた) 壁時計へ。止まった音の時計に映像まで付いて止まらないように
   */
  private follow(): void {
    const wall = this.context.state !== "running";
    if (this.gone || wall === this.wall) return;
    const position = this.playout.position(this.now());
    this.wall = wall;
    if (wall) this.stopAll();
    for (const scheduled of this.playout.rebase(position, this.now()))
      this.play(scheduled);
  }

  private play(scheduled: Scheduled<AudioChunk>): void {
    if (this.wall) return;
    const { chunk } = scheduled;
    const frames = chunk.planes[0]?.length ?? 0;
    if (frames === 0) return;
    const buffer = this.context.createBuffer(2, frames, chunk.sampleRate);
    /*
     * **3ch 以上 (5.1ch など) は ffmpeg の `-ac 2` と同じ係数で 2ch に下げる** (`downmix.ts`)。
     * **デュアルモノは片側を両耳へ** (エンコードする経路の `pan` と同じ)。デュアルモノは 2ch なので、2ch のときだけ見る
     */
    const [left, right] = downmix(chunk.planes, chunk.layout);
    const dual = chunk.planes.length === 2;
    const [l, r] =
      dual && this.side === "main"
        ? [left, left]
        : dual && this.side === "sub"
          ? [right, right]
          : [left, right];
    buffer.copyToChannel(l as Float32Array<ArrayBuffer>, 0);
    buffer.copyToChannel(r as Float32Array<ArrayBuffer>, 1);
    const node = this.context.createBufferSource();
    node.buffer = buffer;
    node.connect(this.gain);
    node.onended = () => this.nodes.delete(node);
    const when = this.seam.place(
      scheduled.when,
      frames / chunk.sampleRate - scheduled.offset,
    );
    node.start(when, scheduled.offset);
    this.nodes.add(node);
  }

  private stopAll(): void {
    this.seam.reset();
    for (const node of this.nodes) {
      try {
        node.stop();
      } catch {
        // まだ始まっていない・もう終わっている
      }
    }
    this.nodes.clear();
  }
}

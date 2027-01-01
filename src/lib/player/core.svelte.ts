/**
 * **再生の核 (ライブと追っかけ)。WebSocket で受けて MSE へ流す。**
 *
 * 層は 4 つに分けてある (docs/architecture.md「再生の層」)。
 *
 * - 出どころ (Feed) … `player/feed-live.ts` の `LiveFeed`。チケット・接続・指示・届いた塊の読み分け・受け取りの速さ
 * - 時間の軸 (Clock) … ライブは `player/clock-live.svelte.ts` の `LiveClock` (放送の今へ寄せる)、追っかけは `player/clock-chase.svelte.ts` の `ChaseClock`
 * - 描く先 (Sink) … MSE は `player/mse-sink.ts`、canvas は `player/canvas-sink.ts` (`raw/engine.ts`)
 * - 核 (ここ) … 状態と操作、届いたものの使い方 (`useFrame`)、段の制御 (`adapt`・`act`)、断り書き (`note`)、字幕とデータ放送の受け口、配線に渡すもの (`PlaybackTarget`)
 *
 * MSE は取ってこない。`appendBuffer()` に渡すバイト列をどこから持ってくるかはこちら次第で、denpa は WebSocket から受ける
 * ([stream.md](../../../docs/stream.md#websocket-プロトコル))。いつ足して、どこより前を捨てるかはここが決めて渡す。
 * 放送のまま (MPEG-2) と互換モードは、MSE の代わりに `raw/engine.ts` へ流して canvas に描く (下の「変換せずに送る経路」)。
 */

import { resolve } from "$app/paths";
import type { ResponseMessage } from "@danything/arib/bml-protocol";
import type { CaptionPage } from "@danything/arib/caption-text";
import { CLOCK } from "@danything/arib/pes";
import { untrack } from "svelte";

import {
  ADAPT_NOTE,
  type AdaptDecision,
  adaptNote,
  GRACE,
  HOLD as ADAPT_HOLD,
  PROBE_START,
  RungAdapter,
  type Step,
  stepOrder,
  SWITCH_NOTE,
} from "#lib/adapt.js";
import { type AudioTrack, broadcastTrack } from "#lib/arib.js";
import { canvasVideo, driveNoticeSeen } from "#lib/canvas-video.js";
import {
  closingOnTune,
  tunedCloses,
  wantsData,
} from "#lib/components/player/data-receive.js";
import {
  capStep,
  DATA_SAVER_KEY,
  saverTop,
  storedDataSaver,
} from "#lib/components/player/data-saver.js";
import { eachFrame } from "#lib/components/player/frames.js";
import { inPictureInPicture } from "#lib/components/player/pip.svelte.js";
import {
  DecodeLag,
  SLIP_MOST,
  slipHidden,
  unslipper,
} from "#lib/components/player/unslip.js";
import { writeCookie } from "#lib/cookie.js";
import {
  BroadcastHevcMemory,
  broadcastHevcPlayable,
  browserHevcProbe,
} from "#lib/hevc-4k.js";
import { read, write } from "#lib/keep.js";
import {
  answersTo,
  holdsDown,
  LagMeter,
  PROBE_GIVE_UP,
  probeBytes,
  probeRate,
  replacesWarning,
  RESTARTING_MOST,
  retryAfterMs,
  servedStep,
  type SettledStep,
  settleStep,
  stepFields,
  STUCK_LEAST,
  videoFrozen,
} from "#lib/live-adapt.js";
import {
  autoCodec,
  type BroadcastCodec,
  broadcastFormat,
  formatLabel,
  keptChoice,
  type LiveChoice,
  type LiveFormat,
  shownCodec,
} from "#lib/live-choice.js";
import { liveTuner, pinnedTuner } from "#lib/live-tuner.svelte.js";
import {
  type CaptionTrack,
  CHASE_EDGE,
  codecsFor,
  type Command,
  type HybridcastLink,
  LAST_COOKIE,
  LIVE_CODECS,
  type LiveCodec,
  mseType,
  type Notice,
  type Tuned,
  type YieldedRecording,
} from "#lib/live.js";
import { msePlayable, probeAv1 } from "#lib/mse-playable.js";
import { autoplay } from "#lib/player/autoplay.js";
import { fallBackTo, openCanvas } from "#lib/player/canvas-sink.js";
import { CaptionLayer } from "#lib/player/captions.svelte.js";
import { ChaseClock } from "#lib/player/clock-chase.svelte.js";
import { LiveClock } from "#lib/player/clock-live.svelte.js";
import { DataLayer, HOLD_DATA } from "#lib/player/data.svelte.js";
import {
  LiveFeed,
  type LiveFrame,
  type LiveSocketEvents,
} from "#lib/player/feed-live.js";
import {
  liveHandoff,
  spareOffset,
  type StreamClock,
} from "#lib/player/live-handoff.js";
import {
  emptyVideo,
  type MseSink,
  mseSink,
  type Still,
} from "#lib/player/mse-sink.js";
import { Note } from "#lib/player/notes.svelte.js";
import type { RawEngine } from "#lib/raw/engine.js";
import type { GrabSize, RawInput } from "#lib/raw/messages.js";
import {
  type CanvasSupport,
  canvasSupport,
  rawUnsupported,
} from "#lib/raw/support.js";
import { type Pace } from "#lib/rungs.js";
import { KeyGate } from "#lib/ts/key-gate.js";
import {
  type PickedMediaSource,
  pickMediaSource,
} from "#lib/ts/media-source.js";
import { pacing, steeringWhen } from "#lib/ts/pacing.js";
import { aheadOf, StreamRetry } from "#lib/ts/playback.js";
import { MAX_LEVEL } from "#lib/volume.js";

type LiveState = "idle" | "connecting" | "playing" | "error";
type TunedNotice = Extract<Notice, { type: "tuned" }>;

/**
 * 遅れて見られる長さ (秒)。**止めている間も受け取り続けるので、上限が要る。**
 *
 * ブラウザが抱えられる量には上限があり、超えると `appendBuffer` が失敗する。
 * 5 分あれば、電話に出て戻ってくるくらいは追いつける。
 */
const KEEP = 300;
/**
 * 抱えてよい量 (バイト)。時間だけで切ると、ビットレートの高い映像 (H.264 は実測 35.9 Mbit/s。5 分で 1.3 GB) で
 * ブラウザの上限を超え、`QuotaExceededError` からあと映像が出なくなる。時間とバイト数の小さいほうで切る
 */
const BUDGET = 120 * 1024 * 1024;
/** 戻れる幅の下限 (秒)。ここまで縮めても足りないなら、そもそも抱えられない */
const KEEP_LEAST = 20;
/**
 * 刈った所から再生位置を移す先までの幅 (秒。`trim`)。
 *
 * 移すのはライブで、再生位置が刈った所より前に残っていたときだけ。ちょうどに置くと、まだ捨て終えていないところを読みに行く。数秒あれば
 * 押し戻し (`pacing` の詰め) にも足りる
 */
const AFTER_CUT = 2;
/**
 * 映した 1 枚ごとにバッファを見るときの、`pace` を回す間隔 (ms)。**塊が届かない間も止まる前に手を打つ。**
 *
 * 塊を足し終えたとき (`settled`) だけでは、空いている間に何もできない。空きの途中で遅くし始めれば、終わりまで持つことがある
 */
const PACE_EVERY = 250;
/** 画面を離れて止めた試しのデータの印 (`AbortController.abort` の理由)。上限の時間で止めたものとは違い、測った値に使わない */
const LEFT = "left";
/**
 * 前のフレームを貼っておく上限 (ms)。**次が出なくても、いつかは剥がす。**
 *
 * 貼りっぱなしにすると、選局に失敗したときに「前のチャンネルが止まっている」
 * 画面が残る。壊れているのに動いて見えるのがいちばん悪い
 */
const HOLD_MOST = 6_000;
/** 番組が替わって作り直す (`restart`) のが、これより短い間に続いたら待つ (ms) */
const RESTART_CALM = 30_000;
/** 追っかけで作り直したあと、手元がこれ (秒) を切ったらリクエストし直す (`resumeChase`) */
const RESUME_LEFT = 0.3;
/** 手元を見る間隔 (ms。`resumeChase`) */
const RESUME_EVERY = 250;
/** 手元が残ったまま位置がこれ (ms) だけ進まなければ、観終えるのを待たずにリクエストし直す (`resumeChase`) */
const RESUME_STUCK = 3_000;
/**
 * canvas で、描いたコマ数がこれだけ増えなければ映像だけ止まっていると見る (ms。`stuckNow`)。RawEngine は描いたコマ数を
 * 1 秒ごとにしか知らせないので、`<video>` の `STUCK_LEAST` (0.5 秒) より長くとる
 */
const CANVAS_FROZEN = 1_500;
/**
 * 互換モードの追っかけで、抱えきれずに受け取るのをやめたあと、手元がこれを切ったらリクエストし直す (秒)。
 * 読み直し (ffmpeg の立ち上がりとキーフレーム待ち) は 1 秒ほどなので、尽きる前に間に合う
 */
const REFILL = 5;
/**
 * 映像が出せるようになるのを待ってよい上限 (ms)。
 *
 * **貯まっただけでは始めない** (`canStart`)。それでも `readyState` が上がって
 * こないことはある (映像の無い放送・デコードに失敗) ので、待ちきりにはしない
 */
const START_WAIT = 1_500;
/** 再生位置がキーフレームに着いたとみなす幅 (秒。`pace`)。ブラウザが時刻を丸めるぶん */
const KEY_SLACK = 0.001;
/**
 * 段を上げ下げするかを決める間隔 (ms。`adapt`)。`adapt.ts` の数え方 (バッファが 2 秒減り続けた・`pace` が 2 回続けて伸びた)
 * を細かく読めて、塊ごと (毎秒 20 個) には回さない
 */
const ADAPT_EVERY = 500;
/**
 * **繋ぎ直して `tuned` が来てから、回線が細いとして段を下げない間 (ms)** (`act`)。サーバの入れ替え (`restarting`) や切れた接続の
 * 前後は届かない間ができ、新しいサーバは起動の直後に忙しい。それを回線の細さに数えて下げ、下げた段のまま観続けていた
 */
const HOLD_AFTER_RECONNECT = 30_000;
/** 接続が切れる前のこの間 (ms) に回線が細いとして下げていたら、下げる前の段で繋ぎ直す (`ws.onclose`)。切れる前の止まりは回線の細さとは限らない */
const UNDO_BEFORE_CLOSE = 10_000;
/** 0.1 秒刻みに丸める (画面に出す値。細かく書き換えて描き直させない) */
const tenth = (value: number): number => Math.round(value * 10) / 10;

/** 裏で用意している段の様子を見る間隔 (ms。`tickSpare`)。表の 1〜2 コマごと */
const SPARE_EVERY = 50;
/**
 * 裏で用意している段に、これだけ (ms) たっても入れ替えられなければやめて、リクエストし直す (`stageStep`)。
 * 変換の立ち上がり (1〜2 秒) とキーフレーム待ちに足り、上げた段が映るのを待つ上限 (`PROBE_START`) の倍ほど
 */
const LIVE_HANDOFF_GIVE_UP = 12_000;

/**
 * 見ている局を覚える。置き場は cookie 1 つで、読むのはサーバ (`LAST_COOKIE` の説明)。
 * 音声も覚える。番組が変わって無くなっても、サーバは主音声を選ぶ (`arib.pickTrack`)。
 * 形式は**メニューで選んだもの** (`choice`) を覚え、自動で決まった形式は覚えない (開いた場所で変わる)
 */
function remember(target: Tuned, choice: LiveChoice): void {
  const value = encodeURIComponent(
    JSON.stringify({
      channelType: target.channelType,
      channel: target.channel,
      serviceId: target.serviceId,
      // データ放送が選んだ音声 (`N:es`) は覚えない。次に開いたときは、データ放送が選び直すまでふだんの音声
      ...(target.audio === undefined ||
      broadcastTrack(target.audio) !== undefined
        ? {}
        : { audio: target.audio }),
      choice,
    }),
  );
  // パスは接頭辞込み (`cookie.writeCookie`)
  writeCookie(LAST_COOKIE, value, resolve("live"));
}

export interface PlaybackOptions {
  /**
   * 運転中の注意を見せて、「了解」を待つ (互換モード。`canvas-video.ts`)。
   * **まだ見せていない端末で、canvas で描く前に 1 回だけ呼ぶ。** 押されるまで再生を始めない
   */
  confirm?: () => Promise<void>;
  /**
   * コーデックのメニューで選んでいるもの (`#lib/live-choice.ts`)。ライブは覚えている選択 (`LAST_COOKIE`。読むのはサーバ)、
   * 追っかけは覚えないので省く (自動)
   */
  choice?: LiveChoice;
  /** 開いた名前が家の中か (サーバが決める。`server/viewing.ts`)。「自動」の形式を決めるのに使う */
  indoor?: boolean;
  /**
   * ライブで H.265 を出せるか (GPU に載るか、ソフトウェアで段 0 を流せるとき。サーバが決める。`server/viewing.ts`)。
   * 追っかけは渡しても使わない (段 0 の追っかけは H.265 を出さない。段を下げた変換はサーバが `playable` から選ぶ)
   */
  hevc?: boolean;
  /**
   * その場でエンコードできるコーデック (GPU に載るものが先で、それぞれの中は AV1 → H.265 → H.264 の順。サーバが決める。`server/viewing.ts` の `liveCodecs`)。
   * コーデックのメニューには、この先頭から端末で再生できるものを 1 つだけ並べる (`menuCodec`)。省くと H.264 だけ
   */
  liveCodecs?: readonly LiveCodec[];
  /**
   * 4K の局でその場でエンコードできるコーデック (サーバが決める。`server/viewing.ts` の `uhdCodecs`)。4K の局では `liveCodecs` の代わりに
   * 使う (`encodable`)。4K の局はソフトウェアの AV1 を使わないので、`liveCodecs` と違うことがある。省くと H.264 だけ
   */
  uhdCodecs?: readonly LiveCodec[];
}

export interface PlaybackCoreOptions extends PlaybackOptions {
  /** データの出どころ (`player/feed-live.ts`)。WebSocket の接続と受け取りの速さを持つ */
  feed: LiveFeed;
}

/**
 * **再生の核。** 状態と操作、段の制御 (`adapt`・`act`)、断り書き (`note`)、配線に渡すもの (`PlaybackTarget`) を持つ。
 * 届いたものは `feed` から受け、時間の軸はライブなら `LiveClock`、追っかけなら `ChaseClock` (`openChase` で替わる)。
 * MSE は `player/mse-sink.ts`、canvas は `player/canvas-sink.ts` に描く。入口は `live-player.svelte.ts`
 */
export function playbackCore(options: PlaybackCoreOptions) {
  const { feed } = options;
  let state = $state<LiveState>("idle");
  let message = $state("");
  let tuned = $state<Tuned | null>(null);
  /** 音を消しているか (押して消した・自動再生を断られた) */
  let silenced = $state(false);
  /**
   * 手元に貯めている長さ (秒)。**受け取った最後のフレームと、いま映しているフレームの差**
   * (`buffered.end - currentTime`。放送との差は `fromAir`)。ここが遅延の大半で、
   * エンコード方式より効く。出しているのは、詰まりが増えていないかを見ながら詰めていくため
   */
  let delay = $state<number | null>(null);
  /** 止めているか。**押して止めた間も受け取り続ける** */
  let paused = $state(false);
  /**
   * 消音の自動再生も断られて止めている (`play`)。押されたら、ライブは放送の今から鳴らす (`toggle`)。
   * まだ何も映していないので、止めた所から見せるものが無い
   */
  let autoplayRefused = false;
  /**
   * 止めている間に抱えきれなくなって、受け取ったぶんを捨てたか。そのまま再生しても数秒で
   * 行き止まりになるので、押されたら取り直す (`toggle`)
   */
  let starved = false;
  /** 放送の今に張り付いているか。離れていれば「ライブへ」を出す */
  let live = $state(true);
  /**
   * 追っかけ再生か (わざと遅れて見ている)。止めたときと、シークバーを後ろへ戻したときに立つ。
   * 立っている間は放送の今を追いかけず、選ばれた速さで進む。追いついたら自分で外れる
   */
  let chasing = $state(false);
  /** 追っかけ中の速さ。ライブに戻れば 1 に戻す */
  let speed = $state(1);
  /** 放送の今へ寄せる時間の軸 (`player/clock-live.svelte.ts`)。どれだけ貯めるかと、その下限・届く間隔を持つ */
  const pacer = new LiveClock();
  /** どこまで戻れて、いまどこにいるか (シークバー。0.1 秒刻み) */
  let oldest = $state(0);
  let newest = $state(0);
  let position = $state(0);
  /**
   * いまの位置から先に、切れ目なく読み込んでいる長さ (秒。追っかけのシークバー)。
   * `delay` は最後の区間の終わりまでで、再生していない間は null。こちらは飛んだ先の手前で切れたら
   * そこまでにし、止めている間も出す (止めている間も受け取り続けて伸びるのを見せる)
   */
  let loadedAhead = $state<number | null>(null);
  /** 選べる音声。1 つしか無ければ画面は切り替えを出さない */
  let audios = $state<AudioTrack[]>([]);
  /** いま鳴らしている音声 (`AudioTrack.id`) */
  let audio = $state("");
  /** いまエンコードしてもらっているコーデック。**サーバが返してきたものを持つ** */
  let codec = $state<LiveCodec>("h264");
  /**
   * コーデックのメニューで選んだもの。**リクエストする形式の元**で、実際の形式は選ぶたびに決める (`pickFormat`)。
   * 自動なら端末と開いた場所に合わせ (`autoCodec`)、選んだものは家の中でも外でもそのまま使う。
   * 覚えていたエンコードするものがメニューに並んでいなければ、自動として扱う (`inUse`。値は書き換えない)
   */
  let choice = $state<LiveChoice>(options.choice ?? "auto");
  /**
   * データセーバー (`components/player/data-saver.ts`)。オンの間は「自動」として扱い (`inUse`)、段 3 より上げない (`askedNow`)。
   * **組むときに読む。** 開いた直後の選局 (`routes/live` の `onMount`) が `$effect` より先に走るので、`$effect` で読むと最初の指示に間に合わない。
   * サーバで組むときは読めずにオフ (`keep.read`) で、画面で組み直すときに読む
   */
  let dataSaver = $state(storedDataSaver(read(DATA_SAVER_KEY)));
  /** AV1 を受け取れなかった (`start`)。**この画面を開いている間は**自動で AV1 を選ばない。選び直せば試し直す */
  let av1GaveUp = false;
  /**
   * H.265 を受け取れなかった (`start`)、またはサーバが GPU でエンコードできずに失敗した (`error`)。AV1 と同じく、
   * **この画面を開いている間は**自動で H.265 を選ばない。選び直せば試し直す。放送の HEVC の詰め替えは型ごとに覚える (`broadcastHevc`)
   */
  let hevcGaveUp = false;
  /**
   * 断り書き。失敗ではないが、リクエストされたとおりにできなかったとき (AV1 を出せないので次の形式に切り替えた・
   * サーバの `notice`)。`message` と違って選局では消さない。戻した先が映り始めても理由を読めるように。
   * かわりに出してから決まった長さで引っ込める (`note`)。引っ込めたあとも、切り替えた先はメニューの行 (「自動 (H.264)」) に残る
   */
  const warning = new Note();

  /*
   * ---- 回線に合わせて段を上げ下げする ([stream.md](../../../docs/stream.md#ライブと追っかけの画面)) ----
   *
   * 決めるのは `adapt.ts` の `RungAdapter` で、ここは測った値を渡し、決まった段でリクエストし直すだけ (`adapt`)。
   * 段を動かすのは**メニューで「自動」を選んでいるときだけ**。段 0 は自動で決まった形式 (家の中なら MPEG-2) で、
   * 段 1〜3 はサーバが選んだコーデックの変換、`audio` は音声だけ。互換モード (canvas に描くエンコードしたもの) でも同じに動かし、
   * サーバには canvas に描けるコーデックだけを渡す (`playable`。H.265 は描かない)。デコードが間に合うかは `raw/budget.ts` が決め、
   * 回線とは混ぜない
   */
  /** いま再生中の段 (`tuned` の答え)。メニューの「自動 (H.264 540p)」に出す */
  let served = $state<Step>(0);
  /** リクエストする段。局を変えても、追っかけのシークでも持ち越す */
  let asked: Step = 0;
  /** `asked` を答えの段に合わせた記録 (`settleStep`)。リクエストし直したら null */
  let matched: SettledStep | null = null;
  /** サーバが入れ替えで止まると知らせてきた時刻 (`restarting`)。繋ぎ直すまで、回線が細いとして下げない (`live-adapt.holdsDown`)。来ていなければ null */
  let restartingAt: number | null = null;
  /** 切れた接続を繋ぎ直している。次の `tuned` から `HOLD_AFTER_RECONNECT` の間は下げない */
  let rejoining = false;
  /** この時刻 (ms) までは、回線が細いとして下げない (`HOLD_AFTER_RECONNECT`) */
  let holdDownUntil = 0;
  /** 最後に回線が細いとして下げたとき (下げる前の段と時刻)。切れる直前なら取り消す (`UNDO_BEFORE_CLOSE`) */
  let lastDown: { from: Step; at: number } | null = null;
  /**
   * いま開いているのが映像の無い局・録画か (`tuned` の `video` が false)。サーバは音声だけを送るので、段を動かさず (`adapt`)、
   * 音声だけになったことを段の切り替えにも数えない (`asked` は局を替えたときのために持ち越す)
   */
  let videoless = false;
  /** 選局したエージェントのカードの番号 (`card`)。データ放送の `getIRDID` に渡す。局を替えたら null に戻す */
  let cardId = $state<string | null>(null);
  /** 映像の無い局でデータ放送を自動で開いたか。閉じたあとに開き直さない。局を替えたら (`tune` の `keepList` が false) 下ろす */
  let openedVideoless = false;
  const adapter = new RungAdapter();
  /** 放送に対する遅れの伸び (`AdaptSample.lag`)。リクエストし直すたびに測り直す */
  const lagMeter = new LagMeter();
  /** 測った回線の速さ (`AdaptSample.capacity`。`probeLink`)。まだ測っていなければ null */
  let capacity: { bps: number; at: number } | null = null;

  /**
   * 最初のコマを映した (`at` は `performance.now()`)。`startup` の内訳を 1 行出す。video の経路は映した 1 枚、canvas の経路は
   * 新しい局の 1 枚目を描いたとき (`RawEvents.shown`)。
   *
   * **`tuned` が届く前に来たものは前の局のコマなので数えない。** 繋がっている接続で局を替えると、`tuned` が届くまで
   * 前の局を映し続けている (canvas の経路では前の局のまま動いていて、10〜38 ms で出ていた)
   */
  function reportStartup(at: number): void {
    if (startup?.tuned === undefined) return;
    const ms = (value?: number) =>
      value === undefined ? "-" : `${Math.round(value)}ms`;
    const ticket =
      startup.ticket === "page" ? "ページから" : ms(startup.ticket);
    console.info(
      `[live] 開くまで チケット ${ticket} / 繋がる ${ms(startup.open)} / tuned ${ms(startup.tuned)} / 最初のバイト ${ms(startup.bytes)} / 最初のコマ ${ms(at - startup.at)}`,
    );
    startup = null;
  }
  /** いまの MediaSource に流しているエンコード方式。`<video>` がエラーになったら、これをやめる (`onMediaError`) */
  let mseCodec: LiveCodec | null = null;
  /** 最後にコマが映った時刻 (`performance.now`。`stuckNow`)。測れない・選局し直したあとまだ映っていなければ 0 */
  let lastFrameAt = 0;
  /**
   * 開いてから最初のコマまでの内訳 (ms。`begin` を呼んだ時点から)。最初のコマを映したときに 1 行だけコンソールに出す。
   * 選局の遅さが端末・サーバ・エージェントのどこにあるかを、エージェントの記録 (`TunerPool` の「同期・送り出し」) と突き合わせて割るため
   */
  let startup: {
    at: number;
    /** チケットを受け取った。ページを組むときに受け取ったもの (`takePageTicket`) を使ったときは `page` */
    ticket?: number | "page";
    open?: number;
    tuned?: number;
    /** `tuned` のあとで、元の TS の最初の塊が届いた (前の局の残りを数えない) */
    bytes?: number;
  } | null = null;
  /** 次の選局で繋ぎ直すか (足りなくて下げるとき。`tune`) */
  let freshSocket = false;
  /** 取っている最中の試しのデータを止める (`probeLink`)。取っていなければ null */
  let probing: AbortController | null = null;
  /** この時刻 (ms) までは試しのデータを取らない (サーバに回数の制限で断られたとき。`probeLink`) */
  let probeAfter = 0;
  /** 上げた段をリクエストした時刻と、上げる前の段。映り始めるまで (`adapt` の `PROBE_START`) */
  let upAsk: { from: Step; at: number } | null = null;
  /** `<video>` が先を持たなくなった時刻 (`stuckNow`) */
  let starvedSince: number | null = null;
  /** 最後に届いた `pace` (`AdaptSample.pace`)。届くたびに新しいオブジェクトにする */
  let lastPace: Pace | null = null;
  /** リクエストしてから `tuned` が来るまで。この間は段を決めない (前の段のストリームを新しい段として測ってしまう) */
  let awaiting = false;
  /** 詰まっているか。`<video>` は `waiting` から `playing` まで、canvas は詰まった次の刻みまで (`adapt`) */
  let stuck = false;
  /** 段を下げた変換を GPU で出せず、サーバがソフトウェアでも出さなかったコーデック (AV1・H.265)。段を下げるときの `playable` から外す */
  const rungOff = new Set<LiveCodec>();
  /** `encode`・`pinned` の断り書きと、最後に出した時刻。その状態が `ADAPT_HOLD` のあいだ来なければ消す */
  let standing: { text: string; at: number } | null = null;
  /** 段を決める刻み (`ADAPT_EVERY`)。最初の選局で入れ、画面を離れたら止める */
  let adaptTimer: ReturnType<typeof setInterval> | null = null;

  /** 前のフレームを貼っているか。**次のフレームが出るまでの黒を埋める** */
  let holding = $state(false);
  /**
   * データ放送の受け口 (`player/data.svelte.ts`。観る画面と同じ)。出すか (テレビの d ボタン) と、自動で受信するか
   * (データ放送のボタンの長押し。端末ごとに覚える) を持ち、届いた通知を描く側へ渡す (描く側ができるまで控える)。
   * サーバは押されてからデコードする (`server/live.ts` の `wantData`)。別の局へ移ったら閉じる (`closesData`)。
   * 閉じるのはサーバが選局を受けたとき (`closing`)。自動で受信するなら、いまの局の入口に自動起動の指定があれば (`autoStart`)、
   * 開いていなくてもサーバにリクエストし、入口の文書を裏で動かす (`DataBroadcast` の `receive`)
   */
  const broadcastData = new DataLayer();
  /**
   * サーバが選局の答え (`tuned`) で受けたと知らせた局。追っかけの間も覚えておき、同じ局へ戻ったら開いたまま。
   * データ放送のエンジンはこの局のもの (`dataChannel`)。リクエストしただけの局 (`tuned`) とは、答えが届くまで違う
   */
  let onAir = $state<Tuned | null>(null);
  /**
   * 別の局への選局をリクエストして、答えを待っている局 (`Tuned.serviceId`。`closingOnTune`)。答えが届いたら
   * データ放送を閉じる (`tunedCloses`)。サーバが断ったら (`fail`) 閉じずに null に戻す。待っている間は受信をリクエストしない (`wantsData`)
   */
  let closing = $state<number | null>(null);
  /**
   * いまの局の入口に自動起動の指定があるか (サーバが PMT を読んで知らせる `Notice` の `autoStart`)。
   * 別の局へ移ったら、次の局の通知が来るまで false
   */
  let autoStart = $state(false);
  $effect(() => {
    broadcastData.restore();
    // 選局の指示より先に送らない (`syncData`)。読んだ値に合わせるだけ
    untrack(syncData);
  });
  /** サーバに受信をリクエストしているか (最後に送ったもの)。繋ぎ直したらリクエストしていないところから */
  let askedData = false;
  /**
   * 字幕の受け口 (`player/captions.svelte.ts`。3 画面で同じ)。出し入れ・言語・待たせている文字の配置・描く先を持つ。
   * 載っている言語は `captions` の通知で分かり (字幕管理データが届くまでは空)、出す言語はサーバが視聴者ごとに出し分ける
   */
  const captions = new CaptionLayer();
  // 開いた端末で決まる。サーバで組むときは無いので、開いてから読む
  $effect(() => {
    captions.restore();
  });
  /**
   * 選べる字幕。1 枚も届いていなくても分かる (サーバが入口で読んでいる)。届いてから出していた頃は、
   * 間隔の空く番組でボタンが出なかった
   */
  let captionTracks = $state<CaptionTrack[]>([]);
  /** いま出している字幕 (`CaptionTrack.index`) */
  let captionTrack = $state(0);
  /**
   * この番組に載っている Hybridcast。ボタンは別のタブで開き、データ放送が起動を求めたら
   * denpa の中で開く (`DataBroadcast`。受信機の API は用意できる範囲だけ) ([docs/stream.md](../../../docs/stream.md#hybridcast))
   */
  let hybridcast = $state<HybridcastLink[]>([]);
  /**
   * 追っかけ再生の時間の軸 ([issue #16](https://github.com/danything/denpa/issues/16)。`player/clock-chase.svelte.ts`)。
   * 観ている録画と、いまの ffmpeg が 0 と数える位置 (`base`)。ライブなら null
   */
  let chase = $state<ChaseClock | null>(null);
  /** 読み切ったら、流し残しが尽きたところで MediaSource を閉じる (`finishStream`) */
  let ending = false;
  /** 閉じる (`endOfStream`) のを渡してから、それが終わるまで。終えたあとの `settled` から、もう一度渡さない */
  let finishing = false;

  /*
   * ---- 録画に譲ったとき ([docs/stream.md](../../../docs/stream.md#録画に譲る)) ----
   *
   * ライブは録画にだけ譲る。チューナーを取り上げられたらサーバが `lost` を言ってくるので、**まず同じ局をリクエストし直す**
   * (使ってよいチューナーが空いていればそこに入り、見ているものは変わらない)。リクエストし直しても入れなかった
   * ときだけ、チューナーを取り上げた録画の追っかけに切り替える。「ライブに戻る」(`backToLive`) はリクエストし直しを試し、
   * 入れなければ追っかけに戻る
   */
  /** チューナーを取り上げた録画。**リクエストし直しが入れなかったら、これの追っかけに切り替える** (入れたら忘れる) */
  let fallback: YieldedRecording | null = null;
  /**
   * 録画に譲って追っかけを観ている。`back` は戻る先のライブ、`refused` は「ライブに戻る」を
   * 試して入れなかったか (画面は「録画が終わるまでライブは観られません」を出す)
   */
  let yielded = $state<{
    recording: YieldedRecording;
    back: Tuned;
    refused: boolean;
  } | null>(null);
  /** 「ライブに戻る」を試している最中 */
  let returning = $state(false);

  /*
   * ---- 変換せずに送る経路 ([stream.md](../../../docs/stream.md#放送そのままmpeg-2を送る)) ----
   *
   * **MSE の代わりに `raw/engine.ts` を使う。** それ以外 (接続・通知・字幕・データ放送・
   * 貯め方の決め方) はエンコードする経路と同じものを通す。違うのは描く先と時計だけ。
   *
   * | | エンコードする経路 | 変換しない経路 |
   * | --- | --- | --- |
   * | 描く先 | `<video>` + MSE | canvas (worker の WebGL2) |
   * | 時計 | `video.currentTime` (0 起点) | 鳴っている音の PTS (放送の時刻そのまま) |
   * | バッファ | `buffered.end - currentTime` | 届いた音の端 − 鳴っている位置 |
   * | 止めて再開 | 止めた所から (5 分戻れる) | **放送の今から** (遡るほど持っていない) |
   */
  /** いま MPEG-2 で見ているか。**サーバが `tuned` でそう答えたときだけ** */
  let raw = $state(false);
  /**
   * canvas で描いているか (放送のままの MPEG-2 か、互換モードのエンコードしたものか)。**操作バーの出し分けに使う**。
   * どちらも遡れない (止めて再開は放送の今から)
   */
  let canvas = $state(false);
  let engine: RawEngine | null = null;
  /** いまの RawEngine が何を受け取っているか (`raw/messages.ts` の `RawInput`)。RawEngine が無ければ null */
  let engineInput: RawInput | null = null;
  /** いまの RawEngine が追っかけ用か (`RawEngine` の `chase`。放送の今を追わない)。作るときに決まる */
  let engineChase = false;
  /*
   * ---- 互換モード (`canvas-video.ts`) ----
   *
   * **エンコードしたもの (H.264 / AV1) も canvas に描く。** `<video>` の再生が止まる端末 (テスラの
   * 車載ブラウザ) のため。サーバへのリクエストのしかたは変えず、届いた fMP4 を MSE ではなく RawEngine
   * (`RawEngine` の `fmp4`) へ流す。**ここでは `<video>` に戻らない**。描けなくなったら
   * MPEG-2 へ、それも無理なら理由を出して止まる
   */
  /** 互換モードか。**選局のたびに読み直す** (再生の設定 ⚙ でオン/オフされる) */
  let compat = $state(false);
  /** この端末で描ける形式 (`raw/support.ts` の `canvasSupport`)。調べるまで null */
  let compatSupport = $state<CanvasSupport | null>(null);
  /** 互換モードで描くのをやめたか。**選び直すまでリクエストし直さない** (MPEG-2 の `rawGaveUp` と同じ) */
  let compatGaveUp = false;
  /** MPEG-2 を選んでいるか。**リクエストするかどうかの元**。実際に MPEG-2 になったかは `raw` */
  let rawChosen = false;
  /**
   * MPEG-2 をやめたか (デコードするのが間に合わない・音がデコードできない・デコーダが無い)。**この画面を開いている
   * 間はリクエストし直さない**。MPEG-2 に戻すたびに同じ理由でまたやめることになり、そのたびに映像が止まる
   */
  let rawGaveUp = false;
  /** この端末でデコードできない理由 (`raw/support.ts`)。調べるまでは undefined */
  let rawProblem: string | null | undefined;
  /** 映像の入れ物。RawEngine の canvas はここに差し込む (`attach`) */
  let host: HTMLElement | null = null;
  /** 段を替えるときに次の段を用意する `<video>` (`stageStep`)。入れ替えたら、前に映していたほうがこちらになる */
  let spareEl: HTMLVideoElement | null = null;
  /** 映している `<video>` (`MediaStack` の 0 か 1)。入れ替えるたびに替わる (`adoptSpare`) */
  let front = $state(0);
  /**
   * canvas で描くときの音 (RawEngine が鳴らす) を「再生する音」として鳴らすか (`RawEngine.background`。Safari は Audio Session、
   * ほかは `<audio>` を通す)。**バックグラウンド再生をオンにしているか、押して小窓を開いている間**
   * (画面が決める。`background.svelte.ts`)
   */
  let playback = false;
  /**
   * 音量 (%。`#lib/volume.ts`)。canvas で描くときに RawEngine へ渡す。`<video>` のぶんは画面が持つ (`volume.svelte.ts`)。
   * null は放送のまま (`<video>` の音量を変えられない端末)
   */
  let volume: number | null = MAX_LEVEL;
  /** canvas で描く経路の刻み。バッファ・貯める量の決め直しを回す (`rawPace`) */
  let rawTimer: ReturnType<typeof setInterval> | null = null;
  /** canvas で描くとき、1 コマデコードするのに掛かっている時間 (ms、95 パーセンタイル)。**画面に出す** */
  let decodeMs = $state(0);
  /** MPEG-2 のコマを間引いているか (間に合わないので B フレームを飛ばしている。`raw/worker.ts` の `thin`) */
  let thinned = $state(false);

  /** いまの MSE。canvas で描くときと、`<video>` がエラーになって SourceBuffer が外れたあと (`onMediaError`) は null */
  let sink: MseSink | null = null;
  /**
   * いまの足し先の番号。**init が来たとき・足すのに失敗したとき・MSE を作り直したときに上げ、並んでいる古い塊を足さない**
   * (`MseSink` の `still`)
   */
  let feedRun = 0;
  /**
   * 古いほうを捨てるのに失敗した。次の塊を足し終えるまで捨て直さない (`trim`)。塊が届かなくなれば捨て直さないままだが、
   * 届かない間はバッファも増えないので構わない
   */
  let trimHeld = false;
  /** いま鳴らしている `<video>`。押して音を出すのに要る */
  let element: HTMLVideoElement | null = null;
  /** 前のフレームの写し先。画面から預かる */
  let still: HTMLCanvasElement | null = null;
  /** 貼りっぱなしを避けるためのタイマー */
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  /** もう再生を始めたか。始めるまでは貯める */
  let running = false;
  /**
   * 描かれずに捨てられたコマの数 (画面に出す)。音・字幕・再生位置は同じ時計に乗っているので、映像だけ遅れるなら
   * 遅れているのはデコード。遅延の数字には出ないので、この数で切り分ける
   */
  let dropped = $state(0);
  /** `droppedVideoFrames` を最後に読んだ値 (`countDropped`)。Safari は飛ぶたびに 0 に戻すので差を足し上げる */
  let droppedSeen = 0;
  /** 途中から入ったストリームの、最初のキーフレームまでを渡さない処理 (`ts/key-gate.ts`)。**始める位置もここで決まる** */
  let keyGate = new KeyGate();
  /** 映した 1 枚が再生位置からどれだけ遅れているか (秒)。音と字幕は再生位置に乗るので、口の動きだけずれる (`unslip`) */
  let slip = $state(0);
  /** 飛び直した回数。**画面に出す**。直し続けているなら、まだ足りていない */
  let slips = $state(0);
  /**
   * 選局してから再生の速さを変えた回数。**画面に出す**。Safari は変えるたびにつまずく
   * (`ts/pacing.ts` の `Steering`) ので、補正やコマ落ちの数と並べて見る (#1210)
   */
  let rateChanges = $state(0);
  /** いまの再生の速さ。**画面に出す** (等速でないときだけ) */
  let rate = $state(1);
  /**
   * サーバが受け取った時刻と、エンコードしたものの物差しの対応 (`clock` の通知)。
   * **届くまでは null**。画面は届いてから出す
   */
  let broadcast = $state<{ at: number; unixMs: number } | null>(null);
  /** サーバの時計 − 端末の時計 (ms)。**端末の時計を当てにしないため** */
  let skew = 0;
  /** 物差しの上の位置 `at` (秒) の放送時刻 (unix ms、サーバの時計)。`clock` が届くまでは null */
  function airAt(at: number): number | null {
    return broadcast === null
      ? null
      : broadcast.unixMs + (at - broadcast.at) * 1000;
  }
  /** 放送との本当の差 (秒。0.1 秒刻み)。`at` は物差しの上の再生位置。`clock` が届くまでは null */
  function airLag(at: number): number | null {
    const air = airAt(at);
    return air === null ? null : tenth((Date.now() + skew - air) / 1000);
  }
  /**
   * 放送からどれだけ遅れて観ているか (秒)。隣に置いたテレビとの差で、上流 (選局・エンコード・回線) も入る。
   * 「遅延」(`delay`) は手元にあと何秒ぶん持っているかで、別物 (docs/stream.md)
   */
  let fromAir = $state<number | null>(null);
  /**
   * 映像の遅れの、これまでの最大 (秒。MediaSource を作り直すと 0)。いまの値はたいてい `unslip` が直したあとなので、
   * 飛び直す前にどこまで開いたかを残す。0 のままずれるなら、ずれているのは中身 (エンコードした時点) のほうか、
   * 遅れを測れない端末 (`slipHidden`) での overlay の表示の遅れ。どちらも同じに見える
   */
  let slipMost = $state(0);
  /*
   * 映像の遅れは JS から見えないことがある (Windows のブラウザは映像を overlay に出す)。そういう端末 (`slipHidden`) では、
   * `<video>` に動画を読み込んでから 5 秒映したところで 1 回 (`follow`) と、途切れ (`stalled`) のたびに (`settle`) 測らずに飛び直す。
   * コマ落ちを合図にしない理由は `unslip.ts` の `UNSLIP_EVERY` の下
   */
  /** 映像だけ遅れたときの飛び直し (`unslip.ts`) */
  const unslipping = unslipper(Date.now, slipHidden());
  /** デコードが追いついていないか (`unslip.ts` の `DecodeLag`)。「自動」の段を下げる合図と、再生を速めないかを決める */
  const decodeLag = new DecodeLag();
  /** バッファが足りた最初の時刻。**映像を待ちきりにしないため** (`canStart`) */
  let enoughAt = 0;
  /** 繋ぎ直しを待っている最中か (`retry` の `retrying` と `flowing`)。画面に出すので `$state` に写す */
  let reconnecting = $state(false);
  /**
   * 繋ぎ直し (観る画面と同じ `StreamRetry`)。`attempts` が 0 でなければ繋ぎ直しの最中で、繋げなくても失敗にしない。
   * **回数の上限は置かない** (`Infinity`)。点けっぱなしで戻ってきたときに映っていてほしい。切れた時点で打ち切っていた頃は、
   * 観ている最中に「選んでください」に戻って自分で選び直すことになっていた。観る画面は 8 回で打ち切る (`STREAM_RETRIES`)
   */
  const retry = new StreamRetry((next) => {
    reconnecting = next === "retrying";
  }, Infinity);
  /** 最後に作り直しを受けた時刻 (`restart`。`RESTART_CALM`) */
  let restartedAt = 0;
  /** 追っかけで作り直したあと、届いたぶんを観終えるのを待っている (`resumeChase`) */
  let resuming: ReturnType<typeof setInterval> | null = null;
  /** 画面を離れた。**もう繋ぎ直さない** */
  let left = false;
  /**
   * 選局してから何回詰まったか (画面に出す)。経路が荒れているかどうかは遅延の値よりこの数のほうが早く出る
   * ([stream.md](../../../docs/stream.md#一瞬止まって遅延が増えていく))
   */
  let stalls = $state(0);
  /** 映した 1 枚ごとに `pace` を回した最後の時刻 (ms。`PACE_EVERY`) */
  let pacedAt = 0;
  /**
   * この時刻まで、詰まっても数えない (選局・飛んだ直後は必ず `waiting` が上がる)。自分で起こした詰まりで
   * 貯める量を伸ばすと、伸ばした先が下限として残って遅延が戻らない (`pacing.ts` の `PROBE`)
   */
  let quiet = 0;
  /** 受け取った映像の量と、数えはじめた時刻。**戻れる幅を決めるのに使う** */
  let received = 0;
  let receivedFrom = 0;

  /**
   * 前のフレームを写して、次が出るまで貼っておく (切り替えの間の黒を埋める)。切り替えの待ちの大半は
   * こちらでは動かせない ([stream.md](../../../docs/stream.md#開いてから映像が出るまでの内訳)) ので、
   * 黒い画面を見せずに済ませる
   */
  function freeze(): void {
    if (canvas) {
      // canvas で描く経路では canvas が次のフレームまで前のフレームを持っている。写さずに「貼っている」ことにする
      // (でないと幕が前のフレームを塗り潰す)。剥がすのは新しい局の 1 枚目 (`shown`)
      if (engine === null) return;
      /*
       * **貼る canvas は空にしておく。** 中身はエンコードしていたころに写したフレームのまま残っていて、
       * MPEG-2 の canvas より上にある。空にしないと、選局のたびにその古いフレーム (前にエンコードして
       * 見ていた局の) が一瞬かぶさって見える
       */
      if (still !== null) still.width = 0;
    } else {
      if (element === null || still === null) return;
      // まだ 1 枚も出ていない (初めて開いたとき)。写すものが無い
      if (element.readyState < 2 || element.videoWidth === 0) return;
      const ctx = still.getContext("2d");
      if (ctx === null) return;
      still.width = element.videoWidth;
      still.height = element.videoHeight;
      ctx.drawImage(element, 0, 0, still.width, still.height);
    }
    holding = true;
    if (holdTimer !== null) clearTimeout(holdTimer);
    holdTimer = setTimeout(thaw, HOLD_MOST);
  }

  /** 剥がす。**次のフレームが実際に出てから** (`onFrame`) */
  function thaw(): void {
    if (holdTimer !== null) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
    if (holding) holding = false;
  }

  /**
   * 次のフレームが画面に出たら呼ぶ。
   *
   * `play()` が返っただけでは**まだ何も映っていない**ので、そこで剥がすと
   * 一瞬黒くなる。`requestVideoFrameCallback` は「1 枚映した」ところで来る。
   * 持っていないブラウザでは `timeupdate` で代える (1 枚ぶん遅いが実害は無い)。`frames.ts` の `eachFrame` を使わないのは、
   * あちらの代わり (画面の書き換えごと) では映る前に剥がして黒くなるため
   */
  function onFrame(video: HTMLVideoElement, done: () => void): void {
    const request = (
      video as HTMLVideoElement & {
        requestVideoFrameCallback?(cb: () => void): number;
      }
    ).requestVideoFrameCallback;
    if (typeof request === "function") request.call(video, done);
    else video.addEventListener("timeupdate", done, { once: true });
  }

  /** 字幕を貼り直し続けている映像。**1 つにつき 1 本** */
  let following: HTMLVideoElement | null = null;
  /** `seeking` と `loadstart` を聞いている映像。同じ映像に戻ってきてもリスナーを重ねない */
  const seekWatched = new WeakSet<HTMLVideoElement>();

  /**
   * 字幕を映した 1 枚ごとに貼り直す ([frames.ts](../components/player/frames.ts))。塊が届いたとき (`pace`) だけだと
   * 遅れる方向にずれていた (実機で平均 15 ms・最大 53 ms)。止めて見ている間は来ないので、片付けは `pace` に置く
   */
  function follow(video: HTMLVideoElement): void {
    if (following === video) return;
    following = video;
    // 飛んだ直後の 1 コマは測らない (`unslipper`)。選局し直しの追いつき (`pacing` の `seek`) も含む
    if (!seekWatched.has(video)) {
      seekWatched.add(video);
      video.addEventListener("seeking", () => {
        if (following === video) unslipping.seeked(video);
      });
      /*
       * 動画を読み込むたび (`src` を差した・作り直した) に、映した時間を数え直す (`unslipper` の `begin`)。
       * 裏に回しても外さない。`waiting` と同じ所に付けると、裏で差した `src` の `loadstart` を取りこぼす。
       * 裏の段では `src` を差したあとにここへ来るので最初の 1 回は取りこぼすが、状態の無い `<video>` は、`begin` を呼んだ直後と同じに扱う
       */
      video.addEventListener("loadstart", () => unslipping.begin(video));
    }
    eachFrame(video, (frame) => {
      // 別の映像に移ったら、こちらは閉じる
      if (following !== video) return false;
      // 映した 1 枚の時刻と再生位置の差 (`slip`)。`requestVideoFrameCallback` を持つブラウザでだけ測れる
      if (frame !== undefined) {
        lastFrameAt = performance.now();
        reportStartup(lastFrameAt);
        // 飛んだ直後の 1 コマは飛ぶ前の時刻を持っていることがあるので測らない (`unslipper`)
        const measured = unslipping.measure(video, frame.mediaTime);
        if (measured !== null) {
          slip = measured;
          if (slip > slipMost) slipMost = slip;
          if (slip > SLIP_MOST) decodeLag.late(Date.now());
          unslip(video, slip);
        }
        // 遅れを測れない端末は、読み込んでから 5 秒映したところで 1 回飛ぶ (`unslipper` の `settleJump`)
        if (unslipping.settleJump(video, frame)) unslipped();
      }
      paint(video.currentTime);
      // 塊が届かない間もバッファを見て、ときどき `pace` を回す (`PACE_EVERY`)
      sampleLow(video);
      const now = performance.now();
      if (now - pacedAt >= PACE_EVERY) {
        pacedAt = now;
        pace(video);
      }
      return true;
    });
  }

  /**
   * いまのバッファを、低いところの候補として覚える (`lows`)。**届く直前と、映した 1 枚ごとに呼ぶ。**
   * ライブで再生しているときだけ (追っかけはバッファを狙いに寄せない)
   */
  function sampleLow(video: HTMLVideoElement): void {
    if (sink === null || sink.busy) return;
    const end = bufferEnd();
    if (end === null || !running || paused || chase !== null || chasing) return;
    pacer.sampleLow(end - video.currentTime);
  }

  /**
   * 映像の塊が届いた。**前の塊との間隔を覚える** (`LiveClock.arrive`)。
   *
   * 数えるのは、ライブを再生していて、止めておらず、画面が見えているときだけ。
   * 隠れているタブは届き方も描き方も絞られるので、混ぜると間隔が長く見える
   */
  function arrive(): void {
    pacer.arrive(
      running &&
        !paused &&
        chase === null &&
        (typeof document === "undefined" || !document.hidden),
    );
  }

  /** 詰まった (`<video>` の `waiting`・RawEngine の `stalled`)。**自分で飛んだぶんと、止めているときは数えない** (`quiet`) */
  function onWaiting(): void {
    if (paused || Date.now() < quiet) return;
    pacer.stall();
    stalls += 1;
    stuck = true;
  }

  /** `<video>` がまた動き出した。詰まりの終わり (`stuck`) */
  function onPlaying(): void {
    stuck = false;
  }

  /**
   * 再生位置を動かした (飛んだ・シーク・ライブへ)。これで上がる `waiting` を数えず (`quiet`)、
   * 飛んで減ったバッファを回線が足りないせいに数えない (`RungAdapter.reset`)
   */
  function jumped(): void {
    const now = Date.now();
    quiet = now + GRACE;
    adapter.reset(now);
  }

  /** 段を決めるのに測った値を捨てる (選局・シーク・段の切り替え・裏の段への入れ替え。`RungAdapter.reset`)。段そのものは持ち越す */
  function forgetMeasures(now: number): void {
    lastPace = null;
    feed.throughput.reset(now);
    lagMeter.reset();
    starvedSince = null;
    lastFrameAt = 0;
    adapter.reset(now);
  }

  /**
   * **段を上げ下げするかを決める** (`ADAPT_EVERY` ごと)。測った値を `RungAdapter` に渡し、返ってきたら動かす (`act`)。
   * 決めないのは、止めている間・リクエストしてから `tuned` が来るまで・まだ再生していない間。
   * ただし上げた段が映り始めるまでの待ちは数える (`PROBE_START`)
   */
  function adapt(): void {
    if (videoless) return;
    // 裏で次の段を用意している間は決め直さない (入れ替えるか、やめてリクエストし直すまで)
    if (staging !== null) return;
    if (left || paused) {
      // 止めている間の先の無さを、再開したときの詰まりに数えない (`stuckNow`)
      starvedSince = null;
      // 止めていた時間を、先が減り続けた・送り残しが伸び続けた時間に数えない
      adapter.reset(Date.now());
      return;
    }
    const now = Date.now();
    const starting = awaiting || !running || state !== "playing";
    /*
     * **上げた段がいつまでも映り始めなければ戻す** (`PROBE_START`)。足りない段では最初のキーフレームが届かず、
     * `tuned` も溜まった前の段の映像の後ろに並ぶ。刻みは映っている間しか回らないので、ここで数える
     */
    if (inUse() !== "auto") upAsk = null;
    if (upAsk !== null && starting) {
      if (now - upAsk.at >= PROBE_START) {
        const from = upAsk.from;
        upAsk = null;
        adapter.abandon(now);
        // 上げた段が映らないので戻す。回線の細さで下げるのではないので、繋ぎ直したあとの見送り (`holdsDown`) を通さない
        act({ step: from, reason: "slow" }, now, true);
      }
      return;
    }
    if (starting) return;
    upAsk = null;
    /*
     * 互換モードで H.264 を描けない (打ち切って MPEG-2 に移った・VideoDecoder が H.264 を持たない)。段を下げた先は、
     * GPU でもソフトウェアでも AV1 をその段で出せなければ H.264 になる (`server/live.ts` の `rungCodec`) ので描けない
     */
    if (!canStep()) return;
    /*
     * 放送に対する遅れ (`LagMeter`)。追っかけは録画を実時間より速く読むので測らない。端を測れない刻みも渡す
     * (刻みの間で、メインスレッドが塞がっていたかを見るため)
     */
    const edge = edgeNow();
    if (chase === null) lagMeter.push(now, edge);
    const ahead = aheadNow();
    if (ahead === null) return;
    const bps = feed.throughput.rate(now);
    const decision = adapter.tick({
      now,
      route: "live",
      current: served,
      manual: inUse() !== "auto",
      throughput: bps,
      ahead,
      waiting: stuckNow(now),
      pace: lastPace,
      // ライブは段 0 のビットレートを渡さない。段 0 へ上げるときは、段 0 で足りていたときに測った速さと比べる (`RungAdapter.liveBps`)
      baseKbps: null,
      lag: chase === null ? lagMeter.growth(now) : null,
      capacity,
      // canvas に描く経路は自分で変換した映像へ戻る (`raw/budget.ts`)。`<video>` だけ渡す
      behind: !canvas && decodeLag.behind(now),
      codec,
      // データセーバーの上限 (`adapt.ts` の「上限」)
      ...saverTop(capped()),
    });
    // canvas の詰まりには終わりの合図が無い。1 回の刻みで数える
    if (canvas) stuck = false;
    act(decision, now);
    const want = adapter.wantProbe();
    if (want !== null) void probeLink(want, bps ?? 0);
  }

  /**
   * 詰まっているか (`AdaptSample.waiting`)。canvas は詰まった次の刻み (`stuck`) と、描いたコマが `CANVAS_FROZEN` の間増えないとき。`<video>` は `waiting` から `playing` までに
   * 加えて、先を持たない状態が `STUCK_LEAST` 続いたとき。`waiting` は自分で飛んだあと 3 秒数えない (`quiet`) ので、
   * 止まっては飛ぶのを繰り返すと、それだけでは詰まりが見えない
   */
  function stuckNow(now: number): boolean {
    if (canvas) {
      /*
       * canvas (MPEG-2・互換モード) は、描いたコマ数が `CANVAS_FROZEN` の間増えなければ (RawEngine の `frameAt` は増えた時刻。
       * コマ数は 1 秒ごとに届く)、音は鳴っているのに映像だけ止まっていると見る。`<video>` の `requestVideoFrameCallback` の代わり
       */
      const at = engine?.frameAt ?? 0;
      const frozen = videoFrozen({
        now,
        frameAt: at,
        least: CANVAS_FROZEN,
        playing: engine?.playing === true,
        audioOnly: served === "audio",
        hidden: document.hidden,
      });
      return stuck || frozen;
    }
    if (element === null) return stuck;
    /*
     * **映像だけが止まって音が続く**のも詰まりに数える。キーフレームの大きな塊が細い回線で遅れて届くと、音の時計は進むのに
     * 映るコマが来ない (`readyState` は落ちず `waiting` も来ない)。映ったコマ (`requestVideoFrameCallback`) が
     * `STUCK_LEAST` 来なければそう見る。測れないブラウザ (`lastFrameAt` が 0)・音声だけ・画面が裏のときは見ない
     */
    const frozen = videoFrozen({
      now: performance.now(),
      frameAt: lastFrameAt,
      least: STUCK_LEAST,
      playing: true,
      audioOnly: served === "audio",
      hidden: document.hidden,
    });
    const starving =
      (element.readyState < HTMLMediaElement.HAVE_FUTURE_DATA || frozen) &&
      !element.seeking;
    if (!starving) starvedSince = null;
    else starvedSince ??= now;
    return (
      stuck || (starvedSince !== null && now - starvedSince >= STUCK_LEAST)
    );
  }

  /** 届いた映像の端 (メディアの時刻、秒。`LagMeter`)。canvas は届いた音の端。まだ無ければ null */
  function edgeNow(): number | null {
    if (canvas) return engine?.edge ?? null;
    return bufferEnd();
  }

  /** `<video>` に届いている映像の端 (メディアの時刻、秒)。まだ無ければ null */
  function bufferEnd(): number | null {
    return sink?.buffered().at(-1)?.[1] ?? null;
  }

  /** `<video>` に届いている映像の先頭 (メディアの時刻、秒)。まだ無ければ null */
  function bufferStart(): number | null {
    return sink?.buffered()[0]?.[0] ?? null;
  }

  /**
   * **上げる前に回線の速さを測る** (`RungAdapter.wantProbe`)。ライブのストリームは実時間でしか届かないので、受け取りの速さを見ても
   * 余裕は分からない。試しのデータ (`GET /api/playback/probe`) を、要る速さの残りで `PROBE_SPAN` かかる量だけ取り、
   * 再生中の段の受け取りの速さと足して `capacity` にする。`PROBE_GIVE_UP` でやめる (細い回線で取り続けると映像が細る)
   */
  async function probeLink(need: number, stream: number): Promise<void> {
    if (probing !== null || Date.now() < probeAfter) return;
    const control = new AbortController();
    probing = control;
    const bytes = probeBytes(need, stream);
    const giveUp = setTimeout(() => control.abort(), PROBE_GIVE_UP);
    const startAt = performance.now();
    let firstAt: number | null = null;
    let firstBytes = 0;
    let got = 0;
    let lastAt = startAt;
    try {
      const res = await fetch(resolve(`api/playback/probe?bytes=${bytes}`), {
        cache: "no-store",
        signal: control.signal,
      });
      if (res.status === 429) {
        // 間を置かずに取ろうとした (同じ利用者のほかの画面が測った直後など)。言われた時間までは測らず、測ったことにもしない
        probeAfter = Date.now() + retryAfterMs(res.headers.get("Retry-After"));
        return;
      }
      /*
       * 5xx などで試しのデータが取れなかったときは、余裕が無かったと測ったことにする (`capacity` は再生中の段のぶんだけ)。
       * 測っていないことにすると、`wantProbe` が次の刻みでまた測らせ、困っているサーバから刻み (`ADAPT_EVERY`) ごとに取得する。
       * 余裕が無いことにすれば上げずに待ち直し、待ちが明けてから測り直す。サーバが困っている間に段を上げることもない
       */
      const reader = res.ok ? res.body?.getReader() : undefined;
      while (reader !== undefined) {
        const { done, value } = await reader.read();
        if (done) break;
        lastAt = performance.now();
        got += value.byteLength;
        if (firstAt === null) {
          firstAt = lastAt;
          firstBytes = value.byteLength;
        }
      }
    } catch {
      // やめた (`PROBE_GIVE_UP`)・繋がらなかった。そこまでに届いた量で測る
      lastAt = performance.now();
    } finally {
      clearTimeout(giveUp);
      if (probing === control) probing = null;
    }
    if (left || control.signal.reason === LEFT) return;
    const probed = probeRate({
      startAt,
      firstAt,
      firstBytes,
      lastAt,
      bytes: got,
    });
    capacity = { bps: stream + (probed ?? 0), at: Date.now() };
  }

  /**
   * いま先に溜まっている長さ (秒)。canvas は届いた音の端までの長さ、`<video>` は届く直前の低いところ (`lows`。ライブで再生して
   * いるときだけ溜まる) といまの値の低いほう。まだ何も無ければ null
   */
  function aheadNow(): number | null {
    if (canvas) return engine?.lead ?? null;
    const end = bufferEnd();
    if (element === null || end === null) return null;
    const edge = end - element.currentTime;
    return Math.min(edge, pacer.low() ?? edge);
  }

  /**
   * 決まったことをする。段を動かすなら断り書きを出してリクエストし直す (前のコマを貼ったまま。`requestAgain`)。
   * `encode`・`pinned` は断り書きだけで、ほかの理由の断り書きは上書きしない (サーバが軽くしたときの文は `encode` で替える。`replacesWarning`)
   */
  function act(
    decision: AdaptDecision | null,
    now: number,
    /** 上げた段が映らずに戻すとき。見送り (`holdsDown`) を通さない */
    revert = false,
  ): void {
    if (decision === null) {
      if (standing !== null && now - standing.at >= ADAPT_HOLD) {
        warning.clear(standing.text);
        standing = null;
      }
      return;
    }
    const text = adaptNote(decision, served);
    if (
      decision.reason === "encode" ||
      decision.reason === "pinned" ||
      decision.reason === "source"
    ) {
      if (
        replacesWarning(decision.reason, warning.text, standing?.text ?? null)
      )
        warning.stand(text);
      standing = { text, at: now };
      return;
    }
    const { step } = decision;
    /*
     * サーバの入れ替え (`restarting`) の前後と、切れた接続を繋ぎ直したあとしばらく (`holdsDown`) は、回線が細いとして下げない。
     * 届かないのは回線のせいではない。断り書きは出さず、段もそのまま。上げた段を戻すとき (`revert`) は見送らない
     */
    if (holdsDown(decision.reason, now, restartingAt, holdDownUntil, revert))
      return;
    standing = null;
    // 上げたなら、映り始めるまでを数える (`adapt` の `PROBE_START`)
    upAsk = decision.reason === "restored" ? { from: served, at: now } : null;
    // 足りなくて下げるなら、溜まった前の段の映像の後ろに並ばないように繋ぎ直す (`tune`)
    const fresh = decision.reason === "slow" && chase === null;
    // 実際に下げたときだけ覚える。切れる直前なら取り消す (`UNDO_BEFORE_CLOSE`)。上げた段が映らずに戻したとき (`revert`) は、
    // 取り消すと映らなかった段をまたリクエストするので覚えない
    if (decision.reason === "slow" && !revert)
      lastDown = { from: served, at: now };
    asked = step;
    // 段を動かした断り書きは、観る画面と同じく少しで引っ込める (`ADAPT_NOTE`)
    note(text, ADAPT_NOTE);
    // 裏の `<video>` で用意して入れ替える (`stageStep`)。用意できない形なら、前のコマで覆ってリクエストし直す
    if (stageStep(fresh)) return;
    freshSocket = fresh;
    requestAgain();
  }

  /**
   * 断り書きを出し、`hold` (ms) で引っ込める。**ほかの断り書きで替わっていれば消さない。** 形式を切り替えた・サーバの `notice` は
   * `SWITCH_NOTE` (10 秒)。段の文より長いので `ADAPT_NOTE` より長く出す。切り替えた先はメニューの行 (「自動 (H.264)」) に残る。
   * 出しっぱなしにしていた頃は、メニューで選び直すまで映像の上に残り、局を替えても押しても消えなかった
   * (`StageNote` は押せない)。
   * 引っ込めないのは `encode`・`pinned` の文だけで、その状態が来なくなったら消す (`act`)
   */
  function note(text: string, hold = SWITCH_NOTE): void {
    warning.show(text, hold);
  }

  /**
   * 段を下げるとき、端末が再生できるコーデック (`TuneCommand.playable`)。受け取れないもの・打ち切ったものは外す。
   * 互換モードは canvas に描けるもの (`canvasCan`。H.265 は描かない)
   */
  function playable(): LiveCodec[] {
    return playableAll().filter((id) => !rungOff.has(id));
  }

  /**
   * 段 0 の指示に付ける再生できるコーデック (`live-adapt.ts` の `stepFields`)。段を下げて映らなかったもの (`rungOff`) は外さない。
   * 段 0 ではサーバがこれで、AV1・H.265 をソフトウェアで出すか H.264 にするかを決める
   */
  function playableAll(): LiveCodec[] {
    return LIVE_CODECS.map((c) => c.id).filter(
      (id) =>
        !(id === "av1" && av1GaveUp) &&
        !(id === "hevc" && hevcGaveUp) &&
        (compat ? !compatGaveUp && canvasCan(id) : mseCan(id)),
    );
  }

  /** 映像だけ遅れているのを、その場へ飛び直して直す (`unslip.ts`)。測った遅れ (`measured`) が `SLIP_MOST` を超えたときだけ飛ぶ */
  function unslip(video: HTMLVideoElement, measured: number): void {
    if (!unslipping.fix(video, measured)) return;
    // 測った遅れで飛んだときだけ数える。測れない端末が測らずに飛ぶぶんはデコードの重さではない
    decodeLag.jumped(Date.now());
    unslipped();
  }

  /** 飛び直した (`unslip`・測れない端末が測らずに飛んだ)。「映像の遅れを補正」に数える */
  function unslipped(): void {
    slips++;
    slip = 0;
    // これで上がる `waiting` は数えない (`quiet`)
    quiet = Date.now() + GRACE;
  }

  /** 再生位置に合う 1 枚だけ字幕を描く (`CaptionLayer.paint`)。字幕は映像より先に届くので、位置が追いつくまで持っておく */
  function paint(at: number): boolean {
    return captions.paint(at);
  }

  /** `at` より前に出し終えたぶんを片付ける (`CaptionLayer.sweep`) */
  function sweep(at: number): void {
    captions.sweep(at);
  }

  /** 足し先がまだ `mine` のものか (`MseSink` の `still`) */
  const ours =
    (mine: number): Still =>
    () =>
      mine === feedRun;

  /**
   * 映像の塊を MSE に足す (届いた順に 1 つずつ。`MseSink`)。**抱えきれなくなったら** (`pace` が立てる `starved`)、
   * 届いたその場で捨てる。並んでいるものも足さない
   */
  function appendMedia(body: Uint8Array): void {
    if (sink === null || starved) return;
    const mine = feedRun;
    void sink
      .append(body, () => mine === feedRun && !starved)
      .then(() => {
        // 足せたときだけ下ろす (`still` が false で何もせずに戻ったときは下ろさない)。足している間に `starved` が立てば
        // 下ろさず、次に足せた塊まで捨て直しを待つ (捨てるのが遅れるだけで、溜めすぎにはならない)
        if (mine === feedRun && !starved) trimHeld = false;
      })
      .catch(() => {
        // 追いつけなくなった (溜めきれない `QuotaExceededError` を含む)。並んでいるものは捨て、次に届いたものから足す
        if (mine === feedRun) feedRun++;
      });
  }

  /** 並んだものを足し終えた (`MseSinkOptions.settled`)。読み切っていれば閉じ、再生位置を合わせる */
  function settled(video: HTMLVideoElement): void {
    finishStream();
    pace(video);
  }

  /**
   * 追っかけを読み切ったら MediaSource を閉じる (`MediaSource.endOfStream`)。
   * 締めないと、バッファの端で「読み込み中」のまま止まって見える。
   * 並んでいる塊を足し終えてから閉じる (`MseSink.end`)。先に閉じると残りが入らなくなる。
   * 閉じたあとに古いほうを捨てると (`trim`) MediaSource は開き直るので、足し終えるたびに (`settled`) 締め直す
   */
  function finishStream(): void {
    if (!ending || finishing || sink === null || sink.readyState !== "open")
      return;
    finishing = true;
    void sink
      .end(ours(feedRun))
      .catch(() => {
        // 閉じられなかった。次に足し終えたとき (`settled`) に締め直す
      })
      .finally(() => {
        finishing = false;
      });
  }

  /**
   * 再生位置を合わせる。**届いた端でそのまま出すと、絶えず止まる。**
   *
   * 少し貯めてから始め、離れたら速めて詰める ([pacing.ts](../ts/pacing.ts))。
   * 別のタブへ行って戻ってきたときだけ飛ぶ。飛ぶと音が切れるので、
   * 常用するとそれ自体が「かくつき」になる。
   */
  function pace(video: HTMLVideoElement): void {
    if (engine === null) countDropped(video);
    // 足している・捨てている途中なら、終えたところ (`settled`) で回る
    if (sink === null || sink.busy) return;
    const end = bufferEnd();
    const head = bufferStart();
    if (end === null || head === null) return;
    const behind = end - video.currentTime;
    // 0.1 秒刻みにする (塊は毎秒 20 個届く。そのたびに書き換えると画面を無駄に描き直す)
    const rounded = running ? tenth(behind) : null;
    if (rounded !== delay) delay = rounded;
    // 放送の今に張り付いているか。少しの揺れでは離れたことにしない
    const atLive = pacer.atLive(behind);
    if (atLive !== live) live = atLive;

    const truly = airLag(video.currentTime);
    if (truly !== fromAir) fromAir = truly;

    if (tenth(head) !== oldest) oldest = tenth(head);
    if (tenth(end) !== newest) newest = tenth(end);
    if (tenth(video.currentTime) !== position)
      position = tenth(video.currentTime);
    // 読み込んだぶんは追っかけのシークバーだけが使う (ライブは読まない)
    if (chase !== null) {
      const loaded = tenth(aheadOf(sink.buffered(), video.currentTime));
      if (loaded !== loadedAhead) loadedAhead = loaded;
    }

    /*
     * 片付けは毎回する (止めて見ている間は出す番が来ず、際限なく溜まった)。貼り直しも、
     * 止めて見ている間は映した 1 枚が来ない (`follow`) のでここでする
     */
    paint(video.currentTime);
    // 字幕は戻れるいちばん前から残す。シークバーで溜めの中を戻ったときに、その間の字幕を出すため
    sweep(Math.min(video.currentTime, head));

    trim(head);
    settle();

    // 押して止めている間は動かさない (飛ばすと「止めた所から見る」ができなくなる)
    if (paused) {
      /*
       * 追っかけは、抱えきれる幅を超えたらそこから先を受け取らない。刈ると止めた所を捨てることになるので、
       * 印を立てて受け取る側 (`appendMedia`) で捨て、再開のときに止めた所から読み直す (`toggle`)。
       * ライブは放送が待ってくれないので、古いほうから刈る (`trim`)
       */
      if (chase !== null && end - video.currentTime > keepFor()) starved = true;
      return;
    }

    /*
     * **追っかけは放送の今を追いかけない。** 右端は「録れているところ」で、
     * バッファは倍速の送り込み (`server/chase.ts`) でどんどん伸びる。飛びも
     * 詰めもせず、少し貯まったら選んだ速さで進むだけ。読み切った後は
     * バッファを待たない (もう来ない)
     */
    if (chase !== null) {
      if (
        !running &&
        (end - video.currentTime >= 0.8 || chase.ended) &&
        canStart(video)
      )
        startPlaying(video);
      if (running && video.playbackRate !== speed) video.playbackRate = speed;
      return;
    }

    /*
     * **始める位置は最初のキーフレーム** (`keyGate`)。渡すのはキーフレームを含む塊からなので、
     * 持っている先頭はその塊の先頭。キーフレームより 1〜2 コマ手前のことがある。そこから始めると、
     * Safari はその手前のコマをデコードしては捨てる (コマ落ちに数える)。
     *
     * **飛んだあとは比べない。** Chromium は入れた時刻をマイクロ秒に丸めて返すので、キーフレームの
     * 時刻とぴったりは揃わない。比べ続けると「まだ手前にいる」と見て飛び続け、始まらない
     */
    const key = keyGate.at;
    const toKey =
      !running &&
      key !== null &&
      key > head &&
      key < end &&
      video.currentTime < key - KEY_SLACK;
    const start = toKey ? key : head;
    // 隠れている間は速さを触る回数を減らす (`steeringWhen`)。小窓 (PiP) で観ている間はタブが隠れていても見えているので、ふだんどおり
    const hidden =
      typeof document !== "undefined" &&
      document.visibilityState === "hidden" &&
      !inPictureInPicture();

    const next = pacing({
      start,
      end,
      at: video.currentTime,
      playing: running,
      target: pacer.target,
      chasing,
      speed,
      // **届いた直後の高いところで決めない** (`pacing` の `low`)
      low: pacer.low() ?? undefined,
      dip: pacer.dipNow(),
      rate: video.playbackRate,
      steering: steeringWhen(hidden, pacer.steering),
    });

    /*
     * **追いついたらライブに戻す。** 押してもらう必要は無い。追いついた
     * ところで選んだ速さのまま進むと放送を追い越し、バッファを使い切って止まる
     */
    if (next.caught) {
      chasing = false;
      speed = 1;
    }
    if (next.seek !== null) {
      video.currentTime = next.seek;
      pacer.clearLows();
      jumped();
    }
    /*
     * **映像が遅れているあいだは速めない** (`DecodeLag.slipping`)。遅れを詰めようと速く回すと、デコードがさらに重くなる
     * (エミュレータで AV1 1080p を 1.05 倍で回し続けていた)。遅くするのはそのまま
     */
    if (next.rate !== null)
      steerTo(
        video,
        decodeLag.slipping(Date.now()) ? Math.min(next.rate, 1) : next.rate,
      );
    // 読み直すと 1 に戻るので、入れた値ではなく今の値を出す
    rate = video.playbackRate;
    if (next.play && !running && canStart(video)) startPlaying(video);
  }

  /** 再生を始める。前のフレームは 1 枚映ってから剥がす (ここで剥がすと一瞬黒くなる) */
  function startPlaying(video: HTMLVideoElement): void {
    running = true;
    state = "playing";
    void play(video);
    onFrame(video, thaw);
  }

  /**
   * ライブの速さを変える。**同じ値は入れ直さない**。`pacing` は寄せ終わっても 1 を返し続ける。
   * 変えたら数える (`rateChanges`。追っかけで選んだ速さは数えない)
   */
  function steerTo(video: HTMLVideoElement, next: number): void {
    if (video.playbackRate === next) return;
    video.playbackRate = next;
    if (!chasing) rateChanges++;
  }

  /**
   * 始めてよいか。貯まっただけでは始めない。いまの位置のフレームを出せる (`HAVE_CURRENT_DATA`) まで待たないと、
   * 前の局の静止画のまま新しい局の音が鳴る。映像の無い放送で音まで止めないよう、待ちきりにはしない (`START_WAIT`)。
   * 1 枚目が少し止まって見えるのは直さない ([stream.md](../../../docs/stream.md#新しい局の-1-枚目が少し止まるのは直さない))
   */
  function canStart(video: HTMLVideoElement): boolean {
    if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) return true;
    const now = Date.now();
    if (enoughAt === 0) enoughAt = now;
    return now - enoughAt >= START_WAIT;
  }

  /** どれだけ戻れるか (秒)。受け取っている速さから `BUDGET` に収まる長さを出す。測れるまでは `KEEP` */
  function keepFor(): number {
    const seconds = (Date.now() - receivedFrom) / 1000;
    if (receivedFrom === 0 || seconds < 2 || received === 0) return KEEP;
    const perSecond = received / seconds;
    return Math.max(KEEP_LEAST, Math.min(KEEP, BUDGET / perSecond));
  }

  /**
   * 多すぎるバッファを古いほうから削る (止めている間も受け取り続けるので、放っておくと `QuotaExceededError` に着く)。
   * 追っかけはいま出している所より後ろを刈らない (受け取るほうを止める。`pace` の `starved`)。ライブは刈って、
   * 再生位置が刈った所に残っていれば残っている先頭へ移す (置き去りにすると動かなくなる)
   *
   * @param head いま持っている先頭 (秒)
   */
  function trim(head: number): void {
    if (sink === null) return;
    const at = element === null ? 0 : element.currentTime;
    const cut = keepFrom();
    if (head >= cut || trimHeld) return;
    // 捨て終えるまで `busy` なので、終えるまで `pace` は回らず、続けては渡さない
    const mine = feedRun;
    void sink.trim(ours(mine)).catch(() => {
      /*
       * 捨てられなかった。次の塊を足し終えるまで捨て直さない (`trimHeld`)。失敗しても手が空けば `settled` から
       * `pace` が回るので、そのまま捨て直すと待たずに `remove` を繰り返す
       */
      // 作り直したあとの前の MSE の失敗は、新しい MSE の捨て直しを止めない
      if (mine === feedRun) trimHeld = true;
    });
    if (element !== null && at < cut) element.currentTime = cut + AFTER_CUT;
  }

  /**
   * ここより前は捨ててよい (秒。`MseSinkOptions.keepFrom`)。届いている端から戻れる幅 (`keepFor`) より前。
   * 追っかけは、いま出している所の `BEHIND` 秒 (`clock-chase.svelte.ts`) 前より後ろを捨てない
   */
  function keepFrom(): number {
    const want = (bufferEnd() ?? 0) - keepFor();
    if (chase === null) return want;
    const at = element === null ? 0 : element.currentTime;
    return chase.keepFrom(want, at);
  }

  /**
   * 捨てられたコマを足し上げる (`droppedSeen`)。**塊が届くたびに読む** (`pace`)。飛ぶ直前までの
   * ぶんを、Safari が 0 に戻す前に数える
   */
  function countDropped(video: HTMLVideoElement): void {
    const quality = video.getVideoPlaybackQuality?.();
    if (quality === undefined) return;
    const now = quality.droppedVideoFrames;
    decodeLag.frames(Date.now(), quality.totalVideoFrames, now);
    const more = now >= droppedSeen ? now - droppedSeen : now;
    droppedSeen = now;
    if (more > 0) dropped += more;
  }

  /** 貯める量を決め直す (`LiveClock.settle`)。**止まったら伸ばし、無事が続いたら縮める** */
  function settle(): void {
    const now = Date.now();
    const due = pacer.due(now);
    if (due === null) return;
    // 捨てられたコマも同じ間隔で読む (canvas で描くとき。`<video>` のぶんは `pace` が足し上げる)。**選局からの通し**
    if (engine !== null) dropped = engine.dropped;
    /*
     * **遅れが見えない端末は、途切れたら飛び直す** (`unslipping` の上の説明)。測れた遅れ (`slip`) を待たない。
     * 見える端末では飛ばない (遅れていなくても音が 0.02 秒飛ぶ。`slipHidden`)。canvas で描く経路には要らない (映像は音の時計を追うだけ)
     */
    if (
      due.stalled &&
      element !== null &&
      !canvas &&
      unslipping.stalled(element)
    )
      unslipped();
    pacer.settle(now);
    if (engine !== null) engine.target = pacer.target;
  }

  /**
   * 鳴らす。断られたら音をやめて映像だけ出す (前回の局で勝手に始めるので、開いた直後は自動再生として断られる)
   */
  async function play(video: HTMLVideoElement): Promise<void> {
    const mine = feedRun;
    const result = await autoplay(video, silenced);
    if (result === "played") return;
    silenced = true;
    /*
     * 消音でも断られた (`autoplay.ts`)。止めたことにして画面の再生ボタンを押してもらう。動いていることにしたままだと、
     * 進まない位置を詰めようと先へ飛び続け、貯まっていくバッファを回線のせいにして「回線が細いため」と出していた (#3432)。
     * 待っている間に選び直した・入れ替えた・押して止めたときは、もう別の再生なので触らない
     */
    if (result !== "refused" || mine !== feedRun || element !== video || paused)
      return;
    paused = true;
    autoplayRefused = true;
  }

  /** 音を出す。**押されて呼ばれる**。ここまで来ればブラウザは断らない */
  function unmute(): void {
    silenced = false;
    engine?.unmute();
    if (element === null || canvas) return;
    element.muted = false;
    // 自動再生を断られて止めていた。押されたので、再生ボタンと同じく鳴らし始める
    if (autoplayRefused) {
      toggle();
      return;
    }
    void element.play().catch(() => {
      /* 押したのに断られることはない */
    });
  }

  /** 音を止める。備え付けの操作を出さないので、こちらで用意する */
  function mute(): void {
    silenced = true;
    engine?.mute();
    if (element !== null) element.muted = true;
  }

  /**
   * 止める・再開する。止めても受け取りは続き、止めた時点で追っかけに入る (再開しても放送の今へ飛ばない。
   * 戻りたいときは `goLive`)。
   * 自動再生を断られて止めていたライブ (`autoplayRefused`) だけは、再開すると放送の今へ飛ぶ
   */
  function toggle(): void {
    if (element === null) return;
    /*
     * canvas で描く経路は、再開は放送の今から (遡れるほど持っておけない)。
     * 互換モードの追っかけは止めた所から (`RawEngine` の `chase`)
     */
    if (canvas && engine !== null) {
      // 追っかけを録れているところまで鳴らしきったあとは、もう鳴らすものが無い。戻す (シーク) とリクエストし直す
      if (paused && chase !== null && chase.drained) return;
      paused = !paused;
      if (paused) engine.pause();
      else {
        quiet = Date.now() + GRACE;
        engine.resume();
      }
      return;
    }
    if (paused) {
      paused = false;
      /*
       * 自動再生を断られて止めていた。まだ何も見ていないので、ライブは放送の今から鳴らす。
       * 追っかけは開いた位置 (選んだ場面) のまま鳴らす。止めている間は先へ進めていないので、そこが観ようとした所
       */
      if (autoplayRefused) {
        autoplayRefused = false;
        if (chase === null) toLive(element);
      }
      // 抱えきれずに受け取りを止めていた (`starved`。追っかけだけ)。止めた所から読み直す
      if (starved && chase !== null) {
        starved = false;
        void openChase(
          element,
          chase.recordingId,
          chase.base + element.currentTime,
          true,
        );
        return;
      }
      starved = false;
      void element.play().catch(() => {
        /* 押されて呼ばれるので断られない */
      });
    } else {
      paused = true;
      chasing = true;
      element.pause();
    }
  }

  /**
   * 覚えた下限を捨てて測り直す (経路が変わったときの出口)。高すぎる側に外れると 10 分ごとに 0.3 秒ずつしか
   * 下がらない (`nextTarget` の `FORGET`)。貯めているぶんもその場で下限まで詰めて放送の今へ戻す
   */
  function relearn(): void {
    pacer.relearn();
    goLive();
  }

  /** 放送の今へ追いつく。**追っかけをやめて、見ていたぶんを飛ばす** */
  function goLive(): void {
    // canvas で描く経路はいつも放送の今。止めていたら再開するだけ
    if (canvas) {
      if (paused) toggle();
      return;
    }
    if (element === null || !toLive(element)) return;
    if (paused) toggle();
  }

  /** 貯める量だけ手前へ飛んで、追っかけをやめる (`goLive`)。持っているものが無ければ何もせずに false を返す */
  function toLive(video: HTMLVideoElement): boolean {
    const end = bufferEnd();
    const head = bufferStart();
    if (head === null || end === null) return false;
    video.currentTime = Math.max(head, end - pacer.target);
    chasing = false;
    speed = 1;
    video.playbackRate = 1;
    jumped();
    return true;
  }

  /**
   * 字幕の言語を選ぶ。**再エンコードしない**。サーバは載っている言語を全部デコードしていて、
   * 出す言語を視聴者ごとに替えるだけ (`server/live.ts` の `setLanguage`)。待たせている字幕は前の言語なので捨てる
   *
   * @param remember 端末に覚えるか。押して選んだときだけ (番組に合わせて選び直したときは覚えない)
   */
  function setCaptionLanguage(index: number, remember = true): void {
    if (remember) captions.remember(index);
    if (index === captions.language) return;
    captions.language = index;
    clearCaptions();
    feed.send({ type: "language", language: index });
  }

  /** 字幕を出す・消す。端末ごとに覚える (`caption-pref.ts`) */
  function setCaptions(on: boolean): void {
    captions.setOn(on);
    if (element !== null) paint(element.currentTime);
  }

  /**
   * 字幕のストリームを選び直す。音声と同じで再エンコードになる。字幕は映像と同じ ffmpeg でエンコードしている
   * (時刻を揃えるため。`server/captions.ts`)。MediaSource から作り直すので、待たせているぶんも映像も捨てる
   */
  function setCaptionTrack(index: number): void {
    if (index === captionTrack) return;
    if (chase !== null && element !== null) {
      captionTrack = index;
      reopenChase();
      return;
    }
    if (tuned === null) return;
    // 裏で用意している段は、前の字幕でリクエストしてある
    dropSpare();
    // 一覧は同じ局のものなので残す (`forget`)
    forget(true);
    captionTrack = index;
    const command = wantedCommand();
    if (command !== null) feed.send(command);
  }

  /**
   * 追っかけの速さを選ぶ。**遅れて見ているとき (と追っかけ再生) だけ効く。**
   *
   * ライブに張り付いているときに速められては困る (放送より先は無い)。
   * 追いついたら 1 に戻す (`pace`)
   */
  function setSpeed(next: number): void {
    // canvas で描く経路は等速だけ (音を自前で鳴らしている。速めると音程が変わる)
    if (canvas) return;
    // 追っかけ再生 (`chase`) では常に選べる。放送の今より先が無いのはライブだけ
    if (!chasing && chase === null) return;
    speed = next;
    if (element !== null) element.playbackRate = next;
  }

  /**
   * 持っている範囲の中で移る。シークバーを押されたとき。
   *
   * **後ろへ戻したら追っかけに入る。** 入れないと `pacing` が「大きく離れた」と
   * 見て放送の今へ戻すので、戻した先が 1 秒も映らない
   */
  function seek(to: number): void {
    const start = bufferStart();
    const end = bufferEnd();
    if (element === null || start === null || end === null) return;
    const at = Math.min(end, Math.max(start, to));
    element.currentTime = at;
    // 端の近くへ戻しただけならライブのまま。少しの操作で追っかけにしない
    if (!pacer.atLive(end - at)) chasing = true;
    jumped();
  }

  /**
   * 追っかけのシーク。**二段構え。**
   *
   * 手元に残っている範囲なら `video.currentTime` を動かすだけ (一瞬)。
   * 外なら `chase` を送り直してサーバに ffmpeg ごと立て直させる。元の TS に
   * 時間の索引は無いので、飛び先はバイト比例で当たりを付ける (`server/chase.ts`)
   */
  function chaseSeek(to: number): void {
    if (chase === null || element === null) return;
    // 互換モードは手元に戻れるほど持っていない (圧縮のまま持つのは先だけ)。いつもリクエストし直す
    if (canvas) {
      void openChase(element, chase.recordingId, to, true);
      return;
    }
    const local = to - chase.base;
    const start = bufferStart();
    const end = bufferEnd();
    if (start !== null && end !== null && local >= start && local <= end) {
      element.currentTime = local;
      // 末尾まで再生し終えると、ブラウザが `<video>` を自分で止める (`paused` は false のまま)。手前へ戻したら続きを再生する
      if (!paused && element.paused && !element.ended)
        void element.play().catch(() => undefined);
      jumped();
      return;
    }
    void openChase(element, chase.recordingId, to, true);
  }

  /**
   * 再生の状態だけ初期に戻す。**繋ぎ直さない。**
   *
   * 音声を選び直したときはサーバが再エンコードするので、MediaSource は作り直すが繋ぎ直す
   * 必要は無い (`setAudio`)。MediaSource を作り直す `start` からも通る
   */
  function clear(): void {
    // 前の MSE に並んでいる塊は足さない (`ours`)。開く前なら、開いても何もしない
    sink?.destroy();
    sink = null;
    feedRun++;
    finishing = false;
    trimHeld = false;
    mseCodec = null;
    running = false;
    delay = null;
    paused = false;
    autoplayRefused = false;
    // 取り直すのだから、捨てたことは持ち越さない
    starved = false;
    live = true;
    // 局や音声を選び直したら、追っかけていた場所はもう無い
    chasing = false;
    speed = 1;
    oldest = 0;
    newest = 0;
    position = 0;
    loadedAhead = null;
    slip = 0;
    slipMost = 0;
    decodeLag.reset();
    rateChanges = 0;
    enoughAt = 0;
    // 作り直すと元の数も 0 から数え直す。いまの値を起点にして、前の局のぶんを持ち越さない
    dropped = 0;
    droppedSeen = element?.getVideoPlaybackQuality?.().droppedVideoFrames ?? 0;
    // 局が変われば物差しごと変わる。次の `clock` を待つ
    broadcast = null;
    fromAir = null;
    // 作り直した MediaSource は開いている。読み切りの印は次の `ended` が立て直す
    ending = false;
    stuck = false;
  }

  /**
   * 繋ぎも含めて閉じる。**画面を離れるときと、繋ぎ直すとき**
   *
   * @param keepList 選んでいる字幕を残すか (`forget`)。同じ局へ繋ぎ直すときだけ true
   */
  function reset(keepList = false): void {
    feed.close();
    forget(keepList);
  }

  /**
   * 受け取ったものを忘れる。**接続はそのまま。**
   *
   * **待たせている字幕は必ず捨てる。** 再エンコードになれば mp4 の時刻は 0 から
   * 数え直しになるので、前の時刻で待たせているものは**どれも合わなくなる**
   * (音声やエンコード方式を選び直しただけでも再エンコードになる。`server/live.ts`)。
   *
   * @param keepList 選べる字幕の一覧は残すか。**同じ局の中での選び直しだけ
   *   true**。局が変われば持っている字幕も変わる (字幕そのものが無い局もある)
   */
  function forget(keepList: boolean): void {
    clearCaptions();
    if (!keepList) {
      captionTracks = [];
      captionTrack = 0;
      captions.languages = [];
      // **局ごとのもの。** 局を変えたら、前の局のアプリを出したままにしない
      hybridcast = [];
    }
    clear();
  }

  /** 待たせている字幕を捨てる。**再エンコードのたび** (`forget` の説明) */
  function clearCaptions(): void {
    captions.reset();
  }

  /**
   * **追っかけで番組が替わって作り直した** (`restart`)。届いたぶんを観終えてから、観ていた位置をリクエストし直す。
   *
   * ライブと違って、届いたぶんは観ている位置より先にある (倍速で送り込まれている。`server/chase.ts`)。すぐ
   * リクエストし直すとそこを飛ばしてしまう。サーバは変わったところの近くをリクエストされたら、変わったところから
   * 読む (`server/chase.ts` の `resumePlan`)。続けて来たら (`RESTART_CALM`) いつもの繋ぎ直しに乗せる
   *
   * @param wait いつもの繋ぎ直しの待ちに乗せるか
   */
  function resumeChase(wait: boolean): void {
    if (resuming !== null) clearInterval(resuming);
    /** 位置が最後に進んだ時刻。**手元が残ったまま進まなくなっても待ち続けない** (`RESUME_STUCK`) */
    let movedAt = Date.now();
    let last = -1;
    resuming = setInterval(() => {
      if (left || chase === null || element === null) {
        stopResuming();
        return;
      }
      const onCanvas = canvas && engine !== null;
      const now = onCanvas ? position : element.currentTime;
      if (paused || now !== last) movedAt = Date.now();
      last = now;
      if (paused) return;
      const ahead = onCanvas
        ? (engine?.lead ?? 0)
        : (bufferEnd() ?? element.currentTime) - element.currentTime;
      if (ahead > RESUME_LEFT && Date.now() - movedAt < RESUME_STUCK) return;
      stopResuming();
      // <video> の位置は届いたときにしか写していない (`pace`)。もう届かないので、ここで写す
      if (!onCanvas) {
        position = tenth(element.currentTime);
        loadedAhead = tenth(
          aheadOf(sink?.buffered() ?? [], element.currentTime),
        );
      }
      if (wait) reconnect();
      else reopenChase();
    }, RESUME_EVERY);
  }

  function stopResuming(): void {
    if (resuming !== null) clearInterval(resuming);
    resuming = null;
  }

  /** 画面を離れる。**貼ったフレームも剥がす**。戻ってきたときに残っていては困る */
  function stop(): void {
    left = true;
    retry.cancel();
    dropSpare();
    if (adaptTimer !== null) clearInterval(adaptTimer);
    adaptTimer = null;
    stopResuming();
    // 離れたら試しのデータは取り続けず、段の断り書きも書き換えない
    probing?.abort(LEFT);
    probing = null;
    warning.close();
    reset();
    stopRaw();
    thaw();
    // 字幕を描くものも破棄する (canvas の大きさを読む `ResizeObserver` を外す)
    captions.close();
    // コマごとの貼り直し (`follow`) も止める
    following = null;
  }

  /** 出せなかったことにする。**貼ったフレームは剥がす**。動いて見えるほうが悪い */
  function fail(text: string): void {
    state = "error";
    message = text;
    retry.flowing();
    // 段を上げたあとの待ち (`upAsk`) を残すと、エラーの画面のまま段を下げてリクエストし直す
    upAsk = null;
    // 裏で用意している段に入れ替えると、エラーの画面のまま再生が進む
    dropSpare();
    thaw();
    /*
     * 選局が済まなかった (サーバが断った・繋がらなかった)。データ放送は閉じずに前の局のまま (`closing`)。
     * 選局の指示より先にやめた受信のリクエストを戻す (サーバが前の局を流したままなら、前の局のものが届く)
     */
    if (closing !== null) {
      closing = null;
      syncData();
    }
  }

  /**
   * 待ってから繋ぎ直す (いちばん多いのはサーバの入れ替え)。待ちは倍々で 10 秒まで (`retryWait`)。回数の上限は置かない (`retry`)
   */
  function reconnect(): void {
    if (
      retry.waiting ||
      left ||
      (tuned === null && chase === null) ||
      element === null
    )
      return;
    state = "connecting";
    message = "";
    retry.schedule(() => {
      if (left || element === null) return;
      if (chase !== null) {
        reopenChase();
        return;
      }
      if (tuned === null) return;
      // 局は変わらないので、選べる字幕の一覧は残す
      void tune(element, tuned, true);
    });
  }

  /**
   * 音声を選び直す。繋ぎ直さずにリクエストし直す。サーバは音声ごとに別の ffmpeg を回すので MediaSource から
   * 作り直しになるが、チューナーはそのままで、前のフレームを貼っておくので黒くはならない
   */
  function setAudio(id: string): void {
    if (element === null || id === audio) return;
    // MPEG-2 では再エンコードしない。TS には全部の音声が入っている (`RawEngine.selectAudio`。ライブも追っかけも)
    if (raw && engine !== null) {
      audio = id;
      // データ放送が選んだ音声は番組表の一覧に無い。選んでいる間は足して「音声」に出し、戻したら外す (サーバの `nowPlaying` と同じ)
      const chosen = broadcastTrack(id);
      audios = audios.filter((track) => broadcastTrack(track.id) === undefined);
      if (chosen !== undefined) audios = [...audios, chosen];
      if (tuned !== null) {
        tuned = { ...tuned, audio: id };
        remember(tuned, choice);
      }
      pickAudio();
      return;
    }
    if (chase !== null) {
      audio = id;
      reopenChase();
      return;
    }
    if (tuned === null) return;
    // 局は変わらないので、選べる字幕の一覧はそのまま使える (`forget`)
    void tune(element, { ...tuned, audio: id }, true);
  }

  /**
   * コーデックのメニューで選ぶ (自動・エンコードするもの・MPEG-2)。音声と同じ扱い (`setAudio`) で、選んだものは
   * **この端末に覚える** (`LAST_COOKIE`。ライブだけ)。選び直したなら前の断り書きは用済みで、打ち切っていた形式も試し直す。
   * 決まる形式が今と同じならリクエストし直さない (自動で AV1 になっていて AV1 を選んだ、など)
   */
  function setChoice(next: LiveChoice): void {
    // 互換モードで描けない形式は選ばせない (並べるが押せない。`unavailable`)
    if (next !== "auto" && next !== "raw" && unavailable().includes(next))
      return;
    const before: LiveFormat = rawChosen && raw ? "raw" : codec;
    choice = next;
    // データセーバーは「自動」の上限。手で選んだらオフにする (`toggleDataSaver`)
    if (next !== "auto" && dataSaver) keepDataSaver(false);
    warning.clear();
    standing = null;
    compatGaveUp = false;
    av1GaveUp = false;
    hevcGaveUp = false;
    broadcastHevc.retry();
    rawGaveUp = false;
    rungOff.clear();
    // 手で選んだものは段を下げない (`adapt`)。下げていたら元の画質でリクエストし直す
    if (next !== "auto") asked = 0;
    if (element === null) return;
    if (tuned !== null) remember(tuned, choice);
    // 裏で用意している段は、選ぶ前に決めたもの。リクエストし直さないときに残すと、あとで入れ替わる
    dropSpare();
    reselect(before);
  }

  /**
   * **選び直したあと、リクエストし直すか決める** (`setChoice`・`toggleDataSaver`)。決まる形式と段が今と同じならリクエストし直さない。
   * `before` は選び直す前の形式。リクエストし直したら true
   */
  function reselect(before: LiveFormat): boolean {
    // MPEG-2 をデコードできるかをまだ確かめていなければ、決まる形式が分からない。リクエストし直して確かめる
    const unknown = rawProblem === undefined && needsRawCheck();
    const want = askedNow();
    // 段を下げて流しているなら、形式はサーバが選んでいる。自動のままなら変わらない
    const same =
      served === 0 && want === 0
        ? decideFormat() === before
        : inUse() === "auto" && want === served;
    if (!unknown && same && state !== "error") {
      // リクエストし直さなくても、選んだものを使えない理由は出す (MPEG-2 をデコードできない端末で MPEG-2 を選んだ。`pickFormat`)
      if (served === 0 && want === 0) pickFormat();
      return false;
    }
    requestAgain();
    return true;
  }

  /** データセーバーを切り替えて、端末に覚える (`data-saver.ts`) */
  function keepDataSaver(on: boolean): void {
    dataSaver = on;
    write(DATA_SAVER_KEY, on ? "1" : "0");
  }

  /**
   * **データセーバーを切り替える** (⚙ の「データセーバー」)。切り替えると「自動」として扱うか (`inUse`) と段の上限
   * (`askedNow`) が変わるので、選び直しと同じく決め直す (`reselect`)。断り書きは出さない (人が選んだことで、コーデックの行の値で分かる)。
   * 回線で段を替える `act` は使わない (断り書きを出し、`lastDown` を残して切れたときに元の段へ戻す)。
   * オフにしたら開いたときと同じく段 0 から (足りなければ今の決め方で下げる)。音声だけのまま「自動」なら、戻すのは今の決め方に任せる
   */
  function toggleDataSaver(): void {
    const before: LiveFormat = rawChosen && raw ? "raw" : codec;
    keepDataSaver(!dataSaver);
    if (element === null) return;
    dropSpare();
    upAsk = null;
    standing = null;
    lastDown = null;
    const from = served;
    const up = !dataSaver && inUse() === "auto" && asked !== "audio";
    if (!dataSaver && (inUse() !== "auto" || asked !== "audio")) asked = 0;
    // 上げた段がいつまでも映り始めなければ戻す (`adapt` の `PROBE_START`)。回線で上げたときと同じ
    if (reselect(before) && up && from !== 0) upAsk = { from, at: Date.now() };
  }

  /** データセーバーがオンで、段を動かせる (`canStep`) か。オンでも動かせない端末では上限を掛けない */
  function capped(): boolean {
    return dataSaver && canStep();
  }

  /** リクエストする段。データセーバーの上限を掛ける (`capStep`)。`asked` は回線で決めた段のまま持つ */
  function askedNow(): Step {
    return capStep(asked, capped());
  }

  /**
   * 段を動かせるか (段を下げた変換を受け取れるか)。受け取れるコーデックが無い (MSE の無い端末・互換モードを打ち切った)、
   * 互換モードで H.264 を描けないときは動かせない。段を下げた先は、GPU でもソフトウェアでも AV1 をその段で
   * 出せなければ H.264 になる (`server/live.ts` の `rungCodec`)
   */
  function canStep(): boolean {
    const list = playable();
    return list.length > 0 && !(compat && !list.includes("h264"));
  }

  /** 選んでいるものから決まる形式が、MPEG-2 になりうるか (デコードできるかを確かめる必要があるか)。4K の局の放送のままは HEVC */
  function needsRawCheck(): boolean {
    // データセーバーで段を下げるなら、MPEG-2 では流さない
    if (capped()) return false;
    return (
      broadcastKind() === "mpeg2" &&
      (inUse() === "raw" || (inUse() === "auto" && options.indoor === true))
    );
  }

  /** いまの局の放送のコーデック (`Tuned.broadcast`)。追っかけは録画の放送のコーデック (4K の局の録画は HEVC。`openChase`) */
  function broadcastKind(): BroadcastCodec {
    return chase === null ? (tuned?.broadcast ?? "mpeg2") : chase.broadcast;
  }

  /**
   * サーバが送ってきた型 (`codecs`) を受け取れる MSE。受け取れなければ null。iPhone の Safari には MediaSource が無く、
   * ManagedMediaSource だけがある (`ts/media-source.ts`)。MP4 の `Opus` は小文字でも問い合わせる (`live.ts` の `mseType`。
   * 小文字で渡すのは `MseSink`)
   */
  function mseFor(codecs: string): PickedMediaSource | null {
    const picked = pickMediaSource();
    if (picked === null) return null;
    const type = mseType(codecs, (t) => picked.Source.isTypeSupported(t));
    return picked.Source.isTypeSupported(type) ? picked : null;
  }

  /** MSE で再生できるか (`#lib/live.ts` の `codecsFor` で問い合わせる。サーバが渡すものと同じ) */
  function mseCan(next: LiveCodec): boolean {
    return msePlayable(codecsFor(next));
  }

  /**
   * 放送の HEVC を再生できるかの控え。型 (4K・8K) ごとに、その局を開くとき (`begin`) か、答えで型が分かったとき
   * (`checkBroadcastHevc`) に 1 回だけ調べる
   */
  const broadcastHevc = new BroadcastHevcMemory();

  /** いま開いている局か追っかけの録画。`broadcastHevc` が型を覚える鍵 */
  function broadcastKey(): string | null {
    if (chase !== null) return `chase:${chase.recordingId}`;
    return tuned === null ? null : String(tuned.serviceId);
  }

  /** いまの局の放送の HEVC の型。サーバの答えを受けるまでは 4K の型 */
  function broadcastType(): string {
    return broadcastHevc.typeOf(broadcastKey());
  }

  /** 放送の HEVC をその型で再生できるかを調べて覚える (`#lib/hevc-4k.ts`)。もう調べていれば何もしない */
  async function probeBroadcastHevc(type: string): Promise<void> {
    if (broadcastHevc.known(type)) return;
    broadcastHevc.found(
      type,
      await broadcastHevcPlayable(
        browserHevcProbe(pickMediaSource()?.Source),
        type,
      ),
    );
  }

  /**
   * 放送が HEVC と答え (`tuned`) で分かったときと、答えの型がまだ調べていないもの (8K の局) だったときに確かめる。
   * 再生できなければ、その型をやめて次の形式に移る (`giveUpCodec`)
   */
  function checkBroadcastHevc(): void {
    const type = broadcastType();
    if (broadcastHevc.known(type)) return;
    void probeBroadcastHevc(type).then(() => {
      // 調べている間に、局を替えたか、`start` が先にやめていれば何もしない
      if (
        codec === "hevc" &&
        remuxedHevc() &&
        broadcastType() === type &&
        broadcastHevc.refused(type) &&
        !broadcastHevc.hasQuit(type)
      )
        giveUpCodec("hevc", type);
    });
  }

  /** いまの `hevc` が、放送の HEVC の詰め替えか (段を下げたものはサーバがエンコードしたもの) */
  function remuxedHevc(): boolean {
    return broadcastKind() === "hevc" && served === 0;
  }

  /** H.265 を使えるか。4K の局は放送の HEVC の詰め替えを再生できるか、追っかけでない TS の局はサーバがその場でエンコードできて (`options.hevc`) 受け取れるか */
  function hevcCan(): boolean {
    if (compat) return false;
    if (broadcastKind() === "hevc") return broadcastHevc.can(broadcastType());
    return (
      !hevcGaveUp && chase === null && options.hevc === true && mseCan("hevc")
    );
  }

  /**
   * **サーバがその場でエンコードできる並び。** 4K の局 (`broadcastKind` が `hevc`) は `options.uhdCodecs`、ほかは `options.liveCodecs`。
   * TS で送る 4K の局は、答え (`tuned`) で HEVC と分かってから 4K の局の並びに替わる
   */
  function encodable(): readonly LiveCodec[] {
    return broadcastKind() === "hevc"
      ? (options.uhdCodecs ?? ["h264"])
      : (options.liveCodecs ?? ["h264"]);
  }

  /**
   * **コーデックのメニューに並べる、エンコードするもの (1 つだけ)。** サーバがその場でエンコードできる並び (`encodable`) の
   * 先頭から、この端末で再生できるもの (`#lib/live-choice.ts` の `shownCodec`)。再生できるかは `mseCan` (互換モードなら描けるか) で見て、
   * 途中で打ち切ったか (`av1GaveUp` など) は見ない (見るとメニューが開いている間に入れ替わる)。
   * H.265 は追っかけ・互換モード・4K の局 (放送のままが HEVC の詰め替え) では出さないので並びから外す
   */
  function menuCodec(): LiveCodec | null {
    const noHevc = compat || chase !== null || broadcastKind() === "hevc";
    const codecs = encodable().filter((id) => !(noHevc && id === "hevc"));
    return shownCodec(codecs, (id) => (compat ? canvasCan(id) : mseCan(id)));
  }

  /** いま使う選択。覚えていたエンコードするものは、メニューに並んでいるもの (`menuCodec`) と同じときだけ (`keptChoice`) */
  function inUse(): LiveChoice {
    // データセーバーは「自動」の上限。覚えている選択は書き換えない
    if (dataSaver) return "auto";
    return keptChoice(choice, menuCodec());
  }

  /**
   * **選んでいるものから、リクエストする形式を決める。** 自動なら `autoCodec`。選んだものは使えればそのまま、
   * 使えなければ外と同じ順 (AV1 → H.265 → H.264、互換モードは AV1 → H.264 → MPEG-2) で代わりを探す。何も使えなければ null。
   * 使えるかは、MPEG-2 はデコードできて打ち切っていないか、AV1・H.265・H.264 は受け取れて (互換モードなら描けて) 打ち切っていないか。
   * H.265 はそのうえで、サーバがその場で出せるときだけ (`options.hevc`)。互換モードと TS の局の追っかけでは使わない。
   * 自動で選ぶ形式のうち、エンコードするものは、サーバがその場でエンコードできるもの (`encodable`) を先に選び、どれも使えなければほかのものも選ぶ。
   * ライブと追っかけで決め方は同じ (使えない形式を外すだけ)。
   * **4K の局は、放送のままが HEVC の詰め替え** (`BroadcastCodec`)。MPEG-2 の場所に HEVC が入り (`autoOrder`)、H.265 は
   * 放送の HEVC を再生できるか (`hevcCan`) で決める
   */
  function decideFormat(): LiveFormat | null {
    const kind = broadcastKind();
    const can = {
      // データセーバーで段を下げるなら、放送のままの MPEG-2 では流さない (段を下げるのは変換だけ)
      rawOk: kind === "mpeg2" && rawProblem === null && !rawGaveUp && !capped(),
      av1: compat
        ? !compatGaveUp && compatSupport?.av1 === true
        : !av1GaveUp && mseCan("av1"),
      hevc: hevcCan(),
      h264: compat
        ? !compatGaveUp && compatSupport?.h264 === true
        : mseCan("h264"),
      compat,
      live: encodable(),
      broadcast: kind,
    };
    const chosen = inUse();
    if (chosen === "auto")
      return autoCodec({ ...can, indoor: options.indoor === true });
    const wanted = chosen === "raw" ? broadcastFormat(kind) : chosen;
    const ok = wanted === "raw" ? can.rawOk : can[wanted];
    return ok ? wanted : autoCodec({ ...can, indoor: false });
  }

  /**
   * 形式を決めて (`decideFormat`)、リクエストする形式 (`codec`・`rawChosen`) に移す。選んだものと違う形式になったら
   * 理由を断り書きに出す (先に出ている理由があればそちら)。何も使えなければ理由を出して false
   */
  function pickFormat(): boolean {
    const kind = broadcastKind();
    // MPEG-2 を選んでいてもデコードできない端末では、選択を自動に戻して覚え直す (開くたびに断り書きが出る)
    if (
      inUse() === "raw" &&
      kind === "mpeg2" &&
      typeof rawProblem === "string"
    ) {
      note(`MPEG-2 を再生できません: ${rawProblem}`);
      choice = "auto";
      if (tuned !== null) remember(tuned, choice);
    }
    const next = decideFormat();
    if (next === null) {
      fail("再生できる形式がありません");
      return false;
    }
    const chosen = inUse();
    const wanted = chosen === "raw" ? broadcastFormat(kind) : chosen;
    if (chosen !== "auto" && next !== wanted && warning.text === "")
      note(
        `${formatLabel(chosen, kind)} を再生できないため、${formatLabel(next)} に切り替えました`,
      );
    rawChosen = next === "raw";
    if (next !== "raw") codec = next;
    if (tuned !== null) tuned = { ...tuned, codec, raw: rawChosen };
    return true;
  }

  /**
   * データ放送を出す・やめる (テレビの d ボタン)。
   *
   * **サーバはリクエストされてからデコードする。** 押すまでは 1 バイトも届かないかわりに、
   * 押してから出るまでカルーセルが一周するのを待つことになる
   * (`server/databroadcast.ts`)。
   */
  function setData(on: boolean): void {
    if (broadcastData.show === on) return;
    broadcastData.show = on;
    // 選局の答えを待っている間に押したら、次の局で開く・閉じる。答えが届いても閉じない
    closing = null;
    syncData();
  }

  /** データ放送を自動で受信するかを切り替える。端末ごとに覚える (`data-receive.ts`) */
  function toggleReceiveData(): void {
    broadcastData.toggleReceive();
    syncData();
  }

  /** いまサーバにリクエストしたいか (`wantsData`)。`open` はデータ放送を開いているか */
  function wantData(open = broadcastData.show): boolean {
    return wantsData({
      open,
      auto: broadcastData.receive,
      tuned: tuned !== null,
      autoStart,
      switching: closing !== null,
    });
  }

  /**
   * サーバにリクエストするかを、開いているか・自動で受信するか・局を映しているか・入口に自動起動の指定があるかから
   * 決め直す (`wantsData`)。変わったときだけ送る。**リクエストは選局の指示のあとに送る**。前の局のセッションにリクエストすると、
   * 前の局のものが届く (やめるほうは選局の指示より先に送ってよい。`begin`)
   */
  function syncData(): void {
    const want = wantData();
    // 受け取らないなら、待たせてあるぶんも捨てる
    if (!want) broadcastData.drop();
    if (want === askedData || !feed.open) return;
    askedData = want;
    feed.send({ type: "data", on: want });
  }

  /**
   * データ放送の通知を受け取る先を預かる。**描く側がいるときだけ渡す。**
   *
   * 渡す形式はデコードする側と描く側の取り決め (`ResponseMessage`。`packages/arib/src/bml-protocol.ts`) なので、
   * ここは素通しでいい。
   *
   * **預かった時点で、待たせてあるぶんを先に流す** (`DataLayer.listen`)
   */
  function listenData(
    handler: ((message: ResponseMessage) => void) | null,
  ): void {
    broadcastData.listen(handler);
  }

  /**
   * 重ねるものの置き場を預かる。**画面が組み上がってから 1 回だけ。**
   *
   * @param frozen 切り替えの間、前のフレームを貼っておく先 (`freeze`)
   * @param subtitles 字幕を重ねる先 (`paint`)
   * @param box canvas で描くとき、RawEngine の canvas を差し込む先 (`host`)。省くと `<video>` の親
   */
  function attach(
    frozen: HTMLCanvasElement,
    subtitles: HTMLCanvasElement,
    box: HTMLElement | null = null,
  ): void {
    still = frozen;
    captions.attach(subtitles);
    host = box;
  }

  /**
   * 選局する。**繋がっていれば繋ぎ直さない。**
   *
   * @param keepList 選べる字幕の一覧を残すか。**同じ局の中での選び直しだけ
   *   true** (`forget` の説明)。待たせている字幕はいつも捨てる
   */
  async function tune(
    video: HTMLVideoElement,
    target: Tuned,
    keepList = false,
  ): Promise<void> {
    chase = null;

    // 別の局へ移るなら、カードの番号は選局したエージェントから知らされ直す (`card`)
    if (!keepList) cardId = null;
    if (!keepList) openedVideoless = false;
    /*
     * 別の局へ移るなら、サーバが選局を受けたら (`tuned`) データ放送を閉じる (`closingOnTune`)。それまでは前の局の
     * データ放送を出したままで、受信のリクエストは `begin` の `syncData` で選局の指示より先にやめる。
     * リクエストし直し (`requestAgain`・`reconnect`) もここを通り、答えの来ていない局を待ち直す
     */
    closing = closingOnTune(onAir?.serviceId ?? null, target.serviceId);
    tuned = target;
    audio = target.audio ?? "";
    /*
     * 形式はメニューの選択 (`choice`) から `begin` が決め直す (`pickFormat`。`target` の `codec`・`raw` は使わない)。
     * 局を変えても選択は引き継ぐ (その端末で出るかの話)。覚えておくと次に開いたときサーバが同じ決め方で先回りする (`warm`)
     */
    remember(target, choice);
    await begin(video, keepList);
  }

  /**
   * 追っかけ再生を開く ([issue #16](https://github.com/danything/denpa/issues/16))。
   * **録画中の録画を、いま録れているところまで観る。** 再生の仕組みも接続のしかたもライブと
   * 同じで、送る指示だけ違う (`chase`)。範囲の外へのシークもこれ。
   * サーバが ffmpeg ごと立て直す (選局し直しと同じ流儀)。
   * `broadcast` は録画の放送のコーデック (4K の局の録画は `hevc`。放送のままは HEVC の詰め替え)。省けば、同じ録画を開き直すなら前のまま
   */
  async function openChase(
    video: HTMLVideoElement,
    recordingId: number,
    at = 0,
    keepList = false,
    broadcast?: BroadcastCodec,
  ): Promise<void> {
    tuned = null;
    // 追っかけは局を選ばない。待っていた選局の答え (`closing`) はもう来ないので、データ放送は閉じない
    closing = null;
    // 同じ録画を開き直すなら、物差しと放送のコーデックは前のまま (`ChaseClock.reopen`)
    if (chase?.recordingId === recordingId) {
      chase.reopen(at);
      if (broadcast !== undefined) chase.broadcast = broadcast;
    } else chase = new ChaseClock(recordingId, at, broadcast ?? "mpeg2");
    await begin(video, keepList);
  }

  /** 追っかけを再生していた位置から開き直す (再エンコード・繋ぎ直しのたび。通しの位置は分かる) */
  function reopenChase(): void {
    if (chase !== null && element !== null)
      void openChase(element, chase.recordingId, chase.base + position, true);
  }

  /**
   * 局を選ぶ (画面から)。**録画に譲っていたことは忘れる**。選び直したのは本人で、
   * 戻る先も追っかけももう要らない。リクエストし直し・再エンコードの中から呼ぶ `tune` は忘れない
   */
  function choose(video: HTMLVideoElement, target: Tuned): Promise<void> {
    fallback = null;
    yielded = null;
    returning = false;
    return tune(video, target);
  }

  /**
   * リクエストし直しても入れなかった。**チューナーを取り上げた録画の追っかけに切り替える** (録れているところの少し手前から)。
   * 戻る先 (いまリクエストしていたライブ) は覚えておく (`backToLive`)
   *
   * @param refused 「ライブに戻る」を試して入れなかったのか (取り上げられた直後のリクエストし直しなら false)
   */
  function giveWay(recording: YieldedRecording, refused: boolean): void {
    const back = tuned ?? yielded?.back;
    if (element === null || back === undefined) return;
    fallback = null;
    returning = false;
    yielded = { recording, back, refused };
    // リクエストし直しで伸びた待ちは持ち越さない (追っかけが切れたら 1 秒から繋ぎ直す)
    retry.flowing();
    // 4K の局の録画は HEVC で開く (省くと MPEG-2 として開き、HEVC を受け取れない端末がリクエストし直しを繰り返す)
    void openChase(
      element,
      recording.id,
      CHASE_EDGE,
      false,
      recording.broadcast,
    );
  }

  /** 「ライブに戻る」。同じ局をリクエストし直し、入れなければ追っかけに戻る (`giveWay`) */
  function backToLive(): void {
    if (yielded === null || element === null || returning) return;
    returning = true;
    void tune(element, yielded.back);
  }

  /**
   * リクエストし直したライブの中身が届いた。**入れた**ので、譲っていたことは忘れる。
   *
   * **このリクエストへの `tuned` より前に届いたものは数えない** (`startup.tuned`)。繋がっている接続でリクエストし直すと、
   * サーバが受けるまで前のもの (取り上げられたライブ・追っかけの元の TS) が届き続ける。数えていた頃は、「ライブに戻る」で
   * 入れなかったのに追っかけの残りで入れたとみなし、追っかけに戻らずに「選局できませんでした」で止まった。
   *
   * 単体テストは無い。確かめたいのは WebSocket に届く順 (追っかけの元の TS → `tuned` → 新しい中身) と、それを受ける
   * `begin`・`applyTuned`・`reportStartup` のつながりで、どれも `playbackCore` の中の変数を使うので、外から組み立てて
   * 動かす単体の土台が無い。e2e の `34-live-yield.spec.ts` の「別のチャンネルの録画に取り上げられ、入れなければ録画の追っかけに
   * 切り替える」(MPEG-2) が、「ライブに戻る」で入れずに追っかけに戻るのを確かめる
   */
  function arrived(): void {
    // `startup` は `tuned` が届いて最初のコマを映すまで残る (`reportStartup`)。null なら届いている
    if (tuned === null || (startup !== null && startup.tuned === undefined))
      return;
    fallback = null;
    if (!returning) return;
    returning = false;
    yielded = null;
  }

  /**
   * いまリクエストしたいこと。**繋いだ直後と繋ぎ直しで同じものを送る**。
   * 中身を書き写していた頃は、足したものをどちらかへ足し忘れると
   * 「繋ぎ直したときだけ抜ける」という出方をした
   */
  function wantedCommand(): Command | null {
    if (chase !== null) {
      // 段は選局と同じに足す (音声だけも `codec: "audio"`)。`codec` より後ろに置いて、音声だけなら上書きする
      const lowered = stepFields(askedNow(), playable(), playableAll());
      return {
        type: "chase",
        recordingId: chase.recordingId,
        at: chase.base,
        ...(audio === "" ? {} : { audio }),
        codec,
        caption: captionTrack,
        language: captions.language,
        raw: wantsRaw(),
        ...lowered,
      };
    }
    if (tuned !== null) {
      const tuner = pinnedTuner();
      return {
        type: "tune",
        ...tuned,
        caption: captionTrack,
        language: captions.language,
        raw: wantsRaw(),
        ...(tuner === null ? {} : { tuner }),
        // 段を下げるなら段と再生できるコーデック (コーデックはサーバが選ぶ)。放送のままは外す
        ...stepFields(askedNow(), playable(), playableAll()),
      };
    }
    return null;
  }

  /**
   * MPEG-2 でリクエストするか。**MPEG-2 を選んでいて、デコードできて、まだ打ち切っていない**とき
   */
  function wantsRaw(): boolean {
    return rawChosen && rawProblem === null && !rawGaveUp;
  }

  /** 互換モードで描けない形式。**切り替えで選ばせない** (互換モードでなければ空) */
  function unavailable(): LiveCodec[] {
    if (!compat || compatSupport === null) return [];
    return LIVE_CODECS.map((c) => c.id).filter((id) => !canvasCan(id));
  }

  /** 互換モードで描けるか (`raw/support.ts` の `canvasSupport`)。H.265 は互換モードでは使わない */
  function canvasCan(id: LiveCodec): boolean {
    return id !== "hevc" && compatSupport?.[id] === true;
  }

  /**
   * 互換モードの支度 (`begin` の最初)。**入っていなければ何もしない。**
   *
   * 運転中の注意をまだ見せていなければ見せて、押されるまで待つ。描ける形式と MPEG-2 をデコードできるかを調べる
   * (どの形式にするかは `pickFormat`。**`<video>` には戻らない**。どれも描けなければ理由を出してリクエストしない)
   */
  async function prepareCompat(): Promise<void> {
    compat = canvasVideo();
    if (!compat) return;
    if (!driveNoticeSeen() && options.confirm !== undefined)
      await options.confirm();
    compatSupport ??= await canvasSupport();
    if (rawProblem === undefined) rawProblem = rawUnsupported();
  }

  /**
   * `begin` を呼んだ回数。待っている間 (デコードできるかの確認・運転中の注意・チケット) に選び直された・画面を離れたら、
   * 古いほうはそこでやめる (`superseded`)。続けると WebSocket が 2 本開き、閉じられないほうが前の局を流し続ける
   */
  let begun = 0;

  /** `mine` 回目の `begin` より後に選び直されたか、画面を離れたか */
  function superseded(mine: number): boolean {
    return mine !== begun || left;
  }

  /** 繋いでリクエストする。選局 (`tune`) と追っかけ (`openChase`) の共通の後半 */
  async function begin(
    video: HTMLVideoElement,
    keepList: boolean,
  ): Promise<void> {
    const mine = ++begun;
    // 裏で用意していた段はやめる (選び直した・リクエストし直す)
    dropSpare();
    startup = { at: performance.now() };
    element = video;
    left = false;
    // リクエストし直すのはこれ。観終えるのを待っていたなら、もう待たない (`resumeChase`)
    stopResuming();
    // 繋ぎ直しを待っている間に選び直した。残すと、待ちが明けたときに映っている局をもう一度リクエストして映像が止まる
    retry.cancel();
    /*
     * **MPEG-2 になりうるなら、デコードできるかを先に確かめる** (1 回だけ。`raw/support.ts`)。
     * MPEG-2 を選んでいる・自動で家の中から開いた (`needsRawCheck`)。デコードできない端末では最初から
     * エンコードしたものをリクエストする (選んでいたなら理由を断り書きに出す。`pickFormat`)
     */
    if (needsRawCheck() && rawProblem === undefined) {
      rawProblem = rawUnsupported();
    }
    // AV1 をデコードできるかを先に確かめる (1 回だけ。`#lib/mse-playable.ts`)
    await probeAv1();
    // 4K の局なら、放送の HEVC を再生できるかを先に確かめる (型ごとに 1 回だけ。`#lib/hevc-4k.ts`)
    if (broadcastKind() === "hevc") await probeBroadcastHevc(broadcastType());
    await prepareCompat();
    // 繋ぎ直す印 (`freshSocket`) は、後から来た選局が使うので残す。流せる形式が無くて止めるなら下ろす
    if (superseded(mine)) return;
    if (!pickFormat()) {
      freshSocket = false;
      return;
    }
    // 数え直す。再エンコードでも MediaSource から作り直しになるので、前の数は続きではない
    stalls = 0;
    // 段を決めるのに測った値も捨てる (`forgetMeasures`)。`tuned` が来るまでは決めない
    awaiting = true;
    matched = null;
    forgetMeasures(Date.now());
    adaptTimer ??= setInterval(adapt, ADAPT_EVERY);
    // 字幕は映した 1 枚ごとに貼り直す (`follow`)。2 度目からは何もしない
    follow(video);
    // 次のフレームが出るまで前のフレームを貼る。**閉じる前に写す** (閉じると何も映らなくなる)
    freeze();
    /*
     * **回線が足りなくて下げるときは、繋ぎ直す** (`freshSocket`)。前の段の映像は回線の途中 (サーバ・中継・カーネル・
     * リバースプロキシ) に溜まっていて、同じ接続で送る指示の答え (`tuned`) も下げた段の映像もその後ろに並ぶ。手元で
     * 0.25 Mbit/s に絞ったときは、音声だけにすると決めてから `tuned` が届くまで 32 秒かかった。閉じれば溜まったぶんは捨てられる
     */
    if (freshSocket && feed.socket !== null) {
      const old = feed.socket;
      feed.socket = null;
      LiveFeed.drop(old);
    }
    freshSocket = false;
    // 繋がっていれば繋ぎ直さない (1 本に何度でも指示を送れる。`server/live.ts` の `attend`)
    const open = feed.open;
    if (open) forget(keepList);
    else reset(keepList);

    state = "connecting";
    message = "";
    quiet = Date.now() + GRACE;
    // サーバは新しい指示で送るのを止めた印を戻す (`server/live.ts` の `attend`)。物差しの 0 も届き直す
    chase?.rested();

    if (open) {
      const command = wantedCommand();
      /*
       * やめるなら選局の指示より先に送る。サーバは受信をリクエストしている人が次の局のセッションに入ると、
       * 覚えているぶん (実機で約 2 MB) をまとめて送る (`server/live.ts` の `refreshData`)
       */
      if (!wantData()) syncData();
      if (command !== null) feed.send(command);
      // 局を映すか (追っかけ・録画に譲るか) で、自動で受信のときのリクエストが変わる
      syncData();
      return;
    }

    /*
     * **チケットを先に取る** (`LiveFeed.fetchTicket`)。最初の 1 回はページと一緒に受け取ったものを使い、
     * `/api/live/ticket` の往復を省く (`LiveFeed.takePageTicket`)
     */
    const fromPage = feed.takePageTicket();
    let ticket: string;
    if (fromPage !== null) {
      ticket = fromPage;
      if (startup !== null) startup.ticket = "page";
    } else {
      const fetched = await feed.fetchTicket();
      if (fetched === null) {
        if (superseded(mine)) return;
        // 繋ぎ直しの最中なら、サーバからまだ応答が無いだけ。待ち直す
        if (retry.attempts > 0) reconnect();
        else fail("繋がりませんでした");
        return;
      }
      ticket = fetched;
      if (startup !== null) startup.ticket = performance.now() - startup.at;
      if (superseded(mine)) return;
    }
    /*
     * ページと一緒に受け取ったチケットで繋がらなかったか。**断られたら `/api/live/ticket` から取り直す**。
     * 戻るで開き直したページは、ブラウザが手元に持っていた HTML (使い終えたチケットが入っている) を出すことがある。
     * サーバを起動し直していても、配ったチケットは残っていない
     */
    let opened = false;
    const ws = feed.connect(
      ticket,
      socketEvents(
        () => ws,
        video,
        keepList,
        fromPage,
        () => opened,
        () => {
          opened = true;
          if (startup !== null) startup.open = performance.now() - startup.at;
          // 繋がった。次に切れたときはまた 1 秒から待ち直す
          retry.flowing();
          const command = wantedCommand();
          if (command !== null) ws.send(JSON.stringify(command));
          // データ放送を受け取るかどうかはサーバでは接続 (Viewer) に紐づいていて、切れると忘れられる
          askedData = false;
          syncData();
        },
      ),
      true,
    );
    feed.socket = ws;
  }

  /**
   * 接続に届いたことの受け口 (`begin`。裏で用意した段に入れ替えたとき `adoptSpare` も)。
   * `video` はこの接続で届いたものを流す `<video>`
   *
   * @param ws その接続 (いまの接続か確かめる)
   * @param fromPage ページと一緒に受け取ったチケットで繋いだなら、そのチケット (断られたら取り直す)
   * @param opened 繋がったか (`onopen` が来たか)
   * @param open 繋がったときにすること。いまの接続にしてから繋ぐもの (`begin`) だけ
   */
  function socketEvents(
    ws: () => WebSocket,
    video: HTMLVideoElement,
    keepList: boolean,
    fromPage: string | null,
    opened: () => boolean,
    open?: () => void,
  ): LiveSocketEvents {
    return {
      ...(open === undefined ? {} : { open }),
      error: () => {
        // 繋ぎ直しの最中か、ページと一緒に受け取ったチケットを断られた。すぐ後ろに `onclose` が来るので、そちらで待ち直す
        if (retry.attempts > 0 || (fromPage !== null && !opened())) return;
        if (state !== "playing") fail("繋がりませんでした");
      },
      // 切れたら繋ぎ直す (`reconnect`)
      close: () => {
        if (feed.socket !== ws() || state === "error") return;
        feed.socket = null;
        // ページと一緒に受け取ったチケットを断られた。`/api/live/ticket` から取って繋ぎ直す (もう `takePageTicket` は渡さない)
        if (fromPage !== null && !opened() && !left && element !== null) {
          void begin(element, keepList);
          return;
        }
        if (left || (tuned === null && chase === null) || element === null) {
          state = "idle";
          return;
        }
        /*
         * 切れる直前に回線が細いとして下げていたら、下げる前の段で繋ぎ直す (`UNDO_BEFORE_CLOSE`)。
         * 繋ぎ直して `tuned` が来てからしばらくは下げない (`HOLD_AFTER_RECONNECT`)
         */
        const now = Date.now();
        if (lastDown !== null && now - lastDown.at <= UNDO_BEFORE_CLOSE)
          asked = lastDown.from;
        lastDown = null;
        rejoining = true;
        reconnect();
      },
      frame: (frame, data) => {
        useFrame(frame, data, video);
      },
    };
  }

  /** 届いた塊を使う (`LiveFeed.readFrame` が読み分けたもの) */
  function useFrame(
    frame: LiveFrame,
    data: ArrayBuffer,
    video: HTMLVideoElement,
  ): void {
    // 元の TS。写さずに worker へ移す (`RawEngine.feed`。先頭の 9 バイトは種別と時刻)
    if (frame.kind === "rawTs") {
      arrived();
      /*
       * **`tuned` より前に届いたものは前の局の残りなので数えない。** 繋がっている接続で局を替えると、サーバは `tuned` を
       * 新しい局のデータより先に送る。数えていた頃は、前の局の残りで 6〜10 ms と出ていた
       */
      if (startup?.tuned !== undefined)
        startup.bytes ??= performance.now() - startup.at;
      // 届く間隔は数えない (`arrive`)。元の TS はチューナーから読めたぶんずつ来るので、塊の間合いが決まっていない
      engine?.feed(data, 9);
      return;
    }

    if (frame.kind === "notice") {
      const notice = frame.notice;
      if (notice.type === "error") {
        // リクエストし直しても入れなかった。取り上げた録画か、「ライブに戻る」を試していたなら追っかけへ
        const to = returning ? (yielded?.recording ?? null) : fallback;
        if (notice.unpin === true && tuned !== null) {
          // 名指しのチューナーがもう無い。名指しをやめて、エージェントに選ばせてリクエストし直す (docs/watch.md)
          liveTuner.set(null);
          note(notice.message);
          requestAgain();
        } else if (to !== null && tuned !== null) giveWay(to, returning);
        else if (
          !raw &&
          served !== 0 &&
          served !== "audio" &&
          (codec === "av1" || codec === "hevc") &&
          !rungOff.has(codec)
        ) {
          /*
           * 段を下げた変換を GPU で出せず、サーバがソフトウェアでも出さなかった (AV1・H.265)。段を下げている間はそのコーデックを
           * `playable` から外し、同じ段をリクエストし直す (サーバが次のコーデックを選ぶ)
           */
          rungOff.add(codec);
          note(`${notice.message}。ほかの形式に切り替えました`);
          requestAgain();
        } else if (
          codec === "hevc" &&
          !raw &&
          !hevcGaveUp &&
          chase === null &&
          tuned !== null &&
          broadcastKind() === "mpeg2"
        ) {
          /*
           * H.265 でリクエストして失敗した (サーバが GPU でエンコードできず、ソフトウェアにも切り替えなかった)。
           * この画面を開いている間は H.265 をやめて、次の形式でリクエストし直す (`decideFormat`)。
           * 4K の局の `hevc` は詰め替えで GPU を使わないので、エラーは形式のせいではない。ここには入れない
           */
          hevcGaveUp = true;
          note(`${notice.message}。ほかの形式に切り替えました`);
          requestAgain();
        } else fail(notice.message);
      } else if (notice.type === "lost") {
        /*
         * チューナーから外された (録画に取り上げられた・エージェントとの接続が切れた)。いつもの繋ぎ直しで
         * 同じ局をリクエストし直し、入れなかったら取り上げた録画へ (上の `error`)
         */
        fallback = notice.recording;
        reconnect();
      } else if (notice.type === "card") {
        cardId = notice.id;
      } else if (notice.type === "restarting") {
        // サーバが入れ替えで止まる。このあと切れて繋ぎ直すまで、届かないのを回線の細さに数えない (`act`)
        restartingAt = Date.now();
      } else if (notice.type === "restart") {
        /*
         * 番組が替わって音声・字幕の構成が変わった。同じ局をすぐリクエストし直す (前のフレームは貼ったまま)。
         * 続けて来たら、いつもの繋ぎ直し (待ちが倍々) に乗せて連打しない
         */
        const now = Date.now();
        const calm = now - restartedAt >= RESTART_CALM;
        restartedAt = now;
        if (chase !== null) resumeChase(!calm);
        else {
          // 字幕の本数も変わるかもしれない。無い番号をリクエストすると字幕ごと外されるので 1 本目に戻す
          captionTrack = 0;
          if (!calm) reconnect();
          else if (tuned !== null && element !== null)
            void tune(element, tuned, true);
        }
      } else if (notice.type === "notice") {
        // 映像は出ている。断り書きに残す (GPU でエンコードできずにソフトウェアへ切り替えた、サーバが混んでいて段を下げられなかった、など)
        note(notice.message);
        standing = null;
      } else if (notice.type === "pace") {
        // 送り出しの具合。届くたびに新しいオブジェクトにする (`AdaptSample.pace`。同じものの `dropped` は 1 回だけ数える)
        lastPace = {
          backlog: notice.backlog,
          dropped: notice.dropped,
          speed: notice.speed,
          ...(notice.gap === undefined ? {} : { gap: notice.gap }),
        };
      } else if (notice.type === "audios") {
        /*
         * サーバが PMT を読んで、選べる音声を組み直した。MPEG-2 のままでは、データ放送が選んだ音声を画面が足している
         * (`setAudio`) ので、選んでいる間は残す
         */
        const chosen = broadcastTrack(audio);
        audios =
          chosen === undefined ||
          notice.audios.some((track) => track.id === audio)
            ? notice.audios
            : [...notice.audios, chosen];
      } else if (notice.type === "captions") {
        captionTracks = notice.tracks;
        captionTrack = notice.track;
        // 載っている言語が分かったら、覚えている言語 (ISO 639) に合わせる (`caption-pref.ts`)
        captions.languages = notice.languages ?? [];
        if (notice.languages !== undefined) {
          const want = captions.preferred(notice.languages);
          const now = notice.language ?? 1;
          captions.language = now;
          if (want !== now) setCaptionLanguage(want, false);
        }
      } else if (notice.type === "clock") {
        /*
         * サーバが受け取った時刻と物差しの対応。端末の時計は当てにせず、サーバの時計との差 (`skew`) で数える。
         * MPEG-2 の物差しは放送の PTS そのものなので、一周をまたいでいたら伸ばして合わせる
         */
        const at =
          raw && engine !== null
            ? engine.unwrap(notice.at * CLOCK) / CLOCK
            : notice.at;
        broadcast = { at, unixMs: notice.unixMs };
        skew = notice.now - Date.now();
      } else if (notice.type === "hybridcast") {
        hybridcast = notice.apps;
      } else if (notice.type === "autoStart") {
        // いまの局の入口に自動起動の指定があるか。自動で受信する端末は、あればリクエストする (`wantsData`)
        if (chase === null) {
          autoStart = notice.on;
          syncData();
        }
      } else if (notice.type === "timeline") {
        /*
         * 追っかけの物差し。**base はサーバが決めた実際の開始位置に
         * 合わせ直す**。リクエストした位置は録れている範囲に収められることがある
         */
        chase?.learn(notice.at, notice.origin ?? null, {
          recordedSec: notice.recordedSec,
          totalSec: notice.totalSec,
          finished: notice.finished,
          since: Date.now(),
        });
      } else if (notice.type === "ended") {
        // 録れているところまで読み切った。流し残しが尽きたら MediaSource を閉じる (canvas なら鳴らしきって止める)
        if (chase !== null) chase.ended = true;
        ending = true;
        finishStream();
        engine?.finish();
      } else if (notice.type === "tuned") applyTuned(notice, video, true);
      return;
    }

    /*
     * **互換モードのエンコードしたもの。** MSE ではなく RawEngine へ、写さずに移す (`RawEngine.feed`)。
     * **init が来たら中身を捨てて開き直す** (エンコードする経路で SourceBuffer を作り直すのと同じ。
     * 再エンコードすると時刻は 0 から数え直しになるので、前の音や映像の待ちと混ぜない)
     */
    if (
      (frame.kind === "init" || frame.kind === "media") &&
      engineInput === "fmp4"
    ) {
      if (frame.kind === "init") {
        arrived();
        engine?.reset();
        pacer.forgetFlow();
      } else {
        arrive();
      }
      engine?.feed(data, 9);
      return;
    }

    // データ放送 (`ResponseMessage`)。受け取る側がまだ無いときは、受け取るつもりがあれば取っておく (`DataLayer.deliver`)
    if (frame.kind === "data") {
      broadcastData.deliver(frame.message, askedData);
      return;
    }

    if (frame.kind === "init" || frame.kind === "media") {
      const body = frame.body;
      if (frame.kind === "init") {
        arrived();
        /*
         * **init が来たら作り直す。** チャンネルを変えると映像の形式も変わるので、
         * 前の SourceBuffer に足すと中身が混ざって再生が止まる。並んでいる前の塊は足さず (`feedRun`)、
         * 読みかけを落としてから init を足す。足している途中の 1 つは、終えてから落とす (`MseSink.abort`)
         */
        feedRun++;
        void sink?.abort(ours(feedRun)).catch(() => {
          // 捨てている途中だった。init は続けて足す
        });
      }
      // 戻れる幅を決めるのに、どれだけ来ているかを数える (`keepFor`)
      if (receivedFrom === 0) receivedFrom = Date.now();
      received += body.byteLength;
      if (frame.kind === "init") {
        pacer.forgetFlow();
        keyGate.init(body);
      } else {
        // **足す前のバッファが、次の塊が届く直前の低いところ** (`lows`)。間隔もここで測る
        if (element !== null) sampleLow(element);
        arrive();
        // 途中から入ったら、最初のキーフレームまでは渡さない (`ts/key-gate.ts`)
        if (!keyGate.pass(body)) return;
      }
      appendMedia(body);
      return;
    }

    /*
     * 字幕。文字の配置の JSON (`caption-text.ts`)。映像と同じ ffmpeg が付けた時刻に置く。字幕のほうが先に
     * 届くので、届いた時点の位置に置くと早く出ていた ([stream.md](../../../docs/stream.md#時刻同期))
     */
    if (frame.kind === "caption") {
      if (element === null) return;
      // 変換しない経路は放送の PTS のまま来る (`server/captions.ts` の `rawCaptionArgs`)。一周をまたいだら伸ばす
      const at =
        (raw && engine !== null ? engine.unwrap(frame.stamp) : frame.stamp) /
        CLOCK;
      captions.insert({ at, page: frame.page });
    }
  }

  /**
   * 選局の答え (`tuned`) を受ける。`media` が false なら、MSE・canvas を用意しない (裏で用意した段に入れ替えたとき。
   * MSE はもう `adoptSpare` が持ってきている)
   */
  function applyTuned(
    notice: TunedNotice,
    video: HTMLVideoElement,
    media: boolean,
  ): void {
    /*
     * 接続は局を替えても使い回すので、前の局への答えがあとから届くことがある。使わない。
     * 使うと、前の局が 4K だったときに、いまの MPEG-2 の局を HEVC の局として扱い続ける
     */
    if (
      !answersTo(notice, tuned?.serviceId ?? null, chase?.recordingId ?? null)
    )
      return;
    if (startup !== null) startup.tuned ??= performance.now() - startup.at;
    // 切れた接続を繋ぎ直した (入れ替えの通知 `restarting` のあとを含む)。ここからしばらくは回線が細いとして下げない (`HOLD_AFTER_RECONNECT`)
    if (
      rejoining ||
      (restartingAt !== null && Date.now() - restartingAt < RESTARTING_MOST)
    ) {
      holdDownUntil = Date.now() + HOLD_AFTER_RECONNECT;
      rejoining = false;
      restartingAt = null;
    }
    // 選べる音声はここで初めて分かる (いま流れている番組次第)
    audios = notice.audios;
    audio = notice.audio;
    awaiting = false;
    // 接続が切れずにリクエストし直した (`lost`) ときは `onopen` が来ない。待ちの長さは戻さず、続けて来たら延ばす (`restart`)
    reconnecting = false;
    // 映像の無い局・録画は音声だけ。段を動かさない (`adapt`)
    videoless = notice.video === false;
    /*
     * **サーバが選局を受けた。** 待っていた別の局なら、ここでデータ放送を閉じる (`tunedCloses`)。
     * サーバは `tuned` を次の局のデータ放送より先に送るので、閉じる前に次の局の入口へ d は届かない。
     * 自動起動の指定 (`autoStart`) も false に戻す。次の局のものは `tuned` のあとに届く。追っかけの答えには `serviceId` が無い
     */
    if (chase === null && tuned !== null) {
      if (tunedCloses(closing, tuned.serviceId)) {
        broadcastData.show = false;
        autoStart = false;
      }
      closing = null;
      onAir = tuned;
      /*
       * **映像の無い局 (ラジオ・データ放送だけの局) は、データ放送を開く。** 観る中身はデータ放送で、開くまではリモコンを出さない
       * (`DataBroadcast` の `press`) ので、開いていないと、自動で受信した文書を操作できない。閉じれば閉じたまま (局を替えるまで)
       */
      if (videoless && !openedVideoless) {
        // 人が先に開いていても、開いたものとして覚える (閉じたあとに開き直さない)
        if (!broadcastData.show) broadcastData.show = true;
        openedVideoless = true;
      }
      syncData();
    }
    /*
     * **サーバが PMT を読んで、TS に HEVC を入れて送る 4K の局と分かった** (`broadcast`)。放送のままをリクエストしていても
     * 答えは HEVC の詰め替えで、下の `start` で MSE に移る。この局を開いている間は「放送のまま」を HEVC として扱い、
     * 次からの指示にも付ける (`Tuned.broadcast`。サーバは選局の前から HEVC の詰め替えとして受ける)
     */
    if (
      notice.broadcast === "hevc" &&
      chase === null &&
      tuned !== null &&
      tuned.broadcast !== "hevc"
    ) {
      /*
       * リクエストする形式も、4K の局で「放送のまま」を選んだときと同じ `hevc` にする (`pickFormat`)。`tuned.codec` が
       * 前のまま (`h264` など) だと、字幕の選び直しのように選局し直さずに送る指示で、HEVC の詰め替えではなくエンコードになる
       */
      tuned = { ...tuned, broadcast: "hevc" };
      if (!notice.raw) {
        rawChosen = false;
        if (notice.codec !== "audio") codec = notice.codec;
        tuned = { ...tuned, codec, raw: false };
      }
    } else if (
      notice.broadcast === "hevc" &&
      chase !== null &&
      chase.broadcast !== "hevc"
    ) {
      /*
       * **元の TS で開いた追っかけの録画が、TS で送る 4K の局のものだった** (録り始めたばかりで、開く前にサーバが
       * 録画の PMT を読めなかった。`server/live.ts` の `Session.learnsBroadcast`)。答えは放送の HEVC を写したもので、
       * 下の `start` で MSE に移る。この録画を開いている間は 4K の局の録画として形式を選ぶ (`broadcastKind`)
       */
      chase.broadcast = "hevc";
      if (!notice.raw) {
        rawChosen = false;
        if (notice.codec !== "audio") codec = notice.codec;
      }
    }
    const step = servedStep(notice);
    // 映像の無い局の音声だけは、混んでいて下げられなかったのではない
    if (!videoless) {
      const next = settleStep(step, asked, askedNow(), matched);
      asked = next.asked;
      matched = next.settled;
      // サーバが混んでいて下げられなかった (理由は続く `notice`)。段の切り替えとして数えられないので、20 秒は同じ段を返させない
      if (next.refused) adapter.refused(Date.now());
    }
    served = step;
    // 音声だけのときは、映像のコーデックを前のまま持つ (メニューは「自動 (音声だけ)」)
    if (notice.codec !== "audio") codec = notice.codec;
    if (broadcastKind() === "hevc") {
      // 8K の局は、詰め替えた映像を読んだサーバが型を答え直す。次に開くときは、その型を再生できるかで形式を決める
      learnBroadcastType(notice);
      checkBroadcastHevc();
    }
    if (!media) return;
    if (notice.raw) startRaw(video);
    // 互換モードの音声だけは、描けるコーデックを確かめずに開く (映像をデコードしない)
    else if (compat && notice.codec === "audio") openEngine(video, "fmp4");
    else if (compat) startCompat(video, codec);
    // 音声だけ (AAC) を受け取れない端末は無いが、受け取れなければ H.264 と同じく理由を出して止まる
    else
      start(
        video,
        notice.codecs,
        notice.codec === "audio" ? "h264" : notice.codec,
      );
    /*
     * **映像の無い局 (`videoless`) と音声だけに下げたときは、前のフレームをすぐ剥がす。** 次のコマが来ないので、待つと `HOLD_MOST` まで残る。
     * canvas に描く経路 (互換モード) は canvas に前のフレームが残っているので、それも隠す (映像の 1 枚目で出し直す。`RawEngine.hide`)
     */
    if (videoless || step === "audio") {
      thaw();
      if (canvas) engine?.hide();
    }
  }

  /** 放送の HEVC の詰め替えの答えなら、型をいまの局に覚える */
  function learnBroadcastType(notice: TunedNotice): void {
    if (notice.codec !== "hevc" || notice.raw || servedStep(notice) !== 0)
      return;
    broadcastHevc.learn(broadcastKey(), notice.codecs);
  }

  /**
   * その形式をやめて次の形式へ切り替え、そう言う。この画面を開いている間は、自動でもその形式を選ばない (`decideFormat`)。
   * 次の形式が無ければ、リクエストし直した先 (`pickFormat`) が理由を出して止まる。
   * `type` は放送の HEVC の詰め替えのとき、流していた型。やめるのはその型だけ
   */
  function giveUpCodec(
    encoded: Exclude<LiveCodec, "h264">,
    type: string | null,
  ): void {
    if (encoded === "av1") av1GaveUp = true;
    // 8K の型をやめても、4K の局の放送のままは残す
    else if (remuxedHevc()) broadcastHevc.quit(type ?? broadcastType());
    else hevcGaveUp = true;
    const next = decideFormat();
    // 局を替えている間に前の局の 8K を再生できなくなったときは、いまの 4K の局はそのまま H.265 で選局し直す
    if (next !== null && next !== encoded)
      note(
        `${formatLabel(encoded)} を再生できないため、${formatLabel(next)} に切り替えました`,
      );
    requestAgain();
  }

  /**
   * **`<video>` がエラーになった。送り込みを止めて、次の形式へ切り替える。** `isTypeSupported` が受け取れると
   * 答えても、流すと断る形式がある (Android の Chrome 133 は MP4 の `Opus` を受け取ると答え、流すと
   * `CHUNK_DEMUXER_ERROR_APPEND_FAILED` で断った。`live.ts` の `mseType`)。Chrome は断ったあと SourceBuffer を外すので、
   * MSE (`sink`) ごと捨てる。外れたものの `buffered` を読むと `InvalidStateError` になり、そのまま「読み込み中」で止まっていた
   */
  function onMediaError(): void {
    const failed = mseCodec;
    if (failed === null || sink === null) return;
    mseCodec = null;
    const { type } = sink;
    sink.destroy();
    sink = null;
    feedRun++;
    if (failed !== "h264") giveUpCodec(failed, type);
    else fail("映像を再生できませんでした。選び直すと繋ぎ直します");
  }

  /**
   * MediaSource を用意する (`codecs` はサーバが決めて送ってくる)。受け取れない形式なら、黒いままにせず
   * 次の形式 (`decideFormat`) に切り替えて、そう通知する
   */
  function start(
    video: HTMLVideoElement,
    codecs: string,
    encoded: LiveCodec,
  ): void {
    // canvas で描いていたものからエンコードしたものへ戻るとき (打ち切った・選び直した)。canvas を破棄して <video> を出す
    stopRaw();
    // 再生できないと分かっている放送の HEVC (TS で送る 4K の局は、開いて答えを受けるまで分からない) も、受け取れない形式と同じ扱い
    const refused =
      encoded === "hevc" && remuxedHevc() && broadcastHevc.refused(codecs);
    const picked = refused ? null : mseFor(codecs);
    if (picked === null) {
      if (encoded !== "h264") {
        giveUpCodec(encoded, codecs);
        return;
      }
      fail("再生できない形式です");
      return;
    }
    // 前の MediaSource の名残を落とす (音声の選び直しは繋ぎ直さないので `reset` を挟まない)
    clear();
    mseCodec = encoded;
    // 受け取れると答えたのに、流すと断る形式がある (`onMediaError`)。同じ関数なので何度足しても 1 つ
    video.addEventListener("error", onMediaError);
    // エンコード方式が変われば太さも変わる。数え直す
    received = 0;
    receivedFrom = 0;
    /*
     * 開いて足すのは `MseSink`。尺は終わりが無いと言っておく (`Infinity`。言わないと尺が届くたびに伸び、備え付けの
     * 再生位置が行き来する)。時刻は並べ直させない (`segments`。`sequence` だと 1 つ取りこぼすと以降ずっと映像と音声がずれる)。
     * 開く前に届いた塊は、開いてから足す
     */
    const made: MseSink = mseSink(video, picked, {
      type: codecs,
      duration: Number.POSITIVE_INFINITY,
      keepFrom,
      /*
       * `waitRoom` は渡さない。溜めきれなければ (`QuotaExceededError`) 例外で受け、並んでいるものを捨てる (`appendMedia`)。
       * ライブは放送が待ってくれず、古いほうは足し終えるたびに `pace` が捨てている (`trim`)
       */
      // 足し終えるたびに (塊が届くたび) 再生位置を合わせる (`pace`)。作り直したあとの前の MSE からは回さない
      settled: () => {
        if (sink === made) settled(video);
      },
      opened: () => {
        /*
         * 1 枚目が描かれてから前の局の静止画を剥がす (`play()` のあとだと貼ったまま音が鳴った)。待ち構えるのは
         * `loadedmetadata` から。`loadeddata` からでは 1 枚目を逃して、音より 54〜80 ms 遅れて剥がれていた
         */
        video.addEventListener("loadedmetadata", () => onFrame(video, thaw), {
          once: true,
        });
        /*
         * 詰まったことを覚えて貯める量を決める (`nextTarget`)。同じ関数を渡す。`<video>` は同じものなので、
         * その場で作っていた頃は MediaSource を作り直すたびにリスナーが増え、1 回の途切れを 3 回に数えていた
         */
        video.addEventListener("waiting", onWaiting);
        // 詰まりの終わり (段を決めるのに使う。`stuck`)。同じく同じ関数を渡す
        video.addEventListener("playing", onPlaying);
        // 塊が届く前に読み切っていた
        finishStream();
      },
      /*
       * ManagedMediaSource の送り込む頃合い (`startstreaming`・`endstreaming`) は聞かない。ライブは止めても放送が
       * 進むので待てない。ブラウザが捨てたぶん (`bufferedchange`) は、`trim`・`pace` が毎回 `buffered` を読み直す
       */
    });
    sink = made;
  }

  /**
   * RawEngine を用意する (`tuned` で raw: true と答えられた)。**2 度目からは作り直さず開き直すだけ**。
   * worker とデコーダの読み込み (1 MB ほど) を選局のたびにやり直さない
   */
  function startRaw(video: HTMLVideoElement): void {
    if (!openEngine(video, "ts-mpeg2")) return;
    raw = true;
    pickAudio();
  }

  /**
   * 互換モードの RawEngine を用意する (`tuned` でエンコードしたものと答えられた)。エンコードしたもの (fMP4) を MSE でなく
   * RawEngine へ流して canvas に描く。**サーバが別の形式に切り替えてきて** (AV1 をエンコードできなかった) それが
   * 描けない形式なら、MPEG-2 か理由へ (`fallBack`)
   */
  function startCompat(video: HTMLVideoElement, encoded: LiveCodec): void {
    if (!canvasCan(encoded)) {
      fallBack(`${formatLabel(encoded)} を再生できません`, "fmp4");
      return;
    }
    openEngine(video, "fmp4");
  }

  /**
   * RawEngine を開く。**同じものを受け取る RawEngine があれば作り直さず開き直すだけ**、違うもの
   * (MPEG-2 ⇔ エンコードしたもの) なら作り直す。描く先の canvas の使い方が違う (WebGL2 ⇔ 2D)。
   * 開けなければ false
   */
  function openEngine(video: HTMLVideoElement, input: RawInput): boolean {
    clear();
    const forChase = chase !== null;
    if (engine !== null && (engineInput !== input || engineChase !== forChase))
      stopRaw();
    if (engine === null) {
      // エンコードしたものを流していた <video> は止める。音が二重に鳴らないように
      emptyVideo(video);
      const made = openCanvas({
        host: host ?? video.parentElement,
        before: still,
        target: pacer.target,
        input,
        follow: forChase,
        // 音を消していたなら、canvas で描くときも消したまま始める
        muted: silenced,
        volume,
        playback,
        events: {
          // 新しい局の 1 枚目を描いた。動き出すのは貯まってから (`rawPace`) だが、開くまでの時間はここで出す
          shown: () => {
            thaw();
            reportStartup(performance.now());
          },
          stalled: onWaiting,
          gaveUp: (reason, slow) => fallBack(reason, input, slow),
          // ロック画面・車の操作で `<audio>` を直に止められた・再開された
          remote: (stop) => {
            if (stop !== paused) toggle();
          },
          // 追っかけで抱えきれなくなった。手元が尽きる前に再生している位置からリクエストし直す (`rawPace`)
          full: () => {
            starved = true;
          },
          // 追っかけを録れているところまで鳴らしきった (`ended` の通知で `finish` したあと)。止めておく
          ended: () => {
            if (chase !== null) chase.drained = true;
            if (paused || engine === null) return;
            paused = true;
            engine.pause();
          },
        },
      });
      if (typeof made === "string") {
        fallBack(
          input === "fmp4"
            ? `再生を始められませんでした (${made})`
            : `MPEG-2 の再生を始められませんでした (${made})`,
          input,
        );
        return false;
      }
      engine = made;
      engineInput = input;
      engineChase = forChase;
      // 押されたときの処理は <video> に付いている (`MediaStack`)。見えなくするだけで、そこに残す
      video.style.opacity = "0";
    } else {
      engine.reset();
      // `reset` は止めた印を残す (観る画面は止めたままシークする)。上の `clear` で `paused` を下ろしたので、エンジンも再開する。
      // しないと、止めてから局を変えたりシークしたりしたとき、再生中と出たまま鳴り出さない
      engine.resume();
    }
    canvas = true;
    if (rawTimer === null) rawTimer = setInterval(rawPace, 20);
    return true;
  }

  /** 選んでいる音声を RawEngine に伝える。**再エンコードしない** (`setAudio`) */
  function pickAudio(): void {
    const track =
      broadcastTrack(audio) ??
      audios.find((candidate) => candidate.id === audio) ??
      audios[0];
    if (engine !== null && track !== undefined)
      engine.selectAudio(track.stream, track.side);
  }

  /** RawEngine を破棄する。**エンコードしたものに戻るときと、画面を離れるとき** */
  function stopRaw(): void {
    if (rawTimer !== null) clearInterval(rawTimer);
    rawTimer = null;
    engine?.destroy();
    engine = null;
    engineInput = null;
    engineChase = false;
    raw = false;
    canvas = false;
    decodeMs = 0;
    thinned = false;
    if (element !== null) element.style.opacity = "";
  }

  /**
   * canvas で描くのをやめる。**理由は断り書きに残す** (`warning`)。黙って戻すと、設定を入れたのに効いて
   * いない理由が分からない。
   *
   * - MPEG-2 をやめた … エンコードしたものに戻す。互換モードならエンコードしたものも canvas に描く
   *   (`prepareCompat`)。互換モードでエンコードしたものも描けなければ、理由を出して止まる
   * - 互換モードのエンコードしたものをやめた … MPEG-2 で描けるならそちらへ、無理なら理由を出して止まる。
   *   **`<video>` には戻らない** (テスラでは止まってしまう)
   *
   * 移り先は観る画面と同じ決め方 (`player/canvas-sink.ts` の `fallBackTo`)。どの形式の変換をリクエストするかは
   * `decideFormat` が決め直す。
   *
   * 間に合わずにやめたとき (`slow` がある) は、掛かった条件をコンソールに出力する
   */
  function fallBack(reason: string, input: RawInput, slow?: string): void {
    stopRaw();
    const encoded = input === "fmp4";
    if (slow !== undefined)
      console.warn(
        `[live] ${encoded ? "互換モードの描画" : "MPEG-2"} を打ち切りました: ${slow}`,
      );
    if (encoded) compatGaveUp = true;
    else rawGaveUp = true;
    // 描けて、まだ打ち切っていない形式。エンコードしたものをやめたら MPEG-2 だけ (4K の局には無い)、MPEG-2 をやめたらエンコードしたものだけを見る
    const usable: (LiveCodec | "mpeg2")[] = encoded
      ? broadcastKind() === "mpeg2" && rawProblem === null && !rawGaveUp
        ? ["mpeg2"]
        : []
      : compatGaveUp
        ? []
        : LIVE_CODECS.map((c) => c.id).filter(canvasCan);
    const next = fallBackTo(encoded ? "encoded" : "mpeg2", usable, compat);
    if (next === null) {
      fail(encoded ? reason : "MPEG-2 の再生を続けられませんでした");
      return;
    }
    if (next === "mpeg2") {
      note(`${reason}。MPEG-2 に切り替えました`);
      /*
       * 段を下げていたら段 0 に戻す。下げた段のままだと `stepFields` が `raw` を外し、描けるものの無い
       * `playable` でまた変換をリクエストする。MPEG-2 に移ったあとは段を動かさない (`adapt`)
       */
      asked = 0;
      requestAgain();
      return;
    }
    note(`${reason}。変換した映像に切り替えました`);
    requestAgain();
  }

  /**
   * 形式を決め直してリクエストし直す (打ち切った形式は `decideFormat` が外す)。ライブは同じ局を、追っかけは
   * 再生していた位置から
   */
  function requestAgain(): void {
    if (element === null) return;
    if (chase !== null) reopenChase();
    else if (tuned !== null) void tune(element, tuned, true);
  }

  /*
   * ---- 段を替えるときは、裏の `<video>` で用意してから入れ替える ([stream.md](../../../docs/stream.md#ライブと追っかけの画面)) ----
   *
   * いまの段を映したまま、もう 1 本の WebSocket で次の段をリクエストし、映していない側の `<video>` (透明・消音) の MSE に溜める。
   * 表の少し先で待たせ、表の再生がそこまで来たら入れ替える (決め方は `player/live-handoff.ts`)。前のコマで覆って止まる間を出さない。
   * 用意している間は、サーバのエンコードとチューナーの共有が 2 本ぶんになる。
   * 用意できないとき (canvas に描く・追っかけ・止めている・裏に回っている・小窓) と、サーバの変換の枠が空いておらず
   * 段を下げられなかったとき、`LIVE_HANDOFF_GIVE_UP` までに入れ替えられなかったときは、これまでどおりリクエストし直す (`requestAgain`)
   */
  /** 用意している段。用意していなければ null */
  let staging: Staging | null = null;

  interface Staging {
    socket: WebSocket | null;
    video: HTMLVideoElement;
    /** 届いた init と塊を溜める MSE。答え (`tuned`) が来てから作る */
    sink: MseSink | null;
    tuned: TunedNotice | null;
    /** 裏の物差しと受け取った時刻の組 (`clock`) */
    clock: StreamClock | null;
    keyGate: KeyGate;
    /** 映像のほかに届いたもの (字幕・通知)。入れ替えたあと、いつもの受け口に順に流す */
    held: ArrayBuffer[];
    /** 裏を待たせている位置 (表の物差し) */
    target: number | null;
    /** 用意し始めた時刻 (`LIVE_HANDOFF_GIVE_UP`) */
    since: number;
    timer: ReturnType<typeof setInterval>;
    /** 用意できなかったら、これまでどおりリクエストし直すときに繋ぎ直すか (`freshSocket`) */
    fresh: boolean;
  }

  /**
   * 段を `asked` に替えるのを、裏の `<video>` で用意し始める。用意できない形なら false (呼ぶ側がリクエストし直す)。
   * `fresh` は、用意できなかったときに繋ぎ直すか (`freshSocket`)
   */
  function stageStep(fresh: boolean): boolean {
    dropSpare();
    const video = spareEl;
    const picked = pickMediaSource();
    const hidden =
      typeof document !== "undefined" && document.visibilityState === "hidden";
    if (
      video === null ||
      picked === null ||
      element === null ||
      sink === null ||
      broadcast === null ||
      tuned === null ||
      chase !== null ||
      canvas ||
      compat ||
      videoless ||
      !running ||
      state !== "playing" ||
      paused ||
      chasing ||
      hidden ||
      inPictureInPicture() ||
      // 段 0 が MPEG-2 なら canvas に描く。裏の `<video>` では用意できない
      (askedNow() === 0 && wantsRaw())
    ) {
      return false;
    }
    const command = wantedCommand();
    if (command === null) return false;
    const mine = begun;
    const made: Staging = {
      socket: null,
      video,
      sink: null,
      tuned: null,
      clock: null,
      keyGate: new KeyGate(),
      held: [],
      target: null,
      since: Date.now(),
      timer: setInterval(() => tickSpare(made), SPARE_EVERY),
      fresh,
    };
    staging = made;
    video.muted = true;
    void feed.fetchTicket().then((ticket) => {
      if (staging !== made || mine !== begun) return;
      if (ticket === null) {
        spareFailed();
        return;
      }
      // 裏の接続は受け取りの速さに数えない (段を決め直さない間なので測らない)
      const ws = feed.connect(
        ticket,
        {
          open: () => {
            ws.send(JSON.stringify(command));
          },
          error: () => {
            if (staging === made) spareFailed();
          },
          close: () => {
            if (staging === made) spareFailed();
          },
          frame: (frame, data) => {
            if (staging === made) spareFrame(made, frame, data);
          },
        },
        false,
      );
      made.socket = ws;
    });
    return true;
  }

  /** 裏の接続に届いたもの。映像は裏の MSE に溜め、ほかは入れ替えたあとに流すために取っておく */
  function spareFrame(
    made: Staging,
    frame: LiveFrame,
    data: ArrayBuffer,
  ): void {
    if (frame.kind === "notice") {
      const notice = frame.notice;
      if (notice.type === "tuned") {
        /*
         * 裏では音声も字幕も選び直さないので、答えはふつう 1 回。来ても MSE を作り直さない。
         * 型が替わったとき (サーバが初めて開いた 8K の局) は、覚えていまの接続でリクエストし直す
         */
        if (made.tuned !== null) {
          if (made.tuned.codecs === notice.codecs) return;
          if (broadcastKind() === "hevc") learnBroadcastType(notice);
          spareFailed();
          return;
        }
        const step = servedStep(notice);
        /*
         * 変換の枠が空いておらず、サーバが段を下げなかった (`server/live.ts` の `rungPlan`)。これまでどおりいまの接続で
         * リクエストし直す (観ているのが自分だけの段なら、サーバは抜けてから枠を取り直せる)。
         * canvas に描く形 (MPEG-2)・映像の無い局の答えも、裏の `<video>` では用意できない
         */
        if (
          stepOrder(step) < stepOrder(askedNow()) ||
          notice.raw ||
          notice.video === false
        ) {
          spareFailed();
          return;
        }
        if (broadcastKind() === "hevc") learnBroadcastType(notice);
        const picked = mseFor(notice.codecs);
        if (
          picked === null ||
          // 再生できないと分かっている放送の HEVC (`start` と同じ)
          (notice.codec === "hevc" &&
            broadcastKind() === "hevc" &&
            step === 0 &&
            broadcastHevc.refused(notice.codecs))
        ) {
          spareFailed();
          return;
        }
        made.tuned = notice;
        const video = made.video;
        const opened: MseSink = mseSink(video, picked, {
          type: notice.codecs,
          duration: Number.POSITIVE_INFINITY,
          // 用意している間は捨てない (`LIVE_HANDOFF_GIVE_UP` までしか溜めない)。入れ替えたら `keepFrom` で捨てる
          keepFrom: () => (sink === opened ? keepFrom() : 0),
          settled: () => {
            if (sink === opened) settled(video);
          },
          opened: () => undefined,
        });
        made.sink = opened;
        video.addEventListener("error", spareBroke);
        return;
      }
      if (notice.type === "clock")
        made.clock = { at: notice.at, unixMs: notice.unixMs };
      // 断られた・外された・作り直した。いまの接続でリクエストし直す
      if (
        notice.type === "error" ||
        notice.type === "lost" ||
        notice.type === "restart"
      ) {
        spareFailed();
        return;
      }
      /*
       * サーバが入れ替えで止まる。いまの接続もこのあと切れて繋ぎ直す (`reconnect`) ので、裏はやめるだけ。リクエストする段 (`asked`) は
       * もう次の段なので、繋ぎ直した指示 (`wantedCommand`) でその段になる
       */
      if (notice.type === "restarting") {
        dropSpare();
        return;
      }
      holdForAdopt(made, data);
      return;
    }
    if (frame.kind === "init" || frame.kind === "media") {
      const body = frame.body;
      if (made.sink === null) return;
      if (frame.kind === "init") made.keyGate.init(body);
      // 途中から入ったら、最初のキーフレームまでは渡さない (`ts/key-gate.ts`)
      else if (!made.keyGate.pass(body)) return;
      void made.sink.append(body).catch(() => {
        if (staging === made) spareFailed();
      });
      return;
    }
    if (frame.kind === "rawTs") {
      spareFailed();
      return;
    }
    holdForAdopt(made, data);
  }

  /** 入れ替えたあとに流すものを取っておく。溜めすぎたら用意をやめる (届きすぎるのは字幕ではない) */
  function holdForAdopt(made: Staging, data: ArrayBuffer): void {
    if (made.held.length >= HOLD_DATA) spareFailed();
    else made.held.push(data);
  }

  /** 裏の `<video>` が受け取れない形式だった */
  function spareBroke(): void {
    if (staging !== null) spareFailed();
  }

  /**
   * 裏の様子を見て、待たせる・入れ替える (`liveHandoff`)。表が止められた・裏に回った・小窓を出した・
   * 用意が `LIVE_HANDOFF_GIVE_UP` を過ぎたら、これまでどおりリクエストし直す
   */
  function tickSpare(made: Staging): void {
    if (staging !== made) return;
    /*
     * 用意している間に止めた・戻した。リクエストし直すと、止めた所を離れて放送の今から再生してしまう。
     * 用意をやめていまの段のまま続け、足りなければまた決める
     */
    if (paused || chasing) {
      dropSpare();
      asked = served;
      upAsk = null;
      adapter.refused(Date.now());
      return;
    }
    const front = element;
    if (
      front === null ||
      document.visibilityState === "hidden" ||
      inPictureInPicture() ||
      Date.now() - made.since > LIVE_HANDOFF_GIVE_UP
    ) {
      spareFailed();
      return;
    }
    const spare = made.video;
    if (made.sink === null || made.clock === null || broadcast === null) return;
    const offset = spareOffset(broadcast, made.clock);
    const ranges = made.sink.buffered();
    const head = ranges[0]?.[0];
    const tail = ranges.at(-1)?.[1];
    const step = liveHandoff({
      at: front.currentTime,
      target: made.target,
      start: head === undefined ? null : head + offset,
      end: tail === undefined ? null : tail + offset,
      spareAt: spare.currentTime + offset,
      ready:
        spare.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
        !spare.seeking,
    });
    if (step.kind === "seat") {
      made.target = step.to;
      spare.currentTime = step.to - offset;
      return;
    }
    if (step.kind === "switch") adoptSpare(made);
  }

  /** 用意をやめて、これまでどおりいまの接続でリクエストし直す (前のコマで覆って作り直す) */
  function spareFailed(): void {
    const made = staging;
    if (made === null) return;
    dropSpare();
    freshSocket = made.fresh;
    // 上げた段が映るまでの待ち (`PROBE_START`) は、リクエストし直したところから数える
    if (upAsk !== null) upAsk = { ...upAsk, at: Date.now() };
    requestAgain();
  }

  /** 用意しているものを捨てる。いまの段はそのまま */
  function dropSpare(): void {
    const made = staging;
    if (made === null) return;
    staging = null;
    clearInterval(made.timer);
    made.video.removeEventListener("error", spareBroke);
    // 繋ぐ前 (チケットを待っている間) なら、繋いだあとに捨てる (`stageStep`)
    if (made.socket !== null) LiveFeed.drop(made.socket);
    made.sink?.destroy();
    emptyVideo(made.video, { mute: true });
  }

  /**
   * **用意できた裏に入れ替える** (`tickSpare`)。裏の接続・MSE・`<video>` をいつものものにし、前の接続を閉じる
   * (サーバは前の段のセッションから抜け、枠を返す)。届いていた字幕と通知はいつもの受け口に流し直す
   */
  function adoptSpare(made: Staging): void {
    const tunedNow = made.tuned;
    const madeSink = made.sink;
    const ws = made.socket;
    if (
      tunedNow === null ||
      madeSink === null ||
      ws === null ||
      element === null
    )
      // 用意できた (`switch`) のは裏の MSE がコマを持ってからなので、ここへは来ない。来たら 12 秒で諦める (`tickSpare`)
      return;
    staging = null;
    clearInterval(made.timer);
    made.video.removeEventListener("error", spareBroke);
    const old = element;
    const video = made.video;
    // 前の接続と MSE。並んでいる古い塊は足さない (`feedRun`)
    if (feed.socket !== null) LiveFeed.drop(feed.socket);
    sink?.destroy();
    feedRun++;
    finishing = false;
    old.removeEventListener("waiting", onWaiting);
    old.removeEventListener("playing", onPlaying);
    old.removeEventListener("error", onMediaError);
    emptyVideo(old, { mute: true });
    // 表と裏を替える (`MediaStack` の `front`)。同じコマの間に映す側と音を出す側が替わる
    element = video;
    spareEl = old;
    front = 1 - front;
    feed.socket = ws;
    sink = madeSink;
    keyGate = made.keyGate;
    mseCodec = tunedNow.codec === "audio" ? "h264" : tunedNow.codec;
    video.addEventListener("error", onMediaError);
    video.addEventListener("waiting", onWaiting);
    video.addEventListener("playing", onPlaying);
    /*
     * 新しい段の物差しで数え直す。MSE を作り直すときの `clear` と同じものを戻すが、`clear` は呼ばない
     * (止めているか・追っかけ再生か・速さは入れ替えの前後で同じで、`running` も続けたまま)。`clear` に足したら、ここも見直す
     */
    broadcast = made.clock;
    fromAir = null;
    received = 0;
    receivedFrom = 0;
    slip = 0;
    slipMost = 0;
    decodeLag.reset();
    enoughAt = 0;
    starved = false;
    ending = false;
    stuck = false;
    trimHeld = false;
    droppedSeen = video.getVideoPlaybackQuality?.().droppedVideoFrames ?? 0;
    pacer.forgetFlow();
    clearCaptions();
    const now = Date.now();
    quiet = now + GRACE;
    awaiting = false;
    upAsk = null;
    forgetMeasures(now);
    applyTuned(tunedNow, video, false);
    feed.listen(
      ws,
      socketEvents(
        () => ws,
        video,
        true,
        null,
        () => true,
      ),
      true,
    );
    // データ放送を受け取るかは接続ごとにサーバが覚える。新しい接続でリクエストし直す
    askedData = false;
    syncData();
    for (const data of made.held)
      ws.onmessage?.(new MessageEvent("message", { data }));
    video.playbackRate = 1;
    unslipping.seeked(video);
    follow(video);
    void play(video);
  }

  /**
   * canvas で描く経路の `pace`。**時計が音なので、足し終えたとき (`settled`) の代わりに刻みで回す。**
   * バッファ・放送からの遅れ・字幕の貼り直し・貯める量の決め直しを、エンコードする経路と同じ形で出す
   */
  function rawPace(): void {
    if (engine === null) return;
    if (!running && engine.playing) {
      running = true;
      state = "playing";
      // 自動再生で断られた。**押すまで映像だけ進める** (壁時計。`RawEngine.blocked`)。
      // 音も消しておく。他を押したついでに鳴りだすと、画面の「消音」と食い違う
      if (engine.blocked) mute();
    }
    const at = engine.position;
    const cost = tenth(engine.decodeMs);
    if (cost !== decodeMs) decodeMs = cost;
    if (engine.thinned !== thinned) thinned = engine.thinned;
    const rounded = running ? tenth(engine.lead) : null;
    if (rounded !== delay) delay = rounded;
    // 止めている間も読み込んだぶんは伸びるので、`running` を問わず毎回写す (`loadedAhead`。追っかけだけが使う)
    if (chase !== null) {
      const loaded = tenth(engine.lead);
      if (loaded !== loadedAhead) loadedAhead = loaded;
    }
    if (!live) live = true;
    if (at !== null) {
      const truly = airLag(at);
      if (truly !== fromAir) fromAir = truly;
      paint(at);
      sweep(at);
      // 再生位置 (再エンコードの先頭からの秒)。追っかけは base を足して通しで出す (`chasePosition`)
      const local = tenth(
        chase === null
          ? at
          : awaiting
            ? chase.waitingAt(at)
            : raw
              ? chase.rawAt(at)
              : at,
      );
      if (local !== position) position = local;
    }
    // 答えを待つ間のバッファは前のストリームのもの。新しいストリームを止めさせない
    if (raw && chase !== null && !awaiting)
      chase.hold(engine.lead, paused, (on) => feed.send({ type: "hold", on }));
    /*
     * **互換モードの追っかけで抱えきれなくなっていたら、手元が尽きる前に再生している位置からリクエストし直す**
     * (`RawEvents.full`)。サーバは倍速で送り込むので観ている先が伸び続け、worker は上限で
     * 受け取るのをやめている。読み直しの間 (1 秒ほど) は前のフレームのまま止まる
     */
    if (chase !== null && starved && !paused && engine.lead < REFILL) {
      starved = false;
      reopenChase();
    }
    settle();
  }

  return {
    get state() {
      return state;
    },
    /** いま観ている形式 (コーデックのメニューの「自動 (…)」に添える)。MPEG-2 なら `raw` */
    get format(): LiveFormat {
      return raw ? "raw" : codec;
    },
    /** いまの局の放送のコーデック。コーデックのメニューの「放送のまま」の名前に使う (4K の局は H.265) */
    get broadcast(): BroadcastCodec {
      return broadcastKind();
    },
    /**
     * canvas で描いているか (放送のままの MPEG-2 か、互換モードのエンコードしたものか)。**操作バーの出し分けに使う**。
     * どちらも遡れない。切り抜き・小窓も canvas から取る
     */
    get canvas() {
      return canvas;
    },
    /** この端末で描けない形式 (互換モードのとき)。コーデックのメニューで選ばせない */
    get unavailable() {
      return unavailable();
    },
    /**
     * canvas で描いているときの、いま出しているコマ (切り抜き)。**映像は worker の canvas に
     * あって、`<video>` からは写せない** (`RawEngine.grab`)。canvas で描いていなければ null。
     * `size` を付けると縮めたもの (アンビエントモード)
     */
    grab(size?: GrabSize): Promise<ImageBitmap | null> {
      return canvas && engine !== null
        ? engine.grab(size)
        : Promise.resolve(null);
    },
    /**
     * canvas で描いているときの映像ストリーム (PiP)。**映像は worker の canvas にあって、`<video>` は
     * 空のまま**なので、そのストリームを別の `<video>` に映す (`pip.svelte.ts`)。
     * 取り方は `RawEngine.pipStream`。canvas で描いていない・取れない (Firefox) なら null
     */
    capture(): MediaStream | null {
      return canvas && engine !== null ? engine.pipStream() : null;
    },
    /** 小窓へ映像を流すか (`RawEngine.pipFlow`)。出していない間は写さない */
    captureFlow(on: boolean): void {
      engine?.pipFlow(on);
    },
    /** canvas で描くときの音を「再生する音」として鳴らすか (`playback`)。`<video>` で観ているなら `<video>` が鳴らすので関係ない */
    set playback(on: boolean) {
      playback = on;
      if (engine !== null) engine.background = on;
    },
    /** 音量 (%。null は放送のまま)。canvas で描くときの音に掛ける。`<video>` の音は画面が Web Audio に通して掛ける (`volume.svelte.ts`) */
    set volume(level: number | null) {
      volume = level;
      if (engine !== null) engine.volume = level;
    },
    /** canvas で描くとき、1 コマデコードするのに掛かっている時間 (ms、95 パーセンタイル)。canvas で描いていなければ 0 */
    get decodeMs() {
      return decodeMs;
    },
    /** MPEG-2 のコマを間引いているか */
    get thinned() {
      return thinned;
    },
    get message() {
      return message;
    },
    get tuned() {
      return tuned;
    },
    /** 音を止められているか。押して出してもらう */
    get silenced() {
      return silenced;
    },
    /** 手元に貯めている長さ (秒)。再生していないときは null */
    get delay() {
      return delay;
    },
    /** 選局してから詰まった回数。0 のときは画面に出さない */
    get stalls() {
      return stalls;
    },
    /** 繋ぎ直しを待っている最中か。**待っていることを画面に出すため** */
    get resuming() {
      return reconnecting;
    },
    /** 描かれずに捨てられたコマ。**映像だけ遅れるときの切り分けに** */
    get dropped() {
      return dropped;
    },
    /**
     * 覚えている下限 (秒)。**測り直すボタンを出すかどうかの判断に使う**。
     * 下限のままなら忘れるものが無い (`relearn`)
     */
    get remembered() {
      return pacer.floor;
    },
    /**
     * いま効いている下限 (秒)。覚えた下限 (`remembered`) と、届く間隔を覆う高さ (`cover`) の高いほう。
     * **不具合の報告に要る**。止まった原因が届き方なのか、ほかなのかを切り分ける
     */
    get floor() {
      return pacer.effectiveFloor;
    },
    /** ここ数分でいちばん長く空いた、映像の塊が届く間隔 (秒)。0 なら測っていない */
    get gapMost() {
      return pacer.gapMost;
    },
    /** いま貯めようとしている量 (秒) */
    get target() {
      return pacer.target;
    },
    /** 放送からの遅れ (秒)。隣のテレビとの差 */
    get fromAir() {
      return fromAir;
    },
    get slipMost() {
      return slipMost;
    },
    /** 映像の遅れを直すために飛び直した回数 */
    get slips() {
      return slips;
    },
    /** いまの再生の速さ */
    get rate() {
      return rate;
    },
    /** 選局してから、ライブで再生の速さを変えた回数 */
    get rateChanges() {
      return rateChanges;
    },
    /**
     * **いま映しているコマの放送時刻** (unix ms、サーバの時計)。`clock` の通知と再生位置から出す
     * (実況のコメントを合わせる。`JikkyoLayer`)。`clock` がまだ届いていなければ null
     */
    airTime(): number | null {
      const at =
        engine !== null ? engine.position : (element?.currentTime ?? null);
      return at === null ? null : airAt(at);
    },
    /** 押して止めているか */
    get paused() {
      return paused;
    },
    /** 放送の今に張り付いているか */
    get live() {
      return live;
    },
    /** どこまで戻れるか (いちばん古い時刻) */
    get oldest() {
      return oldest;
    },
    /** 放送の今 (いちばん新しい時刻) */
    get newest() {
      return newest;
    },
    /** いま映している時刻 */
    get position() {
      return position;
    },
    /** 選べる音声。1 つしか無ければ切り替えを出さない */
    get audios() {
      return audios;
    },
    /** いま鳴らしている音声 (`AudioTrack.id`) */
    get audio() {
      return audio;
    },
    /** いま再生中の段 (`#lib/adapt.ts` の `Step`。回線に合わせて下げた画質)。0 は下げていない */
    get step() {
      return served;
    },
    /** リクエストされたとおりにできなかったときの断り書き。無ければ空 */
    get warning() {
      return warning.text;
    },
    /** コーデックのメニューで選んでいるもの (自動・エンコードするもの・MPEG-2)。並んでいないものを覚えていれば自動 (`inUse`) */
    get choice() {
      return inUse();
    },
    /** コーデックのメニューに並べる、エンコードするもの (`menuCodec`) */
    get shown() {
      return menuCodec();
    },
    setChoice,
    /** 前のフレームを貼っているか。**切り替えの間の黒を埋めている** */
    get holding() {
      return holding;
    },
    /** 映している `<video>` (`MediaStack` の `front`)。段を裏で用意して入れ替えるたびに替わる */
    get front() {
      return front;
    },
    /**
     * 段を替えるときに次の段を用意する `<video>` (`MediaStack` の `spare`。`stageStep`)。入れ替えると、前に映していたほうに替わる。
     * 渡さなければ用意せず、前のコマで覆ってリクエストし直す
     */
    set spare(video: HTMLVideoElement | null) {
      spareEl = video;
    },
    /** 追っかけ再生か。**わざと遅れて見ている** */
    get chasing() {
      return chasing;
    },
    /** 追っかけの速さ。ライブでは常に 1 */
    get speed() {
      return speed;
    },
    setSpeed,
    /** 選局したエージェントのカードの番号 (データ放送の `getIRDID` に渡す) */
    get cardId() {
      return cardId;
    },
    /** データ放送を出しているか */
    get showData() {
      return broadcastData.show;
    },
    setData,
    /** データ放送を自動で受信するか (端末ごと) */
    get receiveData() {
      return broadcastData.receive;
    },
    /**
     * 開く前から受信して、入口を裏で動かしているか (`DataBroadcast` の `receive`)。自動で受信していて、局を映していて、
     * その局の入口に自動起動の指定があるとき
     */
    get receivingData() {
      return wantData(false);
    },
    /**
     * データ放送のエンジンが受け持つ局 (`DataBroadcast` の `channel`)。局を映していなければ null。
     * サーバが選局を受けた局 (`onAir`) で、別の局への選局の答えを待っている間も、断られたあとも前の局のまま作り直さない。
     * 初めての選局で答えがまだ無いときは、リクエストした局
     */
    get dataChannel() {
      if (tuned === null) return null;
      return onAir ?? tuned;
    },
    toggleReceiveData,
    listenData,
    /** データセーバーがオンか (端末ごと。`data-saver.ts`) */
    get dataSaver() {
      return dataSaver;
    },
    toggleDataSaver,
    /** 字幕を出しているか */
    get captions() {
      return captions.on;
    },
    /** いま描いている字幕の 1 枚 (切り抜きに文字を添える)。出していなければ null */
    get shownCaption(): CaptionPage | null {
      return captions.shown;
    },
    /** 放送が字幕を持っているか。**1 枚も届いていなくても分かる** */
    get hasCaptions() {
      return captionTracks.length > 0;
    },
    /** この番組に載っている Hybridcast (行き先。データ放送が起動を求めたら開く) */
    get hybridcast() {
      return hybridcast;
    },
    /** 選べる字幕。2 本以上あれば画面は選び直しを出す */
    get captionTracks() {
      return captionTracks;
    },
    /** いま出している字幕 (`CaptionTrack.index`) */
    get captionTrack() {
      return captionTrack;
    },
    setCaptionTrack,
    /** いまの字幕のストリームに載っている言語。分かるまでは空 */
    get captionLanguages() {
      return captions.languages;
    },
    /** 出している言語 (`CaptionLanguage.index`) */
    get captionLanguage() {
      return captions.language;
    },
    setCaptionLanguage,
    setCaptions,
    /** 字幕の出し入れ。テレビの字幕ボタンと同じ */
    toggleCaptions() {
      setCaptions(!captions.on);
    },
    attach,
    seek,
    toggle,
    goLive,
    relearn,
    tune: choose,
    unmute,
    /** 消音の切り替え。映像の要素を直に触ると、繋ぎ直しのたびに `silenced` で上書きされて戻る */
    toggleMute() {
      if (silenced) unmute();
      else mute();
    },
    /** 録画に譲って、その追っかけを観ているか (戻る先と、戻れなかったか)。譲っていなければ null */
    get yielded() {
      return yielded;
    },
    /** 「ライブに戻る」を試している最中か */
    get returning() {
      return returning;
    },
    backToLive,
    setAudio,
    stop,
    /* ---- 追っかけ再生 ([issue #16](https://github.com/danything/denpa/issues/16)) ---- */
    openChase,
    chaseSeek,
    /** 追っかけの再生位置 (秒)。再エンコードをまたいで通しで数える */
    get chasePosition() {
      return chase === null ? 0 : chase.base + position;
    },
    /** 追っかけの位置から先に、切れ目なく読み込んでいる長さ (秒)。まだ何も無ければ null */
    get chaseAhead() {
      return chase === null ? null : loadedAhead;
    },
    /** 追っかけの物差し。右端は送られた時点の値。録画中は画面が壁時計で伸ばす */
    get chaseTimeline() {
      return chase?.timeline ?? null;
    },
    /** 追っかけが録れているところまで読み切ったか */
    get chaseEnded() {
      return chase?.ended ?? false;
    },
  };
}

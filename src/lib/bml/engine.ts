/**
 * データ放送のエンジン (Svelte から切り離してある)。
 *
 *     const bml = createBml({ root, fonts, ip, store, onVideoRect, onVisible, onReceiving });
 *     bml.feed(message);        // サーバの ResponseMessage をそのまま
 *     bml.key(code, down);      // AribKeyCode (20 が d)
 *     bml.listens('DataButtonPressed');
 *     bml.destroy();
 *
 * - 映像は動かさない。映像の object の場所を `onVideoRect` で知らせ、置くのは呼ぶ側
 * - 文書は自前の XML パーサ → 中身の木 → Shadow DOM に置いた絶対配置の div ([render.ts](render.ts))
 * - スクリプトは自前の VM ([vm.ts](vm.ts))。イベントは 1 つずつ順に動かす
 * - **ページを占めるのは 1 つの仕事 (タスクとそれに続くマイクロタスク) で 5 ms まで** ([budget.ts](budget.ts))。
 *   スクリプト・描き直し・Promise の続きは全部その下で動かし、休みなく回り続ける文書は止める
 *
 * 時計は `clock` (録画は再生位置から放送の時刻を出す)。無ければ TOT + 経過時間 (TOT が来なくなったら、30 秒たった所で止める)。
 */

import type {
  ComponentPMT,
  ProgramInfoMessage,
  ResponseMessage,
} from "@danything/arib/bml-protocol";
import { ascii, u16 } from "@danything/arib/bytes";
import { STREAM_AAC } from "@danything/arib/psi";

import { autoStarts, ENTRY_COMPONENT } from "#lib/ts/data-auto-start.js";

import {
  type BmlIp,
  type BrowserHost,
  defineBinaryTable,
  defineBrowser,
} from "./browser";
import { Budget, type BudgetLimits } from "./budget";
import { createRealm } from "./builtins";
import { DEFAULT_CLUT, readClut, type Rgba } from "./clut";
import { type Code, compileScript } from "./compiler";
import { parseStylesheet, parseUrl, type Rule } from "./css";
import { BmlDocument, type BmlElement } from "./document";
import { Dom, type DomHost, numberAttr } from "./dom";
import { fontIdOf, parseDrcs } from "./drcs";
import { decodeEuc } from "./euc";
import { FiredEventMessages } from "./event-messages";
import {
  editable,
  fit,
  inputMode,
  maxLength,
  request,
  type TextInputRequest,
} from "./input";
import { parseMng } from "./mng";
import { NptClock } from "./npt";
import { Nvram, type ReceiverInfo, type Store } from "./nvram";
import type { Plane } from "./plane";
import { alphaPng, applyClut } from "./png";
import {
  type AnimationFrame,
  type Fonts,
  type ImageSource,
  type Rect,
  Renderer,
  type RenderHost,
} from "./render";
import {
  type CarouselFile,
  type Dii,
  hex,
  isRemote,
  type LockKind,
  type Ref,
  refToPath,
  type ResourceEvent,
  Resources,
  STARTUP_MODULE,
  unknownScheme,
  withoutQuery,
} from "./resources";
import { Sound } from "./sound";
import {
  ABORT,
  type Abort,
  JST,
  type NativeResult,
  ScriptError,
  Suspend,
  type Value,
} from "./values";
import { type Realm, Vm } from "./vm";
import { parseXml } from "./xml";

export type { BmlIp } from "./browser";
export type { CharacterType, TextInputRequest } from "./input";
/** Hybridcast のアプリへ写す NVRAM を選ぶ (`DataBroadcast.svelte` がエンジンと一緒に読む) */
export { visibleFrom } from "./nvram";
export type { Rect } from "./render";

/** 局 (`arib://<original_network_id>.<transport_stream_id>.<service_id>` を読み取ったもの) */
export interface Service {
  originalNetworkId: number;
  transportStreamId: number | null;
  serviceId: number;
}

export interface BmlOptions {
  /** 描く場所。中に Shadow DOM を張る */
  root: HTMLElement;
  fonts: Fonts;
  ip: BmlIp;
  /** NVRAM の置き場 */
  store: Store;
  /** 放送の時刻 (UNIX ミリ秒)。null なら TOT から */
  clock?: () => number | null;
  /**
   * 映しているコマの時刻 (UNIX ミリ秒)。**NPT をこの時計で進める** (`nptUpdated` の `timeUnixMillis` と同じ物差し。[npt.ts](npt.ts))。
   * ライブはサーバが受け取った時刻、録画は再生位置から出した放送の時刻。無いか null を返せば NPT は分からない (`getNPT` は NaN)
   */
  shownAt?: () => number | null;
  receiver?: Partial<ReceiverInfo>;
  /** 映像の object の場所 (画面の座標)。映像が無い・隠れていれば null */
  onVideoRect?: (rect: Rect | null, plane: Plane) => void;
  /** 文書が見える状態か (body の invisible の逆) */
  onVisible?: (visible: boolean) => void;
  /** 待っているモジュールがあるか (データ取得中) */
  onReceiving?: (receiving: boolean) => void;
  /** 文書が替わった */
  onLoad?: (plane: Plane) => void;
  /**
   * 文書が別の局へ選局したい (epgTune)。**選局するのは呼ぶ側。** 受けたら true (文書はここで
   * 閉じる)、できなければ false (文書には失敗を返す)。無ければいつも失敗。
   * `transportStreamId` は分からなければ null (録画など)
   */
  onTune?: (service: Service) => boolean;
  /**
   * 文書が主音声を替えた (映像の object の `setMainAudioStream`。STD-B24 第二編)。**替えるのは呼ぶ側。**
   * 渡すのは、PMT にある音声の ES の何本目か (0 から。ライブの音声 `N:es` の N)。null はふだんの音声に戻す。
   * 番組が替わって選んだ ES が無くなったときも null
   */
  onMainAudio?: (index: number | null) => void;
  /** `getIRDID(type)` の答え (`browser.ts` の `BrowserHost.irdId`)。無ければいつも null */
  irdId?: (type: number) => string | null;
  /**
   * Hybridcast (startAITControlledApp)。**開くのは呼ぶ側。** `ready` は開けるか (双方向がオンで、
   * AIT にアプリがある)、`start` は開く (開けたら true)。`hint` は文書が渡した数 (どのアプリかの
   * 手がかり)。無ければ AIT の問い合わせに 0 と答え、起動は失敗を返す。
   * `startFrom` は文書が XML の AIT の URL を渡したとき (電波に AIT が無い局。`browser.ts` の `canFetchAit`)
   */
  hybridcast?: {
    ready(): boolean;
    start(hint: number[]): boolean;
    startFrom?(uri: string, hint: number[]): boolean;
  };
  /**
   * 見ている人が開いているか (d を押したか)。**開いていなければ、自動起動の指定がある入口だけ始める**
   * (データ符号化方式記述子の `auto_start_flag`。TR-B14 第二分冊 2.1.4・TR-B15 第一分冊 5.1.5)。
   * 無ければ開いているものとして扱う。開いたら `open` で知らせる
   */
  opened?: () => boolean;
  /**
   * input の文字入力 (TR-B14 第二分冊 1.6)。**入力の画面を出すのは呼ぶ側。** 決まった字を返し、null は取消。
   * 文書が替わるかフォーカスが外れたら `signal` で知らせ、そのあとの答えは捨てる。無ければ開かない
   */
  onTextInput?: (
    request: TextInputRequest,
    signal: AbortSignal,
  ) => Promise<string | null>;
  log?: (message: string) => void;
  /** ページを占める長さの決まり (既定は [budget.ts](budget.ts) の DEFAULT_BUDGET。テストで縮める) */
  budget?: Partial<BudgetLimits>;
}

export interface Bml {
  feed(message: ResponseMessage): void;
  key(code: number, down: boolean): void;
  /** 今の文書がその種類の beitem を subscribe しているか */
  listens(type: string): boolean;
  /** 押したままのキーを放したことにする (窓のフォーカスが外れて keyup が来ないとき) */
  releaseKeys(): void;
  /** いまの局と番組 (放送の programInfo)。Hybridcast のアプリに渡す */
  program(): ProgramInfoMessage | null;
  /** Greg (64 本。局が変わっても消えない)。Hybridcast のアプリと共有する (`hybridcast/compat.ts`) */
  readonly greg: string[];
  /** 切り分け用 (今の文書の名前) */
  readonly path: string | null;
  /** 開いた (`opened` が真になった)。自動起動でない入口を待たせていれば、ここで始める */
  open(): void;
  /**
   * 入口から出直す (開いていたものを閉じたとき)。覚えているモジュールはそのまま使う。
   * 開いていなければ、自動起動でない入口は始めない
   */
  reset(): void;
  destroy(): void;
}

/** AribKeyCode (STD-B24 第二編 付属 2 表 5-9) */
const KEY = {
  up: 1,
  down: 2,
  left: 3,
  right: 4,
  digit0: 5,
  enter: 18,
  back: 19,
  data: 20,
  blue: 21,
  red: 22,
  green: 23,
  yellow: 24,
} as const;

/**
 * キーの組 (TR-B14 第二分冊 5.3.1 表 5-5)。used-key-list で受けるかを決める。
 * データ 1・データ 2 (25・26。accesskey の E・F) はどの組にも無いので、文書には届かない
 * (web-bml の `keyCodeToKeyGroup` も同じ表)。d (20) は組を見ずに DataButtonPressed だけを起こす (`key`)
 */
export function keyGroup(code: number): string | null {
  if (code >= KEY.up && code <= KEY.right) return "basic";
  if (code === KEY.enter || code === KEY.back) return "basic";
  if (code >= KEY.blue && code <= KEY.yellow) return "data-button";
  if (code >= KEY.digit0 && code <= KEY.digit0 + 12) return "numeric-tuning";
  return null;
}

/** accesskey の字 (付属 2 5.4.2.3)。E・F (データ 1・2) のキーは組に無く届かないので持たない (`keyGroup`) */
const ACCESS_KEYS: Record<number, string> = {
  [KEY.back]: "X",
  [KEY.blue]: "B",
  [KEY.red]: "R",
  [KEY.green]: "G",
  [KEY.yellow]: "Y",
};

/*
 * 長く流し続けても増え続けない歯止め。ライブはモジュールのバージョンの更新・イベントメッセージ・TOT が
 * 止まらずに来る (NHK は 10 分で DII の更新 48 回・イベントメッセージ 4234 件)。文書が
 * 後始末をしなくても、エンジンが持つものは一定に収める
 */
/** 待っているイベントの上限 (溢れたハンドラは捨てる) */
export const MAX_QUEUE = 512;
/** 同時に動かすタイマー (setInterval) の上限。超えたら NaN (本番の局は 2 つほど) */
export const MAX_TIMERS = 64;
/** 「1 回だけ知らせる」ために覚えておく数 */
const MAX_REPORTED = 256;
/**
 * 取得を待っている画像と、「無い」と決めた画像を持つ数 (それぞれ)。画像のキーはモジュールとファイルの組なので、
 * 文書を移るたびに別のキーが増えうる。1 つの文書が描く画像の数より十分大きくする。
 * 待ちが上限なら新しい取得を始めず、待ちが 1 つ終わったら描き直して取得する。「無い」は古いものから消す。
 * 消した画像は、次に描くときに 1 回取得し直して、すぐ「無い」に戻る
 */
export const MAX_IMAGES = 256;

type Job =
  | {
      kind: "program";
      token: number;
      source: string;
      name: string;
      /** 読み終えたもの (setInterval の式は 1 回だけ読む) */
      code?: Code;
      /** setInterval から積んだもの */
      timer?: Timer;
    }
  | {
      kind: "handler";
      token: number;
      handler: string;
      target: BmlElement | null;
      event: Record<string, Value>;
      /** setInterval から積んだもの (動き始めたら次を積めるようにする) */
      timer?: Timer;
    }
  | { kind: "native"; token: number; run: () => void };

interface Timer {
  code: string;
  /** `f();` の形なら呼ぶ関数の名前。そうでなければ式を読んだもの (`program`) を動かす */
  call: string | null;
  program: Code | null;
  interval: number;
  remaining: number;
  handle: ReturnType<typeof setInterval> | null;
  /** 積んだハンドラがまだ動いていない (重ねて積まない) */
  queued: boolean;
}

/**
 * 通信で取ったものが BML の文書か。`text/X-arib-bml` か、型を付けずに返すサーバ向けに先頭に `<bml` が
 * あるか (案内の HTML など BML でないものを組んで「読めない」から入口へ出直さないため)
 */
function looksLikeBml(file: CarouselFile): boolean {
  if (file.type.type === "text" && file.type.subtype === "x-arib-bml")
    return true;
  return /<bml[\s>]/i.test(ascii(file.data, 0, 1024));
}

/** JPEG の画像の大きさ (SOF)。描く大きさは render.ts の `jpegSize` */
export function jpegDimensions(
  data: Uint8Array,
): { width: number; height: number } | null {
  let at = 2;
  while (at + 9 < data.length) {
    if (data[at] !== 0xff) return null;
    const marker = data[at + 1]!;
    // マーカーの前に詰め物の 0xFF が続くことがある
    if (marker === 0xff) {
      at++;
      continue;
    }
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    )
      return { height: u16(data, at + 5), width: u16(data, at + 7) };
    at += 2 + u16(data, at + 2);
  }
  return null;
}

/** 中身を指す blob: の URL */
function blobUrl(data: Uint8Array, type: string): string {
  return URL.createObjectURL(
    new Blob([data as Uint8Array<ArrayBuffer>], { type }),
  );
}

/**
 * ハンドラの `f();` の形 (関数を呼ぶだけのもの) なら、その名前。無ければ null。
 * 前後の空白は先に落として、量指定子が隣り合わない形で見る (`\s*;?\s*$` は空白が並ぶと 2 乗かかり、
 * ネイティブの正規表現なので VM の上限でも止まらない)。長いものは呼ぶだけの形ではないので見ない
 */
function callee(code: string): string | null {
  if (code.length > 1024) return null;
  return (
    /^([A-Za-z_$][\w$]*)\s*\(\s*\)(?:\s*;)?$/.exec(code.trim())?.[1] ?? null
  );
}

/**
 * 部品を指す書き方 (`/70`、いまの局を明示した `/-1/70`) から部品タグを読む。読めなければ null。
 * `setMainAudioStream` と音声の object の `data` で同じ読み方にする
 */
function componentTag(ref: string): number | null {
  const match = /^\/(?:-1\/)?([0-9a-f]{1,2})$/i.exec(ref.trim());
  return match === null ? null : Number.parseInt(match[1]!, 16);
}

/** 入口のモジュール */
const ENTRY = `/${hex(ENTRY_COMPONENT, 2)}/${hex(STARTUP_MODULE, 4)}`;

class Engine implements DomHost, BrowserHost, RenderHost {
  readonly resources = new Resources();
  readonly sound = new Sound();
  readonly nvram: Nvram;
  readonly ureg: string[] = new Array<string>(64).fill("");
  readonly greg: string[] = new Array<string>(64).fill("");
  readonly fonts: Fonts;
  readonly ip: BmlIp;

  private readonly shadow: ShadowRoot;
  private doc: BmlDocument | null = null;
  /** NPT (サーバの `nptUpdated` とコマの時刻から。[npt.ts](npt.ts))。局を替えるまで持つ (文書を替えても同じ放送) */
  private readonly nptClock = new NptClock();
  /** NPT で書いた TimerFired を 1 秒の刻みより細かく起こす (`timerFired`)。待っていなければ null */
  private nptTimer: ReturnType<typeof setTimeout> | null = null;
  private current: string | null = null;
  private renderer: Renderer | null = null;
  private vm: Vm | null = null;
  private dom: Dom | null = null;
  private table: readonly Rgba[] = DEFAULT_CLUT;
  private size: Plane = { width: 960, height: 540, aspect: "16:9" };
  /** 文書の世代。替わったら前の文書の続きは捨てる */
  private token = 0;
  private queue: Job[] = [];
  private running = false;
  /** 動いているスクリプトが待っている (sleep・通信)。待つ間に届いた画像は描く (`drawSoon`) */
  private suspended = false;
  private scheduled = false;
  private destroyed = false;
  /** PMT にある音声の ES の部品タグ (PMT の順。部品タグの無い ES は null。`audioComponents`) */
  private audios: (number | null)[] = [];
  /** 文書が選んだ主音声の部品タグ。ふだんの音声 (PMT の 1 本目) なら null (`setMainAudio`) */
  private mainAudio: number | null = null;
  /** 主音声を音声の object で選んだか (`objectAudio`)。object が無くなったときに戻すのは、object で選んだときだけ */
  private audioByObject = false;
  /** 最後に記録に出した音声の object の様子 (`objectAudio`。同じなら出さない) */
  private loggedAudioObjects = "";
  private loading = false;
  private currentEvent: Value = null;
  private focusedElement: BmlElement | null = null;
  /** 開いている文字入力 (`startInput`)。文書が替わる・フォーカスが外れたら止める */
  private typing: AbortController | null = null;
  /** フォーカスが来たときの input の値と、見ている人が書き換えたか (onchange は外れるときに。`leave`) */
  private entered: { value: string; edited: boolean } | null = null;
  private hidden = true;
  private screenLocked = false;
  private readonly timers = new Map<number, Timer>();
  private nextTimer = 1;
  private held: { code: number; access: boolean } | null = null;
  private readonly glyphs = new Map<
    string,
    { alpha: Uint8Array; width: number; height: number; url: string | null }
  >();
  private readonly waitingImages = new Set<string>();
  private readonly playing = new Map<BmlElement, () => void>();
  private tot: { at: number; received: number } | null = null;
  /** Ureg を消す目安 (前のサービス) */
  private service: number | null = null;
  /** 文書を読み込んでいる間。外から来るイベントは捨てる (onload より前にハンドラを動かさない) */
  private preparing = false;
  private readonly budget: Budget;
  /** 文書が休みなく動き続けたので止めた (epgTune で選局を任せたときも)。このエンジンではもう文書を出さない */
  private halted = false;
  /** 続きを次のタスクに回してある (pump・描き直し) */
  private deferred = false;
  private drawDeferred = false;
  /** 計っている仕事の入れ子 (外側だけ数える) */
  private depth = 0;
  /** 取得して「無い」と決まった画像。モジュールが届き直すまで (通信の画像は文書を替えるまで) 取得しない */
  private readonly missingImages = new Set<string>();
  /** 待ちが上限 (`MAX_IMAGES`) で取得を始めなかった画像がある。待ちが 1 つ終わったら描き直す */
  private imagesDeferred = false;
  private receiver: ReceiverInfo = { zipcode: "", prefecture: 255 };
  /** 扱えない名前だと知らせたもの (同じものを何度も知らせない) */
  private readonly reported = new Set<string>();
  /** イベントメッセージごとに、最後に出力した扱い (`noteEvent`) */
  private readonly notedEvents = new Map<string, string>();
  private ticker: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: BmlOptions) {
    this.fonts = options.fonts;
    this.ip = options.ip;
    this.receiver = { ...this.receiver, ...options.receiver };
    this.budget = new Budget(options.budget);
    this.shadow = options.root.attachShadow({ mode: "open" });
    this.nvram = new Nvram(
      options.store,
      () => this.receiver,
      () => ({
        originalNetworkId: this.resources.program?.originalNetworkId ?? null,
        serviceId: this.resources.program?.serviceId ?? null,
      }),
      (message) => this.log(message),
    );
    this.resources.onReceiving = (receiving) =>
      options.onReceiving?.(receiving);
    this.resources.remoteGet = (url) => this.getRemote(url);
    this.ticker = setInterval(() => this.tick(), 1000);
  }

  // ---- 外から ----

  feed(message: ResponseMessage): void {
    if (this.destroyed) return;
    // NPT は文書でなく放送の状態。受け取ったときのコマの時刻は、時刻を付けない送り手のときだけ使う (`npt.ts`)
    if (message.type === "nptUpdated") {
      this.nptClock.update(message, this.shownAt());
      // 参照が替わるのは番組や場面の変わり目だけで、出力は少ない。NPT で動く文書が止まって見えるときの手がかりにする
      const reference = message.reference;
      this.log(
        `${
          reference === null
            ? "NPT が無くなりました"
            : `NPT 参照を受け取りました (NPT ${Math.floor(reference.NPTReference / 90)} ms、速さ ${reference.scaleNumerator}/${reference.scaleDenominator})`
        }: 部品 /${hex(message.componentId, 2)}`,
      );
      // 届いた参照でもう達した NPT のタイマーがあれば起こし、次を待ち直す
      this.tick();
      return;
    }
    if (message.type === "pmt")
      this.audioComponents(message.components, message.audios);
    // 届いたものを処理するのもエンジンの仕事に数える (ライブは止まらずに届き続ける。
    // モジュールをデコードする・ハンドラを探すのを数えないと、「10 秒のうち 4 割を超えて動いたら止める」
    // 決まり (budget.ts) の勘定から漏れる)
    this.work(() => {
      for (const event of this.resources.feed(message)) this.react(event);
    });
  }

  releaseKeys(): void {
    const held = this.held;
    this.held = null;
    // 決定の keyup は来ないので、押している間の見た目 (activeStyle) を戻す。keydown の後始末が済んでから
    if (held === null || this.doc === null) return;
    this.enqueue({
      kind: "native",
      token: this.token,
      run: () => {
        const focused = this.focusedElement;
        if (focused?.state === "active") focused.setState("focus");
      },
    });
  }

  get path(): string | null {
    return this.current;
  }

  listens(type: string): boolean {
    return this.beitems(type).length > 0;
  }

  open(): void {
    if (this.destroyed) return;
    this.maybeStart();
  }

  reset(): void {
    if (this.destroyed) return;
    this.exit();
    this.maybeStart();
  }

  destroy(): void {
    this.destroyed = true;
    this.token++;
    this.stopInput();
    this.queue = [];
    this.clearTimers();
    if (this.ticker !== null) clearInterval(this.ticker);
    if (this.nptTimer !== null) clearTimeout(this.nptTimer);
    this.stopMedia();
    this.renderer?.destroy();
    this.renderer = null;
    this.resources.destroy();
    this.sound.destroy();
  }

  // ---- 時計 ----

  /** 映しているコマの時刻 (`BmlOptions.shownAt`)。分からなければ null */
  private shownAt(): number | null {
    const shown = this.options.shownAt?.();
    return shown == null || !Number.isFinite(shown) ? null : shown;
  }

  /** いまの NPT (ミリ秒)。NPT の無い局・まだ届いていない・コマの時刻が分からないときは null (`getNPT` は NaN) */
  npt(): number | null {
    return this.nptClock.at(this.shownAt());
  }

  now(): number {
    const given = this.options.clock?.();
    if (given != null) return given;
    if (this.tot !== null)
      return (
        this.tot.at + Math.min(30_000, performance.now() - this.tot.received)
      );
    return Date.now();
  }

  // ---- 届いたもの ----

  private react(event: ResourceEvent): void {
    switch (event.type) {
      case "time":
        this.tot = { at: event.at, received: performance.now() };
        return;
      case "program": {
        const service = this.resources.program?.serviceId;
        // 局 (サービス) が替わったら Ureg を消す (TR-B14 第二分冊 5.12.6.1)
        if (service != null && service !== this.service) {
          this.service = service;
          this.ureg.fill("");
          this.ureg[0] = `0x${hex(service, 4)}`;
        }
        return;
      }
      case "module": {
        // 届き直したモジュールの「無い」と決めた画像は、もう一度探す
        const prefix = `${refToPath({ component: event.component, module: event.module, file: null })}/`;
        let retry = false;
        for (const key of this.missingImages) {
          if (!key.startsWith(prefix)) continue;
          this.missingImages.delete(key);
          retry = true;
        }
        if (retry) this.doc?.touch();
        this.maybeStart();
        this.drawSoon();
        return;
      }
      case "dii":
        this.moduleUpdated();
        this.dataEvent(event.component, event.dii, event.previous);
        this.maybeStart();
        return;
      case "pmt":
        this.moduleUpdated();
        this.pmtChanged(event.components);
        this.maybeStart();
        return;
      case "es":
        this.esEvents(event.message);
        return;
    }
  }

  /** 今の文書の部品。通信の文書なら null (カルーセルの部品に属さない) */
  private component(): number | null {
    const ref =
      this.current === null ? null : this.resources.resolve(this.current, null);
    return ref === null || ref.url !== undefined ? null : ref.component;
  }

  private dataEvent(component: number, dii: Dii, previous: Dii | null): void {
    if (
      previous === null ||
      previous.dataEventId === dii.dataEventId ||
      this.doc === null
    )
      return;
    const mine = component === this.component();
    const back = component === ENTRY_COMPONENT && dii.returnToEntry;
    if (!mine && !back) return;
    if (mine) {
      for (const beitem of this.beitems("DataEventChanged")) {
        this.handle(beitem, "onoccur", {
          type: "DataEventChanged",
          status: dii.modules.size === 0 ? 1 : 0,
        });
      }
    }
    // ハンドラが文書を替えなければ、入口から出直す (TR-B14 第二分冊 表 5-11)
    this.enqueue({
      kind: "native",
      token: this.token,
      run: () => {
        this.resources.unlockAll(mine ? undefined : "lock");
        this.restart();
      },
    });
  }

  private pmtChanged(components: Map<number, unknown>): void {
    if (this.doc === null) return;
    if (!components.has(ENTRY_COMPONENT)) {
      this.exit();
      return;
    }
    const component = this.component();
    if (component !== null && !components.has(component)) {
      this.resources.unlockAll();
      this.restart();
    }
  }

  /** 文書が無いときに、入口のモジュールが揃っていれば始める (同じバージョンが送り直されても始める) */
  private maybeStart(): void {
    if (this.doc !== null || this.loading || this.destroyed || this.halted)
      return;
    if (this.resources.pmtSeen && !this.resources.pmt.has(ENTRY_COMPONENT))
      return;
    if (!this.resources.has(ENTRY_COMPONENT, STARTUP_MODULE)) return;
    if (!this.mayStart()) return;
    void this.startup();
  }

  /**
   * 入口を始めてよいか。開いていれば始める。開いていなければ、入口の部品に自動起動の指定
   * (`auto_start_flag`。`ts/data-auto-start.ts` の `autoStarts`) があるときだけ始める。テレビは選局したら入口を裏で動かす (`opened` の説明)
   */
  private mayStart(): boolean {
    if (this.options.opened?.() !== false) return true;
    return autoStarts(this.resources.pmt.values());
  }

  /** 今の文書の残り (待っているイベント・タイマー・続き) を捨てる。文書を替える前に同期で */
  private abandon(): void {
    this.token++;
    // 待っている途中のスクリプトも捨てる。移る先が読めずに今の文書に残ったとき、VM が前の続きを
    // 待ったままだと、次のハンドラを始められない
    if (this.vm?.busy) this.vm = new Vm(this.vm.realm);
    this.stopInput();
    this.entered = null;
    this.queue = [];
    this.running = false;
    this.suspended = false;
    this.clearTimers();
  }

  /** 今の実行を打ち切って入口から出直す */
  private restart(): void {
    this.abandon();
    // 入口が届くまでのあいだ、古い文書のハンドラを動かさない
    this.preparing = true;
    void this.startup();
  }

  /**
   * ModuleUpdated の beitem に、DII と PMT の変わり目を知らせる (付属 2 表 5-11 の status)。
   * 文書を読み込んでいる間は起こせない (`handle`) ので見た印も付けず、入口に残ると決まったら `load` が呼ぶ
   */
  private moduleUpdated(): void {
    if (this.preparing) return;
    for (const beitem of this.beitems("ModuleUpdated"))
      this.checkModule(beitem, false);
  }

  private checkModule(beitem: BmlElement, first: boolean): void {
    const moduleRef = beitem.attr("module_ref") ?? "";
    const ref = this.resources.resolve(moduleRef, this.current);
    if (ref === null || ref.module === null) return;
    const memo = beitem.memo as {
      exists?: boolean;
      version?: number;
      event?: number;
    };
    // 一度見たもの (subscribe を同じ値で書き直しただけ) は、初めての通知を出し直さない
    if (first && memo.exists !== undefined) return;
    const fire = (status: number): void =>
      this.handle(beitem, "onoccur", {
        type: "ModuleUpdated",
        status,
        moduleRef,
      });
    if (this.resources.pmtSeen && !this.resources.pmt.has(ref.component)) {
      if (first || memo.exists === true) fire(1);
      beitem.memo = { exists: false };
      return;
    }
    const dii = this.resources.dii.get(ref.component);
    if (dii === undefined) return;
    const entry = dii.modules.get(ref.module);
    if (first) {
      fire(entry === undefined ? 1 : 2);
    } else if (entry === undefined) {
      if (memo.exists === true) fire(1);
      if (
        memo.event !== undefined &&
        memo.event !== dii.dataEventId &&
        memo.exists === true
      )
        fire(5);
    } else {
      if (memo.exists !== true) fire(2);
      else if (memo.version !== undefined && memo.version !== entry.version)
        fire(0);
      if (memo.event !== undefined && memo.event !== dii.dataEventId)
        fire(memo.exists === true ? 6 : 4);
    }
    beitem.memo = {
      exists: entry !== undefined,
      version: entry?.version,
      event: dii.dataEventId,
    };
  }

  /** beitem の es_ref が指す部品。無ければ今の文書の部品 */
  private esTarget(
    beitem: BmlElement,
    component: number | null,
  ): number | null {
    const esRef = beitem.attr("es_ref");
    if (esRef === null || esRef === "") return component;
    return this.resources.resolve(esRef, this.current)?.component ?? null;
  }

  /**
   * **NPTReferred は、NPT が分かるようになったとき (コマの時刻が参照の時刻に達したとき) に起こす。** 参照が替わるたびに
   * 1 回ずつ起こす (同じ参照を配り直されても起こさない)。
   *
   * ストリーム記述子に参照が載っているだけでは起こさない。届いた参照を使い始めるのはコマが参照の時刻に達してからで
   * (`npt.ts`)、ライブではストリーム記述子のほうがコマより数秒先に届く。そこで起こすと、文書は NPT を読めない (`getNPT` が NaN)
   */
  private nptReferred(shown: number | null): void {
    const referred = this.nptClock.referred(shown);
    if (referred === null) return;
    const component = this.component();
    for (const beitem of this.beitems("NPTReferred")) {
      if (
        this.esTarget(beitem, component) !== referred.component ||
        beitem.memo["npt"] === referred.key
      )
        continue;
      beitem.memo["npt"] = referred.key;
      this.handle(beitem, "onoccur", {
        type: "NPTReferred",
        esRef: beitem.attr("es_ref") ?? `/${hex(referred.component, 2)}`,
      });
    }
  }

  /** ストリーム記述子 (イベントメッセージ)。NPT 参照はサーバが `nptUpdated` にして送る (`nptReferred`) */
  private esEvents(
    message: Extract<ResponseMessage, { type: "esEventUpdated" }>,
  ): void {
    const component = this.component();
    const beitems = this.beitems("EventMessageFired");
    // 起こすのはすぐ起きるものだけ。時刻指定 (NPT) のものは、NPT が達するとサーバが直して送る (`@danything/arib` の `dueEvents`)
    const immediate = message.events.filter(
      (event) => event.type === "immediateEvent",
    );
    /** すぐ起きるものごとに、どれかの beitem が受けたか・受けなかった理由 */
    const outcomes = new Map(
      immediate.map((event) => [
        event,
        { taken: false, reasons: new Set<string>() },
      ]),
    );
    if (beitems.length === 0)
      for (const outcome of outcomes.values())
        outcome.reasons.add(
          "文書が EventMessageFired の beitem を subscribe していません",
        );
    // 読み込んでいる間はハンドラを動かさない (`handle`)。起こした印も付けない
    else if (this.preparing)
      for (const outcome of outcomes.values())
        outcome.reasons.add("文書を読み込んでいる間でした");
    else
      for (const beitem of beitems) {
        const taken = immediate.filter((event) => {
          const outcome = outcomes.get(event)!;
          const miss = this.eventMiss(beitem, component, message, event);
          if (miss !== null) outcome.reasons.add(miss);
          else outcome.taken = true;
          return miss === null;
        });
        beitem.memo["messages"] ??= new FiredEventMessages();
        const fired = beitem.memo["messages"] as FiredEventMessages;
        for (const event of fired.pick(taken, (e) =>
          String(e.eventMessageId >> 8),
        ))
          this.handle(beitem, "onoccur", {
            type: "EventMessageFired",
            privateData: decodeEuc(Uint8Array.from(event.privateDataByte)),
            esRef: beitem.attr("es_ref") ?? `/${hex(message.componentId, 2)}`,
            messageId: event.eventMessageId >> 8,
            messageVersion: event.eventMessageId & 0xff,
            messageGroupId: event.eventMessageGroupId,
          });
      }
    for (const event of message.events) {
      if (event.type === "nptReference") continue;
      const label = `部品 /${hex(message.componentId, 2)}・グループ ${event.eventMessageGroupId}・message_id ${event.eventMessageId >> 8}・message_version ${event.eventMessageId & 0xff}・回 ${message.dataEventId}`;
      const outcome = event.type === "immediateEvent" && outcomes.get(event);
      this.noteEvent(
        label,
        !outcome
          ? `時刻指定のイベントメッセージ (${label}) を受け取りました。NPT が達するまで起こしません`
          : outcome.taken
            ? `イベントメッセージ (${label}) を起こしました`
            : `イベントメッセージ (${label}) を起こしませんでした: ${[...outcome.reasons].join("、")}`,
      );
    }
  }

  /**
   * beitem がそのイベントメッセージを起こさない理由。起こすなら null (起こし済みかは見ない)。
   * 読めない属性の値は、DOM の messageId などと同じく既定にする (255 は何でも合う)
   */
  private eventMiss(
    beitem: BmlElement,
    component: number | null,
    message: Extract<ResponseMessage, { type: "esEventUpdated" }>,
    event: { eventMessageGroupId: number; eventMessageId: number },
  ): string | null {
    const target = this.esTarget(beitem, component);
    if (target !== message.componentId)
      return `部品が beitem (${target === null ? "不明" : `/${hex(target, 2)}`}) と違います`;
    const group = numberAttr(beitem, "message_group_id", 0);
    if (event.eventMessageGroupId !== group)
      return `グループが beitem (${group}) と違います`;
    /*
     * **message_group_id 0 は、今の文書のカルーセルの回 (data_event_id) と同じときだけ起こす。** 比べるのは
     * 今の文書の部品の DII。イベントメッセージは運用では文書とは別の部品 (`es_ref`) で送られ、その部品には DII が無い。
     * イベントの部品の DII と比べていた頃は、別の部品で送られたものが 1 つも起きなかった
     */
    if (group === 0) {
      if (component === null) return "今の文書が放送の文書ではありません";
      const current = this.resources.dii.get(component)?.dataEventId;
      if (current === undefined) return "今の文書の回が分かりません";
      if (current !== message.dataEventId)
        return `回が今の文書 (${current}) と違います`;
    }
    const wantId = numberAttr(beitem, "message_id", 255);
    if (wantId !== 255 && wantId !== event.eventMessageId >> 8)
      return `message_id が beitem (${wantId}) と違います`;
    const wantVersion = numberAttr(beitem, "message_version", 255);
    if (wantVersion !== 255 && wantVersion !== (event.eventMessageId & 0xff))
      return `message_version が beitem (${wantVersion}) と違います`;
    return null;
  }

  /**
   * イベントメッセージをどう扱ったかを、ブラウザのコンソールへ出力する。**同じメッセージは、扱いが変わったときだけ出力する**
   * (放送は同じストリーム記述子を繰り返し送る)。番組に合わせた表示が出ないとき、届いているか・どこで絞られたかの手がかりにする
   */
  private noteEvent(label: string, text: string): void {
    if (this.notedEvents.get(label) === text) return;
    // 長い番組ではメッセージが数百になりうる。覚えすぎないよう、溢れたら忘れる (忘れたものはもう一度出力するだけ)
    if (this.notedEvents.size >= MAX_REPORTED) this.notedEvents.clear();
    this.notedEvents.set(label, text);
    this.log(text);
  }

  /**
   * 1 秒ごと。時刻指定の TimerFired (absolute・origAbsolute・NPT)。
   * 文書を読み込んでいる間は起こせない (`handle`) ので、起こした印も付けない
   */
  private tick(): void {
    if (this.doc === null || this.halted || this.preparing) return;
    this.work(() => this.timerFired());
  }

  private timerFired(): void {
    const now = this.now();
    const shown = this.shownAt();
    const npt = this.nptClock.at(shown);
    this.nptReferred(shown);
    /**
     * 次に判定し直すまでのミリ秒。NPT が進んでいるときの次の NPT のタイマーと、先に届いている参照を使い始める時刻
     * (NPTReferred と、新しい参照での NPT のタイマー)
     */
    let next = this.nptClock.nextChange(shown) ?? Number.POSITIVE_INFINITY;
    for (const beitem of this.beitems("TimerFired")) {
      if (beitem.memo["fired"] === true) continue;
      const mode = beitem.attr("time_mode") ?? "";
      const value = beitem.attr("time_value") ?? "";
      /*
       * **NPT は time_value をミリ秒の NPT として読む。** NPT がそこに達したら起こす。NPT が分からない間は起こさない
       * (NPT の無い局・参照がまだ届いていない)。NPT が先へ飛んで越えたときも起こす
       */
      if (mode === "NPT") {
        if (!/^\d+$/.test(value) || npt === null) continue;
        const at = Number(value);
        if (at > npt) {
          if (this.nptClock.running(shown)) next = Math.min(next, at - npt);
          continue;
        }
        beitem.memo["fired"] = true;
        this.handle(beitem, "onoccur", { type: "TimerFired", status: 0 });
        continue;
      }
      if (mode !== "absolute" && mode !== "origAbsolute") continue;
      const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(value);
      if (m === null) continue;
      const at =
        Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) - JST;
      if (at > now) continue;
      beitem.memo["fired"] = true;
      this.handle(beitem, "onoccur", { type: "TimerFired", status: 0 });
    }
    /*
     * **NPT のタイマーと NPTReferred は、1 秒の刻みを待たずに達した所で起こす。** NPT は番組の中の場面に合わせて書かれ、
     * 1 秒遅れると映像とずれて見える。次の刻みより前に達するものがあれば、その時刻にもう一度判定する
     * (待つのは実時間のミリ秒。速く再生していると達したあとに起き、遅れは刻みの 1 秒より短い。遅く再生していると達する前に起き、
     * そこで判定し直して待ち直す。どちらも達する前にはタイマーを起こさない)
     */
    if (this.nptTimer !== null) clearTimeout(this.nptTimer);
    this.nptTimer =
      next < 1000
        ? setTimeout(() => {
            this.nptTimer = null;
            this.tick();
          }, next)
        : null;
  }

  // ---- 文書を替える ----

  private async startup(): Promise<void> {
    if (this.halted) return;
    const ref = this.resources.resolve(ENTRY, null)!;
    this.loading = true;
    const token = this.token;
    await this.resources.fetch({ ...ref, file: "startup.bml" });
    // 待つ間に別の文書を読み始めた・止めたなら、そちらに任せる
    if (token !== this.token || this.destroyed) return;
    const named = this.resources.file({ ...ref, file: "startup.bml" });
    if (named !== null) await this.load(`${ENTRY}/startup.bml`, true);
    else if (this.resources.file(ref) !== null) await this.load(ENTRY, true);
    else this.exit();
  }

  /**
   * 文書を読んで出す。`name` は文書に書かれたまま (今の文書から見た相対でもよい)。
   * 読めなければ入口から出直す (入口が読めなければ止める)
   */
  private async load(name: string, entry = false): Promise<void> {
    if (this.halted) return;
    this.abandon();
    const token = this.token;
    this.loading = true;
    this.preparing = true;
    const ref = this.resources.resolve(name, this.current);
    const file =
      ref === null || ref.module === null
        ? null
        : await this.resources.fetch(ref);
    if (token !== this.token || this.destroyed) return;
    // 問い合わせ (`next.bml?tsid=…`) は、ファイルを引くのには使わず文書の名前に残す。移った先の文書は
    // getActiveDocument で読む (テレ朝。STD-B24 には放送の文書に付ける問い合わせの決まりが無いので、名前の一部として扱う)
    // 通信の文書は問い合わせごと URL (`refToPath`) に入っている
    const query =
      ref?.url !== undefined ? "" : (/\?[^#]*/.exec(name)?.[0] ?? "");
    const shown =
      file !== null &&
      ref !== null &&
      (await this.show(file, `${refToPath(ref)}${query}`, token));
    if (token !== this.token || this.destroyed) return;
    this.loading = false;
    this.preparing = false;
    if (shown) return;
    this.log(`文書が読めません: ${name}`);
    if (entry) {
      this.exit();
      return;
    }
    // 入口の文書が読めない文書へ移ろうとしたなら、入口のまま止める (出直すと同じ遷移を
    // 繰り返して回り続ける)。そうでなければ入口から出直す。
    // 1 ファイルだけのモジュールの入口には、ファイルの名前が付かない (`startup`)
    if (
      this.current !== null &&
      [ENTRY, `${ENTRY}/startup.bml`].includes(withoutQuery(this.current))
    ) {
      // 打ち切ったスクリプトが lockScreen したままだと、残った文書を描けない
      this.screenLocked = false;
      this.drawSoon();
      this.moduleUpdated();
      return;
    }
    setTimeout(() => {
      if (token === this.token && !this.destroyed) this.restart();
    }, 0);
  }

  private exit(): void {
    this.abandon();
    this.loading = false;
    this.preparing = false;
    this.resources.unlockAll();
    this.stopMedia();
    this.renderer?.destroy();
    this.renderer = null;
    this.doc = null;
    this.vm = null;
    this.dom = null;
    this.current = null;
    this.focusedElement = null;
    this.setHidden(true);
    this.options.onVideoRect?.(null, this.size);
    // 文書が替えた主音声は、文書と一緒に戻す
    this.audioByObject = false;
    this.chooseAudio(null);
  }

  /** 文書を組んで出す。スクリプト・onload を積み終えたら true */
  private async show(
    file: CarouselFile,
    path: string,
    token: number,
  ): Promise<boolean> {
    // 組み立ては同期で重い。動いた時間に数える (読み込みをくり返す文書も止められるように)
    let started = performance.now();
    const xml = parseXml(decodeEuc(file.data));
    const doc = xml === null ? null : new BmlDocument(xml);
    this.charge(started);
    if (doc === null || token !== this.token) return false;
    // 要るファイル (link のスタイル・CLUT・script の src) は、文書を替える前に全部そろえる。
    // 待つ間は数えず、待ちと待ちの間 (スタイルを読む・当てる) は動いた時間に数える
    started = performance.now();
    const fetchText = async (url: string): Promise<string | null> => {
      const ref = this.resources.resolve(url, path);
      this.charge(started);
      const data = ref === null ? null : await this.resources.fetch(ref);
      started = performance.now();
      return data === null ? null : decodeEuc(data.data);
    };
    const rules: Rule[] = [];
    for (const element of doc.root.descendants()) {
      let text: string | null = null;
      if (element.tag === "style") text = element.text;
      else if (
        element.tag === "link" &&
        (element.attr("rel") ?? "stylesheet")
          .toLowerCase()
          .includes("stylesheet")
      ) {
        text = await fetchText(element.attr("href") ?? "");
        // nosemgrep: javascript_timing_rule-possible-timing-attacks -- token は読み込みの世代の番号で、秘密ではない
        if (token !== this.token) return false;
      }
      if (text !== null) rules.push(...parseStylesheet(text, rules.length));
    }
    doc.applyRules(rules);
    const body = doc.body;
    let table = DEFAULT_CLUT;
    const clutUrl = body === null ? null : parseUrl(body.style().clut ?? "");
    if (clutUrl !== null) {
      const ref = this.resources.resolve(clutUrl, path);
      this.charge(started);
      const data = ref === null ? null : await this.resources.fetch(ref);
      started = performance.now();
      // nosemgrep: javascript_timing_rule-possible-timing-attacks -- token は読み込みの世代の番号で、秘密ではない
      if (token !== this.token) return false;
      if (data !== null) table = readClut(data.data);
    }
    const scripts: { source: string; name: string }[] = [];
    for (const script of doc.elements("script")) {
      const src = script.attr("src");
      if (src === null || src === "") {
        scripts.push({ source: script.text, name: `${path}#script` });
        continue;
      }
      const source = await fetchText(src);
      // nosemgrep: javascript_timing_rule-possible-timing-attacks -- token は読み込みの世代の番号で、秘密ではない
      if (token !== this.token) return false;
      scripts.push({ source: source ?? "", name: src });
    }
    // ここまでの読み込み・当てはめも数える。止めたなら替えない
    this.charge(started);
    // nosemgrep: javascript_timing_rule-possible-timing-attacks -- token は読み込みの世代の番号で、秘密ではない
    if (token !== this.token) return false;

    // ここから文書を替える (以降は同期で積み終える)
    started = performance.now();
    const previous =
      this.current === null ? null : this.resources.resolve(this.current, null);
    const next = this.resources.resolve(path, null);
    // 別の部品の文書へ移ったら lockModuleOnMemory で押さえたものを外す (TR-B14 第二分冊 表 5-11)
    if (
      previous !== null &&
      next !== null &&
      previous.component !== next.component
    ) {
      this.resources.unlockAll("lock");
    }
    this.stopMedia();
    this.current = path;
    this.resources.newPage();
    // 通信の画像はモジュールのように届き直さない。前の文書で取れなくても、もう一度取得する
    for (const key of this.missingImages)
      if (isRemote(key)) this.missingImages.delete(key);
    this.table = table;
    const resolution = body?.style().resolution ?? "960x540";
    // 4:3 は 720x480 のときだけ (960x540 は 16:9 しか無い)。既定は 16v9 (第二編 5.4.13.1)
    const aspect =
      (body?.style().displayAspectRatio ?? "").toLowerCase() === "4v3"
        ? "4:3"
        : "16:9";
    this.size =
      resolution === "720x480"
        ? { width: 720, height: 480, aspect }
        : { width: 960, height: 540, aspect: "16:9" };

    // スクリプトの Realm (グローバルと組み込み) は文書ごとに作り直す
    const realm = createRealm({ now: () => this.now() });
    this.doc = doc;
    this.focusedElement = null;
    this.held = null;
    this.currentEvent = null;
    this.vm = new Vm(realm);
    this.dom = new Dom(this);
    realm.global.put("document", this.dom.document);
    realm.global.put("browser", defineBrowser(this));
    realm.global.put("BinaryTable", defineBinaryTable(this));

    this.renderer?.destroy();
    this.renderer = new Renderer(this.shadow, doc, this, (rect) =>
      this.options.onVideoRect?.(rect, this.size),
    );
    this.options.onLoad?.(this.size);
    // 文書に初めから再生の音声の object があれば、その音声にする (無くなったら戻す)
    this.objectAudio("文書を読み込んだ");
    this.setHidden(body?.attr("invisible") === "invisible");
    this.screenLocked = false;
    this.renderer.draw(true);

    // フォーカスは onload より前に当たるが、onfocus は onload の後 (付属 1 5.1.3)
    const first = this.navIndex(0);
    if (first?.style().visible && first.attr("disabled") === null) {
      this.focusedElement = first;
      first.setState("focus");
    }
    this.preparing = false;
    for (const { source, name } of scripts)
      this.enqueue({ kind: "program", token, source, name });
    if (body !== null) this.handle(body, "onload", { type: "load" });
    this.enqueue({
      kind: "native",
      token,
      run: () => {
        for (const beitem of this.beitems("ModuleUpdated"))
          this.checkModule(beitem, true);
        if (this.focusedElement !== null) {
          this.handle(this.focusedElement, "onfocus", { type: "focus" });
          this.arrive(this.focusedElement);
        }
      },
    });
    this.charge(started);
    return true;
  }

  // ---- イベントを順に動かす ----

  private enqueue(job: Job): void {
    if (job.token !== this.token) return;
    // 待ちの上限。ハンドラが待ち (sleep・届かないモジュール) で止まっている間もライブの通知は
    // 来続けるので、溢れた分のハンドラは捨てる (テレビも動いている間の通知は取りこぼす)。
    // エンジンの中の続き (native) は捨てない
    if (job.kind !== "native" && this.queue.length >= MAX_QUEUE) {
      // 捨てたタイマーの刻みは、次の刻みで積み直せるように
      if (job.timer !== undefined) job.timer.queued = false;
      this.report(
        "#queue",
        `待っているイベントが ${MAX_QUEUE} を超えたので、溢れた分を捨てます`,
      );
      return;
    }
    this.queue.push(job);
    // 動いている・回してある間は、そちらが続けて動かす
    if (this.scheduled || this.running || this.deferred) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.pump();
    });
  }

  /** 要素の on* (`f();` の形だけ) を、イベントを添えて動かす */
  private handle(
    element: BmlElement,
    attribute: string,
    event: Record<string, Value>,
  ): void {
    // 文書を読み込んでいる間 (onload より前) に来たものは捨てる
    if (this.preparing) return;
    const job = this.job(element, attribute, event);
    if (job !== null) this.enqueue(job);
  }

  private job(
    element: BmlElement,
    attribute: string,
    event: Record<string, Value>,
  ): Job | null {
    const handler = element.attr(attribute);
    if (handler === null || /^\s*$/.test(handler)) return null;
    return {
      kind: "handler",
      token: this.token,
      handler,
      target: element,
      event,
    };
  }

  /** 待っているものを順に動かす。区切りを使い切ったら、続きは次のタスクへ (ページを固めない) */
  private pump(): void {
    this.work(() => {
      while (!this.running && !this.destroyed) {
        if (this.queue.length > 0 && this.budget.spent()) {
          this.later();
          return;
        }
        const job = this.queue.shift();
        if (job === undefined) {
          this.draw();
          return;
        }
        if (job.token !== this.token) continue;
        if (job.kind === "native") {
          // 中で積んだものは、もう待っているものより先に (積んだ順で) 動かす
          const rest = this.queue;
          this.queue = [];
          job.run();
          this.queue.push(...rest);
          continue;
        }
        if (job.timer !== undefined) job.timer.queued = false;
        const vm = this.vm;
        const dom = this.dom;
        if (vm === null || dom === null) continue;
        try {
          if (job.kind === "program") {
            vm.startProgram(job.code ?? compileScript(job.source, job.name));
            this.currentEvent = dom.event({});
          } else {
            const name = callee(job.handler);
            if (name === null)
              throw new ScriptError(`ハンドラの形が読めません: ${job.handler}`);
            this.currentEvent = dom.event({
              ...job.event,
              target: dom.wrap(job.target),
            });
            vm.startCall(vm.realm.global.get(name));
          }
        } catch (error) {
          this.log(
            `スクリプトを始められません: ${error instanceof Error ? error.message : String(error)}`,
          );
          continue;
        }
        this.running = true;
        this.step(job.token, vm);
      }
    });
  }

  /**
   * スクリプトを続ける。Promise の続き (すぐ返る待ちのくり返し) で来ても、今の仕事の区切りを
   * 使い切っていれば次のタスクへ回す
   */
  private step(token: number, vm: Vm): void {
    if (token !== this.token || this.destroyed || vm !== this.vm) return;
    if (this.budget.spent()) {
      setTimeout(() => this.step(token, vm), 0);
      return;
    }
    this.work(() => this.advance(token, vm));
  }

  private advance(token: number, vm: Vm): void {
    const result = vm.run(this.budget.deadline());
    switch (result.kind) {
      case "yield":
        setTimeout(() => this.step(token, vm), 0);
        return;
      case "suspend": {
        // 待つ間 (sleep など) に、ここまでの変化を見せる
        this.draw();
        this.suspended = true;
        const go = (value: Value) => {
          if (token !== this.token || vm !== this.vm) return;
          this.suspended = false;
          vm.resume(value);
          this.step(token, vm);
        };
        void result.promise.then(go, () => go(undefined));
        return;
      }
      case "error":
        this.log(`スクリプトの誤り: ${result.error.message}`);
        break;
      case "done":
      case "abort":
        break;
    }
    // nosemgrep: javascript_timing_rule-possible-timing-attacks -- token は読み込みの世代の番号で、秘密ではない
    if (token !== this.token) return;
    this.running = false;
    this.currentEvent = this.dom?.event({}) ?? null;
    this.screenLocked = false;
    this.draw();
    // 続けて動かす。呼び出しを積み重ねないよう、マイクロタスクに回してから
    queueMicrotask(() => this.pump());
  }

  /** 続きを次のタスクに (重ねて回さない) */
  private later(): void {
    if (this.deferred) return;
    this.deferred = true;
    setTimeout(() => {
      this.deferred = false;
      this.pump();
    }, 0);
  }

  private draw(): void {
    if (!this.screenLocked) this.renderer?.draw();
  }

  /** 外から (モジュール・画像が届いた) の描き直し。区切りを使い切っていれば次のタスクで */
  private drawSoon(): void {
    if (this.running && !this.suspended) return;
    if (this.budget.spent()) {
      if (this.drawDeferred) return;
      this.drawDeferred = true;
      setTimeout(() => {
        this.drawDeferred = false;
        this.drawSoon();
      }, 0);
      return;
    }
    this.work(() => this.draw());
  }

  /** エンジンの仕事を動かして、動いた時間を数える (入れ子は外側だけ数える) */
  private work(task: () => void): void {
    if (this.depth > 0) {
      task();
      return;
    }
    const started = performance.now();
    this.depth++;
    try {
      task();
    } finally {
      this.depth--;
      this.charge(started);
    }
  }

  /** `started` から今までを動いた時間に足す。休みなく動き続けていたら文書を止める */
  private charge(started: number): void {
    if (this.depth > 0 || this.halted || this.destroyed) return;
    if (!this.budget.account(performance.now() - started)) return;
    const { window, ratio } = this.budget.limits;
    this.halted = true;
    this.log(
      `文書が休みなく動き続けるので止めました (${window} ms のうち ${Math.round(ratio * 100)}% を超えて動いた): ${this.current ?? ""}`,
    );
    this.exit();
  }

  log(message: string): void {
    this.options.log?.(message);
  }

  // ---- DOM 向けの API ----

  get realm(): Realm {
    return this.vm!.realm;
  }

  get document(): BmlDocument {
    return this.doc!;
  }

  focused(): BmlElement | null {
    return this.focusedElement;
  }

  event(): Value {
    return this.currentEvent;
  }

  invisible(): boolean {
    return this.hidden;
  }

  setInvisible(invisible: boolean): void {
    this.doc?.body?.setAttr("invisible", invisible ? "invisible" : null);
    this.setHidden(invisible);
  }

  private setHidden(hidden: boolean): void {
    this.hidden = hidden;
    this.options.onVisible?.(!hidden);
  }

  subscribed(element: BmlElement): void {
    if (element.attr("type") === "ModuleUpdated")
      this.checkModule(element, true);
  }

  focus(element: BmlElement): void {
    const previous = this.focusedElement;
    if (previous === element || !element.style().visible) return;
    // disabled の input にはフォーカスを移さない (付属 1 A1-5.3.1.3)
    if (element.tag === "input" && element.attr("disabled") !== null) return;
    if (previous !== null) {
      previous.setState("normal");
      this.leave(previous);
    }
    this.focusedElement = element;
    element.setState("focus");
    this.handle(element, "onfocus", { type: "focus" });
    this.arrive(element);
  }

  blur(element: BmlElement): void {
    if (this.focusedElement !== element) return;
    element.setState("normal");
    this.focusedElement = null;
    this.leave(element);
  }

  /** フォーカスが来た (onfocus を積んだ後)。inputmode="direct" の欄は、ここで文字入力を開く (TR-B14 第二分冊 表 1-11) */
  private arrive(element: BmlElement): void {
    if (element.tag !== "input") return;
    this.entered = { value: element.value, edited: false };
    if (inputMode(element) === "direct")
      this.enqueue({
        kind: "native",
        token: this.token,
        run: () => this.startInput(element),
      });
  }

  /**
   * フォーカスが外れる。文字入力を閉じ、見ている人が値を変えていれば onchange、続けて onblur
   * (付属 1 A1-5.3.1.3。値が同じなら onchange は起こさない)
   */
  private leave(element: BmlElement): void {
    this.stopInput();
    const entered = this.entered;
    this.entered = null;
    if (
      element.tag === "input" &&
      entered?.edited === true &&
      entered.value !== element.value
    )
      this.handle(element, "onchange", { type: "change" });
    this.handle(element, "onblur", { type: "blur" });
  }

  /** 見ている人が input の値を決めた */
  private enter(element: BmlElement, value: string): void {
    if (value === element.value) return;
    element.value = value;
    if (this.entered !== null) this.entered.edited = true;
  }

  /** 文字入力を開く (`BmlOptions.onTextInput`)。答えは、まだその欄にフォーカスがあるときだけ入れる */
  private startInput(element: BmlElement): void {
    const ask = this.options.onTextInput;
    if (
      ask === undefined ||
      this.typing !== null ||
      this.focusedElement !== element ||
      !editable(element)
    )
      return;
    const typing = new AbortController();
    this.typing = typing;
    // 開いている間のキーは入力の側が受ける (TR-B14 第二分冊 1.6.1)。押したままの決定の keyup は来ない
    this.releaseKeys();
    const asked = request(element);
    const done = (text: string | null): void => {
      if (this.typing !== typing) return;
      this.typing = null;
      if (text === null || this.focusedElement !== element) return;
      if (!editable(element)) return;
      this.enter(element, fit(text, asked.characterType, asked.maxLength));
    };
    void ask(asked, typing.signal).then(done, () => done(null));
  }

  private stopInput(): void {
    this.typing?.abort();
    this.typing = null;
  }

  /**
   * PMT にある音声の ES の部品タグを、PMT の順に覚える。選んでいた ES が無くなったか、1 本目 (ふだんの音声) になったら戻す。
   * 順番が入れ替わって何本目かが変わったら、新しい何本目かを渡し直す (画面は何本目かで選んでいる)。
   *
   * **部品タグの無い音声の ES も数に入れる** (`audios`。部品タグの無い ES は null)。画面の再生と ffmpeg の `0:a:<n>` は
   * 部品タグに関係なく数えるので、落とすと部品タグの無い ES より後ろの音声が 1 本ずれる。
   * `audios` の無い PMT (これを足す前に録った `.bml.jsonl`) は、部品タグのある ES (`components`) だけで数える
   */
  private audioComponents(
    components: readonly ComponentPMT[],
    audios: readonly (number | null)[] | undefined,
  ): void {
    const before =
      this.mainAudio === null ? -1 : this.audios.indexOf(this.mainAudio);
    this.audios =
      audios?.slice() ??
      components
        .filter((component) => component.streamType === STREAM_AAC)
        .map((component) => component.componentId);
    // 文書の音声の object が指す ES が PMT に入ってきたなら、その音声にする (`objectAudio`)
    if (this.mainAudio === null) {
      this.objectAudio("PMT を読んだ");
      return;
    }
    const index = this.audios.indexOf(this.mainAudio);
    if (index <= 0) {
      this.mainAudio = null;
      this.audioByObject = false;
      this.options.onMainAudio?.(null);
    } else if (index !== before) {
      this.options.onMainAudio?.(index);
    }
  }

  /**
   * 主音声を替える (`setMainAudioStream`)。`ref` は部品を指す書き方 (`/70`)。PMT に無い部品と、音声でない部品は false。
   * ふだんの音声 (PMT の 1 本目) を指せば戻す
   */
  setMainAudio(ref: string): boolean {
    const tag = componentTag(ref);
    const index = tag === null ? -1 : this.audios.indexOf(tag);
    this.log(
      `setMainAudioStream(${ref})${
        tag === null
          ? " は部品を指す書き方 (/70 の形) ではありません"
          : index === -1
            ? " は PMT の音声にありません"
            : ""
      }`,
    );
    // 替える側がいない (録画の再生) なら、替えられないと答える
    if (tag === null || index === -1 || this.options.onMainAudio === undefined)
      return false;
    this.chooseAudio(tag);
    this.audioByObject = false;
    return true;
  }

  irdId(type: number): string | null {
    return this.options.irdId?.(type) ?? null;
  }

  /** 主音声を部品タグ `tag` の ES にする (PMT の 1 本目ならふだんの音声に戻す)。替わったら画面に渡す (`onMainAudio`) */
  private chooseAudio(tag: number | null): void {
    const index = tag === null ? 0 : this.audios.indexOf(tag);
    const chosen = index <= 0 ? null : tag;
    if (chosen === this.mainAudio) return;
    this.mainAudio = chosen;
    this.options.onMainAudio?.(chosen === null ? null : index);
  }

  /**
   * **再生にした音声の object (`audio/X-arib-mpeg2-aac`) の ES を主音声にする** (STD-B24 第二編。`data` が部品を指す `/70`)。
   * 文書を読み込んだとき・object の `streamStatus` や `data` を書き換えたときに決め直す。再生の object が無くなれば、
   * object で選んでいた音声だけをふだんの音声に戻す (`setMainAudioStream` で選んだものは戻さない)。
   * どの書き方で切り替える文書かを見分けるため、音声の object の様子は記録に出す
   */
  private objectAudio(why: string): void {
    if (this.doc === null) return;
    const objects = this.doc
      .elements("object")
      .filter((element) => element.type === "audio/x-arib-mpeg2-aac");
    if (objects.length === 0) {
      if (this.audioByObject) {
        this.audioByObject = false;
        this.chooseAudio(null);
      }
      return;
    }
    // 様子が前と同じなら記録に出さない (PMT は届くたびにここを通る)
    const shape = objects
      .map(
        (element) =>
          `data=${element.attr("data") ?? ""} streamstatus=${element.attr("streamstatus") ?? "stop"}`,
      )
      .join(" / ");
    if (shape !== this.loggedAudioObjects) {
      this.loggedAudioObjects = shape;
      this.log(`音声の object (${why}): ${shape}`);
    }
    if (this.options.onMainAudio === undefined) return;
    const tag = objects
      .filter(
        (element) =>
          (element.attr("streamstatus") ?? "stop").toLowerCase() === "play",
      )
      .map((element) => componentTag(element.attr("data") ?? ""))
      .find((found) => found !== null && this.audios.includes(found));
    if (tag !== undefined) {
      this.chooseAudio(tag);
      this.audioByObject = true;
    } else if (this.audioByObject) {
      this.audioByObject = false;
      this.chooseAudio(null);
    }
  }

  /** object の `data` を書き換えた (`Dom`)。音声の object なら主音声を決め直す */
  objectChanged(element: BmlElement): void {
    if (element.type === "audio/x-arib-mpeg2-aac")
      this.objectAudio("data を書き換えた");
  }

  /** 今の主音声 (`getMainAudioStream`)。替えていなければ PMT の 1 本目 (分からない・1 本目に部品タグが無ければ `/10`) */
  mainAudioRef(): string {
    const tag = this.mainAudio ?? this.audios[0] ?? 0x10;
    return `/${hex(tag, 2)}`;
  }

  stream(element: BmlElement, status: string): void {
    const type = element.type;
    if (type !== "audio/x-arib-aiff") {
      // MNG は止めるとコマの位置が 0 に戻る (付属 2 4.8.5.3 表 4-27)
      if (type === "image/x-arib-mng" && status.toLowerCase() === "stop")
        element.setAttr("streamposition", "0");
      element.setAttr("streamstatus", status);
      if (type === "audio/x-arib-mpeg2-aac")
        this.objectAudio(`streamStatus を ${status} にした`);
      return;
    }
    this.playing.get(element)?.();
    this.playing.delete(element);
    element.setAttr("streamstatus", "stop");
    if (status.toLowerCase() !== "play") return;
    const ref = this.resources.resolve(
      element.attr("data") ?? "",
      this.current,
    );
    const file = ref === null ? null : this.resources.file(ref);
    if (file === null) return;
    const stop = this.sound.aiff(file.data, () => {
      this.playing.delete(element);
      element.setAttr("streamstatus", "stop");
    });
    if (stop === null) return;
    this.playing.set(element, stop);
    element.setAttr("streamstatus", "play");
  }

  // ---- browser 向けの API ----

  program(): ReturnType<BrowserHost["program"]> {
    return this.resources.program;
  }

  canStartApp(): boolean {
    return this.appable() && this.options.hybridcast?.ready() === true;
  }

  startApp(hint: number[]): boolean {
    return this.canStartApp() && this.options.hybridcast?.start(hint) === true;
  }

  canFetchAit(): boolean {
    return this.appable() && this.options.hybridcast?.startFrom !== undefined;
  }

  /**
   * 外のアプリを開けるか。**開く前 (自動で受信しているだけ) は開けない。** 画面が開く前の起動を断るので、
   * 問い合わせに 1 と答えると、文書は起動を求めたまま返らなくなる
   */
  private appable(): boolean {
    return this.online() && this.options.opened?.() !== false;
  }

  private online(): boolean {
    return !this.destroyed && this.ip.connected();
  }

  startAppFrom(uri: string, hint: number[]): boolean {
    return (
      this.canFetchAit() &&
      this.options.hybridcast?.startFrom?.(uri, hint) === true
    );
  }

  activeDocument(): string | null {
    return this.current;
  }

  launch(name: string): NativeResult {
    if (name.startsWith("#")) return Number.NaN;
    // 規格に無いスキーム (`bml://` など) は、今の文書のまま失敗を返す (STD-B24 第二編 7.6.8: 失敗は NaN)
    if (this.unknownName(name)) return Number.NaN;
    // 移れると決まるまで今の文書を捨てない。捨ててから読めないと入口から出直すことになり、
    // 入口が invisible のまま d を待つ局 (NHK) ではデータ放送が閉じたように見える
    const ref = this.resources.resolve(name, this.current);
    if (ref !== null && ref.url !== undefined)
      return this.launchRemote(name, ref);
    if (ref === null || ref.module === null) {
      this.report(
        `#launch ${name}`,
        `移れる文書の名前ではないので、今の文書のまま失敗を返します: ${name}`,
      );
      return Number.NaN;
    }
    if (this.resources.missing(ref)) {
      this.report(
        `#launch ${name}`,
        `移る先のモジュールが放送に無いので、今の文書のまま失敗を返します: ${name}`,
      );
      return Number.NaN;
    }
    void this.load(name);
    return ABORT;
  }

  /**
   * 通信の文書へ移る (TR-B14 の通信コンテンツ)。取れるまでスクリプトを待たせ、取れたら今の文書を捨てて
   * 移る (後に続くスクリプトは動かさない)。双方向がオフ・取れない・BML でないなら NaN を返して今の文書の
   * まま続ける。放送のアプリはこれを見て「接続できません」などを自分で出す
   */
  private launchRemote(name: string, ref: Ref): NativeResult {
    if (!this.ip.connected()) {
      this.report(
        `#launch ${name}`,
        `データ放送の双方向がオフなので、通信の文書には移らずに失敗を返します: ${name}`,
      );
      return Number.NaN;
    }
    const token = this.token;
    return new Suspend(
      // 前に取ったバージョンを使わず取り直す (投票の結果などを開き直したときに古いものを出さない)
      this.resources.refetch(ref).then((file) => {
        if (token !== this.token || this.destroyed) return Number.NaN;
        if (file === null || !looksLikeBml(file)) {
          this.log(
            `通信の文書を取得できないので、今の文書のまま失敗を返します: ${name}`,
          );
          return Number.NaN;
        }
        // 今の文書を捨てて移る。待っていたスクリプトの続きは、文書が替わるので動かない
        void this.load(refToPath(ref));
        return Number.NaN;
      }),
    );
  }

  /** 中継で取る (双方向がオフなら取らない)。2xx のほかは取れなかったものとする */
  private async getRemote(
    url: string,
  ): Promise<{ contentType: string; body: Uint8Array } | null> {
    if (!this.ip.connected()) return null;
    try {
      const got = await this.ip.get(url);
      if (got === null) return null;
      if (got.status < 200 || got.status >= 300) {
        this.log(`通信の文書・画像を取得できません (${got.status}): ${url}`);
        return null;
      }
      return { contentType: got.contentType, body: got.body };
    } catch {
      return null;
    }
  }

  /** 規格に無いスキームの名前なら知らせて true (STD-B24 第二編 9.2 に無い。扱えない) */
  private unknownName(name: string): boolean {
    const scheme = unknownScheme(name);
    if (scheme === null) return false;
    // 描くたびに通る経路 (画像) からも来るので、同じ名前は 1 回だけ知らせる
    this.report(
      name,
      `規格に無いスキームなので扱えません (${scheme}:): ${name}`,
    );
    return true;
  }

  /**
   * 同じことは 1 回だけ知らせる。覚えておく数には上限を置く (名前はスクリプトが組むので、
   * 長く流すと際限なく増えうる。溢れたら消して、また 1 回ずつ知らせる)
   */
  private report(key: string, message: string): void {
    if (this.reported.has(key)) return;
    if (this.reported.size >= MAX_REPORTED) this.reported.clear();
    this.reported.add(key);
    this.log(message);
  }

  /**
   * epgTune (STD-B24 第二編 7.6.1・TR-B14 第二分冊 5.12.6.3)。`-1` は今の局と同じ値。
   * 今の局なら入口から出直す (ブラウザを一度終えて選局し直したのと同じ)。別の局なら denpa の画面に
   * 任せ (`onTune`)、受けられたら文書を閉じる。後に続くスクリプトは動かさない
   */
  tune(serviceRef: string): Abort | number {
    const match =
      /^arib:\/\/(-1|[0-9a-f]{1,4})\.(-1|[0-9a-f]{1,4})\.(-1|[0-9a-f]{1,4})$/i.exec(
        serviceRef.trim(),
      );
    if (match === null) {
      this.log(`epgTune の局の書き方が読めません: ${serviceRef}`);
      return Number.NaN;
    }
    const program = this.resources.program;
    const value = (
      text: string,
      current: number | null | undefined,
    ): number | null =>
      text === "-1" ? (current ?? null) : Number.parseInt(text, 16);
    const network = value(match[1]!, program?.originalNetworkId);
    const ts = value(match[2]!, program?.transportStreamId);
    const service = value(match[3]!, program?.serviceId);
    if (network === null || service === null) {
      this.log(
        `epgTune の局が決まりません (今の局が分からない): ${serviceRef}`,
      );
      return Number.NaN;
    }
    const here =
      program !== null &&
      network === program.originalNetworkId &&
      service === program.serviceId &&
      (ts === null ||
        program.transportStreamId == null ||
        ts === program.transportStreamId);
    if (here) {
      this.resources.unlockAll();
      this.restart();
      return ABORT;
    }
    if (
      this.options.onTune?.({
        originalNetworkId: network,
        transportStreamId: ts,
        serviceId: service,
      }) !== true
    ) {
      this.log(`epgTune で選局できません: ${serviceRef}`);
      return Number.NaN;
    }
    // 選局は画面がやり、局が変わればこのエンジンごと作り直される。それまでに前の局のモジュールが届いても
    // 入口から出直さない (入口で epgTune を呼ぶ文書だと、選局をリクエストし続ける)
    this.halted = true;
    // 音声は画面が次の局に合わせて選び直す。選局の途中に、前の局の音声へ戻す指示を出さない
    this.mainAudio = null;
    this.exit();
    return ABORT;
  }

  quit(): Abort {
    this.resources.unlockAll();
    this.restart();
    return ABORT;
  }

  setTimer(code: string, interval: number, count: number): number {
    if (!(interval > 0)) return Number.NaN;
    // 消し忘れて積み上がるタイマーを止める (ハンドラのたびに回数 0 で作り直す文書など)
    if (this.timers.size >= MAX_TIMERS) {
      this.report(
        "#timers",
        `タイマーが ${MAX_TIMERS} を超えるので、これ以上は作りません: ${code}`,
      );
      return Number.NaN;
    }
    // `f();` は関数を呼ぶだけ。引数つきの呼び出し (`f(3);`) などは式として読んで、刻みごとに動かす
    // (STD-B24 第二編 7.6.10: 第 1 引数は動かすスクリプトの文字列)。自前の VM で動かすので eval は使わない
    const call = callee(code);
    let program: Code | null = null;
    if (call === null) {
      try {
        program = compileScript(code, "setInterval");
      } catch (error) {
        this.log(
          `setInterval の式が読めません: ${code} (${error instanceof Error ? error.message : String(error)})`,
        );
        return Number.NaN;
      }
    }
    const id = this.nextTimer++;
    const timer: Timer = {
      code,
      call,
      program,
      interval,
      remaining: count > 0 ? count : Number.POSITIVE_INFINITY,
      handle: null,
      queued: false,
    };
    this.timers.set(id, timer);
    this.startTimer(id, timer);
    return id;
  }

  private startTimer(id: number, timer: Timer): void {
    const token = this.token;
    timer.handle = setInterval(() => {
      // 前に積んだものがまだ動いていなければ積まない (ハンドラが間隔より重いと、待ちが際限なく伸びる)
      if (token !== this.token || timer.queued) return;
      timer.remaining--;
      if (timer.remaining <= 0) this.timer(id, "clear");
      timer.queued = true;
      if (timer.call !== null) {
        this.enqueue({
          kind: "handler",
          token,
          handler: `${timer.call}()`,
          target: null,
          event: {},
          timer,
        });
      } else if (timer.program !== null) {
        this.enqueue({
          kind: "program",
          token,
          source: timer.code,
          name: "setInterval",
          code: timer.program,
          timer,
        });
      }
    }, timer.interval);
  }

  timer(id: number, action: "clear" | "pause" | "resume"): boolean {
    const timer = this.timers.get(id);
    if (timer === undefined) return false;
    if (action === "resume") {
      if (timer.handle === null) this.startTimer(id, timer);
      return true;
    }
    if (timer.handle !== null) clearInterval(timer.handle);
    timer.handle = null;
    if (action === "clear") {
      this.timers.delete(id);
      // ほかのハンドラが動いている間に積んだ刻みも捨てる (消したタイマーの関数を動かさない)
      this.queue = this.queue.filter(
        (job) => job.kind === "native" || job.timer !== timer,
      );
    }
    return true;
  }

  private clearTimers(): void {
    for (const timer of this.timers.values())
      if (timer.handle !== null) clearInterval(timer.handle);
    this.timers.clear();
  }

  sleep(ms: number): Suspend {
    return new Suspend(
      new Promise((resolve) => setTimeout(() => resolve(1), ms)),
    );
  }

  screen(locked: boolean): void {
    this.screenLocked = locked;
    if (!locked) this.renderer?.draw();
  }

  private moduleRef(module: string): (Ref & { module: number }) | null {
    const ref = this.resources.resolve(module, this.current);
    // 押さえられるのはカルーセルのモジュールだけ (通信のものは押さえない)
    return ref === null || ref.module === null || ref.url !== undefined
      ? null
      : { ...ref, module: ref.module };
  }

  lock(module: string, kind: LockKind): number {
    const ref = this.moduleRef(module);
    if (ref === null) return Number.NaN;
    // Ex で押さえられるのは 0x40・0x50・0x60 の部品だけ。地上波 (TR-B14 第二分冊 5.12.6.9・2.3.6.1) も
    // BS (TR-B15 第一分冊 10.3.3 表 10-3「lockModuleOnMemoryEx() (tag values 0x40, 0x50, and 0x60)」) も
    // 同じ。受信機はこの 3 つと見ている部品の 4 つまでしか並べて取らない。0x61 などにあるモジュールは、
    // その部品の文書から lockModuleOnMemory で押さえる
    if (kind === "lockEx" && ![0x40, 0x50, 0x60].includes(ref.component)) {
      this.log(
        `lockModuleOnMemoryEx は 0x40・0x50・0x60 の部品だけ押さえられます: ${module}`,
      );
      return Number.NaN;
    }
    const token = this.token;
    return this.resources.lock(ref.component, ref.module, kind, (status) => {
      // nosemgrep: javascript_timing_rule-possible-timing-attacks -- token は読み込みの世代の番号で、秘密ではない
      if (token !== this.token) return;
      for (const beitem of this.beitems("ModuleLocked")) {
        const target = this.moduleRef(beitem.attr("module_ref") ?? "");
        if (target?.component !== ref.component || target.module !== ref.module)
          continue;
        this.handle(beitem, "onoccur", {
          type: "ModuleLocked",
          status,
          moduleRef: module,
        });
      }
    });
  }

  unlock(module: string, kind?: LockKind): boolean {
    const ref = this.moduleRef(module);
    return (
      ref !== null && this.resources.unlock(ref.component, ref.module, kind)
    );
  }

  unlockAll(): void {
    this.resources.unlockAll();
  }

  locked(): [string, boolean, boolean][] {
    return this.resources.locked();
  }

  detect(component: string): number {
    const ref = this.resources.resolve(component, this.current);
    if (ref === null) return Number.NaN;
    return this.resources.pmt.has(ref.component) ? 1 : 0;
  }

  loadDrcs(name: string): NativeResult {
    const ref = this.resources.resolve(name, this.current);
    if (ref === null) return Number.NaN;
    const token = this.token;
    return new Suspend(
      this.resources.fetch(ref).then((file) => {
        // 待つ間に文書が替わったら、前の文書の外字は入れない
        if (file === null || token !== this.token) return Number.NaN;
        const started = performance.now();
        for (const [unit, glyph] of parseDrcs(file.data)) {
          const key = `${unit}:${glyph.width}:${glyph.fontId}`;
          const old = this.glyphs.get(key);
          if (old?.url != null) URL.revokeObjectURL(old.url);
          this.glyphs.set(key, {
            alpha: glyph.alpha,
            width: glyph.width,
            height: glyph.height,
            url: null,
          });
        }
        this.doc?.touch();
        // 外字をデコードするのも動いた時間に数える (待ちの続きなので work の外)
        this.charge(started);
        return 1;
      }),
    );
  }

  async binaryTable(name: string): Promise<Uint8Array | null> {
    const ref = this.resources.resolve(name, this.current);
    return ref === null
      ? null
      : ((await this.resources.fetch(ref))?.data ?? null);
  }

  /** 文書の音を止め、外字を捨てる (文書を替える・閉じる) */
  private stopMedia(): void {
    for (const stop of this.playing.values()) stop();
    this.playing.clear();
    for (const glyph of this.glyphs.values())
      if (glyph.url !== null) URL.revokeObjectURL(glyph.url);
    this.glyphs.clear();
  }

  // ---- 描く側の API ----

  clut(): readonly Rgba[] {
    return this.table;
  }

  resolution(): Plane {
    return this.size;
  }

  /** MNG のコマを、CLUT を入れた PNG の URL にする ([mng.ts](mng.ts)) */
  private mngSource(data: Uint8Array): ImageSource | null {
    const mng = parseMng(data);
    if (mng === null) return null;
    const frames: AnimationFrame[] = [];
    for (const frame of mng.frames) {
      const fixed = applyClut(frame.png, this.table);
      // 1 コマでも組めなければ読めないものとする (コマの番号と streamposition をずらさない)
      if (fixed === null) {
        for (const made of frames) URL.revokeObjectURL(made.url);
        return null;
      }
      frames.push({
        url: blobUrl(fixed.data, "image/png"),
        x: frame.x,
        y: frame.y,
        delay: frame.delay,
        keep: frame.keep,
      });
    }
    if (frames.length === 0) return null;
    return {
      url: frames[0]!.url,
      width: mng.width,
      height: mng.height,
      animation: { frames, iterations: mng.iterations },
    };
  }

  finished(element: BmlElement, position: number): void {
    // 回し終えたら pause にして、出しているコマを streamposition に (付属 2 4.8.5.3)
    element.setAttr("streamposition", String(position));
    element.setAttr("streamstatus", "pause");
    this.drawSoon();
  }

  image(url: string, type: string): ImageSource | null {
    const ref = this.resources.resolve(url, this.current);
    if (ref === null || ref.module === null) {
      this.unknownName(url);
      return null;
    }
    const file = this.resources.file(ref);
    if (file === null) {
      const key = refToPath(ref);
      if (this.waitingImages.has(key) || this.missingImages.has(key))
        return null;
      if (this.waitingImages.size >= MAX_IMAGES) {
        this.imagesDeferred = true;
        return null;
      }
      this.waitingImages.add(key);
      void this.resources.fetch(ref).then(() => {
        this.waitingImages.delete(key);
        // 上限で取得を始めなかった画像がある。空いたので、描き直して取得させる
        const deferred = this.imagesDeferred;
        this.imagesDeferred = false;
        // 描けるようにならなかった (来ないと決まった・押さえた古いバージョンに無い) なら描き直さない。
        // 描き直すとまたここへ来て、すぐ「無い」と返るのをくり返す (2026-10-12 本番で
        // タブが固まった)。モジュールが届き直したら探し直す
        if (this.resources.file(ref) === null) {
          if (this.missingImages.size >= MAX_IMAGES) {
            const oldest = this.missingImages.values().next();
            if (oldest.done !== true) this.missingImages.delete(oldest.value);
          }
          this.missingImages.add(key);
          if (!deferred) return;
        }
        this.doc?.touch();
        this.drawSoon();
      });
      return null;
    }
    const png = type === "image/x-arib-png";
    const mng = type === "image/x-arib-mng";
    // PNG・MNG の色は文書の CLUT で決まるので、文書ごとに作る
    // 問い合わせ (`?tsid=…`) は文書の名前の一部だが、CLUT は同じなので作り直さない
    const page = this.current === null ? undefined : withoutQuery(this.current);
    const variant = png ? `png:${page}` : mng ? `mng:${page}` : "raw";
    const made = file.urls.get(variant);
    if (made !== undefined) return made;
    let source: ImageSource | null = null;
    if (mng) {
      source = this.mngSource(file.data);
      if (source === null)
        this.report(`mng:${refToPath(ref)}`, `MNG が読めません: ${url}`);
    } else if (png) {
      const fixed = applyClut(file.data, this.table);
      if (fixed !== null) {
        const { width, height } = fixed;
        source = { url: blobUrl(fixed.data, "image/png"), width, height };
      }
    } else {
      const mime = `${file.type.type}/${file.type.subtype}`;
      const size = mime === "image/jpeg" ? jpegDimensions(file.data) : null;
      source = {
        url: blobUrl(file.data, mime),
        width: size?.width ?? null,
        height: size?.height ?? null,
      };
    }
    if (source !== null) file.urls.set(variant, source);
    return source;
  }

  drcs(unit: number, fontSize: number, family: string): string | null {
    const glyph =
      this.glyphs.get(`${unit}:${fontSize}:${fontIdOf(family)}`) ??
      this.glyphs.get(`${unit}:${fontSize}:1`);
    if (glyph === undefined) return null;
    glyph.url ??= blobUrl(
      alphaPng(glyph.width, glyph.height, glyph.alpha),
      "image/png",
    );
    return glyph.url;
  }

  // ---- キー ----

  key(code: number, down: boolean): void {
    // 文書を読み込んでいる間も、離したことは覚える。移る先が読めずに今の文書に残ったとき、
    // 押したままの扱いだと次のキーを受けない (`keyDown`)
    if (this.preparing && !down && this.held?.code === code) this.releaseKeys();
    if (this.doc === null || this.destroyed || this.preparing) return;
    if (code === KEY.data) {
      // d は DataButtonPressed だけを起こす
      if (down)
        for (const beitem of this.beitems("DataButtonPressed"))
          this.handle(beitem, "onoccur", { type: "DataButtonPressed" });
      return;
    }
    if (down) this.keyDown(code);
    else this.keyUp(code);
  }

  /** used-key-list で受けるキーか */
  private accepts(code: number): boolean {
    // 既定のスタイル (`style.ts` の `DEFAULTS`) が「basic data-button」を入れるので、文書があれば空にならない
    const list = this.doc?.body?.style().usedKeyList ?? [];
    const group = keyGroup(code);
    return group !== null && list.includes(group);
  }

  private keyDown(code: number): void {
    // 文字入力を開いている間のキーは文書へ渡さない (`startInput`)
    if (this.held !== null || this.typing !== null || !this.accepts(code))
      return;
    const held = { code, access: false };
    this.held = held;
    const token = this.token;
    const target = this.focusedElement;
    if (target !== null)
      this.handle(target, "onkeydown", { type: "keydown", keyCode: code });
    this.enqueue({
      kind: "native",
      token,
      run: () => {
        // accesskey: その要素へフォーカスを移し、keyup と決定の keydown が起きたことにする
        const access = ACCESS_KEYS[code];
        let key = code;
        const front: (Job | null)[] = [];
        if (access !== undefined) {
          const element =
            this.doc === null
              ? undefined
              : [...this.doc.root.descendants()].find(
                  (e) => e.attr("accesskey") === access,
                );
          if (element?.style().visible) {
            this.focus(element);
            held.access = true;
            key = KEY.enter;
            front.push(
              this.job(element, "onkeyup", { type: "keyup", keyCode: code }),
              this.job(element, "onkeydown", {
                type: "keydown",
                keyCode: KEY.enter,
              }),
            );
          }
        }
        // 後から来た keyup より先に動く (native の中で積んだものは先に動かす。pump)
        front.push({
          kind: "native",
          token,
          run: () => this.afterKeyDown(key),
        });
        for (const job of front) if (job !== null) this.enqueue(job);
      },
    });
  }

  private afterKeyDown(code: number): void {
    const focused = this.focusedElement;
    if (focused === null) return;
    // 十字キーで nav-* の先へ。見えない要素は飛ばす (付属 2 5.4.13.3)
    const nav = (element: BmlElement) => {
      const s = element.style();
      return {
        [KEY.up]: s.navUp,
        [KEY.down]: s.navDown,
        [KEY.left]: s.navLeft,
        [KEY.right]: s.navRight,
      }[code];
    };
    const next = nav(focused);
    if (next != null) {
      const seen = new Set<number>();
      let index: number | null = next;
      while (index !== null && !seen.has(index)) {
        seen.add(index);
        const target = this.navIndex(index);
        if (target === null) break;
        if (target.style().visible) {
          this.focus(target);
          break;
        }
        index = nav(target) ?? null;
      }
      return;
    }
    if (focused.tag === "input" && inputMode(focused) === "none") {
      // 数字キーは末尾に足す (STD-B24 第二編 5.4.13.4 の例。used-key-list の numeric-tuning で受けたときだけ届く)
      const digit = code - KEY.digit0;
      if (digit >= 0 && digit <= 9 && editable(focused))
        this.enter(
          focused,
          `${focused.value}${digit}`.slice(0, maxLength(focused)),
        );
    }
    if (code === KEY.enter) {
      focused.setState("active");
      this.handle(focused, "onclick", { type: "click" });
      // direct の欄も、取消のあとで開き直せるよう決定で開く
      if (focused.tag === "input" && inputMode(focused) !== "none")
        this.enqueue({
          kind: "native",
          token: this.token,
          run: () => this.startInput(focused),
        });
      if (focused.tag === "a") {
        const href = focused.attr("href") ?? "";
        // launchDocument と同じ確認を通す (移れない先なら今の文書のまま、通信の文書は取り直す)
        if (href !== "") {
          this.enqueue({
            kind: "native",
            token: this.token,
            run: () => void this.launch(href),
          });
        }
      }
    }
  }

  private keyUp(code: number): void {
    const held = this.held;
    if (held === null || held.code !== code) return;
    this.held = null;
    // keydown の後始末 (accesskey・決定) が済んでから見る
    this.enqueue({
      kind: "native",
      token: this.token,
      run: () => {
        const focused = this.focusedElement;
        if (focused === null) return;
        const key = held.access ? KEY.enter : code;
        if (key === KEY.enter && focused.state === "active")
          focused.setState("focus");
        if (!this.accepts(key)) return;
        const job = this.job(focused, "onkeyup", {
          type: "keyup",
          keyCode: key,
        });
        if (job !== null) this.enqueue(job);
      },
    });
  }

  private navIndex(index: number): BmlElement | null {
    if (this.doc === null) return null;
    for (const element of this.doc.root.descendants())
      if (element.style().navIndex === index) return element;
    return null;
  }

  /** subscribe している beitem (文書の順) */
  private beitems(type: string): BmlElement[] {
    if (this.doc === null) return [];
    return this.doc
      .elements("beitem")
      .filter(
        (b) => b.attr("type") === type && b.attr("subscribe") === "subscribe",
      );
  }
}

export function createBml(options: BmlOptions): Bml {
  return new Engine(options);
}

/**
 * 押したキー (KeyboardEvent.key) → AribKeyCode。英字は大文字でも同じ。
 * e・f (データ 1・2) は文書に届かない (`keyGroup`) ので割り当てず、プレイヤーの操作 (f の全画面) に残す
 */
const KEYS = new Map<string, number>([
  ["ArrowUp", KEY.up],
  ["ArrowDown", KEY.down],
  ["ArrowLeft", KEY.left],
  ["ArrowRight", KEY.right],
  ["Enter", KEY.enter],
  [" ", KEY.enter],
  ["Backspace", KEY.back],
  ["x", KEY.back],
  ["d", KEY.data],
  ["b", KEY.blue],
  ["r", KEY.red],
  ["g", KEY.green],
  ["y", KEY.yellow],
]);

/** 押したキー (KeyboardEvent.key) を AribKeyCode に。対応が無ければ -1 */
export function aribKey(key: string): number {
  if (key >= "0" && key <= "9" && key.length === 1)
    return KEY.digit0 + Number(key);
  return KEYS.get(key.length === 1 ? key.toLowerCase() : key) ?? -1;
}

<script module lang="ts">
  /**
   * **画面の d ボタン。テレビと同じ振る舞い。** 出ている文書が d を受け付けていれば
   * (`pressD` が true) 渡して終わり。局の待機ページはこれでメニューを開く。
   * 受け付けていなければ入れ物を出し入れする。ライブとテレビのアプリ (`/embed/data`) が使う
   */
  export function pressD(
    on: boolean,
    press: (() => boolean) | null,
    set: (on: boolean) => void,
  ): void {
    if (on && press?.() === true) return;
    set(!on);
  }

  /**
   * 映像を置く場所 (`onvideo`)。**枠に対する割合** (0〜1。左上が 0)。`"hidden"` は映像を隠す (Hybridcast のアプリが求めた)。
   * null は枠いっぱいに戻す (小窓をやめた・閉じた)
   */
  export type VideoPlace =
    | { left: number; top: number; width: number; height: number }
    | "hidden"
    | null;
</script>

<script lang="ts">
  /**
   * データ放送を映像の上に重ねる。**描くのはエンジン** (`src/lib/bml/`)。
   *
   * denpa が作った `ResponseMessage` をそのまま渡すだけで、**映像は denpa のまま**。
   * エンジンは映像の object の場所を知らせるだけで、映像の入れ物をそこへ寄せるのはこちら
   * (`placeVideo`。[docs/stream.md](../../../../docs/stream.md#データ放送の統合))。
   *
   * エンジンは押されてから (自動で受信していて、入口に自動起動の指定がある局なら開く前から) `import()` で取得する (どのみちカルーセルが一周するのを待つので紛れる)。
   * エンジンの外でやるのは、d を受け付けている文書へ届ける (`knock`)・映像の入れ物を小窓へ寄せる (`placeVideo`)・
   * 960x540 を枠に合わせて伸ばす (`fit`)・映像の上の通知を知らせる (`note`)・郵便番号を渡す (`receiver`)
   */
  import { resolve } from "$app/paths";
  import type { ResponseMessage } from "@danything/arib/bml-protocol";
  import { onDestroy, untrack } from "svelte";

  import type {
    Bml,
    BmlIp,
    Rect,
    Service,
    TextInputRequest,
  } from "#lib/bml/engine.js";
  import { irdIdOf } from "#lib/bml/ird.js";
  import { type Plane, planeArea } from "#lib/bml/plane.js";
  import { fetchRelayed } from "#lib/bml/relay.js";
  import { denpaFontUrl } from "#lib/font.js";
  import {
    type FrameMessage,
    type HcState,
    VIEWPORT,
  } from "#lib/hybridcast/app.js";
  import type { CompatInit } from "#lib/hybridcast/compat.js";
  import { parseXmlAit } from "#lib/hybridcast/xml-ait.js";
  import { read, readAll, write } from "#lib/keep.js";
  import type { HybridcastLink } from "#lib/live.js";

  import { dataNote, loadEngine } from "./data-load";
  import HybridcastFrame from "./HybridcastFrame.svelte";
  import TextInputDialog from "./TextInputDialog.svelte";

  type Place = Extract<FrameMessage, { type: "video" }>["place"];

  interface Props {
    /** 開いているか (d を押したか)。**押されたら読み込みが始まる** (`receive` なら読み込んである) */
    on: boolean;
    /**
     * 開く前から受信するか (自動で受信していて、入口に自動起動の指定がある局。`data-receive.ts`)。**開いていなくてもエンジンを動かし**、
     * 文書が自分で出したもの (番組からの誘導・自動で出る画面) はテレビと同じく映像に重ねる。
     * 開くまではリモコンを出さず、キー・d を渡さず、選局と Hybridcast の起動は断る
     */
    receive?: boolean;
    /** いま映している局。変わったら作り直す (エンジンは一度に一つの放送しか持たない) */
    channel: string | null;
    /** 映像がある入れ物。**小窓へ寄せるのはこちら** (`placeVideo`)。映像がページの外にあるとき (`onvideo`) は渡さない */
    media?: HTMLElement | null;
    /**
     * 映像の場所を知らせる先 (`VideoPlace`)。**映像がページの外にあるとき** (テレビのアプリが WebView の下に映す。`/embed/data`) に渡す。
     * 渡すと `media` は使わず、場所が変わったときにここへ知らせる
     */
    onvideo?: ((place: VideoPlace) => void) | null;
    /** キーボードのキーを window から受けるか。**埋め込みのページは受けない** (キーはテレビのアプリがメッセージで渡す。`key`) */
    windowKeys?: boolean;
    /**
     * キーを押した・離したことを渡す関数 (bind で受け取る。AribKeyCode)。開いている間だけ入る (`press` と同じ)。
     * Hybridcast のアプリを開いていればアプリへ渡す
     */
    key?: ((code: number, down: boolean) => void) | null;
    /** エンジンを読み込めなかったときに呼ぶ (`data-load.ts` の `loadEngine`)。閉じて開き直すと読み込み直す */
    onfailed?: (() => void) | null;
    /** 通知を受け取る関数を預ける。`null` を渡すと外れる */
    listen: (handler: ((message: ResponseMessage) => void) | null) => void;
    /**
     * 指のリモコン (`Remote.svelte`) から押すための関数 (bind で受け取る)。入れ物ができたら入り、破棄したら null。
     * 有るかどうかが、そのままリモコンを出すかどうか
     */
    press?: ((code: number) => void) | null;
    /**
     * d を BML に渡す関数 (bind で受け取る)。出ている文書が d (DataButtonPressed) を受け付けていれば押して true、
     * 受け付けていなければ false (`pressD`。局の待機ページは d を押されて初めてメニューを開く)
     */
    pressD?: (() => boolean) | null;
    /**
     * 映像の上に出す短い通知 (bind で受け取る。無ければ空)。「データ取得中…」、エンジンを読み込めなかったこと、Hybridcast のアプリの読み込み (`data-load.ts` の `dataNote`)。
     * 出すのは使う画面で、舞台の通知の列 (`PlayerStage` の `notes`) に積む。右上の隅に置くと、右端の縦の列と重なっていた
     */
    note?: string;
    /** 映像の小窓がある側 (bind で受け取る。枠の真ん中で分ける)。小窓が無ければ null。映像に重ねるリモコンの置き場に使う (`StageRemote`) */
    windowSide?: "left" | "right" | null;
    /** 郵便番号 (数字 7 桁。空なら渡さない)。受信機の設定として渡す (`nvram://receiverinfo/zipcode`) */
    postal: string;
    /** 都道府県 (`#lib/prefecture.js` の番号。未設定は 255。`nvram://receiverinfo/prefecture`) */
    prefecture: number;
    /**
     * 双方向 (通信系コンテンツ) を使うか (`server/settings.ts` の `bmlNetwork`)。録画の再生では使わない。
     * オフなら `isIPConnected` に 0 を返し、放送のアプリに正しく案内させる (1 と答えて取れないと無言で失敗する)
     */
    network: boolean;
    /** 放送の時刻 (UNIX ミリ秒)。録画は再生位置から出す。渡さないか null を返せば放送の TOT から */
    clock?: (() => number | null) | null;
    /**
     * 映しているコマの時刻 (UNIX ミリ秒)。データ放送の NPT をこの時計で進める (`bml/npt.ts`)。ライブは時計の通知 (`clock`) から出す
     * 時刻 (サーバが受け取った時刻。`player.airTime`)、録画は再生位置から出す放送の時刻。渡さなければ NPT は分からない
     */
    shownAt?: (() => number | null) | null;
    /** 文書が別の局へ選局したい (epgTune)。選局は画面がやり、切り替えたら true。渡さなければいつも失敗 */
    tune?: ((service: Service) => boolean) | null;
    /**
     * 文書が主音声を替えた (`setMainAudioStream`)。PMT の音声の ES の何本目か (0 から)。null はふだんの音声に戻す。
     * エンジンを破棄したとき (局が替わった・閉じた) も null。渡さなければ文書の切り替えは音に出ない
     */
    mainAudio?: ((index: number | null) => void) | null;
    /**
     * 選局したエージェントのカードの番号 (10 進 16 桁。ライブの `card`)。データ放送の `getIRDID` に渡す。
     * 双方向 (`network`) がオフなら渡さない。録画の再生では渡さない (いまのカードと録ったときのカードが違うことがある)
     */
    cardId?: string | null;
    /**
     * この番組に載っている Hybridcast (AIT)。文書が起動を求めたら (startAITControlledApp) 映像の上に開く
     * (`HybridcastFrame`)。双方向がオフ (`network`) なら開かない。文書の問い合わせにも「無い」と答える
     */
    apps?: HybridcastLink[];
    /** 局の名前 (Hybridcast のアプリに渡す) */
    serviceName?: string;
    /** 字幕を出しているか、と切り替え (Hybridcast のアプリから) */
    captions?: boolean;
    setCaptions?: ((on: boolean) => void) | null;
    /**
     * 文書の input の文字入力 (`BmlOptions.onTextInput`)。決めた字か、取消なら null を返す。
     * 渡さなければこの画面のダイアログ (`TextInputDialog`) で訊く
     */
    textInput?:
      | ((
          request: TextInputRequest,
          signal: AbortSignal,
        ) => Promise<string | null>)
      | null;
  }

  let {
    on,
    receive = false,
    channel,
    media = null,
    onvideo = null,
    windowKeys = true,
    key: keyOut = $bindable(null),
    onfailed = null,
    listen,
    press = $bindable(null),
    pressD = $bindable(null),
    note = $bindable(""),
    windowSide = $bindable(null),
    postal,
    prefecture,
    network,
    clock = null,
    shownAt = null,
    tune = null,
    mainAudio = null,
    cardId = null,
    apps = [],
    serviceName = "",
    captions = false,
    setCaptions = null,
    textInput = null,
  }: Props = $props();

  /** ダイアログで訊いている欄と、答えを返す先 */
  let typing = $state.raw<{
    request: TextInputRequest;
    done: (value: string | null) => void;
  } | null>(null);

  /** 文字入力を訊く。開くまで (受信しているだけ) は訊かない。文書が替われば `signal` で閉じる */
  function askText(
    request: TextInputRequest,
    signal: AbortSignal,
  ): Promise<string | null> {
    if (!on) return Promise.resolve(null);
    if (textInput !== null) return textInput(request, signal);
    return new Promise((resolve) => {
      const entry = {
        request,
        done: (value: string | null) => {
          if (typing === entry) typing = null;
          resolve(value);
        },
      };
      typing?.done(null);
      typing = entry;
      signal.addEventListener("abort", () => entry.done(null), { once: true });
    });
  }

  /** いま開いている Hybridcast のアプリ。開いている間は BML を隠し、キーはアプリへ渡す */
  let running = $state<HybridcastLink | null>(null);
  /** アプリが指定した映像の置き場 (`HybridcastFrame` の `onvideo`) */
  let appVideo: Place = "full";
  /**
   * アプリの iframe から切り抜く映像の場所 (`HybridcastFrame` の `hole`)。**映像がページの外にあるとき** (`onvideo`) だけ、
   * アプリが映像を小窓に置いている間に入る。テレビは映像を WebView の下に映すので、抜かないとアプリの地の色で隠れる。
   * 枠いっぱい (`"full"`) は抜かない (ブラウザも映像をアプリの下に置いたまま)。隠す (`"hidden"`) も抜かない
   */
  let appHole = $state.raw<Exclude<VideoPlace, "hidden" | null> | null>(null);
  /** アプリへキーを渡す関数 (`HybridcastFrame` の `press`) */
  let appPress = $state<((code: number, down: boolean) => void) | null>(null);
  /** アプリへ放送のイベントメッセージを渡す関数 (`HybridcastFrame` の `events`) */
  let appEvents = $state<
    | ((message: Extract<ResponseMessage, { type: "esEventUpdated" }>) => void)
    | null
  >(null);
  /** アプリの読み込みの通知 (`HybridcastFrame` の `note`) */
  let appNote = $state("");
  /** いまの番組 (放送の programInfo)。アプリへ渡す */
  let program = $state<HcState["program"]>(null);
  const hcState = $derived<HcState>({ program, serviceName, captions });

  /**
   * どのアプリを開くか。文書が渡した数に organisation_id と application_id が両方あればそれ、
   * application_id だけ合うものがあればそれ、無ければ AIT の先頭 (autostart を先に)
   */
  function pickApp(
    hint: number[],
    from: HybridcastLink[] = apps,
  ): HybridcastLink | null {
    return (
      from.find(
        (a) =>
          hint.includes(a.organisationId) && hint.includes(a.applicationId),
      ) ??
      from.find((a) => hint.includes(a.applicationId)) ??
      from.find((a) => a.autostart) ??
      from[0] ??
      null
    );
  }

  function startApp(hint: number[]): boolean {
    // 開くまでは外のアプリを開かない (受信しているだけ。`receive`)
    if (!on) return false;
    const app = pickApp(hint);
    if (app === null) return false;
    openApp(app);
    return true;
  }

  /**
   * XML の AIT から開く (電波に AIT が無い局。`bml/browser.ts` の `startAppFrom`)。**取得を始めたら true**。
   * 文書には待たずに答え、届いたら開く。取れない・開けるアプリが無いときは、何を読もうとしたかをコンソールに残してデータ放送のまま
   */
  function startAppFrom(uri: string, hint: number[]): boolean {
    if (!network || !on) return false;
    const mine = generation;
    void (async () => {
      try {
        const { response } = await fetchRelayed(uri);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const app = pickApp(hint, parseXmlAit(await response.text()));
        if (app === null) throw new Error("開けるアプリがありません");
        // 閉じた・開き直した・選局したあとに届いたら開かない (別の画面で開いてしまう)
        if (mine !== generation || engine === null || !on) return;
        console.warn(`[bml] XML の AIT から開きます: ${app.url}`);
        openApp(app);
      } catch (failure) {
        console.warn(
          `[bml] XML の AIT を読めませんでした: ${uri} (${failure})`,
        );
      }
    })();
    return true;
  }

  function openApp(app: HybridcastLink): void {
    // 同じアプリなら開き直さない (文書が何度も呼んでくることがある)。別のアプリなら替える
    if (running?.url !== app.url) {
      running = app;
      appVideo = "full";
      // 届け途中の d はここまで (押し直すと、開いたアプリを閉じてしまう)
      dueD = false;
      stopKnocking();
      engine?.releaseKeys();
      place();
    }
  }

  /**
   * アプリに渡すデータ放送の Greg と NVRAM (`hybridcast/compat.ts`)。**NVRAM はアプリを起動した局から見える分だけ**。
   * 放送の文書と同じ領域を使わせる (アプリは AIT で局が起動させたもの)
   */
  function broadcastFor(): CompatInit {
    const who = {
      originalNetworkId: program?.originalNetworkId ?? null,
      serviceId: program?.serviceId ?? null,
    };
    const nvram = Object.fromEntries(
      Object.entries(readAll(NVRAM_PREFIX)).filter(
        ([key]) => nvramVisible?.(key, who) === true,
      ),
    );
    return {
      greg: engine?.greg.slice() ?? [],
      nvram,
      receiver: { zipcode: postal, prefecture },
      who,
    };
  }

  /**
   * アプリが Greg・NVRAM に書いた。**NVRAM はアプリを開いた局 (`who`) から見えるものだけ**受け取る
   * (中身はアプリが書いたまま。1 ブロック 64 バイトの base64)。開いた後に選局していても、開いた局の領域に書く
   */
  function written(
    change: Extract<FrameMessage, { type: "greg" | "nvram" }>,
    who: CompatInit["who"],
  ): void {
    if (change.type === "greg") {
      if (engine !== null)
        engine.greg[change.index] = change.value.slice(0, 256);
      return;
    }
    if (nvramVisible?.(change.key, who) === true && change.value.length <= 88)
      write(NVRAM_PREFIX + change.key, change.value);
  }

  /** アプリを閉じてデータ放送へ戻る */
  function closeApp(): void {
    if (running === null) return;
    running = null;
    appVideo = "full";
    place();
  }

  /** リモコンの d。`bml/engine.ts` の `KEY.data` と同じ値 (番号で書く理由は `Remote.svelte`) */
  const DATA_BUTTON = 20;

  /**
   * NVRAM の置き場の先頭。web-bml を使っていた頃のキー (`denpa_bml_denpa_nvram_…`・
   * `denpa_bml_engine`) とは重ならないので、古い端末に残っていても読まれない
   */
  const NVRAM_PREFIX = "denpa_bml_own_";

  /**
   * 押された d を届けられるかを確かめる回数と間隔。文書が組み上がった時点ではまだ `beitem` が `subscribe` に
   * なっておらず (立てるのはアプリの `onload`)、一度では届かない
   */
  const KNOCK_TRIES = 12;
  const KNOCK_WAIT = 400;

  /**
   * 届けても捨てられることがある (TOKYO MX の入口は最初の 2 秒に受けた d を捨てる)。反応 (次の文書) が
   * 無ければもう一度押す。`TAP_MOST` までにするのは、開いたメニューを閉じてしまう局があるため
   */
  const TAP_MOST = 3;
  const TAP_WAIT = 2500;

  /** 描く場所。BML の画面 (960x540 など) がこの中に入る */
  let host = $state<HTMLDivElement | null>(null);
  /** いま動いているエンジン */
  let engine = $state<Bml | null>(null);
  /** 文書が主音声を替えているか (`mainAudio`)。破棄するときに戻す */
  let audioChosen = false;
  /** 読み込み中か。**押してすぐは何も出ないので、「データ取得中」を出す** */
  let loading = $state(false);
  /**
   * エンジンを読み込めなかったか (`data-load.ts` の `loadEngine`)。「データ取得中…」の代わりに読み込めなかったことを出す。
   * 閉じて開き直したときも読み込み直す (`close`・`opened`。読めるとは限らないので、通知はページの再読み込みを案内する)
   */
  let failed = $state(false);
  /** BML の文書が見える状態か (`onVisible`)。BML は `invisible` で始まり、d を受けたアプリが自分で外して出てくる */
  let showing = $state(false);
  /** いま実際に映しているか (`place` が決める)。`showing` との違いは `settled` を見よ */
  let visible = $state(false);
  /**
   * 何度も作らないための世代。押して離してを繰り返しても混ざらない。受信したまま閉じたとき (`closed`) も進め、
   * その前にリクエストした XML の AIT が後から届いても開かない (`startAppFrom`)
   */
  let generation = 0;
  /** いま何を出しているか (`channel`)。出していなければ `null` */
  let shown = $state<string | null>(null);
  /** その回ぶんの入れ物。**毎回作り直す** (`makeMount` の説明) */
  let mount: HTMLDivElement | null = null;
  /** BML の画面の大きさ。`onLoad` で分かる (960x540 / 720x480 など) */
  let plane: Plane | null = null;
  /** まだ電波から取っている最中か。**エンジンが知らせる** (`onReceiving`)。テレビの「データ取得中…」と同じ表示 */
  let receiving = $state(false);
  // テレビと同じ「データ取得中」。押されてから読み取り始めるので、テレビより待つ (実測で 8 秒)
  $effect(() => {
    note = dataNote({
      on,
      app: running !== null ? appNote : null,
      failed,
      loading,
      receiving,
    });
  });
  /**
   * 一度でも出し切ったか。最初の 1 枚が揃うまでは映像のままにする。入口の文書はほぼ白紙のまま自分で
   * `invisible` を外すので、本体が届くまでの数秒が真っ白になる。出し切ったあとは引っ込めない (点滅する)
   */
  let settled = false;
  /** あと何回確かめるか */
  let knocks = 0;
  /** 押された d (出す操作は文書にとっての d の 1 押し) をまだ届け終えていないか (`knock`) */
  let dueD = false;
  /** 何回押したか。**反応が無いときだけ増える** (`TAP_MOST`) */
  let taps = 0;
  /** 次に押すタイマー */
  let knocking: ReturnType<typeof setTimeout> | null = null;
  /** 枠の大きさが変わったら知らせる。全画面にすると変わる */
  let watcher: ResizeObserver | null = null;
  /** 渡した通知の数 (`data-handed`。届いていないのか描かれないのかの切り分け用) */
  let handed = $state(0);
  /** 映像の object の場所 (エンジンが知らせる。画面の座標) */
  let videoRect: Rect | null = null;
  /** 映像の入れ物の元の style。小窓へ寄せる前に覚えて、隠れたら戻す */
  let mediaStyle: string | null = null;
  /**
   * 丸ゴシック。字幕と同じ Denpa Font (等幅・丸ゴシック・ARIB の外字を 1 つで満たす)。読むのは基本の字の
   * ファイルだけ (データ放送は EUC-JP の字と追加記号しか描かないので、JIS X 0213 で足された漢字は出てこない)。
   * 角ゴシックは端末のものに任せる (丸で代用すると放送の「ここは角」が消える)
   */
  let roundFont: FontFace | null = null;
  /** キーを AribKeyCode に (エンジンを読み込んだら入る。キーの処理で待たずに preventDefault するため) */
  let toAribKey: ((key: string) => number) | null = null;
  /** NVRAM のキーが、その局から見えるものか (エンジンと一緒に読む。Hybridcast のアプリへ写す分を選ぶ) */
  let nvramVisible: typeof import("#lib/bml/nvram.js").visibleFrom | null =
    null;

  /**
   * 双方向 (通信系コンテンツ)。中継はサーバがやる (放送局のサーバは CORS を返さない。
   * [docs/stream.md](../../../../docs/stream.md#双方向通信系コンテンツプロキシ))。送るほうも要る。
   * NHK のアプリは `isIPConnected` を使わず、送る API を一度呼んだ結果で繋がっているかを決める
   */
  const ip: BmlIp = {
    connected: () => network,
    /**
     * 送る (エンジンが組んだ `Denbun=…` を中継へ素通し)。`resultCode` は 1 が成功で、中継が断った (403/502)
     * ときだけ NaN。相手の 404 は「送れた」ので、放送のアプリに判断させる
     */
    transmit: async (uri, body) => {
      const { relayed, response } = await fetchRelayed(uri, {
        contentType: "application/x-www-form-urlencoded",
        body: body as Uint8Array<ArrayBuffer>,
      });
      const got = new Uint8Array(await response.arrayBuffer());
      return {
        resultCode: relayed ? 1 : Number.NaN,
        status: String(response.status),
        body: got,
      };
    },
    /** **届くかどうかを確かめる。** NHK は呼びに来ないが、訊いてくる放送はある */
    confirm: async (destination, _icmp, timeout) => {
      const params = new URLSearchParams({
        to: destination,
        wait: String(timeout),
      });
      const response = await fetch(resolve(`api/bml/confirm?${params}`));
      if (!response.ok)
        return { success: false, ipAddress: null, responseTimeMillis: null };
      return (await response.json()) as {
        success: boolean;
        ipAddress: string | null;
        responseTimeMillis: number | null;
      };
    },
    /**
     * **通信の文書と、その中の画像・CSS・script を取る** (`launchDocument("https://…")`)。
     * 相手のステータスコードと中身をそのまま返し、中継が断った (403/502) ときだけ null
     */
    get: async (uri) => {
      const { relayed, response } = await fetchRelayed(uri);
      if (!relayed) return null;
      return {
        status: response.status,
        contentType:
          response.headers.get("content-type") ?? "application/octet-stream",
        body: new Uint8Array(await response.arrayBuffer()),
      };
    },
  };

  /**
   * BML の画面 (960x540 など。エンジンは原寸で描く) を放送の縦横比で枠内に収める。
   * 映像の小窓も同じ面の座標で配置する
   */
  function fit(): void {
    if (mount === null || host === null || plane === null) return;
    const box = host.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return;

    const area = planeArea(box, plane);
    mount.style.left = `${area.left}px`;
    mount.style.top = `${area.top}px`;
    mount.style.width = `${plane.width}px`;
    mount.style.height = `${plane.height}px`;
    mount.style.transform = `scale(${area.width / plane.width}, ${area.height / plane.height})`;
    // 枠いっぱいでない面では、映像を寄せる先も枠の大きさで変わる
    if (engine !== null) placeVideo(visible);
  }

  /** 出すかどうかを決め直し、映像の入れ物を寄せる/戻す */
  function place(): void {
    // **出すと決まったら、そこから先は取得中でも出しっぱなし** (`settled`)
    const want = showing && (settled || !receiving);
    if (want) settled = true;
    if (settled || !showing) stopWaiting();
    // 見切って出すのは開いているときだけ。受信しているだけなら、揃うまで映像のまま
    else if (on) startWaiting();
    visible = want;
    // Hybridcast のアプリを開いている間は BML を隠す (閉じたら戻す)
    if (mount !== null)
      mount.style.opacity = want && running === null ? "1" : "0";
    placeVideo(want);
  }

  /**
   * 映像を置く場所を枠に対する割合で出す (`VideoPlace`)。Hybridcast のアプリを開いている間はアプリが指定した場所
   * (1920x1080 の座標。枠いっぱいに伸ばしてある)、BML を出している間は映像の object の場所。どちらでもなければ null
   */
  function videoPlace(want: boolean): VideoPlace {
    if (running !== null) {
      if (appVideo === "full") return null;
      if (appVideo === "hidden") return "hidden";
      return {
        left: appVideo.left / VIEWPORT.width,
        top: appVideo.top / VIEWPORT.height,
        width: appVideo.width / VIEWPORT.width,
        height: appVideo.height / VIEWPORT.height,
      };
    }
    if (!want || videoRect === null || plane === null) return null;
    // 面の中の場所を、枠の中の割合に (面は縦横比を保って枠の真ん中に置いてある。`fit`)
    const box = host?.getBoundingClientRect() ?? { width: 1, height: 1 };
    const area = planeArea(box, plane);
    const left = box.width > 0 ? area.left / box.width : 0;
    const top = box.height > 0 ? area.top / box.height : 0;
    const sx =
      box.width > 0 ? area.width / box.width / plane.width : 1 / plane.width;
    const sy =
      box.height > 0
        ? area.height / box.height / plane.height
        : 1 / plane.height;
    return {
      left: left + videoRect.left * sx,
      top: top + videoRect.top * sy,
      width: videoRect.width * sx,
      height: videoRect.height * sy,
    };
  }

  /** 最後に `onvideo` へ知らせた場所 (JSON)。まだなら null */
  let toldVideo: string | null = null;

  /**
   * 映像の入れ物を、BML の映像の object の場所へ style で寄せる (映像そのものは動かさない)。字幕の canvas は
   * 入れ物の中なので一緒に縮む。隠れたら元の style に戻す。映像がページの外にあるときは場所を知らせるだけ (`onvideo`)
   */
  function placeVideo(want: boolean): void {
    const where = videoPlace(want);
    windowSide =
      where === null || where === "hidden"
        ? null
        : where.left + where.width / 2 > 0.5
          ? "right"
          : "left";
    if (onvideo !== null) {
      appHole = running !== null && where !== "hidden" ? where : null;
      // 同じ場所を何度も知らせない (`fit` は枠の大きさが変わるたびに呼ぶ)
      const said = JSON.stringify(where);
      if (said === toldVideo) return;
      toldVideo = said;
      onvideo(where);
      return;
    }
    if (media === null) return;
    const share = (n: number): string => `${n * 100}%`;
    if (where !== null) {
      mediaStyle ??= media.style.cssText;
      // 字幕を操作バーの上へ持ち上げない印 (`PlayerStage`。小窓の中は操作バーと重ならない)
      media.dataset["bmlWindow"] = "";
      if (where === "hidden") {
        media.style.opacity = "0";
        return;
      }
      media.style.opacity = "";
      /*
       * **アプリの上に出す。** テレビは映像を放送の object の場所に描く。アプリは枠の周りを塗る
       * (NHK は枠を黒、画面を灰色) ので、下に敷いたままだと隠れる。操作バーの影よりは下 (`--dp-z-stage-window`)。
       * アプリを閉じたら戻す (残すと、データ放送が映像に重ねる字と図が隠れる)
       */
      media.style.zIndex = running === null ? "" : "var(--dp-z-stage-window)";
      media.style.inset = "auto";
      media.style.left = share(where.left);
      media.style.top = share(where.top);
      media.style.width = share(where.width);
      media.style.height = share(where.height);
      return;
    }
    if (mediaStyle !== null) {
      media.style.cssText = mediaStyle;
      mediaStyle = null;
      delete media.dataset["bmlWindow"];
    }
  }

  /** 取得中が終わるのを待つ上限。「取得中」が終わらない局でも、白くても出るほうがまし */
  const SHOW_WAIT = 8000;
  let waiting: ReturnType<typeof setTimeout> | null = null;

  function startWaiting(): void {
    if (waiting !== null) return;
    waiting = setTimeout(() => {
      waiting = null;
      settled = true;
      place();
    }, SHOW_WAIT);
  }

  function stopWaiting(): void {
    if (waiting !== null) clearTimeout(waiting);
    waiting = null;
  }

  /** 押すのをやめる。**出てきたら、そこで止める** */
  function stopKnocking(): void {
    if (knocking !== null) clearTimeout(knocking);
    knocking = null;
    knocks = 0;
  }

  /** 押して離したことにする。**BML は離すまで次のキーを受けない** */
  function tap(code: number): void {
    // Hybridcast のアプリを開いている間はアプリへ (戻る・d は閉じる)
    if (running !== null) {
      appPress?.(code, true);
      appPress?.(code, false);
      return;
    }
    engine?.key(code, true);
    engine?.key(code, false);
  }

  /** 画面の d (`pressD`)。出ている文書が d を受け付けていれば押して true。Hybridcast を開いていれば閉じて true */
  function pressData(): boolean {
    if (running !== null) {
      closeApp();
      return true;
    }
    if (engine === null || !visible || !engine.listens("DataButtonPressed"))
      return false;
    tap(DATA_BUTTON);
    return true;
  }

  /**
   * 押された d を、受け付けている文書へ届ける (`dueD`)。見えているかは問わない (NHK は隠れたまま d を待ち、
   * 民放の待機ページは自分で出てから待つ)。届けたあとは反応 (`loaded`) が来るまで押し直す (`TAP_MOST`)
   */
  function knock(): void {
    knocking = null;
    if (engine === null || !dueD || knocks <= 0) return;
    knocks--;
    if (!engine.listens("DataButtonPressed")) {
      knocking = setTimeout(knock, KNOCK_WAIT);
      return;
    }
    tap(DATA_BUTTON);
    // 押しただけ数える。**反応があれば `loaded` が `dueD` を外す**ので、ここでは待つだけ
    if (++taps >= TAP_MOST) {
      dueD = false;
      return;
    }
    knocking = setTimeout(knock, TAP_WAIT);
  }

  /**
   * 描く入れ物を毎回まっさらに作る (エンジンが付けるシャドウ DOM (`attachShadow`) は外せず、同じ要素に 2 度目を付けると失敗する)。
   * 出せと言われるまでは透明に。`visibility` では子の visible が親の hidden を打ち消す
   */
  function makeMount(into: HTMLElement): HTMLDivElement {
    const made = document.createElement("div");
    made.style.position = "absolute";
    made.style.left = "0";
    made.style.top = "0";
    made.style.transformOrigin = "top left";
    made.style.opacity = "0";
    into.appendChild(made);
    mount = made;
    return made;
  }

  /** 文書が替わった (`onLoad`)。画面の大きさに合わせ、d を届けに行く */
  function loaded(resolution: Plane): void {
    plane = resolution;
    fit();
    // 押したあとに文書が変わったら、それが反応。これ以上押すと開いたメニューを閉じる
    if (taps > 0) {
      dueD = false;
      stopKnocking();
      return;
    }
    // 文書ができるたびに確かめ直す (`knock`)。届け終えていれば何もしない
    stopKnocking();
    knocks = KNOCK_TRIES;
    knocking = setTimeout(knock, KNOCK_WAIT);
  }

  /** 開く。映像は動かさず、エンジンが知らせる場所へ寄せる (`placeVideo`) */
  async function open(): Promise<void> {
    if (host === null || !placed) return;
    const mine = ++generation;
    loading = true;
    failed = false;
    // 押されてから (自動で受信するなら開く前から) 取得する (上の説明)
    const loadedEngine = await loadEngine(() => import("#lib/bml/engine.js"));
    // 待っている間に離されていたら、作らない
    if (mine !== generation) return;
    // 読み込めなかった。「データ取得中…」を消し、読み込めなかったと出す (閉じて開き直したときも読み込み直す)
    if (loadedEngine === null) {
      loading = false;
      failed = true;
      onfailed?.();
      return;
    }
    const { createBml, aribKey, visibleFrom } = loadedEngine;
    toAribKey = aribKey;
    nvramVisible = visibleFrom;
    if (host === null || !placed) return;
    const into = makeMount(host);
    // 出す操作は文書にとっての d の 1 押し。受け付ける文書が出てきたら届ける (`knock`)。受信しているだけなら届けない
    dueD = on;
    taps = 0;
    roundFont = new FontFace(
      "denpa-bml-round",
      `url('${denpaFontUrl()}') format('woff2')`,
    );
    document.fonts.add(roundFont);
    const round =
      "'denpa-bml-round', 'Hiragino Maru Gothic ProN', 'Meiryo', sans-serif";
    const made = createBml({
      root: into,
      fonts: {
        round,
        boldRound: round,
        square:
          "'Hiragino Kaku Gothic ProN', 'Meiryo', 'MS Gothic', sans-serif",
      },
      ip,
      store: {
        get: (key) => read(NVRAM_PREFIX + key),
        set: (key, value) => write(NVRAM_PREFIX + key, value),
      },
      clock: () => clock?.() ?? null,
      shownAt: () => shownAt?.() ?? null,
      receiver: { zipcode: postal, prefecture },
      onVideoRect: (rect, size) => {
        videoRect = rect;
        plane = size;
        place();
      },
      onVisible: (on) => {
        showing = on;
        place();
      },
      onReceiving: (on) => {
        receiving = on;
        place();
      },
      onLoad: (resolution) => {
        loaded(resolution);
        // 映像の場所は画面の大きさが分かってから寄せる
        place();
      },
      // 選局は画面に任せる (エンジンは選局先を渡すだけ)。開くまでは断る (勝手に局を替えない)
      onTune: (service) => on && (tune?.(service) ?? false),
      // 受信機の番号。双方向がオフなら渡さない (外へ送られうる経路と同じ扱い。`bml/ird.ts` の `irdIdOf`)
      irdId: (type) => (network ? irdIdOf(type, cardId) : null),
      onMainAudio: (index) => {
        audioChosen = index !== null;
        mainAudio?.(index);
      },
      // 開くまでは、自動起動の指定がある入口だけ動かす (`receive`)
      opened: () => on,
      // Hybridcast。双方向がオフなら開かない (エンジンも問い合わせに「無い」と答える)
      hybridcast: {
        ready: () => network && apps.length > 0,
        start: startApp,
        startFrom: startAppFrom,
      },
      onTextInput: askText,
      log: (message) => console.warn(`[bml] ${message}`),
    });
    engine = made;
    loading = false;
    watcher = new ResizeObserver(fit);
    watcher.observe(host);
    listen((message) => {
      handed++;
      made.feed(message);
      // 放送のイベントメッセージは、開いている Hybridcast のアプリにも渡す (データ放送の文書には `feed` が渡す)
      if (message.type === "esEventUpdated") appEvents?.(message);
      if (message.type === "programInfo") {
        const p = made.program();
        program =
          p === null
            ? null
            : {
                originalNetworkId: p.originalNetworkId,
                transportStreamId: p.transportStreamId,
                serviceId: p.serviceId,
                eventId: p.eventId,
                eventName: p.eventName,
                startTimeUnixMillis: p.startTimeUnixMillis,
                durationSeconds: p.durationSeconds,
              };
      }
    });
    // 指のリモコンにも同じ関数を渡す。受信しているだけなら、開くまで渡さない (`opened`)
    if (on) {
      press = tap;
      keyOut = send;
      pressD = pressData;
    }
  }

  /**
   * 受信しているところで開いた。エンジンは作り直さず (カルーセルを待たない)、出す操作を d の 1 押しとして届けに行き、
   * リモコンを渡す。自動起動でない入口はここで始まる (`Bml.open`)
   */
  function opened(): void {
    // 受信していたが、エンジンを読み込めなかった。開いたら読み込み直す (閉じたときの `close` と同じく、開き直しで再試行する)
    if (engine === null && failed && shown !== null) {
      void open();
      return;
    }
    if (engine === null) return;
    dueD = true;
    taps = 0;
    press = tap;
    keyOut = send;
    pressD = pressData;
    engine.open();
    // 文書はもう組み上がっていることがある。次の文書 (`loaded`) を待たずに届けに行く
    stopKnocking();
    knocks = KNOCK_TRIES;
    knocking = setTimeout(knock, KNOCK_WAIT);
    place();
  }

  /**
   * 受信したまま閉じた。エンジンは捨てず、入口から出直させる (待機の状態へ戻す。`Bml.reset`)。
   * Hybridcast のアプリは閉じ、リモコンは引っ込める
   */
  function closed(): void {
    if (engine === null) return;
    generation++;
    running = null;
    appVideo = "full";
    press = null;
    keyOut = null;
    pressD = null;
    dueD = false;
    taps = 0;
    stopKnocking();
    stopWaiting();
    settled = false;
    engine.releaseKeys();
    engine.reset();
    place();
  }

  function close(): void {
    generation++;
    running = null;
    appVideo = "full";
    program = null;
    listen(null);
    press = null;
    keyOut = null;
    pressD = null;
    loading = false;
    failed = false;
    handed = 0;
    showing = false;
    receiving = false;
    settled = false;
    stopKnocking();
    stopWaiting();
    dueD = false;
    taps = 0;
    plane = null;
    watcher?.disconnect();
    watcher = null;
    // 映像の入れ物を枠いっぱいに戻す
    place();
    engine?.destroy();
    engine = null;
    // 文書が替えた主音声は、文書と一緒に戻す
    if (audioChosen) {
      audioChosen = false;
      mainAudio?.(null);
    }
    videoRect = null;
    if (roundFont !== null) document.fonts.delete(roundFont);
    roundFont = null;
    // シャドウ DOM ごと捨てる (`makeMount` の説明)
    mount?.remove();
    mount = null;
  }

  /** 映像の場所を渡す先があるか (入れ物か `onvideo`)。無ければ作らない */
  const placed = $derived(media !== null || onvideo !== null);

  $effect(() => {
    const want =
      (on || receive) && placed && host !== null ? (channel ?? "") : null;
    if (want === shown) return;
    close();
    shown = want;
    if (want !== null) void open();
  });

  // 受信したまま開いた・閉じた。エンジンが無ければ (読み込み中・受信していない) 作るとき・破棄するときに済む
  $effect(() => {
    const now = on;
    untrack(() => {
      if (now) opened();
      else closed();
    });
  });

  /**
   * リモコンの代わり。**十字・決定・戻る・数字・色・d** をそのまま渡す
   * (エンジンの `aribKey`)。キーの d は文書の DataButtonPressed になる。データ放送の表示と非表示の切り替えは
   * 画面の d ボタンの側 (`pressD`)
   */
  function key(event: KeyboardEvent, down: boolean): void {
    // 開くまではキーを渡さない (プレイヤーの操作のキーを奪わない。`receive`)
    // 文字入力のダイアログを開いている間も渡さない (決定のボタンの Enter が文書にも届く)
    if (engine === null || toAribKey === null || !on || typing !== null) return;
    // 入力欄で打っている字は文書へ渡さない
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable ||
        /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
    ) {
      return;
    }
    // 離すほうは修飾キーを見ない (押しっぱなしの扱いが残らないように)
    if (down && (event.altKey || event.ctrlKey || event.metaKey)) return;
    const code = toAribKey(event.key);
    if (code === -1) return;
    event.preventDefault();
    // Hybridcast のアプリを開いている間はアプリへ (iframe に入力が向いていれば、こちらには来ない)
    send(code, down);
  }

  /** キーを押した・離した (AribKeyCode)。Hybridcast のアプリを開いている間はアプリへ。開くまでは渡さない (`key`) */
  function send(code: number, down: boolean): void {
    if (engine === null || !on) return;
    if (running !== null) appPress?.(code, down);
    else engine.key(code, down);
  }

  onDestroy(close);
</script>

<svelte:window
  onkeydown={(event) => {
    if (windowKeys) key(event, true);
  }}
  onkeyup={(event) => {
    if (windowKeys) key(event, false);
  }}
  onblur={() => engine?.releaseKeys()}
/>

<!--
  映像と同じ枠に重ねる。操作バーより下に敷く (`--dp-z-stage-data`。`ControlBar` のボタンは `--dp-z-stage-controls`)。上に重ねると
  d ボタンごと隠れて、出したら消せなくなる
-->
<div
  bind:this={host}
  class="data"
  hidden={!on && !receive}
  data-testid="live-data"
  data-open={on}
  data-state={engine !== null
    ? "ready"
    : loading
      ? "loading"
      : failed
        ? "failed"
        : "off"}
  data-showing={visible}
  data-receiving={receiving}
  data-for={shown ?? ""}
  data-handed={handed}
>
  {#if running !== null}
    {#key running.url}
      <HybridcastFrame
        app={running}
        hc={hcState}
        broadcast={broadcastFor}
        onwrite={written}
        onclose={closeApp}
        ontune={(service) => tune?.(service) ?? false}
        oncaptions={(on) => setCaptions?.(on)}
        onvideo={(where) => {
          appVideo = where;
          place();
        }}
        bind:press={appPress}
        bind:events={appEvents}
        bind:note={appNote}
        hole={appHole}
      />
    {/key}
  {/if}
</div>

<TextInputDialog
  request={typing?.request ?? null}
  ondone={(value) => typing?.done(value)}
/>

<style>
  .data {
    pointer-events: none;
    position: absolute;
    inset: 0;
    z-index: var(--dp-z-stage-data);
    overflow: hidden;
  }
</style>

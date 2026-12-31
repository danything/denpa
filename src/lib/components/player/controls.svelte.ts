/**
 * 操作バーを出しておくか消すかの決め方 (3 画面で同じ。映像は触らない。window では押した時刻だけを受け取る)。触っていない間は引っ込める。
 * 止めていても引っ込める。一時停止はたいてい映像の中の文字を見るためで、押さないと消せないほうが邪魔だった。
 * 残すのはキーボードで触っている間 (映像を押して出し直す手が無い) と、メニューを開いている間・シークバーをつまんでいる間 (`stageMenu`)、
 * 映像の上に実況に書き込む 1 行を開いている間だけ (`writing`。一覧の下の 1 行は映像の外なので残さない)。
 * 出すのは人が触ったときだけで、画質の段やコーデックを自動で切り替えても出さない (`stir`)
 */

import { getContext, untrack } from "svelte";

/**
 * 触らなくなってから消えるまで (ms)。指もマウスも同じ長さ (指だけ押すまで留めると、消すのに毎回
 * 映像を押すことになる)
 */
const LINGER = 2500;

/** 消す時刻を跨ぐためだけの目覚まし。出ている間しか回さない */
const TICK = 250;

/**
 * 押してから `stir` が呼ばれるまでの猶予 (ms)。押したことで始まる処理はここまでに `stir` を呼ぶ。`<video>` の `play` は
 * `play()` を呼んだ直後に来て (再生が始まるのを待たない)、canvas のプレイヤーは押した処理の中で呼ぶ。過ぎてから呼ばれた `stir` は何もしない
 */
const PRESSED = 1000;

/** 舞台 (`PlayerStage`) が context に置き、その中のメニュー (`stageMenu`) が読むキー */
export const PLAYER_CONTROLS = Symbol("player-controls");

/** 舞台の枠そのもの。**メニューを枠の中に収める**のに使う (`stageMenu`) */
export const PLAYER_STAGE = Symbol("player-stage");

/**
 * 枠の外で実況のコメントを流す所 (`PlayerStage` の `.outside`)。アンビエントの光を枠の外に出している間だけあり、
 * 無ければ null。枠の下・光と右の列の上に重なる。横はウィンドウの端から端まで、縦は置き場 (`.room`) の中 (見出しには掛からない)
 */
export const STAGE_OUTSIDE = Symbol("stage-outside");

export interface PlayerControls {
  /** いま出ているか */
  readonly shown: boolean;
  /** 押されたり動かされたりしたとき。出して、消す時刻を延ばす */
  wake: (event: PointerEvent) => void;
  /** 出ていく先で消す。**指のときは消さない** */
  away: (event: PointerEvent) => void;
  /** キーボードで触っている間は残す */
  keyboard: boolean;
  /**
   * メニューが開いている間は残す。**選んでいる最中に消えては選べない**。返す関数で閉じたことを伝える。
   * 開いているメニューを数で持つ。真偽 1 つだと、音量のつまみが遅れて閉じたとき、あとから開いた ⚙ のぶんまで下ろしてしまう
   */
  holdOpen: () => () => void;
  /** 実況に書き込む 1 行を開いている間は残す (打っている最中に消えない) */
  writing: boolean;
  /**
   * その場で出し直す (ボタンを押した直後など)。**人がポインタかキーを押した直後 (`PRESSED`) だけ出す。**
   * 画質の段を自動で切り替えて `<video>` を入れ替えると `play` が来て、ここが呼ばれる。そのたびに操作バーが出て、映像に被さっていた
   */
  stir: () => void;
  /** その場で消す (指で 1 回押して引っ込めるとき) */
  hide: () => void;
  /**
   * 指で映像を押した。**押す前に出ていたかで決める** (`wake` の項)。
   * マウスのときは何もしない
   */
  toggle: () => void;
}

export function playerControls(): PlayerControls {
  let touched = $state(Date.now());
  let now = $state(Date.now());
  /** 直前に触ったのが指 (かペン) か。**マウスの繋がっていない端末もある** */
  let byTouch = $state(false);
  /** 押される直前に出ていたか。`toggle` が読む */
  let wasShown = false;
  let keyboard = $state(false);
  let holds = $state(0);
  let writing = $state(false);
  /** 前にいた場所。**動いていない `pointermove` を捨てる**のに使う (`wake`) */
  let lastX = Number.NaN;
  let lastY = Number.NaN;
  /** 最後にポインタかキーを押した時刻と、ポインタを離した時刻の新しいほう (長くつまんで離したシークバーも押した直後とみる)。舞台の外で押したものも数える (キーの操作は window で受ける) */
  let pressed = Number.NEGATIVE_INFINITY;

  // 見るのは「触ったか」だけ (キーボード・開いているメニュー・書き込む 1 行を除く。再生の状態は混ぜない)
  const shown = $derived(
    keyboard || holds > 0 || writing || now - touched < LINGER,
  );

  $effect(() => {
    if (!shown) return;
    const timer = setInterval(() => (now = Date.now()), TICK);
    return () => clearInterval(timer);
  });

  $effect(() => {
    const press = () => (pressed = Date.now());
    // 取り込みの段で受ける。押した先の処理が伝わるのを止めても数える
    window.addEventListener("pointerdown", press, true);
    window.addEventListener("pointerup", press, true);
    window.addEventListener("keydown", press, true);
    return () => {
      window.removeEventListener("pointerdown", press, true);
      window.removeEventListener("pointerup", press, true);
      window.removeEventListener("keydown", press, true);
    };
  });

  function show(): void {
    touched = Date.now();
    now = touched;
  }

  function stir(): void {
    if (Date.now() - pressed < PRESSED) show();
  }

  function hide(): void {
    touched = 0;
    now = Date.now();
  }

  return {
    get shown(): boolean {
      return shown;
    },
    get keyboard(): boolean {
      return keyboard;
    },
    set keyboard(value: boolean) {
      keyboard = value;
    },
    // 呼ぶのは effect の中 (`stageMenu`)。数えた値にその effect を結び付けない (`untrack`)
    holdOpen(): () => void {
      untrack(() => holds++);
      return () => holds--;
    },
    get writing(): boolean {
      return writing;
    },
    set writing(value: boolean) {
      writing = value;
    },
    /**
     * 指は押したときだけ出す (滑らせただけでは何もしない)。マウスは本当に動いたときだけ出す。止まったカーソルの
     * 下で中身が動いただけでも `pointermove` が来るので、全画面のまま操作バーが消えなくなる
     */
    wake(event: PointerEvent): void {
      if (event.pointerType !== "mouse") {
        if (event.type !== "pointerdown") return;
        byTouch = true;
        // 出し直す前に読む。`toggle` は「押す前に出ていたか」で決める
        wasShown = shown;
        show();
        return;
      }
      if (event.clientX === lastX && event.clientY === lastY) return;
      lastX = event.clientX;
      lastY = event.clientY;
      byTouch = false;
      show();
    },
    // 指を離すと `pointerleave` が必ず飛ぶので、消すのはマウスが外へ出たときだけ
    away(event: PointerEvent): void {
      if (event.pointerType === "mouse") touched = 0;
    },
    stir,
    hide,
    // いまの状態で決めると `wake` が出したものを見て消し、指では出せない
    toggle(): void {
      if (byTouch && wasShown) hide();
    },
  };
}

/**
 * 舞台の中のメニュー (`SpeedMenu`・`SettingsMenu`・`SoundButton` の音量のつまみ) と `SeekBar` (つまんでいる間) の決まり。**部品の初めに呼ぶ** (context と `$effect` を使う)。
 *
 * - **開いている間は操作バーを残す。** 操作バーは触らなくなって 2.5 秒で引っ込むが、メニューは
 *   操作バーの中にあるので、選んでいる最中に**メニューごと消える**。舞台の外では何もしない
 * - **メニューは舞台の枠の中に収める。** 枠の外へ出ると、上はページの見出しにかぶる。
 *   スマホの縦で全画面をやめると枠は 224px しか無く、速さのメニューが上へはみ出す。
 *   返す枠を `Menu` の `boundary` に渡すと、入りきらなければメニューの中をスクロールする。
 *   舞台の外 (と、枠がまだ無いうち) は画面に収める
 */
export function stageMenu(
  isOpen: () => boolean,
): (() => HTMLElement | null) | undefined {
  const controls = getContext<(() => PlayerControls) | undefined>(
    PLAYER_CONTROLS,
  );
  $effect(() => {
    if (controls === undefined || !isOpen()) return;
    return controls().holdOpen();
  });
  return getContext<(() => HTMLElement | null) | undefined>(PLAYER_STAGE);
}

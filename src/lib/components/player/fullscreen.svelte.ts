import {
  afterNavigate,
  type BeforeNavigate,
  beforeNavigate,
  goto,
} from "$app/navigation";
import { page } from "$app/state";
import { untrack } from "svelte";
import { MediaQuery } from "svelte/reactivity";

import { TABLETOP } from "#lib/phone-form.js";

import {
  behindStage,
  exitNative,
  fullscreenMode,
  landscapeLock,
  nativeFullscreenElement,
  requestNative,
} from "./fullscreen";

/**
 * 舞台 (`PlayerStage`) の全画面。**3 画面 (ライブ・追っかけ・観る画面) で同じもの** (#471)。
 *
 * 全画面への切り替え方は端末の API で決める (`fullscreen.ts`)。本物の全画面 (標準・webkit) が無い
 * iPhone の Safari では**枠を画面いっぱいに広げて代わりにする** (以下「広げる」)。
 * 押すボタン・ボタンのアイコン・`f` キーはどれでも同じ。
 *
 * **本物の全画面はページごと (`document.documentElement`) にかけ、枠はその中で画面いっぱいに広げる** (`filled`。広げ方は iPhone と同じ)。
 * 枠にかけると、追っかけから観る画面へ移ったときに枠ごと消えて全画面が終わり、押さずには入り直せない。
 * 別の画面へ移るときは終える (`beforeNavigate`)。続けるのは `keep` が真の移動だけ
 *
 * 本物の全画面ではタッチ端末の向きを横に固定し、終了時に解除する (対応ブラウザのみ)。
 * テーブルトップのページごとの全画面では、折り目に合わせた並べ方を保つため固定しない。
 *
 * ## 広げる (iPhone)
 *
 * - 枠を `position: fixed` で画面いっぱいに (`PlayerStage` の `data-pseudo`)。
 *   重ねもの (字幕・データ放送・操作バー) は枠の大きさから測るので、そのまま付いてくる
 * - 後ろのページは**スクロールしないようにし、周りを黒に** (`html[data-stage-fullscreen]`、`app.css`)。
 *   横持ちの切り欠きの帯は Safari がページの地の色で塗るので、それも黒になる
 * - 裏に隠れたものへは Tab でも移らない (`inert`。本物の全画面で広げている間も同じ)
 * - 出口は**同じボタン・Esc・戻る**。本物の全画面なら OS が持っている「戻る」を、
 *   こちらでは**履歴を 1 段積んで** (`page.state.fullscreen`) 作る。戻るで広げたのを
 *   元に戻し、もう一度戻るで前の画面へ。ボタン・Esc で出たときは積んだ段を戻して消す
 * - 別の画面へ移るときは元に戻す (`beforeNavigate`)。録画から次の録画へ行くときは
 *   部品が作り直されないので、元に戻さないと広げたまま残る
 * - 向きは固定しない。iPhone の Safari は `screen.orientation.lock` を持たない。
 *   横に持てば横いっぱいになる
 *
 * ## テーブルトップ
 *
 * 折り畳み端末を半分に折って机に置いたとき (`#lib/phone-form.ts` の `TABLETOP`) は、**枠を広げずに**全画面にする。
 * 枠を広げると映像が折り目をまたいで画面いっぱいになり、上の段に映像・下の段に右の列の並べ方が崩れるので、枠は広げない。
 * 並べ方はそのままで、ブラウザのタブと URL の欄のぶん上の段が高くなり、映像が大きくなる
 */
export interface StageFullscreen {
  /** 全画面か (本物でも広げたのでも) */
  readonly active: boolean;
  /** 広げているか (iPhone) */
  readonly pseudo: boolean;
  /** 本物の全画面で、枠を画面いっぱいに広げているか */
  readonly filled: boolean;
  /** 全画面で、枠を広げていないか (テーブルトップ)。枠の周りもそのまま見えている */
  readonly whole: boolean;
  enter: () => void;
  exit: () => void;
  toggle: () => void;
  /** 広げるときに積んだ履歴の段を、広げたまま外す。`keep` の移動で段が残らないよう、移る前に呼ぶ */
  unstack: () => Promise<void>;
}

interface StageFullscreenOptions {
  /** 前の画面から、広げたまま移ってきたか */
  wide?: boolean;
  /** 全画面を続ける移動か。省けば、別の画面へ移るときはいつも終える */
  keep?: (navigation: BeforeNavigate) => boolean;
}

/** 段が外れるのを待つ上限 (ms)。外れなくても移る */
const UNSTACK_GIVE_UP = 1_000;

export function stageFullscreen(
  target: () => HTMLElement | null,
  options: StageFullscreenOptions = {},
): StageFullscreen {
  let native = $state(false);
  let pseudo = $state(options.wide ?? false);
  const tabletop = new MediaQuery(TABLETOP);
  const whole = $derived(native && tabletop.current);
  const filled = $derived(native && !tabletop.current);

  $effect(() => {
    const orient = landscapeLock(screen.orientation);
    const update = () => {
      native = nativeFullscreenElement(document) !== null;
      orient(
        native &&
          matchMedia("(pointer: coarse)").matches &&
          !matchMedia(TABLETOP).matches,
      );
    };
    update();
    document.addEventListener("fullscreenchange", update);
    document.addEventListener("webkitfullscreenchange", update);
    return () => {
      document.removeEventListener("fullscreenchange", update);
      document.removeEventListener("webkitfullscreenchange", update);
      orient(false);
    };
  });

  // 枠を画面いっぱいに広げている間は、後ろを止めて黒く
  $effect(() => {
    if (!pseudo && !filled) return;
    const root = document.documentElement;
    root.setAttribute("data-stage-fullscreen", "");
    return () => root.removeAttribute("data-stage-fullscreen");
  });

  /*
   * 広げた枠の裏へは、Tab でも読み上げでも移らせない (`behindStage`)。操作の通知 (`Toasts`) のように、
   * 広げている間に裏へ足されるものも同じ
   */
  $effect(() => {
    const stage = target();
    if ((!pseudo && !filled) || stage === null) return;
    const held = new Set<HTMLElement>();
    const hold = () => {
      for (const element of behindStage(stage)) {
        if (element.inert) continue;
        element.inert = true;
        held.add(element);
      }
    };
    hold();
    const added = new MutationObserver(hold);
    for (let at = stage.parentElement; at !== null; at = at.parentElement)
      added.observe(at, { childList: true });
    return () => {
      added.disconnect();
      for (const element of held) element.inert = false;
    };
  });

  /*
   * iPhone で広げている間は、Esc で出る (本物の全画面はブラウザが出す)。**枠の中のメニューが開いていれば
   * そちらに譲る**。メニュー (`Menu.svelte`) は document で Esc を受けて `preventDefault` するので、
   * window まで上がってきたときには印が付いている
   */
  $effect(() => {
    if (!pseudo) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      exit();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  /*
   * **戻るで元に戻す。** 積んだ段 (`fullscreen: true`) から戻ったら広げたのをやめる。
   * 見るのは「立っていた印が消えた」ときだけ。積む前 (`goto` が済むまで) は
   * 印がまだ無いので、それを「戻った」と取り違えない。
   *
   * **こちらが戻した段** (ボタン・Esc で出た) は、もう出ているので何もしない。
   * 戻り切る前に入り直されていれば、そこで改めて積む
   */
  let stacked = false;
  $effect(() => {
    const on = page.state.fullscreen === true;
    if (stacked && !on) {
      if (unstacked !== null) unstacked();
      else if (!popping) pseudo = false;
      else {
        popping = false;
        if (untrack(() => pseudo)) push();
      }
    }
    stacked = on;
  });

  /** 段を積んでいる最中か。済む前に出て入り直したとき、二重に積まない */
  let pushing = false;
  /** 積んだ段をこちらから戻している最中か */
  let popping = false;
  /** 広げたまま段を外している最中なら、外れたときに呼ぶ関数 (`unstack`) */
  let unstacked: (() => void) | null = null;

  function pop(): void {
    popping = true;
    history.back();
  }

  /*
   * 積めなくても広げたまま (開いた直後でルーターがまだ動いていないなど)。ボタン・Esc で出られる。
   * **積み終わる前に出られたら、積んだ段をそこで戻す**。出た時点では段がまだ無く
   * `exit` は戻さないので、放っておくと何も広げていない段が 1 つ残る
   */
  function push(): void {
    pushing = true;
    goto(location.href, {
      state: { ...page.state, fullscreen: true },
      shallow: true,
    }).then(
      () => {
        pushing = false;
        if (!pseudo && page.state.fullscreen === true) pop();
      },
      () => {
        pushing = false;
      },
    );
  }

  function unstack(): Promise<void> {
    if (!pseudo || page.state.fullscreen !== true || pushing || popping)
      return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        unstacked = null;
        resolve();
      };
      const timer = setTimeout(done, UNSTACK_GIVE_UP);
      unstacked = done;
      history.back();
    });
  }

  beforeNavigate((navigation) => {
    if (navigation.to?.url.pathname === navigation.from?.url.pathname) return;
    if (options.keep?.(navigation) === true) return;
    pseudo = false;
    if (native) void exitNative(document);
  });

  // 広げたまま移ってきた。戻るで広げたのをやめられるよう、この画面でも段を積む
  let arrived = false;
  afterNavigate(() => {
    if (arrived) return;
    arrived = true;
    if (options.wide === true && pseudo && page.state.fullscreen !== true)
      push();
  });

  function enter(): void {
    if (native || target() === null) return;
    const element = document.documentElement;
    const mode = fullscreenMode(element, document);
    if (mode !== "pseudo") {
      void requestNative(element, mode);
      return;
    }
    if (pseudo) return;
    pseudo = true;
    // 積んでいる・戻している最中なら、済んだところで合わせる (上の effect と push)
    if (pushing || popping) return;
    // 印が残っている段 (よそから戻ってきた) なら積み増さない。戻ればそのまま下の段へ移る
    if (page.state.fullscreen === true) return;
    push();
  }

  function exit(): void {
    if (native) {
      void exitNative(document);
      return;
    }
    if (!pseudo) return;
    pseudo = false;
    if (page.state.fullscreen === true && !pushing && !popping) pop();
  }

  return {
    get active() {
      return native || pseudo;
    },
    get pseudo() {
      return pseudo;
    },
    get filled() {
      return filled;
    },
    get whole() {
      return whole;
    },
    enter,
    exit,
    toggle: () => (native || pseudo ? exit() : enter()),
    unstack,
  };
}

import { MediaQuery } from "svelte/reactivity";

import { PHONE_LANDSCAPE } from "#lib/components/player/PlayerLayout.svelte";
import { read, write } from "#lib/keep.js";

/**
 * 実況を流すか (⚙ の「実況」)。**端末ごとに覚える** (`keep.ts`)。既定はオフ。
 * ライブ・追っかけ・観る画面で同じキー (先頭の `player-` は、画面をまたいで効くもの)。
 * 出すのは世帯の設定 (連携の「実況」) がオンのときだけで、そちらは画面が load で受け取る
 */
const JIKKYO_KEY = "player-jikkyo";

interface JikkyoSwitch {
  readonly on: boolean;
  toggle: () => void;
}

export function jikkyoSwitch(): JikkyoSwitch {
  /** 開いた端末で決まる。サーバで組むときは無いので、開いてから読む */
  let on = $state(false);
  $effect(() => {
    on = read(JIKKYO_KEY) === "1";
  });
  return {
    get on() {
      return on;
    },
    toggle() {
      on = !on;
      write(JIKKYO_KEY, on ? "1" : "0");
    },
  };
}

/**
 * **右の列に「コメントの一覧」(`JikkyoList`) を出しているか** (3 画面で同じ)。実況を流している間はいつも出し、一覧だけの設定は無い。
 * 右の列の無い形 (横にしたスマホ・全画面) では出さない。`ready` は実況を流していて、実況のチャンネルがあるか
 */
export function jikkyoList(
  ready: () => boolean,
  fullscreen: () => boolean,
): { readonly shown: boolean } {
  const phoneLandscape = new MediaQuery(PHONE_LANDSCAPE);
  const shown = $derived(ready() && !phoneLandscape.current && !fullscreen());
  return {
    get shown() {
      return shown;
    },
  };
}

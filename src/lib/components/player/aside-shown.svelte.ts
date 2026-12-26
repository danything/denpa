import { MediaQuery } from "svelte/reactivity";

import type { StageFullscreen } from "./fullscreen.svelte.js";
import { PHONE_LANDSCAPE } from "./PlayerLayout.svelte";

/**
 * **映像と一緒に右の列が見えているか** (3 画面で同じ)。横にしたスマホと、枠を画面いっぱいに広げた全画面では見えない。
 * テーブルトップの全画面 (`whole`) は枠を広げないので、下の段に見えている。
 * 見えない形では、コメントの一覧を出さず、データ放送のリモコンを映像の上に重ねる (`StageRemote`)
 */
export function asideShown(fullscreen: StageFullscreen): {
  readonly current: boolean;
} {
  const phoneLandscape = new MediaQuery(PHONE_LANDSCAPE);
  const shown = $derived(
    !phoneLandscape.current && (!fullscreen.active || fullscreen.whole),
  );
  return {
    get current() {
      return shown;
    },
  };
}

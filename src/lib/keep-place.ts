import { afterNavigate, beforeNavigate, snapshot } from "$app/navigation";

import { cameBack, type Left, plainPress } from "./came-back";

/**
 * **番組表と録画の一覧に戻ってきたら、離れる前に見ていた所を映す。** 開き直したときは、画面ごとの開いたときの位置
 * (番組表は「いま」、録画の一覧は観終えていない録画か「いま」の行) のまま。
 *
 * 戻ってきたとみなすのは次の 2 つ。
 *
 * - 履歴で戻った・進んだとき (ブラウザや Android の戻る) と、その画面を読み込み直したとき。SvelteKit の `snapshot` が
 *   履歴の段ごとに覚える (sessionStorage)
 * - 戻るためのリンク (観る画面と追っかけの「一覧へ戻る」。`markReturn`) で、離れた先からそのまま戻ってきたとき (`#lib/came-back.ts`)
 *
 * `restore` は画面を描き終えて、SvelteKit がウィンドウのスクロールを戻したあと (`afterNavigate` の後) に呼ばれる。
 * 開いたときの位置合わせより後に来ることもあるので、画面の側は `restore` が来たら開いたときの位置合わせをやめる。
 * 同じ画面の中で URL だけ変わる移動 (番組表の日や種別) は離れたことにしない。
 * コンポーネントの初期化の中で呼ぶ (`snapshot`・`beforeNavigate`・`afterNavigate` と同じ)
 */
export function keepPlace<T>(
  id: string,
  options: { capture: () => T | null; restore: (value: T) => void },
): void {
  const restore = (value: T | null): void => {
    if (value !== null) options.restore(value);
  };
  snapshot({ id, capture: options.capture, restore });
  beforeNavigate(({ from, to, willUnload }) => {
    if (from === null || to === null || willUnload) return;
    if (from.url.pathname === to.url.pathname) return;
    left.set(id, {
      from: from.url.pathname,
      to: to.url.pathname,
      value: options.capture(),
    });
  });
  afterNavigate(({ from, to, type }) => {
    // 印は着いたらどの移動でも消す (戻る・読み直しで着いたときに残すと、次のリンクを戻ってきたと取り違える)
    const viaReturn = to !== null && returnTo === to.url.pathname;
    returnTo = null;
    if (to === null || (type !== "link" && type !== "goto")) return;
    const kept = left.get(id);
    if (!cameBack(kept, from?.url.pathname ?? null, to.url.pathname, viaReturn))
      return;
    left.delete(id);
    restore(kept?.value as T | null);
  });
}

/** 画面ごとに、最後に離れたときに覚えたもの (`keepPlace` の `id` ごと)。読み込み直すと消える */
const left = new Map<string, Left<unknown>>();

/** 押された戻るためのリンクの行き先 (パス)。着いたら消す */
let returnTo: string | null = null;

/**
 * **戻るためのリンクに付ける** (`onclick`)。押すと、行き先の画面が離れる前に見ていた所を映す (`keepPlace`)。
 * 別のタブで開く押し方 (修飾キー・中ボタン) では印を付けない
 */
export function markReturn(event: MouseEvent): void {
  const link = event.currentTarget;
  if (!(link instanceof HTMLAnchorElement) || !plainPress(event)) return;
  returnTo = link.pathname;
}

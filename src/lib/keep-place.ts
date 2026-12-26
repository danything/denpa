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
    if (value !== null && (moved || reloaded())) options.restore(value);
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
    if (type !== "enter") moved = true;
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

/**
 * 移った先の画面が、押されずに別の画面へ替わった (追っかけからエンコード済みの観る画面へ)。
 * 替わった先の「一覧へ戻る」でも、離れる前に見ていた所へ戻れるようにする
 */
export function placeMoved(from: string, to: string): void {
  for (const [id, kept] of left)
    if (kept.to === from) left.set(id, { ...kept, to });
}

/**
 * 読み込んでから SvelteKit の中で画面を移ったか。まだなら、`snapshot` が戻そうとしているのは読み込んだときの履歴の段。
 * **同じ URL を開き直した読み込みは、ブラウザが履歴の段を置き換えるだけなので、同じ段の `snapshot` が残っている。**
 * それを戻ってきたことにしないよう、読み込みの種類 (`reloaded`) で見分ける
 */
let moved = false;

/** 読み込み直した・履歴で戻った読み込みか。アドレスやリンクで開いた読み込みは開き直し */
function reloaded(): boolean {
  const entry = performance.getEntriesByType("navigation")[0];
  return (
    entry instanceof PerformanceNavigationTiming &&
    (entry.type === "reload" || entry.type === "back_forward")
  );
}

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

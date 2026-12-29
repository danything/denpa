import type { NavigationType } from "$app/navigation";

import { RETURN_PATH } from "./niconico";

/**
 * **サーバが新しいバージョンになったあと、画面を新しいバージョンに替える時を決める** (`Shell.svelte`)。
 *
 * ホーム画面から開いたアプリ (PWA) は閉じても捨てられず、開き直すと前の JS のまま続きから動く。
 * 中のデータは戻ったときに読み直す (`reload.svelte.ts`) が、画面そのものはリロードするまで前のバージョンだった。
 * 新しいバージョンが出たかは SvelteKit が調べる (`$app/state` の `updated`。画面に戻ったとき・フォーカスが戻ったとき・
 * データの応答の `x-sveltekit-version`・1 時間ごと)。替えるのは次の 2 つの時だけにする。
 *
 * - 画面に戻ってきたとき (下の `keepsOnReturn` と `Shell.svelte` の `replaceable`)
 * - 別の画面へ移るとき (下の `loadsFully`)。移る先は読み込み直しても失うものが無い
 */

/** 移る先の画面の動き (`beforeNavigate` に来るもののうち、ここで見るもの) */
export interface Move {
  type: NavigationType;
  willUnload: boolean;
  from: { url: URL; route: { id: string | null } } | null;
  to: { url: URL } | null;
}

/**
 * **戻ってきても読み込み直さない画面か** (経路 `route.id` で見る)。映像の画面は `Shell.svelte` が別に見る。
 *
 * - `/offline` は再生が始めからになる
 * - テレビのペアリング (`/device`) は、送ったあとの画面が POST の応答なので、読み込み直すと送り直すかを聞かれる
 * - ニコニコとの連携の戻り先は結果を URL から消してあるので、読み込み直すと「連携の結果がありません」になる
 */
export function keepsOnReturn(route: string | null): boolean {
  return route === "/offline" || route === "/device" || route === RETURN_PATH;
}

/**
 * **新しいバージョンがあるとき、この移動をページの読み込みに替えるか。**
 *
 * 替えるのは、リンクと `goto` で別の画面 (パス) へ移るときだけ。
 *
 * - 同じパスで `?` だけ変わる移動 (絞り込み・検索の言葉を URL に書くもの) は替えない。入力の途中で読み込み直すと、打っている欄から焦点が外れる
 * - 戻る・進む (`popstate`) は替えない。読み込みに替えると履歴に 1 つ余分に積まれる
 * - ページを離れる移動 (`willUnload`。外のサイト・ブラウザの再読み込み) は、もともと読み込み直す
 * - ニコニコとの連携の戻り先から移るときは替えない。戻り先を履歴から消して移る (`replaceState`) が、読み込みに替えると履歴に残る
 * - 観る画面から消した録画の返事を待っている間 (`deleting`。`background-delete.svelte.ts`) は替えない。読み込み直すと、
 *   断られた理由を出せず、端末に保存したコピーも残る。次の移動で替わる
 */
export function loadsFully(move: Move, deleting = false): boolean {
  if (deleting || move.willUnload || move.to === null) return false;
  if (move.type !== "link" && move.type !== "goto") return false;
  if (move.from?.route.id === RETURN_PATH) return false;
  return move.to.url.pathname !== move.from?.url.pathname;
}

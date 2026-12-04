/**
 * **番組表と録画の一覧に戻ってきたか** (`keep-place.ts` が使う決まり)。画面の動きは `keep-place.ts` にある。
 *
 * 履歴で戻ったとき (ブラウザや Android の戻る) は SvelteKit の `snapshot` が見分けるので、ここで見るのは
 * **戻るためのリンク** (観る画面と追っかけの「一覧へ戻る」。`CloseLink`) で戻ってきたときだけ。
 * リンクは新しい履歴の段を積むので、`snapshot` には残っていない
 */

/** 一覧の画面を離れたときに覚えたもの */
export interface Left<T> {
  /** 離れた画面のパス */
  from: string;
  /** 移った先のパス */
  to: string;
  /** 離れる前に見ていた所 (画面ごとの形) */
  value: T;
}

/**
 * **戻るためのリンクで、離れた先からそのまま戻ってきたか。**
 *
 * 押したのが戻るためのリンク (`viaReturn`) で、離れたときに移った先 (`left.to`) から、離れた画面 (`left.from`) へ来たときだけ。
 * 間にほかの画面を挟んだとき (観る画面から次の録画へ移ったあとなど) と、タブやほかのリンクで開いたときは開き直しにする
 */
export function cameBack(
  left: Left<unknown> | undefined,
  from: string | null,
  to: string,
  viaReturn: boolean,
): boolean {
  return (
    viaReturn && left !== undefined && left.to === from && left.from === to
  );
}

/** 押し方。修飾キーや中ボタンで押すと、ブラウザは別のタブで開き、この画面は移らない */
export interface Press {
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

/** この画面のままリンクの先へ移る押し方か (左ボタンで、修飾キーなし) */
export function plainPress(press: Press): boolean {
  return (
    press.button === 0 &&
    !press.metaKey &&
    !press.ctrlKey &&
    !press.shiftKey &&
    !press.altKey
  );
}

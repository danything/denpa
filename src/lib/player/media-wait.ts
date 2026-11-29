/**
 * 観る画面の `<video>` が、データを待って止まっているか (「読み込み中」を出すか)。
 *
 * HTML の仕様では、`canplay`・`playing` は readyState が HAVE_CURRENT_DATA 以下から HAVE_FUTURE_DATA 以上へ
 * 上がったときにだけ来る。シークの途中で readyState を下げるかはブラウザが決める。Chrome は下げるので
 * 着いたあとに `canplay`・`playing` が来る。iPhone・iPad の Safari では、シークのあと「読み込み中」が
 * 出たまま残った (#3306)。飛んだ先を持っていると readyState を下げず、どちらも来ないと見ている (実機では
 * 確かめていない)。そこで、着いた (`seeked`) ときと `timeupdate` のときにも readyState を読み、
 * 先のデータがあれば引っ込める
 */

/** `<video>` のうち、待っているかを決めるのに読むもの */
export interface MediaWaitState {
  readonly readyState: number;
  readonly seeking: boolean;
  readonly paused: boolean;
}

/** `HTMLMediaElement.HAVE_FUTURE_DATA`。単体テストには `HTMLMediaElement` が無いので数で持つ */
const HAVE_FUTURE_DATA = 3;

/** 飛んでいる途中ではなく、いまの位置より先のデータもある。仕様ではこの間は `waiting` にならない */
function hasFutureData(media: MediaWaitState): boolean {
  return !media.seeking && media.readyState >= HAVE_FUTURE_DATA;
}

/** 待っているかを決めるイベント */
export type MediaWaitEvent =
  | "waiting"
  | "stalled"
  | "seeking"
  | "seeked"
  | "timeupdate"
  | "canplay"
  | "playing";

/**
 * `kind` を受けたあと、データを待って止まっているか。`was` は受ける前の値。
 * `stalled` はデータの取得が進んでいないだけで、先のデータがあれば再生は止まらないので、そのときは出さない。
 * 止めている間の `stalled` も出さない。止めたのは詰まりではないので、`pause` で引っ込めるのと同じ扱いにする
 */
export function waitingAfter(
  was: boolean,
  kind: MediaWaitEvent,
  media: MediaWaitState,
): boolean {
  switch (kind) {
    case "waiting":
    case "seeking":
      return true;
    case "stalled":
      return was || (!media.paused && !hasFutureData(media));
    case "seeked":
    case "timeupdate":
      return was && !hasFutureData(media);
    case "canplay":
    case "playing":
      return false;
  }
}

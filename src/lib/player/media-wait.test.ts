import { describe, expect, test } from "bun:test";

import {
  type MediaWaitEvent,
  type MediaWaitState,
  waitingAfter,
} from "./media-wait";

/** イベントを順に受けたあと、待っているか。各イベントは受けたときの readyState・seeking と組で渡す */
function replay(
  steps: Array<[MediaWaitEvent, MediaWaitState]>,
  was = false,
): boolean[] {
  const seen: boolean[] = [];
  let now = was;
  for (const [kind, media] of steps) {
    now = waitingAfter(now, kind, media);
    seen.push(now);
  }
  return seen;
}

const SEEKING = { readyState: 1, seeking: true, paused: false };
const METADATA = { readyState: 1, seeking: false, paused: false };
const CURRENT = { readyState: 2, seeking: false, paused: false };
const ENOUGH = { readyState: 4, seeking: false, paused: false };

describe("観る画面の「読み込み中」", () => {
  test("シークの間も readyState が下がらず canplay・playing が来なくても、着いたら引っ込める (#3306)", () => {
    // seeking → timeupdate → seeked だけが来て、canplay・playing は来ない
    expect(
      replay([
        ["seeking", { readyState: 4, seeking: true, paused: false }],
        ["timeupdate", ENOUGH],
        ["seeked", ENOUGH],
      ]),
    ).toEqual([true, false, false]);
  });

  test("飛んでいる間の timeupdate では引っ込めない", () => {
    expect(
      replay([
        ["seeking", { readyState: 4, seeking: true, paused: false }],
        ["timeupdate", { readyState: 4, seeking: true, paused: false }],
      ]),
    ).toEqual([true, true]);
  });

  test("シークの間に readyState が下がる (Chrome) ときは、canplay まで出したまま", () => {
    expect(
      replay([
        ["seeking", SEEKING],
        ["timeupdate", METADATA],
        ["seeked", CURRENT],
        ["canplay", { readyState: 3, seeking: false, paused: false }],
        ["playing", ENOUGH],
      ]),
    ).toEqual([true, true, true, false, false]);
  });

  test("バッファを使い切った間は、timeupdate が来ても出したまま", () => {
    expect(
      replay([
        ["timeupdate", ENOUGH],
        ["waiting", CURRENT],
        ["timeupdate", CURRENT],
        ["playing", ENOUGH],
      ]),
    ).toEqual([false, true, true, false]);
  });

  test("stalled は、再生中に先のデータが無いときだけ出す", () => {
    expect(replay([["stalled", ENOUGH]])).toEqual([false]);
    expect(replay([["stalled", CURRENT]])).toEqual([true]);
    // 出している間の stalled は引っ込めない
    expect(replay([["stalled", ENOUGH]], true)).toEqual([true]);
    // 止めている間は、先のデータが無くても出さない
    expect(replay([["stalled", { ...CURRENT, paused: true }]])).toEqual([
      false,
    ]);
  });
});

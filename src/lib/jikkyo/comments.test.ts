import { describe, expect, test } from "bun:test";

import { CommentStore, KEEP_SPAN } from "./comments";

/*
 * 実況のコメントの控え。見本は自分で作った偽のコメント
 */

const T = Date.UTC(2026, 9, 28, 12, 0, 0);

describe("CommentStore", () => {
  test("時刻の順に並べ、同じ時刻・同じ本文は 1 つにする", () => {
    const store = new CommentStore();
    store.add([
      { at: T + 2000, text: "b" },
      { at: T, text: "a" },
    ]);
    const added = store.add([
      { at: T, text: "a" },
      { at: T + 1000, text: "c" },
    ]);
    expect(added).toEqual([{ at: T + 1000, text: "c" }]);
    expect(store.between(T - 1, T + 2000).map((c) => c.text)).toEqual([
      "a",
      "c",
      "b",
    ]);
    // 前は含まず、後ろは含む
    expect(store.between(T, T + 1000).map((c) => c.text)).toEqual(["c"]);
  });

  test("埋めた区間をつなぎ、まだ埋めていないところを返す", () => {
    const store = new CommentStore();
    store.add([], [0, 10]);
    store.add([], [20, 30]);
    expect(store.missing(5, 25)).toEqual([[10, 20]]);
    store.add([], [10, 20]);
    expect(store.missing(0, 40)).toEqual([[30, 40]]);
  });

  test("前後あわせて 2 時間を超えたら、いまから遠いほうを捨てる", () => {
    const store = new CommentStore();
    const hour = 60 * 60_000;
    store.add(
      [0, 1, 2, 3].map((h) => ({ at: T + h * hour, text: String(h) })),
      [T, T + 3 * hour],
    );
    store.trim(T + 3 * hour);
    expect(store.between(T - 1, T + 4 * hour).map((c) => c.text)).toEqual([
      "1",
      "2",
      "3",
    ]);
    expect(store.missing(T, T + 3 * hour)).toEqual([
      [T, T + 3 * hour - KEEP_SPAN],
    ]);
    // 捨てたものは、また来れば足せる
    expect(store.add([{ at: T, text: "0" }])).toHaveLength(1);
  });
});

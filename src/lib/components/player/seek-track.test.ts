import { describe, expect, test } from "bun:test";

import { loadedIn, playedIn, trackParts } from "./seek-track";

describe("シークバーの溝の区切り", () => {
  test("CM の端で区切り、CM の部分に印を付ける", () => {
    const spans = [
      { start: 0, end: 10 },
      { start: 50, end: 60 },
    ];
    expect(trackParts(spans, [], 0, 100)).toEqual([
      { from: 0, to: 0.1, cm: true },
      { from: 0.1, to: 0.5, cm: false },
      { from: 0.5, to: 0.6, cm: true },
      { from: 0.6, to: 1, cm: false },
    ]);
  });

  test("末尾の CM は溝の右端まで", () => {
    expect(trackParts([{ start: 90, end: 100 }], [], 0, 100).at(-1)).toEqual({
      from: 0.9,
      to: 1,
      cm: true,
    });
  });

  test("CM でない切れ目でも区切る", () => {
    expect(trackParts([], [25], 0, 100)).toEqual([
      { from: 0, to: 0.25, cm: false },
      { from: 0.25, to: 1, cm: false },
    ]);
  });

  test("幅の無いバーは 1 本、外れた区間・切れ目は捨てる", () => {
    const whole = [{ from: 0, to: 1, cm: false }];
    expect(trackParts([{ start: 0, end: 10 }], [5], 0, 0)).toEqual(whole);
    expect(trackParts([{ start: 200, end: 210 }], [0, 100], 0, 100)).toEqual(
      whole,
    );
  });

  test("始まりのずれたバー (ライブの戻れる範囲) でも比で置く", () => {
    expect(trackParts([{ start: 150, end: 175 }], [], 100, 200)).toEqual([
      { from: 0, to: 0.5, cm: false },
      { from: 0.5, to: 0.75, cm: true },
      { from: 0.75, to: 1, cm: false },
    ]);
  });
});

describe("部分の中で観たぶん", () => {
  const part = { from: 0.2, to: 0.6, cm: true };

  test("手前は 0、過ぎたら 1、中は割合", () => {
    expect(playedIn(part, 0.1)).toBe(0);
    expect(playedIn(part, 0.2)).toBe(0);
    expect(playedIn(part, 0.4)).toBe(0.5);
    expect(playedIn(part, 0.6)).toBe(1);
    expect(playedIn(part, Number.NaN)).toBe(0);
  });
});

describe("シークバーの読み込んだぶん", () => {
  // 0〜10 が CM、25 に切れ目 (CM でない)
  const parts = trackParts([{ start: 0, end: 10 }], [25], 0, 100);

  test("観ている位置から読み込んだ先まで、部分ごとに塗る", () => {
    // 位置 5 (CM の中) から 40 まで。CM の残り半分、10〜25 の全部、25〜40
    expect(parts.map((part) => loadedIn(part, 0.05, 0.4))).toEqual([
      { from: 0.5, width: 0.5 },
      { from: 0, width: 1 },
      { from: 0, width: 0.2 },
    ]);
  });

  test("読み込んだ先が分からなければ塗らない", () => {
    expect(parts.map((part) => loadedIn(part, 0.05, null))).toEqual([
      null,
      null,
      null,
    ]);
  });

  test("観ている位置より手前までしか無ければ塗らない", () => {
    expect(parts.map((part) => loadedIn(part, 0.3, 0.3))).toEqual([
      null,
      null,
      null,
    ]);
    expect(parts.map((part) => loadedIn(part, 0.3, 0.2))).toEqual([
      null,
      null,
      null,
    ]);
  });

  test("バーの外へはみ出たぶんは右端で切る", () => {
    expect(loadedIn({ from: 0.25, to: 1, cm: false }, 0.5, 1.4)).toEqual({
      from: 0.3333,
      width: 0.6667,
    });
  });
});

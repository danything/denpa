import { describe, expect, test } from "bun:test";

import { capStep, saverTop, storedDataSaver } from "./data-saver";

describe("データセーバー", () => {
  test("覚えていた値は 1 のときだけオン。既定はオフ", () => {
    expect(storedDataSaver("1")).toBe(true);
    expect(storedDataSaver("0")).toBe(false);
    expect(storedDataSaver(null)).toBe(false);
  });

  test("オンなら段 0〜2 を段 3 にし、段 3 と音声だけはそのまま", () => {
    expect(capStep(0, true)).toBe(3);
    expect(capStep(1, true)).toBe(3);
    expect(capStep(2, true)).toBe(3);
    expect(capStep(3, true)).toBe(3);
    expect(capStep("audio", true)).toBe("audio");
  });

  test("オフなら段を変えない", () => {
    expect(capStep(0, false)).toBe(0);
    expect(capStep(2, false)).toBe(2);
    expect(capStep("audio", false)).toBe("audio");
  });

  test("上限はオンのときだけ渡す", () => {
    expect(saverTop(true)).toEqual({ top: 3 });
    expect(saverTop(false)).toEqual({});
  });
});

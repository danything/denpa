import { describe, expect, test } from "bun:test";

import { programStart } from "./program";

describe("番組の始まり", () => {
  test("日本時間の 4:00 で替わる", () => {
    const four = Date.UTC(2026, 11, 18, 19, 0, 0); // 12 月 19 日 4:00 (日本時間)
    expect(programStart(four)).toBe(four);
    expect(programStart(four - 1)).toBe(four - 24 * 60 * 60_000);
    expect(programStart(four + 23 * 60 * 60_000)).toBe(four);
  });
});

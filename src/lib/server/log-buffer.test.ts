import { describe, expect, test } from "bun:test";

import { stamp } from "../issue-report";
import { LogRing, serverLogs, stamped } from "./log-buffer";

describe("サーバのログの写し", () => {
  test("決まった数を超えたら古い行から消え、古い順に返す", () => {
    const ring = new LogRing(3);
    for (let i = 0; i < 5; i++) ring.push("info", `行 ${i}`, i);
    expect(ring.lines().map((line) => line.text)).toEqual([
      "行 2",
      "行 3",
      "行 4",
    ]);
  });

  test("出す行の先頭に時刻を付け (書式は元の console が読む)、写しには時刻を付けずに残す", () => {
    const out: unknown[][] = [];
    const ring = new LogRing(3);
    const at = new Date(2026, 11, 1, 11, 59, 4).getTime();
    stamped(
      (...args) => out.push(args),
      "warn",
      ring,
      () => at,
    )("警告 %d 件", 3);
    expect(out).toEqual([[`${stamp(at)} 警告 %d 件`, 3]]);
    expect(stamp(at)).toBe("2026-12-01 11:59:04");
    expect(ring.lines()).toEqual([{ at, level: "warn", text: "警告 3 件" }]);
  });

  test("最初の引数が文字列でなくても時刻を付けて出し、文字列にできないものは写さない", () => {
    const out: unknown[][] = [];
    const ring = new LogRing(3);
    const bad = {
      [Symbol.for("nodejs.util.inspect.custom")]: () => {
        throw new Error("x");
      },
    };
    stamped(
      (...args) => out.push(args),
      "info",
      ring,
      () => 0,
    )(bad);
    expect(out).toEqual([[stamp(0), bad]]);
    expect(ring.lines()).toEqual([]);
  });

  test("console の書式のまま写しにも残る (重さと書式)", () => {
    console.warn("警告 %d 件", 3);
    console.error(new Error("壊れました").message);
    const last = serverLogs().slice(-2);
    expect(last.map(({ level, text }) => ({ level, text }))).toEqual([
      { level: "warn", text: "警告 3 件" },
      { level: "error", text: "壊れました" },
    ]);
  });
});

import { expect, test } from "bun:test";

import { holdUse, onFreed, recordsOn, usesNow } from "./device-use";

/**
 * デバイスで動いているものを数える (`device-use.ts`)。返したら空きを待つもの (`encoder.pump`・2 本目からのコーデック) を呼び直す。
 * 中止で終えたジョブも `release` で返すので、数えたものが残らない
 */

const GPU = "/dev/dri/renderD128";

/** 空きを伝える呼び出しは、あとのマイクロタスクで来る */
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("返すと数えたものが減り、空きを待つものを呼ぶ", async () => {
  let called = 0;
  const off = onFreed(() => called++);
  const held = holdUse(GPU, "record", { codec: "av1" });
  expect(recordsOn(GPU)).toBe(1);
  held.release();
  expect(recordsOn(GPU)).toBe(0);
  // 返した呼び出しの中では呼ばない (数えている最中に割り込まない)
  expect(called).toBe(0);
  await tick();
  expect(called).toBe(1);
  off();
});

test("2 回返しても 1 回ぶんだけ減らす", async () => {
  const a = holdUse(GPU, "record");
  const b = holdUse(GPU, "record");
  a.release();
  a.release();
  expect(recordsOn(GPU)).toBe(1);
  b.release();
  expect(usesNow()).toEqual([]);
  await tick();
});

test("場所を移すと、移る前のデバイスが空く", async () => {
  let called = 0;
  const off = onFreed(() => called++);
  const held = holdUse(GPU, "record", { codec: "av1" });
  held.move("CPU", { codec: "av1" });
  expect(recordsOn(GPU)).toBe(0);
  expect(recordsOn("CPU")).toBe(1);
  await tick();
  expect(called).toBe(1);
  held.release();
  await tick();
  off();
});

test("やめたものは呼ばない", async () => {
  let called = 0;
  const off = onFreed(() => called++);
  off();
  holdUse(GPU, "record").release();
  await tick();
  expect(called).toBe(0);
});

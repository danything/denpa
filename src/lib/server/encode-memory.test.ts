import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 落ちたかの印と、実際のジョブのピーク (`encode-memory.ts`)。印の置き場は一時フォルダへ */
const dir = mkdtempSync(join(tmpdir(), "denpa-encode-memory-"));
const { config } = await import("./config");
const before = config.dataDir;
config.dataDir = dir;
afterAll(() => {
  config.dataDir = before;
  rmSync(dir, { recursive: true, force: true });
});

const {
  crashLimit,
  jobsKnown,
  markCleanStop,
  noteBoot,
  noteJobDone,
  noteJobPeak,
  recordEstimate,
  UHD_FACTOR,
} = await import("./encode-memory");

test("正常に止まった印があれば、戻したジョブがあっても落ちたと数えない。印は読んだら消す", () => {
  markCleanStop();
  noteBoot(3);
  expect(crashLimit()).toBeNull();
  // 印は消えているので、次に印なしで起動すれば落ちたと数える
  noteBoot(3);
  expect(crashLimit()).toBe(2);
  noteJobDone();
  expect(crashLimit()).toBeNull();
});

test("印が無くても、戻したジョブが無ければ落ちたと数えない", () => {
  noteBoot(0);
  expect(crashLimit()).toBeNull();
});

test("4K の局の録画は、4K のジョブの値を覚えるまで 1080p の 4 倍で見積もる", () => {
  expect(jobsKnown()).toBe(false);
  // 動いている間の値 (VmHWM) は見積もりに使うが、終わったジョブの値が来るまで「確かめた」としない
  noteJobPeak(1000, false);
  expect(jobsKnown()).toBe(false);
  noteJobPeak(1000, false, true);
  expect(jobsKnown()).toBe(true);
  expect(recordEstimate(false)).toBe(1000);
  expect(recordEstimate(true)).toBe(1000 * UHD_FACTOR);
  noteJobPeak(2500, true);
  expect(recordEstimate(true)).toBe(2500);
});

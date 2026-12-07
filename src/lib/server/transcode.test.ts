import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * **その場で変換する本数の枠** (`transcode.ts`・`device-use.ts`・`live.holdTranscode`)。DB は一時ファイルへ。
 * テストを動かす機械に GPU があっても使わないよう、GPU の見立ては空のまま (確かめていない) にする
 */
const dir = mkdtempSync(join(tmpdir(), "denpa-transcode-"));
const { config } = await import("./config");
const before = config.dbPath;
config.dbPath = join(dir, "denpa.db");
afterAll(() => {
  config.dbPath = before;
  rmSync(dir, { recursive: true, force: true });
});

const { orm } = await import("./db");
const { encodeMeasurements } = await import("./schema");
const { setMeasureRig } = await import("./measure-store");
const { conversionsInUse, holdUse, onFreed, transcodesInUse } =
  await import("./device-use");
const { concurrencyView, ownTranscode, perDevice, yieldTranscodes } =
  await import("./transcode");
const { holdTranscode } = await import("./live");

setMeasureRig("test", new Map());

/** CPU で並べられる本数を測った行を置く (`parallel` が null なら消す) */
function measured(parallel: number | null): void {
  orm().delete(encodeMeasurements).run();
  if (parallel === null) return;
  orm()
    .insert(encodeMeasurements)
    .values({
      rig: "test",
      purpose: "parallel",
      encoder: "software",
      kind: "software",
      identity: "",
      codec: "h264",
      point: 300,
      parallel,
      measured_at: Date.UTC(2026, 11, 5, 15),
    })
    .run();
}

beforeEach(() => measured(null));

test("測る前は 1 つの枠で 2 本 (GPU が無いとき)。返せばまた取れる。2 回返しても 1 本ぶん", () => {
  expect(perDevice()).toBe(false);
  const a = holdTranscode("h264");
  const b = holdTranscode("h264");
  expect(a).not.toBeNull();
  expect(b).not.toBeNull();
  expect(holdTranscode("h264")).toBeNull();
  a?.release();
  a?.release();
  expect(transcodesInUse()).toBe(1);
  const c = holdTranscode("h264");
  expect(c).not.toBeNull();
  b?.release();
  c?.release();
  expect(transcodesInUse()).toBe(0);
});

test("測る前は、ライブの変換を数えない", () => {
  const live = holdUse("software", "live", { codec: "h264" });
  const a = holdTranscode("h264");
  const b = holdTranscode("h264");
  expect(b).not.toBeNull();
  a?.release();
  b?.release();
  live.release();
});

test("測ったあとは、並べられる本数が 1 でも CPU に 2 本は残す。ライブが動いていても断らない", () => {
  measured(1);
  expect(perDevice()).toBe(true);
  const live = holdUse("software", "live", { codec: "h264" });
  const a = holdTranscode("h264");
  const b = holdTranscode("h264");
  expect(a).not.toBeNull();
  expect(b).not.toBeNull();
  expect(holdTranscode("h264")).toBeNull();
  expect(conversionsInUse("software")).toBe(3);
  a?.release();
  b?.release();
  live.release();
});

test("測ったあとは、並べられる本数からライブのぶんを引いた残りまで取れる", () => {
  measured(5);
  const live = holdUse("software", "live", { codec: "h264" });
  const held = [1, 2, 3, 4].map(() => holdTranscode("h264"));
  expect(held.every((h) => h !== null)).toBe(true);
  expect(holdTranscode("h264")).toBeNull();
  for (const h of held) h?.release();
  live.release();
});

test("CPU の AV1 は 2 本まで", () => {
  measured(8);
  const a = holdTranscode("av1");
  const b = holdTranscode("av1");
  expect(b).not.toBeNull();
  expect(holdTranscode("av1")).toBeNull();
  // H.264 はまだ取れる
  const c = holdTranscode("h264");
  expect(c).not.toBeNull();
  a?.release();
  b?.release();
  c?.release();
});

test("減ったら空きを待つものに伝える。場所を移しても伝える", async () => {
  let freed = 0;
  const off = onFreed(() => freed++);
  const held = holdUse("/dev/dri/renderD128", "record", { codec: "h264" });
  held.move("software");
  await Promise.resolve();
  expect(freed).toBe(1);
  held.release();
  held.release();
  await Promise.resolve();
  expect(freed).toBe(2);
  off();
});

test("同時に動かす本数の行は、測った日を添える。測る前はそう書く", () => {
  expect(concurrencyView()).toContain("まだ測っていません");
  measured(4);
  expect(concurrencyView()).toContain("12 月 6 日に測りました");
});

test("譲らせると、同じ持ち主の変換だけを止める。忘れたものは止めない", () => {
  const stopped: string[] = [];
  ownTranscode("1:a", () => stopped.push("a1"));
  ownTranscode("1:a", () => stopped.push("a2"));
  ownTranscode("1:b", () => stopped.push("b"));
  const forget = ownTranscode("2:a", () => stopped.push("other"));
  forget();
  expect(yieldTranscodes("1:a")).toBe(2);
  expect(stopped).toEqual(["a1", "a2"]);
  // 止めたものは忘れている
  expect(yieldTranscodes("1:a")).toBe(0);
  expect(yieldTranscodes("2:a")).toBe(0);
  expect(yieldTranscodes("1:b")).toBe(1);
  expect(stopped).toEqual(["a1", "a2", "b"]);
});

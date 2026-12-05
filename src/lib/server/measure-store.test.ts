import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HwDevice } from "./hwenc";

/**
 * **測った行の読み方と、終わった録画のエンコードの値の混ぜ方** (`measure-store.ts`)、測った行から選ぶライブの GPU
 * (`encode-choice.liveDevices`)。DB は一時ファイルへ
 */
const dir = mkdtempSync(join(tmpdir(), "denpa-measure-store-"));
const { config } = await import("./config");
const before = config.dbPath;
config.dbPath = join(dir, "denpa.db");
afterAll(() => {
  config.dbPath = before;
  rmSync(dir, { recursive: true, force: true });
});

const { orm } = await import("./db");
const { encodeMeasurements } = await import("./schema");
const { noteJobSpeed, setMeasureRig } = await import("./measure-store");
const { liveDevices } = await import("./encode-choice");
const { saveSettings } = await import("./settings");
const { MEASURE_POINTS } = await import("./measure-material");

type Row = typeof encodeMeasurements.$inferInsert;

function insert(values: Partial<Row>): void {
  orm()
    .insert(encodeMeasurements)
    .values({
      rig: "rig",
      purpose: "record",
      encoder: "software",
      kind: "software",
      codec: "av1",
      point: 300,
      measured_at: 1,
      ...values,
    })
    .run();
}

function rows() {
  return orm().select().from(encodeMeasurements).all();
}

beforeEach(() => {
  orm().delete(encodeMeasurements).run();
  setMeasureRig("rig", new Map());
});

describe("noteJobSpeed", () => {
  test("いまの組み合わせで失敗していない行の速さと CPU 秒だけを 2 割混ぜる。コア数は混ぜない", () => {
    insert({ speed: 2, cores: 4 });
    insert({ point: 600, speed: 2, cores: 4, error: "失敗" });
    insert({ rig: "old", speed: 2, cores: 4 });
    // 100 秒の素材を 25 秒 (4 倍速)、CPU 300 秒 (1 秒の素材に 3 CPU 秒)
    noteJobSpeed({
      codec: "av1",
      encoder: "software",
      kind: "software",
      seconds: 100,
      rtime: 25,
      cpu: 300,
    });
    const [current, failed, old] = rows();
    expect(current?.speed).toBeCloseTo(2 * 0.8 + 4 * 0.2);
    // CPU 秒が無い行は、コア数 ÷ 速さ (4 ÷ 2 = 2) から始める
    expect(current?.cpu_seconds).toBeCloseTo(2 * 0.8 + 3 * 0.2);
    expect(current?.cores).toBe(4);
    expect(failed?.speed).toBe(2);
    expect(failed?.cpu_seconds).toBeNull();
    expect(old?.speed).toBe(2);
  });
});

const A: HwDevice = {
  path: "/dev/dri/renderD128",
  label: "A",
  vaapi: ["h264", "hevc"],
  rkmpp: [],
  nvenc: [],
  qsv: [],
  amf: [],
  videotoolbox: [],
  mediacodec: [],
  v4l2m2m: [],
  cqp: [],
  amfTranscoding: [],
  qsvSystem: [],
  bDepth1: [],
  full: [],
};
const B: HwDevice = { ...A, path: "/dev/dri/renderD129", label: "B" };

function live(encoder: string, codec: "h264" | "hevc", speed: number): void {
  for (const point of MEASURE_POINTS)
    insert({
      purpose: "live",
      encoder,
      kind: encoder === "software" ? "software" : "vaapi",
      codec,
      point,
      speed,
    });
}

describe("liveDevices", () => {
  test("測ったら、実時間に間に合わない GPU を外す", () => {
    saveSettings({ hwChoice: {}, liveHwChoice: {} });
    live(A.path, "h264", 0.5);
    live(B.path, "h264", 2);
    expect(liveDevices("h264", [A, B]).map((d) => d.path)).toEqual([B.path]);
  });

  test("間に合う GPU が無ければ、H.265 は出さない", () => {
    saveSettings({ hwChoice: {}, liveHwChoice: {} });
    live(A.path, "hevc", 0.5);
    expect(liveDevices("hevc", [A])).toEqual([]);
  });

  test("手で選んだ GPU は、遅くても替えない", () => {
    saveSettings({ hwChoice: {}, liveHwChoice: { h264: A.path } });
    live(A.path, "h264", 0.5);
    live(B.path, "h264", 2);
    expect(liveDevices("h264", [A, B]).map((d) => d.path)).toEqual([A.path]);
  });
});

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HwDevice } from "./hwenc";

/**
 * **録画の選び方の材料を DB と機材から集める所** (`encode-choice.ts`)。1 日の録画時間、待ち行列が `RAW_DIR` を埋めつつあるか、
 * 録画をエンコードするときに試す方式。DB は一時ファイルへ。`RAW_DIR` の空きと GPU の型番は差し替える
 */
let free: number | null = 1000;
const disk = await import("./disk");
mock.module("./disk", () => ({ ...disk, freeBytes: () => free }));
const read = await import("./measure-read");
mock.module("./measure-read", () => ({
  ...read,
  // 試す GPU は全部同じ型番
  deviceModel: () => "0x8086 0x56a6 i915",
}));

const dir = mkdtempSync(join(tmpdir(), "denpa-encode-choice-"));
const { config } = await import("./config");
const before = config.dbPath;
config.dbPath = join(dir, "denpa.db");
afterAll(() => {
  config.dbPath = before;
  mock.module("./disk", () => disk);
  mock.module("./measure-read", () => read);
  rmSync(dir, { recursive: true, force: true });
});

const { orm } = await import("./db");
const { encodeJobs, recordings, reservations } = await import("./schema");
const { dailySeconds, queuePressure, recordSteps } =
  await import("./encode-choice");
/** 試す方式を順に並べたもの。`undefined` はソフトウェア */
const recordWays = (codec: "av1" | "h264", uhd: boolean) =>
  recordSteps(codec, uhd).steps.flatMap((s) => s.ways);
const { hwEncode } = await import("./hwenc");
const { saveSettings } = await import("./settings");

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const AT = 100 * DAY;

let program = 0;

function recording(values: {
  start: number;
  hours: number;
  imported?: boolean;
  jobs?: ("encode" | "cm")[];
  state?: "queued" | "done";
  size?: number;
}): void {
  const id = orm()
    .insert(recordings)
    .values({
      service_id: 1,
      name: "録画",
      start_at: values.start,
      end_at: values.start + values.hours * HOUR,
      finished_at: values.start + values.hours * HOUR,
      imported_ts: values.imported ? "/import/a.ts" : null,
      ts_size: values.size ?? 0,
      created_at: values.start,
      updated_at: values.start,
    })
    .returning({ id: recordings.id })
    .get().id;
  for (const kind of values.jobs ?? [])
    orm()
      .insert(encodeJobs)
      .values({
        recording_id: id,
        kind,
        state: values.state ?? "done",
        created_at: values.start,
      })
      .run();
}

function reservation(start: number, hours: number, encode: boolean): void {
  orm()
    .insert(reservations)
    .values({
      program_id: ++program,
      service_id: 1,
      name: "予約",
      start_at: start,
      end_at: start + hours * HOUR,
      encode,
      created_at: AT,
      updated_at: AT,
    })
    .run();
}

beforeEach(() => {
  orm().delete(encodeJobs).run();
  orm().delete(recordings).run();
  orm().delete(reservations).run();
});

describe("dailySeconds", () => {
  test("直近 14 日にエンコードした録画の時間の 1 日平均。取り込んだ録画と、CM 検出だけの録画は数えない", () => {
    recording({ start: AT - DAY, hours: 14, jobs: ["encode", "cm"] });
    recording({
      start: AT - 2 * DAY,
      hours: 10,
      imported: true,
      jobs: ["encode"],
    });
    recording({ start: AT - 3 * DAY, hours: 10, jobs: ["cm"] });
    recording({ start: AT - 3 * DAY, hours: 10 });
    // 14 日より前は数えない
    recording({ start: AT - 20 * DAY, hours: 10, jobs: ["encode"] });
    expect(dailySeconds(AT)).toBe(3600);
  });

  test("これから 7 日の予約 (エンコードするもの) のほうが多ければ、そちら", () => {
    recording({ start: AT - DAY, hours: 14, jobs: ["encode"] });
    reservation(AT + HOUR, 14, true);
    reservation(AT + 2 * HOUR, 10, false);
    reservation(AT + 8 * DAY, 10, true);
    expect(dailySeconds(AT)).toBe(2 * 3600);
  });
});

describe("queuePressure", () => {
  test("待っている元の TS が空きの半分を超えたら入り、4 分の 1 まで減ったら外れる", () => {
    free = 1000;
    recording({
      start: AT,
      hours: 1,
      jobs: ["encode"],
      state: "queued",
      size: 400,
    });
    // 取り込んだ録画と CM 検出は数えない
    recording({
      start: AT,
      hours: 1,
      imported: true,
      jobs: ["encode"],
      state: "queued",
      size: 400,
    });
    recording({
      start: AT,
      hours: 1,
      jobs: ["cm"],
      state: "queued",
      size: 400,
    });
    expect(queuePressure()).toBe(false);
    recording({
      start: AT,
      hours: 1,
      jobs: ["encode"],
      state: "queued",
      size: 200,
    });
    expect(queuePressure()).toBe(true);
    // 600 → 空きが増えて 2000 になっても 4 分の 1 (500) を超えている間は外れない
    free = 2000;
    expect(queuePressure()).toBe(true);
    free = 4000;
    expect(queuePressure()).toBe(false);
    // 空きを読めなければ前のまま
    free = null;
    expect(queuePressure()).toBe(false);
  });
});

const A: HwDevice = {
  path: "/dev/dri/renderD128",
  label: "A",
  vaapi: ["h264"],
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
  lowPower: [],
  fullPlain: [],
  full: [],
};
const B: HwDevice = { ...A, path: "/dev/dri/renderD129", label: "B" };

describe("recordSteps", () => {
  test("4K の局の AV1 はソフトウェアだけ。ほかは手で選んだもの、無ければ GPU → ソフトウェア", () => {
    hwEncode().devices.splice(0, Infinity, A, B);
    saveSettings({ hwChoice: { h264: B.path } });
    expect(recordWays("av1", true)).toEqual([undefined]);
    const ways = recordWays("h264", true);
    expect(ways.at(-1)).toBeUndefined();
    expect(new Set(ways.flatMap((w) => (w ? [w.device] : [])))).toEqual(
      new Set([B.path]),
    );
    hwEncode().devices.splice(0);
  });

  test("同じ型番の GPU は 1 つの候補で、録画ごとに先頭を入れ替える", () => {
    hwEncode().devices.splice(0, Infinity, A, B);
    saveSettings({ hwChoice: {} });
    free = 1000;
    const firsts = [recordWays("h264", false), recordWays("h264", false)].map(
      (ways) => ways[0]?.device,
    );
    expect(new Set(firsts)).toEqual(new Set([A.path, B.path]));
    const ways = recordWays("h264", false);
    expect(ways.at(-1)).toBeUndefined();
    hwEncode().devices.splice(0);
  });

  test("引き直すとき (`advance: false`) は番を進めない", () => {
    hwEncode().devices.splice(0, Infinity, A, B);
    saveSettings({ hwChoice: {} });
    free = 1000;
    const first = (advance: boolean) =>
      recordSteps("h264", false, { advance }).steps[0]?.ways[0]?.device;
    const next = first(false);
    expect(first(false)).toBe(next);
    // 選ぶとき (`pickWay`) は同じ先頭から選び、そこで番を進める
    expect(first(true)).toBe(next);
    expect(first(false)).not.toBe(next);
    hwEncode().devices.splice(0);
  });
});

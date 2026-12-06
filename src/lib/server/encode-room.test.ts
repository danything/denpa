import { describe, expect, test } from "bun:test";

import {
  CPU,
  type LimitInput,
  recordBudget,
  recordCap,
  recordLimit,
  type RoomInput,
  transcodeRoom,
  transcodeTotal,
  type Usage,
} from "./encode-room";

/** 同時に動かす本数を決める純粋な関数 (`encode-room.ts`。docs/encode.md「同時に動かす本数」) */

const GPU = "/dev/dri/renderD128";
const GB = 1024 ** 3;

const use = (place: string, kind: Usage["use"], codec = "h264"): Usage => ({
  place,
  use: kind,
  codec,
});

function room(values: Partial<RoomInput> = {}): RoomInput {
  return {
    parallel: new Map([
      [CPU, 6],
      [GPU, 5],
    ]),
    share: new Map([[GPU, 0.5]]),
    uses: [],
    gpuAny: true,
    memory: { half: 16 * GB, held: 0, transcode: null },
    ...values,
  };
}

describe("その場の変換の残り", () => {
  test("測る前は 1 つの枠。GPU があれば 4 本、無ければ 2 本。ライブと録画は数えない", () => {
    const uses = [use(CPU, "live"), use(GPU, "record"), use(CPU, "transcode")];
    expect(transcodeRoom(room({ parallel: null, uses }), CPU, "h264")).toBe(3);
    expect(
      transcodeRoom(room({ parallel: null, gpuAny: false, uses }), CPU, "h264"),
    ).toBe(1);
  });

  test("測ったあとの GPU は、そのデバイスで動いているもの全部を引く", () => {
    const uses = [
      use(GPU, "live"),
      use(GPU, "record"),
      use(GPU, "measure"),
      use(CPU, "transcode"),
    ];
    expect(transcodeRoom(room({ uses }), GPU, "h264")).toBe(2);
  });

  test("測ったあとの CPU は、ライブと GPU の変換が使う CPU も引く。録画は引かない", () => {
    const uses = [
      use(CPU, "live"),
      use(GPU, "transcode"),
      use(GPU, "transcode"),
      use(CPU, "record"),
    ];
    // 6 − 1 − 0.5 × 2
    expect(transcodeRoom(room({ uses }), CPU, "h264")).toBe(4);
  });

  test("CPU には 2 本残す。下限からはライブを引かない", () => {
    const parallel = new Map([[CPU, 1]]);
    const live = [use(CPU, "live"), use(CPU, "live")];
    expect(transcodeRoom(room({ parallel, uses: live }), CPU, "h264")).toBe(2);
    const full = [...live, use(CPU, "transcode"), use(CPU, "transcode")];
    expect(transcodeRoom(room({ parallel, uses: full }), CPU, "h264")).toBe(0);
  });

  test("CPU の AV1 は 2 本まで", () => {
    const uses = [use(CPU, "transcode", "av1"), use(CPU, "transcode", "av1")];
    expect(transcodeRoom(room({ uses }), CPU, "av1")).toBe(0);
    expect(transcodeRoom(room({ uses }), CPU, "h264")).toBe(4);
  });

  test("メモリは全部の場所で 1 つ。CPU の下限より優先する", () => {
    const memory = { half: 8 * GB, held: 4 * GB, transcode: 1 * GB };
    const uses = [use(GPU, "live"), use(CPU, "transcode")];
    // (8 − 4) ÷ 1 = 4 本から、動いている変換 2 本を引く
    expect(transcodeRoom(room({ memory, uses }), CPU, "h264")).toBe(2);
    const tight = { half: 2 * GB, held: 1 * GB, transcode: 1 * GB };
    expect(
      transcodeRoom(
        room({ memory: tight, parallel: new Map([[CPU, 1]]) }),
        CPU,
        "h264",
      ),
    ).toBe(1);
  });

  test("並べられる本数を測れなかった GPU は 4 本", () => {
    const parallel = new Map([[CPU, 6]]);
    expect(transcodeRoom(room({ parallel }), GPU, "h264")).toBe(4);
  });

  test("画面の本数は、何も動いていないときの残りの和", () => {
    expect(transcodeTotal(room({ uses: [use(CPU, "transcode")] }))).toBe(11);
    expect(transcodeTotal(room({ parallel: null, gpuAny: false }))).toBe(2);
  });
});

describe("GPU に載せる録画の本数", () => {
  test("min(並べられる本数 − 1, 2) で、少なくとも 1 本", () => {
    expect(recordCap(5, false)).toBe(2);
    expect(recordCap(3, false)).toBe(2);
    expect(recordCap(2, false)).toBe(1);
    expect(recordCap(1, false)).toBe(1);
  });

  test("測る前と手で選んだ GPU は 2 本", () => {
    expect(recordCap(null, false)).toBe(2);
    expect(recordCap(1, true)).toBe(2);
  });
});

describe("録画のエンコードの上限", () => {
  const base: LimitInput = {
    cores: 16,
    avgCores: 4,
    budget: 12 * GB,
    rss: 2 * GB,
    jobsKnown: true,
    crashCap: null,
    env: null,
  };

  test("CPU はコア × 0.8 ÷ 1 本が使うコア。下限は 2 本", () => {
    expect(recordLimit(base)).toEqual({ limit: 3, by: null });
    expect(recordLimit({ ...base, avgCores: 15 })).toEqual({
      limit: 2,
      by: null,
    });
  });

  test("測る前は ENCODE_CONCURRENCY か 2 本", () => {
    expect(recordLimit({ ...base, avgCores: null }).limit).toBe(2);
    expect(recordLimit({ ...base, avgCores: null, env: 4 }).limit).toBe(4);
  });

  test("メモリは予算 ÷ 1 本の maxrss。CPU の下限より優先し、少なくとも 1 本", () => {
    expect(recordLimit({ ...base, budget: 3 * GB })).toEqual({
      limit: 1,
      by: "memory",
    });
    expect(recordLimit({ ...base, budget: 0 }).limit).toBe(1);
  });

  test("実際のジョブの値が無い間は 2 本まで。落ちたあとは落ちた本数 − 1", () => {
    expect(recordLimit({ ...base, jobsKnown: false }).limit).toBe(2);
    expect(recordLimit({ ...base, crashCap: 1 })).toEqual({
      limit: 1,
      by: "memory",
    });
  });

  test("ENCODE_CONCURRENCY は最後に効き、下限の 2 より優先する", () => {
    expect(recordLimit({ ...base, env: 1 })).toEqual({ limit: 1, by: "env" });
    expect(recordLimit({ ...base, env: 8 })).toEqual({ limit: 3, by: null });
  });

  test("予算は半分から、変換 2 本・測るもの・段 0 のライブを引いた残り", () => {
    expect(
      recordBudget({
        half: 16 * GB,
        transcode: 1 * GB,
        measure: 2 * GB,
        lives: 3,
      }),
    ).toBe(9 * GB);
    expect(
      recordBudget({ half: 16 * GB, transcode: null, measure: 0, lives: 3 }),
    ).toBe(16 * GB);
  });
});

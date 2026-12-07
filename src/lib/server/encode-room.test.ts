import { describe, expect, test } from "bun:test";

import {
  admitJob,
  CPU,
  type LimitInput,
  pickStart,
  recordBudget,
  recordCap,
  recordLimit,
  recordsClosed,
  type RoomInput,
  SKIP_MOST,
  type StartInput,
  transcodeRoom,
  transcodeTotal,
  UHD_MOST,
  type Usage,
  waitQueue,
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
    loads: new Map(),
    memory: { half: 16 * GB, held: 0, transcode: null },
    ...values,
  };
}

describe("その場の変換の残り", () => {
  test("測る前は 1 つの枠。GPU があれば 4 本、無ければ 2 本。ライブと録画は数えない", () => {
    const uses = [use(CPU, "live"), use(GPU, "record"), use(CPU, "transcode")];
    expect(
      transcodeRoom(room({ parallel: null, uses }), CPU, { codec: "h264" }),
    ).toBe(3);
    expect(
      transcodeRoom(room({ parallel: null, gpuAny: false, uses }), CPU, {
        codec: "h264",
      }),
    ).toBe(1);
  });

  test("測ったあとの GPU は、そのデバイスで動いているもの全部を引く", () => {
    const uses = [
      use(GPU, "live"),
      use(GPU, "record"),
      use(GPU, "measure"),
      use(CPU, "transcode"),
    ];
    expect(transcodeRoom(room({ uses }), GPU, { codec: "h264" })).toBe(2);
  });

  test("測ったあとの CPU は、ライブと GPU の変換が使う CPU も引く。録画は引かない", () => {
    const uses = [
      use(CPU, "live"),
      use(GPU, "transcode"),
      use(GPU, "transcode"),
      use(CPU, "record"),
    ];
    // 6 − 1 − 0.5 × 2
    expect(transcodeRoom(room({ uses }), CPU, { codec: "h264" })).toBe(4);
  });

  test("CPU には 2 本残す。下限からはライブを引かない", () => {
    const parallel = new Map([[CPU, 1]]);
    const live = [use(CPU, "live"), use(CPU, "live")];
    expect(
      transcodeRoom(room({ parallel, uses: live }), CPU, { codec: "h264" }),
    ).toBe(2);
    const full = [...live, use(CPU, "transcode"), use(CPU, "transcode")];
    expect(
      transcodeRoom(room({ parallel, uses: full }), CPU, { codec: "h264" }),
    ).toBe(0);
  });

  test("CPU の AV1 は 2 本まで", () => {
    const uses = [use(CPU, "transcode", "av1"), use(CPU, "transcode", "av1")];
    expect(transcodeRoom(room({ uses }), CPU, { codec: "av1" })).toBe(0);
    expect(transcodeRoom(room({ uses }), CPU, { codec: "h264" })).toBe(4);
  });

  test("メモリは全部の場所で 1 つ。CPU の下限より優先する", () => {
    const memory = { half: 8 * GB, held: 4 * GB, transcode: 1 * GB };
    const uses = [use(GPU, "live"), use(CPU, "transcode")];
    // (8 − 4) ÷ 1 = 4 本から、動いている変換 2 本を引く
    expect(transcodeRoom(room({ memory, uses }), CPU, { codec: "h264" })).toBe(
      2,
    );
    const tight = { half: 2 * GB, held: 1 * GB, transcode: 1 * GB };
    expect(
      transcodeRoom(
        room({ memory: tight, parallel: new Map([[CPU, 1]]) }),
        CPU,
        { codec: "h264" },
      ),
    ).toBe(1);
  });

  test("並べられる本数を測れなかった GPU は 4 本", () => {
    const parallel = new Map([[CPU, 6]]);
    expect(transcodeRoom(room({ parallel }), GPU, { codec: "h264" })).toBe(4);
  });

  test("画面の本数は、何も動いていないときの残りの和", () => {
    expect(transcodeTotal(room({ uses: [use(CPU, "transcode")] }))).toBe(11);
    expect(transcodeTotal(room({ parallel: null, gpuAny: false }))).toBe(2);
  });
});

/**
 * **ソフトウェアの AV1・H.265 の重さ** (`RoomInput.loads`・`Usage.load`)。x264 の段 0 の 1 本を 1 とし、測った CPU 秒の比で数える
 */
describe("ソフトウェアの AV1・H.265 の重さ", () => {
  const svt = { weight: 2, rss: 2 * GB };
  const loads = new Map([
    ["av1:0", svt],
    ["hevc:3", { weight: 0.5, rss: 1 * GB }],
  ]);
  const av1 = { codec: "av1", rung: 0, interlaced: true, use: "live" as const };

  test("4 コアで並べられる本数 2 の機械は、重さ 2 の SVT-AV1 を 1 本。動いていれば 0", () => {
    const parallel = new Map([[CPU, 2]]);
    expect(transcodeRoom(room({ parallel, loads }), CPU, av1)).toBe(1);
    const uses = [{ ...use(CPU, "live", "av1"), rung: 0, load: svt }];
    expect(transcodeRoom(room({ parallel, loads, uses }), CPU, av1)).toBe(0);
    // x264 は今までどおり下限の 2 本
    expect(
      transcodeRoom(room({ parallel, loads, uses }), CPU, { codec: "h264" }),
    ).toBe(2);
  });

  test("32 コアで並べられる本数 8 の機械は、重さ 2 の SVT-AV1 を 4 本、重さ 0.5 の段 3 の x265 を 16 本", () => {
    const parallel = new Map([[CPU, 8]]);
    expect(transcodeRoom(room({ parallel, loads }), CPU, av1)).toBe(4);
    expect(
      transcodeRoom(room({ parallel, loads }), CPU, {
        codec: "hevc",
        rung: 3,
        interlaced: true,
      }),
    ).toBe(16);
  });

  test("重さで数えるもの (段 0 のライブ・段を下げた H.265) には下限と CPU_AV1_MOST をかけない", () => {
    const parallel = new Map([[CPU, 1]]);
    expect(transcodeRoom(room({ parallel, loads }), CPU, av1)).toBe(0);
    expect(
      transcodeRoom(room({ parallel, loads }), CPU, {
        codec: "hevc",
        rung: 3,
        interlaced: true,
      }),
    ).toBe(2);
  });

  test("4K の局 (interlaced が偽) と、測った重さの無い段 0 の AV1 の変換は今のとおり下限と CPU_AV1_MOST がかかる", () => {
    const parallel = new Map([[CPU, 1]]);
    const uhd = { codec: "av1", rung: 0, interlaced: false };
    expect(transcodeRoom(room({ parallel, loads }), CPU, uhd)).toBe(2);
    const two = [use(CPU, "transcode", "av1"), use(CPU, "transcode", "av1")];
    expect(
      transcodeRoom(room({ parallel: new Map([[CPU, 8]]), uses: two }), CPU, {
        codec: "av1",
      }),
    ).toBe(0);
  });

  test("メモリは測った maxrss で数える。無いものは変換 1 本の値", () => {
    const memory = { half: 8 * GB, held: 0, transcode: 1 * GB };
    const uses = [
      { ...use(CPU, "live", "av1"), load: { weight: 0, rss: 5 * GB } },
    ];
    const parallel = new Map([[CPU, 100]]);
    // (8 − 5) ÷ 2 = 1 本
    expect(
      transcodeRoom(room({ parallel, loads, uses, memory }), CPU, av1),
    ).toBe(1);
    // (8 − 5) ÷ 1 = 3 本
    expect(
      transcodeRoom(room({ parallel, loads, uses, memory }), CPU, {
        codec: "h264",
      }),
    ).toBe(3);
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
    expect(recordLimit({ ...base, jobsKnown: false })).toEqual({
      limit: 2,
      by: "unknown",
    });
    expect(recordLimit({ ...base, crashCap: 1 })).toEqual({
      limit: 1,
      by: "crash",
    });
    // 同じ本数なら、落ちたことを理由に出す
    expect(recordLimit({ ...base, jobsKnown: false, crashCap: 3 })).toEqual({
      limit: 2,
      by: "crash",
    });
    // CPU で出した本数より少なくしていなければ、理由を出さない
    expect(recordLimit({ ...base, avgCores: 15, jobsKnown: false })).toEqual({
      limit: 2,
      by: null,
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
        lives: [null, null, null],
      }),
    ).toBe(9 * GB);
    expect(
      recordBudget({
        half: 16 * GB,
        transcode: null,
        measure: 0,
        lives: [null, null, null],
      }),
    ).toBe(16 * GB);
    // 測った maxrss のあるライブはその値で引く
    expect(
      recordBudget({
        half: 16 * GB,
        transcode: 1 * GB,
        measure: 0,
        lives: [3 * GB, null],
      }),
    ).toBe(10 * GB);
  });
});

describe("録画のエンコードを始める方式", () => {
  type Way = { device: string };
  const A: Way = { device: "/dev/dri/renderD128" };
  const B: Way = { device: "/dev/dri/renderD129" };

  function start(values: Partial<StartInput<Way>> = {}): StartInput<Way> {
    return {
      steps: [
        { ways: [A, B], good: true },
        { ways: [undefined], good: true },
      ],
      manual: false,
      lead: true,
      pressure: false,
      busy: () => 0,
      cap: () => 1,
      live: () => false,
      ...values,
    };
  }

  test("上限に達した GPU は飛ばし、全部埋まっていれば null (そのジョブを飛ばす)", () => {
    const busy = (device: string) => (device === A.device ? 1 : 0);
    expect(pickStart(start({ busy }))).toEqual({ way: B });
    expect(pickStart(start({ busy: () => 1 }))).toBeNull();
  });

  test("1 本目は同じ段でライブの無い GPU を先に選ぶ", () => {
    const live = (device: string) => device === A.device;
    expect(pickStart(start({ live }))).toEqual({ way: B });
  });

  test("全部の GPU にライブがあれば、次の候補があるコーデックは選ばない", () => {
    expect(pickStart(start({ live: () => true }))).toBeNull();
    // 元の TS が置き場を埋めつつあれば、画質の劣らない次の段 (ソフトウェア) へ
    expect(pickStart(start({ live: () => true, pressure: true }))).toEqual({
      way: undefined,
    });
  });

  test("次の候補が無いコーデック (段が 1 つだけ・手で選んだ) は、ライブがあっても選ぶ", () => {
    const only = [{ ways: [A, B], good: true }];
    expect(pickStart(start({ steps: only, live: () => true }))).toEqual({
      way: A,
    });
    expect(pickStart(start({ manual: true, live: () => true }))).toEqual({
      way: A,
    });
  });

  test("2 本目からのコーデックは上限だけを見る", () => {
    expect(pickStart(start({ lead: false, live: () => true }))).toEqual({
      way: A,
    });
  });

  test("段が無ければソフトウェア", () => {
    expect(pickStart(start({ steps: [] }))).toEqual({ way: undefined });
  });

  test("空いた GPU は、新しいジョブの 1 本目より先に、先に待っていた 2 本目のコーデックへ回す", () => {
    const only = [{ ways: [A], good: true }];
    const queue = waitQueue();
    const first = { devices: new Set([A.device]) };
    const second = { devices: new Set([A.device]) };
    queue.join(first);
    queue.join(second);
    const pick = (lead: boolean, self: typeof first | null) =>
      pickStart(
        start({
          steps: only,
          lead,
          busy: (device) => queue.ahead(device, self),
        }),
      );
    // A が空いても (録画のエンコード 0 本)、待っているコーデックを数えるので新しいジョブは始めない
    expect(pick(true, null)).toBeNull();
    // 先に待っていたほうが取る。後から待ったほうは、先のぶんを数えて待つ
    expect(pick(false, first)).toEqual({ way: A });
    expect(pick(false, second)).toBeNull();
    queue.leave(first);
    expect(pick(false, second)).toEqual({ way: A });
    queue.leave(second);
    expect(pick(true, null)).toEqual({ way: A });
  });
});

describe("待っているジョブを今始めてよいか", () => {
  const base = {
    uhd: false,
    uhdRunning: 0,
    running: 1,
    rss: 4 * GB,
    estimate: 2 * GB,
    budget: 8 * GB,
  };

  test("メモリが予算に収まれば始める", () => {
    expect(admitJob(base)).toBeNull();
  });

  test("予算を超えれば止める。動いているジョブが無ければ始める", () => {
    expect(admitJob({ ...base, rss: 7 * GB })).toBe("memory");
    expect(
      admitJob({ ...base, rss: 0, running: 0, budget: 1 * GB }),
    ).toBeNull();
  });

  test("4K の局の録画は同時に UHD_MOST 本まで", () => {
    expect(
      admitJob({ ...base, uhd: true, uhdRunning: UHD_MOST - 1 }),
    ).toBeNull();
    expect(admitJob({ ...base, uhd: true, uhdRunning: UHD_MOST })).toBe("uhd");
    // 1080p の録画は 4K の本数で止めない
    expect(admitJob({ ...base, uhdRunning: UHD_MOST })).toBeNull();
  });
});

describe("この回でもう録画のエンコードを始められないか", () => {
  const base = { skipped: 0, noHd: false, noUhd: false, uhdRunning: 0 };

  test("1080p も 4K も方式を選べなければ、CM 検出のジョブだけを見る", () => {
    expect(recordsClosed(base)).toBe(false);
    expect(recordsClosed({ ...base, noHd: true })).toBe(false);
    expect(recordsClosed({ ...base, noHd: true, noUhd: true })).toBe(true);
    // 4K が UHD_MOST 本動いていれば、4K を選べるか確かめるまでもない
    expect(recordsClosed({ ...base, noHd: true, uhdRunning: UHD_MOST })).toBe(
      true,
    );
    // 4K だけ選べないなら、後ろの 1080p は始められる
    expect(recordsClosed({ ...base, noUhd: true })).toBe(false);
  });

  test("飛ばした録画が SKIP_MOST に達したら、この回は録画のエンコードを見ない", () => {
    expect(recordsClosed({ ...base, skipped: SKIP_MOST - 1 })).toBe(false);
    expect(recordsClosed({ ...base, skipped: SKIP_MOST })).toBe(true);
    // 1080p を選べず 4K はまだ選べるときも、飛ばした 1080p の録画で止まる (待ち行列を全部たどらない)
    expect(recordsClosed({ ...base, noHd: true, skipped: SKIP_MOST })).toBe(
      true,
    );
  });
});

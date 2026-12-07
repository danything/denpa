import { describe, expect, test } from "bun:test";

import {
  cgroupLimits,
  CONVERSION_QUIET,
  deviceIdentity,
  deviceModel,
  type DueCandidate,
  type DueRow,
  dueTasks,
  type GateInput,
  measureAbort,
  measureGate,
  parallelNext,
  parseBenchmark,
  parseCpuMax,
  parseMaxrss,
  parseMemoryLimit,
  parseVmHwm,
  parseXpsnr,
  rigKey,
  type RigParts,
} from "./measure-read";

describe("parseBenchmark", () => {
  // ffmpeg の fftools/ffmpeg.c が終わったときに出す 2 行 (7 からは KiB)
  const stderr = [
    "Output #0, matroska, to 'pipe:1':",
    "[out#0/matroska @ 0x55d1] video:6123KiB audio:0KiB subtitle:0KiB other streams:0KiB global headers:0KiB muxing overhead: 0.071%",
    "bench: utime=52.314s stime=1.208s rtime=8.902s",
    "bench: maxrss=612344KiB",
  ].join("\n");

  test("時間と maxrss を読む。maxrss はバイトにする", () => {
    expect(parseBenchmark(stderr, "linux")).toEqual({
      utime: 52.314,
      stime: 1.208,
      rtime: 8.902,
      maxrss: 612344 * 1024,
    });
  });

  test("古い ffmpeg の kB も読む", () => {
    expect(
      parseBenchmark(
        "bench: utime=1.000s stime=0.500s rtime=2.000s\nbench: maxrss=1000kB",
        "linux",
      )?.maxrss,
    ).toBe(1000 * 1024);
  });

  test("maxrss の行が無ければ maxrss だけ null", () => {
    expect(
      parseBenchmark("bench: utime=1.000s stime=0.500s rtime=2.000s")?.maxrss,
    ).toBeNull();
  });

  test("時間の行が無ければ null (途中で落ちた)", () => {
    expect(parseBenchmark("Conversion failed!")).toBeNull();
  });
});

describe("parseXpsnr", () => {
  test("輝度だけを読む (vf_xpsnr が終わったときに 1 行で出す)", () => {
    expect(
      parseXpsnr(
        "[Parsed_xpsnr_3 @ 0x5581] XPSNR  y: 38.7690  u: 41.1234  v: 42.0000  (minimum: 38.7690)",
      ),
    ).toBe(38.769);
  });

  test("同じ映像なら inf", () => {
    expect(parseXpsnr("XPSNR  y: inf  u: inf  v: inf  (minimum: inf)")).toBe(
      Number.POSITIVE_INFINITY,
    );
  });

  test("行が無ければ null (フィルタが無い・大きさが合わない)", () => {
    expect(parseXpsnr("No such filter: 'xpsnr'")).toBeNull();
  });
});

test("parseVmHwm は /proc/<pid>/status のピークをバイトで読む", () => {
  const status = "Name:\tffmpeg\nVmPeak:\t 2048000 kB\nVmHWM:\t  812345 kB\n";
  expect(parseVmHwm(status)).toBe(812345 * 1024);
  expect(parseVmHwm("Name:\tffmpeg\n")).toBeNull();
  expect(parseVmHwm(null)).toBeNull();
});

describe("rigKey", () => {
  const parts: RigParts = {
    cpu: "Intel(R) Xeon(R) CPU E5-2696 v4 @ 2.20GHz",
    cores: 44,
    devices: ["/dev/dri/renderD128 renderD128 (Intel) 0x8086 0x56a6 i915"],
    ffmpeg: "ffmpeg version 9.1 Copyright (c) 2000-2026 the FFmpeg developers",
    args: ['["record","software","software","av1"]'],
  };

  test("同じ組み合わせなら同じ印", () => {
    expect(rigKey(parts)).toBe(rigKey({ ...parts }));
    expect(rigKey(parts)).toMatch(/^[0-9a-f]{16}$/);
  });

  test("GPU・ffmpeg・引数・コア数のどれが変わっても印が変わる", () => {
    const base = rigKey(parts);
    expect(rigKey({ ...parts, devices: [] })).not.toBe(base);
    expect(rigKey({ ...parts, ffmpeg: "ffmpeg version 9.2" })).not.toBe(base);
    expect(rigKey({ ...parts, args: ["x"] })).not.toBe(base);
    expect(rigKey({ ...parts, cores: 8 })).not.toBe(base);
  });
});

describe("deviceIdentity", () => {
  const files: Record<string, string> = {
    "/sys/class/drm/renderD128/device/vendor": "0x8086\n",
    "/sys/class/drm/renderD128/device/device": "0x56a6\n",
    "/proc/driver/nvidia/version":
      "NVRM version: NVIDIA UNIX x86_64 Kernel Module  580.82.07\nGCC version: gcc 14\n",
  };
  const read = (path: string) => files[path] ?? null;
  const link = (path: string) =>
    path === "/sys/class/drm/renderD128/device/driver" ? "i915" : null;

  test("renderD* は PCI の作り手と型番とカーネルのドライバ", () => {
    expect(
      deviceIdentity(
        { path: "/dev/dri/renderD128", label: "renderD128 (Intel)" },
        read,
        link,
      ),
    ).toBe("renderD128 (Intel) 0x8086 0x56a6 i915");
  });

  test("NVIDIA はドライバのバージョンの 1 行目", () => {
    expect(
      deviceIdentity(
        { path: "/dev/nvidia0", label: "nvidia0 (NVIDIA)" },
        read,
        link,
      ),
    ).toBe(
      "nvidia0 (NVIDIA) NVRM version: NVIDIA UNIX x86_64 Kernel Module  580.82.07",
    );
  });

  test("それ以外は名前だけ", () => {
    expect(
      deviceIdentity(
        { path: "videotoolbox", label: "videotoolbox (Apple)" },
        read,
        link,
      ),
    ).toBe("videotoolbox (Apple)");
  });
});

describe("deviceModel", () => {
  const files: Record<string, string> = {
    "/sys/class/drm/renderD128/device/vendor": "0x8086\n",
    "/sys/class/drm/renderD128/device/device": "0x56a6\n",
    "/sys/class/drm/renderD129/device/vendor": "0x8086\n",
  };
  const read = (path: string) => files[path] ?? null;
  const link = (path: string) =>
    path.endsWith("/device/driver") ? "i915" : null;

  test("renderD* で作り手・型番・ドライバが読めれば型番", () => {
    expect(deviceModel({ path: "/dev/dri/renderD128" }, read, link)).toBe(
      "0x8086 0x56a6 i915",
    );
  });

  test("どれか読めなければ null (まとめない)", () => {
    expect(deviceModel({ path: "/dev/dri/renderD129" }, read, link)).toBeNull();
    expect(
      deviceModel({ path: "/dev/dri/renderD128" }, read, () => null),
    ).toBeNull();
  });

  test("renderD* でなければ null", () => {
    expect(deviceModel({ path: "/dev/nvidia0" }, read, link)).toBeNull();
    expect(deviceModel({ path: "videotoolbox" }, read, link)).toBeNull();
  });
});

describe("cgroup", () => {
  test("v2 の cpu.max は quota ÷ period、max は上限なし", () => {
    expect(parseCpuMax("400000 100000\n")).toBe(4);
    expect(parseCpuMax("max 100000\n")).toBeNull();
    expect(parseCpuMax(null)).toBeNull();
  });

  test("メモリの max・-1・とても大きな数は上限なし", () => {
    expect(parseMemoryLimit("8589934592\n")).toBe(8589934592);
    expect(parseMemoryLimit("max\n")).toBeNull();
    expect(parseMemoryLimit("-1\n")).toBeNull();
    expect(parseMemoryLimit("9223372036854771712\n")).toBeNull();
  });

  test("v2 があれば v2 を読む", () => {
    const files: Record<string, string> = {
      "/sys/fs/cgroup/cpu.max": "max 100000\n",
      "/sys/fs/cgroup/memory.max": "8589934592\n",
      "/sys/fs/cgroup/memory/memory.limit_in_bytes": "1073741824\n",
    };
    expect(cgroupLimits((path) => files[path] ?? null)).toEqual({
      cpus: null,
      memory: 8589934592,
    });
  });

  test("v2 が無ければ v1 (cpu,cpuacct の名前でも)", () => {
    const files: Record<string, string> = {
      "/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_quota_us": "200000\n",
      "/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_period_us": "100000\n",
      "/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712\n",
    };
    expect(cgroupLimits((path) => files[path] ?? null)).toEqual({
      cpus: 2,
      memory: null,
    });
  });

  test("v1 の quota が -1 なら上限なし", () => {
    const files: Record<string, string> = {
      "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "-1\n",
      "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000\n",
    };
    expect(cgroupLimits((path) => files[path] ?? null).cpus).toBeNull();
  });
});

describe("measureGate・measureAbort", () => {
  const GiB = 1024 ** 3;
  const input = (over: Partial<GateInput> = {}): GateInput => ({
    kind: "one",
    gpu: false,
    encodes: 0,
    conversions: 0,
    sinceConversion: Number.POSITIVE_INFINITY,
    firstLimit: 2,
    memory: { known: true, running: 0, estimate: GiB, budget: 4 * GiB },
    ...over,
  });
  const unknown = { known: false, running: 0, estimate: 0, budget: 4 * GiB };

  test("空いていれば測る", () => {
    expect(measureGate(input())).toBeNull();
    expect(measureGate(input({ kind: "idle" }))).toBeNull();
  });

  test("1 本ずつ測るものは、録画のエンコードや変換と並んでも測る (CPU)", () => {
    expect(measureGate(input({ encodes: 2, conversions: 1 }))).toBeNull();
    expect(measureAbort(input({ encodes: 2, conversions: 1 }))).toBe(false);
  });

  test.each([
    ["GPU", { gpu: true }, "conversion" as const],
    ["空いている前提のもの", { kind: "idle" as const }, "conversion" as const],
    ["CPU で 1 本ずつ測るもの", {}, null],
  ])(
    "変換が終わってすぐは、局を切り替えている間かもしれないので待つ (%s)",
    (_name, over, wait) => {
      expect(
        measureGate(input({ ...over, sinceConversion: CONVERSION_QUIET - 1 })),
      ).toBe(wait);
      expect(
        measureGate(input({ ...over, sinceConversion: CONVERSION_QUIET })),
      ).toBeNull();
    },
  );

  test("GPU は変換があれば待ち、始まったら止める", () => {
    expect(measureGate(input({ gpu: true, conversions: 1 }))).toBe(
      "conversion",
    );
    expect(measureAbort(input({ gpu: true, conversions: 1 }))).toBe(true);
  });

  test("空いている前提のものは、録画のエンコードか変換があれば待ち、始まったら止める", () => {
    expect(measureGate(input({ kind: "idle", encodes: 1 }))).toBe("encode");
    expect(measureGate(input({ kind: "idle", conversions: 1 }))).toBe(
      "conversion",
    );
    expect(measureAbort(input({ kind: "idle", encodes: 1 }))).toBe(true);
    expect(measureAbort(input({ kind: "idle", conversions: 1 }))).toBe(true);
  });

  test("maxrss が分からない間は、録画のエンコードが上限の本数より少ないときだけ。達したら止める", () => {
    expect(measureGate(input({ memory: unknown, encodes: 1 }))).toBeNull();
    expect(measureGate(input({ memory: unknown, encodes: 2 }))).toBe("encode");
    expect(measureAbort(input({ memory: unknown, encodes: 1 }))).toBe(false);
    expect(measureAbort(input({ memory: unknown, encodes: 2 }))).toBe(true);
    // ENCODE_CONCURRENCY が 1 なら 1 本で止める
    expect(
      measureGate(input({ memory: unknown, encodes: 1, firstLimit: 1 })),
    ).toBe("encode");
  });

  test("maxrss が分かっていれば、動いているものの和と見積もりが予算に収まるときだけ", () => {
    const memory = (running: number) => ({
      known: true,
      running,
      estimate: GiB,
      budget: 4 * GiB,
    });
    expect(measureGate(input({ encodes: 2, memory: memory(3 * GiB) }))).toBe(
      null,
    );
    expect(measureGate(input({ encodes: 2, memory: memory(3.5 * GiB) }))).toBe(
      "memory",
    );
    // 録画のエンコードが 1 本も無ければ、予算を超えても測る (値を覚える機会を作る)
    expect(
      measureGate(
        input({
          memory: { known: true, running: 0, estimate: 8 * GiB, budget: GiB },
        }),
      ),
    ).toBeNull();
  });

  test.each([
    ["録画のエンコードが無い", 0, 0, false],
    ["始まっても予算に収まる", 2, 3 * GiB, false],
    ["始まって予算を超えた", 2, 3.5 * GiB, true],
    ["1 本でも予算を超えた", 1, 3.5 * GiB, true],
  ])(
    "maxrss が分かっていれば、測っている間も同じ予算で止める (%s)",
    (_name, encodes, running, aborted) => {
      expect(
        measureAbort(
          input({
            encodes,
            memory: { known: true, running, estimate: GiB, budget: 4 * GiB },
          }),
        ),
      ).toBe(aborted);
    },
  );
});

describe("parallelNext", () => {
  const base = { firstRss: null, memoryHalf: 16 * 1024 ** 3, most: 8 };

  test("どれも実時間に間に合えば増やす", () => {
    expect(parallelNext({ ...base, count: 2, speeds: [1.4, 1.2] })).toBeNull();
  });

  test("どれかが実時間を割ったら、1 本少ない本数", () => {
    expect(parallelNext({ ...base, count: 3, speeds: [1.1, 0.9, 1.2] })).toBe(
      2,
    );
    expect(parallelNext({ ...base, count: 1, speeds: [0.7] })).toBe(0);
  });

  test("開けなかった (速さが無い) ら、1 本少ない本数", () => {
    expect(
      parallelNext({ ...base, count: 4, speeds: [1.5, 1.5, 1.5, null] }),
    ).toBe(3);
  });

  test("上限の本数で止める", () => {
    expect(
      parallelNext({ ...base, count: 8, speeds: Array(8).fill(1.5) }),
    ).toBe(8);
  });

  test("次の 1 本でメモリの半分を超えるなら止める", () => {
    expect(
      parallelNext({
        ...base,
        count: 3,
        speeds: [2, 2, 2],
        firstRss: 4 * 1024 ** 3,
        memoryHalf: 15 * 1024 ** 3,
      }),
    ).toBe(3);
  });
});

describe("parseMaxrss", () => {
  test.each([
    ["ffmpeg 7 から (KiB)", "bench: maxrss=2048KiB", "linux", 2048 * 1024],
    ["それより前 (kB)", "bench: maxrss=10kB", "linux", 10 * 1024],
    [
      "Windows (PeakPagefileUsage を KiB で出す)",
      "bench: maxrss=2048KiB",
      "win32",
      2048 * 1024,
    ],
    // macOS の ru_maxrss はバイト。ffmpeg が 1024 を掛けて割るので、出た数がそのままバイト
    ["macOS", "bench: maxrss=2097152KiB", "darwin", 2097152],
    [
      "行が無い",
      "bench: utime=1.000s stime=0.100s rtime=2.000s",
      "linux",
      null,
    ],
  ])("%s", (_name, line, platform, expected) => {
    expect(parseMaxrss(line, platform)).toBe(expected);
  });
});

describe("dueTasks", () => {
  const DAY = 24 * 60 * 60_000;
  const x264: DueCandidate = {
    purpose: "record",
    encoder: "software",
    kind: "software",
    codec: "h264",
  };
  const live: DueCandidate = { ...x264, purpose: "live" };
  const points = [300, 600] as const;
  const at = 10 * DAY;
  const row = (over: Partial<DueRow> = {}): DueRow => ({
    purpose: "record",
    encoder: "software",
    kind: "software",
    codec: "h264",
    rung: 0,
    point: 300,
    measured_at: at - 1000,
    busy: false,
    error: null,
    unfit: false,
    ...over,
  });
  const plan = (rows: DueRow[], requestedAt = 0, candidates = [x264]) =>
    dueTasks({
      candidates,
      parallel: [live],
      rows,
      points,
      at,
      requestedAt,
      retryAfter: DAY,
    }).map((t) => `${t.mode} ${t.candidate.purpose} ${t.point}`);
  const parallelRow = row({ purpose: "parallel" });

  test("行が無ければ、1 本ずつ測るもの → 並べられる本数 (最初の位置だけ) の順", () => {
    expect(plan([], 0, [x264, live])).toEqual([
      "new record 300",
      "new record 600",
      "new live 300",
      "new live 600",
      "parallel live 300",
    ]);
  });

  test("測り終えていれば何もしない", () => {
    expect(plan([row(), row({ point: 600 }), parallelRow])).toEqual([]);
  });

  test("ほかと並んで測った行は、新しく測るものの後で速さだけを測り直す", () => {
    expect(plan([row({ busy: true }), parallelRow])).toEqual([
      "new record 600",
      "redo record 300",
    ]);
  });

  test("並べられる本数の行に印があれば、もう一度並べて測る", () => {
    expect(
      plan([
        row(),
        row({ point: 600 }),
        row({ purpose: "parallel", busy: true }),
      ]),
    ).toEqual(["parallel live 300"]);
  });

  test.each([
    ["1 日たっていない", at - DAY + 1, []],
    ["1 日たった", at - DAY, ["new record 300"]],
  ])("失敗した行は 1 日あけて測り直す (%s)", (_name, measured, expected) => {
    expect(
      plan([
        row({ error: "落ちた", measured_at: measured }),
        row({ point: 600 }),
        parallelRow,
      ]),
    ).toEqual(expected);
  });

  test("全部を測り直すよう押した時刻より前の行は、失敗も印も問わず測り直す", () => {
    expect(
      plan(
        [
          row({ measured_at: at - 2000 }),
          row({ point: 600, error: "落ちた", measured_at: at - 2000 }),
          row({ purpose: "parallel", measured_at: at }),
        ],
        at - 1500,
      ),
    ).toEqual(["new record 300", "new record 600"]);
  });

  test("ほかのエンコーダ・コーデックの行は当てない", () => {
    expect(
      plan([
        row({ codec: "av1" }),
        row({ encoder: "/dev/dri/renderD128", kind: "vaapi" }),
        row({ point: 600 }),
        parallelRow,
      ]),
    ).toEqual(["new record 300"]);
  });
});

describe("dueTasks (段ごとに測るもの)", () => {
  const DAY = 24 * 60 * 60_000;
  const at = 10 * DAY;
  const points = [300, 600] as const;
  const step = (codec: string, rung: number): DueCandidate => ({
    purpose: "live",
    encoder: "software",
    kind: "software",
    codec,
    rung,
    ladder: true,
  });
  const ladder = [0, 1, 2, 3].map((rung) => step("av1", rung));
  const row = (rung: number, point: number, over: Partial<DueRow> = {}) =>
    ({
      purpose: "live",
      encoder: "software",
      kind: "software",
      codec: "av1",
      rung,
      point,
      measured_at: at - 1000,
      busy: false,
      error: null,
      unfit: false,
      ...over,
    }) satisfies DueRow;
  const plan = (rows: DueRow[], candidates = ladder, requestedAt = 0) =>
    dueTasks({
      candidates,
      parallel: [],
      rows,
      points,
      at,
      requestedAt,
      retryAfter: DAY,
    }).map(
      (t) => `${t.mode} ${t.candidate.codec} ${t.candidate.rung} ${t.point}`,
    );

  test("軽い段から 1 つずつ。前のものが済むまで次は測らない", () => {
    expect(plan([])).toEqual(["new av1 3 300"]);
    expect(plan([row(3, 300)])).toEqual(["new av1 3 600"]);
    expect(plan([row(3, 300), row(3, 600)])).toEqual(["new av1 2 300"]);
  });

  test("コーデックごとに別に進める", () => {
    expect(plan([], [...ladder, step("hevc", 3), step("hevc", 0)])).toEqual([
      "new av1 3 300",
      "new hevc 3 300",
    ]);
  });

  test("間に合わないと分かったら、同じ段の残りと重い段の全部に unfit を書く", () => {
    expect(
      plan([row(3, 300), row(3, 600), row(2, 300, { unfit: true })]),
    ).toEqual([
      "unfit av1 2 600",
      "unfit av1 1 300",
      "unfit av1 1 600",
      "unfit av1 0 300",
      "unfit av1 0 600",
    ]);
  });

  test("重い段に前の合格の行が残っていても、unfit で書き直す。書いたあとは何もしない", () => {
    const failed = [row(3, 300, { unfit: true })];
    expect(plan([...failed, row(0, 300)])).toContain("unfit av1 0 300");
    const all = [3, 2, 1, 0].flatMap((rung) =>
      points.map((point) => row(rung, point, { unfit: true })),
    );
    expect(plan(all)).toEqual([]);
  });

  test("unfit の行は失敗ではないので測り直さない。全部を測り直すよう押したら測り直す", () => {
    const all = [3, 2, 1, 0].flatMap((rung) =>
      points.map((point) => row(rung, point, { unfit: true })),
    );
    expect(plan(all, ladder, at + 1)).toEqual(["new av1 3 300"]);
  });

  test("軽い段が失敗なら、1 日あけて測り直すまで重い段は待つ", () => {
    expect(plan([row(3, 300, { error: "落ちた" })])).toEqual([]);
    expect(
      plan([row(3, 300, { error: "落ちた", measured_at: at - DAY })]),
    ).toEqual(["new av1 3 300"]);
  });

  test("段 0 だけが候補のコーデックは、段 0 を待たずに測る", () => {
    expect(plan([], [step("av1", 0)])).toEqual(["new av1 0 300"]);
  });

  test("段の違う行を取り違えない", () => {
    expect(plan([row(0, 300), row(0, 600)])).toEqual(["new av1 3 300"]);
  });

  test("並べられる本数のあとに並べる", () => {
    const live: DueCandidate = {
      purpose: "live",
      encoder: "software",
      kind: "software",
      codec: "h264",
    };
    expect(
      dueTasks({
        candidates: [live, ...ladder],
        parallel: [live],
        rows: [],
        points,
        at,
        requestedAt: 0,
        retryAfter: DAY,
      }).map((t) => `${t.mode} ${t.candidate.codec} ${t.point}`),
    ).toEqual([
      "new h264 300",
      "new h264 600",
      "parallel h264 300",
      "new av1 300",
    ]);
  });
});

import { describe, expect, test } from "bun:test";

import {
  type ChoiceRow,
  chooseLive,
  chooseRecord,
  DAY_SECONDS,
  encodeTime,
  ladderLoads,
  liveSpeed,
  rankRecord,
  type RecordCandidate,
  type RecordInput,
  type RecordMeasure,
  recordMeasure,
  recordNotes,
  recordTarget,
  x264Unit,
} from "./encode-choose";

/**
 * **測った結果から録画とライブのエンコーダを選ぶ** (`encode-choose.ts`)。値は本番機 (Xeon E5-2696 v4・Arc A310) の
 * 見込みに近い形にしてある。svt-av1 は小さく遅い、A310 の AV1 は大きく速い、など
 */

const POINTS = [300, 600] as const;

function row(point: number, values: Partial<ChoiceRow> = {}): ChoiceRow {
  return {
    point,
    speed: 2,
    cores: 4,
    cpu_seconds: null,
    bytes: 1000,
    xpsnr: 40,
    busy: false,
    error: null,
    ...values,
  };
}

function measure(values: Partial<RecordMeasure> = {}): RecordMeasure {
  return {
    xpsnr: [40, 40],
    bytes: 1000,
    speed: 2,
    cpu: 1,
    cores: 4,
    ...values,
  };
}

const sw = (m: RecordMeasure | null): RecordCandidate => ({
  encoder: "software",
  devices: [],
  measure: m,
});
const gpu = (
  path: string,
  m: RecordMeasure | null,
  devices = [path],
): RecordCandidate => ({ encoder: path, devices, measure: m });

const A310 = "/dev/dri/renderD128";
const B = "/dev/dri/renderD129";

describe("行をまとめる", () => {
  test("位置ごとに失敗していない行があれば、大きさは和、速さと CPU 秒は平均", () => {
    expect(
      recordMeasure(
        [
          row(300, { speed: 1, bytes: 100 }),
          row(600, { speed: 3, bytes: 300 }),
        ],
        POINTS,
      ),
    ).toEqual({
      xpsnr: [40, 40],
      bytes: 400,
      speed: 2,
      // CPU 秒が無い行は cores ÷ speed (= (utime + stime) ÷ 素材の長さ)
      cpu: (4 / 1 + 4 / 3) / 2,
      cores: 4,
      // maxrss の無い行だけなら null (録画のエンコードの上限ではメモリで絞らない)
      maxrss: null,
    });
  });

  test("足し込んだ CPU 秒 (`cpu_seconds`) があればそちら", () => {
    expect(
      recordMeasure(
        [row(300, { cpu_seconds: 5 }), row(600, { cpu_seconds: 7 })],
        POINTS,
      )?.cpu,
    ).toBe(6);
  });

  test("失敗した行・欠けた位置・画質の無い行があれば測る前 (失敗した行の前の速さも使わない)", () => {
    expect(
      recordMeasure([row(300), row(600, { error: "落ちた" })], POINTS),
    ).toBeNull();
    expect(recordMeasure([row(300)], POINTS)).toBeNull();
    expect(
      recordMeasure([row(300), row(600, { xpsnr: null })], POINTS),
    ).toBeNull();
  });

  test("ほかと並んで測った行の速さは録画に使い、1 本が使うコアの数は使わない", () => {
    const m = recordMeasure([row(300, { busy: true }), row(600)], POINTS);
    expect(m?.speed).toBe(2);
    expect(m?.cores).toBeNull();
  });

  test("ライブは遅いほうの位置の速さ。並んで測った行・失敗した行があれば測る前", () => {
    expect(
      liveSpeed([row(300, { speed: 1.5 }), row(600, { speed: 1.2 })], POINTS),
    ).toBe(1.2);
    expect(liveSpeed([row(300, { busy: true }), row(600)], POINTS)).toBeNull();
    expect(
      liveSpeed([row(300), row(600, { error: "落ちた" })], POINTS),
    ).toBeNull();
  });
});

describe("画質の目標", () => {
  const av1 = measure({ xpsnr: [41, 39] });
  const h264 = measure({ xpsnr: [40, 40] });
  test("AV1 は svt-av1、H.264 は x264、H.265 は 2 つの高いほう", () => {
    expect(recordTarget("av1", { av1, h264 })).toEqual([41, 39]);
    expect(recordTarget("h264", { av1, h264 })).toEqual([40, 40]);
    expect(recordTarget("hevc", { av1, h264 })).toEqual([41, 40]);
  });
  test("H.265 は片方でも無ければ決めない", () => {
    expect(recordTarget("hevc", { av1, h264: null })).toBeNull();
  });
});

describe("自動の並び", () => {
  const target = [40, 40];
  test("画質を満たすものを小さい順、劣るものは差の小さい順で後ろ", () => {
    const small = gpu(A310, measure({ bytes: 800, xpsnr: [39.8, 39.9] }));
    const poor = gpu(B, measure({ bytes: 500, xpsnr: [39.5, 40] }));
    const worse = gpu("/dev/dri/renderD130", measure({ xpsnr: [38, 40] }));
    const ranked = rankRecord(
      "h264",
      [sw(measure({ bytes: 1000 })), worse, poor, small],
      target,
    );
    expect(ranked.map((r) => [r.candidate.encoder, r.quality])).toEqual([
      [A310, "good"],
      ["software", "good"],
      [B, "poor"],
      ["/dev/dri/renderD130", "poor"],
    ]);
    expect(ranked[2]?.short).toBeCloseTo(0.5);
  });

  test("0.3 dB ちょうど低い所があれば劣る候補", () => {
    const ranked = rankRecord(
      "h264",
      [sw(measure()), gpu(A310, measure({ bytes: 1, xpsnr: [39.7, 40] }))],
      target,
    );
    expect(ranked[1]?.quality).toBe("poor");
  });

  test("測る前の GPU は、AV1 はソフトウェアのあと、H.264 はソフトウェアの前", () => {
    const smaller = gpu(B, measure({ bytes: 500 }));
    const unknown = gpu(A310, null);
    const order = (codec: "av1" | "h264") =>
      rankRecord(codec, [sw(measure()), smaller, unknown], target).map(
        (r) => r.candidate.encoder,
      );
    expect(order("av1")).toEqual([B, "software", A310]);
    expect(order("h264")).toEqual([B, A310, "software"]);
  });

  test("目標が無ければ全部を測る前の順 (AV1 はソフトウェアが先、H.264 と H.265 は GPU が先)", () => {
    const cands = [sw(null), gpu(A310, measure())];
    expect(
      rankRecord("av1", cands, null).map((r) => r.candidate.encoder),
    ).toEqual(["software", A310]);
    expect(
      rankRecord("h264", cands, null).map((r) => r.candidate.encoder),
    ).toEqual([A310, "software"]);
  });
});

/** 2 か所の XPSNR が目標どおりで、大きさと速さだけ違う候補 */
const svt = measure({ bytes: 1000, speed: 0.5, cpu: 30, cores: 15 });
const x264 = measure({ bytes: 2400, speed: 4, cpu: 5, cores: 10 });
const a310av1 = measure({ bytes: 1900, speed: 8, cpu: 0.3, cores: 1 });
const a310h264 = measure({ bytes: 2200, speed: 9, cpu: 0.3, cores: 1 });

/** メモリと環境変数では絞らない (本数はコアの数と 1 本が使うコアから出す) */
const NO_LIMITS: RecordInput["limits"] = {
  budget: Number.POSITIVE_INFINITY,
  rss: null,
  jobsKnown: true,
  crashCap: null,
  env: null,
};

function input(values: Partial<RecordInput> = {}): RecordInput {
  return {
    codecs: ["av1", "h264"],
    encode: ["av1"],
    candidates: {
      av1: [sw(svt), gpu(A310, a310av1)],
      h264: [sw(x264), gpu(A310, a310h264)],
    },
    software: { av1: svt, h264: x264 },
    manual: {},
    // 1 日 4 時間
    daily: 4 * 3600,
    cores: 22,
    limits: NO_LIMITS,
    pressure: false,
    ...values,
  };
}

const first = (plan: ReturnType<typeof chooseRecord>, codec: string) =>
  plan.codecs.find((c) => c.codec === codec)?.order.map((s) => s.encoder);

describe("録画のエンコーダ", () => {
  test("同じ画質のうちいちばん小さいもの。AV1 は svt-av1、H.264 は A310", () => {
    const plan = chooseRecord(input());
    expect(first(plan, "av1")).toEqual(["software", A310]);
    expect(first(plan, "h264")).toEqual([A310, "software"]);
    expect(plan.behind).toBe(false);
  });

  test("追いつかなければ、大きさの増え方あたりに減らせる時間がいちばん大きいコーデックを次の候補に替える", () => {
    // 1 日 20 時間。svt-av1 は CPU 秒 30 × 20 時間 ÷ min(22 × 0.8, 2 × 15) で 1 日を超える
    const plan = chooseRecord(input({ daily: 20 * 3600 }));
    expect(first(plan, "av1")).toEqual([A310, "software"]);
    expect(plan.behind).toBe(false);
  });

  test("替えても追いつかなければ、いちばん速いものにして知らせる", () => {
    const slowGpu = measure({ bytes: 1900, speed: 0.9, cpu: 25, cores: 15 });
    const plan = chooseRecord(
      input({
        daily: 20 * 3600,
        candidates: { av1: [sw(svt), gpu(A310, slowGpu)] },
      }),
    );
    expect(first(plan, "av1")).toEqual([A310, "software"]);
    expect(plan.behind).toBe(true);
    expect(recordNotes(plan)).toEqual([
      expect.stringMatching(
        /^エンコードが録画に追いつきません \(1 日 20 時間の録画に \d+ 時間かかります\)$/,
      ),
    ]);
  });

  test("いちばん速いものの組にしても今より遅くなるなら、替えずに知らせる", () => {
    // A310 は svt-av1 より速い (0.6) が 1 枚なので、20 時間 ÷ 0.6 ÷ 0.8 は svt-av1 の CPU の時間より長い
    const slowGpu = measure({ bytes: 1900, speed: 0.6, cpu: 0.3, cores: 1 });
    const plan = chooseRecord(
      input({
        daily: 20 * 3600,
        candidates: { av1: [sw(svt), gpu(A310, slowGpu)] },
      }),
    );
    expect(first(plan, "av1")).toEqual(["software", A310]);
    expect(plan.behind).toBe(true);
    expect(plan.need).toBeCloseTo((20 * 3600 * 30) / 17.6);
  });

  test("画質の劣る候補までは下げない", () => {
    const poorGpu = measure({
      bytes: 1900,
      speed: 8,
      cpu: 0.3,
      xpsnr: [39, 39],
    });
    const plan = chooseRecord(
      input({
        daily: 20 * 3600,
        candidates: { av1: [sw(svt), gpu(A310, poorGpu)] },
      }),
    );
    expect(first(plan, "av1")).toEqual(["software", A310]);
    expect(plan.behind).toBe(true);
  });

  test("画質を満たす候補が無いコーデック (H.265) は劣るもののうち差の小さいものを使い、差を知らせる", () => {
    const plan = chooseRecord(
      input({
        codecs: ["hevc"],
        encode: ["hevc"],
        candidates: {
          hevc: [
            gpu(A310, measure({ xpsnr: [39.5, 39.6] })),
            gpu(B, measure({ xpsnr: [39, 39] })),
          ],
        },
        software: { av1: measure({ xpsnr: [40, 39] }), h264: measure() },
      }),
    );
    expect(first(plan, "hevc")).toEqual([A310, B]);
    expect(recordNotes(plan)).toEqual([
      "H.265 は画質の目標に届いていません (目標より 0.5 dB 低い)",
    ]);
  });

  test("手で選んだコーデックは替えない。落ちたときの順は選んだもの → ソフトウェア", () => {
    const plan = chooseRecord(
      input({ daily: 20 * 3600, manual: { av1: "software", h264: B } }),
    );
    expect(first(plan, "av1")).toEqual(["software"]);
    expect(first(plan, "h264")).toEqual([B, "software"]);
    expect(plan.codecs.find((c) => c.codec === "av1")?.manual).toBe(true);
  });

  test("「GPU を順番に使う」は GPU を 1 段にまとめて回し、そのあとにソフトウェア", () => {
    const plan = chooseRecord(
      input({
        manual: { h264: "every" },
        candidates: {
          av1: [sw(svt)],
          h264: [sw(x264), gpu(A310, a310h264), gpu(B, null)],
        },
      }),
    );
    expect(plan.codecs.find((c) => c.codec === "h264")?.order).toEqual([
      { encoder: "every", devices: [A310, B] },
      { encoder: "software", devices: [] },
    ]);
  });

  test("同じ型番の GPU は 1 つの候補で、両方のデバイスを回す。追いつくかは枚数ぶんで見る", () => {
    const both = gpu(A310, a310av1, [A310, B]);
    expect(
      encodeTime([both], { daily: 3600, cores: 22, concurrency: 30 }),
    ).toBeCloseTo(3600 / 8 / (2 * 0.8));
    const plan = chooseRecord(
      input({ candidates: { av1: [sw(svt), both] }, daily: 20 * 3600 }),
    );
    expect(plan.codecs.find((c) => c.codec === "av1")?.order[0]).toEqual({
      encoder: A310,
      devices: [A310, B],
    });
  });

  test("待ち行列が溜まったら、画質を満たすうちでいちばん速いものを先にする。手で選んだものは替えない", () => {
    const plan = chooseRecord(
      input({ pressure: true, manual: { h264: "software" } }),
    );
    expect(first(plan, "av1")).toEqual([A310, "software"]);
    expect(first(plan, "h264")).toEqual(["software"]);
  });

  test("測る前に待ち行列が溜まったら、今までの順 (GPU → ソフトウェア)", () => {
    const unmeasured = input({
      candidates: {
        av1: [sw(null), gpu(A310, null)],
        h264: [sw(null), gpu(A310, null)],
      },
      software: { av1: null, h264: null },
    });
    expect(first(chooseRecord(unmeasured), "av1")).toEqual(["software", A310]);
    expect(
      first(chooseRecord({ ...unmeasured, pressure: true }), "av1"),
    ).toEqual([A310, "software"]);
  });

  test("1 本が使うコアの数は CPU 秒で重みを付ける。GPU の 1 本で使えるコアを小さく見積もらない", () => {
    // svt-av1 (CPU 秒 30・15 コア) と A310 (CPU 秒 0.3・1 コア)。重みが無ければ平均 8 コア × 2 本 = 16 で割る
    const time = encodeTime([sw(svt), gpu(A310, a310h264)], {
      daily: 3600,
      cores: 22,
      concurrency: 2,
    });
    const weighted = (15 * 30 + 1 * 0.3) / 30.3;
    expect(time).toBeCloseTo((3600 * 30.3) / Math.min(22 * 0.8, 2 * weighted));
  });

  test("ソフトウェアだけ測れて GPU を測れなかったとき、待ち行列が溜まったら測る前の GPU を先にする", () => {
    const failed = input({
      candidates: { av1: [sw(svt), gpu(A310, null)] },
    });
    expect(first(chooseRecord(failed), "av1")).toEqual(["software", A310]);
    expect(first(chooseRecord({ ...failed, pressure: true }), "av1")).toEqual([
      A310,
      "software",
    ]);
  });

  test("選んだソフトウェアの速さが分からなくても、待ち行列が溜まったら測った速い GPU を先にする", () => {
    const noSpeed = { ...svt, speed: null };
    const plan = chooseRecord(
      input({
        pressure: true,
        candidates: { av1: [sw(noSpeed), gpu(A310, a310av1)] },
        software: { av1: noSpeed, h264: x264 },
      }),
    );
    expect(first(plan, "av1")).toEqual([A310, "software"]);
  });

  test("待ち行列が溜まっても、画質の劣る GPU には替えない", () => {
    const poorGpu = measure({ bytes: 1900, speed: 8, xpsnr: [39, 39] });
    const plan = chooseRecord(
      input({
        pressure: true,
        candidates: { av1: [sw(svt), gpu(A310, poorGpu)] },
      }),
    );
    expect(first(plan, "av1")).toEqual(["software", A310]);
  });

  test("GPU が無ければソフトウェアだけ", () => {
    const plan = chooseRecord(
      input({ candidates: { av1: [sw(svt)], h264: [sw(x264)] } }),
    );
    expect(first(plan, "av1")).toEqual(["software"]);
    expect(first(plan, "h264")).toEqual(["software"]);
  });

  test("速さが 1 つも分からなければ追いつくかは見ない", () => {
    const plan = chooseRecord(
      input({
        candidates: { av1: [sw(null)] },
        software: { av1: null, h264: null },
        daily: DAY_SECONDS,
      }),
    );
    expect(plan.need).toBeNull();
    expect(plan.behind).toBe(false);
  });
});

describe("かかる時間", () => {
  test("CPU はコア数 × 0.8 と、並べる本数 × 1 本が使うコアの数の小さいほうで割る", () => {
    // 1 時間 × CPU 秒 30 = 108000 秒。min(22 × 0.8, 2 × 15) = 17.6
    expect(
      encodeTime([sw(svt)], { daily: 3600, cores: 22, concurrency: 2 }),
    ).toBeCloseTo(108000 / 17.6);
    // 並べる本数が 1 なら 1 × 15
    expect(
      encodeTime([sw(svt)], { daily: 3600, cores: 22, concurrency: 1 }),
    ).toBeCloseTo(108000 / 15);
  });

  test("GPU はデバイスごとに 1 ÷ 速さの和を 0.8 で割り、CPU のぶんと長いほう", () => {
    expect(
      encodeTime([gpu(A310, a310av1), gpu(A310, a310h264)], {
        daily: 3600,
        cores: 22,
        concurrency: 30,
      }),
    ).toBeCloseTo((3600 / 8 + 3600 / 9) / 0.8);
  });
});

describe("ライブのエンコーダ", () => {
  test("実時間に間に合う GPU (測る前を含む) を使う", () => {
    expect(
      chooseLive({
        codec: "h264",
        gpus: [
          { device: A310, speed: 3 },
          { device: B, speed: 0.8 },
          { device: "/dev/dri/renderD130", speed: null },
        ],
        software: 5,
        manual: null,
      }),
    ).toEqual({ devices: [A310, "/dev/dri/renderD130"], slow: false });
  });

  test("間に合う GPU が無ければ、H.264 は x264、H.265 と AV1 は出さない", () => {
    const gpus = [{ device: A310, speed: 0.7 }];
    expect(
      chooseLive({ codec: "h264", gpus, software: 1.5, manual: null }),
    ).toEqual({ devices: [], slow: false });
    expect(
      chooseLive({ codec: "hevc", gpus, software: null, manual: null }),
    ).toEqual({ devices: [], slow: false });
  });

  test("x264 も間に合わなければ、いちばん速いもの (x264 の速さが無ければ GPU) にして知らせる", () => {
    const gpus = [
      { device: A310, speed: 0.7 },
      { device: B, speed: 0.9 },
    ];
    expect(
      chooseLive({ codec: "h264", gpus, software: 0.5, manual: null }),
    ).toEqual({ devices: [B], slow: true });
    expect(
      chooseLive({ codec: "h264", gpus, software: 0.95, manual: null }),
    ).toEqual({ devices: [], slow: true });
    expect(
      chooseLive({ codec: "h264", gpus, software: null, manual: null }),
    ).toEqual({ devices: [B], slow: true });
    expect(
      chooseLive({ codec: "h264", gpus: [], software: 0.5, manual: null }),
    ).toEqual({ devices: [], slow: true });
  });

  test("手で選んだものは測った結果で替えない", () => {
    const gpus = [
      { device: A310, speed: 0.5 },
      { device: B, speed: 3 },
    ];
    expect(
      chooseLive({ codec: "h264", gpus, software: 5, manual: A310 }),
    ).toEqual({ devices: [A310], slow: false });
    expect(
      chooseLive({ codec: "h264", gpus, software: 5, manual: "software" }),
    ).toEqual({ devices: [], slow: false });
    expect(
      chooseLive({ codec: "av1", gpus, software: null, manual: "every" }),
    ).toEqual({ devices: [A310, B], slow: false });
  });
});

/**
 * **本番機と同じ形の機械で、上げたあと自動になっても今の割り振り (録画は svt-av1、ライブは A310 の AV1) になる。**
 * 本番機は録画を手でソフトウェア、ライブを手で A310 にしていたが、マイグレーション 0054 で両方が自動から始まる。
 * Xeon 22 コア・32 GB・A310 1 枚 (VA-API で AV1・H.265・H.264)、録画のコーデックは AV1、並べる本数は GPU があるときの既定の 4
 */
describe("本番機と同じ形の機械", () => {
  const prod = (
    av1: RecordCandidate[],
    software: RecordInput["software"],
  ): RecordInput => ({
    codecs: ["av1", "hevc", "h264"],
    encode: ["av1"],
    candidates: { av1, hevc: [gpu(A310, null)], h264: [sw(null)] },
    software,
    manual: {},
    // 1 日 6 時間
    daily: 6 * 3600,
    cores: 22,
    limits: NO_LIMITS,
    pressure: false,
  });

  test("測る前: 録画の AV1 は svt-av1 が先、ライブの AV1 は A310", () => {
    const plan = chooseRecord(
      prod([sw(null), gpu(A310, null)], { av1: null, h264: null }),
    );
    expect(first(plan, "av1")).toEqual(["software", A310]);
    expect(
      chooseLive({
        codec: "av1",
        gpus: [{ device: A310, speed: null }],
        software: null,
        manual: null,
      }),
    ).toEqual({ devices: [A310], slow: false });
  });

  test("測ったあと: svt-av1 が A310 の AV1 より 1.7〜2.1 倍小さく、追いつくなら svt-av1。ライブは間に合う A310", () => {
    for (const ratio of [1.7, 2.1]) {
      const a310 = measure({
        bytes: 1000 * ratio,
        speed: 8,
        cpu: 0.3,
        cores: 1,
        xpsnr: [39.9, 39.95],
      });
      const plan = chooseRecord(
        prod([sw(svt), gpu(A310, a310)], { av1: svt, h264: null }),
      );
      expect(first(plan, "av1")).toEqual(["software", A310]);
      expect(plan.behind).toBe(false);
      // 6 時間 × CPU 秒 30 ÷ min(22 × 0.8, 4 × 15) で 1 日に収まる
      expect(plan.need).toBeCloseTo((6 * 3600 * 30) / 17.6);
    }
    expect(
      chooseLive({
        codec: "av1",
        gpus: [{ device: A310, speed: 2.5 }],
        software: null,
        manual: null,
      }),
    ).toEqual({ devices: [A310], slow: false });
  });
});

/**
 * **ライブのソフトウェアの AV1・H.265 を使える段と重さ** (`ladderLoads`)。速さの基準は 1.25 倍 (`SOFTWARE_LIVE_SPEED`)、
 * 重さは x264 の段 0 の CPU 秒 (`x264Unit`) との比
 */
describe("ライブのソフトウェアの段", () => {
  const GB = 1024 ** 3;
  /** 段ごとの 2 か所の行。速さと CPU 秒だけ変える */
  const rungRows = (
    rung: number,
    values: Partial<ChoiceRow & { unfit: boolean }> = {},
  ) =>
    POINTS.map((point) => ({
      ...row(point, { speed: 1.5, cpu_seconds: 2, maxrss: GB }),
      rung,
      unfit: false,
      ...values,
    }));
  const base = {
    rungs: [0, 1, 2, 3],
    points: POINTS,
    parallel: 4,
    unit: 1,
    half: 8 * GB,
    encoder: true,
  };

  test("全部の段が 1.25 倍以上なら、全部の段を CPU 秒の比の重さで使える", () => {
    const rows = [0, 1, 2, 3].flatMap((r) => rungRows(r));
    const loads = ladderLoads({ ...base, rows });
    expect([...loads.keys()].sort()).toEqual([0, 1, 2, 3]);
    expect(loads.get(0)).toEqual({ weight: 2, rss: GB });
  });

  test("1.25 倍に届かない段とそれより重い段は使わない", () => {
    const rows = [
      ...rungRows(0, { speed: 1.2 }),
      ...rungRows(1, { speed: 1.24 }),
      ...rungRows(2),
      ...rungRows(3),
    ];
    expect([...ladderLoads({ ...base, rows }).keys()]).toEqual([3, 2]);
  });

  test("軽い段が間に合わない (unfit) なら、重い段に前の合格の行が残っていても使わない", () => {
    const rows = [
      ...rungRows(0),
      ...rungRows(1),
      ...rungRows(2, { unfit: true }),
      ...rungRows(3),
    ];
    expect([...ladderLoads({ ...base, rows }).keys()]).toEqual([3]);
  });

  test("重さが並べられる本数を超える段と、maxrss がメモリの半分を超える段は使わない", () => {
    const rows = [
      ...rungRows(0, { cpu_seconds: 5 }),
      ...rungRows(1),
      ...rungRows(2),
      ...rungRows(3),
    ];
    expect(ladderLoads({ ...base, rows }).has(0)).toBe(false);
    expect(
      ladderLoads({ ...base, rows: [...rungRows(3, { maxrss: 9 * GB })] }).size,
    ).toBe(0);
  });

  test("測る前 (並べられる本数か x264 の段 0 が無い) と、ffmpeg にエンコーダが無ければどの段も使わない", () => {
    const rows = [0, 1, 2, 3].flatMap((r) => rungRows(r));
    expect(ladderLoads({ ...base, rows, parallel: null }).size).toBe(0);
    expect(ladderLoads({ ...base, rows, unit: null }).size).toBe(0);
    expect(ladderLoads({ ...base, rows, encoder: false }).size).toBe(0);
    expect(ladderLoads({ ...base, rows, encoder: null }).size).toBe(0);
  });

  test("x264 の段 0 の CPU 秒は、失敗とほかと並んで測った行を除いた平均", () => {
    const x264 = (values: Partial<ChoiceRow>, rung = 0) => ({
      ...row(300, values),
      encoder: "software",
      codec: "h264",
      rung,
    });
    expect(
      x264Unit([
        x264({ cpu_seconds: 1 }),
        x264({ cpu_seconds: 3 }),
        x264({ cpu_seconds: 9, busy: true }),
        x264({ cpu_seconds: 9, error: "x" }),
        x264({ cpu_seconds: 9 }, 2),
      ]),
    ).toBe(2);
    expect(x264Unit([])).toBeNull();
  });
});

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Held } from "./device-use";
import type { HwDevice, LiveHw } from "./hwenc";
import type { Slot } from "./live";

/**
 * **ライブのソフトウェアの AV1・H.265** (`live.softwareFits`・`liveCodec`・`rungCodec`・`holdTranscode`)。測った行を一時ファイルの DB に置き、
 * 使える段・CPU の残り・端末が再生できるコーデックで、AV1・H.265 のままにするか H.264 に替えるかを確かめる。
 * GPU は無いものとする (見立てを空のまま。`gpu` を渡すものは偽を返す)
 */
const dir = mkdtempSync(join(tmpdir(), "denpa-live-software-"));
const { config } = await import("./config");
const before = config.dbPath;
config.dbPath = join(dir, "denpa.db");
afterAll(() => {
  config.dbPath = before;
  rmSync(dir, { recursive: true, force: true });
});

const { orm } = await import("./db");
const { encodeMeasurements } = await import("./schema");
const { setEncoders, setMeasureRig } = await import("./measure-store");
const { holdUse } = await import("./device-use");
const { CPU } = await import("./encode-room");
const {
  downgradeNote,
  holdTranscode,
  liveCodec,
  liveRealtime,
  liveRungCodec,
  rungCodec,
  softwareFits,
  softwareFor,
  uhdVideoArgs,
  NO_SLOT,
} = await import("./live");
const { withFallback } = await import("./playback");

setMeasureRig("test", new Map());
setEncoders(["libx264", "libsvtav1", "libx265"]);

const POINTS = [300, 600];
const at = Date.UTC(2026, 11, 7, 3);

/** 並べられる本数 8、x264 の段 0 は CPU 1 秒。`av1`・`hevc` は段ごとの CPU 秒 (無い段は間に合わない) */
function measured(o: {
  av1: Partial<Record<0 | 1 | 2 | 3, number>>;
  hevc: Partial<Record<0 | 1 | 2 | 3, number>>;
}): void {
  orm().delete(encodeMeasurements).run();
  const base = {
    rig: "test",
    encoder: "software",
    kind: "software",
    identity: "",
    measured_at: at,
  };
  orm()
    .insert(encodeMeasurements)
    .values({
      ...base,
      purpose: "parallel",
      codec: "h264",
      point: 300,
      parallel: 8,
    })
    .run();
  for (const point of POINTS)
    orm()
      .insert(encodeMeasurements)
      .values({
        ...base,
        purpose: "live",
        codec: "h264",
        point,
        speed: 3,
        cpu_seconds: 1,
        maxrss: 100 * 1024 ** 2,
      })
      .run();
  for (const codec of ["av1", "hevc"] as const)
    for (const rung of [0, 1, 2, 3] as const) {
      const cpu = o[codec][rung];
      for (const point of POINTS)
        orm()
          .insert(encodeMeasurements)
          .values({
            ...base,
            purpose: "live",
            codec,
            rung,
            point,
            speed: cpu === undefined ? 0.8 : 1.5,
            cpu_seconds: cpu ?? 4,
            maxrss: 200 * 1024 ** 2,
            unfit: cpu === undefined,
          })
          .run();
    }
}

const noGpu = () => false;
const all = { 0: 2, 1: 1, 2: 1, 3: 0.5 };

beforeEach(() => measured({ av1: all, hevc: { 0: 3, 1: 2, 2: 1, 3: 0.5 } }));

describe("ソフトウェアで流せるか (softwareFits)", () => {
  test("測った段は使える。4K の局 (interlaced が偽) は使わない", () => {
    for (const rung of [0, 1, 2, 3] as const) {
      expect(softwareFits("av1", rung, true, [])).toBe(true);
      expect(softwareFits("hevc", rung, true, [])).toBe(true);
    }
    expect(softwareFits("av1", 0, false, [])).toBe(false);
    expect(softwareFits("hevc", 3, false, [])).toBe(false);
  });

  test("段 3 だけ間に合う機械は段 3 だけ。H.265 は同じ段で AV1 を出せるときだけ", () => {
    measured({ av1: { 3: 0.5 }, hevc: { 2: 1, 3: 0.5 } });
    expect(softwareFits("av1", 3, true, [])).toBe(true);
    expect(softwareFits("av1", 1, true, [])).toBe(false);
    expect(softwareFits("hevc", 3, true, [])).toBe(true);
    // H.265 の段 2 は間に合っても、AV1 の段 2 が無いので使わない
    expect(softwareFits("hevc", 2, true, [])).toBe(false);
  });

  test("ffmpeg にエンコーダが無ければ使わない", () => {
    setEncoders(["libx264", "libsvtav1"]);
    expect(softwareFits("hevc", 0, true, [])).toBe(false);
    expect(softwareFits("av1", 0, true, [])).toBe(true);
    setEncoders(["libx264", "libsvtav1", "libx265"]);
  });

  test("メニューと自動の並び (liveRealtime) に、段 0 で流せるソフトウェアの AV1・H.265 が入る", () => {
    expect(liveRealtime([])).toEqual(["av1", "hevc", "h264"]);
    measured({ av1: { 3: 0.5 }, hevc: { 3: 0.5 } });
    expect(liveRealtime([])).toEqual(["h264"]);
  });

  test("GPU に載るものが先で、ソフトウェアの SVT-AV1 はそのあと (issue #3615。Intel N100 の QSV)", () => {
    const n100: HwDevice = {
      path: "qsv0",
      label: "qsv0 (Intel)",
      gpu: 0,
      vaapi: [],
      rkmpp: [],
      nvenc: [],
      qsv: ["hevc", "h264"],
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
      full: ["hevc", "h264"],
    };
    // H.265 は GPU に載るので、ソフトウェアの x265 としては並べない
    expect(liveRealtime([n100])).toEqual(["hevc", "h264", "av1"]);
    // SVT-AV1 が間に合わなければ GPU のものだけ
    measured({ av1: { 3: 0.5 }, hevc: { 3: 0.5 } });
    expect(liveRealtime([n100])).toEqual(["hevc", "h264"]);
  });

  test("ソフトウェアの H.265 は、AV1 を再生できないと送ってきた端末にだけ (softwareFor)", () => {
    expect(softwareFor("hevc", 0, true, ["hevc", "h264"])).toBe(true);
    expect(softwareFor("hevc", 0, true, ["av1", "hevc", "h264"])).toBe(false);
    expect(softwareFor("hevc", 0, true, null)).toBe(false);
    expect(softwareFor("av1", 0, true, null)).toBe(true);
  });
});

/** **段 0 のコーデックを決める共通の決まり** (`liveCodec`)。WebSocket・HTTP・追っかけが同じものを通る */
describe("段 0 のコーデック (liveCodec)", () => {
  const ask = (
    codec: "av1" | "hevc",
    playable: ("av1" | "hevc" | "h264")[] | null,
    extra: Partial<Parameters<typeof liveCodec>[0]> = {},
  ) =>
    liveCodec({
      codec,
      interlaced: true,
      playable,
      room: { use: "live", except: [] },
      gpu: noGpu,
      ...extra,
    });

  test("流せて残りがあれば、ソフトウェアのまま (呼ぶ側が予約を取る)", () => {
    expect(ask("av1", ["av1", "h264"])).toEqual({
      codec: "av1",
      downgraded: null,
      software: true,
    });
    expect(ask("hevc", ["hevc", "h264"])).toEqual({
      codec: "hevc",
      downgraded: null,
      software: true,
    });
  });

  test("流せると測っていなければ H.264 (unable)", () => {
    measured({ av1: { 3: 0.5 }, hevc: { 3: 0.5 } });
    expect(ask("av1", ["av1", "h264"]).downgraded).toEqual({
      from: "av1",
      why: "unable",
    });
  });

  test("H.265 は、AV1 を再生できる端末と送ってこなかった端末には理由を付けずに H.264", () => {
    expect(ask("hevc", ["av1", "hevc", "h264"])).toEqual({
      codec: "h264",
      downgraded: null,
      software: false,
    });
    expect(ask("hevc", null).codec).toBe("h264");
    expect(ask("hevc", null).downgraded).toBeNull();
  });

  test("CPU の残りが重さに足りなければ H.264 (cpu)。止めるものを除けば足りるなら替えない", () => {
    // 並べられる本数 8 を、重さ 2 の SVT-AV1 の段 0 で埋める
    const form = { codec: "av1", rung: 0, interlaced: true };
    const held = [1, 2, 3, 4].map(() => holdUse(CPU, "live", form));
    expect(ask("av1", ["av1", "h264"]).downgraded).toEqual({
      from: "av1",
      why: "cpu",
    });
    expect(
      ask("av1", ["av1", "h264"], {
        room: { use: "live", except: [held[0]!] },
      }).codec,
    ).toBe("av1");
    // 同じものがもう動いていれば替えずに入る
    expect(ask("av1", ["av1", "h264"], { shared: () => true }).codec).toBe(
      "av1",
    );
    // H.264 を再生できない端末の AV1 は残りを見ない (今までどおり)
    expect(ask("av1", ["av1"]).codec).toBe("av1");
    for (const h of held) h.release();
  });

  test("GPU に載るものと H.264 は替えない。room を渡さなければ残りを見ない", () => {
    expect(ask("av1", null, { gpu: () => true }).software).toBe(false);
    const form = { codec: "av1", rung: 0, interlaced: true };
    const held = [1, 2, 3, 4].map(() => holdUse(CPU, "live", form));
    expect(ask("av1", ["av1", "h264"], { room: null })).toEqual({
      codec: "av1",
      downgraded: null,
      software: true,
    });
    for (const h of held) h.release();
  });
});

/** **段を下げるコーデック** (`rungCodec`)。GPU が無くても、ソフトウェアで流せて CPU に残りがあれば AV1・H.265 */
describe("段を下げるコーデック (ソフトウェア)", () => {
  test("段 3 だけ間に合う機械は、段 3 は AV1・段 1 は H.264", () => {
    measured({ av1: { 3: 0.5 }, hevc: { 3: 0.5 } });
    expect(rungCodec(["av1", "h264"], true, { rung: 3 })).toBe("av1");
    expect(rungCodec(["av1", "h264"], true, { rung: 1 })).toBe("h264");
  });

  test("CPU に残りが無ければ飛ばす。同じ段のセッションがもう動いていれば選ぶ", () => {
    const form = { codec: "av1", rung: 0, interlaced: true };
    const held = [1, 2, 3, 4].map(() => holdUse(CPU, "live", form));
    expect(rungCodec(["av1", "h264"], true, { rung: 1 })).toBe("h264");
    expect(
      rungCodec(["av1", "h264"], true, {
        rung: 1,
        shared: (codec) => codec === "av1",
      }),
    ).toBe("av1");
    for (const h of held) h.release();
  });

  test("ソフトウェアの H.265 は AV1 を再生できないと送ってきた端末だけ。4K の局は x264", () => {
    expect(rungCodec(["hevc", "h264"], true, { rung: 2 })).toBe("hevc");
    expect(rungCodec(["hevc", "h264"], true, { rung: 2, stated: null })).toBe(
      "h264",
    );
    expect(liveRungCodec(["av1", "h264"], "hevc", { rung: 2 })).toBe("h264");
  });

  test("枠はソフトウェアで送ってよいときだけ CPU に取る", () => {
    expect(holdTranscode("hevc", 1, true, null)).toBeNull();
    const slot = holdTranscode("hevc", 1, true, ["hevc", "h264"]);
    expect(slot?.place).toBe(CPU);
    expect(slot?.own?.usage.load?.weight).toBe(2);
    slot?.release();
  });
});

/** **GPU が失敗したときのソフトウェアへの切り替え** (`playback.withFallback` の `gate`)。段を下げた AV1・H.265 は CPU の残りを見る */
describe("GPU が失敗したときの切り替え", () => {
  const hw = {
    way: { device: "/dev/dri/renderD128", kind: "vaapi" as const },
    full: false,
  };
  /** 枠を取ったときに GPU を選んだ枠 (数えている場所は CPU の外) */
  const gpuSlot = (own: Held | null = null): Slot => ({
    ...NO_SLOT,
    held: true,
    place: hw.way.device,
    hw,
    own,
  });
  const build = (h: LiveHw | null) => ({ argv: [h === null ? "cpu" : "gpu"] });

  test("CPU に残りがあれば移る。無ければ移らない (自分の枠は残りに数えない)", () => {
    const [gpu, cpu] = withFallback("hevc", true, build, 1, gpuSlot(), [
      "hevc",
      "h264",
    ]);
    expect(gpu?.gaveUp).toBeDefined();
    expect(cpu?.gate?.()).toBe(true);
    // 並べられる本数 8 を、重さ 2 の SVT-AV1 の段 0 で埋める
    const form = { codec: "av1", rung: 0, interlaced: true };
    const held = [1, 2, 3, 4].map(() => holdUse(CPU, "live", form));
    expect(cpu?.gate?.()).toBe(false);
    // 自分の枠 (段を下げた変換) が CPU で数えられていれば、それを除いて見る
    const own = held[0]!;
    const [, mine] = withFallback("hevc", true, build, 1, gpuSlot(own), [
      "hevc",
      "h264",
    ]);
    expect(mine?.gate?.()).toBe(true);
    for (const h of held) h.release();
  });

  test("ソフトウェアで送ってはいけないものは移らない。段 0 の AV1 は今のとおり残りを見ずに移る", () => {
    expect(
      withFallback("hevc", true, build, 1, gpuSlot(), ["av1", "hevc", "h264"]),
    ).toHaveLength(1);
    const form = { codec: "av1", rung: 0, interlaced: true };
    const held = [1, 2, 3, 4].map(() => holdUse(CPU, "live", form));
    const [, cpu] = withFallback("av1", true, build, 0, gpuSlot(), null);
    expect(cpu).toBeDefined();
    expect(cpu?.gate).toBeUndefined();
    for (const h of held) h.release();
  });
});

describe("4K の局と断り書き", () => {
  test("4K の局の段 1〜3 の AV1 は AV1 のまま (x264 にしない)", () => {
    for (const rung of [1, 2, 3] as const) {
      const args = uhdVideoArgs("av1", null, rung, false).encoder.join(" ");
      expect(args).toContain("libsvtav1");
      expect(args).not.toContain("libx264");
    }
    expect(uhdVideoArgs("h264", null, 2, false).encoder).toContain("libx264");
  });

  test("H.264 に替えた理由ごとの断り書き (downgradeNote)", () => {
    expect(downgradeNote({ from: "av1", why: "unable" })).toBe(
      "サーバでは AV1 を実時間でエンコードできないため、H.264 に切り替えました",
    );
    expect(downgradeNote({ from: "hevc", why: "unable" })).toBe(
      "サーバでは H.265 を実時間でエンコードできないため、H.264 に切り替えました",
    );
    expect(downgradeNote({ from: "av1", why: "cpu" })).toBe(
      "サーバの CPU に空きが無いため、H.264 に切り替えました",
    );
    expect(downgradeNote({ from: "hevc", why: "record" })).toBe(
      "録画のエンコードを先にするため、H.264 に切り替えました",
    );
  });
});

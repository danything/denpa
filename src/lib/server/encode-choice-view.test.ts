import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * **設定の「詳しく」のライブの候補** (`encode-choice.choiceView` の `live`・`liveDetail`)。GPU は無いものとし、
 * ソフトウェアの SVT-AV1・x265 を段ごとに測った行を一時ファイルの DB に置く
 */
const dir = mkdtempSync(join(tmpdir(), "denpa-choice-view-"));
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
const { choiceView } = await import("./encode-choice");

setMeasureRig("test", new Map());

const base = {
  rig: "test",
  encoder: "software",
  kind: "software",
  identity: "",
  measured_at: Date.UTC(2026, 11, 7, 3),
};

/** 並べられる本数 8、x264 の段 0 は CPU 1 秒。`av1`・`hevc` は段ごとの速さ (無い段は測っていない、0.8 は間に合わない) */
function measured(o: {
  av1: Partial<Record<0 | 1 | 2 | 3, number>>;
  hevc: Partial<Record<0 | 1 | 2 | 3, number>>;
  /** 段 0 の行に付ける印 (失敗した・ほかと並んで測った) */
  mark?: "error" | "busy";
}): void {
  orm().delete(encodeMeasurements).run();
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
  for (const point of [300, 600]) {
    orm()
      .insert(encodeMeasurements)
      .values({
        ...base,
        purpose: "live",
        codec: "h264",
        point,
        speed: 3,
        cpu_seconds: 1,
      })
      .run();
    for (const codec of ["av1", "hevc"] as const)
      for (const rung of [0, 1, 2, 3] as const) {
        const speed = o[codec][rung];
        if (speed === undefined) continue;
        orm()
          .insert(encodeMeasurements)
          .values({
            ...base,
            purpose: "live",
            codec,
            rung,
            point,
            speed,
            cpu_seconds: 2,
            maxrss: 200 * 1024 ** 2,
            unfit: speed < 1.25,
            busy: rung === 0 && o.mark === "busy",
            error:
              rung === 0 && o.mark === "error" ? "ffmpeg が終了しました" : null,
          })
          .run();
      }
  }
}

const softwareRow = (codec: "av1" | "hevc") =>
  choiceView(null)
    .liveDetail.find((part) => part.codec === codec)
    ?.rows.find((row) => row.label.startsWith("ソフトウェア"));

beforeEach(() => setEncoders(["libx264", "libsvtav1", "libx265"]));

describe("ライブのソフトウェアの AV1・H.265", () => {
  test("全部の段が間に合えば「ソフトウェア」。速さは軽い段から並べる", () => {
    measured({
      av1: { 3: 2.8, 2: 1.9, 1: 1.5, 0: 1.3 },
      hevc: { 3: 3, 2: 2, 1: 1.6, 0: 1.4 },
    });
    const view = choiceView(null);
    expect(view.live.av1).toBe("ソフトウェア");
    expect(view.live.hevc).toBe("ソフトウェア");
    expect(softwareRow("av1")).toMatchObject({
      label: "ソフトウェア (SVT-AV1)",
      speed: "360p 2.8 倍速・540p 1.9 倍速・720p 1.5 倍速・1080p 1.3 倍速",
      note: "1080p まで間に合います",
    });
    expect(softwareRow("hevc")?.label).toBe("ソフトウェア (x265)");
  });

  test("段 1〜3 だけ間に合えば「ソフトウェア (720p まで)」。間に合わない段で止める", () => {
    measured({ av1: { 3: 2.8, 2: 1.9, 1: 1.5, 0: 0.8 }, hevc: {} });
    expect(choiceView(null).live.av1).toBe("ソフトウェア (720p まで)");
    expect(softwareRow("av1")).toMatchObject({
      speed: "360p 2.8 倍速・540p 1.9 倍速・720p 1.5 倍速・1080p 間に合わない",
      note: "720p まで間に合います",
    });
  });

  test("どの段も間に合わなければ「使わない」。測っていなければそう書く", () => {
    measured({ av1: { 3: 0.8 }, hevc: {} });
    expect(choiceView(null).live.av1).toBe("使わない");
    expect(softwareRow("av1")).toMatchObject({
      speed: "360p 間に合わない",
      note: "360p でも間に合いません",
    });
    expect(softwareRow("hevc")?.note).toBe("まだ測っていません");
  });

  test("x265 が間に合っても、同じ段で AV1 を出せなければ H.265 は使わない", () => {
    measured({ av1: { 3: 0.8 }, hevc: { 3: 3, 2: 2, 1: 1.6, 0: 1.4 } });
    expect(choiceView(null).live.hevc).toBe("使わない");
    expect(softwareRow("hevc")?.note).toBe("AV1 を出せないため使いません");
  });

  test("段 0 の失敗した行・並んで測った行は「間に合わない」にせず、そう書く", () => {
    const fine = { 3: 2.8, 2: 1.9, 1: 1.5, 0: 1.3 };
    measured({ av1: fine, hevc: {}, mark: "error" });
    expect(choiceView(null).live.av1).toBe("ソフトウェア (720p まで)");
    expect(softwareRow("av1")?.speed).toBe(
      "360p 2.8 倍速・540p 1.9 倍速・720p 1.5 倍速・1080p 測るのに失敗しました",
    );
    measured({ av1: fine, hevc: {}, mark: "busy" });
    expect(softwareRow("av1")?.speed).toBe(
      "360p 2.8 倍速・540p 1.9 倍速・720p 1.5 倍速・1080p 測っています",
    );
  });

  test("いちばん軽い段で止めたときは、理由の欄も速さの欄と同じ文にする", () => {
    measured({ av1: { 3: 2.8 }, hevc: {} });
    orm()
      .update(encodeMeasurements)
      .set({ error: "ffmpeg が終了しました" })
      .run();
    expect(softwareRow("av1")).toMatchObject({
      speed: "360p 測るのに失敗しました",
      note: "測るのに失敗しました",
    });
    measured({ av1: { 3: 2.8 }, hevc: {} });
    orm().update(encodeMeasurements).set({ busy: true }).run();
    expect(softwareRow("av1")).toMatchObject({
      speed: "360p 測っています",
      note: "測っています",
    });
  });

  test("まだ測っていない段は何も書かずに止める", () => {
    measured({ av1: { 3: 2.8, 2: 1.9 }, hevc: {} });
    expect(softwareRow("av1")?.speed).toBe("360p 2.8 倍速・540p 1.9 倍速");
  });

  test("速さが足りてもメモリが足りなければ、その理由を書く", () => {
    measured({ av1: { 3: 2.8, 2: 1.9, 1: 1.5, 0: 1.3 }, hevc: {} });
    orm()
      .update(encodeMeasurements)
      .set({ maxrss: 1024 ** 5 })
      .run();
    expect(choiceView(null).live.av1).toBe("使わない");
    expect(softwareRow("av1")?.note).toBe(
      "CPU かメモリが足りないため使いません",
    );
  });

  test("エンコーダの一覧をまだ読んでいなければ行を出さない", () => {
    setEncoders(null);
    measured({ av1: { 3: 2.8 }, hevc: {} });
    expect(softwareRow("av1")).toBeUndefined();
  });

  test("ffmpeg にエンコーダが無ければ行を出さない", () => {
    setEncoders(["libx264", "libsvtav1"]);
    measured({ av1: { 3: 2.8 }, hevc: { 3: 3 } });
    const view = choiceView(null);
    expect(view.liveDetail.some((part) => part.codec === "hevc")).toBe(false);
    expect(softwareRow("av1")).toBeDefined();
  });
});

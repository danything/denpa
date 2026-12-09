import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * **どの形式で観るかの決まり** (`viewing.ts`)。家の中かはリクエストの名前で決め、開いたときの局と
 * 先回りする形式 (`live.warm`) は選択と家の中かから決める。DB は一時ファイルへ
 */
const dir = mkdtempSync(join(tmpdir(), "denpa-viewing-"));
const { config } = await import("./config");
const before = config.dbPath;
config.dbPath = join(dir, "denpa.db");
afterAll(() => {
  config.dbPath = before;
  rmSync(dir, { recursive: true, force: true });
});

const { saveSettings } = await import("./settings");
const { audioArgs } = await import("./live");
const {
  askedFormat,
  autoFormat,
  liveAudioOnly,
  liveStart,
  parseFormats,
  readKept,
  viewingOptions,
  warmFormat,
} = await import("./viewing");

/** GPU で AV1・H.265・H.264 をライブにエンコードできるサーバの並び (`liveRealtime`) */
const gpu3 = ["av1", "hevc", "h264"] as const;

describe("観るときの決まり (画面の load と GET /api/playback/options)", () => {
  test("設定が無ければ、外の名前は外・家の中のアドレスは家の中。GPU が無ければその場でエンコードできるのは H.264 だけで、AV1 と H.265 を外させる", () => {
    expect(
      viewingOptions(
        new URL("https://dp.example.com/live"),
        ["h264"],
        ["h264"],
      ),
    ).toEqual({
      indoor: false,
      liveCodecs: ["h264"],
      hidden: ["av1", "hevc"],
      hevc: false,
      uhdCodecs: ["h264"],
      uhdHidden: ["av1", "hevc"],
    });
    expect(
      viewingOptions(new URL("http://192.168.1.20:3000/"), ["h264"], ["h264"]),
    ).toEqual({
      indoor: true,
      liveCodecs: ["h264"],
      hidden: ["av1", "hevc"],
      hevc: false,
      uhdCodecs: ["h264"],
      uhdHidden: ["av1", "hevc"],
    });
  });

  test("家の中の名前に載せた名前は家の中", () => {
    saveSettings({ indoorHosts: ["dp.l.example.com"] });
    expect(
      viewingOptions(new URL("https://dp.l.example.com/live"), ["h264"]).indoor,
    ).toBe(true);
    // 同じ家でも、外の名前で開けば外
    expect(viewingOptions(new URL("https://dp.example.com/live")).indoor).toBe(
      false,
    );
    saveSettings({ indoorHosts: [] });
  });

  test("GPU で H.265 と H.264 をエンコードできれば H.265 を出せて、テレビのアプリには AV1 と H.264 を外させる", () => {
    expect(
      viewingOptions(
        new URL("https://dp.example.com/live"),
        ["hevc", "h264"],
        ["h264"],
      ),
    ).toEqual({
      indoor: false,
      liveCodecs: ["hevc", "h264"],
      hidden: ["av1", "h264"],
      hevc: true,
      uhdCodecs: ["h264"],
      uhdHidden: ["av1", "hevc"],
    });
  });

  test("GPU で AV1 もエンコードできれば、テレビのアプリには H.265 と H.264 を外させる", () => {
    const options = viewingOptions(new URL("https://dp.example.com/live"), [
      "av1",
      "hevc",
      "h264",
    ]);
    expect(options.hidden).toEqual(["hevc", "h264"]);
    expect(options.hevc).toBe(true);
  });

  test("4K の局の並びは別に渡す。GPU に載る AV1 があればテレビのアプリの 4K の局のメニューから H.265 と H.264 を外させる", () => {
    const options = viewingOptions(
      new URL("https://dp.example.com/live"),
      ["av1", "hevc", "h264"],
      ["av1", "h264"],
    );
    expect(options.uhdCodecs).toEqual(["av1", "h264"]);
    expect(options.uhdHidden).toEqual(["hevc", "h264"]);
  });
});

describe("前回の局と選択の控え (cookie)", () => {
  const cookie = (value: unknown) => JSON.stringify(value);

  test("局・音声・選択を読む", () => {
    expect(
      readKept(
        cookie({
          channelType: "GR",
          channel: "27",
          serviceId: 1,
          audio: "1:main",
          choice: "raw",
        }),
      ),
    ).toEqual({
      serviceId: 1,
      channelType: "GR",
      channel: "27",
      audio: "1:main",
      choice: "raw",
    });
  });

  test("前の形式 (codec・raw だけ) は選択を読まずに自動。壊れていても自動", () => {
    expect(
      readKept(
        cookie({ channelType: "GR", channel: "27", codec: "av1", raw: true }),
      ),
    ).toEqual({ channelType: "GR", channel: "27", choice: "auto" });
    expect(readKept("{")).toEqual({ choice: "auto" });
    expect(readKept(undefined)).toEqual({ choice: "auto" });
  });

  test("エンコードするものの選択は、いまその場でエンコードできるときだけ読み、できなければ自動", () => {
    expect(readKept(cookie({ choice: "h264" })).choice).toBe("h264");
    expect(readKept(cookie({ choice: "hevc" }), ["hevc", "h264"]).choice).toBe(
      "hevc",
    );
    expect(readKept(cookie({ choice: "hevc" }), ["h264"]).choice).toBe("auto");
    expect(readKept(cookie({ choice: "av1" }), ["hevc", "h264"]).choice).toBe(
      "auto",
    );
    expect(readKept(cookie({ choice: "raw" }), ["h264"]).choice).toBe("raw");
    // GPU が先の並び (Intel N100) でも、選んでいた H.264 はそのまま (issue #3615)
    expect(
      readKept(cookie({ choice: "h264" }), ["hevc", "h264", "av1"]).choice,
    ).toBe("h264");
  });
});

describe("開いたときに先回りする形式と局", () => {
  const channels = [
    { id: 10, type: "GR", channel: "27" },
    { id: 20, type: "BS", channel: "BS01_0" },
  ];

  test("自動なら家の中は MPEG-2、外は AV1。選んだものは場所によらずそれ", () => {
    expect(warmFormat("auto", true)).toBe("raw");
    expect(warmFormat("auto", false, "mpeg2", gpu3)).toBe("av1");
    // AV1 をその場でエンコードできなければ、外の先回りも H.265 か H.264
    expect(warmFormat("auto", false, "mpeg2", ["hevc", "h264"])).toBe("hevc");
    expect(warmFormat("auto", false, "mpeg2", ["h264"])).toBe("h264");
    // GPU で H.265・H.264、ソフトウェアの SVT-AV1 も間に合うサーバ (Intel N100) は、外も GPU の H.265 (issue #3615)
    expect(warmFormat("auto", false, "mpeg2", ["hevc", "h264", "av1"])).toBe(
      "hevc",
    );
    expect(warmFormat("auto", true, "mpeg2", ["hevc", "h264", "av1"])).toBe(
      "raw",
    );
    expect(warmFormat("av1", true)).toBe("av1");
    expect(warmFormat("raw", false)).toBe("raw");
  });

  test("前回の局を音声ごと開き、形式は選択と場所から", () => {
    const kept = {
      channelType: "BS",
      channel: "BS01_0",
      audio: "1:sub",
      choice: "auto" as const,
    };
    expect(liveStart(channels, NaN, kept, true)).toEqual({
      channelType: "BS",
      channel: "BS01_0",
      serviceId: 20,
      audio: "1:sub",
      raw: true,
    });
    expect(liveStart(channels, NaN, kept, false, gpu3)).toEqual({
      channelType: "BS",
      channel: "BS01_0",
      serviceId: 20,
      audio: "1:sub",
      codec: "av1",
    });
  });

  test("前回の局は局の ID で探す (同じチャンネルのサブチャンネル)。無い ID ならチャンネルで探す", () => {
    const sub = [
      { id: 30, type: "GR", channel: "16" },
      { id: 31, type: "GR", channel: "16" },
    ];
    const kept = {
      serviceId: 31,
      channelType: "GR",
      channel: "16",
      choice: "av1" as const,
    };
    expect(liveStart(sub, NaN, kept, true)?.serviceId).toBe(31);
    expect(
      liveStart(sub, NaN, { ...kept, serviceId: 99 }, true)?.serviceId,
    ).toBe(30);
  });

  test("名指しの局が先。音声の控えは前回の局のときだけ。無い局なら一覧の先頭", () => {
    const kept = {
      channelType: "BS",
      channel: "BS01_0",
      audio: "1:sub",
      choice: "av1" as const,
    };
    expect(liveStart(channels, 10, kept, true)).toEqual({
      channelType: "GR",
      channel: "27",
      serviceId: 10,
      codec: "av1",
    });
    expect(
      liveStart(channels, NaN, { choice: "auto", channel: "99" }, false, gpu3),
    ).toEqual({
      channelType: "GR",
      channel: "27",
      serviceId: 10,
      codec: "av1",
    });
    expect(liveStart([], NaN, { choice: "auto" }, true)).toBeNull();
  });
});

describe("形式をサーバに選ばせる (codec=auto)", () => {
  /** GPU が無い (段を下げるならソフトウェアの H.264) */
  const noGpu = () => null;
  /** どれも GPU でエンコードできる */
  const gpu = () => ({ kind: "test" }) as never;

  test("playable を省けば H.264 だけ。決まっていない値は捨て、何も残らなければ null", () => {
    expect(parseFormats(null)).toEqual(["h264"]);
    expect(parseFormats("raw,av1,vp9,av1")).toEqual(["raw", "av1"]);
    expect(parseFormats("")).toBeNull();
    expect(parseFormats("vp9,mpeg2")).toBeNull();
  });

  test("家の中は MPEG-2 → H.264 → AV1 → H.265、外は AV1 → H.265 → H.264", () => {
    const all = ["raw", "av1", "hevc", "h264"] as const;
    const base = {
      scene: "live" as const,
      rung: 0 as const,
      live: ["av1", "hevc", "h264"] as const,
    };
    expect(autoFormat({ ...base, formats: all, indoor: true })).toBe("raw");
    expect(autoFormat({ ...base, formats: all, indoor: false })).toBe("av1");
    expect(
      autoFormat({ ...base, formats: ["hevc", "h264"], indoor: false }),
    ).toBe("hevc");
    expect(autoFormat({ ...base, formats: ["raw", "av1"], indoor: true })).toBe(
      "raw",
    );
    // 外の並びに放送のままは無い
    expect(autoFormat({ ...base, formats: ["raw"], indoor: false })).toBeNull();
    // GPU が先の並び (Intel N100) なら、外は AV1 を再生できる端末にも GPU の H.265 (issue #3615)
    const n100 = { ...base, live: ["hevc", "h264", "av1"] as const };
    expect(autoFormat({ ...n100, formats: all, indoor: false })).toBe("hevc");
    expect(
      autoFormat({ ...n100, formats: ["raw", "av1", "h264"], indoor: false }),
    ).toBe("h264");
    expect(autoFormat({ ...n100, formats: ["av1"], indoor: false })).toBe(
      "av1",
    );
  });

  test("H.265 はライブでその場でエンコードできるとき (`live` にあるとき) だけ。追っかけでは出さない", () => {
    const formats = ["hevc", "h264"] as const;
    expect(
      autoFormat({
        scene: "live",
        formats,
        indoor: false,
        rung: 0,
        live: ["av1", "h264"],
      }),
    ).toBe("h264");
    expect(
      autoFormat({
        scene: "chase",
        formats,
        indoor: false,
        rung: 0,
        live: ["av1", "hevc", "h264"],
      }),
    ).toBe("h264");
    expect(
      autoFormat({
        scene: "chase",
        formats: ["hevc"],
        indoor: false,
        rung: 0,
        live: ["av1", "hevc", "h264"],
      }),
    ).toBeNull();
  });

  test("段を下げるなら rungCodec。放送のままは外し、H.264 を再生できない端末には選ばない", () => {
    const base = { scene: "live" as const, indoor: true, rung: 2 as const };
    expect(
      autoFormat({ ...base, formats: ["raw", "av1", "h264"], pick: gpu }),
    ).toBe("av1");
    expect(autoFormat({ ...base, formats: ["raw", "h264"], pick: noGpu })).toBe(
      "h264",
    );
    expect(autoFormat({ ...base, formats: ["raw", "av1"], pick: noGpu })).toBe(
      null,
    );
  });

  test("HTTP の live・chase の codec と段 (askedFormat)", () => {
    const at = (query: string) => new URL(`http://192.168.1.20/x?${query}`);
    const outside = (query: string) =>
      new URL(`https://dp.example.com/x?${query}`);
    expect(askedFormat(at("codec=auto&playable=raw,h264"), "live")).toEqual({
      codec: "raw",
      rung: 0,
    });
    expect(
      askedFormat(outside("codec=auto&playable=raw,h264,av1"), "chase", {
        live: ["av1", "hevc", "h264"],
      }),
    ).toEqual({ codec: "av1", rung: 0 });
    expect(askedFormat(at("codec=auto"), "live")).toEqual({
      codec: "h264",
      rung: 0,
    });
    expect(askedFormat(at("codec=auto&playable="), "live")).toBeNull();
    expect(
      askedFormat(at("codec=auto&playable=raw,h264&rung=1"), "live", {
        pick: noGpu,
      }),
    ).toEqual({ codec: "h264", rung: 1 });
    // 明示の codec は今までどおり。ライブの H.265 は出せなければ H.264
    expect(askedFormat(at("codec=raw&rung=2"), "live")).toEqual({
      codec: "raw",
      rung: 0,
    });
    expect(askedFormat(at("codec=hevc"), "live", { hevc: true })).toEqual({
      codec: "hevc",
      rung: 0,
    });
    expect(askedFormat(at("codec=hevc"), "live", { hevc: false })).toEqual({
      codec: "h264",
      rung: 0,
    });
    expect(askedFormat(at("codec=hevc"), "chase", { hevc: true })).toEqual({
      codec: "h264",
      rung: 0,
    });
    expect(askedFormat(at(""), "chase")).toEqual({ codec: "h264", rung: 0 });
  });

  test("HTTP のライブの音声だけは段を保つ (liveAudioOnly)。WebSocket の codec: audio と同じく音声だけを 96k に下げる", () => {
    const at = (query: string) => new URL(`http://192.168.1.20/x?${query}`);
    expect(liveAudioOnly(at("audio=only&rung=2&codec=av1"))).toEqual({
      codec: "audio",
      rung: 2,
    });
    expect(liveAudioOnly(at("audio=only"))).toEqual({
      codec: "audio",
      rung: 0,
    });
    expect(liveAudioOnly(at("audio=0:sub&rung=2"))).toBeNull();
    expect(audioArgs("audio", 2).join(" ")).toContain("-b:a 96k");
    expect(audioArgs("audio", 0).join(" ")).toContain("-b:a 256k");
  });
});

/** **4K の局** (`broadcast` が `hevc`。TLV と、TS で送る局)。放送のままは HEVC の詰め替えで、GPU は要らない。`raw` (MPEG-2 の TS) は自動の候補にしない */
describe("4K の局の形式", () => {
  const at = (query: string) => new URL(`http://192.168.1.20/x?${query}`);
  const outside = (query: string) =>
    new URL(`https://dp.example.com/x?${query}`);
  const noGpu = () => null;

  test("自動は家の中が HEVC → H.264 → AV1、外が AV1 → H.264。GPU が無くても HEVC (詰め替え)", () => {
    const base = {
      scene: "live" as const,
      rung: 0 as const,
      live: ["av1", "h264"] as const,
      broadcast: "hevc" as const,
    };
    const all = ["raw", "av1", "hevc", "h264"] as const;
    expect(autoFormat({ ...base, formats: all, indoor: true })).toBe("hevc");
    expect(autoFormat({ ...base, formats: all, indoor: false })).toBe("av1");
    expect(
      autoFormat({ ...base, formats: ["raw", "h264"], indoor: true }),
    ).toBe("h264");
    expect(
      autoFormat({ ...base, formats: ["hevc", "h264"], indoor: false }),
    ).toBe("h264");
  });

  test("HTTP の codec。hevc は GPU が無くても詰め替え、段を下げるなら H.265 を外して選ぶ", () => {
    const tlv = (url: URL) =>
      askedFormat(url, "live", { hevc: false, pick: noGpu }, "hevc");
    expect(tlv(at("codec=hevc"))).toEqual({ codec: "hevc", rung: 0 });
    expect(tlv(at("codec=raw"))).toEqual({ codec: "raw", rung: 0 });
    expect(tlv(at("codec=auto&playable=hevc,h264"))).toEqual({
      codec: "hevc",
      rung: 0,
    });
    expect(tlv(outside("codec=auto&playable=hevc,h264"))).toEqual({
      codec: "h264",
      rung: 0,
    });
    expect(tlv(at("codec=hevc&rung=2&playable=hevc,h264"))).toEqual({
      codec: "h264",
      rung: 2,
    });
    expect(tlv(at("codec=auto&rung=1&playable=hevc"))).toBeNull();
  });

  test("先回りは、放送のままを選んでいれば・家の中の自動なら HEVC の詰め替え", () => {
    expect(warmFormat("raw", false, "hevc")).toBe("hevc");
    expect(warmFormat("auto", true, "hevc")).toBe("hevc");
    expect(warmFormat("auto", false, "hevc", gpu3)).toBe("av1");
    // 4K の局では H.265 にエンコードしないので、選んでいた H.265 は自動 (家の中は詰め替え、外は AV1)
    expect(warmFormat("hevc", true, "hevc")).toBe("hevc");
    expect(warmFormat("hevc", false, "hevc", gpu3)).toBe("av1");
    expect(warmFormat("h264", false, "hevc")).toBe("h264");
    expect(
      liveStart(
        [{ id: 30, type: "CATV", channel: "QC28", broadcast: "hevc" }],
        NaN,
        { choice: "auto" },
        true,
      ),
    ).toEqual({
      channelType: "CATV",
      channel: "QC28",
      serviceId: 30,
      codec: "hevc",
      broadcast: "hevc",
    });
  });
});

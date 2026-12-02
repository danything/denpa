import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { config } = await import("./config");
config.dbPath = join(
  mkdtempSync(join(tmpdir(), "denpa-settings-")),
  "denpa.db",
);

const { normalizePostalCode, parseCodecs, saveSettings, settings, store } =
  await import("./settings");

/*
 * **コーデックは複数選べる。** 両方選ぶと 1 本の録画を AV1 と H.264 でエンコードする
 * (`server/encoder.ts`)。カンマ区切りで持ち、1 つだけの古い値も読める。
 */
describe("コーデックの選択", () => {
  test("両方選べる。AV1 を先頭に寄せる", () => {
    // 主 (`library_path`) を AV1 にするので、書いた順に関わらず AV1 が先
    expect(parseCodecs("av1,h264")).toEqual(["av1", "h264"]);
    expect(parseCodecs("h264,av1")).toEqual(["av1", "h264"]);
  });

  test("1 つだけの古い値もそのまま読める", () => {
    expect(parseCodecs("av1")).toEqual(["av1"]);
    expect(parseCodecs("h264")).toEqual(["h264"]);
  });

  test("none や空は「エンコードしない」= 空の一覧", () => {
    expect(parseCodecs("none")).toEqual([]);
    expect(parseCodecs("")).toEqual([]);
  });

  test("知らない値は捨てる", () => {
    expect(parseCodecs("av1,vp9")).toEqual(["av1"]);
  });

  test("選んだ一覧で書き、主とエンコードするかは読むときに決まる", () => {
    expect(saveSettings({ codecs: ["av1", "h264"] })).toMatchObject({
      codec: "av1",
      codecs: ["av1", "h264"],
      encode: true,
    });
    expect(saveSettings({ codecs: [] })).toMatchObject({
      codec: "none",
      codecs: [],
      encode: false,
    });
  });
});

/*
 * **郵便番号は、7 桁揃っていなければ入れないほうがよい。**
 *
 * 放送のアプリはこれを読んで天気や地域のニュースの場所を決める
 * (`nvram://receiverinfo/zipcode`)。途中まで入った番号を渡すと
 * 「入っているが違う場所」として扱われるので、**空のほうがまだ分かる**。
 */
describe("郵便番号", () => {
  test("数字 7 桁はそのまま", () => {
    expect(normalizePostalCode("1000001")).toBe("1000001");
  });

  test("ハイフン付きでも同じに読む", () => {
    expect(normalizePostalCode("100-0001")).toBe("1000001");
    // 全角や空白を混ぜても、数字だけ取り出せば同じ
    expect(normalizePostalCode(" 100 - 0001 ")).toBe("1000001");
  });

  test("7 桁でなければ空にする", () => {
    expect(normalizePostalCode("100")).toBe("");
    expect(normalizePostalCode("10000012")).toBe("");
    expect(normalizePostalCode("")).toBe("");
    // 数字が 1 つも無いものも同じ
    expect(normalizePostalCode("とうきょう")).toBe("");
  });
});

/*
 * **都道府県は郵便番号と同じくサーバに置く。** 番号は ARIB の県域 (`#lib/prefecture.js`)。
 * 入れるまでは 255 (未設定) で、放送のアプリには「設定されていない」と見える。
 */
describe("都道府県の保存", () => {
  test("入れるまでは未設定 (255)", () => {
    expect(settings().prefecture).toBe(255);
  });

  test("保存した番号を読み返す。未設定にも戻せる", () => {
    expect(saveSettings({ prefecture: 14 }).prefecture).toBe(14);
    expect(settings().prefecture).toBe(14);
    expect(saveSettings({ prefecture: 255 }).prefecture).toBe(255);
  });

  test("置き場に表に無い値があっても未設定として読む", () => {
    saveSettings({ prefecture: 99 });
    expect(settings().prefecture).toBe(255);
  });
});

/*
 * **GPU のエンコーダは録画 (`hwAllow`) とライブ (`liveHwAllow`) で別々に持つ。** 持ち方は同じで、
 * 片方を保存してももう片方は変わらない。壊れた値は空 (= 全部よい) と読む
 */
describe("録画とライブのエンコーダ", () => {
  const device = "/dev/dri/renderD128";

  test("入れるまではどちらも空 (全部よい)", () => {
    expect(settings().hwAllow).toEqual({});
    expect(settings().liveHwAllow).toEqual({});
  });

  test("別々に保存して読み返す", () => {
    saveSettings({
      hwAllow: {
        [device]: {
          vaapi: ["av1"],
          rkmpp: [],
          nvenc: [],
          qsv: [],
          amf: [],
          videotoolbox: [],
          mediacodec: [],
          v4l2m2m: [],
        },
      },
    });
    saveSettings({
      liveHwAllow: {
        [device]: {
          vaapi: ["h264"],
          rkmpp: [],
          nvenc: [],
          qsv: [],
          amf: [],
          videotoolbox: [],
          mediacodec: [],
          v4l2m2m: [],
        },
      },
    });
    expect(settings().hwAllow[device]?.vaapi).toEqual(["av1"]);
    expect(settings().liveHwAllow[device]?.vaapi).toEqual(["h264"]);
  });

  test("壊れた値は空として読む", () => {
    store("liveHwAllow", "{");
    expect(settings().liveHwAllow).toEqual({});
  });
});

/** **`settings()` は設定の表を 1 回のクエリで読む** (`SETTING_KEYS`)。どのキーも書いた値が返り、設定でない控えは混ざらない */
describe("設定をまとめて読む", () => {
  test("どのキーも書いた値を読み、設定でない控えは読まない", () => {
    store("codec", "h264");
    store("keepOriginal", "true");
    store("postalCode", "1234567");
    store("prefecture", "14");
    store("bmlNetwork", "false");
    store("transcodeLimit", "3");
    store("jikkyo", "true");
    store("jikkyoNg", JSON.stringify(["ネタバレ"]));
    store("indoorHosts", JSON.stringify(["nas.lan"]));
    store("recordLogo", "true");
    // 画面の設定でない控え (`stored` で読むもの)
    store("satellite-lineup", "BS");
    expect(settings()).toMatchObject({
      codec: "h264",
      codecs: ["h264"],
      encode: true,
      keepOriginal: true,
      postalCode: "1234567",
      prefecture: 14,
      bmlNetwork: false,
      transcodeLimit: 3,
      jikkyo: true,
      jikkyoNg: ["ネタバレ"],
      indoorHosts: ["nas.lan"],
      recordLogo: true,
    });
    expect(Object.keys(settings())).not.toContain("satellite-lineup");
  });
});

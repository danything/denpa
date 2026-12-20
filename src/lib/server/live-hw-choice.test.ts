import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";

import type { HwDevice } from "./hwenc";

/**
 * **GPU のエンコーダは録画とライブで別々** (`settings().liveHwChoice`)。ライブ・追っかけ・その場の変換
 * (`live.pickLiveHw`。`playback.ts` の `withFallback` もこれを呼ぶ) と、その場の変換の本数の見立て
 * (`transcode.gpuReady`) はライブの選択だけを見て、録画の選択 (`hwChoice`) は見ない。
 * 測った結果が無いので、自動は測る前の動作 (使える GPU を全部使う)。DB は一時ファイルへ
 */
const dir = mkdtempSync(join(tmpdir(), "denpa-live-hw-"));
const { config } = await import("./config");
const before = config.dbPath;
config.dbPath = join(dir, "denpa.db");
afterAll(() => {
  config.dbPath = before;
  rmSync(dir, { recursive: true, force: true });
});

const { saveSettings, settings } = await import("./settings");
const { blameLiveHw, liveHevc, liveHwAvailable, liveRealtime, pickLiveHw } =
  await import("./live");
const { gpuReady } = await import("./transcode");
const { bootstrap, MIGRATIONS } = await import("./db");

const A: HwDevice = {
  path: "/dev/dri/renderD128",
  label: "A",
  vaapi: ["h264", "av1"],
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

test("ライブは録画と別の GPU を使える。録画の選択は見ない", () => {
  // 録画は A、ライブは B
  saveSettings({
    hwChoice: { av1: A.path, h264: A.path },
    liveHwChoice: { av1: B.path, h264: B.path },
  });
  for (const codec of ["h264", "av1"] as const) {
    expect(pickLiveHw(codec, true, [A, B])?.way.device).toBe(B.path);
  }
});

test("ライブをソフトウェアにすれば GPU に載らず、本数の見立ても GPU 無し。録画で GPU を選んでいても同じ", () => {
  saveSettings({
    hwChoice: { av1: A.path, h264: A.path },
    liveHwChoice: { av1: "software", h264: "software" },
  });
  expect(pickLiveHw("h264", true, [A])).toBeNull();
  expect(pickLiveHw("av1", false, [A])).toBeNull();
  expect(gpuReady([A])).toBe(false);
});

test("録画をソフトウェアにしても、ライブが自動なら GPU に載り、本数の見立ても GPU あり", () => {
  saveSettings({
    hwChoice: { av1: "software", h264: "software" },
    liveHwChoice: { av1: "software" },
  });
  expect(pickLiveHw("h264", true, [A])?.way.device).toBe(A.path);
  expect(pickLiveHw("av1", true, [A])).toBeNull();
  expect(gpuReady([A])).toBe(true);
  expect(settings().hwChoice).toEqual({ av1: "software", h264: "software" });
});

test("選んだデバイスが見えなくなったら、そのコーデックは自動 (使える GPU を全部使う)", () => {
  saveSettings({ hwChoice: {}, liveHwChoice: { h264: "/dev/dri/renderD200" } });
  expect(pickLiveHw("h264", true, [A])?.way.device).toBe(A.path);
});

/**
 * **GPU を 2 枚並べると、エンコードを起こすたびに交互に使う** (`pickLiveHw`)。使えるかを見るだけ (`liveHwAvailable`。
 * 観る画面の `missingStart`) では順を進めない。進めると、見てから起こす変換がいつも同じ GPU に寄る
 */
test("使えるかを見るだけでは、GPU を振り分ける順を進めない", () => {
  saveSettings({ hwChoice: {}, liveHwChoice: {} });
  const first = pickLiveHw("h264", false, [A, B])?.way.device;
  expect(liveHwAvailable("h264", false, [A, B])).not.toBeNull();
  const second = pickLiveHw("h264", false, [A, B])?.way.device;
  expect(new Set([first, second])).toEqual(new Set([A.path, B.path]));
});

/**
 * **ライブで H.265 を GPU で出すのは、ライブのエンコーダが GPU のときだけ** (`liveHevc`)。測った結果が無いので、ソフトウェアの x265 は
 * 使わない。「使わない」を選んだ・GPU が無い・最近落ちたなら出さない (ソフトウェアの x265 は `live-software.test.ts`)
 */
test("ライブの H.265 は、ライブで GPU に載るときだけ出せる", () => {
  const C: HwDevice = { ...A, path: "/dev/dri/renderD130", vaapi: ["hevc"] };
  saveSettings({ hwChoice: {}, liveHwChoice: {} });
  // 自動なら H.265 をエンコードできる GPU を使う。H.265 をエンコードできない GPU だけなら出せない
  expect(liveHevc([C])).toBe(true);
  expect(liveHevc([A])).toBe(false);
  expect(liveHevc([])).toBe(false);
  // 録画の選択は見ない
  saveSettings({ hwChoice: { hevc: "/dev/dri/renderD200" }, liveHwChoice: {} });
  expect(liveHevc([C])).toBe(true);
  // 「使わない」を選べば出さない
  saveSettings({ hwChoice: {}, liveHwChoice: { hevc: "software" } });
  expect(liveHevc([C])).toBe(false);
});

test("GPU が H.265 をエンコードできずに失敗したら、覚えている間は出さない。同時に開ける数を超えただけなら覚えない", () => {
  const D: HwDevice = { ...A, path: "/dev/dri/renderD131", vaapi: ["hevc"] };
  saveSettings({ hwChoice: {}, liveHwChoice: {} });
  const hw = pickLiveHw("hevc", true, [D]);
  expect(hw?.way.device).toBe(D.path);
  if (hw === null) return;
  expect(blameLiveHw("hevc", hw, true)).toBe(false);
  expect(liveHevc([D])).toBe(true);
  expect(blameLiveHw("hevc", hw, false)).toBe(true);
  expect(liveHevc([D])).toBe(false);
});

/**
 * **ライブでその場でエンコードできるコーデック** (`liveRealtime`。コーデックのメニューに並べる候補)。GPU に載るもの (ライブの選択・最近落ちたか) が先で、
 * そのあとにソフトウェアのもの。それぞれの中は AV1 → H.265 → H.264 の順。ソフトウェアの AV1 は間に合わないので数えない
 */
test("GPU が無ければ H.264 だけ。ソフトウェアの AV1 は数えない", () => {
  saveSettings({ hwChoice: {}, liveHwChoice: {} });
  expect(liveRealtime([])).toEqual(["h264"]);
});

test("VA-API で H.264 と H.265 をエンコードできる GPU (AV1 は無い) なら H.265 → H.264", () => {
  const E: HwDevice = {
    ...A,
    path: "/dev/dri/renderD132",
    vaapi: ["hevc", "h264"],
  };
  saveSettings({ hwChoice: {}, liveHwChoice: {} });
  expect(liveRealtime([E])).toEqual(["hevc", "h264"]);
  // ライブで H.265 を使わなければ H.264 だけ
  saveSettings({ hwChoice: {}, liveHwChoice: { hevc: "software" } });
  expect(liveRealtime([E])).toEqual(["h264"]);
  // H.264 をソフトウェアにしても、ソフトウェアの H.264 は残る
  saveSettings({
    hwChoice: {},
    liveHwChoice: { hevc: "software", h264: "software" },
  });
  expect(liveRealtime([E])).toEqual(["h264"]);
});

test("AV1 もエンコードできる GPU なら AV1 → H.265 → H.264。H.265 が無ければ AV1 → H.264", () => {
  const F: HwDevice = {
    ...A,
    path: "/dev/dri/renderD133",
    vaapi: ["av1", "hevc", "h264"],
  };
  saveSettings({ hwChoice: {}, liveHwChoice: {} });
  expect(liveRealtime([F])).toEqual(["av1", "hevc", "h264"]);
  expect(liveRealtime([A])).toEqual(["av1", "h264"]);
});

test("GPU が H.265 をエンコードできずに失敗したら、覚えている間は並べない", () => {
  const G: HwDevice = {
    ...A,
    path: "/dev/dri/renderD134",
    vaapi: ["hevc", "h264"],
  };
  saveSettings({ hwChoice: {}, liveHwChoice: {} });
  const hw = pickLiveHw("hevc", true, [G]);
  if (hw === null) throw new Error("GPU に載らない");
  blameLiveHw("hevc", hw, false);
  expect(liveRealtime([G])).toEqual(["h264"]);
});

/**
 * **上げると、前のエンコーダの設定 (`hwAllow`・`liveHwAllow`) を消す** (`0054_encode-choice`)。前の持ち方は手で選んだかを区別できないので、
 * 全部のコーデックが自動から始まる。一度流れると戻せないので、0053 までの DB に行を入れてから本物の手順 (`bootstrap`) で上げて確かめる
 */
function migratedFrom(rows: [string, string][]): unknown[] {
  const old = mkdtempSync(join(tmpdir(), "denpa-live-hw-migrate-"));
  cpSync(MIGRATIONS, old, { recursive: true });
  const journal = JSON.parse(
    readFileSync(join(old, "meta/_journal.json"), "utf8"),
  );
  journal.entries = journal.entries.filter(
    (entry: { tag: string }) => entry.tag < "0054",
  );
  writeFileSync(join(old, "meta/_journal.json"), JSON.stringify(journal));
  const db = new Database(":memory:");
  migrate(drizzle({ client: db }), { migrationsFolder: old });
  const insert = db.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 7000)",
  );
  for (const [key, value] of rows) insert.run(key, value);
  bootstrap(db);
  rmSync(old, { recursive: true, force: true });
  return db
    .query(
      "SELECT key FROM settings WHERE key IN ('hwAllow', 'liveHwAllow', 'keepOriginal') ORDER BY key",
    )
    .all();
}

test("上げると前のエンコーダの設定だけを消す", () => {
  const allow = JSON.stringify({ [A.path]: { vaapi: ["av1"] } });
  expect(
    migratedFrom([
      ["hwAllow", allow],
      ["liveHwAllow", allow],
      ["keepOriginal", "true"],
    ]),
  ).toEqual([{ key: "keepOriginal" }]);
});

import { afterAll, describe, expect, mock, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * **HTTP の追っかけが送る形式** (`chaseStream`)。MPEG-2 の録画の段 0 で `hevc` をリクエストされたら、`chaseForm` のとおり
 * H.264 で送る。枠も `X-Denpa-Codec` (戻り値の `codec`) も送るほうに合わせる。
 *
 * 録画は PMT の無い TS (読めない録り始めと同じく MPEG-2 の映像のある録画として開く)。ffmpeg は起きたまま何も出さない偽物。
 * その場で変換する本数の枠はどの場所も 1 本
 */
const dir = mkdtempSync(join(tmpdir(), "denpa-live-chase-stream-"));
const ffmpeg = join(dir, "ffmpeg");
writeFileSync(ffmpeg, "#!/bin/sh\nexec sleep 60\n");
chmodSync(ffmpeg, 0o755);
const ts = join(dir, "a.m2ts");
writeFileSync(ts, new Uint8Array(188 * 16));
const { config } = await import("./config");
config.dbPath = join(dir, "denpa.db");
config.ffmpeg = ffmpeg;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { usesNow } = await import("./device-use");
const actualTranscode = await import("./transcode");
mock.module("./transcode", () => ({
  ...actualTranscode,
  transcodeRoom: () =>
    1 - usesNow().filter((u) => u.use === "transcode").length,
}));

const { now, orm } = await import("./db");
const { recordings } = await import("./schema");
const { chaseStream, watchingNow } = await import("./live");

const at = now();
orm()
  .insert(recordings)
  .values({
    id: 1,
    service_id: 1,
    name: "番組",
    start_at: at,
    end_at: at + 60_000,
    finished_at: at + 60_000,
    created_at: at,
    updated_at: at,
    ts_path: ts,
  })
  .run();

describe("HTTP の追っかけが送る形式 (chaseStream)", () => {
  test("MPEG-2 の録画の段 0 の hevc は H.264 で送り、H.264 の枠を取る", async () => {
    const opened = chaseStream(1, "hevc", 0);
    if (opened === null || opened === "busy") throw new Error("開けない");
    expect(opened.codec).toBe("h264");
    expect(
      usesNow()
        .filter((u) => u.use === "transcode")
        .map((u) => u.codec),
    ).toEqual(["h264"]);
    await opened.stream.cancel();
  });
});

/**
 * 元の TS の追っかけ (`codec=raw`) も、観ている人として数える (`watchingNow`。保存先の切り替えが待つ)。
 * 録り終えた録画を末尾まで読んだら、相手が終わりを読みに来る前に外す
 */
describe("元の TS の追っかけを数える (watchingNow)", () => {
  test("録り終えた録画を末尾まで読んだら外す", async () => {
    const opened = chaseStream(1, "raw", 0);
    if (opened === null || opened === "busy") throw new Error("開けない");
    expect(watchingNow()).toBe(true);
    const reader = opened.stream.getReader();
    expect((await reader.read()).value?.length).toBe(188 * 16);
    for (let i = 0; i < 100 && watchingNow(); i++) await Bun.sleep(10);
    expect(watchingNow()).toBe(false);
    await reader.cancel();
  });
});

import { beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { eq } from "drizzle-orm";

/**
 * **保存先に繋がらない間は、エンコードのジョブを失敗にせず待ち行列に戻す** (`encoder.pump`・`failOrRequeue`)。
 * DB・置き場を一時フォルダへ向け、`library.json` を書いて Windows として読ませる。保存先の目印ファイルを消すと繋がらない。
 * 「エンコードしない」(コーデックを選んでいない) 設定にして、ffmpeg を起動する前にジョブを落とす
 */
const { config } = await import("./config");
const root = mkdtempSync(join(tmpdir(), "denpa-encstorage-"));
config.dbPath = join(root, "data", "denpa.db");
config.dataDir = dirname(config.dbPath);
mkdirSync(config.dataDir);
config.rawDir = join(root, "raw");
mkdirSync(config.rawDir);
config.encodedDir = join(root, "encoded");
mkdirSync(config.encodedDir);
config.ffmpeg = "tests/fake/ffmpeg.sh";

const { orm } = await import("./db");
const { encodeJobs, recordings } = await import("./schema");
const { placing, pump } = await import("./encoder");
const { load, markerName, saveFile } = await import("./storage");
const { saveSettings } = await import("./settings");

const ID = "0123456789abcdef0123456789abcdef";
const marker = join(config.encodedDir, markerName(ID));
// 4K の局の録画 (`.mmts`) にして、中身を読まずに映像ありとみなす
const ts = join(config.rawDir, "番組.mmts");
writeFileSync(ts, "tlv");
saveFile({ path: config.encodedDir, id: ID });
load("win32");
saveSettings({ codecs: [] });

const now = Date.now();
let jobId = 0;

beforeEach(() => {
  writeFileSync(marker, "");
  orm().delete(encodeJobs).run();
  orm().delete(recordings).run();
  orm()
    .insert(recordings)
    .values({
      id: 1,
      service_id: 1,
      name: "番組",
      start_at: now,
      end_at: now,
      finished_at: now,
      ts_path: ts,
      created_at: now,
      updated_at: now,
    })
    .run();
  jobId = orm()
    .insert(encodeJobs)
    .values({ recording_id: 1, state: "queued", attempts: 0, created_at: now })
    .returning({ id: encodeJobs.id })
    .get()!.id;
});

function job() {
  return orm().select().from(encodeJobs).where(eq(encodeJobs.id, jobId)).get()!;
}

async function settled() {
  for (let i = 0; i < 200; i++) {
    if (job().state !== "running") return job();
    await Bun.sleep(25);
  }
  return job();
}

test("繋がっていれば、落ちたジョブは失敗になる", async () => {
  pump();
  const after = await settled();
  expect(after.state).toBe("failed");
  expect(after.attempts).toBe(1);
});

test("ジョブの途中で録画が消されたら、失敗にせず中止で終え、通知しない", async () => {
  const notify = spyOn(await import("./webhook"), "notify");
  try {
    pump();
    expect(job().state).toBe("running");
    // 取り出したあと、GPU を確かめ終わるのを待っている間に消される
    orm().update(recordings).set({ deleted_at: now, ts_path: null }).run();
    const after = await settled();
    expect(after.state).toBe("canceled");
    expect(after.error).toBeNull();
    expect(notify).not.toHaveBeenCalled();
  } finally {
    notify.mockRestore();
  }
});

test("ジョブの途中で保存先が外れたら、失敗にせず待ち行列に戻し、取り出した回数も戻す", async () => {
  pump();
  expect(job().state).toBe("running");
  // 取り出したあと、GPU を確かめ終わるのを待っている間に外れる
  rmSync(marker);
  const after = await settled();
  expect(after.state).toBe("queued");
  expect(after.attempts).toBe(0);
  expect(after.error).toBeNull();
});

test("元の TS を保存先に置いている途中の録画は、置き終えるまでジョブを始めない", async () => {
  placing.add(1);
  try {
    pump();
    expect(job().state).toBe("queued");
  } finally {
    placing.delete(1);
  }
  pump();
  expect(job().state).toBe("running");
  await settled();
});

test("保存先に繋がらない間は、ジョブを始めない", () => {
  rmSync(marker);
  pump();
  const after = job();
  expect(after.state).toBe("queued");
  expect(after.attempts).toBe(0);
});

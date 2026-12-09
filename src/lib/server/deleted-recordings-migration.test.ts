import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";

/**
 * **削除の理由を `error` から分ける** (`0059_deleted-recordings`)。上げる前は、消したときの理由を `error` に
 * `COALESCE(NULLIF(error, ''), 理由)` で書いていた。失敗していなかった録画は理由を `deleted_reason` へ移して
 * `error` を空にし、失敗してから消した録画は失敗の理由を残す。上げる前の DB を作り、本物の手順 (`bootstrap`) で上げて見る
 */
const { config } = await import("./config");
const dir = mkdtempSync(join(tmpdir(), "denpa-deleted-recordings-migration-"));
config.dbPath = join(dir, "denpa.db");
config.dataDir = dir;

const { MIGRATIONS } = await import("./db");

/** `before` より前のマイグレーションだけの置き場 (journal を切り詰めるだけ。SQL は同じもの) */
function migrationsBefore(before: string): string {
  const old = mkdtempSync(join(tmpdir(), "denpa-migrations-"));
  cpSync(MIGRATIONS, old, { recursive: true });
  const journal = JSON.parse(
    readFileSync(join(old, "meta/_journal.json"), "utf8"),
  );
  journal.entries = journal.entries.filter(
    (entry: { tag: string }) => entry.tag < before,
  );
  writeFileSync(join(old, "meta/_journal.json"), JSON.stringify(journal));
  return old;
}

/** 上げる前の録画の行。id → [error, deleted_at] */
const BEFORE: [number, string | null, number | null][] = [
  // 録れて、画面・端末・照合で消したもの (理由が error に入っている)
  [1, "手動削除", 500],
  [2, "端末から削除", 500],
  [3, "保存先から消えていました", 500],
  // 失敗してから消したもの (失敗の理由が残っている)
  [4, "チューナーが切れました", 500],
  // 失敗して残っているもの
  [5, "チューナーが切れました", null],
  // 録れて残っているもの
  [6, null, null],
];

describe("0059_deleted-recordings", () => {
  test("消した録画の理由を deleted_reason へ移し、失敗の理由だけを error に残す", async () => {
    const db = new Database(config.dbPath);
    migrate(drizzle({ client: db }), {
      migrationsFolder: migrationsBefore("0059"),
    });
    const insert = db.prepare(
      `INSERT INTO recordings (id, service_id, name, start_at, end_at, finished_at, error, deleted_at, created_at, updated_at)
         VALUES (?, 1, '録画', 100, 200, 200, ?, ?, 10, 10)`,
    );
    for (const [id, error, deleted] of BEFORE) insert.run(id, error, deleted);
    db.close();

    // 本物の手順で上げる (`orm()` が開くときに `bootstrap` を通す)
    const { orm } = await import("./db");
    const { deletedRecordings, recordings } = await import("./schema");
    expect(
      orm()
        .select({
          id: recordings.id,
          error: recordings.error,
          reason: recordings.deleted_reason,
          state: recordings.state,
        })
        .from(recordings)
        .orderBy(recordings.id)
        .all(),
    ).toEqual([
      { id: 1, error: null, reason: "手動削除", state: "deleted" },
      { id: 2, error: null, reason: "端末から削除", state: "deleted" },
      {
        id: 3,
        error: null,
        reason: "保存先から消えていました",
        state: "deleted",
      },
      {
        id: 4,
        error: "チューナーが切れました",
        reason: null,
        state: "deleted",
      },
      {
        id: 5,
        error: "チューナーが切れました",
        reason: null,
        state: "failed",
      },
      { id: 6, error: null, reason: null, state: "recorded" },
    ]);
    // 控えは上げたあとに行を消すときから作る。上げただけでは空
    expect(orm().select().from(deletedRecordings).all()).toEqual([]);
  });
});

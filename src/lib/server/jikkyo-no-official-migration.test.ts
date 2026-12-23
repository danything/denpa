import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";

/**
 * **保存した公式のコメントを消す** (`0062_jikkyo-no-official`)。中身は消し、hub のコメントを次に開いたときに取り直せるよう
 * `partial` にする。まだ終わっていない行は過去ログを取るところから続ける。上げる前の DB を作り、本物の手順 (`bootstrap`) で上げて見る
 */
const { config } = await import("./config");
const dir = mkdtempSync(join(tmpdir(), "denpa-jikkyo-migration-"));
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

describe("0062_jikkyo-no-official", () => {
  test("保存した中身をどの行からも消し、取り直せる状態にする", async () => {
    const db = new Database(config.dbPath);
    migrate(drizzle({ client: db }), {
      migrationsFolder: migrationsBefore("0062"),
    });
    const insert = db.prepare(
      `INSERT INTO jikkyo_saves (recording_id, channel, from_at, to_at, official, kakolog, attempts, next_at, version, data, count, saved_at)
         VALUES (?, 'jk1', 0, 1000, ?, ?, ?, ?, 1, ?, ?, ?)`,
    );
    const data = Buffer.from([1, 2, 3]);
    // 両方の段を終えたもの
    insert.run(1, "complete", "complete", 1, null, data, 5, 10);
    // 公式の段を終え、過去ログを待っているもの
    insert.run(2, "partial", "pending", 1, 1_800_000, data, 5, 10);
    // 公式の段を試しているもの
    insert.run(3, "pending", "pending", 3, 2_000, null, 0, null);
    db.close();

    // 本物の手順で上げる (`orm()` が開くときに `bootstrap` を通す)
    const { orm } = await import("./db");
    const { jikkyoSaves } = await import("./schema");
    const empty = { data: null, count: 0, saved_at: null };
    expect(
      orm()
        .select({
          id: jikkyoSaves.recording_id,
          kakolog: jikkyoSaves.kakolog,
          attempts: jikkyoSaves.attempts,
          next_at: jikkyoSaves.next_at,
          data: jikkyoSaves.data,
          count: jikkyoSaves.count,
          saved_at: jikkyoSaves.saved_at,
        })
        .from(jikkyoSaves)
        .orderBy(jikkyoSaves.recording_id)
        .all(),
    ).toEqual([
      { id: 1, kakolog: "partial", attempts: 1, next_at: null, ...empty },
      { id: 2, kakolog: "pending", attempts: 1, next_at: 1_800_000, ...empty },
      { id: 3, kakolog: "pending", attempts: 0, next_at: 601_000, ...empty },
    ]);
  });
});

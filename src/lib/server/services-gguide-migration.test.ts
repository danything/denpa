import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";

/**
 * **人が選んでいない局の `hidden` を NULL にする** (`0060_services-gguide`)。上げる前は、選んでいない局も 0 だった。
 * 0 は選んでいない (NULL) に移し、人が隠した局 (1) はそのまま残す。Gガイドの局か (`gguide`) はまだ決めていない (NULL)。
 * 上げる前の DB を作り、本物の手順 (`bootstrap`) で上げて見る
 */
const { config } = await import("./config");
const dir = mkdtempSync(join(tmpdir(), "denpa-services-gguide-migration-"));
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

describe("0060_services-gguide", () => {
  test("隠していない局の hidden を NULL にし、人が隠した局は残す。gguide は NULL", async () => {
    const db = new Database(config.dbPath);
    migrate(drizzle({ client: db }), {
      migrationsFolder: migrationsBefore("0060"),
    });
    const insert = db.prepare(
      `INSERT INTO services (id, service_id, network_id, name, type, service_type, hidden, updated_at)
         VALUES (?, ?, 32736, '局', 'GR', ?, ?, 10)`,
    );
    // テレビの局 (隠していない・人が隠した) と、データ放送の局 (隠していない)
    insert.run(1, 1072, 1, 0);
    insert.run(2, 1073, 1, 1);
    insert.run(3, 1183, 192, 0);
    db.close();

    // 本物の手順で上げる (`orm()` が開くときに `bootstrap` を通す)
    const { orm } = await import("./db");
    const { hiddenService, services } = await import("./schema");
    expect(
      orm()
        .select({
          id: services.id,
          hidden: services.hidden,
          gguide: services.gguide,
          hiding: hiddenService(),
        })
        .from(services)
        .orderBy(services.id)
        .all(),
    ).toEqual([
      { id: 1, hidden: null, gguide: null, hiding: false },
      { id: 2, hidden: true, gguide: null, hiding: true },
      { id: 3, hidden: null, gguide: null, hiding: false },
    ]);
  });
});

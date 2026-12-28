import { Database, type SQLQueryBindings } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { eq, getTableColumns, getTableName, is, sql, Table } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";

import { config } from "./config";
import * as schema from "./schema";

/**
 * SQLite への接続。
 *
 * 最初に使われるまで開かない。import しただけでディレクトリを作って DB を作ると、
 * 引数の組み立てなど「DB に触らないはずの関数」を単体テストするだけで書き込み権限が
 * 要るようになってしまう (実際、CI で /app を作ろうとして失敗した)。
 */
let instance: Database | null = null;
/**
 * 開いた置き場。**置き場が変われば開き直す。** テストは `config.dbPath` を一時ファイルへ差し替えるので、
 * 前に開いた DB を使い回すと、前のテストが残した行が混ざる
 */
let openedPath = "";

function database(): Database {
  if (instance !== null && openedPath === config.dbPath) return instance;

  mkdirSync(dirname(config.dbPath), { recursive: true });
  const db = new Database(config.dbPath, { create: true });

  // WAL でないと、録画中の書き込みと UI の読み取りが SQLITE_BUSY で衝突する
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA synchronous = NORMAL");
  bootstrap(db);

  instance = db;
  openedPath = config.dbPath;
  return instance;
}

/**
 * 開いている接続を閉じる。次に使うときに開き直す。
 * 取り込んだ DB に入れ替えるときに使う (transfer.ts の swapAtBoot)。開いたままファイルを差し替えると、
 * 古いファイルを開いたまま書き続けてしまう
 */
export function closeDatabase(): void {
  instance?.close();
  instance = null;
  openedPath = "";
}

/**
 * マイグレーションの置き場 (drizzle-kit の出力)。**cwd から読む。** 開発サーバも
 * `bun test` もリポジトリ直下で動き、コンテナは `/app` に COPY してある (Dockerfile)。
 * vite に束ねさせない (`?raw` は bun test の直接実行で読めない)
 */
export const MIGRATIONS = "drizzle";

/**
 * DB を今の構成にする。**当てるのは `drizzle/` のマイグレーションだけ** (schema.ts が正)。
 *
 * 当てたぶんは `__drizzle_migrations` に残り、次からは新しいものだけが当たる。
 * 最初のマイグレーション (baseline) は `IF NOT EXISTS` にしてあるので、
 * マイグレーションを持つ前 (1.7.x まで) の DB にもそのまま当たる
 */
export function bootstrap(db: Database): void {
  migrate(drizzle({ client: db }), { migrationsFolder: MIGRATIONS });
  verify(db);
}

/**
 * schema.ts の列が全部あるか。
 *
 * baseline は既にあるテーブルを触らないので、**1.7.x を一度も起動していない古い DB**
 * (足りない列を起動時に足していた頃のもの) は、足りないまま通ってしまう。
 * 動き出してから `no such column` で落ちるより、起動時にエラーで止まるほうが原因が分かる
 */
function verify(db: Database): void {
  for (const table of Object.values(schema)) {
    if (!is(table, Table)) continue;
    const name = getTableName(table);
    // table_info は生成列 (recordings.state) を出さない。xinfo なら hidden 付きで出る
    const have = new Set(
      (db.query(`PRAGMA table_xinfo(${name})`).all() as { name: string }[]).map(
        (c) => c.name,
      ),
    );
    for (const column of Object.values(getTableColumns(table))) {
      if (have.has(column.name)) continue;
      throw new Error(
        `DB に ${name}.${column.name} がありません。1.7.x を一度起動して DB を整えてから上げてください`,
      );
    }
  }
}

function wrap(client: Database) {
  return drizzle({ client, schema });
}

let typed: ReturnType<typeof wrap> | null = null;
let typedFor: Database | null = null;

/**
 * 同じ接続を drizzle で包んだもの。**型の付いた読み書きはこちらから。**
 *
 * `database()` と接続は 1 つ (WAL や busy_timeout の設定もそのまま効く)。
 * bun:sqlite なので同期のまま。`.get()` / `.all()` / `.run()` を付けて呼ぶ。
 * 組み立てで書けないもの (相関サブクエリ・CASE) は `sql<型>\`…\`` で列を名指しして
 * 挟む。素の SQL の文字列に型を付けて返す関数は置かない (キャストになるので)
 */
export function orm() {
  const client = database();
  if (typed === null || typedFor !== client) {
    typed = wrap(client);
    typedFor = client;
  }
  return typed;
}

/**
 * 変えた行数が要るときの `.run()`。
 *
 * bun の `.run()` は行数を返しているのに、drizzle の型の上では void になる。
 * 1 行なら `.returning()` で足りるが、まとめて消す/直すところで全行を返させるのは
 * 無駄なので、組み立てた SQL を素の接続で実行して行数を取る。
 *
 * 接続は `orm()` と同じ 1 本なので、drizzle のトランザクションの中から呼んでも
 * その中で実行される (epg.ts の syncServices → clearBelongings)
 */
export function affected(query: {
  toSQL(): { sql: string; params: unknown[] };
}): number {
  const { sql, params } = query.toSQL();
  return database()
    .query(sql)
    .run(...(params as SQLQueryBindings[])).changes;
}

/**
 * DB に書く。**書けなくても (容量不足など) 例外にせず、`what` を添えてログに出し、null を返す。**
 * 書けなかったことで、録画・ライブ・警報・認証のような元の処理を止めないため
 */
export function tryWrite<T>(what: string, write: () => T): T | null {
  try {
    return write();
  } catch (error) {
    console.warn(`${what}を書けませんでした: ${error}`);
    return null;
  }
}

/**
 * 絶対パスのまま残っている、`..` で始まる名前の録画を、置き場からの相対に書き直す (起動のとき。`runtime.ts`)。
 *
 * v2.89.0 までの `mediaPath` (schema.ts) は、番組名が `...` で始まると置き場の外とみなし、絶対パスで入れていた。
 * 残すと、同じファイルを指す行をパスで探しても当たらず (`files.usedByOther`)、別の録画のエンコードがそのファイルを消してしまう
 */
export function shortenDottedPaths(): void {
  const { recordings, captionIndex } = schema;
  for (const [table, key, columns] of [
    [
      recordings,
      recordings.id,
      ["ts_path", "library_path", "hevc_path", "alt_path"],
    ],
    [captionIndex, captionIndex.recording_id, ["ts_path", "library_path"]],
  ] as const) {
    for (const name of columns) {
      const column = getTableColumns(table as typeof recordings)[name];
      const rows = orm()
        .select({ id: key, path: column })
        .from(table)
        .where(sql`${column} LIKE '%/..%' OR ${column} LIKE '%\\..%'`)
        .all();
      // 読むと絶対パス、書くと相対になる (`mediaPath`)。置き場の外のものは絶対のまま
      for (const { id, path } of rows)
        orm()
          .update(table)
          .set({ [name]: path })
          .where(eq(key, id))
          .run();
    }
  }
}

export function now(): number {
  return Date.now();
}

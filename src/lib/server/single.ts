import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * **同じ DB で denpa を 2 つ動かさない。** 2 つ目は、録画中・エンコード中のものを前の起動が落ちて残したものと読んで
 * やり直すので、1 つ目と同じファイルを書き換え、録画を消すことがある (#4096)。
 *
 * DB の隣の `<DB>.instance` に SQLite の排他ロックを取り、プロセスが終わるまで持つ。落ちても OS がロックを外すので、
 * 前の起動の後始末は要らない。名前に DB の名前を入れるのは、DB ごとに 1 つずつ動かせるようにするため
 */

/** 開発サーバが読み直しても持ち続けるように `globalThis` に置く */
const HELD = "__denpaInstance";
interface Held {
  path: string;
  db: Database;
}

/** 前のプロセスが終わりきるのを待つ長さ (ms) */
const WAIT = 5_000;

/** ロックを取る。ほかの denpa が同じ DB で動いていれば false */
export function holdInstance(dbPath: string, wait = WAIT): boolean {
  const global = globalThis as { [HELD]?: Held };
  if (global[HELD]?.path === dbPath) return true;
  const path = `${dbPath}.instance`;
  let db: Database | null = null;
  try {
    mkdirSync(dirname(path), { recursive: true });
    db = new Database(path, { create: true });
    db.exec(`PRAGMA busy_timeout = ${wait}`);
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db?.close();
    if (String((error as { code?: unknown }).code).startsWith("SQLITE_BUSY"))
      return false;
    // ロックを使えない置き場でも起動は止めない
    console.warn(
      `[boot] ${path} をロックできません。同じ DB で denpa を 2 つ動かさないでください: ${error}`,
    );
    return true;
  }
  global[HELD]?.db.close();
  global[HELD] = { path: dbPath, db };
  return true;
}

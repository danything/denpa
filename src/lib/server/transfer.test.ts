import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { count, sql } from "drizzle-orm";

import type { Volume } from "./storage-volumes";

/**
 * denpa を別の機械へ移す (`transfer.ts`)。
 *
 * 1 つのプロセスの中で「古い機械」と「新しい機械」を、DB とロゴの置き場 (`config.dbPath`・`config.dataDir`) を
 * 差し替えて作る。録画の置き場 (`ENCODED_DIR`) も差し替えて、写したとき・写していないときを見る
 */
const { config } = await import("./config");
const work = mkdtempSync(join(tmpdir(), "denpa-transfer-"));

function machine(name: string): { data: string; encoded: string; raw: string } {
  const data = join(work, name, "data");
  const encoded = join(work, name, "encoded");
  const raw = join(work, name, "raw");
  for (const dir of [data, encoded, raw]) mkdirSync(dir, { recursive: true });
  return { data, encoded, raw };
}

let counter = 0;
/** その機械に切り替える (DB は次に使うときに開き直る) */
function use(where: { data: string; encoded: string; raw: string }): void {
  config.dbPath = join(where.data, "denpa.db");
  config.dataDir = where.data;
  config.cmLogoDir = join(where.data, "logos", "cm");
  config.encodedDir = where.encoded;
  config.rawDir = where.raw;
}

const { closeDatabase, orm } = await import("./db");
const schema = await import("./schema");
const transfer = await import("./transfer");
const captionIndex = await import("./caption-index");
const { captionGrams, captionKey } = await import("./caption-key");

const now = Date.now();

/** 古い機械に、移したいものを入れる */
function seedOld(where: ReturnType<typeof machine>): void {
  use(where);
  orm()
    .insert(schema.settings)
    .values([
      { key: "keepOriginal", value: "true", updated_at: now },
      { key: "rankingDecided", value: "1", updated_at: now },
      { key: "autoCaptionsTooSlow", value: "1", updated_at: now },
    ])
    .run();
  orm()
    .insert(schema.rules)
    .values({ name: "移すルール", keyword: "移す", created_at: now })
    .run();
  mkdirSync(join(where.encoded, "シリーズ"), { recursive: true });
  writeFileSync(join(where.encoded, "シリーズ", "第1話.mkv"), "video");
  const recording = orm()
    .insert(schema.recordings)
    .values({
      service_id: 1,
      name: "移す録画",
      start_at: now - 3_600_000,
      end_at: now - 1_800_000,
      finished_at: now - 1_800_000,
      library_path: join(where.encoded, "シリーズ", "第1話.mkv"),
      created_at: now,
      updated_at: now,
    })
    .returning()
    .get();
  // 字幕のインデックス (FTS5 の仮想表) も中身を入れて写す (取り込みの確かめで落ちないか)
  captionIndex.writeCaptionIndex(captionIndex.captionSnapshot(recording), {
    state: "done",
    lines: [{ at_ms: 1000, language: 1, text: "移す字幕" }],
  });
  orm()
    .insert(schema.sessions)
    .values({
      id: "cookie-value-secret",
      subject: "someone",
      created_at: now,
      expires_at: now + 3_600_000,
    })
    .run();
  const tv = orm()
    .insert(schema.apiTokens)
    .values({ name: "居間のテレビ", token_hash: "hash", created_at: now })
    .returning({ id: schema.apiTokens.id })
    .get();
  orm()
    .insert(schema.appCookies)
    .values({
      value_hash: "app-cookie-hash",
      token_id: tv.id,
      created_at: now,
      expires_at: now + 3_600_000,
    })
    .run();
  orm()
    .insert(schema.deviceCodes)
    .values({
      device_code_hash: "device-hash",
      user_code: "ABCD-EFGH",
      name: "寝室のテレビ",
      created_at: now,
      expires_at: now + 600_000,
    })
    .run();
  orm()
    .insert(schema.niconicoLink)
    .values({
      id: 1,
      user_id: "12345678",
      refresh_token: Buffer.from("niconico-refresh-secret"),
      access_expires_at: now,
      linked_at: now,
      linked_by: "trusted-network",
    })
    .run();
  orm()
    .insert(schema.rankingLink)
    .values({
      id: 1,
      token: "ranking-secret",
      slot: 0,
      next_at: now,
      joined_at: now,
    })
    .run();
  orm()
    .insert(schema.jikkyoLink)
    .values({ id: 1, token: "jikkyo-secret", issued_at: now })
    .run();
  orm()
    .insert(schema.rankingSent)
    .values({
      network_id: 4,
      service_id: 211,
      event_id: 1,
      start_at: now,
      digest: "x",
    })
    .run();
  orm()
    .insert(schema.rankingWatched)
    .values({
      network_id: 4,
      service_id: 211,
      event_id: 1,
      start_at: now,
      end_at: now + 60_000,
      name: "番組",
      service_name: "BSでんぱ",
      genres: [],
      live_ms: 60_000,
    })
    .run();
  mkdirSync(join(where.data, "logos", "cm", "1024"), { recursive: true });
  writeFileSync(join(where.data, "logos", "1024.png"), "png");
  writeFileSync(join(where.data, "logos", "1024.png.writing"), "half");
  writeFileSync(
    join(where.data, "logos", "cm", "1024", "own-logo-1440x1080.bin"),
    "model",
  );
}

async function collect(
  stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** 新しい機械へ、画面と同じく小分けにして送る */
async function upload(bytes: Uint8Array, name = "denpa-export.tar.zst") {
  const meta = { name, size: bytes.length, lastModified: 1 };
  let { offset } = transfer.beginUpload(meta);
  const step = 256 * 1024;
  while (offset < bytes.length)
    ({ offset } = transfer.appendUpload(
      offset,
      bytes.subarray(offset, offset + step),
    ));
}

/** tar を自分で組んで縮める (壊れたもの・手を入れたものを作る) */
async function pack(
  files: Record<string, Uint8Array<ArrayBuffer> | string>,
): Promise<Uint8Array> {
  const { writeTar } = await import("./tar");
  const entries = Object.entries(files).map(([name, value]) => {
    const bytes =
      typeof value === "string" ? new TextEncoder().encode(value) : value;
    return { name, size: bytes.length, body: () => new Blob([bytes]).stream() };
  });
  return collect(
    writeTar(entries).pipeThrough(
      new CompressionStream("zstd" as CompressionFormat),
    ),
  );
}

let old: ReturnType<typeof machine>;
let exported: Uint8Array<ArrayBuffer>;
/** 書き出したものの中の DB (手を入れて送り直すときの元) */
let exportedDb: Uint8Array;

beforeEach(() => {
  counter++;
});

describe("書き出す", () => {
  test("DB の写しとロゴを書き出し、ログインの控え・ペアリングの途中・ニコニコとの連携は外す", async () => {
    old = machine("old");
    seedOld(old);
    const { stream, filename } = await transfer.exportArchive();
    expect(filename).toMatch(/^denpa-export-\d{8}-\d{4}\.tar\.zst$/);
    exported = await collect(stream);

    const { readTar } = await import("./tar");
    const names: string[] = [];
    const files: Record<string, Uint8Array[]> = {};
    await readTar(
      new Blob([exported])
        .stream()
        .pipeThrough(new DecompressionStream("zstd" as CompressionFormat)),
      { maxBytes: 1024 ** 3, maxEntries: 100 },
      (entry) => {
        names.push(entry.name);
        const parts: Uint8Array[] = (files[entry.name] = []);
        return { write: (c) => parts.push(c.slice()), close: () => {} };
      },
    );
    // 書きかけのロゴは入れない。録画のファイルも入れない
    expect(names.sort()).toEqual([
      "denpa-export.json",
      "denpa.db",
      "logos/1024.png",
      "logos/cm/1024/own-logo-1440x1080.bin",
    ]);
    const manifest = JSON.parse(
      new TextDecoder().decode(Buffer.concat(files["denpa-export.json"]!)),
    );
    expect(manifest.counts).toEqual({
      rules: 1,
      reservations: 0,
      recordings: 1,
      logos: 1,
    });
    // 保存先を選べない OS (この Linux) の書き出しなので、目印ファイルの id は無い
    expect(manifest.libraryId).toBeNull();

    exportedDb = Buffer.concat(files["denpa.db"]!);
    const path = join(work, "exported.db");
    writeFileSync(path, exportedDb);
    const db = new Database(path, { readonly: true });
    const n = (table: string) =>
      (db.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    expect(n("sessions")).toBe(0);
    expect(n("device_codes")).toBe(0);
    // アプリの WebView の Cookie も移さない (アプリが取り直す)
    expect(n("app_cookies")).toBe(0);
    // ニコニコとの連携は移さない (移した先で連携し直す)
    expect(n("niconico_link")).toBe(0);
    // 番組ランキングへの参加も移さない (2 台が同じトークンで送り合わないように)
    expect(n("ranking_link")).toBe(0);
    expect(n("ranking_sent")).toBe(0);
    expect(n("ranking_watched")).toBe(0);
    // 実況のコメントの中継のトークンも移さない (移した先で取り直す)
    expect(n("jikkyo_link")).toBe(0);
    // 参加していたので決めた印も消し、移した先で参加の案内を出す。ほかの設定は持っていく
    const keys = (
      db.query("SELECT key FROM settings ORDER BY key").all() as {
        key: string;
      }[]
    ).map((r) => r.key);
    expect(keys).toContain("keepOriginal");
    expect(keys).not.toContain("rankingDecided");
    // 字幕を作るのが間に合わなかった印は前の機械の速さなので、移した先で測り直す
    expect(keys).not.toContain("autoCaptionsTooSlow");
    // アクセストークン (ハッシュだけ) は持っていく
    expect(n("api_tokens")).toBe(1);
    expect(n("rules")).toBe(1);
    db.close();
    // 消した行の中身もファイルに残さない
    expect(Buffer.from(exportedDb).includes("cookie-value-secret")).toBe(false);
    expect(Buffer.from(exportedDb).includes("niconico-refresh-secret")).toBe(
      false,
    );
    // 写しは消えている
    expect(
      readdirSync(join(old.data, "transfer")).filter((n) =>
        n.startsWith("export-"),
      ),
    ).toEqual([]);
  });

  /*
   * **録画中・エンコードを待っている・している録画を数える** (画面が書き出しの上に件数を出す。書き出しは止めない)。
   * 再エンコードは置いてあるファイルを置き換えるので、その間に写すと移した先で「置き場に無い」になる (E2E の 56-transfer で起きた)
   */
  test("録画中と、エンコードを待っている・している録画を数える。終わったものと失敗したものは数えない", () => {
    const where = machine(`working-${counter}`);
    use(where);
    expect(transfer.status().working).toBe(0);
    const add = (finished: boolean) =>
      orm()
        .insert(schema.recordings)
        .values({
          service_id: 1,
          name: "録画",
          start_at: now - 3_600_000,
          end_at: now,
          finished_at: finished ? now : null,
          created_at: now,
          updated_at: now,
        })
        .returning({ id: schema.recordings.id })
        .get().id;
    const job = (
      recording_id: number,
      state: "queued" | "running" | "done" | "failed",
    ) =>
      orm()
        .insert(schema.encodeJobs)
        .values({ recording_id, state, created_at: now })
        .run();
    // 録画中
    add(false);
    // エンコード待ち・エンコード中 (CM 検出も同じジョブ)。1 つの録画に 2 つあっても 1 件
    const queued = add(true);
    job(queued, "queued");
    job(queued, "running");
    // 終わった・失敗した
    job(add(true), "done");
    job(add(true), "failed");
    expect(transfer.status().working).toBe(2);
  });

  test("書き出しの途中はもう 1 つ書き出せない", async () => {
    use(old);
    const first = await transfer.exportArchive();
    expect(transfer.busy()).toBe(true);
    await expect(transfer.exportArchive()).rejects.toThrow("書き出しの途中");
    await first.stream.cancel();
    expect(transfer.busy()).toBe(false);
  });
});

describe("取り込む", () => {
  test("使っている denpa には取り込めない", () => {
    use(old);
    expect(() =>
      transfer.beginUpload({ name: "a", size: 10, lastModified: 1 }),
    ).toThrow("まだ使っていない denpa だけ");
  });

  test("録画のフォルダを写していなければ止め、2 回押したときだけ進める", async () => {
    const fresh = machine(`fresh-${counter}`);
    use(fresh);
    await upload(exported);
    const result = await transfer.check();
    expect(result.counts.rules).toBe(1);
    expect(result.files.missing).toBe(1);
    expect(result.files.list).toEqual([
      { name: "移す録画", path: "シリーズ/第1話.mkv" },
    ]);
    expect(result.blocked).toBe(true);
    expect(() => transfer.apply(false)).toThrow("置き場に無い録画があります");

    // 写したら「再確認」で通る (送り直さない)
    mkdirSync(join(fresh.encoded, "シリーズ"), { recursive: true });
    writeFileSync(join(fresh.encoded, "シリーズ", "第1話.mkv"), "video");
    const again = await transfer.check();
    expect(again.blocked).toBe(false);
    expect(again.files.present).toBe(1);
    transfer.cancel();
    expect(transfer.busy()).toBe(false);

    // 写さないまま 2 回押しで進めることもできる
    const other = machine(`fresh-force-${counter}`);
    use(other);
    await upload(exported);
    expect((await transfer.check()).blocked).toBe(true);
    transfer.apply(true);
    expect(existsSync(join(other.data, "transfer", "ready", "denpa.db"))).toBe(
      true,
    );
    transfer.cancel();
  });

  test("取り込むと、次の起動で入れ替わる", async () => {
    const fresh = machine(`fresh-${counter}`);
    // 写し終えた置き場
    mkdirSync(join(fresh.encoded, "シリーズ"), { recursive: true });
    writeFileSync(join(fresh.encoded, "シリーズ", "第1話.mkv"), "video");
    use(fresh);
    // 新しい機械が自分で集めたロゴ (入れ替えで退ける)
    mkdirSync(join(fresh.data, "logos"), { recursive: true });
    writeFileSync(join(fresh.data, "logos", "9.png"), "own");
    await upload(exported);
    expect((await transfer.check()).blocked).toBe(false);
    transfer.apply(false);
    expect(transfer.status().ready).toBe(true);
    // 入れ替えを待っている間は送り直せない
    expect(() =>
      transfer.beginUpload({ name: "b", size: 10, lastModified: 1 }),
    ).toThrow("再起動を待っています");

    expect(transfer.swapAtBoot()).toBe("swapped");
    expect(orm().select().from(schema.rules).all()[0]?.name).toBe("移すルール");
    // 字幕のインデックスも引ける
    expect(
      orm().all(
        sql`SELECT rowid FROM caption_fts WHERE caption_fts MATCH ${`"${captionGrams(captionKey("移す字幕").key)}"`}`,
      ).length,
    ).toBe(1);
    const [rec] = orm().select().from(schema.recordings).all();
    // 置き場からの相対で持っているので、この機械の置き場で引ける
    expect(rec?.library_path).toBe(
      join(fresh.encoded, "シリーズ", "第1話.mkv"),
    );
    expect(
      orm().select({ n: count() }).from(schema.settings).get()?.n,
    ).toBeGreaterThan(0);
    expect(readFileSync(join(fresh.data, "logos", "1024.png"), "utf8")).toBe(
      "png",
    );
    expect(existsSync(join(fresh.data, "logos", "9.png"))).toBe(false);
    const aside = readdirSync(fresh.data).filter((n) =>
      n.includes(".before-import-"),
    );
    expect(aside.some((n) => n.startsWith("denpa.db.before-import-"))).toBe(
      true,
    );
    expect(aside.some((n) => n.startsWith("logos.before-import-"))).toBe(true);
    expect(existsSync(join(fresh.data, "transfer", "ready"))).toBe(false);
    // 2 度目の起動では何もしない
    expect(transfer.swapAtBoot()).toBe("none");
  });

  test("入れ替えの途中で止まっても、次の起動で続きから入れ替わる", async () => {
    const fresh = machine(`fresh-${counter}`);
    mkdirSync(join(fresh.encoded, "シリーズ"), { recursive: true });
    writeFileSync(join(fresh.encoded, "シリーズ", "第1話.mkv"), "video");
    use(fresh);
    mkdirSync(join(fresh.data, "logos"), { recursive: true });
    writeFileSync(join(fresh.data, "logos", "9.png"), "own");
    await upload(exported);
    await transfer.check();
    transfer.apply(false);

    // ロゴを退けて新しいロゴを置いたところで止まった (DB はまだ前のまま)
    const at = readFileSync(
      join(fresh.data, "transfer", "ready", "stamp"),
      "utf8",
    );
    renameSync(
      join(fresh.data, "logos"),
      join(fresh.data, `logos.before-import-${at}`),
    );
    renameSync(
      join(fresh.data, "transfer", "ready", "logos"),
      join(fresh.data, "logos"),
    );

    expect(transfer.swapAtBoot()).toBe("swapped");
    expect(orm().select().from(schema.rules).all()[0]?.name).toBe("移すルール");
    // 新しいロゴを退け直さない。前のロゴは退けた先に残る
    expect(readFileSync(join(fresh.data, "logos", "1024.png"), "utf8")).toBe(
      "png",
    );
    expect(
      readFileSync(
        join(fresh.data, `logos.before-import-${at}`, "9.png"),
        "utf8",
      ),
    ).toBe("own");
    expect(existsSync(join(fresh.data, "transfer", "ready"))).toBe(false);
  });

  test("ロゴをまだ集めていない denpa で、ロゴを置いたあとに止まっても、次の起動で取り込んだロゴが残る", async () => {
    const fresh = machine(`fresh-${counter}`);
    mkdirSync(join(fresh.encoded, "シリーズ"), { recursive: true });
    writeFileSync(join(fresh.encoded, "シリーズ", "第1話.mkv"), "video");
    use(fresh);
    await upload(exported);
    await transfer.check();
    transfer.apply(false);
    expect(existsSync(join(fresh.data, "logos"))).toBe(false);

    // 今の DB を退けて新しいロゴを置いたところで止まった
    const at = readFileSync(
      join(fresh.data, "transfer", "ready", "stamp"),
      "utf8",
    );
    closeDatabase();
    renameSync(config.dbPath, `${config.dbPath}.before-import-${at}`);
    renameSync(
      join(fresh.data, "transfer", "ready", "logos"),
      join(fresh.data, "logos"),
    );

    expect(transfer.swapAtBoot()).toBe("swapped");
    expect(readFileSync(join(fresh.data, "logos", "1024.png"), "utf8")).toBe(
      "png",
    );
  });

  test("更新時刻が読めないファイルは送り始めない", () => {
    use(machine(`fresh-${counter}`));
    expect(() =>
      transfer.beginUpload({ name: "a", size: 10, lastModified: Number.NaN }),
    ).toThrow("更新時刻が読めません");
  });

  test("途中で切れても、送った位置から続けられる", async () => {
    const fresh = machine(`fresh-${counter}`);
    use(fresh);
    const meta = { name: "x.tar.zst", size: exported.length, lastModified: 5 };
    transfer.beginUpload(meta);
    transfer.appendUpload(0, exported.subarray(0, 100));
    // 同じ位置をもう一度送ると、今の位置が返る
    try {
      transfer.appendUpload(0, exported.subarray(0, 100));
      throw new Error("断られるはず");
    } catch (error) {
      expect(error).toBeInstanceOf(transfer.OffsetMismatch);
      expect(
        (error as InstanceType<typeof transfer.OffsetMismatch>).offset,
      ).toBe(100);
    }
    // 開き直して同じファイルを選ぶと、続きの位置から
    expect(transfer.beginUpload(meta).offset).toBe(100);
    // 違うファイルなら先頭から
    expect(transfer.beginUpload({ ...meta, lastModified: 6 }).offset).toBe(0);
    transfer.cancel();
  });

  test("新しいバージョンで書き出したものは断る", async () => {
    const path = join(work, `newer-${counter}.db`);
    writeFileSync(path, exportedDb);
    const db = new Database(path);
    db.query(
      "INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('future', ?)",
    ).run(now + 365 * 24 * 3_600_000);
    db.close();
    const bytes = await pack({
      "denpa-export.json": JSON.stringify({ version: "v9.9.9" }),
      "denpa.db": readFileSync(path),
    });
    use(machine(`fresh-${counter}`));
    await upload(bytes);
    await expect(transfer.check()).rejects.toThrow(
      "denpa v9.9.9 以上に上げてから取り込んでください",
    );
    // 使えないものは消す
    expect(transfer.busy()).toBe(false);
  });

  test("denpa の作らないトリガーがある DB は断る", async () => {
    const path = join(work, `trigger-${counter}.db`);
    writeFileSync(path, exportedDb);
    const db = new Database(path);
    db.exec(
      "CREATE TRIGGER sneaky AFTER INSERT ON rules BEGIN DELETE FROM rules; END",
    );
    db.close();
    use(machine(`fresh-${counter}`));
    await upload(await pack({ "denpa.db": readFileSync(path) }));
    await expect(transfer.check()).rejects.toThrow("トリガーかビュー");
  });

  test("壊れたファイル・違うファイルは断る", async () => {
    use(machine(`fresh-${counter}`));
    const cases: [Uint8Array, string][] = [
      [
        new TextEncoder().encode("これは denpa のファイルではない"),
        "読めません",
      ],
      [exported.subarray(0, Math.floor(exported.length / 2)), "読めません"],
      [await pack({ "../evil": "x" }), "受け付けない名前"],
      [await pack({ "logos/../../x.png": "x" }), "受け付けない名前"],
      [await pack({ "denpa-export.json": "{}" }), "DB が入っていません"],
      [
        await pack({ "denpa.db": "SQLite? いいえ" }),
        "SQLite のファイルではありません",
      ],
    ];
    for (const [bytes, message] of cases) {
      await upload(bytes);
      await expect(transfer.check()).rejects.toThrow(message);
      expect(transfer.busy()).toBe(false);
    }
  });

  test("送り終える前には確かめない", async () => {
    use(machine(`fresh-${counter}`));
    transfer.beginUpload({ name: "a", size: 1000, lastModified: 1 });
    await expect(transfer.check()).rejects.toThrow("まだ送り終えていません");
    expect(() => transfer.apply(false)).toThrow("先に確かめてください");
    transfer.cancel();
  });
});

/**
 * 古い機械の HDD を挿して、録画をコピーせずに保存先に選ぶ (`transfer-storage.ts`・`swapAtBoot`)。
 * Windows として選ばせ、ボリュームの一覧は偽物を渡す
 */
const { chooseTransferStorage } = await import("./transfer-storage");
const storage = await import("./storage");

describe("コピーせずに使う保存先", () => {
  /** 古い機械の目印ファイルの `id` */
  const OLD_ID = "a".repeat(32);
  /** 同じ HDD を使っている、ほかの denpa の目印ファイルの `id` (消さない) */
  const OTHER_ID = "c".repeat(32);
  /** 再起動を促す文での機械の呼び方 */
  const pc = process.platform === "darwin" ? "Mac" : "PC";

  /**
   * 古い機械から外した HDD。ボリュームの直下の `denpa` に録画と、古い機械の目印ファイルと、止まった移動の残りがある。
   * `shared` なら、同じフォルダを使っているほかの denpa の目印ファイルもある
   */
  function hdd(name: string, shared = false): { root: string; volume: Volume } {
    const root = join(work, name, "denpa");
    mkdirSync(join(root, "シリーズ"), { recursive: true });
    writeFileSync(join(root, "シリーズ", "第1話.mkv"), "video");
    writeFileSync(join(root, storage.markerName(OLD_ID)), "");
    if (shared) writeFileSync(join(root, storage.markerName(OTHER_ID)), "");
    writeFileSync(join(root, "シリーズ", "第1話.mkv.denpa-move"), "half");
    // 取り込む録画のものでない残り。消さない
    writeFileSync(join(root, "ほか.mkv.denpa-move"), "other");
    return {
      root,
      volume: {
        volume: "E:",
        label: "録画用 (E:)",
        fs: "NTFS",
        free: 1024 ** 4,
        total: 2 * 1024 ** 4,
        root,
        reason: null,
      },
    };
  }

  const windows = (volumes: Volume[]) => ({
    platform: "win32",
    volumes: async () => volumes,
  });

  /**
   * 新しい機械に送って確かめ終えたところ。書き出しの控えの `libraryId` は古い機械の `id` にする。
   * `absent` なら欄の無い古いバージョンの書き出し
   */
  async function prepared(
    libraryId: string | null | "absent" = OLD_ID,
  ): Promise<ReturnType<typeof machine>> {
    const fresh = machine(`storage-${counter}`);
    use(fresh);
    const manifest: Record<string, unknown> = { version: "dev", exportedAt: 1 };
    if (libraryId !== "absent") manifest["libraryId"] = libraryId;
    await upload(
      await pack({
        "denpa-export.json": JSON.stringify(manifest),
        "denpa.db": new Uint8Array(exportedDb),
      }),
    );
    await transfer.check();
    return fresh;
  }

  const markers = (root: string) => storage.markerIds(root).sort();

  const libraryJson = (where: ReturnType<typeof machine>) =>
    join(where.data, "library.json");
  const readyId = (where: ReturnType<typeof machine>) =>
    (
      JSON.parse(
        readFileSync(
          join(where.data, "transfer", "ready", "storage.json"),
          "utf8",
        ),
      ) as { id: string }
    ).id;

  /** 入れ替えを終えた形。どこで落ちてからやり直しても、ここに着く */
  function expectSwitched(
    where: ReturnType<typeof machine>,
    root: string,
    id: string,
  ): void {
    expect(JSON.parse(readFileSync(libraryJson(where), "utf8"))).toEqual({
      path: root,
      id,
    });
    expect(markers(root)).toEqual([id]);
    expect(existsSync(join(root, "シリーズ", "第1話.mkv.denpa-move"))).toBe(
      false,
    );
    expect(existsSync(join(root, "シリーズ", "第1話.mkv"))).toBe(true);
    expect(existsSync(join(root, "ほか.mkv.denpa-move"))).toBe(true);
    expect(existsSync(join(where.data, "transfer", "ready"))).toBe(false);
    expect(orm().select().from(schema.rules).all()[0]?.name).toBe("移すルール");
  }

  test("選べるのは、確かめ終えたまだ使っていない denpa だけ。Windows・Mac のほかは選べない", async () => {
    use(machine(`storage-none-${counter}`));
    expect(transfer.storageRefusal("win32")?.message).toBe(
      "先に送って確かめてください",
    );
    expect(transfer.storageRefusal("linux")?.status).toBe(404);
    expect(transfer.storageRefusal("android")?.status).toBe(404);

    const where = await prepared();
    expect(transfer.storageRefusal("win32")).toBeNull();
    expect(transfer.storageRefusal("darwin")).toBeNull();
    // 確かめたあとに使い始めた (ルールを作った)
    orm()
      .insert(schema.rules)
      .values({ name: "新しいルール", keyword: "x", created_at: now })
      .run();
    const { root, volume } = hdd(`hdd-used-${counter}`);
    await expect(
      chooseTransferStorage({ volume: "E:" }, windows([volume])),
    ).rejects.toThrow("まだ使っていない denpa だけ");
    expect(existsSync(join(where.data, "transfer", "storage.json"))).toBe(
      false,
    );
    expect(markers(root)).toEqual([OLD_ID]);
    transfer.cancel();
  });

  test("選んでも library.json は書かず、選んだ場所で録画を探す。最初の場所を選ぶと戻る", async () => {
    const where = await prepared();
    expect((await transfer.check()).blocked).toBe(true);
    const { root, volume } = hdd(`hdd-${counter}`);

    // 古い機械の目印ファイルと録画のある `denpa` フォルダでも選べる (「空でない」「別の id」は当てない)
    const chosen = await chooseTransferStorage(
      { volume: "E:" },
      windows([volume]),
    );
    expect(chosen.storage).toBe(root);
    expect(chosen.blocked).toBe(false);
    expect(chosen.files.present).toBe(1);
    expect(existsSync(libraryJson(where))).toBe(false);
    // 選んだ場所は再確認しても使う
    expect((await transfer.check()).storage).toBe(root);

    const back = await chooseTransferStorage(
      { volume: "default" },
      windows([volume]),
    );
    expect(back.storage).toBeNull();
    expect(back.blocked).toBe(true);
    transfer.cancel();
  });

  test("RAW_DIR・DB の置き場と重なる場所、書けない場所、選べないボリュームは断る", async () => {
    const where = await prepared();
    const volume = (root: string, reason: string | null = null): Volume => ({
      volume: "F:",
      label: "F:",
      fs: "NTFS",
      free: 0,
      total: 0,
      root,
      reason,
    });
    await expect(
      chooseTransferStorage({ volume: "F:" }, windows([volume(where.raw)])),
    ).rejects.toThrow(`${where.raw} と重なる場所には置けません`);
    await expect(
      chooseTransferStorage(
        { volume: "F:" },
        windows([volume(join(where.data, "denpa"))]),
      ),
    ).rejects.toThrow("と重なる場所には置けません");
    await expect(
      chooseTransferStorage(
        { volume: "F:" },
        windows([volume(join(work, "x"), "FAT32 のため使えません")]),
      ),
    ).rejects.toThrow("FAT32 のため使えません");
    await expect(
      chooseTransferStorage(
        { volume: "F:" },
        {
          ...windows([volume(join(work, `w-${counter}`))]),
          writable: () => "書けません",
        },
      ),
    ).rejects.toThrow("書けません");
    await expect(
      chooseTransferStorage({ volume: "Z:" }, windows([])),
    ).rejects.toThrow("選んだボリュームが見つかりません");
    expect(existsSync(join(where.data, "transfer", "storage.json"))).toBe(
      false,
    );
    transfer.cancel();
  });

  test("Windows では NAS の共有も選べる。家の外のアドレスと形式の違うものは断る", async () => {
    await prepared();
    const nas = {
      platform: "win32",
      resolve: async () => ["192.168.1.20"],
      writable: () => null,
    };
    const chosen = await chooseTransferStorage(
      { unc: "\\\\nas\\share\\denpa" },
      nas,
    );
    expect(chosen.storage).toBe("\\\\nas\\share\\denpa");
    await expect(
      chooseTransferStorage(
        { unc: "\\\\nas\\share\\denpa" },
        { ...nas, resolve: async () => ["203.0.113.5"] },
      ),
    ).rejects.toThrow("LAN の中");
    await expect(
      chooseTransferStorage({ unc: "\\\\nas\\c$" }, nas),
    ).rejects.toThrow("管理共有");
    await expect(
      chooseTransferStorage({ unc: "\\\\nas\\share\\..\\x" }, nas),
    ).rejects.toThrow("の形式で入れてください");
    await expect(
      chooseTransferStorage(
        { unc: "\\\\nas\\share\\denpa" },
        { ...nas, platform: "darwin" },
      ),
    ).rejects.toThrow("Windows だけ");
    await expect(
      chooseTransferStorage({ unc: "  " }, nas),
    ).rejects.toMatchObject({
      status: 400,
      message: "ネットワークの共有のパスを入れてください",
    });
    transfer.cancel();
  });

  test("設定の「録画」で移している途中か片付けの途中なら断る。取り込みでも確かめ直す", async () => {
    const where = await prepared();
    const { volume } = hdd(`hdd-busy-${counter}`);
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    writeFileSync(
      libraryJson(where),
      JSON.stringify({
        move: {
          to: join(work, "elsewhere"),
          id: "b".repeat(32),
          state: "stopped",
          reason: null,
        },
      }),
    );
    await expect(
      chooseTransferStorage({ volume: "E:" }, windows([volume])),
    ).rejects.toThrow(transfer.LIBRARY_BUSY_MESSAGE);
    writeFileSync(
      libraryJson(where),
      JSON.stringify({
        path: join(work, "elsewhere"),
        id: "b".repeat(32),
        cleanup: { from: join(work, "before"), fromId: null, stage: "delete" },
      }),
    );
    expect(transfer.storageRefusal("darwin")?.message).toBe(
      transfer.LIBRARY_BUSY_MESSAGE,
    );
    rmSync(libraryJson(where));
    transfer.cancel();
  });

  test("今の ENCODED_DIR の中か外側は選べない。ENCODED_DIR そのものは選べる", async () => {
    const where = await prepared();
    const at = (root: string): Volume => ({
      volume: "E:",
      label: "録画用 (E:)",
      fs: "NTFS",
      free: 1024 ** 4,
      total: 1024 ** 4,
      root,
      reason: null,
    });
    const inside = join(config.encodedDir, "denpa");
    mkdirSync(inside, { recursive: true });
    await expect(
      chooseTransferStorage({ volume: "E:" }, windows([at(inside)])),
    ).rejects.toThrow(`${config.encodedDir} と重なる場所には置けません`);
    await expect(
      chooseTransferStorage({ volume: "E:" }, windows([at(where.data)])),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      (
        await chooseTransferStorage(
          { volume: "E:" },
          windows([at(config.encodedDir)]),
        )
      ).storage,
    ).toBe(config.encodedDir);
    transfer.cancel();
  });

  test("選んだ場所を見ている間は、取消・取り込み・再確認・ほかの保存先の選択を断る", async () => {
    const where = await prepared();
    const { root } = hdd(`hdd-looking-${counter}`);
    const pending = transfer.chooseStorage(root, "win32");
    const busy = { status: 409, message: "確かめている最中です" };
    const thrown = (run: () => unknown) => {
      try {
        run();
      } catch (error) {
        return error;
      }
      return null;
    };
    expect(thrown(() => transfer.cancel())).toMatchObject(busy);
    expect(thrown(() => transfer.apply(false))).toMatchObject(busy);
    await expect(transfer.check()).rejects.toMatchObject(busy);
    await expect(transfer.chooseStorage(root, "win32")).rejects.toMatchObject(
      busy,
    );
    expect((await pending).storage).toBe(root);
    expect(existsSync(join(where.data, "transfer", "storage.json"))).toBe(true);
    transfer.cancel();
  });

  test("設定の「録画」で保存先を選んであれば、ここでは選べない", async () => {
    const where = await prepared();
    const { volume } = hdd(`hdd-chosen-${counter}`);
    writeFileSync(
      libraryJson(where),
      JSON.stringify({ path: join(work, "elsewhere"), id: "b".repeat(32) }),
    );
    await expect(
      chooseTransferStorage({ volume: "E:" }, windows([volume])),
    ).rejects.toThrow(transfer.LIBRARY_CHOSEN_MESSAGE);
    expect(transfer.status().storageChoosable).toBe(false);
    rmSync(libraryJson(where));
    transfer.cancel();
  });

  test("目印ファイルはあるが、書き出した denpa のものも取り込む録画も無いフォルダは、ほかの denpa のものとして断る", async () => {
    const where = await prepared();
    const root = join(work, `in-use-${counter}`, "denpa");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, storage.markerName(OTHER_ID)), "");
    const volume: Volume = {
      volume: "E:",
      label: "ほかの denpa (E:)",
      fs: "NTFS",
      free: 1024 ** 4,
      total: 1024 ** 4,
      root,
      reason: null,
    };
    await expect(
      chooseTransferStorage({ volume: "E:" }, windows([volume])),
    ).rejects.toMatchObject({ status: 409 });
    expect(existsSync(join(where.data, "transfer", "storage.json"))).toBe(
      false,
    );
    // 書き出した denpa の目印ファイルもあれば選べる
    writeFileSync(join(root, storage.markerName(OLD_ID)), "");
    expect(
      (await chooseTransferStorage({ volume: "E:" }, windows([volume])))
        .storage,
    ).toBe(root);
    transfer.cancel();
  });

  test("取消と、送ったまま 1 日たったときの片付けで、選んだ場所も消える", async () => {
    const where = await prepared();
    const { volume } = hdd(`hdd-cancel-${counter}`);
    const choice = join(where.data, "transfer", "storage.json");
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    expect(existsSync(choice)).toBe(true);
    transfer.cancel();
    expect(existsSync(choice)).toBe(false);

    await upload(exported);
    await transfer.check();
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    const old = (Date.now() - 2 * 24 * 60 * 60_000) / 1000;
    utimesSync(join(where.data, "transfer", "upload.part"), old, old);
    transfer.pruneTransfer();
    expect(existsSync(choice)).toBe(false);
  });

  test("取り込むと、次の起動で目印ファイル → DB → 書き出した denpa の目印ファイルを消す → library.json の順に替え、保存先も替えたと返す", async () => {
    const where = await prepared();
    const { root, volume } = hdd(`hdd-swap-${counter}`);
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    transfer.apply(false);
    // 取り込みでは library.json に触らない。DB より先に選んだ場所を置く
    expect(existsSync(libraryJson(where))).toBe(false);
    const id = readyId(where);
    expect(markers(root)).toEqual([OLD_ID]);

    expect(transfer.swapAtBoot()).toBe("storage");
    expectSwitched(where, root, id);
    // 次の起動では何もしない
    expect(transfer.swapAtBoot()).toBe("none");
  });

  /**
   * `ready/denpa.db` を置いたところまで進める (`swapAtBoot` の 2 と 3 を外から真似る)。
   * DB を置く直前に `storage.json` を `storage-commit.json` に改名するのも同じにする
   */
  function placeDb(where: ReturnType<typeof machine>): void {
    const ready = join(where.data, "transfer", "ready");
    renameSync(join(ready, "storage.json"), join(ready, "storage-commit.json"));
    closeDatabase();
    for (const suffix of ["", "-wal", "-shm"])
      rmSync(`${config.dbPath}${suffix}`, { force: true });
    renameSync(join(ready, "denpa.db"), config.dbPath);
  }

  /** どこで落ちたか・何をして落ちたことにするか・次の起動でどうなるか */
  const crashes: [
    string,
    (where: ReturnType<typeof machine>, root: string, id: string) => void,
    "switched" | "discarded",
  ][] = [
    [
      // apply が ready/storage.json を書き、DB を置く前に落ちた。取り込みは決まっていないので捨てる
      "取り込みで選んだ場所を置き、DB を置く前",
      (where) =>
        rmSync(join(where.data, "transfer", "ready", "denpa.db"), {
          force: true,
        }),
      "discarded",
    ],
    [
      "目印ファイルを書いたところ",
      (_, root, id) => storage.writeMarker(root, id),
      "switched",
    ],
    [
      "DB を置いたところ",
      (where, root, id) => {
        storage.writeMarker(root, id);
        placeDb(where);
      },
      "switched",
    ],
    [
      "書き出した denpa の目印ファイルを消したところ",
      (where, root, id) => {
        storage.writeMarker(root, id);
        placeDb(where);
        rmSync(join(root, storage.markerName(OLD_ID)));
        rmSync(join(root, "シリーズ", "第1話.mkv.denpa-move"));
      },
      "switched",
    ],
    [
      "library.json を書いたところ",
      (where, root, id) => {
        storage.writeMarker(root, id);
        placeDb(where);
        rmSync(join(root, storage.markerName(OLD_ID)));
        rmSync(join(root, "シリーズ", "第1話.mkv.denpa-move"));
        writeFileSync(libraryJson(where), JSON.stringify({ path: root, id }));
      },
      "switched",
    ],
  ];
  for (const [label, crash, outcome] of crashes)
    test(`${label}で落ちても、次の起動で同じ id のまま決まった形になる`, async () => {
      const where = await prepared();
      const { root, volume } = hdd(`hdd-crash-${counter}`);
      await chooseTransferStorage({ volume: "E:" }, windows([volume]));
      transfer.apply(false);
      const id = readyId(where);
      crash(where, root, id);
      if (outcome === "switched") {
        expect(transfer.swapAtBoot()).toBe("storage");
        expectSwitched(where, root, id);
      } else {
        // 目印ファイルの無いまま library.json を書かない
        expect(transfer.swapAtBoot()).toBe("none");
        expect(existsSync(libraryJson(where))).toBe(false);
        expect(existsSync(join(where.data, "transfer", "ready"))).toBe(false);
        expect(markers(root)).toEqual([OLD_ID]);
      }
      expect(transfer.swapAtBoot()).toBe("none");
    });

  test("書き出しに古い機械の id が無ければ (前のバージョンの書き出し)、HDD の目印ファイルも止まった移動の残りも消さない", async () => {
    const where = await prepared("absent");
    const { root, volume } = hdd(`hdd-legacy-${counter}`);
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    transfer.apply(false);
    const id = readyId(where);
    expect(transfer.swapAtBoot()).toBe("storage");
    expect(markers(root)).toEqual([OLD_ID, id].sort());
    // 古い機械の目印ファイルか分からないので、ほかの denpa のものとみなす
    expect(existsSync(join(root, "シリーズ", "第1話.mkv.denpa-move"))).toBe(
      true,
    );
  });

  test("同じフォルダをほかの denpa も使っていれば、その目印ファイルと止まった移動の残りは消さない", async () => {
    const where = await prepared();
    const { root, volume } = hdd(`hdd-shared-${counter}`, true);
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    transfer.apply(false);
    const id = readyId(where);
    expect(transfer.swapAtBoot()).toBe("storage");
    expect(markers(root)).toEqual([id, OTHER_ID].sort());
    expect(existsSync(join(root, "シリーズ", "第1話.mkv.denpa-move"))).toBe(
      true,
    );
  });

  test("目印ファイルの無い denpa フォルダを選んでも、確かめた録画があれば保存先にする", async () => {
    const where = await prepared();
    const { root, volume } = hdd(`hdd-unmarked-${counter}`);
    rmSync(join(root, storage.markerName(OLD_ID)));
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    transfer.apply(false);
    const id = readyId(where);
    expect(transfer.swapAtBoot()).toBe("storage");
    expectSwitched(where, root, id);
  });

  test("目印ファイルを書いて DB を退ける途中で落ち、次の起動で HDD が外れていても、入れ替えを終える", async () => {
    const where = await prepared();
    const { root, volume } = hdd(`hdd-aside-${counter}`);
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    transfer.apply(false);
    const id = readyId(where);
    storage.writeMarker(root, id);
    const ready = join(where.data, "transfer", "ready");
    renameSync(join(ready, "storage.json"), join(ready, "storage-commit.json"));
    const at = readFileSync(join(ready, "stamp"), "utf8").trim();
    closeDatabase();
    renameSync(config.dbPath, `${config.dbPath}.before-import-${at}`);
    renameSync(root, `${root}.away`);

    expect(transfer.swapAtBoot()).toBe("storage");
    expect(JSON.parse(readFileSync(libraryJson(where), "utf8"))).toEqual({
      path: root,
      id,
    });
    expect(orm().select().from(schema.rules).all()[0]?.name).toBe("移すルール");
    expect(existsSync(ready)).toBe(false);
    expect(markers(`${root}.away`)).toEqual([OLD_ID, id].sort());
  });

  test("DB を置いたあとに落ち、HDD も外れていたら、library.json だけを書いてほかの目印ファイルは残す", async () => {
    const where = await prepared();
    const { root, volume } = hdd(`hdd-gone-${counter}`);
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    transfer.apply(false);
    const id = readyId(where);
    storage.writeMarker(root, id);
    placeDb(where);
    renameSync(root, `${root}.away`);

    expect(transfer.swapAtBoot()).toBe("storage");
    expect(JSON.parse(readFileSync(libraryJson(where), "utf8"))).toEqual({
      path: root,
      id,
    });
    expect(existsSync(join(where.data, "transfer", "ready"))).toBe(false);
    expect(markers(`${root}.away`)).toEqual([OLD_ID, id].sort());
  });

  test("選んだ場所に目印ファイルを書けなければ、DB を入れ替えずに起動を続け、取消を出す", async () => {
    const where = await prepared();
    const { root, volume } = hdd(`hdd-unplugged-${counter}`);
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    transfer.apply(false);
    // HDD を抜いた (ボリュームごと無い)
    renameSync(
      join(root, ".."),
      join(root, "..", "..", `unplugged-${counter}`),
    );

    expect(transfer.swapAtBoot()).toBe("none");
    expect(orm().select().from(schema.rules).all()).toEqual([]);
    expect(existsSync(libraryJson(where))).toBe(false);
    const status = transfer.status();
    expect(status.ready).toBe(true);
    expect(status.swapBlocked).toBe(
      `選んだ保存先 (${root}) に繋がりません。繋いでから ${pc} を再起動するか、「取消」を押してください`,
    );

    transfer.cancel();
    expect(transfer.status().ready).toBe(false);
    expect(transfer.status().swapBlocked).toBeNull();
  });

  test("入れ替えを待つ間にこの denpa でルールを作ったら、入れ替えずに理由を出す", async () => {
    const where = await prepared();
    const { root, volume } = hdd(`hdd-used-later-${counter}`);
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    transfer.apply(false);
    orm()
      .insert(schema.rules)
      .values({ name: "待つ間に作ったルール", keyword: "x", created_at: now })
      .run();

    expect(transfer.swapAtBoot()).toBe("none");
    expect(orm().select().from(schema.rules).all()[0]?.name).toBe(
      "待つ間に作ったルール",
    );
    expect(existsSync(libraryJson(where))).toBe(false);
    expect(markers(root)).toEqual([OLD_ID]);
    expect(transfer.status().swapBlocked).toContain("入れ替えませんでした");
    transfer.cancel();
  });

  test("書き出した denpa の目印ファイルを消せなくても、残して起動を続ける", async () => {
    const where = await prepared();
    const { root, volume } = hdd(`hdd-locked-${counter}`);
    // 消せないもの (中身のあるフォルダ) にしておく
    const old = join(root, storage.markerName(OLD_ID));
    rmSync(old);
    mkdirSync(old);
    writeFileSync(join(old, "x"), "");
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    transfer.apply(false);
    const id = readyId(where);

    expect(transfer.swapAtBoot()).toBe("storage");
    expect(JSON.parse(readFileSync(libraryJson(where), "utf8"))).toEqual({
      path: root,
      id,
    });
    expect(existsSync(old)).toBe(true);
    expect(existsSync(join(root, "シリーズ", "第1話.mkv.denpa-move"))).toBe(
      false,
    );
    expect(existsSync(join(where.data, "transfer", "ready"))).toBe(false);
  });

  test("再起動の間に別のディスクが同じ場所に付いたら、目印ファイルを書かずに止める", async () => {
    const where = await prepared();
    const { root, volume } = hdd(`hdd-replaced-${counter}`);
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    transfer.apply(false);
    // 同じドライブ文字に、空の denpa フォルダのある別のディスクが付いた
    renameSync(root, `${root}.real`);
    mkdirSync(root);

    expect(transfer.swapAtBoot()).toBe("none");
    expect(storage.markerIds(root)).toEqual([]);
    expect(existsSync(libraryJson(where))).toBe(false);
    expect(orm().select().from(schema.rules).all()).toEqual([]);
    expect(transfer.status().swapBlocked).toBe(
      `選んだ保存先 (${root}) に、確かめたときのディスクが付いていません。そのディスクを繋いでから ${pc} を再起動するか、「取消」を押してください`,
    );
    transfer.cancel();
  });

  test("書き出しに目印ファイルの id が無ければ、denpa フォルダも確かめた録画も無いディスクには書かない", async () => {
    const where = await prepared("absent");
    const { root, volume } = hdd(`hdd-legacy-gone-${counter}`);
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    transfer.apply(false);
    rmSync(root, { recursive: true });

    expect(transfer.swapAtBoot()).toBe("none");
    expect(existsSync(root)).toBe(false);
    expect(existsSync(libraryJson(where))).toBe(false);
    transfer.cancel();
  });

  test("書き出しに目印ファイルの id が無ければ、空の denpa フォルダだけがある別のディスクには書かない", async () => {
    const where = await prepared("absent");
    const { root, volume } = hdd(`hdd-legacy-empty-${counter}`);
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    transfer.apply(false);
    renameSync(root, `${root}.real`);
    mkdirSync(root);

    expect(transfer.swapAtBoot()).toBe("none");
    expect(storage.markerIds(root)).toEqual([]);
    expect(existsSync(libraryJson(where))).toBe(false);
    transfer.cancel();
  });

  test("確かめた録画と同じ名前でも大きさが違うファイルなら、別のディスクとみなして書かない", async () => {
    const where = await prepared();
    const { root, volume } = hdd(`hdd-same-name-${counter}`);
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    transfer.apply(false);
    // 古い機械の目印ファイルは無く、同じ名前で中身の違う録画だけがある
    rmSync(join(root, storage.markerName(OLD_ID)));
    writeFileSync(join(root, "シリーズ", "第1話.mkv"), "another video");

    expect(transfer.swapAtBoot()).toBe("none");
    expect(storage.markerIds(root)).toEqual([]);
    expect(existsSync(libraryJson(where))).toBe(false);
    transfer.cancel();
  });

  test("確かめた録画の場所が選んだ場所の外を指していれば、外に同じ大きさのファイルがあっても書かない", async () => {
    const where = await prepared();
    const { root, volume } = hdd(`hdd-probe-outside-${counter}`);
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    transfer.apply(false);
    rmSync(join(root, storage.markerName(OLD_ID)));
    const file = join(where.data, "transfer", "ready", "storage.json");
    const ready = JSON.parse(readFileSync(file, "utf8")) as {
      probe: string;
      probeSize: number;
    };
    writeFileSync(file, JSON.stringify({ ...ready, probe: "../x.mkv" }));
    writeFileSync(join(root, "..", "x.mkv"), "v".repeat(ready.probeSize));

    expect(transfer.swapAtBoot()).toBe("none");
    expect(storage.markerIds(root)).toEqual([]);
    expect(existsSync(libraryJson(where))).toBe(false);
    transfer.cancel();
  });

  test("書き出した denpa に目印ファイルが無かった (id が null) ときは、ほかの目印ファイルが無ければ止まった移動の残りを消す", async () => {
    const where = await prepared(null);
    const { root, volume } = hdd(`hdd-no-library-${counter}`);
    rmSync(join(root, storage.markerName(OLD_ID)));
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    transfer.apply(false);
    const id = readyId(where);
    expect(transfer.swapAtBoot()).toBe("storage");
    expectSwitched(where, root, id);
  });

  test("古い機械で保存先を選んでおらず、確かめたときに録画が 1 本も無かった場所なら、denpa フォルダを作って目印ファイルを書く", async () => {
    const where = await prepared(null);
    const root = join(work, `empty-${counter}`, "denpa");
    mkdirSync(join(root, ".."), { recursive: true });
    const volume: Volume = {
      volume: "E:",
      label: "空 (E:)",
      fs: "NTFS",
      free: 1024 ** 4,
      total: 1024 ** 4,
      root,
      reason: null,
    };
    expect(
      (await chooseTransferStorage({ volume: "E:" }, windows([volume]))).files
        .stored,
    ).toBe(0);
    transfer.apply(true);
    const id = readyId(where);

    expect(transfer.swapAtBoot()).toBe("storage");
    expect(storage.markerIds(root)).toEqual([id]);
    expect(JSON.parse(readFileSync(libraryJson(where), "utf8"))).toEqual({
      path: root,
      id,
    });
  });

  test("古い機械で保存先を選んでおらず録画が 1 本も無くても、再起動の間にほかの denpa の目印ファイルが付いていれば書かない", async () => {
    const where = await prepared(null);
    const root = join(work, `empty-other-${counter}`, "denpa");
    mkdirSync(root, { recursive: true });
    const volume: Volume = {
      volume: "E:",
      label: "空 (E:)",
      fs: "NTFS",
      free: 1024 ** 4,
      total: 1024 ** 4,
      root,
      reason: null,
    };
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    transfer.apply(true);
    // 再起動の間に、同じ場所へほかの denpa の保存先が付いた
    writeFileSync(join(root, storage.markerName(OTHER_ID)), "");

    expect(transfer.swapAtBoot()).toBe("none");
    expect(storage.markerIds(root)).toEqual([OTHER_ID]);
    expect(existsSync(libraryJson(where))).toBe(false);
    transfer.cancel();
  });

  test("古い機械で保存先を選んでいたなら、録画が 1 本も無くても古い機械の目印ファイルが無い場所には書かない", async () => {
    const where = await prepared();
    const root = join(work, `empty-marked-${counter}`, "denpa");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, storage.markerName(OLD_ID)), "");
    const volume: Volume = {
      volume: "E:",
      label: "空 (E:)",
      fs: "NTFS",
      free: 1024 ** 4,
      total: 1024 ** 4,
      root,
      reason: null,
    };
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    transfer.apply(true);
    // 再起動の間に、同じ場所へ空のフォルダだけがある別のディスクが付いた
    rmSync(join(root, storage.markerName(OLD_ID)));

    expect(transfer.swapAtBoot()).toBe("none");
    expect(storage.markerIds(root)).toEqual([]);
    expect(existsSync(libraryJson(where))).toBe(false);
    transfer.cancel();
  });

  /** 退けた今の DB (`*.before-import-<時刻>`) */
  const asideDb = () =>
    readdirSync(dirname(config.dbPath))
      .filter((name) =>
        name.startsWith(`${basename(config.dbPath)}.before-import-`),
      )
      .map((name) => join(dirname(config.dbPath), name));

  test("今の DB を読めなければ、ログに出して入れ替え、今の DB は退けて残す", async () => {
    const where = await prepared();
    const { root, volume } = hdd(`hdd-broken-db-${counter}`);
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    transfer.apply(false);
    const id = readyId(where);
    closeDatabase();
    for (const suffix of ["-wal", "-shm"])
      rmSync(`${config.dbPath}${suffix}`, { force: true });
    const broken = "これは DB ではありません".repeat(100);
    writeFileSync(config.dbPath, broken);

    expect(transfer.swapAtBoot()).toBe("storage");
    expectSwitched(where, root, id);
    expect(asideDb().map((path) => readFileSync(path, "utf8"))).toEqual([
      broken,
    ]);
  });

  test("今の DB をほかの接続がロックしていても、止まらずに入れ替える", async () => {
    const where = await prepared();
    const { root, volume } = hdd(`hdd-locked-db-${counter}`);
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    transfer.apply(false);
    const id = readyId(where);
    closeDatabase();
    const holder = new Database(config.dbPath);
    holder.run("BEGIN EXCLUSIVE");
    try {
      expect(transfer.swapAtBoot()).toBe("storage");
    } finally {
      holder.run("ROLLBACK");
      holder.close();
    }
    expectSwitched(where, root, id);
    expect(asideDb()).toHaveLength(1);
  });

  test("取消で、起動の最初に書いた新しい目印ファイルだけを消す", async () => {
    const where = await prepared();
    const { root, volume } = hdd(`hdd-cancel-marker-${counter}`, true);
    await chooseTransferStorage({ volume: "E:" }, windows([volume]));
    transfer.apply(false);
    const ready = join(where.data, "transfer", "ready");
    const { id } = JSON.parse(
      readFileSync(join(ready, "storage.json"), "utf8"),
    ) as { id: string };
    // 目印ファイルを書いたところで落ちた
    storage.writeMarker(root, id);

    transfer.cancel();
    expect(markers(root)).toEqual([OLD_ID, OTHER_ID].sort());
  });
});

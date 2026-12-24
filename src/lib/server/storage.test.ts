import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 選んだ保存先 (`library.json`) と、繋がっているかの判定 (`reachable`)。
 * DB の置き場を一時フォルダへ向け、その隣に `library.json` を書く
 */
const { config } = await import("./config");
const root = mkdtempSync(join(tmpdir(), "denpa-storage-"));
config.dbPath = join(root, "data", "denpa.db");
mkdirSync(join(root, "data"));
config.encodedDir = join(root, "library");
mkdirSync(config.encodedDir);

const storage = await import("./storage");
const { libraryFile, load, markerName, reachable, readLibrary, readReachable } =
  storage;

const ID = "0123456789abcdef0123456789abcdef";
const write = (value: unknown) =>
  writeFileSync(libraryFile(), JSON.stringify(value));

afterEach(() => {
  rmSync(libraryFile(), { force: true });
  rmSync(join(config.encodedDir, markerName(ID)), { force: true });
  load("win32");
});

describe("library.json を読む", () => {
  test("Windows・Mac・Android だけが読む", () => {
    write({ path: config.encodedDir, id: ID });
    for (const platform of ["win32", "darwin", "android"])
      expect(readLibrary(platform)).toEqual({
        path: config.encodedDir,
        id: ID,
      });
    expect(readLibrary("linux")).toBeNull();
  });

  test("無いときと path の無いとき (最初の場所から移している途中) は、選んでいないのと同じ", () => {
    expect(readLibrary("win32")).toBeNull();
    write({ move: { to: "E:\\denpa", id: ID, state: "copying" } });
    expect(readLibrary("win32")).toBeNull();
  });

  test("detach を持てる", () => {
    write({ path: config.encodedDir, id: ID, detach: "D:\\denpa" });
    expect(readLibrary("win32")?.detach).toBe("D:\\denpa");
  });

  test("壊れていれば例外にする (選んだ保存先を忘れて最初の場所に置き始めないため)", () => {
    writeFileSync(libraryFile(), "{");
    expect(() => readLibrary("win32")).toThrow();
    write({ path: config.encodedDir, id: "短い" });
    expect(() => readLibrary("win32")).toThrow();
  });
});

describe("繋がっているか", () => {
  test("選んでいなければ真 (今までどおり)", () => {
    load("win32");
    expect(reachable()).toBe(true);
  });

  test("自分の目印ファイルがあるときだけ真", () => {
    write({ path: config.encodedDir, id: ID });
    load("win32");
    expect(reachable()).toBe(false);
    writeFileSync(
      join(config.encodedDir, markerName("ffffffffffffffffffffffffffffffff")),
      "",
    );
    expect(reachable()).toBe(false);
    writeFileSync(join(config.encodedDir, markerName(ID)), "");
    expect(reachable()).toBe(true);
  });

  test("detach がある間は、目印ファイルがあっても偽", () => {
    write({ path: config.encodedDir, id: ID, detach: "D:\\denpa" });
    writeFileSync(join(config.encodedDir, markerName(ID)), "");
    load("win32");
    expect(reachable()).toBe(false);
  });

  test("非同期で確かめても、同じ答えになる", async () => {
    load("win32");
    expect(await readReachable()).toBe(true);
    write({ path: config.encodedDir, id: ID });
    load("win32");
    expect(await readReachable()).toBe(false);
    writeFileSync(join(config.encodedDir, markerName(ID)), "");
    expect(await readReachable()).toBe(true);
    write({ path: config.encodedDir, id: ID, detach: "D:\\denpa" });
    load("win32");
    expect(await readReachable()).toBe(false);
  });

  test("非同期で確かめている間に保存先の切り替えが始まったら、繋がっていないとみなす", async () => {
    write({ path: config.encodedDir, id: ID });
    writeFileSync(join(config.encodedDir, markerName(ID)), "");
    load("win32");
    const answer = readReachable();
    storage.setSwitching(true);
    try {
      expect(await answer).toBe(false);
    } finally {
      storage.setSwitching(false);
    }
  });

  test("起動のときに読んだものを使い、動いている間に書き換えても次の起動まで変わらない", () => {
    load("win32");
    write({ path: config.encodedDir, id: ID });
    expect(reachable()).toBe(true);
  });
});

describe("書く", () => {
  test("detach を消すと、その場で繋がっていると判定し直す", () => {
    const { saveFile } = storage;
    write({ path: config.encodedDir, id: ID, detach: "D:\\denpa" });
    writeFileSync(join(config.encodedDir, markerName(ID)), "");
    load("win32");
    expect(reachable()).toBe(false);
    saveFile({ path: config.encodedDir, id: ID });
    expect(reachable()).toBe(true);
  });

  test("library.json を消すと、その場で選んでいない動きに戻る", () => {
    const { saveFile, chosenLibrary } = storage;
    write({ path: config.encodedDir, id: ID });
    load("win32");
    saveFile(null);
    expect(chosenLibrary()).toBeNull();
    expect(reachable()).toBe(true);
  });

  test("ensureDir は繋がらなければ作らず、保存先の外は受けない", () => {
    const { ensureDir, StorageUnreachable } = storage;
    write({ path: config.encodedDir, id: ID });
    load("win32");
    const dir = join(config.encodedDir, "番組");
    expect(() => ensureDir(dir)).toThrow(StorageUnreachable);
    writeFileSync(join(config.encodedDir, markerName(ID)), "");
    ensureDir(dir);
    expect(() => ensureDir(join(root, "外"))).toThrow("の外です");
  });

  test("目印ファイルは 2 回書いても通り、markerIds が読む", () => {
    const { writeMarker, markerIds } = storage;
    writeMarker(config.encodedDir, ID);
    writeMarker(config.encodedDir, ID);
    writeFileSync(join(config.encodedDir, `${markerName("x")}`), "");
    expect(markerIds(config.encodedDir)).toContain(ID);
    expect(markerIds(config.encodedDir)).not.toContain("x");
  });
});

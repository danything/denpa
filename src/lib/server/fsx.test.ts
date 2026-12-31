import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { config } = await import("./config");
const root = mkdtempSync(join(tmpdir(), "denpa-fsx-"));
config.encodedDir = join(root, "encoded");

const { fileSize, pruneEmptyDirs, removalsDone, removeInBackground } =
  await import("./fsx");

test("裏で消すファイルは、戻った時点で元の名前では見えない。消し終えたら空のフォルダも消す", async () => {
  const series = join(config.encodedDir, "消す", "S1");
  mkdirSync(series, { recursive: true });
  const path = join(series, "x.mkv");
  writeFileSync(path, "mkv");
  removeInBackground(path);
  expect(existsSync(path)).toBe(false);
  expect(readdirSync(series)).toEqual(["x.mkv.deleting"]);
  await removalsDone();
  expect(existsSync(join(config.encodedDir, "消す"))).toBe(false);
});

test("名前が長くて変えられなければ、その場で消す", () => {
  mkdirSync(config.encodedDir, { recursive: true });
  const path = join(config.encodedDir, `${"x".repeat(248)}.mkv`);
  writeFileSync(path, "mkv");
  removeInBackground(path);
  expect(readdirSync(config.encodedDir)).toEqual([]);
});

test("無いファイルを裏で消しても何も起きない", async () => {
  mkdirSync(config.encodedDir, { recursive: true });
  removeInBackground(join(config.encodedDir, "ない.mkv"));
  removeInBackground(null);
  await removalsDone();
  expect(readdirSync(config.encodedDir)).toEqual([]);
});

test("空になったフォルダを消すのは置き場の中だけ。置き場そのものは残す", () => {
  const series = join(config.encodedDir, "シリーズ", "S1");
  mkdirSync(series, { recursive: true });
  pruneEmptyDirs(join(series, "x.mkv"));
  expect(existsSync(join(config.encodedDir, "シリーズ"))).toBe(false);
  expect(existsSync(config.encodedDir)).toBe(true);
});

test("名前の先頭が置き場と同じだけの隣のフォルダには触らない", () => {
  const beside = join(root, "encoded-old", "S");
  mkdirSync(beside, { recursive: true });
  pruneEmptyDirs(join(beside, "x.mkv"));
  expect(existsSync(beside)).toBe(true);
});

test("大きさを読めないファイルは null", () => {
  expect(fileSize("/no/such/file.ts")).toBeNull();
});

test("フォルダの大きさは null", () => {
  expect(fileSize(root)).toBeNull();
});

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  readLibraryFile,
  removeLibraryFile,
  writeLibraryFile,
} from "./library-file";

const ID = "0123456789abcdef0123456789abcdef";
const file = () =>
  join(mkdtempSync(join(tmpdir(), "denpa-libfile-")), "library.json");

describe("library.json の読み書き", () => {
  test("書いたものをそのまま読める。書きかけのファイルは残らない", () => {
    const path = file();
    const value = {
      path: "E:\\denpa",
      id: ID,
      move: {
        to: "F:\\denpa",
        id: ID,
        state: "stopped" as const,
        reason: "空きが尽きました",
      },
      cleanup: { from: "D:\\denpa", fromId: null, stage: "sync" as const },
      detach: "D:\\denpa",
    };
    writeLibraryFile(path, value);
    expect(readLibraryFile(path)).toEqual(value);
    expect(existsSync(`${path}.writing`)).toBe(false);
  });

  test("無ければ null、消せば無くなる", () => {
    const path = file();
    expect(readLibraryFile(path)).toBeNull();
    writeLibraryFile(path, { path: "E:\\denpa", id: ID });
    removeLibraryFile(path);
    expect(readLibraryFile(path)).toBeNull();
  });

  test("path の無いもの (最初の場所から移している途中) も読める", () => {
    const path = file();
    writeLibraryFile(path, {
      move: { to: "E:\\denpa", id: ID, state: "copying", reason: null },
    });
    expect(readLibraryFile(path)?.path).toBeUndefined();
  });

  test("壊れていれば例外にする", () => {
    for (const text of [
      "{",
      "[]",
      JSON.stringify({ path: "E:\\denpa", id: "短い" }),
      JSON.stringify({ path: "E:\\denpa", id: ID, detach: 1 }),
      JSON.stringify({ move: { to: "E:\\denpa", id: ID, state: "どこか" } }),
      JSON.stringify({
        cleanup: { from: "E:\\denpa", fromId: "x", stage: "sync" },
      }),
      // 絶対パスでないもの
      JSON.stringify({ path: "denpa", id: ID }),
      JSON.stringify({ path: "E:\\denpa", id: ID, detach: "denpa" }),
      JSON.stringify({
        cleanup: { from: "denpa", fromId: null, stage: "sync" },
      }),
    ]) {
      const path = file();
      writeFileSync(path, text);
      expect(() => readLibraryFile(path)).toThrow();
    }
  });
});

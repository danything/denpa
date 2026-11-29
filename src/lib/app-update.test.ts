import { describe, expect, test } from "bun:test";

import { loadsFully, type Move } from "./app-update";

const at = (path: string) => ({ url: new URL(path, "http://denpa.local") });

const move = (over: Partial<Move>): Move => ({
  type: "link",
  willUnload: false,
  from: at("/"),
  to: at("/guide"),
  ...over,
});

describe("loadsFully", () => {
  test("リンクで別の画面へ移るときは読み込みに替える", () => {
    expect(loadsFully(move({}))).toBe(true);
  });

  test("goto で別の画面へ移るときも替える", () => {
    expect(loadsFully(move({ type: "goto" }))).toBe(true);
  });

  test("同じパスで ? だけ変わる移動は替えない (入力中の絞り込み)", () => {
    expect(
      loadsFully(
        move({ type: "goto", from: at("/search?q=a"), to: at("/search?q=ab") }),
      ),
    ).toBe(false);
    expect(loadsFully(move({ from: at("/guide"), to: at("/guide#bs") }))).toBe(
      false,
    );
  });

  test("戻る・進むとフォームの送信は替えない", () => {
    expect(loadsFully(move({ type: "popstate" }))).toBe(false);
    expect(loadsFully(move({ type: "form" }))).toBe(false);
  });

  test("ページを離れる移動と、行き先の無い移動は替えない", () => {
    expect(loadsFully(move({ willUnload: true }))).toBe(false);
    expect(loadsFully(move({ to: null }))).toBe(false);
  });

  test("開いた直後 (前の画面が無い) の goto は替える", () => {
    expect(loadsFully(move({ type: "goto", from: null }))).toBe(true);
  });
});

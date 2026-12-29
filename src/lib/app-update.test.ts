import { describe, expect, test } from "bun:test";

import { keepsOnReturn, loadsFully, type Move } from "./app-update";
import { RETURN_PATH } from "./niconico";

const at = (path: string, route: string | null = path) => ({
  url: new URL(path, "http://denpa.local"),
  route: { id: route },
});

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

  test("録画を裏で消している間は替えない (断られた理由と端末のコピーの片付けを失わない)", () => {
    const back = move({ type: "goto", from: at("/watch/1"), to: at("/") });
    expect(loadsFully(back)).toBe(true);
    expect(loadsFully(back, true)).toBe(false);
  });

  test("開いた直後 (前の画面が無い) の goto は替える", () => {
    expect(loadsFully(move({ type: "goto", from: null }))).toBe(true);
  });
});

describe("ニコニコとの連携の戻り先", () => {
  test("戻り先から移るときは替えない (戻り先を履歴に残さない)", () => {
    expect(
      loadsFully(
        move({
          type: "goto",
          from: at(RETURN_PATH),
          to: at("/settings/integrations#jikkyo"),
        }),
      ),
    ).toBe(false);
  });
});

describe("keepsOnReturn", () => {
  test("/offline・/device・連携の戻り先は、戻ってきても替えない", () => {
    for (const route of ["/offline", "/device", RETURN_PATH])
      expect(keepsOnReturn(route), route).toBe(true);
  });

  test("ほかの画面は替える", () => {
    for (const route of ["/", "/guide", "/settings/general", null])
      expect(keepsOnReturn(route), String(route)).toBe(false);
  });
});

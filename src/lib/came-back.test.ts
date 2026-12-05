import { describe, expect, test } from "bun:test";

import { cameBack, type Left, plainPress } from "./came-back";

const left: Left<string> = { from: "/", to: "/watch/5", value: "row" };

describe("cameBack", () => {
  test("一覧へ戻るリンクで、離れた先から離れた画面へ来たら戻ってきた", () => {
    expect(cameBack(left, "/watch/5", "/", true)).toBe(true);
  });

  test("タブやほかのリンクで開いたら開き直し", () => {
    expect(cameBack(left, "/watch/5", "/", false)).toBe(false);
  });

  test("間にほかの画面を挟んだら開き直し (次の録画へ移ったあと)", () => {
    expect(cameBack(left, "/watch/6", "/", true)).toBe(false);
  });

  test("離れていない画面へ来たら開き直し", () => {
    expect(cameBack(left, "/watch/5", "/guide", true)).toBe(false);
  });

  test("離れたときに覚えたものが無ければ開き直し", () => {
    expect(cameBack(undefined, "/watch/5", "/", true)).toBe(false);
  });
});

describe("plainPress", () => {
  const press = {
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
  };

  test("左ボタンだけならこの画面のまま移る", () => {
    expect(plainPress(press)).toBe(true);
  });

  test("修飾キーや中ボタンでは別のタブで開くので印を付けない", () => {
    expect(plainPress({ ...press, ctrlKey: true })).toBe(false);
    expect(plainPress({ ...press, metaKey: true })).toBe(false);
    expect(plainPress({ ...press, shiftKey: true })).toBe(false);
    expect(plainPress({ ...press, altKey: true })).toBe(false);
    expect(plainPress({ ...press, button: 1 })).toBe(false);
  });
});

import { describe, expect, test } from "bun:test";

import { DEFAULT_CLUT } from "./clut";
import { parseStylesheet } from "./css";
import { BmlDocument } from "./document";
import { PUA_ADDITIONAL } from "./euc";
import { jpegSize, Renderer, type RenderHost } from "./render";
import { parseXml } from "./xml";

/** Renderer が使うだけの小さな DOM (テストに本物のブラウザは無い) */
class FakeNode {
  children: FakeNode[] = [];
  parent: FakeNode | null = null;
  style = { cssText: "" };
  data = "";
  src = "";
  onload: unknown = null;
  constructor(
    readonly ownerDocument: FakeDocument,
    readonly tag: string,
  ) {}
  appendChild(child: FakeNode): FakeNode {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  append(...nodes: FakeNode[]): void {
    for (const node of nodes) this.appendChild(node);
  }
  replaceChildren(): void {
    this.children = [];
  }
  remove(): void {
    if (this.parent === null) return;
    this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  set textContent(text: string) {
    const node = new FakeNode(this.ownerDocument, "#text");
    node.data = text;
    this.children = [node];
  }
}

class FakeDocument {
  createElement(tag: string): FakeNode {
    return new FakeNode(this, tag);
  }
  createTextNode(text: string): FakeNode {
    const node = new FakeNode(this, "#text");
    node.data = text;
    return node;
  }
}

// Renderer は container が ShadowRoot かを見る
(globalThis as { ShadowRoot?: unknown }).ShadowRoot ??= class {};

function spans(node: FakeNode): FakeNode[] {
  return [
    ...(node.tag === "span" ? [node] : []),
    ...node.children.flatMap(spans),
  ];
}

describe("外字", () => {
  test("loadDRCS が描いた後に終わっても、外字の画像を描き直す", () => {
    const glyph = String.fromCharCode(PUA_ADDITIONAL + 2 * 94);
    const xml = parseXml(`<bml><body><p>A${glyph}</p></body></bml>`);
    if (xml === null) throw new Error("読めない");
    const doc = new BmlDocument(xml);
    doc.applyRules(parseStylesheet(""));
    let mask: string | null = null;
    const host: RenderHost = {
      fonts: { round: "r", boldRound: "b", square: "s" },
      clut: () => DEFAULT_CLUT,
      resolution: () => ({ width: 960, height: 540 }),
      image: () => null,
      drcs: () => mask,
      finished: () => {},
    };
    const container = new FakeDocument().createElement("div");
    const renderer = new Renderer(
      container as unknown as HTMLElement,
      doc,
      host,
      () => {},
    );
    renderer.draw();
    const masked = (): boolean =>
      spans(container).some((s) => s.style.cssText.includes("mask-image"));
    expect(masked()).toBe(false);
    // 外字が届いた (エンジンは文書を touch して描き直させる)
    mask = "blob:drcs";
    doc.touch();
    renderer.draw();
    expect(masked()).toBe(true);
  });
});

/*
 * **JPEG を描く大きさは、背景と object で同じ決まり** (`jpegSize`)。960x540 の面では半分にし、
 * 描く箱も画像も 960x540 のときだけそのまま
 */
describe("JPEG の大きさ", () => {
  test("960x540 の面では半分。箱と画像がどちらも 960x540 のときだけそのまま", () => {
    const full = { width: 960, height: 540 };
    expect(jpegSize(960, full, [960, 540])).toEqual([960, 540]);
    expect(jpegSize(960, { width: 100, height: 50 }, [960, 540])).toEqual([
      480, 270,
    ]);
    expect(jpegSize(960, full, [201, 101])).toEqual([100, 50]);
  });

  test("720x480 の面はそのまま", () => {
    expect(jpegSize(720, { width: 100, height: 50 }, [200, 100])).toEqual([
      200, 100,
    ]);
  });

  /** 960x540 の画像を、100x50 の div の背景と、100x50 の object に描く */
  function drawBoth(): { background: string; object: FakeNode } {
    const xml = parseXml(
      `<bml><body><div id="d" style="left:0px;top:0px;width:100px;height:50px;background-image:url(a.jpg)"></div><object type="image/jpeg" data="a.jpg" style="left:0px;top:60px;width:100px;height:50px"/></body></bml>`,
    );
    if (xml === null) throw new Error("読めない");
    const doc = new BmlDocument(xml);
    doc.applyRules(parseStylesheet(""));
    const host: RenderHost = {
      fonts: { round: "r", boldRound: "b", square: "s" },
      clut: () => DEFAULT_CLUT,
      resolution: () => ({ width: 960, height: 540 }),
      image: () => ({ url: "blob:a", width: 960, height: 540 }),
      drcs: () => null,
      finished: () => {},
    };
    const container = new FakeDocument().createElement("div");
    new Renderer(
      container as unknown as HTMLElement,
      doc,
      host,
      () => {},
    ).draw();
    const all = (node: FakeNode): FakeNode[] => [
      node,
      ...node.children.flatMap(all),
    ];
    const nodes = all(container);
    const background =
      nodes
        .map((n) => n.style.cssText)
        .find((css) => css.includes("background-image")) ?? "";
    const object = nodes.find((n) => n.tag === "img");
    if (object === undefined) throw new Error("img がありません");
    return { background, object };
  }

  test("背景と object で同じ大きさに描く (960x540 の画像でも箱が小さければ半分)", () => {
    const { background, object } = drawBoth();
    expect(background).toContain("background-size:480px 270px");
    const style = object.style as unknown as { width: string; height: string };
    expect([style.width, style.height]).toEqual(["480px", "270px"]);
  });
});

describe("input", () => {
  test("値を枠の中に描き、type=password は伏せる。値を書き換えたら描き直す", () => {
    const xml = parseXml(
      `<bml><body><input id="a" value="あい"/><input id="b" type="password" value="abc"/></body></bml>`,
    );
    if (xml === null) throw new Error("読めない");
    const doc = new BmlDocument(xml);
    doc.applyRules(parseStylesheet(""));
    const host: RenderHost = {
      fonts: { round: "r", boldRound: "b", square: "s" },
      clut: () => DEFAULT_CLUT,
      resolution: () => ({ width: 960, height: 540 }),
      image: () => null,
      drcs: () => null,
      finished: () => {},
    };
    const container = new FakeDocument().createElement("div");
    const renderer = new Renderer(
      container as unknown as HTMLElement,
      doc,
      host,
      () => {},
    );
    const shown = (): string[] =>
      spans(container).map((s) => s.children[0]?.data ?? "");
    renderer.draw();
    expect(shown()).toEqual(["あい", "***"]);
    doc.getElementById("a")!.value = "う";
    renderer.draw();
    expect(shown()).toEqual(["う", "***"]);
  });
});

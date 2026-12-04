import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { DRCS_REPLACE } from "./b24-tables.js";
import { B24CaptionDecoder } from "./b24caption.js";
import { decodeGrey } from "./drcs-smooth.js";
import {
  drcsUnit,
  encodeAribText,
  management,
  statement,
  text,
  unit,
} from "./synth-caption.js";

/** CSI の並び。`csi('170;30', 0x5f)` は SDP */
const csi = (params: string, final: number) => [
  0x9b,
  ...[...params].map((c) => c.charCodeAt(0)),
  0x20,
  final,
];
/** APS (行, 桁) */
const aps = (row: number, col: number) => [0x1c, 0x40 | row, 0x40 | col];

/** 放送でよく見る字幕文の冒頭。960x540・表示区画 620x480 を (170,30) に・36 ドット・字間 4・行間 24 */
const HEAD = [
  ...csi("7", 0x53), // SWF
  ...csi("620;480", 0x56), // SDF
  ...csi("170;30", 0x5f), // SDP
  ...csi("36;36", 0x57), // SSM
  ...csi("4", 0x58), // SHS
  ...csi("24", 0x59), // SVS
];

function decoder(): B24CaptionDecoder {
  const decoder = new B24CaptionDecoder();
  expect(decoder.decode(management())).toBeNull();
  return decoder;
}

describe("B24CaptionDecoder", () => {
  test("置き場所は libaribcaption と同じ計算 (区画・字の枠・面)", () => {
    const page = decoder().decode(
      text([...HEAD, ...aps(3, 2), ...encodeAribText("字幕")]),
    );
    expect(page).toEqual({
      v: 1,
      plane: [960, 540],
      duration: null,
      runs: [
        {
          // 区画 40x60。APS(3 行, 2 桁) → x = 170 + 2×40、下端 = 30 + 4×60
          x: 250,
          y: 210,
          w: 40,
          h: 60,
          fx: 2,
          fy: 12,
          size: 36,
          scaleX: 1,
          text: "字幕",
          fg: "#ffffffff",
          bg: "#00000000",
        },
      ],
    });
  });

  test("中型 (MSZ) では英数を半角の字にして縮めず、漢字は横を半分に縮める", () => {
    const page = decoder().decode(
      text([...HEAD, ...aps(0, 0), 0x89, ...encodeAribText("AB字")]),
    );
    expect(page?.runs.map((r) => [r.x, r.w, r.text, r.scaleX])).toEqual([
      [170, 20, "AB", 1],
      [210, 20, "字", 0.5],
    ]);
  });

  test("色・縁取り・囲み・下線・点滅・ルビは並びを分けて持つ", () => {
    const page = decoder().decode(
      text([
        ...HEAD,
        ...aps(1, 0),
        0x81, // RDF
        0x90,
        0x50 | 0x04, // 背景を青
        ...encodeAribText("赤"),
        0x87, // WHF
        ...csi("1;7", 0x63), // ORN 縁取り 組 0 の 7 (白)
        0x97,
        0x4f, // HLC 四方
        0x9a, // STL
        0x91,
        0x40, // FLC 点滅
        ...encodeAribText("白"),
        0x88, // SSZ
        ...encodeAribText("る"),
      ]),
    );
    const [red, white, ruby] = page?.runs ?? [];
    expect(red).toMatchObject({ text: "赤", fg: "#ff0000ff", bg: "#0000ffff" });
    expect(red?.stroke).toBeUndefined();
    expect(white).toMatchObject({
      text: "白",
      fg: "#ffffffff",
      stroke: "#ffffffff",
      box: 15,
      underline: true,
      flash: true,
    });
    expect(ruby).toMatchObject({
      text: "る",
      size: 18,
      w: 20,
      h: 30,
      ruby: true,
    });
  });

  test("CS だけなら「消す」1 枚、待ち (TIME) だけなら何も出さない", () => {
    const d = decoder();
    expect(d.decode(text([0x0c]))).toEqual({
      v: 1,
      plane: [960, 540],
      duration: null,
      runs: [],
    });
    expect(d.decode(text([0x9d, 0x20, 0x40 | 30]))).toBeNull();
  });

  test("待ち (TIME) のある字幕は出しておく長さを持つ", () => {
    const page = decoder().decode(
      text([
        ...HEAD,
        ...aps(0, 0),
        ...encodeAribText("字"),
        0x9d,
        0x20,
        0x40 | 25,
      ]),
    );
    expect(page?.duration).toBe(2500);
  });

  test("APR で次の行の先頭へ。束ねるのは同じ行で続いているものだけ", () => {
    const page = decoder().decode(
      text([
        ...HEAD,
        ...aps(0, 3),
        ...encodeAribText("一"),
        0x0d,
        ...encodeAribText("二"),
      ]),
    );
    expect(page?.runs.map((r) => [r.x, r.y, r.text])).toEqual([
      [290, 30, "一"],
      [170, 90, "二"],
    ]);
  });

  test("表で空いている点はゲタ (〓) にする (「�」はフォントに無い)", () => {
    const page = decoder().decode(
      text([
        ...HEAD,
        ...aps(0, 0),
        // 漢字の表の 87 区 1 点 (追加記号の空き)、8 区 63 点 (JIS X 0213 にも無い点)
        ...[0x77, 0x21, 0x28, 0x5f],
        ...encodeAribText("字"),
      ]),
    );
    expect(page?.runs.map((r) => r.text)).toEqual(["〓〓字"]);
  });

  test("JIS X 0213 の 1 面・2 面を読む", () => {
    const page = decoder().decode(
      text([
        ...HEAD,
        ...aps(0, 0),
        // 漢字集合の 3 区 1 点 (JIS X 0213 にだけある字) と 85 区 1 点 (追加漢字)
        ...[0x23, 0x21, 0x75, 0x21],
        // JIS 互換漢字 1 面の 85 区 1 点 (第 3 水準の漢字)
        ...[0x1b, 0x24, 0x39, 0x75, 0x21],
        // JIS 互換漢字 2 面の 1 区 1 点と 94 区 94 点 (空き)
        ...[0x1b, 0x24, 0x3a, 0x21, 0x21, 0x7e, 0x7e],
      ]),
    );
    expect(page?.runs.map((r) => r.text)).toEqual(["▷㐂擄𠂉〓"]);
  });

  test("2 つのコードポイントの字は 1 区画の run にする (joined)", () => {
    const page = decoder().decode(
      text([
        ...HEAD,
        ...aps(0, 0),
        ...encodeAribText("字"),
        // 4 区 87 点 (か + 半濁点)・11 区 70 点 (声調の組)
        ...[0x24, 0x77, 0x2b, 0x66],
        ...encodeAribText("字"),
      ]),
    );
    const runs = page?.runs ?? [];
    expect(runs.map((r) => [r.text, r.joined])).toEqual([
      ["字", undefined],
      ["か゚", true],
      ["˥˩", true],
      ["字", undefined],
    ]);
    // 区画は 1 つずつ右へ
    expect(runs.map((r) => r.x - runs[0]!.x)).toEqual(
      [0, 1, 2, 3].map((i) => i * runs[0]!.w),
    );
  });

  test("置き換えられない外字は画像で送る (なめらかにした濃淡。drcs-smooth.ts)", () => {
    const rows = [
      "#.......",
      ".#......",
      "..#.....",
      "...#....",
      "....#...",
      ".....#..",
      "......#.",
      ".......#",
    ];
    const page = decoder().decode(
      statement([
        ...drcsUnit(0x21, rows),
        ...unit(0x20, [...HEAD, ...aps(0, 0), 0x1b, 0x28, 0x20, 0x41, 0x21]),
      ]),
    );
    expect(page?.runs).toHaveLength(1);
    const run = page?.runs[0];
    expect(run).toMatchObject({ text: "〓", drcs: String((1 << 16) | 0x21) });
    const drcs = page?.drcs?.[run?.drcs ?? ""];
    expect(drcs).toMatchObject({ w: 64, h: 64, depth: 16, bits: 4 });
    // 元の画像の MD5 も添える (置き換え表に足すときに使う)
    const raw = Uint8Array.from([
      0x80, 0x40, 0x20, 0x10, 0x08, 0x04, 0x02, 0x01,
    ]);
    expect(drcs?.md5).toBe(createHash("md5").update(raw).digest("hex"));
    // 8 倍にした斜めの線。線の上は濃く、離れたところは空く
    const g = decodeGrey(
      64,
      64,
      16,
      4,
      Uint8Array.from(Buffer.from(drcs?.data ?? "", "base64")),
    );
    for (const i of [4, 20, 36, 52]) {
      expect(g.pixels[i * 64 + i]).toBe(255);
      expect(g.pixels[i * 64 + ((i + 32) % 64)]).toBe(0);
    }
  });

  describe("4 階調の外字は、2 画素ずらした画像が表にあればその字にする", () => {
    /** 4 階調の外字 1 つと、それを書いた本文 */
    const drcsPage = (rows: string[]) =>
      decoder().decode(
        statement([
          ...drcsUnit(0x21, rows, 4),
          ...unit(0x20, [...HEAD, ...aps(0, 0), 0x1b, 0x28, 0x20, 0x41, 0x21]),
        ]),
      );
    /** 表に足す前の MD5 (置き換えられないので JSON に付く) */
    const md5Of = (rows: string[]) => {
      const page = drcsPage(rows);
      return page?.drcs?.[page.runs[0]?.drcs ?? ""]?.md5 ?? "";
    };
    /** 表に `rows` の画像を剝 (U+525D) として足して `run` を呼ぶ */
    const registered = (rows: string[], run: () => void) => {
      const md5 = md5Of(rows);
      expect(md5).toMatch(/^[0-9a-f]{32}$/);
      DRCS_REPLACE.set(md5, 0x525d);
      try {
        run();
      } finally {
        DRCS_REPLACE.delete(md5);
      }
    };
    const TABLE = ["..3.....", "..23....", "..1.2...", "..333..."];

    test("右へずれた画像", () => {
      registered(TABLE, () => {
        const page = drcsPage(["....3...", "....23..", "....1.2.", "....333."]);
        expect(page?.runs[0]?.text).toBe("剝");
        expect(page?.runs[0]?.drcs).toBeUndefined();
      });
    });

    test("左へずれた画像", () => {
      registered(TABLE, () => {
        const page = drcsPage(["3.......", "23......", "1.2.....", "333....."]);
        expect(page?.runs[0]?.text).toBe("剝");
      });
    });

    test("ずらすとはみ出す側に点のある画像はずらさない", () => {
      // 右へずらすと右端の 3 が落ち、左へずらすと左端の 3 が落ちる
      registered(["..3.....", "........", "........", "........"], () => {
        const page = drcsPage(["3......3", "........", "........", "........"]);
        expect(page?.runs[0]?.text).toBe("〓");
      });
      registered(["......3.", "........", "........", "........"], () => {
        const page = drcsPage(["3......3", "........", "........", "........"]);
        expect(page?.runs[0]?.text).toBe("〓");
      });
    });
  });

  test("外字の置き換え表には libaribcaption の master で増えた剝も入っている", () => {
    for (const md5 of [
      "a285d3d642cfc69fc8eab3f3ea9b0ac9",
      "f7a3b72fddee0af3248db4014d8b90fa",
      "af3041d6f3b71c5c457f48df927b4fe7",
    ])
      expect(DRCS_REPLACE.get(md5)).toBe(0x525d);
  });

  test("外字の置き換え表には denpa で足した分も入っている", () => {
    expect(DRCS_REPLACE.get("dedbee40c06e17b51932431dc8cd8334")).toBe(0x8fc2);
    expect(DRCS_REPLACE.get("c7b93e8e27f686cbeeb88e871c17327c")).toBe(0x300a);
    expect(DRCS_REPLACE.get("e806d1481cfa721da5f60413531f39bd")).toBe(0x1f4f1);
    expect(DRCS_REPLACE.get("d9b5d861024ce112c12fa5f155bb1af3")).toBe(0x1f50a);
    expect(DRCS_REPLACE.get("d1e6371a34eaf49154ea6a4d0e9064ac")).toBe(0x1f50a);
    expect(DRCS_REPLACE.get("22db8ff6ac75b60b76a15a6e9c42a5db")).toBe(0x1f4fa);
    expect(DRCS_REPLACE.get("44cbc7dc0af84f6ab857f00a9bc2560a")).toBe(0x1f4fa);
  });

  test("追加記号 (90 区〜) は Unicode の字にする", () => {
    // 90 区 48 点は「[字]」の囲み文字 (U+1F228 ではなく libaribcaption の表のとおり)
    const page = decoder().decode(
      text([...HEAD, ...aps(0, 0), 0x1b, 0x24, 0x3b, 0x7a, 0x50]),
    );
    expect(page?.runs[0]?.text.codePointAt(0)).toBeGreaterThan(0x2000);
  });

  test("同じ群の字幕管理データは送り直しとして読まない (書式を巻き戻さない)", () => {
    const d = decoder();
    // 1920x1080 に切り替えたあと、同じ群の管理データが来ても 960x540 に戻さない
    expect(
      d.decode(text([...csi("5", 0x53), ...aps(0, 0), ...encodeAribText("字")]))
        ?.plane,
    ).toEqual([1920, 1080]);
    expect(d.decode(management())).toBeNull();
    expect(
      d.decode(text([...aps(0, 0), ...encodeAribText("字")]))?.plane,
    ).toEqual([1920, 1080]);
    // 群が替われば読み直す
    expect(d.decode(management({ group: 1 }))).toBeNull();
    expect(
      d.decode(text([...aps(0, 0), ...encodeAribText("字")]))?.plane,
    ).toEqual([960, 540]);
  });

  test("壊れた並びでは止まるが、そこまでの字は出す", () => {
    // 0xFF は図形でも制御でもない
    const page = decoder().decode(
      text([
        ...HEAD,
        ...aps(0, 0),
        ...encodeAribText("字"),
        0xff,
        ...encodeAribText("幕"),
      ]),
    );
    expect(page?.runs.map((r) => r.text)).toEqual(["字"]);
  });

  test("字幕ではない PES (データ識別が違う) は読まない", () => {
    const data = text(encodeAribText("字"));
    data[0] = 0x81;
    expect(decoder().decode(data)).toBeNull();
  });
});

/**
 * **字幕 1 本に言語が複数ある放送** (データグループの番号 1〜8。何番がどの言語かは字幕管理データの ISO 639)。
 * デコーダは 1 つの言語だけを読み、載っている言語を `languages` に出す
 */
describe("字幕の言語", () => {
  const both = management({ languages: ["jpn", "eng"] });
  const words = (page: ReturnType<B24CaptionDecoder["decode"]>) =>
    page?.runs.map((r) => r.text).join("");

  test("字幕管理データから載っている言語を読む (名前つき)", () => {
    const decoder = new B24CaptionDecoder();
    decoder.decode(both);
    expect(decoder.languages).toEqual([
      { index: 1, code: "jpn", label: "日本語" },
      { index: 2, code: "eng", label: "英語" },
    ]);
  });

  test("既定は第 1 言語だけを読み、第 2 言語の字幕文は捨てる", () => {
    const decoder = new B24CaptionDecoder();
    decoder.decode(both);
    expect(words(decoder.decode(text(encodeAribText("字幕"), 1)))).toBe("字幕");
    expect(decoder.decode(text(encodeAribText("えいご"), 2))).toBeNull();
  });

  test("第 2 言語を選べば第 2 言語だけを読む", () => {
    const decoder = new B24CaptionDecoder(2);
    decoder.decode(both);
    expect(decoder.decode(text(encodeAribText("字幕"), 1))).toBeNull();
    expect(words(decoder.decode(text(encodeAribText("えいご"), 2)))).toBe(
      "えいご",
    );
  });

  test("8 言語まで読む", () => {
    const decoder = new B24CaptionDecoder(8);
    decoder.decode(
      management({
        languages: ["jpn", "eng", "kor", "zho", "fra", "deu", "ita", "spa"],
      }),
    );
    expect(decoder.languages.map((l) => l.index)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
    expect(words(decoder.decode(text(encodeAribText("字幕"), 8)))).toBe("字幕");
  });

  test("書式は選んだ言語のものを使う", () => {
    const decoder = new B24CaptionDecoder(2);
    // 第 1 言語は 960x540 (SWF 7)、第 2 言語は 720x480 (SWF 9)。書式は言語ごとに書いてある
    decoder.decode(management({ languages: ["jpn", "eng"], formats: [8, 10] }));
    expect(decoder.decode(text(encodeAribText("A"), 2))?.plane).toEqual([
      720, 480,
    ]);
  });
});

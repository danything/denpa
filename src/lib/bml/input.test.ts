import { describe, expect, test } from "bun:test";

import { fit } from "./input";

describe("fit", () => {
  test("EUC-JP で持てない字 (絵文字・JIS X 0208 に無い漢字・半角カナ・制御文字) を捨て、字の数で切る", () => {
    expect(fit("あ😀𠮷ｱ\tb漢字", "all", 40)).toBe("あb漢字");
    expect(fit("あいうえお", "all", 3)).toBe("あいう");
  });

  test("字の種類に幅とかなを合わせ、合わない字を捨てる", () => {
    expect(fit("１２a3", "number", 40)).toBe("123");
    expect(fit("Ab 1!", "alphabet", 40)).toBe("Ab !");
    expect(fit("ａB　あ", "hankaku", 40)).toBe("aB ");
    expect(fit("a1 ア", "zenkaku", 40)).toBe("ａ１　ア");
    expect(fit("あいヴ", "katakana", 40)).toBe("アイヴ");
    expect(fit("アイ", "hiragana", 40)).toBe("あい");
  });
});

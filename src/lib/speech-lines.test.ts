import { describe, expect, test } from "bun:test";

import {
  speechContinues,
  speechLines,
  speechPage,
  speechRows,
  type SpeechToken,
} from "./speech-lines";

/** 1 字ずつ `step` 秒おきに出た文字 */
function spoken(text: string, from: number, step = 0.15): SpeechToken[] {
  return [...text].map((char, i) => [from + i * step, char]);
}

describe("文字の並びを 1 枚ずつに分ける", () => {
  test("文の終わりで切り、少し前に出して少し後に消す", () => {
    const lines = speechLines([
      ...spoken("今日は晴れです。", 10),
      ...spoken("明日は雨でしょう。", 14),
    ]);
    expect(lines.map((line) => line[2])).toEqual([
      "今日は晴れです。",
      "明日は雨でしょう。",
    ]);
    // 最後の「す」は 10.9 秒。句点の時刻では延ばさない
    expect(lines[0]).toEqual([9_800, 11_400, "今日は晴れです。"]);
  });

  test("声が 0.8 秒空いたら切る。遅れて出た句点は前の 1 枚に付ける", () => {
    const lines = speechLines([
      ...spoken("そうですね", 1),
      [3.5, "。"],
      ...spoken("では", 5),
      ...spoken("次です", 6.5),
    ]);
    expect(lines.map((line) => line[2])).toEqual([
      "そうですね。",
      "では",
      "次です",
    ]);
  });

  test("短い 1 枚も 1 秒は出し、次の 1 枚とは重ねない", () => {
    const lines = speechLines([
      [1, "はい。"],
      [1.5, "どうぞ。"],
    ]);
    expect(lines).toEqual([
      [800, 1_300, "はい。"],
      [1_300, 2_300, "どうぞ。"],
    ]);
  });

  test("40 字と 7 秒を超えない。切るなら「、」の後", () => {
    const long = `${"あ".repeat(30)}、${"い".repeat(30)}。`;
    const lines = speechLines(spoken(long, 0, 0.1));
    expect(lines.map((line) => line[2]).join("")).toBe(long);
    expect(lines[0]![2]).toBe(`${"あ".repeat(30)}、`);
    const slow = speechLines(spoken("ゆ".repeat(30), 0, 0.5));
    for (const [start, end, text] of [...lines, ...slow]) {
      expect([...text].length).toBeLessThanOrEqual(40);
      expect(end - start).toBeLessThanOrEqual(7_000);
      expect(end).toBeGreaterThan(start);
    }
    expect(slow.map((line) => line[2]).join("").length).toBe(30);
  });

  test("「、」が無く長い文は、文節の境目で切る。1 枚の中の行も単語の途中で折らない", () => {
    const text =
      "続いてのニュースです東京都内の新型コンピューターセンターで大規模なシステム障害が発生し利用者に影響が出ました";
    const lines = speechLines(spoken(text, 0, 0.1));
    expect(lines.map((line) => speechRows(line[2]))).toEqual([
      [
        "続いてのニュースです東京都内の",
        "新型コンピューターセンターで大規模な",
      ],
      ["システム障害が発生し", "利用者に影響が出ました"],
    ]);
  });

  test("声の無い字だけなら何も出さない", () => {
    expect(speechLines([[1, "。"]])).toEqual([]);
    expect(speechLines([])).toEqual([]);
  });
});

describe("1 枚を行に分けて置く", () => {
  test("20 字までは 1 行。超えたら「、」の後か、真ん中に近い文節の境目で 2 行にする", () => {
    expect(speechRows("あ".repeat(20))).toEqual(["あ".repeat(20)]);
    expect(speechRows(`${"あ".repeat(12)}、${"い".repeat(12)}`)).toEqual([
      `${"あ".repeat(12)}、`,
      "い".repeat(12),
    ]);
    // 助詞や「ています」を行の先頭に置かない
    expect(speechRows("警察と消防が火事の詳しい原因を調べています")).toEqual([
      "警察と消防が火事の",
      "詳しい原因を調べています",
    ]);
    expect(speechRows("あ".repeat(40)).map((row) => row.length)).toEqual([
      20, 20,
    ]);
    // 行の先頭に小さい字を置かない
    const rows = speechRows(`${"あ".repeat(11)}ゃ${"い".repeat(10)}`);
    expect(rows[1]!.startsWith("ゃ")).toBe(false);
  });

  test("下の中央に置き、半角の英数字は全角にする", () => {
    const page = speechPage("NHKは10時です", 2_000);
    expect(page.duration).toBe(2_000);
    expect(page.runs).toHaveLength(1);
    const run = page.runs[0]!;
    expect(run.text).toBe("ＮＨＫは１０時です");
    expect(run.x * 2 + [...run.text].length * run.w).toBe(960);
    expect(run.y + run.h).toBe(510);
    const two = speechPage("あ".repeat(30), 2_000);
    expect(two.runs.map((r) => r.y)).toEqual([390, 450]);
  });

  test("文が次へ続く 1 枚は、末尾の「、」を「➡」に替える。20 字の行も面に収まる", () => {
    const text = (...args: Parameters<typeof speechPage>) =>
      speechPage(...args).runs.map((run) => run.text);
    expect(text("今日は、", 2_000, true)).toEqual(["今日は➡"]);
    expect(text("東京の", 2_000, true)).toEqual(["東京の➡"]);
    expect(text("今日は、", 2_000)).toEqual(["今日は、"]);
    const two = speechPage("あ".repeat(40), 2_000, true).runs;
    expect(two.map((run) => [...run.text].length)).toEqual([20, 21]);
    for (const run of two) {
      expect(run.x).toBeGreaterThanOrEqual(0);
      expect(run.x + [...run.text].length * run.w).toBeLessThanOrEqual(960);
    }
  });
});

describe("文が次の 1 枚へ続くか", () => {
  const marks = (tokens: SpeechToken[]) => {
    const lines = speechLines(tokens);
    return lines.map((line, i) => speechContinues(line, lines[i + 1]));
  };

  test("長くて途中で切った 1 枚は続く。文の終わりは続かない", () => {
    const text = `${"あ".repeat(30)}${"い".repeat(30)}。`;
    expect(marks([...spoken(text, 0, 0.1), ...spoken("次です。", 7)])).toEqual([
      true,
      false,
      false,
    ]);
    expect(marks([...spoken("「本当ですか？」", 0), [1.3, "はい。"]])[0]).toBe(
      false,
    );
  });

  test("「。」が無くても、声の切れ目で分けた 1 枚は続かない", () => {
    expect(
      marks([...spoken("そうですね", 0), ...spoken("では次です", 1.45)]),
    ).toEqual([false, false]);
    // 物差しを直すときの丸めで、間が 100 ms より短くなったもの
    expect(
      speechContinues([0, 1_500, "そうですね"], [1_599, 3_000, "では"]),
    ).toBe(false);
    // 1 秒に延ばして次と間が空かないもの
    expect(marks([[1, "え"], ...spoken("何ですか", 1.8)])).toEqual([
      false,
      false,
    ]);
  });

  test("助詞で終わる 1 枚は、0.5 秒以内に次があれば続く。言い終わりにもなる語は続かない", () => {
    const at = (text: string, next = 2_500) =>
      speechContinues([1_000, 2_000, text], [next, 9_000, "次"]);
    for (const text of "私たちは でも 生活を だから 先生の そういう中で シワが".split(
      " ",
    ))
      expect([text, at(text)]).toEqual([text, true]);
    for (const text of "待って 急いで なんで 帰るから いいのに すみませんが どこ行くの どうしたの 誰の なに あはは こんにちは ドラマ".split(
      " ",
    ))
      expect([text, at(text)]).toEqual([text, false]);
    expect(at("私たちは", 2_501)).toBe(false);
  });

  test("「、」で終わる 1 枚は、2 秒以内に次があれば続く", () => {
    const at = (next: number) =>
      speechContinues([1_000, 2_000, "今日は、"], [next, 9_000, "晴れ"]);
    expect(at(4_000)).toBe(true);
    expect(at(4_001)).toBe(false);
    expect(speechContinues([1_000, 2_000, "今日は、"], undefined)).toBe(false);
  });
});

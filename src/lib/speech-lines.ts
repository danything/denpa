import type { CaptionPage, CaptionRun } from "@danything/arib/caption-text";

/**
 * **音声から作った字幕の、1 枚の区切り方と置き方** (`server/generated-captions.ts`)。
 * `denpa-asr` (asr/main.cpp) は文字と時刻を並べるだけなので、ここで 1 枚ずつに分け、放送の字幕と同じ形式 (`CaptionPage`) にする
 */

/** `denpa-asr` の 1 文字ぶん。[声が出た時刻 (秒), 文字]。文字は数文字まとまっていることがある */
export type SpeechToken = readonly [number, string];

/** 字幕の 1 枚。[出す時刻 (ms), 消す時刻 (ms), 文字] */
export type SpeechLine = [number, number, string];

/** 1 行の字数と、1 枚の行数 */
const COLUMNS = 20;
const ROWS = 2;
const MOST = COLUMNS * ROWS;
/** これだけ声が空いたら次の 1 枚にする (秒) */
const PAUSE = 0.8;
/** 最初の文字のどれだけ前に出し、最後の文字のどれだけ後に消すか (秒) */
const LEAD = 0.2;
const TAIL = 0.5;
/** 1 枚を出しておく長さ (秒) */
const SHORTEST = 1;
const LONGEST = 7;

/** 文の終わり。ここで次の 1 枚にする */
const END = /[。？！?!]$/;
/** 行や 1 枚の先頭に置かない字 */
const NOT_FIRST =
  /^[、。，．・？！?!ー」』）)ぁぃぅぇぉっゃゅょァィゥェォッャュョ々]/;
/** 声の無い字だけ */
const SILENT = /^[\s、。，．・？！?!]*$/;

interface Char {
  at: number;
  text: string;
}

/** 文字の並びを、字幕の 1 枚ずつに分ける。時刻は渡されたものと同じ物差し */
export function speechLines(tokens: readonly SpeechToken[]): SpeechLine[] {
  const cues: Char[][] = [];
  let cue: Char[] = [];
  const close = (): void => {
    if (cue.length > 0) cues.push(cue);
    cue = [];
  };
  for (const [at, text] of tokens) {
    // 読点と句点は声が無く、間を空けて出ることがある。前の 1 枚に付け、間も数えない
    const mark = SILENT.test(text);
    const last = cue.at(-1);
    if (last !== undefined && !mark && at - last.at >= PAUSE) close();
    for (const char of text)
      cue.push({ at: mark ? (cue.at(-1)?.at ?? at) : at, text: char });
    // 長すぎれば、入るところまでを 1 枚にする
    while (tooLong(cue)) {
      const cut = cutAt(cue);
      cues.push(cue.slice(0, cut));
      cue = cue.slice(cut);
    }
    if (END.test(text)) close();
  }
  close();

  const lines: SpeechLine[] = [];
  for (const chars of cues) {
    const text = chars
      .map((char) => char.text)
      .join("")
      .trim();
    if (SILENT.test(text)) continue;
    const start = Math.max(0, chars[0]!.at - LEAD);
    const end = Math.min(
      start + LONGEST,
      Math.max(start + SHORTEST, chars.at(-1)!.at + TAIL),
    );
    const before = lines.at(-1);
    // 前の 1 枚と重ねない
    if (before !== undefined && before[1] > start * 1000)
      before[1] = Math.round(start * 1000);
    lines.push([Math.round(start * 1000), Math.round(end * 1000), text]);
  }
  return lines;
}

/** 1 枚に入らないか。文の終わりの句点は 1 字あふれても待つ (次の 1 枚が句点だけにならないよう) */
function tooLong(cue: readonly Char[]): boolean {
  return (
    cue.length > MOST ||
    (cue.length > 1 && cue.at(-1)!.at - cue[0]!.at > LONGEST - LEAD - TAIL)
  );
}

/** 長すぎる 1 枚をどこで切るか。後ろ半分にある最後の「、」の後、無ければ入る字数 */
function cutAt(cue: readonly Char[]): number {
  const fits = cue.filter(
    (char, i) => i < MOST && char.at - cue[0]!.at <= LONGEST - LEAD - TAIL,
  ).length;
  const most = Math.min(Math.max(1, fits), cue.length - 1);
  for (let i = most; i > most / 2; i--) if (cue[i - 1]!.text === "、") return i;
  for (let i = most; i > most / 2; i--)
    if (!NOT_FIRST.test(cue[i]!.text)) return i;
  return most;
}

/** 1 枚の文字を行に分ける。2 行にするなら、真ん中に近い「、」の後、無ければ真ん中 */
export function speechRows(text: string): string[] {
  const chars = [...text];
  if (chars.length <= COLUMNS) return [text];
  const from = Math.max(1, chars.length - COLUMNS);
  const to = Math.min(COLUMNS, chars.length - 1);
  const middle = chars.length / 2;
  let best = Math.min(to, Math.ceil(middle));
  let score = Number.POSITIVE_INFINITY;
  for (let i = from; i <= to; i++) {
    const rank =
      Math.abs(i - middle) +
      (chars[i - 1] === "、" ? 0 : 100) +
      (NOT_FIRST.test(chars[i]!) ? 1000 : 0);
    if (rank < score) {
      best = i;
      score = rank;
    }
  }
  return [chars.slice(0, best).join(""), chars.slice(best).join("")];
}

/** 字幕の面と、標準の大きさの字の区画 (放送の字幕と同じ。字 36、字間 4、行間 24) */
const PLANE: [number, number] = [960, 540];
const CELL = { w: 40, h: 60, fx: 2, fy: 12, size: 36, scaleX: 1 };
/** いちばん下の行の上端 */
const BOTTOM = 450;

/** 半角の英数字と記号を全角にする (区画が全角 1 字ぶんなので) */
function wide(text: string): string {
  return text.replace(/[ -~]/g, (char) =>
    char === " " ? "　" : String.fromCodePoint(char.codePointAt(0)! + 0xfee0),
  );
}

/** 1 枚を、画面の下の中央に置いた字幕にする */
export function speechPage(text: string, duration: number): CaptionPage {
  const rows = speechRows(text);
  const runs: CaptionRun[] = rows.map((row, i) => ({
    x: Math.round((PLANE[0] - [...row].length * CELL.w) / 2),
    y: BOTTOM - (rows.length - 1 - i) * CELL.h,
    ...CELL,
    text: wide(row),
    fg: "#ffffffff",
    bg: "#00000080",
  }));
  return { v: 1, plane: PLANE, duration, runs };
}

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
/**
 * 前の語に付いて読まれる語。行や 1 枚の先頭に置かない (助詞・助動詞・補助の動詞。単語の分割はこれらを 1 語として返す)
 */
const DEPENDENT = new Set(
  (
    "は が を に へ と も の で や か ね よ な わ ぞ さ て た だ ば ん し " +
    "から まで より ので のに のは のが のを では には とは でも へは って たり だり ても けど けれど ながら " +
    "だけ しか こそ さえ など ほど くらい ぐらい ばかり ずつ として という について によって " +
    "です ます でし まし でした ました ません でしょ でしょう ましょう だっ だった だろう じゃ " +
    "ない なかっ なく なけれ なら たい たら れる られる れ られ せる させる いる い いた いて いま ある あっ あり " +
    "しまっ しまう くる き くれ くれる ください もらっ もらう おり みたい よう ようだ そう らしい " +
    "てい ている ています ていた てる てた でいる こと もの もので"
  ).split(" "),
);
const HIRAGANA = /^[ぁ-ゖー]$/;
const COMMA = /[、，]/;

/** 声の無い字だけ */
const SILENT = /^[\s、。，．・？！?!]*$/;

let segmenter: Intl.Segmenter | null = null;

/** そこで切るときの読みにくさ。`WORD` までなら単語は切れない */
const PHRASE = 10;
const WORD = 40;
const INSIDE = 300;
const FORBIDDEN = 1000;

/**
 * 各文字の前で切るときの読みにくさ (小さいほうがよい)。「、」の後、文節の境目、単語の境目、単語の途中、の順。
 * 文節の境目は、単語の境目のうち、ひらがなの後で漢字・カタカナ・英数字が始まる所か、付いて読まれる語 (`DEPENDENT`) でない
 * ひらがなの語が始まる所とみなす
 */
function breakCosts(chars: readonly string[]): number[] {
  segmenter ??= new Intl.Segmenter("ja", { granularity: "word" });
  const costs = chars.map<number>((char) =>
    NOT_FIRST.test(char) ? FORBIDDEN : INSIDE,
  );
  let at = 0;
  let before = "";
  for (const { segment } of segmenter.segment(chars.join(""))) {
    if (at > 0 && costs[at] !== FORBIDDEN) {
      const joined =
        before === "お" ||
        before === "ご" ||
        !HIRAGANA.test(chars[at - 1]!) ||
        DEPENDENT.has(segment);
      if (COMMA.test(chars[at - 1]!)) costs[at] = 0;
      else if (SILENT.test(chars[at - 1]!)) costs[at] = PHRASE;
      else costs[at] = joined ? WORD : PHRASE;
    }
    at += [...segment].length;
    before = segment;
  }
  return costs;
}

interface Char {
  at: number;
  text: string;
}

/** 文字の並びを、字幕の 1 枚ずつに分ける。時刻は渡されたものと同じ物差し */
export function speechLines(tokens: readonly SpeechToken[]): SpeechLine[] {
  const cues: Char[][] = [];
  let cue: Char[] = [];
  const close = (): void => {
    // 長すぎれば、入るところまでを 1 枚にする。語の区切りは続きの字まで見て決まるので、声の切れ目までためてから分ける
    while (tooLong(cue)) {
      const cut = cutAt(cue);
      cues.push(cue.slice(0, cut));
      cue = cue.slice(cut);
    }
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

/** 1 枚に入らないか (字数か、出しておく長さか、2 行にすると単語の途中で切れるか) */
function tooLong(cue: readonly Char[]): boolean {
  return (
    cue.length > MOST ||
    (cue.length > 1 && cue.at(-1)!.at - cue[0]!.at > LONGEST - LEAD - TAIL) ||
    rowBreak(cue.map((char) => char.text)).cost >= INSIDE
  );
}

/** 文の終わりで終わる 1 枚。かぎ括弧や丸括弧の閉じが続いてもよい */
const FINISHED = /[。？！?!][」』）)]*$/;
/** 「、」で終わる 1 枚の次がこれより後なら、続きとみなさない (ms) */
const CONTINUES = 2_000;
/**
 * たいてい文の途中に来る助詞で終わる 1 枚と、「でも」「だから」だけの 1 枚。「待って」「急いで」「帰るから」「いいのに」「ですが」
 * 「どこ行くの」のように言い終わりにもなるものと、あいさつや相づち (`INTERJECTION`) は除く。「お名前は」のような問いかけは
 * 文字だけでは見分けられず、すぐ返事が来ると「➡」が付く
 */
const PARTICLE =
  /(?:は|(?<![すただん])が|を|(?<!の)に|へ|(?<![んい])で|(?<![うくぐすつぬぶむるたないもん誰])の|^でも|^だから)$/;
const INTERJECTION =
  /(?:こんにちは|こんばんは|[はへ]は|ほんとに|本当に|まじで|なに|^へ)$/;
/** 助詞で終わる 1 枚の次がこれより後なら、続きとみなさない (ms) */
const PARTICLE_GAP = 500;
/**
 * 途中で切った 2 枚の間は、これより空かない (ms)。声の切れ目で分けた 2 枚は 100 ms (`PAUSE` から `LEAD` と `TAIL` を引いた長さ) 以上空く。
 * `denpa-asr` の時刻は 0.08 秒刻みなので、途中で切ったものは 20 ms まで。丸めでずれても見分けられるよう、間に置く
 */
const CUT_GAP = 50;

/**
 * 文が次の 1 枚へ続くか。放送の字幕と同じく、続くなら末尾に「➡」を付ける (`speechPage`)。
 * 「、」で終わるもの・助詞で終わってすぐ次が来るもの・長くて途中で切ったものを続きとみなす。言い終えても「。」が付かないことが
 * あるので、声の切れ目で分けたほかのものには付けない。短い 1 枚は `SHORTEST` まで延ばして次と間が空かないので、長さでも見分ける
 */
export function speechContinues(
  [start, end, text]: SpeechLine,
  next: SpeechLine | undefined,
): boolean {
  if (next === undefined || FINISHED.test(text)) return false;
  const gap = next[0] - end;
  if (/[、，]$/.test(text)) return gap <= CONTINUES;
  if (PARTICLE.test(text) && !INTERJECTION.test(text) && gap <= PARTICLE_GAP)
    return true;
  return gap < CUT_GAP && end - start > SHORTEST * 1000;
}

/** 長すぎる 1 枚をどこで切るか。後ろ半分で、切った所と 2 行に分ける所が読みやすく、長く入る所 */
function cutAt(cue: readonly Char[]): number {
  const fits = cue.filter(
    (char, i) => i < MOST && char.at - cue[0]!.at <= LONGEST - LEAD - TAIL,
  ).length;
  const most = Math.min(Math.max(1, fits), cue.length - 1);
  const chars = cue.map((char) => char.text);
  const costs = breakCosts(chars);
  let best = most;
  let score = Number.POSITIVE_INFINITY;
  for (let i = most; i > most / 2; i--) {
    const rows = rowBreak(chars.slice(0, i)).cost;
    // 「、」の後があれば、長さによらずそこで切る
    const rank = costs[i]! + (costs[i] === 0 ? 0 : 25) + rows / 2 + (most - i);
    if (rank < score) {
      best = i;
      score = rank;
    }
  }
  return best;
}

/** 1 枚の文字を行に分ける。2 行にするなら、「、」の後・文節・単語の境目の順に選び、同じなら真ん中に近い所 */
export function speechRows(text: string): string[] {
  const chars = [...text];
  const { at } = rowBreak(chars);
  if (at === 0) return [text];
  return [chars.slice(0, at).join(""), chars.slice(at).join("")];
}

/** 2 行に分ける位置と、そこで切るときの読みにくさ。1 行に入るなら 0 */
function rowBreak(chars: readonly string[]): { at: number; cost: number } {
  if (chars.length <= COLUMNS) return { at: 0, cost: 0 };
  const costs = breakCosts(chars);
  const from = Math.max(1, chars.length - COLUMNS);
  const to = Math.min(COLUMNS, chars.length - 1);
  const middle = chars.length / 2;
  let best = Math.min(to, Math.ceil(middle));
  let score = Number.POSITIVE_INFINITY;
  for (let i = from; i <= to; i++) {
    const rank = Math.abs(i - middle) + costs[i]! + (costs[i] === 0 ? 0 : 10);
    if (rank < score) {
      best = i;
      score = rank;
    }
  }
  return { at: best, cost: costs[best] ?? 0 };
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

/** 1 枚を、画面の下の中央に置いた字幕にする。文が次の 1 枚へ続くなら、末尾の「、」を「➡」に替える (無ければ足す) */
export function speechPage(
  text: string,
  duration: number,
  continues = false,
): CaptionPage {
  const rows = speechRows(text);
  // 行に分けたあとに付けるので、20 字の行は 21 字になる (面には 24 字入る)
  if (continues) rows.push(`${rows.pop()!.replace(/[、，]$/, "")}➡`);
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

/**
 * 番組名から作品名・編・副題・話数を切り出す。
 *
 * 毎回変わる部分 (話数・副題) を番組名から落とし、回をまたいで変わらない作品名を作る。
 * シリーズ名 (保存先のフォルダ・「まとめて表示」) は、この作品名から学んだ先頭で切って決める (`series.ts`)。
 * 局ごとに表記が揺れるため完璧は狙わず、実害の出やすいパターンだけ潰す。
 */
import { FOLD, foldForSearch, toHalfWidth } from "../fold";

// 【新】【終】[字][解][再] のような装飾記号。先頭・末尾どこにでも出る
const DECORATION =
  /[【[(]\s*(新|終|再|字|解|デ|二|多|SS|初|最終回|無料|無|生|映)\s*[】\])]/g;

// nosemgrep: javascript_dos_rule-non-literal-regexp -- 定数の DECORATION から作る
const DECORATION_WHOLE = new RegExp(`^${DECORATION.source}$`);

// 同じ記号の外字 (🈟🈡🈑…)。番組表は規格の字のまま持つので、こちらも落とす
// nosemgrep: javascript_dos_rule-non-literal-regexp -- 定数の表 FOLD の字から作る
const DECORATION_MARK = new RegExp(
  `[${[...FOLD]
    .filter(([, folded]) => DECORATION_WHOLE.test(folded))
    .map(([mark]) => mark)
    .join("")}]`,
  "gu",
);

// 局が先頭に付ける枠の名前。`<アニメギルド>てつりょー!` (全角の ＜＞ は半角に寄せてから見る)
const FRAME = /^<[^<>]{1,20}>\s*/;

/*
 * 作品名の先頭に付く枠の名前。`アニメA・貸した魔力は…` (BS朝日) `ドラマ・天狗の台所`
 * `アニメ　どうも、好きな人に…` (BS日テレ。区切りが空白)。
 * 「・」で区切る先頭はほかにも多い (`新・BS日本のうた` `続・深夜食堂` `ザ・ミステリー`) ので決め打ち
 */
const SLOT = /^(?:アニメ|ドラマ)[A-Za-zＡ-Ｚａ-ｚ]?(?:[・･]|\s+)/;

/**
 * シリーズ名から枠の名前を外す。**同じ作品を局をまたいで同じと見るため。**
 * 地上波は `どうも、…` で BS は `アニメ　どうも、…` のように、同じ回でも先頭が違う。
 * 外すと何も残らないなら元のまま
 */
export function withoutSlot(series: string): string {
  return series.replace(SLOT, "") || series;
}

// 「サブタイトル」形式。番組名の末尾に出てきたものだけをサブタイトル扱いにする
const BRACKET_SUBTITLE = /[「『](.+?)[」』]\s*$/;

// 先頭の「作品名」。後ろは編の名前 (`「東京リベンジャーズ」三天戦争編`)
const LEADING_TITLE = /^[「『]([^「『」』]+)[」』]\s*(.*)$/;

// 括弧の無い作品名の後ろの、空白で区切った編 (`東京リベンジャーズ 三天戦争編▼第56話` の「三天戦争編」)。
// 鍵括弧で囲む局 (`「東京リベンジャーズ」三天戦争編`) と同じ作品名・編にそろえる。空白の無いもの (`続編`) は作品名のまま。
// **編の名前が 3 文字以上のものだけ。** `前編` `後編` と、回の中身を表す語 (`総集編` `特別編` `番外編` `完結編`) は作品名に残す。
// 編にすると、`X 総集編 #3` がふつうの `X #3` と同じ回になり、片方を録り逃す
const TRAILING_ARC = /\s+([^\s「『」』]{3,14}編)$/;
const NOT_ARC = /総集|特別|番外|完結/;

// 第 2 期 / 第 3 シーズン (括弧ごと `【第2期】` も)。話数ではなく編として持つ。話数の前かタイトルの終わりにあるものだけ。
// 「将棋)第 34 期 銀河戦」のように後ろに名前が続くものは、どこまでが編か分からない
const SEASON =
  /\s*(?:[【[(]\s*)?第\s*(?:\d{1,4}|[一二三四五六七八九十]{1,3})\s*(?:期|シーズン|クール|章|部)(?:\s*[】\])])?(?=\s*(?:#|第\s*\d|$))/;

// #12 / 第 12 話 / ＃12 のような話数表記
const EPISODE = /\s*(?:#|＃|第)\s*(\d{1,4})\s*(?:話|回)?/;

// 英語の話数 (`Chapter 15` `Episode.2` `EP108` `Ep17`)。#/第 が無いときだけ見る。
// 作品ごとの呼び方 (`request 15.` `FILE.2` `Case 3` `Act.5` `Lesson 4` `Mission 7` `Karte 8`) も話数。
// `Season 2` `Part 2` `Vol.3` は話数ではない (期や巻) ので読まない。語の途中 (`Step12`) や
// `【EP356】` のような括弧の中、`SONG FILE 70年代` の年も読まない。後ろのドットは話数の終わり
const LABELED_EPISODE =
  /\s*(?<![A-Za-z0-9【[(])(?:chapter|episode|ep|request|file|case|act|lesson|mission|karte)\s*\.?\s*(\d{1,4})(?!\.?\d|年)\.?/i;

// #・第 の無い話数 (`アニメ X　4話～6話` `韓ドラ 女王の家 44話（全74話）`)。#/第 も英語の話数も無いときだけ見る。
// 前が空白のものだけ (`全12話` `1話完結` は読まない)。範囲は先頭の数を話数にする (`#1-7` と同じ)
const BARE_EPISODE =
  /\s+(\d{1,4})\s*話(?:\s*[~〜-]\s*\d{1,4}\s*話)?(?=\s|$|[【「『([<])/;

// 名前の直後の `（42）` (NHK の書き方。`八重の桜（４２）「襄と行く会津」` `ドラマ１０「会社員」（７）`)。
// 括弧の中は 1〜3 桁の数だけ (`（2024）` の年は読まない)。前が空白・数・括弧のもの (`名場面 （10）`) と、
// 後ろに名前が続くもの (`（２）の巻`) も読まない。どれを読むかは title.test.ts に本番の番組名で並べてある
const PAREN_EPISODE = /(?<=[^\s\d()])\((\d{1,3})\)$/;

// 話数の後ろが枠の名前だけ (`第51話【アニメイズム】`) なら副題ではない
const LABELS_ONLY = /^(?:【[^】]*】\s*)+$/;

// 副題の後ろの枠の名前 (TBS の `#30「副題」【アガルアニメ】`)。副題に入れると、枠の名前を
// 付けない局 (BS日テレの `第30話 副題`) と副題が食い違い、同じ回と見なされない
const TRAILING_LABELS = /\s*(?:【[^】]*】\s*)+$/;

// 枠の名前を外した残りが鍵括弧の副題だけ (`「副題」`) なら、括弧は外す
const WHOLE_BRACKET = /^[「『]([^「『」』]+)[」』]$/;

// 名前の後ろに残る区切り記号 (`番組名 - ` や、`作品名 編▼第52話` の ▼。外字の ⛊⛉ も)
const TRAILING_SEPARATOR = /[\s\-~〜:：|｜▼▽⛊⛉]+$/u;

// ファイル名に使えない文字。制御文字は別途コードポイントで弾く
const FORBIDDEN = '/\\:*?"<>|';

/** 全角の空白 (U+3000) */
const WIDE_SPACE = String.fromCharCode(0x3000);

/** 外した跡の空白は 1 つに。全角の空白だけが並んでいたなら全角のまま */
function squeezeSpaces(text: string): string {
  return text.replace(/\s+/g, (run) =>
    [...run].every((c) => c === WIDE_SPACE) ? WIDE_SPACE : " ",
  );
}

/**
 * 元の文字列と、半角に寄せた写し (`toHalfWidth`)。**探すのは写しで、切り出すのは元から。**
 *
 * 番組名は放送のとおり全角混じり (「Ｖｅｎｕｅ１０１ ＃３」) で持つ。この下の規則は半角で
 * 書いてあるので写しに当て、当たった位置で元を切る。`toHalfWidth` は 1 文字を 1 文字に写すので
 * 位置はそのまま使える。空白の位置も同じ (全角の空白は半角の空白に写り、どちらも `\s`)
 */
class Twin {
  constructor(
    readonly raw: string,
    readonly key: string = toHalfWidth(raw),
  ) {}

  get length(): number {
    return this.key.length;
  }

  slice(from: number, to?: number): Twin {
    return new Twin(this.raw.slice(from, to), this.key.slice(from, to));
  }

  trim(): Twin {
    const from = this.key.length - this.key.trimStart().length;
    const to = this.key.trimEnd().length;
    return to <= from ? new Twin("", "") : this.slice(from, to);
  }

  match(pattern: RegExp): RegExpMatchArray | null {
    return this.key.match(pattern);
  }

  /** 当たった所を消す。g 付きなら全部、無ければ最初の 1 つ */
  remove(pattern: RegExp): Twin {
    const hits = pattern.global
      ? [...this.key.matchAll(pattern)]
      : [this.key.match(pattern)];
    let raw = "";
    let key = "";
    let at = 0;
    for (const hit of hits) {
      if (hit === null || hit.index === undefined) continue;
      raw += this.raw.slice(at, hit.index);
      key += this.key.slice(at, hit.index);
      at = hit.index + hit[0].length;
    }
    return new Twin(raw + this.raw.slice(at), key + this.key.slice(at));
  }

  /** 半角の空白を挟んでつなぐ */
  join(other: Twin): Twin {
    return new Twin(`${this.raw} ${other.raw}`, `${this.key} ${other.key}`);
  }
}

/*
 * 期・シーズンの表記 (`第2期` `第3シーズン` `シーズン2` `Season 2` `season2` `2nd Season`)。
 * 半角に寄せた写しに当てるので `Ｓｅａｓｏｎ２` も同じ。英語は語の途中 (`OffSeason2`) を読まない。
 * 数の無い `シーズン` と、`第` の無い `2期` (`1期生` のように別の意味がある) は読まない
 */
const SEASON_LABEL =
  String.raw`(?:第\s*(?:\d{1,2}|[一二三四五六七八九十]{1,3})\s*(?:期(?!生)|シーズン|クール|シリーズ)` +
  String.raw`|シーズン\s*\d{1,2}(?!\d)` +
  String.raw`|(?<![a-z0-9])(?:season\s*\.?\s*\d{1,2}|\d{1,2}\s*(?:st|nd|rd|th)\s*season)(?![a-z0-9]))`;

// 括弧ごと (`【第2期】` `(Season 2)` `「シーズン2」`) か、表記だけ
// nosemgrep: javascript_dos_rule-non-literal-regexp -- 定数の SEASON_LABEL から作る
const SEASON_ANYWHERE = new RegExp(
  String.raw`[【[(「『<]\s*${SEASON_LABEL}\s*[】\])」』>]|${SEASON_LABEL}`,
  "gi",
);

// 期の表記を外した跡に残る前後の区切り記号 (`Season 2 - 作品名` の ` - `、`作品名・Season 2` の `・`)
const LEADING_SEPARATOR = /^[\s\-~〜:：|｜▼▽・･]+/u;
const LEFTOVER_SEPARATOR = /[\s\-~〜:：|｜▼▽・･]+$/u;

/**
 * シリーズ名から期・シーズンの表記を外す。**ルールのキーワードを次の期にも当てるため。**
 * `作品名 Season 2` をそのまま語にすると、次の `作品名 Season 3` に当たらない。
 * 外した跡の空白は 1 つに、前後の区切り記号は落とす。外すものが無い・外すと何も残らないなら元のまま
 */
export function withoutSeason(series: string): string {
  const removed = new Twin(series).remove(SEASON_ANYWHERE).raw;
  if (removed === series) return series;
  const out = squeezeSpaces(
    removed.replace(LEFTOVER_SEPARATOR, "").replace(LEADING_SEPARATOR, ""),
  ).trim();
  return out === "" ? series : out;
}

/** 探すときの形式。全角を半角に、外字を昔の書き方に (`fold.ts`)、小文字に */
export function searchable(input: string): string {
  return foldForSearch(toHalfWidth(input)).toLowerCase();
}

/**
 * 人に見せる用の番組名。[字][デ] のような装飾記号だけ落とし、話数も
 * サブタイトルも ARIB の囲み文字 (🈚🈑) も残す。全角も放送のまま。エンコードしたコンテナの title にも埋め込む
 */
export function displayTitle(rawName: string): string {
  const cleaned = squeezeSpaces(
    new Twin(rawName ?? "").remove(DECORATION).trim().raw,
  );
  return cleaned === "" ? (rawName ?? "").trim() : cleaned;
}

interface ParsedTitle {
  /** 作品名。シリーズ名 (`series.strictSeries`。ルールの下書き・保存先のフォルダ・「まとめて表示」) の元 */
  series: string;
  /**
   * 作品名に続く編・期 (`「東京リベンジャーズ」三天戦争編` の「三天戦争編」、`第2期`)。
   * 話数を編ごとに振り直す番組があるので、同じ回か (`episode.episodeOf`) はこれも含めて見る
   */
  arc: string;
  subtitle: string;
  episode: number | null;
}

/**
 * 番組名を作品名・編・副題・話数に分ける。**どれも元の字のまま返す** (全角は全角のまま)。
 * 比べる側 (`episode.ts`) と保存先の名前 (`sanitizeFileName`) が半角に寄せる
 */
export function parseTitle(rawName: string): ParsedTitle {
  const name = new Twin(rawName ?? "")
    .remove(DECORATION)
    .remove(DECORATION_MARK)
    .trim();

  let subtitle = "";
  let series = name.remove(FRAME);

  // 先頭の鍵括弧は副題ではなく作品名 (`「名探偵コナン」` `「東京リベンジャーズ」三天戦争編`)。副題はその後ろから探す
  const head = series.match(LEADING_TITLE)?.[1]?.length;
  const from = head === undefined ? 0 : head + 2;
  const rest = series.slice(from);
  const bracket = rest.match(BRACKET_SUBTITLE);
  if (bracket !== null) {
    const at = bracket.index ?? 0;
    // 中身は括弧 1 字の後ろから
    subtitle = rest
      .slice(at + 1, at + 1 + (bracket[1] ?? "").length)
      .trim().raw;
    series = series.slice(0, from + at).trim();
  }

  const arcs: string[] = [];
  const season = series.match(SEASON);
  if (season !== null) {
    // 「X 第2期 #1」の「第2」を話数に読まないよう、先に抜く
    const at = season.index ?? 0;
    arcs.push(series.slice(at, at + season[0].length).trim().raw);
    series = series
      .slice(0, at)
      .join(series.slice(at + season[0].length))
      .trim();
  }

  let episode: number | null = null;
  const ep =
    series.match(EPISODE) ??
    series.match(LABELED_EPISODE) ??
    series.match(BARE_EPISODE) ??
    series.match(PAREN_EPISODE);
  if (ep !== null) {
    episode = Number(ep[1]);
    const at = ep.index ?? 0;
    // 話数以降 (「番組名 #12 サブタイトル」の後半) はサブタイトル扱いにして series からは落とす
    const tail = series.slice(at + ep[0].length).trim();
    if (subtitle === "" && tail.key !== "" && !LABELS_ONLY.test(tail.key)) {
      const body = tail.remove(TRAILING_LABELS).trim();
      const bracketed = body.match(WHOLE_BRACKET);
      subtitle =
        bracketed === null
          ? body.raw
          : body.slice(1, 1 + (bracketed[1] ?? "").length).raw;
    }
    series = series.slice(0, at).trim();
  }

  const stripped = series.remove(TRAILING_SEPARATOR);
  const lead = stripped.match(LEADING_TITLE);
  if (lead !== null) {
    const work = (lead[1] ?? "").length;
    const after = (lead[2] ?? "").length;
    series = stripped.slice(1, 1 + work);
    const arc = stripped
      .slice(stripped.length - after)
      .remove(TRAILING_SEPARATOR)
      .trim();
    if (arc.key !== "") arcs.unshift(arc.raw);
  } else {
    const tail = stripped.match(TRAILING_ARC);
    if (tail !== null && !NOT_ARC.test(tail[1] ?? "")) {
      const at = tail.index ?? 0;
      arcs.unshift(stripped.slice(at).trim().raw);
      series = stripped.slice(0, at);
    }
  }

  // 区切り記号だけが残るケース (「番組名 - 」など) を掃除する
  series = series.remove(TRAILING_SEPARATOR).trim();
  const out =
    series.key === "" ? (name.key === "" ? "untitled" : name.raw) : series.raw;

  return { series: out, arc: arcs.join(" "), subtitle, episode };
}

/**
 * 編 (`parseTitle` の `arc`) に期 (`第2期` `第3シーズン`) が入っているか。期を書かないタイトルと
 * 同じシリーズとみるかどうか (`episode.ts` の `sameSeries`) を分けるのに使う
 */
export function hasSeason(arc: string): boolean {
  return SEASON.test(arc);
}

/**
 * ファイル名・ディレクトリ名に使える形式に落とす。**全角の英数は半角に寄せる。**
 * 番組名を放送のまま持つようになる前に録ったものと、同じ名前に並べるため。
 * ext4 で壊れるのは `/` と NUL だけだが、SMB 経由で覗くことを考えて Windows の禁止文字も落とす。
 */
export function sanitizeFileName(input: string): string {
  const replaced = Array.from(toHalfWidth(input ?? ""))
    .map((c) => (c.codePointAt(0)! < 0x20 || FORBIDDEN.includes(c) ? " " : c))
    .join("");
  const cleaned = replaced
    .replace(/\s+/g, " ")
    .trim();
  // ext4 のファイル名上限は 255 バイト。日本語 (UTF-8 で 3 バイト) でも収まる長さに切る
  // 文字 (コードポイント) で数える。`slice` だと絵文字などのサロゲートペアを割り、片割れが名前に残る
  const limited = Array.from(cleaned)
    .slice(0, 60)
    .join("")
    // 末尾のドット・スペースは Windows が扱えない。切ったあとの末尾で外す
    .replace(/[\s.]+$/, "");
  return limited === "" ? "untitled" : limited;
}

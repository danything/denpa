/**
 * **同じ回は 1 度だけ録る** (ルールの「同じ回は最初の放送だけ録る」)。
 *
 * `[新]` のようなゆるい条件で選ぶと、同じ回が局を替えて何度も流れる
 * (MX → BS11 → 地方局、地上波と BS の同時放送)。全部録ってもディスクが
 * 埋まるだけなので、**いちばん早い放送だけ**を予約する。
 * ルールの「前の回は録らない」(`earlierAirings`) も、同じ回の読み方 (`episodeOf`) を使うのでここに置く。
 *
 * 判定は DB に触らない純粋な計算にしてある (単体テストで固定する)。
 * DB を読むのは呼ぶ側 (予約を立てるときとルールの下見の `rules.planRules`、`rules.duplicateAtStart`)。
 */
import { toHalfWidth } from "../fold";
import { origin } from "../types";
import {
  displayTitle,
  hasSeason,
  parseTitle,
  searchable,
  withoutSlot,
} from "./title";

/** 比べる前に揃える。空白の有無・大文字小文字は局によって揺れる。外字は昔の書き方に (`fold.ts`) */
function squash(text: string): string {
  return searchable(text).replace(/\s+/g, "");
}

/** 回を読む元。番組表の番組と録画のどちらも持っている */
export interface Described {
  name: string;
  description: string;
  /** 詳細 (拡張形式)。JSON {見出し:本文} */
  extended: Record<string, string> | null;
  /**
   * 放送が言う何話目か (シリーズ記述子。`programs.series_episode`)。載せない局・予約・引き継いだ履歴には無い。
   * **あればタイトルや概要の話数より先に**使う (`episodeOf`)
   */
  series_episode?: number | null;
}

/** その回が何か (`episodeOf`)。2 つが同じ回かは `sameEpisode` */
export interface Episode {
  /** シリーズ名 (編まで) を均したもの */
  series: string;
  /** 編を除いた作品名を均したもの */
  work: string;
  /** 編 (`parseTitle` の `arc`) を均したもの。無ければ空 */
  arc: string;
  /** 編に期 (`第2期`) が入っているか (`title.hasSeason`)。期を書かないタイトルとは別のシリーズ (`sameSeries`) */
  season: boolean;
  /** シリーズ名のうちいちばん長い語。局ごとの飾り (先頭の「アニメ」、後ろの枠の名前) を除けた芯 */
  core: string;
  number: number | null;
  /** 副題を均したもの */
  subtitle: string;
  /**
   * 副題が確かでない (タイトルに話数しか無く概要から足したもの、括弧の無い副題、タイトルの印の後ろ)。
   * 揃えば同じ回の決め手にするが、食い違っても別の回とはしない (`sameEpisode`)
   */
  inferred: boolean;
  /**
   * 概要を均したもの。短いもの (`SUMMARY_MIN` 文字未満) は空。局を替えても概要はそのまま
   * 流れることが多く、話数と概要がぴったり同じなら、タイトルの飾りや副題が違っても同じ回とみる (`sameSummary`)
   */
  summary: string;
}

/** 回の決め手にする概要の長さ。短いものはどの回にも当たりやすい */
const SUMMARY_MIN = 30;

const KANJI_DIGITS = "〇一二三四五六七八九";
const NUMERAL = `\\d{1,4}|[${KANJI_DIGITS}十百]{1,5}`;
/** 英語の話数 (`Chapter 15` `Episode.2` `EP108`)。語の途中 (`Step12`) は読まない */
const LABEL = "(?<![A-Za-z0-9])(?:chapter|episode|ep)\\s*\\.?\\s*(\\d{1,4})";
/** 概要に出る話数と副題。`#18「月下の花」` `第18話「…」` `第十八話『…』` `Chapter 18「…」` */
const NUMBERED_SUBTITLE = new RegExp(
  `(?:#\\s*(\\d{1,4})|第\\s*(${NUMERAL})\\s*[話回]|${LABEL})\\s*[「『]([^」』]{1,80})[」』]`,
  "gi",
);
/**
 * 副題の無い話数が出てよい所。行の先頭、文の終わり (`。` `!` `?` `⁉`) の後、見出しや印の後
 * (`【第7話】` `<あらすじ>#7` `▼第7話`)。概要は半角に寄せてから読む (`！？＞` は `!?>` になる)
 */
const NUMBER_LEAD = "(?:^|(?<=[。!?⁉【\\[】>▼▽◆◇■□★☆]))";
/**
 * 副題の無い話数。**行や文の先頭に単独で出たものだけ** (`#18 猫猫は…` `…ラブコメディ。＃７` `【第7話】`)。
 * 話数のすぐ後ろが空白・括弧・句読点・印・行の終わりのものだけで、地の文の「第 3 話から登場」
 * 「#1ヒット」は読まない。「第3回」も地の文に紛れやすいので読まない
 */
const NUMBER_ONLY = new RegExp(
  `${NUMBER_LEAD}\\s*(?:#\\s*(\\d{1,4})|第\\s*(${NUMERAL})\\s*話|${LABEL})(?=[\\s「『:.、。)\\]】▼▽◆◇■□]|$)`,
  "gmi",
);
/**
 * 行の先頭の話数に続く、括弧の無い副題 (`Chapter 15 百足坑道の主`)。行の残りが短く、
 * 文になっていない (句読点や … が無い) ものだけ。`#18 猫猫は壬氏に連れられて…` は副題にしない
 */
const BARE_SUBTITLE = /^[^。、,!?！？…]{1,40}$/;
/** 副題の後ろの区切り (`百足坑道の主▼レベルアップし…`)。その先は粗筋 */
const SUBTITLE_END = /[▼▽◆◇■□]/;
/**
 * タイトルの話数の後ろが印で始まるもの (`#15◆スーパーアニメイズムTURBO` `#44 ◆松平健`)。
 * 枠の名前か出演者で、副題とは限らない
 */
const MARKED = /^[▼▽◆◇■□★☆]/;
/**
 * 「前回 #17「…」」「前回のあらすじ #17「…」」「【次回予告】#8」はこの回の話数ではない。
 * 同じ文の前のほうを見る (`NUMBERED_SUBTITLE` と `NUMBER_ONLY` の両方)
 */
const ANOTHER_EPISODE = /前回|次回|予告/;

/** `18` / `十八` / `一〇` を数に */
function numeral(text: string): number {
  if (/^\d+$/.test(text)) return Number(text);
  if (!/[十百]/.test(text))
    return Number([...text].map((c) => KANJI_DIGITS.indexOf(c)).join(""));
  let total = 0;
  let current = 0;
  for (const c of text) {
    if (c === "百" || c === "十") {
      total += (current || 1) * (c === "百" ? 100 : 10);
      current = 0;
    } else current = KANJI_DIGITS.indexOf(c);
  }
  return total + current;
}

/** 概要・詳細から、この回の話数と副題 (読めなければ null) */
function describedEpisode(
  texts: string[],
): { number: number | null; subtitle: string; bracketed: boolean } | null {
  for (const [pattern, withSubtitle] of [
    [NUMBERED_SUBTITLE, true],
    [NUMBER_ONLY, false],
  ] as const) {
    for (const text of texts) {
      for (const match of text.matchAll(pattern)) {
        const sentence =
          text
            .slice(0, match.index)
            .split(/[。\n」』]/)
            .at(-1) ?? "";
        if (ANOTHER_EPISODE.test(sentence)) continue;
        const line = text
          .slice(match.index + match[0].length)
          .split("\n")[0]!
          .split(SUBTITLE_END)[0]!
          .replace(/^[\s:.)\]】]+/, "")
          .trim();
        const subtitle = withSubtitle
          ? match[4]!
          : BARE_SUBTITLE.test(line)
            ? line
            : "";
        return {
          number: numeral((match[1] ?? match[2] ?? match[3])!),
          subtitle: squash(subtitle),
          bracketed: withSubtitle,
        };
      }
    }
  }
  return null;
}

/** 読んだ回 (番組の行 → 回)。同じ行を何度も読む下見のため。行は読んだあと書き換えない */
const read = new WeakMap<Readonly<Described>, Episode | null>();

/**
 * **その回が何か。** 回が分からなければ null。
 *
 * - 回は**話数と副題**で見分ける (`sameEpisode`)。`第2期 #1` の「第2期」は編として
 *   シリーズ名の側に入る (`parseTitle` の `arc`) ので、2 期の全話が 1 つの回に潰れることはない
 * - **タイトルに話数も副題も無ければ、概要 (無ければ詳細) から読む。** タイトルは飾りだけで
 *   (「薬屋のひとりごと FRIDAY ANIME NIGHT」)、話数は概要の `#18「月下の花」` に
 *   しか無い局がある。タイトルに副題があればタイトルだけを使う
 * - **タイトルに話数だけあれば、副題は概要から足す** (話数がタイトルと同じときだけ)。
 *   `追放された…#15◆スーパーアニメイズムTURBO` と `アニメ 追放された… Chapter 15` は
 *   飾りが違うので、副題 (`Chapter 15「百足坑道の主」`) が揃って初めて同じ回と分かる。
 *   足せなかった局とは、片方に副題が無いときの見方 (`sameEpisode`) で比べる。
 *   話数の後ろの `◆枠の名前` `▼出演者` も副題とは限らないので、概要に副題があればそちらを使う
 * - **話数は、放送が言うもの (シリーズ記述子。`Described.series_episode`) があればそれを先に使う。**
 *   タイトルや概要の話数は局の書き方しだいで読み違えうるが、記述子は局が回として送っている値なので確か。
 *   載せない局・予約・引き継いだ履歴は、タイトルと概要から読み、それどうしで突き合わせる
 *   (載せる局と載せない局で話数の数え方が違えば、その間では同じ回と見なされないことがある)
 * - **どれにも無く、副題も無ければ null**。その番組は「回」が分からないので、
 *   時刻をまたいでは束ねない (毎日の「ニュース」が初回しか録れなくなる)。
 *   同じ時刻に流れる、同じ作品名の話数付きの放送か同じタイトルの放送とだけ束ねる (`firstAirings`)
 */
export function episodeOf(program: Readonly<Described>): Episode | null {
  const known = read.get(program);
  if (known !== undefined) return known;
  const episode = readEpisode(program);
  read.set(program, episode);
  return episode;
}

/** {@link episodeOf} の本体 */
function readEpisode(program: Readonly<Described>): Episode | null {
  // 番組名は放送のとおり全角混じり。この下の規則 (`SLOT` の英字など) は半角で書いてあるので寄せてから読む
  const parsed = parseTitle(toHalfWidth(program.name));
  let number = program.series_episode ?? parsed.episode;
  let subtitle = squash(parsed.subtitle);
  let inferred = MARKED.test(subtitle);
  if (subtitle === "" || inferred) {
    const texts = [
      program.description,
      Object.values(program.extended ?? {}).join("\n"),
    ].map(toHalfWidth);
    const described = describedEpisode(texts);
    if (number === null) {
      if (subtitle === "") {
        if (described === null) return null;
        ({ number, subtitle } = described);
        inferred = !described.bracketed;
      }
    } else if (described?.number === number && described.subtitle !== "") {
      subtitle = described.subtitle;
      inferred = true;
    }
  }
  const work = withoutSlot(parsed.series);
  const series = bare(`${work} ${parsed.arc}`);
  const words = series
    .split(/[\s[\]【】<>()〈〉《》≪≫]+/)
    .map(squash)
    .filter((word) => word !== "");
  const core = words.reduce(
    (longest, word) => (word.length > longest.length ? word : longest),
    "",
  );
  return {
    series: squash(series),
    work: squash(bare(work)),
    arc: squash(bare(parsed.arc)),
    season: hasSeason(parsed.arc),
    core,
    number,
    subtitle,
    inferred,
    summary: summaryOf(program.description),
  };
}

/** ARIB の囲み文字 (🈑🈞) を空白に。局によって付いたり付かなかったりする */
function bare(text: string): string {
  return text.replace(/[\u{1F210}-\u{1F23B}]/gu, " ");
}

/** 番組名の作品名 (`Episode.work` と同じ読み方)。回の読めない放送にも使う (`firstAirings`) */
function workOf(name: string): string {
  return squash(bare(withoutSlot(parseTitle(toHalfWidth(name)).series)));
}

function summaryOf(description: string): string {
  const summary = squash(description ?? "");
  return summary.length >= SUMMARY_MIN ? summary : "";
}

/**
 * シリーズ名が同じか。編を書く局と書かない局 (`「東京リベンジャーズ」三天戦争編 第51話` と
 * `東京リベンジャーズ #51`) は、作品名が同じなら同じシリーズとみる。
 * **期は別。** `X 第2期 #1` と `X #1` は、期を書かない 1 期の回かもしれないので同じシリーズとみない
 * (取り違えて 2 期を録り逃すより、1 本多く録るほうがよい)
 */
function sameSeries(a: Episode, b: Episode): boolean {
  return (
    a.series === b.series ||
    (a.work === b.work &&
      ((a.arc === "" && !b.season) || (b.arc === "" && !a.season)))
  );
}

/** シリーズ名の中の数字 (`汚職特捜班 5` の 5)。期の数字のことが多い */
const digits = (text: string) => text.match(/\d+/g)?.join(" ") ?? "";

/**
 * 話数と概要がぴったり同じか (`Episode.summary`)。シリーズ名は同じか、片方がもう片方を
 * そっくり含むもの (`【釣りの日SP】ロンブー亮の…` と `ロンブー亮の…`) だけ。芯だけ重なるものは
 * 除く。曜日ごとの枠 (`… Monday #4` と `… Tuesday #4`) が同じ番組紹介を持つ。
 * 話数の無いもの、確かな副題が食い違うもの、シリーズ名の数字が違うもの
 * (`汚職特捜班 5 #6` と `汚職特捜班 6 #6` が「エピソード6」+ 番組紹介 の同じ概要を持つ) も除く
 */
function sameSummary(a: Episode, b: Episode): boolean {
  if (
    a.number === null ||
    a.number !== b.number ||
    a.summary === "" ||
    a.summary !== b.summary
  )
    return false;
  if (
    a.subtitle !== "" &&
    b.subtitle !== "" &&
    a.subtitle !== b.subtitle &&
    !a.inferred &&
    !b.inferred
  )
    return false;
  if (a.series !== b.series && digits(a.series) !== digits(b.series))
    return false;
  return (
    sameSeries(a, b) ||
    a.series.includes(b.series) ||
    b.series.includes(a.series)
  );
}

/**
 * **同じ回か。** 話数が同じで、副題が食い違わず、シリーズも同じもの。
 *
 * シリーズ名は局によって飾りが違う (「アニメ 薬屋のひとりごと」と
 * 「薬屋のひとりごと FRIDAY ANIME NIGHT」)。飾りを並べて消すのではなく、
 * **片方の芯 (いちばん長い語) がもう片方に入っていれば**同じシリーズとみる。
 * ただしそれは**副題まで揃っているときだけ**。話数だけで緩めると、1 期の再放送と
 * 「X 2」の同じ話数がくっつく。芯が 2 文字以下なら緩めない (「最終回」のような
 * 短い副題で別の番組に紛れる)。
 *
 * **副題を出さない局もある** (`東京リベンジャーズ 三天戦争編▼第52話` と、同じ回に
 * `「Be left behind the times」` を付ける局)。片方に副題が無ければ、シリーズ名が
 * 同じ (`sameSeries`) ものを同じ回とみる。確かでない副題 (`Episode.inferred`) が
 * 食い違うときも同じ。
 *
 * **話数と概要がぴったり同じなら** (`sameSummary`)、飾りや副題の有無が違っても同じ回
 * (`ロンブー亮の釣りならまかせろ! #42` と `【釣りの日SP】ロンブー亮の… #42`)。
 * 毎週同じ番組紹介を流す番組は、呼ぶ側 (`firstAirings`) が概要を消してから渡す
 *
 * **編がどちらにも書いてあって違えば別の回** (`水戸黄門・第36部 #9` と `第37部 #9`)
 */
export function sameEpisode(a: Episode, b: Episode): boolean {
  if (a.number !== b.number) return false;
  if (a.arc !== "" && b.arc !== "" && a.arc !== b.arc) return false;
  if (sameSummary(a, b)) return true;
  if (a.subtitle === "" || b.subtitle === "") return sameSeries(a, b);
  // 確かでない副題は、食い違っても副題が無いものとして見る
  if (a.subtitle !== b.subtitle)
    return (a.inferred || b.inferred) && sameSeries(a, b);
  if (sameSeries(a, b)) return true;
  return (
    (a.core.length >= 3 && b.series.includes(a.core)) ||
    (b.core.length >= 3 && a.series.includes(b.core))
  );
}

/** 字幕付きか。放送のタイトルに `[字]` (外字。ARIB の囲み文字なら 🈑) が付く */
export function captioned(name: string): boolean {
  return /\[字\]|【字】|🈑/u.test(toHalfWidth(name));
}

/**
 * 衛星 (BS/CS)。地上波と同時に流れているなら、地方の差し替えが無いぶんこちらを録る。
 * CATV は元の放送で見る (`types.origin`)。地上波の再送信は地上波、ほかは衛星と同じ扱い
 */
function satellite(type: string, networkId: number): boolean {
  if (type === "CATV") return origin(networkId) !== "GR";
  return type !== "GR";
}

export interface Airing extends Described {
  id: number;
  start_at: number;
  end_at: number;
  service_id: number;
  /** 局の種別 (GR/BS/CS/CATV/SKY) */
  type: string;
  /** original_network_id。CATV の局の元の放送を見る (`satellite`) */
  network_id: number;
}

/**
 * 録ったことのある回と、いつ・どこで録ったか。同じ回は `sameEpisode` で探す。
 * よそから引き継いだ履歴 (`schema.recordedHistory`) は終わりの時刻しか持たないので、`start_at` にそれが入る
 */
export type Taken = {
  episode: Episode;
  start_at: number;
  service_name: string;
}[];

/** 録らない放送と、その理由 */
export type Skip<T extends Airing> =
  /** 同じ回を別の放送で録る */
  | { kind: "repeat"; first: T }
  /** 同じ回をもう録ってある */
  | { kind: "recorded"; start_at: number; service_name: string }
  /** 先の回をもう録ったか予約してある (`earlierAirings`) */
  | { kind: "earlier"; number: number };

/**
 * 同時に流れているものの中で、どれを録るか。
 * **字幕のあるもの → 衛星 → 早く始まるもの** の順
 */
function better<T extends Airing>(a: T, b: T): number {
  return (
    Number(captioned(b.name)) - Number(captioned(a.name)) ||
    Number(satellite(b.type, b.network_id)) -
      Number(satellite(a.type, a.network_id)) ||
    a.start_at - b.start_at ||
    a.service_id - b.service_id ||
    a.id - b.id
  );
}

const overlaps = (a: Airing, b: Airing) =>
  a.start_at < b.end_at && b.start_at < a.end_at;

/**
 * ふつうの回とは中身の違う放送の印 (総集編・特別編・SP・一挙放送・振り返り)。`title.ts` の `NOT_ARC` と同じ考え方で、
 * 同じ枠で流れても、隣の局の回にこの放送を入れない (`firstAirings`)。
 * 「特別」は `特別編` `特別版` `特別回` だけを見る (「特別ゲスト」のような地の文では外さない)
 */
const SPECIAL =
  /総集|特別[編篇版回]|番外|一挙|振り?返[りる]|スペシャル|(?<![A-Za-z])SP(?![A-Za-z])/i;

export function special(
  airing: Pick<Described, "name" | "description">,
): boolean {
  return SPECIAL.test(toHalfWidth(`${airing.name}\n${airing.description}`));
}

/**
 * 同じ回の放送のうち、**録らないもの**を返す (番組 ID → 理由)。返らなかったものは録る。
 *
 * 1. 同じ回 (`sameEpisode`) をまとめ、**いちばん早く始まる放送**を録る
 * 2. それと時間が重なっている放送 (同時放送) があれば、その中から
 *    **字幕のあるもの → 衛星** の順に選ぶ
 * 3. **選んだものがチューナー不足で弾かれていたら** (`blocked`)、次の放送も録る。
 *    同じ回の別の放送が空いたチューナーで録れるなら、そちらで録る
 * 4. 同じ回をもう録ってあれば (`taken`)、どれも録らない
 *
 * 話数も副題も無い番組は、**同じ時刻に同じ作品名の話数付きの放送があればその回に入れる**。
 * 無ければ**同じ時刻に同じタイトルが流れているときだけ**まとめる (`episodeOf` の注)。
 *
 * 渡された放送と録画のうち、話数の違う回にも出てくる概要 (毎週同じ番組紹介) は、
 * 同じ回の決め手 (`sameSummary`) にしない
 *
 * @param blocked チューナー不足で弾かれている放送 (予約の状態が `conflict`) と、コピー禁止の放送 (`rules.ts` が足す)
 * @param taken 録ったことのある回
 */
export function firstAirings<T extends Airing>(
  airings: readonly T[],
  blocked: ReadonlySet<number> = new Set(),
  taken: Taken = [],
): Map<number, Skip<T>> {
  const skips = new Map<number, Skip<T>>();
  const read = airings.map((airing) => ({
    airing,
    episode: episodeOf(airing),
  }));
  /** 話数が同じ放送。この中で `sameEpisode` で束ねる */
  const numbered = Map.groupBy(
    read.filter(
      (entry): entry is { airing: T; episode: Episode } =>
        entry.episode !== null,
    ),
    ({ episode }) => String(episode.number),
  );
  /** 回の分からない放送。重なる話数付きの放送の回に入れるか、タイトルごとに同じ時刻のものだけ束ねる */
  const loose = read
    .filter(({ episode }) => episode === null)
    .map(({ airing }) => airing);
  // 話数の違う回にも出てくる概要は、毎週同じ番組紹介。回の決め手にしない。
  // 数字は除いて比べる (「エピソード6」+ 番組紹介 のように話数だけ差し替えるものがある)
  const template = (summary: string) => summary.replace(/\d+/g, "#");
  const numbers = new Map<string, Set<number | null>>();
  const known = [
    ...[...numbered.values()].flat().map(({ episode }) => episode),
    ...taken.map((t) => t.episode),
  ];
  for (const { summary, number } of known) {
    if (summary === "") continue;
    const key = template(summary);
    numbers.set(key, (numbers.get(key) ?? new Set()).add(number));
  }
  const generic = (e: Episode) =>
    e.summary !== "" && numbers.get(template(e.summary))!.size > 1;
  for (const list of numbered.values())
    for (const entry of list)
      if (generic(entry.episode))
        entry.episode = { ...entry.episode, summary: "" };
  const recorded = taken.map((t) =>
    generic(t.episode) ? { ...t, episode: { ...t.episode, summary: "" } } : t,
  );

  /** 束ねたものから録る 1 本 (弾かれていれば次も) を選び、残りを録らないことにする */
  function settle(cluster: T[]): void {
    const rest = [...cluster].sort(
      (a, b) => a.start_at - b.start_at || better(a, b),
    );
    let chosen: T | undefined;
    while (rest.length > 0) {
      const earliest = rest[0]!;
      const pick = rest.filter((a) => overlaps(a, earliest)).sort(better)[0]!;
      rest.splice(rest.indexOf(pick), 1);
      chosen = pick;
      if (!blocked.has(pick.id)) break;
    }
    for (const airing of rest)
      skips.set(airing.id, { kind: "repeat", first: chosen! });
  }

  const clusters = [...numbered.values()].flatMap((list) => episodes(list));
  /*
   * **回の読めない放送が、話数の読める放送と同じ時刻に同じ作品名で流れていれば、その回とみる。**
   * 同じ回を、ある局は話数付きで、別の局は話数を載せずに流す (実機の tvk は、BS朝日が「＃7」を付けて
   * 同じ時刻に流す回を、タイトルにも概要にも話数の無いまま番組表に載せていた)。
   * 作品名 (枠の名前を外したもの) がぴったり同じで時刻が重なる相手の束が 1 つに決まるときだけ、その束に入れる。
   * 総集編・特別編などの印があるものは、同じ枠でもふつうの回とは中身が違うので入れない
   */
  const guests = new Map<number, T[]>();
  const unread: T[] = [];
  for (const airing of loose) {
    const work = special(airing) ? "" : workOf(airing.name);
    const hosts =
      work === ""
        ? []
        : clusters.flatMap((cluster, i) =>
            cluster.some(
              ({ airing: other }) =>
                overlaps(airing, other) &&
                !special(other) &&
                workOf(other.name) === work,
            )
              ? [i]
              : [],
          );
    if (hosts.length === 1)
      guests.set(hosts[0]!, [...(guests.get(hosts[0]!) ?? []), airing]);
    else unread.push(airing);
  }

  clusters.forEach((cluster, i) => {
    const members = [
      ...cluster.map(({ airing }) => airing),
      ...(guests.get(i) ?? []),
    ];
    const done = recorded.find((t) =>
      cluster.some(({ episode }) => sameEpisode(t.episode, episode)),
    );
    if (done !== undefined) {
      const { start_at, service_name } = done;
      for (const airing of members)
        skips.set(airing.id, { kind: "recorded", start_at, service_name });
      return;
    }
    settle(members);
  });
  for (const list of Map.groupBy(unread, (airing) =>
    squash(displayTitle(airing.name)),
  ).values()) {
    // 同じタイトルでも別の時刻なら別の放送。重なっているものだけを 1 つに束ねる
    const rest = [...list].sort((a, b) => a.start_at - b.start_at);
    while (rest.length > 0) {
      const earliest = rest[0]!;
      const cluster = rest.filter((a) => overlaps(a, earliest));
      for (const airing of cluster) rest.splice(rest.indexOf(airing), 1);
      if (cluster.length > 1) settle(cluster);
    }
  }
  return skips;
}

/** 録ったか予約してある回と、その放送の始まり (`earlierAirings`) */
export type Known = { episode: Episode; start_at: number }[];

/**
 * **前の回は録らない** (ルールの「前の回は録らない」)。録らない放送を返す (番組 ID → 理由)。
 *
 * 同じシリーズで、**その放送より前に流れた (流れる) 回のいちばん大きい話数より小さい**話数の放送は録らない。
 * 4 話から追っているところへ 1〜3 話の一挙放送が来たときのためのもの。
 *
 * - 比べる相手は、録った回・予約した回 (`known`) と、渡された放送のうち録るもの (`blocked` でないもの)。
 *   **その放送より前に始まるものだけ**を比べる。
 *   番組表には来週の回も載っているので、時刻を見ないと今週の 5 話が来週の 6 話のせいで録れなくなる
 * - シリーズは名前がぴったり同じもの (`Episode.series`。編・期まで含む) だけ。二期や、編ごとに
 *   1 話から数え直す番組 (`X 〇〇編 #1`) を前の回にしない。飾りの違う局どうしも比べない (録る側に倒す)
 * - 話数の読めない放送は録らないことにしない。話数の読めない回は相手にもならない
 *
 * 番組名が同じまま 1 話から数え直すシリーズは飛ばしてしまうので、ルールでは入れたときだけ当てる
 *
 * @param blocked 録らない放送 (チューナー不足・コピー禁止。`firstAirings` の `blocked` と同じ)
 */
export function earlierAirings<T extends Airing>(
  airings: readonly T[],
  known: Known = [],
  blocked: ReadonlySet<number> = new Set(),
): Map<number, Skip<T>> {
  const skips = new Map<number, Skip<T>>();
  const read = airings.flatMap((airing) => {
    const episode = episodeOf(airing);
    return episode?.number == null
      ? []
      : [{ airing, episode, start_at: airing.start_at }];
  });
  // 録らない放送 (`blocked`) は相手にしない。録らない 6 話のせいで、別の局の 5 話まで外さない
  const bySeries = Map.groupBy(
    [
      ...known.filter((k) => k.episode.number !== null),
      ...read.filter(({ airing }) => !blocked.has(airing.id)),
    ],
    (k) => k.episode.series,
  );
  for (const { airing, episode } of read) {
    const ahead = (bySeries.get(episode.series) ?? []).filter(
      (k) =>
        k.start_at < airing.start_at && k.episode.number! > episode.number!,
    );
    if (ahead.length === 0) continue;
    skips.set(airing.id, {
      kind: "earlier",
      number: Math.max(...ahead.map((k) => k.episode.number!)),
    });
  }
  return skips;
}

/**
 * 話数の同じ放送を、回ごとに束ねる (並び順に依らない)。
 *
 * 1. **確かに同じ回のもの**を繋ぐ。副題が揃うもの (飾りの違うシリーズ名は芯で繋がる) と、
 *    副題の無い、シリーズ名のぴったり同じもの
 * 2. **副題を出す局と出さない局、編を書く局と書かない局** (`sameEpisode`) は、
 *    同じ回と読める束どうしを集め、どの 2 つも互いに同じ回と読めるときだけ繋ぐ。
 *    `X #5` に `「X」A編 #5` と `「X」B編 #5` の両方が当たるなら、どれも繋がない。
 *    1 本多く録るだけで、取り違えて録り逃すよりよい
 */
function episodes<T>(
  list: { airing: T; episode: Episode }[],
): { airing: T; episode: Episode }[][] {
  // 確かでない副題 (`Episode.inferred`) は、揃わなければ副題が無いものとして見る。
  // ただし確かでない副題どうしが食い違うなら、確かとはしない (下の 2 で、どの 2 つも同じ回と読めるときだけ繋ぐ)
  const blank = (e: Episode) => e.subtitle === "" || e.inferred;
  const sure = (a: Episode, b: Episode) =>
    sameSummary(a, b) ||
    (a.subtitle !== "" && a.subtitle === b.subtitle
      ? sameEpisode(a, b)
      : (a.subtitle === "" || b.subtitle === "") &&
        blank(a) &&
        blank(b) &&
        a.series === b.series);
  const group = list.map((_, i) => i);
  const root = (i: number): number => {
    let at = i;
    while (group[at] !== at) at = group[at]!;
    return at;
  };
  for (let i = 0; i < list.length; i++)
    for (let j = i + 1; j < list.length; j++)
      if (sure(list[i]!.episode, list[j]!.episode)) group[root(j)] = root(i);
  const clusters = [...Map.groupBy(list, (_, i) => root(i)).values()];

  /**
   * 束どうしで、同じ回と読める組み合わせがある相手 (束の番号)。
   * 飾りの違う局は副題で束ねてあるので、どれか 1 つと読めればよい
   */
  const partners = clusters.map(
    (one, i) =>
      new Set(
        clusters.flatMap((other, j) =>
          j !== i &&
          one.some(({ episode: a }) =>
            other.some(({ episode: b }) => sameEpisode(a, b)),
          )
            ? [j]
            : [],
        ),
      ),
  );
  /*
   * 同じ回と読める束どうしを集め、**どの 2 つも互いに同じ回と読めるときだけ** 1 つにする。
   * 3 局 (編と副題を書く局・編だけ書く局・どちらも書かない局) が同じ回を流すと、束は 3 つで、
   * どれも残りの 2 つと読める。相手が 1 つに決まるときだけ繋ぐと、3 つとも録ってしまう。
   * どこか 1 組でも読めなければ (`X #5` と `「X」A編 #5` と `「X」B編 #5`)、どれも繋がない
   */
  const merged: { airing: T; episode: Episode }[][] = [];
  const seen = new Set<number>();
  clusters.forEach((_, i) => {
    if (seen.has(i)) return;
    const linked = [i];
    seen.add(i);
    for (let at = 0; at < linked.length; at++)
      for (const j of partners[linked[at]!]!) {
        if (!seen.has(j)) {
          seen.add(j);
          linked.push(j);
        }
      }
    linked.sort((a, b) => a - b);
    const all = linked.every((a) =>
      linked.every((b) => a === b || partners[a]!.has(b)),
    );
    if (all) merged.push(linked.flatMap((j) => clusters[j]!));
    else for (const j of linked) merged.push(clusters[j]!);
  });
  return merged;
}

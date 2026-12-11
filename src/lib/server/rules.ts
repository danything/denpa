import type { Genre } from "@danything/arib/eit";
import {
  and,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  type SQL,
} from "drizzle-orm";

import { genreMatches } from "#lib/arib.js";

import { toHalfWidth } from "../fold";
import { duplicateReason } from "../format";
import { hasTime, inTime, jstOf } from "../rule-time";
import { parseSearchFields, type SearchField } from "../search";
import type { Program, Rule } from "../types";
import { shareKey } from "./agent-channels";
import { paidAllowed } from "./contracts";
import { now, orm } from "./db";
import {
  type Airing,
  type Described,
  earlierAirings,
  episodeOf,
  firstAirings,
  type Known,
  type Skip,
  type Taken,
} from "./episode";
import {
  deletedRecordings,
  hasVideo,
  HELD_STATES,
  hiddenService,
  MANUAL_PRIORITY,
  programs as programTable,
  recordedHistory,
  recordedRecording,
  recordings,
  reservations,
  rules as ruleTable,
  services,
} from "./schema";
import { seriesNames } from "./series";
import { seriesName } from "./series-heads";
import { settings } from "./settings";
import { searchable, withoutSeason } from "./title";

/** 空の並びは「指定なし」。NULL と同じに扱う */
function nonEmpty<T>(list: T[] | null): T[] | null {
  return list === null || list.length === 0 ? null : list;
}

/** 詳細は見出し付き。見出しごと繋いで、素のテキストとして探せるようにする */
function extendedText(extended: Record<string, string> | null): string {
  if (extended === null) return "";
  return Object.entries(extended)
    .map(([heading, body]) => `${heading} ${body}`)
    .join(" ");
}

/** 検索対象のテキスト */
export function haystack(
  program: Pick<Program, "name" | "description" | "extended">,
  fields: SearchField[],
): string {
  const parts = fields.map((field) =>
    field === "extended" ? extendedText(program.extended) : program[field],
  );
  return searchable(parts.join(" "));
}

/**
 * 判定が番組から読む列。**全列は要らない。** 下見 (`rule-preview.ts`) は
 * 読む列を絞って引くので、ここを `Program` にしていると渡せない
 */
type Matchable = Pick<
  Program,
  "service_id" | "is_free" | "genres" | "genre_detail" | "start_at"
> & {
  /**
   * 局の ARIB のサービス種別 (`services.service_type`)。映像の無い局 (`schema.hasVideo`) は、局を名指ししたルールだけが当てる。
   * 省けば見ない (検索の「これからの放送」は録るかどうかを決めないので、映像の無い局の番組も出す)
   */
  arib_service_type?: number;
  /** 世帯で隠した局か (`schema.hiddenService`)。隠した局は、局を名指ししたルールだけが当てる。省けば見ない (`arib_service_type` と同じ) */
  service_hidden?: boolean;
};

/**
 * 番組のジャンル。中分類まで持っている genre_detail を使い、
 * 取り込みが古くて入っていないものは大分類だけの genres で代用する
 */
function parseGenreDetail(program: Matchable): Genre[] {
  return (
    nonEmpty(program.genre_detail) ??
    (program.genres ?? []).map((lv1) => ({ lv1, lv2: -1 }))
  );
}

/**
 * 判定に使う形式に直したルール。
 *
 * 直す作業 (JSON の読み出し、キーワードの分割、全角を半角に寄せる) を**ルール 1 つにつき
 * 1 回**にするために分けてある。判定のたびにやると、実機では
 * 有効なルール 318 × これから放送される番組 25,608 = **810 万回**になり、ルールを 1 つ足すだけで十数秒掛かった。
 */
export interface CompiledRule {
  rule: Rule;
  services: number[] | null;
  types: string[] | null;
  genres: string[] | null;
  /** 時間帯 (0:00 からの分)。無ければ null (`rule-time.ts`) */
  time: { from: number; to: number } | null;
  /** 曜日 (0 が日曜)。毎日なら null */
  weekdays: number[] | null;
  fields: SearchField[];
  keywords: string[];
  ignores: string[];
}

export function compile(rule: Rule): CompiledRule {
  return {
    rule,
    services: nonEmpty(rule.service_ids),
    types: nonEmpty(rule.service_types),
    genres: nonEmpty(rule.genres),
    time: hasTime(rule) ? { from: rule.time_from, to: rule.time_to } : null,
    // 7 日とも選んだものは毎日と同じ
    weekdays:
      rule.weekdays !== null && rule.weekdays.length < 7
        ? nonEmpty(rule.weekdays)
        : null,
    fields: parseSearchFields(rule.search_fields),
    // キーワードは空白区切りの AND。「アニメ 再放送」で両方含むものだけ当たる
    keywords: searchable(rule.keyword).split(/\s+/).filter(Boolean),
    // 除外キーワードは OR。1 つでも当たれば落とす
    ignores: searchable(rule.ignore_keyword).split(/\s+/).filter(Boolean),
  };
}

/**
 * **その局の有料放送を自動予約してよいか。** カードで契約中と確かめた局だけ true (`contracts.paidAllowed`)。
 * 未契約・期限切れ・まだ確かめていない局は当てない。録ってもスクランブルのままで観られないため
 */
export type PaidAllowed = (serviceId: number) => boolean;

/** どの有料放送も当てない */
export const NO_PAID: PaidAllowed = () => false;

/** 有料放送も当てる。由来の推定や検索の「これからの放送」のように、録るかどうかを決めない所で使う */
export const ANY_PAID: PaidAllowed = () => true;

/**
 * **ルールに当たらない理由** ({@link missOf})。下見の行に「なぜ録らないか」を書くのに使う。
 *
 * - `paid` 契約を確かめていない有料放送 (`PaidAllowed`)
 * - `service` 局の条件から外れる
 * - `videoless` 映像の無い局 (ラジオ・データ放送) の番組で、ルールがその局を名指ししていない
 * - `hidden` 世帯で隠した局 (`schema.hiddenService`) の番組で、ルールがその局を名指ししていない
 * - `genre` ジャンルの条件から外れる
 * - `time` 始まる時刻が時間帯の外
 * - `weekday` 始まる時刻の曜日が条件の外
 * - `empty` 条件が何も無い (全番組に当たってしまうので当てない)
 * - `keyword` キーワードを含まない
 * - `ignore` 除外する言葉を含む
 */
export type Miss =
  | "paid"
  | "service"
  | "videoless"
  | "hidden"
  | "genre"
  | "time"
  | "weekday"
  | "empty"
  | "keyword"
  | "ignore";

/**
 * 直したルール (`compile`) に番組が当てはまらない理由。当てはまれば null。
 *
 * 検索用テキストは**関数で受け取る**。文字を作るのが一番高くつくので、
 * 局やジャンルで落ちる番組にはそもそも作らせない。
 * 同じ番組に何本ものルールを当てるときは、呼ぶ側が作ったものを使い回せる。
 *
 * **当てるのはここ 1 つ。** 予約を立てる (`applyRules`)・下見 (`rule-preview.ts`。どちらも `matchRules`)・検索の
 * 「これからの放送」(`search.ts`) はどれもここを通る (`matchesCompiled` はその真偽)
 */
export function missOf(
  compiled: CompiledRule,
  program: Matchable,
  serviceType: string | undefined,
  paidOk: PaidAllowed,
  textOf: (fields: SearchField[]) => string,
): Miss | null {
  if (!program.is_free && !paidOk(program.service_id)) return "paid";

  const { services, types, genres, time, weekdays, keywords, ignores } =
    compiled;

  // 局の条件は「種別」と「個別の局」の OR。
  // 「地上波全部 + BS11 だけ」のような指定ができるようにするため
  if (services !== null || types !== null) {
    const byService = services?.includes(program.service_id) ?? false;
    const byType =
      serviceType !== undefined && (types?.includes(serviceType) ?? false);
    if (!byService && !byType) return "service";
  }

  /*
   * **映像の無い局 (ラジオ・データ放送) の番組は、その局を名指ししたルールだけが当てる。** 種別 (「地上波全部」) や
   * キーワードだけのルールは当てない。取り込んでいなかった頃からあるルールが、映像の無い局を急に録り始めないため。データ放送の局は 1 日 1 番組のことがあり、キーワードで当たると丸 1 日録る
   */
  if (
    program.arib_service_type !== undefined &&
    !hasVideo(program.arib_service_type) &&
    !(services?.includes(program.service_id) ?? false)
  )
    return "videoless";

  /*
   * **隠した局 (`schema.hiddenService`) の番組も、その局を名指ししたルールだけが当てる。** 隠すのは要らない局 (契約していない有料の局など) で、
   * 検索の「これからの放送」にも出さない。キーワードや種別だけのルールがそこで録ると、どこにも出ていない局の録画が増える
   */
  if (
    program.service_hidden === true &&
    !(services?.includes(program.service_id) ?? false)
  )
    return "hidden";

  // ジャンルは "7" (大分類だけ) と "7-0" (中分類まで) の 2 通りで持つ。
  // 昔のルールは数値の配列だが、読み出し時に文字列へ揃えてある (schema.ts の strings)
  if (genres !== null) {
    const detail = parseGenreDetail(program);
    if (detail.length === 0) return "genre";
    if (!genreMatches(genres, detail)) return "genre";
  }

  // 全条件が空のルールは全番組にマッチしてしまうので無効扱いにする。時間帯と曜日は絞り込みで、それだけでは
  // その時間の全局を録ってディスクを埋めるので条件に数えない
  if (
    keywords.length === 0 &&
    services === null &&
    types === null &&
    genres === null
  )
    return "empty";

  // 時間帯と曜日は番組の始まる時刻を日本時間で見る。日をまたぐ時間帯も、曜日は始まる日の暦 (`rule-time.ts`)
  if (time !== null || weekdays !== null) {
    const start = jstOf(program.start_at);
    if (time !== null && !inTime(time.from, time.to, start.minutes))
      return "time";
    if (weekdays !== null && !weekdays.includes(start.weekday))
      return "weekday";
  }

  if (keywords.length === 0 && ignores.length === 0) return null;

  const text = textOf(compiled.fields);
  if (!keywords.every((k) => text.includes(k))) return "keyword";
  return ignores.some((k) => text.includes(k)) ? "ignore" : null;
}

/** 直したルールに番組が当てはまるか ({@link missOf} が理由を返さないか) */
export function matchesCompiled(
  compiled: CompiledRule,
  program: Matchable,
  serviceType: string | undefined,
  paidOk: PaidAllowed,
  textOf: (fields: SearchField[]) => string,
): boolean {
  return missOf(compiled, program, serviceType, paidOk, textOf) === null;
}

/**
 * ルールに番組が当てはまるか。1 件だけ見るとき用 (いまはテストだけが使う。画面と予約は `matchesCompiled`)。
 *
 * 有料放送を当てるかは局の契約しだいなので、呼ぶ側が渡す (`PaidAllowed`。既定はどの有料放送も当てない)
 * (ここで契約を読むと純粋関数でなくなり、テストから条件を作れない)。
 */
export function matches(
  rule: Rule,
  program: Program,
  serviceType?: string,
  paidOk: PaidAllowed = NO_PAID,
): boolean {
  return matchesCompiled(
    compile(rule),
    program,
    serviceType,
    paidOk,
    (fields) => haystack(program, fields),
  );
}

/**
 * 番組 1 つぶんの検索用テキストを、対象範囲ごとに 1 度だけ作って使い回す。
 * ほとんどのルールは同じ範囲 (番組名だけ) を見るので、実際にはほぼ 1 回で済む。
 */
function textCache(
  program: Pick<Program, "name" | "description" | "extended">,
): (fields: SearchField[]) => string {
  const cache = new Map<string, string>();
  return (fields) => {
    const key = fields.join(",");
    const text = cache.get(key) ?? haystack(program, fields);
    cache.set(key, text);
    return text;
  };
}

/** 録画・番組から作るルールの下書き (`prefillFrom`) */
export interface RulePrefill {
  keyword: string;
}

/** 録画・番組から読む分 */
interface RuleSource {
  name: string;
  service_id: number;
  genre_detail: Genre[] | null;
  /** 始まる時刻。ルールの時間帯と曜日に当てる (この放送をそのルールが録るか) */
  start_at: number;
}

/**
 * シリーズ名。**録画でもいまの番組名から決める** (`series-heads.seriesName`。「まとめて表示」と同じ名前)。
 * 録画の `series` は録ったときの決め方のままで、`「東京リベンジャーズ」三天戦争編` のように鍵括弧ごと残っているものや、
 * あとで学んだ先頭 (`ダークサイドミステリー`) で切られていないものがある。
 * 開いた番組の「ルールを作る」(`GroupHead.svelte`) も、まとまりのほかの回に当たる名前になる
 */
function seriesOf(source: Pick<RuleSource, "name">): string {
  return source.name.trim() === ""
    ? ""
    : withoutSeason(seriesName(source.name).trim());
}

/**
 * **録画・番組から作るルールの下書き** (詳細の「ルールを作る」)。
 *
 * - キーワードは**シリーズ名**。話数・副題・`[新]`・期 (`Season 2`) を落とした名前なので、次の回にも次の期にも当たる。
 *   ルールのキーワードは空白で区切った語を**すべて含む**もので、引用の書き方は無い。
 *   シリーズ名は番組名の一部なので、空白で割れても同じ番組に当たる
 * - 局は絞らない。同じ回が別の局で流れても、ルールの「同じ回は最初の放送だけ」が
 *   いちばん早いものを選ぶ。局を絞ると、そちらで先に流れたときに遅いほうを待つことになる
 * - ジャンルは入れない (全ジャンル)。局によって付け方が揺れ、同じシリーズでも回によって
 *   違うことがあるので、絞ると録り逃す
 *
 * シリーズ名が読めなければ null (条件が何も無いので、ルールにならない)
 */
export function prefillFrom(source: RuleSource): RulePrefill | null {
  const keyword = seriesOf(source);
  return keyword === "" ? null : { keyword };
}

/**
 * **このシリーズを既に録っているルール。** 有効なものを先に返す。
 *
 * 当てるのは録れた回のタイトルではなく**シリーズ名だけ**。`[新]` で当たった第 1 話は
 * 「[新]」のルールにも当たるが、そのルールは第 2 話を録らない。
 * 次の回のタイトルに何が付くかは分からないので、いちばん素の名前で確かめる
 */
export function coveringRule(
  rules: Rule[],
  source: RuleSource,
  serviceType?: string,
): Rule | undefined {
  const name = seriesOf(source);
  if (name === "") return undefined;
  const future = { name, description: "", extended: null };
  const program = {
    service_id: source.service_id,
    is_free: true,
    genres: null,
    genre_detail: source.genre_detail,
    start_at: source.start_at,
  };
  return [...rules]
    .sort((a, b) => Number(b.enabled) - Number(a.enabled))
    .find((rule) =>
      matchesCompiled(compile(rule), program, serviceType, ANY_PAID, (fields) =>
        haystack(future, fields),
      ),
    );
}

/** 人が取り消した放送に、番組が当たるか */
export interface Declined {
  /** 当たる取り消しのうち、いちばん新しいものの時刻 (`reservations.decided_at`)。当たらなければ null */
  at(
    program: Pick<Program, "name" | "start_at"> & { channel: string },
  ): number | null;
}

/**
 * 取り消した回と開始が 10 分以内なら同じ放送。延長や繰り下げで開始が少し動いても
 * 追いかけられ、同じ日の再放送 (1 時間後など) は別の回として扱える
 */
const DECLINE_WINDOW = 10 * 60 * 1000;

/**
 * **人が取り消した放送と、取り消した時刻。** 番組の id ではなく、**物理チャンネル + タイトル + 開始時刻**で持つ。
 * 取り消した時刻より前に保存したルールは、その放送に予約を立てない。後に保存したルールは立てる ({@link ruleWins})。
 *
 * 取り消しの記録は `reservations.program_id` (局 + event_id) に付いていて、ルールは
 * `INSERT OR IGNORE` がそれに当たることで「立てない」を成り立たせていた。
 * ところが id が同じでなくなるケースが 2 つあり、どちらも実機で**取り消したはずの回が
 * 録れた**として出た。
 *
 * - **枝番違い。** 同じ放送が 23608 と 23609 の両方に載るとき、1 本にまとめる判定 (`oneBroadcast`) が一時的に
 *   外れる (片方だけ延長が先に届く、タイトルがまだ違う) と、取り消していないほうの
 *   枝番に予約が無いので立つ。放送直前なら猶予 (`RULE_RETRACT_GRACE`) の中で
 *   引っ込まず、そのまま録れる
 * - **event_id の変更。** 局が同じ番組を別の event_id で送り直すと、番組表の
 *   取り込みは重なる行を消して新しい id で入れる。取り消し行は古い id を指したまま
 *   残り、新しい id には予約が無いので立つ
 *
 * どちらも「同じ物理チャンネルで、同じタイトルが、同じ頃に始まる」ことは変わらないので、
 * そこで当てる。
 *
 * **システムの取り消しは含めない。** 選局できなくなった局の予約はシステムが
 * 取り消す (`epg.clearBelongings`、`canceled_by = 'system'`) が、それは「局が戻ったなら
 * 録る」でよい。同じ番組 (同じ id) で戻ったぶんは、当て直しの前に取り消しの行を予約に戻す (`epg.restoreReturned`)。
 * 列を足す前の行 (NULL) は人が押したものとして扱う。
 * 手動予約を人が取り消したぶんも含める。
 */
export function canceledBroadcasts(at: number): Declined {
  const rows = orm()
    .select({
      channel: shareKey(),
      name: reservations.name,
      start_at: reservations.start_at,
      decided_at: reservations.decided_at,
    })
    .from(reservations)
    .innerJoin(services, eq(services.id, reservations.service_id))
    .where(
      and(
        eq(reservations.state, "canceled"),
        gt(reservations.end_at, at),
        or(
          isNull(reservations.canceled_by),
          ne(reservations.canceled_by, "system"),
        ),
      ),
    )
    .all();
  /** 物理チャンネル + タイトル → 取り消した回 */
  const starts = Map.groupBy(
    rows.filter((row) => row.name !== ""),
    (row) => `${row.channel} ${row.name}`,
  );
  return {
    at(program) {
      const near = (starts.get(`${program.channel} ${program.name}`) ?? [])
        .filter(
          (row) => Math.abs(row.start_at - program.start_at) <= DECLINE_WINDOW,
        )
        .map((row) => row.decided_at);
      return near.length === 0 ? null : Math.max(...near);
    },
  };
}

/**
 * **ルールが人の決定に勝つか** (後勝ち)。ルールを保存した時刻 (`rules.decided_at`) が、人が予約を決めた時刻
 * (`reservations.decided_at`) より新しいときだけ勝つ。同じ時刻なら人が勝つ。
 * 列を足す前のルールと予約はどちらも 0 なので、上げただけでは今までどおり人が勝ち、ルールを保存し直すと効く
 */
export function ruleWins(
  rule: Pick<Rule, "decided_at">,
  decidedAt: number,
): boolean {
  return rule.decided_at > decidedAt;
}

/**
 * 「録ってある回」として見る範囲。同じ回の再放送は**だいたい同じクールの内**に
 * 流れるので、それより昔の録画は読まない (毎回ぜんぶ読むと録画の数だけ重くなる)
 */
const TAKEN_WINDOW = 30 * 24 * 60 * 60 * 1000;

/**
 * **もう録ってある回** (`episode.firstAirings` の `taken`)。
 *
 * これが無いと、いちばん早い放送を録り終えた途端 (番組表の「これから」から
 * 抜けた途端)、次の再放送が「いちばん早い放送」に繰り上がって録れてしまう。
 *
 * **失敗した録画は数えない** (消したあとも)。再放送は録り直す好機。録れてから消したものは数える
 * (観て消したものをまた録っても困る)。行を消したあとは控え (`deleted_recordings`) から読む
 */
function recordedEpisodes(at: number): Taken {
  return takenOf(
    recordedRows(
      gt(recordings.start_at, at - TAKEN_WINDOW),
      gt(deletedRecordings.start_at, at - TAKEN_WINDOW),
    ),
  );
}

/**
 * **録れた録画の行と、消した録画の控えを足して、放送の順に並べる。** 録画の行は録れたもの ({@link recordedRecording}) だけ。
 * 控えは録れた録画しか持たないので、渡した条件だけで引く。
 * 並べるのは、`episode.firstAirings` が先に見つけた回を使うため
 */
function recordedRows(
  inRecordings: SQL | undefined,
  inTombstones: SQL | undefined,
): TakenRow[] {
  return [
    ...orm()
      .select(TAKEN_COLUMNS)
      .from(recordings)
      .where(and(inRecordings, recordedRecording()))
      .all(),
    ...orm()
      .select(TOMBSTONE_COLUMNS)
      .from(deletedRecordings)
      .where(inTombstones)
      .all(),
  ].sort((a, b) => a.start_at - b.start_at);
}

/** 「録ってある回」として録画から読む列 */
const TAKEN_COLUMNS = {
  name: recordings.name,
  description: recordings.description,
  extended: recordings.extended,
  series_episode: recordings.series_episode,
  start_at: recordings.start_at,
  service_name: recordings.service_name,
};

/** 「録ってある回」として消した録画の控えから読む列 (`TAKEN_COLUMNS` と同じ形) */
const TOMBSTONE_COLUMNS = {
  name: deletedRecordings.name,
  description: deletedRecordings.description,
  extended: deletedRecordings.extended,
  series_episode: deletedRecordings.series_episode,
  start_at: deletedRecordings.start_at,
  service_name: deletedRecordings.service_name,
};

/** 「録ってある回」として読む 1 行 (`TAKEN_COLUMNS`・`TOMBSTONE_COLUMNS`) */
interface TakenRow {
  name: string;
  description: string;
  extended: Record<string, string> | null;
  series_episode: number | null;
  start_at: number;
  service_name: string;
}

/** 録画の行を回に。番組表の番組と同じ読み方をする (録画は録ったときのタイトル・概要・詳細を持っている) */
function takenOf(rows: TakenRow[]): Taken {
  return rows.flatMap(({ start_at, service_name, ...described }) => {
    const episode = episodeOf(described);
    return episode === null ? [] : [{ episode, start_at, service_name }];
  });
}

/**
 * **よそから引き継いだ録画の履歴** (`schema.recordedHistory`)。EPGStation や EDCB で録った回を denpa が
 * また録らないように、録ってある回に足す。引き継いだときから増えないので、期間で切らずに全部読む
 * (引き継ぎのあとに来る一挙放送は、前の回を録ってから何か月も先のことがある)
 */
function historyEpisodes(): Taken {
  const rows = orm()
    .select({
      name: recordedHistory.name,
      end_at: recordedHistory.end_at,
      service_name: recordedHistory.service_name,
    })
    .from(recordedHistory)
    .all();
  return rows.flatMap(({ name, end_at, service_name }) => {
    // 履歴はタイトルしか持たない。始まりの時刻も無いので、終わりの時刻を入れる
    const episode = episodeOf({ name, description: "", extended: null });
    return episode === null
      ? []
      : [{ episode, start_at: end_at, service_name }];
  });
}

/**
 * **当たった放送と同じシリーズの録画** (「前の回は録らない」の相手。`episode.earlierAirings`)。
 * **期間で切らない。** 1 期を数か月前に録り終え、2 期の頃に別の局で 1 期が流れる、を外したい。
 * 全部の録画を読むと録画の数だけ重くなるので、当たった放送のシリーズ名 (`recordings.series`) で引く (索引 `recordings_series`)。
 * 同じシリーズかは `earlierAirings` が回の読み方で決める。失敗した録画は数えない。録れてから消したものは、
 * 行を消したあとも控え (`deleted_recordings`。索引 `deleted_recordings_series`) が残っている間は数える。
 *
 * **列に入りうる名前を全部引く** (`seriesNames`)。列は録ったときの決め方のままで、決め方を変える前の
 * `parseTitle` の名前・枠の名前 (`アニメ　`) を外した名前・そのとき学んでいた先頭で切った名前のどれかが入っている。
 * 1 つでも引き漏らすと、前の回を録ったのに見落として二重に録る
 */
function seriesEpisodes(list: readonly Described[]): Taken {
  const names = new Set<string>();
  for (const { name } of list)
    for (const each of [name, toHalfWidth(name)])
      for (const series of seriesNames(each)) names.add(series);
  const taken: Taken = [];
  // SQLite の引数の数には上限がある。シリーズ名は多くても数百なので、刻んで引く
  const all = [...names];
  for (let i = 0; i < all.length; i += 500) {
    const chunk = all.slice(i, i + 500);
    taken.push(
      ...takenOf(
        recordedRows(
          inArray(recordings.series, chunk),
          inArray(deletedRecordings.series, chunk),
        ),
      ),
    );
  }
  return taken;
}

/**
 * **予約してある回** (「前の回は録らない」の相手。`episode.earlierAirings`)。録り始めたものは録画の行
 * ({@link seriesEpisodes}) にいるので入れない。録らない予約 (チューナー不足の `conflict`、コピー禁止の `skipped`) と
 * 取り消しも入れない。録らない 6 話のせいで、別の局の 5 話まで外さない
 */
function reservedEpisodes(at: number): Known {
  const rows = orm()
    .select({
      name: reservations.name,
      description: reservations.description,
      start_at: reservations.start_at,
    })
    .from(reservations)
    .where(
      and(
        eq(reservations.state, "scheduled"),
        isNull(reservations.started_at),
        gt(reservations.end_at, at),
      ),
    )
    .all();
  return rows.flatMap(({ start_at, ...described }) => {
    const episode = episodeOf({ ...described, extended: null });
    return episode === null ? [] : [{ episode, start_at }];
  });
}

/** チューナー不足で弾かれている番組。同じ回の次の放送で録る (`episode.firstAirings` の `blocked`) */
function blockedPrograms(): Set<number> {
  const rows = orm()
    .select({ id: reservations.program_id })
    .from(reservations)
    .where(eq(reservations.state, "conflict"))
    .all();
  return new Set(rows.map((row) => row.id));
}

/** 「録らない」を決めるのに渡す放送。番組表の行に局の種別を添えたもの */
type Candidate = Omit<Airing, "type"> & {
  service_type: string;
  copy_never: boolean;
};

/** 番組の行 → 局の種別を添えたもの ({@link episodeSkips}) */
const typedAirings = new WeakMap<object, Readonly<Airing>>();

/**
 * **同じ回の読み方で決める「録らない」。** ルールの「同じ回は最初の放送だけ」(`dedupe`。
 * `episode.firstAirings`) と「前の回は録らない」(`skip_earlier`。`episode.earlierAirings`)。
 * それぞれ、そのスイッチを入れたルールが当たった放送を渡す。録らない番組 → 理由。
 * 呼ぶのは {@link planRules} だけ (予約を立てるときと下見の両方がそこを通る)
 */
function episodeSkips<T extends Candidate>(
  lists: { dedupe: T[]; earlier: T[] },
  at: number,
): {
  dedupe: Map<number, Skip<T & Airing>>;
  earlier: Map<number, Skip<T & Airing>>;
} {
  if (lists.dedupe.length === 0 && lists.earlier.length === 0)
    return { dedupe: new Map(), earlier: new Map() };
  // 録画は、同じ回は直近だけ (`recordedEpisodes`)、前の回は同じシリーズを期間で切らずに (`seriesEpisodes`)
  const history = historyEpisodes();
  // 同じ番組には同じものを渡す (`episode.episodeOf` が読んだ回を番組ごとに覚えておける。下見は同じ番組の行を使い回す)
  const typed = (list: T[]) =>
    list.map((program) => {
      const known = typedAirings.get(program);
      if (known !== undefined) return known as T & Airing;
      const airing = { ...program, type: program.service_type };
      typedAirings.set(program, airing);
      return airing;
    });
  /*
   * **コピー禁止の放送も弾かれているのと同じ。** 録らないので、同じ回の次の放送 (禁止でない局) を録る
   * (`format.COPY_NEVER_REASON`)。前の回の相手にもしない (録らない 6 話のせいで、別の局の 5 話まで外さない)
   */
  const blocked = blockedPrograms();
  for (const program of [...lists.dedupe, ...lists.earlier])
    if (program.copy_never) blocked.add(program.id);
  return {
    dedupe:
      lists.dedupe.length === 0
        ? new Map()
        : firstAirings(typed(lists.dedupe), blocked, [
            ...recordedEpisodes(at),
            ...history,
          ]),
    earlier:
      lists.earlier.length === 0
        ? new Map()
        : earlierAirings(
            typed(lists.earlier),
            [
              ...seriesEpisodes(lists.earlier),
              ...history,
              ...reservedEpisodes(at),
            ],
            blocked,
          ),
  };
}

/**
 * **同じ放送は 1 本だけ。** 同じ物理チャンネルの中で、同じ時刻に同じ番組名が
 * 流れていたら同じ放送とみなし、いちばん小さい局だけを残す (並びはそのまま)。
 * 呼ぶのは {@link planRules} だけ (予約を立てるときと下見の両方がそこを通る)。
 *
 * 局は分割放送のために枝番を持っていて (TOKYO MX なら 23608 / 23609、
 * どちらも名前は「TOKYO MX1」)、**分割していない間は同じ番組が両方に載る**。
 * 素通しにしていた実機では、同じ回が 2 本録れたうえに、2 つのエンコードが
 * 同じ名前のファイルへ同時に書いて中身が壊れた。
 *
 * 中身が違うとき (MX1 と MX2 で別番組) はタイトルが違うので、両方残る。
 *
 * **終了時刻はキーに入れない。** 延長は枝番ごとに別々のタイミングで届く
 * (EIT p/f は局ごと) ので、片方だけ `end_at` が動いた回は「別の放送」に
 * 見えて両方が立っていた。開始とタイトルが同じなら同じ放送。
 *
 * **予約のある番組を先に残す** (`preferred`)。人が枝番の大きいほうに手動予約を入れていたとき、小さいほうを残すと
 * ルールがそちらに別の予約を立て、同じ放送を 2 本録る (`applyRules`)。どちらにも予約があるか、どちらにも無ければ小さい局を残す。
 *
 * @param channelOf 放送の物理チャンネル
 * @param preferred 予約のある番組か
 */
export function oneBroadcast<
  T extends { service_id: number; start_at: number; name: string },
>(
  list: readonly T[],
  channelOf: (item: T) => string,
  preferred: (item: T) => boolean = () => false,
): T[] {
  const kept = new Map<string, T>();
  for (const item of list) {
    const key = broadcastKey(item, channelOf(item));
    const twin = kept.get(key);
    // 枝番の小さいほうが本チャンネル (MX1 なら 23608)。並び順に左右されないよう、あとから小さいものが来たら入れ替える
    if (twin !== undefined) {
      const rank = Number(preferred(item)) - Number(preferred(twin));
      if (rank < 0 || (rank === 0 && twin.service_id <= item.service_id))
        continue;
    }
    kept.set(key, item);
  }
  const survivors = new Set(kept.values());
  return list.filter((item) => survivors.has(item));
}

/** 同じ放送か (`oneBroadcast`) を見分ける文字列。物理チャンネル + 開始時刻 + タイトル */
function broadcastKey(
  item: { start_at: number; name: string },
  channel: string,
): string {
  return `${channel} ${item.start_at} ${item.name}`;
}

/**
 * **録り始めた録画が、もう録ってある回か** (ルールの「同じ回は最初の放送だけ」を録り始めにもう一度当てる)。
 * 録らないなら、その理由 (`format.duplicateReason`。画面にそのまま出す) を返す。録るなら null。
 *
 * 局によっては、話数を放送の直前の EIT[p/f] にしか載せない (実機の BS日テレは、数日前の番組表では
 * タイトルにも概要にも話数が無く、放送の直前の p/f の概要に「第 5 話　副題」が入る)。予約の時点では
 * 同じ回と分からないので、録画が p/f を読んで番組の情報を書き直したあと (`recorder.ts`) にここで見直す。
 *
 * - **手動の予約と、「同じ回は…」を入れていないルールの予約は見ない。** その番組に当たるルールのうち、
 *   1 つでも入れていないものがあれば録る (`applyRules` でそのルールが受け持つのと同じ)
 * - 比べる相手は、予約を立てるときと同じ録ってある回 (直近 30 日の録画・消した録画の控えと、引き継いだ履歴)。
 *   **録画はこれより先に録り始めたもの (`id` が小さいもの) だけ。** 同時に始まった同じ回どうしが
 *   互いを録ってある回とみて両方やめないため。同じ番組の録画 (途中で取り消して戻したときの続き) は相手にしない
 * - 回の読み方は予約を立てるときと同じ (`episode.firstAirings`。録画は書き直したタイトル・概要・詳細を持つ)
 */
export function duplicateAtStart(recordingId: number): string | null {
  const recording = orm()
    .select({
      id: recordings.id,
      reservation_id: recordings.reservation_id,
      program_id: recordings.program_id,
      service_id: recordings.service_id,
      name: recordings.name,
      description: recordings.description,
      extended: recordings.extended,
      series_episode: recordings.series_episode,
      start_at: recordings.start_at,
      end_at: recordings.end_at,
    })
    .from(recordings)
    .where(eq(recordings.id, recordingId))
    .get();
  if (recording?.reservation_id == null) return null;
  const reservation = orm()
    .select({ manual: reservations.manual, rule_id: reservations.rule_id })
    .from(reservations)
    .where(eq(reservations.id, recording.reservation_id))
    .get();
  if (
    reservation === undefined ||
    reservation.manual ||
    reservation.rule_id === null
  )
    return null;
  const enabled = orm()
    .select()
    .from(ruleTable)
    .where(eq(ruleTable.enabled, true))
    .all();
  const owner = enabled.find((rule) => rule.id === reservation.rule_id);
  if (owner === undefined || !owner.dedupe) return null;

  const service = orm()
    .select({ type: services.type, network_id: services.network_id })
    .from(services)
    .where(eq(services.id, recording.service_id))
    .get();
  const program =
    recording.program_id === null
      ? undefined
      : orm()
          .select()
          .from(programTable)
          .where(eq(programTable.id, recording.program_id))
          .get();
  // 入れていないルールも当たるなら、そちらが受け持って録る (`applyRules` の keeper と同じ)
  if (program !== undefined) {
    const paidOk = paidAllowed();
    const textOf = textCache(program);
    const others = enabled.filter(
      (rule) =>
        !rule.dedupe &&
        matchesCompiled(compile(rule), program, service?.type, paidOk, textOf),
    );
    if (others.length > 0) return null;
  }

  // 控え (消した録画) は、どれもこの録画より先に録り始めて行まで消したものなので、id と番組では絞らない
  const rows = recordedRows(
    and(
      lt(recordings.id, recording.id),
      gt(recordings.start_at, recording.start_at - TAKEN_WINDOW),
      recording.program_id === null
        ? undefined
        : or(
            isNull(recordings.program_id),
            ne(recordings.program_id, recording.program_id),
          ),
    ),
    gt(deletedRecordings.start_at, recording.start_at - TAKEN_WINDOW),
  );
  const airing: Airing = {
    id: recording.program_id ?? -recording.id,
    name: recording.name,
    description: recording.description,
    extended: recording.extended,
    series_episode: recording.series_episode,
    start_at: recording.start_at,
    end_at: recording.end_at,
    service_id: recording.service_id,
    type: service?.type ?? "",
    network_id: service?.network_id ?? 0,
  };
  const skip = firstAirings([airing], new Set(), [
    ...takenOf(rows),
    ...historyEpisodes(),
  ]).get(airing.id);
  return skip?.kind === "recorded" ? duplicateReason(skip.service_name) : null;
}

/** 条件から外れた予約を引っ込めなくなる、放送開始までの余裕 (ms)。番組表は直前まで書き換わるので、余分に録るほうが安い */
export const RULE_RETRACT_GRACE = 60 * 60_000;

/**
 * 外れても引っ込めない予約か (`planRules` が予約の行き先を決めるときに見る)。手動のものと、**有効なルール** (`enabled`) の予約で
 * もうすぐ始まる (猶予の内) もの。ルールごと消された・止められた予約は、直前でも引っ込める (人が押した結果なので)。
 * 録り始めたものは予約の候補 (`started_at` が空) に入らないので、ここには来ない。
 *
 * **録っている間に放送時刻が動いて移した予約 (`retimed_at`) も、ルールが有効なあいだは猶予の外でも引っ込めない。**
 * 外れた理由は問わない (時間帯・曜日のほか、番組表の書き換えでキーワードに当たらなくなったときも)。録り始めた番組の続きなので録る
 */
export function keepsReservation(
  held: {
    manual: boolean;
    start_at: number;
    rule_id: number | null;
    retimed_at: number | null;
  },
  at: number,
  enabled: (rule: number) => boolean,
): boolean {
  if (held.manual) return true;
  return (
    held.rule_id !== null &&
    enabled(held.rule_id) &&
    (held.retimed_at !== null || held.start_at < at + RULE_RETRACT_GRACE)
  );
}

/**
 * 人が決めた予約がある番組で、当たったルールを並べ直す (後勝ち。`planRules`)。人の決定より後に保存したルールを先に
 * (中の順は先勝ちのまま)。前に保存したルールは、取り消し (と取り消しから引き取ったもの) なら外す。
 * 手動予約 (と手動予約から引き取ったもの) なら後ろに残す。その番組を「同じ回は最初の放送だけ」の候補に入れたままにするため
 * (外すと同じ回の再放送が「最初の放送」に繰り上がり、二重に録る)
 */
function afterDecision(
  matched: readonly Rule[],
  decision: { kind: "canceled" | "manual"; decided_at: number },
): Rule[] {
  const later = matched.filter((rule) => ruleWins(rule, decision.decided_at));
  if (decision.kind === "canceled") return later;
  return [...later, ...matched.filter((rule) => !later.includes(rule))];
}

/** 当て直しが番組表から読む列。判定に要らない JSON 列 (音声 106KB、映像) は読まない */
const {
  audios: _audios,
  video_type: _video,
  video_resolution: _resolution,
  ...programColumns
} = getTableColumns(programTable);

/** 当て直しと下見が読む番組の列。番組表の行に局のことを添える */
export function planProgramColumns() {
  return {
    ...programColumns,
    service_type: services.type,
    // 映像の無い局・隠した局は、局を名指ししたルールだけが当てる (`missOf`)
    arib_service_type: services.service_type,
    service_hidden: hiddenService(),
    service_name: services.name,
    service_has_logo: services.has_logo,
    channel: shareKey(),
    // 復号できない局の番組は当てない (`matchRules`)。番組そのものは引き、残った予約を外れたものとして引っ込める
    decodable: services.decodable,
  };
}

/** これから始まる番組 (当て直しと下見が当てる相手) */
export function upcomingPrograms(at: number) {
  return orm()
    .select(planProgramColumns())
    .from(programTable)
    .innerJoin(services, eq(services.id, programTable.service_id))
    .where(gt(programTable.start_at, at))
    .orderBy(programTable.start_at, programTable.id)
    .all();
}

/** 当て直しに渡す番組 ({@link upcomingPrograms}) */
export type PlanProgram = Readonly<ReturnType<typeof upcomingPrograms>[number]>;

/** 当たった番組と、当たったルール (渡したルールの順。人の取り消しで絞る前) */
export interface PlanHit {
  program: PlanProgram;
  matched: Rule[];
}

/**
 * ルールを番組に当てる。**復号できない局の番組は当てない** (`services.decodable`)。番組表を読めて番組表に出ている局でも、
 * 録ってもスクランブルのままで観られない
 */
export function matchRules(
  compiled: readonly CompiledRule[],
  programs: readonly PlanProgram[],
  paidOk: PaidAllowed,
): PlanHit[] {
  const hits: PlanHit[] = [];
  for (const program of programs) {
    if (!program.decodable) continue;
    const textOf = textCache(program);
    const matched = compiled
      .filter((candidate) =>
        matchesCompiled(
          candidate,
          program,
          program.service_type,
          paidOk,
          textOf,
        ),
      )
      .map((candidate) => candidate.rule);
    if (matched.length > 0) hits.push({ program, matched });
  }
  return hits;
}

/**
 * 番組ごとの、人が決めた予約 (取り消し・手動予約と、ルールが人の決定から引き取った予約)。
 * `kind` は引き取ったものなら引き取る前の形
 */
export interface Decision {
  id: number;
  program_id: number;
  state: string;
  manual: boolean;
  claimed_from: "canceled" | "manual" | null;
  decided_at: number;
  kind: "canceled" | "manual";
}

/** いまルールが立てている予約。手動と、録り始めたものは入らない */
export interface HeldReservation {
  id: number;
  program_id: number;
  rule_id: number | null;
  priority: number;
  start_at: number;
  decided_at: number;
  claimed_from: "canceled" | "manual" | null;
  retimed_at: number | null;
}

/** 番組の予約の行 (状態を問わない)。同じ番組に行は 1 つ (`program_id` が一意) */
export interface ExistingRow {
  id: number;
  state: string;
  manual: boolean;
  started_at: number | null;
}

/** 当て直しが DB から読む、ルールと番組のほかのもの ({@link loadPlanState}) */
export interface PlanState {
  declined: Declined;
  decisions: ReadonlyMap<number, Decision>;
  held: readonly HeldReservation[];
  existing: ReadonlyMap<number, ExistingRow>;
  /** 予約の番組が番組表にあるか。タイトルが空なら `untitled` */
  listed: (programId: number) => "listed" | "untitled" | "unlisted";
  /** 手動予約 (と手動予約から引き取ったもの) のある放送 (`broadcastKey`) */
  manualKeys: ReadonlySet<string>;
}

/** SQLite の引数の数には上限があるので、刻んで引く */
function chunked<T>(
  ids: readonly number[],
  read: (part: number[]) => T[],
): T[] {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += 500)
    out.push(...read(ids.slice(i, i + 500)));
  return out;
}

/**
 * **当て直しが読むものを 1 か所で読む。** 当て直し (`applyRules`) と下見 (`rule-preview.ts`) が同じものを呼ぶ。
 * 読んでから {@link planRules} に渡すまでに `await` を挟まない (間に予約が動くと、読んだものと食い違う)
 */
export function loadPlanState(at: number): PlanState {
  const declined = canceledBroadcasts(at);
  const decisions = new Map(
    orm()
      .select({
        id: reservations.id,
        program_id: reservations.program_id,
        state: reservations.state,
        manual: reservations.manual,
        claimed_from: reservations.claimed_from,
        decided_at: reservations.decided_at,
      })
      .from(reservations)
      .where(
        and(
          isNull(reservations.started_at),
          or(
            and(
              eq(reservations.state, "canceled"),
              or(
                isNull(reservations.canceled_by),
                ne(reservations.canceled_by, "system"),
              ),
            ),
            and(
              inArray(reservations.state, HELD_STATES),
              or(
                eq(reservations.manual, true),
                isNotNull(reservations.claimed_from),
              ),
            ),
          ),
        ),
      )
      .all()
      .map((row): [number, Decision] => [
        row.program_id,
        {
          ...row,
          kind:
            row.state === "canceled"
              ? "canceled"
              : row.manual
                ? "manual"
                : row.claimed_from!,
        },
      ]),
  );
  const held = orm()
    .select({
      id: reservations.id,
      program_id: reservations.program_id,
      rule_id: reservations.rule_id,
      priority: reservations.priority,
      start_at: reservations.start_at,
      decided_at: reservations.decided_at,
      claimed_from: reservations.claimed_from,
      retimed_at: reservations.retimed_at,
    })
    .from(reservations)
    .where(
      and(
        eq(reservations.manual, false),
        isNull(reservations.started_at),
        inArray(reservations.state, HELD_STATES),
      ),
    )
    .all();
  const existing = new Map(
    orm()
      .select({
        id: reservations.id,
        program_id: reservations.program_id,
        state: reservations.state,
        manual: reservations.manual,
        started_at: reservations.started_at,
      })
      .from(reservations)
      .all()
      .map(({ program_id, ...row }) => [program_id, row]),
  );
  /** 予約の番組のうち、番組表にまだ載っているもの (これから始まるもの) */
  const upcoming = (ids: number[]) =>
    chunked(ids, (part) =>
      orm()
        .select({
          id: programTable.id,
          name: programTable.name,
          start_at: programTable.start_at,
          channel: shareKey(),
        })
        .from(programTable)
        .innerJoin(services, eq(services.id, programTable.service_id))
        .where(
          and(inArray(programTable.id, part), gt(programTable.start_at, at)),
        )
        .all(),
    );
  const names = new Map(
    upcoming([...new Set(held.map((row) => row.program_id))]).map((row) => [
      row.id,
      row.name,
    ]),
  );
  const manualKeys = new Set(
    upcoming(
      [...decisions.values()]
        .filter((decision) => decision.kind === "manual")
        .map((decision) => decision.program_id),
    ).map((program) => broadcastKey(program, program.channel)),
  );
  return {
    declined,
    decisions,
    held,
    existing,
    listed: (id) => {
      const name = names.get(id);
      return name === undefined
        ? "unlisted"
        : name === ""
          ? "untitled"
          : "listed";
    },
    manualKeys,
  };
}

/**
 * 受け持つルールが決まった番組ですること。
 *
 * - `create` 予約の行が無いので立てる
 * - `claim` 人の取り消し・手動予約を、あとに保存したルールが引き取る
 * - `own` ルールの予約がもうある。付け替えと優先度の当て直しは予約の行き先 (`Fate` の `own`) で決める
 * - `blocked` ほかの行があって立たない (システムの取り消し、前に保存したルールと手動予約、録り逃しなど)。
 *   INSERT OR IGNORE が何もしない行
 */
export type PlanAction = "create" | "claim" | "own" | "blocked";

/** 番組を受け持つルール */
export interface Wanted {
  rule: Rule;
  program: PlanProgram;
  /** 当たったルール (人の決定で並べ直したあと) */
  matched: Rule[];
  action: PlanAction;
}

/**
 * 当たったのに受け持つルールが無い理由。
 * `declined` は取り消しより前に保存したルールしか当たらない、`simulcast` は同じ放送のほかの枝番 (本チャンネルか予約のあるほう) を録る、
 * `same-broadcast` は同じ放送のほかの枝番に手動予約がある。ほかは同じ回・前の回 (`episode.firstAirings` / `earlierAirings`)
 */
export type PlanSkip =
  | { kind: "declined" | "simulcast" | "same-broadcast" }
  | Skip<PlanProgram & Airing>;

/**
 * 立っているルールの予約の行き先。決める順もこのとおり。
 *
 * 1. `own` 受け持つルールがある (付け替え・優先度の当て直し)。人の決定から引き取った予約は、その決定より後に保存したルールだけが受け持てる
 * 2. `keep` 番組表から消えている (`unlisted`)・タイトルが空 (`untitled`)。「条件から外れた」のか「まだ読めていない」のか区別が付かない
 * 3. `keep` 引っ込めない予約 ({@link keepsReservation}。猶予の内 `grace`・時刻を移した `retimed`)
 * 4. `return` 人の決定から引き取った予約は、引き取る前の形に戻す
 * 5. `drop` 消す
 */
export type Fate =
  | { kind: "own"; rule: Rule }
  | { kind: "keep"; why: "unlisted" | "untitled" | "grace" | "retimed" }
  | { kind: "return"; to: "canceled" | "manual" }
  | { kind: "drop" };

/** 当て直しの答え ({@link planRules}) */
export interface RulePlan {
  /** 番組 ID → 受け持つルール */
  wanted: Map<number, Wanted>;
  /** 番組 ID → 当たったのに受け持つルールが無い理由 */
  passed: Map<number, PlanSkip>;
  /** 予約 ID → 立っているルールの予約と行き先 */
  fates: Map<number, { reservation: HeldReservation; fate: Fate }>;
}

/**
 * **ルールを当てた結果から、何を立てて何を引っ込めるかを決める。書き込まない。**
 * 当て直し (`applyRules`) と下見 (`rule-preview.ts`) がこれを呼ぶ。下見は書く欄の条件を `rules` に差し替えて渡す。
 * どちらも、ここ以外で「録るかどうか」を組み立てない (片方だけ直したときにずれる)。
 *
 * - `rules` は渡した順が先勝ちの順。ここでは並べ替えない
 * - `hits` の並び順には依らない (始まる時刻と番組 ID の順に並べ直してから決める)
 * - 同じ回・前の回を見るのに、録画と予約を読む (`episodeSkips`)。書くことはしない
 */
export function planRules(
  input: PlanState & {
    at: number;
    rules: readonly Rule[];
    hits: readonly PlanHit[];
  },
): RulePlan {
  const { at, declined, decisions, held, existing, listed, manualKeys } = input;
  const passed = new Map<number, PlanSkip>();
  const hits = [...input.hits].sort(
    (a, b) =>
      a.program.start_at - b.program.start_at || a.program.id - b.program.id,
  );
  /*
   * **人の決定より後に保存したルールだけが、その放送を受け持てる** (後勝ち。`ruleWins`)。
   * 人の取り消しは放送単位で当てる。取り消しの記録は番組の id (局 + event_id) に付いているので、
   * `INSERT OR IGNORE` だけに頼ると枝番違いや event_id の変更ですり抜ける (`canceledBroadcasts`)
   */
  const owned: Omit<Wanted, "action">[] = [];
  for (const { program, matched } of hits) {
    const canceledAt = declined.at(program);
    const ruled =
      canceledAt === null
        ? matched
        : matched.filter((rule) => ruleWins(rule, canceledAt));
    const decision = decisions.get(program.id);
    const ordered =
      decision === undefined ? ruled : afterDecision(ruled, decision);
    const owner = ordered[0];
    if (owner === undefined) passed.set(program.id, { kind: "declined" });
    else owned.push({ rule: owner, program, matched: ordered });
  }
  /*
   * **同じ放送が枝番の局に載っていたら、予約のある番組を残す** (`oneBroadcast` の `preferred`)。
   * 手動予約 (と手動予約から引き取ったもの) のある放送には、ほかの局の番組で予約を立てない。
   * ルールがその局を当てていなくても同じ (局を選んだルールが、人が枝番の大きいほうで入れた手動予約と同じ放送を録らない)。
   * ルールの予約はルールが外れれば消えるので、予約のある番組を残すだけにする。
   *
   * - 人の取り消しも残す。ここまで来るのは取り消しより後に保存したルールだけ (前のルールは `declined` で
   *   その放送ごと外れる) なので、その取り消しの行を引き取り、取り消しの行と別の予約が並ばない
   * - `kind` の `"manual"` は、手動予約と、ルールが手動予約から引き取ったもの (`claimed_from`) の両方
   * - 録り始めた予約は見ない。ルールが当てるのはこれから始まる番組だけで、始まった放送の枝番には立てない
   */
  const reserved = new Set([
    ...decisions.keys(),
    ...held.map((row) => row.program_id),
  ]);
  const kept = new Set(
    oneBroadcast(
      owned.map((entry) => entry.program),
      (p) => p.channel,
      (p) => reserved.has(p.id),
    ),
  );
  const wanted = new Map<number, Wanted>();
  for (const entry of owned) {
    const { program } = entry;
    if (!kept.has(program)) passed.set(program.id, { kind: "simulcast" });
    else if (
      decisions.get(program.id)?.kind !== "manual" &&
      manualKeys.has(broadcastKey(program, program.channel))
    )
      passed.set(program.id, { kind: "same-broadcast" });
    else wanted.set(program.id, { ...entry, action: "create" });
  }

  /*
   * **同じ回は最初の放送だけ** (ルールの `dedupe`) と **前の回は録らない** (`skip_earlier`)。
   * 同じ回は、局を替えた再放送・同時放送のうちいちばん早いものだけ残す (`episode.firstAirings`)。
   * 前の回は、先の回を録った・予約したあとに流れる前の話数を外す (`episode.earlierAirings`)。
   * 比べるのはそのスイッチのルールが当たった放送すべて。持ち主が別のルールでも、録るならそれが
   * 「最初の放送」になる。外したものは、外したスイッチを入れていないルールも当たっていればそちらが
   * 受け持ち、無ければ予約を立てず、立っていれば下で引っ込む (番組表が動いたときと同じ扱い・同じ猶予)
   */
  const entries = [...wanted.values()];
  const skips = episodeSkips(
    {
      dedupe: entries
        .filter((entry) => entry.matched.some((rule) => rule.dedupe))
        .map(({ program }) => program),
      earlier: entries
        .filter((entry) => entry.matched.some((rule) => rule.skip_earlier))
        .map(({ program }) => program),
    },
    at,
  );
  for (const id of new Set([...skips.dedupe.keys(), ...skips.earlier.keys()])) {
    const entry = wanted.get(id)!;
    const keeper = entry.matched.find(
      (rule) =>
        !(rule.dedupe && skips.dedupe.has(id)) &&
        !(rule.skip_earlier && skips.earlier.has(id)),
    );
    if (keeper !== undefined) {
      entry.rule = keeper;
      continue;
    }
    wanted.delete(id);
    // 両方に当たるなら同じ回のほう (`repeat` / `recorded`) を理由にする
    passed.set(id, skips.dedupe.get(id) ?? skips.earlier.get(id)!);
  }

  // INSERT OR IGNORE で何が起きるか。予約の行が無ければ立ち、人の決定はあとのルールが引き取り、ほかの行があれば何もしない
  const heldBy = new Map(held.map((row) => [row.program_id, row]));
  for (const entry of wanted.values()) {
    const id = entry.program.id;
    const mine = heldBy.get(id);
    const decision = decisions.get(id);
    entry.action = !existing.has(id)
      ? "create"
      : mine !== undefined
        ? mine.claimed_from === null || ruleWins(entry.rule, mine.decided_at)
          ? "own"
          : "blocked"
        : decision !== undefined &&
            decision.claimed_from === null &&
            ruleWins(entry.rule, decision.decided_at)
          ? "claim"
          : "blocked";
  }

  /** 有効なルール。消された/止められたぶんは猶予を置かずに引っ込める */
  const enabled = new Set(input.rules.map((rule) => rule.id));
  const fates: RulePlan["fates"] = new Map();
  for (const reservation of held) {
    fates.set(reservation.id, {
      reservation,
      fate: fateOf(reservation),
    });
  }
  return { wanted, passed, fates };

  function fateOf(reservation: HeldReservation): Fate {
    const entry = wanted.get(reservation.program_id);
    if (entry?.action === "own") return { kind: "own", rule: entry.rule };
    // 番組表から消えているだけかもしれない。タイトルが空のものも判断材料にならない
    const state = listed(reservation.program_id);
    if (state !== "listed") return { kind: "keep", why: state };
    // ルールが有効なのに外れた = 番組表が動いた。直前なら録っておく
    if (
      keepsReservation({ ...reservation, manual: false }, at, (id) =>
        enabled.has(id),
      )
    )
      return {
        kind: "keep",
        why: reservation.retimed_at === null ? "grace" : "retimed",
      };
    if (reservation.claimed_from !== null)
      return { kind: "return", to: reservation.claimed_from };
    return { kind: "drop" };
  }
}

interface RuleSync {
  /** 新しく立てた予約 */
  created: number;
  /** どのルールにも当たらなくなって消した予約 */
  dropped: number;
  /** 別のルールが引き取った予約 */
  moved: number;
  /** ルールの優先度が変わって、付け替えた予約 */
  repriced: number;
  /** 人の取り消し・手動予約から、あとに保存したルールが引き取った予約 */
  claimed: number;
  /** 引き取ったルールが外れて、引き取る前の形 (取り消し・手動予約) に戻した予約 */
  returned: number;
}

/**
 * ルールを番組表に当て直して、予約をそろえる。何をするかは {@link planRules} が決め、ここは書くだけ。
 *
 * **足すだけでなく、外れたものは消す。** 足すだけだと、番組表が書き換わって
 * 条件から外れた予約がそのまま残り、消すには画面で取り消すしか無い。
 *
 * - 当たるのに予約が無い → **作る**
 * - 予約があるのに、どのルールにも当たらなくなった → **消す**
 * - 当てているルールが変わった (別のルールが引き取った) → **付け替える**
 *
 * **いつも全部のルールを当てる。** ルールを 1 本足しただけでも、同じ回の相手が増えてほかのルールの予約が外れることがある
 * (先に流れる同じ回を新しいルールが当てると、ほかのルールの再放送が 2 回目になる)。
 *
 * **消すのであって「取り消し」にはしない。** 取り消しは*人が押したこと*の記録で、
 * それより前に保存したルールは作り直さない (放送単位で当てる `canceledBroadcasts`)。番組表が動いただけのものを
 * 取り消しにすると、条件に戻ってきてもルールを保存し直すまで予約が立たなくなる。
 *
 * **同期のまま書く。** 読んでから書き終えるまでに `await` を挟まない。挟むと、その間に動いた予約を読んだ前の答えで書き換える
 *
 * ### 人の決定とルールは後勝ち
 *
 * 人の取り消し・手動予約 (`reservations.decided_at`) と、ルールを保存した時刻 (`rules.decided_at`) を比べ、
 * 新しいほうを採る ({@link ruleWins})。比べるのは保存してある時刻どうしなので、番組表が動いただけでは答えが変わらない。
 *
 * - 取り消しより後に保存したルールは、取り消しの行をそのルールの予約に書き換える (引き取る。`claimed_from = canceled`)。
 *   前に保存したルールは、今までどおりその放送に立てない
 * - 手動予約より後に保存したルールは、手動予約をそのルールの予約に切り替える (`claimed_from = manual`)
 * - 引き取った予約を受け持つルールが無くなったら (消した・止めた・外れた)、消さずに引き取る前の形に戻す。
 *   消すと人の決定の記録が無くなり、取り消しより前のルールが立て直したり、人が録ると決めた回が録れなくなったりする。
 *   受け持てるのは、人の決定より新しいルールだけ (古いルールが受け持つと、人が決めたことを覆す)
 * - 録り始めたものは触らない (番組表はこれから始まる番組だけを読み、書き換えるのは `started_at` が空の行だけ)
 *
 * ### 引っ込めないもの
 *
 * 手違いで消すほうが、余分に録るより高くつく。次のどれかに当たるものは残す。
 *
 * - **手動の予約と、録り始めたもの** (`manual` / `started_at`)
 * - **人が取り消したもの** (あとに保存したルールが引き取るまで)。取り消しの記録はそのまま残す
 * - **番組表からその番組ごと消えているとき。** 「条件から外れた」のか
 *   「まだ読めていない」のか区別が付かない
 * - **タイトルが空の番組。** 放送が名前を出していないのではなく、こちらがまだ
 *   読めていないだけのことがある (実機で 23,000 件のうち 11,000 件がそうだった)
 * - **もうすぐ始まるもの** (`RULE_RETRACT_GRACE`)。番組表は放送直前まで
 *   書き換わるので、そこで条件を外れても手遅れになるより録っておく。
 *   ただし**ルールごと消された/止められたぶんは、直前でも引っ込める。**
 *   そちらは人が押した結果なので残す理由が無い
 */
export function applyRules(): RuleSync {
  const result: RuleSync = {
    created: 0,
    dropped: 0,
    moved: 0,
    repriced: 0,
    claimed: 0,
    returned: 0,
  };
  // 先勝ちの順は ID の順 (先に作ったルール)
  const rules = orm()
    .select()
    .from(ruleTable)
    .where(eq(ruleTable.enabled, true))
    .orderBy(ruleTable.id)
    .all();
  const at = now();
  // 録画のしかたは全体で 1 つ。ルールごとに持たせるとどこで決まったか分からなくなる
  const recording = settings();
  // 有料放送は契約中と確かめた局だけ当てる (`contracts.paidAllowed`)。当てはめ 1 回につき 1 回読む
  const hits = matchRules(
    rules.map(compile),
    upcomingPrograms(at),
    paidAllowed(),
  );
  const state = loadPlanState(at);
  const plan = planRules({ at, rules, hits, ...state });

  orm().transaction((tx) => {
    for (const { rule, program, action } of plan.wanted.values()) {
      if (action === "create") {
        // 読んだあとに同じ番組の行ができていれば何もしない (INSERT OR IGNORE)。作れたときだけ行が返る
        const made = tx
          .insert(reservations)
          .values({
            program_id: program.id,
            rule_id: rule.id,
            service_id: program.service_id,
            name: program.name,
            description: program.description,
            start_at: program.start_at,
            end_at: program.end_at,
            priority: rule.priority,
            manual: false,
            encode: recording.encode,
            state: "scheduled",
            created_at: at,
            updated_at: at,
          })
          .onConflictDoNothing()
          .returning({ id: reservations.id })
          .get();
        if (made !== undefined) result.created++;
        continue;
      }
      if (action !== "claim") continue;
      /*
       * **人の取り消し・手動予約より後に保存したルールは、その行を自分の予約に書き換える** (後勝ち)。
       * 引き取る前の形を `claimed_from` に残し、人が決めた時刻 (`decided_at`) はそのままにする
       * (受け持つルールが無くなったら、下でこの形に戻す)
       */
      const decided = state.decisions.get(program.id)!;
      const fromCancel = decided.state === "canceled";
      tx.update(reservations)
        .set({
          rule_id: rule.id,
          priority: rule.priority,
          manual: false,
          name: program.name,
          description: program.description,
          start_at: program.start_at,
          end_at: program.end_at,
          claimed_from: fromCancel ? "canceled" : "manual",
          // 取り消しは録る予定に戻す。手動予約の状態 (競合・録画しない) はスケジューラが計算し直す
          ...(fromCancel
            ? {
                state: "scheduled" as const,
                canceled_by: null,
                conflict_reason: null,
              }
            : {}),
          updated_at: at,
        })
        .where(eq(reservations.id, decided.id))
        .run();
      result.claimed++;
    }

    for (const { reservation, fate } of plan.fates.values()) {
      switch (fate.kind) {
        case "own": {
          /*
           * 別のルールが引き取ったなら付け替えるだけで、録るものは変わらない。
           *
           * **同じルールでも、優先度は当て直す。** 予約は `INSERT OR IGNORE` で立てるので、
           * もう立っているぶんは作った日の優先度のまま残る。当て直さないと、ルールの優先度を
           * 上げても、いま競合している予約は負けたままになる。優先度はルールが持つものなので、ルールの値を写す
           */
          const moved = fate.rule.id !== reservation.rule_id;
          if (moved || fate.rule.priority !== reservation.priority) {
            tx.update(reservations)
              .set({
                rule_id: fate.rule.id,
                priority: fate.rule.priority,
                updated_at: at,
              })
              .where(eq(reservations.id, reservation.id))
              .run();
            if (moved) result.moved++;
            else result.repriced++;
          }
          break;
        }
        case "keep":
          break;
        case "return":
          /*
           * **人の決定から引き取った予約は、消さずに引き取る前の形に戻す。** 消すと人の決定の記録が無くなり、
           * 取り消しより前に保存したルールがその放送に立て直したり、人が録ると決めた回が録れなくなったりする。
           * どのルールの予約だったかは持っていないので、どちらも手動予約 (の取り消し) にする (「戻す」で手動予約として録れる)
           */
          tx.update(reservations)
            .set({
              manual: true,
              rule_id: null,
              priority: MANUAL_PRIORITY,
              claimed_from: null,
              ...(fate.to === "canceled"
                ? {
                    state: "canceled" as const,
                    canceled_by: "user" as const,
                    conflict_reason: null,
                  }
                : {}),
              updated_at: at,
            })
            .where(eq(reservations.id, reservation.id))
            .run();
          result.returned++;
          break;
        case "drop":
          tx.delete(reservations)
            .where(eq(reservations.id, reservation.id))
            .run();
          result.dropped++;
          break;
      }
    }
  });
  return result;
}

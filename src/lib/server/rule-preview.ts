import { and, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";

import type { Rule } from "../types";
import { shareKey } from "./agent-channels";
import { config } from "./config";
import { contentions, type Occupant, settled } from "./conflict";
import { paidAllowed } from "./contracts";
import { now, orm } from "./db";
import {
  ANY_PAID,
  compile,
  type CompiledRule,
  type Fate,
  haystack,
  loadPlanState,
  type Miss,
  missOf,
  type PlanHit,
  type PlanProgram,
  planProgramColumns,
  planRules,
  ruleWins,
  upcomingPrograms,
} from "./rules";
import { tunerState } from "./scheduler";
import {
  HELD_STATES,
  hiddenService,
  programs,
  reservations,
  rules as ruleTable,
  services as serviceTable,
} from "./schema";

/**
 * **ルールの下見。** 書きかけの条件で、これからの放送の何を録るか。
 *
 * 判定は予約を立てるときと同じもの (`rules.planRules`)。書く欄の条件を、保存したときと同じ形で
 * ほかの有効なルールと並べて渡し、答えから書く欄が当たった番組の行を作る。
 * 呼ぶのは検索の画面の「ルールとして保存」(`?/preview`)。**ここ以外で「録るかどうか」を
 * 組み立てない。** 画面ごとに組むと、片方だけ直したときにずれる
 */

/**
 * 下見に出す、立っている予約。**録らないと決めたもの (コピー禁止の `skipped`) も出す。** 行に
 * 状態と取消を出すため。録らないので、予約数とチューナーの取り合いには数えない。
 * 放送が終わった `skipped` は履歴なので出さない (録り逃しには移さず残っている。`scheduler.tick`)
 */
const stillHeld = () =>
  and(
    inArray(reservations.state, HELD_STATES),
    isNull(reservations.started_at),
    or(ne(reservations.state, "skipped"), gt(reservations.end_at, now())),
  );

/** 新しいルールの下見で、書く欄の条件に付ける ID。保存したルールの ID は 1 から振られるので重ならない */
const DRAFT_ID = -1;

/**
 * **録らない理由。**
 * `repeat` は同じ回を別の放送で録る (その放送の局と時刻)、`recorded` はもう録ってある。
 * `earlier` は前の回 (先の回 `number` 話を録った・予約した。`episode.earlierAirings`)。
 * `copy-never` はコピー禁止の番組 (`format.COPY_NEVER_REASON`)。`simulcast` は本チャンネルと同じ番組を流している
 * 枝番の局 (本チャンネルか予約のあるほうを録る。`rules.oneBroadcast`)。`same-broadcast` は同じ放送をほかの枝番で手動予約している。
 * `undecodable` は番組表に出ているが復号できない局 (`services.decodable`。予約を立てるときも当てない)。
 * `canceled` は取り消した行があって予約が立たない (システムの取り消しなど)。`occupied` はほかの予約の行があって立たない。
 * `paused` は止めてあるルール (保存しても止めたまま)
 */
type Skip =
  | { kind: "repeat" | "recorded"; service_name: string; start_at: number }
  | { kind: "earlier"; number: number }
  | {
      kind:
        | "copy-never"
        | "simulcast"
        | "same-broadcast"
        | "undecodable"
        | "canceled"
        | "occupied"
        | "paused";
    }
  | null;

/**
 * 条件から外れたのに録る、編集中のルールの予約 (`rules.Fate`)。
 * `grace` はもうすぐ始まる、`retimed` は録り始めた番組の続き、`unlisted` は番組表から読めない、
 * `manual` は手動予約に戻る、`moved` はほかのルールが受け持つ
 */
type Kept = "grace" | "retimed" | "unlisted" | "manual" | "moved";

/**
 * 「この条件で録れる番組」の 1 行。
 *
 * **予約と下見は同じ表に出す。** 別々に並べると、同じ番組が 2 箇所に
 * 出るうえ、「押さえている予約」と「これから当たる番組」を頭の中で突き合わせる
 * ことになる。1 本の時系列にして、その番組がいまどうなっているかを行に書く。
 */
export interface PreviewRow {
  id: number;
  name: string;
  /** 詳細から「視聴」でライブへ飛ぶときの局。番組表の詳細と同じ */
  service_id: number;
  service_name: string;
  /** 局ロゴがあるか (検索のほかの行と同じく、局名の前にロゴを出す) */
  has_logo: boolean;
  start_at: number;
  end_at: number;
  /** 立っている予約。取り消せるように id も持つ */
  reservation_id: number | null;
  reservation_state: string | null;
  /** いまの条件に当たるか。false なら条件から外れた、編集中のルールの予約 */
  matched: boolean;
  /** 条件から外れたのに録るなら、その理由。外れて録らないなら null */
  kept: Kept | null;
  /** 人が取り消した回。保存すると引き取って録る (いまのルールより後に取り消した回) */
  declined: boolean;
  /** チューナーを取り合う他の番組。**全部**入れる。取り合わなければ空 */
  conflicts: string[];
  /** スケジューラが既にチューナー不足と判断していれば、その理由 */
  conflict_reason: string | null;
  /** 録らない理由。録るなら null */
  skip: Skip;
}

/**
 * **指定した番組 1 つずつの「この条件で録るか」** (検索の結果の行に出す)。
 *
 * - `record` 録る。`declined` は人が取り消した回で、保存すると引き取って録る
 * - `reserved` もう予約があり、保存しても残る (手動・ほかのルール・この条件のどれでも)
 * - `skip` 録らない。`reason` は {@link Skip} の kind か、条件に当たらない理由 (`rules.Miss`)、
 *   放送が始まっている (`airing`。ルールはこれから始まる放送にだけ予約を立てる)
 */
export type Verdict =
  | { kind: "record"; declined?: true }
  | { kind: "reserved"; state: string }
  | { kind: "skip"; reason: NonNullable<Skip>["kind"] | "airing" | Miss };

/**
 * 条件の下見ひとまとめ (`previewFor`)。
 *
 * `failed` は組めなかった理由。組めていれば null
 */
export interface Preview {
  total: number;
  /** 同じ回の 2 回目以降などで、録らないもの (`PreviewRow.skip` と、外れて録らない行) */
  skipped: number;
  programs: PreviewRow[];
  /** 指定した番組 (`options.ids`) の「録るか」。番組 ID → 結果 */
  verdicts: Record<number, Verdict>;
  failed: string | null;
}

/** スケジューラが既にチューナー不足と判断した予約なら、その理由 */
function conflictReason(held: Pending | null): string | null {
  return held?.state === "conflict"
    ? (held.conflict_reason ?? "チューナーが足りません")
    : null;
}

interface Pending {
  id: number;
  rule_id: number | null;
  manual: boolean;
  program_id: number;
  name: string;
  service_id: number;
  service_name: string;
  has_logo: boolean;
  /** 局の種別 (`ChannelType`)。受けられるかはチューナーごとに決まる (`conflict.Capacity`) */
  type: string;
  /** 物理チャンネル。同じチャンネルなら 1 台のチューナーで足りる */
  channel: string;
  start_at: number;
  end_at: number;
  state: string;
  conflict_reason: string | null;
}

interface PreviewOptions {
  /** 編集中のルール。条件から外れた、そのルールの予約も混ぜる */
  editing?: Rule | undefined;
  /** 「録るか」を 1 つずつ知りたい番組 (検索の結果の行)。当たらないものは理由も返す */
  ids?: number[];
}

/**
 * 条件に当たる番組の下見。**いちばん重い。**
 *
 * 保存したあとの当て直し (`rules.applyRules`) と同じく、有効なルール全部をこれから先の番組全部に当てる。
 * 画面は書く欄を打ち直すたびに、少し待ってから呼ぶ (`?/preview`)。
 * 同じタブからは 1 つずつしか送らない (送っている間に変わったぶんは、返ってから最後の条件で 1 回)。
 *
 * **失敗しても例外にしない。** 理由を `failed` に入れて返す (画面は「数えられませんでした」と出す)
 */
export async function previewFor(
  conditions: Rule,
  options: PreviewOptions = {},
): Promise<Preview> {
  try {
    return { ...(await countPreview(conditions, options)), failed: null };
  } catch (error) {
    console.error("[rules] 下見を組めませんでした", error);
    return {
      total: 0,
      skipped: 0,
      programs: [],
      verdicts: {},
      failed: String(error),
    };
  }
}

/**
 * **下見の当たりの控え。** 書く欄を打ち直しても、保存してあるルールの当たりは変わらない。打ち直しのたびに
 * 全部のルール × 全部の番組を当て直すと、実機の量 (ルール 318 本、番組 25,608 件) で 1 回 1 秒近くかかる
 * (`rule-preview.bench.ts`)。
 *
 * - 控えるのは、これから始まる番組の行と、検索範囲ごとの検索用テキストと、ルールごとの当たった番組
 * - 有料かどうか (契約は `contracts.ts` が変える) と復号できるかでは絞らずに控え、使うときに絞る
 * - 番組表 (件数・`updated_at` の合計・ID の合計) か局 (下見と判定が読む列) が変わったら、全部を捨てて作り直す。
 *   番組表の取り込み・p/f での書き換え・時刻の移動 (`recorder.ts`) はどれも `updated_at` を書く。
 *   局の隠す・種別・復号できるかは局の列を読んで比べる。作り直すのは次の下見のときで、変わったときには何もしない
 * - ルールの当たりは、条件の列が変わっていれば作り直す (ルール ID ごと)
 * - 始まった番組は、使うときに落とす
 */
interface Generation {
  key: string;
  programs: readonly PlanProgram[];
  /** 検索範囲 → 番組の並びと同じ順の検索用テキスト (要ったときに作る) */
  texts: Map<string, string[]>;
  /** ルール ID → 当てた条件と、当たった番組 (`programs` の位置) */
  matches: Map<number, { conditions: string; indexes: number[] }>;
}

let generation: Generation | null = null;

/** いまの番組表と局の控え。変わっていれば作り直す */
function generationOf(): Generation {
  const fingerprint = orm()
    .select({
      count: sql<number>`count(*)`,
      updated: sql<number>`total(${programs.updated_at})`,
      ids: sql<number>`total(${programs.id})`,
    })
    .from(programs)
    .get();
  const lineup = orm()
    .select({
      id: serviceTable.id,
      type: serviceTable.type,
      service_type: serviceTable.service_type,
      hidden: hiddenService(serviceTable),
      name: serviceTable.name,
      has_logo: serviceTable.has_logo,
      decodable: serviceTable.decodable,
      channel: shareKey(),
    })
    .from(serviceTable)
    .orderBy(serviceTable.id)
    .all();
  const key = JSON.stringify([fingerprint, lineup]);
  if (generation?.key !== key)
    generation = {
      key,
      programs: upcomingPrograms(now()),
      texts: new Map(),
      matches: new Map(),
    };
  return generation;
}

/** 当たりを変える、ルールの条件の列 */
function conditionsKey(rule: Rule): string {
  return JSON.stringify([
    rule.keyword,
    rule.ignore_keyword,
    rule.search_fields,
    rule.service_ids,
    rule.service_types,
    rule.genres,
    rule.time_from,
    rule.time_to,
    rule.weekdays,
  ]);
}

/**
 * ルールが当たる番組 (控えの `programs` の位置)。有料かどうかと復号できるかは見ない (使うときに絞る)。
 * `keep` なら控える (保存してあるルール)。書く欄の条件は打ち直すたびに変わるので控えない
 */
function matchedIndexes(
  generation: Generation,
  compiled: CompiledRule,
  keep: boolean,
): number[] {
  const conditions = conditionsKey(compiled.rule);
  const kept = keep ? generation.matches.get(compiled.rule.id) : undefined;
  if (kept?.conditions === conditions) return kept.indexes;
  const key = compiled.fields.join(",");
  let texts = generation.texts.get(key);
  if (texts === undefined) {
    texts = [];
    generation.texts.set(key, texts);
  }
  const text = texts;
  const indexes: number[] = [];
  generation.programs.forEach((p, i) => {
    if (
      missOf(
        compiled,
        p,
        p.service_type,
        ANY_PAID,
        () => (text[i] ??= haystack(p, compiled.fields)),
      ) === null
    )
      indexes.push(i);
  });
  if (keep) generation.matches.set(compiled.rule.id, { conditions, indexes });
  return indexes;
}

/** 予約が行き先 (`rules.Fate`) のあとも録るか。録るならその理由 */
function keptBy(fate: Fate | undefined): Kept | null {
  switch (fate?.kind) {
    case "own":
      return "moved";
    case "keep":
      return fate.why === "untitled" ? "unlisted" : fate.why;
    case "return":
      return fate.to === "manual" ? "manual" : null;
    default:
      return null;
  }
}

/** 下見を数える本体。失敗したら例外を送出する (受け止めるのは `previewFor`) */
async function countPreview(
  conditions: Rule,
  { editing, ids = [] }: PreviewOptions,
): Promise<Omit<Preview, "failed">> {
  /*
   * チューナーの台数。**スケジューラと同じところから取る。**
   * 取れなければ空 (= 何も競合として出さない)。エージェントが止まっているときに
   * 予約表を赤くしても直しようが無いので、スケジューラもそう振る舞う。
   * 受けられる所はカードの契約で絞る (予約の割り振りと同じ。`agent-cards.cardNarrower`)。
   *
   * **待つのはここだけ。** ここから下は読んでから答えを出すまで `await` を挟まない (`rules.loadPlanState`)
   */
  const { capacity, busy, narrow } = await tunerState();
  const at = now();
  // 有料放送は、契約中と確かめた局だけ当てる (`contracts.paidAllowed`。予約を立てるときと同じ)
  const paidOk = paidAllowed();
  // 使う区間は前後マージンぶん延びる。スケジューラと同じ物差しで数える
  const margins = { start: config.startMargin, end: config.endMargin };
  /** まだ録っていない予約。重なりの判定と、条件から外れた予約を出すのに使う */
  const pending: Pending[] = orm()
    .select({
      id: reservations.id,
      rule_id: reservations.rule_id,
      manual: reservations.manual,
      program_id: reservations.program_id,
      name: reservations.name,
      service_id: reservations.service_id,
      start_at: reservations.start_at,
      end_at: reservations.end_at,
      state: reservations.state,
      conflict_reason: reservations.conflict_reason,
      service_name: serviceTable.name,
      has_logo: serviceTable.has_logo,
      type: serviceTable.type,
      channel: shareKey(),
    })
    .from(reservations)
    .innerJoin(serviceTable, eq(serviceTable.id, reservations.service_id))
    .where(stillHeld())
    .orderBy(reservations.start_at)
    .all();
  const reserved = new Map(pending.map((row) => [row.program_id, row]));

  /*
   * **保存したときと同じルールの並びで当てる。** 保存すると `decided_at` は保存した時刻になる (`rule-actions.ts`)。
   * 保存はいまより後なので、書く欄の条件はいままでの人の決定のどれより新しいとする (`at + 1`)。
   * 編集中のルールはその位置に、新しいルールは最後に置く (先勝ちの順は ID の順)。
   * 止めてあるルールは保存しても止めたままなので、当てない
   */
  const paused = editing !== undefined && !editing.enabled;
  const draft: Rule = {
    ...conditions,
    id: editing?.id ?? DRAFT_ID,
    enabled: true,
    decided_at: at + 1,
  };
  const saved = orm()
    .select()
    .from(ruleTable)
    .where(eq(ruleTable.enabled, true))
    .orderBy(ruleTable.id)
    .all();
  const rules = paused
    ? saved
    : editing !== undefined
      ? saved.map((rule) => (rule.id === editing.id ? draft : rule))
      : [...saved, draft];

  const compiled = compile(draft);
  // 判定が読むのは局・ジャンル・無料かどうか・始まる時刻・検索範囲の文字だけ (`Matchable`。読まない列は外してある)
  const missFor = (program: PlanProgram) =>
    missOf(compiled, program, program.service_type, paidOk, (fields) =>
      haystack(program, fields),
    );
  /*
   * **当てるのは控え (`generationOf`) から。** 有料かどうか (契約) と復号できるかは控えに入れていないので、ここで絞る
   * (`missOf` は有料かどうかを最初に見るので、絞る順を入れ替えても答えは同じ)。始まった番組もここで落とす
   */
  const generation = generationOf();
  // 消したルールの当たりは捨てる (番組表と局が変わらないと控えごと作り直さないので、残り続ける)
  const live = new Set(saved.map((rule) => rule.id));
  for (const id of generation.matches.keys())
    if (!live.has(id)) generation.matches.delete(id);
  const usable = (p: PlanProgram) =>
    p.start_at > at && (p.is_free || paidOk(p.service_id));
  // 書く欄が当たる番組 (復号できない局も、行に「録らない」と出すので入れる)
  const draftIndexes = matchedIndexes(generation, compiled, false);
  const hits = draftIndexes.map((i) => generation.programs[i]!).filter(usable);
  /** 番組 ID → 当たったルール (`rules` の順)。予約を立てるとき (`rules.matchRules`) と同じく、復号できない局は当てない */
  const matched = new Map<number, PlanHit>();
  for (const rule of rules) {
    const indexes =
      rule === draft
        ? draftIndexes
        : matchedIndexes(generation, compile(rule), true);
    for (const i of indexes) {
      const program = generation.programs[i]!;
      if (!program.decodable || !usable(program)) continue;
      const hit = matched.get(program.id);
      if (hit === undefined)
        matched.set(program.id, { program, matched: [rule] });
      else hit.matched.push(rule);
    }
  }
  const state = loadPlanState(at);
  const plan = planRules({
    at,
    rules,
    hits: [...matched.values()],
    ...state,
  });
  /** 番組 ID → 立っているルールの予約の行き先 */
  const fates = new Map(
    [...plan.fates.values()].map(({ reservation, fate }) => [
      reservation.program_id,
      fate,
    ]),
  );
  /** いまの (保存してある) ルールより後に人が取り消した回。保存すると引き取る */
  const declined = (p: PlanProgram) => {
    if (editing === undefined || paused) return false;
    const canceledAt = state.declined.at(p);
    return canceledAt !== null && !ruleWins(editing, canceledAt);
  };

  /** 書く欄が当たった番組を録らない理由。録るなら null */
  const skipOf = (p: PlanProgram): Skip => {
    // 復号できない局は録らない。同じ回をまとめる相手にもしない (`rules.matchRules`)
    if (!p.decodable) return { kind: "undecodable" };
    // コピー禁止の番組は録らない (`format.COPY_NEVER_REASON`)。予約は立ち、スケジューラが録らないにする。手動でも同じ
    if (p.copy_never) return { kind: "copy-never" };
    const wanted = plan.wanted.get(p.id);
    if (wanted !== undefined && wanted.action !== "blocked") return null;
    // 手動予約と、外れても残る予約 (猶予の内・手動予約に戻るもの) は録る
    const held = reserved.get(p.id);
    if (held !== undefined && held.state !== "skipped") {
      if (held.manual || keptBy(fates.get(p.id)) !== null) return null;
    }
    const fate = fates.get(p.id);
    if (fate?.kind === "return") return { kind: "canceled" };
    if (wanted !== undefined)
      return state.existing.get(p.id)?.state === "canceled"
        ? { kind: "canceled" }
        : { kind: "occupied" };
    if (paused) return { kind: "paused" };
    const passed = plan.passed.get(p.id);
    switch (passed?.kind) {
      case undefined:
        // 当たって復号できるのに答えが無いことは無いはず。黙って「録る」と言わない
        console.warn("[rules] 下見の行に答えがありません", p.id);
        return { kind: "occupied" };
      case "declined":
        return { kind: "canceled" };
      case "simulcast":
      case "same-broadcast":
        return { kind: passed.kind };
      case "repeat":
        return {
          kind: "repeat",
          service_name: passed.first.service_name,
          start_at: passed.first.start_at,
        };
      case "recorded":
        return {
          kind: "recorded",
          service_name: passed.service_name,
          start_at: passed.start_at,
        };
      case "earlier":
        return { kind: "earlier", number: passed.number };
    }
  };

  const rows: PreviewRow[] = hits.map((p) => {
    const held = reserved.get(p.id) ?? null;
    const skip = skipOf(p);
    return {
      id: p.id,
      name: p.name,
      service_id: p.service_id,
      service_name: p.service_name,
      has_logo: p.service_has_logo,
      start_at: p.start_at,
      end_at: p.end_at,
      reservation_id: held?.id ?? null,
      reservation_state: held?.state ?? null,
      matched: true,
      kept: null,
      declined: skip === null && declined(p),
      // 重なりは出す 100 件にだけ当てる (下)。スケジューラが既にチューナー
      // 不足と判断していれば、その理由も添える (何台足りないかはスケジューラの理由にしか無い)
      conflicts: [],
      conflict_reason: conflictReason(held),
      skip,
    };
  });

  /*
   * 条件から外れた、編集中のルールの予約も同じ表に混ぜる。録るか (猶予の内・手動予約に戻る) は
   * 予約の行き先 (`rules.Fate`) のとおり
   */
  if (editing !== undefined) {
    const shown = new Set(rows.map((row) => row.id));
    for (const held of pending) {
      if (shown.has(held.program_id)) continue;
      if (held.rule_id !== editing.id) continue;
      rows.push({
        id: held.program_id,
        name: held.name,
        service_id: held.service_id,
        service_name: held.service_name,
        has_logo: held.has_logo,
        start_at: held.start_at,
        end_at: held.end_at,
        reservation_id: held.id,
        reservation_state: held.state,
        matched: false,
        kept: keptBy(fates.get(held.program_id)),
        declined: false,
        conflicts: [],
        conflict_reason: conflictReason(held),
        skip: null,
      });
    }
  }
  rows.sort((a, b) => a.start_at - b.start_at);
  const records = (row: PreviewRow) =>
    row.skip === null && (row.matched || row.kept !== null);

  /*
   * 重なりを数える相手。**録る行と、残る予約の両方。**
   *
   * 予約としか比べないと、保存前のルールでは重なりが 1 件も
   * 出ない (比べる相手がまだいない)。同じ番組が両方に出てくるので、
   * 番組 ID で 1 つにまとめる。保存すると引っ込む予約は数えない
   */
  const occupants = new Map<number, Occupant>();
  const byId = new Map(hits.map((p) => [p.id, p]));
  for (const row of rows) {
    const p = byId.get(row.id);
    if (p === undefined || !records(row)) continue;
    occupants.set(p.id, {
      programId: p.id,
      name: p.name,
      serviceName: p.service_name,
      type: p.service_type,
      channel: narrow(p.service_id, p.channel),
      start_at: p.start_at,
      end_at: p.end_at,
    });
  }
  for (const row of pending) {
    if (row.state === "skipped") continue;
    const fate = fates.get(row.program_id);
    if (fate !== undefined && keptBy(fate) === null) continue;
    occupants.set(row.program_id, {
      programId: row.program_id,
      name: row.name,
      serviceName: row.service_name,
      type: row.type,
      channel: narrow(row.service_id, row.channel),
      start_at: row.start_at,
      end_at: row.end_at,
    });
  }

  /*
   * **重なりは、出す 100 件にだけ当てる。**
   *
   * 重なりは**録ろうとした時点で初めて分かる**ので先に見せるが、当たった
   * 全部に当てると、ゆるい条件 (詳細まで・27,000 件) で 7.5 秒かかり、
   * その間サーバごと止まる (SQLite も判定も同期)。画面に出るのは先頭 100 件
   * だけなので、そこにだけ当てる。
   *
   * **比べる相手は、その 100 件が掛かる時間帯の全部と、そこから誰も使っていない瞬間まで
   * さかのぼったぶん** (`settled`)。出さない番組とも取り合うので相手は減らせない。どのチューナーに
   * 入るかはその前に誰がどのチューナーに入ったかで変わる (#668) ので、時間帯の先頭からなぞると答えが
   * 変わる。誰も使っていない瞬間を挟めば振り出しに戻るので、そこより前と、時間帯より後は渡さない。
   */
  const shown = rows.slice(0, 100);
  const mine = shown.flatMap((row) =>
    records(row) ? (occupants.get(row.id) ?? []) : [],
  );
  const from = settled(
    occupants.values(),
    margins,
    Math.min(...mine.map((o) => o.start_at)) - margins.start,
  );
  const to = Math.max(...mine.map((o) => o.end_at)) + margins.end;
  const contended = contentions(
    [...occupants.values()].filter(
      (o) => o.start_at - margins.start < to && from < o.end_at + margins.end,
    ),
    capacity,
    margins,
    busy,
  );
  for (const row of shown) {
    if (records(row)) row.conflicts = contended.get(row.id) ?? [];
  }

  return {
    total: rows.length,
    skipped: rows.filter((row) => !records(row)).length,
    programs: shown,
    verdicts: verdictsOf(ids),
  };

  /**
   * 指定した番組の「録るか」。**当たった番組の行 (`rows`) から読む。** 同じ回をまとめるのは
   * 当たった番組すべてで比べるので、指定した番組だけで組み直すと答えが変わる。
   * 当たらなかった番組だけ読み直して、当たらない理由 (`missOf`) を添える
   */
  function verdictsOf(wanted: number[]): Record<number, Verdict> {
    const out: Record<number, Verdict> = {};
    if (wanted.length === 0) return out;
    const rowById = new Map(rows.map((row) => [row.id, row]));
    const rest = wanted.filter((id) => rowById.get(id)?.matched !== true);
    const missed =
      rest.length === 0
        ? []
        : orm()
            .select(planProgramColumns())
            .from(programs)
            .innerJoin(serviceTable, eq(serviceTable.id, programs.service_id))
            .where(inArray(programs.id, rest))
            .all();
    const missById = new Map(missed.map((program) => [program.id, program]));
    for (const id of wanted) {
      const held = reserved.get(id);
      const row = rowById.get(id);
      if (row?.matched) {
        out[id] =
          row.skip !== null
            ? { kind: "skip", reason: row.skip.kind }
            : held !== undefined && held.state !== "skipped"
              ? { kind: "reserved", state: held.state }
              : row.declined
                ? { kind: "record", declined: true }
                : { kind: "record" };
        continue;
      }
      /*
       * 当たらない番組。**保存しても残る予約は「予約済み」** (手動・ほかのルール・猶予の内・手動予約に戻るもの)。
       * 保存すると引っ込む予約は、当たらない理由を出す
       */
      if (
        held !== undefined &&
        held.state !== "skipped" &&
        (held.manual || keptBy(fates.get(id)) !== null)
      ) {
        out[id] = { kind: "reserved", state: held.state };
        continue;
      }
      const program = missById.get(id);
      if (program === undefined) continue;
      /*
       * 条件に当たらないなら、その理由。当たるのに行が無いのは、もう始まっている番組だけ
       * (下見はこれから始まる番組から引く。ルールも始まった番組には予約を立てない)
       */
      const reason =
        missFor(program) ?? (program.start_at <= at ? "airing" : null);
      // 当たって始まってもいないのに行が無いことは無いはず。黙って「録る」とも「録らない」とも言わない
      if (reason === null)
        console.warn("[rules] 下見の行に無い番組が当たりました", id);
      else out[id] = { kind: "skip", reason };
    }
    return out;
  }
}

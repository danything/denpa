import {
  and,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";

import type { Program, Rule } from "../types";
import { shareKey } from "./agent-channels";
import { config } from "./config";
import { contentions, type Occupant, settled } from "./conflict";
import { paidAllowed } from "./contracts";
import { now, orm } from "./db";
import {
  compile,
  enabledRuleIds,
  globPatterns,
  haystack,
  keepsReservation,
  type Miss,
  missOf,
  oneBroadcast,
  previewDeclined,
  previewSkips,
} from "./rules";
import { tunerState } from "./scheduler";
import {
  HELD_STATES,
  programs,
  reservations,
  services as serviceTable,
} from "./schema";

/**
 * **ルールの下見。** 書きかけの条件で、これからの放送の何を録るか。
 *
 * 判定は予約を立てるときと同じもの (`rules.missOf` と、同じ回をまとめる `rules.previewSkips`)。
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

/**
 * **録らない理由。**
 * `repeat` は同じ回を別の放送で録る (その放送の局と時刻)、`recorded` はもう録ってある。
 * `earlier` は前の回 (先の回 `number` 話を録った・予約した。`episode.earlierAirings`)。
 * `copy-never` はコピー禁止の番組 (`format.COPY_NEVER_REASON`)。`declined` は保存してあるルールより後に人が取り消した放送
 * (いまは録らない。保存し直すと後勝ちで録る。`rules.previewDeclined`)。`simulcast` は本チャンネルと同じ番組を流している
 * 枝番の局 (本チャンネルのほうを録る。`rules.oneBroadcast`)。`undecodable` は番組表に出ているが復号できない局
 * (`services.decodable`。予約を立てるときも当てない。`rules.applyRules`)
 */
type Skip =
  | { kind: "repeat" | "recorded"; service_name: string; start_at: number }
  | { kind: "earlier"; number: number }
  | { kind: "copy-never" | "declined" | "simulcast" | "undecodable" }
  | null;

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
  /** いまの条件に当たるか。false なら「条件から外れたが予約は残っている」 */
  matched: boolean;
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
 * - `record` 録る
 * - `reserved` もう予約がある (手動・ほかのルール・この条件のどれでも)。保存しても変わらない
 * - `skip` 録らない。`reason` は {@link Skip} の kind か、条件に当たらない理由 (`rules.Miss`)、
 *   放送が始まっている (`airing`。ルールはこれから始まる放送にだけ予約を立てる)
 */
export type Verdict =
  | { kind: "record" }
  | { kind: "reserved"; state: string }
  | { kind: "skip"; reason: NonNullable<Skip>["kind"] | "airing" | Miss };

/**
 * 条件の下見ひとまとめ (`previewFor`)。
 *
 * `failed` は組めなかった理由。組めていれば null
 */
export interface Preview {
  total: number;
  /** 同じ回の 2 回目以降などで、録らないもの (`PreviewRow.skip`) */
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
  /** ルールが人の決定から引き取った予約の、引き取る前の形 (`reservations.claimed_from`) */
  claimed_from: "canceled" | "manual" | null;
  /** 録っている間に放送時刻が動いて移した時刻 (`reservations.retimed_at`)。移した予約は引っ込めない */
  retimed_at: number | null;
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
  /** 編集中のルール。条件から外れたのに残っている、そのルールの予約も混ぜる */
  editing?: Rule | undefined;
  /** 「録るか」を 1 つずつ知りたい番組 (検索の結果の行)。当たらないものは理由も返す */
  ids?: number[];
}

/**
 * 条件に当たる番組の下見。**いちばん重い。**
 *
 * これから先の番組を引いて JS で絞る (SQL では候補を減らすだけ。`globPatterns`) ので、実データでは番組表の
 * 24 時間ぶんより重い。画面は書く欄を打ち直すたびに、少し待ってから呼ぶ (`?/preview`)。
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

/** 下見を数える本体。失敗したら例外を送出する (受け止めるのは `previewFor`) */
async function countPreview(
  conditions: Rule,
  { editing, ids = [] }: PreviewOptions,
): Promise<Omit<Preview, "failed">> {
  // 有料放送は、契約中と確かめた局だけ当てる (`contracts.paidAllowed`。予約を立てるときと同じ)
  const paidOk = paidAllowed();
  const at = now();
  // 猶予の内でも、有効なルールの予約しか残らない (`keepsReservation`。書く欄は有効かを変えないので、保存してある値で見る)
  const enabledIds = enabledRuleIds();
  const enabled = (rule: number) => enabledIds.has(rule);
  /*
   * チューナーの台数。**スケジューラと同じところから取る。**
   * 取れなければ空 (= 何も競合として出さない)。エージェントが止まっているときに
   * 予約表を赤くしても直しようが無いので、スケジューラもそう振る舞う
   */
  // 受けられる所はカードの契約で絞る (予約の割り振りと同じ。`agent-cards.cardNarrower`)
  const { capacity, busy, narrow } = await tunerState();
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
      claimed_from: reservations.claimed_from,
      retimed_at: reservations.retimed_at,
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

  // 条件は 1 回だけ判定に使う形式に直す (`compile`)。番組ごとにやり直すと、番組の数だけ JSON を読むことになる
  const compiled = compile(conditions);
  /*
   * **SQL で候補を減らしてから JS で当てる** (`globPatterns`)。番組名 (と概要) に `GLOB` を掛ければ
   * 当たった行だけ読めて 33ms (全列を読むと 330〜400ms)。当てるのは `missOf` で、
   * SQL は「必ず含むはずの語」を含まない行を落とすだけ
   */
  const patterns = globPatterns(compiled);
  const columns = compiled.fields.includes("description")
    ? [programs.name, programs.description]
    : [programs.name];
  const narrowed = (patterns ?? []).map((pattern) =>
    or(...columns.map((column) => sql`${column} GLOB ${pattern}`)),
  );
  /*
   * **読む列も絞る。** 判定に要らない JSON 列 (音声 106KB、映像) は読まない。
   * 詳細説明は検索範囲に入っているときと、同じ回を見分けるとき (タイトルに話数・副題が無い局は
   * 概要・詳細から読む。`episode.episodeOf`) だけ。JSON 列の読み出しが 33,000 行ぶんで
   * 43ms あった
   */
  const {
    audios: _audios,
    video_type: _video,
    video_resolution: _resolution,
    extended,
    ...light
  } = getTableColumns(programs);
  const select = {
    ...light,
    extended:
      compiled.fields.includes("extended") ||
      conditions.dedupe ||
      conditions.skip_earlier
        ? extended
        : sql<Program["extended"]>`NULL`,
    service_type: serviceTable.type,
    // 映像の無い局は、局を名指ししたルールだけが当てる (`rules.missOf`。予約を立てるときと同じ)
    arib_service_type: serviceTable.service_type,
    // 隠した局も同じ (`rules.missOf` の `hidden`)
    service_hidden: serviceTable.hidden,
    service_name: serviceTable.name,
    service_has_logo: serviceTable.has_logo,
    service_channel: shareKey(),
    service_decodable: serviceTable.decodable,
  };
  const all = orm()
    .select(select)
    .from(programs)
    .innerJoin(serviceTable, eq(serviceTable.id, programs.service_id))
    .where(and(gt(programs.start_at, at), ...narrowed))
    .orderBy(programs.start_at)
    .all();
  // 判定が読むのは局・ジャンル・無料かどうか・始まる時刻・検索範囲の文字だけ (`Matchable`。読まない列は上で外した)
  const missFor = (program: (typeof all)[number]) =>
    missOf(compiled, program, program.service_type, paidOk, (fields) =>
      haystack(program, fields),
    );
  const hits = all.filter((program) => missFor(program) === null);
  /**
   * **人の取り消しで録らない放送** (`rules.previewDeclined`)。保存すると、このルールはどの取り消しより新しくなり、
   * 取り消した回も引き取る (後勝ち)。保存してあるルールを開いたときだけ、そのルールより後に人が取り消した回を
   * いまは録らないと出す (画面は「取り消し済み・保存すると録る」と出す)
   */
  const declined = previewDeclined(at, editing);
  const isDeclined = (p: (typeof hits)[number]) =>
    declined({ ...p, channel: p.service_channel });
  /*
   * **同じ放送が枝番の局 (MX1 の 23608 / 23609) に載っていたら、小さいほうだけ録る** (`rules.oneBroadcast`。
   * 予約を立てるときと同じく、取り消した放送と復号できない局の番組を除いてから)。もう片方は「録らない」の行に出し、同じ回をまとめる相手にもしない
   */
  const open = hits.filter((p) => p.service_decodable && !isDeclined(p));
  const kept = new Set(oneBroadcast(open, (p) => p.service_channel));

  /*
   * **同じ回は最初の放送だけ・前の回は録らない。** 録らないものも行には出す (黙って消すと、
   * 条件が当たっていないのか、当たったうえで外したのか読めない)。
   * 選び方は予約を立てるときと同じもの (`rules.previewSkips`)
   */
  const once = hits.filter((p) => kept.has(p));
  const skips = previewSkips(once, at, conditions, editing);
  const skipOf = (p: (typeof hits)[number]): Skip => {
    // 復号できない局は録らない。同じ回をまとめる相手にもしない (上の `open`)
    if (!p.service_decodable) return { kind: "undecodable" };
    // コピー禁止の番組は録らない (`format.COPY_NEVER_REASON`)。手動でも同じ
    if (p.copy_never) return { kind: "copy-never" };
    if (isDeclined(p)) return { kind: "declined" };
    if (!kept.has(p)) return { kind: "simulcast" };
    const skip = skips.get(p.id);
    if (skip === undefined) return null;
    switch (skip.kind) {
      case "repeat":
        return {
          kind: "repeat",
          service_name: skip.first.service_name,
          start_at: skip.first.start_at,
        };
      case "recorded":
        return {
          kind: "recorded",
          service_name: skip.service_name,
          start_at: skip.start_at,
        };
      case "earlier":
        return { kind: "earlier", number: skip.number };
    }
  };

  /*
   * 重なりを数える相手。**立っている予約と、この条件で録れる番組の両方。**
   *
   * 予約としか比べないと、保存前のルールでは重なりが 1 件も
   * 出ない (比べる相手がまだいない)。同じ番組が両方に出てくるので、
   * 番組 ID で 1 つにまとめる
   */
  const occupants = new Map<number, Occupant>();
  for (const p of hits) {
    // 録らないものはチューナーを取り合わない
    if (skipOf(p) !== null) continue;
    occupants.set(p.id, {
      programId: p.id,
      name: p.name,
      serviceName: p.service_name,
      type: p.service_type,
      channel: narrow(p.service_id, p.service_channel),
      start_at: p.start_at,
      end_at: p.end_at,
    });
  }
  for (const row of pending) {
    if (row.state === "skipped") continue;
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
  const rows: PreviewRow[] = hits.map((p) => {
    const held = reserved.get(p.id) ?? null;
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
      // 重なりは出す 100 件にだけ当てる (下)。スケジューラが既にチューナー
      // 不足と判断していれば、その理由も添える (何台足りないかはスケジューラの理由にしか無い)
      conflicts: [],
      conflict_reason: conflictReason(held),
      // 引っ込めない予約 (手動・猶予の内) が立っているなら録る。「録らない」とは言わない
      skip:
        held !== null && keepsReservation(held, at, enabled) && !p.copy_never
          ? null
          : skipOf(p),
    };
  });

  /*
   * 条件から外れたのに残っている予約 (手動・猶予の内。`keepsReservation`) も同じ表に混ぜる
   */
  if (editing !== undefined) {
    const shown = new Set(rows.map((row) => row.id));
    for (const held of pending) {
      if (shown.has(held.program_id)) continue;
      if (held.rule_id !== editing.id) continue;
      // 取り消しから引き取った予約は、外れると取り消しに戻る (`rules.applyRules`)。残る予約ではないので混ぜない
      if (
        held.claimed_from === "canceled" &&
        !keepsReservation(held, at, enabled)
      )
        continue;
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
        conflicts: [],
        conflict_reason: conflictReason(held),
        skip: null,
      });
    }
  }
  rows.sort((a, b) => a.start_at - b.start_at);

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
    row.skip === null ? (occupants.get(row.id) ?? []) : [],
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
    if (row.skip === null) row.conflicts = contended.get(row.id) ?? [];
  }

  return {
    total: rows.length,
    skipped: rows.filter((row) => row.skip !== null).length,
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
    const byId = new Map(rows.map((row) => [row.id, row]));
    const rest = wanted.filter((id) => byId.get(id)?.matched !== true);
    const missed =
      rest.length === 0
        ? []
        : orm()
            .select(select)
            .from(programs)
            .innerJoin(serviceTable, eq(serviceTable.id, programs.service_id))
            .where(inArray(programs.id, rest))
            .all();
    const missById = new Map(missed.map((program) => [program.id, program]));
    for (const id of wanted) {
      const held = reserved.get(id);
      const row = byId.get(id);
      if (row?.matched) {
        out[id] =
          row.skip !== null
            ? { kind: "skip", reason: row.skip.kind }
            : held !== undefined && held.state !== "skipped"
              ? { kind: "reserved", state: held.state }
              : { kind: "record" };
        continue;
      }
      /*
       * 当たらない番組。**ほかで立っている予約はそのまま残る** (手動・ほかのルール・猶予の内) ので
       * 「予約済み」。保存すると引っ込む予約 (このルールが立てたもの) は、当たらない理由を出す
       */
      if (
        held !== undefined &&
        held.state !== "skipped" &&
        (held.rule_id === null ||
          held.rule_id !== editing?.id ||
          keepsReservation(held, at, enabled))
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

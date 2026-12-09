/**
 * **季節の演出の、サーバが持つところ** (docs/screens.md「季節の演出」)。
 *
 * - 演出を出すか (`seasonal`) は世帯の設定 (`settings.ts`。既定はオン)
 * - 「denpa の 1 年」のチップを閉じた年は世帯で 1 つ覚える (設定の表の `greetedYear`)。端末ごとではないので、家族の 1 人が閉じたらほかの端末にも出ない
 * - 去年の数は手元の DB (録画の行と消した録画の控え) から集めるだけで、外には何も送らない
 */
import { and, gte, isNotNull, lt, sql } from "drizzle-orm";

import { newYearOf, type YearSummary } from "../season";
import { orm } from "./db";
import { deletedRecordings, recordedRecording, recordings } from "./schema";
import { store, stored } from "./settings";

const GREETED_KEY = "greetedYear";

/** 「denpa の 1 年」のチップを最後に閉じた年。まだなら null */
export function greetedYear(): number | null {
  const value = Number(stored(GREETED_KEY));
  return Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * `year` 年の「denpa の 1 年」のチップを閉じたと覚える。**もう閉じていたら false**。
 * 読んでから書くまでの間に別の呼び出しは入らない (DB の呼び出しは同期で、1 つのプロセスが順に流す)
 */
export function markGreeted(year: number): boolean {
  if (greetedYear() === year) return false;
  store(GREETED_KEY, String(year));
  return true;
}

/** 局ごとの本数と長さ */
interface PerService {
  service_name: string;
  count: number;
  ms: number;
}

/**
 * 局ごとの数を足し合わせ、全体の数と、いちばん多い局を出す。いちばん多い局は本数で選び、
 * 同じ本数なら長いほう、それも同じなら名前の順。名前の無い局は全体には入れ、いちばんには選ばない
 */
function tally(rows: PerService[]): {
  count: number;
  ms: number;
  top: string | null;
} {
  const merged = new Map<string, PerService>();
  for (const row of rows) {
    const had = merged.get(row.service_name);
    merged.set(row.service_name, {
      service_name: row.service_name,
      count: (had?.count ?? 0) + row.count,
      ms: (had?.ms ?? 0) + row.ms,
    });
  }
  const all = [...merged.values()];
  const top = all
    .filter((row) => row.service_name !== "")
    .sort(
      (a, b) =>
        b.count - a.count ||
        b.ms - a.ms ||
        (a.service_name < b.service_name ? -1 : 1),
    )[0];
  return {
    count: all.reduce((sum, row) => sum + row.count, 0),
    ms: all.reduce((sum, row) => sum + row.ms, 0),
    top: top?.service_name ?? null,
  };
}

/**
 * `year` 年 (日本時間の 1 月 1 日 0:00 から次の年の 1 月 1 日 0:00 まで) に始まった録画の数。
 *
 * - 数えるのは録れた録画 (`schema.recordedRecording`)。失敗したものは、あとで消しても入れない。録画中のものも入れない
 * - あとで消したものは入れる (録ったことは変わらない)。行を消したあとは控え (`deleted_recordings`) から数える
 * - 長さは実際に録れた長さ (`duration_ms`)。測れていない古い行は番組の尺
 * - いちばん録った局は本数で選ぶ。同じ本数なら長いほう、それも同じなら名前の順
 * - 観終えた録画は、観終えた時刻 (`watched_at`) がその年の録れた録画 (録り終えたもの。控えに写すものと同じ)。いちばん観た局も同じ本数で選ぶ
 */
export function yearSummary(year: number): YearSummary {
  const from = newYearOf(year);
  const to = newYearOf(year + 1);
  const length = sql<number>`max(coalesce(${recordings.duration_ms}, ${recordings.end_at} - ${recordings.start_at}), 0)`;
  const recorded = tally([
    ...orm()
      .select({
        service_name: recordings.service_name,
        count: sql<number>`count(*)`,
        ms: sql<number>`coalesce(sum(${length}), 0)`,
      })
      .from(recordings)
      .where(
        and(
          gte(recordings.start_at, from),
          lt(recordings.start_at, to),
          isNotNull(recordings.finished_at),
          recordedRecording(),
        ),
      )
      .groupBy(recordings.service_name)
      .all(),
    ...orm()
      .select({
        service_name: deletedRecordings.service_name,
        count: sql<number>`count(*)`,
        ms: sql<number>`coalesce(sum(${deletedRecordings.length_ms}), 0)`,
      })
      .from(deletedRecordings)
      .where(
        and(
          gte(deletedRecordings.start_at, from),
          lt(deletedRecordings.start_at, to),
        ),
      )
      .groupBy(deletedRecordings.service_name)
      .all(),
  ]);
  const watched = tally([
    ...orm()
      .select({
        service_name: recordings.service_name,
        count: sql<number>`count(*)`,
        ms: sql<number>`0`,
      })
      .from(recordings)
      .where(
        and(
          gte(recordings.watched_at, from),
          lt(recordings.watched_at, to),
          isNotNull(recordings.finished_at),
          recordedRecording(),
        ),
      )
      .groupBy(recordings.service_name)
      .all(),
    ...orm()
      .select({
        service_name: deletedRecordings.service_name,
        count: sql<number>`count(*)`,
        ms: sql<number>`0`,
      })
      .from(deletedRecordings)
      .where(
        and(
          gte(deletedRecordings.watched_at, from),
          lt(deletedRecordings.watched_at, to),
        ),
      )
      .groupBy(deletedRecordings.service_name)
      .all(),
  ]);
  return {
    year,
    recorded: recorded.count,
    recordedMs: recorded.ms,
    topRecorded: recorded.top,
    watched: watched.count,
    topWatched: watched.top,
  };
}

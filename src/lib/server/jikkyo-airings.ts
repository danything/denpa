/**
 * **同じ回を流した別の局の放送を探す** (録画の実況に、その放送のコメントを足す。取って保存するのは `jikkyo-save.ts`)。
 *
 * 番組表の行は終わって 24 時間で消えるので、消す前に放送時刻と回だけを `past_airings` に写す (`keepAirings`)。
 * 設定の「実況」がオンの間だけ
 */
import { and, eq, gte, lt, lte } from "drizzle-orm";

import { jikkyoChannel, sourceChannel } from "../jikkyo/channels";
import type { Recording } from "../types";
import { orm } from "./db";
import {
  type Described,
  type Episode,
  episodeOf,
  sameEpisode,
  special,
} from "./episode";
import { pastAirings, programs, services } from "./schema";
import { settings } from "./settings";

const DAY = 24 * 60 * 60_000;
/** 録画の番組よりどれだけ前の放送まで探すか */
const WINDOW = 14 * DAY;
/** `past_airings` を残す長さ。録り終えてから探すまでと取り直しのぶん、`WINDOW` より長くする */
const KEEP = 15 * DAY;
/** 同時の放送とみなす、録画の番組より遅い始まり */
const LATER = 5 * 60_000;
/** 番組の長さの違い。これより違えば、一挙放送などで位置が合わない */
const LENGTH_SLACK = 3 * 60_000;
/** 足す局の数 */
const MOST = 3;

/** 同じ回を流した別の局の放送 */
export interface OtherAiring {
  channel: string;
  station: string;
  start_at: number;
  /** 録画の番組より長い放送は、録画の番組の長さで切る (その先は、録画した局では次の番組になる) */
  end_at: number;
  /** この放送の時刻に足すと、録画した局の放送時刻になる (ms) */
  shift: number;
}

/**
 * 番組の回。読めない・総集編や特別編なら null。
 * 概要は決め手にしない (毎週同じ番組紹介を流す番組で、違う回が当たる)
 */
function plainEpisode(program: Readonly<Described>): Episode | null {
  if (special(program)) return null;
  const episode = episodeOf(program);
  return episode === null ? null : { ...episode, summary: "" };
}

/** 番組表の番組のうち、コメントを足す元にできるもの */
function airings(where: ReturnType<typeof and>) {
  return orm()
    .select({
      start_at: programs.start_at,
      end_at: programs.end_at,
      name: programs.name,
      description: programs.description,
      extended: programs.extended,
      series_episode: programs.series_episode,
      station: services.name,
      type: services.type,
      service_id: services.service_id,
      network_id: services.network_id,
    })
    .from(programs)
    .innerJoin(services, eq(programs.service_id, services.id))
    .where(where)
    .all()
    .flatMap((row) => {
      const channel = sourceChannel(row);
      const episode = channel === null ? null : plainEpisode(row);
      return channel === null || episode === null
        ? []
        : [
            {
              channel,
              start_at: row.start_at,
              end_at: row.end_at,
              station: row.station,
              episode,
            },
          ];
    });
}

/** 番組表から消す番組 (`cutoff` より前に終わったもの) の放送時刻を写し、古い写しを消す (`epg.pruneOldPrograms`) */
export function keepAirings(cutoff: number, at = Date.now()): void {
  orm()
    .delete(pastAirings)
    .where(lt(pastAirings.end_at, at - KEEP))
    .run();
  if (!settings().jikkyo) return;
  const rows = airings(lt(programs.end_at, cutoff));
  if (rows.length === 0) return;
  orm().transaction((tx) => {
    for (const row of rows)
      tx.insert(pastAirings).values(row).onConflictDoNothing().run();
  });
}

/** 録画と同じ回を、先か同時に流した別の局の放送。録画に近い順に `MOST` 局まで */
export function otherAirings(recording: Recording): OtherAiring[] {
  const own = plainEpisode(recording);
  if (own === null) return [];
  // 録り始めたあとの繰り下げは番組表にだけ入る (録画の行は終わりしか延びない)
  const listed =
    recording.program_id === null
      ? undefined
      : orm()
          .select({ start_at: programs.start_at, end_at: programs.end_at })
          .from(programs)
          .where(eq(programs.id, recording.program_id))
          .get();
  const { start_at, end_at } = listed ?? recording;
  const service = orm()
    .select({
      type: services.type,
      service_id: services.service_id,
      network_id: services.network_id,
    })
    .from(services)
    .where(eq(services.id, recording.service_id))
    .get();
  if (service === undefined) return [];
  const mine = jikkyoChannel(service);
  const from = start_at - WINDOW;
  const to = start_at + LATER;
  const found = [
    ...airings(and(gte(programs.start_at, from), lte(programs.start_at, to))),
    ...orm()
      .select()
      .from(pastAirings)
      .where(
        and(gte(pastAirings.start_at, from), lte(pastAirings.start_at, to)),
      )
      .all(),
  ].filter(
    (a) =>
      a.channel !== mine &&
      Math.abs(a.end_at - a.start_at - (end_at - start_at)) <= LENGTH_SLACK &&
      sameEpisode(a.episode, own),
  );
  // 編の違う 2 つに当たったときなど、当たったものどうしが同じ回でなければ、どれが同じ回か分からない
  if (found.some((a) => found.some((b) => !sameEpisode(a.episode, b.episode))))
    return [];
  const near = new Map<string, OtherAiring>();
  for (const a of found.sort((x, y) => y.start_at - x.start_at))
    if (!near.has(a.channel))
      near.set(a.channel, {
        channel: a.channel,
        station: a.station,
        start_at: a.start_at,
        end_at: Math.min(a.end_at, a.start_at + (end_at - start_at)),
        shift: start_at - a.start_at,
      });
  return [...near.values()].slice(0, MOST);
}

/**
 * **録画の実況のコメントを、録り終えたときに保存する** (docs/watch.md の「実況のコメント」)。録画 1 本に 1 行 (`jikkyo_saves`)。
 *
 * 録り終えたとき (`recorder.finish`) に積み、期限が来た行を 1 本ずつ進める。進み具合は DB にしか無いので、止めても次の起動で続きから。
 * 積まないのは、世帯の設定 (連携の「実況」) がオフ・実況の無い局・映像の無い録画・失敗した録画。エンコードとは関係なく、ファイルには触らない。
 *
 * - **公式のニコニコ実況のコメントは保存しない。** 録画を見返すための保存は控えてほしいとニコニコから回答があったため。
 *   保存するのは denpa-hub が配るもの (NX-Jikkyo の利用者のコメントと、hub の独自コメント) だけで、公式のものは観る側がその場で読む
 *   (`/api/jikkyo/kakolog`)
 * - **区間は放送時刻で持つ。** 録画の先頭 (`tsHeadOf`) と録り始める予定の早いほうの `HEAD_PAD` 前から、録り終えた時刻の
 *   `TAIL_PAD` 後まで。先頭を測り直しても区間はずれない
 * - 区間の終わりから 10 分後 (録り終えて 12 分後) に denpa-hub から取る (`/jikkyo/channels/{ch}/kakolog`。`KAKOLOG_CHUNK` ごとに分ける)。
 *   取りきれない (`complete` が false・hub に届かない) ときは、区間の終わりから `KAKOLOG_WAITS` の時刻に、合わせて 4 回まで取る。
 *   それでも足りなければ、取れたぶんを `partial` で保存する
 * - 書く前に、録画の行が消えていないか、世帯の設定がオンのままかを確かめる。消えていれば行ごと捨て、オフなら取り消す
 *   (保存したものは残す)
 * - 例外で終わっても 1 回試したことに数え、`KAKOLOG_WAITS` の回数に届いたら `partial` にする (`failStage`)
 * - 自分の局のぶんを終えたら、同じ回を先か同時に流した別の局のぶんを取る (`jikkyo-airings.otherAirings`)。番組の始まりを
 *   そろえて録画した局の放送時刻に直し、`others` に保存する。取りきれなければ同じ `KAKOLOG_WAITS` で取り直す
 * - hub を呼んだ回数 × `MIN_GAP` だけ待ってから次を進める (hub の過去ログは 1 分に 30 回まで)
 */
import { and, asc, eq, gt, isNotNull, lt, lte } from "drizzle-orm";

import { isOperatorCommand, readMail } from "../jikkyo/command";
import { commentKey } from "../jikkyo/comments";
import { KAKOLOG_LAG } from "../jikkyo/kakolog";
import type { Recording } from "../types";
import { config } from "./config";
import { orm } from "./db";
import { recordingJikkyo } from "./jikkyo";
import { type OtherAiring, otherAirings } from "./jikkyo-airings";
import { HUB_TIMEOUT, hubFetch } from "./jikkyo-hub";
import { plannedStart, tsHeadOf } from "./recording";
import { jikkyoSaves, recordings } from "./schema";
import { settings } from "./settings";

/** 中身の形式のバージョン。上げたら古い行は読まない */
export const JIKKYO_SAVE_VERSION = 1;

/** 区間の前後の余裕 (ms) */
export const HEAD_PAD = 60_000;
export const TAIL_PAD = 120_000;
/** 過去ログを取る時刻 (区間の終わりから。ms)。取りきれなければ次の時刻に取り直す */
export const KAKOLOG_WAITS = [
  KAKOLOG_LAG,
  30 * 60_000,
  2 * 60 * 60_000,
  6 * 60 * 60_000,
];
/** 過去ログを 1 回に取る長さ (ms) */
const KAKOLOG_CHUNK = 6 * 60 * 60_000;
/** hub を 1 回呼ぶごとに、次を進めるまで待つ時間 (ms) */
const MIN_GAP = 2_000;
/** 起動してから始めるまで (ms) */
const START_DELAY = 60_000;
/** 進める行が無いとき、次に見るまで (ms) */
const IDLE = 10 * 60_000;

/** 保存するコメント。`src` は `hub`・`nx`。観る側に返すときは、その場で公式から読んだ `official` も同じ形式で混ぜる */
export interface SavedComment {
  at: number;
  text: string;
  /** 色・位置・大きさのコマンド。既定なら無い */
  mail?: string;
  src: string;
  /** 書いた人が公式のニコニコ実況にも書いたもの (hub の独自コメント)。今の番組 (4:00 から) の中では公式から読むので、返さない */
  official?: true;
  /** 同じ回を流した別の局のコメントなら、その局名 */
  station?: string;
}

type Row = typeof jikkyoSaves.$inferSelect;

/** 保存する区間 (放送時刻。unix ms) */
export function saveSpan(
  recording: Pick<
    Recording,
    | "ts_head"
    | "record_from"
    | "start_at"
    | "record_to"
    | "end_at"
    | "finished_at"
  >,
): { from: number; to: number } {
  // 終わりは録り終えた時刻から。途中で止めた録画の予定の終わりまでは延ばさない (映像がそこで終わる。覆われない区間を訊かれたら hub から取る)
  const end =
    recording.finished_at ??
    recording.record_to ??
    recording.end_at + config.endMargin;
  return {
    from: Math.min(tsHeadOf(recording), plannedStart(recording)) - HEAD_PAD,
    to: end + TAIL_PAD,
  };
}

/** 縮める。中身は時刻の順の `SavedComment` の JSON */
export function encodeComments(comments: readonly SavedComment[]): Buffer {
  // 大きい録画でも待たせないよう、縮める強さは既定のまま (CM 検出の材料より大きく、書くのはライブと同じスレッド)
  return Buffer.from(
    Bun.zstdCompressSync(Buffer.from(JSON.stringify(comments))),
  );
}

/** 戻す。壊れていれば null */
export function decodeComments(data: Uint8Array): SavedComment[] | null {
  try {
    const list = JSON.parse(
      new TextDecoder().decode(Bun.zstdDecompressSync(data)),
    ) as unknown;
    if (!Array.isArray(list)) return null;
    return list.flatMap((raw) => {
      const c = readSavedComment(raw);
      return c === null ? [] : [c];
    });
  } catch {
    return null;
  }
}

/**
 * hub の返事 (と保存したもの) のコメントを 1 つ読む。形式が違う・流さないもの (空・運営の命令) は null。
 * 決まりは `jikkyo/live.ts` の `readLiveComment` と同じ。hub の独自コメントの `id` は持たない
 */
export function readSavedComment(raw: unknown): SavedComment | null {
  if (raw === null || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  if (typeof c["at"] !== "number" || typeof c["text"] !== "string") return null;
  const text = c["text"].trim();
  if (text === "" || isOperatorCommand(text)) return null;
  const comment: SavedComment = {
    at: c["at"],
    text,
    src: typeof c["src"] === "string" ? c["src"] : "nx",
  };
  const mail = c["mail"];
  if (typeof mail === "string" && Object.keys(readMail(mail)).length > 0)
    comment.mail = mail;
  if (c["official"] === true) comment.official = true;
  if (typeof c["station"] === "string") comment.station = c["station"];
  return comment;
}

/**
 * hub の返事の 1 件が、公式のニコニコ実況のコメントか (`nicolive` は NX-Jikkyo が公式から取り込んだもの)。
 * いまの hub は配らないが、返ってきても保存せず、端末にも渡さない
 */
export function fromOfficial(raw: unknown): boolean {
  const src = (raw as { src?: unknown } | null)?.src;
  return src === "nicolive" || src === "official";
}

/** 同じ時刻・同じ本文のものを 1 つにして (先に来たほうを残す)、時刻の順に並べる */
export function uniqueComments(
  comments: readonly SavedComment[],
): SavedComment[] {
  const out = new Map<string, SavedComment>();
  for (const comment of comments) {
    const key = commentKey(comment);
    if (!out.has(key)) out.set(key, comment);
  }
  return [...out.values()].sort((a, b) => a.at - b.at);
}

/** 差し替えられるもの (単体テストで偽物を渡す) */
export interface SaveDeps {
  /** hub の過去ログ (`KAKOLOG_CHUNK` より短い区間で呼ぶ)。取れなければ例外を送出する */
  kakolog: (
    channel: string,
    from: number,
    to: number,
    signal?: AbortSignal,
  ) => Promise<{ comments: SavedComment[]; complete: boolean }>;
  now: () => number;
}

/** hub から過去ログを取る */
export async function hubKakolog(
  channel: string,
  from: number,
  to: number,
  signal?: AbortSignal,
): Promise<{ comments: SavedComment[]; complete: boolean }> {
  const timeout = AbortSignal.timeout(HUB_TIMEOUT);
  const res = await hubFetch(
    `/jikkyo/channels/${channel}/kakolog?from=${Math.floor(from)}&to=${Math.ceil(to)}`,
    {
      headers: { Accept: "application/json" },
      signal:
        signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    },
  );
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${res.status}`);
  }
  const body = (await res.json()) as { comments?: unknown; complete?: unknown };
  if (!Array.isArray(body.comments))
    throw new Error("過去ログの返事の形式が違います");
  const comments: SavedComment[] = [];
  for (const raw of body.comments as unknown[]) {
    if (fromOfficial(raw)) continue;
    const comment = readSavedComment(raw);
    if (comment !== null && comment.at >= from && comment.at < to)
      comments.push(comment);
  }
  return { comments, complete: body.complete === true };
}

const server: SaveDeps = {
  kakolog: hubKakolog,
  now: () => Date.now(),
};

/**
 * **録り終えた録画を積む** (`recorder.finish`。映像の無い録画は呼ぶ側が外す)。世帯の設定がオフ・実況の無い局・失敗した録画は積まない。
 * 積めなくても録画は落とさない
 */
export function scheduleJikkyoSave(recordingId: number, at = Date.now()): void {
  try {
    if (!settings().jikkyo) return;
    const recording = orm()
      .select()
      .from(recordings)
      .where(eq(recordings.id, recordingId))
      .get();
    if (
      recording === undefined ||
      recording.finished_at === null ||
      recording.error !== null ||
      recording.deleted_at !== null
    )
      return;
    const target = recordingJikkyo(recording);
    if (target === null) return;
    const span = saveSpan(recording);
    const next = kakologAt(span.to, 0, at);
    orm()
      .insert(jikkyoSaves)
      .values({
        recording_id: recordingId,
        channel: target.channel,
        from_at: span.from,
        to_at: span.to,
        kakolog: "pending",
        attempts: 0,
        next_at: next,
        version: JIKKYO_SAVE_VERSION,
      })
      .onConflictDoNothing()
      .run();
    kickJikkyoSave(next);
  } catch (error) {
    console.warn(
      `[jikkyo-save] 録画 ${recordingId} の実況の保存を積めませんでした: ${error}`,
    );
  }
}

/** 次に進める行 (期限の早い順)。無ければ undefined */
export function nextDue(at: number): Row | undefined {
  return orm()
    .select()
    .from(jikkyoSaves)
    .where(and(isNotNull(jikkyoSaves.next_at), lte(jikkyoSaves.next_at, at)))
    .orderBy(asc(jikkyoSaves.next_at))
    .limit(1)
    .get();
}

/** いちばん早い期限。無ければ null */
function earliestDue(): number | null {
  return (
    orm()
      .select({ at: jikkyoSaves.next_at })
      .from(jikkyoSaves)
      .where(isNotNull(jikkyoSaves.next_at))
      .orderBy(asc(jikkyoSaves.next_at))
      .limit(1)
      .get()?.at ?? null
  );
}

/** 書いてよいか。録画の行が消えた・消した録画なら行を捨て、世帯の設定がオフなら取り消す。書けなければ false */
function writable(row: Row): boolean {
  const recording = orm()
    .select({ deleted_at: recordings.deleted_at })
    .from(recordings)
    .where(eq(recordings.id, row.recording_id))
    .get();
  if (recording === undefined || recording.deleted_at !== null) {
    orm()
      .delete(jikkyoSaves)
      .where(eq(jikkyoSaves.recording_id, row.recording_id))
      .run();
    return false;
  }
  if (!settings().jikkyo) {
    cancel(row);
    return false;
  }
  return true;
}

/** 取り消す。まだ何も保存していなければ行ごと捨てる */
function cancel(row: Row): void {
  if (row.data === null) {
    orm()
      .delete(jikkyoSaves)
      .where(eq(jikkyoSaves.recording_id, row.recording_id))
      .run();
    return;
  }
  orm()
    .update(jikkyoSaves)
    .set({
      kakolog: row.kakolog === "pending" ? "partial" : row.kakolog,
      next_at: null,
    })
    .where(eq(jikkyoSaves.recording_id, row.recording_id))
    .run();
}

/** 過去ログを取る `attempts` 回目の時刻。区間の終わり `to` から数える (過去ログに入るまで遅れるので、終わりの近くが入ってから取る) */
function kakologAt(to: number, attempts: number, at: number): number {
  return Math.max(at, to + KAKOLOG_WAITS[attempts]!);
}

/** 過去ログを `KAKOLOG_CHUNK` ごとに分けて hub から取る。`calls` は hub を呼んだ回数 */
async function read(
  channel: string,
  from: number,
  to: number,
  deps: SaveDeps,
  signal?: AbortSignal,
): Promise<{
  comments: SavedComment[];
  complete: boolean;
  reason: string;
  calls: number;
}> {
  const comments: SavedComment[] = [];
  let complete = true;
  let reason = "";
  let calls = 0;
  for (let start = from; start < to; start += KAKOLOG_CHUNK) {
    // 止めたら、残りの区間は hub に取りに行かない
    if (signal?.aborted === true) break;
    const stop = Math.min(start + KAKOLOG_CHUNK, to);
    calls++;
    try {
      const got = await deps.kakolog(channel, start, stop, signal);
      comments.push(...got.comments);
      if (!got.complete) {
        complete = false;
        reason = "hub が過去ログ API から取りきれませんでした";
      }
    } catch (error) {
      complete = false;
      reason = `hub に届きません (${error instanceof Error ? error.message : String(error)})`;
    }
  }
  return { comments, complete, reason, calls };
}

/** 過去ログを hub から取って書く。hub を呼んだ回数を返す */
async function kakologStage(
  row: Row,
  deps: SaveDeps,
  signal?: AbortSignal,
): Promise<number> {
  const attempts = row.attempts + 1;
  const { comments, complete, reason, calls } = await read(
    row.channel,
    row.from_at,
    row.to_at,
    deps,
    signal,
  );
  if (signal?.aborted === true || !writable(row)) return calls;
  const id = row.recording_id;
  if (!complete && attempts < KAKOLOG_WAITS.length) {
    console.log(
      `[jikkyo-save] 録画 ${id}: 過去ログを取りきれないため、あとで取り直します (${reason}。${attempts} 回目)`,
    );
    orm()
      .update(jikkyoSaves)
      .set({ attempts, next_at: kakologAt(row.to_at, attempts, deps.now()) })
      .where(eq(jikkyoSaves.recording_id, id))
      .run();
    return calls;
  }
  // 別の局のぶんは次に進める (行を読み直してから。途中で設定をオフにされても、ここで書いたものは残る)
  const more = airingsOf(id).length > 0;
  const unique = uniqueComments(comments);
  if (!complete)
    console.warn(
      `[jikkyo-save] 録画 ${id}: 過去ログを取りきれないまま保存しました (${reason})`,
    );
  orm()
    .update(jikkyoSaves)
    .set({
      kakolog: complete ? "complete" : "partial",
      attempts,
      next_at: more ? deps.now() : null,
      data: encodeComments(unique),
      count: unique.length,
      saved_at: deps.now(),
      ...(more ? {} : { others: encodeComments([]) }),
    })
    .where(eq(jikkyoSaves.recording_id, id))
    .run();
  return calls;
}

/** 録画と同じ回を流した別の局の放送 */
function airingsOf(recordingId: number): OtherAiring[] {
  const recording = orm()
    .select()
    .from(recordings)
    .where(eq(recordings.id, recordingId))
    .get();
  return recording === undefined ? [] : otherAirings(recording);
}

/** 別の局のコメントを hub から取り、録画した局の放送時刻に直して書く。hub を呼んだ回数を返す */
async function othersStage(
  row: Row,
  deps: SaveDeps,
  signal?: AbortSignal,
): Promise<number> {
  const attempts = row.attempts + 1;
  const comments: SavedComment[] = [];
  let complete = true;
  let calls = 0;
  for (const airing of airingsOf(row.recording_id)) {
    // 録画の区間より後ろは、まだ過去ログに入っていないことがある
    const got = await read(
      airing.channel,
      airing.start_at,
      Math.min(airing.end_at, row.to_at),
      deps,
      signal,
    );
    calls += got.calls;
    if (!got.complete) complete = false;
    // `official` は持たない。公式から読んだものと重ねないための印で、別の局の公式は読まない
    for (const { at, text, mail, src } of got.comments)
      comments.push({
        at: at + airing.shift,
        text,
        ...(mail === undefined ? {} : { mail }),
        src,
        station: airing.station,
      });
  }
  if (signal?.aborted === true || !writable(row)) return calls;
  const again = !complete && attempts < KAKOLOG_WAITS.length;
  orm()
    .update(jikkyoSaves)
    .set(
      again
        ? { attempts, next_at: kakologAt(row.to_at, attempts, deps.now()) }
        : {
            attempts,
            next_at: null,
            others: encodeComments(uniqueComments(comments)),
          },
    )
    .where(eq(jikkyoSaves.recording_id, row.recording_id))
    .run();
  return calls;
}

/** 1 本の行を 1 段進める。hub を呼んだ回数を返す */
export async function advanceSave(
  row: Row,
  deps: SaveDeps = server,
  signal?: AbortSignal,
): Promise<number> {
  if (!writable(row)) return 0;
  try {
    return await (row.kakolog === "pending"
      ? kakologStage(row, deps, signal)
      : othersStage(row, deps, signal));
  } catch (error) {
    // 止めたことで終わったものは、試したことに数えない
    if (signal?.aborted === true) return 0;
    console.error(`[jikkyo-save] 録画 ${row.recording_id}: ${error}`);
    failStage(row, deps.now());
    return 1;
  }
}

/** 例外で終わったものも、1 回試したことに数える (同じ行ばかり選ばず、試し続けない)。`KAKOLOG_WAITS` の回数に届いたら終える (自分の局のぶんなら `partial`) */
function failStage(row: Row, at: number): void {
  const attempts = row.attempts + 1;
  orm()
    .update(jikkyoSaves)
    .set(
      attempts >= KAKOLOG_WAITS.length
        ? {
            attempts,
            next_at: null,
            ...(row.kakolog === "pending"
              ? { kakolog: "partial" as const }
              : { others: encodeComments([]) }),
          }
        : { attempts, next_at: kakologAt(row.to_at, attempts, at) },
    )
    .where(eq(jikkyoSaves.recording_id, row.recording_id))
    .run();
}

/** 観る側に渡す保存 1 本 (`/api/jikkyo/kakolog`) */
export interface Saved {
  recording_id: number;
  from: number;
  to: number;
  kakolog: Row["kakolog"];
  comments: SavedComment[];
  /** 同じ回を流した別の局のコメント (時刻は録画した局の放送時刻) */
  others: SavedComment[];
}

/**
 * その局の保存のうち、`[from, to)` に重なるもの。まだ何も書いていなければ `comments` は空
 * (過去ログを取りきれなかった `partial` なら、観る側が取りきれたときに `completeSaved` で書く)
 */
export function savedFor(channel: string, from: number, to: number): Saved[] {
  const rows = orm()
    .select()
    .from(jikkyoSaves)
    .where(
      and(
        eq(jikkyoSaves.channel, channel),
        gt(jikkyoSaves.to_at, from),
        lt(jikkyoSaves.from_at, to),
        eq(jikkyoSaves.version, JIKKYO_SAVE_VERSION),
      ),
    )
    .all();
  return rows.flatMap((row) => {
    const comments = row.data === null ? [] : decodeComments(row.data);
    if (comments === null) return [];
    return [
      {
        recording_id: row.recording_id,
        from: row.from_at,
        to: row.to_at,
        kakolog: row.kakolog,
        comments,
        others: row.others === null ? [] : (decodeComments(row.others) ?? []),
      },
    ];
  });
}

/** `saved` の区間を合わせて `[from, to)` を覆うか */
export function covers(
  saved: readonly Pick<Saved, "from" | "to">[],
  from: number,
  to: number,
): boolean {
  let at = from;
  for (const s of [...saved].sort((a, b) => a.from - b.from)) {
    if (s.from > at) break;
    at = Math.max(at, s.to);
    if (at >= to) return true;
  }
  return at >= to;
}

/** 過去ログが取りきれていなかった保存を、取りきれた過去ログで書き直す (`/api/jikkyo/kakolog`) */
export function completeSaved(
  saved: Saved,
  kakolog: readonly SavedComment[],
): void {
  const comments = uniqueComments(
    kakolog.filter((c) => c.at >= saved.from && c.at < saved.to),
  );
  orm()
    .update(jikkyoSaves)
    .set({
      kakolog: "complete",
      data: encodeComments(comments),
      count: comments.length,
      saved_at: Date.now(),
    })
    .where(
      and(
        eq(jikkyoSaves.recording_id, saved.recording_id),
        eq(jikkyoSaves.kakolog, "partial"),
      ),
    )
    .run();
}

let timer: ReturnType<typeof setTimeout> | null = null;
let dueAt = Infinity;
let busy = false;
let stopped = true;
let abort = new AbortController();
let startsAt = 0;

function schedule(at: number): void {
  if (timer !== null) {
    if (dueAt <= at) return;
    clearTimeout(timer);
  }
  dueAt = at;
  timer = setTimeout(() => void step(), Math.max(0, at - Date.now()));
  timer.unref?.();
}

async function step(): Promise<void> {
  timer = null;
  dueAt = Infinity;
  if (busy || stopped) return;
  busy = true;
  let wait: number | null = null;
  try {
    const row = nextDue(Date.now());
    if (row !== undefined) {
      try {
        wait = MIN_GAP * (await advanceSave(row, server, abort.signal));
      } catch (error) {
        console.error(`[jikkyo-save] 録画 ${row.recording_id}: ${error}`);
      }
      wait = Math.max(MIN_GAP, wait ?? 0);
    }
  } catch (error) {
    console.error(`[jikkyo-save] ${error}`);
  } finally {
    busy = false;
    if (!stopped) {
      const due = wait === null ? earliestDueSafe() : null;
      schedule(
        wait !== null
          ? Date.now() + wait
          : Math.min(Date.now() + IDLE, Math.max(due ?? Infinity, Date.now())),
      );
    }
  }
}

function earliestDueSafe(): number | null {
  try {
    return earliestDue();
  } catch {
    return null;
  }
}

/** 保存の仕事を始める (`runtime.start`) */
export function startJikkyoSave(): void {
  if (!stopped) return;
  stopped = false;
  abort = new AbortController();
  startsAt = Date.now() + START_DELAY;
  schedule(startsAt);
}

/** `at` に次を見る (積んだとき)。起動から `START_DELAY` の間は、その時刻まで待つ */
function kickJikkyoSave(at: number): void {
  if (stopped) return;
  if (!busy) schedule(Math.max(startsAt, at));
}

/** 止める (`runtime.stop`)。途中の結果は書かない */
export function stopJikkyoSave(): void {
  stopped = true;
  abort.abort();
  if (timer !== null) clearTimeout(timer);
  timer = null;
  dueAt = Infinity;
}

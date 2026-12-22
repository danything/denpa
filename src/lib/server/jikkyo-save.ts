/**
 * **録画の実況のコメントを、録り終えたときに保存する** (docs/watch.md の「実況のコメント」)。録画 1 本に 1 行 (`jikkyo_saves`)。
 *
 * 録り終えたとき (`recorder.finish`) に積み、期限が来た行を 1 本ずつ進める。進み具合は DB にしか無いので、止めても次の起動で続きから。
 * 積まないのは、世帯の設定 (連携の「実況」) がオフ・実況の無い局・映像の無い録画・失敗した録画。エンコードとは関係なく、ファイルには触らない。
 *
 * - **区間は放送時刻で持つ。** 録画の先頭 (`tsHeadOf`) と録り始める予定の早いほうの `HEAD_PAD` 前から、録り終えた時刻の
 *   `TAIL_PAD` 後まで。先頭を測り直しても区間はずれない
 * - **公式の段** (ニコニコと連携していなければ匿名で)。録り終えて `OFFICIAL_DELAY` 後に、公式の実況の view から遡って読む
 *   (`niconico-live.readPast`)。読めるのはいまの番組 (その日の 4:00 から) の中だけなので、すぐ読む。区間がまるごと前の番組にあれば繋がずに `none`。
 *   接続が上限まで開いている・繋げないときは `OFFICIAL_RETRY` ごとに `OFFICIAL_TRIES` 回まで試す。途中で読めなくなったときは `OFFICIAL_TRIES` 回まで読み直し
 *   (最後の回は読めたところまでを書く)。追い出された・接続が多すぎると言われたら、公式からは保存しない (`none`)。
 *   連携しておらず公式の実況が無い局・読んでいる間に連携を外したら `unlinked`。1 件も読めない・読み取れないメッセージがあれば、読めた区間を書かない (抜けのある区間を、読めたことにしないため)。全体の上限を過ぎて止めたら読み直さない
 * - **過去ログの段。** 区間の終わりから 10 分後 (録り終えて 12 分後) に denpa-hub から取る (`/jikkyo/channels/{ch}/kakolog`。`KAKOLOG_CHUNK` ごとに分ける)。
 *   取りきれない (`complete` が false・hub に届かない) ときは、区間の終わりから `KAKOLOG_WAITS` の時刻に、合わせて 4 回まで取る。
 *   それでも足りなければ、取れたぶんを `partial` で保存する
 * - **合わせて書く。** 公式から読めた区間では、過去ログの `nicolive` (NX-Jikkyo が公式から取り込んだもの) を捨て、
 *   同じ時刻・同じ本文のものを 1 つにする (`commentKey`)
 * - 書く前に、録画の行が消えていないか、世帯の設定がオンのままかを確かめる。消えていれば行ごと捨て、オフなら残りの段を取り消す
 *   (保存したものは残す)
 * - 例外で終わった段も 1 回試したことに数え、段ごとの回数に届いたら次へ進む (`failStage`)
 * - 1 本進めるたびに少なくとも `MIN_GAP` 待つ (hub の過去ログは 1 分に 30 回まで)
 *
 * どこまで遡れるか・接続の上限で断られたか・同じアカウントで同じ局をほかで観ていると保存のための接続で追い出し合うかは、実際のアカウントでまだ測っていない。測れるよう、読めた区間と遡った数、断られた理由を記録に残す
 * (URL とトークンは書かない)
 */
import { and, asc, eq, gt, isNotNull, lt, lte } from "drizzle-orm";

import { isOperatorCommand, readMail } from "../jikkyo/command";
import { commentKey } from "../jikkyo/comments";
import { KAKOLOG_LAG } from "../jikkyo/kakolog";
import type { Recording } from "../types";
import { config, HUB_TIMEOUT } from "./config";
import { orm } from "./db";
import { recordingJikkyo } from "./jikkyo";
import { hubFetch } from "./jikkyo-hub";
import { warnShape } from "./niconico";
import type { OfficialChat } from "./niconico-messages";
import { niconicoLive, type PastResult } from "./niconico-live";
import { PAST_DEADLINE, programStart } from "./niconico-view";
import { plannedStart, tsHeadOf } from "./recording";
import { jikkyoSaves, recordings } from "./schema";
import { settings } from "./settings";

/** 中身の形式のバージョン。上げたら古い行は読まない */
export const JIKKYO_SAVE_VERSION = 1;

/** 区間の前後の余裕 (ms) */
export const HEAD_PAD = 60_000;
export const TAIL_PAD = 120_000;
/** 録り終えてから公式の段を始めるまで (ms) */
export const OFFICIAL_DELAY = 30_000;
/** 公式から読むのは、この時間より前に閉じたセグメントまで (ms)。セグメントは 16 秒ほどの区間 */
export const SEGMENT_SETTLE = 20_000;
/** 公式の接続を開けなかったときに試し直すまで (ms) と、試す回数 */
export const OFFICIAL_RETRY = 2 * 60_000;
export const OFFICIAL_TRIES = 4;
/** 過去ログを取る時刻 (区間の終わりから。ms)。取りきれなければ次の時刻に取り直す */
export const KAKOLOG_WAITS = [
  KAKOLOG_LAG,
  30 * 60_000,
  2 * 60 * 60_000,
  6 * 60 * 60_000,
];
/** 過去ログを 1 回に取る長さ (ms) */
const KAKOLOG_CHUNK = 6 * 60 * 60_000;
/** 1 本進めたあとに少なくとも待つ時間 (ms) */
const MIN_GAP = 2_000;
/** 起動してから始めるまで (ms) */
const START_DELAY = 60_000;
/** 進める行が無いとき、次に見るまで (ms) */
const IDLE = 10 * 60_000;

/** 保存するコメント。`src` は `hub`・`nx`・`nicolive`・`official` (公式から denpa のサーバが読んだもの) */
export interface SavedComment {
  at: number;
  text: string;
  /** 色・位置・大きさのコマンド。既定なら無い */
  mail?: string;
  src: string;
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
  return comment;
}

/** 公式から読んだコメントを、保存する・返す形に。流さないものは null */
export function officialComment(chat: OfficialChat): SavedComment | null {
  return readSavedComment({
    at: chat.at,
    text: chat.text,
    mail: chat.mail,
    src: "official",
  });
}

/**
 * **公式から読んだものと過去ログを合わせる。** 公式から読めた区間 `span` では過去ログの `nicolive` を捨て、
 * 同じ時刻・同じ本文のものを 1 つにして (先に来たほうを残す)、時刻の順に並べる
 */
export function mergeComments(
  official: readonly SavedComment[],
  span: readonly [number, number] | null,
  kakolog: readonly SavedComment[],
): SavedComment[] {
  const out = new Map<string, SavedComment>();
  for (const comment of [...official, ...kakolog]) {
    if (
      comment.src === "nicolive" &&
      span !== null &&
      comment.at >= span[0] &&
      comment.at < span[1]
    )
      continue;
    const key = commentKey(comment);
    if (!out.has(key)) out.set(key, comment);
  }
  return [...out.values()].sort((a, b) => a.at - b.at);
}

/** 差し替えられるもの (単体テストで偽物を渡す) */
export interface SaveDeps {
  official: (
    channel: string,
    from: number,
    to: number,
    signal?: AbortSignal,
  ) => Promise<PastResult>;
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
async function hubKakolog(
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
    const comment = readSavedComment(raw);
    if (comment !== null && comment.at >= from && comment.at < to)
      comments.push(comment);
  }
  return { comments, complete: body.complete === true };
}

const server: SaveDeps = {
  official: (channel, from, to, signal) =>
    niconicoLive.readPast(channel, from, to, signal),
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
    orm()
      .insert(jikkyoSaves)
      .values({
        recording_id: recordingId,
        channel: target.channel,
        from_at: span.from,
        to_at: span.to,
        official: "pending",
        kakolog: "pending",
        attempts: 0,
        next_at: at + OFFICIAL_DELAY,
        version: JIKKYO_SAVE_VERSION,
      })
      .onConflictDoNothing()
      .run();
    kickJikkyoSave(OFFICIAL_DELAY);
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

/** 時刻を分で (記録に残すため) */
function minutes(ms: number): string {
  return (ms / 60_000).toFixed(1);
}

/** 書いてよいか。録画の行が消えた・消した録画なら行を捨て、世帯の設定がオフなら残りの段を取り消す。書けなければ false */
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

/** 残りの段を取り消す。まだ何も保存していなければ行ごと捨てる */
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
      official: row.official === "pending" ? "none" : row.official,
      kakolog: row.kakolog === "pending" ? "partial" : row.kakolog,
      next_at: null,
    })
    .where(eq(jikkyoSaves.recording_id, row.recording_id))
    .run();
}

/** 過去ログの段の、`attempts` 回目の時刻。区間の終わりから数える (過去ログに入るまで遅れるので、終わりの近くが入ってから取る) */
function kakologAt(row: Row, attempts: number, at: number): number {
  return Math.max(at, row.to_at + KAKOLOG_WAITS[attempts]!);
}

/** 公式の段 */
async function officialStage(
  row: Row,
  deps: SaveDeps,
  signal?: AbortSignal,
): Promise<void> {
  const at = deps.now();
  const end = Math.min(row.to_at, at - SEGMENT_SETTLE);
  const id = row.recording_id;
  // 区間がまるごと前の番組 (4:00 より前) にあれば、いまの view からは読めないので繋がない
  const ended = programStart(at) >= end;
  const result: PastResult | null = ended
    ? null
    : end > row.from_at
      ? await deps.official(row.channel, row.from_at, end, signal)
      : { kind: "down" };
  if (signal?.aborted === true || !writable(row)) return;
  const done = (
    official: Row["official"],
    set: Partial<typeof jikkyoSaves.$inferInsert> = {},
  ) =>
    orm()
      .update(jikkyoSaves)
      .set({
        official,
        attempts: 0,
        next_at: kakologAt(row, 0, deps.now()),
        ...set,
      })
      .where(eq(jikkyoSaves.recording_id, id))
      .run();
  if (result === null) {
    console.log(
      `[jikkyo-save] 録画 ${id}: 区間が公式の実況の前の番組 (4:00 より前) にあり読めないため、公式からは保存しません`,
    );
    done("none");
    return;
  }
  const retry = (attempts: number) =>
    orm()
      .update(jikkyoSaves)
      .set({ attempts, next_at: deps.now() + OFFICIAL_RETRY })
      .where(eq(jikkyoSaves.recording_id, id))
      .run();
  switch (result.kind) {
    case "unlinked":
      done("unlinked");
      return;
    case "kicked":
      console.warn(
        `[jikkyo-save] 録画 ${id}: 公式の実況から追い出された・接続が多すぎると言われたため、公式からは保存しません`,
      );
      done("none");
      return;
    case "busy":
    case "down": {
      const attempts = row.attempts + 1;
      const why =
        result.kind === "busy"
          ? "公式の実況の接続が上限まで開いている"
          : "公式の実況に繋げない";
      if (attempts >= OFFICIAL_TRIES) {
        console.warn(
          `[jikkyo-save] 録画 ${id}: ${why}ため、公式からは保存しません (${attempts} 回試しました)`,
        );
        done("none");
        return;
      }
      console.log(
        `[jikkyo-save] 録画 ${id}: ${why}ため、${OFFICIAL_RETRY / 60_000} 分後に再試行します (${attempts} 回目)`,
      );
      retry(attempts);
      return;
    }
    case "read": {
      const attempts = row.attempts + 1;
      // 途中で読めなくなったら、回数が残っていれば読み直す。最後の回は読めたところまでを書く。
      // 全体の上限を過ぎて止めた (`timedOut`) ときは、読み直しても長さは同じなので、読めたところまでを書く
      if (result.failed && attempts < OFFICIAL_TRIES) {
        console.log(
          `[jikkyo-save] 録画 ${id}: 公式から途中までしか読めなかったため、${OFFICIAL_RETRY / 60_000} 分後に再試行します (読めた区間 ${minutes(result.to - result.from)} 分。${attempts} 回目)`,
        );
        retry(attempts);
        return;
      }
      const comments = result.chats.flatMap((chat) => {
        const c = officialComment(chat);
        return c === null ? [] : [c];
      });
      if (result.malformed > 0)
        warnShape(
          "公式の実況の過去のコメントに読み取れないものがあります。ニコニコの応答の形式が変わったかもしれません。読めたコメントだけを保存します",
        );
      // 1 件も読めない・読み取れないメッセージがあれば、読めた区間を書かない (抜けのある区間を、読めたことにしないため)
      const read = comments.length > 0 && result.to > result.from;
      const span = read && result.malformed === 0;
      const state: Row["official"] = !read
        ? "none"
        : span && result.from <= row.from_at && result.to >= end
          ? "complete"
          : "partial";
      console.log(
        `[jikkyo-save] 録画 ${id}: 公式から ${comments.length} 件 (読めた区間 ${minutes(read ? result.to - result.from : 0)} 分 / ${minutes(end - row.from_at)} 分、前をまとめたもの ${result.packed} 個${result.start ? "、番組の始まりまで遡りました" : ""}${result.failed ? "、途中で読めなくなりました" : ""}${result.timedOut ? `、${PAST_DEADLINE / 60_000} 分で読むのを止めました` : ""}${result.malformed > 0 ? `、読み取れないメッセージ ${result.malformed} 件` : ""})`,
      );
      const savedAt = deps.now();
      done(
        state,
        read
          ? {
              ...(span
                ? { official_from: result.from, official_to: result.to }
                : {}),
              data: encodeComments(comments),
              count: comments.length,
              saved_at: savedAt,
            }
          : {},
      );
      return;
    }
  }
}

/** 過去ログの段 */
async function kakologStage(
  row: Row,
  deps: SaveDeps,
  signal?: AbortSignal,
): Promise<void> {
  const attempts = row.attempts + 1;
  const comments: SavedComment[] = [];
  let complete = true;
  let reason = "";
  for (let start = row.from_at; start < row.to_at; start += KAKOLOG_CHUNK) {
    // 止めたら、残りの区間は hub に取りに行かない
    if (signal?.aborted === true) return;
    const stop = Math.min(start + KAKOLOG_CHUNK, row.to_at);
    try {
      const got = await deps.kakolog(row.channel, start, stop, signal);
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
  if (signal?.aborted === true || !writable(row)) return;
  const id = row.recording_id;
  if (!complete && attempts < KAKOLOG_WAITS.length) {
    console.log(
      `[jikkyo-save] 録画 ${id}: 過去ログを取りきれないため、あとで取り直します (${reason}。${attempts} 回目)`,
    );
    orm()
      .update(jikkyoSaves)
      .set({ attempts, next_at: kakologAt(row, attempts, deps.now()) })
      .where(eq(jikkyoSaves.recording_id, id))
      .run();
    return;
  }
  // 公式のコメントを戻せなければ、公式から読めた区間も無いものとする (過去ログの nicolive を捨てない)
  const decoded = row.data === null ? null : decodeComments(row.data);
  const official = (decoded ?? []).filter((c) => c.src === "official");
  const span =
    decoded !== null && row.official_from !== null && row.official_to !== null
      ? ([row.official_from, row.official_to] as const)
      : null;
  const merged = mergeComments(official, span, comments);
  if (!complete)
    console.warn(
      `[jikkyo-save] 録画 ${id}: 過去ログを取りきれないまま保存しました (${reason})`,
    );
  orm()
    .update(jikkyoSaves)
    .set({
      kakolog: complete ? "complete" : "partial",
      attempts,
      next_at: null,
      data: encodeComments(merged),
      count: merged.length,
      saved_at: deps.now(),
      // 戻せなかった公式のコメントは無いものとし、公式から読めた区間も消す (観る側が nicolive を捨てないように)
      ...(row.data !== null && decoded === null
        ? { official: "none" as const, official_from: null, official_to: null }
        : {}),
    })
    .where(eq(jikkyoSaves.recording_id, id))
    .run();
}

/** 1 本の行を 1 段進める */
export async function advanceSave(
  row: Row,
  deps: SaveDeps = server,
  signal?: AbortSignal,
): Promise<void> {
  if (!writable(row)) return;
  try {
    if (row.official === "pending") await officialStage(row, deps, signal);
    else if (row.kakolog === "pending") await kakologStage(row, deps, signal);
    else
      orm()
        .update(jikkyoSaves)
        .set({ next_at: null })
        .where(eq(jikkyoSaves.recording_id, row.recording_id))
        .run();
  } catch (error) {
    // 止めたことで終わった段は、試したことに数えない
    if (signal?.aborted === true) return;
    console.error(`[jikkyo-save] 録画 ${row.recording_id}: ${error}`);
    failStage(row, deps.now());
  }
}

/**
 * 例外で終わった段も、1 回試したことに数える (同じ行ばかり選ばず、試し続けない)。
 * 段ごとの回数 (`OFFICIAL_TRIES`・`KAKOLOG_WAITS`) に届いたら、公式は `none`、過去ログは `partial` にして次へ進む
 */
function failStage(row: Row, at: number): void {
  const attempts = row.attempts + 1;
  const id = eq(jikkyoSaves.recording_id, row.recording_id);
  if (row.official === "pending") {
    orm()
      .update(jikkyoSaves)
      .set(
        attempts >= OFFICIAL_TRIES
          ? { official: "none", attempts: 0, next_at: kakologAt(row, 0, at) }
          : { attempts, next_at: at + OFFICIAL_RETRY },
      )
      .where(id)
      .run();
    return;
  }
  orm()
    .update(jikkyoSaves)
    .set(
      attempts >= KAKOLOG_WAITS.length
        ? { kakolog: "partial", attempts, next_at: null }
        : { attempts, next_at: kakologAt(row, attempts, at) },
    )
    .where(id)
    .run();
}

/** 観る側に渡す保存 1 本 (`/api/jikkyo/kakolog`) */
export interface Saved {
  recording_id: number;
  from: number;
  to: number;
  /** 公式から読めた区間 */
  official: [number, number] | null;
  kakolog: Row["kakolog"];
  comments: SavedComment[];
}

/** その局の保存のうち、`[from, to)` に重なり中身があるもの */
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
        isNotNull(jikkyoSaves.data),
      ),
    )
    .all();
  return rows.flatMap((row) => {
    const comments = decodeComments(row.data!);
    if (comments === null) return [];
    return [
      {
        recording_id: row.recording_id,
        from: row.from_at,
        to: row.to_at,
        official:
          row.official_from !== null && row.official_to !== null
            ? [row.official_from, row.official_to]
            : null,
        kakolog: row.kakolog,
        comments,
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
  const merged = mergeComments(
    // hub は公式のコメントを配らないので、前に保存した `nicolive` も残す
    saved.comments.filter((c) => c.src === "official" || c.src === "nicolive"),
    saved.official,
    kakolog.filter((c) => c.at >= saved.from && c.at < saved.to),
  );
  orm()
    .update(jikkyoSaves)
    .set({
      kakolog: "complete",
      data: encodeComments(merged),
      count: merged.length,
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
        await advanceSave(row, server, abort.signal);
      } catch (error) {
        console.error(`[jikkyo-save] 録画 ${row.recording_id}: ${error}`);
      }
      wait = MIN_GAP;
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

/** `delay` ms 後に次を見る (積んだとき)。起動から `START_DELAY` の間は、その時刻まで待つ */
function kickJikkyoSave(delay = 0): void {
  if (stopped) return;
  const at = Math.max(startsAt, Date.now() + delay);
  if (!busy) schedule(at);
}

/** 止める (`runtime.stop`)。読んでいる公式のコメントも止める。段の途中の結果は書かない */
export function stopJikkyoSave(): void {
  stopped = true;
  abort.abort();
  if (timer !== null) clearTimeout(timer);
  timer = null;
  dueAt = Infinity;
}

import { error, json } from "@sveltejs/kit";

import { commentKey } from "#lib/jikkyo/comments.js";
import { KAKOLOG_LAG, KAKOLOG_MAX_SPAN } from "#lib/jikkyo/kakolog.js";
import { hubFetch } from "#lib/server/jikkyo-hub.js";
import {
  completeSaved,
  covers,
  officialComment,
  readSavedComment,
  type Saved,
  type SavedComment,
  savedFor,
  SEGMENT_SETTLE,
} from "#lib/server/jikkyo-save.js";
import { hasOfficial } from "#lib/server/niconico-anonymous.js";
import { niconicoLive } from "#lib/server/niconico-live.js";
import { programStart } from "#lib/server/niconico-view.js";
import { settings } from "#lib/server/settings.js";

import { CHANNEL } from "../request.server";
import type { RequestHandler } from "./$types";

/** 公式から読めた区間 (どの保存のものでも) に入っているか */
function inOfficial(
  spans: readonly (readonly [number, number])[],
  at: number,
): boolean {
  return spans.some(([start, end]) => at >= start && at < end);
}

/**
 * 保存したものから `[from, to)` のコメント (同じ時刻・同じ本文のものは 1 つ)。
 * 重なる別の保存で公式から読めた区間の `nicolive` は捨てる
 */
function savedComments(
  saved: readonly Saved[],
  spans: readonly (readonly [number, number])[],
  from: number,
  to: number,
): SavedComment[] {
  const out = new Map<string, SavedComment>();
  for (const s of saved)
    for (const c of s.comments)
      if (
        c.at >= from &&
        c.at < to &&
        !(c.src === "nicolive" && inOfficial(spans, c.at)) &&
        !out.has(commentKey(c))
      )
        out.set(commentKey(c), c);
  return [...out.values()].sort((a, b) => a.at - b.at);
}

/** 公式から読むのを待つ上限 (ms)。過ぎたら、読めたところまでを返す */
const OFFICIAL_WAIT = 20_000;

/**
 * まだ公式から保存していない区間 (録画中の追っかけなど) のコメントを、公式から読む。読めるのは今の番組 (4:00 から) の中だけ。
 * 読めなければ空で返し、ほかのコメントは流す。公式の実況がある局で読めなかったときは `failed` (端末に取り直してもらう)
 */
async function officialPast(
  channel: string,
  spans: readonly (readonly [number, number])[],
  from: number,
  to: number,
): Promise<{
  comments: SavedComment[];
  span: [number, number] | null;
  failed: boolean;
}> {
  const none = { comments: [], span: null, failed: false };
  const now = Date.now();
  const start = Math.max(from, programStart(now));
  const end = Math.min(to, now - SEGMENT_SETTLE);
  if (end <= start || spans.some(([a, b]) => a <= start && b >= end))
    return none;
  const past = await niconicoLive
    .readPast(channel, start, end, AbortSignal.timeout(OFFICIAL_WAIT))
    .catch(() => null);
  if (past?.kind !== "read") return { ...none, failed: hasOfficial(channel) };
  const comments = past.chats.flatMap((chat) => {
    const c = officialComment(chat);
    return c === null ? [] : [c];
  });
  const whole = comments.length > 0 && past.malformed === 0;
  return {
    comments,
    span: whole ? [past.from, past.to] : null,
    failed: past.failed && hasOfficial(channel),
  };
}

/** hub の返事の 1 件の時刻 (読めなければ null) */
function atOf(raw: unknown): number | null {
  const at = (raw as { at?: unknown } | null)?.at;
  return typeof at === "number" ? at : null;
}

/**
 * **録画の実況のコメント** (過去ログ。docs/api.md)。`?channel=jk1&from=<unix ms>&to=<unix ms>` (3 日まで)。世帯の設定がオフなら 403。
 *
 * - 先に、録り終えたときに保存したもの (`jikkyo-save.ts`) を引く。保存した区間で覆われ、過去ログも取りきれているなら、hub に繋がずに返す
 * - そうでなければ denpa-hub に渡し、返事 `{"comments":[…],"complete":bool}` に保存した公式のコメントを混ぜて返す
 *   (公式から読めた区間では、`nicolive` を捨てる)。公式から保存していない区間が今の番組 (4:00 から) にあれば、その場で公式から読んで混ぜる。
 *   公式の実況がある局で読めなければ、hub が取りきれていても `complete: false` で返す。
 *   hub に届かなければ、保存したものか公式から読めたものがあればそれを `complete: false` で、無ければ 503
 * - 過去ログを取りきれないまま保存した録画 (区間の終わりから 10 分たったもの) と重なれば、hub にはその保存の区間まで広げて渡し
 *   (3 日まで)、hub が取りきれたと返したらその場で書き直す。返すのは `[from, to)` だけ
 */
export const GET: RequestHandler = async ({ url }) => {
  if (!settings().jikkyo) error(403, "実況はオフです");
  const channel = url.searchParams.get("channel") ?? "";
  const from = Number(url.searchParams.get("from"));
  const to = Number(url.searchParams.get("to"));
  if (
    !CHANNEL.test(channel) ||
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from < 0 ||
    from >= to ||
    to - from > KAKOLOG_MAX_SPAN
  )
    error(400, "区間が違います");
  const saved = savedFor(channel, from, to);
  const spans = saved.flatMap((s) => (s.official === null ? [] : [s.official]));
  if (
    covers(
      saved.filter((s) => s.kakolog === "complete"),
      from,
      to,
    )
  )
    return json({
      comments: savedComments(saved, spans, from, to),
      complete: true,
    });
  // 書き直せる保存 (取りきれないまま保存し、過去ログに入りきったもの) の区間まで広げる。3 日を超えるなら広げない
  const settled = Date.now() - KAKOLOG_LAG;
  const repairable = saved.filter(
    (s) => s.kakolog === "partial" && s.to <= settled,
  );
  let hubFrom = Math.min(from, ...repairable.map((s) => s.from));
  let hubTo = Math.max(to, ...repairable.map((s) => s.to));
  if (hubTo - hubFrom > KAKOLOG_MAX_SPAN) {
    hubFrom = from;
    hubTo = to;
  }
  const reading = officialPast(channel, spans, from, to);
  let body: { comments?: unknown; complete?: unknown } | null = null;
  try {
    const res = await hubFetch(
      `/jikkyo/channels/${channel}/kakolog?from=${hubFrom}&to=${hubTo}`,
      { headers: { Accept: "application/json" } },
    );
    body = res.ok ? await res.json().catch(() => null) : null;
  } catch {
    body = null;
  }
  const past = await reading;
  if (past.span !== null) spans.push(past.span);
  /** 保存したものと、いま公式から読んだもの */
  const own = [...savedComments(saved, spans, from, to), ...past.comments];
  if (body === null || !Array.isArray(body.comments)) {
    if (saved.length === 0 && own.length === 0)
      error(503, "いまは過去ログを読めません");
    return json({ comments: merge([], own), complete: false });
  }
  const hubComments = body.comments as unknown[];
  const complete = body.complete === true;
  if (complete)
    for (const s of repairable)
      if (s.from >= hubFrom && s.to <= hubTo) {
        const kakolog = hubComments.flatMap((raw) => {
          const c = readSavedComment(raw);
          return c === null ? [] : [c];
        });
        try {
          completeSaved(s, kakolog);
        } catch (failure) {
          // 書き直せなくても返事は返す (次に開いたときにまた試す)
          console.warn(
            `[jikkyo-save] 録画 ${s.recording_id} の保存を書き直せませんでした: ${failure}`,
          );
        }
      }
  // 広げて取ったぶんは返さない
  const inRange = hubComments.filter((raw) => {
    const at = atOf(raw);
    return at === null || (at >= from && at < to);
  });
  const whole = complete && !past.failed;
  if (saved.length === 0 && own.length === 0)
    return json({ comments: inRange, complete: whole });
  // 公式から読めた区間の `nicolive` を捨てる
  const kept = inRange.filter((raw) => {
    const c = readSavedComment(raw);
    return !(c?.src === "nicolive" && inOfficial(spans, c.at));
  });
  return json({ comments: merge(kept, own), complete: whole });
};

/** hub の返事に、足りないもの (同じ時刻・同じ本文が無いもの) を足して時刻の順に並べる */
function merge(hub: readonly unknown[], own: readonly SavedComment[]) {
  const comments: unknown[] = [...hub];
  const keys = new Set<string>();
  for (const raw of hub) {
    const c = readSavedComment(raw);
    if (c !== null) keys.add(commentKey(c));
  }
  for (const c of own) {
    if (keys.has(commentKey(c))) continue;
    keys.add(commentKey(c));
    comments.push(c);
  }
  return comments.sort((a, b) => (atOf(a) ?? 0) - (atOf(b) ?? 0));
}

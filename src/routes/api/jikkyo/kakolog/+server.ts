import { error, json } from "@sveltejs/kit";

import { commentKey } from "#lib/jikkyo/comments.js";
import { KAKOLOG_LAG } from "#lib/jikkyo/kakolog.js";
import { hubFetch } from "#lib/server/jikkyo-hub.js";
import {
  completeSaved,
  covers,
  readSavedComment,
  type Saved,
  type SavedComment,
  savedFor,
} from "#lib/server/jikkyo-save.js";
import { settings } from "#lib/server/settings.js";

import { CHANNEL } from "../request.server";
import type { RequestHandler } from "./$types";

/** 1 回に取ってよい長さ (過去ログ API の決まり) */
const MAX_SPAN = 3 * 24 * 60 * 60_000;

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
 *   (公式から読めた区間では、hub の `nicolive` を捨てる)。hub に届かなければ、保存したものがあればそれを `complete: false` で、無ければ 503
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
    to - from > MAX_SPAN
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
  if (hubTo - hubFrom > MAX_SPAN) {
    hubFrom = from;
    hubTo = to;
  }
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
  if (body === null || !Array.isArray(body.comments)) {
    if (saved.length === 0) error(503, "いまは過去ログを読めません");
    return json({
      comments: savedComments(saved, spans, from, to),
      complete: false,
    });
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
  if (saved.length === 0) return json({ comments: inRange, complete });
  // 公式から読めた区間の `nicolive` を捨て、保存したもので足りないものを足す
  const comments: unknown[] = [];
  const keys = new Set<string>();
  for (const raw of inRange) {
    const c = readSavedComment(raw);
    if (c !== null && c.src === "nicolive" && inOfficial(spans, c.at)) continue;
    if (c !== null) keys.add(commentKey(c));
    comments.push(raw);
  }
  for (const c of savedComments(saved, spans, from, to))
    if (!keys.has(commentKey(c))) comments.push(c);
  comments.sort((a, b) => (atOf(a) ?? 0) - (atOf(b) ?? 0));
  return json({ comments, complete });
};

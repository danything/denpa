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

/** 保存したものから `[from, to)` のコメント (同じ時刻・同じ本文のものは 1 つ) */
function savedComments(
  saved: readonly Saved[],
  from: number,
  to: number,
): SavedComment[] {
  const out = new Map<string, SavedComment>();
  for (const s of saved)
    for (const c of s.comments)
      if (c.at >= from && c.at < to && !out.has(commentKey(c)))
        out.set(commentKey(c), c);
  return [...out.values()].sort((a, b) => a.at - b.at);
}

/**
 * **録画の実況のコメント** (過去ログ。docs/api.md)。`?channel=jk1&from=<unix ms>&to=<unix ms>` (3 日まで)。世帯の設定がオフなら 403。
 *
 * - 先に、録り終えたときに保存したもの (`jikkyo-save.ts`) を引く。保存した区間で覆われ、過去ログも取りきれているなら、hub に繋がずに返す
 * - そうでなければ denpa-hub に渡し、返事 `{"comments":[…],"complete":bool}` に保存した公式のコメントを混ぜて返す
 *   (公式から読めた区間では、hub の `nicolive` を捨てる)。hub に届かなければ、保存したものがあればそれを `complete: false` で、無ければ 503
 * - 過去ログを取りきれないまま保存した録画は、hub が取りきれたと返したら (書かれて 10 分たった区間だけ) その場で書き直す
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
  if (
    covers(
      saved.filter((s) => s.kakolog === "complete"),
      from,
      to,
    )
  )
    return json({ comments: savedComments(saved, from, to), complete: true });
  let body: { comments?: unknown; complete?: unknown } | null = null;
  try {
    const res = await hubFetch(
      `/jikkyo/channels/${channel}/kakolog?from=${from}&to=${to}`,
      { headers: { Accept: "application/json" } },
    );
    body = res.ok ? await res.json().catch(() => null) : null;
  } catch {
    body = null;
  }
  if (body === null || !Array.isArray(body.comments)) {
    if (saved.length === 0) error(503, "いまは過去ログを読めません");
    return json({ comments: savedComments(saved, from, to), complete: false });
  }
  if (saved.length === 0) return json(body);
  const hubComments = body.comments as unknown[];
  const complete = body.complete === true;
  // 公式から読めた区間の `nicolive` を捨て、保存したもので足りないものを足す
  const spans = saved.flatMap((s) => (s.official === null ? [] : [s.official]));
  const comments: unknown[] = [];
  const keys = new Set<string>();
  for (const raw of hubComments) {
    const c = readSavedComment(raw);
    if (
      c !== null &&
      c.src === "nicolive" &&
      spans.some(([start, end]) => c.at >= start && c.at < end)
    )
      continue;
    if (c !== null) keys.add(commentKey(c));
    comments.push(raw);
  }
  for (const c of savedComments(saved, from, to))
    if (!keys.has(commentKey(c))) comments.push(c);
  comments.sort(
    (a, b) =>
      ((a as { at?: number }).at ?? 0) - ((b as { at?: number }).at ?? 0),
  );
  if (complete) {
    const settled = Date.now() - KAKOLOG_LAG;
    const kakolog = hubComments.flatMap((raw) => {
      const c = readSavedComment(raw);
      return c === null ? [] : [c];
    });
    for (const s of saved)
      if (
        s.kakolog === "partial" &&
        s.from >= from &&
        s.to <= to &&
        s.to <= settled
      ) {
        try {
          completeSaved(s, kakolog);
        } catch (failure) {
          // 書き直せなくても返事は返す (次に開いたときにまた試す)
          console.warn(
            `[jikkyo-save] 録画 ${s.recording_id} の保存を書き直せませんでした: ${failure}`,
          );
        }
      }
  }
  return json({ comments, complete });
};

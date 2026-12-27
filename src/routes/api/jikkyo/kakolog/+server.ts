import { error, json } from "@sveltejs/kit";

import { commentKey } from "#lib/jikkyo/comments.js";
import { KAKOLOG_LAG, KAKOLOG_MAX_SPAN } from "#lib/jikkyo/kakolog.js";
import { programStart } from "#lib/jikkyo/program.js";
import { hubFetch } from "#lib/server/jikkyo-hub.js";
import {
  completeSaved,
  covers,
  fromOfficial,
  readSavedComment,
  type SavedComment,
  savedFor,
  uniqueComments,
} from "#lib/server/jikkyo-save.js";
import { hasOfficial } from "#lib/server/niconico-anonymous.js";
import { warnShape } from "#lib/server/niconico.js";
import { niconicoLive } from "#lib/server/niconico-live.js";
import { settings } from "#lib/server/settings.js";

import { CHANNEL } from "../request.server";
import type { RequestHandler } from "./$types";

/** 公式から読むのは、この時間より前に閉じたセグメントまで (ms)。セグメントは 16 秒ほどの区間 */
const SEGMENT_SETTLE = 20_000;
/** 公式から読むのを待つ上限 (ms)。過ぎたら、読めたところまでを返す */
const OFFICIAL_WAIT = 20_000;

/**
 * 公式のコメントを、その場で公式から読む (保存はしない)。読めるのは今の番組 (4:00 から) の中だけ。
 * 読めなければ空で返し、ほかのコメントは流す。公式の実況がある局で読めなかったときは `failed` (端末に取り直してもらう)
 */
async function officialPast(
  channel: string,
  from: number,
  to: number,
): Promise<{ comments: SavedComment[]; failed: boolean }> {
  const now = Date.now();
  const start = Math.max(from, programStart(now));
  const end = Math.min(to, now - SEGMENT_SETTLE);
  if (end <= start) return { comments: [], failed: false };
  const limit = AbortSignal.timeout(OFFICIAL_WAIT);
  const past = await niconicoLive
    .readPast(channel, start, end, limit)
    .catch(() => null);
  if (past?.kind !== "read")
    return { comments: [], failed: hasOfficial(channel) };
  if (past.malformed > 0)
    warnShape(`読み取れない公式のコメントが ${past.malformed} 件ありました`);
  return {
    comments: past.chats.flatMap((chat) => {
      const c = readSavedComment({ ...chat, src: "official" });
      return c === null ? [] : [c];
    }),
    // 上限で止めたなら、取り直しても長さは同じなので、読めたところまでにする
    failed: past.failed && !limit.aborted && hasOfficial(channel),
  };
}

/**
 * 公式にも書いたものの写しで、今の番組 (4:00 から) の中のものか。そこは公式から読む (読めなければ端末が取り直す) ので、写しは返さない。
 * 前の番組のものは公式から読めないので、写しを返す
 */
function copied(raw: unknown): boolean {
  const at = atOf(raw);
  return (
    (raw as { official?: unknown } | null)?.official === true &&
    at !== null &&
    at >= programStart(Date.now())
  );
}

/** hub の返事の 1 件の時刻 (読めなければ null) */
function atOf(raw: unknown): number | null {
  const at = (raw as { at?: unknown } | null)?.at;
  return typeof at === "number" ? at : null;
}

/**
 * **録画の実況のコメント** (過去ログ。docs/api.md)。`?channel=jk1&from=<unix ms>&to=<unix ms>` (3 日まで)。世帯の設定がオフなら 403。
 *
 * - 公式のコメントは保存していないので、区間が今の番組 (4:00 から) に掛かれば、その場で公式から読んで混ぜる。
 *   公式の実況がある局で読めなければ、ほかが取りきれていても `complete: false` で返す
 * - 公式のほかは、先に録り終えたときに保存したもの (`jikkyo-save.ts`) を引く。保存した区間で覆われ、過去ログも取りきれているなら hub に繋がない。
 *   そうでなければ denpa-hub に渡し、返事 `{"comments":[…],"complete":bool}` に合わせて返す。
 *   hub に届かなければ、保存したものか公式から読めたものがあればそれを `complete: false` で、無ければ 503
 * - 保存に同じ回を流した別の局のコメントがあれば、それも混ぜる (`station` に局名。時刻はこの局の放送時刻に直してある)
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
  const kept = uniqueComments(
    saved.flatMap((s) =>
      [...s.comments.filter((c) => !copied(c)), ...s.others].filter(
        (c) => c.at >= from && c.at < to,
      ),
    ),
  );
  const reading = officialPast(channel, from, to);
  if (
    covers(
      saved.filter((s) => s.kakolog === "complete"),
      from,
      to,
    )
  ) {
    const past = await reading;
    return json({
      comments: merge(kept, past.comments),
      complete: !past.failed,
    });
  }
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
  /** 保存したものと、いま公式から読んだもの */
  const own = [...kept, ...past.comments];
  if (body === null || !Array.isArray(body.comments)) {
    if (own.length === 0) error(503, "いまは過去ログを読めません");
    return json({ comments: merge([], own), complete: false });
  }
  const hubComments = (body.comments as unknown[]).filter(
    (raw) => !fromOfficial(raw),
  );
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
    return (at === null || (at >= from && at < to)) && !copied(raw);
  });
  return json({
    comments: own.length === 0 ? inRange : merge(inRange, own),
    complete: complete && !past.failed,
  });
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

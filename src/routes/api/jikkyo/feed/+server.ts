import { json } from "@sveltejs/kit";

import { jikkyoLive } from "#lib/server/jikkyo-live.js";
import { niconicoLive } from "#lib/server/niconico-live.js";

import { readBody } from "../request.server";
import type { RequestHandler } from "./$types";

function cursor(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

/**
 * **ライブの実況のコメント** (denpa-hub から局ごとに 1 本で受けたもの。docs/api.md)。
 * 本文は `{"channel":"jk1","after":<前に受けた番号>,"epoch":"<前に受けた印>"}`。初めて (`after` が無い・`epoch` が違う) ならすぐ直近 15 分を返し、
 * そうでなければ続きが来るか 20 秒たつまで返事を待つ (`server/jikkyo-live.ts`)。
 *
 * ライブと追っかけは `"official":{"after":…,"epoch":"…"}` も載せる。公式のコメント (`server/niconico-live.ts` の `feed`) も
 * 同じ返事の `official` に入れる (端末から denpa のサーバへのロングポーリングを 1 本にするため)。どちらかに続きが来たら、両方の今を返す。
 * 世帯の設定がオフなら 403
 */
export const POST: RequestHandler = async (event) => {
  const body = await readBody(event);
  const official = body["official"];
  const after = cursor(body["after"]);
  const epoch = typeof body["epoch"] === "string" ? body["epoch"] : null;
  const stop = new AbortController();
  const signal = AbortSignal.any([event.request.signal, stop.signal]);
  const hub = jikkyoLive.feed(body.channel, after, epoch, signal);
  if (official === null || typeof official !== "object") return json(await hub);
  const o = official as Record<string, unknown>;
  const niconico = niconicoLive.feed(
    body.channel,
    cursor(o["after"]),
    typeof o["epoch"] === "string" ? o["epoch"] : null,
    signal,
  );
  // 先に返したほうに合わせて、もう一方も待つのをやめる (止めると、その時の中身ですぐ返る)。片方が失敗しても止める。
  // 初めての呼び出しは hub を待つ。hub に繋がるのを待つ間に止めると、「hub に繋がっていない」を端末が受け、次の返事まで書けない
  const first = after === null || epoch !== jikkyoLive.epoch;
  // hub を待つ間に公式が失敗しても、処理されない例外にしない (失敗は下の `Promise.all` で受ける)
  niconico.catch(() => {});
  try {
    await (first ? hub : Promise.race([hub, niconico]));
  } finally {
    stop.abort();
  }
  const [h, n] = await Promise.all([hub, niconico]);
  return json({ ...h, official: n });
};

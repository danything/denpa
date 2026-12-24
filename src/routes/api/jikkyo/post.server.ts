import type { RequestEvent } from "@sveltejs/kit";

import type { PostStyle } from "#lib/jikkyo/command.js";
import {
  AUTHOR_COOKIE,
  authorId,
  hubFetch,
  newAuthorKey,
} from "#lib/server/jikkyo-hub.js";

/** 書いた人の鍵の Cookie の長さ (秒。ブラウザの上限の 400 日) */
const AUTHOR_COOKIE_AGE = 400 * 24 * 60 * 60;

/** 書いた人の鍵。ログインの subject (OIDC・アクセストークン)、無ければ端末の Cookie (無ければ作って置く) */
function authorKey(event: RequestEvent): string {
  const subject = event.locals.user?.subject;
  if (subject !== undefined) return subject;
  const kept = event.cookies.get(AUTHOR_COOKIE);
  if (kept !== undefined && kept !== "") return kept;
  const key = newAuthorKey();
  event.cookies.set(AUTHOR_COOKIE, key, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: event.url.protocol === "https:",
    maxAge: AUTHOR_COOKIE_AGE,
  });
  return key;
}

/**
 * denpa-hub に書く。`official` は公式のニコニコ実況に書き終えたもので、hub は録画の過去ログのために保存するだけにする
 * (ライブにも NX-Jikkyo にも流さない)。Cookie を置くことがあるので、返事を返す前に呼ぶ。失敗はどれも Promise の失敗で返す
 */
export async function postHub(
  event: RequestEvent,
  channel: string,
  text: string,
  style: PostStyle,
  official = false,
): Promise<Response> {
  const key = authorKey(event);
  // 書いた人の ID はトークンから作るので、hub がトークンを取り直させたら作り直す
  return hubFetch(`/jikkyo/channels/${channel}/comments`, (token) => ({
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      author: authorId(token, key),
      text,
      color: style.color,
      position: style.position,
      size: style.size,
      ...(official ? { official: true } : {}),
    }),
  }));
}

import { redirect } from "@sveltejs/kit";

import { config } from "#lib/server/config.js";
import {
  complete,
  enabled,
  readPending,
  redirectUri,
} from "#lib/server/oidc.js";
import { publicBase, relative } from "#lib/server/paths.js";
import { COOKIE, create, PENDING_COOKIE } from "#lib/server/session.js";

import type { RequestHandler } from "./$types";

function failed(message: string): Response {
  // ここは人が見る画面。何が起きたか読めないと、設定のどこが悪いのか追えない
  return new Response(`ログインできませんでした: ${message}`, {
    status: 403,
    // 本文に URL で受け取った文 (`error_description`) が入るので、HTML として読ませない (`auth.denied` と同じ)
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff",
    },
  });
}

/**
 * IdP から戻ってくるところ。
 *
 * **`state` が合うことが「自分が始めたログイン」の証拠**になる。比べる元の state は
 * Cookie にしか無いので、他所のサイトから貼られたリンクでは通らない。
 */
export const GET: RequestHandler = async ({ url, cookies, request }) => {
  if (!enabled())
    return new Response("OIDC が設定されていません", { status: 404 });

  const pending = readPending(cookies.get(PENDING_COOKIE));
  // 使い捨て。成否によらずここで捨てる
  cookies.delete(PENDING_COOKIE, { path: "/" });

  const error = url.searchParams.get("error");
  if (error !== null) {
    return failed(
      `${error} ${url.searchParams.get("error_description") ?? ""}`.trim(),
    );
  }
  if (pending === null)
    return failed(
      "ログインの途中経過が見つかりません。もう一度ログインしてください",
    );

  const state = url.searchParams.get("state");
  if (state !== pending.state) return failed("state が合いません");

  const code = url.searchParams.get("code");
  if (code === null) return failed("code がありません");

  let who: { subject: string; name: string };
  try {
    who = await complete(
      code,
      redirectUri(publicBase(url, request.headers)),
      pending,
    );
  } catch (cause) {
    console.warn(`[auth] ログインを断りました: ${cause}`);
    return failed(String(cause instanceof Error ? cause.message : cause));
  }

  const session = create(who.subject, who.name);
  console.log(`[auth] ログイン: ${who.name || who.subject}`);
  cookies.set(COOKIE, session.id, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: url.protocol === "https:",
    maxAge: Math.floor(config.oidcSessionTtl / 1000),
  });
  redirect(303, relative(url, pending.to));
};

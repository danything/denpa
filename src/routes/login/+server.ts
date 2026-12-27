import { redirect } from "@sveltejs/kit";

import {
  enabled,
  loginFailed,
  redirectUri,
  safeReturn,
  start,
} from "#lib/server/oidc.js";
import { publicBase } from "#lib/server/paths.js";
import { PENDING_COOKIE, PENDING_TTL } from "#lib/server/session.js";

import type { RequestHandler } from "./$types";

/**
 * ログインを始める。IdP (Entra ID など) へ送るだけで、こちらでは何も決めない。
 *
 * 途中で使うもの (state / nonce / PKCE の code_verifier / 戻る先) は Cookie に預ける。
 * DB にも置けるが、Cookie なら**捨て忘れが残らない**。期限を切っておけば、
 * 途中でやめたぶんはブラウザが消す。
 */
export const GET: RequestHandler = async ({ url, cookies, request }) => {
  // 設定していないのにここへ来た。入口が無いことを隠さない
  if (!enabled())
    return new Response("OIDC が設定されていません", { status: 404 });

  let started: Awaited<ReturnType<typeof start>>;
  try {
    started = await start(
      redirectUri(publicBase(url, request.headers)),
      safeReturn(url.searchParams.get("to")),
    );
  } catch (cause) {
    // IdP に繋がらない・`OIDC_ISSUER` が違う。理由には内部のアドレスが入ることがあり、ここはログイン前の相手も開けるので、ログにだけ出す
    console.warn(`[auth] ログインを始められません: ${cause}`);
    return loginFailed(
      "ログイン先 (IdP) と通信できません。理由は denpa のログに出ています",
      502,
    );
  }
  const { url: authorize, pending } = started;
  cookies.set(PENDING_COOKIE, JSON.stringify(pending), {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: url.protocol === "https:",
    maxAge: PENDING_TTL,
  });
  // 行き先は IdP (よその origin)。SvelteKit 3 からは外へ送ると明示しないと止められる。
  // 宛先は利用者の入力ではなく、IdP の discovery から組み立てたもの
  redirect(302, authorize, { external: true });
};

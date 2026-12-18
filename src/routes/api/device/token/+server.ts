import { json } from "@sveltejs/kit";

import { poll } from "#lib/server/device-auth.js";

import type { RequestHandler } from "./$types";

/**
 * **許可されたかを問い合わせる** (device-auth.ts)。許されていればアクセストークンを 1 度だけ返す。
 * 応答の形式は RFC 8628 に揃えてある (`authorization_pending` なら `interval` 秒おいてまた聞く)
 */
export const POST: RequestHandler = async ({ request }) => {
  let deviceCode: unknown;
  try {
    ({ deviceCode } = await request.json());
  } catch {
    return json({ error: "invalid_grant" }, { status: 400 });
  }
  if (typeof deviceCode !== "string" || deviceCode === "") {
    return json({ error: "invalid_grant" }, { status: 400 });
  }
  const result = poll(deviceCode);
  if ("error" in result) return json(result, { status: 400 });
  return json({ token: result.token, tokenType: "Bearer" });
};

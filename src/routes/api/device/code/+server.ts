import { error, json } from "@sveltejs/kit";

import { clientAddress } from "#lib/server/auth.js";
import {
  CODE_TTL_MS,
  issueCode,
  POLL_INTERVAL_MS,
} from "#lib/server/device-auth.js";

import type { RequestHandler } from "./$types";

/**
 * **ペアリングコードを出す** (device-auth.ts。テレビはまだ何も持っていないので、資格は要らない)。
 * URL は denpa のルートからの相対。テレビは `verificationUriComplete` を QR にして出す
 */
export const POST: RequestHandler = async (event) => {
  const { request } = event;
  let name: unknown;
  try {
    ({ name } = await request.json());
  } catch {
    error(400, "リクエストの本文を読めませんでした");
  }
  // 接続元ごとに数える (1 台が呼び続けても、ほかの人のコードは押し出されない)
  const issued = issueCode(
    typeof name === "string" ? name : "",
    clientAddress(event),
  );
  if (issued === null) {
    return json({ error: "too_many_pending" }, { status: 429 });
  }
  return json({
    deviceCode: issued.deviceCode,
    userCode: issued.userCode,
    verificationUri: "device",
    verificationUriComplete: `device?code=${issued.userCode}`,
    expiresIn: CODE_TTL_MS / 1000,
    interval: POLL_INTERVAL_MS / 1000,
  });
};

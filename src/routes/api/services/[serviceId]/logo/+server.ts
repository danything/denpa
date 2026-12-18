import { error } from "@sveltejs/kit";

import { parseId } from "#lib/id.js";
import { readLogo } from "#lib/server/logo.js";

import type { RequestHandler } from "./$types";

/**
 * 局ロゴ。denpa が放送波から取得したものを配る (src/lib/server/logo.ts)。
 * 滅多に変わらないので長めにキャッシュさせる。
 */
export const GET: RequestHandler = ({ params, setHeaders }) => {
  const serviceId = parseId(params.serviceId);
  if (serviceId === null) error(400, "局 ID が不正です");

  const logo = readLogo(serviceId);
  if (logo === null) error(404, "ロゴがありません");

  setHeaders({
    "Content-Type": "image/png",
    "Cache-Control": "private, max-age=86400",
  });
  return new Response(logo as BodyInit);
};

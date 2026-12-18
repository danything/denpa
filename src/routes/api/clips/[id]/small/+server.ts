import { clipImage, clipOr404 } from "#lib/server/clips.js";

import type { RequestHandler } from "./$types";

/** 切り抜きの一覧用の画像 (AVIF。幅 480)。`?v=` は `/image` と同じ */
export const GET: RequestHandler = async ({ params, url }) => {
  return await clipImage(clipOr404(params.id), true, url.searchParams.get("v"));
};

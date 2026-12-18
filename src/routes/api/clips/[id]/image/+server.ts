import { clipImage, clipOr404 } from "#lib/server/clips.js";

import type { RequestHandler } from "./$types";

/** 切り抜きの画像 (AVIF)。`?v=` は重ねのバージョン (`clipVersion`。合っていれば端末に持たせる) */
export const GET: RequestHandler = async ({ params, url }) => {
  return await clipImage(
    clipOr404(params.id),
    false,
    url.searchParams.get("v"),
  );
};

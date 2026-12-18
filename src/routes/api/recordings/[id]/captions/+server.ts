import { parseCaptionLanguage } from "@danything/arib/caption-text";
import { error } from "@sveltejs/kit";

import { parseId } from "#lib/id.js";
import { recordingCaptions } from "#lib/server/live.js";

import type { RequestHandler } from "./$types";

/**
 * **録画の字幕をアプリへ流す** (docs/api.md)。元の TS (`chase?codec=raw` と `file?source=ts`) を
 * 観ているアプリが、字幕を放送の PTS のまま受け取って映像に重ねる。`?from=<秒>` は映像を
 * リクエストした位置と同じもの (シークしたらリクエストし直す)。`?language=<1〜8>` で字幕の第何言語かを選ぶ
 * (省けば第 1 言語)。読み方は `live.ts` の `recordingCaptions`
 */
export const GET: RequestHandler = ({ params, url }) => {
  const id = parseId(params.id);
  if (id === null) error(400, "録画 ID が不正です");
  const from = Number(url.searchParams.get("from") ?? 0);
  const language = parseCaptionLanguage(url.searchParams.get("language"));
  const stream = recordingCaptions(
    id,
    Number.isFinite(from) ? Math.max(0, from) : 0,
    language,
  );
  if (stream === null) error(404, "録画がないか、元の TS がありません");
  return new Response(stream, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "no-store",
    },
  });
};

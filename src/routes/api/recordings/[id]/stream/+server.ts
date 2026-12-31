import { streamResponse } from "#lib/server/playback.js";
import { recordingOr404 } from "#lib/server/recording.js";
import { windowed, windowRead } from "#lib/server/stream-window.js";
import { error } from "@sveltejs/kit";

import type { RequestHandler } from "./$types";

/**
 * **録画をその場で流す** (`server/playback.ts`)。
 *
 * - `?codec=h264` / `hevc` / `av1` … fMP4。エンコード済みと同じコーデックなら詰め替えるだけ、違えば変換
 *   (その場の変換の枠を使う。埋まっていれば 503)。`hevc` は段を下げないなら詰め替えだけ
 * - `?codec=mpeg2` … 元の TS を飛び先からそのまま。物差しの 0 にあたる PTS を `X-Denpa-Origin`、流し始めたバイト位置を
 *   `X-Denpa-Offset` で返す (`X-Denpa-Codec` は `raw`)。`?offset=<バイト>` ならそのバイトからちょうど続きを流す (切れたあとの続き)。
 *   `Range` も効く (流す本文の先頭から数える)
 * - `?codec=audio` … 音声だけの fMP4 (AAC 96k。回線が段 3 でも足りないとき)
 *
 * `?from=<秒>` は物差し (`playback` の `axis`) の上の位置 (シークはリクエストし直す)。
 * `?audio=<id>` は `playback` の `audios` の `id` (MPEG-2 では効かない。全部の音声を流す)。
 * `?rung=1〜3` は回線に合わせて下げた段で、コーデックは `?playable=` からサーバが選ぶ (応答ヘッダ `X-Denpa-Codec`)。
 * 送り出しの具合は応答ヘッダ `X-Denpa-Pace` の id で `GET /api/playback/pace?id=` から読む。
 * `?window=` を付けると、画面が処理したと知らせてきた (下の POST) ぶんより一定量だけ先までで送るのを止める (`#lib/stream-window.ts`)
 */
export const GET: RequestHandler = async ({ params, request, url }) => {
  return windowed(
    await streamResponse(
      recordingOr404(params.id),
      url.searchParams,
      request.headers.get("range"),
    ),
    url.searchParams.get("window"),
  );
};

/** `?window=` の応答を、`?read=` バイトまで処理した。`&waiting=1` は、その先を読みに行ったのに届いていない。閉じた応答・無い値は 404 */
export const POST: RequestHandler = ({ url }) => {
  const read = Number(url.searchParams.get("read") ?? "");
  if (!Number.isSafeInteger(read) || read < 0)
    error(400, "read は 0 以上の整数です");
  const waiting = url.searchParams.get("waiting") === "1";
  if (!windowRead(url.searchParams.get("window") ?? "", read, waiting))
    error(404, "この window で流しているものはありません");
  return new Response(null, { status: 204 });
};

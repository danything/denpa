import { stat } from "node:fs/promises";

import { config } from "#lib/server/config.js";
import { readEncodedFiles } from "#lib/server/library.js";
import { PROBE_TIMEOUT, tsChapters } from "#lib/server/playback.js";
import { recordingProbeInput } from "#lib/server/recording-io.js";
import { recordingOr404 } from "#lib/server/recording.js";
import { etagMatches, fileEtag } from "#lib/server/serve.js";
import { run } from "#lib/server/stream.js";
import { parseChapters } from "#lib/ts/watch.js";

import type { RequestHandler } from "./$types";

/**
 * エンコードしたものに入っているチャプターを返す。**CM 飛ばしの行き先。**
 *
 * 観る画面のほか、テレビのアプリも使う外向けの API (形式は docs/api.md で約束している)。
 * 時刻は `playback` の物差し (`PlayAxis`) の秒。録画の時間そのもので、どの形式で流しても、
 * `/stream` をシークでリクエストし直しても、そのまま使える
 *
 * ## DB ではなくファイルから読む
 *
 * `recordings.cm_ranges` にも検出した位置は残っているが、**エンコードの完了と
 * 食い違うことがある。**
 *
 * - v2.37 までに CM を**切って**エンコードしたものは、切ったぶんだけ後ろが前に詰まっている
 * - 引き継いだ録画 (EPGStation) は denpa が検出していないので `cm_ranges` が空。
 *   それでもチャプターは入っている
 *
 * **入っているものを読めば、どれも同じ扱いで済む。**
 *
 * ## まだエンコードできていない録画は検出した区間から
 *
 * 元の TS にチャプターは入らない (入れ物が持てない)。観る画面は TS の先頭を 0 とした時刻で
 * 流す (`server/playback.ts`) ので、元の TS の先頭から数えた `cm_ranges` がそのまま使える (`tsChapters`)
 *
 * ## 待たせない
 *
 * `-show_chapters` は見出しだけを読むので、中身は読まない。実機の 30 分ものでも
 * 一瞬で返る。**開くたびに呼ぶ**ので、録画ごとに控えを持つほどではない
 * (ファイルが再エンコードされたら中身も変わる)。
 *
 * ## 持たせてよいが、毎回確かめさせる
 *
 * **CM 検出のやり直しは、同じパスのファイルのチャプターを書き直す** (`encoder.runCmJob`)。
 * パスで長く持たせると、やり直したあとも古いチャプターが返る。
 * `no-cache` + ETag (ファイルの大きさと更新時刻) にして、変わっていなければ ffprobe も走らせずに 304 で返す
 */

export const GET: RequestHandler = async ({ params, request }) => {
  const recording = recordingOr404(params.id);
  const path = (await readEncodedFiles(recording))[0]?.path ?? null;
  // エンコードが終われば中身が変わるので控えさせない
  if (path === null) {
    return Response.json(
      { chapters: await tsChapters(recording) },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  const found = await stat(path).catch(() => null);
  const tag = found === null ? null : fileEtag(found);
  const headers: Record<string, string> = {
    "Cache-Control": "private, no-cache",
  };
  if (tag !== null) {
    headers["ETag"] = tag;
    if (etagMatches(request, tag))
      return new Response(null, { status: 304, headers });
  }

  /*
   * **読めなくても空を返す。** ffprobe が無い・ファイルが壊れている・
   * そもそもチャプターが無い、のどれでも画面のすることは同じ (送りを出さない)。
   * ここで失敗すると、**観られるはずの録画が観られなくなる**
   */
  const probed = await run(
    [
      config.ffprobe,
      "-v",
      "error",
      "-show_chapters",
      "-print_format",
      "json",
      ...recordingProbeInput(path),
    ],
    { timeoutMs: PROBE_TIMEOUT, stdout: true },
  );
  const out = new TextDecoder().decode(probed.stdout);
  // 失敗 (時間切れを含む) は控えさせない。ETag を付けると、ファイルが変わるまで空のチャプターが 304 で返り続ける
  if (probed.code !== 0) {
    delete headers["ETag"];
    headers["Cache-Control"] = "no-store";
  }

  return Response.json({ chapters: parseChapters(out) }, { headers });
};

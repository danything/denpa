import { error } from "@sveltejs/kit";

import { playbackPlan } from "#lib/server/playback.js";
import { recordedData } from "#lib/server/recorded-bml.js";
import { recordingOr404 } from "#lib/server/recording.js";
import { parseFormats, viewingOptions } from "#lib/server/viewing.js";
import { autoPick } from "#lib/ts/playback.js";

import type { RequestHandler } from "./$types";

/**
 * **この録画を何で観られるか** (取り決めは `ts/playback.ts`、決め方は `server/playback.ts`)。
 * 尺・時刻の物差し・音声・出せるもの。どれを使うかは観る画面が決める。
 * `?playable=` (端末が再生できる形式) を付ければ、サーバが「自動」で選んだものを `auto` に入れる (`autoPick`。テレビのアプリ向け)。
 * 変換するストリームは、ライブと同じくその場でエンコードできる並び (GPU が先。`viewing.viewingOptions`) の順に選ぶ。
 * 選べなければ (並びが空・決まっていない値だけのときも) `auto` は null。
 * データ放送を取り出してあれば `data` に入口の自動起動の指定を入れる (`recordedData`。無ければ null)。
 * エンコード済みも元の TS も無ければ 404
 */
export const GET: RequestHandler = async ({ params, url }) => {
  const recording = recordingOr404(params.id);
  const plan = await playbackPlan(recording);
  if (plan === null) error(404, "再生できるファイルがありません");
  const data = await recordedData(recording);
  const playable = url.searchParams.get("playable");
  const formats = playable === null ? undefined : parseFormats(playable);
  const viewing = viewingOptions(url);
  const body =
    formats === undefined
      ? { ...plan.info, data }
      : {
          ...plan.info,
          data,
          auto:
            formats === null
              ? null
              : autoPick(plan.info, formats, viewing.indoor, {
                  live: viewing.liveCodecs,
                  uhd: viewing.uhdCodecs,
                }),
        };
  return Response.json(body, { headers: { "Cache-Control": "no-store" } });
};

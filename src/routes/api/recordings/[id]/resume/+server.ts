import { error } from "@sveltejs/kit";
import { eq } from "drizzle-orm";

import { now, orm } from "#lib/server/db.js";
import { emit } from "#lib/server/events.js";
import { rulerOf } from "#lib/server/playback.js";
import { timeshiftPlayed } from "#lib/server/ranking-watch.js";
import { recordingOr404 } from "#lib/server/recording.js";
import { recordings } from "#lib/server/schema.js";
import { parseFileSource } from "#lib/source.js";
import {
  RESUME_EDGE,
  resumePoint,
  toTsTime,
  watchedToEnd,
} from "#lib/ts/watch.js";

import type { RequestHandler } from "./$types";

/**
 * どこまで観たかを覚える。**続きから観るためだけの目印。**
 *
 * 端末ではなく DB に置きます。居間のタブレットで観たものを机の PC で
 * 続けられるのが狙いで、`localStorage` に持たせるとそれができない。
 *
 * ## 観終えたら消す
 *
 * 末尾まで来たものに目印を残すと、**次に開いたときエンドロールから始まる**。
 * 端に来たぶんは消して、先頭から出し直す (境目は `ts/watch.ts`)。
 * 代わりに**観終えた時刻を書く** (`watched_at`)。一覧の「未視聴」の印はこれで外れる
 *
 * ## 元の TS の物差しで覚える
 *
 * 送られてくる位置は、観ているファイル (`source`。無ければ観る画面と同じ決め方) の物差し。覚えるのは
 * 元の TS の物差しに直したもの (`ts/watch.ts` の `Ruler`)。先頭を捨てて (v2.37 までは CM も切って) エンコードしたものと
 * 元の TS (追っかけ) で同じ続きを指せるように。答えの `resume` は送られてきた物差しのまま
 *
 * ## 通知は出さない
 *
 * 15 秒おきに呼ばれるので、`emit('recordings')` すると一覧が繋いでいる人の
 * 画面がそのたびに書き換わる。観た位置は開いたときに読めば足りる (画面も
 * `GET /api/recordings` の `resumeMs` も) ので、誰にも伝える必要が無い。
 * **観終えた 1 回だけは出す。** 未視聴の印が外れると、一覧の見た目が変わるため
 *
 * ## 番組ランキングのタイムシフト
 *
 * 15 秒おきに届く位置は、番組ランキングに送る「録画で観た」の長さにも使う (`ranking-watch.timeshiftPlayed`)。
 * 参加していなければ何も貯めない
 */
export const POST: RequestHandler = async ({ params, request }) => {
  const recording = recordingOr404(params.id);

  let at: unknown;
  let length: unknown;
  let source: unknown;
  try {
    ({ at, length, source } = await request.json());
  } catch {
    error(400, "リクエストの本文を読めませんでした");
  }
  if (typeof at !== "number" || !Number.isFinite(at) || at < 0)
    error(400, "位置が不正です");
  const named = typeof source === "string" ? parseFileSource(source) : null;
  if (source !== undefined && named === null) error(400, "source が不正です");

  const seconds =
    typeof length === "number" && Number.isFinite(length) ? length : 0;
  const keep = resumePoint(at, seconds);
  // 観直して途中で止めても観終えたまま。消すのは「未視聴に戻す」だけ
  const finished = recording.watched_at === null && watchedToEnd(at, seconds);

  orm()
    .update(recordings)
    .set({
      resume_ms:
        keep === null
          ? null
          : Math.round(toTsTime(keep, rulerOf(recording, named)) * 1000),
      ...(finished ? { watched_at: now() } : {}),
      updated_at: now(),
    })
    .where(eq(recordings.id, recording.id))
    .run();
  if (finished) emit("recordings");
  // 番組ランキングに参加していれば、録画で観た長さを足す (前の位置から進んだ分。`ranking-watch.ts`)
  timeshiftPlayed(recording.id, at);

  return Response.json({ resume: keep, edge: RESUME_EDGE });
};

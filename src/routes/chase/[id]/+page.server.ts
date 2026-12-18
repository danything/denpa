import { error, redirect } from "@sveltejs/kit";
import { eq } from "drizzle-orm";

import { parseId } from "#lib/id.js";
import { orm } from "#lib/server/db.js";
import { aribServiceId } from "#lib/server/encoder.js";
import { recordingJikkyo } from "#lib/server/jikkyo.js";
import { relative } from "#lib/server/paths.js";
import { recordedBroadcast } from "#lib/server/recorded-broadcast.js";
import { tsHeadOf } from "#lib/server/recording.js";
import { recordings } from "#lib/server/schema.js";
import { settings } from "#lib/server/settings.js";
import { viewingOptions } from "#lib/server/viewing.js";

import type { PageServerLoad } from "./$types";

/**
 * 追っかけ再生 ([issue #16](https://github.com/danything/denpa/issues/16))。
 * **録画中の録画**を、いま録れているところまで観る画面。
 *
 * 観るのはライブと同じプレイヤーで、サーバが再エンコードするか元の TS のまま (MPEG-2) WebSocket で運ぶ
 * (`server/live.ts` の `openChase`)。どちらにするかの決め方もライブと同じ (`#lib/live-choice.ts`)。
 */
export const load = (({ params, url }) => {
  const id = parseId(params.id);
  if (id === null) error(404, "録画が見つかりません");

  const rec = orm()
    .select()
    .from(recordings)
    .where(eq(recordings.id, id))
    .get();
  if (rec === undefined) error(404, "録画が見つかりません");
  if (rec.deleted_at !== null) error(410, "この録画は削除されています");
  /*
   * **追っかけは録っている最中だけ。** 録り終えたら観る画面へ。エンコード済みがあればそれを、まだなら
   * 元の TS を流す (サーバがその場で変換するか、家の中では端末がデコードして描く。`ts/playback.ts` の `pickOffer`)。CM 飛ばし・チャプターもそちらで揃う
   */
  if (rec.library_path !== null || rec.finished_at !== null)
    redirect(302, relative(url, `/watch/${rec.id}`));
  if (rec.ts_path === null) error(404, "まだ何も録画されていません");
  const viewing = viewingOptions(url);

  return {
    rec: {
      id: rec.id,
      // 右の番組の中身を番組表から引き直すのに使う (観る画面と同じ)
      program_id: rec.program_id,
      name: rec.name,
      service_name: rec.service_name,
      start_at: rec.start_at,
      end_at: rec.end_at,
      // 前に途中まで観ていたら、そこから (観る画面の続き再生と同じ理屈)
      resumeSec: rec.resume_ms === null ? 0 : rec.resume_ms / 1000,
      description: rec.description,
      genre_detail: rec.genre_detail,
      audios: rec.audios,
      extended: rec.extended,
      series_episode: rec.series_episode,
      series_last_episode: rec.series_last_episode,
      series_repeat: rec.series_repeat,
    },
    /**
     * 録画の放送のコーデック (`recordedBroadcast`)。4K の局の録画 (`.mmts` と、PMT の映像が HEVC の `.m2ts`) は `hevc` で、
     * 放送のままは HEVC を写したもの (`player/core.svelte.ts` の `openChase`)
     */
    broadcast: recordedBroadcast(rec.ts_path, aribServiceId(rec.service_id)),
    /** 実況を流せるか (世帯の設定)。オンのときだけ ⚙ に「実況」の行を出す */
    jikkyoAllowed: settings().jikkyo,
    /** 実況の NG ワード (世帯の設定)。含むコメントは流さない */
    jikkyoNg: settings().jikkyoNg,
    /** 開いた名前が家の中か (`#lib/host.ts` の `indoorHost`)。「自動」の形式をライブと同じ決め方で画面が決める */
    indoor: viewing.indoor,
    /** その場でエンコードできるコーデック (`viewing.viewingOptions`)。コーデックのメニューに並べる 1 つを画面が選ぶ */
    liveCodecs: viewing.liveCodecs,
    /** 4K の局の録画でその場でエンコードできるコーデック (`viewing.viewingOptions`)。4K の局の録画では `liveCodecs` の代わりに使う */
    uhdCodecs: viewing.uhdCodecs,
    /** 実況のチャンネルと先頭・終わりの放送時刻。コメントは古いところを `/api/jikkyo/kakolog`、新しいところを `/api/jikkyo/feed` から取る (どちらも denpa のサーバが denpa-hub から受ける。`#lib/jikkyo/feed.svelte.ts`) */
    jikkyo: recordingJikkyo(rec),
    /** 元の TS の先頭の放送時刻 (unix ms。観る画面と同じ `tsHeadOf`)。年越しのカウントダウン (季節の演出) が再生位置に足す */
    head: tsHeadOf(rec),
  };
}) satisfies PageServerLoad;

import { error, fail, redirect } from "@sveltejs/kit";
import { eq, getTableColumns } from "drizzle-orm";

import { parseId } from "#lib/id.js";
import { countClips, sceneTime } from "#lib/server/clips.js";
import { config } from "#lib/server/config.js";
import { orm } from "#lib/server/db.js";
import { removeRecording } from "#lib/server/files.js";
import { recordingJikkyo } from "#lib/server/jikkyo.js";
import { encodedFile } from "#lib/server/library.js";
import { relative } from "#lib/server/paths.js";
import { rulerOf } from "#lib/server/playback.js";
import { recordedData } from "#lib/server/recorded-bml.js";
import { recordingFromForm, tsHeadOf } from "#lib/server/recording.js";
import { lastEncodeError, recordings } from "#lib/server/schema.js";
import { settings } from "#lib/server/settings.js";
import { reachable } from "#lib/server/storage.js";
import { viewingOptions } from "#lib/server/viewing.js";
import { tsPathOf } from "#lib/source.js";
import { fromTsTime } from "#lib/ts/watch.js";
import type { Recording } from "#lib/types.js";

import type { Actions, PageServerLoad } from "./$types";

/**
 * 録画を観る画面。一覧のポップアップではなく 1 枚の画面にするのは、端末の「戻る」がそのまま効き、URL が残るため。
 * 何で観るかは開いてから決める (`api/recordings/<id>/playback`。`ts/playback.ts`)。録っている最中だけ追っかけ再生
 * (`/chase`) へ送り、エンコード済みも元の TS も無ければ「まだ観られません」と理由を出す
 */

interface WatchRow extends Recording {
  /** 直近のエンコード失敗の理由。エンコードできていない理由として出す */
  encode_error: string | null;
}

export const load = (async ({ params, url }) => {
  const id = parseId(params.id);
  if (id === null) error(404, "録画が見つかりません");

  const recording: WatchRow | undefined = orm()
    .select({
      ...getTableColumns(recordings),
      encode_error: lastEncodeError(recordings.id),
    })
    .from(recordings)
    .where(eq(recordings.id, id))
    .get();
  if (recording === undefined) error(404, "録画が見つかりません");
  if (recording.deleted_at !== null) error(410, "この録画は削除されています");
  const encoded = encodedFile(recording);
  const ts = tsPathOf(recording);
  // 録っている最中は追っかけ再生へ (伸びている TS を追い読みする)
  if (encoded === null && ts !== null && recording.finished_at === null)
    redirect(302, relative(url, `/chase/${id}`));

  /*
   * データ放送を取り出してあるか (無い局・古い録画では出さない)。中身は d ボタンで別に取る (`recordedData`)。
   * 入口に自動起動の指定があるか。データ放送を自動で受信する端末は、これが true の録画でだけ
   * 開く前から変化ログを取得する。指定の無い録画の入口は d を押すまで始まらない
   */
  const data = await recordedData(recording);
  const hasData = data !== null;
  const autoStart = data?.autoStart === true;

  // 続きの位置は元の TS の物差しで覚えている。この画面の物差し (`playbackPlan` の `axis`) に直して渡す
  if (recording.resume_ms !== null) {
    recording.resume_ms = Math.round(
      fromTsTime(recording.resume_ms / 1000, rulerOf(recording, null)) * 1000,
    );
  }

  /*
   * 「この場面から観る」(`?at=` 番組の始めからの秒。切り抜きの画面から)。観る画面の物差しの秒に直して渡す。
   * 続きの位置より先に使う
   */
  const raw = url.searchParams.get("at") ?? "";
  const at = Number(raw);
  const scene =
    raw !== "" && Number.isFinite(at) && at >= 0
      ? sceneTime(recording, at * 1000)
      : null;

  // 郵便番号と都道府県は、ライブと同じく受信機の設定としてエンジンに渡す (`DataBroadcast`)
  const { postalCode, prefecture, jikkyo, jikkyoNg } = settings();
  const viewing = viewingOptions(url);
  return {
    recording,
    /** 観るものがあるか。エンコード済みか、録り終えた元の TS */
    playable: encoded !== null || ts !== null,
    broadcast: { postalCode, prefecture },
    hasData,
    /** データ放送の入口に自動起動の指定があるか (データ放送を自動で受信する端末が、開く前から受信するか) */
    autoStart,
    /** 元の TS の先頭の放送時刻 (unix ms)。データ放送の時計 (`clock`) を再生位置から出すのに使う */
    head: tsHeadOf(recording),
    /** 実況を流せるか (世帯の設定)。オンのときだけ ⚙ に「実況」の行を出す */
    jikkyoAllowed: jikkyo,
    /** 実況の NG ワード (世帯の設定)。含むコメントは流さない */
    jikkyoNg,
    /** 実況のチャンネルと先頭・終わりの放送時刻。実況の無い局・世帯の設定がオフなら null */
    jikkyo: recordingJikkyo(recording),
    /** 「この場面から観る」で始める位置 (秒。観る画面の物差し)。無ければ null */
    scene,
    /** この録画の切り抜きの数 (右の列の「この録画の切り抜き」) */
    clips: countClips({ recording: id }),
    /** 開いた名前が家の中か (`#lib/host.ts` の `indoorHost`)。変換するストリームの「自動」の順に効く (`ts/playback.ts` の `pickOffer`) */
    indoor: viewing.indoor,
    /**
     * その場でエンコードできるコーデック (`viewing.viewingOptions`。GPU が先)。外と互換モードで変換するストリームの「自動」を、
     * ライブと同じくこの順に選ぶ (`ts/playback.ts` の `Realtime`)。4K の局の録画は `uhdCodecs`
     */
    liveCodecs: viewing.liveCodecs,
    uhdCodecs: viewing.uhdCodecs,
    /**
     * 保存先に繋がっているか (`storage.reachable`) と、その場所。繋がらない間は、再生できなかったときの理由を
     * 「保存先 (<場所>) に繋がりません」にする (`player/core-recording.svelte.ts`)。
     * 保存先にファイルの無い録画 (元の TS の置き場にだけある録画) は、繋がっているとして渡す
     */
    storage: {
      reachable:
        (recording.library_path === null &&
          recording.hevc_path === null &&
          recording.alt_path === null) ||
        reachable(),
      path: config.encodedDir,
    },
  };
}) satisfies PageServerLoad;

export const actions = {
  /** 観終わったその場で消す (末尾はたいてい CM なので、流したまま消せる。2 回押させるのは一覧と同じ) */
  delete: async ({ request, url }) => {
    const form = await request.formData();
    const recording = recordingFromForm(form);
    if (recording === undefined)
      return fail(400, { message: "録画が見つかりません" });
    const refused = removeRecording(recording, "手動削除");
    if (refused !== null) return fail(409, { message: refused });
    /*
     * 消したら一覧へ戻す。ここで返すと SvelteKit が `load` を回し直し、消えた録画に 410 を返して
     * 観ていた画面がエラー画面に変わる
     */
    redirect(303, relative(url, "/"));
  },
} satisfies Actions;

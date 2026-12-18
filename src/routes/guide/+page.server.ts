import { fail } from "@sveltejs/kit";

import { channelNotice } from "#lib/channel-notice.js";
import { parseId } from "#lib/id.js";
import { agentCount } from "#lib/server/agents.js";
import { reserveWarning } from "#lib/server/contracts.js";
import {
  listedServices,
  serviceCounts,
  unwatchableServices,
  watchableServices,
} from "#lib/server/epg.js";
import {
  broadcastDayStart,
  daysOf,
  HOUR,
  requestedDay,
  stationsOf,
  WINDOW_HOURS,
} from "#lib/server/guide.js";
import { cancelProgram, reserveFromForm } from "#lib/server/reservations.js";
import { storedSubchannels, SUBCHANNELS_COOKIE } from "#lib/subchannels.js";
import { GUIDE_TYPES, guideTabs } from "#lib/types.js";

import type { Actions, PageServerLoad } from "./$types";

/**
 * 時間×局のグリッドの外枠。並びを眺めて選ぶとき用
 * (言葉で探すのはサイト全体の検索 `/search` に寄せてある)。
 *
 * **番組 (マス) はここで返さない。** 画面が `/api/guide` から後で取る (`+page.ts`)。
 * 局の並び・日付・時刻は番組より先に決まるので、局名の行と時刻の列は本物を先に描き、
 * マスのところだけ骨組みにしておける。届いたときに表の位置が動かない
 */
export const load = (({ url, cookies }) => {
  const type =
    GUIDE_TYPES.find((t) => t === url.searchParams.get("type")) ?? "GR";

  // 既定は今日の放送日。めくるときだけ start が付く
  const start = requestedDay(url.searchParams.get("start"));

  /*
   * 局の数 (種別ごと)。選んでいる種別に局が無ければ、表の真ん中にスキャンの案内を出す。
   * そのときは上の案内 (`Shell.svelte`) を出さない。同じことを 2 度言わない。
   * その種別の局を全部隠しただけなら (`schema.hiddenService`)、スキャンではなく設定の「チャンネル」で戻せることを言う (`typeHidden`)
   */
  const counts = serviceCounts();
  const all = serviceCounts(true);
  const typeEmpty = (counts[type] ?? 0) === 0;
  const typeHidden = typeEmpty && (all[type] ?? 0) > 0;
  const today = broadcastDayStart(Date.now());
  const { services, split } = stationsOf(
    type,
    start,
    start + WINDOW_HOURS * HOUR,
  );

  return {
    type,
    start,
    hours: WINDOW_HOURS,
    /** 今日の放送日の 4:00。日付の並びの先頭 */
    today,
    /** 日付の並び (`daysOf`)。索引を引くだけ */
    days: daysOf(type, today),
    /** 表の列になる局 (`stationsOf`)。局名の行を番組より先に描く */
    services,
    /** 分割放送のあるサブチャンネル。サブの列もマスより先に立てておく (`columnsOf`) */
    split,
    // 詳細の「視聴」を出すかどうか。決め方はライブ画面と揃えてある (watchableServices)
    watchable: watchableServices(Date.now()),
    /** 番組表に出すが観られない局と、そのわけ (`unwatchableServices`)。列の「観られません」と、詳細で予約とライブの代わりに出す */
    unwatchable: unwatchableServices(),
    /** サブチャンネルも出すか (`#lib/subchannels.ts`)。端末ごとに覚える */
    subchannels: storedSubchannels(cookies.get(SUBCHANNELS_COOKIE)),
    typeEmpty,
    typeHidden,
    /** 種別のタブ (`guideTabs`)。CATV と SKY は番組表に出す局があるときだけ */
    types: guideTabs(counts, type),
    channelNotice: typeEmpty
      ? null
      : channelNotice(all, listedServices(), agentCount()),
  };
}) satisfies PageServerLoad;

export const actions = {
  /** 番組表から予約を止める。予約一覧まで行かずに済むように */
  cancel: async ({ request }) => {
    const form = await request.formData();
    const programId = parseId(form.get("programId"));
    if (programId === null) return fail(400, { message: "番組 ID が不正です" });
    // アプリの `DELETE /api/programs/<id>/record` と同じ処理
    const result = await cancelProgram(programId);
    if (!result.ok) return fail(result.status, { message: result.message });
    return { success: true };
  },

  /**
   * 番組表から予約する。
   *
   * 録画のしかた (エンコードするか・元の TS を残すか) はここでは選ばせない。
   * 設定画面の 1 箇所で決める (docs/app.md)。番組ごとに変えたくなることが
   * 実際にはほとんど無いのに、同じ選択肢が予約・ルール・設定の 3 箇所にあると
   * 「どれで決まったのか」が分からなくなる
   */
  reserve: async ({ request }) => {
    const form = await request.formData();
    const reserved = await reserveFromForm(form);
    if ("refused" in reserved) return fail(400, { message: reserved.refused });
    // 有料の番組で、録ってよい局と確かめていなければ知らせる (予約はそのまま。`contracts.reserveWarning`)
    return { success: true, warning: reserveWarning(reserved.programId) };
  },
} satisfies Actions;

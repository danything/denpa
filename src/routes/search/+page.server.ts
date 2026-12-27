import { fail, redirect } from "@sveltejs/kit";
import { and, eq, inArray, not, or, sql } from "drizzle-orm";

import { parseId } from "#lib/id.js";
import { tokenRefusal } from "#lib/server/auth.js";
import { countClips, findClips } from "#lib/server/clips.js";
import { reserveWarning } from "#lib/server/contracts.js";
import { now, orm } from "#lib/server/db.js";
import {
  currentServices,
  SERVICE_ORDER,
  SERVICE_TYPE_ORDER,
  unwatchableServices,
  watchableServices,
} from "#lib/server/epg.js";
import { removeRecording } from "#lib/server/files.js";
import { relative } from "#lib/server/paths.js";
import {
  decline,
  join,
  rankingInvite,
  rankingView,
} from "#lib/server/ranking.js";
import { recordingFromForm } from "#lib/server/recording.js";
import {
  cancelReservation,
  reservationStates,
  reserveFromForm,
} from "#lib/server/reservations.js";
import {
  createRule,
  deleteRule,
  idOf,
  switchRule,
  updateRule,
} from "#lib/server/rule-actions.js";
import { draftRule, originOf } from "#lib/server/rule-form.js";
import { previewFor } from "#lib/server/rule-preview.js";
import {
  HELD_STATES,
  hiddenService,
  programs,
  reservations,
  rules as ruleTable,
  services as serviceTable,
} from "#lib/server/schema.js";
import {
  searchCaptions,
  searchPrograms,
  searchQuery,
  searchRecordings,
  searchReservations,
  searchRules,
} from "#lib/server/search.js";

import type { Actions, PageServerLoad } from "./$types";

/** 画面が受け取る下見の形 (`rule-preview.ts`) */
export type { Preview, PreviewRow, Verdict } from "#lib/server/rule-preview.js";
/** 画面が受け取る人気の番組の形 (`ranking.ts`) */
export type { AiringState, RankingView } from "#lib/server/ranking.js";

/**
 * 1 つの節に渡す上限。画面は先頭の数件だけ出し、「もっと見る」でここまで広げる。
 * これより多いときは件数だけ本当の数を出し、言葉を足してもらう
 */
const LIMIT = 100;

/** 検索の結果に並べる切り抜きの数。1 行に収まるくらい */
const CLIP_PREVIEW = 6;

/**
 * `?program=<番組ID>` で開く番組。ヘッダーの候補 (`SearchField`) から番組や予約を選ぶと、
 * 結果の画面を開いてその番組の詳細を出す (番組表には番組を名指しで開く URL が無いため)
 */
function focusOf(url: URL) {
  const id = parseId(url.searchParams.get("program"));
  if (id === null) return null;
  const row = orm()
    .select({
      id: programs.id,
      name: programs.name,
      description: programs.description,
      service_id: programs.service_id,
      service_name: serviceTable.name,
      start_at: programs.start_at,
      end_at: programs.end_at,
      copy_never: programs.copy_never,
      reservation_id: reservations.id,
      state: reservations.state,
    })
    .from(programs)
    .innerJoin(serviceTable, eq(serviceTable.id, programs.service_id))
    .leftJoin(
      reservations,
      and(
        eq(reservations.program_id, programs.id),
        inArray(reservations.state, HELD_STATES),
      ),
    )
    .where(eq(programs.id, id))
    .get();
  if (row === undefined) return null;
  const { state, ...program } = row;
  return {
    ...program,
    /*
     * 詳細のボタンを決める (`ProgramActions`)。予約の行の `state` は録り始めても `scheduled` のままなので、
     * 番組表と同じく録画の行と合わせた状態にする (`reservationStates`)。録画中・録り終えたものに取消を出さない
     */
    reservation_state:
      state === null
        ? null
        : (reservationStates([program.id]).get(program.id) ?? state),
  };
}

/** 編集するルール (`?rule=<ID>`)。無ければ undefined */
function ruleById(raw: unknown) {
  const id = parseId(raw);
  if (id === null) return undefined;
  return orm().select().from(ruleTable).where(eq(ruleTable.id, id)).get();
}

/**
 * **検索の結果** (`/search?q=`)。GET なので URL をそのまま人に渡せる。
 * 番組表・録画・予約・ルール・切り抜きを 1 度に引き、節ごとに件数と先頭を返す (`#lib/server/search.ts`)。
 *
 * **右の「ルールとして保存」もここ。** 言葉で探して、その場で条件を詰めてルールにする。
 *
 * - `?rule=<ID>` そのルールを書く欄に読み込んで直す (URL のまま人に渡せる・戻れる)
 * - `?from=program:<ID>` / `?from=recording:<ID>` 詳細の「ルールを作る」から。シリーズ名を言葉にして出直す
 * - `?keyword=` `?serviceIds=` など書く欄の名前。その値で書く欄を始める (前のルールの画面のリンク)
 */
export const load = (({ url, locals }) => {
  const params = url.searchParams;
  const q = searchQuery(params.get("q"));

  const editing = params.has("rule") ? ruleById(params.get("rule")) : undefined;
  /*
   * **無いルールの `?rule=` は外して出直す。** 消したルールのリンクや古い履歴から来ると、直すつもりの欄が
   * 「新しいルール」に化けて、気づかずに別のルールを作ることになる
   */
  if (params.has("rule") && editing === undefined) {
    const rest = new URLSearchParams(params);
    rest.delete("rule");
    redirect(303, relative(url, `/search${rest.size === 0 ? "" : `?${rest}`}`));
  }

  const origin = originOf(params.get("from"));
  /*
   * 録画・番組から来て言葉が無ければ、**シリーズ名を言葉にして出直す**。結果の一覧がそのシリーズの
   * これからの放送になり、右の書く欄はその言葉から始まる。既にこのシリーズを録っているルールがあれば、
   * 書く欄の上にそちらへの入口を出す
   */
  if (origin?.prefill && q === "" && editing === undefined) {
    const next = new URLSearchParams(params);
    next.set("q", origin.prefill.keyword);
    redirect(303, relative(url, `/search?${next}`));
  }

  /*
   * 書く欄の初期値。編集ならそのルール。そうでなければ URL の書く欄の値で、キーワードが無ければ
   * 元の番組のシリーズ名か、探した言葉を入れる (探した言葉そのままでルールにできる)
   */
  const fields = new URLSearchParams(params);
  if (!fields.has("keyword"))
    fields.set("keyword", origin?.prefill?.keyword ?? q);
  const seed = editing ?? draftRule(fields);

  /*
   * 一覧から外れた局 (currentServices) と隠した局 (`schema.hiddenService`) は並べない。並びは番組表・ライブと同じ。
   * 書く欄のルールが名指ししている局は、どちらでも残す (名前を出し、外せるように)
   */
  const named = seed?.service_ids ?? [];
  const services = orm()
    .select({
      id: serviceTable.id,
      name: serviceTable.name,
      type: serviceTable.type,
    })
    .from(serviceTable)
    .where(
      or(
        and(currentServices(), not(hiddenService(serviceTable))),
        inArray(serviceTable.id, named),
      ),
    )
    .orderBy(sql.raw(SERVICE_TYPE_ORDER), sql.raw(SERVICE_ORDER))
    .all();

  const options = { limit: LIMIT, count: true };
  /*
   * **人気の番組** (言葉なしで開いて、ルールを書いていないとき)。参加していなければ null で、節を出さない。
   * hub を呼ぶ間は Promise のまま渡し、画面は待たずに出す (`ranking.rankingView`)
   */
  const blank = q === "" && editing === undefined && seed === null;
  const ranking = blank ? rankingView() : null;
  return {
    ranking,
    /**
     * **参加の案内** (参加しておらず、まだ決めていない家。`ranking.rankingInvite`)。節「人気の番組」の場所に出す。
     * 参加は世帯の同意なので、アクセストークン (テレビのアプリ) には出さない (`joinRanking` も断る)
     */
    rankingInvite: blank && tokenRefusal(locals) === null && rankingInvite(),
    q,
    programs: searchPrograms(q, options),
    recordings: searchRecordings(q, options),
    /** 録画の字幕で当たった場面 (`search.searchCaptions`) */
    captions: searchCaptions(q, { limit: LIMIT }),
    reservations: searchReservations(q, options),
    rules: searchRules(q, options),
    /** 切り抜き。並べるのは先頭の数枚だけで、続きは切り抜きの画面で */
    clips:
      q === ""
        ? { total: 0, rows: [] }
        : {
            total: countClips({ q }),
            rows: findClips({ q }).clips.slice(0, CLIP_PREVIEW),
          },
    /** 詳細を開いておく番組 (`?program=`)。無ければ null */
    focus: focusOf(url),
    // 詳細の「視聴」を出すかどうか。決め方は番組表と揃えてある (watchableServices)
    watchable: watchableServices(now()),
    /** 番組表に出すが観られない局と、そのわけ (`unwatchableServices`)。予約のボタンを出さず、詳細でわけを出す。番組表と同じ */
    unwatchable: unwatchableServices(),
    /** 右の書く欄 */
    draft: {
      editing: editing ?? null,
      seed,
      services,
      /** 録画・番組から作るとき、どれからか (`originOf`) */
      origin:
        origin === null
          ? null
          : {
              kind: origin.kind,
              id: origin.id,
              name: origin.name,
              found: origin.found,
              rule:
                origin.rule === null
                  ? null
                  : {
                      id: origin.rule.id,
                      name: origin.rule.name,
                      enabled: origin.rule.enabled,
                    },
            },
    },
  };
}) satisfies PageServerLoad;

export const actions = {
  /**
   * 参加の案内の「参加」。設定のスイッチをオンにしたときと同じく、hub からトークンを受け取ってすぐ送る
   * (受け取れなければ断り、案内は出したまま)。アクセストークンでは変えられない (設定の `saveRanking` と同じ)
   */
  joinRanking: async ({ locals }) => {
    const refused = tokenRefusal(locals);
    if (refused !== null) return fail(403, { message: refused });
    const result = await join();
    if (!result.ok) return fail(502, { message: result.message });
    return { success: true };
  },

  /** 参加の案内の「参加しない」。何も送らず、決めたことだけ残す (ほかの端末にも案内を出さない) */
  declineRanking: async ({ locals }) => {
    const refused = tokenRefusal(locals);
    if (refused !== null) return fail(403, { message: refused });
    await decline();
    return { success: true, rankingDeclined: true };
  },

  /** 番組を予約する。録画のしかたは設定画面の 1 箇所で決める (番組表の予約と同じ) */
  reserve: async ({ request }) => {
    const form = await request.formData();
    const reserved = await reserveFromForm(form);
    if ("refused" in reserved) return fail(400, { message: reserved.refused });
    // 有料の番組で、録ってよい局と確かめていなければ知らせる (予約はそのまま。`contracts.reserveWarning`)
    return { success: true, warning: reserveWarning(reserved.programId) };
  },

  /** 予約を取り消す。ルールが立てた予約も、あとでルールを保存し直すまで作り直されない (戻すのはホームの「戻す」) */
  cancel: async ({ request }) => {
    const form = await request.formData();
    const id = parseId(form.get("reservationId"));
    if (id === null) return fail(400, { message: "予約 ID が不正です" });
    const result = await cancelReservation(id);
    if (!result.ok) return fail(result.status, { message: result.message });
    return { success: true };
  },

  /** 録画を消す (ホームの行の削除と同じ) */
  delete: async ({ request }) => {
    const recording = recordingFromForm(await request.formData());
    if (recording === undefined)
      return fail(400, { message: "録画が見つかりません" });
    const refused = removeRecording(recording, "手動削除");
    if (refused !== null) return fail(409, { message: refused });
    return { success: true };
  },

  /**
   * **書く欄のいまの値で、何を録るか数える** (`rule-preview.previewFor`)。何も書き換えない。
   *
   * 画面が打ち直しのたびに少し待ってから送る。`ids` は結果の一覧に出している番組で、
   * 行ごとの「録る / 録らない (理由) / 予約済み」を返す。`edit` は直しているルール
   * (条件から外れたそのルールの予約も混ぜる)。条件が空なら数えない (全番組に当たるだけ)
   */
  preview: async ({ request }) => {
    const form = await request.formData();
    const conditions = draftRule(form);
    if (conditions === null) return { preview: null };
    const editing = form.has("edit") ? ruleById(form.get("edit")) : undefined;
    const ids = form
      .getAll("ids")
      .map(Number)
      .filter(Number.isInteger)
      .slice(0, LIMIT * 2);
    return { preview: await previewFor(conditions, { editing, ids }) };
  },

  /** 書く欄の値でルールを足す。足したら書く欄の下にそのルールへの入口を出す */
  createRule: async ({ request }) => {
    const saved = await createRule(await request.formData());
    if ("error" in saved) return fail(400, { message: saved.error });
    return { saved: { ...saved, created: true } };
  },

  /** 直しているルールを書く欄の値で更新する */
  updateRule: async ({ request }) => {
    const form = await request.formData();
    const id = idOf(form);
    if (id === null) return fail(400, { message: "ルール ID が不正です" });
    const saved = await updateRule(id, form);
    if ("error" in saved) return fail(400, { message: saved.error });
    return { saved: { ...saved, created: false } };
  },

  /** 直しているルールを止める・戻す */
  toggleRule: async ({ request }) => {
    const form = await request.formData();
    const id = idOf(form);
    if (id === null) return fail(400, { message: "ルール ID が不正です" });
    await switchRule(id, form.has("enabled"));
    return { toggled: true };
  },

  /** 直しているルールを消す (2 回押し)。消したら画面は `?rule=` を外して出直す */
  deleteRule: async ({ request }) => {
    const id = idOf(await request.formData());
    if (id === null) return fail(400, { message: "ルール ID が不正です" });
    return { deletedRule: { canceled: await deleteRule(id) } };
  },
} satisfies Actions;

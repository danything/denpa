import { fail, redirect } from "@sveltejs/kit";

import { parseId } from "#lib/id.js";
import { orm } from "#lib/server/db.js";
import { relative } from "#lib/server/paths.js";
import { deleteRule, idOf, switchRule } from "#lib/server/rule-actions.js";
import { listRules, ruleSummary } from "#lib/server/rule-list.js";
import { orphanedRules, remapRule } from "#lib/server/rule-remap.js";
import { services as serviceTable } from "#lib/server/schema.js";

import type { Actions, PageServerLoad } from "./$types";

/**
 * 書く欄の名前。前のルールの画面は `/rules?keyword=…` のように条件を URL に載せて書く欄を開いていた。
 * 書く欄は検索の画面 (`/search` の「ルールとして保存」) に移したので、同じ値を持ってそちらへ送る
 */
const FORM_KEYS = [
  "keyword",
  "ignoreKeyword",
  "searchFields",
  "serviceIds",
  "serviceTypes",
  "genres",
  "timeFrom",
  "timeTo",
  "weekdays",
  "priority",
  "dedupe",
  "skipEarlier",
];

/**
 * **前の URL は検索の画面へ送る。** ブックマークや、前のバージョンのホームの「ルールを作る」(`?recording=` / `?program=`)・
 * ルール名のリンク (`?edit=`) がそのまま効くように。今のリンクは送り先を直接指す
 *
 * - `?edit=<ID>` → `/search?rule=<ID>`
 * - `?program=<ID>` / `?recording=<ID>` → `/search?from=program:<ID>` / `from=recording:<ID>` (シリーズ名を言葉にして出直す)
 * - `?keyword=` など書く欄の値 → `/search?q=<キーワード>&…` (書く欄はその値で始まる)
 * - `?new` → `/search`
 */
function movedTo(params: URLSearchParams): string | null {
  if (params.has("edit"))
    return `/search?${new URLSearchParams({ rule: params.get("edit") ?? "" })}`;
  for (const kind of ["program", "recording"] as const) {
    if (params.has(kind))
      return `/search?${new URLSearchParams({ from: `${kind}:${params.get(kind)}` })}`;
  }
  if (FORM_KEYS.some((key) => params.has(key))) {
    const next = new URLSearchParams();
    const keyword = (params.get("keyword") ?? "").trim();
    if (keyword !== "") next.set("q", keyword);
    for (const key of FORM_KEYS)
      for (const value of params.getAll(key)) next.append(key, value);
    return `/search?${next}`;
  }
  if (params.has("new")) return "/search";
  return null;
}

/**
 * **ルールの一覧と管理** (`/rules`)。並べて見比べ、スイッチで止める・戻す、2 回押しで消す。
 * 作る・直すのは検索の画面 (行を押すと `/search?rule=<ID>`)
 */
export const load = (({ url }) => {
  const moved = movedTo(url.searchParams);
  if (moved !== null) redirect(303, relative(url, moved));

  // 条件の列に局の名前を出す。取り残しの局も含める (ルールが指している局は名前で出したい)
  const services = orm()
    .select({ id: serviceTable.id, name: serviceTable.name })
    .from(serviceTable)
    .all();
  return {
    rules: listRules(),
    summary: ruleSummary(),
    services,
    // 選局できなくなった局を指すルールのうち、付け替える候補があるもの (`rule-remap.ts`)
    orphans: orphanedRules().filter((orphan) => orphan.candidates.length > 0),
  };
}) satisfies PageServerLoad;

export const actions = {
  /** 有効と無効を切り替える (行のスイッチ) */
  toggle: async ({ request }) => {
    const form = await request.formData();
    const id = idOf(form);
    if (id === null) return fail(400, { message: "ルール ID が不正です" });
    await switchRule(id, form.has("enabled"));
    return { success: true };
  },

  /**
   * 選局できなくなった局を、選んだ局に付け替える (`rule-remap.ts`)。付け替え先は候補に出ているものだけ
   */
  remap: async ({ request }) => {
    const form = await request.formData();
    const id = idOf(form);
    const from = parseId(form.get("from"));
    const to = parseId(form.get("to"));
    if (id === null || from === null || to === null)
      return fail(400, { message: "付け替える局の指定が不正です" });
    const error = await remapRule(id, from, to);
    if (error !== null) return fail(400, { message: error });
    return { success: true, remapped: true };
  },

  /** ルールを消す (行の削除。2 回押し) */
  delete: async ({ request }) => {
    const id = idOf(await request.formData());
    if (id === null) return fail(400, { message: "ルール ID が不正です" });
    return { success: true, canceled: await deleteRule(id) };
  },
} satisfies Actions;

import { fail } from "@sveltejs/kit";

import { logoRecordList } from "#lib/server/logo-record.js";
import {
  COOKIE,
  countOthers,
  destroyOthers,
  find,
} from "#lib/server/session.js";
import { saveSettings, settings } from "#lib/server/settings.js";

import type { Actions, PageServerLoad } from "./$types";
import * as diagnostics from "./diagnostics.server";

/**
 * その他。この端末だけの設定 (画面で読み書きする。季節の演出とロゴの取得の記録は世帯の設定でサーバに置く)・ログイン・バージョンと環境・ログ。
 * バージョンと環境・ログ (前の「診断」) の読み込みは `diagnostics.server.ts` が持ち、ここでまとめる。
 *
 * **ログアウトはログインの控え (Cookie) で入っているときだけ出す。** 素通し (LAN) には控えが無く、
 * 切るものも無い。アクセストークン (テレビのアプリ) で画面を開くことは無いが、
 * 開けても控えが無いので同じ扱い
 *
 * **エージェントを待たずに画面を返す。** チューナーの一覧は promise のまま渡し (`diagnostics.server.ts` の `tuners`)、
 * ライブのチューナーの選択肢もそこから作る
 */
export const load = (({ cookies, url, locals }) => {
  const session = find(cookies.get(COOKIE));
  return {
    /** この端末の控えのほかに生きているログインの数。控えで入っていなければ null */
    others: session === null ? null : countOthers(session.id),
    /** ロゴの取得を記録するか (開発者向け。`logo-record.ts`) と、新しいものからの記録 */
    recordLogo: settings().recordLogo,
    logoRecords: logoRecordList(50),
    ...diagnostics.load(url, locals),
  };
}) satisfies PageServerLoad;

export const actions = {
  /** **季節の演出を出すか** (`server/season.ts`)。世帯の設定で、既定はオン。今の値は土台の load (`seasonal`) が渡す */
  seasonal: async ({ request }) => {
    const form = await request.formData();
    saveSettings({ seasonal: form.get("seasonal") === "on" });
    return { success: true };
  },
  /** **ロゴの取得を記録するか** (開発者向け。`logo-record.ts`)。世帯の設定で、オンの間だけ、衛星のロゴを流す中継で待つたびに記録する */
  recordLogo: async ({ request }) => {
    const form = await request.formData();
    saveSettings({ recordLogo: form.get("recordLogo") === "on" });
    return { success: true };
  },
  /**
   * **この端末のほかのログインを全部終わらせる。** なくした端末・手放した端末を止めるため。
   * 送るのは POST だけ (フォームの送信。SvelteKit が Origin を見て、よそのサイトからの送信を断る)
   */
  logoutOthers: async ({ cookies }) => {
    const session = find(cookies.get(COOKIE));
    if (session === null)
      return fail(400, {
        message: "ログインしていないので、終わらせるログインがありません",
      });
    return { success: true, loggedOut: destroyOthers(session.id) };
  },
} satisfies Actions;

import { isOpenPath } from "#lib/server/auth.js";
import { channelAlert } from "#lib/server/channel-alert.js";
import { settings } from "#lib/server/settings.js";
import { updateAvailable } from "#lib/server/update.js";

import type { LayoutServerLoad } from "./$types";

/**
 * ログインしているかどうか。**OIDC・アクセストークン・アプリの WebView の Cookie で入ったときに入る。**
 *
 * 素通し (LAN) で入っている人は `null` のまま。設定の「その他」のログアウトは、これに加えてログインの控え (Cookie) が
 * 見つかったときだけ出す (`settings/general` の load の `others`)。アクセストークンと WebView の Cookie は控えを持たないので、
 * その相手にもログアウトは出ない (切るならアプリの取消)。
 *
 * **名前は画面に出しません** (出しても、できることは変わらないため)。
 * 控えには残してあるので、DB を見れば誰の分か分かります。
 *
 * `update` は新しいバージョンが出ているか (`server/update.ts`)。ヘッダーのお知らせと、設定の入口の点に出す。
 *
 * `channelAlert` はチャンネルのお知らせ (`server/channel-alert.ts`)。ヘッダーの印と、スマホの形で設定の入口に付ける印に出す
 * (`Shell.svelte` の `ChannelAlert`)。**画面を移るたびに読み直す** (`url.pathname` を読むので、この load が動き直す)。
 * ログインの前に開ける画面 (`auth.isOpenPath`) には渡さない
 *
 * `seasonal` は季節の演出を出すか (世帯の設定。`#lib/season.svelte.ts`)。画面を移るたびに読み直すので、設定で切り替えると次の画面から効く。
 * ログインの前に開ける画面では出さない
 *
 * 埋め込みのページ (`/embed/…`) は土台を置かない (`+layout.svelte`) ので、`channelAlert` と `seasonal` を読まない
 */
export const load = (({ locals, url, route }) => {
  const bare =
    isOpenPath(url.pathname) || (route.id?.startsWith("/embed/") ?? false);
  return {
    user: locals.user ?? null,
    update: updateAvailable(),
    channelAlert: bare ? null : channelAlert(),
    seasonal: bare ? false : settings().seasonal,
  };
}) satisfies LayoutServerLoad;

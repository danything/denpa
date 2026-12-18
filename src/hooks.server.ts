// いちばん先に読む。アプリの起動のログからサーバのログの写しを取る (設定の「その他」の「ログ」。`server.js` 自身の行は写らない)
import "#lib/server/log-buffer.js";

import { redirect } from "@sveltejs/kit";
import type { Handle } from "@sveltejs/kit/hooks";

import { PHONE_FORM } from "#lib/phone-form.js";
import {
  clientAddress,
  configured,
  denied,
  foreignHost,
  isOpenPath,
  needsPairing,
  trusted,
} from "#lib/server/auth.js";
import {
  APP_COOKIE,
  appCookieAllows,
  bearerToken,
  verifyAppCookie,
  verifyToken,
} from "#lib/server/device-auth.js";
import { enabled as oidcEnabled } from "#lib/server/oidc.js";
import { relative } from "#lib/server/paths.js";
import { start } from "#lib/server/runtime.js";
import { COOKIE, find } from "#lib/server/session.js";
import { switchingResponse } from "#lib/server/storage.js";

// SvelteKit のサーバ起動時に一度だけ走る。番組表の取得・スケジューラ・エンコーダなどを立ち上げる
start();

/**
 * 画面の HTML の `<head>` に、スマホの形の条件を差し込む (`#lib/phone-form.ts`。`app.html` の `<head>` のスクリプトが使う)
 */
const PAGE = {
  transformPageChunk: ({ html }: { html: string }) =>
    html.replace("%denpa.phone-form%", PHONE_FORM),
};

export const handle: Handle = async ({ event, resolve }) => {
  const { pathname, search } = event.url;

  /*
   * **保存先を切り替えている間 (起動してすぐの最後の 1 周) は、ページと `/api/*` に 503 を返す** (`storage-move.finalPass`)。
   * 静的ファイル (`/_app/`) と `/api/health` (通知領域のアプリ・Android の通知・インストーラの起動待ちが呼ぶ) は返す。
   * ライブのチケット (`/api/live/ticket`) もここで断るので、ライブは始まらない
   */
  const switching = switchingResponse(pathname);
  if (switching !== null) return switching;

  /*
   * **ログイン方法が 1 つも無ければ、`OPEN_PATHS` のほかは全部断る** (`auth.configured`)。設定していた間に出した
   * アクセストークンとアプリの Cookie も通さない (下で先に通すので、ここで断る)
   */
  if (!configured() && !isOpenPath(pathname))
    return denied(clientAddress(event));

  /*
   * **アクセストークン** (`Authorization: Bearer denpa_…`、device-auth.ts)。ペアリングで渡したもの。
   * 有効ならログインした人と同じに通す (どこから来ても。家の外の OIDC 越しでも使えるように)。
   *
   * **出されたアクセストークンが駄目なら、ほかの認証方法へ回さずに 401。** 信頼するネットワークの中でも同じ。
   * 取り消されたアクセストークンで黙って通すと、アプリには取り消されたことが分からず、外へ出た途端に
   * 使えなくなる。401 ならアプリはペアリングし直す必要があると分かる。
   * `denpa_` で始まらない Bearer (前段の SSO などが付けるもの) は見ずに、いつもの認証へ回す
   */
  const bearer = bearerToken(event.request.headers.get("authorization"));
  if (bearer !== null) {
    const owner = verifyToken(bearer);
    if (owner === null) {
      return Response.json(
        { error: "invalid_token" },
        {
          status: 401,
          headers: { "www-authenticate": 'Bearer error="invalid_token"' },
        },
      );
    }
    event.locals.user = { subject: `token:${owner.id}`, name: owner.name };
    event.locals.token = owner.id;
    return finish(await resolve(event, PAGE));
  }

  /*
   * **アプリの WebView の Cookie** (`denpa_app`。`POST /api/device/web` がアクセストークンと引き換えに出す)。
   * WebView は `Authorization` を付けられないので、データ放送のページはこれで入る。結んだアクセストークンで入ったのと同じに扱う
   * (`locals.token` も入れるので、アクセストークンでは使えない操作はこれでも断る)。アクセストークンを取り消せば効かない。
   * 通すのは読むものとデータ放送の中継だけ (`appCookieAllows`。WebView の中では放送の文書が動くので、書き込みは絞る)。
   * **ほかの書き込みは、効く Cookie で来たら 401 で断る。** いつもの認証へ回すと、信頼するネットワークの中では接続元で通ってしまう。
   * ログインの前に開ける画面への書き込み (`isOpenPath`。ログインなど) も断る。WebView のページはそこへ送らない
   *
   * 効かない Cookie は見なかったことにして、いつもの認証へ回す。アクセストークンを取り消したことは、アプリが
   * Cookie を取り直すとき (Bearer を出す) に 401 で分かる
   */
  const app = event.cookies.get(APP_COOKIE);
  const appOwner =
    app === undefined || app === "" ? null : verifyAppCookie(app);
  if (appOwner !== null) {
    if (!appCookieAllows(event.request.method, pathname)) return needsPairing();
    event.locals.user = {
      subject: `token:${appOwner.id}`,
      name: appOwner.name,
    };
    event.locals.token = appOwner.id;
    return finish(await resolve(event, PAGE));
  }

  /*
   * **何も聞かずに通す相手。** アドレスが `TRUSTED_NETWORKS` に当たり、Host の名前も既知の
   * ときだけ。LAN のテレビのアプリ (denpa-tv) に資格情報を入れずに使わせるためで、ここに当たると
   * OIDC も掛からない。
   *
   * **名前も見るのは DNS リバインディングを防ぐため** (`auth.knownHost`)。既知でない名前なら
   * 信頼するネットワークの外と同じに扱う (OIDC があればログインを求め、無ければ断る)
   */
  const address = clientAddress(event);
  const inside = trusted(address);
  const foreign = inside ? foreignHost(event.request.headers, address) : null;
  const open = inside && foreign === null;

  if (!open && !isOpenPath(pathname)) {
    if (oidcEnabled()) {
      /*
       * **OIDC でのログイン。** 設定してあるときだけ効く (`oidc.enabled`)。
       *
       * ここで見るのは Cookie の控えだけ。OIDC の発行元とのやり取りは `/login` と
       * `/login/callback` に閉じてあり、普段のリクエストで外へ出ることはない。
       * 録画のファイル (`/api/recordings/<id>/file`) もここで通す。ブラウザで観る
       * `<video>` も端末に保存も、同じ Cookie を付けてリクエストする
       */
      const session = find(event.cookies.get(COOKIE));
      if (session !== null) {
        event.locals.user = { subject: session.subject, name: session.name };
      } else {
        /*
         * **画面の読み込み以外はリダイレクトしない。** fetch やフォーム送信を
         * 302 でログイン画面へ送ると、返ってきた HTML を JSON として読もうとして
         * 意味の分からない失敗になる。401 なら画面側は「切れた」と分かる
         */
        const wantsHtml =
          event.request.headers.get("accept")?.includes("text/html") === true;
        if (
          event.request.method !== "GET" ||
          !wantsHtml ||
          pathname.startsWith("/api/")
        ) {
          return needsPairing();
        }
        redirect(
          302,
          relative(
            event.url,
            `/login?to=${encodeURIComponent(pathname + search)}`,
          ),
        );
      }
    } else if (configured() && pathname.startsWith("/api/")) {
      // 信頼するネットワークの外か許可していない名前で、アクセストークンを持たずに来た。アプリはこれで「ペアリングが要る」と分かる
      return needsPairing();
    } else {
      // 入る手段が無い (設定していないか、信頼するネットワークの外の画面か、許可していない名前)。言葉で返す (auth.denied)
      return denied(address, foreign);
    }
  }

  /*
   * **ホームの `?q=` は検索の画面へ。** 言葉で探すのはサイト全体の検索 (`/search`) に寄せた。
   * 前に貼ったリンクや履歴から来ても、同じ言葉の結果が出る
   */
  const q = event.url.searchParams.get("q");
  if (pathname === "/" && event.request.method === "GET" && q !== null) {
    redirect(302, relative(event.url, `/search?q=${encodeURIComponent(q)}`));
  }

  return finish(await resolve(event, PAGE));
};

function finish(response: Response): Response {
  /*
   * **画面の HTML は毎回聞き直させる。**
   *
   * SvelteKit は SSR した HTML に中身の指紋 (`etag`) だけを付け、
   * 持たせる長さ (`cache-control`) を付けない。付いていないと、ブラウザは
   * **持たせる長さを独自の規則で決める** (heuristic freshness)。ホーム画面から入れたアプリ (PWA) を開き直したときに、
   * 溜めてあった HTML をそのまま出すことがあり、**録画一覧が前に閉じた
   * ときのまま**になる。
   *
   * `no-cache` は「持っていてよいが、出す前に必ず聞く」。画面の HTML には
   * CSP の nonce (毎回変わる。vite.config.ts の `csp`) が入るので指紋も毎回変わり、
   * 304 にはならず中身を送り直す。HTML は小さく、重いもの (`_app/immutable/`) は
   * 下のとおり永く持たせたままなので、遅くはならない。
   *
   * 触るのは画面だけ (`x-sveltekit-page`)。`__data.json` は SvelteKit が
   * 自分で `no-store` を付けているし、`_app/immutable/` は名前に指紋が
   * 入っていて**永く持たせたい**ので、そこにはヘッダを付けない
   */
  if (response.headers.get("x-sveltekit-page") === "true") {
    if (!response.headers.has("cache-control"))
      response.headers.set("cache-control", "no-cache");
    /*
     * **画面を外のサイトの枠に入れさせない。** 今のブラウザは CSP の `frame-ancestors 'self'`
     * (vite.config.ts) を見るが、それに対応していない古いブラウザ向けに同じことを言っておく
     */
    response.headers.set("x-frame-options", "SAMEORIGIN");
  }

  return response;
}

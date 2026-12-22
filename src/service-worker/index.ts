/**
 * ホーム画面から開けるようにするための最小限のサービスワーカー
 * + オフライン視聴の受け取り係 ([docs/offline.md](../../docs/offline.md))。
 *
 * 録画一覧も番組表も**サーバの今の状態**が要るので、中身はキャッシュしない。
 * 古い一覧を見せるくらいなら、繋がらないと分かるほうがまし。
 * ここで持つのはアプリの殻 (JS/CSS/アイコン) と、オフラインの入口 (`/offline`) だけ。
 *
 * オフライン視聴で足すのは **Background Fetch の受け取り**だけ。ブラウザに
 * 預けたダウンロードが終わったら IndexedDB へ移す。配信のキャッシュはしない。
 */

import { version } from "$app/env";
import { assets, immutable } from "$app/manifest";
import { asset, resolve } from "$app/paths";
import { self as worker } from "$app/service-worker";

import {
  clearParts,
  completed,
  kindOf,
  type OfflineVideo,
  ownParts,
  parseFetchId,
  putPart,
  storeResponse,
  videos,
} from "#lib/offline-db.js";
import { reach } from "#lib/reach.js";
import { PART_BYTES, streamParts } from "#lib/stream-parts.js";

/*
 * **接頭辞 (前段のものも込み。server/paths.ts) は SvelteKit が自分の置き場から求める。**
 * Service Worker の中の `$app/paths` は `<接頭辞>/service-worker.js` の置き場を
 * base にするので、`resolve` / `asset` がそのまま接頭辞の下を指す
 */

const CACHE = `denpa-${version}`;
/** 殻だけ。ロゴやサムネイルのような「増えるもの」は入れない。パスは base からの相対で来る */
const SHELL = [
  // 組んだ JS/CSS はルートでも static でもないので型の付いた `resolve` に渡せない。接頭辞だけ借りる
  ...immutable.map((file) => `${resolve("")}${file.path}`),
  ...assets
    .filter((file) => !file.path.endsWith("robots.txt"))
    .map((file) => asset(file.path)),
];
/**
 * オフラインの入口。電波の無いところで開いたとき、どの画面への行き先も
 * これで受ける (下の fetch)。**殻と違って HTML なので、バージョンが変わる**。
 * install のたびに取り直す
 */
const OFFLINE_PAGE = resolve("offline");
/**
 * /offline の画面が始まるときに読むデータ (共通の枠の `+layout.server.ts`。ログイン情報など)。
 * /offline は SSR を切った殻なので、開くたびにこれをサーバへ取得する。
 * キャッシュしないと、電波が無いときにここでエラーになり、真っ白な画面になる。
 * /offline と一緒にキャッシュし、繋がらないときだけ返す
 */
const OFFLINE_DATA = `${OFFLINE_PAGE}/__data.json`;
/**
 * 音 (と MPEG-2) をデコードする WebAssembly (`routes/api/live/mpeg2`。`raw/worker.ts` が読む)。
 * /offline で保存した録画を canvas に描くときに要る。iPhone の Safari は保存した Matroska を `<video>` で
 * 読めないので、/offline は観る画面の互換モードと同じエンジンで描く (`offline/+page.svelte`)。
 * `/api/` は素通しなので、キャッシュしないと電波が無いときに「音声を再生できません」で止まる。
 * 中身はイメージごとに変わる (URL は同じ) ので、/offline と同じく install のたびに取り直し、サーバ優先で返す
 */
const DECODER = ["decoder.mjs", "decoder.wasm"].map(
  (file) => `${resolve("")}api/live/mpeg2/${file}`,
);

/**
 * 画面と /offline のデータをサーバへ取得する。繋がらないと分かっていれば待たず、
 * 返事が無ければ見切る (`#lib/reach.ts`)。
 *
 * iPhone の Safari は機内モードで、取得したものが失敗せずに返事待ちのまま止まることがあり、
 * /offline へ移れずにいつまでも読み込み中になる。見切るのは、端末が繋がっていないと言うとき
 * (すぐ)、または応答のヘッダが 10 秒届かないときだけ。後者で見切ったあとの 5 秒は取得しない
 * (開いた画面、/offline、/offline のデータと続けて取得するので、毎回 10 秒待たせないため)。
 * サーバが遅いだけのときにほかの画面まで開けなくならないよう、短くしてある。
 * 応答が届いたとき、または繋がり直したとき (`online` イベント) は、見切った記憶をすぐ捨てる
 */
const fromNetwork = reach({
  fetch: (request, signal) => fetch(request, { signal }),
  online: () => worker.navigator.onLine,
  wait: 10_000,
  giveUpFor: 5_000,
});
worker.addEventListener("online", () => fromNetwork.reset());

worker.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then(async (cache) => {
      await cache.addAll(SHELL);
      // 入口は無くても殻は使える。デプロイした直後などで取れなければ入れずに進める
      await cache.add(OFFLINE_PAGE).catch(() => {});
      await cache.add(OFFLINE_DATA).catch(() => {});
      // 組んでいない denpa もある (無ければ 404)。/offline で描けないだけなので入れずに進める
      await Promise.all(DECODER.map((url) => cache.add(url).catch(() => {})));
    }),
  );
  void worker.skipWaiting();
});

worker.addEventListener("activate", (event) => {
  // バージョンが変われば古い殻は用済み
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)),
        ),
      )
      .then(() => worker.clients.claim()),
  );
});

worker.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== location.origin) return;
  // デコーダはサーバ優先、繋がらなければキャッシュ (`DECODER`)
  if (DECODER.includes(url.pathname)) {
    event.respondWith(
      fromNetwork(request).catch(
        async () =>
          (await caches.match(url.pathname, { ignoreVary: true })) ??
          Response.error(),
      ),
    );
    return;
  }
  /*
   * ほかの API は素通しする。録画の配信は数十 GB、通知は繋ぎっぱなしの SSE で、
   * どちらもキャッシュに載せると壊れる
   */
  if (url.pathname.startsWith(`${resolve("")}api/`)) return;

  /*
   * 画面への移動は**サーバ優先、繋がらなければオフラインの入口**。
   * 一覧や番組表を古いまま見せない方針はそのままに、電波の無いところでは
   * 真っ白なエラーではなく、端末に保存した録画の一覧を出す
   */
  if (request.mode === "navigate") {
    event.respondWith(
      fromNetwork(request).catch(async () => {
        const page = await caches.match(OFFLINE_PAGE);
        if (page === undefined) return Response.error();
        /*
         * /offline へ移す (その場で /offline の HTML を返さない)。殻は開いた URL の画面として
         * 始まるので、`/` のまま返すと一覧の画面を組もうとしてデータを取得し、エラーになる
         */
        if (url.pathname !== OFFLINE_PAGE)
          return Response.redirect(new URL(OFFLINE_PAGE, location.origin));
        return page;
      }),
    );
    return;
  }

  // /offline のデータはサーバ優先 (ログイン情報が変わる)。繋がらなければキャッシュ
  if (url.pathname === OFFLINE_DATA) {
    event.respondWith(
      fromNetwork(request).catch(
        async () =>
          (await caches.match(OFFLINE_DATA, { ignoreSearch: true })) ??
          Response.error(),
      ),
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((hit) => {
      // 殻はキャッシュから。それ以外は毎回サーバに聞く
      return hit ?? fetch(request);
    }),
  );
});

/* ---------- オフライン視聴: Background Fetch の受け取り ---------- */

/** 画面へ変わったことを伝える。開いていなければ何も起きない (次に開いたとき読む) */
async function tellClients(message: unknown): Promise<void> {
  for (const client of await worker.clients.matchAll())
    client.postMessage(message);
}

/**
 * 通知の宛先の控え。**画面側の控えが無い (先に消された) か、別の試み
 * (やり直したあとに届いた前回の残骸) なら null**。やり直しの控えを
 * 前回の残骸の通知が上書きしないように、印を照合する
 */
async function heldFor(
  event: BackgroundFetchEvent,
): Promise<OfflineVideo | null> {
  const parsed = parseFetchId(event.registration.id);
  if (parsed === null) return null;
  const held = await videos.get(parsed.id);
  if (held === undefined || (held.attempt ?? "") !== parsed.attempt)
    return null;
  return held;
}

/** 失敗として残す (あとでやり直せる) */
async function markFailed(held: OfflineVideo): Promise<void> {
  held.state = "failed";
  await videos.put(held);
  await tellClients({ type: "offline-failed", id: held.id });
}

/** その録画の塊を書く番になってから、まだ「保存中」の控えがあれば渡す */
async function whileSaving(
  event: BackgroundFetchEvent,
  run: (held: OfflineVideo) => Promise<void>,
): Promise<void> {
  const parsed = parseFetchId(event.registration.id);
  if (parsed === null) return;
  await ownParts(parsed.id, async () => {
    const held = await heldFor(event);
    if (held?.state === "downloading") await run(held);
  });
}

/**
 * ブラウザが運び終えた。**結果を IndexedDB へ移して初めて「保存済み」になる。**
 * 動画以外の付属のデータは無い録画もある (404)。取れたぶんだけ持つ。
 *
 * 動画は塊に分けて移し、**大きさが揃ったときだけ「保存済み」にする。** 1 つの Blob で受け取って大きさを
 * 確かめていなかった頃は、中身が空の動画が「保存済み」になった。揃わなければ「保存中」のまま残し、
 * 残りはページが受け取る (`offline.svelte.ts` の `watchRunning`。開いていなければ次に開いたとき)
 */
worker.addEventListener("backgroundfetchsuccess", (event) => {
  event.waitUntil(
    whileSaving(event, async (held) => {
      let video: Response | null = null;
      for (const record of await event.registration.matchAll()) {
        // 1 つ読めなくても他は仕舞う。動画は最後に移す
        try {
          const response = await record.responseReady;
          if (!response.ok) continue;
          if (kindOf(record.request.url) === "video") video = response;
          else await storeResponse(held, record.request.url, response);
        } catch {
          // その 1 つは保存しない
        }
      }
      const got = video === null ? null : await stow(held, video);
      // 移している間に消された・やり直された。行を書き戻さない
      if ((await videos.row(held.id))?.attempt !== held.attempt)
        return clearParts(held.id);
      if (got === null) {
        await videos.put(held);
        await tellClients({ type: "offline-unfinished", id: held.id });
        return;
      }
      await videos.put(completed(held, got));
      await event.updateUI?.({ title: `保存しました: ${held.name}` });
      await tellClients({ type: "offline-saved", id: held.id });
    }),
  );
});

/** 運び終えた動画を塊に分けて移す。最後まで移せなければ null (移せたぶんの塊は残す) */
async function stow(held: OfflineVideo, response: Response) {
  const length = Number(response.headers.get("content-length"));
  const size = held.videoBytes ?? (length > 0 ? length : null);
  if (response.body === null) return null;
  await clearParts(held.id);
  const got = await streamParts(
    response.body,
    PART_BYTES,
    (part, index) => putPart(held.id, index, part),
    null,
    () => {},
  ).catch(() => null);
  if (got === null || got.bytes === 0) return null;
  if (size !== null && got.bytes !== size) return null;
  return { ...got, type: response.headers.get("content-type") ?? "" };
}

/**
 * 失敗と取り消しは同じ扱い。途中まで運んだものは使えない。
 * **控えは消さずに「失敗」として残す。** ネットが遅くて途中で切れたとき、
 * 消してしまうと開き直したときに何も残らず「無かったことになった」ように
 * 見える。残った行から、そのままやり直せる
 */
function drop(event: BackgroundFetchEvent): void {
  event.waitUntil(whileSaving(event, markFailed));
}
worker.addEventListener("backgroundfetchfail", drop);
worker.addEventListener("backgroundfetchabort", drop);

/** ブラウザのダウンロード表示を押したら、保存済みの一覧を開く */
worker.addEventListener("backgroundfetchclick", (event) => {
  event.waitUntil(worker.clients.openWindow(OFFLINE_PAGE));
});

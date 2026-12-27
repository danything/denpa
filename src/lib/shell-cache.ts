/**
 * サービスワーカーが持つキャッシュの扱い (`service-worker/index.ts`)。バージョンごとに 1 つ作り、名前は `denpa-<バージョン>`
 */

/** キャッシュの名前の先頭。同じオリジンにほかのアプリのキャッシュがあることもある (Home Assistant の Ingress) ので、これで見分ける */
export const CACHE_PREFIX = "denpa-";

/**
 * もう使わないキャッシュの名前。**1 つ前のバージョンは残す。** 新しいサービスワーカーは待たずに効くので、
 * 開いたままの画面はまだ前のバージョンで動いている。後から読み込む JS は新しいサーバにはもう無く、キャッシュから返すしかない
 *
 * @param keys `caches.keys()`。作った順に並ぶ
 */
export function staleCaches(keys: string[], current: string): string[] {
  const others = keys.filter(
    (key) => key.startsWith(CACHE_PREFIX) && key !== current,
  );
  return others.slice(0, -1);
}

/** キャッシュから探す。いまのバージョンに無いものだけ、残してある前のバージョンから返す */
export async function heldIn(
  caches: Pick<CacheStorage, "match">,
  current: string,
  request: RequestInfo,
  options: CacheQueryOptions = {},
): Promise<Response | undefined> {
  return (
    (await caches.match(request, { ...options, cacheName: current })) ??
    (await caches.match(request, options))
  );
}

/**
 * 取得したものが本当に /offline の画面とそのデータか。ログインが切れていると、denpa は 401 を返し、
 * 前段の認証はログイン画面へ転送したり、その HTML を 200 で返したりする
 */
export async function isOfflineEntry(
  page: Response,
  data: Response,
): Promise<boolean> {
  if (!page.ok || page.redirected || !data.ok || data.redirected) return false;
  // SvelteKit が組んだ画面だけに付く
  if (page.headers.get("x-sveltekit-page") !== "true") return false;
  const body: unknown = await data
    .clone()
    .json()
    .catch(() => null);
  return (
    typeof body === "object" &&
    body !== null &&
    "type" in body &&
    body.type === "data"
  );
}

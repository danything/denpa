import { describe, expect, test } from "bun:test";

import { heldIn, isOfflineEntry, staleCaches } from "./shell-cache";

describe("古いキャッシュを消す", () => {
  test("1 つ前のバージョンは残し、それより前を消す", () => {
    expect(staleCaches(["denpa-1", "denpa-2", "denpa-3"], "denpa-3")).toEqual([
      "denpa-1",
    ]);
    expect(staleCaches(["denpa-2", "denpa-3"], "denpa-3")).toEqual([]);
    expect(staleCaches(["denpa-3"], "denpa-3")).toEqual([]);
  });

  test("前のバージョンに戻したときは、戻す前のバージョンを残す", () => {
    expect(staleCaches(["denpa-1", "denpa-2"], "denpa-1")).toEqual([]);
  });

  test("同じオリジンにあるほかのアプリのキャッシュは消さない", () => {
    expect(
      staleCaches(["workbox", "denpa-1", "denpa-2", "denpa-3"], "denpa-3"),
    ).toEqual(["denpa-1"]);
  });
});

test("キャッシュは、いまのバージョン、前のバージョンの順に探す", async () => {
  const held: Record<string, Record<string, string>> = {
    "denpa-1": { "/icon.svg": "前", "/old.js": "前" },
    "denpa-2": { "/icon.svg": "いま" },
  };
  // 名前を指定しなければ、作った順に全部から探す (`CacheStorage.match` と同じ)
  const caches = {
    match: async (request: RequestInfo, options?: MultiCacheQueryOptions) => {
      const names =
        options?.cacheName === undefined
          ? Object.keys(held)
          : [options.cacheName];
      for (const name of names) {
        const hit = held[name]?.[request as string];
        if (hit !== undefined) return new Response(hit);
      }
      return undefined;
    },
  };
  const read = async (path: string) =>
    (await heldIn(caches, "denpa-2", path))?.text();
  expect(await read("/icon.svg")).toBe("いま");
  expect(await read("/old.js")).toBe("前");
  expect(await read("/none.js")).toBeUndefined();
});

describe("/offline の画面とデータか", () => {
  const page = (init: ResponseInit = {}) =>
    new Response("<!doctype html>", {
      headers: { "x-sveltekit-page": "true" },
      ...init,
    });
  const data = () => Response.json({ type: "data", nodes: [] });

  test("揃っていればキャッシュしてよく、データは読まれずに残る", async () => {
    const got = data();
    expect(await isOfflineEntry(page(), got)).toBe(true);
    expect(got.bodyUsed).toBe(false);
  });

  test("ログインが切れているときの応答は、どれもキャッシュしない", async () => {
    const denied = () =>
      Response.json({ error: "unauthorized" }, { status: 401 });
    const login = () => new Response("<h1>ログイン</h1>");
    const moved = page();
    Object.defineProperty(moved, "redirected", { value: true });
    expect(await isOfflineEntry(denied(), denied())).toBe(false);
    expect(await isOfflineEntry(login(), login())).toBe(false);
    expect(await isOfflineEntry(moved, data())).toBe(false);
    expect(await isOfflineEntry(page(), login())).toBe(false);
    expect(
      await isOfflineEntry(
        page(),
        Response.json({ type: "redirect", location: "/login" }),
      ),
    ).toBe(false);
  });
});

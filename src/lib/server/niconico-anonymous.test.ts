import { describe, expect, test } from "bun:test";

import { anonymousWatch, hasOfficial, socketUrl } from "./niconico-anonymous";

/** 視聴ページの、読むところだけの形 */
function page(data: unknown): string {
  const props = JSON.stringify(data)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;");
  return `<html><script id="embedded-data" data-props="${props}"></script></html>`;
}

describe("匿名の接続先", () => {
  test("視聴ページに埋め込まれた WebSocket の URL を取り出す", () => {
    const url = "wss://example.test/watch/1?audience_token=a&b=1";
    expect(
      socketUrl(
        page({
          program: { title: '<b>"&quot;' },
          site: { relive: { webSocketUrl: url } },
        }),
      ),
    ).toBe(url);
  });

  test("URL が空・無い・ページの作りが違えば null", () => {
    expect(
      socketUrl(page({ site: { relive: { webSocketUrl: "" } } })),
    ).toBeNull();
    expect(socketUrl(page({ site: {} }))).toBeNull();
    expect(socketUrl(page(null))).toBeNull();
    expect(
      socketUrl('<script id="embedded-data" data-props="{"></script>'),
    ).toBeNull();
    expect(socketUrl("<html></html>")).toBeNull();
  });

  test("公式の実況が無い局は、外へ繋がずに断る", async () => {
    expect(hasOfficial("jk1")).toBe(true);
    expect(hasOfficial("jk141")).toBe(false);
    expect(await anonymousWatch("jk141")).toMatchObject({ status: 404 });
  });
});

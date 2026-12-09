import { describe, expect, mock, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { config } = await import("#lib/server/config.js");
config.dbPath = join(
  mkdtempSync(join(tmpdir(), "denpa-kakolog-route-")),
  "denpa.db",
);

/** hub の返事。テストごとに替える */
let reply = () => new Response("{}");
mock.module("#lib/server/jikkyo-hub.js", () => ({
  hubFetch: async () => reply(),
}));

const { store } = await import("#lib/server/settings.js");
const { GET } = await import("./+server");
store("jikkyo", "true");

/** 返事か、`error()` が送出した状態コード */
async function call(): Promise<Response | number> {
  const url = new URL(
    "http://denpa.test/api/jikkyo/kakolog?channel=jk1&from=0&to=60000",
  );
  try {
    return await GET({ url } as Parameters<typeof GET>[0]);
  } catch (failure) {
    return (failure as { status: number }).status;
  }
}

describe("録画の実況のコメントの中継", () => {
  test("hub の返事をそのまま返す", async () => {
    reply = () => Response.json({ comments: [], complete: true });
    const res = (await call()) as Response;
    expect(await res.json()).toEqual({ comments: [], complete: true });
  });

  test("hub が JSON でない本文を返したら 503", async () => {
    reply = () => new Response("<html>", { status: 200 });
    expect(await call()).toBe(503);
  });

  test("hub がエラーを返したら 503", async () => {
    reply = () => new Response("", { status: 502 });
    expect(await call()).toBe(503);
  });
});

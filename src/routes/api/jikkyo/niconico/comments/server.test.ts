import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { config } = await import("#lib/server/config.js");
config.dbPath = join(
  mkdtempSync(join(tmpdir(), "denpa-niconico-comments-")),
  "denpa.db",
);

/** hub に送ったもの。`hub` はテストごとに替える */
let sent: Record<string, unknown>[] = [];
let hub: () => Promise<Response> = async () => Response.json({ id: "a" });
mock.module("#lib/server/jikkyo-hub.js", () => ({
  AUTHOR_COOKIE: "denpa_jikkyo",
  authorId: () => "A".repeat(22),
  newAuthorKey: () => "key",
  hubFetch: async (_path: string, init: (token: string) => RequestInit) => {
    sent.push(JSON.parse(String(init("token").body)));
    return hub();
  },
}));

const { store } = await import("#lib/server/settings.js");
const { niconicoLive } = await import("#lib/server/niconico-live.js");
const { POST } = await import("./+server");
const official = spyOn(niconicoLive, "post");

async function call(): Promise<unknown> {
  const url = new URL("http://denpa.test/api/jikkyo/niconico/comments");
  const res = await POST({
    url,
    request: new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channel: "jk1", text: " わこつ " }),
    }),
    locals: {},
    cookies: { get: () => "key", set: () => {} },
  } as unknown as Parameters<typeof POST>[0]);
  return res.json();
}

beforeEach(() => {
  store("jikkyo", "true");
  sent = [];
  hub = async () => Response.json({ id: "a" });
});

describe("公式の実況に書き込む", () => {
  test("書けたら、保存だけの印を付けて hub にも送る", async () => {
    official.mockResolvedValue("sent");
    expect(await call()).toEqual({ result: "sent" });
    expect(sent).toMatchObject([{ text: "わこつ", official: true }]);
  });

  test("公式に書けなければ hub に送らない", async () => {
    official.mockResolvedValue("rejected");
    expect(await call()).toEqual({ result: "rejected" });
    expect(sent).toEqual([]);
  });

  test("hub に送れなくても、書けた結果は変えない", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    official.mockResolvedValue("sent");
    hub = () => Promise.reject(new Error("down"));
    expect(await call()).toEqual({ result: "sent" });
    hub = async () => new Response("", { status: 403 });
    expect(await call()).toEqual({ result: "sent" });
    await Bun.sleep(0);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

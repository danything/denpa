import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { config } = await import("#lib/server/config.js");
config.dbPath = join(
  mkdtempSync(join(tmpdir(), "denpa-feed-route-")),
  "denpa.db",
);
const { store } = await import("#lib/server/settings.js");
const { jikkyoLive } = await import("#lib/server/jikkyo-live.js");
const { niconicoLive } = await import("#lib/server/niconico-live.js");
const { POST } = await import("./+server");

/** hub の `feed` の代わり。`ms` 後に繋がる。止められたら、その時の状態ですぐ返す */
function hubAfter(ms: number) {
  return spyOn(jikkyoLive, "feed").mockImplementation(
    (_channel, _after, _epoch, signal) =>
      new Promise((resolve) => {
        const done = (hub: "up" | "down") =>
          resolve({
            epoch: jikkyoLive.epoch,
            seq: 1,
            hub,
            nx: "up",
            comments: [],
          });
        setTimeout(() => done("up"), ms);
        signal?.addEventListener("abort", () => done("down"));
      }),
  );
}

async function call(body: Record<string, unknown>): Promise<{ hub: string }> {
  const request = new Request("http://denpa.test/api/jikkyo/feed", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ channel: "jk1", official: {}, ...body }),
  });
  const res = await POST({ request } as Parameters<typeof POST>[0]);
  return (await res.json()) as { hub: string };
}

describe("公式のコメントと 1 本で受けるとき", () => {
  const official = () =>
    spyOn(niconicoLive, "feed").mockResolvedValue({
      epoch: "e",
      state: "connecting",
      since: null,
      now: 0,
      seq: 0,
      comments: [],
    });
  const spies: { mockRestore: () => void }[] = [];
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  test("初めての呼び出しは、公式が先に返しても hub に繋がるのを待つ", async () => {
    store("jikkyo", "true");
    spies.push(hubAfter(20), official());
    expect((await call({})).hub).toBe("up");
  });

  test("続きの呼び出しは、公式が先に返したら hub を待たない", async () => {
    store("jikkyo", "true");
    spies.push(hubAfter(5_000), official());
    expect((await call({ after: 1, epoch: jikkyoLive.epoch })).hub).toBe(
      "down",
    );
  });
});

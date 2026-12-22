import { describe, expect, test } from "bun:test";

import { GoneError, type PartStore, receiveVideo } from "./offline-receive";

const video = Uint8Array.from({ length: 1000 }, (_, i) => i % 251);

function memory() {
  const parts: Blob[] = [];
  const store: PartStore = {
    held: async () => ({
      parts: parts.length,
      bytes: parts.reduce((sum, part) => sum + part.size, 0),
    }),
    put: async (index, part) => {
      expect(index).toBe(parts.length);
      parts.push(part);
    },
    clear: async () => {
      parts.length = 0;
    },
  };
  const bytes = async () => new Uint8Array(await new Blob(parts).arrayBuffer());
  return { store, bytes };
}

/** `cut` バイト送ったところで切れる (`end` は正常に閉じる) サーバ。Range に答える */
function server(
  source: Uint8Array,
  cuts: { at: number; how: "end" | "error" }[],
) {
  const ranges: (string | null)[] = [];
  const request = async (_url: string, init: RequestInit) => {
    const range = new Headers(init.headers).get("range");
    ranges.push(range);
    const from = Number(/^bytes=(\d+)-$/.exec(range ?? "")?.[1] ?? 0);
    const cut = cuts.shift();
    const rest = source.subarray(from);
    const sent = cut === undefined ? rest : rest.subarray(0, cut.at);
    let given = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!given && sent.length > 0) {
          given = true;
          controller.enqueue(sent);
        } else if (cut?.how === "error") controller.error(new Error("切れた"));
        else controller.close();
      },
    });
    return new Response(body, {
      status: range === null ? 200 : 206,
      headers: {
        "content-type": "video/x-matroska",
        ...(range === null
          ? { "content-length": String(source.length) }
          : {
              "content-range": `bytes ${from}-${source.length - 1}/${source.length}`,
            }),
      },
    });
  };
  return { request, ranges };
}

function run(
  store: PartStore,
  fetch: (url: string, init: RequestInit) => Promise<Response>,
  more: Partial<Parameters<typeof receiveVideo>[0]> = {},
) {
  return receiveVideo({
    url: "/file",
    signal: new AbortController().signal,
    store,
    size: null,
    onProgress: () => {},
    onWaiting: () => {},
    wait: async () => {},
    fetch,
    ...more,
  });
}

describe("端末に保存する動画を受け取る (receiveVideo)", () => {
  test("途切れたら、受け取ったところの次からリクエストして 1 本にする", async () => {
    const { store, bytes } = memory();
    const { request, ranges } = server(video, [
      { at: 300, how: "error" },
      { at: 200, how: "end" },
    ]);
    const got = await run(store, request);
    expect(ranges).toEqual([null, "bytes=300-", "bytes=500-"]);
    expect(got).toEqual({ parts: 3, bytes: 1000, type: "video/x-matroska" });
    expect(await bytes()).toEqual(video);
  });

  test("前に受け取ったぶんがあれば、そこから始める。揃っていればリクエストしない", async () => {
    const { store, bytes } = memory();
    await store.put(0, new Blob([video.slice(0, 400)]));
    const first = server(video, []);
    const told: number[] = [];
    await run(store, first.request, {
      size: 1000,
      onProgress: (progress) => told.push(progress),
    });
    expect(first.ranges).toEqual(["bytes=400-"]);
    expect(told).toEqual([1]);
    expect(await bytes()).toEqual(video);
    const again = server(video, []);
    await run(store, again.request, { size: 1000 });
    expect(again.ranges).toEqual([]);
  });

  test("空の返事を受け取り終えたことにしない。続けば諦める", async () => {
    const { store } = memory();
    const { request, ranges } = server(
      video,
      Array.from({ length: 20 }, () => ({ at: 0, how: "end" as const })),
    );
    await expect(run(store, request)).rejects.toThrow("途中で終わりました");
    expect(ranges.length).toBe(7);
    expect((await store.held()).bytes).toBe(0);
  });

  test("大きさが分からなくても、空の返事は受け取り終えたことにしない", async () => {
    const { store } = memory();
    const empty = async () => new Response(new Blob([]).stream());
    await expect(run(store, empty)).rejects.toThrow("途中で終わりました");
  });

  test("途中で録画が変わったら、前のぶんを捨てて初めから受け取る", async () => {
    const { store, bytes } = memory();
    await store.put(0, new Blob([new Uint8Array(400)]));
    const { request, ranges } = server(video, []);
    await run(store, request, { size: 2000 });
    expect(ranges).toEqual(["bytes=400-", null]);
    expect(await bytes()).toEqual(video);
  });

  test("測った大きさより長い録画が届いたら、測り直して初めから受け取る", async () => {
    const { store, bytes } = memory();
    let tries = 0;
    // 大きさを書かない返事 (間に入るものが外した)
    const request = async () => {
      tries += 1;
      return new Response(new Blob([video]).stream());
    };
    await run(store, request, { size: 600 });
    expect(tries).toBe(2);
    expect(await bytes()).toEqual(video);
  });

  test("Range に答えないサーバなら、初めから受け取る", async () => {
    const { store, bytes } = memory();
    await store.put(0, new Blob([video.slice(0, 400)]));
    await run(
      store,
      async () =>
        new Response(new Blob([video]).stream(), {
          headers: { "content-length": "1000" },
        }),
      { size: 1000 },
    );
    expect(await bytes()).toEqual(video);
  });

  test("繋がらない間は諦めずに待つ", async () => {
    const { store, bytes } = memory();
    const { request } = server(video, []);
    let tries = 0;
    const waiting: boolean[] = [];
    await run(
      store,
      (url, init) =>
        ++tries <= 30
          ? Promise.reject(new TypeError("Failed to fetch"))
          : request(url, init),
      { onWaiting: (on) => waiting.push(on) },
    );
    expect(tries).toBe(31);
    expect(waiting.at(0)).toBe(true);
    expect(waiting.at(-1)).toBe(false);
    expect(await bytes()).toEqual(video);
  });

  test("届かなくなった接続は切って、続きをリクエストする", async () => {
    const { store, bytes } = memory();
    const { request } = server(video, []);
    let first = true;
    await run(
      store,
      (url, init) => {
        if (!first) return request(url, init);
        first = false;
        // 300 バイト送って黙る
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(video.slice(0, 300));
            init.signal!.addEventListener("abort", () =>
              controller.error(init.signal!.reason),
            );
          },
        });
        return Promise.resolve(
          new Response(body, { headers: { "content-length": "1000" } }),
        );
      },
      { stallMs: 20 },
    );
    expect(await bytes()).toEqual(video);
  });

  test("録画がもう無ければ、すぐ諦める", async () => {
    let tries = 0;
    const gone = async () => {
      tries += 1;
      return new Response(null, { status: 404 });
    };
    await expect(run(memory().store, gone)).rejects.toBeInstanceOf(GoneError);
    expect(tries).toBe(1);
  });

  test("取り消したら止まり、その先は書かない", async () => {
    const { store } = memory();
    const control = new AbortController();
    const { request } = server(video, [{ at: 300, how: "error" }]);
    const going = run(store, request, {
      signal: control.signal,
      wait: async () => control.abort(new Error("取り消し")),
    });
    await expect(going).rejects.toThrow("取り消し");
    expect((await store.held()).bytes).toBe(300);
  });
});

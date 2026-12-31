import { describe, expect, test } from "bun:test";

import { windowed, windowRead } from "./stream-window";

const id = (n: number): string => n.toString(16).padStart(32, "0");

/** 10 バイトずつ、`count` 個出す。`pulled` は読まれた数 */
function source(count = Number.POSITIVE_INFINITY) {
  const state = { pulled: 0, canceled: false };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (state.pulled >= count) controller.close();
        else {
          state.pulled++;
          controller.enqueue(new Uint8Array(10));
        }
      },
      cancel() {
        state.canceled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { state, response: new Response(body, { headers: { "X-A": "b" } }) };
}

/** 次の 1 つ。止まっていれば "held" */
async function next(read: Promise<unknown>): Promise<unknown> {
  return Promise.race([read, Bun.sleep(30).then(() => "held")]);
}

describe("画面が処理したぶんだけ先を送る", () => {
  test("処理されていないぶんが上限に達したら止まり、知らされたら続ける", async () => {
    const { state, response } = source();
    const out = windowed(response, id(1), 30);
    expect(out.headers.get("X-A")).toBe("b");
    const reader = out.body!.getReader();
    for (let i = 0; i < 3; i++) await reader.read();
    const waiting = reader.read();
    expect(await next(waiting)).toBe("held");
    expect(state.pulled).toBe(3);
    expect(windowRead(id(1), 10)).toBe(true);
    expect(await next(waiting)).toMatchObject({ done: false });
    // 前の知らせが遅れて届いても戻さない
    const again = reader.read();
    windowRead(id(1), 5);
    expect(await next(again)).toBe("held");
    windowRead(id(1), 20);
    expect(await next(again)).toMatchObject({ done: false });
    await reader.cancel();
  });

  test("届いていないと知らされたら少しだけ先を送り、また止まる", async () => {
    const { response } = source();
    const reader = windowed(response, id(5), 10).body!.getReader();
    await reader.read();
    const waiting = reader.read();
    expect(await next(waiting)).toBe("held");
    expect(windowRead(id(5), 0, true)).toBe(true);
    expect(await next(waiting)).toMatchObject({ done: false });
    // 上限のほかに送るのは 256 KB まで
    let more = 1;
    while ((await next(reader.read())) !== "held") more++;
    expect(more).toBe(Math.ceil((256 * 1024) / 10));
    await reader.cancel();
  });

  test("止めている間に閉じられたら、元のストリームも閉じて忘れる", async () => {
    const { state, response } = source();
    const reader = windowed(response, id(2), 10).body!.getReader();
    await reader.read();
    const waiting = reader.read();
    expect(await next(waiting)).toBe("held");
    await reader.cancel();
    expect(state.canceled).toBe(true);
    expect(windowRead(id(2), 10)).toBe(false);
  });

  test("最後まで送ったら忘れる。値が無い・形式の違う値なら止めない", async () => {
    const ended = windowed(source(2).response, id(3), 1000);
    expect((await ended.arrayBuffer()).byteLength).toBe(20);
    expect(windowRead(id(3), 1)).toBe(false);
    for (const wrong of [null, "", "x"]) {
      const { response } = source();
      expect(windowed(response, wrong, 10)).toBe(response);
    }
  });

  test("HTTP で繋いだ相手が切れたら、送るのを止めている間でも元のストリームを閉じる", async () => {
    const { state, response } = source();
    const server = Bun.serve({
      port: 0,
      fetch: () => windowed(response, id(4), 30),
    });
    const abort = new AbortController();
    const got = await fetch(server.url, { signal: abort.signal });
    await got.body!.getReader().read();
    await Bun.sleep(50);
    expect(state.pulled).toBe(3);
    abort.abort();
    for (let i = 0; i < 40 && !state.canceled; i++) await Bun.sleep(25);
    expect(state.canceled).toBe(true);
    await server.stop(true);
  });
});

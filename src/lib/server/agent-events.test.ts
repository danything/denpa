import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

import { agentDownSince, blocks, listen, parseBlock } from "./agent-events";
import { primaryAgent } from "./agents";
import { config } from "./config";
import { fakeAgentUrl, serveFakeAgent } from "./fake-agent";

const realAgent = config.agentUrl;
const realData = config.dataDir;
const realDb = config.dbPath;
const dir = mkdtempSync(`${tmpdir()}/agent-events-`);
config.dataDir = dir;
config.dbPath = `${dir}/denpa.db`;
afterAll(() => {
  config.agentUrl = realAgent;
  config.dataDir = realData;
  config.dbPath = realDb;
  rmSync(dir, { recursive: true, force: true });
});

describe("エージェントの通知", () => {
  test("event の名前を取り出す", () => {
    expect(parseBlock("event: tuners\ndata: {}")).toEqual({
      name: "tuners",
      data: {},
    });
  });

  test("data を JSON として読み、何行かあれば改行でつなぐ", () => {
    expect(
      parseBlock('event: fault\ndata: {"at":1,"text":"溢れました"}'),
    ).toEqual({ name: "fault", data: { at: 1, text: "溢れました" } });
    expect(parseBlock('event: fault\ndata: {"a":\ndata: 1}')).toEqual({
      name: "fault",
      data: { a: 1 },
    });
  });

  test("data が無くても名前だけで通す", () => {
    expect(parseBlock("event: channels")).toEqual({
      name: "channels",
      data: null,
    });
  });

  test("data が壊れていても名前は活かす", () => {
    // 想定していない形式が来ても、聞くのをやめてしまうより名前だけでも読み取るほうがいい
    expect(parseBlock("event: scan\ndata: {壊れている")).toEqual({
      name: "scan",
      data: null,
    });
  });

  test("コメントや心拍だけのブロックは捨てる", () => {
    expect(parseBlock(":heartbeat")).toBeNull();
    expect(parseBlock('data: {"a":1}')).toBeNull();
  });

  function streamOf(...parts: string[]): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(encoder.encode(part));
        controller.close();
      },
    });
  }

  test("空行で区切って渡す", async () => {
    const got: string[] = [];
    for await (const block of blocks(
      streamOf("event: a\ndata: 1\n\nevent: b\ndata: 2\n\n"),
    ))
      got.push(block);
    expect(got).toEqual(["event: a\ndata: 1", "event: b\ndata: 2"]);
  });

  test("途中で切れたブロックは次の分と繋ぐ", async () => {
    // TCP の切れ目はイベントの切れ目と関係が無い。持ち越さないと 1 件落ちる
    const got: string[] = [];
    for await (const block of blocks(
      streamOf("event: chan", "nels\ndata: {}\n\n"),
    ))
      got.push(block);
    expect(got).toEqual(["event: channels\ndata: {}"]);
  });

  test("区切りの来ていない残りは渡さない", async () => {
    const got: string[] = [];
    for await (const block of blocks(streamOf("event: a\ndata: 1")))
      got.push(block);
    expect(got).toEqual([]);
  });
});

describe("listen", () => {
  /** 購読が始まるまで待ち、それまでの `onReachable` の呼び出しを返す */
  async function subscribe(downAt: number | null): Promise<boolean[]> {
    const server = serveFakeAgent(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode("event: tuners\ndata: {}\n\n"),
              );
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        ),
    );
    config.agentUrl = fakeAgentUrl(server.port!);
    const agent = primaryAgent();
    const reachable: boolean[] = [];
    let stop = () => {};
    try {
      await new Promise<void>((resolve) => {
        stop = listen(
          agent,
          () => {},
          (up) => reachable.push(up),
          resolve,
          downAt,
        );
        // 繋がるまでは、繋がらなくなった時刻を引き継ぐ
        expect(agentDownSince(agent.id)).toBe(downAt);
      });
      expect(agentDownSince(agent.id)).toBeNull();
      return reachable;
    } finally {
      stop();
      server.stop(true);
    }
  }

  test("繋がらないと知らせたあとに付け替えたエージェントは、繋がったら知らせる", async () => {
    expect(await subscribe(1000)).toEqual([true]);
  });

  test("起動してすぐ繋がったときは知らせない", async () => {
    expect(await subscribe(null)).toEqual([]);
  });
});

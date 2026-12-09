import { describe, expect, test } from "bun:test";

import { blocks, parseBlock } from "./agent-events";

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

import { expect, spyOn, test } from "bun:test";

import { CHANNEL } from "#lib/live.js";

import { Connection } from "./ws";

/** 縮めるかどうかは bun へ渡す指定で決まる (`server.js` の `perMessageDeflate`) */
test("データ放送だけを縮めて送る", () => {
  const sent: [number | undefined, boolean | undefined][] = [];
  const connection = new Connection({
    getBufferedAmount: () => 0,
    sendBinary: (out: Uint8Array, compress?: boolean) => {
      sent.push([out[0], compress]);
    },
  } as never);
  const kinds = Object.values(CHANNEL);
  for (const kind of kinds) connection.send(kind, 0n, new Uint8Array(4));
  expect(sent).toEqual(kinds.map((kind) => [kind, kind === CHANNEL.data]));
});

test("指示を処理できなければ、接続を切らずに理由をログに出力する。読めない指示は何も出力しない", () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const connection = new Connection({} as never);
    connection.onmessage = () => {
      throw new Error("database is locked");
    };
    connection.receive("{");
    connection.receive("1");
    expect(log).not.toHaveBeenCalled();
    connection.receive('{"type":"tune"}');
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]?.[0])).toContain("database is locked");
  } finally {
    log.mockRestore();
  }
});

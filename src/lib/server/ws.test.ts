import { expect, test } from "bun:test";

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

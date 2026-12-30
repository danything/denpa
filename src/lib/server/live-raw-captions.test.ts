import { afterAll, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  captionDescriptors,
  packetize,
  patSection,
  programMap,
  stream,
} from "@danything/arib/synth";

import { CHANNEL } from "#lib/live.js";

/**
 * **放送のままのライブは、字幕を写す ffmpeg を起動できなくても映像を流し続ける** (`live.ts` の `Session.runRaw`・`captions`)。
 *
 * 画面の WebSocket の代わりに `Connection` に偽のソケットを渡し、選局は `./tuner` の `openWhenFree` を差し替えて、
 * 字幕のある局の TS を流す。ffmpeg は無いパスを指す。DB は一時ファイルへ
 */
const dir = mkdtempSync(join(tmpdir(), "denpa-live-raw-captions-"));
const { config } = await import("./config");
const realFfmpeg = config.ffmpeg;
config.dbPath = join(dir, "denpa.db");
config.ffmpeg = join(dir, "no-such-ffmpeg");
afterAll(() => {
  config.ffmpeg = realFfmpeg;
  rmSync(dir, { recursive: true, force: true });
});

const PROGRAM = 1032;
const SERVICE = 4 * 100000 + PROGRAM;
const PMT_PID = 0x1f0;
const VIDEO_PID = 0x100;
const ts = stream(
  packetize(0, patSection([[PROGRAM, PMT_PID]])),
  packetize(
    PMT_PID,
    programMap(PROGRAM, VIDEO_PID, [
      [0x02, VIDEO_PID],
      [0x06, 0x130, captionDescriptors()],
    ]),
  ),
  packetize(VIDEO_PID, new Uint8Array(100)),
);

const actualTuner = await import("./tuner");
mock.module("./tuner", () => ({
  ...actualTuner,
  openWhenFree: async (
    _type: string,
    _places: unknown,
    signal: AbortSignal,
  ) => ({
    stream: new ReadableStream<Uint8Array>({
      async pull(controller) {
        await Bun.sleep(5);
        if (signal.aborted) controller.close();
        else controller.enqueue(ts.slice());
      },
    }),
    place: { agent: 1, channel: "T27" },
  }),
  tunersOf: async () => [],
}));

const { now, orm } = await import("./db");
const { services } = await import("./schema");
const { placeServices } = await import("./fake-channels");
const { attend } = await import("./live");
const { Connection } = await import("./ws");

orm()
  .insert(services)
  .values({
    id: SERVICE,
    service_id: PROGRAM,
    network_id: 4,
    name: "テスト局",
    type: "GR",
    service_type: 1,
    updated_at: now(),
  })
  .run();
placeServices([{ id: SERVICE, channel: "T27" }]);

describe("放送のままのライブの字幕", () => {
  test("字幕を写す ffmpeg を起動できなくても、映像を流し続ける", async () => {
    let chunks = 0;
    const ends: string[] = [];
    const socket = {
      getBufferedAmount: () => 0,
      sendBinary: (out: Uint8Array) => {
        if (out[0] === CHANNEL.rawTs) chunks++;
        if (out[0] !== CHANNEL.control) return;
        const { type } = JSON.parse(
          new TextDecoder().decode(out.subarray(9)),
        ) as { type: string };
        if (type === "lost" || type === "error") ends.push(type);
      },
    };
    const connection = new Connection(socket as never);
    attend(connection);
    connection.onmessage?.({
      type: "tune",
      channelType: "GR",
      channel: "T27",
      serviceId: SERVICE,
      codec: "h264",
      raw: true,
    });
    const deadline = Date.now() + 4_000;
    while (chunks < 10 && ends.length === 0 && Date.now() < deadline)
      await Bun.sleep(10);
    connection.finish();
    expect(ends).toEqual([]);
    expect(chunks).toBeGreaterThanOrEqual(10);
  });
});

import { afterAll, describe, expect, mock, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DUAL_MONO } from "#lib/arib.js";
import { CHANNEL, type Notice } from "#lib/live.js";

/**
 * **4K の局 (MMT/TLV) のライブと追っかけで選べる音声** (`live.ts` の `uhdTracks`)。1 本目だけで、エンコードするときは
 * デュアルモノの左右を選べ、放送の HEVC の詰め替えでは選べない。
 *
 * 番組と録画の音声は、デュアルモノと 2 本目のステレオ。選局は何も流さず、ffmpeg は起きたまま何も出さない偽物。
 * その場で変換する本数の枠は `room` 本。DB は一時ファイルへ
 */
const dir = mkdtempSync(join(tmpdir(), "denpa-live-uhd-audio-"));
const ffmpeg = join(dir, "ffmpeg");
writeFileSync(ffmpeg, "#!/bin/sh\nexec sleep 60\n");
chmodSync(ffmpeg, 0o755);
const mmts = join(dir, "a.mmts");
writeFileSync(mmts, new Uint8Array(4096));
const { config } = await import("./config");
config.dbPath = join(dir, "denpa.db");
config.ffmpeg = ffmpeg;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let tunes = 0;
const actualTuner = await import("./tuner");
mock.module("./tuner", () => ({
  ...actualTuner,
  openWhenFree: async (
    _type: string,
    _places: unknown,
    signal: AbortSignal,
  ) => {
    tunes++;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        signal.addEventListener("abort", () => controller.close());
      },
    });
    return { stream, place: { agent: 1, channel: "QC44" } };
  },
  tunersOf: async () => [],
}));

let room = 1;
const actualTranscode = await import("./transcode");
mock.module("./transcode", () => ({
  ...actualTranscode,
  transcodeRoom: () => room,
}));

const { now, orm } = await import("./db");
const { programs, recordings, services } = await import("./schema");
const { placeServices } = await import("./fake-channels");
const { attend } = await import("./live");
const { Connection } = await import("./ws");

const PROGRAM = 301;
const SERVICE = (0x10000 + 0x0004) * 100000 + PROGRAM;
const audios = [{ componentType: DUAL_MONO }, { componentType: 3 }];
const at = now();
orm()
  .insert(services)
  .values({
    id: SERVICE,
    service_id: PROGRAM,
    network_id: 0x0004,
    name: "ケーブル 4K",
    type: "CATV",
    service_type: 1,
    transport: "tlv",
    updated_at: at,
  })
  .run();
placeServices([{ id: SERVICE, channel: "QC44" }]);
const span = { start_at: at - 60_000, end_at: at + 3_600_000 };
orm()
  .insert(programs)
  .values({
    id: 1,
    service_id: SERVICE,
    network_id: 0x0004,
    event_id: 1,
    ...span,
    audios,
    updated_at: at,
  })
  .run();
orm()
  .insert(recordings)
  .values({
    id: 1,
    service_id: SERVICE,
    name: "番組",
    ...span,
    finished_at: at,
    created_at: at - 60_000,
    updated_at: at,
    ts_path: mmts,
    audios,
  })
  .run();

/** 指示を送り、それに答えた `tuned` の形式と音声を返す */
function viewer() {
  let tuned: Extract<Notice, { type: "tuned" }> | null = null;
  const socket = {
    getBufferedAmount: () => 0,
    sendBinary: (out: Uint8Array) => {
      if (out[0] !== CHANNEL.control) return;
      const notice = JSON.parse(
        new TextDecoder().decode(out.subarray(9)),
      ) as Notice;
      if (notice.type === "tuned") tuned ??= notice;
    },
  };
  const connection = new Connection(socket as never);
  attend(connection);
  return {
    ask: (message: Record<string, unknown>) => {
      tuned = null;
      connection.onmessage?.({
        channelType: "CATV",
        channel: "QC44",
        serviceId: SERVICE,
        recordingId: 1,
        at: 0,
        broadcast: "hevc",
        playable: ["hevc", "h264"],
        ...message,
      });
      const answer = tuned as Extract<Notice, { type: "tuned" }> | null;
      return {
        codec: answer?.codec,
        rung: answer?.rung,
        audio: answer?.audio,
        audios: answer?.audios.map((track) => track.id),
      };
    },
    leave: () => connection.finish(),
  };
}

const SIDES = ["0:main", "0:sub", "0:both"];

describe("4K の局で選べる音声", () => {
  test("ライブの詰め替えでは選べず、段を下げてエンコードすればデュアルモノの左右を選べる", () => {
    const a = viewer();
    expect(a.ask({ type: "tune", codec: "hevc", rung: 0 })).toEqual({
      codec: "hevc",
      rung: 0,
      audio: "0:both",
      audios: ["0:both"],
    });
    expect(a.ask({ type: "tune", codec: "hevc", rung: 1 })).toEqual({
      codec: "h264",
      rung: 1,
      audio: "0:main",
      audios: SIDES,
    });
    a.leave();
  });

  test("段を下げる枠が空かなければ、今の詰め替えにも、今の段にも、選局し直さずに留まる", () => {
    const a = viewer();
    a.ask({ type: "tune", codec: "hevc", rung: 0 });
    room = 0;
    let before = tunes;
    expect(a.ask({ type: "tune", codec: "hevc", rung: 1 })).toMatchObject({
      codec: "hevc",
      rung: 0,
      audios: ["0:both"],
    });
    expect(tunes).toBe(before);

    room = 1;
    a.ask({ type: "tune", codec: "hevc", rung: 1 });
    room = 0;
    before = tunes;
    expect(a.ask({ type: "tune", codec: "hevc", rung: 2 })).toMatchObject({
      codec: "h264",
      rung: 1,
      audios: SIDES,
    });
    expect(tunes).toBe(before);
    room = 1;
    a.leave();
  });

  test("追っかけも 1 本目だけ。録画に無い 2 本目を ffmpeg に指定しない", () => {
    const a = viewer();
    expect(a.ask({ type: "chase", codec: "h264", audio: "1:both" })).toEqual({
      codec: "h264",
      rung: 0,
      audio: "0:main",
      audios: SIDES,
    });
    expect(a.ask({ type: "chase", codec: "hevc" })).toEqual({
      codec: "hevc",
      rung: 0,
      audio: "0:both",
      audios: ["0:both"],
    });
    a.leave();
  });
});

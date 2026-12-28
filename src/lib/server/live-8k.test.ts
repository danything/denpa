import { afterAll, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SynthMmtAv } from "@danything/arib/synth-mmt-av";

import { BROADCAST_HEVC, CHANNEL } from "#lib/live.js";
import { readInit } from "#lib/ts/fmp4.js";

/**
 * **8K の局のライブは、詰め替えた映像の型を init の前に答え直す** (`live.ts` の `Session.learnVideo`)。
 *
 * 画面の WebSocket の代わりに `Connection` に偽のソケットを渡し、選局は `./tuner` の `openWhenFree` を差し替えて、偽の放送の
 * MMT/TLV を流す。8K の局は、素材の SPS の level だけを Level 6.1 に書き換えたもの (画素は 64x64 のまま)。DB は一時ファイルへ
 */
const dir = mkdtempSync(join(tmpdir(), "denpa-live-8k-"));
const { config } = await import("./config");
config.dbPath = join(dir, "denpa.db");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const PROGRAM = 301;
const UHD_4K = (0x10000 + 0x0004) * 100000 + PROGRAM;
const UHD_8K = (0x10000 + 0x0005) * 100000 + PROGRAM;

/** VPS・SPS の制約フラグから general_level_idc まで (Level 1)。最後の 1 バイトが level */
const LEVEL = [0x90, 0, 0, 3, 0, 0, 3, 0, 30];

/** level を Level 6.1 (183) に書き換える */
function raise(data: Uint8Array): Uint8Array {
  const out = data.slice();
  for (let at = 0; at + LEVEL.length <= out.length; at++)
    if (LEVEL.every((byte, i) => out[at + i] === byte))
      out[at + LEVEL.length - 1] = 183;
  return out;
}

const actualTuner = await import("./tuner");
mock.module("./tuner", () => ({
  ...actualTuner,
  openWhenFree: async (
    _type: string,
    places: { channel: string }[],
    signal: AbortSignal,
  ) => {
    const channel = places[0]?.channel ?? "";
    const av = new SynthMmtAv({
      serviceId: PROGRAM,
      mptPacketId: 0x9000,
      startMs: Date.UTC(2026, 11, 28),
    });
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await Bun.sleep(5);
        if (signal.aborted) controller.close();
        else
          controller.enqueue(channel === "QC48" ? raise(av.next()) : av.next());
      },
    });
    return { stream, place: { agent: 1, channel } };
  },
  tunersOf: async () => [],
}));

const { now, orm } = await import("./db");
const { services } = await import("./schema");
const { placeServices } = await import("./fake-channels");
const { attend } = await import("./live");
const { Connection } = await import("./ws");

for (const [id, network] of [
  [UHD_4K, 4],
  [UHD_8K, 5],
] as const)
  orm()
    .insert(services)
    .values({
      id,
      service_id: PROGRAM,
      network_id: network,
      name: "ケーブル",
      type: "CATV",
      service_type: 1,
      transport: "tlv",
      updated_at: now(),
    })
    .run();
placeServices([
  { id: UHD_4K, channel: "QC44" },
  { id: UHD_8K, channel: "QC48" },
]);

/** 届いた `tuned` の codecs と、init の映像の codec を、届いた順に並べる。`media` は最初の 1 つだけ */
function viewer() {
  const got: string[] = [];
  const socket = {
    getBufferedAmount: () => 0,
    sendBinary: (out: Uint8Array) => {
      const body = out.slice(9);
      if (out[0] === CHANNEL.control) {
        const notice = JSON.parse(new TextDecoder().decode(body)) as {
          type: string;
          codecs?: string;
          broadcast?: string;
        };
        if (notice.type === "tuned") got.push(notice.codecs ?? "");
        if (notice.type === "error") got.push(JSON.stringify(notice));
      } else if (out[0] === CHANNEL.videoInit)
        got.push(readInit(body).find((t) => t.kind === "video")?.codec ?? "");
      else if (out[0] === CHANNEL.videoMedia && got.at(-1) !== "media")
        got.push("media");
    },
  };
  const connection = new Connection(socket as never);
  attend(connection);
  return {
    got,
    open: (serviceId: number, channel: string) =>
      connection.onmessage?.({
        type: "tune",
        channelType: "CATV",
        channel,
        serviceId,
        codec: "hevc",
        broadcast: "hevc",
        rung: 0,
        playable: ["hevc", "h264"],
      }),
    leave: () => connection.finish(),
  };
}

async function playing(got: string[]): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!got.includes("media")) {
    if (Date.now() > deadline) throw new Error(`映像が来ません: ${got.join()}`);
    await Bun.sleep(10);
  }
}

const TYPE_8K = 'video/mp4; codecs="hvc1.2.4.L183.90,mp4a.40.2"';

describe("放送の HEVC の型を答え直す", () => {
  test("4K の局は、答えが 1 回だけ", async () => {
    const a = viewer();
    a.open(UHD_4K, "QC44");
    await playing(a.got);
    expect(a.got).toEqual([BROADCAST_HEVC, "hvc1.2.4.L30.90", "media"]);
    a.leave();
  });

  test("8K の局は、初めて開いたときだけ init の前に答え直し、あとから入る人と次に開く人には初めから 8K の型で答える", async () => {
    const a = viewer();
    a.open(UHD_8K, "QC48");
    await playing(a.got);
    expect(a.got).toEqual([
      BROADCAST_HEVC,
      TYPE_8K,
      "hvc1.2.4.L183.90",
      "media",
    ]);
    // 同じセッションに途中から入る
    const b = viewer();
    b.open(UHD_8K, "QC48");
    await playing(b.got);
    expect(b.got).toEqual([TYPE_8K, "hvc1.2.4.L183.90", "media"]);
    a.leave();
    b.leave();
    // 新しいセッションで開き直す
    await Bun.sleep(50);
    const c = viewer();
    c.open(UHD_8K, "QC48");
    await playing(c.got);
    expect(c.got).toEqual([TYPE_8K, "hvc1.2.4.L183.90", "media"]);
    c.leave();
    // 4K の局は 4K の型のまま
    const d = viewer();
    d.open(UHD_4K, "QC44");
    await playing(d.got);
    expect(d.got[0]).toBe(BROADCAST_HEVC);
    d.leave();
  });
});

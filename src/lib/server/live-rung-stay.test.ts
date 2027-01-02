import { afterAll, describe, expect, mock, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { packetize, patSection, programMap } from "@danything/arib/synth";

import { CHANNEL } from "#lib/live.js";

import type { Held } from "./device-use";
import type { HwDevice } from "./hwenc";

/**
 * **段を下げる枠が空かなかったら、今のセッションに留まる** (`attend`)。TS で送る 4K の局では、段を下げた H.265 のセッションが
 * PMT を読んで送る形式を H.264 に替える (`hevcTsCodec`)。留まる先はリクエストされた形式 (`asked`) で比べる。
 *
 * 画面の WebSocket の代わりに `Connection` に偽のソケットを渡し、選局は `./tuner` の `openWhenFree` を差し替えて
 * PAT と HEVC の PMT だけの TS を流す。ffmpeg は起きたまま何も出さない偽物。GPU は H.265 だけ、その場で変換する本数の枠は 1 本。
 * DB は一時ファイルへ
 */
const dir = mkdtempSync(join(tmpdir(), "denpa-live-rung-stay-"));
const ffmpeg = join(dir, "ffmpeg");
writeFileSync(ffmpeg, "#!/bin/sh\nexec sleep 60\n");
chmodSync(ffmpeg, 0o755);
const { config } = await import("./config");
config.dbPath = join(dir, "denpa.db");
config.ffmpeg = ffmpeg;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const PROGRAM = 0x0401;
/** ケーブルの局 (`tuner.serviceKey`) */
const SERVICE = (0x10000 + 0x0004) * 100000 + PROGRAM;

/** PAT と、映像が HEVC (0x24) の PMT。TS に HEVC を入れて送る 4K の局 */
const HEAD = Uint8Array.from([
  ...packetize(0x0000, patSection([[PROGRAM, 0x1000]])),
  ...packetize(
    0x1000,
    programMap(PROGRAM, 0x0100, [
      [0x24, 0x0100],
      [0x0f, 0x0110],
    ]),
  ),
]);

/** 選局した回数。新しくエンコードし始めたセッションごとに 1 回 */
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
        controller.enqueue(HEAD);
        signal.addEventListener("abort", () => controller.close());
      },
    });
    return { stream, place: { agent: 1, channel: "QC30" } };
  },
  tunersOf: async () => [],
}));

const GPU: HwDevice = {
  path: "/dev/dri/renderD128",
  label: "GPU",
  vaapi: ["hevc"],
  rkmpp: [],
  nvenc: [],
  qsv: [],
  amf: [],
  videotoolbox: [],
  mediacodec: [],
  v4l2m2m: [],
  cqp: [],
  amfTranscoding: [],
  qsvSystem: [],
  bDepth1: [],
  lowPower: [],
  fullPlain: [],
  full: ["hevc"],
};
const actualHw = await import("./hwenc");
mock.module("./hwenc", () => ({
  ...actualHw,
  hwEncode: () => ({ probed: true, devices: [GPU], message: "" }),
}));

/**
 * その場で変換する本数の枠。どの場所も合わせて 1 本だけ (数えるのは本物の `device-use.ts`)。
 * 並べられる本数を測ったあとと同じく、段 0 のライブの変換も同じ枠に数える
 */
const { transcodesInUse, usesNow } = await import("./device-use");
/** 並べられる本数を測ったか (`transcode.perDevice`)。測ったあとは、段 0 のライブから抜けると枠が空く */
let measured = false;
const actualTranscode = await import("./transcode");
mock.module("./transcode", () => ({
  ...actualTranscode,
  perDevice: () => measured,
  transcodeRoom: (
    _place: string,
    _codec: string,
    except: readonly Held[] = [],
  ) =>
    1 -
    usesNow(except).filter((u) => u.use === "transcode" || u.use === "live")
      .length,
}));

const { now, orm } = await import("./db");
const { services } = await import("./schema");
const { placeServices } = await import("./fake-channels");
const { attend, liveCaptions, liveServed, liveStream, warm } =
  await import("./live");
const { Connection } = await import("./ws");

orm()
  .insert(services)
  .values({
    id: SERVICE,
    service_id: PROGRAM,
    network_id: 0x0004,
    name: "ケーブル 4K",
    type: "CATV",
    service_type: 1,
    transport: "ts",
    updated_at: now(),
  })
  .run();
placeServices([{ id: SERVICE, channel: "QC30" }]);

/** 画面の WebSocket の代わり。送られた制御の JSON を取っておき、データ放送のフレームを数える */
function viewer(): {
  connection: InstanceType<typeof Connection>;
  notices: Record<string, unknown>[];
  data: () => number;
} {
  const notices: Record<string, unknown>[] = [];
  let data = 0;
  const socket = {
    getBufferedAmount: () => 0,
    sendBinary: (out: Uint8Array) => {
      if (out[0] === CHANNEL.data) data++;
      if (out[0] !== CHANNEL.control) return;
      notices.push(
        JSON.parse(new TextDecoder().decode(out.subarray(9))) as Record<
          string,
          unknown
        >,
      );
    },
  };
  const connection = new Connection(socket as never);
  attend(connection);
  return { connection, notices, data: () => data };
}

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("待ちきれませんでした");
    await Bun.sleep(20);
  }
}

const tune = (rung: number) => ({
  type: "tune",
  channelType: "CATV",
  channel: "QC30",
  serviceId: SERVICE,
  codec: "hevc",
  rung,
  playable: ["hevc", "h264"],
});

describe("段を下げる枠が空かないとき", () => {
  test("TS で送る 4K の局で形式を替えたセッションにも留まり、枠なしで新しくエンコードし始めない", async () => {
    const a = viewer();
    const b = viewer();
    // 段 1 の H.265 で開く (枠を 1 本使う)。PMT を読むと、4K の局として段 1 を H.264 でエンコードし直すと答え直す
    a.connection.onmessage?.(tune(1));
    expect(a.notices[0]).toMatchObject({ type: "tuned", codec: "hevc" });
    await until(() =>
      a.notices.some(
        (notice) =>
          notice["type"] === "tuned" &&
          notice["codec"] === "h264" &&
          notice["broadcast"] === "hevc",
      ),
    );
    expect(tunes).toBe(1);
    expect(transcodesInUse()).toBe(1);
    // もう 1 人が同じ段で観る (同じセッションを共有する)。a が抜けても枠は空かない
    b.connection.onmessage?.(tune(1));
    expect(tunes).toBe(1);

    // 段 2 をリクエストしても枠が空かないので、今の段 1 のセッションに留まる
    const before = a.notices.length;
    a.connection.onmessage?.(tune(2));
    const answers = a.notices.slice(before);
    expect(answers).toContainEqual(expect.objectContaining({ type: "notice" }));
    // 今のセッションの答え (PMT を読んで替えた形式)。新しくエンコードし始めると、まだ PMT を読んでいない答えになる
    expect(answers[0]).toMatchObject({
      type: "tuned",
      codec: "h264",
      rung: 1,
      broadcast: "hevc",
    });
    await Bun.sleep(100);
    expect(tunes).toBe(1);
    expect(transcodesInUse()).toBe(1);

    a.connection.finish();
    b.connection.finish();
  });

  test("段 0 で観ている形式をやめて段も下げるとき、枠が空かなければ、やめた形式に戻さずに段 0 で開く", async () => {
    measured = false;
    // 枠を 1 本使っておく
    const other = viewer();
    other.connection.onmessage?.({
      ...tune(1),
      codec: "h264",
      playable: ["h264"],
    });
    expect(transcodesInUse()).toBe(1);

    const a = viewer();
    a.connection.onmessage?.(tune(0));
    expect(a.notices[0]).toMatchObject({ codec: "hevc", rung: 0 });
    const before = a.notices.length;
    a.connection.onmessage?.({
      ...tune(2),
      codec: "h264",
      playable: ["h264"],
    });
    expect(a.notices[before]).toMatchObject({
      type: "tuned",
      codec: "h264",
      rung: 0,
    });

    a.connection.finish();
    other.connection.finish();
  });

  test("ひとりで観ている段 0 から段を下げるときは、段 0 の変換を返してから枠を取る", async () => {
    measured = true;
    const a = viewer();
    const tunesBefore = tunes;
    a.connection.onmessage?.({
      ...tune(0),
      codec: "h264",
      playable: ["h264"],
    });
    // 段 0 の変換を数えるまで待つ (ffmpeg を起こしたとき)
    await until(() => usesNow().some((u) => u.use === "live"));
    expect(tunes).toBe(tunesBefore + 1);

    // 段 1 へ。抜けた段 0 の変換を数えたままだと枠が 0 になり、断られる
    const before = a.notices.length;
    a.connection.onmessage?.({
      ...tune(1),
      codec: "h264",
      playable: ["h264"],
    });
    const answers = a.notices.slice(before);
    expect(answers[0]).toMatchObject({ type: "tuned", rung: 1 });
    expect(answers).not.toContainEqual(
      expect.objectContaining({ type: "notice" }),
    );
    expect(transcodesInUse()).toBe(1);
    expect(usesNow().filter((u) => u.use === "live")).toEqual([]);

    a.connection.finish();
  });
});

/** アプリ向けの字幕は、映像の応答の `X-Denpa-Codec` (`liveServed`) を渡して映像と同じセッションに繋ぐ (`sideSession`) */
describe("PMT を読んで形式を替えた映像の字幕 (liveCaptions)", () => {
  test("段を下げた H.265 を H.264 に替えた映像に、応答の形式と段を渡して繋ぐ", async () => {
    measured = false;
    await until(() => usesNow().length === 0);
    const media = liveStream(SERVICE, "hevc", undefined, 1, [
      "hevc",
      "h264",
    ]) as ReadableStream<Uint8Array>;
    expect(await liveServed(media)).toEqual({ codec: "h264", raw: false });
    const before = tunes;
    const captions = liveCaptions(SERVICE, 1, "h264", undefined, 1);
    expect(captions).not.toBeNull();
    // 違う段には繋がない
    expect(liveCaptions(SERVICE, 1, "h264", undefined, 2)).toBeNull();
    expect(tunes).toBe(before);
    await captions?.cancel();
    await media.cancel();
  });

  test("放送のままをリクエストして H.264 に替わった映像が同じ局にあっても、同じ段の映像に繋ぐ", async () => {
    measured = false;
    await until(() => usesNow().length === 0);
    const raw = liveStream(SERVICE, "raw", undefined, 0, [
      "h264",
    ]) as ReadableStream<Uint8Array>;
    expect(await liveServed(raw)).toEqual({ codec: "h264", raw: false });
    const low = liveStream(SERVICE, "hevc", undefined, 1, [
      "hevc",
      "h264",
    ]) as ReadableStream<Uint8Array>;
    expect(await liveServed(low)).toEqual({ codec: "h264", raw: false });
    const captions = liveCaptions(SERVICE, 1, "h264", undefined, 1);
    expect(captions).not.toBeNull();
    await captions?.cancel();
    await low.cancel();
    await raw.cancel();
  });
});

describe("先回りしただけのセッション (`warm`)", () => {
  const h264 = (rung: number) => ({
    ...tune(rung),
    codec: "h264",
    playable: ["h264"],
  });

  /** 段 0 の変換を数えているものが無くなるまで待つ (前のテストのセッションが終わるのを待つ) */
  async function settled(): Promise<void> {
    await until(() => usesNow().length === 0);
  }

  test("開いてすぐ段を下げても、先回りした段 0 の変換を枠に数えない", async () => {
    measured = true;
    await settled();
    warm("CATV", "QC30", SERVICE, undefined, "h264");
    await until(() => usesNow().some((u) => u.use === "live"));

    const a = viewer();
    a.connection.onmessage?.(h264(3));
    expect(a.notices[0]).toMatchObject({ type: "tuned", rung: 3 });
    expect(a.notices).not.toContainEqual(
      expect.objectContaining({ type: "notice" }),
    );
    // チューナーを使えたら、先回りしたものを止める (`dropWarm`)。残るのは段 3 の枠だけ
    await until(() => !usesNow().some((u) => u.use === "live"));
    expect(transcodesInUse()).toBe(1);

    a.connection.finish();
  });

  test("先回りしたセッションに誰かが入っていれば、今までどおり枠に数える", async () => {
    measured = true;
    await settled();
    warm("CATV", "QC30", SERVICE, undefined, "h264");
    await until(() => usesNow().some((u) => u.use === "live"));
    // b が先回りしたものと同じ段 0 の H.264 で観る (同じセッションに入る)
    const b = viewer();
    const tunesBefore = tunes;
    b.connection.onmessage?.(h264(0));
    expect(b.notices[0]).toMatchObject({ type: "tuned", rung: 0 });
    // 新しく選局していない (先回りしたセッションに入った)
    expect(tunes).toBe(tunesBefore);

    const a = viewer();
    a.connection.onmessage?.(h264(3));
    expect(a.notices[0]).toMatchObject({ type: "tuned", rung: 0 });
    expect(a.notices).toContainEqual(
      expect.objectContaining({ type: "notice" }),
    );

    a.connection.finish();
    b.connection.finish();
  });
});

/**
 * **追っかけを断られて何も観ていない間に送られたデータ放送の指示も、次に選局した局で効く** (`attend`)。
 * 画面は変わったときだけ送るので、捨てると次の局で配り始めない・配り続ける
 */
describe("何も観ていない間のデータ放送の指示", () => {
  const h264 = { ...tune(0), codec: "h264", playable: ["h264"] };
  /** 無い録画の追っかけ (断られる) */
  const refused = { type: "chase", recordingId: 999, at: 0 };

  test("出すと言えば、次に選局した局で配り始める", () => {
    const a = viewer();
    a.connection.onmessage?.(refused);
    expect(a.notices[0]).toMatchObject({ type: "error" });
    a.connection.onmessage?.({ type: "data", on: true });
    a.connection.onmessage?.(h264);
    expect(a.data()).toBeGreaterThan(0);
    a.connection.finish();
  });

  test("やめると言えば、次に選局した局では配らず、出すと言い直したら配り始める", () => {
    const a = viewer();
    a.connection.onmessage?.(h264);
    a.connection.onmessage?.({ type: "data", on: true });
    a.connection.onmessage?.(refused);
    a.connection.onmessage?.({ type: "data", on: false });
    const before = a.data();
    a.connection.onmessage?.(h264);
    expect(a.data()).toBe(before);
    a.connection.onmessage?.({ type: "data", on: true });
    expect(a.data()).toBeGreaterThan(before);
    a.connection.finish();
  });
});

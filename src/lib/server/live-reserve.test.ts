import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { fakeAgentTls, fakeAgentUrl } from "./fake-agent";
import { trustFakeAgent } from "./fake-agent-trust";

/**
 * **段 0 のソフトウェアの AV1 の CPU の予約** (`Session.reserved`)。HTTP のライブ (`liveStream`) が始めると決めたその場で取り、
 * 同じものを共有するリクエストは取らず、セッションを止めたら返す。
 * ffmpeg は標準入力を読み続けるだけの偽物、エージェントは何も流さずに繋いでおく偽物。GPU は無いものとする
 */
const dir = mkdtempSync(join(tmpdir(), "denpa-live-reserve-"));
const { config } = await import("./config");
config.dbPath = join(dir, "denpa.db");
config.dataDir = dirname(config.dbPath);
const realFfmpeg = config.ffmpeg;
const realAgent = config.agentUrl;
const agent = Bun.serve({
  port: 0,
  tls: fakeAgentTls(),
  fetch: () => new Response(new ReadableStream({ start() {} })),
});
config.agentUrl = fakeAgentUrl(agent.port!);
trustFakeAgent();
afterAll(() => {
  config.ffmpeg = realFfmpeg;
  config.agentUrl = realAgent;
  void agent.stop(true);
  rmSync(dir, { recursive: true, force: true });
});
const FAKE = join(dir, "ffmpeg");
writeFileSync(FAKE, ["#!/bin/sh", "cat > /dev/null", ""].join("\n"));
chmodSync(FAKE, 0o755);
config.ffmpeg = FAKE;

const { eq } = await import("drizzle-orm");
const { orm } = await import("./db");
const { placeServices } = await import("./fake-channels");
const { encodeMeasurements, services } = await import("./schema");
const { setEncoders, setMeasureRig } = await import("./measure-store");
const { usesNow } = await import("./device-use");
const { CPU } = await import("./encode-room");
const { liveStream } = await import("./live");

const SERVICE = 990_031;
orm().delete(services).where(eq(services.id, SERVICE)).run();
orm()
  .insert(services)
  .values({
    id: SERVICE,
    service_id: 1032,
    network_id: 4,
    name: "テスト局",
    type: "GR",
    updated_at: 0,
  })
  .run();
placeServices([{ id: SERVICE, channel: "T27" }]);

// 並べられる本数 8、x264 の段 0 は CPU 1 秒、SVT-AV1 は全部の段が 1.5 倍で CPU 2 秒
setMeasureRig("test", new Map());
setEncoders(["libx264", "libsvtav1", "libx265"]);
const base = {
  rig: "test",
  encoder: "software",
  kind: "software",
  identity: "",
  measured_at: Date.UTC(2026, 11, 7, 3),
};
orm()
  .insert(encodeMeasurements)
  .values({
    ...base,
    purpose: "parallel",
    codec: "h264",
    point: 300,
    parallel: 8,
  })
  .run();
for (const point of [300, 600]) {
  orm()
    .insert(encodeMeasurements)
    .values({
      ...base,
      purpose: "live",
      codec: "h264",
      point,
      speed: 3,
      cpu_seconds: 1,
    })
    .run();
  for (const rung of [0, 1, 2, 3])
    orm()
      .insert(encodeMeasurements)
      .values({
        ...base,
        purpose: "live",
        codec: "av1",
        rung,
        point,
        speed: 1.5,
        cpu_seconds: 2,
        maxrss: 200 * 1024 ** 2,
      })
      .run();
}

/** CPU で数えている段 0 のライブ */
const cpuLives = () =>
  usesNow().filter((u) => u.place === CPU && u.use === "live");

/** セッションが止まって数えたものを返すまで待つ */
async function settle(): Promise<void> {
  for (let i = 0; i < 100 && cpuLives().length > 0; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
}

test("始めると決めたその場で予約し、共有するリクエストは取らず、止めたら返す", async () => {
  const first = liveStream(SERVICE, "av1", undefined, 0, ["av1", "h264"]);
  expect(first).toBeInstanceOf(ReadableStream);
  const lives = cpuLives();
  expect(lives).toHaveLength(1);
  expect(lives[0]?.codec).toBe("av1");
  expect(lives[0]?.load?.weight).toBe(2);
  // 同じものを観るリクエストは共有して、新しく予約しない
  const second = liveStream(SERVICE, "av1", undefined, 0, ["av1", "h264"]);
  expect(second).toBeInstanceOf(ReadableStream);
  expect(cpuLives()).toHaveLength(1);
  await (second as ReadableStream<Uint8Array>).cancel();
  expect(cpuLives()).toHaveLength(1);
  // 最後の 1 人が抜けてセッションが止まったら返す
  await (first as ReadableStream<Uint8Array>).cancel();
  await settle();
  expect(cpuLives()).toHaveLength(0);
});

test("H.264 を再生できない端末の AV1 は予約しない (今までどおり、残りを見ずにソフトウェアの SVT-AV1)", async () => {
  const stream = liveStream(SERVICE, "av1", undefined, 0, ["av1"]);
  expect(stream).toBeInstanceOf(ReadableStream);
  // ffmpeg を起動するときに数える (`convert`)。決めた時点では数えない
  expect(cpuLives()).toHaveLength(0);
  await (stream as ReadableStream<Uint8Array>).cancel();
  await settle();
  expect(cpuLives()).toHaveLength(0);
});

test("音声だけ (映像を変換しない) は予約しない", async () => {
  const stream = liveStream(SERVICE, "audio");
  expect(stream).toBeInstanceOf(ReadableStream);
  expect(cpuLives()).toHaveLength(0);
  await (stream as ReadableStream<Uint8Array>).cancel();
  await settle();
});

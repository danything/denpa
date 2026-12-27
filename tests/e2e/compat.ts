import { rmSync, writeFileSync } from "node:fs";

import type { Page } from "@playwright/test";

import { expect, syncEpg, test } from "./helpers";
import { forgetGpusAfterAll, plugGpu } from "./hwenc";

/**
 * 互換モードでエンコードしたものを canvas に描くスペック (`38-live-compat`・`38-chase-compat`) の部品。
 *
 * 偽 ffmpeg に目印 (`stack.liveFmp4File`) を置くと、本物の H.264 + AAC・AV1 + Opus の fMP4 を流す (`tests/fake/fmp4-loop.ts`)
 */

/**
 * 目印と偽の GPU (VA-API) を、ファイルの始めに置いて終わりに片付ける。
 *
 * **テストごとには片付けない。** 段を下げた直後に終わるテストでは、サーバはまだ次の ffmpeg を起こしていない。そこで GPU を抜くと
 * AV1 のエンコードが失敗し、サーバはその GPU の AV1 を 15 分使わない (`server/live.ts` の `blameLiveHw`。挿し直しても忘れない)。
 * 次のテストの段 3 は Playwright の Chromium が描けない H.264 になり、1 コマも描けずに落ちる
 */
export function useCompatStream(): void {
  test.beforeAll(async ({ stack, request }) => {
    writeFileSync(stack.liveFmp4File, "");
    await plugGpu(stack.hwDir, request);
  });
  test.beforeEach(async ({ request }) => {
    await syncEpg(request);
  });
  test.afterAll(({ stack }) => {
    rmSync(stack.liveFmp4File, { force: true });
  });
  forgetGpusAfterAll();
}

/** canvas に描いて、音も鳴らしていること (数が進む・映像が変わる) */
export async function expectDrawn(page: Page, prefix = "live"): Promise<void> {
  const canvas = page.locator('[data-testid="live-raw"][data-input="fmp4"]');
  await expect(canvas).toBeVisible({ timeout: 30_000 });
  const count = async (name: "shown" | "audio") =>
    Number((await canvas.getAttribute(`data-${name}`)) ?? 0);
  await expect
    .poll(() => count("shown"), { timeout: 30_000 })
    .toBeGreaterThan(10);
  const first = await count("shown");
  await expect
    .poll(() => count("shown"), { timeout: 15_000 })
    .toBeGreaterThan(first + 10);
  // 音 (AAC・Opus) を WASM でデコードできている
  await expect
    .poll(() => count("audio"), { timeout: 15_000 })
    .toBeGreaterThan(0);
  // 映像が動いている (testsrc2 の模様が流れる)
  const one = await canvas.screenshot();
  await expect(async () => {
    expect((await canvas.screenshot()).equals(one)).toBe(false);
  }).toPass({ timeout: 10_000 });
  // **`<video>` では再生していない** (MSE を繋いでいない)
  const video = page.getByTestId(`${prefix}-video`);
  expect(await video.evaluate((v) => (v as HTMLVideoElement).currentSrc)).toBe(
    "",
  );
}

/**
 * WebSocket で送った指示を控える (`commands`)。H.264 も描ける端末のふりをする (Playwright の Chromium は描けないことがある)。
 * GPU が無ければ、段を下げた先はソフトウェアの H.264 になる。描けない端末は段を動かさない (`player/core.svelte.ts` の `canStep`)
 */
export async function trackCommands(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const real = VideoDecoder.isConfigSupported.bind(VideoDecoder);
    VideoDecoder.isConfigSupported = (config) =>
      config.codec.startsWith("avc1")
        ? Promise.resolve({ supported: true, config })
        : real(config);
    const sent = window as unknown as { __sent: string[] };
    sent.__sent = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      if (typeof data === "string") sent.__sent.push(data);
      send.call(this, data);
    };
  });
}

/**
 * 送った指示のうち `type` のもの (`trackCommands`)。**段を下げた指示は、断り書きが出たあとに届くまで待って読む。**
 * 画面は断り書きを出してから、チケットを取り、繋ぎ直して送る (`player/core.svelte.ts` の `act` と `begin`)
 */
export async function commands(
  page: Page,
  type: "tune" | "chase",
): Promise<Record<string, unknown>[]> {
  const sent = await page.evaluate(
    () => (window as unknown as { __sent: string[] }).__sent,
  );
  return sent
    .map((text) => JSON.parse(text) as Record<string, unknown>)
    .filter((command) => command["type"] === type);
}

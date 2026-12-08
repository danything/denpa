import type { APIRequestContext, Page } from "@playwright/test";

import { expect, goto } from "./helpers";

/**
 * 緊急地震速報のスペック (`73-eew`・`74-eew-*`) で使う道具。URL を発行し、sonae と同じ形式の本文を送る
 */

/** 設定の「連携」で URL を発行し、パス (`/api/eew/<秘密>`) を返す。発行してあれば消してから */
export async function issueEew(page: Page): Promise<string> {
  await goto(page, "/settings/integrations#eew");
  const section = page.locator("#eew");
  if (await section.getByTestId("eew-delete").isVisible()) {
    await section.getByTestId("eew-delete").click();
    await section.getByTestId("eew-delete-confirm").click();
  }
  await section.getByTestId("eew-issue").click();
  const url = await section.getByTestId("eew-url").inputValue();
  return new URL(url).pathname;
}

/** sonae が送る緊急地震速報の本文。時刻はいま (発表から 60 秒以内) */
export async function sendEew(
  request: APIRequestContext,
  path: string,
  over: {
    tag: string;
    body?: string;
    cancelled?: boolean;
    matched?: boolean;
  },
): Promise<void> {
  const now = new Date().toISOString();
  const res = await request.post(path, {
    data: {
      text: "緊急地震速報 (警報) 強い揺れに警戒",
      title: "緊急地震速報 (警報) 強い揺れに警戒",
      body: over.body ?? "千葉県北西部で地震。強い揺れに警戒してください。",
      tag: over.tag,
      url: "/",
      timestamp: now,
      sentAt: now,
      event: {
        type: "eew",
        kind: "warning",
        cancelled: over.cancelled ?? false,
        matched: over.matched ?? true,
      },
    },
  });
  expect(res.status()).toBe(204);
}

/**
 * 警報の音を数える。`OscillatorNode` を鳴らし始めた高さを `__tones` に残す (警報の音は 1320 Hz と 880 Hz)。
 * 作った AudioContext も `__contexts` に残し、鳴らせたか (`running`) を見られるようにする
 */
export async function hookAlertSound(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const tones: number[] = [];
    const contexts: AudioContext[] = [];
    const scope = globalThis as {
      __tones?: number[];
      __contexts?: AudioContext[];
    };
    scope.__tones = tones;
    scope.__contexts = contexts;
    const start = OscillatorNode.prototype.start;
    OscillatorNode.prototype.start = function (
      this: OscillatorNode,
      when?: number,
    ) {
      tones.push(this.frequency.value);
      return start.call(this, when);
    };
    const Original = window.AudioContext;
    window.AudioContext = class extends Original {
      constructor(options?: AudioContextOptions) {
        super(options);
        contexts.push(this);
      }
    };
  });
}

/** 鳴らした警報の音の数 */
export function alertTones(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      ((globalThis as { __tones?: number[] }).__tones ?? []).filter(
        (f) => f === 1320 || f === 880,
      ).length,
  );
}

/** 動いている (`running`) AudioContext があるか */
export function audioRunning(page: Page): Promise<boolean> {
  return page.evaluate(() =>
    ((globalThis as { __contexts?: AudioContext[] }).__contexts ?? []).some(
      (context) => context.state === "running",
    ),
  );
}

/**
 * `url` を開き、`api/events` に繋がるまで待つ。繋がる前に送った警報は、繋がったときに `replay` (切り替えない) で届くため。
 * 開く前に待ち始める (ハイドレーションのあとに `$effect` が繋ぐ)
 */
export async function gotoListening(page: Page, url: string): Promise<void> {
  const listening = page.waitForResponse((res) =>
    new URL(res.url()).pathname.endsWith("/api/events"),
  );
  await goto(page, url);
  await listening;
}

/**
 * 発行した URL を消す。持っている警報もサーバが捨てるので、あとに流れる映像の画面のスペックに前の警報の文が出ない
 */
export async function removeEew(page: Page): Promise<void> {
  await goto(page, "/settings/integrations#eew");
  const section = page.locator("#eew");
  if (await section.getByTestId("eew-delete").isVisible()) {
    await section.getByTestId("eew-delete").click();
    await section.getByTestId("eew-delete-confirm").click();
    await expect(section.getByTestId("eew-issue")).toBeVisible();
  }
}

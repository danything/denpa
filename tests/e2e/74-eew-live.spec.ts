import type { Page } from "@playwright/test";

import { MX, NHK } from "../fake/services";
import {
  alertTones,
  audioRunning,
  gotoListening,
  hookAlertSound,
  issueEew,
  removeEew,
  sendEew,
} from "./eew";
import { expect, goto, syncEpg, test } from "./helpers";

/**
 * **緊急地震速報 (警報) を受けたライブの画面** (`eew-alert.svelte.ts`・docs/player.md の「緊急地震速報」)。
 * 文を出し、音を鳴らし終えてから NHK総合 (偽エージェントの service_id 1024) へ選局し、「元に戻す」で前の局へ戻る
 */
const current = '[data-testid="live-channel"][data-current="true"]';

/** その tag の文 (前のテストの tag も、繋がったときに送り直されて並ぶ) */
function noteOf(page: Page, tag: string) {
  return page
    .getByTestId("eew-note")
    .filter({ has: page.locator(`[data-tag="${tag}"]`) });
}

test.describe("緊急地震速報 (ライブ)", () => {
  test.beforeEach(async ({ request }) => {
    await syncEpg(request);
  });

  test.afterEach(async ({ page }) => {
    await removeEew(page);
  });

  test("文を出して音を鳴らし、NHK総合に切り替える。「元に戻す」で前の局、取消で文が替わる", async ({
    page,
    request,
  }) => {
    const path = await issueEew(page);
    await hookAlertSound(page);
    await gotoListening(page, `/live?service=${MX.id}`);
    await expect(page.locator(current)).toHaveAttribute(
      "data-service",
      String(MX.id),
    );
    // 押したことにして AudioContext を起こす (警報はプレイヤーの AudioContext で鳴らす)
    await page.keyboard.press("Shift");
    await expect.poll(() => audioRunning(page)).toBe(true);

    await sendEew(request, path, { tag: "live-1", body: "千葉県北西部で地震" });
    const note = noteOf(page, "live-1");
    await expect(note).toContainText("緊急地震速報 (警報) 強い揺れに警戒");
    await expect(note.getByTestId("eew-body")).toContainText(
      "千葉県北西部で地震",
    );
    await expect(page.locator(current)).toHaveAttribute(
      "data-service",
      String(NHK.id),
    );
    expect(await alertTones(page)).toBeGreaterThan(0);

    // 続報は文だけを差し替え、音は鳴らさない
    const tones = await alertTones(page);
    await sendEew(request, path, { tag: "live-1", body: "続報の文" });
    await expect(note).toContainText("続報の文");
    expect(await alertTones(page)).toBe(tones);

    await page.getByTestId("live-eew-undo").click();
    await expect(page.locator(current)).toHaveAttribute(
      "data-service",
      String(MX.id),
    );
    // 戻したあとは、同じ tag で切り替えない
    await expect(page.getByTestId("live-eew-undo")).toHaveCount(0);

    await sendEew(request, path, { tag: "live-1", cancelled: true });
    await expect(note).toContainText("緊急地震速報は取り消されました");
    await expect(page.locator(current)).toHaveAttribute(
      "data-service",
      String(MX.id),
    );

    await page.getByTestId("live-eew-close").click();
    await expect(note).toHaveCount(0);
  });

  test("あとから開いた画面は、最後の文を発表の時刻付きで出す (音も切り替えも無い)", async ({
    page,
    request,
  }) => {
    const path = await issueEew(page);
    await sendEew(request, path, { tag: "live-2", body: "あとから開いた" });
    await hookAlertSound(page);
    await goto(page, `/live?service=${MX.id}`);
    const note = noteOf(page, "live-2");
    await expect(note).toContainText("あとから開いた");
    await expect(note.getByTestId("eew-at")).toContainText("の発表");
    await expect(page.locator(current)).toHaveAttribute(
      "data-service",
      String(MX.id),
    );
    expect(await alertTones(page)).toBe(0);
    await page.getByTestId("live-eew-close").click();
  });

  test("AudioContext が動いていなければ鳴らさず、すぐ切り替える", async ({
    page,
    request,
  }) => {
    const path = await issueEew(page);
    await hookAlertSound(page);
    await gotoListening(page, `/live?service=${MX.id}`);
    await expect(page.locator(current)).toHaveAttribute(
      "data-service",
      String(MX.id),
    );
    // 押していない。ブラウザが人の操作なしでも AudioContext を動かすなら、鳴るほうになる
    const running = await audioRunning(page);
    await sendEew(request, path, { tag: "live-3" });
    await expect(page.locator(current)).toHaveAttribute(
      "data-service",
      String(NHK.id),
    );
    if (running) expect(await alertTones(page)).toBeGreaterThan(0);
    else expect(await alertTones(page)).toBe(0);
    await page.getByTestId("live-eew-close").click();
  });
});

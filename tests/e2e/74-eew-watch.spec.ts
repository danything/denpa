import { NHK } from "../fake/services";
import { gotoListening, issueEew, removeEew, sendEew } from "./eew";
import { expect, recordOne, test } from "./helpers";

/**
 * **緊急地震速報 (警報) を受けた観る画面** (`eew-alert.svelte.ts`・docs/watch.md の「緊急地震速報」)。
 * 文を出してライブの NHK総合へ移り、移った先でも文を出したまま。「元に戻す」で録画へ戻る
 */
test.describe("緊急地震速報 (観る画面)", () => {
  test.afterEach(async ({ page }) => {
    await removeEew(page);
  });

  test("録画を観ているときはライブの NHK総合へ移り、「元に戻す」で録画へ戻る", async ({
    page,
    request,
  }) => {
    const { id } = await recordOne(page, request);
    const path = await issueEew(page);
    await gotoListening(page, `/watch/${id}`);
    await expect(page.getByTestId("watch-side")).toBeAttached();

    await sendEew(request, path, { tag: "watch-1", body: "録画から移る" });
    await expect(page).toHaveURL(new RegExp(`/live\\?service=${NHK.id}$`));
    const note = page
      .getByTestId("eew-note")
      .filter({ has: page.locator('[data-tag="watch-1"]') });
    await expect(note).toContainText("録画から移る");
    await expect(
      page.locator('[data-testid="live-channel"][data-current="true"]'),
    ).toHaveAttribute("data-service", String(NHK.id));

    await page.getByTestId("live-eew-undo").click();
    await expect(page).toHaveURL(new RegExp(`/watch/${id}$`));
    // 戻った先でも文は出したまま。「元に戻す」はもう出さない
    await expect(note).toContainText("録画から移る");
    await expect(page.getByTestId("watch-eew-undo")).toHaveCount(0);
    await page.getByTestId("watch-eew-close").click();
    await expect(note).toHaveCount(0);
  });
});

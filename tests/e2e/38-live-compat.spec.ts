import type { Page } from "@playwright/test";

import {
  commands,
  expectDrawn,
  trackCommands,
  useCompatStream,
} from "./compat";
import {
  captureSockets,
  expect,
  feedNotice,
  goto,
  openSettings,
  test,
  wakeControls,
} from "./helpers";

/**
 * **互換モード** — ライブの H.264 / AV1 も canvas に描く (`src/lib/canvas-video.ts`・`src/lib/raw/fmp4.ts`)。
 *
 * テスラの車載ブラウザは停車中でも `<video>` を止める。互換モードではエンコードしたもの (fMP4) を MSE に
 * 渡さず、放送のままの MPEG-2 と同じ worker でデコードして canvas に描く。ここは**描くところまで**見る —
 * 偽 ffmpeg に目印を置くと (`compat.ts` の `useCompatStream`)、本物の H.264 + AAC・AV1 + Opus の fMP4 を流す
 * (`tests/fake/fmp4-loop.ts`)。映像は VideoDecoder が、音は WASM (`wasm/decoder.c`、28-live-raw と同じ
 * デコーダ。AAC は ADTS の先頭を付けて、Opus は OpusHead で) がデコードする。
 *
 * 描くのは AV1 (互換モードの自動は AV1 を先に選ぶ)。自動は AV1 をその場でエンコードできるときだけ選ぶので、
 * 偽の GPU (VA-API) を挿しておく (`hwenc.ts` の `plugGpu`)。箱の読み方 (avcC・esds) は単体試験 (`ts/fmp4.test.ts`) が見る。
 * 追っかけは `38-chase-compat`
 */

const TESLA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Tesla/2026.32.1";

/**
 * 選局して、自動で AV1 になるのを待つ (互換モードの自動は AV1 → H.264 → MPEG-2。GPU で AV1 をエンコードできるとき)
 */
async function watchAv1(page: Page): Promise<void> {
  await expect(page.getByTestId("live-title")).toBeVisible();
  await expect(page.getByTestId("live-codec")).toContainText("自動 (AV1)");
}

useCompatStream();

test.describe("互換モード", () => {
  test("⚙ で入れると運転中の注意が出て、読み直したライブを canvas に描く", async ({
    page,
  }) => {
    await goto(page, "/live");
    await page.getByTestId("live-channel").first().click();
    await expect(page.getByTestId("live-title")).toBeVisible();
    await wakeControls(page, "live-frame");
    await openSettings(page, "live");
    const toggle = page.getByTestId("live-compat");
    await expect(toggle).toHaveAttribute("aria-checked", "false");

    // 取消なら入らない。押すとメニューは閉じて、注意の窓だけになる
    await toggle.click();
    await expect(page.getByTestId("live-settings-menu")).toBeHidden();
    // ライブは再生の前に出す注意も持っている (閉じたまま)。開いているほうを見る
    const notice = page.locator('[data-testid="drive-notice"][open]');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("運転中は画面を見ないでください");
    // フォーカスは箱に置き (取消に枠が付かない)、Tab でボタンへ進む
    await expect(notice.locator(".modal-box")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(notice.getByTestId("drive-notice-cancel")).toBeFocused();
    await notice.getByTestId("drive-notice-cancel").click();
    await expect(notice).toHaveCount(0);
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(
      await page.evaluate(() => localStorage.getItem("canvas-video")),
    ).toBeNull();

    // 「了解」で入って、ページを読み直す
    await wakeControls(page, "live-frame");
    await openSettings(page, "live");
    await toggle.click();
    await Promise.all([
      page.waitForEvent("load"),
      notice.getByTestId("drive-notice-accept").click(),
    ]);
    expect(
      await page.evaluate(() => localStorage.getItem("canvas-video")),
    ).toBe("on");

    await page.getByTestId("live-channel").first().click();
    await expect(page.getByTestId("live-title")).toBeVisible();
    await expect(page.getByTestId("live-compat")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    // 注意は入れたときに見せたので、ライブでは出さない
    await expect(page.getByTestId("drive-notice")).toBeHidden();

    // 自動は描ける形式の先頭 (互換モードは AV1 → H.264 → MPEG-2。Opus は WASM)
    await expect(page.getByTestId("live-codec")).toContainText("自動 (AV1)");
    await expectDrawn(page);

    // 止める・再開する (再開は放送の今から)
    const play = page.getByTestId("live-play");
    await wakeControls(page, "live-frame");
    await play.click();
    await expect(play).toHaveAttribute("aria-label", "再生");
    await wakeControls(page, "live-frame");
    await play.click();
    await expect(play).toHaveAttribute("aria-label", "一時停止");
    // 遡れないのでシークバーは出さない
    await expect(page.getByTestId("live-seek")).toHaveCount(0);
  });

  test.describe("テスラの車載ブラウザ", () => {
    test.use({ userAgent: TESLA });

    test("触らなくても入っていて、初めて再生する前に注意を出す。押すまで再生しない", async ({
      page,
    }) => {
      // 開けばサーバが決めた局 (一覧の先頭) をそのまま選局しに行く。その前に注意が出る
      await goto(page, "/live");
      const notice = page.getByTestId("drive-notice");
      await expect(notice).toBeVisible();
      // 再生の前では取消は出さない (押すまで待つ)
      await expect(page.getByTestId("drive-notice-cancel")).toHaveCount(0);
      await page.waitForTimeout(1_000);
      await expect(page.getByTestId("live-raw")).toHaveCount(0);
      await page.getByTestId("drive-notice-accept").click();
      await expect(notice).toBeHidden();
      expect(
        await page.evaluate(() => localStorage.getItem("canvas-drive-notice")),
      ).toBe("1");

      await watchAv1(page);
      await expectDrawn(page);

      // 二度目からは出さない
      await goto(page, "/live");
      await expect(page.getByTestId("live-title")).toBeVisible();
      await expect(page.getByTestId("drive-notice")).toBeHidden();
      await expect(
        page.locator('[data-testid="live-raw"][data-input="fmp4"]'),
      ).toBeVisible({
        timeout: 30_000,
      });
    });

    /*
     * **互換モードでも、回線が細ければ「自動」は段を下げる** (`player/core.svelte.ts` の `adapt`)。下げた先のコーデックは
     * サーバが選ぶので、canvas に描けるものだけを `playable` に並べる (H.265 は描かない)。
     * 段を下げた後に描くところは見ない
     */
    test("回線が細いと、互換モードでも描ける形式だけを渡して段を下げる", async ({
      page,
    }) => {
      await captureSockets(page);
      await trackCommands(page);
      // 自動で開く (前のテストで選んだものを消す)
      await page.context().clearCookies();
      await goto(page, "/live");
      await page.getByTestId("drive-notice-accept").click();
      await expect(page.getByTestId("live-title")).toBeVisible();
      await expect(
        page.locator('[data-testid="live-raw"][data-input="fmp4"]'),
      ).toBeVisible({ timeout: 30_000 });

      // 選局の直後 (`adapt.ts` の `GRACE`) は数えないので、下がるまで送り続ける
      await expect(async () => {
        await feedNotice(page, [
          { type: "pace", backlog: 0, dropped: 3, speed: null },
        ]);
        await expect(page.getByTestId("live-warning")).toContainText(
          "回線が細いため",
          { timeout: 1_000 },
        );
      }).toPass({ timeout: 20_000 });
      const lowered = async () => (await commands(page, "tune")).at(-1);
      await expect
        .poll(async () => Number((await lowered())?.["rung"] ?? 0))
        .toBeGreaterThanOrEqual(1);
      const asked = await lowered();
      expect(asked?.["raw"]).toBe(false);
      expect(asked?.["playable"]).toContain("h264");
      expect(asked?.["playable"]).not.toContain("hevc");
    });

    /*
     * **段 3 でも足りなければ、互換モードも音声だけにする** (`adapt.ts` の `AUDIO_AFTER`)。データセーバーで段 3 から開き、
     * 塊を捨てたと知らせ続ける。偽 ffmpeg は音声だけの引数に、映像を外した作り置きを流す (`fmp4-clip.ts` の `audioOnly`)。
     * canvas のプレイヤーは映像の無い fMP4 で音だけを鳴らし続け、前のコマを隠す
     */
    test("段 3 でも足りなければ、互換モードでも音声だけにして鳴らし続ける", async ({
      page,
    }) => {
      test.setTimeout(120_000);
      await captureSockets(page);
      await trackCommands(page);
      await page.addInitScript(() => {
        localStorage.setItem("player-data-saver", "1");
      });
      await page.context().clearCookies();
      await goto(page, "/live");
      await page.getByTestId("drive-notice-accept").click();
      await expectDrawn(page);

      await expect(async () => {
        await feedNotice(page, [
          { type: "pace", backlog: 0, dropped: 3, speed: null },
        ]);
        await expect(page.getByTestId("live-warning")).toContainText(
          "回線が細いため、音声だけにしました",
          { timeout: 500 },
        );
      }).toPass({ timeout: 60_000, intervals: [100] });
      await expect
        .poll(async () => (await commands(page, "tune")).at(-1))
        .toMatchObject({ codec: "audio", rung: 3, raw: false });

      // 音だけを鳴らし続ける (canvas は隠して、コマは増えない)
      const canvas = page.locator(
        '[data-testid="live-raw"][data-input="fmp4"]',
      );
      const count = async (name: "shown" | "audio") =>
        Number((await canvas.getAttribute(`data-${name}`)) ?? 0);
      await expect(canvas).toHaveCSS("visibility", "hidden", {
        timeout: 15_000,
      });
      const heard = await count("audio");
      await expect
        .poll(() => count("audio"), { timeout: 15_000 })
        .toBeGreaterThan(heard + 50);
      await wakeControls(page, "live-frame");
      await openSettings(page, "live");
      await expect(page.getByTestId("live-codec")).toContainText(
        "自動 (音声だけ)",
      );
    });

    test("⚙ で明示して切れば、テスラでも <video> で観る", async ({ page }) => {
      // 触らなくても入っているので、まず運転中の注意が出る
      await goto(page, "/live");
      await page.getByTestId("drive-notice-accept").click();
      await expect(page.getByTestId("live-title")).toBeVisible();
      await wakeControls(page, "live-frame");
      await openSettings(page, "live");
      const toggle = page.getByTestId("live-compat");
      await expect(toggle).toHaveAttribute("aria-checked", "true");
      // 切るのは注意を出さずにその場で。読み直す
      await Promise.all([page.waitForEvent("load"), toggle.click()]);
      expect(
        await page.evaluate(() => localStorage.getItem("canvas-video")),
      ).toBe("off");

      await goto(page, "/live");
      await page.getByTestId("live-channel").first().click();
      await expect(page.getByTestId("live-title")).toBeVisible();
      // 注意も出さず、MSE に繋ぐ
      await expect(page.getByTestId("drive-notice")).toBeHidden();
      await expect
        .poll(
          () =>
            page
              .getByTestId("live-video")
              .evaluate((v) => (v as HTMLVideoElement).currentSrc),
          {
            timeout: 15_000,
          },
        )
        .toMatch(/^blob:/);
      await expect(page.getByTestId("live-raw")).toHaveCount(0);
    });
  });
});

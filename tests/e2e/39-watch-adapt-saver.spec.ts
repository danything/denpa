import { readFileSync } from "node:fs";

import { clipFrom, readClip } from "../fake/fmp4-clip";
import { expect, goto, openSettings, test, wakeControls } from "./helpers";
import { sharedFromStart } from "./watch";
import { playMuted, streamRequests } from "./watch-stream";

/**
 * **データセーバーがオンのとき、観る画面は段 3 (360p) の変換から観る** (`components/player/data-saver.ts`)。
 * 回線が細くて段を下げるところは `39-watch-adapt`
 */

/** 録画は消さず、読むファイルも応答も作り置きなので、**1 本の録画を使い回す** (`sharedFromStart`) */
const watchable = sharedFromStart();

test.describe("観る画面のデータセーバー", () => {
  /**
   * **データセーバー** (`components/player/data-saver.ts`)。オンなら、開いたときからファイルの直再生をやめて段 3 (360p) の
   * 変換をリクエストする。オフにすると、裏の `<video>` でファイルを用意して段 0 に戻す (`moveStep`)
   */
  test("データセーバーがオンなら段 3 から観て、オフにするとファイルの直再生に戻る", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const id = await watchable(page, request);
    await page.addInitScript(() => {
      localStorage.setItem("player-data-saver", "1");
    });
    await page.route(`**/api/recordings/${id}/playback`, (route) =>
      route.fulfill({
        json: {
          duration: 1800,
          axis: "encoded",
          audios: [{ id: "0", label: "" }],
          offers: [
            {
              codec: "av1",
              way: "file",
              source: "encoded",
              codecs: "av01.0.08M.08,opus",
            },
            { codec: "av1", way: "stream", codecs: "av01.0.08M.08,opus" },
          ],
        },
      }),
    );
    const clip = readClip(
      new Uint8Array(
        readFileSync(new URL("../fake/live-av1.mp4", import.meta.url)),
      ),
    );
    await page.route(`**/api/recordings/${id}/file?**`, (route) =>
      route.fulfill({
        status: 200,
        contentType: "video/mp4",
        body: Buffer.from(clipFrom(clip, 0, 60)),
      }),
    );
    await page.route(`**/api/recordings/${id}/stream?**`, (route) => {
      const url = new URL(route.request().url());
      const from = Number(url.searchParams.get("from") ?? 0);
      return route.fulfill({
        status: 200,
        contentType: "video/mp4",
        headers: {
          "X-Denpa-Codec": "av1",
          "X-Denpa-Rung": url.searchParams.get("rung") ?? "0",
        },
        body: Buffer.from(clipFrom(clip, from, 60)),
      });
    });
    const asked = streamRequests(page);

    await goto(page, `/watch/${id}`);
    await expect.poll(() => asked.length, { timeout: 15_000 }).toBe(1);
    expect(asked[0]!.searchParams.get("rung")).toBe("3");
    await playMuted(page);

    await wakeControls(page, "watch-stage");
    await openSettings(page, "watch");
    const saver = page.getByTestId("watch-data-saver");
    await expect(saver).toHaveAttribute("aria-checked", "true");
    await expect(saver).toContainText("(360p まで)");
    await saver.click();
    await expect(saver).toHaveAttribute("aria-checked", "false");
    await page.keyboard.press("Escape");
    // 段 0 (ファイルの直再生) に戻す
    await expect(page.getByTestId("watch-video")).toHaveAttribute(
      "src",
      `/api/recordings/${id}/file?source=encoded`,
      { timeout: 30_000 },
    );
    expect(asked).toHaveLength(1);
  });

  /**
   * **「自動」以外を覚えている端末でも、データセーバーの間は「自動」として段 3 で観る。** オフにすると覚えているもの (AV1) で
   * 観直す。覚えている選択は書き換えない
   */
  test("AV1 を覚えている端末で、データセーバーをオフにすると AV1 で観直す", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const id = await watchable(page, request);
    await page.addInitScript(() => {
      localStorage.setItem("player-data-saver", "1");
      localStorage.setItem("watch-codec", "av1");
      const real = HTMLMediaElement.prototype.canPlayType;
      HTMLMediaElement.prototype.canPlayType = function (type: string) {
        return type.includes("avc1") ? "probably" : real.call(this, type);
      };
    });
    await page.route(`**/api/recordings/${id}/playback`, (route) =>
      route.fulfill({
        json: {
          duration: 1800,
          axis: "encoded",
          audios: [{ id: "0", label: "" }],
          offers: [
            {
              codec: "h264",
              way: "file",
              source: "encoded",
              codecs: "avc1.640028,opus",
            },
            { codec: "h264", way: "stream", codecs: "avc1.640028,mp4a.40.2" },
            { codec: "av1", way: "stream", codecs: "av01.0.08M.08,opus" },
            { codec: "mpeg2", way: "raw" },
          ],
        },
      }),
    );
    await page.route(`**/api/recordings/${id}/file?**`, () => undefined);
    const clip = readClip(
      new Uint8Array(
        readFileSync(new URL("../fake/live-av1.mp4", import.meta.url)),
      ),
    );
    await page.route(`**/api/recordings/${id}/stream?**`, (route) => {
      const url = new URL(route.request().url());
      const from = Number(url.searchParams.get("from") ?? 0);
      return route.fulfill({
        status: 200,
        contentType: "video/mp4",
        headers: {
          "X-Denpa-Codec": "av1",
          "X-Denpa-Rung": url.searchParams.get("rung") ?? "0",
        },
        body: Buffer.from(clipFrom(clip, from, 60)),
      });
    });
    const asked = streamRequests(page);

    await goto(page, `/watch/${id}`);
    await expect.poll(() => asked.length, { timeout: 15_000 }).toBe(1);
    expect(asked[0]!.searchParams.get("rung")).toBe("3");
    await playMuted(page);

    await wakeControls(page, "watch-stage");
    await openSettings(page, "watch");
    await expect(page.getByTestId("watch-codec")).toContainText("自動");
    await page.getByTestId("watch-data-saver").click();
    await page.keyboard.press("Escape");
    // 覚えている AV1 を、段を下げずにリクエストし直す
    await expect.poll(() => asked.length, { timeout: 15_000 }).toBe(2);
    expect(asked[1]!.searchParams.get("codec")).toBe("av1");
    expect(asked[1]!.searchParams.get("rung")).toBeNull();
    await openSettings(page, "watch");
    await expect(page.getByTestId("watch-codec")).toContainText("AV1");
    expect(await page.evaluate(() => localStorage.getItem("watch-codec"))).toBe(
      "av1",
    );
  });

  /**
   * **データセーバーで開いたとき、段 3 を混んでいて断られたら (503) ファイルの直再生で観る** (`backToFile`)。
   * データセーバーが無いときに段を下げられなかったのと同じ断り書きを出す
   */
  test("データセーバーで開いて段 3 を断られたら、ファイルの直再生で観る", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const id = await watchable(page, request);
    await page.addInitScript(() => {
      localStorage.setItem("player-data-saver", "1");
    });
    await page.route(`**/api/recordings/${id}/playback`, (route) =>
      route.fulfill({
        json: {
          duration: 1800,
          axis: "encoded",
          audios: [{ id: "0", label: "" }],
          offers: [
            {
              codec: "av1",
              way: "file",
              source: "encoded",
              codecs: "av01.0.08M.08,opus",
            },
            { codec: "av1", way: "stream", codecs: "av01.0.08M.08,opus" },
          ],
        },
      }),
    );
    const clip = readClip(
      new Uint8Array(
        readFileSync(new URL("../fake/live-av1.mp4", import.meta.url)),
      ),
    );
    await page.route(`**/api/recordings/${id}/file?**`, (route) =>
      route.fulfill({
        status: 200,
        contentType: "video/mp4",
        body: Buffer.from(clipFrom(clip, 0, 60)),
      }),
    );
    await page.route(`**/api/recordings/${id}/stream?**`, (route) =>
      route.fulfill({ status: 503, json: { message: "サーバが混んでいます" } }),
    );
    const asked = streamRequests(page);

    await goto(page, `/watch/${id}`);
    await expect
      .poll(() => asked.length, { timeout: 15_000 })
      .toBeGreaterThan(0);
    expect(asked[0]!.searchParams.get("rung")).toBe("3");
    await expect(page.getByTestId("watch-video")).toHaveAttribute(
      "src",
      `/api/recordings/${id}/file?source=encoded`,
      { timeout: 30_000 },
    );
    await expect(page.getByTestId("watch-adapt")).toHaveText(
      "サーバが混んでいるため、画質を下げられませんでした",
    );
  });
});

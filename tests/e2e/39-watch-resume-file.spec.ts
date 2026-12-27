import { readFileSync } from "node:fs";

import type { Page } from "@playwright/test";

import { clipFrom, readClip } from "../fake/fmp4-clip";
import { expect, goto, openSettings, test, wakeControls } from "./helpers";
import { sharedFromStart } from "./watch";
import { playMuted, streamRequests } from "./watch-stream";

/**
 * **ファイルの直再生が途中で切れたあと** (`player/core-recording.svelte.ts` の `recover`)。サーバの入れ替えでは、
 * `<video>` がネットワークのエラーを出し、1 秒後から読み直す。切れたことにするのはページの中で、`error` を差し替えて通知する。
 * 元の TS が切れるところは `39-watch-resume`
 */

/** 録画は消さず、読むファイルも応答も作り置きなので、**1 本の録画を使い回す** (`sharedFromStart`) */
const watchable = sharedFromStart();

test.describe("観る画面でファイルの直再生が途中で切れる", () => {
  /** 作り置きの AV1 をファイルとストリームで返す録画を開き、3 秒より先まで再生する。`down` を真にするとファイルが取れなくなる */
  async function openFile(
    page: Page,
    id: string,
  ): Promise<{ server: { down: boolean }; asked: URL[] }> {
    // Playwright の Chromium は H.264 を持たない。H.264 のファイルは読めると答えさせ、中身は AV1 を返す
    await page.addInitScript(() => {
      const real = HTMLMediaElement.prototype.canPlayType;
      HTMLMediaElement.prototype.canPlayType = function (type: string) {
        return type.includes("avc1") ? "probably" : real.call(this, type);
      };
    });
    const clip = readClip(
      new Uint8Array(
        readFileSync(new URL("../fake/live-av1.mp4", import.meta.url)),
      ),
    );
    await page.route(`**/api/recordings/${id}/playback`, (route) =>
      route.fulfill({
        json: {
          duration: 60,
          axis: "encoded",
          audios: [{ id: "0", label: "" }],
          // 元の TS も置く。H.264 はメニューに並ばないので、無いとメニューが AV1 だけになって出ない
          offers: [
            {
              codec: "h264",
              way: "file",
              source: "encoded",
              codecs: "avc1.640028,opus",
            },
            { codec: "av1", way: "stream", codecs: "av01.0.08M.08,opus" },
            { codec: "mpeg2", way: "raw" },
          ],
        },
      }),
    );
    const server = { down: false };
    const file = Buffer.from(clipFrom(clip, 0, 60));
    // 本物と同じく範囲で返す (返さないと、読み直した `<video>` は溜まるまで位置を動かせない)
    await page.route(`**/api/recordings/${id}/file?**`, (route) => {
      if (server.down) return route.abort();
      const range = /^bytes=(\d+)-(\d*)$/.exec(
        route.request().headers()["range"] ?? "",
      );
      if (range === null)
        return route.fulfill({
          status: 200,
          contentType: "video/mp4",
          body: file,
        });
      const from = Number(range[1]);
      const to = range[2] ? Number(range[2]) : file.length - 1;
      return route.fulfill({
        status: 206,
        contentType: "video/mp4",
        headers: {
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${from}-${to}/${file.length}`,
        },
        body: file.subarray(from, to + 1),
      });
    });
    await page.route(`**/api/recordings/${id}/stream?**`, (route) => {
      const from = Number(
        new URL(route.request().url()).searchParams.get("from") ?? 0,
      );
      return route.fulfill({
        status: 200,
        contentType: "video/mp4",
        headers: { "X-Denpa-Codec": "av1" },
        body: Buffer.from(clipFrom(clip, from, 30)),
      });
    });
    await page.route(`**/api/recordings/${id}/chapters`, (route) =>
      route.fulfill({ json: { chapters: [] } }),
    );
    const asked = streamRequests(page);
    await goto(page, `/watch/${id}`);
    const video = page.getByTestId("watch-video");
    await expect(video).toHaveAttribute(
      "src",
      `/api/recordings/${id}/file?source=encoded`,
    );
    await playMuted(page);
    await expect
      .poll(() => video.evaluate((v) => (v as HTMLVideoElement).currentTime), {
        timeout: 30_000,
      })
      .toBeGreaterThan(3);
    return { server, asked };
  }

  /** `<video>` がネットワークのエラーを出したことにする */
  const cut = (page: Page): Promise<void> =>
    page.getByTestId("watch-video").evaluate((v) => {
      Object.defineProperty(v, "error", {
        configurable: true,
        value: { code: MediaError.MEDIA_ERR_NETWORK, message: "" },
      });
      v.dispatchEvent(new Event("error"));
      delete (v as unknown as { error?: unknown }).error;
    });

  test("読み直してもファイルが取れずストリームへ移るとき、切れた位置からリクエストする", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const id = await watchable(page, request);
    const { server, asked } = await openFile(page, id);
    server.down = true;
    await cut(page);
    // 読み直した `<video>` は 0 秒を返す。そこからではなく、切れた位置から
    await expect
      .poll(() => asked.length, { timeout: 15_000 })
      .toBeGreaterThan(0);
    expect(Number(asked[0]!.searchParams.get("from"))).toBeGreaterThan(2);
  });

  test("止めている間に切れても、読み直したら「繋ぎ直しています」を引っ込め、止めたままにする", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const id = await watchable(page, request);
    await openFile(page, id);
    const video = page.getByTestId("watch-video");
    await video.evaluate((v) => (v as HTMLVideoElement).pause());
    await cut(page);
    await expect(page.getByTestId("watch-status-note")).toHaveText(
      "繋ぎ直しています",
    );
    await expect(page.getByTestId("watch-status")).toHaveCount(0, {
      timeout: 15_000,
    });
    // 読み直しても再生は始めず、止めた位置に戻る
    expect(
      await video.evaluate((v) => {
        const { paused, currentTime } = v as HTMLVideoElement;
        return { paused, back: currentTime > 2 };
      }),
    ).toEqual({ paused: true, back: true });
  });

  test("読み直すのを待つ間にコーデックを選ぶと、選んだものを読み直さずに観続ける", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const id = await watchable(page, request);
    const { asked } = await openFile(page, id);
    const video = page.getByTestId("watch-video");
    // 待つのは 1 秒なので、メニューは先に開いておく
    await wakeControls(page, "watch-stage");
    await openSettings(page, "watch");
    await page.getByTestId("watch-codec").click();
    const av1 = page.locator(
      '[data-testid="watch-codec-option"][data-codec="av1"]',
    );
    await expect(av1).toBeVisible();
    await cut(page);
    await av1.click();
    await expect.poll(() => asked.length).toBe(1);
    expect(asked[0]!.searchParams.get("codec")).toBe("av1");
    // 読み直しを待っていた時刻を過ぎても、選んだものが進み続ける
    await page.waitForTimeout(2_000);
    const at = (): Promise<number> =>
      video.evaluate((v) => (v as HTMLVideoElement).currentTime);
    const before = await at();
    await expect.poll(at, { timeout: 15_000 }).toBeGreaterThan(before + 1);
    await expect(page.getByTestId("watch-status")).toHaveCount(0);
    expect(asked).toHaveLength(1);
  });

  /*
   * サーバの入れ替えの間に送れなかった位置は端末に覚える (`#lib/resume.ts`)。そのあと新しい位置が届いたのに残すと、
   * 次に開いたときに送り直して、サーバの位置を古いものに戻す
   */
  test("位置がサーバに届いたら、前に送れずに覚えた古い位置を捨てる", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const id = await watchable(page, request);
    await openFile(page, id);
    await expect
      .poll(() =>
        page.evaluate(async () =>
          (await indexedDB.databases()).some(
            (db) => db.name === "denpa-offline",
          ),
        ),
      )
      .toBe(true);
    /** 覚えている位置 (秒)。`put` を渡すと先に書く。無ければ null */
    const queued = (put: number | null): Promise<number | null> =>
      page.evaluate(
        async ({ id, put }) => {
          const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const req = indexedDB.open("denpa-offline");
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });
          const at = await new Promise<number | null>((resolve, reject) => {
            const tx = db.transaction("resume", "readwrite");
            const store = tx.objectStore("resume");
            if (put !== null)
              store.put({ id, at: put, length: 60, updatedAt: Date.now() });
            const got = store.get(id);
            tx.oncomplete = () =>
              resolve((got.result as { at: number } | undefined)?.at ?? null);
            tx.onerror = () => reject(tx.error);
          });
          db.close();
          return at;
        },
        { id: Number(id), put },
      );
    expect(await queued(1)).toBe(1);
    // 観ている間は 15 秒おきに送る
    await expect.poll(() => queued(null), { timeout: 30_000 }).toBeNull();
  });
});

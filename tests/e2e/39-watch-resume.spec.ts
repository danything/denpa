import { readFileSync, statSync } from "node:fs";

import type { Page } from "@playwright/test";

import { clipFrom, readClip } from "../fake/fmp4-clip";
import {
  expect,
  goto,
  openSettings,
  recordOne,
  setRecording,
  test,
  wakeControls,
} from "./helpers";
import { sharedRecording } from "./watch";
import { playMuted, streamRequests } from "./watch-stream";

/**
 * **元の TS (MPEG-2) を流している途中で切れたら、受け取ったバイトの続きをリクエストする** (`ts/raw-resume.ts`・
 * `canvas-player.ts`)。手元に溜まっているぶんは捨てずに再生し続け、使い切るまでは「繋ぎ直しています」を出さない。
 *
 * 切るのはページの `fetch` で、最初の `stream?codec=mpeg2` の本文を `CUT` の割合のバイトまで渡し、描き始めてから
 * ネットワークのエラー (`TypeError`) にする (ブラウザが接続を失ったときと同じ形で `reader.read()` が失敗する)。
 * 偽の放送の録画は 5 秒で、プレイヤーは描き始める前に全部を読めるので、描き始めるまで切るのを待たないと、
 * 手元のぶんを再生する前に切れたことになる。中身は偽の放送を録った本物の MPEG-2 で、canvas にデコードして描く
 */

/** 最初の応答で渡す割合 (流し始めた位置から録画の終わりまでのうち) */
const CUT = 0.6;

/** ページの fetch で見た `stream?codec=mpeg2` の応答 */
interface RawFetch {
  url: string;
  /** 応答の `X-Denpa-Offset` */
  offset: string | null;
  /** 本文を渡したバイト数 */
  bytes: number;
  /** 本文を切ったか */
  cut: boolean;
}

/**
 * 最初の `stream?codec=mpeg2` の本文を、流し始めた位置から録画の終わりまでの `CUT` の割合で切る (録画の大きさは `total`)。切るのは描き始めて (`data-shown` が 10 コマを超えて) から。
 * 続き (`offset=`) の応答は `hold` ms 待たせてから返す。見た応答は `window.__raw` に並べる
 */
async function cutRawOnce(
  page: Page,
  total: number,
  hold: number,
): Promise<void> {
  await page.addInitScript(
    ([total, ratio, hold]) => {
      const real = window.fetch.bind(window);
      const seen: RawFetch[] = [];
      (window as unknown as { __raw: RawFetch[] }).__raw = seen;
      const shown = (): number =>
        Number(
          document
            .querySelector('[data-testid="live-raw"]')
            ?.getAttribute("data-shown") ?? 0,
        );
      let cutDone = false;
      window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (!/\/stream\?/.test(url) || !url.includes("codec=mpeg2"))
          return real(input, init);
        if (url.includes("offset="))
          await new Promise((resolve) => setTimeout(resolve, hold));
        const response = await real(input, init);
        const entry: RawFetch = {
          url,
          offset: response.headers.get("x-denpa-offset"),
          bytes: 0,
          cut: false,
        };
        seen.push(entry);
        if (cutDone || response.body === null) return response;
        cutDone = true;
        // 流し始めた位置から録画の終わりまでのうち、`ratio` の割合で切る
        const cut = Math.floor((total - Number(entry.offset)) * ratio);
        const reader = response.body.getReader();
        // 読みに来たときだけ渡す (先回りして詰めると、エラーにしたときに詰めたぶんが捨てられる)
        const body = new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              if (entry.bytes >= cut) {
                while (shown() <= 10)
                  await new Promise((resolve) => setTimeout(resolve, 20));
                entry.cut = true;
                controller.error(new TypeError("network error"));
                void reader.cancel().catch(() => undefined);
                return;
              }
              const { done, value } = await reader.read();
              if (done) {
                controller.close();
                return;
              }
              const part = value.slice(0, cut - entry.bytes);
              entry.bytes += part.length;
              controller.enqueue(part);
            },
            cancel(reason) {
              return reader.cancel(reason);
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(body, {
          status: response.status,
          headers: response.headers,
        });
      }) as typeof fetch;
    },
    [total, CUT, hold] as const,
  );
}

/** 「繋ぎ直しています」を 1 コマでも出したか (`window.__seen` に数える) */
async function countResuming(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const seen = { resuming: 0 };
    (window as unknown as { __seen: typeof seen }).__seen = seen;
    const look = (): void => {
      if (
        document
          .querySelector('[data-testid="watch-status"]')
          ?.textContent?.includes("繋ぎ直しています") === true
      )
        seen.resuming++;
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
}

/** 録画の大きさ (`watchable` が録ったときに読む) */
let size = 0;
/** 2 本のテストで 1 本の録画を使い回す (中身は読むだけ) */
const watchable = sharedRecording(({ libraryPath }) => {
  size = statSync(libraryPath).size;
});

const rawFetches = (page: Page): Promise<RawFetch[]> =>
  page.evaluate(() => (window as unknown as { __raw: RawFetch[] }).__raw);
const resumingSeen = (page: Page): Promise<number> =>
  page.evaluate(
    () =>
      (window as unknown as { __seen: { resuming: number } }).__seen.resuming,
  );

test.describe("観る画面で元の TS が途中で切れる", () => {
  test.beforeAll(async ({ request }) => {
    // エンコードしない録画 (元の TS を MPEG-2 のまま canvas に描く)
    await setRecording(request, { codecs: [] });
  });
  test.afterAll(async ({ request }) => {
    await setRecording(request, {});
  });

  test("手元が足りていれば、繋ぎ直しを出さずに受け取ったバイトの続きをリクエストして描き続ける", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const id = await watchable(page, request);
    await cutRawOnce(page, size, 0);
    await countResuming(page);

    await goto(page, `/watch/${id}`);
    const canvas = page.locator(
      '[data-testid="live-raw"][data-input="ts-mpeg2"]',
    );
    const shown = async (): Promise<number> =>
      Number((await canvas.getAttribute("data-shown")) ?? 0);
    await expect(canvas).toBeVisible({ timeout: 30_000 });

    // 切れたあと、受け取ったバイトの続きを 1 回だけリクエストする
    await expect
      .poll(async () => (await rawFetches(page)).length, { timeout: 30_000 })
      .toBe(2);
    const [first, next] = await rawFetches(page);
    expect(first!.cut).toBe(true);
    const asked = new URL(next!.url, "http://x");
    expect(asked.searchParams.get("offset")).toBe(
      String(Number(first!.offset) + first!.bytes),
    );
    expect(next!.offset).toBe(asked.searchParams.get("offset"));

    // 続きのぶんも描く (切れた所で止まらない)。終わりまで描いても、観ていた位置からリクエストし直さない
    const before = await shown();
    await expect.poll(shown, { timeout: 30_000 }).toBeGreaterThan(before + 30);
    await page.waitForTimeout(3_000);
    expect(await rawFetches(page)).toHaveLength(2);
    expect(await resumingSeen(page)).toBe(0);
  });

  test("手元を使い切ったら「繋ぎ直しています」を出し、続きが届けば描き続ける", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const id = await watchable(page, request);
    // 続きを手元のぶん (3 秒ほど) より長く待たせる
    await cutRawOnce(page, size, 6_000);
    await countResuming(page);

    await goto(page, `/watch/${id}`);
    const canvas = page.locator(
      '[data-testid="live-raw"][data-input="ts-mpeg2"]',
    );
    const shown = async (): Promise<number> =>
      Number((await canvas.getAttribute("data-shown")) ?? 0);
    await expect(canvas).toBeVisible({ timeout: 30_000 });

    await expect(page.getByTestId("watch-status")).toContainText(
      "繋ぎ直しています",
      { timeout: 30_000 },
    );
    const stalled = await shown();
    await expect
      .poll(async () => (await rawFetches(page)).length, { timeout: 30_000 })
      .toBe(2);
    const [first, next] = await rawFetches(page);
    expect(new URL(next!.url, "http://x").searchParams.get("offset")).toBe(
      String(Number(first!.offset) + first!.bytes),
    );
    // 続きが届いたら覆いを外して描き続ける
    await expect(page.getByTestId("watch-status")).toHaveCount(0, {
      timeout: 30_000,
    });
    await expect.poll(shown, { timeout: 30_000 }).toBeGreaterThan(stalled + 30);
    expect(await rawFetches(page)).toHaveLength(2);
  });
});

/**
 * **ファイルの直再生が途中で切れたあと** (`player/core-recording.svelte.ts` の `recover`)。サーバの入れ替えでは、
 * `<video>` がネットワークのエラーを出し、1 秒後から読み直す。切れたことにするのはページの中で、`error` を差し替えて通知する
 */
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
    const { id } = await recordOne(page, request);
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
    const { id } = await recordOne(page, request);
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
    const { id } = await recordOne(page, request);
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
    const { id } = await recordOne(page, request);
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

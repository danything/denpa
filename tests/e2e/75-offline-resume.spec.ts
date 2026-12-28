import { readFileSync } from "node:fs";

import type { Page } from "@playwright/test";

import { mkvFromClip } from "../fake/mkv-clip";
import { expect, goto, recordOne, setRecording, test } from "./helpers";

/**
 * **端末への保存は、途切れても続きから受け取る** (`src/lib/offline-receive.ts`・`offline.svelte.ts`)。
 *
 * 途中まで受け取ったところで閉じたことにする (IndexedDB に直に置く。置き方は `offline-db.ts` と同じ)。
 */

/** `videos` に 1 行、`parts` に塊を置く。読むときは行と、塊をつないだ中身 */
async function put(
  page: Page,
  row: { id: number; state: string; [key: string]: unknown },
  part: number[] | null,
): Promise<void> {
  await page.evaluate(
    async ({ row, part }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open("denpa-offline");
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(["videos", "parts"], "readwrite");
        tx.objectStore("videos").put(
          row.state === "ready" ? { ...row, video: new Blob([]) } : row,
        );
        if (part !== null)
          tx.objectStore("parts").put({
            id: row.id,
            index: 0,
            blob: new Blob([new Uint8Array(part)]),
          });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    },
    { row, part },
  );
}

/**
 * ページで受け取る方式だけにする。Background Fetch は、Playwright の Chromium では登録できても 0% から進まない
 */
async function pageOnly(page: Page): Promise<void> {
  await page.addInitScript(() => {
    Object.defineProperty(
      ServiceWorkerRegistration.prototype,
      "backgroundFetch",
      { value: undefined },
    );
  });
}

/** 預けられるが、`part` (0〜1) まで届いたところで進まないブラウザにする */
async function stalledFetch(page: Page, part: number): Promise<void> {
  await page.evaluate((part) => {
    const running = new Map<string, object>();
    const aborted = new Set<string>();
    Object.defineProperty(
      ServiceWorkerRegistration.prototype,
      "backgroundFetch",
      {
        value: {
          fetch: async (
            id: string,
            _: unknown,
            options: { downloadTotal?: number },
          ) => {
            const downloadTotal = options.downloadTotal ?? 0;
            const made = Object.assign(new EventTarget(), {
              id,
              downloaded: downloadTotal * part,
              downloadTotal,
              result: "",
              abort: async () => {
                aborted.add(id);
                return running.delete(id);
              },
            });
            running.set(id, made);
            return made;
          },
          get: async (id: string) => {
            // 中止した登録には遅れて答える (押す速さによらず、前の登録を見ている間に保存し直したことにする)
            if (aborted.has(id))
              await new Promise((resolve) => setTimeout(resolve, 5000));
            return running.get(id);
          },
          getIds: async () => [...running.keys()],
        },
      },
    );
  }, part);
}

async function saved(page: Page, id: number): Promise<number[]> {
  return page.evaluate(async (id) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("denpa-offline");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const rows = await new Promise<{ blob: Blob }[]>((resolve, reject) => {
      const req = db
        .transaction("parts")
        .objectStore("parts")
        .getAll(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.close();
    const whole = await new Blob(rows.map((r) => r.blob)).arrayBuffer();
    return [...new Uint8Array(whole)];
  }, id);
}

test("途中まで受け取って閉じた保存は、開き直すと続きから受け取り、空の「保存済み」は失敗として出す", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  await pageOnly(page);
  await setRecording(request, {});
  const id = Number((await recordOne(page, request)).id);
  const url = `/api/recordings/${id}/file?source=encoded`;
  const whole = [...(await (await request.get(url)).body())];
  expect(whole.length).toBeGreaterThan(1);
  const cut = Math.floor(whole.length / 2);
  const row = {
    id,
    name: "途中の録画",
    serviceName: "BS",
    startAt: Date.now(),
    durationMs: 5000,
    source: "encoded",
    attempt: "e2e",
    downloadedAt: Date.now(),
  };

  await goto(page, "/");
  // 中身が空のまま「保存済み」になっていた行 (v2.81.1 まで)
  await put(page, { ...row, state: "ready" }, null);
  await goto(page, "/offline");
  await expect(page.getByText("保存に失敗")).toBeVisible();

  const ranges: (string | undefined)[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith(url) && r.method() === "GET")
      ranges.push(r.headers()["range"]);
  });
  await put(
    page,
    { ...row, state: "downloading", videoBytes: whole.length },
    whole.slice(0, cut),
  );
  await goto(page, "/offline");
  await expect(
    page.getByRole("button", { name: "再生", exact: true }),
  ).toBeVisible({ timeout: 30_000 });
  expect(ranges).toEqual([`bytes=${cut}-`]);
  expect(await saved(page, id)).toEqual(whole);
});

test("「端末に保存」を押すと、動画が全部揃って保存済みになる", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  await pageOnly(page);
  await setRecording(request, {});
  const id = Number((await recordOne(page, request)).id);
  const url = `/api/recordings/${id}/file?source=encoded`;
  const whole = [...(await (await request.get(url)).body())];
  await goto(page, "/");
  const row = page.locator(
    `[data-testid="recording-row"][data-recording-id="${id}"]`,
  );
  await row.getByTestId("detail-button").click();
  await page
    .getByTestId("program-detail")
    .getByRole("button", { name: "端末に保存", exact: true })
    .click();
  await expect(row.getByText("端末に保存済み")).toBeVisible({
    timeout: 60_000,
  });
  expect(await saved(page, id)).toEqual(whole);
});

test("ブラウザに預けた保存が始まらなければ、ページで受け取って保存済みになる", async ({
  page,
  request,
}) => {
  test.setTimeout(150_000);
  await setRecording(request, {});
  const id = Number((await recordOne(page, request)).id);
  const url = `/api/recordings/${id}/file?source=encoded`;
  const whole = [...(await (await request.get(url)).body())];
  await goto(page, "/");
  await stalledFetch(page, 0);
  const row = page.locator(
    `[data-testid="recording-row"][data-recording-id="${id}"]`,
  );
  await row.getByTestId("detail-button").click();
  await page
    .getByTestId("program-detail")
    .getByRole("button", { name: "端末に保存", exact: true })
    .click();
  await expect(page.getByText("この画面で受け取ります")).toBeVisible({
    timeout: 60_000,
  });
  await expect(row.getByText("端末に保存済み")).toBeVisible({
    timeout: 60_000,
  });
  expect(await saved(page, id)).toEqual(whole);
});

test("保存を中断してすぐ保存し直しても、進み具合がすぐ出る", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  await setRecording(request, {});
  const id = Number((await recordOne(page, request)).id);
  await goto(page, "/");
  await stalledFetch(page, 0.5);
  const row = page.locator(
    `[data-testid="recording-row"][data-recording-id="${id}"]`,
  );
  const press = async (name: string) => {
    await row.getByTestId("detail-button").click();
    await page
      .getByTestId("program-detail")
      .getByRole("button", { name, exact: true })
      .click();
  };
  await press("端末に保存");
  await expect(row.getByText("50.0%")).toBeVisible({ timeout: 30_000 });
  await press("保存を中断");
  await expect(row.getByText("端末に保存中")).toHaveCount(0);
  await press("端末に保存");
  await expect(row.getByText("端末に保存中")).toBeVisible({ timeout: 30_000 });
  await expect(row.getByText("50.0%")).toBeVisible({ timeout: 8000 });
});

test.describe("端末に保存した録画を canvas に描く", () => {
  /** 置く録画の長さ (秒)。続きを覚えるのは、終わりの 30 秒より前まで観たときだけ (`resumePoint`) */
  const LENGTH = 90;
  /** 録画を保存済みにする。`resume` は観ていた位置 (秒) */
  async function keep(
    page: Page,
    row: { id: number; name: string; resume: number | null },
  ): Promise<void> {
    const mkv = mkvFromClip(
      new Uint8Array(
        readFileSync(new URL("../fake/live-av1.mp4", import.meta.url)),
      ),
      LENGTH,
    );
    await page.evaluate(
      async ({ id, name, resume, length, base64 }) => {
        const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open("denpa-offline");
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(["videos", "resume"], "readwrite");
          tx.objectStore("videos").put({
            id,
            name,
            serviceName: "BS",
            startAt: Date.now(),
            durationMs: length * 1000,
            source: "encoded",
            state: "ready",
            downloadedAt: Date.now(),
            video: new Blob([bytes], { type: "video/x-matroska" }),
          });
          if (resume !== null)
            tx.objectStore("resume").put({
              id,
              at: resume,
              length,
              updatedAt: Date.now(),
            });
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      },
      { ...row, length: LENGTH, base64: Buffer.from(mkv).toString("base64") },
    );
  }

  /** `<video>` で読めないブラウザにする。置かれた `<video>` はすぐ `error` を返す */
  async function noMatroska(page: Page): Promise<void> {
    await page.addInitScript(() => {
      new MutationObserver((changes) => {
        for (const change of changes)
          for (const node of change.addedNodes) {
            if (!(node instanceof HTMLElement)) continue;
            const video = node.matches("video")
              ? node
              : node.querySelector("video");
            video?.dispatchEvent(new Event("error"));
          }
      }).observe(document, { childList: true, subtree: true });
    });
  }

  const playOf = (page: Page, name: string) =>
    page
      .locator("li")
      .filter({ hasText: name })
      .getByRole("button", { name: "再生", exact: true });

  test("続きの位置を読み終わる前に `<video>` が読めないと答えても、その録画の続きから始まる", async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    // 続きの位置はサーバへ送り終えると消えるので、送れないことにする
    await context.route("**/api/recordings/*/resume", (route) => route.abort());
    await noMatroska(page);
    await goto(page, "/offline");
    await keep(page, { id: 970_001, name: "途中まで観た録画", resume: 30 });
    await keep(page, { id: 970_002, name: "まだ観ていない録画", resume: null });
    await keep(page, { id: 970_004, name: "観終えた録画", resume: LENGTH - 3 });
    await goto(page, "/offline");

    const at = page.getByRole("slider", { name: "再生位置" });
    const seconds = async () => Number(await at.inputValue());
    await playOf(page, "途中まで観た録画").click();
    await expect(at).toBeVisible({ timeout: 30_000 });
    await expect.poll(seconds).toBeGreaterThanOrEqual(29);
    // 続けて別の録画を観ても、前の録画の位置を引き継がない
    await playOf(page, "まだ観ていない録画").click();
    await expect(
      page.locator(".player-bar").getByText("まだ観ていない録画"),
    ).toBeVisible();
    await expect(at).toBeVisible({ timeout: 30_000 });
    expect(await seconds()).toBeLessThan(20);
    // 終わりまで観た録画は始めから
    await playOf(page, "観終えた録画").click();
    await expect(
      page.locator(".player-bar").getByText("観終えた録画"),
    ).toBeVisible();
    await expect(at).toBeVisible({ timeout: 30_000 });
    expect(await seconds()).toBeLessThan(20);
  });

  test("描く側のファイルを読めなければ、「読み込んでいます…」のまま止めずに理由を出す", async ({
    page,
    context,
  }) => {
    await noMatroska(page);
    await goto(page, "/offline");
    await keep(page, { id: 970_003, name: "保存した録画", resume: null });
    await goto(page, "/offline");
    // 開いたままサーバが新しくなったことにする。古いファイルはキャッシュにもサーバにも無い
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
      for (const key of await caches.keys()) await caches.delete(key);
    });
    await context.route("**/_app/immutable/**", (route) =>
      route.fulfill({ status: 404 }),
    );
    await playOf(page, "保存した録画").click();
    await expect(page.getByText("録画を読み込めませんでした")).toBeVisible();
    await expect(
      page.getByTestId("offline-stage").getByText("読み込んでいます…"),
    ).toHaveCount(0);
  });
});

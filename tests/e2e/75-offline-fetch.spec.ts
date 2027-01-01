import type { Page } from "@playwright/test";

import { expect, goto, recordOne, setRecording, test } from "./helpers";
import { saved } from "./offline";

/** **ブラウザに預けた端末への保存 (Background Fetch) が進まないとき** (`src/lib/offline.svelte.ts`) */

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

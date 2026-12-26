import { readFileSync } from "node:fs";

import type { Browser, Page } from "@playwright/test";

import { clipFrom, readClip } from "../fake/fmp4-clip";
import { MX } from "../fake/services";
import { expect, goto, syncEpg, test, wakeControls } from "./helpers";

/**
 * **エンコードが終わったら、追っかけから観る画面へ自動で移る** (`player/handover.ts`)。
 * 追っかけは放送のまま (MPEG-2。62-chase-raw と同じ) で観る。偽 ffmpeg のエンコード済みファイルは再生できないので、
 * 観る画面には作り置きの fMP4 を返す (39-watch-adapt-handoff と同じ)。
 * 録るのに時間がかかるので、1 本の録画を 2 つの画面で同時に観る
 */

/** 観る画面が読むものを、再生できる作り置きに替える */
async function playableFile(page: Page, id: number): Promise<void> {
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
        offers: [
          {
            codec: "av1",
            way: "file",
            source: "encoded",
            codecs: "av01.0.08M.08,opus",
          },
        ],
      },
    }),
  );
  const file = Buffer.from(clipFrom(clip, 0, 60));
  // 範囲のリクエストに答える (答えないと、ブラウザは位置を動かせず先頭から流す)
  await page.route(`**/api/recordings/${id}/file?**`, (route) => {
    const range = /bytes=(\d+)-(\d*)/.exec(
      route.request().headers()["range"] ?? "",
    );
    const start = Number(range?.[1] ?? 0);
    const end =
      range === null || range[2] === "" ? file.length - 1 : Number(range[2]);
    return route.fulfill({
      status: range === null ? 200 : 206,
      contentType: "video/mp4",
      headers: {
        "Accept-Ranges": "bytes",
        ...(range === null
          ? {}
          : { "Content-Range": `bytes ${start}-${end}/${file.length}` }),
      },
      body: file.subarray(start, end + 1),
    });
  });
}

/** 追っかけの位置 (秒。情報の欄の「m:ss / m:ss」の左) */
async function chaseAt(page: Page): Promise<number> {
  const text =
    (await page
      .getByTestId("chase-controls")
      .getByText(/^\d+:\d\d \/ \d+:\d\d$/)
      .textContent()) ?? "";
  const [m = 0, s = 0] = text.split(" / ")[0]!.split(":").map(Number);
  return m * 60 + s;
}

const watchAt = (page: Page): Promise<number> =>
  page
    .getByTestId("watch-video")
    .evaluate((v) => (v as HTMLVideoElement).currentTime);

/** 追っかけを開き、何秒か映るまで待つ */
async function openChase(page: Page, id: number): Promise<void> {
  await playableFile(page, id);
  await goto(page, `/chase/${id}`);
  await expect(page.locator('[data-testid="live-raw"]')).toBeVisible({
    timeout: 30_000,
  });
  await expect
    .poll(() => chaseAt(page), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(8);
}

/** 全画面の API を持たない iPhone の横持ちに見立てた画面 (20-live-player と同じ) */
async function phone(browser: Browser): Promise<Page> {
  const context = await browser.newContext({
    viewport: { width: 844, height: 390 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  await page.addInitScript(() => {
    for (const proto of [Element.prototype, HTMLElement.prototype]) {
      delete (proto as Partial<Element>).requestFullscreen;
      delete (proto as { webkitRequestFullscreen?: unknown })
        .webkitRequestFullscreen;
    }
  });
  return page;
}

test("エンコードが終わったら、位置・全画面・一時停止を保って観る画面へ移る", async ({
  browser,
  page,
  request,
}) => {
  test.setTimeout(240_000);
  await syncEpg(request);
  const services = (await (await request.get("/api/services")).json()) as {
    id: number;
    now: { id: number } | null;
  }[];
  const programId = services.find((s) => s.id === MX.id)?.now?.id ?? null;
  expect(programId, `${MX.name} にいま放送中の番組が要る`).not.toBeNull();
  const small = await phone(browser);
  let id = 0;
  try {
    expect(
      (
        await request.post("/live?/record", {
          form: { service: String(MX.id) },
        })
      ).ok(),
    ).toBe(true);
    await expect(async () => {
      const list = (await (await request.get("/api/recordings")).json()) as {
        id: number;
        recording: boolean;
      }[];
      id = list.find((rec) => rec.recording)?.id ?? 0;
      expect(id).toBeGreaterThan(0);
    }).toPass({ timeout: 120_000, intervals: [500] });
    // 終わり近くでは移らない (`TAIL`)。観はじめてからエンコードが終わるまで、終わりとの間が残る長さを録っておく
    await page.waitForTimeout(40_000);

    await Promise.all([openChase(page, id), openChase(small, id)]);

    // PC は全画面にして、流したままにする
    await wakeControls(page, "chase");
    await page.getByTestId("chase-full").click();
    await expect(page.getByTestId("chase")).toHaveAttribute("data-filled", "");

    // スマホは枠を広げて、止めておく
    await wakeControls(small, "chase");
    await small.getByTestId("chase-full").click();
    await expect(small.getByTestId("chase")).toHaveAttribute("data-pseudo", "");
    await wakeControls(small, "chase");
    await small.getByTestId("chase-play").click();
    await expect(small.getByTestId("chase-play")).toHaveAttribute(
      "aria-label",
      "再生",
    );
    // 消音も引き継ぐ
    await wakeControls(page, "chase");
    const sound = page.getByTestId("chase-sound");
    if ((await sound.getAttribute("aria-label")) !== "音を出す")
      await sound.click();
    await expect(sound).toHaveAttribute("aria-label", "音を出す");
  } finally {
    await request.post("/guide?/cancel", {
      form: { programId: String(programId) },
    });
  }
  const paused = await chaseAt(small);
  const before = await chaseAt(page);

  // 押さなくても移る
  await Promise.all(
    [page, small].map((each) =>
      expect(each).toHaveURL(new RegExp(`/watch/${id}$`), { timeout: 90_000 }),
    ),
  );

  // PC は全画面のまま、先頭に戻らずに続きが流れる (先頭から流したのでは間に合わない時間で見る)
  await expect(page.getByTestId("watch-stage")).toHaveAttribute(
    "data-filled",
    "",
  );
  expect(await page.evaluate(() => document.fullscreenElement?.tagName)).toBe(
    "HTML",
  );
  await expect
    .poll(() => watchAt(page), { timeout: 5_000 })
    .toBeGreaterThan(before);
  expect(
    await page
      .getByTestId("watch-video")
      .evaluate((v) => (v as HTMLVideoElement).muted),
  ).toBe(true);
  const first = await watchAt(page);
  await expect
    .poll(() => watchAt(page), { timeout: 15_000 })
    .toBeGreaterThan(first + 0.5);

  // スマホは広げたまま、同じ位置で止まっている
  await expect(small.getByTestId("watch-stage")).toHaveAttribute(
    "data-pseudo",
    "",
  );
  await expect(small.locator("html")).toHaveAttribute(
    "data-stage-fullscreen",
    "",
  );
  await expect
    .poll(() => watchAt(small), { timeout: 15_000 })
    .toBeGreaterThan(paused - 1);
  expect(await watchAt(small)).toBeLessThan(paused + 2);
  expect(
    await small
      .getByTestId("watch-video")
      .evaluate((v) => (v as HTMLVideoElement).paused),
  ).toBe(true);

  // 時計も始めから正しい位置を出す
  await wakeControls(small, "watch-stage");
  const clock =
    (await small.getByTestId("watch-clock").textContent())?.trim() ?? "";
  const [m = 0, s = 0] = clock.split(" / ")[0]!.split(":").map(Number);
  expect(m * 60 + s).toBeGreaterThan(paused - 1);

  // 戻るでは広げたのをやめるだけで、観る画面に残る
  await small.goBack();
  await expect(small.getByTestId("watch-stage")).not.toHaveAttribute(
    "data-pseudo",
    "",
  );
  await expect(small).toHaveURL(new RegExp(`/watch/${id}$`));

  // 別の画面へ移ったら、本物の全画面も終える
  await wakeControls(page, "watch-stage");
  await page.getByTestId("watch-close").click();
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement === null))
    .toBe(true);
  await small.context().close();
});

import { spawnSync } from "node:child_process";
import { copyFileSync } from "node:fs";

import type { Page } from "@playwright/test";

import {
  cancelAllReservations,
  cellOf,
  expect,
  goto,
  stopGuideClock,
  syncEpg,
  test,
  upcoming,
  wakeControls,
} from "./helpers";

/**
 * **番組表と録画の一覧に戻ってきたら、離れる前に見ていた所を映す** (`#lib/keep-place.ts`)。
 * 戻ってきたとみなす決まり (一覧へ戻るリンク) は単体テスト (`#lib/came-back.test.ts`)。ここでは画面の上で効いているかを見る。
 *
 * 録画は DB に直に入れる (46 と同じ)。観終えた印を付けておき、開いたときに観終えていない録画へ送られないようにする。
 * 観る画面を開く 1 本 (30 本目) だけは本物のファイルを置く (ファイルが無いと観る画面は「まだ観られません」だけになり、「一覧へ戻る」が出ない)。
 * スマホの形は 320px の幅にする (地上波の局は 2 列で、390px では横に送れない)
 */
const HOUR = 3_600_000;
const COUNT = 40;

function sqlite(db: string, script: string): void {
  const done = spawnSync(
    "bun",
    [
      "-e",
      `import { Database } from 'bun:sqlite'; const db = new Database(process.env.SEED_DB); db.exec('PRAGMA busy_timeout = 5000'); ${script}`,
    ],
    { env: { ...process.env, SEED_DB: db }, encoding: "utf8" },
  );
  if (done.status !== 0)
    throw new Error(`DB に書けませんでした: ${done.stderr}`);
}

/** 広い形はヘッダー、スマホの形は下のタブのリンクを押す */
async function openTab(page: Page, slug: string): Promise<void> {
  const nav = page.getByTestId(`nav-${slug}`);
  if (await nav.isVisible()) await nav.click();
  else await page.getByTestId(`tab-${slug}`).click();
}

/** 表の箱の送り位置 */
function gridPlace(page: Page) {
  return page.getByTestId("guide-grid").evaluate((box) => ({
    left: Math.round(box.scrollLeft),
    top: Math.round(box.scrollTop),
  }));
}

/** 一覧の見えている所の上のほうにある行のキーと、画面の上からの位置 */
function topVisibleRow(page: Page) {
  return page.evaluate(() => {
    for (const row of document.querySelectorAll<HTMLElement>(
      '[data-testid="timeline"] [data-key]',
    )) {
      const box = row.getBoundingClientRect();
      if (box.height === 0 || box.top < 200) continue;
      return { key: row.dataset["key"] ?? "", top: Math.round(box.top) };
    }
    return null;
  });
}

/** その行の画面の上からの位置。描いていなければ null */
function rowTop(page: Page, key: string) {
  return page.evaluate(
    (key) =>
      document
        .querySelector(`[data-key="${CSS.escape(key)}"]`)
        ?.getBoundingClientRect().top ?? null,
    key,
  );
}

/** 一覧で、入れた行のうち 1 本を見えている所の真ん中に置き、上のほうの行を覚える */
async function scrollList(
  page: Page,
  row = "recording-row",
  name = "戻り位置試験 30",
) {
  await page
    .getByTestId(row)
    .filter({ hasText: name })
    .evaluate((node) => node.scrollIntoView({ block: "center" }));
  const anchor = await topVisibleRow(page);
  expect(anchor).not.toBeNull();
  return anchor!;
}

async function expectRowAt(
  page: Page,
  anchor: { key: string; top: number },
): Promise<void> {
  await expect
    .poll(async () => {
      const top = await rowTop(page, anchor.key);
      return top === null ? null : Math.abs(top - anchor.top) <= 2;
    })
    .toBe(true);
}

for (const [form, viewport] of [
  ["広い形", { width: 1280, height: 720 }],
  ["スマホの形", { width: 320, height: 640 }],
] as const) {
  test.describe(`戻ってきたら離れる前の位置 (${form})`, () => {
    test.use({ viewport });

    test.beforeAll(async ({ playwright, stack }) => {
      const request = await playwright.request.newContext({
        baseURL: stack.appUrl,
        extraHTTPHeaders: { Origin: stack.appUrl },
      });
      await syncEpg(request);
      await request.dispose();
      const now = Date.now();
      const file = `${stack.root}/keep-place.mkv`;
      copyFileSync("tests/fake/x264-bframes.mkv", file);
      sqlite(
        `${stack.root}/denpa.db`,
        `
        db.run("DELETE FROM recordings WHERE name LIKE '戻り位置試験%'");
        const rec = db.prepare('INSERT INTO recordings (service_id, service_name, name, series, start_at, end_at, finished_at, library_path, error, watched_at, created_at, updated_at) VALUES (211, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${now}, ${now})');
        for (let i = 1; i <= ${COUNT}; i++) {
          const start = ${now} - i * ${3 * HOUR};
          rec.run('BS11', '戻り位置試験 ' + i, '戻り位置試験 ' + i, start, start + 1800000, start + 1800000, i === 30 ? '${file}' : '/media/encoded/seed/keep-' + i + '.mkv', null, ${now});
        }
        `,
      );
    });
    test.afterAll(({ stack }) => {
      sqlite(
        `${stack.root}/denpa.db`,
        `db.run("DELETE FROM recordings WHERE name LIKE '戻り位置試験%'");`,
      );
    });

    test("番組表: ほかの画面から戻ると、縦と横の位置が戻る。タブで開き直すと「いま」へ送る", async ({
      page,
    }) => {
      // 「いま」を表の真ん中あたりに置き、先頭 (4:00) 近くの位置と見分けが付くようにする
      await stopGuideClock(page, 12);
      await goto(page, "/guide?type=GR");
      const opened = await gridPlace(page);
      await page.getByTestId("guide-grid").evaluate((box) => {
        box.scrollTo({ left: box.scrollWidth, top: 300, behavior: "instant" });
      });
      const before = await gridPlace(page);
      expect(Math.abs(before.top - opened.top)).toBeGreaterThan(100);
      if (form === "スマホの形") expect(before.left).toBeGreaterThan(0);

      await openTab(page, "home");
      await page.waitForURL((url) => url.pathname === "/");
      await page.goBack();
      await page.waitForURL((url) => url.pathname === "/guide");
      await expect.poll(() => gridPlace(page)).toEqual(before);

      // タブで開き直したときは、開いたときの位置 (「いま」と左端)
      await openTab(page, "home");
      await page.waitForURL((url) => url.pathname === "/");
      await openTab(page, "guide");
      await page.waitForURL((url) => url.pathname === "/guide");
      await expect
        .poll(async () => {
          const place = await gridPlace(page);
          return place.left === 0 && Math.abs(place.top - opened.top) <= 2;
        })
        .toBe(true);
    });

    test("番組表: 右のほうの局で予約しても、表の位置はそのまま", async ({
      page,
    }) => {
      await goto(page, "/guide?type=GR");
      // いちばん右の列の、これから始まる番組
      let target = (await upcoming(page))[0];
      let right = Number.NEGATIVE_INFINITY;
      for (const cell of await upcoming(page)) {
        const x = await cellOf(page, cell.programId).evaluate(
          (el) => el.getBoundingClientRect().left,
        );
        if (x > right) {
          right = x;
          target = cell;
        }
      }
      const cell = cellOf(page, target.programId);
      await cell.scrollIntoViewIfNeeded();
      const before = await gridPlace(page);
      if (form === "スマホの形") expect(before.left).toBeGreaterThan(0);

      await cell.getByTestId("program-button").click();
      await page.getByTestId("detail-reserve").click();
      await expect(page.getByTestId("program-detail")).toBeHidden();
      // 予約のあとの読み直しが済んでから見る (マスに予約の印が付く)
      await expect(cell.getByTestId("program-button")).toHaveAttribute(
        "data-state",
        /.+/,
      );
      expect(await gridPlace(page)).toEqual(before);

      await cancelAllReservations(page);
    });

    test("録画の一覧: ほかの画面から戻ると、見ていた行が同じ高さに戻る", async ({
      page,
    }) => {
      await goto(page, "/");
      const anchor = await scrollList(page);

      await openTab(page, "guide");
      await page.waitForURL((url) => url.pathname === "/guide");
      await page.goBack();
      await page.waitForURL((url) => url.pathname === "/");
      await expectRowAt(page, anchor);
    });

    /*
     * 開いた瞬間に描く予約は近い 15 行だけ。その先まで送ってから戻ると、見ていた行がまだ無く「いま」へ送っていた
     */
    test("録画の一覧: 遠い予約まで送ってから戻っても、見ていた行が同じ高さに戻る", async ({
      page,
      stack,
    }) => {
      const now = Date.now();
      sqlite(
        `${stack.root}/denpa.db`,
        `
        const res = db.prepare("INSERT INTO reservations (program_id, service_id, name, start_at, end_at, manual, state, created_at, updated_at) VALUES (?, (SELECT id FROM services ORDER BY id LIMIT 1), ?, ?, ?, 1, 'scheduled', ${now}, ${now})");
        for (let i = 1; i <= 30; i++) {
          const start = ${now} + i * ${24 * HOUR};
          res.run(980300 + i, '戻り位置予約 ' + i, start, start + 1800000);
        }
        `,
      );
      try {
        await goto(page, "/");
        const anchor = await scrollList(
          page,
          "reservation-row",
          "戻り位置予約 24",
        );

        await openTab(page, "guide");
        await page.waitForURL((url) => url.pathname === "/guide");
        await page.goBack();
        await page.waitForURL((url) => url.pathname === "/");
        await expectRowAt(page, anchor);
      } finally {
        sqlite(
          `${stack.root}/denpa.db`,
          `db.run("DELETE FROM reservations WHERE program_id BETWEEN 980301 AND 980330");`,
        );
      }
    });

    test("録画の一覧: 観る画面の「一覧へ戻る」で戻ると、見ていた行が同じ高さに戻る", async ({
      page,
    }) => {
      await goto(page, "/");
      const anchor = await scrollList(page);

      await page
        .getByTestId("recording-row")
        .filter({ hasText: "戻り位置試験 30" })
        .getByTestId("row-open")
        .click();
      await page.waitForURL((url) => url.pathname.startsWith("/watch/"));
      await page.locator('[data-hydrated="true"]').waitFor();
      await wakeControls(page, "watch-stage");
      await page.getByTestId("watch-close").click();
      await page.waitForURL((url) => url.pathname === "/");
      await expectRowAt(page, anchor);
    });
  });
}

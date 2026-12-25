import { spawnSync } from "node:child_process";

import { expect, flipSetting, goto, test } from "./helpers";
import { sharedRecording } from "./watch";

/**
 * 番組詳細のドロップ (`recordings.drop_places`)。数え方は `recorder-drops.test.ts` と `recording-drops.test.ts` で見るので、
 * ここでは出し方と、押すとその場面から観られることを見る
 */
const watchable = sharedRecording();

/**
 * 録画の行に、番組の始めからの秒でドロップを置く。番組の長さと先頭の時刻も決め、再生位置が番組の始めからの秒と同じになるようにする。
 * Playwright は CI では node で動くので、`bun:sqlite` は bun を 1 回起こして使う
 */
function putDrops(db: string, id: string, seconds: number[]): void {
  const done = spawnSync(
    "bun",
    [
      "-e",
      `import { Database } from 'bun:sqlite';
       const db = new Database(process.env.SEED_DB);
       db.exec('PRAGMA busy_timeout = 5000');
       const id = Number(process.env.SEED_ID);
       const { start_at } = db.query('SELECT start_at FROM recordings WHERE id = ?').get(id);
       const places = JSON.parse(process.env.SEED_DROPS).map((at) => start_at + at * 1000);
       db.query('UPDATE recordings SET drop_places = ?, end_at = ?, ts_head = ?, encode_skip = 0, cm_kept = NULL, video_loss = NULL WHERE id = ?')
         .run(JSON.stringify(places), start_at + 4_000_000, start_at, id);`,
    ],
    {
      env: {
        ...process.env,
        SEED_DB: db,
        SEED_ID: id,
        SEED_DROPS: JSON.stringify(seconds),
      },
      encoding: "utf8",
    },
  );
  if (done.status !== 0)
    throw new Error(`DB に書けませんでした: ${done.stderr}`);
}

test.describe("録画のドロップ", () => {
  test("番組詳細に出し、押すとその 5 秒手前から観る", async ({
    page,
    request,
    stack,
  }) => {
    test.setTimeout(180_000);
    const id = await watchable(page, request);
    const db = `${stack.root}/denpa.db`;
    const row = page.locator(
      `[data-testid="recording-row"][data-recording-id="${id}"]`,
    );
    const detail = page.getByTestId("program-detail");

    putDrops(db, id, []);
    await goto(page, "/");
    await row.getByTestId("detail-button").click();
    await expect(detail.getByTestId("detail-no-drops")).toHaveText(
      "ドロップなし",
    );
    await expect(detail.getByTestId("detail-drops")).toHaveCount(0);

    // 番組のあと (後ろのマージン) のものは数えない。並べるのは 10 か所まで
    const seconds = [
      83,
      415,
      ...Array.from({ length: 10 }, (_, i) => 3600 + i * 20),
    ];
    putDrops(db, id, [...seconds, 4005]);
    await goto(page, "/");
    await row.getByTestId("detail-button").click();
    await expect(detail.getByTestId("detail-no-drops")).toHaveCount(0);
    await expect(detail.getByTestId("detail-drops")).toContainText(
      "ドロップ 12 か所",
    );
    const drops = detail.getByTestId("detail-drop");
    await expect(drops).toHaveCount(10);
    await expect(drops.nth(0)).toHaveText("1:23");
    await expect(drops.nth(2)).toHaveText("1:00:00");
    await expect(detail.getByTestId("detail-drops-more")).toHaveText(
      "ほか 2 か所",
    );
    await expect(drops.nth(1)).toHaveAttribute(
      "href",
      new RegExp(String.raw`/watch/${id}\?drop=415\.0$`),
    );
    await drops.nth(1).click();
    await expect(page).toHaveURL(/\?drop=415\.0$/);
    await expect(page.getByTestId("watch-video")).toBeVisible();
  });

  /** 偽の録画は読めないので、位置は映像の要素に持たせる (22-watch-clips と同じ) */
  test("観る画面で押すと、CM の中でもその場面が流れ、ほかの CM は飛ばす", async ({
    page,
    request,
    stack,
  }) => {
    test.setTimeout(180_000);
    const id = await watchable(page, request);
    putDrops(`${stack.root}/denpa.db`, id, [83, 422]);
    await page.route("**/api/recordings/*/chapters", (route) =>
      route.fulfill({
        json: {
          chapters: [
            { start: 0, end: 400, title: "本編" },
            { start: 400, end: 415, title: "CM" },
            { start: 415, end: 430, title: "CM" },
            { start: 430, end: 445, title: "CM" },
            { start: 445, end: 1000, title: "本編" },
          ],
        },
      }),
    );
    await goto(page, `/watch/${id}`);
    await expect(page.getByTestId("watch-seek")).toHaveAttribute(
      "data-cm",
      "400-445",
    );
    const video = page.getByTestId("watch-video");
    await video.evaluate((el) => {
      const w = window as unknown as { seekTo: number };
      w.seekTo = 200;
      Object.defineProperty(el, "duration", { value: 1000 });
      Object.defineProperty(el, "currentTime", {
        get: () => w.seekTo,
        set: (to: number) => {
          w.seekTo = to;
        },
      });
      el.dispatchEvent(new Event("loadedmetadata"));
    });
    /** 再生が `at` 秒まで進んだことにして、そのあとの位置を返す */
    const play = async (at: number): Promise<number> => {
      await video.evaluate((el, to) => {
        (window as unknown as { seekTo: number }).seekTo = to;
        el.dispatchEvent(new Event("timeupdate"));
      }, at);
      return position();
    };
    const position = () =>
      page.evaluate(() => (window as unknown as { seekTo: number }).seekTo);
    await play(200);

    // 偽の録画はロゴでの判定に失敗していて、CM 飛ばしは外れて始まる。入れておく
    await flipSetting(page, "watch", "skip-cm");
    await expect(page.getByTestId("watch-skip-cm")).toHaveAttribute(
      "aria-checked",
      "true",
    );

    const drop = page
      .getByTestId("watch-facts")
      .getByRole("button", { name: "7:02 から再生" });
    await drop.click();
    await expect.poll(position).toBe(417);
    // CM の中でも飛ばず、少し戻しても飛ばない
    expect(await play(418)).toBe(418);
    expect(await play(416)).toBe(416);
    // 次の CM は飛ぶ
    await play(431);
    await expect.poll(position).toBe(445);
  });
});

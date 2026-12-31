import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  expect,
  reserveSoon,
  setRecording,
  syncEpg,
  test,
  waitWatchable,
} from "./helpers";

/** その録画の元の TS (`<名前>-<録画 ID>.m2ts`) にある、スクランブルが掛かったままのパケットの数 */
function scrambledPackets(dir: string, id: string | null): number {
  const names = readdirSync(dir).filter((name) => name.endsWith(`-${id}.m2ts`));
  expect(names).toHaveLength(1);
  const buffer = readFileSync(join(dir, names[0]!));
  expect(buffer[0]).toBe(0x47);
  let count = 0;
  for (let i = 0; i + 188 <= buffer.length; i += 188)
    if ((buffer[i + 3]! & 0xc0) !== 0) count++;
  return count;
}

/**
 * カードが読めていない状態で録れてしまった TS の扱い。
 *
 * 電波は二度と戻ってこないので、スクランブルされたままでも録画は止めない。
 * 代わりにエンコードの前に見て、掛かったままならエージェントにリクエストして復号する
 * (カードを読めるのはあちらのコンテナだけ)。
 *
 * ライブで局がスクランブルされたまま届いたときは `15-scramble-live` (1 本で CI の組の時間を押し上げていたので分けた)
 */
test.describe("スクランブルされたまま録れたとき", () => {
  test.afterEach(async ({ request, stack }) => {
    await request.post(`${stack.agentUrl}/__control/scrambled?on=0`);
  });

  test("録画は止めず、エンコードの前に自動で復号する", async ({
    page,
    request,
    stack,
  }) => {
    test.setTimeout(180_000);
    await syncEpg(request);

    // カードが読めていない状態にする
    await request.post(`${stack.agentUrl}/__control/scrambled?on=1`);

    const programId = await reserveSoon(page, request, "BS");
    const row = `[data-testid="recording-row"][data-program-id="${programId}"]`;

    // 録画自体は失敗しない。復号まで済んで再生できるようになる
    await waitWatchable(page, page.locator(row));

    // 失敗の理由は詳細にしか出ない。何も起きていないので 1 つも無いこと
    await page.locator(row).getByTestId("detail-button").click();
    await expect(page.getByTestId("program-detail")).toBeVisible();
    await expect(page.getByTestId("detail-error")).toHaveCount(0);
    await page.getByTestId("detail-close").click();
  });

  test("元の TS を残す設定なら、残るのは復号済みの TS だけ", async ({
    page,
    request,
    stack,
  }) => {
    test.setTimeout(180_000);
    await syncEpg(request);
    await request.post(`${stack.agentUrl}/__control/scrambled?on=1`);

    await setRecording(request, { keepOriginal: true });
    try {
      const programId = await reserveSoon(page, request, "BS");
      const row = `[data-testid="recording-row"][data-program-id="${programId}"]`;

      await waitWatchable(page, page.locator(row));

      // 掛かったままの TS を取っておいても、あとから復号できる保証は無いので置き換える
      const id = await page.locator(row).getAttribute("data-recording-id");
      expect(scrambledPackets(stack.rawDir, id)).toBe(0);

      /*
       * 元の TS を残しているなら、その大きさも行に出す。
       * エンコード済みのぶんしか出していなかった頃は、消していいのか・
       * どれだけ空くのかが画面から分からなかった
       */
      await expect(page.locator(row).getByTestId("row-body")).toContainText(
        "元の TS",
      );

      /*
       * **名指しした側が本当に来ること** (`file?source=`)。アプリは録画の一覧の `files` から
       * 選んで名指しする。同じものが返ってきたら、選んだ意味が無い。
       * エンコードしたほうは Matroska、元は MPEG-TS で返る
       */
      const typeOf = async (source: string) => {
        const got = await request.get(
          `/api/recordings/${id}/file?source=${source}`,
          {
            headers: { Range: "bytes=0-99" },
          },
        );
        expect(got.status()).toBe(206);
        return got.headers()["content-type"];
      };
      expect(await typeOf("ts")).toBe("video/mp2t");
      expect(await typeOf("encoded")).toBe("video/x-matroska");
    } finally {
      await setRecording(request);
    }
  });
});

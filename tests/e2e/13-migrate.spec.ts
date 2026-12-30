import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import {
  clearRules,
  expect,
  expectTokenRefused,
  goto,
  pairToken,
  syncEpg,
  test,
} from "./helpers";

/**
 * EPGStation からの引き継ぎ。偽の EPGStation (`tests/fake/epgstation.ts`。v3、番組名は作り物) に向けて、
 * 下見 → 取り込みで録画とルールが入ること、繋がらない URL ではその場で理由が出ることを見る。
 * 続きから取る・長さを確かめる・空きが足りないときなどの細かいところは単体テスト (`migrate-import.test.ts`)
 */
test.describe("EPGStation からの引き継ぎ", () => {
  test.beforeEach(async ({ request, stack }) => {
    // 偽 EPGStation の振る舞いを既定 (v3・切らない) に戻す
    await request.post(`${stack.epgstationUrl}/__control/mode`, { data: {} });
  });

  test("アクセストークンでは引き継ぎを始めることも中断することもできない", async ({
    request,
    stack,
  }) => {
    const token = await pairToken(request, "E2E の引き継ぎ");
    /** 偽の EPGStation が受けた問い合わせの数 (ワーカーの中で前のテストのぶんも数えている) */
    const asked = async () =>
      (
        (await (
          await request.get(`${stack.epgstationUrl}/__control/state`)
        ).json()) as { authorizations: unknown[] }
      ).authorizations.length;
    const before = await asked();
    await expectTokenRefused(request, token, stack.appUrl, "migrate", {
      url: stack.epgstationUrl,
      apply: "on",
    });
    await expectTokenRefused(request, token, stack.appUrl, "migrateCancel");
    await expectTokenRefused(request, token, stack.appUrl, "migrateEdcb", {
      target: "127.0.0.1:4510",
      apply: "on",
    });
    // 断ったので、偽の EPGStation には問い合わせていない (ブラウザからは下の「下見をして、取り込める」で通る)
    expect(await asked()).toBe(before);
  });

  test("繋がらない URL では始めず、理由が出る", async ({ page }) => {
    await goto(page, "/settings/integrations");
    await page.getByTestId("epgstation-url").fill("http://127.0.0.1:1");
    await page.getByTestId("migrate-run").click();

    // 裏で走らせてから失敗にしない。押した結果としてその場で出る
    await expect(page.getByTestId("settings-error")).toContainText(
      "EPGStation (http://127.0.0.1:1) に繋がりません",
    );
    // 入れた URL は欄に残る
    await expect(page.getByTestId("epgstation-url")).toHaveValue(
      "http://127.0.0.1:1",
    );
  });

  /*
   * 送り終えたときにボタンを押せるように戻す `submitting` が、返事で押せなくなった「実行中…」まで戻していた
   * (押すと「すでに実行中です」と断られる)。バージョンだけ答えてあとは答えない相手に繋ぎ、実行中のまま止めておく
   */
  test("実行中は「実行中…」を押せず、中断すると押せる", async ({ page }) => {
    const silent = createServer((req, res) => {
      if (req.url === "/api/version")
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ version: "3.0.0" }));
    });
    await new Promise<void>((resolve) =>
      silent.listen(0, "127.0.0.1", resolve),
    );
    try {
      const { port } = silent.address() as AddressInfo;
      await goto(page, "/settings/integrations");
      await page.getByTestId("epgstation-url").fill(`http://127.0.0.1:${port}`);
      const run = page.getByTestId("migrate-run");
      await run.click();
      await expect(page.getByTestId("migrate-cancel")).toBeVisible();
      await expect(run).toHaveText("実行中…");
      // 送り終えてから見る (送っている間はどのボタンも押せない)
      await expect(page.getByTestId("migrate-cancel")).toBeEnabled();
      await expect(run).toBeDisabled();

      await page.getByTestId("migrate-cancel").click();
      await expect(page.getByTestId("migrate-progress")).toHaveAttribute(
        "data-state",
        "canceled",
      );
      await expect(run).toHaveText("実行");
      await expect(run).toBeEnabled();
    } finally {
      silent.closeAllConnections();
      silent.close();
    }
  });

  test("下見をして、取り込める", async ({ page, request, stack }) => {
    await syncEpg(request);
    await goto(page, "/settings/integrations");
    await page.getByTestId("epgstation-url").fill(stack.epgstationUrl);
    // 既定は下見。チェックを入れない限りファイルも DB も触らない
    await expect(page.getByTestId("migrate-apply")).not.toBeChecked();
    await page.getByTestId("migrate-run").click();
    await expect(page.getByTestId("migrate-started")).toBeVisible();

    const progress = page.getByTestId("migrate-progress");
    await expect(progress).toHaveAttribute("data-state", "done");
    // 正規表現と時刻指定のルールは飛ぶ
    await expect(page.getByTestId("migrate-rules")).toContainText(
      "ルール 2 件 / 対象外 2 件",
    );
    // ルールで録った録画 (録画中のものも) を履歴に入れる
    await expect(page.getByTestId("migrate-history")).toContainText(
      "録画の履歴 2 件",
    );
    const log = page.getByTestId("migrate-log");
    await expect(log).toContainText("EPGStation 3.0.0-beta4");
    await expect(log).toContainText("取り込む(予定): 引き継ぎテスト #1");
    await expect(log).toContainText("正規表現のルールは取り込めません");
    await expect(log).toContainText(
      "BS4K は denpa に無いので種別から外しました",
    );
    // 取得する大きさと置き場の空き
    await expect(log).toContainText("取り込む 3 件");
    await expect(log).toContainText("空き");
    await expect(page.getByTestId("epgstation-url")).toHaveValue(
      stack.epgstationUrl,
    );

    await page.getByTestId("migrate-apply").check();
    await page.getByTestId("migrate-run").click();
    await expect(log).toContainText("取り込む: 引き継ぎテスト #1");
    await expect(progress).toHaveAttribute("data-state", "done");
    // ファイルの無いものと、取りに行くと 404 のものは「ファイル無し」
    await expect(page.getByTestId("migrate-recordings")).toContainText(
      "新規 2 件 / 取り込み済み 0 件 / ファイル無し 2 件 / 失敗 0 件",
    );

    // もう一度回しても増えない
    await page.getByTestId("migrate-apply").check();
    await page.getByTestId("migrate-run").click();
    await expect(page.getByTestId("migrate-recordings")).toContainText(
      "新規 0 件 / 取り込み済み 2 件",
    );
    await expect(progress).toHaveAttribute("data-state", "done");

    await goto(page, "/rules");
    await expect(
      page.getByTestId("rule-row").filter({ hasText: "引き継ぎテスト" }),
    ).toHaveCount(1);
    await clearRules(page);

    // 入った録画を消しておく (同じワーカーのほかのテストが数える録画を乱さない)
    const list = (await (await request.get("/api/recordings")).json()) as {
      id: number;
      name: string;
    }[];
    const imported = list.filter((item) =>
      item.name.startsWith("引き継ぎテスト"),
    );
    expect(imported.map((item) => item.name).sort()).toEqual([
      "引き継ぎテスト #1",
      "引き継ぎテスト #2",
    ]);
    for (const item of imported) {
      const res = await request.delete(`/api/recordings/${item.id}`, {
        headers: { "Content-Type": "application/json" },
      });
      expect(res.status()).toBe(204);
    }
  });
});

/**
 * EDCB からの引き継ぎ。偽の EpgTimerSrv (`tests/fake/edcb.ts`。番組名は作り物) に TCP で繋いで、
 * 下見で件数と記録が出ること、取り込むとルールが入ること、アクセス制御で切られたらその場で理由が出ることを見る。
 * 細かい読み方と写し方は単体テスト (`edcb-ctrlcmd.test.ts`・`migrate-edcb.test.ts`)
 */
test.describe("EDCB からの引き継ぎ", () => {
  test.beforeEach(async ({ request, stack }) => {
    await request.post(`${stack.edcbControlUrl}/__control/mode`, { data: {} });
  });

  test("受けてすぐ切られたら始めず、アクセス制御を見るよう出る", async ({
    page,
    request,
    stack,
  }) => {
    await request.post(`${stack.edcbControlUrl}/__control/mode`, {
      data: { deny: true },
    });
    await goto(page, "/settings/integrations");
    await page.getByTestId("edcb-target").fill(stack.edcbTarget);
    await page.getByTestId("edcb-run").click();
    await expect(page.getByTestId("settings-error")).toContainText(
      "アクセス制御 (TCPAccessControlList)",
    );
    // 入れた宛先は欄に残る
    await expect(page.getByTestId("edcb-target")).toHaveValue(stack.edcbTarget);
  });

  test("EpgTimerSrv から下見をして、取り込める", async ({
    page,
    request,
    stack,
  }) => {
    await syncEpg(request);
    await goto(page, "/settings/integrations");
    await page.getByTestId("edcb-target").fill(stack.edcbTarget);
    await expect(page.getByTestId("edcb-apply")).not.toBeChecked();
    await page.getByTestId("edcb-run").click();
    await expect(page.getByTestId("migrate-started")).toBeVisible();

    const progress = page.getByTestId("migrate-progress");
    await expect(progress).toHaveAttribute("data-state", "done");
    await expect(page.getByTestId("migrate-rules")).toContainText(
      "ルール 1 件 / 対象外 1 件",
    );
    await expect(page.getByTestId("migrate-history")).toContainText(
      "録画の履歴 1 件",
    );
    const log = page.getByTestId("migrate-log");
    await expect(log).toContainText("録画済み 1 件・ルール 2 件・予約 1 件");
    await expect(log).toContainText("ルール(予定): 引き継ぎテスト");
    await expect(log).toContainText("正規表現のルールは取り込めません");
    await expect(log).toContainText("ルールが作った予約 1 件は");
    await expect(page.getByTestId("edcb-target")).toHaveValue(stack.edcbTarget);

    await page.getByTestId("edcb-apply").check();
    await page.getByTestId("edcb-run").click();
    await expect(log).toContainText("ルール: 引き継ぎテスト");
    await expect(progress).toHaveAttribute("data-state", "done");

    await goto(page, "/rules");
    await expect(
      page.getByTestId("rule-row").filter({ hasText: "引き継ぎテスト" }),
    ).toHaveCount(1);
    await clearRules(page);
  });
});

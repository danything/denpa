import { expect, expectTokenRefused, goto, pairToken, test } from "./helpers";

/**
 * sonae から緊急地震速報を受ける URL (設定の「連携」の「緊急地震速報」と `POST /api/eew/<秘密>`)。
 * 発行した URL だけが通り、再発行・削除で前の URL は 404 になる。アクセストークンでは触れない
 */
test.describe("緊急地震速報の URL", () => {
  test("発行した URL で受けると最後に受けた時刻が出て、再発行・削除で前の URL は 404 になる", async ({
    page,
    request,
  }) => {
    await goto(page, "/settings/integrations#eew");
    const section = page.locator("#eew");
    // 前のテストが発行していれば消しておく
    if (await section.getByTestId("eew-delete").isVisible()) {
      await section.getByTestId("eew-delete").click();
      await section.getByTestId("eew-delete-confirm").click();
    }
    await section.getByTestId("eew-issue").click();
    const url = await section.getByTestId("eew-url").inputValue();
    expect(url).toMatch(/\/api\/eew\/[A-Za-z0-9_-]{43}$/);
    const path = new URL(url).pathname;
    await expect(section.getByTestId("eew-received")).toContainText(
      "まだ受けていません",
    );

    // 同じ画面のほかの節のボタンを押しても、URL は出したまま (あとから見返せないので、消えると発行し直しになる)
    await page.getByTestId("webhook-url").fill("x");
    await page.getByTestId("webhook-add").click();
    await expect(page.getByTestId("settings-error").first()).toContainText(
      "http(s) で始まる URL を入れてください",
    );
    await expect(section.getByTestId("eew-url")).toHaveValue(url);

    // sonae の「試しに送る」(event の無い本文) で、最後に受けた時刻が進む
    const tested = await request.post(path, {
      data: { text: "sonae からのテスト送信です" },
    });
    expect(tested.status()).toBe(204);
    // 秘密が合わなければ、無いページと同じ 404
    const wrong = await request.post(
      path.replace(/.$/, (c) => (c === "A" ? "B" : "A")),
      {
        data: { text: "x" },
      },
    );
    expect(wrong.status()).toBe(404);
    // 形式に合わない本文は 400
    const bad = await request.post(path, {
      data: { body: "x", event: { type: "eew" } },
    });
    expect(bad.status()).toBe(400);

    // ハッシュだけ違う URL へは読み直さないので、ハッシュ無しで開き直す
    await goto(page, "/settings/integrations");
    await expect(section.getByTestId("eew-received")).not.toContainText(
      "まだ受けていません",
    );
    // URL はあとから見返せない
    await expect(section.getByTestId("eew-url")).toHaveCount(0);

    // 再発行は 2 回押し。前の URL は 404 になる
    await section.getByTestId("eew-reissue").click();
    await section.getByTestId("eew-reissue-confirm").click();
    const next = await section.getByTestId("eew-url").inputValue();
    expect(next).not.toBe(url);
    expect((await request.post(path, { data: { text: "x" } })).status()).toBe(
      404,
    );
    const nextPath = new URL(next).pathname;
    expect(
      (await request.post(nextPath, { data: { text: "x" } })).status(),
    ).toBe(204);

    await section.getByTestId("eew-delete").click();
    await section.getByTestId("eew-delete-confirm").click();
    await expect(section.getByTestId("eew-issue")).toBeVisible();
    expect(
      (await request.post(nextPath, { data: { text: "x" } })).status(),
    ).toBe(404);
  });

  test("アクセストークンでは発行・再発行・削除できない", async ({
    request,
    stack,
  }) => {
    const token = await pairToken(request, "緊急地震速報のテスト");
    for (const action of ["issueEew", "reissueEew", "deleteEew"])
      await expectTokenRefused(request, token, stack.appUrl, action);
  });
});

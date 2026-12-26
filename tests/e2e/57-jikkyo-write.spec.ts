import type { Page } from "@playwright/test";

import { MX } from "../fake/services";
import { expect, goto, pickCodec, test, wakeControls } from "./helpers";
import { deviceOn, fakeComments, type OfficialPost, setJikkyo } from "./jikkyo";

/**
 * **ライブで実況に書き込む** (docs/watch.md の「実況」)。denpa-hub へ (denpa のサーバ経由で) 書くときと、ニコニコと連携して
 * denpa のサーバから公式のニコニコ実況へ送るときを見る。偽物の作り方と、テストどうしが状態を当てにしないことは 57-jikkyo の冒頭にある
 */

// ライブは MPEG-2 のまま観る (`pickCodec`)。MPEG-2 をデコードできる端末として開く (`stack.ts` の `liveWithoutMpeg2`)
test.use({ liveMpeg2: true });

/** 書き込みが CSP に止められていないか (読み込む前に控えを仕掛ける) */
async function watchViolations(page: Page): Promise<() => Promise<string[]>> {
  await page.addInitScript(() => {
    const seen = window as unknown as { __csp: string[] };
    seen.__csp = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      seen.__csp.push(`${event.effectiveDirective} ${event.blockedURI}`);
    });
  });
  return () =>
    page.evaluate(() => (window as unknown as { __csp: string[] }).__csp);
}

/** ライブを MPEG-2 で観る (放送時刻が進むように)。コメントの一覧の下に書き込む 1 行が付く */
async function openWriting(
  page: Page,
  idle = "denpa-hub に書きます",
): Promise<void> {
  await deviceOn(page);
  await goto(page, `/live?service=${MX.id}`);
  await expect(page.getByTestId("live-title")).toBeVisible();
  await wakeControls(page, "live-frame");
  await pickCodec(page, "live", "mpeg2");
  await expect(page.getByTestId("jikkyo-list")).toBeVisible();
  // 開いただけではフォーカスを取らない (スマホでキーボードが出ない)
  await expect(page.getByTestId("jikkyo-compose-input")).not.toBeFocused();
  // 映像が出て「いま」に追い付くまで
  await expect(page.getByTestId("jikkyo-compose-line")).toHaveText(idle, {
    timeout: 20_000,
  });
}

test.describe("ライブで実況に書き込む", () => {
  test("選んだ色・位置・大きさで送り、すぐ流す。戻ってきた同じものは 2 度流さない", async ({
    page,
  }) => {
    await setJikkyo(page, true);
    try {
      const csp = await watchViolations(page);
      const nx = await fakeComments({ quiet: true });
      await openWriting(page);
      // 投稿の決まりと削除の依頼の窓口へ 1 行でリンクする
      await expect(page.getByTestId("jikkyo-compose-rules")).toHaveAttribute(
        "href",
        "https://github.com/danything/denpa-hub/blob/main/docs/rules.md",
      );

      await page.getByTestId("jikkyo-style-button").click();
      await page.getByTestId("jikkyo-color-red").click();
      await page.getByTestId("jikkyo-position-shita").click();
      await page.getByTestId("jikkyo-size-big").click();
      await expect(page.getByTestId("jikkyo-color-red")).toHaveAttribute(
        "aria-pressed",
        "true",
      );

      const input = page.getByTestId("jikkyo-compose-input");
      await input.fill("自分の書き込み");
      await input.press("Enter");
      await expect(input).toHaveValue("");
      expect(await nx.posts()).toHaveLength(1);
      expect((await nx.posts())[0]).toMatchObject({
        channel: "jk9",
        text: "自分の書き込み",
        color: "red",
        position: "shita",
        size: "big",
      });
      // 書いた人の ID は denpa のサーバが作る (ログインの subject や Cookie そのものは hub へ送らない)
      expect((await nx.posts())[0]!.author).toMatch(/^[A-Za-z0-9_-]{22}$/);

      const mine = page.getByTestId("jikkyo-comment");
      await expect(mine).toHaveCount(1);
      await expect(mine).toHaveText("自分の書き込み");
      await expect(mine).toHaveClass(/\bmine\b/);
      await expect(mine).toHaveCSS("color", "rgb(255, 0, 0)");
      // 下に止める (枠の下半分)
      const frame = (await page.getByTestId("jikkyo-layer").boundingBox())!;
      const box = (await mine.boundingBox())!;
      expect(box.y - frame.y).toBeGreaterThan(frame.height / 2);
      // hub から戻ってきた同じもの (同じ id) は流さない
      await page.waitForTimeout(1_000);
      await expect(mine).toHaveCount(1);

      // 3 秒空けないと送らない
      await input.fill("続けて");
      await input.press("Enter");
      await expect(page.getByTestId("jikkyo-compose-line")).toHaveText(
        "続けて送るには 3 秒あけてください",
      );
      await expect(input).toHaveValue("続けて");
      expect(await nx.posts()).toHaveLength(1);

      // 一覧の中なので ✕ は無い (しまうのは右端の列のボタン)
      await expect(page.getByTestId("jikkyo-compose-close")).toHaveCount(0);
      // 選んだものは端末ごとに覚える。覚えていた一覧で開いたときは、入力欄へフォーカスを移さない
      await page.reload();
      await page.locator('[data-hydrated="true"]').waitFor();
      await expect(page.getByTestId("jikkyo-compose-input")).toBeVisible();
      await expect(page.getByTestId("jikkyo-compose-input")).not.toBeFocused();
      await page.getByTestId("jikkyo-style-button").click();
      await expect(page.getByTestId("jikkyo-position-shita")).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      expect(await csp()).toEqual([]);
    } finally {
      await setJikkyo(page, false);
    }
  });

  test("受け付けられなければ、理由を 1 行で出して本文を残す。Esc で一覧ごとしまう", async ({
    page,
  }) => {
    await setJikkyo(page, true);
    try {
      await fakeComments({ quiet: true, reply: "rejected" });
      await openWriting(page);
      const input = page.getByTestId("jikkyo-compose-input");
      await input.fill("断られる書き込み");
      await page.getByTestId("jikkyo-compose-send").click();
      await expect(page.getByTestId("jikkyo-compose-line")).toHaveText(
        "この書き込みは受け付けられませんでした",
      );
      await expect(input).toHaveValue("断られる書き込み");
      await expect(page.getByTestId("jikkyo-comment")).toHaveCount(0);
      // 番組の中身を開いて列を入れ替えても、書きかけは残る
      await page.getByTestId("live-channel-detail").first().click();
      await expect(page.getByTestId("live-detail")).toBeVisible();
      await expect(input).toHaveValue("断られる書き込み");
      await page.getByTestId("live-detail-close").click();
      await expect(input).toHaveValue("断られる書き込み");
      await input.press("Escape");
      await expect(input).not.toBeFocused();
      await expect(input).toHaveValue("断られる書き込み");
    } finally {
      await setJikkyo(page, false);
    }
  });

  /*
   * 色・位置・大きさは種別のタブと同じ並び (`.segmented`)。選んでいるものの見た目はどのまとまりでも同じで、塗らない。
   * 色の 8 つは列の幅に入らないので、4 つずつ 2 行にそろえる (6 と 2 に崩さない)
   */
  test("色・位置・大きさの選んでいるものは同じ見た目で、色は 4 つずつ並ぶ", async ({
    page,
  }) => {
    await setJikkyo(page, true);
    try {
      await fakeComments({ quiet: true });
      await openWriting(page);
      await page.getByTestId("jikkyo-style-button").click();
      await page.getByTestId("jikkyo-color-red").click();
      await page.getByTestId("jikkyo-position-shita").click();
      await page.getByTestId("jikkyo-size-big").click();
      // 押したものに乗せたままだと、指を乗せた地が出る。外してから比べる
      await page.mouse.move(0, 0);
      const look = (id: string) =>
        page.getByTestId(id).evaluate((el) => {
          const style = getComputedStyle(el);
          const group = el.parentElement!;
          return {
            color: style.color,
            weight: style.fontWeight,
            background: style.backgroundColor,
            // 下線は並びの 1 本 (アンカーで選んでいるものに付く)
            line: getComputedStyle(group, "::after").height,
          };
        });
      const color = await look("jikkyo-color-red");
      expect(await look("jikkyo-position-shita")).toEqual(color);
      expect(await look("jikkyo-size-big")).toEqual(color);
      expect(color.background).toBe("rgba(0, 0, 0, 0)");
      expect(color.line).toBe("2px");
      // 選んでいないものは本文の字
      const plain = await page
        .getByTestId("jikkyo-size-small")
        .evaluate((el) => getComputedStyle(el).fontWeight);
      expect(plain).not.toBe(color.weight);

      const rows = await page
        .getByTestId("jikkyo-style")
        .locator('[data-testid^="jikkyo-color-"]')
        .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().y));
      expect(new Set(rows).size).toBe(2);
      expect(rows.filter((y) => y === rows[0])).toHaveLength(4);
    } finally {
      await setJikkyo(page, false);
    }
  });

  test("返事を待つ間に打った字は、送れても消さない", async ({ page }) => {
    await setJikkyo(page, true);
    try {
      const nx = await fakeComments({ quiet: true });
      await openWriting(page);
      let answer = (): void => undefined;
      const held = new Promise<void>((resolve) => {
        answer = () => resolve();
      });
      await page.route("**/api/jikkyo/comments", async (route) => {
        await held;
        await route.continue();
      });
      const input = page.getByTestId("jikkyo-compose-input");
      const send = page.getByTestId("jikkyo-compose-send");
      await input.fill("先の書き込み");
      await input.press("Enter");
      await expect(send).toBeDisabled();
      await input.fill("次の書き込み");
      answer();
      await expect(send).toBeEnabled();
      expect((await nx.posts()).map((p) => p.text)).toEqual(["先の書き込み"]);
      await expect(input).toHaveValue("次の書き込み");
    } finally {
      await setJikkyo(page, false);
    }
  });

  test("変換中の Enter では送らない", async ({ page }) => {
    await setJikkyo(page, true);
    try {
      const nx = await fakeComments({ quiet: true });
      await openWriting(page);
      const input = page.getByTestId("jikkyo-compose-input");
      await input.fill("へんかんちゅう");
      await input.evaluate((el) =>
        el.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            isComposing: true,
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
      await page.waitForTimeout(500);
      expect(await nx.posts()).toHaveLength(0);
      await expect(input).toHaveValue("へんかんちゅう");
    } finally {
      await setJikkyo(page, false);
    }
  });

  test("止めていると書けない", async ({ page }) => {
    await setJikkyo(page, true);
    try {
      const nx = await fakeComments({ quiet: true });
      await openWriting(page);
      await page.getByTestId("live-play").click();
      const line = page.getByTestId("jikkyo-compose-line");
      await expect(line).toHaveText("ライブに戻ると書けます");
      const input = page.getByTestId("jikkyo-compose-input");
      await input.fill("止めたまま");
      await input.press("Enter");
      await expect(line).toHaveText("ライブに戻ると書けます");
      expect(await nx.posts()).toHaveLength(0);
    } finally {
      await setJikkyo(page, false);
    }
  });

  test("全画面では一覧を出せないので、同じボタンで操作バーのすぐ上に 1 行を開く。開いている間は操作バーを引っ込めない", async ({
    page,
  }) => {
    await setJikkyo(page, true);
    try {
      const nx = await fakeComments({ quiet: true });
      await deviceOn(page);
      await goto(page, `/live?service=${MX.id}`);
      await expect(page.getByTestId("live-title")).toBeVisible();
      await wakeControls(page, "live-frame");
      await pickCodec(page, "live", "mpeg2");
      await wakeControls(page, "live-frame");
      await page.getByTestId("live-full").click();
      await expect
        .poll(() => page.evaluate(() => document.fullscreenElement !== null))
        .toBe(true);
      await wakeControls(page, "live-frame");
      const button = page.getByTestId("live-jikkyo-write");
      await expect(button).toHaveAttribute("aria-label", "実況に書く");
      await button.click();
      await expect(page.getByTestId("jikkyo-list")).toHaveCount(0);
      const input = page.getByTestId("jikkyo-compose-input");
      await expect(input).toBeFocused();
      // 操作バーのすぐ上 (映像の中)
      const compose = (await page.getByTestId("jikkyo-compose").boundingBox())!;
      const seek = (await page.getByTestId("live-play").boundingBox())!;
      expect(compose.y + compose.height).toBeLessThanOrEqual(seek.y);
      await page.waitForTimeout(3_000);
      await expect(page.getByTestId("live-controls")).toHaveAttribute(
        "data-shown",
        "true",
      );
      await expect(page.getByTestId("jikkyo-compose-line")).toHaveText(
        "denpa-hub に書きます",
        { timeout: 20_000 },
      );
      await input.fill("全画面から");
      await input.press("Enter");
      await expect(input).toHaveValue("");
      expect((await nx.posts()).map((p) => p.text)).toEqual(["全画面から"]);
      await page.getByTestId("jikkyo-compose-close").click();
      await expect(page.getByTestId("jikkyo-compose")).toHaveCount(0);
      await expect(button).toBeFocused();
    } finally {
      await page.evaluate(
        () => document.fullscreenElement && document.exitFullscreen(),
      );
      await setJikkyo(page, false);
    }
  });
});

/** 設定の「連携」の「実況」から、偽の denpa-hub でニコニコと連携する (60-niconico と同じ流れ) */
async function linkNiconico(page: Page): Promise<void> {
  await goto(page, "/settings/integrations#jikkyo");
  await page.getByTestId("niconico-link").click();
  await page.waitForURL(/\/settings\/integrations#jikkyo$/);
  await expect(page.getByTestId("niconico-state")).toContainText("連携中");
}

async function unlinkNiconico(page: Page): Promise<void> {
  await goto(page, "/settings/integrations#jikkyo");
  const unlink = page.getByTestId("niconico-unlink");
  // 外すのは 2 回押し (`ArmedDelete`)
  if ((await unlink.count()) > 0) {
    await unlink.click();
    await page.getByTestId("niconico-unlink-confirm").click();
  }
  await expect(page.getByTestId("niconico-link")).toBeVisible();
}

test.describe("ニコニコと連携しているときの書き込み", () => {
  test("公式のニコニコ実況へ denpa のサーバから送り、すぐ 1 回だけ流す", async ({
    page,
    request,
    stack,
  }) => {
    await setJikkyo(page, true);
    try {
      await linkNiconico(page);
      const csp = await watchViolations(page);
      const nx = await fakeComments({ quiet: true });
      await openWriting(page, "ニコニコ実況と denpa-hub に書きます");
      // hub にも残るので、denpa-hub の決まりも出す
      await expect(page.getByTestId("jikkyo-compose-rules")).toBeVisible();

      const input = page.getByTestId("jikkyo-compose-input");
      await input.fill("公式への書き込み");
      await input.press("Enter");
      await expect(input).toHaveValue("");
      // hub には、録画のために保存するだけの印を付けて送る
      await expect
        .poll(() => nx.posts())
        .toMatchObject([{ text: "公式への書き込み", official: true }]);
      // denpa のサーバが偽の視聴の WebSocket へ送る (いつも 184)
      const state = (await (
        await request.get(`${stack.hubUrl}/__control/state`)
      ).json()) as { posts: OfficialPost[]; watched: string[] };
      expect(state.watched).toContain("jk9");
      expect(state.posts.at(-1)).toMatchObject({
        text: "公式への書き込み",
        isAnonymous: true,
      });

      await expect(
        page
          .getByTestId("jikkyo-comment")
          .filter({ hasText: "公式への書き込み" }),
      ).toHaveClass(/\bmine\b/);
      // 流れ終わっても残る一覧で数える
      const comments = page.getByTestId("jikkyo-list-row");
      const mine = comments.filter({ hasText: "公式への書き込み" });
      await expect(mine).toHaveCount(1);
      // ほかの人の書き込みが流れても、自分のものは増えない
      await nx.emit("ほかの人の書き込み", [-5_000, 0, 5_000, 10_000, 20_000]);
      await expect(
        comments.filter({ hasText: "ほかの人の書き込み" }).first(),
      ).toBeVisible({ timeout: 25_000 });
      await page.waitForTimeout(1_000);
      await expect(mine).toHaveCount(1);
      // 端末は外 (ニコニコ) へ繋がない
      expect(await csp()).toEqual([]);
    } finally {
      await unlinkNiconico(page);
      await setJikkyo(page, false);
    }
  });

  test("ライブを開いたまま別のタブで連携したら、公式へ送る", async ({
    page,
  }) => {
    await setJikkyo(page, true);
    try {
      const nx = await fakeComments({ quiet: true });
      await openWriting(page);
      const other = await page.context().newPage();
      await linkNiconico(other);
      await other.close();
      // 戻ってきたときの読み直し (`Shell.svelte`) で、連携したことが届く
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
      await expect(page.getByTestId("jikkyo-compose-line")).toHaveText(
        "ニコニコ実況と denpa-hub に書きます",
        { timeout: 20_000 },
      );
      const input = page.getByTestId("jikkyo-compose-input");
      await input.fill("連携してからの書き込み");
      await input.press("Enter");
      await expect(input).toHaveValue("");
      await expect
        .poll(() => nx.posts())
        .toMatchObject([{ text: "連携してからの書き込み", official: true }]);
    } finally {
      await unlinkNiconico(page);
      await setJikkyo(page, false);
    }
  });

  test("連携が切れていたら、連携し直すよう 1 行で出す", async ({ page }) => {
    await setJikkyo(page, true);
    try {
      // 番組表の通知で読み直すと、欄の書き先が denpa-hub に替わる。替わる前を見るので、通知を止めておく
      await page.route("**/api/events", (route) => route.abort());
      await linkNiconico(page);
      await fakeComments({ quiet: true });
      await openWriting(page, "ニコニコ実況と denpa-hub に書きます");
      // 開いたまま、別のタブで連携を外す
      const other = await page.context().newPage();
      await unlinkNiconico(other);
      await other.close();
      const input = page.getByTestId("jikkyo-compose-input");
      await input.fill("届かない書き込み");
      await input.press("Enter");
      await expect(page.getByTestId("jikkyo-compose-line")).toHaveText(
        "ニコニコとの連携が切れました。設定の「連携」で連携し直してください",
      );
      await expect(input).toHaveValue("届かない書き込み");
    } finally {
      await unlinkNiconico(page);
      await setJikkyo(page, false);
    }
  });
});

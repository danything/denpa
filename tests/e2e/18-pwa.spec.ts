import { readFile } from "node:fs/promises";

import type { BrowserContext, Page } from "@playwright/test";

import {
  cancelAllReservations,
  expect,
  goto,
  reserveSoon,
  stopGuideClock,
  syncEpg,
  test,
} from "./helpers";

/**
 * ホーム画面に置いて、アプリのように開けること。
 *
 * 中身はキャッシュしない。録画一覧も番組表もサーバの今の状態が要るので、
 * 古いものを見せるくらいなら繋がらないと分かるほうがまし。
 */
test.describe("PWA", () => {
  test("マニフェストとアイコンが揃っている", async ({ page, request }) => {
    await goto(page, "/");
    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute(
      "href",
      "./manifest.webmanifest",
    );

    const res = await request.get("/manifest.webmanifest");
    expect(res.ok()).toBeTruthy();
    expect(res.headers()["content-type"]).toContain(
      "application/manifest+json",
    );
    const manifest = await res.json();
    expect(manifest.name).toBe("denpa");
    // ホーム画面から開いたときにブラウザの UI を出さない
    expect(manifest.display).toBe("standalone");
    // 丸く切り抜かれる端末があるので、そのためのアイコンも要る
    expect(
      manifest.icons.some(
        (i: { purpose?: string }) => i.purpose === "maskable",
      ),
    ).toBeTruthy();

    for (const icon of manifest.icons) {
      const image = await request.get(icon.src);
      expect(image.status(), icon.src).toBe(200);
    }
    // iOS はマニフェストのアイコンを使わない
    expect((await request.get("/apple-touch-icon.png")).status()).toBe(200);
  });

  /*
   * **画面の HTML を溜め込ませない。**
   *
   * SvelteKit が付けるのは中身の指紋 (`etag`) だけで、どれくらい持って
   * いてよいかは何も言わない。言われなかった端末は自分で決めるので、
   * ホーム画面から入れたアプリを開き直したときに**前に閉じたときの一覧**
   * が出ることがある。`no-cache` は「持ってよいが出す前に必ず聞く」
   */
  test("画面の HTML は毎回聞き直させる", async ({ request }) => {
    for (const path of ["/", "/guide", "/settings"]) {
      const res = await request.get(path);
      expect(res.status(), path).toBe(200);
      expect(res.headers()["cache-control"], path).toBe("no-cache");
    }

    /*
     * **304 にはならない。** 画面の HTML には CSP の nonce が入って毎回変わる
     * (vite.config.ts の `csp`、docs/architecture.md の「画面で動いてよいもの」)。中身の指紋
     * (`etag`) も毎回変わるので、前の指紋で聞かれても中身を返し直す。HTML は小さく、
     * 重いもの (下の `_app/immutable/`) は永く持たせたままなので困らない
     */
    const first = await request.get("/");
    const again = await request.get("/", {
      headers: { "if-none-match": first.headers()["etag"] ?? "" },
    });
    expect(again.status()).toBe(200);

    /*
     * **名前に指紋が入っているものには口を出さない。** 永く持たせたい側で、
     * ここへ `no-cache` を撒くと毎回聞きに行くことになる
     */
    const chunk = await request.get("/");
    const asset = /\/_app\/immutable\/[^"']+\.js/.exec(await chunk.text())?.[0];
    expect(asset).toBeTruthy();
    const immutable = await request.get(asset as string);
    expect(immutable.headers()["cache-control"]).toContain("immutable");
  });

  /*
   * **中だけ動かす画面は、ページごと動かない。**
   *
   * 土台は `html` から `%` で採る。単位 (`vh` / `dvh`) で言い当てると、
   * **中身のほうが土台より高くなる**ことがある。実機の PWA で
   * `100dvh` が 56px 大きく出て、二段組の画面がページごと動いていた。
   *
   * ブラウザの自動運転では引っ込むバーを作れないので、ここで見るのは
   * 「はみ出していないこと」。単位の食い違いはこの形で表に出る
   */
  test("二段組の画面はページごとスクロールしない", async ({ page }) => {
    for (const width of [768, 915, 1280]) {
      await page.setViewportSize({ width, height: 700 });
      // 一覧の画面 (録画・ルール) はページごとスクロールする (`Shell.svelte` の `FILLED`)。自分でスクロールするのは番組表と映像の画面
      for (const path of ["/guide"]) {
        await goto(page, path);
        const doc = await page.evaluate(() => {
          const root = document.querySelector("[data-root]") as HTMLElement;
          return {
            scrollH: document.documentElement.scrollHeight,
            clientH: document.documentElement.clientHeight,
            rootH: Math.round(root.getBoundingClientRect().height),
          };
        });
        expect(
          doc.scrollH,
          `${path} が ${width}px で縦に流れる`,
        ).toBeLessThanOrEqual(doc.clientH + 1);
        /*
         * **土台は画面ちょうど。** 単位 (`vh` / `dvh`) で言い当てず、
         * `html` から `%` で高さを受け継いでいるので、ずれようがない。
         * 実機では `100dvh` が 56px 大きく出て、ここがずれていた
         */
        expect(doc.rootH, `${path} の土台が ${width}px で画面と違う`).toBe(
          doc.clientH,
        );
      }
    }
  });

  /*
   * **土台は単位で高さを決めない。**
   *
   * `100vh` も `100dvh` も「画面の高さ」を*言い当てようとする*もので、
   * 携帯では当たらないことがある (実機の PWA で 56px 大きく出た)。
   * `html` に高さを与えて `%` で受け継げば、言い当てる余地が無い
   */
  test("土台の高さに画面単位を使わない", async () => {
    const layout = await readFile("src/routes/Shell.svelte", "utf8");
    // 土台は `<div class={["shell", …]}>`。高さの決まりはそのファイルの <style> の `.shell` にある
    expect(
      /<div\s+class=(?:"|\{\[")shell\b/.test(layout),
      "土台の class が見つからない",
    ).toBe(true);
    const rules = [...layout.matchAll(/\.shell[^{]*\{([^}]*)\}/g)]
      .map((m) => m[1])
      .join("\n");
    expect(rules).toContain("min-height: 100%");
    expect(rules).not.toMatch(/\d+(dvh|svh|lvh|vh)\b/);
  });

  /*
   * **`html` を `overflow: hidden` で止めてはいけない。**
   *
   * はみ出しは消えるが、Android の「引っ張って更新」まで消える。
   * PWA にはアドレスバーが無いので、**あれが唯一の更新手段**。実機で
   * 「リロードできなくなった」として出た。塞ぐ側ではなく高さを合わせる
   */
  test("ページを動かす側は止めない (引っ張って更新が効かなくなる)", async ({
    page,
  }) => {
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 700 });
      for (const path of ["/", "/guide", "/settings"]) {
        await goto(page, path);
        const overflow = await page.evaluate(
          () => getComputedStyle(document.documentElement).overflowY,
        );
        expect(overflow, `${path} が ${width}px で止められている`).not.toBe(
          "hidden",
        );
      }
    }
  });

  /*
   * **端末でしか出ない縦のはみ出しを、その端末で読むための表示。**
   *
   * 自動運転のブラウザには引っ込むアドレスバーが作れないので、
   * 「手元では出ないが実機では出る」を追う手が要る。ここで見るのは
   * 「付けたときだけ出る」ことと「数がそろっている」ことまで
   */
  test("?measure を付けたときだけ高さの表示が出る", async ({ page }) => {
    await goto(page, "/guide");
    await expect(page.getByTestId("measure")).toHaveCount(0);

    await goto(page, "/guide?measure");
    const badge = page.getByTestId("measure");
    await expect(badge).toBeVisible();
    await expect(badge).toContainText("はみ出し");
    await expect(badge).toContainText("dvh");

    // 読むための表示が、下のものを触れなくしては本末転倒
    expect(
      await badge.evaluate((el) => getComputedStyle(el).pointerEvents),
    ).toBe("none");

    // **URL には居座らせない。** 1 回だけ見たいときの手なので、外せば消える
    await goto(page, "/guide");
    await expect(page.getByTestId("measure")).toHaveCount(0);
  });

  /*
   * **PWA にはアドレスバーが無い。**
   *
   * `?measure` を打つところがないので、設定画面から入れられないと
   * ホーム画面から開いたアプリでは一生出せない (実機で詰まった)。
   * 覚えるので、**リロードしても消えない**。見たいのはまさにその後
   */
  test("高さの表示は設定からオンにできて、リロードしても消えない", async ({
    page,
  }) => {
    await goto(page, "/settings/general");
    await page.getByTestId("measure-toggle").check();
    await expect(page.getByTestId("measure")).toBeVisible();

    // アドレスバーを使わずに別の画面へ行っても付いてくる
    await goto(page, "/guide");
    await expect(page.getByTestId("measure")).toBeVisible();
    await page.reload();
    await expect(page.getByTestId("measure")).toBeVisible();

    // 後片付け。**入れっぱなしにしない**
    await goto(page, "/settings/general");
    await page.getByTestId("measure-toggle").uncheck();
    await expect(page.getByTestId("measure")).toHaveCount(0);
  });

  test("サービスワーカーが登録され、API は横取りしない", async ({ page }) => {
    await goto(page, "/");
    const registered = await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      return registration !== undefined;
    });
    expect(registered).toBeTruthy();

    // 録画の配信は数十 GB、通知は繋ぎっぱなしの SSE。載せると壊れる
    const cached = await page.evaluate(async () => {
      const keys = await caches.keys();
      const entries = await Promise.all(
        keys.map(async (key) =>
          (await (await caches.open(key)).keys()).map((r) => r.url),
        ),
      );
      return entries.flat();
    });
    expect(cached.some((url) => url.includes("/api/"))).toBeFalsy();
  });

  /*
   * ログインが切れている間に新しいバージョンが入ると、/offline は 401 で取れない (`service-worker/index.ts` の `fillOffline`)。
   * キャッシュから消して、取れなかったことにする
   */
  test("/offline をキャッシュできていなければ、次に画面を開いたときに入れる", async ({
    page,
  }) => {
    await goto(page, "/");
    await page.waitForFunction(
      () => navigator.serviceWorker.controller !== null,
    );
    const held = () =>
      page.evaluate(async () =>
        Promise.all(
          ["/offline", "/offline/__data.json"].map(
            async (path) => (await caches.match(path)) !== undefined,
          ),
        ),
      );
    await expect.poll(held).toEqual([true, true]);
    await page.evaluate(async () => {
      for (const key of await caches.keys()) {
        const cache = await caches.open(key);
        await cache.delete("/offline");
        await cache.delete("/offline/__data.json");
      }
    });
    expect(await held()).toEqual([false, false]);
    await goto(page, "/rules");
    await expect.poll(held).toEqual([true, true]);
  });

  test("狭い画面ではナビを下のタブにして、ページが横にはみ出さない", async ({
    page,
  }) => {
    /*
     * 項目を横に並べると、スマートフォンの幅ではヘッダーのほうが画面より
     * 広くなり、ページ全体が横にスクロールしていた。番組表を横に流すのと
     * 混ざって扱いにくいので、狭い画面では画面の下のタブに替える
     */
    for (const width of [390, 430, 768, 1280]) {
      await page.setViewportSize({ width, height: 780 });
      await goto(page, "/guide?type=GR");
      const doc = await page.evaluate(() => ({
        scrollW: document.documentElement.scrollWidth,
        clientW: document.documentElement.clientWidth,
      }));
      expect(doc.scrollW).toBeLessThanOrEqual(doc.clientW);
    }

    /*
     * **番組表以外の画面も同じ。**
     *
     * ルール・設定 (チューナー・チャンネル) は表を並べていて、それが画面より広い。
     * 表が枠の中で横に流れるのは構わないが、**ページごと流れると**
     * ヘッダーも本文も一緒に動いて読めなくなる。
     *
     * 起きていたのはグリッドの列が縮まないため。列の既定は
     * `min-width: auto` なので、中の表が広いと列ごと広がり、
     * 表の枠は横にスクロールしない
     */
    for (const width of [390, 430, 768]) {
      await page.setViewportSize({ width, height: 780 });
      for (const path of [
        "/",
        "/rules",
        "/settings",
        "/settings/general",
        "/settings/recording",
        "/settings/reception",
        "/settings/integrations",
      ]) {
        await goto(page, path);
        const doc = await page.evaluate(() => ({
          scrollW: document.documentElement.scrollWidth,
          clientW: document.documentElement.clientWidth,
        }));
        expect(
          doc.scrollW,
          `${path} が ${width}px で横に流れる`,
        ).toBeLessThanOrEqual(doc.clientW);
      }
    }

    /*
     * **狭い幅では、主な画面へのタブが画面の下に並ぶ。** 指が届くのは画面の下のほうで、
     * 上のメニューにたたんでいた頃は、画面を移るたびに 2 回押していた。
     * 切り抜き・ルール・設定は「その他」の中
     */
    await page.setViewportSize({ width: 390, height: 780 });
    await goto(page, "/");
    const tabbar = page.getByTestId("tabbar");
    await expect(tabbar).toBeVisible();
    const bar = (await tabbar.boundingBox())!;
    // 下の端から 0.5rem 離して浮かせる (操作の層。docs/design.md)
    expect(bar.y + bar.height, "タブが画面の下に浮いていない").toBeCloseTo(
      780 - 8,
      0,
    );
    await expect(page.getByTestId("tab-home")).toHaveAttribute(
      "aria-current",
      "page",
    );
    // 上のヘッダーにリンクは並べない (タブと二重になる)
    await expect(page.getByTestId("nav-guide")).toBeHidden();

    await page.getByTestId("tab-guide").click();
    await page.waitForURL(/guide/);
    await expect(page.getByTestId("tab-guide")).toHaveAttribute(
      "aria-current",
      "page",
    );

    const menu = page.getByTestId("nav-menu");
    await menu.getByRole("button", { name: "その他" }).click();
    // 中身は切り抜き・ルール・設定のリンクだけ (テーマは設定の「この端末」、新しいバージョンは設定の入口の点)
    await expect(menu.getByRole("link")).toHaveText([
      "切り抜き",
      "ルール",
      "設定",
    ]);
    await expect(menu.getByRole("button", { name: /テーマ/ })).toHaveCount(0);
    await menu.getByRole("link", { name: "ルール" }).click();
    await page.waitForURL(/rules/);
    await expect(menu.getByRole("button", { name: "その他" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    // 検索のタブを押すと、画面の上の検索の欄に入った状態で開く (狭い画面ではヘッダーごと隠している)
    await expect(page.getByTestId("header-search")).toBeHidden();
    await page.getByTestId("tab-search").click();
    await page.waitForURL(/\/search$/);
    await expect(page.getByTestId("tab-search")).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(page.getByTestId("search-input")).toBeFocused();

    // 広い幅では上のヘッダーにリンクと検索の欄を並べるので、タブは出さない
    await page.setViewportSize({ width: 1280, height: 780 });
    await expect(tabbar).toBeHidden();
    await goto(page, "/");
    await expect(page.getByTestId("header-search")).toBeVisible();
  });

  /*
   * **1000px 未満は下のタブにまとめる** (`#lib/phone-form.ts`)。タブレットや狭めた窓でもヘッダーを出さない。
   * 640px からは切り抜き・ルール・設定もタブに並べて 7 つ (アイコンの下に字)。「その他」は中身が無くなるので出さず、
   * いまの画面の印 (主の色の下線) はそのタブの真ん中に 1 つだけ付く
   */
  test("1000px 未満は下のタブ。640px からは切り抜き・ルール・設定も並ぶ", async ({
    browser,
  }) => {
    const SEVEN = [
      "tab-home",
      "tab-guide",
      "tab-live",
      "tab-clips",
      "tab-rules",
      "tab-search",
      "tab-settings",
    ];
    const sizes = [
      { width: 700, height: 600, touch: false },
      { width: 900, height: 640, touch: false },
      { width: 999, height: 700, touch: false },
      // 縦のタブレット (指の端末)
      { width: 820, height: 1180, touch: true },
      // 横にしたスマホ。一覧の画面では下のタブが出る (映像の画面では隠す。20-live-player)
      { width: 844, height: 390, touch: true },
    ];
    for (const size of sizes) {
      const label = `${size.width}x${size.height}`;
      const context = await browser.newContext({
        viewport: { width: size.width, height: size.height },
        hasTouch: size.touch,
        isMobile: size.touch,
      });
      const page = await context.newPage();
      await goto(page, "/rules");
      const tabbar = page.getByTestId("tabbar");
      await expect(tabbar, label).toBeVisible();
      await expect(page.getByTestId("header-search"), label).toBeHidden();
      await expect(page.getByTestId("nav-rules"), label).toBeHidden();

      // 左から 録画・番組表・ライブ・切り抜き・ルール・検索・設定。的の幅はそろう。「その他」は出さない
      await expect(page.getByTestId("nav-menu"), label).toBeHidden();
      const boxes = [];
      for (const id of SEVEN) {
        await expect(page.getByTestId(id), `${label} ${id}`).toBeVisible();
        boxes.push((await page.getByTestId(id).boundingBox())!);
      }
      for (let i = 1; i < boxes.length; i++) {
        expect(boxes[i]!.x, `${label} の並び`).toBeGreaterThan(boxes[i - 1]!.x);
        expect(
          Math.abs(boxes[i]!.width - boxes[0]!.width),
          `${label} の的の幅`,
        ).toBeLessThan(1);
      }

      // 印はルールのタブだけ
      await expect(page.getByTestId("tab-rules")).toHaveAttribute(
        "aria-current",
        "page",
      );
      const bar = (await tabbar.boundingBox())!;
      const mark = await tabbar.evaluate((el) => {
        const style = getComputedStyle(el, "::before");
        return {
          left: Number.parseFloat(style.left),
          width: Number.parseFloat(style.width),
        };
      });
      const rules = boxes[SEVEN.indexOf("tab-rules")]!;
      expect(
        Math.abs(
          bar.x + mark.left + mark.width / 2 - (rules.x + rules.width / 2),
        ),
        `${label} の印の位置`,
      ).toBeLessThan(2);

      // 設定へ移ると印も設定のタブへ
      await page.getByTestId("tab-settings").click();
      await page.waitForURL(/settings/);
      await expect(page.getByTestId("tab-settings")).toHaveAttribute(
        "aria-current",
        "page",
      );
      await context.close();
    }

    // 1000px からは今までどおり上のヘッダー (リンクと検索の欄)。下のタブは出さない
    const context = await browser.newContext({
      viewport: { width: 1000, height: 700 },
    });
    const page = await context.newPage();
    await goto(page, "/rules");
    await expect(page.getByTestId("tabbar")).toBeHidden();
    await expect(page.getByTestId("header-search")).toBeVisible();
    await expect(page.getByTestId("nav-rules")).toHaveAttribute(
      "aria-current",
      "page",
    );
    await page.setViewportSize({ width: 999, height: 700 });
    await expect(page.getByTestId("tabbar")).toBeVisible();
    await expect(page.getByTestId("header-search")).toBeHidden();
    await context.close();
  });

  test("狭い画面の下のタブは、下へ読んでも引っ込まない", async ({ page }) => {
    /*
     * **下のタブはいつも出す** (docs/design.md の「3 つの層」。#2911)。ほかの画面へ移るのに上へ戻させない。
     * 縦向き (高い) と横向き (低い) のどちらでも、ウィンドウごとスクロールする画面 (受信の設定) を下へ送ってもタブは元の位置のまま
     */
    for (const [width, height] of [
      [390, 780],
      [844, 390],
    ] as const) {
      await page.setViewportSize({ width, height });
      await goto(page, "/settings/reception");
      const tabbar = page.getByTestId("tabbar");
      const bottom = async () => {
        const box = (await tabbar.boundingBox())!;
        return box.y + box.height;
      };
      await expect.poll(bottom).toBeLessThanOrEqual(height);
      await page.mouse.move(width / 2, height / 3);
      await page.mouse.wheel(0, 600);
      await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(0);
      await page.waitForTimeout(400);
      expect(await bottom()).toBeLessThanOrEqual(height);
    }
  });

  /*
   * 番組表はウィンドウではなく表の箱 (`.grid-box`) の中でスクロールするので、箱の縦のスクロールで操作の 1 行を出し入れする (`Shell.svelte`)。
   * 隠すのは低い画面 (横向きのスマホ) だけで、下のタブはいつも出ている。高い画面 (縦向き) では 1 行も隠さない。
   * 表は画面の下の端まで伸びていて、出し入れで箱の大きさもスクロール位置も変わらない (中身が跳ねない)。
   * 開いたときの箱の位置は時刻で変わるので、時計を止めて 2 通り見る。昼は「いま」への位置合わせでスクロールされていて、
   * 表の先頭 (4:00) は先頭のまま (初めてのスクロールで隠す)。夜遅くは開いた時点で表の最後に着いていて下へ送れない
   * (0 時台に CI で落ちていた) ので使わない
   */
  for (const [hours, when] of [
    [8, "昼"],
    [0, "表の先頭"],
  ] as const) {
    test(`横向きのスマホの番組表は、表の箱を下へ送ると操作の1行が引っ込み、上へ戻すと出る (${when})`, async ({
      page,
    }) => {
      await stopGuideClock(page, hours);
      await page.setViewportSize({ width: 667, height: 375 });
      await goto(page, "/guide?type=GR");
      const grid = page.getByTestId("guide-grid");
      await expect(page.getByTestId("program-button").first()).toBeVisible();
      const tabbar = page.getByTestId("tabbar");
      const bar = page.getByTestId("guide-toolbar");
      const top = async (locator: typeof bar) =>
        (await locator.boundingBox())!.y;
      const shown = async () => {
        await expect.poll(() => top(tabbar)).toBeLessThan(375);
        await expect.poll(() => top(bar)).toBeLessThan(await top(tabbar));
      };
      const size = () =>
        grid.evaluate((el) => {
          const box = el.getBoundingClientRect();
          return { top: box.top, bottom: box.bottom, height: el.clientHeight };
        });

      // 開いた直後 (「いま」への位置合わせでスクロールされていても) は出ている。表は画面の下の端まで
      await shown();
      const opened = await size();
      expect(Math.abs(opened.bottom - 375)).toBeLessThanOrEqual(1);

      // 横に送っても出し入れしない
      await grid.evaluate((el) => {
        el.scrollLeft += 300;
      });
      await page.waitForTimeout(400);
      await shown();

      // 下へ送ると操作の 1 行が隠れる。下のタブは残る。箱の大きさとスクロール位置は、隠れる前後で変わらない
      await page.mouse.move(330, 200);
      await page.mouse.wheel(0, 400);
      await expect
        .poll(() => grid.evaluate((el) => el.scrollTop))
        .toBeGreaterThan(0);
      await expect.poll(() => top(bar)).toBeGreaterThanOrEqual(375);
      expect(await top(tabbar)).toBeLessThan(375);
      const scrolled = await grid.evaluate((el) => el.scrollTop);
      await page.waitForTimeout(400);
      expect(await grid.evaluate((el) => el.scrollTop)).toBe(scrolled);
      expect(await size()).toEqual(opened);

      // 上へ戻すと出る
      await page.mouse.wheel(0, -200);
      await shown();
      expect(await size()).toEqual(opened);

      // 時刻へ送るボタン (狭い画面は日付のメニューの中) で動いたぶんでは隠さない (押した 1 行ごと消さない)
      await page.getByTestId("guide-date").click();
      await page.getByRole("menuitem", { name: /^夜/ }).click();
      await page.waitForTimeout(400);
      await shown();
    });
  }

  test("縦向きのスマホの番組表は、表の箱を下へ送っても操作の1行を隠さない", async ({
    page,
  }) => {
    // 高い画面では出し入れの動きのほうが空く 1 行より気になる (#2911)
    await stopGuideClock(page, 8);
    await page.setViewportSize({ width: 390, height: 844 });
    await goto(page, "/guide?type=GR");
    const grid = page.getByTestId("guide-grid");
    await expect(page.getByTestId("program-button").first()).toBeVisible();
    const bar = page.getByTestId("guide-toolbar");
    await page.mouse.move(200, 400);
    await page.mouse.wheel(0, 400);
    await expect
      .poll(() => grid.evaluate((el) => el.scrollTop))
      .toBeGreaterThan(0);
    await page.waitForTimeout(400);
    expect((await bar.boundingBox())!.y).toBeLessThan(844);
    expect((await page.getByTestId("tabbar").boundingBox())!.y).toBeLessThan(
      844,
    );
  });

  test("ホーム画面から開いた iPhone では、暗いテーマのときだけステータスバーの裏まで描く", async ({
    page,
  }) => {
    /*
     * 時刻の字は `black-translucent` でいつも白になるので、明るいテーマでは透かさない (iPhone が読むのは開いたときだけ)。
     * ホーム画面から開いたことは `navigator.standalone` で分かる (iPhone だけが持つ)
     */
    await page.addInitScript(() =>
      Object.defineProperty(navigator, "standalone", { value: true }),
    );
    const state = () =>
      page.evaluate(() => ({
        bar: document.documentElement.dataset["statusBar"] ?? null,
        viewport: document
          .querySelector('meta[name="viewport"]')
          ?.getAttribute("content"),
        style:
          document
            .querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')
            ?.getAttribute("content") ?? null,
      }));
    await goto(page, "/");
    expect(await state()).toEqual({
      bar: "translucent",
      viewport: "width=device-width, initial-scale=1, viewport-fit=cover",
      style: "black-translucent",
    });
    await page.evaluate(() => localStorage.setItem("theme", "light"));
    await goto(page, "/");
    expect(await state()).toEqual({
      bar: null,
      viewport: "width=device-width, initial-scale=1",
      style: null,
    });
  });
});

/**
 * **サーバが新しいバージョンになったら、ホーム画面から開き直したアプリも新しい画面になること。**
 *
 * PWA は閉じても捨てられず、開き直すと前の JS のまま続きから動く (戻ってきたときに来るのは `visibilitychange`)。
 * 新しいバージョンが出たことは、SvelteKit が確かめる `_app/version.json` を書き換えて作る。
 * どのテストもサービスワーカーが画面を受け持ってから始めるので、その取得はサービスワーカーを通る
 * (BrowserContext の route はサービスワーカーの取得も受ける)
 */
test.describe("新しいバージョンに替える", () => {
  /** サービスワーカーが受け持つまで待ち、いまのページに印を付ける。読み込み直すと印が消える */
  async function open(page: Page, path: string): Promise<void> {
    await goto(page, path);
    await page.waitForFunction(
      () => navigator.serviceWorker.controller !== null,
    );
    await page.evaluate(() => Object.assign(window, { __before: true }));
  }
  const kept = (page: Page) => page.evaluate(() => "__before" in window);
  /** サーバを新しいバージョンにしたことにする。確かめられた回数を返す */
  async function nextVersion(context: BrowserContext): Promise<() => number> {
    let checked = 0;
    await context.route("**/_app/version.json", (route) => {
      checked += 1;
      return route.fulfill({ json: { version: "next" } });
    });
    return () => checked;
  }
  const comeBack = (page: Page) =>
    page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

  test("開き直した画面の HTML は、サービスワーカーが受け持っていてもサーバから取る", async ({
    page,
  }) => {
    const nonce = () =>
      page.evaluate(
        () =>
          document.querySelector<HTMLScriptElement>("script[nonce]")?.nonce ??
          "",
      );
    await open(page, "/rules");
    const first = await nonce();
    await goto(page, "/rules");
    // nonce は応答ごとに変わる。控えた HTML なら同じものが出る
    expect(first).not.toBe("");
    expect(await nonce()).not.toBe(first);
  });

  test("戻ってきたら、新しいバージョンの画面に読み込み直す", async ({
    page,
    context,
  }) => {
    await open(page, "/rules");
    await nextVersion(context);
    const loaded = page.waitForEvent("load");
    await comeBack(page);
    await loaded;
    await page.locator('[data-hydrated="true"]').waitFor();
    expect(await kept(page)).toBe(false);
  });

  test("再生する画面・入力した画面・ダイアログを開いている間は戻ってきても読み込み直さず、別の画面へ移るときに替える", async ({
    page,
    context,
  }) => {
    for (const path of ["/offline", "/", "/clips"]) {
      await open(page, path);
      if (path === "/")
        await page.getByTestId("header-search-input").fill("ニュース");
      // 番組の詳細などと同じく showModal で開く。移る前に閉じる
      if (path === "/clips")
        await page.evaluate(() => {
          const dialog = document.createElement("dialog");
          dialog.id = "e2e-dialog";
          document.body.append(dialog);
          dialog.showModal();
        });
      // 開いたあとで新しくする。開いた時点で新しいと分かっていると、戻ってきたときに確かめずに済ませる
      const checked = await nextVersion(context);
      await comeBack(page);
      await expect.poll(checked).toBeGreaterThan(0);
      // 確かめたあとに読み込み直すなら、この間に始まる
      await page.waitForTimeout(1_000);
      expect(await kept(page), path).toBe(true);
      if (path === "/clips")
        await page.evaluate(() =>
          document.querySelector<HTMLDialogElement>("#e2e-dialog")?.close(),
        );

      const loaded = page.waitForEvent("load");
      await page.getByTestId("nav-rules").click();
      await loaded;
      await expect(page).toHaveTitle("ルール - denpa");
      expect(await kept(page), path).toBe(false);
      await context.unrouteAll();
    }
  });
});

/**
 * **開き直したアプリは、閉じていた間に増えた予約や録画を一覧に出すこと。**
 *
 * 閉じている (凍っている) 間は通知 (SSE) が届かない。ここでは通知の接続を始めから断って、
 * その間にほかの画面で予約を足す。戻ってきたときの読み直し (`Shell.svelte`) だけで一覧に出るかを見る
 */
test("通知が届かない間に増えた予約も、戻ってきたら一覧に出る", async ({
  page,
  context,
  request,
}) => {
  await syncEpg(request);
  await context.route("**/api/events", (route) => route.abort());
  await goto(page, "/");
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);

  const other = await context.newPage();
  const programId = await reserveSoon(other, request, "GR");
  await other.close();
  const row = page.locator(
    `[data-testid="reservation-row"][data-program-id="${programId}"]`,
  );
  // 通知が届かないので、戻ってくるまでは前のまま
  await page.waitForTimeout(1_000);
  await expect(row).toHaveCount(0);

  await page.evaluate(() =>
    document.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(row).toHaveCount(1);

  // 残すと、同じワーカーの後のスペックが同じ番組を予約しようとして「予約」を押せない
  await context.unroute("**/api/events");
  await cancelAllReservations(page);
});

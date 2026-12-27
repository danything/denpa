import { spawnSync } from "node:child_process";

import { expect, goto, homeTools, syncEpg, test } from "./helpers";

/** このワーカーの DB に直に書く (46 と同じ) */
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

test.describe("ホームと画面遷移", () => {
  test("部分受信の印の無い控えのデータ放送の局は取り込まない", async ({
    page,
    request,
  }) => {
    await syncEpg(request);
    await goto(page, "/guide?type=GR");
    // 偽エージェントの始めの控えは、部分受信の印を書く前のスキャンの形。データ放送の局 (0xC0) は
    // ワンセグかもしれないので落とす (`schema.importedService`。スキャンし直すと入る)
    await expect(page.locator('[data-testid="guide-grid"]')).not.toContainText(
      "ＭＸデータ",
    );
  });

  test("EPG 取得後に局・番組が反映され、全ページを開ける", async ({
    page,
    request,
  }) => {
    await syncEpg(request);

    /*
     * 取り込めたかどうかは**表そのもの**で見る (件数のバッジは出していない。
     * 表を見れば分かることなので)。**表は種別ごと**なので、両方を見る。
     *
     * 出るのは 地上波 3 + BS 2。**データ放送の局**は始めの控えに部分受信の印が無いので
     * 取り込まれない。**番組がまだ 1 本も無い BS の局** (BSテレ東) も
     * 本チャンネルなので空の列で出す (`epg.airing`。番組を載せていない NHK総合も同じ)。まだ集め終えていない局は本物でも
     * 普通にあり、番組表が空でもその局を選べるようにする
     */
    for (const [type, count] of [
      ["GR", 3],
      ["BS", 2],
    ] as const) {
      await goto(page, `/guide?type=${type}`);
      await expect(page.getByTestId("guide-service")).toHaveCount(count);
    }

    /*
     * **見出しは置いていない。** どの画面にいるかはナビの塗りとタブの名前で
     * 分かるので、同じ言葉をもう一度大きく出す意味が無かった。
     * ここで確かめるのもその 2 つ (`Shell.svelte` の `title`)
     */
    for (const [name, title] of [
      ["nav-guide", "番組表 - denpa"],
      ["nav-rules", "ルール - denpa"],
      // 設定は広い画面では先頭のグループ (録画) が開き、グループの名前が前に付く
      ["nav-settings", "録画 - 設定 - denpa"],
      ["nav-home", "録画 - denpa"],
    ] as const) {
      await page.getByTestId(name).click();
      await expect(page).toHaveTitle(title);
      await expect(page.getByTestId(name)).toHaveAttribute(
        "aria-current",
        "page",
      );
    }
  });

  /*
   * **設定は左にグループと節の一覧、右にグループの画面** (ルールと同じ一覧と詳細の形)。
   * グループごとに URL があり、節はその画面に積んで `#<節>` で飛ぶ。見えている節が一覧で塗られる。
   * 狭い画面では一覧 (グループだけ) を先に出し、押すと画面と「← 設定」・節へ飛ぶ行
   */
  test("設定はグループごとに開き、節へ飛べる。狭い画面では一覧から入る", async ({
    page,
  }) => {
    await goto(page, "/settings");
    // 広い画面では先頭のグループへ移る
    await page.waitForURL(/\/settings\/recording$/);
    const nav = page.getByTestId("settings-nav");
    await expect(nav.getByTestId("settings-nav-recording")).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(page.getByTestId("settings-back")).toBeHidden();
    // 「その他」は一番下。素通しの一式なので、ログアウトの代わりにその旨の 1 行
    await nav.getByTestId("settings-nav-general").click();
    await page.waitForURL(/\/settings\/general$/);
    await expect(page.getByTestId("login-none")).toBeVisible();

    // 別のグループの節を押すと、その画面のその節へ
    await nav.getByTestId("settings-nav-channels").click();
    await page.waitForURL(/\/settings\/reception#channels$/);
    await expect(page.getByTestId("channel-section")).toBeInViewport();
    await expect(page).toHaveTitle("受信 - 設定 - denpa");
    await expect(nav.getByTestId("settings-nav-reception")).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(nav.getByTestId("settings-nav-channels")).toHaveAttribute(
      "aria-current",
      "location",
    );

    // 同じ画面の中の節へ。見えている節の塗りも移る
    await nav.getByTestId("settings-nav-broadcast").click();
    await page.waitForURL(/\/settings\/reception#broadcast$/);
    await expect(page.getByTestId("postal-code")).toBeInViewport();
    await expect(nav.getByTestId("settings-nav-broadcast")).toHaveAttribute(
      "aria-current",
      "location",
    );
    await expect(nav.getByTestId("settings-nav-channels")).not.toHaveAttribute(
      "aria-current",
      "location",
    );

    // 前の節ごとの画面と、前のチューナーの画面は、グループの画面のその節へずっと送る
    const moved = await page.request.get("/settings/logos", {
      maxRedirects: 0,
    });
    expect(moved.status()).toBe(308);
    // ロゴの節は受信できるチャンネルの表に入った。前の `#logos` もそこへ送る (URL も書き換える)
    expect(moved.headers()["location"]).toBe("../settings/reception#channels");
    await goto(page, "/");
    await goto(page, "/settings/reception#logos");
    await page.waitForURL(/\/settings\/reception#channels$/);
    await expect(page.getByTestId("channel-section")).toBeInViewport();
    await expect(nav.getByTestId("settings-nav-logos")).toHaveCount(0);
    // 前の「診断」はその他に入った。前の URL はその他の「バージョンと環境」へ送る
    const diagnostics = await page.request.get("/settings/diagnostics", {
      maxRedirects: 0,
    });
    expect(diagnostics.status()).toBe(308);
    expect(diagnostics.headers()["location"]).toBe(
      "../settings/general#version",
    );
    await expect(nav.getByTestId("settings-nav-diagnostics")).toHaveCount(0);
    await nav.getByTestId("settings-nav-logs").click();
    await page.waitForURL(/\/settings\/general#logs$/);
    await expect(page.getByTestId("diagnostics-logs")).toBeInViewport();
    const old = await page.request.get("/tuners", { maxRedirects: 0 });
    expect(old.status()).toBe(308);
    await goto(page, "/tuners");
    await page.waitForURL(/\/settings\/reception#tuners$/);
    await expect(page.getByTestId("nav-tuners")).toHaveCount(0);
    await expect(page.getByTestId("nav-settings")).toHaveAttribute(
      "aria-current",
      "page",
    );
    for (const path of ["/settings/nothing", "/settings/constructor"]) {
      expect(
        (await page.request.get(path, { maxRedirects: 0 })).status(),
        path,
      ).toBe(404);
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await goto(page, "/settings");
    await expect(page.getByTestId("settings-nav")).toBeVisible();
    // 狭い画面の一覧はグループだけ
    await expect(page.getByTestId("settings-nav-tuners")).toBeHidden();
    await page.getByTestId("settings-nav-reception").click();
    await page.waitForURL(/\/settings\/reception$/);
    await expect(page.getByTestId("settings-nav")).toBeHidden();
    await expect(page.getByTestId("tuner-section")).toBeVisible();
    // 下の節の行から節へ飛ぶ。行は読んでいる間 (下へ送った間) は下のタブと一緒に引っ込み、上へ戻すと出る
    await page.getByTestId("settings-jump-broadcast").click();
    await page.waitForURL(/\/settings\/reception#broadcast$/);
    await expect(page.getByTestId("postal-code")).toBeInViewport();
    await page.mouse.wheel(0, -80);
    await expect(page.getByTestId("settings-jump")).toBeInViewport();
    await page.getByTestId("settings-back").click();
    await page.waitForURL(/\/settings$/);
    await expect(page.getByTestId("settings-nav")).toBeVisible();
    // 設定は「その他」の中。開いている画面がその中なら「その他」に印が付く
    await expect(
      page.getByTestId("nav-menu").getByRole("button", { name: "その他" }),
    ).toHaveAttribute("aria-current", "page");
  });

  test("設定の一覧の節は、画面の節と同じ並び", async ({ page }) => {
    for (const group of ["recording", "reception", "integrations", "general"]) {
      await goto(page, `/settings/${group}`);
      const listed = await page
        .getByTestId("settings-nav")
        .locator(`a[href*="settings/${group}#"]`)
        .evaluateAll((links) =>
          links.map((link) => (link as HTMLAnchorElement).hash.slice(1)),
        );
      const shown = await page
        .locator("[data-part]")
        .evaluateAll((parts) => parts.map((part) => part.id));
      expect(listed.length, group).toBeGreaterThan(0);
      expect(listed, group).toEqual(shown);
    }
  });

  test("地上波の局があれば、局が無いときの案内は出さない", async ({
    page,
    request,
  }) => {
    await syncEpg(request);
    for (const path of ["/", "/guide", "/live"]) {
      await goto(page, path);
      await expect(page.getByTestId("channel-notice"), path).toHaveCount(0);
    }
  });

  /*
   * **中身が動いている間に起きたチャンネルのお知らせは、ヘッダーの印に畳む。** 中身の上に 1 行を足すと、広い形では
   * その分だけ中身が下がっていた。印に乗せると文と「確認」が出て、離すと消える。押すと離しても出したまま。
   * スマホの形はヘッダーを隠すので、設定の入口 (下のタブ) に同じ印を付け、文は設定の「チャンネル」で読む
   */
  test("チャンネルのお知らせはヘッダーの印に出て、乗せると文が出る", async ({
    page,
    request,
    stack,
  }) => {
    await syncEpg(request);
    const text =
      "BS のチャンネルが放送で変わったため、受信できるチャンネルを書き換えました";
    sqlite(
      `${stack.root}/denpa.db`,
      `db.run("INSERT INTO channel_changes (type, text, at) VALUES ('BS', '${text}', ${Date.now()})")`,
    );
    try {
      await page.setViewportSize({ width: 1885, height: 900 });
      for (const [path, below] of [
        ["/", "[data-testid=timeline]"],
        ["/guide", ".guide-bar"],
        ["/live", "[data-player-layout]"],
      ] as const) {
        await goto(page, path);
        await expect(page.getByTestId("channel-notice"), path).toHaveCount(0);
        const mark = page.locator(".navbar").getByTestId("channel-alert");
        await expect(mark, path).toBeVisible();
        // 中身はヘッダーのすぐ下から始まる (1 行の分だけ下げない)
        const header = (await page.locator(".navbar").boundingBox())!;
        const next = (await page.locator(below).first().boundingBox())!;
        expect(next.y, path).toBeLessThan(header.y + header.height + 40);
      }

      await goto(page, "/");
      const mark = page.getByTestId("channel-alert");
      const bubble = page.getByTestId("channel-alert-text");
      await expect(bubble).toBeHidden();
      await mark.hover();
      await expect(bubble).toBeVisible();
      await expect(bubble).toContainText(text);
      await expect(bubble.getByRole("link", { name: "確認" })).toHaveAttribute(
        "href",
        /\/settings\/reception#channels$/,
      );
      // 箱はヘッダーの下に出る
      const box = (await bubble.boundingBox())!;
      const markBox = (await mark.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(markBox.y + markBox.height);
      await page.mouse.move(900, 600);
      await expect(bubble).toBeHidden();
      // 押せば、離しても出したまま。もう一度押すと閉じる
      await mark.click();
      await page.mouse.move(900, 600);
      await expect(bubble).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(bubble).toBeHidden();

      // スマホの形: ヘッダーは隠れ、下のタブの「その他」に印。設定の左の一覧の「受信」にも
      await page.setViewportSize({ width: 390, height: 844 });
      await goto(page, "/guide");
      await expect(
        page
          .getByTestId("tabbar")
          .getByTestId("alert-dot")
          .filter({ visible: true }),
      ).toBeVisible();
      await expect(page.getByTestId("channel-alert")).toBeHidden();
      await goto(page, "/settings");
      await expect(
        page.getByTestId("settings-nav-reception").getByTestId("alert-dot"),
      ).toBeVisible();
      await goto(page, "/settings/reception");
      await expect(page.getByTestId("channel-alert-notice")).toContainText(
        text,
      );
    } finally {
      sqlite(
        `${stack.root}/denpa.db`,
        `db.run("DELETE FROM channel_changes WHERE text = '${text}'")`,
      );
    }
  });

  test("設定のチューナーにカードリーダーの状態が出る", async ({ page }) => {
    await goto(page, "/settings/reception");
    /*
     * **チューナーの節に並べてある。** 同じ機材の話なので、
     * わざわざ別の枠を作って見るところを増やさない
     * (エージェントの死活も、繋がらなければその枠に理由が出る)
     */
    const card = page.getByTestId("tuner-section");
    // 相手待ちなので後から流れてくる
    await expect(card.getByTestId("status-card-reader")).toHaveText("正常");
    /*
     * **リーダーごとに 1 行。** 使うのは 1 枚だけで、残りは予備。
     * チューナーは使用中の行にだけ並ぶ。読めているときは一言を出さない
     * (名前と番号を表と二重に出していた)
     */
    const rows = card.getByTestId("card-reader-row");
    await expect(rows).toHaveCount(2);
    /*
     * 挿さっている場所 (括弧の中) は名前と分けて 2 行目に出す。1 行に詰めていた頃は
     * 狭い列で文字の途中から 1 文字ずつ折れて読めなかった
     */
    await expect(rows.nth(0).getByTestId("card-reader-name")).toHaveText(
      "Fake Card Reader",
    );
    await expect(rows.nth(0).getByTestId("card-reader-where")).toHaveText(
      "usb 1-1",
    );
    // 名前は 1 行に収まる (行の箱が 1 つ)。潰されて折れていないこと
    expect(
      await rows
        .nth(0)
        .getByTestId("card-reader-name")
        .evaluate((el) => el.getClientRects().length),
    ).toBe(1);
    await expect(rows.nth(0)).toContainText("0000000000000000");
    await expect(rows.nth(0)).toContainText("使用中");
    await expect(rows.nth(0)).toContainText("Fake-T1");
    await expect(rows.nth(1).getByTestId("card-reader-name")).toHaveText(
      "Spare Card Reader",
    );
    await expect(rows.nth(1).getByTestId("card-reader-where")).toHaveText(
      "usb 1-2",
    );
    await expect(rows.nth(1)).toContainText("予備");
    await expect(card.getByTestId("card-message")).toHaveCount(0);
    await expect(card.getByText("Fake Card Reader")).toHaveCount(1);
  });

  /**
   * **カードリーダーはリーダーごとに使うかを選べる** (エージェントの CardChoice.cs)。
   * カードを読めている最後の 1 台を外すと復号できなくなるので、スイッチでは送らずに聞き返し、「オフを確定」で外す
   */
  test("カードリーダーごとに使うかを選べ、最後の 1 台は 2 回押しで外す", async ({
    page,
    request,
    stack,
  }) => {
    try {
      await goto(page, "/settings/reception");
      const card = page.getByTestId("tuner-section");
      const rows = card.getByTestId("card-reader-row");
      await expect(rows).toHaveCount(2);

      // 予備を外すと、その場で保存して「無効」の行になる
      await rows.nth(1).getByTestId("card-reader-use").click();
      await expect(rows.nth(1)).toHaveAttribute("data-state", "disabled");
      await expect(rows.nth(1)).toContainText("無効");
      await expect(rows.nth(0)).toHaveAttribute("data-state", "active");

      // カードを読めている最後の 1 台は、スイッチを外しても送らずに聞き返す
      const last = rows.nth(0).getByTestId("card-reader-use");
      await last.click();
      await expect(last).toBeChecked();
      const confirm = card.getByTestId("card-reader-off-confirm");
      await expect(confirm).toBeVisible();
      await expect(rows.nth(0)).toHaveAttribute("data-state", "active");

      // ほかを触ると聞き返しを取り下げる
      await card.getByRole("heading", { name: "カードリーダー" }).click();
      await expect(confirm).toHaveCount(0);

      // 「オフを確定」で外す
      await last.click();
      await card.getByTestId("card-reader-off-confirm").click();
      await expect(rows.nth(0)).toHaveAttribute("data-state", "disabled");
      await expect(card.getByTestId("card-message")).toHaveText(
        "使うカードリーダーがありません。カードリーダーをオンにしてください",
      );

      // 戻すときは聞き返さない
      await rows.nth(1).getByTestId("card-reader-use").click();
      await expect(
        rows.filter({ hasText: "Spare Card Reader" }),
      ).toHaveAttribute("data-state", "active");
    } finally {
      await request.put(`${stack.agentUrl}/denpa/card/readers`, {
        data: { disabled: [] },
      });
    }
  });

  /**
   * **外枠は表を待たずに出す** (`+page.server.ts`。マスは `+page.ts` が `/api/guide` から後で取る)。
   *
   * 種別のタブ・日送り・検索窓は URL だけで描けるのに、いちばん重い表を待って
   * いたせいで画面ごと出てこなかった。マスだけ後から取るので、最初に届く HTML
   * には**外枠と局名の行・時刻の列が入っていて、マスのところは骨組み**。
   *
   * ここを HTML で見るのは、**速さに左右されないため**。描き終わりを目で
   * 追うと、中身の少ない試験用の番組表では一瞬で埋まってしまう
   */
  test("番組表は外枠を先に返し、表のところだけ読み込み中にする", async ({
    request,
  }) => {
    const res = await request.get("/guide");
    expect(res.ok()).toBe(true);
    const html = await res.text();
    // 外枠 (種別タブ・日送り) は最初の HTML に入っている
    expect(html).toContain('data-testid="type-tabs"');
    expect(html).toContain('data-testid="next-day"');
    // 局名の行は本物、マスのところは骨組み。番組はまだ無い
    expect(html).toContain('data-testid="guide-service"');
    expect(html).toContain('data-testid="guide-skeleton"');
    expect(html).not.toContain('data-testid="program-button"');
  });

  test("番組表はグリッドで出て、種別で切り替えられる", async ({ page }) => {
    await goto(page, "/guide");

    // 既定は地上波のグリッド。時間×チャンネルで並ぶ
    await expect(page.getByTestId("guide-grid")).toBeVisible();
    await expect(page.getByTestId("grid-program").first()).toBeVisible();

    // 種別で切り替えられる
    await page.getByTestId("type-BS").click();
    await expect(page.getByTestId("grid-program").first()).toBeVisible();
    await page.getByTestId("type-GR").click();

    // 「いま」の行が出て、開いた時点でそこが見えているところまで動いている。
    // 位置を offsetTop で測っていた頃は、ナビや見出しの高さまで足し込まれて
    // その分だけ行き過ぎ、「いま」の行が上に流れて見えなくなっていた
    await expect(page.getByTestId("now-mark")).toBeVisible();
    const view = await page.getByTestId("guide-grid").evaluate((el) => {
      const grid = el as HTMLElement;
      const line = grid.querySelector(
        '[data-testid="now-mark"]',
      ) as HTMLElement;
      return {
        scrollTop: grid.scrollTop,
        // グリッドの上端から見た「いま」の行の位置
        offset:
          line.getBoundingClientRect().top - grid.getBoundingClientRect().top,
        height: grid.clientHeight,
      };
    });
    /*
     * **見えているところにいること**だけを見る。**位置は決め打てない。**
     *
     * 置きたいのは画面の 4 分の 1 あたりだが、番組表は 4:00 から翌 4:00 までの
     * 範囲なので、**端では寄せきれない**:
     *
     *     4 時台   … 「いま」がもともと上にあり、先頭に貼り付く (offset ≒ 0)
     *     深夜 1 時 … 下端まで送られていて、それ以上は上がらない (offset が下へ寄る)
     *
     * どちらも正しい動きなので、**画面の中にあれば通す**。ここを
     * 「4 分の 1 まで」で見ていた頃は 01:37 に走って落ち、その前は
     * 「`scrollTop > 0`」で見ていて 4 時台に落ちた。**2 回とも時計で落ちた。**
     *
     * 行き過ぎ (offset が負) も、動かさない不具合 (画面より下) もこれで出る
     */
    expect(view.offset).toBeGreaterThanOrEqual(0);
    expect(view.offset).toBeLessThan(view.height);

    // 番組をクリックすると詳細が出る。ここで予約するかどうか決める
    await page.getByTestId("program-button").first().click();
    const detail = page.getByTestId("program-detail");
    await expect(detail).toBeVisible();
    await expect(detail).toContainText("のテスト番組");
    await page.getByTestId("detail-close").click();
    await expect(detail).toHaveCount(0);
  });

  /**
   * **テーマは設定の「この端末」で選ぶ** (前はヘッダーのボタンと下のタブの「その他」)。
   * 選んだら画面全体がその色になり、ほかの画面へ移っても開き直しても残る
   */
  test("テーマは設定で ダーク/ライト/端末に合わせる を選べ、再読み込みしても残る", async ({
    page,
  }) => {
    await goto(page, "/settings/general");
    const html = page.locator("html");
    const select = page.getByTestId("theme-select");
    // ヘッダーには置かない (端末ごとの設定は設定の画面にまとめる)
    await expect(page.getByTestId("theme-toggle")).toHaveCount(0);

    // 既定はダーク (映像を観るものはダークが基本)。端末の設定には従わない
    await expect(select).toHaveValue("dark");
    await expect(html).toHaveAttribute("data-theme", "dark");
    // ブラウザの枠の色 (theme-color) もテーマの地に合わせる
    const toolbar = page.locator('meta[name="theme-color"]');
    await expect(toolbar).toHaveAttribute("content", "#0b0c0f");
    // ホーム画面から開いた Android の下の帯 (マニフェストの background_color) も。ライトのときだけ印を付けて読ませる
    const manifest = page.locator('link[rel="manifest"]');
    await expect(manifest).toHaveAttribute("href", "../manifest.webmanifest");
    // ブラウザが描く部品 (プルダウンの一覧など) も暗くする
    await expect(html).toHaveCSS("color-scheme", "dark");

    await select.selectOption("light");
    await expect(html).toHaveAttribute("data-theme", "light");
    await expect(select).toHaveAttribute("data-mode", "light");
    await expect(toolbar).toHaveAttribute("content", "#ffffff");
    await expect(html).toHaveCSS("color-scheme", "light");
    await expect(manifest).toHaveAttribute(
      "href",
      "../manifest.webmanifest?theme=light",
    );

    // 明示した設定は再読み込みしても残る(ちらつかないようハイドレーション前に当てている)
    await goto(page, "/guide");
    await expect(html).toHaveAttribute("data-theme", "light");
    // 開き直しても (ハイドレーションの前から) 明るい地の色
    await expect(toolbar).toHaveAttribute("content", "#ffffff");
    await expect(manifest).toHaveAttribute(
      "href",
      "./manifest.webmanifest?theme=light",
    );
    const light = await page.request.get("/manifest.webmanifest?theme=light");
    expect((await light.json()).background_color).toBe("#ffffff");
    await goto(page, "/settings/general");
    await expect(select).toHaveValue("light");

    // 端末に合わせる。テストはダークの端末として動かしている。これも選んだ印として残る
    await select.selectOption("system");
    await expect(select).toHaveAttribute("data-mode", "system");
    await expect(html).toHaveAttribute("data-theme", "dark");
    await expect(toolbar).toHaveAttribute("content", "#0b0c0f");
    await expect(manifest).toHaveAttribute("href", "../manifest.webmanifest");
    await goto(page, "/settings/general");
    await expect(select).toHaveValue("system");

    // ダークへ戻す
    await select.selectOption("dark");
    await expect(select).toHaveAttribute("data-mode", "dark");
    await expect(html).toHaveAttribute("data-theme", "dark");
  });

  /**
   * **待ち時間は押したボタンの上に出す。** 画面上端のバーは画面遷移専用
   * (`actions.ts` の `submitting`)。
   *
   * **幅が変わらない**ことも一緒に見る。Pico の `aria-busy` は回るものを文字の
   * 前に足すのでボタンが横に伸び、行に並んだボタンが隣ごとずれる (`app.css`)
   */
  test("アクション中は押したボタンで回し、ボタンを押せなくする", async ({
    page,
  }) => {
    await goto(page, "/");

    // 照合は録画の数だけファイルを見に行くので実機では数秒かかる。
    // その間に二度押しできないことを確かめたいので遅らせる
    await page.route("**/?/reconcile", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      await route.continue();
    });

    // 照合はたまにしか押さないので「表示の切り替え」の中 (広い画面はサイドバー)
    const tools = await homeTools(page);
    const button = tools.getByTestId("reconcile-button");
    const before = await button.boundingBox();
    await button.click();

    await expect(button).toBeDisabled();
    await expect(button).toHaveAttribute("aria-busy", "true");
    expect((await button.boundingBox())?.width).toBeCloseTo(
      before?.width ?? 0,
      1,
    );

    await expect(page.getByTestId("reconcile-result")).toBeVisible();
    await expect(button).toBeEnabled();
    await expect(button).not.toHaveAttribute("aria-busy", "true");

    /*
     * 通知は右下に浮いていて、自分で閉じられる。
     * 本文の上に差し込んでいた頃は、出た分だけ表が下へずれていた
     */
    await page.getByTestId("reconcile-result-close").click();
    await expect(page.getByTestId("reconcile-result")).toHaveCount(0);
  });

  test("一覧の先頭は細い 1 行。照合と空きは「⋯」の中、狭い幅でも同じ", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await goto(page, "/");

    // 狭い幅では右のサイドバーは出さない。先頭の 1 行 (チップと「⋯」) は 44px に収まり、「⋯」は指で押せる高さ
    await expect(page.getByTestId("sidebar")).toBeHidden();
    const bar = page.getByTestId("timeline-toolbar");
    expect((await bar.boundingBox())!.height).toBeLessThanOrEqual(44);
    const more = page.getByTestId("view-toggle");
    expect((await more.boundingBox())!.height).toBeGreaterThanOrEqual(40);

    const menu = await homeTools(page);
    /*
     * **下の行が透けて見えない** (#481)。メニューは popover で最前面 (top layer) に出す。
     * 真ん中を指したときメニューの中身が当たる (ほかのものが上に重なっていない) ことを見る
     */
    const front = await menu.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const hit = document.elementFromPoint(
        box.left + box.width / 2,
        box.top + box.height / 2,
      );
      return hit !== null && el.contains(hit) && el.matches(":popover-open");
    });
    expect(front).toBe(true);
    // 状態 (空き) は狭い幅では「⋯」の先頭に出す (広い幅はサイドバーのいちばん下)。次の録画は「いま」の行に出す
    await expect(menu.getByTestId("recordings-capacity-menu")).toBeVisible();
    await expect(menu.getByTestId("menu-summary")).not.toContainText(
      "次の録画",
    );
    await menu.getByTestId("reconcile-button").click();
    await expect(page.getByTestId("reconcile-result")).toBeVisible();
    // 送り終えたら閉じる
    await expect(menu).toBeHidden();
  });

  /*
   * **表示の切り替えはキーボードでも使える。** 「⋯」は本物のボタンで Enter で開き、↓ で項目へ、
   * Esc で閉じて「⋯」に戻る
   */
  test("表示の切り替えの「⋯」はキーボードで開け閉めできる", async ({
    page,
  }) => {
    // 「⋯」はサイドバーの無い幅だけ
    await page.setViewportSize({ width: 390, height: 844 });
    await goto(page, "/");
    const toggle = page.getByTestId("view-toggle");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(
      page.getByTestId("view-menu").getByTestId("recordings-group-toggle"),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(toggle).toBeFocused();
  });

  /**
   * **ほかの画面から番組表へ移るときは、押したらすぐ外枠と骨組みを出す** (`GuidePending`。`Shell.svelte` の `pending`)。
   *
   * 外枠もサーバから届くので、待っている間は前の画面が残り、着いた瞬間に番組表へ飛んでいた。
   * 読み込みを 3 秒遅らせて、SvelteKit が遷移を始めた時点で骨組み (か表) が見えていることを見る。
   *
   * SvelteKit はリンクを押すと、一度描かせてから遷移を始める (`requestAnimationFrame` の中で
   * `setTimeout(0)`)。押してからのコマ数を数えていた頃は CI でときどき 3 コマになって落ちた。
   * ヘッドレスの Chromium は同じ時刻のコマを続けて 2 回まわすことがあり、混んでいると
   * SvelteKit の `setTimeout` より先に次のコマが来るため (画面の側は何も変わっていない)。
   * そこで同じ順にタイマーを積んで、遷移を始めた直後に見る: 押したときに `requestAnimationFrame` →
   * `setTimeout(0)` → `setTimeout(0)` と積むと、最後の 1 つは SvelteKit の `setTimeout` のすぐ後に回る
   * (遅さが同じタイマーは積んだ順)。遷移を始めてから骨組みを描くまではマイクロタスクだけなので、
   * そこで見えていれば、遷移を始めてから最初のコマに骨組みが出る。
   * サービスワーカーは止める (動いていると取得があちら経由になり、`page.route` で遅らせられない)
   */
  test.describe("番組表へ移る途中", () => {
    test.use({ serviceWorkers: "block" });

    test("番組表を押すと、読み込みを待たずに骨組みが出る", async ({
      page,
      request,
    }) => {
      await syncEpg(request);
      await goto(page, "/");
      await page.route("**/guide/__data.json*", async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        await route.continue();
      });
      await page.evaluate(() => {
        const w = window as unknown as { shownOnStart: boolean | null };
        w.shownOnStart = null;
        // capture で積むので、SvelteKit (バブリングで受ける) より先に並ぶ
        document.addEventListener(
          "click",
          () => {
            requestAnimationFrame(() => {
              setTimeout(() => {
                setTimeout(() => {
                  w.shownOnStart =
                    document
                      .querySelector(
                        '[data-testid="guide-skeleton"], [data-testid="guide-grid"]',
                      )
                      ?.checkVisibility() ?? false;
                }, 0);
              }, 0);
            });
          },
          { capture: true, once: true },
        );
      });

      await page.getByTestId("nav-guide").click();
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (window as unknown as { shownOnStart: boolean | null })
                .shownOnStart,
          ),
        )
        .not.toBeNull();
      expect(
        await page.evaluate(
          () =>
            (window as unknown as { shownOnStart: boolean | null })
              .shownOnStart,
        ),
        "遷移を始めたときに骨組みが見えていない",
      ).toBe(true);
      // 前の画面は隠れている (残っていると骨組みの上に重なって見える)
      await expect(page.getByTestId("guide-pending")).toBeVisible();
      await expect(page.getByTestId("timeline")).toBeHidden();

      // 届けば本物の番組表に替わる
      await expect(page).toHaveURL(/\/guide/);
      await expect(page.getByTestId("guide-grid")).toBeVisible();
      await expect(page.getByTestId("guide-pending")).toHaveCount(0);
    });
  });

  /**
   * **ページを移るときは画面の写しを取らず、選んでいる印だけを前の場所から滑らせる。**
   * 印は並びの疑似要素 1 本で、CSS のアンカーと transition で滑る (JS では動かさない。`app.css` の「滑る印」)。
   *
   * 写しを取っていた頃 (View Transitions) は、押してから一拍遅れて切り替わっていた。
   * 番組表の種別の印は、種別を選び直すときだけ滑る (ほかの画面から来たときはその場に出る)
   */
  test.describe("動かしてよい端末", () => {
    test.use({ reducedMotion: "no-preference" });

    test("写しは取らず、ナビの下線は滑り、種別の印は選び直すときだけ滑る", async ({
      page,
      request,
    }) => {
      await syncEpg(request);
      await goto(page, "/");
      await page.evaluate(() => {
        const w = window as unknown as { slid: string[]; snapshots: number };
        w.slid = [];
        w.snapshots = 0;
        // 疑似要素の transition は持ち主の要素で始まる (`pseudoElement` が付く)
        document.addEventListener("transitionrun", (event) => {
          const target = event.target as Element;
          if (event.pseudoElement !== "" && event.propertyName === "left")
            w.slid.push(`${target.className}${event.pseudoElement}`);
        });
        if (typeof document.startViewTransition === "function") {
          const start = document.startViewTransition.bind(document);
          document.startViewTransition = ((
            ...args: Parameters<Document["startViewTransition"]>
          ) => {
            w.snapshots++;
            return start(...args);
          }) as Document["startViewTransition"];
        }
      });
      const seen = () =>
        page.evaluate(() => {
          const w = window as unknown as { slid: string[]; snapshots: number };
          return { slid: [...w.slid], snapshots: w.snapshots };
        });

      // ほかの画面から番組表へ: 下線は滑り、種別の印は滑らない。写しは取らない
      await page.getByTestId("nav-guide").click();
      await expect(page.getByTestId("guide-grid")).toBeVisible();
      await expect
        .poll(async () => (await seen()).slid.some((c) => c.includes("links")))
        .toBe(true);
      expect((await seen()).slid.some((c) => c.includes("segmented"))).toBe(
        false,
      );

      // 種別を選び直すとき: 印が前の場所から滑る
      await page.getByTestId("type-BS").click();
      await expect(
        page.locator('[aria-current="page"][data-testid="type-BS"]'),
      ).toBeVisible();
      await expect
        .poll(async () =>
          (await seen()).slid.some((c) => c.includes("segmented")),
        )
        .toBe(true);
      expect((await seen()).snapshots).toBe(0);
    });
  });

  /**
   * **読み直しは、走っている遷移を打ち切ってしまう。**
   *
   * SvelteKit は遷移にも `invalidateAll` にも同じトークンを使っていて、後から来た
   * 読み直しがトークンを書き換えると、行き先を読み終えた遷移はそこで何も言わずに止まる。
   * **押した先へ行かない**。番組表を押したのにホームのまま、になる
   * (実機で「削除したあと画面が変わらないことがある」として出た。観る画面の
   * 削除は一覧へ戻る遷移を伴う)。
   *
   * 通知は録画が動いていれば勝手に飛んでくるので、重なるかどうかは運。
   * ここでは行き先の読み込みを遅らせて窓を作り、その間に通知を飛ばす
   * (`reconcile` は `emit('recordings')` する)
   */
  test.describe("遷移中の通知", () => {
    // Service Worker が取得すると、下の `page.route` を通らず、遅らせられない
    test.use({ serviceWorkers: "block" });

    test("遷移中に通知が来ても、押した先へ着く", async ({ page, request }) => {
      await syncEpg(request);
      await goto(page, "/");

      await page.route("**/guide/__data.json*", async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        await route.continue();
      });

      await page.getByTestId("nav-guide").click();
      await request.post("/?/reconcile", { form: {} });

      // 打ち切られていなければ番組表に着く
      await expect(page).toHaveURL(/\/guide/);
      await expect(page.getByTestId("guide-grid")).toBeVisible();
    });
  });

  /**
   * **持ち越した読み直しは、遷移が終わったら流れる。**
   *
   * 遷移に重ねないよう持ち越す以上、流し忘れたら通知が 1 回届かない。
   * 遷移の終わりを `navigating` で見ていると**打ち切られた遷移で真のまま残る**ので
   * 流れない。その遷移が持っている `complete` を見ているのはこのため
   * ([reload.svelte.ts](../../src/lib/reload.svelte.ts))。
   *
   * 番組表は通知を聞いていない画面なので、2 回目の読み込みが来たならそれは
   * **持ち越しが流れた証拠**にしかならない。
   *
   * **サービスワーカーは止める。** 動いていると 2 回目から先の取得があちら経由に
   * なり、`page.route` に入ってこないので数えられない (実測: 1 回しか数えられず、
   * 素通りしているのに落ちる)
   */
  test.describe("持ち越した読み直し", () => {
    test.use({ serviceWorkers: "block" });

    test("遷移中に来た通知は、着いてから読み直される", async ({
      page,
      request,
    }) => {
      await syncEpg(request);
      await goto(page, "/");

      let loads = 0;
      await page.route("**/guide/__data.json*", async (route) => {
        // 翌日の先読みは数に入れない (`type` が付く)。数えたいのは
        // 「いま出している番組表そのもの」の読み込み
        if (!route.request().url().includes("type=")) loads++;
        // 1 回目だけ遅らせて、通知が遷移に重なる窓を作る
        if (loads === 1)
          await new Promise((resolve) => setTimeout(resolve, 3000));
        await route.continue();
      });

      await page.getByTestId("nav-guide").click();
      await request.post("/?/reconcile", { form: {} });

      await expect(page).toHaveURL(/\/guide/);
      await expect(page.getByTestId("guide-grid")).toBeVisible();
      // 着いたあとに、持ち越した読み直しが流れる
      await expect.poll(() => loads).toBeGreaterThanOrEqual(2);
    });
  });

  test("サーバ側の変化が通知で届く", async ({ page }) => {
    await goto(page, "/");

    // 受け取ったイベントを溜める。ポーリングではなく push で届くことを確かめる
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { seen: string[] }).seen = seen;
      const source = new EventSource("/api/events");
      for (const name of ["recordings", "reservations", "live"]) {
        source.addEventListener(name, () => seen.push(name));
      }
    });

    // 実体と照合すると recordings が飛ぶ
    await (await homeTools(page)).getByTestId("reconcile-button").click();

    await expect
      .poll(
        async () =>
          await page.evaluate(
            () => (window as unknown as { seen: string[] }).seen,
          ),
      )
      .toContain("recordings");
  });

  /*
   * **新しいバージョンが出ていたら、ヘッダーと設定で知らせる。** サーバが GitHub の最新の
   * リリースを見比べる (`server/update.ts`。ここでは偽通知先が GitHub の代わり)。
   * 出ること・押せばリリースのページなこと・設定の入口に点が付くこと・**リリースが消えれば引っ込むこと**を見る。
   * 動いているバージョンは v1.0.0 (tests/stack.ts)、見比べは 1 秒おき
   */
  test("新しいバージョンが出ていればヘッダーと設定に出て、リリースが消えれば引っ込む", async ({
    page,
    request,
    stack,
  }) => {
    const release = (body: unknown) =>
      fetch(`${stack.webhookUrl}/__control/release`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const badge = page.getByTestId("update-available");
    // 動いているバージョンは環境変数から (tests/stack.ts)。外からも読める
    expect((await (await request.get("/api/health")).json()).version).toBe(
      "v1.0.0",
    );
    try {
      await release({
        tag_name: "v9.9.9",
        html_url: "https://github.com/danything/denpa/releases/tag/v9.9.9",
      });
      // サーバが気付く (1 秒おき)。外からは /api/health で見える
      await expect
        .poll(
          async () =>
            (await (await request.get("/api/health")).json()).update?.version,
          {
            timeout: 15_000,
          },
        )
        .toBe("v9.9.9");
      await goto(page, "/");
      await expect(badge).toContainText("v9.9.9");
      await expect(badge).toHaveAttribute("href", /releases\/tag\/v9\.9\.9$/);
      // 設定の入口に点。広い形はヘッダーの「設定」
      const dot = page.getByTestId("update-dot");
      await expect(
        page.getByTestId("nav-settings").getByTestId("update-dot"),
      ).toBeVisible();
      // 設定の中では denpa のバージョンの下にリンク。左の一覧の「その他」にも点
      await goto(page, "/settings/general#version");
      const link = page.getByTestId("settings-update");
      await expect(link).toContainText("v9.9.9 が公開されています");
      await expect(link).toHaveAttribute("href", /releases\/tag\/v9\.9\.9$/);
      await expect(
        page.getByTestId("settings-nav-general").getByTestId("update-dot"),
      ).toBeVisible();
      // 640px からは下のタブの「設定」に点
      await page.setViewportSize({ width: 700, height: 700 });
      await expect(
        page.getByTestId("tab-settings").getByTestId("update-dot"),
      ).toBeVisible();
      // 640px 未満は設定が「その他」の中なので、「その他」とその中の「設定」に点
      await page.setViewportSize({ width: 390, height: 844 });
      const more = page.getByTestId("nav-menu");
      const moreButton = more.getByRole("button", { name: "その他" });
      await expect(moreButton.getByTestId("update-dot")).toBeVisible();
      await moreButton.click();
      await expect(
        more.getByRole("link", { name: "設定" }).getByTestId("update-dot"),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await page.setViewportSize({ width: 1280, height: 720 });

      // 最新が古いバージョンになった (新しいほうのリリースを消した) → 引っ込む
      await release({
        tag_name: "v0.9.0",
        html_url: "https://github.com/danything/denpa/releases/tag/v0.9.0",
      });
      await expect
        .poll(
          async () => (await (await request.get("/api/health")).json()).update,
          {
            timeout: 15_000,
          },
        )
        .toBeNull();
      await goto(page, "/");
      await expect(badge).toHaveCount(0);
      await expect(dot).toHaveCount(0);
    } finally {
      // 置きっぱなしにしない。他の試験はヘッダーの幅を測る
      await release(null);
    }
  });
});

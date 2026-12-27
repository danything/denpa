import { spawnSync } from "node:child_process";

import type { Page } from "@playwright/test";

import { deleteRule, expect, goto, homeTools, syncEpg, test } from "./helpers";

/**
 * ホームの 1 本の一覧の「まとめて表示」(issue #480) と、開いたときの位置。
 *
 * **録画と予約は DB に直に入れる。** 番組ごとに何本も要るので、本当に録ると偽の放送の
 * 番組の巡り (5 秒ずつ・タイトルは数本の使い回し) を何周も待つことになる。並べ方を
 * 見たいだけなので、録り終えた行 (`finished_at` だけある = 「録画済み」) と、先の予約を足す。
 * Playwright は CI では node で動くので、`bun:sqlite` は bun を 1 回起こして使う
 *
 * 録画の放送日は 2099 年にして、同じワーカーの他のスペックが残した録画より必ず新しく
 * (= 「いま」の行のすぐ下に) 来るようにする。予約は 2100 年 (いちばん先 = 一覧の先頭)
 */
const DAY = 86_400_000;
const BASE = new Date(2099, 0, 1, 21, 0).getTime();
const FUTURE = new Date(2100, 0, 1, 21, 0).getTime();

interface Seed {
  name: string;
  series: string;
  at: number;
  /** 観られる録画にする (エンコードしたものの置き場を持たせる。中身は無い) */
  playable?: boolean;
}

const SEEDS: Seed[] = [
  // 3 本の番組。いちばん新しい回がいちばん新しい → 先頭の見出し
  {
    name: "グループ試験アニメ #1",
    series: "グループ試験アニメ",
    at: BASE + 1 * DAY,
  },
  {
    name: "グループ試験アニメ #2",
    series: "グループ試験アニメ",
    at: BASE + 2 * DAY,
  },
  {
    name: "グループ試験アニメ #3",
    series: "グループ試験アニメ",
    at: BASE + 3 * DAY,
  },
  // 1 本だけの番組。まとめずに、日付の位置 (アニメとニュースの間) にふつうの行で出る
  {
    name: "グループ試験ドラマ",
    series: "グループ試験ドラマ",
    at: BASE + 2.5 * DAY,
  },
  // 2 本の番組。シリーズ名を持たない行は番組名から切り出してまとめる
  { name: "グループ試験ニュース 第1回", series: "", at: BASE + 0.5 * DAY },
  { name: "グループ試験ニュース 第2回", series: "", at: BASE + 1.5 * DAY },
  // 一覧をスクロールさせるための 1 本ものの番組 (上の番組より古い)
  ...Array.from({ length: 14 }, (_, i) => ({
    name: `グループ試験単発${i + 1}`,
    series: `グループ試験単発${i + 1}`,
    at: BASE - (i + 1) * DAY,
  })),
];

/** これからの予約。録画と同じ番組 (アニメ) の続きの回、1 本だけの予約、予約だけの番組 (映画) */
const RESERVATIONS: Seed[] = [
  { name: "グループ試験アニメ #4", series: "", at: FUTURE + 1 * DAY },
  { name: "グループ試験アニメ #5", series: "", at: FUTURE + 2 * DAY },
  { name: "グループ試験特番", series: "", at: FUTURE + 1.5 * DAY },
  // 予約だけの番組 (録画が無い)。「いま」の行の下に見出しが立つ
  { name: "グループ試験映画 #1", series: "", at: FUTURE + 3 * DAY },
  { name: "グループ試験映画 #2", series: "", at: FUTURE + 4 * DAY },
];

/** bun:sqlite で DB に書く。`script` の中では `db` と `rows` (渡した行) が使える */
function sqlite(db: string, script: string, rows: unknown = []): string {
  const done = spawnSync(
    "bun",
    [
      "-e",
      `import { Database } from 'bun:sqlite';
             const db = new Database(process.env.SEED_DB);
             db.exec('PRAGMA busy_timeout = 5000');
             const rows = JSON.parse(process.env.SEED_ROWS);
             ${script}`,
    ],
    {
      env: { ...process.env, SEED_DB: db, SEED_ROWS: JSON.stringify(rows) },
      encoding: "utf8",
    },
  );
  if (done.status !== 0)
    throw new Error(`DB に書けませんでした: ${done.stderr}`);
  return done.stdout;
}

function seed(db: string, rows: Seed[]): void {
  sqlite(
    db,
    `const insert = db.prepare(
            'INSERT INTO recordings (service_id, service_name, name, series, start_at, end_at, finished_at, library_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        );
        for (const row of rows) {
            insert.run(211, 'BS11', row.name, row.series, row.at, row.at + 1800000, row.at + 1800000,
                row.playable ? '/media/encoded/seed/' + row.name + '.mkv' : null, Date.now(), Date.now());
        }`,
    rows,
  );
}

function seedReservations(db: string, rows: Seed[]): void {
  sqlite(
    db,
    `const insert = db.prepare(
            "INSERT INTO reservations (program_id, service_id, name, start_at, end_at, manual, state, created_at, updated_at) VALUES (?, (SELECT id FROM services ORDER BY id LIMIT 1), ?, ?, ?, 1, 'scheduled', ?, ?)",
        );
        rows.forEach((row, i) => insert.run(990000 + i, row.name, row.at, row.at + 1800000, Date.now(), Date.now()));`,
    rows,
  );
}

/**
 * 一覧に並んでいるもの (見出しは `group:名前`、行は番組名) を上から。
 * `zone` で「いま」の行の上 (録れたものと録画中) か下 (予約) かを選ぶ
 */
async function listed(
  page: Page,
  zone: "future" | "past" = "past",
): Promise<string[]> {
  const all = await page
    .getByTestId("timeline")
    .locator(
      '[data-testid="timeline-now"], [data-testid="recording-group"], [data-testid$="-row"]',
    )
    .evaluateAll((nodes) =>
      nodes.map((node) => {
        const id = node.getAttribute("data-testid");
        if (id === "timeline-now") return "@now";
        if (id === "recording-group") {
          return `group:${node.querySelector('[data-testid="recording-group-name"]')?.textContent?.trim()}`;
        }
        if (id?.endsWith("-row"))
          return node.querySelector(".row-name")?.textContent?.trim() ?? "";
        return "";
      }),
    );
  const now = all.indexOf("@now");
  return (zone === "past" ? all.slice(0, now) : all.slice(now + 1)).filter(
    (name) => name !== "",
  );
}

/** この試験で入れた行だけ */
const ours = (names: string[]) =>
  names.filter(
    (name) =>
      name.startsWith("グループ試験") || name.startsWith("group:グループ試験"),
  );

/**
 * 開き直す。**一覧を全部描かせる `goto` は使わない** — 続きを足す印を画面に
 * 入れるために一覧を送るので、開いたときの位置が分からなくなる
 */
async function open(page: Page): Promise<void> {
  await page.goto("/");
  await page.locator('[data-hydrated="true"]').waitFor();
}

/** まとめて表示を切り替える (「表示の切り替え」の中) */
async function toggleGrouped(page: Page): Promise<void> {
  await (await homeTools(page)).getByTestId("recordings-group-toggle").click();
}

/** その要素が窓の見えている所 (浮いたヘッダーの下から下のタブの上まで) に全部入っているか */
async function inView(page: Page, selector: string): Promise<boolean> {
  return await page.getByTestId("timeline").evaluate((list, selector) => {
    const target = list.querySelector(selector);
    if (target === null) return false;
    const box = {
      top:
        Number.parseFloat(
          getComputedStyle(document.documentElement).scrollPaddingTop,
        ) || 0,
      bottom:
        window.innerHeight -
        (document.querySelector<HTMLElement>('[data-testid="tabbar"]')
          ?.offsetHeight ?? 0),
    };
    const rect = target.getBoundingClientRect();
    return rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1;
  }, selector);
}

test.describe("ホームの一覧のまとめて表示", () => {
  test.beforeAll(async ({ playwright, stack }) => {
    // 予約は局が要る (一覧は局と突き合わせて出す)。番組表を集めて局を作っておく
    const request = await playwright.request.newContext({
      baseURL: stack.appUrl,
      extraHTTPHeaders: { Origin: stack.appUrl },
    });
    await syncEpg(request);
    await request.dispose();
    seed(`${stack.root}/denpa.db`, SEEDS);
    seedReservations(`${stack.root}/denpa.db`, RESERVATIONS);
  });
  test.afterAll(({ stack }) => {
    // 予約は後続のスペック (予約を数えるもの) に残さない
    sqlite(
      `${stack.root}/denpa.db`,
      'db.run("DELETE FROM reservations WHERE program_id >= 990000")',
    );
  });

  test("番組ごとにまとまり、番組は古い順・中は放送順、1 本だけの番組はふつうの行", async ({
    page,
  }) => {
    await goto(page, "/");
    const tools = await homeTools(page);
    const toggle = tools.getByTestId("recordings-group-toggle");
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expect(toggle).toHaveAccessibleName("まとめて表示");
    // 入っていないときは「表示の切り替え」にオンの印が付かない
    await expect(page.getByTestId("view-toggle")).not.toHaveAttribute(
      "data-on",
    );
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("view-toggle")).toHaveAttribute("data-on");

    // 閉じた見出しと 1 本ものが、いちばん新しい回の日付で並ぶ (「いま」の行のすぐ上がいちばん新しい)
    expect((await listed(page)).slice(-4)).toEqual([
      "グループ試験単発1",
      "group:グループ試験ニュース",
      "グループ試験ドラマ",
      "group:グループ試験アニメ",
    ]);

    const anime = page.locator(
      '[data-testid="recording-group"][data-zone="past"][data-group="グループ試験アニメ"]',
    );
    await expect(anime).toHaveAttribute("aria-expanded", "false");
    await expect(anime.getByTestId("recording-group-count")).toHaveText(
      "録画 3・予約 2",
    );

    // 押すと見出しのすぐ下に、第 1 話から順に開く (録れた回のあとにこれからの回)
    await anime.click();
    await expect(anime).toHaveAttribute("aria-expanded", "true");
    expect((await listed(page)).slice(-7)).toEqual([
      "グループ試験ドラマ",
      "group:グループ試験アニメ",
      "グループ試験アニメ #1",
      "グループ試験アニメ #2",
      "グループ試験アニメ #3",
      "グループ試験アニメ #4",
      "グループ試験アニメ #5",
    ]);

    // 日付の見出しが無いので、行の先頭は放送日時 (今年でないので西暦つき)。録画も予約も 1 本だけの番組も同じ形で、見出しとそろう
    const when = (testid: string, name: string) =>
      page.getByTestId(testid).filter({ hasText: name }).locator(".t-time");
    await expect(when("recording-row", "グループ試験アニメ #1")).toHaveText(
      "2099/1/2(金) 21:00",
    );
    await expect(when("recording-row", "グループ試験ドラマ")).toHaveText(
      "2099/1/4(日) 09:00",
    );
    await expect(when("reservation-row", "グループ試験アニメ #4")).toHaveText(
      "2100/1/2(土) 21:00",
    );
    await expect(anime.getByTestId("recording-group-dates")).toHaveText(
      "最新 2099/1/4(日) 21:00・次 2100/1/2(土) 21:00",
    );

    // 狭い画面では、西暦つきの放送日時の横に番組名が入らなければ次の段へ送る (右のボタンに重ねない)
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: 360, height: 780 });
    for (const testid of ["recording-row", "reservation-row"]) {
      const row = page
        .getByTestId(testid)
        .filter({ hasText: "グループ試験アニメ" })
        .first();
      const spill = () =>
        row.evaluate((el) => {
          const name = el.querySelector(".row-name")!.getBoundingClientRect();
          const body = el.querySelector(".row-body")!.getBoundingClientRect();
          return name.right - body.right;
        });
      await expect.poll(spill, testid).toBeLessThanOrEqual(1);
    }
    await page.setViewportSize(size);

    // キーボードでも開ける (本物の button なので Enter で押せる)
    const news = page.locator(
      '[data-testid="recording-group"][data-zone="past"][data-group="グループ試験ニュース"]',
    );
    await news.focus();
    await page.keyboard.press("Enter");
    await expect(news).toHaveAttribute("aria-expanded", "true");
    expect(await listed(page)).toContain("グループ試験ニュース 第1回");

    // もう一度押せば閉じる
    await anime.click();
    await expect(anime).toHaveAttribute("aria-expanded", "false");
    expect(await listed(page)).not.toContain("グループ試験アニメ #1");

    // 日ごとの表示に戻すと、行の先頭は時刻
    await toggle.click();
    await expect(when("recording-row", "グループ試験アニメ #1")).toHaveText(
      "21:00〜21:30",
    );
  });

  /**
   * **同じ番組の録画と予約は 1 つの見出しにまとめる** (issue #3240)。録画のある番組は「いま」の行の上 (最新の回の位置)、
   * 予約だけの番組は「いま」の行の下 (次の回の位置)。開くと放送順で、録れた回とこれからの回の間に「いま」の境目が入る。
   * 中の予約の行でも、ふだんどおり取り消せる
   */
  test("同じ番組の予約と録画は 1 つの見出しにまとまり、予約だけの番組は「いま」の行の下に立つ", async ({
    page,
  }) => {
    await goto(page, "/");
    await toggleGrouped(page);
    // 録画のあるアニメは「いま」の行の下に見出しを立てない。予約だけの映画は見出し、1 本だけの特番はふつうの行
    expect(ours(await listed(page, "future"))).toEqual([
      "グループ試験特番",
      "group:グループ試験映画",
    ]);
    await expect(
      page.locator(
        '[data-testid="recording-group"][data-group="グループ試験アニメ"]',
      ),
    ).toHaveCount(1);
    const anime = page.locator(
      '[data-testid="recording-group"][data-zone="past"][data-group="グループ試験アニメ"]',
    );
    await expect(anime.getByTestId("recording-group-dates")).toHaveText(
      /^最新 .+・次 .+$/,
    );
    const movie = page.locator(
      '[data-testid="recording-group"][data-zone="future"][data-group="グループ試験映画"]',
    );
    await expect(movie.getByTestId("recording-group-count")).toHaveText(
      "予約 2",
    );
    await expect(movie.getByTestId("recording-group-dates")).toHaveText(/^次 /);

    // 開くと、録れた回のすぐ後ろに「いま」の境目、その下にこれからの回
    await anime.click();
    const inside = await page
      .getByTestId("timeline")
      .locator(
        '[data-testid="group-now"], [data-testid="recording-row"], [data-testid="reservation-row"]',
      )
      .evaluateAll((nodes) =>
        nodes
          .map((node) =>
            node.getAttribute("data-testid") === "group-now"
              ? "@group-now"
              : (node.querySelector(".row-name")?.textContent?.trim() ?? ""),
          )
          .filter(
            (name) =>
              name === "@group-now" || name.startsWith("グループ試験アニメ"),
          ),
      );
    expect(inside).toEqual([
      "グループ試験アニメ #1",
      "グループ試験アニメ #2",
      "グループ試験アニメ #3",
      "@group-now",
      "グループ試験アニメ #4",
      "グループ試験アニメ #5",
    ]);
    // 中の予約の行にも、ふだんの予約の行と同じ「取消」が出る
    await expect(
      page
        .getByTestId("reservation-row")
        .filter({ hasText: "グループ試験アニメ #4" })
        .getByTestId("cancel-button"),
    ).toBeVisible();
    // 録画のある番組の「ルールを作る」は、いちばん新しい録画から
    await expect(page.getByTestId("group-rule")).toHaveAttribute(
      "href",
      /from=recording%3A\d+/,
    );
    await anime.click();

    // 予約だけの番組からもルールを作れる (次の回の番組から)
    await movie.click();
    await expect(movie).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByTestId("group-now")).toHaveCount(0);
    await expect(page.getByTestId("group-rule")).toHaveAttribute(
      "href",
      /from=program%3A\d+/,
    );

    // 戻す
    await toggleGrouped(page);
    await expect(page.getByTestId("recording-group")).toHaveCount(0);
  });

  test("まとめて表示は端末に覚える", async ({ page }) => {
    await open(page);
    await toggleGrouped(page);

    // 開き直してもまとめたまま。覚えはサーバが読む (cookie)。描いた時点でもうまとまっている
    await open(page);
    await expect(page.getByTestId("recording-group").first()).toBeVisible();
    expect(await page.context().cookies()).toContainEqual(
      expect.objectContaining({ name: "denpa_recordings_grouped", value: "1" }),
    );

    // 戻すと次に開いたときもまとめない
    await toggleGrouped(page);
    await expect(page.getByTestId("recording-group")).toHaveCount(0);
    await open(page);
    await expect(page.getByTestId("recording-group")).toHaveCount(0);
  });

  /** **JS を待たずに描く。** まとめて表示の覚えはサーバが読むので、JS が無くてもまとまった形で出る */
  test("JS が無くても一覧が描かれ、まとめて表示の覚えも効く", async ({
    browser,
    stack,
  }) => {
    const context = await browser.newContext({
      baseURL: stack.appUrl,
      javaScriptEnabled: false,
    });
    try {
      const page = await context.newPage();
      await page.goto("/");
      await expect(page.getByTestId("timeline-now")).toBeVisible();
      await expect(page.getByTestId("recording-group")).toHaveCount(0);

      await context.addCookies([
        { name: "denpa_recordings_grouped", value: "1", url: stack.appUrl },
      ]);
      await page.goto("/");
      await expect(page.getByTestId("recording-group").first()).toBeVisible();
    } finally {
      await context.close();
    }
  });

  /**
   * **録画からルールを作る。** シリーズ名を入れた下書きを持ってルールの画面へ行き、
   * 確かめてから保存する。作ったあとに同じ番組から来れば、作らずにそのルールを案内する
   */
  test("番組の見出しと録画の詳細から、その番組のルールを作れる", async ({
    page,
  }) => {
    await goto(page, "/");
    await toggleGrouped(page);
    const anime = page.locator(
      '[data-testid="recording-group"][data-zone="past"][data-group="グループ試験アニメ"]',
    );
    // 閉じている番組には出さない (見出しが並ぶだけの一覧をボタンで埋めない)
    await expect(page.getByTestId("group-rule")).toHaveCount(0);
    await anime.click();
    await page.getByTestId("group-rule").click();

    // 検索の画面の「ルールとして保存」へ。シリーズ名を言葉にして出直し、同じ回は最初の放送だけ、が入っている
    await expect(page).toHaveURL(/\/search\?.*from=recording%3A\d+/);
    await page.locator('[data-hydrated="true"]').waitFor();
    await expect(page.getByTestId("rule-keyword")).toHaveValue(
      "グループ試験アニメ",
    );
    await expect(page.getByTestId("rule-dedupe")).toBeChecked();
    await expect(page.getByTestId("rule-origin")).toContainText(
      "シリーズ名から始めました",
    );

    try {
      const open = page.getByTestId("rule-draft-open");
      if (await open.isVisible()) await open.click();
      await page.getByTestId("rule-submit").click();
      // 作ったら、この番組はそのルールで録っていると出る
      await expect(page.getByTestId("rule-origin")).toContainText(
        "で録っています",
      );
      await expect(page.getByTestId("rule-origin-link")).toHaveText(
        "グループ試験アニメ",
      );

      // 録画の詳細からも同じ入口。もうルールがあるので、そちらを案内する
      await goto(page, "/");
      await anime.click();
      await page
        .getByTestId("timeline")
        .getByText("グループ試験アニメ #2")
        .click();
      const detail = page.getByTestId("program-detail");
      await detail.getByTestId("detail-rule").click();
      await expect(page).toHaveURL(/\/search\?.*from=recording%3A\d+/);
      await expect(page.getByTestId("rule-origin")).toContainText(
        "で録っています",
      );
    } finally {
      // 後続に残さない
      await goto(page, "/rules");
      const made = page
        .getByTestId("rule-row")
        .filter({ hasText: "グループ試験アニメ" });
      if ((await made.count()) > 0) {
        await deleteRule(made.first());
        await expect(made).toHaveCount(0);
      }
      await goto(page, "/");
      if ((await page.getByTestId("recording-group").count()) > 0)
        await toggleGrouped(page);
    }
  });

  /**
   * **開いたときの位置。** 観終えていない録画があれば、いちばん古いものを映す (溜まったぶんを古い順に
   * 片付けられるように)。描いていない所 (60 件より先) にあっても、そこまで描いてから送る。
   * 無ければ「いま」の行
   */
  test("観終えていない録画のうち、いちばん古いものを映して開く。無ければ「いま」の行", async ({
    page,
    stack,
  }) => {
    const db = `${stack.root}/denpa.db`;
    // ほかのスペックが残した録画は、いったん観終えたことにする (終わったら戻す)
    const before = JSON.parse(
      sqlite(
        db,
        `const ids = db.query('SELECT id FROM recordings WHERE watched_at IS NULL').all().map((r) => r.id);
                 db.run('UPDATE recordings SET watched_at = ? WHERE watched_at IS NULL', [Date.now()]);
                 console.log(JSON.stringify(ids));`,
      ),
    ) as number[];
    try {
      // 観終えていないものが無ければ「いま」の行
      await open(page);
      await expect
        .poll(() => inView(page, '[data-testid="timeline-now"]'))
        .toBe(true);

      // 80 本の古い回を足し、いちばん古い回だけ観られる・観ていないものにする (60 件より先)
      const old = Array.from({ length: 80 }, (_, i) => ({
        name: `位置試験${i + 1}`,
        series: `位置試験${i + 1}`,
        at: BASE - (30 + i) * DAY,
        playable: i === 79,
      }));
      seed(db, old);
      await open(page);
      const target = page
        .getByTestId("recording-row")
        .filter({ hasText: "位置試験80" });
      await expect(target).toHaveCount(1);
      const id = await target.getAttribute("data-recording-id");
      await expect
        .poll(() =>
          inView(
            page,
            `[data-testid="recording-row"][data-recording-id="${id}"]`,
          ),
        )
        .toBe(true);
      // 「いま」の行は見えていない (ずっと下)
      expect(await inView(page, '[data-testid="timeline-now"]')).toBe(false);
    } finally {
      sqlite(
        db,
        "db.run(\"DELETE FROM recordings WHERE name LIKE '位置試験%'\")",
      );
      sqlite(
        db,
        'const s = db.prepare("UPDATE recordings SET watched_at = NULL WHERE id = ?"); for (const id of rows) s.run(id);',
        before,
      );
    }
  });

  /** 新しい順で表示を切り替える (「表示の切り替え」の中) */
  async function toggleReversed(page: Page): Promise<void> {
    await (
      await homeTools(page)
    )
      .getByTestId("recordings-reverse-toggle")
      .click();
  }
  /**
   * **新しい順で表示 (issue #1930) は端末に覚える。** 覚えはサーバが読む cookie で、まとめて表示と同じ仕組み。
   * 上下を返し、「いま」の上に予約 (遠い順)、下に録画 (新しい順)。まとめて表示でも番組どうしは新しい順で、中は放送順
   */
  test("新しい順で表示は上下を返し、端末に覚える", async ({ page }) => {
    await open(page);
    const tools = await homeTools(page);
    const toggle = tools.getByTestId("recordings-reverse-toggle");
    await expect(toggle).toHaveAccessibleName("新しい順で表示");
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await toggleReversed(page);
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("view-toggle")).toHaveAttribute("data-on");

    const expectReversed = async () => {
      // 「いま」の上 (予約) は遠い順
      await expect
        .poll(async () => ours(await listed(page)))
        .toEqual([
          "グループ試験映画 #2",
          "グループ試験映画 #1",
          "グループ試験アニメ #5",
          "グループ試験特番",
          "グループ試験アニメ #4",
        ]);
      // 「いま」の下 (録画) は新しい順
      await expect
        .poll(async () => ours(await listed(page, "future")).slice(0, 6))
        .toEqual([
          "グループ試験アニメ #3",
          "グループ試験ドラマ",
          "グループ試験アニメ #2",
          "グループ試験ニュース 第2回",
          "グループ試験アニメ #1",
          "グループ試験ニュース 第1回",
        ]);
    };
    await expectReversed();
    expect(await page.context().cookies()).toContainEqual(
      expect.objectContaining({
        name: "denpa_recordings_reversed",
        value: "1",
      }),
    );

    // 開き直しても新しい順のまま (描いた時点でもう返っている)
    await open(page);
    await expectReversed();

    // まとめて表示でも、番組どうしは新しい順。中は放送順のまま。予約だけの番組は「いま」の上で、次の回が遠い順
    await toggleGrouped(page);
    await expect
      .poll(async () => ours(await listed(page)))
      .toEqual(["group:グループ試験映画", "グループ試験特番"]);
    await expect
      .poll(async () => ours(await listed(page, "future")).slice(0, 4))
      .toEqual([
        "group:グループ試験アニメ",
        "グループ試験ドラマ",
        "group:グループ試験ニュース",
        "グループ試験単発1",
      ]);
    const anime = page.locator(
      '[data-testid="recording-group"][data-zone="past"][data-group="グループ試験アニメ"]',
    );
    await anime.click();
    await expect
      .poll(async () => ours(await listed(page, "future")).slice(0, 6))
      .toEqual([
        "group:グループ試験アニメ",
        "グループ試験アニメ #1",
        "グループ試験アニメ #2",
        "グループ試験アニメ #3",
        "グループ試験アニメ #4",
        "グループ試験アニメ #5",
      ]);
    // 新しい順でも、「いま」の境目は録れた回とこれからの回の間
    await expect(page.getByTestId("group-now")).toHaveCount(1);
    await toggleGrouped(page);

    // 戻すと次に開いたときも古い順
    await toggleReversed(page);
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await open(page);
    await expect
      .poll(async () => ours(await listed(page, "future")))
      .toEqual([
        "グループ試験アニメ #4",
        "グループ試験特番",
        "グループ試験アニメ #5",
        "グループ試験映画 #1",
        "グループ試験映画 #2",
      ]);
  });

  /** 新しい順で表示の覚えもサーバが読むので、JS が無くても返った並びで出る */
  test("JS が無くても、新しい順で表示の覚えが効く", async ({
    browser,
    stack,
  }) => {
    const context = await browser.newContext({
      baseURL: stack.appUrl,
      javaScriptEnabled: false,
    });
    try {
      await context.addCookies([
        { name: "denpa_recordings_reversed", value: "1", url: stack.appUrl },
      ]);
      const page = await context.newPage();
      await page.goto("/");
      const now = await page.getByTestId("timeline-now").boundingBox();
      const reservation = await page
        .getByTestId("reservation-row")
        .filter({ hasText: "グループ試験アニメ #4" })
        .boundingBox();
      expect(reservation!.y).toBeLessThan(now!.y);
    } finally {
      await context.close();
    }
  });

  /**
   * **新しい順のときは、観終えていない録画を探さずに「いま」を映す。** すぐ下に新しい録画が並ぶ。
   * 古い未視聴へ送ると、新しいものがすべて上に残る
   */
  test("新しい順で開くと、古い未視聴があっても「いま」と新しい録画を映す", async ({
    page,
    stack,
  }) => {
    const db = `${stack.root}/denpa.db`;
    seed(db, [
      {
        name: "逆位置試験",
        series: "逆位置試験",
        at: BASE - 200 * DAY,
        playable: true,
      },
    ]);
    try {
      await page
        .context()
        .addCookies([
          { name: "denpa_recordings_reversed", value: "1", url: stack.appUrl },
        ]);
      await open(page);
      await expect
        .poll(() => inView(page, '[data-testid="timeline-now"]'))
        .toBe(true);
      // 「いま」の下でいちばん新しい録画も見えている
      await expect
        .poll(() => inView(page, '[data-testid="recording-row"]'))
        .toBe(true);
      // 古い未視聴へは送らない (描いていなければ数えない)
      const old = page
        .getByTestId("recording-row")
        .filter({ hasText: "逆位置試験" });
      if ((await old.count()) > 0) await expect(old).not.toBeInViewport();
    } finally {
      sqlite(
        db,
        "db.run(\"DELETE FROM recordings WHERE name = '逆位置試験'\")",
      );
    }
  });
});

import {
  expect,
  fakeFrame,
  goto,
  openSettings,
  recordOne,
  takeClip,
  test,
  wakeControls,
} from "./helpers";
import { deviceOn, fakeComments, setJikkyo } from "./jikkyo";

/**
 * **録画の実況** (docs/watch.md の「実況」)。過去ログは偽の denpa-hub が返す (`fakeComments`)。
 *
 * 57-jikkyo から分けたもの。どれも録画を 1 本録ってから見るので、まとめると 1 分を超える。
 * コメントを流すところと読めないときをここに、コメントの一覧を 57-jikkyo-recorded-list に分けて並べて流す。
 * 世帯の設定は終わったら既定 (オフ) に戻す
 */

test.describe("録画の実況", () => {
  test("録画の区間のコメントを過去ログから 1 回で取り、再生位置の放送時刻に合わせて流す", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const { id } = await recordOne(page, request);
    await setJikkyo(page, true);
    try {
      const state = (await (
        await request.get(`/api/recordings/${id}`)
      ).json()) as {
        jikkyo: { channel: string; head: number; end: number } | null;
      };
      const target = state.jikkyo;
      if (target === null) throw new Error("録画に実況のチャンネルが無い");
      // 偽の過去ログ。録画の先頭の前後に 0.2 秒おきのコメント (自分で作ったもの)
      const comments: unknown[] = [];
      for (let ms = -60_000; ms < 10 * 60_000; ms += 200)
        comments.push({
          at: target.head + ms,
          text: "録画のコメント",
          src: "nx",
        });
      const nx = await fakeComments({ quiet: true, kakolog: comments });
      await deviceOn(page);
      /*
       * 偽 ffmpeg は映像を作らないので、録画は再生できない。映像の取得は返さずに待たせ (読めない形式で
       * 別の再生方法へ移らないように)、再生位置は時計で進める。偽の録画は 5 秒ほどしかないので、先頭からゆっくり (1/4 の速さで)
       */
      await page.route(/\/api\/recordings\/\d+\/(file|stream)/, () => {});
      await page.addInitScript(() => {
        const from = Date.now();
        Object.defineProperty(HTMLMediaElement.prototype, "currentTime", {
          configurable: true,
          get: () => (Date.now() - from) / 4000,
          set: () => {},
        });
      });
      /*
       * 過去ログは再生が始まってから返す (開いてすぐ先頭の CM を飛ばすと、届く前に本編が始まる)。過ぎていたものは
       * 右の端から流し直さず、いまある位置から流す (負の `animation-delay`)。右の端から流すと、過ぎたぶん映像より遅れて見えていた
       */
      let release = (): void => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route("**/api/jikkyo/kakolog?*", async (route) => {
        await held;
        await route.continue();
      });
      const playing = page.waitForRequest(
        /\/api\/recordings\/\d+\/(file|stream)/,
      );
      try {
        await goto(page, `/watch/${id}`);
        await playing;
        // 過去ログは録画の先頭から訊くので、先頭より 2 秒進んでから返す (過ぎていたものが 2 秒ぶんある)
        await page.waitForFunction(
          () => (document.querySelector("video")?.currentTime ?? 0) >= 2,
        );
      } finally {
        release();
      }
      await expect(page.getByTestId("jikkyo-comment").first()).toHaveText(
        "録画のコメント",
        { timeout: 20_000 },
      );
      const delays = await page
        .getByTestId("jikkyo-comment")
        .evaluateAll((spans) =>
          spans.map((span) =>
            parseFloat(getComputedStyle(span).animationDelay),
          ),
        );
      // 秒。1 秒より前から進めて流しているものがある
      expect(Math.min(...delays)).toBeLessThan(-1);
      // 開いたときに 1 回だけ、録画の先頭から訊く
      const asked = await nx.kakolog();
      expect(asked).toHaveLength(1);
      const query = new URLSearchParams(
        asked[0]!.slice(asked[0]!.indexOf("?")),
      );
      expect(asked[0]!.startsWith(`${target.channel}?`)).toBe(true);
      expect(query.get("from")).toBe(String(target.head));

      // 切り抜きには流れているコメントも写る。映像とは分けて送り、あとから出し入れできる
      await fakeFrame(page, "watch-video");
      await wakeControls(page, "watch-stage");
      const posted = page.waitForRequest(
        (req) =>
          req.method() === "POST" &&
          new URL(req.url()).pathname.endsWith("/api/clips"),
      );
      const clip = await takeClip(page, "watch-shot");
      expect(
        (await posted).postDataBuffer()?.toString("latin1") ?? "",
      ).toContain('name="comments"');
      expect(clip.layers.comments).toBe(true);
      await request.delete(`/api/clips/${clip.id}`);
    } finally {
      await setJikkyo(page, false);
    }
  });

  test("過去ログを読めなければ、⚙ の行に「(いまは読めません)」を添える", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const { id } = await recordOne(page, request);
    await setJikkyo(page, true);
    try {
      await fakeComments({ quiet: true, kakolog: "error" });
      await deviceOn(page);
      await goto(page, `/watch/${id}`);
      await wakeControls(page, "watch-stage");
      await openSettings(page, "watch");
      await expect(page.getByTestId("watch-jikkyo")).toContainText(
        "(いまは読めません)",
      );
    } finally {
      await setJikkyo(page, false);
    }
  });

  test("コメントが 1 件も無い録画では、一覧と ⚙ の行で知らせ、公式のコメントを表示できる期限を添える", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const { id } = await recordOne(page, request);
    await setJikkyo(page, true);
    try {
      await deviceOn(page);
      await page.addInitScript(() =>
        localStorage.setItem("player-jikkyo-list", "1"),
      );
      await page.route("**/api/jikkyo/kakolog?*", (route) =>
        route.fulfill({ json: { comments: [], complete: true } }),
      );
      // 録り終えてすぐは、過去ログに入りきっていないので言い切らない。次の日に開いたことにする
      await page.clock.setFixedTime(Date.now() + 24 * 60 * 60_000);
      await goto(page, `/watch/${id}`);
      const none = page.getByTestId("jikkyo-list-none");
      await expect(none).toContainText("この録画にはコメントがありません");
      await expect(none).toContainText("放送後の最初の 4:00 まで");
      await wakeControls(page, "watch-stage");
      await openSettings(page, "watch");
      await expect(page.getByTestId("watch-jikkyo")).toContainText(
        "(この録画にはありません)",
      );
    } finally {
      await setJikkyo(page, false);
    }
  });
});

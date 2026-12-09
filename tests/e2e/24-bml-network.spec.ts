import type { Page } from "@playwright/test";

import { MX } from "../fake/services";
import {
  captureSockets,
  dataElement,
  expect,
  fakeDataBroadcast,
  feedData,
  goto,
  START_APP,
  test,
  wakeControls,
} from "./helpers";

/**
 * データ放送の双方向 (通信系コンテンツ) の中継エンドポイント
 * ([stream.md](../../docs/stream.md#双方向通信系コンテンツプロキシ))。
 *
 * **既定はオンで、設定で切れます。** 切れば denpa のサーバは外へ出ません。
 * 危ないのは繋ぎ先ではなく**繋ぐ範囲**なので、内側を向いたアドレスを断ることを
 * ここで固定します。通ってしまうと、denpa が宅内を覗く道具になります。
 *
 * 設定を切り替えるテストはこのファイルにまとめる (同じ組の 36-bml と並んで流れるので、
 * 双方向のオン/オフで答えが変わるテストを向こうに置かない)。
 */

/** 設定画面の「データ放送の双方向」を切り替えて、保存し終えるまで (変えたらその場で保存する) */
async function setNetwork(page: Page, on: boolean): Promise<void> {
  await goto(page, "/settings/reception");
  await page.getByTestId("bml-network").setChecked(on);
  /*
   * **待つのは保存の完了。** チェック状態で待っていた頃は、自分で入れた
   * チェックに即座に当たってしまい、設定がサーバに書かれる前に次の
   * リクエストが飛んでいた (遅い CI ランナーでだけ出る)
   */
  await expect(page.getByTestId("saved-result")).toBeVisible();
}

test.describe("データ放送の双方向", () => {
  test("既定はオン。切ると中継しない", async ({ page, request }) => {
    await goto(page, "/settings/reception");
    await expect(page.getByTestId("bml-network")).toBeChecked();
    await setNetwork(page, false);
    try {
      expect(
        (await request.get("/api/bml/proxy?url=https://example.com/")).status(),
      ).toBe(403);
      // 疎通確認も同じ扱い。**切ったら外へ出ない**
      expect(
        (await request.get("/api/bml/confirm?to=example.com")).status(),
      ).toBe(403);
      // 送るほうも同じ
      const post = await request.post(
        "/api/bml/post?url=https%3A%2F%2Fexample.com%2F",
        {
          data: "Denbun=x",
        },
      );
      expect(post.status()).toBe(403);
    } finally {
      // 後片付け。既定 (オン) に戻す
      await setNetwork(page, true);
    }
  });

  test("通信の文書へ移って描く (中継の返りは合成)", async ({ page }) => {
    const url = "https://www.example.com/denpa/menu.bml";
    const remote = [
      '<?xml version="1.0" encoding="EUC-JP" ?>',
      "<bml><head><title>remote</title></head>",
      '<body style="background-color:#000080;">',
      '<p style="left:0px;top:0px;width:400px;height:40px;color-index:7;">ok</p>',
      "</body></bml>",
    ].join("\n");
    const asked: string[] = [];
    // 外へは出さない。中継の返りを合成のものに差し替える (中継そのものは下のテストと単体で見る)
    await page.route("**/api/bml/proxy**", (route) => {
      const target =
        new URL(route.request().url()).searchParams.get("url") ?? "";
      asked.push(target);
      if (target !== url)
        return route.fulfill({ status: 502, body: "refused" });
      return route.fulfill({
        status: 200,
        headers: {
          "content-type": "text/X-arib-bml; charset=EUC-JP",
          "x-bml-relayed": "1",
        },
        body: remote,
      });
    });
    await captureSockets(page);
    await goto(page, "/live");
    await page.getByTestId("live-channel").first().click();
    await expect(page.getByTestId("live-title")).toBeVisible();
    const overlay = page.getByTestId("live-data");
    await wakeControls(page, "live-frame");
    await page.getByTestId("live-data-button").click();
    await expect(overlay).toHaveAttribute("data-state", "ready", {
      timeout: 15_000,
    });
    await expect
      .poll(async () => Number(await overlay.getAttribute("data-handed")))
      .toBeGreaterThan(0);
    // 出す操作の d が届いたら、通信の文書へ移る
    await feedData(
      page,
      fakeDataBroadcast(
        [
          `<script><![CDATA[function go() { browser.launchDocument("${url}", "cut"); }]]></script>`,
          '<bevent><beitem type="DataButtonPressed" onoccur="go();" subscribe="subscribe"/></bevent>',
        ].join("\n"),
      ),
    );
    await expect
      .poll(async () => (await dataElement(page, "span"))?.text, {
        timeout: 10_000,
      })
      .toBe("ok");
    expect(asked).toEqual([url]);
    await expect(overlay).toHaveAttribute("data-showing", "true");
  });

  test("オンのとき、内側へは繋がない", async ({ request }) => {
    // **内側は断る。** 通ると宅内を覗く道具になる
    for (const url of [
      "https://127.0.0.1/",
      "https://localhost/",
      "https://169.254.169.254/latest/meta-data/", // 雲のメタデータ
      "https://192.168.1.1/",
    ]) {
      const res = await request.get(
        `/api/bml/proxy?url=${encodeURIComponent(url)}`,
      );
      expect(res.status(), url).toBe(502);
    }

    // **別の仕組みへ逃がす経路は塞ぐ** (http は通す。放送がそう作られている)
    const file = await request.get(
      "/api/bml/proxy?url=file%3A%2F%2F%2Fetc%2Fpasswd",
    );
    expect(file.status()).toBe(502);

    /*
     * **送るほうも同じ枠で見る。**
     *
     * 応募・投票の窓口だが、放送のアプリはここへ送ってみて「繋がって
     * いるか」を決めることがある (NHK がそう)。だからといって内側へ
     * 送ってよいことにはならない
     */
    for (const url of ["https://127.0.0.1/", "http://192.168.1.1/"]) {
      const res = await request.post(
        `/api/bml/post?url=${encodeURIComponent(url)}`,
        {
          data: "Denbun=x",
        },
      );
      expect(res.status(), url).toBe(502);
    }

    /*
     * **疎通確認は、届かなくても失敗ではない。**
     *
     * 放送のアプリはこの答えを見て「繋がっているか」を出し分ける。
     * 断られた (403/502) のと「届かなかった」は別のことなので、
     * 200 で `success: false` を返す
     */
    const confirm = await request.get(
      "/api/bml/confirm?to=192.168.1.1&wait=1000",
    );
    expect(confirm.status()).toBe(200);
    expect(await confirm.json()).toEqual({
      success: false,
      ipAddress: null,
      responseTimeMillis: null,
    });
  });

  /*
   * **中継はページとして開かせない。** 返すのは相手の言うままの中身 (HTML や SVG もある) なので、
   * 直に開かれると denpa のオリジンで動いてしまう。画面の fetch からは今までどおり使える
   */
  test("中継を直に開くと断り、画面の fetch からは使える", async ({ page }) => {
    const proxy = `/api/bml/proxy?url=${encodeURIComponent("https://127.0.0.1/")}`;
    const opened = await page.goto(proxy);
    expect(opened?.status()).toBe(403);

    await goto(page, "/");
    // 内側なので中継の断り (502)。入口では止まらずに中継まで届いた印
    const status = await page.evaluate(
      async (url) => (await fetch(url)).status,
      proxy,
    );
    expect(status).toBe(502);
  });

  /*
   * **Hybridcast のアプリの中継** (`server/hc-relay.ts`)。トークンは http・https のアプリに出し、
   * 中継はトークンの配信元へだけ、`/api/bml/proxy` と同じ枠で繋ぐ (内側は断る)
   */
  test("アプリの中継は、トークンの配信元へだけ、内側は断って繋ぐ", async ({
    request,
  }) => {
    const issue = async (url: string) =>
      request.post("/api/bml/hc", { data: { url } });
    // https のアプリにも出す (配る script の location.* を書き換えるため)
    expect(
      (
        (await (await issue("https://hc.example.jp/p/")).json()) as {
          root: string;
        }
      ).root,
    ).toMatch(/^api\/bml\/hc\/[0-9a-f]{32}\/$/);
    expect((await issue("file:///etc/passwd")).status()).toBe(400);

    const { root } = (await (
      await issue("http://127.0.0.1/p/index.html")
    ).json()) as { root: string };
    expect(root).toMatch(/^api\/bml\/hc\/[0-9a-f]{32}\/$/);
    // 配信元が内側なので、中継しても断る (502)
    expect((await request.get(`/${root}p/index.js`)).status()).toBe(502);
    // 知らないトークンは 404
    expect(
      (
        await request.get(
          "/api/bml/hc/0123456789abcdef0123456789abcdef/p/index.js",
        )
      ).status(),
    ).toBe(404);
  });

  /*
   * **Hybridcast はデータ放送が起動を求めたときに開く** ([stream.md](../../docs/stream.md#hybridcast))。
   *
   * アプリは合成のもの (本物の放送局のアプリは入れない)。中継の返りを差し替えて、
   * 起動・アプリの通信が中継を通ること・denpa に触れないこと・受信機 API・戻るで閉じる、を見る
   */
  test("データ放送から Hybridcast を開き、戻るで閉じる", async ({
    page,
    baseURL,
  }) => {
    const appUrl = "https://hybridcast.example.jp/app.html";
    const dataUrl = "https://hybridcast.example.jp/api/data.json";
    /*
     * denpa 自身の API。アプリは denpa の中継から読まれているので、denpa の名前の住所は
     * **アプリの配信元の同じ経路へ読み替わる** (差し込みの `toOrigin`)。denpa 自身には届かない
     */
    const denpaUrl = new URL("/api/settings", baseURL).href;
    const app = `<!DOCTYPE html><html><head><title>hc</title></head><body>
<object id="v" type="video/broadcast" style="position:absolute;left:960px;top:0px;width:960px;height:540px"></object>
<p id="out" style="position:absolute;left:0;top:600px">-</p>
<button id="go" style="position:absolute;left:0;top:700px" onclick="location.href = 'https://' + location.hostname.split('.')[0] + '.example.jp/next.html'">次へ</button>
<script>
(async function () {
    var out = {};
    var channel = document.getElementById('v').bindToCurrentChannel();
    out.sid = channel && channel.sid;
    out.device = navigator.receiverDevice.getCurrentChannel().sid;
    out.receiverId = navigator.receiverDevice.getReceiverId();
    out.origin = self.origin;
    try { out.parent = parent.document.title; } catch (e) { out.parent = 'blocked'; }
    out.cookie = document.cookie;
    localStorage.setItem('n', '1');
    try { out.fetch = (await (await fetch('api/data.json')).json()).v; } catch (e) { out.fetch = 'failed'; }
    try { await fetch(${JSON.stringify(denpaUrl)}); out.denpa = 'reached'; } catch (e) { out.denpa = 'refused'; }
    var xhr = new XMLHttpRequest();
    xhr.open('GET', 'api/data.json');
    xhr.responseType = 'json';
    await new Promise(function (done) { xhr.onload = done; xhr.onerror = done; xhr.send(); });
    out.xhr = xhr.response && xhr.response.v;
    // on* が例外を投げても、本物の XHR と同じく loadend まで届く
    var thrown = new XMLHttpRequest();
    thrown.open('GET', 'api/data.json');
    thrown.onreadystatechange = function () { throw new Error('app'); };
    out.thrown = await new Promise(function (done) { thrown.onloadend = function () { done(thrown.readyState); }; thrown.send(); });
    // 受信機を名乗り、データ放送の Greg と NVRAM を使える (NHK のアプリが当てにする)
    out.ua = navigator.userAgent.indexOf('Hybridcast/') >= 0;
    // キーの番号は素の名前でも読める (NHK のアプリは case VK_LEFT: と書く)
    out.vk = typeof VK_LEFT === 'number' && typeof VK_DBUTTON === 'number';
    // style の中の '/' から始まる住所も中継へ (NHK は background:url(/hc-data/...) と書く)
    var tile = document.createElement('span');
    tile.setAttribute('style', 'background:url(/hc-data/a.png)');
    var styled = tile.getAttribute('style');
    out.style = styled.indexOf('/api/bml/hc/') >= 0 && styled.indexOf('/hc-data/a.png') >= 0;
    var pseudo = navigator.bmlCompat.browserPseudo;
    pseudo.Greg[55] = 'nhk:test';
    out.greg = pseudo.Greg[55];
    out.write = !isNaN(pseudo.writePersistentArray('nvram://00;group/14', 'U:1B,S:1V', [15, 'あ']));
    out.read = pseudo.readPersistentArray('nvram://00;group/14', 'U:1B,S:1V');
    out.onair = navigator.receiverDevice.streamEvent.sourceIs('onair');
    out.event = await new Promise(function (done) { navigator.receiverDevice.getCurrentEventInformation(function (e) { done(e && e.event_id); }); });
    document.getElementById('out').textContent = JSON.stringify(out);
})();
</script></body></html>`;
    // アプリの中のページ移動の行き先 (NHK のアプリと同じく、自分の名前の先頭から組み立てる)
    const nextUrl = "https://hybridcast.example.jp/next.html";
    const asked: string[] = [];
    await page.route("**/api/bml/proxy**", (route) => {
      const target =
        new URL(route.request().url()).searchParams.get("url") ?? "";
      asked.push(target);
      if (target === nextUrl)
        return route.fulfill({
          status: 200,
          headers: { "x-bml-relayed": "1", "content-type": "text/html" },
          // 前のページが書いた Greg は、データ放送を通って次のページにも見える
          body: '<!DOCTYPE html><html><head></head><body><p id="next">-</p><script>document.getElementById("next").textContent = navigator.bmlCompat.browserPseudo.Greg[55];</script></body></html>',
        });
      if (target === appUrl)
        return route.fulfill({
          status: 200,
          headers: { "x-bml-relayed": "1", "content-type": "text/html" },
          body: app,
        });
      if (target === dataUrl)
        return route.fulfill({
          status: 200,
          headers: { "x-bml-relayed": "1", "content-type": "application/json" },
          body: '{"v":"relayed"}',
        });
      // ほか (denpa 自身) は本物の中継へ。内側なので断る
      return route.continue();
    });
    await captureSockets(page);
    await goto(page, "/live");
    await page
      .locator(`[data-testid=live-channel][data-service="${MX.id}"]`)
      .click();
    await expect(page.getByTestId("live-title")).toBeVisible();
    // AIT が届いてから (開けるアプリがあってから)
    await expect(page.getByTestId("live-hybridcast")).toBeVisible({
      timeout: 15_000,
    });
    const overlay = page.getByTestId("live-data");
    await wakeControls(page, "live-frame");
    await page.getByTestId("live-data-button").click();
    await expect(overlay).toHaveAttribute("data-state", "ready", {
      timeout: 15_000,
    });
    await expect
      .poll(async () => Number(await overlay.getAttribute("data-handed")))
      .toBeGreaterThan(0);
    await feedData(page, [
      {
        type: "programInfo",
        originalNetworkId: MX.networkId,
        transportStreamId: null,
        serviceId: MX.serviceId,
        eventId: 0x1234,
        eventName: "テスト番組",
        startTimeUnixMillis: Date.now(),
        durationSeconds: 1800,
        indefiniteDuration: false,
        networkId: MX.networkId,
      },
      ...fakeDataBroadcast(START_APP),
    ]);
    await expect
      .poll(async () => (await dataElement(page, "span"))?.text, {
        timeout: 10_000,
      })
      .toBe("s1r1");

    const frame = page.getByTestId("live-hybridcast-app");
    await expect(frame).toHaveAttribute("data-state", "ready", {
      timeout: 10_000,
    });
    const out = page
      .frameLocator("[data-testid=live-hybridcast-app] iframe")
      .locator("#out");
    await expect(out).not.toHaveText("-", { timeout: 10_000 });
    expect(JSON.parse((await out.textContent()) ?? "{}")).toEqual({
      sid: MX.serviceId,
      device: MX.serviceId,
      receiverId: null,
      // 使い捨てのオリジン。denpa の画面にも cookie にも触れない
      origin: "null",
      parent: "blocked",
      cookie: "",
      fetch: "relayed",
      denpa: "refused",
      xhr: "relayed",
      thrown: 4,
      ua: true,
      vk: true,
      style: true,
      greg: "nhk:test",
      write: true,
      read: [15, "あ"],
      onair: true,
      event: 0x1234,
    });
    // アプリの通信は中継を通った
    expect(asked).toEqual(
      expect.arrayContaining([
        appUrl,
        dataUrl,
        "https://hybridcast.example.jp/api/settings",
      ]),
    );
    expect(asked).not.toContain(denpaUrl);
    // 映像はアプリの object の場所 (右上の 4 分の 1)
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            document.querySelector<HTMLElement>("[data-bml-window]")?.style
              .left ?? null,
        ),
      )
      .toBe("50%");
    // テレビと同じく、映像はアプリの上に出す (アプリは枠の周りを塗る。`--dp-z-stage-window`)
    expect(
      await page.evaluate(() => {
        const media = document.querySelector("[data-bml-window]");
        return media === null ? null : getComputedStyle(media).zIndex;
      }),
    ).toBe("6");
    // ブラウザではアプリの iframe を切り抜かない (切り抜くのは映像がページの外にある `/embed/data` だけ)
    expect(
      await page
        .locator("[data-testid=live-hybridcast-app] iframe")
        .evaluate((el: HTMLElement) => el.style.clipPath),
    ).toBe("");
    // object を隠したら映像も出さない (NHK の番組表は画面いっぱいの object を visibility: hidden で置く。出すと覆う)
    await page
      .frameLocator("[data-testid=live-hybridcast-app] iframe")
      .locator("#v")
      .evaluate((el: HTMLElement) => {
        el.style.visibility = "hidden";
      });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            document.querySelector<HTMLElement>("[data-bml-window]")?.style
              .opacity,
        ),
      )
      .toBe("0");
    // 受信機の記憶はアプリの配信元 (オリジン) ごとの置き場に
    expect(
      await page.evaluate(() =>
        localStorage.getItem("denpa_hybridcast_https://hybridcast.example.jp"),
      ),
    ).toBe('{"n":"1"}');
    // NVRAM はデータ放送と同じ置き場に
    expect(
      await page.evaluate(() =>
        localStorage.getItem("denpa_bml_own_group:00:14"),
      ),
    ).not.toBeNull();

    // アプリが別のページへ移る。iframe ごと移らせず、自分の元の名前で組み立てた住所を同じ手順で開き直す
    await page
      .frameLocator("[data-testid=live-hybridcast-app] iframe")
      .locator("#go")
      .click();
    await expect(frame).toHaveAttribute("data-url", nextUrl, {
      timeout: 10_000,
    });
    await expect(
      page
        .frameLocator("[data-testid=live-hybridcast-app] iframe")
        .locator("#next"),
    ).toHaveText("nhk:test", {
      timeout: 10_000,
    });

    // 戻るで閉じて、データ放送へ戻る
    await page
      .frameLocator("[data-testid=live-hybridcast-app] iframe")
      .locator("#next")
      .click();
    await page.keyboard.press("Backspace");
    await expect(frame).toHaveCount(0);
    await expect(overlay).toHaveAttribute("data-showing", "true");
  });

  /*
   * **放送のイベントメッセージを Hybridcast のアプリへ渡す** (`streamEvent.addGeneralEventMessageListener`)。
   * 偽の放送のストリーム記述子 (汎用イベントメッセージ記述子) を流し、アプリのリスナーが呼ばれるのを見る。
   * 絞り込み (別の message_group_id) に当たらないリスナーと、呼ぶ前に外されたリスナーは呼ばない。同じメッセージを繰り返し送っても 1 回だけ
   */
  test("放送のイベントメッセージを Hybridcast のアプリのリスナーへ渡す", async ({
    page,
  }) => {
    const appUrl = "https://hybridcast.example.jp/app.html";
    const app = `<!DOCTYPE html><html><head><title>hc</title></head><body>
<p id="ev">-</p><p id="other">-</p><p id="gone">-</p><p id="late">-</p><p id="name">-</p>
<script>
var got = [];
navigator.receiverDevice.streamEvent.addGeneralEventMessageListener('/40', 1, function (e) {
    got.push([e.es_ref, e.message_group_id, e.message_id, e.message_version, e.private_data, e.private_data_byte.length]);
    document.getElementById('ev').textContent = JSON.stringify(got);
});
navigator.receiverDevice.streamEvent.addGeneralEventMessageListener('/40', 2, function () {
    document.getElementById('other').textContent = 'called';
});
// 登録した直後に外したものは呼ばない
var gone = function () {
    document.getElementById('gone').textContent = 'called';
};
navigator.receiverDevice.streamEvent.addGeneralEventMessageListener('/40', 1, gone);
navigator.receiverDevice.streamEvent.removeGeneralEventMessageListener(gone);
// 先に呼ばれたリスナーが、あとのリスナーを外す。呼ぶ順番が来る前に外されたものも呼ばない
var late = function () {
    document.getElementById('late').textContent = 'called';
};
navigator.receiverDevice.streamEvent.addGeneralEventMessageListener('/40', 1, function () {
    navigator.receiverDevice.streamEvent.removeGeneralEventMessageListener(late);
});
navigator.receiverDevice.streamEvent.addGeneralEventMessageListener('/40', 1, late);
// /40・0x40 の形でない文字は ES の指定とみなさない (16 進に読める名前でも絞らない)
navigator.receiverDevice.streamEvent.addGeneralEventMessageListener(function () {
    document.getElementById('name').textContent = 'called';
}, 'ab');
</script></body></html>`;
    await page.route("**/api/bml/proxy**", (route) => {
      const target =
        new URL(route.request().url()).searchParams.get("url") ?? "";
      if (target === appUrl)
        return route.fulfill({
          status: 200,
          headers: { "x-bml-relayed": "1", "content-type": "text/html" },
          body: app,
        });
      return route.continue();
    });
    await captureSockets(page);
    await goto(page, "/live");
    await page
      .locator(`[data-testid=live-channel][data-service="${MX.id}"]`)
      .click();
    await expect(page.getByTestId("live-title")).toBeVisible();
    await expect(page.getByTestId("live-hybridcast")).toBeVisible({
      timeout: 15_000,
    });
    const overlay = page.getByTestId("live-data");
    await wakeControls(page, "live-frame");
    await page.getByTestId("live-data-button").click();
    await expect(overlay).toHaveAttribute("data-state", "ready", {
      timeout: 15_000,
    });
    await expect
      .poll(async () => Number(await overlay.getAttribute("data-handed")))
      .toBeGreaterThan(0);
    await feedData(page, fakeDataBroadcast(START_APP));
    await expect
      .poll(async () => (await dataElement(page, "span"))?.text, {
        timeout: 10_000,
      })
      .toBe("s1r1");
    await expect(page.getByTestId("live-hybridcast-app")).toHaveAttribute(
      "data-state",
      "ready",
      { timeout: 10_000 },
    );

    // 放送は同じストリーム記述子を繰り返し送る。「あ」は EUC-JP の A4 A2
    const event = {
      type: "esEventUpdated",
      componentId: 0x40,
      dataEventId: 1,
      events: [
        {
          type: "immediateEvent",
          timeMode: 0,
          eventMessageGroupId: 1,
          eventMessageType: 1,
          eventMessageId: 0x0302,
          privateDataByte: [0xa4, 0xa2],
        },
      ],
    };
    await feedData(page, [event, event]);
    const inApp = page.frameLocator("[data-testid=live-hybridcast-app] iframe");
    await expect(inApp.locator("#ev")).toHaveText(
      JSON.stringify([["/40", 1, 3, 2, "あ", 2]]),
      { timeout: 10_000 },
    );
    // リスナーは登録した順に 1 つずつ呼ぶ (`setTimeout`)。最後の #name が呼ばれたなら、前のものの番は済んでいる
    await expect(inApp.locator("#name")).toHaveText("called");
    expect(await inApp.locator("#other").textContent()).toBe("-");
    expect(await inApp.locator("#gone").textContent()).toBe("-");
    expect(await inApp.locator("#late").textContent()).toBe("-");
  });

  test("双方向を切ってあれば、Hybridcast は起動しない", async ({ page }) => {
    await setNetwork(page, false);
    try {
      await captureSockets(page);
      await goto(page, "/live");
      await page
        .locator(`[data-testid=live-channel][data-service="${MX.id}"]`)
        .click();
      await expect(page.getByTestId("live-title")).toBeVisible();
      // 行き先のボタンは出る (別のタブで開くだけ)
      await expect(page.getByTestId("live-hybridcast")).toBeVisible({
        timeout: 15_000,
      });
      const overlay = page.getByTestId("live-data");
      await wakeControls(page, "live-frame");
      await page.getByTestId("live-data-button").click();
      await expect(overlay).toHaveAttribute("data-state", "ready", {
        timeout: 15_000,
      });
      await expect
        .poll(async () => Number(await overlay.getAttribute("data-handed")))
        .toBeGreaterThan(0);
      await feedData(page, fakeDataBroadcast(START_APP));
      // 問い合わせには「無い」、起動は失敗
      await expect
        .poll(async () => (await dataElement(page, "span"))?.text, {
          timeout: 10_000,
        })
        .toBe("s0rNaN");
      await expect(page.getByTestId("live-hybridcast-app")).toHaveCount(0);
    } finally {
      await setNetwork(page, true);
    }
  });
});

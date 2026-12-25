import { rmSync, writeFileSync } from "node:fs";

import {
  expect,
  goto,
  pickCodec,
  recordOne,
  reserveSoon,
  syncEpg,
  test,
  wakeControls,
} from "./helpers";
import { streamRequests } from "./watch-stream";

/**
 * **観る画面で、サーバがその場で流すものを観る** (`api/recordings/<id>/playback`・`stream`。
 * 選び方は `ts/playback.ts`、受け方は `remux-player.ts`)。
 *
 * 偽 ffmpeg は映像を作らないので、映像が出るところまでは見ない。見るのは**何をリクエストするか** —
 * どの形式を・どの位置から・どの音声でリクエストし、飛んだらリクエストし直し、混んでいると言われたら勧め直すか
 *
 * 回線が細いときに画質の段を下げるところは `39-watch-adapt` (1 本で CI の組の時間を押し上げていたので分けた)
 */

test.describe("観る画面でその場で流す", () => {
  test.afterAll(({ stack }) => {
    rmSync(stack.failFile, { force: true });
  });

  /**
   * **録り終えてエンコードできていない録画も観る画面で観る** (追っかけは録っている最中だけ)。
   * サーバが元の TS をその場で変換して流す。字幕は元の TS から抜き、データ放送は出さない
   * (エンコード済みの時刻で書いてあるため)
   */
  test("エンコードできていない録画は観る画面で開き、元の TS を変換させて流す", async ({
    page,
    request,
    stack,
  }) => {
    test.setTimeout(180_000);
    await syncEpg(request);
    writeFileSync(stack.failFile, "1");
    const programId = await reserveSoon(page, request, "BS");
    const row = page.locator(
      `[data-testid="recording-row"][data-program-id="${programId}"]`,
    );
    await expect(async () => {
      await goto(page, "/");
      await expect(row.getByTestId("recording-state")).toHaveText(
        "エンコード失敗",
        { timeout: 1_000 },
      );
    }).toPass({ timeout: 120_000, intervals: [500] });
    rmSync(stack.failFile, { force: true });

    const id = await row.getAttribute("data-recording-id");
    const asked = streamRequests(page);
    await expect(row.getByTestId("play-hint")).toBeVisible();
    await row.click();
    await expect(page).toHaveURL(new RegExp(`/watch/${id}$`));

    /*
     * **録画しか無いときの自動は、ライブ・追っかけと同じ「その場でエンコード」の順** (`autoOrder`)。E2E は 127.0.0.1 で
     * 開くので家の中で、元の TS をそのまま流してこの端末でデコードし、互換モードと同じく canvas に描く
     */
    await expect.poll(() => asked.length).toBeGreaterThan(0);
    expect(asked[0]?.searchParams.get("codec")).toBe("mpeg2");
    expect(asked[0]?.searchParams.get("from")).toBe("0.000");
    const canvas = page.locator(
      '[data-testid="live-raw"][data-input="ts-mpeg2"]',
    );
    await expect(canvas).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(
        async () => Number((await canvas.getAttribute("data-shown")) ?? 0),
        {
          timeout: 30_000,
        },
      )
      .toBeGreaterThan(10);
    // ファイルそのままは渡さない (元の TS は `<video>` で読めない)
    await expect(page.getByTestId("watch-video")).not.toHaveAttribute(
      "src",
      /file/,
    );
    await wakeControls(page, "watch-stage");
    // 速さは等速だけ (canvas に描くときは互換モードと同じく切り替えを出さない)
    await expect(page.getByTestId("watch-speed")).toHaveCount(0);

    // 字幕は元の TS から (偽 ffmpeg は作り置きの字幕を返す)。データ放送は出さない
    await expect(page.getByTestId("watch-captions")).toHaveCount(1);
    await expect(page.getByTestId("watch-data")).toHaveCount(0);

    // ほかのコーデックを選ぶと、サーバに変換させて `<video>` で観る
    await pickCodec(page, "watch", "av1");
    await expect
      .poll(() => asked.at(-1)?.searchParams.get("codec"))
      .toBe("av1");
    await expect(page.getByTestId("live-raw")).toHaveCount(0);
    await wakeControls(page, "watch-stage");
    await expect(page.getByTestId("watch-speed")).toBeVisible();
  });

  /**
   * **コーデックを選べる** (この端末で観られる方式が 2 つ以上あるとき)。エンコード済みと違うものを選ぶと
   * サーバに変換させて流す。選んだものは端末ごとに覚え、続きの位置からリクエストする。
   * サーバが混んでいると言えば、変換させずに観られるものを勧める。観られない幕を出している間は、画面を暗くさせない処理を外す
   * (`wiring.svelte.ts`。ライブ・追っかけの失敗と同じ)。
   *
   * 何で観られるかはここで決めて渡す (H.264 のエンコード済みと、AV1 への変換と、元の TS)。Playwright の
   * Chromium は H.264 を持たないので、H.264 のファイルは読めることにする。H.264 はメニューに並ばない
   * (`#lib/live-choice.ts` の `WATCH_HIDDEN_CODECS`) ので、メニューは自動・AV1・MPEG-2 になる
   */
  test("エンコード済みと違うコーデックを選ぶと、続きの位置から変換させて流す", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const { id } = await recordOne(page, request);
    await page.addInitScript(() => {
      const real = HTMLMediaElement.prototype.canPlayType;
      HTMLMediaElement.prototype.canPlayType = function (type: string) {
        return type.includes("avc1") ? "probably" : real.call(this, type);
      };
      // 画面を暗くさせない処理が、いま掛かっている数 (取ったら 1 足し、外したら 1 引く)
      const wake = { held: 0 };
      (window as unknown as { __wake: typeof wake }).__wake = wake;
      Object.defineProperty(navigator, "wakeLock", {
        configurable: true,
        value: {
          request: () => {
            wake.held++;
            const sentinel = new EventTarget() as EventTarget & {
              release: () => Promise<void>;
            };
            sentinel.release = () => {
              wake.held--;
              return Promise.resolve();
            };
            return Promise.resolve(sentinel);
          },
        },
      });
    });
    const held = () =>
      page.evaluate(
        () => (window as unknown as { __wake: { held: number } }).__wake.held,
      );
    await page.route(`**/api/recordings/${id}/playback`, (route) =>
      route.fulfill({
        json: {
          duration: 1800,
          axis: "encoded",
          audios: [
            { id: "0", label: "主音声" },
            { id: "1", label: "副音声" },
          ],
          offers: [
            {
              codec: "h264",
              way: "file",
              source: "encoded",
              codecs: "avc1.640028,opus",
            },
            { codec: "h264", way: "stream", codecs: "avc1.640028,mp4a.40.2" },
            { codec: "av1", way: "stream", codecs: "av01.0.08M.08,opus" },
            { codec: "mpeg2", way: "raw" },
          ],
        },
      }),
    );
    /*
     * ファイルは返さずに待たせる。偽 ffmpeg が作るファイルは動画として読めないので、返すと `<video>` が読めずにストリームへ移る
     * (`fallBackFromFile`。移るところは下のテストが見る)
     */
    await page.route(`**/api/recordings/${id}/file?**`, () => undefined);
    let busy = false;
    await page.route(`**/api/recordings/${id}/stream?**`, (route) =>
      busy
        ? route.fulfill({
            status: 503,
            json: { message: "サーバが混んでいます" },
          })
        : route.fulfill({ status: 200, contentType: "video/mp4", body: "" }),
    );
    // 続きの位置 (10 分)
    expect(
      (
        await request.post(`/api/recordings/${id}/resume`, {
          data: { at: 600, length: 1800 },
        })
      ).ok(),
    ).toBe(true);

    await goto(page, `/watch/${id}`);
    expect(
      await page.evaluate(() =>
        MediaSource.isTypeSupported('video/mp4; codecs="av01.0.08M.08,opus"'),
      ),
      "Chromium の MSE が AV1 を受け取れること",
    ).toBe(true);
    // 自動ではエンコード済みのファイルそのまま
    const video = page.getByTestId("watch-video");
    await expect(video).toHaveAttribute(
      "src",
      `/api/recordings/${id}/file?source=encoded`,
    );

    const asked = streamRequests(page);
    await wakeControls(page, "watch-stage");
    await pickCodec(page, "watch", "av1");
    await expect.poll(() => asked.length).toBeGreaterThan(0);
    expect(asked[0]?.searchParams.get("codec")).toBe("av1");
    expect(asked[0]?.searchParams.get("audio")).toBe("0");
    await expect(page.getByTestId("watch-codec")).toContainText("AV1");

    // 選んだものは端末ごとに覚える。開き直すと、はじめから変換させて続きの位置からリクエストする
    const reopened = streamRequests(page);
    await goto(page, `/watch/${id}`);
    await expect.poll(() => reopened.length).toBeGreaterThan(0);
    expect(reopened[0]?.searchParams.get("codec")).toBe("av1");
    expect(reopened[0]?.searchParams.get("from")).toBe("600.000");

    /*
     * 飛んだ先からのリクエストし直しは `remux-player.test.ts` が見ている (偽のストリームは中身が空で、
     * 尺が分からないうちは `<video>` が位置を受け付けない)
     *
     * 混んでいると言われたら、変換させずに観られるもの (H.264 のファイル) を勧める
     */
    busy = true;
    await goto(page, `/watch/${id}`);
    const note = page.getByTestId("watch-status");
    await expect(note).toContainText("サーバが混んでいます");
    await expect.poll(held).toBe(0);
    await note
      .getByTestId("watch-busy-switch")
      .filter({ hasText: "H.264" })
      .click();
    // 同じ幕は、移った先の読み込み中にも出る。混んでいるという文言だけが消える
    await expect(page.getByText("サーバが混んでいます")).toHaveCount(0);
    await expect(video).toHaveAttribute(
      "src",
      `/api/recordings/${id}/file?source=encoded`,
    );
    await expect.poll(held).toBe(1);
  });

  /**
   * **`canPlayType` が読めると答えたファイルを `<video>` が読めなかったら、ストリームへ移る** (`fallBackFromFile`。#2884)。
   * iPhone の Safari は Matroska を WebM としてしか読まない。移る先が無ければ、何を再生しようとして何で止まったかを幕に添える
   */
  test("ファイルを読めなければストリームへ移り、移る先が無ければ止まった理由を出す", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const { id } = await recordOne(page, request);
    await page.addInitScript(() => {
      const real = HTMLMediaElement.prototype.canPlayType;
      HTMLMediaElement.prototype.canPlayType = function (type: string) {
        return type.includes("avc1") ? "probably" : real.call(this, type);
      };
    });
    const file = {
      codec: "h264",
      way: "file",
      source: "encoded",
      codecs: "avc1.640028,opus",
    };
    let offers: object[] = [file];
    await page.route(`**/api/recordings/${id}/playback`, (route) =>
      route.fulfill({
        json: {
          duration: 1800,
          axis: "encoded",
          audios: [{ id: "0", label: "主音声" }],
          offers,
        },
      }),
    );
    // 読めない中身 (`<video>` は MEDIA_ERR_SRC_NOT_SUPPORTED を返す)
    await page.route(`**/api/recordings/${id}/file?**`, (route) =>
      route.fulfill({
        status: 200,
        contentType: "video/x-matroska",
        body: "not a video",
      }),
    );
    await page.route(`**/api/recordings/${id}/stream?**`, (route) =>
      route.fulfill({ status: 200, contentType: "video/mp4", body: "" }),
    );

    // 移る先が無い。幕の文言の下に、何を再生しようとして何で止まったかを出す
    await goto(page, `/watch/${id}`);
    const detail = page.getByTestId("watch-status-detail");
    await expect(detail).toContainText(
      "H.264 のファイル (avc1.640028,opus): MEDIA_ERR_SRC_NOT_SUPPORTED",
    );

    // ストリームがあれば、そちらへ移る。詰め替え (エンコード済みと同じ H.264) を変換より先に
    offers = [
      file,
      { codec: "h264", way: "stream", codecs: "avc1.640028,mp4a.40.2" },
      { codec: "av1", way: "stream", codecs: "av01.0.08M.08,opus" },
    ];
    const asked = streamRequests(page);
    await goto(page, `/watch/${id}`);
    await expect.poll(() => asked.length).toBeGreaterThan(0);
    expect(asked[0]?.searchParams.get("codec")).toBe("h264");
  });

  /**
   * **AV1 を MSE で受け取れると答えても、`decodingInfo` がデコードできないと答えたら H.264 をリクエストする** (`#lib/mse-playable.ts`)。
   * iOS のシミュレータの Safari がこの組み合わせで、「読み込み中」のまま止まっていた
   */
  test("AV1 をデコードできない端末では、H.264 をリクエストする", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const { id } = await recordOne(page, request);
    // Safari と同じく、エンコード済みの Matroska を直には読めないことにする
    await page.addInitScript(() => {
      const ask = HTMLMediaElement.prototype.canPlayType;
      HTMLMediaElement.prototype.canPlayType = function (type) {
        return type.includes("matroska") ? "" : ask.call(this, type);
      };
    });
    await page.route(`**/api/recordings/${id}/playback`, (route) =>
      route.fulfill({
        json: {
          duration: 1800,
          axis: "encoded",
          audios: [{ id: "0", label: "主音声" }],
          offers: [
            {
              codec: "av1",
              way: "file",
              source: "encoded",
              codecs: "av01.0.08M.08,opus",
            },
            { codec: "h264", way: "stream", codecs: "avc1.640029,mp4a.40.2" },
            { codec: "av1", way: "stream", codecs: "av01.0.08M.08,Opus" },
          ],
        },
      }),
    );
    await page.route(`**/api/recordings/${id}/stream?**`, (route) =>
      route.fulfill({ status: 200, contentType: "video/mp4", body: "" }),
    );

    const asked = streamRequests(page);
    await goto(page, `/watch/${id}`);
    await expect.poll(() => asked.length).toBeGreaterThan(0);
    expect(asked[0]?.searchParams.get("codec")).toBe("av1");

    await page.addInitScript(() => {
      const media = navigator.mediaCapabilities;
      const ask = media.decodingInfo.bind(media);
      media.decodingInfo = async (config: MediaDecodingConfiguration) => {
        const info = await ask(config);
        return config.video?.contentType.includes("av01") === true
          ? { ...info, supported: false }
          : info;
      };
    });
    await page.goto("about:blank");
    asked.length = 0;
    await goto(page, `/watch/${id}`);
    await expect.poll(() => asked.length).toBeGreaterThan(0);
    expect(asked[0]?.searchParams.get("codec")).toBe("h264");
  });
});

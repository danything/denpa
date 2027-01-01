import { readFileSync, rmSync, writeFileSync } from "node:fs";

import type { Page } from "@playwright/test";

import { clipFrom, readClip } from "../fake/fmp4-clip";
import { MX } from "../fake/services";
import {
  airingProgram,
  expect,
  goto,
  recordOne,
  setRecording,
  syncEpg,
  test,
} from "./helpers";
import { playMuted } from "./watch-stream";

/**
 * **遅れを測れない端末 (Windows) は、`<video>` に動画を読み込んでから 5 秒映したところで、測らずに 1 回飛ぶ** (#3484。
 * `components/player/unslip.ts` の `settleJump`)。ライブ・追っかけ・観る画面で同じ決まり。
 *
 * CI の Linux では `slipHidden` が false なので、`navigator.userAgentData` の `platform` を `"Windows"` にして配線を確かめる
 * (`slipHidden` はプレイヤーを作るときに読む)。overlay の表示の遅れそのものは CI では起きないので、直るかは確かめられない。
 *
 * 飛んだことは、再生位置へ 0.02 秒 (`UNSLIP_STEP`) 先を書いた時刻で数える。測った遅れで飛ぶぶん (`check`) と混ざらないよう、
 * 映したコマの時刻 (`mediaTime`) は再生位置と同じ値に替えて渡す (遅れは 0 に見える)。
 * 途切れでも飛ぶので、最初のコマから 12 秒まで `waiting` (自分で飛んだ直後のものを除く) が無かった実行でだけ、「5 秒より前は飛ばず、5〜12 秒に 1 回」まで見る。
 * CI ではコマの間隔が 250 ms を超えて足さないぶん遅れるので、上限は 12 秒にする
 */

/** 飛んだ時刻・`waiting` の時刻・最初に映したコマの時刻・「読み込み中」を出した時刻 (どれも `performance.now()`) */
interface Log {
  jumps: number[];
  waits: number[];
  first: number | null;
  veils: number[];
}

/** 開く前に仕込む。`windows` なら Windows の端末として開く */
async function watchJumps(page: Page, windows: boolean): Promise<void> {
  await page.addInitScript((windows) => {
    if (windows)
      Object.defineProperty(Navigator.prototype, "userAgentData", {
        configurable: true,
        get: () => ({ platform: "Windows", brands: [], mobile: false }),
      });
    const log: Log = { jumps: [], waits: [], first: null, veils: [] };
    (globalThis as { unslipLog?: Log }).unslipLog = log;
    const time = Object.getOwnPropertyDescriptor(
      HTMLMediaElement.prototype,
      "currentTime",
    )!;
    Object.defineProperty(HTMLMediaElement.prototype, "currentTime", {
      configurable: true,
      get: time.get!,
      set(this: HTMLMediaElement, value: number) {
        const was = time.get!.call(this) as number;
        if (Math.abs(value - was - 0.02) < 0.001)
          log.jumps.push(performance.now());
        time.set!.call(this, value);
      },
    });
    document.addEventListener(
      "waiting",
      () => log.waits.push(performance.now()),
      true,
    );
    type Callback = (now: number, meta: { mediaTime: number }) => void;
    const proto = HTMLVideoElement.prototype as unknown as {
      requestVideoFrameCallback(callback: Callback): number;
    };
    const request = proto.requestVideoFrameCallback;
    proto.requestVideoFrameCallback = function (
      this: HTMLVideoElement,
      callback: Callback,
    ) {
      return request.call(this, (now, meta) => {
        log.first ??= performance.now();
        callback(now, { ...meta, mediaTime: this.currentTime });
      });
    };
    new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes)
          if (
            node instanceof Element &&
            (node.matches('[data-testid="watch-status"]') ||
              node.querySelector('[data-testid="watch-status"]') !== null)
          )
            log.veils.push(performance.now());
    }).observe(document, { childList: true, subtree: true });
  }, windows);
}

function readLog(page: Page): Promise<Log> {
  return page.evaluate(
    () => (globalThis as unknown as { unslipLog: Log }).unslipLog,
  );
}

/** 最初のコマを映してから `ms` たつまで待ち、記録を返す */
async function shownFor(page: Page, ms: number): Promise<Log> {
  await expect
    .poll(async () => (await readLog(page)).first, { timeout: 60_000 })
    .not.toBeNull();
  await expect
    .poll(
      () =>
        page.evaluate(
          (ms) =>
            performance.now() -
              (globalThis as unknown as { unslipLog: Log }).unslipLog.first! >=
            ms,
          ms,
        ),
      { timeout: ms + 10_000 },
    )
    .toBe(true);
  return readLog(page);
}

/**
 * 最初のコマから 12 秒たつまでと、5 秒より後に飛ぶまで待ち、記録を返す。CI ではコマの間隔が 250 ms を超えて足さないぶん、
 * 飛ぶのが 12 秒より後になることがある
 */
async function settleJumped(page: Page): Promise<Log> {
  await shownFor(page, 12_000);
  await expect
    .poll(
      async () => {
        const log = await readLog(page);
        return log.jumps.some((at) => at >= log.first! + 5_000);
      },
      { timeout: 20_000 },
    )
    .toBe(true);
  return readLog(page);
}

/** 開いて 5 秒より後に飛んだ。途切れが無かった実行では、5 秒より前は飛ばず、5〜12 秒に 1 回 */
function expectSettleJump(log: Log): void {
  const first = log.first!;
  expect(log.jumps.filter((at) => at >= first + 5_000).length).toBeGreaterThan(
    0,
  );
  /*
   * 自分で飛んだ直後 (1 秒) の `waiting` は飛んだことで上がるもので、途切れではない。最初のコマより前の `waiting` は、
   * 読み込みで必ず上がり、ライブは選局から 3 秒数えず (`quiet`)、観る画面は最初のコマまで印を付けないので見ない
   */
  const stalled = log.waits.some(
    (at) =>
      at >= first &&
      at < first + 12_000 &&
      !log.jumps.some((jump) => at >= jump && at < jump + 1_000),
  );
  if (stalled) return;
  expect(log.jumps.filter((at) => at >= first && at < first + 5_000)).toEqual(
    [],
  );
  expect(
    log.jumps.filter((at) => at >= first + 5_000 && at <= first + 12_000),
  ).toHaveLength(1);
}

/** 飛んでいない (最初のコマから) */
function expectNoJump(log: Log): void {
  expect(log.jumps.filter((at) => at >= log.first!)).toEqual([]);
}

test.describe("遅れを測れない端末は、開いて 5 秒後に 1 回飛ぶ", () => {
  test.beforeEach(async ({ request }) => {
    await syncEpg(request);
  });
  /** 偽 ffmpeg に MSE で再生できる fMP4 を流させる (20-live-player と同じ。観る画面は応答を差し替えるので使わない) */
  test.beforeEach(({ stack }) => {
    writeFileSync(stack.liveFmp4File, "");
  });
  test.afterEach(({ stack }) => {
    rmSync(stack.liveFmp4File, { force: true });
  });

  test("ライブは 5 秒後に飛び、「映像の遅れを補正」に数える", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await watchJumps(page, true);
    await goto(page, "/live");
    await page.getByTestId("live-channel").first().click();
    await expect(page.getByTestId("live-title")).toBeVisible();
    const log = await settleJumped(page);
    expectSettleJump(log);
    await expect(page.getByText(/映像の遅れを補正 \d+ 回/)).toBeAttached();
  });

  test("Windows でなければ、ライブを開いても飛ばない", async ({ page }) => {
    test.setTimeout(120_000);
    await watchJumps(page, false);
    await goto(page, "/live");
    await page.getByTestId("live-channel").first().click();
    await expect(page.getByTestId("live-title")).toBeVisible();
    expectNoJump(await shownFor(page, 9_000));
  });

  test("観る画面も 5 秒後に飛び、飛んだあとに「読み込み中」を出さない", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    // エンコードしない録画を、作り置きの fMP4 をその場の変換に見立てて観る (68-watch-cm-frames と同じ作り)
    await setRecording(request, { codecs: [] });
    try {
      const { id } = await recordOne(page, request);
      const clip = readClip(
        new Uint8Array(
          readFileSync(new URL("../fake/live-av1.mp4", import.meta.url)),
        ),
      );
      await page.route(`**/api/recordings/${id}/playback`, (route) =>
        route.fulfill({
          json: {
            duration: 60,
            axis: "encoded",
            audios: [{ id: "0", label: "" }],
            offers: [
              { codec: "av1", way: "stream", codecs: "av01.0.08M.08,opus" },
            ],
          },
        }),
      );
      await page.route(`**/api/recordings/${id}/stream?**`, (route) => {
        const from = Number(
          new URL(route.request().url()).searchParams.get("from") ?? 0,
        );
        return route.fulfill({
          status: 200,
          contentType: "video/mp4",
          headers: { "X-Denpa-Codec": "av1" },
          body: Buffer.from(clipFrom(clip, from, 30)),
        });
      });
      await watchJumps(page, true);
      await goto(page, `/watch/${id}`);
      await playMuted(page);
      // 止まったままなら 5 秒映すところまで行かない。飛ばないのと見分ける
      await expect
        .poll(() =>
          page
            .getByTestId("watch-video")
            .evaluate(
              (v) =>
                !(v as HTMLVideoElement).paused &&
                (v as HTMLVideoElement).currentTime > 0,
            ),
        )
        .toBe(true);
      const log = await settleJumped(page);
      expectSettleJump(log);
      // 自分で飛んだシークでは「読み込み中」を出さない (`unslip.own`)
      for (const at of log.jumps)
        expect(
          log.veils.filter((veil) => veil >= at && veil < at + 2_000),
        ).toEqual([]);
    } finally {
      await setRecording(request);
    }
  });
});

test.describe("追っかけも開いて 5 秒後に 1 回飛ぶ", () => {
  /** 録っている番組 (止めるのに使う) */
  let programId: number | null = null;
  test.beforeEach(async ({ request }) => {
    await syncEpg(request);
  });
  test.beforeEach(({ stack }) => {
    writeFileSync(stack.liveFmp4File, "");
  });
  test.afterEach(async ({ request, stack }) => {
    // 地上波の偽番組は 30 分あるので、止めないと次のテストまでチューナーを塞ぐ
    if (programId !== null) {
      await request.post("/guide?/cancel", {
        form: { programId: String(programId) },
      });
    }
    programId = null;
    rmSync(stack.failFile, { force: true });
    rmSync(stack.liveFmp4File, { force: true });
  });

  test("追っかけ (<video> で観るとき)", async ({ page, request, stack }) => {
    test.setTimeout(180_000);
    // エンコードは失敗させておく (エンコードできると元の TS が無くなる。62-chase-raw と同じ)
    writeFileSync(stack.failFile, "1");
    programId = await airingProgram(request, MX);
    expect(
      (
        await request.post("/live?/record", {
          form: { service: String(MX.id) },
        })
      ).ok(),
    ).toBe(true);
    let id = 0;
    await expect(async () => {
      type Item = { id: number; recording: boolean };
      const list = (await (
        await request.get("/api/recordings")
      ).json()) as Item[];
      id = list.find((rec) => rec.recording)?.id ?? 0;
      expect(id).toBeGreaterThan(0);
    }).toPass({ timeout: 120_000, intervals: [500] });
    // MPEG-2 (canvas) を選ばせない。追っかけの「自動」は WebGL2 が無ければエンコードしたものを `<video>` で観る
    await page.addInitScript(() => {
      const get = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (
        this: HTMLCanvasElement,
        type: string,
        ...rest: unknown[]
      ) {
        if (type === "webgl2") return null;
        return (get as (...args: unknown[]) => unknown).call(
          this,
          type,
          ...rest,
        );
      } as typeof get;
    });
    await watchJumps(page, true);
    await goto(page, `/chase/${id}`);
    await expect(page.getByTestId("chase-title")).toBeVisible();
    await expect(page.getByTestId("live-raw")).toHaveCount(0);
    expectSettleJump(await settleJumped(page));
  });
});

test.describe("MPEG-2 (canvas) では飛ばない", () => {
  test.use({ liveMpeg2: true });
  test.beforeEach(async ({ request }) => {
    await syncEpg(request);
  });

  test("ライブを MPEG-2 で観ているときは、Windows でも開いた直後に飛ばない", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await watchJumps(page, true);
    await goto(page, "/live");
    await page.getByTestId("live-channel").first().click();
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
    await page.waitForTimeout(8_000);
    expect((await readLog(page)).jumps).toEqual([]);
  });
});

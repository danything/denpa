import { rmSync, writeFileSync } from "node:fs";

import type { APIRequestContext, Page } from "@playwright/test";

import { MX } from "../fake/services";
import {
  commands,
  expectDrawn,
  trackCommands,
  useCompatStream,
} from "./compat";
import {
  captureSockets,
  expect,
  feedNotice,
  goto,
  openSettings,
  test,
  wakeControls,
} from "./helpers";

/**
 * **互換モードの追っかけ** — 録っている最中の録画も、ライブと同じ worker でデコードして canvas に描く (`38-live-compat`)
 */

useCompatStream();

test.describe("互換モードの追っかけ", () => {
  /** 録っている番組 (止めるのに使う) */
  let programId: number | null = null;
  test.afterEach(async ({ request, stack }) => {
    // 地上波の偽番組は 30 分あるので、止めないと次のテストまでチューナーを塞ぐ
    if (programId !== null) {
      await request.post("/guide?/cancel", {
        form: { programId: String(programId) },
      });
    }
    programId = null;
    rmSync(stack.failFile, { force: true });
  });

  /**
   * **録っている最中に観る。** 追っかけは録っている最中だけで、録り終えた録画は観る画面へ送られる
   * (25-chase と同じく、地上波のいまの番組 (偽番組は 30 分) を録る)。エンコードは失敗させておく
   * (止めたあとエンコードできると元の TS が無くなり、リクエストし直しが断られる)。
   * 互換モードは入れてあり、注意も見せたことにしておく (出し方はライブのテストが見る)。録画の ID を返す
   */
  async function recordNow(
    page: Page,
    request: APIRequestContext,
    failFile: string,
  ): Promise<number> {
    writeFileSync(failFile, "1");
    await page.addInitScript(() => {
      localStorage.setItem("canvas-video", "on");
      localStorage.setItem("canvas-drive-notice", "1");
    });
    const services = (await (await request.get("/api/services")).json()) as {
      id: number;
      now: { id: number } | null;
    }[];
    programId = services.find((s) => s.id === MX.id)?.now?.id ?? null;
    expect(programId, `${MX.name} にいま放送中の番組が要る`).not.toBeNull();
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
    return id;
  }

  /*
   * **段 3 でも足りなければ、互換モードの追っかけも音声だけにする** (`player/core.svelte.ts` の `wantedCommand`)。
   * 追っかけの指示もライブと同じ `codec: "audio"` で、再生していた位置から開き直す。データセーバーで段 3 から開き、
   * 塊を捨てたと知らせ続ける。canvas のプレイヤーは映像の無い fMP4 で音だけを鳴らし続ける
   */
  test("追っかけも、段 3 でも足りなければ音声だけにして、観ていた位置から鳴らし続ける", async ({
    page,
    request,
    stack,
  }) => {
    test.setTimeout(240_000);
    await captureSockets(page);
    await trackCommands(page);
    await page.addInitScript(() => {
      localStorage.setItem("player-data-saver", "1");
    });
    const id = await recordNow(page, request, stack.failFile);
    await goto(page, `/chase/${id}`);
    await expect(page.getByTestId("chase-title")).toBeVisible();
    await expectDrawn(page, "chase");

    await expect(async () => {
      await feedNotice(page, [
        { type: "pace", backlog: 0, dropped: 3, speed: null },
      ]);
      await expect(page.getByTestId("chase-warning")).toContainText(
        "回線が細いため、音声だけにしました",
        { timeout: 500 },
      );
    }).toPass({ timeout: 60_000, intervals: [100] });
    await expect
      .poll(async () => (await commands(page, "chase")).at(-1))
      .toMatchObject({ codec: "audio", rung: 3, raw: false });
    const chases = await commands(page, "chase");
    // 先頭からではなく、観ていた位置から開き直す
    expect(Number(chases.at(-1)?.["at"])).toBeGreaterThan(
      Number(chases[0]?.["at"]),
    );

    const canvas = page.locator('[data-testid="live-raw"][data-input="fmp4"]');
    const heard = async () =>
      Number((await canvas.getAttribute("data-audio")) ?? 0);
    await expect(canvas).toHaveCSS("visibility", "hidden", {
      timeout: 15_000,
    });
    const before = await heard();
    await expect.poll(heard, { timeout: 15_000 }).toBeGreaterThan(before + 50);
    await wakeControls(page, "chase");
    await openSettings(page, "chase");
    await expect(page.getByTestId("chase-codec")).toContainText(
      "自動 (音声だけ)",
    );
  });

  test("追っかけも canvas に描き、速さは出さず、止めた所から再開する", async ({
    page,
    request,
    stack,
  }) => {
    test.setTimeout(180_000);
    const id = await recordNow(page, request, stack.failFile);

    await goto(page, `/chase/${id}`);
    await expect(page.getByTestId("chase-title")).toBeVisible();
    // 互換モードの自動は AV1 から (GPU で AV1 をエンコードできるので)
    await expect(page.getByTestId("chase-codec")).toContainText("自動 (AV1)");
    await expectDrawn(page, "chase");

    // 速さは等速だけ (切り替えを出さない)
    await wakeControls(page, "chase");
    await expect(page.getByTestId("chase-speed")).toHaveCount(0);

    // 止めても映像は止めた所のまま。再開すると続きから描く (リクエストし直さない — プレイヤーはそのまま数え続ける)
    const canvas = page.locator('[data-testid="live-raw"][data-input="fmp4"]');
    const shown = async () =>
      Number((await canvas.getAttribute("data-shown")) ?? 0);
    const play = page.getByTestId("chase-play");
    await play.click();
    await expect(play).toHaveAttribute("aria-label", "再生");
    const paused = await shown();
    await page.waitForTimeout(1_500);
    expect(await shown()).toBeLessThanOrEqual(paused + 2);
    await wakeControls(page, "chase");
    await play.click();
    await expect(play).toHaveAttribute("aria-label", "一時停止");
    await expect.poll(shown, { timeout: 15_000 }).toBeGreaterThan(paused + 10);

    /*
     * **リクエストし直したあとも再生位置が飛ばない。** シークバーを動かすと (溢れの読み直しと同じく) いまの位置から
     * リクエストし直す。新しいストリームの時刻は 0 から数え直しになるので、再生位置はサーバが返す先頭 (`timeline`) +
     * 新しいストリームの中の秒になる。前のストリームの秒を足したまま先へ飛んでいないことを見る
     */
    // 再生位置は情報の欄の「m:ss / m:ss」の左 (シークバーの値は録れている長さで頭打ちになるので使わない)
    const status = page
      .getByTestId("chase-controls")
      .getByText(/^\d+:\d\d \/ \d+:\d\d$/);
    const where = async () => {
      const text = (await status.textContent()) ?? "";
      const [m = 0, s = 0] = text.split(" / ")[0]!.split(":").map(Number);
      return m * 60 + s;
    };
    await expect.poll(where, { timeout: 30_000 }).toBeGreaterThanOrEqual(8);
    const before = await where();
    // シークバーを動かすのと同じ (`seekBy`)。先頭へ戻す。押したボタンにフォーカスがあると矢印は効かない (`keys.ts`) ので外す
    await page.evaluate(() =>
      (document.activeElement as HTMLElement | null)?.blur(),
    );
    await page.keyboard.press("ArrowLeft");
    /*
     * **戻った先 (10 秒前) の近くに来たのを見てから数える。** 新しいストリームが届くまでは、手元に残った前の
     * ストリームを描き続け、再生位置もそれで進む (RawEngine を開き直すのは届いてから)。混んでいて届くのが
     * 遅れると、そのぶんのコマを新しいストリームのものと取り違え、前のストリームの位置を「後」として読んでいた
     */
    await expect
      .poll(where, { timeout: 15_000 })
      .toBeLessThan(Math.max(0, before - 10) + 3);
    // リクエストした所へ戻り、そこから進む。3 秒後も、前の再生位置より手前にある (前のストリームの秒を足していない)
    await expect
      .poll(shown, { timeout: 15_000 })
      .toBeGreaterThan((await shown()) + 30);
    await page.waitForTimeout(3_000);
    const after = await where();
    expect(after).toBeLessThan(before);
    await expect.poll(where, { timeout: 15_000 }).toBeGreaterThan(after);
  });

  /*
   * **サーバに繋がらない間も、再生位置は再生したぶんしか進まない** (`player/clock-chase.svelte.ts` の `waitingAt`)。
   * canvas は手元に残ったぶんを描き続ける。前のストリームの位置を足し直すと、リクエストし直すたびに先へ進み、
   * 繋がったときにそこから再生する
   */
  test("追っかけの接続が切れても、リクエストし直すたびに位置が先へ飛ばない", async ({
    page,
    request,
    stack,
  }) => {
    test.setTimeout(180_000);
    const id = await recordNow(page, request, stack.failFile);
    await captureSockets(page);
    await goto(page, `/chase/${id}`);
    await expectDrawn(page, "chase");
    const status = page
      .getByTestId("chase-controls")
      .getByText(/^\d+:\d\d \/ \d+:\d\d$/);
    const where = async () => {
      const text = (await status.textContent()) ?? "";
      const [m = 0, s = 0] = text.split(" / ")[0]!.split(":").map(Number);
      return m * 60 + s;
    };
    await expect.poll(where, { timeout: 30_000 }).toBeGreaterThanOrEqual(8);

    // サーバの入れ替えと同じく、接続が切れて、しばらくチケットも取れない
    let refused = 0;
    await page.route("**/api/live/ticket", (route) => {
      refused++;
      return route.abort();
    });
    const before = await where();
    const cutAt = Date.now();
    await page.evaluate(() =>
      (window as unknown as { __sockets: WebSocket[] }).__sockets
        .at(-1)
        ?.close(),
    );
    // 1 秒後と、その 2 秒後にリクエストし直す
    await expect.poll(() => refused, { timeout: 20_000 }).toBeGreaterThan(1);
    await page.waitForTimeout(500);
    const passed = (Date.now() - cutAt) / 1000;
    expect(await where()).toBeLessThanOrEqual(before + passed + 2);

    // 繋がったら、続きから進む
    await page.unroute("**/api/live/ticket");
    const resumed = await where();
    await expect.poll(where, { timeout: 30_000 }).toBeGreaterThan(resumed);
  });
});

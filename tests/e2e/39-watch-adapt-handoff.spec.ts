import { readFileSync } from "node:fs";

import { clipFrom, readClip } from "../fake/fmp4-clip";
import { expect, goto, recordOne, setRecording, test } from "./helpers";
import { playMuted, streamRequests } from "./watch-stream";

/**
 * **観る画面で段を下げるとき、いまの映像を映したまま入れ替える** (`handoff.ts`)。
 * いつ段を下げるかは `39-watch-adapt`
 */

test.describe("観る画面でその場で流す", () => {
  /**
   * **段を替えるときは、いまの映像を映したまま裏の `<video>` で用意して入れ替える** (`handoff.ts`)。
   * ファイルの直再生から段を下げた変換へ移っても、黒く塗った覆いを出さず、観ていない先頭の CM を飛ばず
   * (「CM を飛ばしました」を出さない)、観ていた位置から続ける。同じ `<video>` を作り直していた頃は、
   * 位置が 0 に戻った一瞬に先頭の CM を飛び、映像も黒くなっていた。
   *
   * ファイルは先頭の 12 秒ぶんだけにし (届いたぶんを観終えそうになる)、映像は作り置きの fMP4 (`fmp4-clip.ts`) を使う
   */
  test("段を下げても黒くならず、先頭の CM を飛ばず、観ていた位置から続ける", async ({
    page,
    request,
  }) => {
    test.setTimeout(240_000);
    // エンコードしない録画にする (CM 検出が走らず、観はじめの CM 飛ばしがオンのまま。40-watch-compat-long と同じ)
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
            duration: 1800,
            axis: "encoded",
            audios: [{ id: "0", label: "" }],
            offers: [
              {
                codec: "av1",
                way: "file",
                source: "encoded",
                codecs: "av01.0.08M.08,opus",
              },
              { codec: "av1", way: "stream", codecs: "av01.0.08M.08,opus" },
            ],
          },
        }),
      );
      /*
       * 回線が細い。ファイルは先頭の 12 秒ぶんしか届かず、ブラウザは続きを読み続ける。先のバッファが減り続けて
       * 2 秒を切ると、段を下げる。
       * 続きを届かないままにすると、作り置きの fMP4 は索引を作るのに全部の moof を読むので、読み始めない。
       * そこで 12 秒のファイルをまるごと返し、ブラウザは読み続けている (`networkState` が `NETWORK_LOADING` で、
       * `suspend` が来ない) ことにする。読み終えたままだと、回線は足りていると見て下げない (`adapt.ts` の `idle`)。
       *
       * **末尾まで観終えたら、変換をリクエストするまでは、続きを待って詰まっていることにする。** 本物の細い回線では `ended` にならず
       * 詰まるので、そこで段を下げる。`ended` にすると画面は段を決めるのをやめる。段を下げられるのが残り 2 秒を切ってから
       * 末尾までの 2 秒だけになり、1 秒ごとの刻みがその間に回らないと、いつまでもリクエストしない
       */
      await page.addInitScript(() => {
        const proto = HTMLMediaElement.prototype;
        const native = <T>(name: keyof HTMLMediaElement) => {
          const { get } = Object.getOwnPropertyDescriptor(proto, name)!;
          return (media: HTMLMediaElement): T => get!.call(media) as T;
        };
        const ended = native<boolean>("ended");
        const paused = native<boolean>("paused");
        const readyState = native<number>("readyState");
        // 変換をリクエストしたか
        let asked = false;
        const send = window.fetch;
        window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : String(input);
          if (/\/stream\?/.test(url)) asked = true;
          return send(input, init);
        }) as typeof window.fetch;
        const starved = (media: HTMLMediaElement): boolean =>
          !asked && ended(media) && media.currentSrc.includes("/file?");
        Object.defineProperties(proto, {
          networkState: { get: () => HTMLMediaElement.NETWORK_LOADING },
          ended: {
            get(this: HTMLMediaElement) {
              return ended(this) && !starved(this);
            },
          },
          paused: {
            get(this: HTMLMediaElement) {
              return paused(this) && !starved(this);
            },
          },
          readyState: {
            get(this: HTMLMediaElement) {
              return starved(this)
                ? HTMLMediaElement.HAVE_CURRENT_DATA
                : readyState(this);
            },
          },
        });
        for (const type of ["suspend", "pause", "ended"])
          window.addEventListener(
            type,
            (event) => {
              if (
                type === "suspend" ||
                (event.target instanceof HTMLMediaElement &&
                  starved(event.target))
              )
                event.stopImmediatePropagation();
            },
            true,
          );
      });
      const file = Buffer.from(clipFrom(clip, 0, 12));
      await page.route(`**/api/recordings/${id}/file?**`, (route) =>
        route.fulfill({ status: 200, contentType: "video/mp4", body: file }),
      );
      // リクエストされた位置から 60 秒ぶん (時刻はページの物差しのまま)
      await page.route(`**/api/recordings/${id}/stream?**`, (route) => {
        const from = Number(
          new URL(route.request().url()).searchParams.get("from") ?? 0,
        );
        return route.fulfill({
          status: 200,
          contentType: "video/mp4",
          headers: { "X-Denpa-Codec": "av1", "X-Denpa-Rung": "1" },
          body: Buffer.from(clipFrom(clip, from, 60)),
        });
      });
      // 先頭の 1 秒が CM
      await page.route(`**/api/recordings/${id}/chapters`, (route) =>
        route.fulfill({
          json: {
            chapters: [
              { start: 0, end: 1, title: "CM" },
              { start: 1, end: 1800, title: "本編" },
            ],
          },
        }),
      );
      const asked = streamRequests(page);

      await goto(page, `/watch/${id}`);
      const video = page.getByTestId("watch-video");
      await expect(video).toHaveAttribute(
        "src",
        `/api/recordings/${id}/file?source=encoded`,
      );
      await playMuted(page);
      const where = (): Promise<number> =>
        video.evaluate((v) => (v as HTMLVideoElement).currentTime);
      // 先頭の CM を飛んで本編を観る (ここで出る「CM を飛ばしました」は本当に飛んだもの)
      await expect.poll(where, { timeout: 30_000 }).toBeGreaterThan(2);
      await expect(page.getByTestId("watch-skipped")).toHaveCount(0, {
        timeout: 10_000,
      });
      expect(asked).toHaveLength(0);

      // ここから、黒く塗った覆いと「CM を飛ばしました」が 1 コマでも出たかを控える
      await page.evaluate(() => {
        const seen = { skipped: 0, blank: 0 };
        (globalThis as { seen?: typeof seen }).seen = seen;
        const look = (): void => {
          if (document.querySelector('[data-testid="watch-skipped"]'))
            seen.skipped++;
          const cover = document.querySelector<HTMLCanvasElement>(
            '[data-testid="watch-cover"]',
          );
          if (
            cover !== null &&
            !cover.hidden &&
            cover.dataset["blank"] === "true"
          )
            seen.blank++;
          requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      });

      // 段を下げた変換へ移る。観ている位置の先から用意する
      await expect.poll(() => asked.length, { timeout: 60_000 }).toBe(1);
      const first = asked[0]!;
      expect(first.searchParams.get("rung")).not.toBeNull();
      const from = Number(first.searchParams.get("from"));
      expect(from).toBeGreaterThan(2);
      await expect(page.getByTestId("watch-adapt")).toContainText(
        "に下げました",
        { timeout: 30_000 },
      );
      await expect(video).not.toHaveAttribute("src", /file/);
      // 入れ替えた側は観ていた位置から続ける (先頭へ戻らない)
      await expect.poll(where).toBeGreaterThan(from);
      const seen = await page.evaluate(
        () => (globalThis as { seen?: unknown }).seen,
      );
      expect(seen).toEqual({ skipped: 0, blank: 0 });
    } finally {
      await setRecording(request);
    }
  });
});

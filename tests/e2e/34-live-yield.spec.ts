import type { APIRequestContext, Page } from "@playwright/test";

import { MX, SERVICES } from "../fake/services";
import type { Stack } from "../stack";
import {
  expect,
  fakeFrame,
  goto,
  syncEpg,
  takeClip,
  test,
  wakeControls,
} from "./helpers";

/**
 * **ライブが録画にチューナーを取り上げられたとき** (docs/stream.md#録画に譲る)。
 *
 * ライブは録画にだけ譲る。取り上げられたら画面は同じ局をリクエストし直し、入れなかったときだけその録画の
 * 追っかけに切り替える。どの録画に取り上げられたかはサーバが読む (覚えておいたチューナーにいる `rec <録画ID>`。
 * `server/live-yield.ts`)。
 *
 * 場面は偽エージェントで作る — 地上波のチューナーを 1 台だけにして、ライブを観ている間に別の
 * チャンネルを録る。偽エージェントは空きが無ければ弱い利用者からチューナーを取り上げる (`tests/fake/agent.ts` の `pick`)。
 * 映像は出ない (偽 ffmpeg) ので、見るのは通知と、エージェントの利用者の顔ぶれ
 */

/** 偽エージェントの既定のチューナー (tests/fake/agent.ts の `TUNERS`)。偶数が衛星、奇数が地上波 */
const tunerDefs = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    name: `adapter${index}`,
    types: index % 2 === 0 ? ["BS", "CS"] : ["GR"],
    device: `/dev/dvb/adapter${index}/frontend0`,
    lnb: null,
    disabled: false,
  }));

/** 偽エージェントのチューナーを入れ替える。3 台 = 地上波は 1 台だけ、4 台 = 既定 */
async function setTuners(stack: Stack, count: number): Promise<void> {
  const res = await fetch(`${stack.agentUrl}/denpa/tuners`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tuners: tunerDefs(count) }),
  });
  expect(res.ok).toBe(true);
}

/** 地上波のチューナーにいる利用者の印 (`live GR/T16`・`rec 3` …) */
async function grUsers(stack: Stack): Promise<string[]> {
  const res = await fetch(`${stack.agentUrl}/denpa/tuners`);
  const body = (await res.json()) as {
    tuners: { types: string[]; users: { use: string }[] }[];
  };
  return body.tuners
    .filter((t) => t.types.includes("GR"))
    .flatMap((t) => t.users.map((u) => u.use));
}

interface Listed {
  id: number;
  channel: string;
  /** いま放送中の番組 (`/api/services` の `now.id`)。録画を止めるのに使う */
  programId: number;
}

/** 録る番組に残っていてほしい時間 (ms)。通ったときのテストは 15 秒ほどで、その間ずっと録画がチューナーを塞いでいる必要がある */
const REMAINING = 60_000;

/**
 * 地上波の局を 2 つ、物理チャンネルの違うもの (MX と、ほかの中継の局)。
 *
 * **どちらの番組も終わりまで `REMAINING` 以上あるときに選ぶ。** 偽の番組表は 30 分ごとに番組が替わる。終わる間際の番組を
 * 録ると、録画がチューナーを取り上げる前に番組が終わり、取り上げられた通知が出ないまま落ちた。間際なら次の番組に替わるまで待つ
 */
async function twoChannels(
  request: APIRequestContext,
): Promise<[Listed, Listed]> {
  const other = SERVICES.find(
    (s) => s.type === "GR" && s.serviceType === 1 && s.channel !== MX.channel,
  )!;
  let picked: [Listed, Listed] | null = null;
  await expect
    .poll(
      async () => {
        const services = (await (
          await request.get("/api/services")
        ).json()) as {
          id: number;
          now: { id: number; endAt: number } | null;
        }[];
        const nows = [MX, other].map(
          (fake) => services.find((s) => s.id === fake.id)?.now ?? null,
        );
        if (nows.some((now) => now === null)) return "いま放送中の番組が無い";
        if (nows.some((now) => now!.endAt - Date.now() < REMAINING))
          return "番組が終わる間際";
        picked = [
          { id: MX.id, channel: MX.channel, programId: nows[0]!.id },
          { id: other.id, channel: other.channel, programId: nows[1]!.id },
        ];
        return "選べる";
      },
      { timeout: REMAINING + 30_000, intervals: [1_000] },
    )
    .toBe("選べる");
  return picked!;
}

/**
 * ライブを開いて局を選ぶ。選んだ局がチューナーを使い、画面が「選局できませんでした」を出していないことまで見る。
 * 開いたときの先回り (`live.warm`) は一覧の先頭の局なので、選ぶ局とはチャンネルが違うことがある
 */
async function watchLive(
  page: Page,
  stack: Stack,
  service: Listed,
): Promise<void> {
  await goto(page, "/live");
  await page
    .locator(`[data-testid="live-channel"][data-service="${service.id}"]`)
    .click();
  await expect
    .poll(() => grUsers(stack))
    .toContain(`live GR/${service.channel}`);
  await expect(page.getByTestId("live-retry")).toHaveCount(0);
}

/** いま放送中の番組を録る (ライブの録画ボタンと同じ API) */
async function recordNow(
  request: APIRequestContext,
  service: Listed,
): Promise<void> {
  const res = await request.post("/live?/record", {
    form: { service: String(service.id) },
  });
  expect(res.ok()).toBe(true);
}

/** 録っている番組を止める。地上波の偽番組は 30 分あるので、止めないと次のテストまでチューナーを塞ぐ */
async function stopRecording(
  request: APIRequestContext,
  service: Listed,
): Promise<void> {
  await request.post("/guide?/cancel", {
    form: { programId: String(service.programId) },
  });
}

/*
 * **H.264 と MPEG-2 の両方で観る。** 家の中の自動は MPEG-2 で、開いたときにサーバが先回りする形式 (`live.warm`) も
 * MPEG-2 になる。MPEG-2 をデコードできない端末 (`stack.ts` の `liveWithoutMpeg2`) は H.264 をリクエストするので、
 * 先回りしたものとそろわない。そろわない先回りがチューナーを使ったままだと、地上波が 1 台では別の局を選べなかった
 * (`live.ts` の `dropWarm`)
 */
for (const mpeg2 of [false, true])
  test.describe(`ライブが録画にチューナーを取り上げられたとき (${mpeg2 ? "MPEG-2" : "H.264"})`, () => {
    test.use({ liveMpeg2: mpeg2 });
    // 番組が替わるのを待つ (`twoChannels`) ぶん、既定の 2 分に足す
    test.describe.configure({ timeout: 120_000 + REMAINING + 30_000 });

    test.beforeEach(async ({ request, stack }) => {
      await syncEpg(request);
      await setTuners(stack, 3);
    });
    test.afterEach(async ({ stack }) => {
      await setTuners(stack, 4);
    });

    /*
     * **同じチャンネルの録画は選局を共有するので、取り上げられない。** チューナーは増えないので、地上波が 1 台でも
     * ライブはそのまま。切り替えの通知も出ない
     */
    test("同じチャンネルの録画なら、ライブはそのまま", async ({
      page,
      request,
      stack,
    }) => {
      const [watched] = await twoChannels(request);
      await watchLive(page, stack, watched);

      await recordNow(request, watched);
      try {
        // 録画が同じチューナーを共有する。ライブの利用者も残っている
        await expect
          .poll(
            async () =>
              (await grUsers(stack)).some((use) => use.startsWith("rec ")),
            {
              timeout: 30_000,
            },
          )
          .toBe(true);
        await page.waitForTimeout(3_000);
        expect(await grUsers(stack)).toContain(`live GR/${watched.channel}`);
        await expect(page.getByTestId("live-yielded")).toHaveCount(0);
      } finally {
        await stopRecording(request, watched);
      }
    });

    test("別のチャンネルの録画に取り上げられ、入れなければ録画の追っかけに切り替える", async ({
      page,
      request,
      stack,
      baseURL,
    }) => {
      const [watched, recorded] = await twoChannels(request);
      await watchLive(page, stack, watched);

      /*
       * **テレビのアプリは通知 (`yielded`) で知る。** HTTP で観ているものにはストリームの中で伝えられない
       * ので、画面と同じものを通知にも流す (docs/api.md)
       */
      const events = new AbortController();
      const heard: string[] = [];
      const listening = fetch(`${baseURL}/api/events`, {
        signal: events.signal,
      })
        .then(async (res) => {
          const reader = res.body!.getReader();
          const decoder = new TextDecoder();
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            heard.push(decoder.decode(value));
          }
        })
        .catch(() => undefined);

      await recordNow(request, recorded);
      try {
        const note = page.getByTestId("live-yielded");
        await expect(note).toContainText(
          "録画が始まったため、局を切り替えました",
          {
            timeout: 30_000,
          },
        );
        await expect(note).toContainText("(録画中) を再生しています");
        // チューナーは録画のもの。ライブはリクエストし直したが入れなかった
        const users = await grUsers(stack);
        expect(users.some((use) => use.startsWith("rec "))).toBe(true);
        expect(users).not.toContain(`live GR/${watched.channel}`);

        // 通知には、外れた局と、譲った録画が乗る。画面に出した番組名と同じもの
        await expect
          .poll(() => heard.join("").includes("event: yielded"))
          .toBe(true);
        const block = heard
          .join("")
          .split("\n\n")
          .find((b) => b.startsWith("event: yielded"))!;
        const yielded = JSON.parse(block.split("\ndata: ")[1]!) as {
          serviceId: number;
          recording: { id: number; title: string; endAt: number };
        };
        expect(yielded.serviceId).toBe(watched.id);
        expect(yielded.recording.endAt).toBeGreaterThan(Date.now());
        await expect(note).toContainText(yielded.recording.title);
        // 観ているのは録画のほう (操作バーの情報の欄も)
        await expect(page.getByTestId("live-title")).toHaveText(
          yielded.recording.title,
        );

        // 切り抜きは、映している録画のものとしてサーバに保存する (MPEG-2 は canvas に描き、偽の放送ではコマが来ないので H.264 だけ)
        if (!mpeg2) {
          await fakeFrame(page, "live-video");
          await wakeControls(page, "live-frame");
          expect(await takeClip(page, "live-shot")).toMatchObject({
            place: "chase",
            recordingId: yielded.recording.id,
          });
        }

        /*
         * **「ライブに戻る」はリクエストし直しを試す。** 録画がまだチューナーを塞いでいるので入れず、追っかけに戻って
         * いつまで待てばいいかを言う
         */
        await page.getByTestId("live-back").click();
        await expect(page.getByTestId("live-refused")).toContainText(
          "録画が終わるまでライブは観られません (",
          {
            timeout: 30_000,
          },
        );
        await expect(note).toBeVisible();
      } finally {
        events.abort();
        await listening;
        await stopRecording(request, recorded);
      }
    });
  });

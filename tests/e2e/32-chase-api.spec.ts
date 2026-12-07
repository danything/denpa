import { expect, reserveSoon, syncEpg, test } from "./helpers";

/**
 * 追っかけ再生を HTTP で流す API (`GET /api/recordings/<id>/chase`)。テレビのアプリ向け。
 *
 * 録っている最中の録画が一覧 (`GET /api/recordings`) に `recording: true` で出て、
 * その `chase` を開くと、元の TS なら伸びているファイルを追い読みして流し続ける。
 * 再エンコード (`h264`) は画面の追っかけと同じ fMP4 を HTTP で流す
 */
test.describe("追っかけ再生の API", () => {
  test("録画中の録画が一覧に出て、元の TS を追い読みで流し続ける", async ({
    page,
    request,
    baseURL,
  }) => {
    test.setTimeout(180_000);
    await syncEpg(request);
    await reserveSoon(page, request, "BS");

    // 録り始めると、録画中のものとして一覧に出る
    type Item = {
      id: number;
      recording: boolean;
      chase: string | null;
      cmReliable: boolean;
    };
    let item: Item | undefined;
    await expect(async () => {
      const list = (await (
        await request.get("/api/recordings")
      ).json()) as Item[];
      item = list.find((rec) => rec.recording);
      expect(item).toBeDefined();
    }).toPass({ timeout: 120_000, intervals: [500] });
    const rec = item!;
    expect(rec.chase).toBe(`api/recordings/${rec.id}/chase`);
    // CM の判定はまだ走っていない (null) ので、観はじめに飛ばしてよい
    expect(rec.cmReliable).toBe(true);
    // 録画の状態: 録っている間は録れた長さが決まっていない (null)。録り終えるのと競うので、録画中と言ったときだけ見る
    const state = (await (
      await request.get(`/api/recordings/${rec.id}`)
    ).json()) as {
      state: string;
      durationMs: number | null;
    };
    if (state.state === "recording") expect(state.durationMs).toBeNull();

    // 元の TS: 先頭は同期バイト 0x47。録っている間は伸びたぶんも届き続ける。
    // **一覧に出るのは録り始めた時点で、ファイルにはまだ何も書かれていないことがある** —
    // そのあいだ chase は 404 (docs/api.md「録画が無い・まだ何も録れていなければ 404」)。アプリと同じく、
    // 届きはじめるまでリクエストし直す
    const controller = new AbortController();
    let opened: Response | undefined;
    await expect(async () => {
      const res = await fetch(`${baseURL}/${rec.chase}?codec=raw`, {
        signal: controller.signal,
      });
      if (res.status !== 200) await res.body?.cancel();
      expect(res.status).toBe(200);
      opened = res;
    }).toPass({ timeout: 30_000, intervals: [200] });
    const raw = opened!;
    expect(raw.headers.get("content-type")).toBe("video/mp2t");
    const reader = raw.body!.getReader();
    const first = await reader.read();
    expect(first.value?.[0]).toBe(0x47);
    let bytes = first.value?.length ?? 0;
    const until = Date.now() + 3_000;
    while (Date.now() < until) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
    }
    expect(bytes).toBeGreaterThan(first.value?.length ?? 0);
    controller.abort();

    // 再エンコード: 画面の追っかけと同じコンテナ (fMP4)
    const encoded = new AbortController();
    const h264 = await fetch(`${baseURL}/${rec.chase}`, {
      signal: encoded.signal,
    });
    expect(h264.status).toBe(200);
    expect(h264.headers.get("content-type")).toBe("video/mp4");
    encoded.abort();

    // 音声だけ (ライブの `?audio=only` と同じ。回線に合わせて下げる最後の手)。段を付けても枠を使わず、段はそのまま返す
    const sound = new AbortController();
    const audio = await fetch(`${baseURL}/${rec.chase}?audio=only&rung=3`, {
      signal: sound.signal,
    });
    expect(audio.status).toBe(200);
    expect(audio.headers.get("content-type")).toBe("audio/mp4");
    expect(audio.headers.get("x-denpa-codec")).toBe("audio");
    expect(audio.headers.get("x-denpa-rung")).toBe("3");
    sound.abort();

    // 無い録画は 404
    expect((await request.get("/api/recordings/999999/chase")).status()).toBe(
      404,
    );
  });
});

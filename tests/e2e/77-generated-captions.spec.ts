import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, truncateSync, writeFileSync } from "node:fs";

import { expect, goto, test } from "./helpers";
import { sharedRecording } from "./watch";

/**
 * 音声から作った字幕 (`server/generated-captions.ts`)。1 枚ずつの分け方と時刻、書く条件は単体テストで見るので、
 * ここでは設定をオンにしてから観る画面と検索に出るまでと、オフにすると出なくなることを見る
 */
const watchable = sharedRecording();

/** 字幕のインデックスのバージョン。違う行は読み直されるので、サーバと同じ値を入れる */
const INDEX_VERSION =
  /CAPTION_INDEX_VERSION = (\d+)/.exec(
    readFileSync("src/lib/server/caption-index.ts", "utf8"),
  )?.[1] ?? "";

/** モデルの大きさ (`server/asr.ts` の `MODEL`)。中身は偽の denpa-asr が読まない */
const MODEL_SIZE = 360_813_344;

/**
 * 録画を「字幕なし」にし、録り終えたのを 10 分前にする。Playwright は CI では node で動くので、`bun:sqlite` は bun を 1 回起こして使う
 */
function withoutCaptions(db: string, id: string): void {
  const done = spawnSync(
    "bun",
    [
      "-e",
      `import { Database } from 'bun:sqlite';
       const db = new Database(process.env.SEED_DB);
       db.exec('PRAGMA busy_timeout = 5000');
       const id = Number(process.env.SEED_ID);
       const at = Date.now() - 600_000;
       db.query('UPDATE recordings SET finished_at = ?, ts_head = start_at, encode_skip = 0, cm_kept = NULL WHERE id = ?').run(at, id);
       db.query("INSERT OR REPLACE INTO caption_index (recording_id, version, state, library_path, ts_path, encode_skip, updated_at) SELECT id, ?, 'missing', library_path, ts_path, encode_skip, ? FROM recordings WHERE id = ?")
         .run(Number(process.env.SEED_VERSION), at, id);`,
    ],
    {
      env: {
        ...process.env,
        SEED_DB: db,
        SEED_ID: id,
        SEED_VERSION: INDEX_VERSION,
      },
      encoding: "utf8",
    },
  );
  if (done.status !== 0)
    throw new Error(`DB に書けませんでした: ${done.stderr}`);
}

test.describe("音声から作った字幕", () => {
  test("オンにすると字幕の無い録画に付き、探せる。オフにすると出ない", async ({
    page,
    request,
    stack,
  }) => {
    test.setTimeout(240_000);
    const id = await watchable(page, request);
    withoutCaptions(`${stack.root}/denpa.db`, id);
    // 本物のモデルは取得しない。同じ大きさの穴あきのファイルを置けば、取得し終えたものとして扱う
    mkdirSync(`${stack.root}/models`, { recursive: true });
    const model = `${stack.root}/models/haas-ja-v1.5-q4_k.gguf`;
    writeFileSync(model, "");
    truncateSync(model, MODEL_SIZE);

    await goto(page, "/settings/recording");
    const status = page.getByTestId("auto-captions-status");
    await expect(status).toContainText("対象は");
    await page.getByTestId("auto-captions").check();

    const url = `/api/recordings/${id}/captions.json`;
    await expect
      .poll(
        async () => {
          const response = await request.get(url);
          return response.ok()
            ? ((await response.json()) as { language?: { label: string } })
                .language?.label
            : response.status();
        },
        { timeout: 150_000 },
      )
      .toBe("日本語 (自動生成)");
    await expect(status).toHaveText("すべて作成しました");

    const hits = async () =>
      (
        (await (
          await request.get(
            `/api/search/captions?q=${encodeURIComponent("作った字幕")}`,
          )
        ).json()) as { rows: { id: number }[] }
      ).rows.map((row) => String(row.id));
    expect(await hits()).toEqual([id]);

    await page.getByTestId("auto-captions").uncheck();
    await expect(status).toContainText("対象は");
    expect(await hits()).toEqual([]);
  });
});

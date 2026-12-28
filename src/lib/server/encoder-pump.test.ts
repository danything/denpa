import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq, sql } from "drizzle-orm";

/**
 * エンコードキューの毒ジョブ対策。
 *
 * プロセスごと落とすジョブは running→queued へ戻り続け、同時実行 1・id 順だと
 * 毎回先頭に来てキューを塞ぐ。取り出した回数 (attempts) が上限を超えたら、動かさずに
 * failed にして後ろを進めることを確かめる。
 *
 * DB の置き場は一時ファイルへ。環境変数ではなく設定そのものを書き換える
 * (`config` は読み込んだときに 1 度だけ環境変数を読むため)。
 *
 * 録画には元の TS を持たせない。上限未満のジョブは取り出されて runJob へ進むが、元にできる
 * ファイルが無いので ffmpeg を起動する前に failed になる。テストで本物の
 * エンコードを起動しないためでもある
 */
const { config } = await import("./config");
config.dbPath = join(mkdtempSync(join(tmpdir(), "denpa-encpump-")), "denpa.db");

const { orm } = await import("./db");
const { encodeJobs, recordings } = await import("./schema");
const {
  cancel,
  ENCODE_MAX_ATTEMPTS,
  isCanceling,
  nextQueuedJob,
  pendingEncodes,
  pump,
  requeueOrphanedJobs,
} = await import("./encoder");

const now = Date.now();

function reset(): void {
  orm().delete(recordings).run();
  orm().delete(encodeJobs).run();
  orm()
    .insert(recordings)
    .values({
      id: 1,
      service_id: 1,
      name: "毒番組",
      start_at: now,
      end_at: now,
      created_at: now,
      updated_at: now,
    })
    .run();
}

function seedJob(attempts: number): number {
  return orm()
    .insert(encodeJobs)
    .values({ recording_id: 1, state: "queued", attempts, created_at: now })
    .returning({ id: encodeJobs.id })
    .get()!.id;
}

function job(jobId: number): { state: string; attempts: number } {
  return orm()
    .select({ state: encodeJobs.state, attempts: encodeJobs.attempts })
    .from(encodeJobs)
    .where(eq(encodeJobs.id, jobId))
    .get()!;
}

test("上限を超えたジョブは取り出さずに failed にする", () => {
  reset();
  const jobId = seedJob(ENCODE_MAX_ATTEMPTS); // ちょうど上限 (>=)
  pump();
  const after = job(jobId);
  expect(after.state).toBe("failed");
  // 取り出していないので attempts は増えない (増えていれば動かしている)
  expect(after.attempts).toBe(ENCODE_MAX_ATTEMPTS);
});

test("上限未満のジョブは普通に取り出す (attempts が増える)", () => {
  reset();
  const jobId = seedJob(ENCODE_MAX_ATTEMPTS - 1);
  pump();
  // 取り出すと attempts+1。上限の分岐で切り捨てていないことを確かめる
  expect(job(jobId).attempts).toBe(ENCODE_MAX_ATTEMPTS);
});

test("試し過ぎたジョブの中間ファイルを消せなくても失敗にし、後ろのジョブを始める", () => {
  reset();
  // 中間ファイルの名前がフォルダなので、消すと例外になる
  const root = mkdtempSync(join(tmpdir(), "denpa-encpump-raw-"));
  const rawDir = config.rawDir;
  config.rawDir = root;
  const ts = join(root, "a.m2ts");
  mkdirSync(`${ts}.decoded.m2ts`);
  orm().update(recordings).set({ ts_path: ts }).run();
  try {
    const stuck = seedJob(ENCODE_MAX_ATTEMPTS);
    const next = seedJob(0);
    pump();
    expect(job(stuck).state).toBe("failed");
    expect(job(next).attempts).toBe(1);
  } finally {
    config.rawDir = rawDir;
  }
});

test("終わりを行に書けなかったジョブは、書けるようになったら次の周期で失敗にする", async () => {
  reset();
  const jobId = seedJob(0);
  orm().run(
    sql`CREATE TRIGGER full BEFORE UPDATE OF state ON encode_jobs WHEN NEW.state = 'failed' BEGIN SELECT RAISE(ABORT, 'full'); END`,
  );
  const errors = spyOn(console, "error");
  try {
    pump();
    const deadline = Date.now() + 4_000;
    while (
      !errors.mock.calls.some(([line]) =>
        String(line).includes("終わりを書けませんでした"),
      )
    ) {
      if (Date.now() > deadline) throw new Error("待ちきれませんでした");
      await Bun.sleep(10);
    }
    expect(job(jobId).state).toBe("running");
  } finally {
    errors.mockRestore();
    orm().run(sql`DROP TRIGGER full`);
  }
  pump();
  expect(job(jobId).state).toBe("failed");
});

/*
 * **中止は後始末が終わってから返す。**
 *
 * 中止を伝えるだけで返していた頃は、押した直後の読み直しが ffmpeg の終了より前に届くので、
 * 同じ「エンコード中 60.9%」がそのまま出た。行が変わるのは後始末が終わったときの通知
 * (SSE) が来たときで、その接続が切れている端末ではリロードするまで変わらない
 */
test("待機中のジョブの中止は、その場で canceled になる", async () => {
  reset();
  const jobId = seedJob(0);
  await cancel(jobId);
  expect(job(jobId).state).toBe("canceled");
  // pump の finally を通らないので、中止の印もその場で外れる (残るとボタンが回り続ける)
  expect(isCanceling(jobId)).toBe(false);
});

test("動き出したジョブの中止は、後始末が終わってから返る", async () => {
  reset();
  const jobId = seedJob(0);
  pump(); // 取り出して動き出す (この録画には元の TS が無いので、すぐ終わる)
  const at = Date.now();
  await cancel(jobId);
  // 返ってきた時点で終わっているので、押した直後の読み直しが今の状態を読める
  expect(job(jobId).state).not.toBe("running");
  // 上限 (CANCEL_WAIT_MS) まで待ったのではなく、後始末が終わった通知を受け取って返っている
  expect(Date.now() - at).toBeLessThan(1_000);
});

test("落ちた時点で動いていたジョブは、前の回の進み具合とログを消して待ちに戻る", () => {
  reset();
  const jobId = orm()
    .insert(encodeJobs)
    .values({
      recording_id: 1,
      state: "running",
      phase: "cm",
      percent: 0.5,
      log: "frame: 100/200",
      started_at: now,
      created_at: now,
    })
    .returning({ id: encodeJobs.id })
    .get()!.id;
  expect(requeueOrphanedJobs()).toBe(1);
  const row = orm()
    .select()
    .from(encodeJobs)
    .where(eq(encodeJobs.id, jobId))
    .get()!;
  expect(row).toMatchObject({
    state: "queued",
    phase: "encode",
    percent: 0,
    log: "",
    started_at: null,
  });
});

/*
 * **待っているジョブがあるうちは、スリープさせない** (`power.ts` が見る数)。
 * 録り終えて待ち行列に入れてから次の `pump` が動かすまでの間に定期チェックが来ると、走っているジョブが 0 本なので
 * スリープの抑止が外れ、エンコードが始まる前に PC がスリープした (issue #3440)
 */
test("残っているエンコードの本数には、待ち行列で待っているジョブも入る", async () => {
  reset();
  expect(pendingEncodes()).toBe(0);
  const jobId = seedJob(0);
  expect(pendingEncodes()).toBe(1);
  await cancel(jobId);
  // 終わったジョブ (中止・失敗・完了) は数えない
  expect(pendingEncodes()).toBe(0);
});

/*
 * **空き待ちで飛ばしたジョブの録画は、ほかのジョブも飛ばす** (`pump` の `skipped`)。
 * 同じ録画のジョブを先に始めると、飛ばしたジョブを追い越して同じ元の TS を読むため
 */
test("飛ばした録画のジョブは取り出さず、次の録画のジョブを返す", () => {
  reset();
  orm()
    .insert(recordings)
    .values({
      id: 2,
      service_id: 1,
      name: "次の番組",
      start_at: now,
      end_at: now,
      created_at: now,
      updated_at: now,
    })
    .run();
  const first = seedJob(0);
  seedJob(0);
  const other = orm()
    .insert(encodeJobs)
    .values({ recording_id: 2, state: "queued", attempts: 0, created_at: now })
    .returning({ id: encodeJobs.id })
    .get()!.id;
  expect(nextQueuedJob()?.id).toBe(first);
  expect(nextQueuedJob([1])?.id).toBe(other);
  expect(nextQueuedJob([1, 2])).toBeUndefined();
});

/*
 * **録画のエンコードを始められない回も、CM 検出のジョブは始める** (`pump` の `cmOnly`)。
 * CM 検出は GPU を使わないので、ライブのある GPU を避けて飛ばした録画の後ろで待たせない
 */
test("CM 検出のジョブだけを見るときは、飛ばしていない録画のエンコードより後ろの CM 検出のジョブを返す", () => {
  reset();
  orm()
    .insert(recordings)
    .values({
      id: 2,
      service_id: 1,
      name: "CM を探し直す番組",
      start_at: now,
      end_at: now,
      created_at: now,
      updated_at: now,
    })
    .run();
  const encode = seedJob(0);
  const cm = orm()
    .insert(encodeJobs)
    .values({
      recording_id: 2,
      kind: "cm",
      state: "queued",
      attempts: 0,
      created_at: now,
    })
    .returning({ id: encodeJobs.id })
    .get()!.id;
  expect(nextQueuedJob()?.id).toBe(encode);
  expect(nextQueuedJob([], true)?.id).toBe(cm);
});

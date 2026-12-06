import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";

/**
 * 持ち主のいない「録画中」を終えるところ。
 *
 * 録っている最中の録画はプロセスの中にしか無い (`active`) ので、**終える前にプロセスが止まる**と
 * DB の行だけが録画中で残る。その行は**予約の一覧に残り、録画の一覧には出てこない**
 * (どちらの振り分けも `recordings.state = 'recording'` で決まる) ので、放送が終わって
 * いるものは失敗に倒す。
 *
 * 環境変数ではなく設定そのものを書き換えている (`config` は読み込んだときに 1 度だけ環境変数を読むため)。
 */
const { config } = await import("./config");
config.dbPath = join(mkdtempSync(join(tmpdir(), "denpa-stray-")), "denpa.db");
config.endMargin = 15_000;

const { orm } = await import("./db");
const { recordings } = await import("./schema");
const { failStrayRecordings } = await import("./recorder");

const MINUTE = 60_000;
/**
 * 終了時刻を過ぎてから終えるまでの猶予 (`recorder.ts` の `STRAY_GRACE`)。
 *
 * **写しだが、ずれれば下の 2 本が落ちる。** 猶予を縮めれば「猶予の内は触らない」が、
 * 伸ばせば「過ぎていれば失敗にする」が落ちる。気付かずに通ることは無いので、
 * テストのためだけに `STRAY_GRACE` を外へ出さない
 */
const GRACE = MINUTE;
/** 基準の時刻。番組はこれより前に終わっている */
const NOW = Date.UTC(2026, 8, 7, 3, 0, 0);

/** 前のテストの行を消す。残っていると次のテストがそれを終えてしまう */
function reset(): void {
  orm().delete(recordings).run();
}

/** 録画中の行を 1 つ置く。**終わった時刻も理由も入れない** = 録画中 (state は生成列) */
function recording(
  id: number,
  endAt: number,
  recordTo: number | null = null,
): void {
  orm()
    .insert(recordings)
    .values({
      id,
      service_id: 1,
      name: `番組${id}`,
      start_at: endAt - 30 * MINUTE,
      end_at: endAt,
      record_to: recordTo,
      ts_path: `/recorded/${id}.m2ts`,
      created_at: 0,
      updated_at: 0,
    })
    .run();
}

const rowOf = (id: number) =>
  orm()
    .select({
      state: recordings.state,
      error: recordings.error,
      finished_at: recordings.finished_at,
    })
    .from(recordings)
    .where(eq(recordings.id, id))
    .get()!;

describe("持ち主のいない録画を終える", () => {
  test("終了時刻も猶予も過ぎていれば失敗にする。終わった時刻も入る", () => {
    reset();
    recording(1, NOW - 10 * MINUTE);

    expect(failStrayRecordings(NOW)).toBe(1);
    const row = rowOf(1);
    expect(row.state).toBe("failed");
    expect(row.error).toBe("録画が中断されたまま終了時刻を過ぎました");
    // 終わった時刻が入らないと、いつまでのぶんが録れているのか読めない
    expect(row.finished_at).not.toBeNull();

    // 二度目は何もしない (もう録画中ではない)
    expect(failStrayRecordings(NOW)).toBe(0);
  });

  /*
   * **録っている最中のものに手を出さない。** ここを外すと、録っている録画が
   * 定期チェックのたびに失敗へ倒される (放送は二度と来ない)
   */
  test("録っている最中のものには触らない", () => {
    reset();
    recording(2, NOW - 10 * MINUTE);

    expect(failStrayRecordings(NOW, new Set([2]))).toBe(0);
    expect(rowOf(2).state).toBe("recording");
  });

  test("まだ放送中のものには触らない", () => {
    reset();
    recording(3, NOW + 10 * MINUTE);

    expect(failStrayRecordings(NOW)).toBe(0);
    expect(rowOf(3).state).toBe("recording");
  });

  /*
   * 止めてから終わりを書くまでの間に終えない。実際には続けて終わるので重ならないが、
   * 急いで終えて得るものが無い
   */
  test("終了時刻を過ぎていても、猶予の内は触らない", () => {
    // 終わりのマージンは過ぎたが、猶予はまだ
    reset();
    recording(4, NOW - config.endMargin - GRACE / 2);

    expect(failStrayRecordings(NOW)).toBe(0);
    expect(rowOf(4).state).toBe("recording");
  });

  /*
   * **末尾を譲っていればそこまで** (`record_to`)。番組の終わりを待つと、
   * 次の録画に渡したはずのチューナーぶん長く「録画中」が残る
   */
  test("末尾を譲っているものは、譲った時刻で見る", () => {
    // 番組はまだ続いているが、譲った時刻はとうに過ぎている
    reset();
    recording(5, NOW + 30 * MINUTE, NOW - 10 * MINUTE);

    expect(failStrayRecordings(NOW)).toBe(1);
    expect(rowOf(5).state).toBe("failed");
  });
});

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * **始める時刻を過ぎてまだ始めていない予約の間も、スリープさせない** (`power.dueRecording`。#3579)。
 * 始める時刻を過ぎると次の録画 (`nextRecording`) から外れ、スケジューラが始めるまで録画中にも入らないため
 */
const { config } = await import("./config");
const dir = mkdtempSync(join(tmpdir(), "denpa-power-"));
config.dbPath = join(dir, "denpa.db");

const { orm } = await import("./db");
const { dueRecording, encodesHold } = await import("./power");
const { encodeJobs, reservations } = await import("./schema");

const MIN = 60_000;
const start = Date.UTC(2026, 11, 8, 9, 40);
/** 録り始める予定の時刻 (前のマージン込み) */
const planned = start - config.startMargin;

let program = 0;
function reserve(
  values: Partial<typeof reservations.$inferInsert> = {},
): number {
  return orm()
    .insert(reservations)
    .values({
      program_id: ++program,
      service_id: 1,
      name: "番組",
      start_at: start,
      end_at: start + 30 * MIN,
      created_at: 0,
      updated_at: 0,
      ...values,
    })
    .returning({ id: reservations.id })
    .get().id;
}

function clear(): void {
  orm().delete(reservations).run();
}
beforeEach(clear);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("待っているエンコードがあればスリープさせない。保存先が外れている間は、始まらないので数えない", () => {
  expect(encodesHold("ok")).toBe(false);
  orm()
    .insert(encodeJobs)
    .values({ recording_id: 1, state: "queued", created_at: 0 })
    .run();
  expect(encodesHold("ok")).toBe(true);
  expect(encodesHold("missing")).toBe(false);
  expect(encodesHold("foreign")).toBe(false);
  orm().delete(encodeJobs).run();
});

describe("dueRecording", () => {
  test("始める時刻を過ぎてから、始めるか終わる時刻を過ぎるまで true", () => {
    reserve();
    expect(dueRecording(planned - 1)).toBe(false);
    expect(dueRecording(planned)).toBe(true);
    expect(dueRecording(planned + 5 * MIN)).toBe(true);
    expect(dueRecording(start + 30 * MIN)).toBe(false);
  });

  test("始めた予約・録らない予約は見ない", () => {
    reserve({ started_at: planned });
    reserve({ state: "conflict" });
    reserve({ state: "canceled" });
    expect(dueRecording(planned + 1000)).toBe(false);
  });

  test("冒頭を譲った予約は、譲ったぶんのあと (record_from) から、record_to まで", () => {
    reserve({ record_from: start + 10 * MIN, record_to: start + 20 * MIN });
    expect(dueRecording(planned + 1000)).toBe(false);
    expect(dueRecording(start + 10 * MIN)).toBe(true);
    expect(dueRecording(start + 20 * MIN)).toBe(false);
  });
});

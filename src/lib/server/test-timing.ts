/**
 * **e2e (tests/stack.ts) だけが使う差し替え。** 定期処理の間隔と番組表を読む待ち時間を、名前ごとに差し替える。
 *
 * `DENPA_TEST_TIMING` に `{"SCHEDULER_TICK":500}` の形式 (ms) で書く。使う人向けの設定ではないので docs/config.md には載せない。
 * 読めない値なら起動をやめる (config.ts の `parseNum` と同じ)
 */

/** 差し替えられる値の名前。どれも使う所に同じ名前の定数がある */
export type TimingName =
  | "UPDATE_CHECK_INTERVAL"
  | "CHANNEL_SYNC_INTERVAL"
  | "EPG_COLLECT_INTERVAL"
  | "SCHEDULER_TICK"
  | "RECONCILE_INTERVAL"
  | "EPG_CHANNEL_TIMEOUT"
  | "EPG_SWEEP_SETTLE";

let overrides: Record<string, unknown> | undefined;

function read(): Record<string, unknown> {
  const text = process.env["DENPA_TEST_TIMING"]?.trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `DENPA_TEST_TIMING は JSON のオブジェクトで書きます (いまは「${text}」)`,
    );
  }
  return parsed as Record<string, unknown>;
}

/** e2e が差し替えていればその値、無ければ `value`。0 は setInterval が回り続けるので受け付けない */
export function testTiming(name: TimingName, value: number): number {
  overrides ??= read();
  const given = overrides[name];
  if (given === undefined) return value;
  if (typeof given !== "number" || !Number.isFinite(given) || given <= 0) {
    throw new Error(
      `DENPA_TEST_TIMING の ${name} は 0 より大きい数で書きます (いまは「${String(given)}」)`,
    );
  }
  return given;
}

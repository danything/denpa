import { describe, expect, test } from "bun:test";

import {
  type Alerts,
  EEW_KEEP_MS,
  type EewNotice,
  readNotice,
  reasonLine,
  shownAlerts,
  step,
} from "./eew";

/** 画面が緊急地震速報の通知を受けたときに、何をするか (`eew.ts`) */
const NHK = 3_273_601_024;
const OTHER = 3_239_123_608;
const NOW = 1_000_000;

function notice(over: Partial<EewNotice> = {}): EewNotice {
  return {
    tag: "eew:1",
    state: "warning",
    body: "強い揺れに警戒してください。",
    serviceId: NHK,
    nhk: [NHK],
    tune: true,
    reason: null,
    replay: false,
    at: "2026-12-08T03:00:00.000Z",
    ...over,
  };
}

const scene = { now: NOW, hidden: false, watching: OTHER };

describe("音と切り替え", () => {
  test("初めての警報は鳴らして切り替える。続報は文だけを差し替える", () => {
    const first = step({}, notice(), scene);
    expect(first.sound).toBe(true);
    expect(first.tune).toBe(NHK);
    expect(first.alerts["eew:1"]?.tuned).toBe(true);

    const next = step(first.alerts, notice({ body: "続報" }), scene);
    expect(next.sound).toBe(false);
    expect(next.tune).toBeNull();
    expect(next.alerts["eew:1"]?.body).toBe("続報");
  });

  test("NHK総合を観ているライブ・見えていないタブ・tune が false では切り替えない", () => {
    expect(step({}, notice(), { ...scene, watching: NHK }).tune).toBeNull();
    const hidden = step({}, notice(), { ...scene, hidden: true });
    expect(hidden.tune).toBeNull();
    expect(hidden.sound).toBe(true);
    expect(
      step({}, notice({ tune: false, reason: "unmatched" }), scene).tune,
    ).toBeNull();
  });

  test("条件に合わない報で文を出したあと、tune の続報で切り替える (鳴らすのは最初だけ)", () => {
    const first = step({}, notice({ tune: false, reason: "unmatched" }), scene);
    const next = step(first.alerts, notice(), scene);
    expect(next.tune).toBe(NHK);
    expect(next.sound).toBe(false);
  });

  test("切り替えた tag では、再起動したサーバが tune を送り直しても切り替えない", () => {
    const first = step({}, notice(), scene);
    expect(step(first.alerts, notice(), scene).tune).toBeNull();
  });

  test("「元に戻す」を押した tag では切り替えない", () => {
    const first = step({}, notice({ tune: false }), scene);
    const alerts: Alerts = {
      "eew:1": { ...first.alerts["eew:1"]!, settled: true },
    };
    expect(step(alerts, notice(), scene).tune).toBeNull();
  });
});

describe("閉じた・取消・replay", () => {
  test("「警報を閉じる」のあとの続報は出さない。取消だけは出し直す", () => {
    const first = step({}, notice(), scene);
    const closed: Alerts = {
      "eew:1": { ...first.alerts["eew:1"]!, closed: true, settled: true },
    };
    const next = step(closed, notice({ body: "続報" }), scene);
    expect(next.alerts["eew:1"]?.closed).toBe(true);
    expect(next.tune).toBeNull();
    expect(
      step(closed, notice({ state: "cancelled", replay: true }), scene).alerts[
        "eew:1"
      ]?.closed,
    ).toBe(true);
    const cancelled = step(closed, notice({ state: "cancelled" }), scene);
    expect(cancelled.alerts["eew:1"]).toMatchObject({
      closed: false,
      state: "cancelled",
    });
    expect(cancelled.sound).toBe(false);
  });

  test("replay は音も切り替えも無しに文を出し、手元が警報なら取消にだけ替える", () => {
    const shown = step({}, notice({ replay: true, tune: false }), scene);
    expect(shown).toMatchObject({ sound: false, tune: null });
    expect(shown.alerts["eew:1"]?.replayed).toBe(true);

    const warned = step({}, notice(), scene).alerts;
    const replayed = step(
      warned,
      notice({ state: "cancelled", replay: true }),
      scene,
    );
    expect(replayed.alerts["eew:1"]?.state).toBe("cancelled");
    // 取消を持っているところへ警報の replay が来ても戻さない
    expect(
      step(replayed.alerts, notice({ replay: true }), scene).alerts["eew:1"]
        ?.state,
    ).toBe("cancelled");
  });

  test("replay で初めて受けた文は、発表から 10 分で消す", () => {
    const at = "2026-12-08T03:00:00.000Z";
    const now = Date.parse(at) + 5 * 60_000;
    const shown = step({}, notice({ replay: true, tune: false, at }), {
      ...scene,
      now,
    }).alerts;
    expect(shown["eew:1"]?.received).toBe(Date.parse(at));
    expect(shownAlerts(shown, Date.parse(at) + EEW_KEEP_MS)).toEqual([]);
    // 発表の時刻が読めなければ受けた時刻、端末の時刻より先なら端末の時刻
    expect(
      step({}, notice({ replay: true, at: "x" }), { ...scene, now }).alerts[
        "eew:1"
      ]?.received,
    ).toBe(now);
    expect(
      step({}, notice({ replay: true, at }), { ...scene, now: 0 }).alerts[
        "eew:1"
      ]?.received,
    ).toBe(0);
  });

  test("10 分たった tag は消え、また初めての警報として扱う", () => {
    const first = step({}, notice(), scene).alerts;
    expect(shownAlerts(first, NOW + EEW_KEEP_MS)).toEqual([]);
    expect(
      step(first, notice(), { ...scene, now: NOW + EEW_KEEP_MS }).sound,
    ).toBe(true);
  });
});

describe("中身", () => {
  test("形式に合わない通知は読み捨てる", () => {
    expect(readNotice(notice())).toEqual(notice());
    expect(readNotice({ ...notice(), state: "x" })).toBeNull();
    expect(readNotice({ ...notice(), nhk: ["1"] })).toBeNull();
    expect(readNotice(null)).toBeNull();
  });

  test("理由の 1 行は no-service と stale だけ", () => {
    expect(reasonLine("no-service")).toContain("NHK総合を受信できない");
    expect(reasonLine("stale")).toContain("時間がたっている");
    expect(reasonLine("repeat")).toBeNull();
    expect(reasonLine("unmatched")).toBeNull();
  });
});

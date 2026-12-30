import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq, sql } from "drizzle-orm";

/**
 * 緊急地震速報を受ける所 (`eew.ts`)。秘密・本文の読み方・切り替えるか (`tune`)・取消・着く順の入れ替わり・
 * 繋がったときの送り直し (`replay`)・NHK総合の選び方を見る
 */
const dir = mkdtempSync(join(tmpdir(), "denpa-eew-"));
const { config } = await import("./config");
config.dbPath = join(dir, "denpa.db");
config.dataDir = dir;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { orm } = await import("./db");
const { services } = await import("./schema");
const { placeServices } = await import("./fake-channels");
const { subscribe } = await import("./events");
const eew = await import("./eew");
const { isOpenPath } = await import("./auth");

/** 関東の NHK総合 (東京)・水戸の NHK総合・Eテレ・NHK総合2 (サブチャンネル)・ケーブルで再送信された NHK総合 (札幌) */
const TOKYO = 3_273_601_024;
const MITO = 3_273_626_624;
const ETV = 3_273_601_032;
const SUB = 3_273_601_025;
const CABLE = (0x10000 + 0x7fe0) * 100_000 + 10_240;

orm()
  .insert(services)
  .values([
    {
      id: MITO,
      service_id: 26_624,
      network_id: 0x7fe0,
      name: "ＮＨＫ総合・水戸",
      type: "GR",
      remote_control_key: 1,
      updated_at: 0,
    },
    {
      id: TOKYO,
      service_id: 1024,
      network_id: 0x7fe0,
      name: "ＮＨＫ総合１・東京",
      type: "GR",
      remote_control_key: 1,
      updated_at: 0,
    },
    {
      id: SUB,
      service_id: 1025,
      network_id: 0x7fe0,
      name: "ＮＨＫ総合２・東京",
      type: "GR",
      remote_control_key: 1,
      updated_at: 0,
    },
    {
      id: ETV,
      service_id: 1032,
      network_id: 0x7fe0,
      name: "ＮＨＫＥテレ１東京",
      type: "GR",
      remote_control_key: 2,
      updated_at: 0,
    },
    {
      id: CABLE,
      service_id: 10_240,
      network_id: 0x7fe0,
      name: "ＮＨＫ総合・札幌",
      type: "CATV",
      updated_at: 0,
    },
  ])
  .run();
placeServices([
  { id: TOKYO, channel: "27" },
  { id: SUB, channel: "27" },
  { id: ETV, channel: "26" },
  { id: MITO, channel: "20" },
  { id: CABLE, channel: "C30" },
]);

/** 送った `eew` の通知 */
const sent: unknown[] = [];
subscribe((event, payload) => {
  if (event === "eew") sent.push(payload);
});

const NOW = Date.parse("2026-12-08T03:00:00.000Z");

/** sonae が送る本文 (docs/api.md の「緊急地震速報を受ける」) */
function body(
  over: {
    tag?: string;
    kind?: string;
    cancelled?: boolean;
    matched?: boolean;
    text?: string;
    timestamp?: string;
    sentAt?: string;
  } = {},
): Record<string, unknown> {
  return {
    text: "緊急地震速報 (警報) 強い揺れに警戒\n…",
    title: "緊急地震速報 (警報) 強い揺れに警戒",
    body: over.text ?? "千葉県北西部で地震。強い揺れに警戒してください。",
    tag: over.tag ?? "eew:20261208120000",
    url: "/?e=1",
    timestamp: over.timestamp ?? "2026-12-08T03:00:00.000Z",
    sentAt: over.sentAt ?? "2026-12-08T03:00:01.200Z",
    event: {
      type: "eew",
      kind: over.kind ?? "warning",
      cancelled: over.cancelled ?? false,
      ...(over.matched === undefined ? {} : { matched: over.matched }),
    },
  };
}

function setHidden(id: number, hidden: boolean): void {
  orm().update(services).set({ hidden }).where(eq(services.id, id)).run();
}

beforeEach(() => {
  eew.forgetEew();
  sent.length = 0;
  for (const id of [TOKYO, MITO, SUB, ETV, CABLE]) setHidden(id, false);
});

describe("秘密", () => {
  test("発行した秘密だけが合い、再発行・削除で前の秘密は合わなくなる", () => {
    expect(eew.eewState()).toEqual({ issued: false, receivedAt: null });
    const first = eew.issueEewSecret();
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(eew.eewSecretMatches(first)).toBe(true);
    expect(eew.eewSecretMatches("A".repeat(43))).toBe(false);
    expect(eew.eewSecretMatches(`${first}x`)).toBe(false);

    const second = eew.issueEewSecret();
    expect(eew.eewSecretMatches(first)).toBe(false);
    expect(eew.eewSecretMatches(second)).toBe(true);

    eew.deleteEewSecret();
    expect(eew.eewSecretMatches(second)).toBe(false);
    expect(eew.eewState().issued).toBe(false);
  });

  test("削除すると、持っている警報も捨てて送り直さない", () => {
    eew.issueEewSecret();
    eew.receiveEew(body(), NOW);
    expect(eew.eewTags()).toHaveLength(1);
    eew.deleteEewSecret();
    expect(eew.eewTags()).toEqual([]);
    expect(eew.eewReplay()).toEqual([]);
  });

  test("認証の前に通すのは、秘密の形式に合うパスだけ", () => {
    expect(isOpenPath(`/api/eew/${"a".repeat(43)}`)).toBe(true);
    expect(isOpenPath(`/api/eew/${"a".repeat(42)}`)).toBe(false);
    expect(isOpenPath(`/api/eew/${"a".repeat(43)}/x`)).toBe(false);
    expect(isOpenPath(`/api/eew/${"a".repeat(42)}.`)).toBe(false);
  });
});

describe("本文", () => {
  test("event の無い本文 (試しに送る) は 204 で受け、最後に受けた時刻だけを書く", () => {
    eew.issueEewSecret();
    expect(eew.receiveEew({ text: "テスト" }, NOW)).toEqual({ status: 204 });
    expect(eew.eewState().receivedAt).toBe(NOW);
    expect(sent).toEqual([]);
  });

  test("受けた時刻を書けなくても、警報は画面へ送る", () => {
    orm().run(
      sql`CREATE TRIGGER refuse_settings BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT, '書けません'); END`,
    );
    try {
      expect(eew.receiveEew(body({ matched: true }), NOW).status).toBe(204);
    } finally {
      orm().run(sql`DROP TRIGGER refuse_settings`);
    }
    expect(sent[0]).toMatchObject({ state: "warning", tune: true });
  });

  test("eew でない event と予報は何も送らない", () => {
    expect(
      eew.receiveEew({ ...body(), event: { type: "quake" } }, NOW).status,
    ).toBe(204);
    expect(eew.receiveEew(body({ kind: "forecast" }), NOW).status).toBe(204);
    expect(sent).toEqual([]);
  });

  test("形式に合わない本文は 400", () => {
    const cases: unknown[] = [
      null,
      [1],
      "text",
      { event: "eew" },
      { event: { type: 1 } },
      { ...body(), body: 1 },
      { ...body(), event: { type: "eew", cancelled: false } },
      { ...body(), event: { type: "eew", kind: "warning" } },
      { ...body(), tag: undefined },
      body({ tag: "t".repeat(101) }),
      body({ timestamp: "いま" }),
      body({ sentAt: "" }),
    ];
    for (const value of cases)
      expect(eew.receiveEew(value, NOW).status).toBe(400);
    expect(eew.receiveEew(body({ tag: "t".repeat(100) }), NOW).status).toBe(
      204,
    );
  });
});

describe("切り替えるか", () => {
  test("条件に合う新しい警報は、NHK総合 (東京) へ切り替える。同じ tag の続報は文だけを差し替える", () => {
    eew.receiveEew(body({ matched: true }), NOW);
    eew.receiveEew(
      body({
        matched: true,
        text: "続報",
        sentAt: "2026-12-08T03:00:03.000Z",
      }),
      NOW,
    );
    expect(sent).toEqual([
      {
        tag: "eew:20261208120000",
        state: "warning",
        body: "千葉県北西部で地震。強い揺れに警戒してください。",
        serviceId: TOKYO,
        nhk: [TOKYO, MITO, CABLE],
        tune: true,
        reason: null,
        replay: false,
        at: "2026-12-08T03:00:00.000Z",
      },
      {
        tag: "eew:20261208120000",
        state: "warning",
        body: "続報",
        serviceId: TOKYO,
        nhk: [TOKYO, MITO, CABLE],
        tune: false,
        reason: "repeat",
        replay: false,
        at: "2026-12-08T03:00:00.000Z",
      },
    ]);
  });

  test("条件に合わない報は文だけ。あとから条件に合った続報で切り替える", () => {
    eew.receiveEew(body(), NOW);
    eew.receiveEew(
      body({ matched: true, sentAt: "2026-12-08T03:00:05.000Z" }),
      NOW,
    );
    expect(
      sent.map((n) => (n as { tune: boolean; reason: string | null }).reason),
    ).toEqual(["unmatched", null]);
    expect((sent[1] as { tune: boolean }).tune).toBe(true);
  });

  test("発表から 60 秒を過ぎて送られた警報では切り替えない (stale)", () => {
    eew.receiveEew(
      body({ matched: true, sentAt: "2026-12-08T03:01:00.001Z" }),
      NOW,
    );
    expect(sent[0]).toMatchObject({ tune: false, reason: "stale" });
  });

  test("受信できる NHK総合が無ければ切り替えない (no-service)。非表示にした局・Eテレ・NHK総合2 は選ばない", () => {
    setHidden(TOKYO, true);
    setHidden(MITO, true);
    setHidden(CABLE, true);
    eew.receiveEew(body({ matched: true }), NOW);
    expect(sent[0]).toMatchObject({
      tune: false,
      reason: "no-service",
      serviceId: null,
      nhk: [],
    });
  });

  test("ケーブルで再送信された NHK総合も選ぶ", () => {
    setHidden(TOKYO, true);
    setHidden(MITO, true);
    expect(eew.nhkServices(NOW)).toEqual([CABLE]);
  });

  test("理由は repeat → no-service → stale → unmatched の順で先のものを入れる", () => {
    setHidden(TOKYO, true);
    setHidden(MITO, true);
    setHidden(CABLE, true);
    eew.receiveEew(body({ sentAt: "2026-12-08T03:02:00.000Z" }), NOW);
    expect(sent[0]).toMatchObject({ reason: "no-service" });
  });

  test("切り替えたあとの続報は、ほかの理由が当たっても repeat", () => {
    eew.receiveEew(body({ matched: true }), NOW);
    setHidden(TOKYO, true);
    setHidden(MITO, true);
    setHidden(CABLE, true);
    eew.receiveEew(body({ sentAt: "2026-12-08T03:02:00.000Z" }), NOW);
    expect(sent[1]).toMatchObject({ tune: false, reason: "repeat" });
  });

  test("stale は unmatched より先。60 秒ちょうどはまだ切り替える", () => {
    eew.receiveEew(body({ sentAt: "2026-12-08T03:01:00.001Z" }), NOW);
    expect(sent[0]).toMatchObject({ reason: "stale" });
    eew.receiveEew(
      body({ tag: "edge", matched: true, sentAt: "2026-12-08T03:01:00.000Z" }),
      NOW,
    );
    expect(sent[1]).toMatchObject({ tune: true, reason: null });
  });
});

describe("取消と着く順", () => {
  test("警報を受けた tag の取消は送る。前に受けていない tag の取消は送らない", () => {
    eew.receiveEew(body({ matched: true }), NOW);
    eew.receiveEew(
      body({
        kind: "forecast",
        cancelled: true,
        text: "取り消されました",
        sentAt: "2026-12-08T03:00:09.000Z",
      }),
      NOW,
    );
    eew.receiveEew(body({ tag: "other", cancelled: true }), NOW);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({
      tag: "eew:20261208120000",
      state: "cancelled",
      body: "取り消されました",
      serviceId: null,
      nhk: [],
      tune: false,
      reason: null,
      replay: false,
      at: "2026-12-08T03:00:00.000Z",
    });
  });

  test("取消のあとに着いた同じ tag の警報は捨てる", () => {
    eew.receiveEew(body({ cancelled: true }), NOW);
    eew.receiveEew(body({ matched: true }), NOW);
    expect(sent).toEqual([]);
  });

  test("古い続報があとに着いても、新しい文を戻さない", () => {
    eew.receiveEew(
      body({ text: "新しい", sentAt: "2026-12-08T03:00:05.000Z" }),
      NOW,
    );
    eew.receiveEew(
      body({
        text: "古い",
        matched: true,
        sentAt: "2026-12-08T03:00:02.000Z",
      }),
      NOW,
    );
    expect(sent[1]).toMatchObject({ body: "新しい", tune: true });
  });

  test("文は 300 字 (コードポイント) で切る", () => {
    eew.receiveEew(body({ text: "𠮷".repeat(301) }), NOW);
    expect([...(sent[0] as { body: string }).body]).toHaveLength(300);
  });
});

describe("送り直し", () => {
  test("tag ごとに最後の通知を、replay で音も切り替えも無しに返す", () => {
    eew.receiveEew(body({ matched: true }), NOW);
    eew.receiveEew(body({ tag: "b" }), NOW);
    eew.receiveEew(
      body({ cancelled: true, sentAt: "2026-12-08T03:00:09.000Z" }),
      NOW,
    );
    // 取消だけを受けた tag は送っていないので、送り直さない
    eew.receiveEew(body({ tag: "c", cancelled: true }), NOW);
    expect(eew.eewReplay()).toEqual([
      expect.objectContaining({
        tag: "eew:20261208120000",
        state: "cancelled",
        tune: false,
        reason: null,
        replay: true,
      }),
      expect.objectContaining({
        tag: "b",
        state: "warning",
        tune: false,
        reason: null,
        replay: true,
      }),
    ]);
  });

  test("101 件目の tag で、いちばん古い tag を捨てる", () => {
    for (let i = 0; i < 101; i++) eew.receiveEew(body({ tag: `t${i}` }), NOW);
    const tags = eew.eewTags();
    expect(tags).toHaveLength(100);
    expect(tags[0]).toBe("t1");
    expect(tags.at(-1)).toBe("t100");
  });
});

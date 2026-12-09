import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq, inArray } from "drizzle-orm";

import type { ChannelType } from "../types";

/**
 * **下見と当て直しが同じ答えを出すか** (`rules.planRules`)。
 *
 * 同じ DB の状態で、下見 (`rule-preview.previewFor`) が「録る」と言った番組と、ルールを保存して当て直した
 * (`rules.applyRules`) あとに予約が立っている番組を突き合わせる。保存はルールの行を書いて `applyRules()` を呼ぶ
 * (`rule-actions.reapply` から、チューナーの取り合いの計算 `resolveConflicts` を除いたもの)
 */
const { config } = await import("./config");
config.dbPath = join(
  mkdtempSync(join(tmpdir(), "denpa-rule-plan-")),
  "denpa.db",
);
// エージェントには繋がない (チューナーの台数は空 = 競合は出さない)
const realAgent = config.agentUrl;
config.agentUrl = "https://127.0.0.1:9";

const { now, orm } = await import("./db");
const { placeServices } = await import("./fake-channels");
const { previewFor } = await import("./rule-preview");
const { draftRule } = await import("./rule-form");
const { paidAllowed } = await import("./contracts");
const {
  applyRules,
  compile,
  loadPlanState,
  matchRules,
  planRules,
  upcomingPrograms,
} = await import("./rules");
const {
  programs,
  recordings,
  reservations,
  rules: ruleTable,
  services,
} = await import("./schema");

const MX = 3239123608;
const MX_SUB = 3239123609;
const BS11 = 400211;
const CABLE_4K = (0x10000 + 0x000b) * 100000 + 161;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function clear(): void {
  orm().delete(recordings).run();
  orm().delete(reservations).run();
  orm().delete(programs).run();
  orm().delete(ruleTable).run();
  orm().delete(services).run();
}
afterAll(() => {
  clear();
  config.agentUrl = realAgent;
});

let base = now();

beforeEach(() => {
  base = now();
  clear();
  const service = (
    id: number,
    name: string,
    type: ChannelType,
    decodable = true,
  ) => ({
    id,
    service_id: id % 100000,
    network_id: 32391,
    name,
    type,
    service_type: 1,
    decodable,
    updated_at: base,
  });
  orm()
    .insert(services)
    .values([
      service(MX, "TOKYO MX1", "GR"),
      service(MX_SUB, "TOKYO MX1", "GR"),
      service(BS11, "BS11", "BS"),
      service(CABLE_4K, "ＢＳでんぱ　４Ｋ", "CATV", false),
    ])
    .run();
  placeServices([
    { id: MX, channel: "T16" },
    { id: MX_SUB, channel: "T16" },
    { id: BS11, channel: "BS09_0" },
    { id: CABLE_4K, channel: "C13" },
  ]);
});

function program(
  id: number,
  name: string,
  startsIn: number,
  serviceId = MX,
): void {
  const start = base + startsIn;
  orm()
    .insert(programs)
    .values({
      id,
      service_id: serviceId,
      network_id: 32391,
      event_id: id,
      start_at: start,
      end_at: start + HOUR,
      name,
      updated_at: base,
    })
    .run();
}

/** 保存してあるルール */
function rule(
  id: number,
  keyword: string,
  options: {
    decidedAt?: number;
    dedupe?: boolean;
    serviceIds?: number[];
    enabled?: boolean;
  } = {},
): void {
  orm()
    .insert(ruleTable)
    .values({
      id,
      name: keyword,
      keyword,
      enabled: options.enabled ?? true,
      dedupe: options.dedupe ?? false,
      service_ids: options.serviceIds ?? null,
      created_at: base,
      decided_at: options.decidedAt ?? 0,
    })
    .run();
}

/** 予約の行を置く。既定は人の手動予約 */
function reservation(
  programId: number,
  values: Partial<typeof reservations.$inferInsert> = {},
): void {
  const p = orm()
    .select()
    .from(programs)
    .where(eq(programs.id, programId))
    .get();
  orm()
    .insert(reservations)
    .values({
      program_id: programId,
      rule_id: null,
      service_id: p?.service_id ?? MX,
      name: p?.name ?? "",
      description: "",
      start_at: p?.start_at ?? base + HOUR,
      end_at: p?.end_at ?? base + 2 * HOUR,
      priority: 2,
      manual: true,
      state: "scheduled",
      created_at: base,
      updated_at: base,
      ...values,
    })
    .run();
}

const held = () =>
  orm()
    .select({
      program_id: reservations.program_id,
      rule_id: reservations.rule_id,
      manual: reservations.manual,
      state: reservations.state,
      claimed_from: reservations.claimed_from,
    })
    .from(reservations)
    .orderBy(reservations.program_id)
    .all();

/** 書く欄の値 */
function form(values: Record<string, string | string[]>): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values))
    for (const v of Array.isArray(value) ? value : [value])
      params.append(key, v);
  return params;
}

const editing = (id: number) =>
  orm().select().from(ruleTable).where(eq(ruleTable.id, id)).get()!;

/** 録る番組 (予約が録る状態で立っている)。コピー禁止の番組は録らないので数えない */
function recorded(): number[] {
  const never = new Set(
    orm()
      .select({ id: programs.id })
      .from(programs)
      .where(eq(programs.copy_never, true))
      .all()
      .map((row) => row.id),
  );
  return orm()
    .select({ program_id: reservations.program_id })
    .from(reservations)
    .where(inArray(reservations.state, ["scheduled", "conflict"]))
    .all()
    .map((row) => row.program_id)
    .filter((id) => !never.has(id))
    .sort((a, b) => a - b);
}

/**
 * **下見を取ってから保存し、下見が「録る」と言った番組と、保存したあとに録る番組が同じことを確かめる。**
 * 2 回目の当て直しで何も変わらないことも確かめる (答えが当て直しの回数で揺れない)
 */
async function saveAndCompare(
  values: Record<string, string | string[]>,
  editingId?: number,
) {
  const draft = draftRule(form(values))!;
  const before = editingId === undefined ? undefined : editing(editingId);
  const ids = orm()
    .select({ id: programs.id })
    .from(programs)
    .all()
    .map((row) => row.id);
  const preview = await previewFor(draft, { editing: before, ids });
  expect(preview.failed).toBeNull();
  const never = new Set(
    orm()
      .select({ id: programs.id })
      .from(programs)
      .where(eq(programs.copy_never, true))
      .all()
      .map((row) => row.id),
  );
  const predicted = ids
    .filter((id) => {
      const verdict = preview.verdicts[id];
      return (
        !never.has(id) &&
        (verdict?.kind === "record" ||
          (verdict?.kind === "reserved" &&
            (verdict.state === "scheduled" || verdict.state === "conflict")))
      );
    })
    .sort((a, b) => a - b);

  // 保存する (`rule-actions.createRule` / `updateRule` と同じく、保存した時刻を `decided_at` に書く)
  const { id: _id, ...values_ } = draft;
  const at = now() + 1;
  if (before === undefined)
    orm()
      .insert(ruleTable)
      .values({ ...values_, created_at: at, decided_at: at })
      .run();
  else
    orm()
      .update(ruleTable)
      .set({ ...values_, enabled: before.enabled, decided_at: at })
      .where(eq(ruleTable.id, before.id))
      .run();
  applyRules();
  expect(recorded()).toEqual(predicted);
  expect(applyRules()).toEqual({
    created: 0,
    dropped: 0,
    moved: 0,
    repriced: 0,
    claimed: 0,
    returned: 0,
  });
  return preview;
}

const rowOf = (preview: { programs: { id: number }[] }, id: number) =>
  preview.programs.find((row) => row.id === id);

describe("外れた予約が残るか", () => {
  test("手動予約から引き取った予約は、外れると手動予約に戻って録る", async () => {
    program(1, "テスト魔法 #1", 5 * HOUR);
    reservation(1, { decided_at: 1 });
    rule(7, "テスト魔法", { decidedAt: 2 });
    applyRules();
    expect(held()[0]).toMatchObject({ rule_id: 7, claimed_from: "manual" });

    const preview = await saveAndCompare(
      { keyword: "テスト魔法", ignoreKeyword: "#1" },
      7,
    );
    expect(rowOf(preview, 1)).toMatchObject({ matched: false, kept: "manual" });
    expect(held()[0]).toMatchObject({ manual: true, claimed_from: null });
  });

  test("もうすぐ始まる予約は、外れても録る", async () => {
    program(1, "テスト魔法 #1", 30 * 60 * 1000);
    rule(7, "テスト魔法");
    applyRules();
    const preview = await saveAndCompare(
      { keyword: "テスト魔法", ignoreKeyword: "#1" },
      7,
    );
    expect(rowOf(preview, 1)).toMatchObject({ matched: false, kept: "grace" });
    expect(preview.verdicts[1]).toEqual({
      kind: "reserved",
      state: "scheduled",
    });
  });

  test("録り始めた番組の続き (時刻を移した予約) は、猶予の外でも録る", async () => {
    program(1, "テスト魔法 #1", 5 * HOUR);
    rule(7, "テスト魔法");
    applyRules();
    orm()
      .update(reservations)
      .set({ retimed_at: base, started_at: null })
      .where(eq(reservations.program_id, 1))
      .run();
    const preview = await saveAndCompare(
      { keyword: "テスト魔法", ignoreKeyword: "#1" },
      7,
    );
    expect(rowOf(preview, 1)).toMatchObject({ kept: "retimed" });
  });

  test("取り消しから引き取った予約は、外れると取り消しに戻り「録らない」で出る。普通の予約は消えて同じく出る", async () => {
    program(1, "テスト魔法 #1", 5 * HOUR);
    program(2, "テスト魔法 #1 再", 8 * HOUR);
    reservation(1, { state: "canceled", canceled_by: "user", decided_at: 1 });
    rule(7, "テスト魔法", { decidedAt: 2 });
    applyRules();
    expect(held().map((r) => [r.program_id, r.claimed_from])).toEqual([
      [1, "canceled"],
      [2, null],
    ]);
    const preview = await saveAndCompare(
      { keyword: "テスト魔法", ignoreKeyword: "#1" },
      7,
    );
    expect(rowOf(preview, 1)).toMatchObject({ matched: false, kept: null });
    expect(rowOf(preview, 2)).toMatchObject({ matched: false, kept: null });
    expect(held()).toEqual([
      {
        program_id: 1,
        rule_id: null,
        manual: true,
        state: "canceled",
        claimed_from: null,
      },
    ]);
  });

  test("ほかのルールの予約がある再放送は「予約済み」", async () => {
    program(1, "テスト魔法 #5", 5 * HOUR);
    program(2, "テスト魔法 #5", DAY, BS11);
    rule(1, "テスト魔法", { serviceIds: [BS11] });
    applyRules();
    const preview = await saveAndCompare({
      keyword: "テスト魔法",
      dedupe: "1",
    });
    expect(preview.verdicts[2]).toEqual({
      kind: "reserved",
      state: "scheduled",
    });
  });

  test("手動予約より前のルールが受け持っても、引き取った予約は手動予約に戻る", async () => {
    program(1, "テスト魔法 #1", 5 * HOUR);
    rule(1, "テスト魔法", { decidedAt: 1 });
    reservation(1, { decided_at: 2 });
    rule(7, "テスト魔法", { decidedAt: 3 });
    applyRules();
    expect(held()[0]).toMatchObject({ rule_id: 7, claimed_from: "manual" });
    const preview = await saveAndCompare(
      { keyword: "テスト魔法", ignoreKeyword: "#1" },
      7,
    );
    expect(rowOf(preview, 1)).toMatchObject({ kept: "manual" });
    expect(held()[0]).toMatchObject({ manual: true, rule_id: null });
  });
});

describe("枝番の局で同じ放送", () => {
  test("枝番に手動予約があれば、本チャンネルは「録らない」(同じ放送を別の局で予約済み)", async () => {
    program(1, "アニメB #1", 5 * HOUR);
    program(2, "アニメB #1", 5 * HOUR, MX_SUB);
    reservation(2, { decided_at: 1 });
    const preview = await saveAndCompare({ keyword: "アニメB" });
    expect(preview.verdicts).toEqual({
      1: { kind: "skip", reason: "simulcast" },
      2: { kind: "reserved", state: "scheduled" },
    });
  });

  test("本チャンネルだけを選んだルールも、枝番の手動予約と同じ放送には立てない", async () => {
    program(1, "アニメB #1", 5 * HOUR);
    program(2, "アニメB #1", 5 * HOUR, MX_SUB);
    reservation(2, { decided_at: 1 });
    const preview = await saveAndCompare({
      keyword: "アニメB",
      serviceIds: String(MX),
    });
    expect(preview.verdicts[1]).toEqual({
      kind: "skip",
      reason: "same-broadcast",
    });
  });
});

describe("同じ回をほかのルールと比べる", () => {
  test("ほかのルールが先の放送を予約していれば、あとの放送は「同じ回」", async () => {
    program(1, "テスト魔法 #5", 5 * HOUR, BS11);
    program(2, "テスト魔法 #5", DAY);
    rule(1, "テスト魔法", { dedupe: true, serviceIds: [BS11] });
    applyRules();
    const preview = await saveAndCompare({
      keyword: "テスト魔法",
      serviceIds: String(MX),
      dedupe: "1",
    });
    expect(preview.verdicts[2]).toEqual({ kind: "skip", reason: "repeat" });
  });

  test("足したルールが先の放送に当たると、ほかのルールのあとの放送は外れる", async () => {
    program(1, "テスト魔法 #5", 5 * HOUR, BS11);
    program(2, "テスト魔法 #5", DAY);
    rule(1, "テスト魔法", { dedupe: true, serviceIds: [MX] });
    applyRules();
    expect(recorded()).toEqual([2]);
    const preview = await saveAndCompare({
      keyword: "テスト魔法",
      serviceIds: String(BS11),
      dedupe: "1",
    });
    expect(preview.verdicts[1]).toEqual({ kind: "record" });
    expect(recorded()).toEqual([1]);
  });
});

describe("人が取り消した放送", () => {
  test("ルールより後に取り消した回は、保存すると引き取るので「録る」。同じ回の再放送は録らない", async () => {
    program(1, "テスト魔法 #1", 5 * HOUR);
    program(2, "テスト魔法 #1", DAY, BS11);
    rule(7, "テスト魔法", { decidedAt: 1, dedupe: true });
    reservation(1, { state: "canceled", canceled_by: "user", decided_at: 2 });
    applyRules();
    expect(recorded()).toEqual([2]);
    const preview = await saveAndCompare(
      { keyword: "テスト魔法", dedupe: "1" },
      7,
    );
    expect(preview.verdicts).toEqual({
      1: { kind: "record", declined: true },
      2: { kind: "skip", reason: "repeat" },
    });
  });

  test("取り消しは放送で当てる。event_id が変わった同じ放送も、取り消しより後のルールなら録る", async () => {
    program(3, "テスト魔法 #1", 5 * HOUR);
    // 取り消した行は、番組表から消えた古い event_id を指している
    reservation(1, {
      service_id: MX,
      name: "テスト魔法 #1",
      start_at: base + 5 * HOUR,
      end_at: base + 6 * HOUR,
      state: "canceled",
      canceled_by: "user",
      decided_at: 2,
    });
    rule(7, "テスト魔法", { decidedAt: 1 });
    applyRules();
    expect(recorded()).toEqual([]);
    const preview = await saveAndCompare({ keyword: "テスト魔法" }, 7);
    expect(preview.verdicts[3]).toEqual({ kind: "record", declined: true });
  });

  test("システムの取り消しの行があると予約は立たない。下見も「録らない」", async () => {
    program(1, "テスト魔法 #1", 5 * HOUR);
    reservation(1, { state: "canceled", canceled_by: "system" });
    const preview = await saveAndCompare({ keyword: "テスト魔法" });
    expect(preview.verdicts[1]).toEqual({ kind: "skip", reason: "canceled" });
  });
});

describe("当てない番組", () => {
  test("復号できない局は当てず、前に立てた予約は引っ込む", async () => {
    program(1, "テスト魔法 #1", 5 * HOUR, CABLE_4K);
    program(2, "テスト魔法 #1", 8 * HOUR);
    rule(7, "テスト魔法");
    reservation(1, { manual: false, rule_id: 7 });
    const preview = await saveAndCompare({ keyword: "テスト魔法" }, 7);
    expect(preview.verdicts[1]).toEqual({
      kind: "skip",
      reason: "undecodable",
    });
    expect(recorded()).toEqual([2]);
  });

  test("止めてあるルールは、保存しても止めたままなので「録らない」(止めてあるルール)", async () => {
    program(1, "テスト魔法 #1", 5 * HOUR);
    rule(7, "テスト魔法", { enabled: false });
    const preview = await saveAndCompare({ keyword: "テスト魔法" }, 7);
    expect(preview.verdicts[1]).toEqual({ kind: "skip", reason: "paused" });
    expect(recorded()).toEqual([]);
  });

  test("コピー禁止の番組は「録らない」。予約は立つが録る数には入れない", async () => {
    program(1, "テスト魔法 #1", 5 * HOUR);
    orm()
      .update(programs)
      .set({ copy_never: true })
      .where(eq(programs.id, 1))
      .run();
    const preview = await saveAndCompare({ keyword: "テスト魔法" });
    expect(preview.verdicts[1]).toEqual({
      kind: "skip",
      reason: "copy-never",
    });
  });
});

/**
 * **下見の控え (`rule-preview.generationOf`) は、番組表か局が変わったら作り直す。** 古い当たりで答えない。
 * 番組表は件数・`updated_at` の合計・ID の合計で、局は下見と判定が読む列で見分ける
 */
describe("下見の控え", () => {
  const verdicts = async (ids: number[]) =>
    (await previewFor(draftRule(form({ keyword: "テスト魔法" }))!, { ids }))
      .verdicts;
  // ほかのルールの当たりも控えるので、保存してあるルールを 1 本置く (下見のたびに控えから読む)
  beforeEach(() => rule(1, "テスト魔法", { serviceIds: [BS11] }));

  test("番組が増えたら (件数)", async () => {
    program(1, "テスト魔法 #1", 5 * HOUR);
    expect(await verdicts([1])).toEqual({ 1: { kind: "record" } });
    program(2, "テスト魔法 #2", 8 * HOUR);
    expect(await verdicts([1, 2])).toEqual({
      1: { kind: "record" },
      2: { kind: "record" },
    });
  });

  test("番組が書き換わったら (updated_at)", async () => {
    program(1, "テスト魔法 #1", 5 * HOUR);
    expect(await verdicts([1])).toEqual({ 1: { kind: "record" } });
    orm()
      .update(programs)
      .set({ name: "別の番組 #1", updated_at: base + 1 })
      .where(eq(programs.id, 1))
      .run();
    expect(await verdicts([1])).toEqual({
      1: { kind: "skip", reason: "keyword" },
    });
  });

  test("件数と updated_at が同じまま別の番組に入れ替わったら (ID)", async () => {
    program(1, "テスト魔法 #1", 5 * HOUR);
    expect(await verdicts([1])).toEqual({ 1: { kind: "record" } });
    orm().delete(programs).where(eq(programs.id, 1)).run();
    program(3, "テスト魔法 #3", 8 * HOUR);
    // 件数 (1) と updated_at の合計は同じで、ID の合計だけが変わる
    expect(await verdicts([3])).toEqual({ 3: { kind: "record" } });
  });

  test("局を隠したら (局の列)", async () => {
    program(1, "テスト魔法 #1", 5 * HOUR);
    expect(await verdicts([1])).toEqual({ 1: { kind: "record" } });
    orm()
      .update(services)
      .set({ hidden: true })
      .where(eq(services.id, MX))
      .run();
    expect(await verdicts([1])).toEqual({
      1: { kind: "skip", reason: "hidden" },
    });
  });

  test("ほかのルールの条件を直したら、そのルールの当たりを作り直す", async () => {
    program(1, "テスト魔法 #5", 5 * HOUR, BS11);
    program(2, "テスト魔法 #5", DAY);
    orm()
      .update(ruleTable)
      .set({ dedupe: true })
      .where(eq(ruleTable.id, 1))
      .run();
    const onMx = async () =>
      (
        await previewFor(
          draftRule(
            form({
              keyword: "テスト魔法",
              serviceIds: String(MX),
              dedupe: "1",
            }),
          )!,
          { ids: [2] },
        )
      ).verdicts;
    // ルール 1 が BS11 の先の放送を録るので、MX の回は同じ回の 2 回目
    expect(await onMx()).toEqual({ 2: { kind: "skip", reason: "repeat" } });
    // ルール 1 が当たらなくなれば、MX の回がいちばん早い放送
    orm()
      .update(ruleTable)
      .set({ keyword: "当たらない語" })
      .where(eq(ruleTable.id, 1))
      .run();
    expect(await onMx()).toEqual({ 2: { kind: "record" } });
  });
});

describe("planRules", () => {
  /** いまの DB で当て直しの答えを出す。`hits` は並べ替えて渡せる */
  function planNow(
    order: (hits: ReturnType<typeof matchRules>) => unknown[] = (h) => h,
  ) {
    const at = now();
    const rules = orm()
      .select()
      .from(ruleTable)
      .where(eq(ruleTable.enabled, true))
      .orderBy(ruleTable.id)
      .all();
    const hits = matchRules(
      rules.map(compile),
      upcomingPrograms(at),
      paidAllowed(),
    );
    return planRules({
      at,
      rules,
      hits: order(hits) as typeof hits,
      ...loadPlanState(at),
    });
  }
  const summary = (plan: ReturnType<typeof planNow>) => ({
    wanted: [...plan.wanted].map(([id, w]) => [id, w.rule.id, w.action]).sort(),
    passed: [...plan.passed.keys()].sort(),
  });

  test("番組の並び順に依らない", () => {
    program(1, "アニメB #1", 5 * HOUR);
    program(2, "アニメB #1", 5 * HOUR, MX_SUB);
    program(3, "アニメB #1", DAY, BS11);
    program(4, "アニメB #2", 2 * DAY);
    rule(1, "アニメB", { dedupe: true });
    const forward = summary(planNow());
    expect(summary(planNow((hits) => [...hits].reverse()))).toEqual(forward);
    expect(forward.wanted.map((w) => w[0])).toEqual([1, 4]);
  });

  test("予約の行き先は、受け持つルール → 番組表に無い・タイトルが空 → 猶予の内 → 引き取る前に戻す → 消す の順", () => {
    // 1: 受け持つルールがある。2: 番組表に無い。3: タイトルが空。4: 猶予の内。5: 引き取った取り消し。6: ほか
    program(1, "テスト魔法 #1", 5 * HOUR);
    program(3, "", 5 * HOUR);
    program(4, "別の番組 #4", 30 * 60 * 1000);
    program(5, "別の番組 #5", 5 * HOUR);
    program(6, "別の番組 #6", 5 * HOUR);
    rule(7, "テスト魔法");
    for (const id of [1, 2, 3, 4, 6])
      reservation(id, { manual: false, rule_id: 7 });
    reservation(5, {
      manual: false,
      rule_id: 7,
      claimed_from: "canceled",
      decided_at: 0,
    });
    const plan = planNow();
    const fates = Object.fromEntries(
      [...plan.fates.values()].map(({ reservation: r, fate }) => [
        r.program_id,
        fate,
      ]),
    );
    expect(fates).toMatchObject({
      1: { kind: "own" },
      2: { kind: "keep", why: "unlisted" },
      3: { kind: "keep", why: "untitled" },
      4: { kind: "keep", why: "grace" },
      5: { kind: "return", to: "canceled" },
      6: { kind: "drop" },
    });
  });
});

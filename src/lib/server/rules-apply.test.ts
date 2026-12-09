import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";

import type { ChannelType } from "../types";

/**
 * ルールを番組表に当て直して、予約をそろえるところ。
 *
 * **足すだけではない。** 番組表は放送直前まで書き換わるので、条件から外れた予約を
 * 引っ込めるところまで含めて 1 つの動き。ただし手違いで消すほうが余分に録るより
 * 高くつくので、迷う場面では残す。その線引きをここで見る。
 */
const { config } = await import("./config");
config.dbPath = join(mkdtempSync(join(tmpdir(), "denpa-rules-")), "denpa.db");

const { now, orm } = await import("./db");
const { placeServices } = await import("./fake-channels");
const { shareKey } = await import("./agent-channels");
const { applyRules, keepsReservation, previewSkips, RULE_RETRACT_GRACE } =
  await import("./rules");
const {
  deletedRecordings,
  programs,
  recordedHistory,
  recordings,
  reservations: reservationTable,
  rules: ruleTable,
  services,
} = await import("./schema");

const SERVICE = 3239123608;
const HOUR = 60 * 60 * 1000;

function clear(): void {
  orm().delete(recordings).run();
  orm().delete(deletedRecordings).run();
  orm().delete(recordedHistory).run();
  orm().delete(reservationTable).run();
  orm().delete(programs).run();
  orm().delete(ruleTable).run();
  orm().delete(services).run();
}

/*
 * **置いたものは持って帰る。** `--isolate` を付けずに動かすとファイルをまたいで DB の接続が
 * 1 つになり (`db.database`)、行を残すと隣のファイルの「まだ空のはず」が崩れる
 */
afterAll(clear);

/**
 * 番組を置く基準の時刻。**`reset()` のたびに 1 回だけ読む。**
 *
 * 番組ごとに `now()` を読んでいた頃は、枝番の 2 本を続けて置いた拍子にミリ秒を
 * 跨ぐと開始時刻が 1ms ずれ、**「同じ放送」に見えなくなって**いた。
 * 寄せの判定が時刻ちょうどの一致なので、10 回に 1 回ほど落ちる。
 */
let base = now();

function reset(): void {
  base = now();
  clear();
  sub(SERVICE, "TOKYO MX1");
}

/** 局を 1 つ置く (置き直し)。MX の枝番も同じ物理チャンネルに入る */
function sub(
  id: number,
  name: string,
  channel = "T16",
  type: ChannelType = "GR",
): void {
  orm().delete(services).where(eq(services.id, id)).run();
  orm()
    .insert(services)
    .values({
      id,
      service_id: id % 100000,
      network_id: 32391,
      name,
      type,
      service_type: 1,
      updated_at: now(),
    })
    .run();
  placeServices([{ id, channel }]);
}

/** 局を指定して番組を 1 つ置く (置き直し)。既定は 3 時間後から (猶予の外) */
function on(
  serviceId: number,
  id: number,
  name: string,
  startsIn = 3 * HOUR,
): void {
  const start = base + startsIn;
  orm().delete(programs).where(eq(programs.id, id)).run();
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
      updated_at: now(),
    })
    .run();
}

/** 番組を 1 つ置く。既定は 3 時間後から (猶予の外) */
function program(id: number, name: string, startsIn = 3 * HOUR): void {
  on(SERVICE, id, name, startsIn);
}

function rule(
  id: number,
  keyword: string,
  enabled = true,
  priority = 1,
  dedupe = false,
  skipEarlier = false,
): void {
  orm().delete(ruleTable).where(eq(ruleTable.id, id)).run();
  orm()
    .insert(ruleTable)
    .values({
      id,
      name: keyword,
      keyword,
      search_fields: "name",
      enabled,
      priority,
      dedupe,
      skip_earlier: skipEarlier,
      created_at: now(),
    })
    .run();
}

const priorityOf = (programId: number): number | undefined =>
  orm()
    .select({ priority: reservationTable.priority })
    .from(reservationTable)
    .where(eq(reservationTable.program_id, programId))
    .get()?.priority;

const reservations = () =>
  orm()
    .select({
      program_id: reservationTable.program_id,
      rule_id: reservationTable.rule_id,
      state: reservationTable.state,
    })
    .from(reservationTable)
    .orderBy(reservationTable.program_id)
    .all();

describe("ルールを当て直す", () => {
  test("当たる番組に予約が立つ", () => {
    reset();
    rule(1, "無職転生");
    program(10, "無職転生Ⅲ #6");
    program(11, "まったく別の番組");

    expect(applyRules()).toEqual({
      created: 1,
      dropped: 0,
      moved: 0,
      repriced: 0,
      claimed: 0,
      returned: 0,
    });
    expect(reservations()).toEqual([
      { program_id: 10, rule_id: 1, state: "scheduled" },
    ]);
  });

  /**
   * **優先度はルールが持つもの。もう立っている予約にも当て直す。**
   *
   * 予約は `INSERT OR IGNORE` で立てるので、当て直していなかった頃は
   * **作った日の優先度のまま**だった。上げても効くのは次に立つ予約からで、
   * いま競合している予約はいくら上げても負けたまま。実機で、優先度 2 に
   * 上げたルールの予約が優先度 1 の裏番組に負け続けていた (予約の側は
   * 3 件とも 1 のままだった)
   */
  test("ルールの優先度を変えると、もう立っている予約にも効く", () => {
    reset();
    rule(1, "無職転生");
    program(10, "無職転生Ⅲ #6");
    applyRules();
    expect(priorityOf(10)).toBe(1);

    rule(1, "無職転生", true, 2);
    expect(applyRules()).toEqual({
      created: 0,
      dropped: 0,
      moved: 0,
      repriced: 1,
      claimed: 0,
      returned: 0,
    });
    expect(priorityOf(10)).toBe(2);

    // 変わっていなければ触らない
    expect(applyRules()).toEqual({
      created: 0,
      dropped: 0,
      moved: 0,
      repriced: 0,
      claimed: 0,
      returned: 0,
    });
  });

  /*
   * **取り消しではなく削除。** 取り消しは*人が押したこと*の記録で、ルールは
   * 二度と作り直さない (INSERT OR IGNORE)。番組表が動いただけのものを取り消しに
   * すると、条件に戻ってきても永久に予約が立たなくなる
   */
  test("条件から外れた予約は消す。取り消しにはしない", () => {
    reset();
    rule(1, "無職転生");
    program(10, "無職転生Ⅲ #6");
    applyRules();

    // 番組表が書き換わって、名前が変わった
    program(10, "(番組の差し替え) 特別番組");

    expect(applyRules()).toMatchObject({ dropped: 1 });
    expect(reservations()).toEqual([]);
  });

  test("人が取り消した予約は作り直さない", () => {
    reset();
    rule(1, "無職転生");
    program(10, "無職転生Ⅲ #6");
    applyRules();
    orm()
      .update(reservationTable)
      .set({ state: "canceled" })
      .where(eq(reservationTable.program_id, 10))
      .run();

    expect(applyRules()).toMatchObject({ created: 0, dropped: 0 });
    expect(reservations()).toEqual([
      { program_id: 10, rule_id: 1, state: "canceled" },
    ]);
  });

  test("手動の予約は触らない", () => {
    reset();
    program(10, "手で入れた番組");
    orm()
      .insert(reservationTable)
      .values({
        program_id: 10,
        rule_id: null,
        service_id: SERVICE,
        name: "手で入れた番組",
        start_at: now() + 3 * HOUR,
        end_at: now() + 4 * HOUR,
        manual: true,
        created_at: now(),
        updated_at: now(),
      })
      .run();

    expect(applyRules()).toMatchObject({ dropped: 0 });
    expect(reservations()).toHaveLength(1);
  });

  test("録り始めた予約は触らない", () => {
    reset();
    rule(1, "無職転生");
    program(10, "無職転生Ⅲ #6");
    applyRules();
    orm()
      .update(reservationTable)
      .set({ started_at: now() })
      .where(eq(reservationTable.program_id, 10))
      .run();
    program(10, "差し替え");

    expect(applyRules()).toMatchObject({ dropped: 0 });
    expect(reservations()).toHaveLength(1);
  });

  /*
   * 番組が消えているのは「条件から外れた」のか「まだ読めていない」のか
   * 区別が付かない。実機では番組表の取り込みが 1 チャンネルずつなので、
   * 途中の状態を何度も見ることになる
   */
  test("番組表からその番組ごと消えているだけなら残す", () => {
    reset();
    rule(1, "無職転生");
    program(10, "無職転生Ⅲ #6");
    applyRules();
    orm().delete(programs).where(eq(programs.id, 10)).run();

    expect(applyRules()).toMatchObject({ dropped: 0 });
    expect(reservations()).toHaveLength(1);
  });

  /*
   * 番組表は基本 (タイトル) と詳細 (番組内容) の 2 つの表に分かれて流れてくる。
   * 詳細しか読めていない番組はタイトルが空で、キーワードには当たりようがない。
   * 実機では 23,000 件のうち 11,000 件がこの状態だった
   */
  test("タイトルが空の番組では判断しない", () => {
    reset();
    rule(1, "無職転生");
    program(10, "無職転生Ⅲ #6");
    applyRules();
    program(10, "");

    expect(applyRules()).toMatchObject({ dropped: 0 });
    expect(reservations()).toHaveLength(1);
  });

  test("もうすぐ始まるものは、条件から外れても引っ込めない", () => {
    reset();
    rule(1, "無職転生");
    program(10, "無職転生Ⅲ #6", 10 * 60 * 1000);
    applyRules();
    // 放送直前の書き換えで条件から外れた
    program(10, "急な差し替え", 10 * 60 * 1000);

    expect(applyRules()).toMatchObject({ dropped: 0 });
    expect(reservations()).toHaveLength(1);
  });

  test("ルールを止めたぶんは、直前でも引っ込める", () => {
    reset();
    rule(1, "無職転生");
    program(10, "無職転生Ⅲ #6", 10 * 60 * 1000);
    applyRules();
    rule(1, "無職転生", false);

    expect(applyRules()).toMatchObject({ dropped: 1 });
    expect(reservations()).toEqual([]);
  });

  test("別のルールが引き取ったら付け替える", () => {
    reset();
    rule(1, "無職転生");
    rule(2, "Ⅲ");
    program(10, "無職転生Ⅲ #6");
    applyRules();
    expect(reservations()).toEqual([
      { program_id: 10, rule_id: 1, state: "scheduled" },
    ]);

    // 1 を消した。2 がまだ当たるので、予約は残る
    orm().delete(ruleTable).where(eq(ruleTable.id, 1)).run();

    expect(applyRules()).toMatchObject({ dropped: 0, moved: 1 });
    expect(reservations()).toEqual([
      { program_id: 10, rule_id: 2, state: "scheduled" },
    ]);
  });

  test("引き取り手が無ければ消える", () => {
    reset();
    rule(1, "無職転生");
    program(10, "無職転生Ⅲ #6");
    applyRules();
    orm().delete(ruleTable).where(eq(ruleTable.id, 1)).run();

    expect(applyRules()).toMatchObject({ dropped: 1 });
    expect(reservations()).toEqual([]);
  });

  /*
   * 足したばかりのルールは他の予約を外せないので、範囲を絞れる。
   * 実機ではルール 318 本 × これから放送される番組 25,608 件を回すことになる
   */
  test("ルールを 1 本だけ当てるときは、足すだけで消さない", () => {
    reset();
    rule(1, "無職転生");
    program(10, "無職転生Ⅲ #6");
    program(11, "さよならララ #6");
    applyRules();

    // 2 を足した。1 の予約には触らない (このとき 1 は当てにも行かない)
    rule(2, "さよならララ");

    expect(applyRules({ rule: 2 })).toEqual({
      created: 1,
      dropped: 0,
      moved: 0,
      repriced: 0,
      claimed: 0,
      returned: 0,
    });
    expect(reservations()).toEqual([
      { program_id: 10, rule_id: 1, state: "scheduled" },
      { program_id: 11, rule_id: 2, state: "scheduled" },
    ]);
  });
});

/**
 * **枝番の局に同じ番組が載っているとき。**
 *
 * 局は分割放送のために枝番を持っていて (TOKYO MX なら 23608 / 23609、名前まで
 * どちらも「TOKYO MX1」)、**分割していない間は同じ回が両方に載る**。素通しに
 * していた実機では同じ回が 2 本録れ、さらに 2 つのエンコードが同じ名前のファイルへ
 * 同時に書いて中身まで壊れた。
 */
describe("同じ放送は 1 本だけ", () => {
  const MX2 = 3239123610;

  test("枝番の小さいほうだけ録る", () => {
    reset();
    // 23609 は MX1 の枝番。名前まで同じで、同じ回が載っている
    sub(SERVICE + 1, "TOKYO MX1");
    rule(1, "幼女戦記");
    on(SERVICE, 10, "幼女戦記Ⅱ #5「貧乏籤」");
    on(SERVICE + 1, 11, "幼女戦記Ⅱ #5「貧乏籤」");

    expect(applyRules()).toMatchObject({ created: 1 });
    expect(reservations()).toEqual([
      { program_id: 10, rule_id: 1, state: "scheduled" },
    ]);
  });

  test("番組表に載る順が逆でも同じ答え", () => {
    reset();
    sub(SERVICE + 1, "TOKYO MX1");
    rule(1, "幼女戦記");
    // 枝番の大きいほうを先に見る並び (id が小さいほうが先に出る)
    on(SERVICE + 1, 10, "幼女戦記Ⅱ #5「貧乏籤」");
    on(SERVICE, 11, "幼女戦記Ⅱ #5「貧乏籤」");

    expect(applyRules()).toMatchObject({ created: 1 });
    expect(reservations()).toEqual([
      { program_id: 11, rule_id: 1, state: "scheduled" },
    ]);
  });

  test("中身が違えば両方録る", () => {
    reset();
    // 分割している時間。MX1 と MX2 で別の番組を流している
    sub(MX2, "TOKYO MX2");
    rule(1, "幼女戦記");
    on(SERVICE, 10, "幼女戦記Ⅱ #5「貧乏籤」");
    on(MX2, 11, "幼女戦記Ⅱ 一挙放送");

    expect(applyRules()).toMatchObject({ created: 2 });
    expect(reservations()).toHaveLength(2);
  });

  test("時刻が違えば別の放送", () => {
    reset();
    rule(1, "幼女戦記");
    on(SERVICE, 10, "幼女戦記Ⅱ #5「貧乏籤」");
    // 同じ局の再放送。名前もチャンネルも同じだが、時刻が違う
    on(SERVICE, 11, "幼女戦記Ⅱ #5「貧乏籤」", 27 * HOUR);

    expect(applyRules()).toMatchObject({ created: 2 });
  });

  test("別のチャンネルなら両方録る", () => {
    reset();
    // 系列局の同時ネット。チューナーも別なので、どちらも録れる
    sub(3273801040, "テレビ愛知", "T23");
    rule(1, "幼女戦記");
    on(SERVICE, 10, "幼女戦記Ⅱ #5「貧乏籤」");
    on(3273801040, 11, "幼女戦記Ⅱ #5「貧乏籤」");

    expect(applyRules()).toMatchObject({ created: 2 });
  });

  /*
   * 延長は枝番ごとに別々のタイミングで届く (EIT p/f は局ごと)。終了時刻まで
   * キーに入れると、片方だけ動いた回が「別の放送」に見えて両方立つ
   */
  test("終了時刻だけ違う枝番の組は 1 本だけ", () => {
    reset();
    sub(SERVICE + 1, "TOKYO MX1");
    rule(1, "幼女戦記");
    on(SERVICE, 10, "幼女戦記Ⅱ #5「貧乏籤」");
    on(SERVICE + 1, 11, "幼女戦記Ⅱ #5「貧乏籤」");
    // 23609 側にだけ延長が先に届いた
    orm()
      .update(programs)
      .set({ end_at: base + 4 * HOUR + 30 * 60 * 1000 })
      .where(eq(programs.id, 11))
      .run();

    expect(applyRules()).toMatchObject({ created: 1 });
    expect(reservations()).toEqual([
      { program_id: 10, rule_id: 1, state: "scheduled" },
    ]);
  });
});

/**
 * **取り消しは放送単位で効く。**
 *
 * 取り消しの記録は番組の id (局 + event_id) に付いているので、`INSERT OR IGNORE`
 * だけでは id が変わるケースをすり抜ける。実機で「取り消したはずの回が録れた」として
 * 出たのは枝番違い (取り消していないほうの枝番に立つ) と event_id の変更
 * (局が送り直して番組の行が別 id になる)。どちらも物理チャンネル・タイトル・開始時刻は
 * 変わらないので、そこで当てる (`canceledBroadcasts`)。
 */
describe("取り消した放送には立てない", () => {
  const MIN = 60 * 1000;

  /** 人が押した取り消し (reservations.cancel と同じ形式) */
  function cancel(programId: number): void {
    orm()
      .update(reservationTable)
      .set({ state: "canceled", canceled_by: "user" })
      .where(eq(reservationTable.program_id, programId))
      .run();
  }

  test("取り消したあと枝番違いに同じ回が載っても立てない", () => {
    reset();
    sub(SERVICE + 1, "TOKYO MX1");
    rule(1, "幼女戦記");
    // 取り消したときは 23609 側にしか載っていなかった
    on(SERVICE + 1, 11, "幼女戦記Ⅱ #5「貧乏籤」");
    applyRules();
    cancel(11);

    // あとから 23608 側にも載った。本線はこちらに移るが、同じ放送なので立てない
    on(SERVICE, 10, "幼女戦記Ⅱ #5「貧乏籤」");
    expect(applyRules()).toMatchObject({ created: 0 });
    expect(reservations()).toEqual([
      { program_id: 11, rule_id: 1, state: "canceled" },
    ]);
  });

  test("取り消したあと event_id が変わっても立てない", () => {
    reset();
    rule(1, "幼女戦記");
    on(SERVICE, 10, "幼女戦記Ⅱ #5「貧乏籤」");
    applyRules();
    cancel(10);

    // 局が同じ番組を別の event_id で送り直した。番組表の取り込みは重なる行を消して入れ直す
    orm().delete(programs).where(eq(programs.id, 10)).run();
    on(SERVICE, 12, "幼女戦記Ⅱ #5「貧乏籤」");
    expect(applyRules()).toMatchObject({ created: 0 });
    expect(reservations()).toEqual([
      { program_id: 10, rule_id: 1, state: "canceled" },
    ]);
  });

  test("少し繰り下がっただけなら同じ放送", () => {
    reset();
    rule(1, "幼女戦記");
    on(SERVICE, 10, "幼女戦記Ⅱ #5「貧乏籤」");
    applyRules();
    cancel(10);

    orm().delete(programs).where(eq(programs.id, 10)).run();
    on(SERVICE, 12, "幼女戦記Ⅱ #5「貧乏籤」", 3 * HOUR + 5 * MIN);
    expect(applyRules()).toMatchObject({ created: 0 });
  });

  test("10 分以上ずれた別の回 (再放送) は立つ", () => {
    reset();
    rule(1, "幼女戦記");
    on(SERVICE, 10, "幼女戦記Ⅱ #5「貧乏籤」");
    applyRules();
    cancel(10);

    on(SERVICE, 13, "幼女戦記Ⅱ #5「貧乏籤」", 3 * HOUR + 30 * MIN);
    expect(applyRules()).toMatchObject({ created: 1 });
    expect(reservations()).toEqual([
      { program_id: 10, rule_id: 1, state: "canceled" },
      { program_id: 13, rule_id: 1, state: "scheduled" },
    ]);
  });

  test("手動で立てて取り消した回にも、ルールは立てない", () => {
    reset();
    rule(1, "幼女戦記");
    on(SERVICE, 10, "幼女戦記Ⅱ #5「貧乏籤」");
    orm()
      .insert(reservationTable)
      .values({
        program_id: 10,
        rule_id: null,
        service_id: SERVICE,
        name: "幼女戦記Ⅱ #5「貧乏籤」",
        start_at: base + 3 * HOUR,
        end_at: base + 4 * HOUR,
        manual: true,
        state: "canceled",
        created_at: now(),
        updated_at: now(),
      })
      .run();

    orm().delete(programs).where(eq(programs.id, 10)).run();
    on(SERVICE, 12, "幼女戦記Ⅱ #5「貧乏籤」");
    expect(applyRules()).toMatchObject({ created: 0 });
  });

  test("局ごと消えた取り消しは数えない (戻ったなら録る)", () => {
    reset();
    sub(3273801040, "テレビ愛知", "T23");
    rule(1, "幼女戦記");
    on(3273801040, 20, "幼女戦記Ⅱ #5「貧乏籤」");
    applyRules();
    // 局が選局できなくなった。システムが予約を取り消し (epg.clearBelongings)、局の行ごと消す
    orm()
      .update(reservationTable)
      .set({ state: "canceled", canceled_by: "system" })
      .where(eq(reservationTable.program_id, 20))
      .run();
    orm().delete(programs).where(eq(programs.id, 20)).run();
    orm().delete(services).where(eq(services.id, 3273801040)).run();

    // 局が戻ってきた
    sub(3273801040, "テレビ愛知", "T23");
    on(3273801040, 21, "幼女戦記Ⅱ #5「貧乏籤」");
    expect(applyRules()).toMatchObject({ created: 1 });
  });
});

/**
 * **同じ回は最初の放送だけ** (ルールの `dedupe`)。判定そのものは `episode.test.ts` で見ていて、
 * ここではそれが予約にどう効くか (立てない・引っ込める・録ったものを数える) を見る
 */
describe("同じ回は最初の放送だけ録る", () => {
  const BS11 = 400211;
  const DAY = 24 * HOUR;

  function withBs(): void {
    reset();
    sub(BS11, "BS11", "BS09_0", "BS");
  }

  test("いちばん早い放送だけ予約し、局を替えた再放送には立てない", () => {
    withBs();
    rule(1, "テストアニメ", true, 1, true);
    program(10, "[新]テストアニメ #1「はじまり」");
    on(BS11, 11, "テストアニメ #1「はじまり」", DAY);
    program(12, "テストアニメ #2「つづき」", 7 * DAY);

    expect(applyRules()).toMatchObject({ created: 2 });
    expect(reservations().map((r) => r.program_id)).toEqual([10, 12]);
  });

  test("入れていないルール (列を足す前のもの) は全部録る", () => {
    withBs();
    rule(1, "テストアニメ");
    program(10, "テストアニメ #1");
    on(BS11, 11, "テストアニメ #1", DAY);

    applyRules();
    expect(reservations().map((r) => r.program_id)).toEqual([10, 11]);
  });

  test("同じ時刻の同時放送は字幕のある衛星を録る", () => {
    withBs();
    rule(1, "テストアニメ", true, 1, true);
    program(10, "テストアニメ #1");
    on(BS11, 11, "テストアニメ #1[字]");

    applyRules();
    expect(reservations().map((r) => r.program_id)).toEqual([11]);
  });

  test("入れた後は、もう立っている再放送の予約を引っ込める", () => {
    withBs();
    rule(1, "テストアニメ");
    program(10, "テストアニメ #1");
    on(BS11, 11, "テストアニメ #1", DAY);
    applyRules();

    rule(1, "テストアニメ", true, 1, true);
    expect(applyRules()).toMatchObject({ dropped: 1 });
    expect(reservations().map((r) => r.program_id)).toEqual([10]);
  });

  test("最初の放送を録ったあと、再放送が繰り上がって録れることはない", () => {
    withBs();
    rule(1, "テストアニメ", true, 1, true);
    // 最初の放送はもう終わっていて、録画が残っている
    orm()
      .insert(recordings)
      .values({
        service_id: SERVICE,
        service_name: "TOKYO MX1",
        name: "[新]テストアニメ #1「はじまり」",
        start_at: base - DAY,
        end_at: base - DAY + HOUR,
        finished_at: base - DAY + HOUR,
        created_at: now(),
        updated_at: now(),
      })
      .run();
    on(BS11, 11, "テストアニメ #1「はじまり」", DAY);

    expect(applyRules()).toMatchObject({ created: 0 });
  });

  test("失敗してから消した回は録ってある回にせず、再放送を録る", () => {
    withBs();
    rule(1, "テストアニメ", true, 1, true);
    orm()
      .insert(recordings)
      .values({
        service_id: SERVICE,
        service_name: "TOKYO MX1",
        name: "[新]テストアニメ #1「はじまり」",
        start_at: base - DAY,
        end_at: base - DAY + HOUR,
        finished_at: base - DAY + HOUR,
        error: "チューナーが切れました",
        deleted_at: base - HOUR,
        deleted_reason: "手動削除",
        created_at: now(),
        updated_at: now(),
      })
      .run();
    on(BS11, 11, "テストアニメ #1「はじまり」", DAY);

    applyRules();
    expect(reservations().map((r) => r.program_id)).toEqual([11]);
  });

  test("録れてから消した回は、行を消したあとも控えから録ってある回として見る", () => {
    withBs();
    rule(1, "テストアニメ", true, 1, true);
    orm()
      .insert(deletedRecordings)
      .values({
        id: 1,
        service_name: "TOKYO MX1",
        name: "[新]テストアニメ #1「はじまり」",
        start_at: base - 20 * DAY,
        length_ms: HOUR,
      })
      .run();
    on(BS11, 11, "テストアニメ #1「はじまり」", DAY);

    expect(applyRules()).toMatchObject({ created: 0 });
  });

  test("タイトルに話数が無くても、録画の概要の話数で録った回を見つける", () => {
    withBs();
    rule(1, "薬屋のひとりごと", true, 1, true);
    orm()
      .insert(recordings)
      .values({
        service_id: SERVICE,
        service_name: "日テレ1",
        name: "薬屋のひとりごと FRIDAY ANIME NIGHT[字][デ]",
        description: "第18話「月下の花」",
        start_at: base - DAY,
        end_at: base - DAY + HOUR,
        finished_at: base - DAY + HOUR,
        created_at: now(),
        updated_at: now(),
      })
      .run();
    on(BS11, 11, "アニメ 薬屋のひとりごと");
    on(BS11, 12, "アニメ 薬屋のひとりごと", 7 * DAY);
    orm()
      .update(programs)
      .set({ description: "#18「月下の花」" })
      .where(eq(programs.id, 11))
      .run();
    orm()
      .update(programs)
      .set({ description: "#19「蝉の声」" })
      .where(eq(programs.id, 12))
      .run();

    applyRules();
    expect(reservations().map((r) => r.program_id)).toEqual([12]);
  });

  test("最初の放送がチューナー不足で弾かれていたら、次の放送も予約する", () => {
    withBs();
    rule(1, "テストアニメ", true, 1, true);
    program(10, "テストアニメ #1");
    on(BS11, 11, "テストアニメ #1", DAY);
    applyRules();
    expect(reservations().map((r) => r.program_id)).toEqual([10]);

    orm()
      .update(reservationTable)
      .set({ state: "conflict" })
      .where(eq(reservationTable.program_id, 10))
      .run();
    applyRules();
    expect(reservations()).toEqual([
      { program_id: 10, rule_id: 1, state: "conflict" },
      { program_id: 11, rule_id: 1, state: "scheduled" },
    ]);
  });

  /* コピー禁止の放送は録らない (`format.COPY_NEVER_REASON`)。弾かれたのと同じで、禁止でない次の放送を録る */
  test("最初の放送がコピー禁止なら、次の放送も予約する", () => {
    withBs();
    rule(1, "テストアニメ", true, 1, true);
    program(10, "テストアニメ #1");
    orm()
      .update(programs)
      .set({ copy_never: true })
      .where(eq(programs.id, 10))
      .run();
    on(BS11, 11, "テストアニメ #1", DAY);

    applyRules();
    // 禁止の放送にも予約は立つ (「録画しない」と理由を出すため。`scheduler.resolveConflicts`)
    expect(reservations().map((r) => r.program_id)).toEqual([10, 11]);
  });

  test("取り合いが解消したら次の放送は引っ込める。直前 (猶予の内) なら残す", () => {
    withBs();
    rule(1, "テストアニメ", true, 1, true);
    program(10, "テストアニメ #1");
    on(BS11, 11, "テストアニメ #1", DAY);
    // #2 は最初の放送も次の放送も直前 (猶予の内)
    on(BS11, 12, "テストアニメ #2", 10 * 60 * 1000);
    on(SERVICE, 13, "テストアニメ #2", 30 * 60 * 1000);
    applyRules();
    expect(reservations().map((r) => r.program_id)).toEqual([10, 12]);

    // 最初の放送がどちらも弾かれた → 次の放送も立つ
    orm().update(reservationTable).set({ state: "conflict" }).run();
    applyRules();
    expect(reservations().map((r) => r.program_id)).toEqual([10, 11, 12, 13]);

    // 取り合いが解消した。翌日の再放送 (11) は引っ込め、直前の 13 は録っておく
    orm().update(reservationTable).set({ state: "scheduled" }).run();
    expect(applyRules()).toMatchObject({ dropped: 1 });
    expect(reservations().map((r) => r.program_id)).toEqual([10, 12, 13]);
  });

  test("外した再放送でも、入れていない別のルールが当たっていればそちらで録る", () => {
    withBs();
    rule(1, "テストアニメ", true, 1, true);
    rule(2, "テストアニメ");
    program(10, "テストアニメ #1");
    on(BS11, 11, "テストアニメ #1", DAY);

    applyRules();
    expect(reservations()).toEqual([
      { program_id: 10, rule_id: 1, state: "scheduled" },
      { program_id: 11, rule_id: 2, state: "scheduled" },
    ]);
  });

  test("最初の放送を入れていないルールが持っていても、再放送は録らない", () => {
    withBs();
    // 最初の放送 (10) は先に当たるルール 1 (入れていない。MX だけ) が持つ。再放送 (11) にはルール 2 だけが当たる
    rule(1, "テストアニメ");
    orm()
      .update(ruleTable)
      .set({ service_ids: [SERVICE] })
      .where(eq(ruleTable.id, 1))
      .run();
    rule(2, "テストアニメ", true, 1, true);
    program(10, "テストアニメ #1");
    on(BS11, 11, "テストアニメ #1", DAY);

    applyRules();
    expect(reservations()).toEqual([
      { program_id: 10, rule_id: 1, state: "scheduled" },
    ]);
  });

  /** 下見に渡す形式 (`countPreview` が引くのと同じ列) */
  function hit(id: number, serviceId: number, type: string, channel: string) {
    const row = orm().select().from(programs).where(eq(programs.id, id)).get()!;
    // 下見が読む共有のキー (エージェントとそのチャンネルの組。`agent-channels.shareKey`)
    const key = orm()
      .select({ key: shareKey() })
      .from(services)
      .where(eq(services.id, serviceId))
      .get()?.key;
    expect(key).toContain(channel);
    return {
      ...row,
      service_type: type,
      service_channel: key!,
      service_name: String(serviceId),
    };
  }

  // 保存してあるルール (列を足す前の 0) を開いたとき。取り消し (0) と同じ時刻なので取り消しが勝つ
  test("下見: 人が取り消した放送は最初の放送に選ばず、次の放送を録ると出す", () => {
    withBs();
    rule(1, "テストアニメ", true, 1, true);
    program(10, "テストアニメ #1");
    on(BS11, 11, "テストアニメ #1", DAY);
    applyRules();
    orm()
      .update(reservationTable)
      .set({ state: "canceled", canceled_by: "user" })
      .where(eq(reservationTable.program_id, 10))
      .run();
    applyRules();
    expect(reservations().map((r) => [r.program_id, r.state])).toEqual([
      [10, "canceled"],
      [11, "scheduled"],
    ]);

    const skips = previewSkips(
      [hit(10, SERVICE, "GR", "T16"), hit(11, BS11, "BS", "BS09_0")],
      now(),
      { dedupe: true, skip_earlier: false },
      { decided_at: 0 },
    );
    expect(skips.has(11)).toBe(false);
  });

  test("下見: 手動と、有効なルールの猶予の内の予約は引っ込めないので「録らない」を出さない", () => {
    const at = now();
    const later = at + RULE_RETRACT_GRACE + HOUR;
    const soon = at + 10 * 60 * 1000;
    const on = (rule: number) => rule === 1;
    expect(
      keepsReservation(
        { manual: false, start_at: later, rule_id: 1, retimed_at: null },
        at,
        on,
      ),
    ).toBe(false);
    expect(
      keepsReservation(
        { manual: true, start_at: later, rule_id: null, retimed_at: null },
        at,
        on,
      ),
    ).toBe(true);
    expect(
      keepsReservation(
        { manual: false, start_at: soon, rule_id: 1, retimed_at: null },
        at,
        on,
      ),
    ).toBe(true);
    // 録っている間に放送時刻が動いて移した予約は、猶予の外でも引っ込めない (`recorder.moveReservation`)
    expect(
      keepsReservation(
        { manual: false, start_at: later, rule_id: 1, retimed_at: at },
        at,
        on,
      ),
    ).toBe(true);
  });

  test("下見: 止めた・消したルールの予約は、猶予の内でも引っ込める (`applyRules` と同じ)", () => {
    const at = now();
    const soon = at + 10 * 60 * 1000;
    const on = (rule: number) => rule === 1;
    expect(
      keepsReservation(
        { manual: false, start_at: soon, rule_id: 2, retimed_at: null },
        at,
        on,
      ),
    ).toBe(false);
    expect(
      keepsReservation(
        { manual: false, start_at: soon, rule_id: null, retimed_at: null },
        at,
        on,
      ),
    ).toBe(false);
  });

  describe("話数の無い局 (実機の tvk)", () => {
    const TVK = 3273901048;
    const BS_ASAHI = 400151;
    const WORK = "弱気MAX令嬢なのに、辣腕婚約者様の賭けに乗ってしまった";
    const BLURB =
      "モブ悪役令嬢なのに、溺愛が止まらない…！？シリーズ累計120万部、「小説家になろう」発の大人気悪役令嬢系溺愛ラブコメディが、待望のTVアニメ化決定！";

    function setup(): void {
      reset();
      sub(TVK, "tvk1", "T18");
      sub(BS_ASAHI, "BS朝日1", "BS01_0", "BS");
      rule(1, "弱気MAX令嬢", true, 1, true);
    }

    function setDescription(id: number, description: string): void {
      orm()
        .update(programs)
        .set({ description })
        .where(eq(programs.id, id))
        .run();
    }

    /** 下見 (`rule-preview.ts`) が使う「録らない」。MX と tvk (と、あれば BS朝日) を渡す */
    const preview = (withBs = false) =>
      previewSkips(
        [
          hit(10, SERVICE, "GR", "T16"),
          ...(withBs ? [hit(11, BS_ASAHI, "BS", "BS01_0")] : []),
          hit(12, TVK, "GR", "T18"),
        ],
        now(),
        { dedupe: true, skip_earlier: false },
      );

    test("BS朝日と同じ時刻に話数の無いまま流れる tvk は、MX の回とみて予約しない。下見も同じ", () => {
      setup();
      program(10, `${WORK}　＃7`);
      on(BS_ASAHI, 11, `アニメA・${WORK}　＃7`, 4 * HOUR);
      on(TVK, 12, WORK, 4 * HOUR);
      setDescription(12, BLURB);

      applyRules();
      expect(reservations().map((r) => r.program_id)).toEqual([10]);
      expect(preview(true).get(12)?.kind).toBe("repeat");
    });

    test("番組表が更新されて tvk の概要に話数が入れば、当て直しで予約を引っ込める", () => {
      setup();
      program(10, `${WORK}　＃7`);
      on(TVK, 12, WORK, DAY);
      setDescription(12, BLURB);
      applyRules();
      expect(reservations().map((r) => r.program_id)).toEqual([10, 12]);
      expect(preview().has(12)).toBe(false);

      // 番組表を取り込み直したあとの当て直し (`epg.settle`) と同じ
      setDescription(12, `＃７\n${BLURB}`);
      expect(applyRules()).toMatchObject({ dropped: 1 });
      expect(reservations().map((r) => r.program_id)).toEqual([10]);
      expect(preview().get(12)?.kind).toBe("repeat");
    });
  });
});

/**
 * **EPGStation から引き継いだ録画の履歴** (`schema.recordedHistory`)。録画の行は無くても、
 * 「同じ回は最初の放送だけ」は録ったことのある回として見る。読み方は `episode.test.ts`
 */
describe("引き継いだ録画の履歴", () => {
  function history(name: string, endsAgo: number, id = 1): void {
    orm()
      .insert(recordedHistory)
      .values({
        name,
        service_name: "TOKYO MX1",
        end_at: base - endsAgo,
        source: `epgstation:${id}`,
      })
      .run();
  }

  test("履歴にある回は予約しない。二期の同じ話数は予約する", () => {
    reset();
    rule(1, "テストアニメ", true, 1, true);
    // 何か月も前に EPGStation で録ったもの。録画の行を読む期間 (30 日) より昔でも見る
    history("テストアニメ #2", 120 * 24 * HOUR);
    program(10, "テストアニメ #2");
    program(11, "テストアニメ 第2期 #2", 24 * HOUR);

    applyRules();
    expect(reservations().map((r) => r.program_id)).toEqual([11]);
  });

  test("「同じ回は最初の放送だけ」を切ったルールは履歴を見ない", () => {
    reset();
    rule(1, "テストアニメ");
    history("テストアニメ #2", 24 * HOUR);
    program(10, "テストアニメ #2");

    applyRules();
    expect(reservations().map((r) => r.program_id)).toEqual([10]);
  });
});

/**
 * **前の回は録らない** (ルールの `skip_earlier`)。判定そのものは `episode.test.ts` で見ていて、
 * ここではスイッチの有無と、予約・録画・履歴を相手にするところを見る
 */
describe("前の回は録らない", () => {
  const DAY = 24 * HOUR;

  test("予約した 4 話のあとに流れる 1〜3 話は予約しない", () => {
    reset();
    rule(1, "テストアニメ", true, 1, false, true);
    program(4, "テストアニメ #4");
    program(1, "テストアニメ #1", DAY);
    program(2, "テストアニメ #2", DAY + HOUR);
    program(3, "テストアニメ #3", DAY + 2 * HOUR);

    applyRules();
    expect(reservations().map((r) => r.program_id)).toEqual([4]);
  });

  test("スイッチを切っていれば全部予約する", () => {
    reset();
    rule(1, "テストアニメ");
    program(4, "テストアニメ #4");
    program(1, "テストアニメ #1", DAY);

    applyRules();
    expect(reservations().map((r) => r.program_id)).toEqual([1, 4]);
  });

  test("外したものは、スイッチを入れていない別のルールが受け持つ", () => {
    reset();
    rule(1, "テストアニメ", true, 1, false, true);
    rule(2, "テスト");
    program(4, "テストアニメ #4");
    program(1, "テストアニメ #1", DAY);

    applyRules();
    expect(reservations().map((r) => [r.program_id, r.rule_id])).toEqual([
      [1, 2],
      [4, 1],
    ]);
  });

  test("録った回・引き継いだ履歴も相手にする。話数の読めない回と二期は予約する", () => {
    reset();
    rule(1, "テストアニメ", true, 1, false, true);
    orm()
      .insert(recordedHistory)
      .values({
        name: "テストアニメ #4",
        end_at: base - DAY,
        source: "epgstation:1",
      })
      .run();
    program(1, "テストアニメ #1");
    program(2, "テストアニメ 第2期 #1", HOUR);
    program(3, "テストアニメ 特別編", 2 * HOUR);

    applyRules();
    expect(reservations().map((r) => r.program_id)).toEqual([2, 3]);
  });

  test("録った回は期間で切らない: 90 日前に 1 期を録り終えていれば、別の局の 1 期は外し、続きは録る", () => {
    reset();
    sub(400211, "BS11", "BS09_0", "BS");
    rule(1, "テストアニメ", true, 1, false, true);
    for (let n = 1; n <= 12; n++) {
      const at = base - 90 * DAY + n * HOUR;
      orm()
        .insert(recordings)
        .values({
          service_id: SERVICE,
          service_name: "TOKYO MX1",
          name: `テストアニメ #${n}`,
          series: "テストアニメ",
          start_at: at,
          end_at: at + HOUR,
          finished_at: at + HOUR,
          // 観て消したものも、行が残っている間は数える
          deleted_at: n === 12 ? base - DAY : null,
          created_at: now(),
          updated_at: now(),
        })
        .run();
    }
    on(400211, 5, "テストアニメ #5");
    program(13, "テストアニメ #13", DAY);
    program(21, "テストアニメ 第2期 #1", 2 * DAY);

    applyRules();
    expect(reservations().map((r) => r.program_id)).toEqual([13, 21]);
  });

  test("行を消した録画も、控えが残っている間は前の回の相手にする", () => {
    reset();
    sub(400211, "BS11", "BS09_0", "BS");
    rule(1, "テストアニメ", true, 1, false, true);
    orm()
      .insert(deletedRecordings)
      .values({
        id: 1,
        service_name: "TOKYO MX1",
        name: "テストアニメ #12",
        series: "テストアニメ",
        start_at: base - 90 * DAY,
        length_ms: HOUR,
      })
      .run();
    on(400211, 5, "テストアニメ #5");
    program(13, "テストアニメ #13", DAY);

    applyRules();
    expect(reservations().map((r) => r.program_id)).toEqual([13]);
  });

  test("録画の列が決め方を変える前の名前でも引く (枠の名前つき・回のタイトルつき・学んだ先頭)", () => {
    for (const series of [
      "アニメ　テストアニメ　回のタイトル",
      "テストアニメ　回のタイトル",
      "テストアニメ",
    ]) {
      reset();
      rule(1, "テストアニメ", true, 1, false, true);
      const at = base - 30 * DAY;
      orm()
        .insert(recordings)
        .values({
          service_id: SERVICE,
          service_name: "TOKYO MX1",
          name: "アニメ　テストアニメ　回のタイトル #4",
          series,
          start_at: at,
          end_at: at + HOUR,
          finished_at: at + HOUR,
          created_at: now(),
          updated_at: now(),
        })
        .run();
      program(1, "アニメ　テストアニメ　回のタイトル #1");
      program(5, "アニメ　テストアニメ　回のタイトル #5", HOUR);

      applyRules();
      expect(reservations().map((r) => r.program_id)).toEqual([5]);
    }
  });

  test("録らない放送は相手にしない: 6 話がコピー禁止なら、そのあとの別の局の 5 話は外さない", () => {
    reset();
    sub(400211, "BS11", "BS09_0", "BS");
    rule(1, "テストアニメ", true, 1, false, true);
    program(6, "テストアニメ #6");
    orm()
      .update(programs)
      .set({ copy_never: true })
      .where(eq(programs.id, 6))
      .run();
    on(400211, 5, "テストアニメ #5", DAY);

    applyRules();
    expect(reservations().map((r) => r.program_id)).toContain(5);
  });

  test("下見も同じところを通り、理由は「前の回」", () => {
    reset();
    rule(1, "テストアニメ", true, 1, false, true);
    program(4, "テストアニメ #4");
    program(1, "テストアニメ #1", DAY);
    applyRules();

    const hit = (id: number) => ({
      ...orm().select().from(programs).where(eq(programs.id, id)).get()!,
      service_type: "GR",
      service_channel: "T16",
      service_name: "TOKYO MX1",
    });
    const skips = previewSkips([hit(4), hit(1)], now(), {
      dedupe: false,
      skip_earlier: true,
    });
    expect([...skips]).toEqual([[1, { kind: "earlier", number: 4 }]]);
    expect(
      previewSkips([hit(4), hit(1)], now(), {
        dedupe: false,
        skip_earlier: false,
      }).size,
    ).toBe(0);
  });
});

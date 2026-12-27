import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";

import type { SaveDeps, SavedComment } from "./jikkyo-save";

/*
 * 録画の実況に足す、同じ回を流した別の局の放送とそのコメント。DB は一時ファイルへ、hub は偽物に差し替える
 */
const { config } = await import("./config");
config.dbPath = join(
  mkdtempSync(join(tmpdir(), "denpa-jikkyo-airings-")),
  "denpa.db",
);
const { orm } = await import("./db");
const { jikkyoSaves, pastAirings, programs, recordings, services } =
  await import("./schema");
const { saveSettings } = await import("./settings");
const { keepAirings, otherAirings } = await import("./jikkyo-airings");
const { advanceSave, KAKOLOG_WAITS, savedFor, scheduleJikkyoSave, TAIL_PAD } =
  await import("./jikkyo-save");

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** 録画した番組 (BS11) の始まり */
const T = Date.UTC(2026, 11, 26, 15, 0, 0);
const FINISHED = T + 30 * MIN + config.endMargin;
const FIRST = FINISHED + TAIL_PAD + KAKOLOG_WAITS[0]!;
const [BS11, MX, MBS, BS_FUJI] = [1, 2, 3, 4] as const;

orm()
  .insert(services)
  .values([
    {
      id: BS11,
      service_id: 211,
      network_id: 4,
      name: "ＢＳ１１",
      type: "BS",
      updated_at: 0,
    },
    {
      id: MX,
      service_id: 23608,
      network_id: 32391,
      name: "ＴＯＫＹＯ　ＭＸ１",
      type: "GR",
      updated_at: 0,
    },
    {
      id: MBS,
      service_id: 2064,
      network_id: 32738,
      name: "ＭＢＳ毎日放送",
      type: "GR",
      updated_at: 0,
    },
    {
      id: BS_FUJI,
      service_id: 181,
      network_id: 4,
      name: "ＢＳフジ",
      type: "BS",
      updated_at: 0,
    },
  ])
  .run();

const NAME = "テスト魔法 #12「さいごの呪文」";
let nextId = 1;

function program(
  service_id: number,
  start_at: number,
  extra: Partial<typeof programs.$inferInsert> = {},
): number {
  const id = nextId++;
  orm()
    .insert(programs)
    .values({
      id,
      event_id: id,
      network_id: 4,
      service_id,
      start_at,
      end_at: start_at + 30 * MIN,
      name: NAME,
      description: "",
      genres: [],
      updated_at: 0,
      ...extra,
    })
    .run();
  return id;
}

function record(extra: Partial<typeof recordings.$inferInsert> = {}) {
  orm()
    .insert(recordings)
    .values({
      id: 1,
      program_id: 9999,
      service_id: BS11,
      service_name: "ＢＳ１１",
      name: NAME,
      start_at: T,
      end_at: T + 30 * MIN,
      finished_at: FINISHED,
      created_at: T,
      updated_at: T,
      ...extra,
    })
    .run();
  return orm().select().from(recordings).where(eq(recordings.id, 1)).get()!;
}

beforeEach(() => {
  orm().delete(jikkyoSaves).run();
  orm().delete(recordings).run();
  orm().delete(programs).run();
  orm().delete(pastAirings).run();
  saveSettings({ jikkyo: true });
});

describe("同じ回を流した別の局を探す", () => {
  test("番組表に残っている放送と、消す前に写した放送から探す", () => {
    program(MX, T - 3 * DAY);
    program(BS_FUJI, T - 2 * HOUR);
    keepAirings(T - DAY, T);
    orm().delete(programs).where(eq(programs.service_id, MX)).run();
    expect(otherAirings(record())).toEqual([
      {
        channel: "jk181",
        station: "ＢＳフジ",
        start_at: T - 2 * HOUR,
        end_at: T - 2 * HOUR + 30 * MIN,
        shift: 2 * HOUR,
      },
      {
        channel: "jk9",
        station: "ＴＯＫＹＯ　ＭＸ１",
        start_at: T - 3 * DAY,
        end_at: T - 3 * DAY + 30 * MIN,
        shift: 3 * DAY,
      },
    ]);
  });

  test("違う回・後の放送・長さの違う放送・同じ実況のチャンネル・系列の地方局・総集編は外す", () => {
    program(MX, T - DAY, { name: "テスト魔法 #11「ひとつ前」" });
    program(MX, T + HOUR);
    program(MX, T - 5 * HOUR, { end_at: T - 4 * HOUR });
    program(BS11, T - 2 * HOUR);
    program(MBS, T - 2 * HOUR);
    program(BS_FUJI, T - HOUR, { description: "これまでを振り返る総集編" });
    expect(otherAirings(record())).toEqual([]);
  });

  test("同じ局で 2 度流れたら、録画に近いほう", () => {
    program(MX, T - 10 * HOUR);
    program(MX, T - 2 * HOUR);
    expect(otherAirings(record()).map((a) => a.shift)).toEqual([2 * HOUR]);
  });

  test("録画の番組より長い放送は、録画の番組の長さまで (その先は次の番組に重なる)", () => {
    program(MX, T - 2 * HOUR, { end_at: T - 2 * HOUR + 33 * MIN });
    expect(otherAirings(record()).map((a) => a.end_at)).toEqual([
      T - 2 * HOUR + 30 * MIN,
    ]);
  });

  test("編の違う 2 つに当たったら、どちらも足さない", () => {
    program(MX, T - 2 * HOUR, { name: "テスト魔法 はじまり編 #12" });
    program(BS_FUJI, T - HOUR, { name: "テスト魔法 おわり編 #12" });
    expect(otherAirings(record({ name: "テスト魔法 #12" }))).toEqual([]);
  });

  test("繰り下がった番組は、番組表の始まりに合わせる", () => {
    program(MX, T - 2 * HOUR);
    const id = program(BS11, T + 20 * MIN);
    expect(
      otherAirings(record({ program_id: id, end_at: T + 50 * MIN })).map(
        (a) => a.shift,
      ),
    ).toEqual([2 * HOUR + 20 * MIN]);
  });

  test("写すのは設定がオンの間だけ。15 日で消す", () => {
    program(MX, T - 3 * DAY);
    saveSettings({ jikkyo: false });
    keepAirings(T, T);
    expect(orm().select().from(pastAirings).all()).toHaveLength(0);
    saveSettings({ jikkyo: true });
    keepAirings(T, T);
    // 回の読めない番組は写さない
    expect(orm().select().from(pastAirings).all()).toHaveLength(1);
    orm().delete(programs).run();
    keepAirings(T, T + 13 * DAY);
    expect(orm().select().from(pastAirings).all()).toHaveLength(0);
  });
});

describe("別の局のコメントを保存する", () => {
  /** 局ごとに、番組の始まりから 1 分後に 1 件書かれた過去ログ */
  function fake(complete: (channel: string) => boolean = () => true) {
    const calls: string[] = [];
    const clock = { now: FIRST };
    const deps: SaveDeps = {
      kakolog: async (channel, from) => {
        calls.push(channel);
        const comments: SavedComment[] = [
          { at: from + MIN, text: channel, src: "hub", official: true },
        ];
        return { comments, complete: complete(channel) };
      },
      now: () => clock.now,
    };
    return { deps, calls, clock };
  }
  const row = () => orm().select().from(jikkyoSaves).get();

  test("自分の局のあとに取り、録画した局の放送時刻に直す", async () => {
    program(MX, T - 2 * HOUR);
    record();
    scheduleJikkyoSave(1, FINISHED);
    const { deps, calls } = fake();
    expect(await advanceSave(row()!, deps)).toBe(1);
    expect(row()).toMatchObject({ kakolog: "complete", others: null });
    expect(row()!.next_at).toBe(FIRST);
    await advanceSave(row()!, deps);
    expect(calls).toEqual(["jk211", "jk9"]);
    expect(row()!.next_at).toBeNull();
    expect(savedFor("jk211", T, T + HOUR)[0]!.others).toEqual([
      { at: T + MIN, text: "jk9", src: "hub", station: "ＴＯＫＹＯ　ＭＸ１" },
    ]);
  });

  test("当たる局が無ければ、自分の局だけで終える", async () => {
    record();
    scheduleJikkyoSave(1, FINISHED);
    const { deps, calls } = fake();
    await advanceSave(row()!, deps);
    expect(calls).toEqual(["jk211"]);
    expect(row()!.next_at).toBeNull();
    expect(row()!.others).not.toBeNull();
  });

  test("別の局だけ取りきれなければ別の局だけ取り直し、最後は取れたぶんを書く。自分の局の結果は変えない", async () => {
    program(MX, T - 2 * HOUR);
    record();
    scheduleJikkyoSave(1, FINISHED);
    const { deps, calls, clock } = fake((channel) => channel !== "jk9");
    for (let n = 0; n < 10 && row()!.next_at !== null; n++) {
      clock.now = Math.max(clock.now, row()!.next_at!);
      await advanceSave(row()!, deps);
    }
    expect(calls).toEqual(["jk211", "jk9", "jk9", "jk9"]);
    expect(row()!.kakolog).toBe("complete");
    expect(savedFor("jk211", T, T + HOUR)[0]!.others).toHaveLength(1);
  });

  test("前に取れたぶんは、あとの取り直しが全部失敗しても残る", async () => {
    program(MX, T - 2 * HOUR);
    record();
    scheduleJikkyoSave(1, FINISHED);
    const { deps, clock } = fake((channel) => channel !== "jk9");
    await advanceSave(row()!, deps);
    await advanceSave(row()!, deps);
    const down: SaveDeps = {
      ...deps,
      kakolog: () => Promise.reject(new Error("届かない")),
    };
    for (let n = 0; n < 10 && row()!.next_at !== null; n++) {
      clock.now = row()!.next_at!;
      await advanceSave(row()!, down);
    }
    expect(row()!.next_at).toBeNull();
    expect(row()!.kakolog).toBe("complete");
    expect(savedFor("jk211", T, T + HOUR)[0]!.others).toHaveLength(1);
  });

  test("別の局を取っている間に設定をオフにしても、保存した自分の局のぶんは残る", async () => {
    program(MX, T - 2 * HOUR);
    record();
    scheduleJikkyoSave(1, FINISHED);
    const { deps } = fake();
    await advanceSave(row()!, deps);
    await advanceSave(row()!, {
      ...deps,
      kakolog: async (...args) => {
        saveSettings({ jikkyo: false });
        return deps.kakolog(...args);
      },
    });
    expect(row()).toMatchObject({
      kakolog: "complete",
      next_at: null,
      others: null,
    });
    expect(savedFor("jk211", T, T + HOUR)[0]!.comments).toHaveLength(1);
  });
});

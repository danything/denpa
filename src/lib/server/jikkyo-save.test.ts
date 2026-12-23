import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";

import type { SaveDeps, SavedComment } from "./jikkyo-save";

/*
 * 録り終えた録画の実況のコメントの保存。DB は一時ファイルへ、hub は偽物に差し替える (外へは繋がない)
 */
const { config } = await import("./config");
config.dbPath = join(
  mkdtempSync(join(tmpdir(), "denpa-jikkyo-save-")),
  "denpa.db",
);
const { orm } = await import("./db");
const { jikkyoSaves, recordings, services } = await import("./schema");
const { saveSettings } = await import("./settings");
const {
  advanceSave,
  covers,
  decodeComments,
  encodeComments,
  HEAD_PAD,
  JIKKYO_SAVE_VERSION,
  KAKOLOG_WAITS,
  nextDue,
  savedFor,
  saveSpan,
  scheduleJikkyoSave,
  TAIL_PAD,
  uniqueComments,
} = await import("./jikkyo-save");

const MIN = 60_000;
const T = Date.UTC(2026, 11, 18, 12, 0, 0);
/** 録り終えた時刻 (番組の終わりと後ろのマージン) */
const FINISHED = T + 30 * MIN + config.endMargin;
/** 1 回目に過去ログを取る時刻 */
const FIRST = FINISHED + TAIL_PAD + KAKOLOG_WAITS[0]!;

orm()
  .insert(services)
  .values([
    {
      id: 7,
      service_id: 1048,
      network_id: 32739,
      name: "ＴＢＳ１",
      type: "GR",
      updated_at: 0,
    },
    {
      id: 8,
      service_id: 231,
      network_id: 4,
      name: "放送大学テレビ",
      type: "BS",
      updated_at: 0,
    },
  ])
  .run();

function addRecording(
  id: number,
  extra: Partial<typeof recordings.$inferInsert> = {},
) {
  orm()
    .insert(recordings)
    .values({
      id,
      service_id: 7,
      name: `録画 ${id}`,
      start_at: T,
      end_at: T + 30 * MIN,
      ts_head: T - 9_000,
      finished_at: FINISHED,
      created_at: T,
      updated_at: T,
      ...extra,
    })
    .run();
}

function row(id: number) {
  return orm()
    .select()
    .from(jikkyoSaves)
    .where(eq(jikkyoSaves.recording_id, id))
    .get();
}

/** 偽の hub。呼ばれた区間を覚える */
function fake(
  kakolog?: (
    from: number,
    to: number,
  ) => { comments: SavedComment[]; complete: boolean },
) {
  const calls: number[][] = [];
  const clock = { now: FIRST };
  const deps: SaveDeps = {
    kakolog: async (_channel, from, to) => {
      calls.push([from, to]);
      return kakolog?.(from, to) ?? { comments: [], complete: true };
    },
    now: () => clock.now,
  };
  return { deps, calls, clock };
}

/** 録画を足して積む */
function schedule(id: number): void {
  addRecording(id);
  scheduleJikkyoSave(id, FINISHED);
}

/** 保存した中身 */
function saved(id: number): SavedComment[] {
  return decodeComments(row(id)!.data!)!;
}

beforeEach(() => {
  orm().delete(jikkyoSaves).run();
  orm().delete(recordings).run();
  saveSettings({ jikkyo: true });
});

describe("積む", () => {
  test("実況のある局の録り終えた録画を積む。過去ログは区間の終わりから 10 分後", () => {
    addRecording(1);
    scheduleJikkyoSave(1, FINISHED);
    const r = row(1)!;
    expect(r.channel).toBe("jk6");
    expect(r.kakolog).toBe("pending");
    expect(r.next_at).toBe(FIRST);
    expect(r.version).toBe(JIKKYO_SAVE_VERSION);
    expect(r.data).toBeNull();
  });

  test("世帯の設定がオフ・実況の無い局・失敗した録画・消した録画は積まない", () => {
    saveSettings({ jikkyo: false });
    addRecording(1);
    scheduleJikkyoSave(1);
    saveSettings({ jikkyo: true });
    addRecording(2, { service_id: 8 });
    scheduleJikkyoSave(2);
    addRecording(3, { error: "理由" });
    scheduleJikkyoSave(3);
    addRecording(4, { deleted_at: FINISHED });
    scheduleJikkyoSave(4);
    expect(orm().select().from(jikkyoSaves).all()).toEqual([]);
  });

  test("区間は先頭と予定の始まりの早いほうから、録り終えた時刻まで。前後に余裕を足す", () => {
    const base = {
      ts_head: T - 9_000,
      record_from: null,
      start_at: T,
      record_to: null,
      end_at: T + 30 * MIN,
      finished_at: FINISHED,
    };
    expect(saveSpan(base)).toEqual({
      from: T - config.startMargin - HEAD_PAD,
      to: FINISHED + TAIL_PAD,
    });
    // 先頭が予定より前・録り終えたのが予定より後 (延長)
    expect(
      saveSpan({
        ...base,
        ts_head: T - 10 * MIN,
        finished_at: FINISHED + 5 * MIN,
      }),
    ).toEqual({
      from: T - 10 * MIN - HEAD_PAD,
      to: FINISHED + 5 * MIN + TAIL_PAD,
    });
    // 途中で止めた録画は、予定の終わりまで延ばさない
    expect(saveSpan({ ...base, finished_at: T + 10 * MIN }).to).toBe(
      T + 10 * MIN + TAIL_PAD,
    );
  });
});

describe("過去ログを取って書く", () => {
  test("区間を取り、同じものを 1 つにして時刻の順に書く", async () => {
    schedule(1);
    const f = fake(() => ({
      comments: [
        { at: T + 3 * MIN, text: "hub", src: "hub" },
        { at: T + 3 * MIN, text: "hub", src: "hub" },
        { at: T + MIN, text: "NX", src: "nx" },
      ],
      complete: true,
    }));
    await advanceSave(row(1)!, f.deps);
    const r = row(1)!;
    expect(f.calls).toEqual([[r.from_at, r.to_at]]);
    expect(r.kakolog).toBe("complete");
    expect(r.next_at).toBeNull();
    expect(saved(1)).toEqual([
      { at: T + MIN, text: "NX", src: "nx" },
      { at: T + 3 * MIN, text: "hub", src: "hub" },
    ]);
    expect(r.count).toBe(2);
  });

  test("長い録画は 6 時間ごとに分けて取る", async () => {
    const end = T + 13 * 60 * MIN;
    addRecording(1, { end_at: end, finished_at: end });
    scheduleJikkyoSave(1, end);
    const f = fake();
    await advanceSave(row(1)!, f.deps);
    expect(f.calls).toHaveLength(3);
    const r = row(1)!;
    expect(f.calls[0]![0]).toBe(r.from_at);
    expect(f.calls.at(-1)![1]).toBe(r.to_at);
  });

  test("止めたら、残りの区間は hub に取りに行かない", async () => {
    const end = T + 13 * 60 * MIN;
    addRecording(1, { end_at: end, finished_at: end });
    scheduleJikkyoSave(1, end);
    const abort = new AbortController();
    const signals: (AbortSignal | undefined)[] = [];
    const f = fake();
    const kakolog = f.deps.kakolog;
    f.deps.kakolog = (channel, from, to, signal) => {
      signals.push(signal);
      abort.abort();
      return kakolog(channel, from, to, signal);
    };
    await advanceSave(row(1)!, f.deps, abort.signal);
    expect(f.calls).toHaveLength(1);
    expect(signals).toEqual([abort.signal]);
    expect(row(1)!.kakolog).toBe("pending");
  });

  test("取りきれなければ区間の終わりから 10 分・30 分・2 時間・6 時間の 4 回まで。足りなければ取れたぶんを partial で", async () => {
    schedule(1);
    let n = 0;
    const f = fake(() => {
      n++;
      if (n === 2) throw new Error("HTTP 503");
      return {
        comments: [{ at: T + n * MIN, text: `回 ${n}`, src: "nx" }],
        complete: false,
      };
    });
    for (let i = 1; i < KAKOLOG_WAITS.length; i++) {
      f.clock.now = row(1)!.next_at!;
      await advanceSave(row(1)!, f.deps);
      expect(row(1)!.kakolog).toBe("pending");
      expect(row(1)!.next_at).toBe(FINISHED + TAIL_PAD + KAKOLOG_WAITS[i]!);
      expect(row(1)!.data).toBeNull();
    }
    f.clock.now = row(1)!.next_at!;
    await advanceSave(row(1)!, f.deps);
    const r = row(1)!;
    expect(r.kakolog).toBe("partial");
    expect(r.next_at).toBeNull();
    expect(saved(1)).toEqual([{ at: T + 4 * MIN, text: "回 4", src: "nx" }]);
  });

  test("取っている間に録画を消したら書かず、行も捨てる", async () => {
    schedule(1);
    const f = fake(() => {
      orm()
        .update(recordings)
        .set({ deleted_at: FINISHED })
        .where(eq(recordings.id, 1))
        .run();
      return { comments: [{ at: T, text: "x", src: "nx" }], complete: true };
    });
    await advanceSave(row(1)!, f.deps);
    expect(row(1)).toBeUndefined();
  });

  test("世帯の設定をオフにしたら、hub に取りに行かずに取り消す (まだ何も保存していなければ行ごと)", async () => {
    schedule(1);
    saveSettings({ jikkyo: false });
    const f = fake();
    await advanceSave(row(1)!, f.deps);
    expect(f.calls).toEqual([]);
    expect(row(1)).toBeUndefined();
  });

  test("止めたら、取ったものを書かず、試したことに数えない", async () => {
    schedule(1);
    const abort = new AbortController();
    const f = fake(() => {
      abort.abort();
      return { comments: [{ at: T, text: "x", src: "nx" }], complete: true };
    });
    await advanceSave(row(1)!, f.deps, abort.signal);
    const r = row(1)!;
    expect(r.kakolog).toBe("pending");
    expect(r.attempts).toBe(0);
    expect(r.data).toBeNull();
  });

  test("期限の来た行だけを、早い順に選ぶ", () => {
    addRecording(1, { finished_at: FINISHED + MIN });
    scheduleJikkyoSave(1, FINISHED + MIN);
    schedule(2);
    expect(nextDue(FIRST - 1)).toBeUndefined();
    expect(nextDue(FIRST + MIN)?.recording_id).toBe(2);
  });
});

describe("合わせ方と形式", () => {
  test("同じ時刻・同じ本文のものは先に来たほうを残し、時刻の順に並べる", () => {
    expect(
      uniqueComments([
        { at: 10, text: "a", src: "nx" },
        { at: 10, text: "a", src: "hub" },
        { at: 5, text: "b", src: "hub" },
      ]),
    ).toEqual([
      { at: 5, text: "b", src: "hub" },
      { at: 10, text: "a", src: "nx" },
    ]);
  });

  test("zstd で縮めて戻せる。壊れていれば null", () => {
    const list: SavedComment[] = [
      { at: 1, text: "わこつ", src: "nx" },
      { at: 2, text: "赤", mail: "red", src: "hub" },
    ];
    expect(decodeComments(encodeComments(list))).toEqual(list);
    expect(decodeComments(new Uint8Array([1, 2, 3]))).toBeNull();
  });

  test("区間を合わせて覆うか", () => {
    expect(covers([{ from: 0, to: 10 }], 2, 8)).toBe(true);
    expect(
      covers(
        [
          { from: 5, to: 10 },
          { from: 0, to: 6 },
        ],
        0,
        10,
      ),
    ).toBe(true);
    expect(covers([{ from: 0, to: 5 }], 0, 10)).toBe(false);
    expect(covers([], 0, 10)).toBe(false);
  });

  test("観る側は、その局の重なる保存を読む", async () => {
    schedule(1);
    // まだ何も書いていない
    expect(savedFor("jk6", T, T + MIN)).toMatchObject([
      { kakolog: "pending", comments: [] },
    ]);
    const comments = [{ at: T, text: "x", src: "nx" }];
    await advanceSave(row(1)!, fake(() => ({ comments, complete: true })).deps);
    expect(savedFor("jk6", T, T + MIN)).toMatchObject([
      { kakolog: "complete", comments },
    ]);
    expect(savedFor("jk1", T, T + MIN)).toEqual([]);
    expect(savedFor("jk6", FINISHED + 10 * MIN, FINISHED + 20 * MIN)).toEqual(
      [],
    );
  });
});

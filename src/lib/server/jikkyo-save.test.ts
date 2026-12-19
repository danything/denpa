import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";

import type { SaveDeps, SavedComment } from "./jikkyo-save";

/*
 * 録り終えた録画の実況のコメントの保存。DB は一時ファイルへ、公式と hub は偽物に差し替える (外へは繋がない)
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
  mergeComments,
  nextDue,
  OFFICIAL_DELAY,
  OFFICIAL_RETRY,
  OFFICIAL_TRIES,
  savedFor,
  saveSpan,
  scheduleJikkyoSave,
  SEGMENT_SETTLE,
  TAIL_PAD,
} = await import("./jikkyo-save");
type PastResult = Awaited<ReturnType<SaveDeps["official"]>>;

const MIN = 60_000;
const T = Date.UTC(2026, 11, 18, 12, 0, 0);
/** 録り終えた時刻 (番組の終わりと後ろのマージン) */
const FINISHED = T + 30 * MIN + config.endMargin;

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

/** 偽の公式と hub。呼ばれた区間を覚える */
function fake(
  opts: {
    official?: (from: number, to: number) => PastResult | Promise<PastResult>;
    kakolog?: (
      from: number,
      to: number,
    ) => { comments: SavedComment[]; complete: boolean };
    now?: number;
  } = {},
) {
  const calls = { official: [] as number[][], kakolog: [] as number[][] };
  const clock = { now: opts.now ?? FINISHED + OFFICIAL_DELAY };
  const deps: SaveDeps = {
    official: async (_channel, from, to) => {
      calls.official.push([from, to]);
      return (
        opts.official?.(from, to) ?? {
          kind: "read",
          chats: [],
          from,
          to,
          packed: 0,
          start: false,
          failed: false,
          timedOut: false,
          malformed: 0,
        }
      );
    },
    kakolog: async (_channel, from, to) => {
      calls.kakolog.push([from, to]);
      return opts.kakolog?.(from, to) ?? { comments: [], complete: true };
    },
    now: () => clock.now,
  };
  return { deps, calls, clock };
}

/** 公式から読めた結果 */
function read(
  from: number,
  to: number,
  chats: { at: number; text: string }[],
): PastResult {
  return {
    kind: "read",
    chats: chats.map((c, i) => ({
      id: `m${i}`,
      at: c.at,
      text: c.text,
      mail: "naka medium white",
      own: false,
    })),
    from,
    to,
    packed: 1,
    start: false,
    failed: false,
    timedOut: false,
    malformed: 0,
  };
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
  test("実況のある局の録り終えた録画を、公式の段から積む", () => {
    addRecording(1);
    scheduleJikkyoSave(1, FINISHED);
    const r = row(1)!;
    expect(r.channel).toBe("jk6");
    expect(r.official).toBe("pending");
    expect(r.kakolog).toBe("pending");
    expect(r.next_at).toBe(FINISHED + OFFICIAL_DELAY);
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

describe("公式の段", () => {
  test("閉じたセグメントまでを読み、読めた区間と公式のコメントを書く。過去ログは録り終えて 10 分後", async () => {
    addRecording(1);
    scheduleJikkyoSave(1, FINISHED);
    const r = row(1)!;
    const f = fake({
      official: (from, to) =>
        read(from, to, [
          { at: T + 60_000, text: "わこつ" },
          { at: T + 61_000, text: "  " },
        ]),
    });
    await advanceSave(r, f.deps);
    const end = f.clock.now - SEGMENT_SETTLE;
    expect(f.calls.official).toEqual([[r.from_at, end]]);
    const after = row(1)!;
    expect(after.official).toBe("complete");
    expect(after.official_from).toBe(r.from_at);
    expect(after.official_to).toBe(end);
    // 過去ログは区間の終わりから 10 分たってから
    expect(after.next_at).toBe(after.to_at + KAKOLOG_WAITS[0]!);
    expect(after.attempts).toBe(0);
    // 空のコメントは保存しない。既定の流し方は mail に書かない
    expect(saved(1)).toEqual([
      { at: T + 60_000, text: "わこつ", src: "official" },
    ]);
  });

  test("4:00 の替わり目で切れたら、読めた区間だけを partial で書く", async () => {
    addRecording(1);
    scheduleJikkyoSave(1, FINISHED);
    const r = row(1)!;
    const cut = T + 10 * MIN;
    const f = fake({
      official: (_from, to) => read(cut, to, [{ at: cut + MIN, text: "後" }]),
    });
    await advanceSave(r, f.deps);
    const after = row(1)!;
    expect(after.official).toBe("partial");
    expect(after.official_from).toBe(cut);
  });

  test("連携していなければ unlinked、追い出されたら none にして過去ログの段へ", async () => {
    addRecording(1);
    addRecording(2);
    scheduleJikkyoSave(1, FINISHED);
    scheduleJikkyoSave(2, FINISHED);
    await advanceSave(
      row(1)!,
      fake({ official: () => ({ kind: "unlinked" }) }).deps,
    );
    await advanceSave(
      row(2)!,
      fake({ official: () => ({ kind: "kicked" }) }).deps,
    );
    expect(row(1)!.official).toBe("unlinked");
    expect(row(2)!.official).toBe("none");
    expect(row(2)!.next_at).toBe(FINISHED + TAIL_PAD + KAKOLOG_WAITS[0]!);
  });

  test(`接続が上限まで開いていれば ${OFFICIAL_RETRY / MIN} 分ごとに試し、${OFFICIAL_TRIES} 回で none`, async () => {
    addRecording(1);
    scheduleJikkyoSave(1, FINISHED);
    const f = fake({ official: () => ({ kind: "busy" }) });
    for (let i = 1; i < OFFICIAL_TRIES; i++) {
      await advanceSave(row(1)!, f.deps);
      expect(row(1)!.official).toBe("pending");
      expect(row(1)!.attempts).toBe(i);
      expect(row(1)!.next_at).toBe(f.clock.now + OFFICIAL_RETRY);
      f.clock.now += OFFICIAL_RETRY;
    }
    await advanceSave(row(1)!, f.deps);
    expect(row(1)!.official).toBe("none");
    expect(f.calls.official).toHaveLength(OFFICIAL_TRIES);
  });

  test(`例外で終わっても 1 回に数え、${OFFICIAL_TRIES} 回で none にして過去ログの段へ`, async () => {
    addRecording(1);
    scheduleJikkyoSave(1, FINISHED);
    const f = fake({
      official: () => {
        throw new Error("壊れた返事");
      },
    });
    for (let i = 1; i < OFFICIAL_TRIES; i++) {
      await advanceSave(row(1)!, f.deps);
      expect(row(1)!.official).toBe("pending");
      expect(row(1)!.attempts).toBe(i);
      expect(row(1)!.next_at).toBe(f.clock.now + OFFICIAL_RETRY);
    }
    await advanceSave(row(1)!, f.deps);
    const r = row(1)!;
    expect(r.official).toBe("none");
    expect(r.attempts).toBe(0);
    expect(r.next_at).toBe(r.to_at + KAKOLOG_WAITS[0]!);
  });

  test("止めたことで例外になった段は、試したことに数えない", async () => {
    addRecording(1);
    scheduleJikkyoSave(1, FINISHED);
    const abort = new AbortController();
    const f = fake({
      official: () => {
        abort.abort();
        throw new Error("止めました");
      },
    });
    await advanceSave(row(1)!, f.deps, abort.signal);
    const r = row(1)!;
    expect(r.official).toBe("pending");
    expect(r.attempts).toBe(0);
    expect(r.next_at).toBe(FINISHED + OFFICIAL_DELAY);
  });

  test(`途中で読めなくなったら ${OFFICIAL_TRIES} 回まで読み直し、最後の回は読めたところまでを書く`, async () => {
    addRecording(1);
    scheduleJikkyoSave(1, FINISHED);
    const cut = T + 10 * MIN;
    const f = fake({
      official: (_from, to) => ({
        ...read(cut, to, [{ at: T + 20 * MIN, text: "途中から" }]),
        failed: true,
      }),
    });
    for (let i = 1; i < OFFICIAL_TRIES; i++) {
      await advanceSave(row(1)!, f.deps);
      const r = row(1)!;
      expect(r.official).toBe("pending");
      expect(r.attempts).toBe(i);
      expect(r.next_at).toBe(f.clock.now + OFFICIAL_RETRY);
      expect(r.data).toBeNull();
      f.clock.now += OFFICIAL_RETRY;
    }
    await advanceSave(row(1)!, f.deps);
    const r = row(1)!;
    expect(r.official).toBe("partial");
    expect(r.official_from).toBe(cut);
    expect(saved(1)).toEqual([
      { at: T + 20 * MIN, text: "途中から", src: "official" },
    ]);
  });

  test("区間がまるごと前の番組 (4:00 より前) にあれば、繋がずに none", async () => {
    addRecording(1);
    scheduleJikkyoSave(1, FINISHED);
    // 次の日の 21:00 (日本時間)。いまの番組は 4:00 から
    const f = fake({ now: FINISHED + 24 * 60 * MIN });
    await advanceSave(row(1)!, f.deps);
    expect(f.calls.official).toEqual([]);
    const r = row(1)!;
    expect(r.official).toBe("none");
    expect(r.official_from).toBeNull();
    expect(r.next_at).toBe(f.clock.now);
  });

  test("全体の上限を過ぎて止めたら読み直さず、読めたところまでを partial で書く", async () => {
    addRecording(1);
    scheduleJikkyoSave(1, FINISHED);
    const cut = T + 10 * MIN;
    const f = fake({
      official: (_from, to) => ({
        ...read(cut, to, [{ at: T + 20 * MIN, text: "途中から" }]),
        timedOut: true,
      }),
    });
    await advanceSave(row(1)!, f.deps);
    const r = row(1)!;
    expect(f.calls.official).toHaveLength(1);
    expect(r.official).toBe("partial");
    expect(r.official_from).toBe(cut);
    expect(r.next_at).toBe(r.to_at + KAKOLOG_WAITS[0]!);
  });

  test("1 件も読めなければ、読めた区間を書かずに none (過去ログの nicolive を残す)。読み取れないメッセージがあれば形式の警告を出す", async () => {
    addRecording(1);
    addRecording(2);
    scheduleJikkyoSave(1, FINISHED);
    scheduleJikkyoSave(2, FINISHED);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    // 形式が変わって、読めたメッセージがどれもコメントにならない
    await advanceSave(row(1)!, fake().deps);
    expect(warn).toHaveBeenCalledTimes(0);
    await advanceSave(
      row(2)!,
      fake({
        official: (from, to) => ({ ...read(from, to, []), malformed: 3 }),
      }).deps,
    );
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
    for (const id of [1, 2]) {
      const r = row(id)!;
      expect(r.official).toBe("none");
      expect(r.official_from).toBeNull();
      expect(r.official_to).toBeNull();
    }
  });

  test("読み取れないメッセージがあれば、公式のコメントは保存し、読めた区間は書かずに partial (過去ログの nicolive を残す)", async () => {
    addRecording(1);
    scheduleJikkyoSave(1, FINISHED);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const f = fake({
      official: (from, to) => ({
        ...read(from, to, [{ at: T + MIN, text: "公式" }]),
        malformed: 2,
      }),
    });
    await advanceSave(row(1)!, f.deps);
    warn.mockRestore();
    const r = row(1)!;
    expect(r.official).toBe("partial");
    expect(r.official_from).toBeNull();
    expect(r.official_to).toBeNull();
    expect(saved(1)).toEqual([{ at: T + MIN, text: "公式", src: "official" }]);
  });

  test("読んでいる間に録画を消したら書かず、行も捨てる", async () => {
    addRecording(1);
    scheduleJikkyoSave(1, FINISHED);
    const f = fake({
      official: (from, to) => {
        orm()
          .update(recordings)
          .set({ deleted_at: FINISHED })
          .where(eq(recordings.id, 1))
          .run();
        return read(from, to, [{ at: T, text: "x" }]);
      },
    });
    await advanceSave(row(1)!, f.deps);
    expect(row(1)).toBeUndefined();
  });

  test("読んでいる間に世帯の設定をオフにしたら、何も書かずに取り消す (まだ何も保存していなければ行ごと)", async () => {
    addRecording(1);
    scheduleJikkyoSave(1, FINISHED);
    const f = fake({
      official: (from, to) => {
        saveSettings({ jikkyo: false });
        return read(from, to, [{ at: T, text: "x" }]);
      },
    });
    await advanceSave(row(1)!, f.deps);
    expect(row(1)).toBeUndefined();
  });
});

describe("過去ログの段", () => {
  /** 公式の段を終えた行 */
  async function afterOfficial(
    id: number,
    official: PastResult | null = null,
  ): Promise<void> {
    addRecording(id);
    scheduleJikkyoSave(id, FINISHED);
    await advanceSave(
      row(id)!,
      fake({ official: (from, to) => official ?? read(from, to, []) }).deps,
    );
  }

  test("6 時間ごとに分けて取り、公式で埋めた区間の nicolive を捨てて合わせる", async () => {
    await afterOfficial(
      1,
      read(T, T + 20 * MIN, [{ at: T + MIN, text: "公式" }]),
    );
    const f = fake({
      now: FINISHED + TAIL_PAD + KAKOLOG_WAITS[0]!,
      kakolog: () => ({
        comments: [
          { at: T + MIN, text: "公式", src: "nicolive" },
          { at: T + 2 * MIN, text: "取り込み", src: "nicolive" },
          // 公式で埋めていない区間の取り込みは残す
          { at: T - 30_000, text: "前", src: "nicolive" },
          { at: T + 3 * MIN, text: "hub", src: "hub" },
          { at: T + 3 * MIN, text: "hub", src: "hub" },
        ],
        complete: true,
      }),
    });
    await advanceSave(row(1)!, f.deps);
    const r = row(1)!;
    expect(f.calls.kakolog).toEqual([[r.from_at, r.to_at]]);
    expect(r.kakolog).toBe("complete");
    expect(r.next_at).toBeNull();
    expect(saved(1)).toEqual([
      { at: T - 30_000, text: "前", src: "nicolive" },
      { at: T + MIN, text: "公式", src: "official" },
      { at: T + 3 * MIN, text: "hub", src: "hub" },
    ]);
    expect(r.count).toBe(3);
  });

  test("保存した中身を戻せなければ、公式から読めた区間も無いものとして合わせる (nicolive を捨てない)", async () => {
    await afterOfficial(
      1,
      read(T, T + 20 * MIN, [{ at: T + MIN, text: "公式" }]),
    );
    orm()
      .update(jikkyoSaves)
      .set({ data: Buffer.from([1, 2, 3]) })
      .where(eq(jikkyoSaves.recording_id, 1))
      .run();
    const f = fake({
      kakolog: () => ({
        comments: [{ at: T + 2 * MIN, text: "取り込み", src: "nicolive" }],
        complete: true,
      }),
    });
    await advanceSave(row(1)!, f.deps);
    expect(saved(1)).toEqual([
      { at: T + 2 * MIN, text: "取り込み", src: "nicolive" },
    ]);
    const r = row(1)!;
    expect(r.official).toBe("none");
    expect(r.official_from).toBeNull();
    expect(r.official_to).toBeNull();
  });

  test("長い録画は 6 時間ごとに分けて取る", async () => {
    addRecording(1, {
      end_at: T + 13 * 60 * MIN,
      finished_at: T + 13 * 60 * MIN,
    });
    scheduleJikkyoSave(1, T + 13 * 60 * MIN);
    await advanceSave(
      row(1)!,
      fake({ official: () => ({ kind: "unlinked" }) }).deps,
    );
    const f = fake();
    await advanceSave(row(1)!, f.deps);
    expect(f.calls.kakolog).toHaveLength(3);
    const r = row(1)!;
    expect(f.calls.kakolog[0]![0]).toBe(r.from_at);
    expect(f.calls.kakolog.at(-1)![1]).toBe(r.to_at);
  });

  test("止めたら、残りの区間は hub に取りに行かない", async () => {
    addRecording(1, {
      end_at: T + 13 * 60 * MIN,
      finished_at: T + 13 * 60 * MIN,
    });
    scheduleJikkyoSave(1, T + 13 * 60 * MIN);
    await advanceSave(
      row(1)!,
      fake({ official: () => ({ kind: "unlinked" }) }).deps,
    );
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
    expect(f.calls.kakolog).toHaveLength(1);
    expect(signals).toEqual([abort.signal]);
    expect(row(1)!.kakolog).toBe("pending");
  });

  test("取りきれなければ区間の終わりから 10 分・30 分・2 時間・6 時間の 4 回まで。足りなければ取れたぶんを partial で", async () => {
    await afterOfficial(1);
    let n = 0;
    const f = fake({
      kakolog: () => {
        n++;
        if (n === 2) throw new Error("HTTP 503");
        return {
          comments: [{ at: T + n * MIN, text: `回 ${n}`, src: "nx" }],
          complete: false,
        };
      },
    });
    for (let i = 1; i < KAKOLOG_WAITS.length; i++) {
      f.clock.now = row(1)!.next_at!;
      await advanceSave(row(1)!, f.deps);
      expect(row(1)!.kakolog).toBe("pending");
      expect(row(1)!.next_at).toBe(FINISHED + TAIL_PAD + KAKOLOG_WAITS[i]!);
      // 公式の段で書いたもの (空) のまま
      expect(row(1)!.data).toBeNull();
    }
    f.clock.now = row(1)!.next_at!;
    await advanceSave(row(1)!, f.deps);
    const r = row(1)!;
    expect(r.kakolog).toBe("partial");
    expect(r.next_at).toBeNull();
    expect(saved(1)).toEqual([{ at: T + 4 * MIN, text: "回 4", src: "nx" }]);
  });

  test("途中で世帯の設定をオフにしたら、保存したものは残して残りの段を取り消す", async () => {
    await afterOfficial(1, read(T, T + MIN, [{ at: T, text: "公式" }]));
    saveSettings({ jikkyo: false });
    const f = fake();
    await advanceSave(row(1)!, f.deps);
    expect(f.calls.kakolog).toEqual([]);
    const r = row(1)!;
    expect(r.kakolog).toBe("partial");
    expect(r.next_at).toBeNull();
    expect(saved(1)).toEqual([{ at: T, text: "公式", src: "official" }]);
  });

  test("止めたら、取ったものを書かない", async () => {
    await afterOfficial(1);
    const abort = new AbortController();
    const f = fake({
      kakolog: () => {
        abort.abort();
        return {
          comments: [{ at: T, text: "x", src: "nx" }],
          complete: true,
        };
      },
    });
    await advanceSave(row(1)!, f.deps, abort.signal);
    const r = row(1)!;
    expect(r.kakolog).toBe("pending");
    expect(r.attempts).toBe(0);
    expect(row(1)!.data).toBeNull();
  });

  test("期限の来た行だけを、早い順に選ぶ", () => {
    addRecording(1);
    addRecording(2);
    scheduleJikkyoSave(1, FINISHED + MIN);
    scheduleJikkyoSave(2, FINISHED);
    expect(nextDue(FINISHED)).toBeUndefined();
    expect(nextDue(FINISHED + OFFICIAL_DELAY)?.recording_id).toBe(2);
  });
});

describe("合わせ方と形式", () => {
  test("公式で埋めた区間の nicolive を捨ててから、同じ時刻・同じ本文のものを 1 つにする", () => {
    const official = [{ at: 10, text: "a", src: "official" }];
    const kakolog = [
      { at: 10, text: "a", src: "nx" },
      { at: 12, text: "b", src: "nicolive" },
      { at: 30, text: "c", src: "nicolive" },
      { at: 5, text: "d", src: "hub" },
    ];
    expect(mergeComments(official, [0, 20], kakolog)).toEqual([
      { at: 5, text: "d", src: "hub" },
      { at: 10, text: "a", src: "official" },
      { at: 30, text: "c", src: "nicolive" },
    ]);
    expect(mergeComments([], null, kakolog)).toHaveLength(4);
  });

  test("zstd で縮めて戻せる。壊れていれば null", () => {
    const list: SavedComment[] = [
      { at: 1, text: "わこつ", src: "nx" },
      { at: 2, text: "赤", mail: "red", src: "official" },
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
    addRecording(1);
    scheduleJikkyoSave(1, FINISHED);
    await advanceSave(
      row(1)!,
      fake({ official: (from, to) => read(from, to, [{ at: T, text: "x" }]) })
        .deps,
    );
    const got = savedFor("jk6", T, T + MIN);
    expect(got).toHaveLength(1);
    expect(got[0]!.comments).toEqual([{ at: T, text: "x", src: "official" }]);
    expect(savedFor("jk1", T, T + MIN)).toEqual([]);
    expect(savedFor("jk6", FINISHED + 10 * MIN, FINISHED + 20 * MIN)).toEqual(
      [],
    );
  });
});

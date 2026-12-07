import { describe, expect, test } from "bun:test";

import type { EitEvent, EitSection } from "@danything/arib/eit";

import {
  RETIME_LEAD,
  retimeAction,
  RetimeWatch,
  SETTLE_BEFORE,
} from "./retime";

const MINUTE = 60_000;
const NOW = Date.UTC(2026, 11, 6, 14, 50);
/** 録画を止める時刻 (30 分の番組の終わり + 15 秒) */
const UNTIL = NOW + 30 * MINUTE + 15_000;
const MARGIN = 10_000;

const base = {
  until: UNTIL,
  onAir: false,
  otherOnAir: true,
  following: undefined,
  followingUndecided: false,
  scheduled: undefined,
  moved: false,
  now: NOW,
  startMargin: MARGIN,
};
const timed = (startAt: number, duration = 30 * MINUTE) => ({
  startAt,
  duration,
});

describe("retimeAction", () => {
  test("番組表で止める時刻より後ろへ大きく動けば移す", () => {
    const later = NOW + 60 * MINUTE;
    expect(retimeAction({ ...base, scheduled: timed(later) })).toEqual({
      kind: "move",
      startAt: later,
      endAt: later + 30 * MINUTE,
    });
  });

  test("p/f の「次」を番組表より先に見る。番組表と一致していれば移す", () => {
    const later = NOW + 60 * MINUTE;
    expect(
      retimeAction({
        ...base,
        following: timed(later),
        scheduled: timed(later),
      }),
    ).toMatchObject({ kind: "move", startAt: later });
  });

  test("余裕がちょうど RETIME_LEAD なら移し、1 ms 足りなければ終わりだけ延ばす", () => {
    // 止める時刻のすぐ後に始まる短い番組 (止める時刻は今から 30 秒後)
    const until = NOW + 30_000;
    const exact = NOW + MARGIN + RETIME_LEAD;
    expect(
      retimeAction({ ...base, until, scheduled: timed(exact) }),
    ).toMatchObject({ kind: "move" });
    expect(
      retimeAction({ ...base, until, scheduled: timed(exact - 1) }),
    ).toEqual({
      kind: "extend",
      startAt: exact - 1,
      endAt: exact - 1 + 30 * MINUTE,
    });
  });

  test("新しい開始が止める時刻ちょうどなら判定し、1 ms 前なら何もしない", () => {
    expect(retimeAction({ ...base, scheduled: timed(UNTIL) })).toMatchObject({
      kind: "move",
    });
    expect(retimeAction({ ...base, scheduled: timed(UNTIL - 1) })).toBeNull();
  });

  test("前へ動いた・同じ時刻なら何もしない", () => {
    expect(
      retimeAction({ ...base, scheduled: timed(NOW - MINUTE) }),
    ).toBeNull();
    expect(
      retimeAction({ ...base, scheduled: timed(NOW + MARGIN) }),
    ).toBeNull();
  });

  test("録る番組を「いま」で見たら・p/f の「いま」が届いていなければ・時刻が無ければ何もしない", () => {
    const scheduled = timed(NOW + 60 * MINUTE);
    expect(retimeAction({ ...base, onAir: true, scheduled })).toBeNull();
    expect(retimeAction({ ...base, otherOnAir: false, scheduled })).toBeNull();
    expect(retimeAction(base)).toBeNull();
  });

  test("番組表が食い違えば、止める時刻の SETTLE_BEFORE 前まで待ち、そこからは終わりだけ延ばす", () => {
    const later = NOW + 60 * MINUTE;
    const input = {
      ...base,
      following: timed(later),
      scheduled: timed(NOW + MARGIN),
    };
    expect(retimeAction(input)).toBeNull();
    expect(
      retimeAction({ ...input, now: UNTIL - SETTLE_BEFORE - 1 }),
    ).toBeNull();
    expect(
      retimeAction({ ...input, now: UNTIL - SETTLE_BEFORE }),
    ).toMatchObject({ kind: "extend", startAt: later });
    // 番組表がまだ届いていないときも同じ
    expect(
      retimeAction({
        ...base,
        following: timed(later),
        now: UNTIL - SETTLE_BEFORE,
      }),
    ).toMatchObject({ kind: "extend" });
  });

  test("一度移した予約は移さず、終わりだけ延ばす", () => {
    expect(
      retimeAction({
        ...base,
        moved: true,
        scheduled: timed(NOW + 60 * MINUTE),
      }),
    ).toMatchObject({ kind: "extend" });
  });

  test("p/f の「次」に録る番組が未定の時刻で載っていれば移さず、止める時刻が近づいたら番組表の終わりまで延ばす", () => {
    const later = NOW + 60 * MINUTE;
    const input = {
      ...base,
      followingUndecided: true,
      scheduled: timed(later),
    };
    expect(retimeAction(input)).toBeNull();
    expect(
      retimeAction({ ...input, now: UNTIL - SETTLE_BEFORE - 1 }),
    ).toBeNull();
    expect(retimeAction({ ...input, now: UNTIL - SETTLE_BEFORE })).toEqual({
      kind: "extend",
      startAt: later,
      endAt: later + 30 * MINUTE,
    });
    // 番組表の終わりが止める時刻より前なら延ばさない
    expect(
      retimeAction({
        ...input,
        scheduled: timed(NOW, 30 * MINUTE),
        now: UNTIL - SETTLE_BEFORE,
      }),
    ).toBeNull();
    // 番組表が無ければ何もしない
    expect(
      retimeAction({
        ...input,
        scheduled: undefined,
        now: UNTIL - SETTLE_BEFORE,
      }),
    ).toBeNull();
  });
});

describe("RetimeWatch", () => {
  const SID = 1072;
  const EVENT = 7365;
  const event = (
    eventId: number,
    startAt: number | null,
    duration: number | null = 30 * MINUTE,
  ): EitEvent => ({
    serviceId: SID,
    transportStreamId: 1,
    originalNetworkId: 32742,
    eventId,
    startAt,
    duration,
    isFree: true,
    runningStatus: 0,
    name: "",
    description: "",
    extended: {},
    genres: [],
    audios: [],
    video: null,
    copyNever: null,
  });
  const section = (
    tableId: number,
    sectionNumber: number,
    events: EitEvent[],
    serviceId = SID,
  ): EitSection => ({
    tableId,
    serviceId,
    transportStreamId: 1,
    originalNetworkId: 32742,
    version: 0,
    sectionNumber,
    lastSectionNumber: 1,
    segmentLastSectionNumber: 1,
    lastTableId: tableId,
    events,
  });

  test("p/f の「いま」と「次」、番組表の時刻を分けて控える", () => {
    const watch = new RetimeWatch(SID, EVENT);
    expect(watch.otherOnAir).toBe(false);
    watch.note(section(0x4e, 0, [event(100, NOW - MINUTE)]));
    watch.note(section(0x4e, 1, [event(EVENT, NOW + 60 * MINUTE)]));
    watch.note(section(0x50, 0, [event(EVENT, NOW + 59 * MINUTE)]));
    expect(watch.otherOnAir).toBe(true);
    expect(watch.following).toEqual(timed(NOW + 60 * MINUTE));
    expect(watch.scheduled).toEqual(timed(NOW + 59 * MINUTE));
    expect(watch.onAir).toBe(false);
  });

  test("「次」の開始が未定なら時刻として使わない", () => {
    const watch = new RetimeWatch(SID, EVENT);
    watch.note(section(0x4e, 1, [event(EVENT, null)]));
    expect(watch.following).toBeUndefined();
    expect(watch.followingUndecided).toBe(true);
    watch.note(section(0x4e, 1, [event(EVENT, NOW, null)]));
    expect(watch.followingUndecided).toBe(true);
    watch.note(section(0x4e, 1, [event(EVENT, NOW)]));
    expect(watch.followingUndecided).toBe(false);
    // ほかの番組の未定は数えない
    watch.note(section(0x4e, 1, [event(200, null)]));
    expect(watch.followingUndecided).toBe(false);
  });

  test("選局し直したら p/f の控えを捨てる (番組表は残す)", () => {
    const watch = new RetimeWatch(SID, EVENT);
    watch.note(section(0x4e, 0, [event(100, NOW - MINUTE)]));
    watch.note(section(0x4e, 1, [event(EVENT, NOW + 60 * MINUTE)]));
    watch.note(section(0x50, 0, [event(EVENT, NOW + 60 * MINUTE)]));
    watch.forgetPf();
    expect(watch.otherOnAir).toBe(false);
    expect(watch.following).toBeUndefined();
    expect(watch.scheduled).toEqual(timed(NOW + 60 * MINUTE));
  });

  test("ほかの局のセクションと、番組の無い「いま」は数えない", () => {
    const watch = new RetimeWatch(SID, EVENT);
    watch.note(section(0x4e, 0, [event(100, NOW)], SID + 1));
    expect(watch.otherOnAir).toBe(false);
    watch.note(section(0x4e, 0, []));
    expect(watch.otherOnAir).toBe(false);
  });

  test("録る番組が「いま」に来たら、それを覚えておく", () => {
    const watch = new RetimeWatch(SID, EVENT);
    watch.note(section(0x4e, 0, [event(EVENT, NOW)]));
    watch.note(section(0x4e, 0, [event(200, NOW + 30 * MINUTE)]));
    expect(watch.onAir).toBe(true);
  });
});

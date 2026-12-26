import { describe, expect, test } from "bun:test";

import {
  type ChaseNow,
  chaseNext,
  handOver,
  type Handover,
  HANDOVER_KEEP,
  TAIL,
  takeHandover,
} from "./handover";

const state: Handover = {
  id: 5,
  at: 120,
  paused: true,
  muted: false,
  speed: 1.5,
  audio: { index: 1, count: 2 },
  frame: null,
  wide: false,
  auto: true,
};

describe("引き継ぐもの", () => {
  test("同じ録画なら 1 度だけ受け取れる", () => {
    handOver(state);
    expect(takeHandover(5)).toEqual(state);
    expect(takeHandover(5)).toBeNull();
  });

  test("移動が取り消されて残ったものは、時間がたったら渡さない", () => {
    handOver(state, 1_000);
    expect(takeHandover(5, 1_000 + HANDOVER_KEEP)).toEqual(state);
    handOver(state, 1_000);
    expect(takeHandover(5, 1_001 + HANDOVER_KEEP)).toBeNull();
  });

  test("違う録画を開いたら渡さず、忘れる", () => {
    handOver(state);
    expect(takeHandover(6)).toBeNull();
    expect(takeHandover(5)).toBeNull();
  });
});

describe("追っかけがいますること", () => {
  const now: ChaseNow = {
    encoded: true,
    broken: false,
    left: 600,
    ended: false,
    busy: false,
    blocked: false,
  };

  test("エンコードしたものが無い間は何もしない", () => {
    expect(chaseNext({ ...now, encoded: false, broken: true })).toBe("stay");
  });

  test("エンコードが終わったら移る。終わりまでの長さが分からなくても移る", () => {
    expect(chaseNext(now)).toBe("go");
    expect(chaseNext({ ...now, left: null })).toBe("go");
  });

  test("終わり近くと終わりまで観たあとはリンクを出す", () => {
    expect(chaseNext({ ...now, left: TAIL })).toBe("go");
    expect(chaseNext({ ...now, left: TAIL - 0.1 })).toBe("link");
    expect(chaseNext({ ...now, ended: true })).toBe("link");
  });

  test("追っかけが止まったら、終わり近くでも移る", () => {
    expect(chaseNext({ ...now, broken: true, left: 1 })).toBe("go");
  });

  test("切り替えると途中で切れるものがある間と移れないときは、止まっていてもリンクを出す", () => {
    expect(chaseNext({ ...now, busy: true })).toBe("link");
    expect(chaseNext({ ...now, busy: true, broken: true })).toBe("link");
    expect(chaseNext({ ...now, blocked: true, broken: true })).toBe("link");
  });
});

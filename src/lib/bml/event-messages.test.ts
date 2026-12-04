import { describe, expect, test } from "bun:test";

import { FiredEventMessages } from "./event-messages";

/** message_id と message_version の組を並べたストリーム記述子 */
const section = (...pairs: [number, number][]) =>
  pairs.map(([id, version]) => ({ eventMessageId: (id << 8) | version }));
const names = (events: { eventMessageId: number }[]) =>
  events.map(
    (event) => `${event.eventMessageId >> 8}.${event.eventMessageId & 0xff}`,
  );

describe("FiredEventMessages", () => {
  const byId = (event: { eventMessageId: number }) =>
    String(event.eventMessageId >> 8);

  test("並んだものを届いた順に選び、送り直されたものは選ばない", () => {
    const fired = new FiredEventMessages();
    expect(names(fired.pick(section([1, 7], [2, 4], [1, 8]), byId))).toEqual([
      "1.7",
      "2.4",
      "1.8",
    ]);
    expect(fired.pick(section([1, 7], [2, 4], [1, 8]), byId)).toEqual([]);
  });

  test("同じ message_id のバージョン違いが並んだままなら、増えたものだけを選ぶ", () => {
    const fired = new FiredEventMessages();
    fired.pick(section([1, 7], [1, 8]), byId);
    expect(names(fired.pick(section([1, 8], [1, 9]), byId))).toEqual(["1.9"]);
  });

  test("バージョンを 0 と 1 で行き来させても、替わるたびに選ぶ", () => {
    const fired = new FiredEventMessages();
    expect(names(fired.pick(section([1, 0]), byId))).toEqual(["1.0"]);
    expect(names(fired.pick(section([1, 1]), byId))).toEqual(["1.1"]);
    expect(names(fired.pick(section([1, 0]), byId))).toEqual(["1.0"]);
  });

  test("その message_id が無いストリーム記述子が届いても、覚えたものは変えない", () => {
    const fired = new FiredEventMessages();
    fired.pick(section([1, 7]), byId);
    expect(names(fired.pick(section([2, 1]), byId))).toEqual(["2.1"]);
    expect(fired.pick(section([1, 7]), byId)).toEqual([]);
  });

  test("1 つのストリーム記述子に同じものが 2 つあれば、1 回だけ選ぶ", () => {
    const fired = new FiredEventMessages();
    expect(names(fired.pick(section([1, 7], [1, 7]), byId))).toEqual(["1.7"]);
  });
});

import { describe, expect, test } from "bun:test";

import {
  type Groupable,
  groupBySeries,
  groupLines,
  storedGrouped,
} from "./grouping";

function row(key: string, group: string, at: number): Groupable {
  return { key, at, group, groupName: `${group}の名前` };
}

/** 一覧の並び (サーバは新しい順で返す) */
const rows = [
  row("rec-6", "アニメ", 600),
  row("rec-5", "ドラマ", 500),
  row("missed-1", "ニュース", 450),
  row("rec-4", "アニメ", 400),
  row("rec-3", "ニュース", 300),
  row("rec-2", "アニメ", 200),
  row("rec-1", "単発", 100),
];

describe("番組ごとにまとめる", () => {
  test("番組どうしはいちばん新しい回が新しい順、1 本だけの番組はまとめずに混ぜる", () => {
    const entries = groupBySeries(rows).past;
    expect(
      entries.map((e) => (e.kind === "group" ? e.group.key : e.item.key)),
    ).toEqual(["group-アニメ", "rec-5", "group-ニュース", "rec-1"]);
  });

  test("番組の中は放送順 (古い回が先)", () => {
    const [anime] = groupBySeries(rows).past;
    if (anime?.kind !== "group") throw new Error("まとまっていない");
    expect(anime.group.items.map((i) => i.key)).toEqual([
      "rec-2",
      "rec-4",
      "rec-6",
    ]);
    expect(anime.group.newest.key).toBe("rec-6");
    expect(anime.group.name).toBe("アニメの名前");
  });

  test("録り逃しも同じ番組に入る", () => {
    const news = groupBySeries(rows).past[2];
    if (news?.kind !== "group") throw new Error("まとまっていない");
    expect(news.group.items.map((i) => i.key)).toEqual(["rec-3", "missed-1"]);
  });

  test("渡す順に左右されない", () => {
    const shuffled = [...rows].reverse();
    expect(groupBySeries(shuffled).past).toEqual(groupBySeries(rows).past);
  });

  test("空なら空", () => {
    expect(groupBySeries([])).toEqual({ past: [], future: [] });
  });
});

describe("描く行に開く", () => {
  test("閉じている番組は見出しだけ", () => {
    const lines = groupLines(groupBySeries(rows).past, () => false);
    expect(lines.map((l) => l.key)).toEqual([
      "group-アニメ",
      "rec-5",
      "group-ニュース",
      "rec-1",
    ]);
    expect(
      lines
        .filter((l) => l.kind === "head")
        .every((l) => l.kind === "head" && !l.open),
    ).toBe(true);
  });

  test("開いた番組は見出しのすぐ下に放送順で続く", () => {
    const lines = groupLines(
      groupBySeries(rows).past,
      (group) => group === "アニメ",
    );
    expect(lines.map((l) => l.key)).toEqual([
      "group-アニメ",
      "rec-2",
      "rec-4",
      "rec-6",
      "rec-5",
      "group-ニュース",
      "rec-1",
    ]);
    expect(lines[0]).toMatchObject({ kind: "head", open: true });
    expect(lines[1]).toMatchObject({ kind: "row", nested: true });
    // 1 本だけの番組は中の行ではない
    expect(lines[4]).toMatchObject({ kind: "row", nested: false });
  });
});

describe("録画と予約を 1 つの見出しにまとめる", () => {
  const past = [row("rec-2", "アニメ", 200), row("rec-1", "アニメ", 100)];
  const future = [
    row("res-2", "アニメ", 900),
    row("res-1", "アニメ", 800),
    row("res-m2", "映画", 950),
    row("res-m1", "映画", 850),
    row("res-x", "単発", 700),
  ];

  test("録画のある番組は録画の側、予約だけの番組は予約の側。中は録れた回のあとにこれからの回", () => {
    const sides = groupBySeries(past, future);
    expect(
      sides.past.map((e) => (e.kind === "group" ? e.group.key : e.item.key)),
    ).toEqual(["group-アニメ"]);
    expect(
      sides.future.map((e) => (e.kind === "group" ? e.group.key : e.item.key)),
    ).toEqual(["group-映画", "res-x"]);
    const [anime] = sides.past;
    if (anime?.kind !== "group") throw new Error("まとまっていない");
    expect(anime.group.items.map((i) => i.key)).toEqual([
      "rec-1",
      "rec-2",
      "res-1",
      "res-2",
    ]);
    expect(anime.group.past).toBe(2);
    expect(anime.group.newest.key).toBe("res-2");
  });

  test("予約だけの番組は次の回の位置に置く", () => {
    // 映画の次の回 (850) は単発 (700) より遅いので、遅い順で単発より前
    const sides = groupBySeries([], [...future, row("res-m0", "映画", 600)]);
    expect(
      sides.future.map((e) => (e.kind === "group" ? e.group.key : e.item.key)),
    ).toEqual(["group-アニメ", "res-x", "group-映画"]);
  });

  test("開くと、録れた回とこれからの回の間に「いま」の境目を挟む", () => {
    const lines = groupLines(groupBySeries(past, future).past, () => true);
    expect(lines.map((l) => l.key)).toEqual([
      "group-アニメ",
      "rec-1",
      "rec-2",
      "group-アニメ-now",
      "res-1",
      "res-2",
    ]);
    // 予約だけの番組には挟まない
    const only = groupLines(groupBySeries([], future).future, () => true);
    expect(only.some((l) => l.kind === "split")).toBe(false);
  });
});

test("覚えていた値。既定はまとめない", () => {
  expect(storedGrouped(undefined)).toBe(false);
  expect(storedGrouped("0")).toBe(false);
  expect(storedGrouped("1")).toBe(true);
});

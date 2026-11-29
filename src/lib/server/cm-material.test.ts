import { describe, expect, test } from "bun:test";

import { WEAK_CUT } from "@danything/arib/cm-decide";

import {
  type CmMaterial,
  CUT_KEEP,
  decodeMaterial,
  encodeMaterial,
} from "./cm-material";

/** CM 検出の材料の控え (`cm-material.ts`) の書き出しと読み戻し */

function material(frames: number, logo = true): CmMaterial {
  const fps = 30000 / 1001;
  const times = Float64Array.from(
    { length: frames },
    (_, i) => 0.647956 + i / fps,
  );
  const cuts = Float32Array.from({ length: frames }, (_, i) =>
    i % 450 === 0 ? 42.5 : i % 97 === 0 ? 4.2 : 0.3,
  );
  const scores = Float32Array.from({ length: frames }, (_, i) =>
    i % 3000 < 2500 ? 0.7 : 0.05,
  );
  return {
    offset: 0.5,
    duration: frames / fps,
    fps,
    programLength: 1800,
    programStart: 9.5,
    silences: [
      { start: 10.1234, end: 10.9 },
      { start: 600, end: 600.6 },
    ],
    times,
    cuts,
    logo: logo
      ? {
          spans: [{ start: 10, end: 2500 }],
          scores,
          blind: [{ start: 2600, end: 2700 }],
        }
      : null,
    logoModel: logo ? "枠 1290,30,92,67、型 312 画素" : undefined,
    why: logo ? "" : "ロゴの位置を特定できませんでした",
  };
}

describe("材料の控え", () => {
  test("書いて戻すと、時刻は µs、切れ目の点は 0.1、ロゴの点は 0.01 の目盛りで戻る", () => {
    const before = material(9000);
    const after = decodeMaterial(encodeMaterial(before))!;
    expect(after.offset).toBe(0.5);
    expect(after.programLength).toBe(1800);
    expect(after.programStart).toBe(9.5);
    expect(after.silences).toEqual(before.silences);
    expect(after.times.length).toBe(9000);
    for (let i = 0; i < 9000; i += 777)
      expect(Math.abs(after.times[i]! - before.times[i]!)).toBeLessThan(1e-6);
    // 弱すぎる切れ目 (3 未満) は持たない
    expect(after.cuts[0]).toBeCloseTo(42.5, 1);
    expect(after.cuts[97]).toBeCloseTo(4.2, 1);
    expect(after.cuts[1]).toBe(0);
    expect(after.logo!.spans).toEqual([{ start: 10, end: 2500 }]);
    expect(after.logo!.blind).toEqual([{ start: 2600, end: 2700 }]);
    expect(after.logo!.scores[0]).toBeCloseTo(0.7, 2);
    expect(after.logo!.scores[2600]).toBeCloseTo(0.05, 2);
    // 当てた型の在り処も戻る (型は録画のたびに育つので、あとからは分からない)
    expect(after.logoModel).toBe("枠 1290,30,92,67、型 312 画素");
  });

  test("境目のすぐ下の値は、控えから読んでも境目に乗らない (切り下げる)", () => {
    const before = material(300);
    before.cuts[1] = 7.96;
    before.logo!.scores[1] = 0.245;
    const after = decodeMaterial(encodeMaterial(before))!;
    expect(after.cuts[1]).toBeLessThan(8);
    expect(after.logo!.scores[1]).toBeLessThan(0.25);
  });

  test("ロゴが使えなかったものは理由ごと戻る", () => {
    const after = decodeMaterial(encodeMaterial(material(300, false)))!;
    expect(after.logo).toBeNull();
    expect(after.why).toBe("ロゴの位置を特定できませんでした");
  });

  test("壊れたものは読まない", () => {
    expect(decodeMaterial(new Uint8Array([1, 2, 3]))).toBeNull();
  });
});

/*
 * 控えから決め直すので、決め方が使う切れ目は控えに残っていなければならない。
 * 落ちたら (決め方の弱い切れ目の下限を下げたら)、`CUT_KEEP` を同じだけ下げて `MATERIAL_VERSION` を上げる
 */
test("控えは決め方が使う弱い切れ目まで持つ", () => {
  expect(CUT_KEEP).toBeLessThanOrEqual(WEAK_CUT);
});

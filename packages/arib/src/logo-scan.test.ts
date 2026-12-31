import { describe, expect, test } from "bun:test";

import { emptyOrientation, type LogoModel } from "./logo-detect.js";
import { cropFilter, learnReader, overlaps, tracker } from "./logo-scan.js";

/**
 * ロゴを覚える読み取りと当てる段 (`logo-scan.ts`)。ffmpeg は動かさず、届いたコマの代わりにバイト列を渡す。
 * 引数の全体は denpa の `cm-args.test.ts` が固めている
 */

const video = { width: 480, height: 270, duration: 60 };

/** 向きが一様に揃った型 (どの画素も縁になる) */
function model(fill: number): LogoModel {
  const orientation = emptyOrientation(40, 20);
  orientation.count = 10;
  orientation.sx.fill(fill);
  return {
    frameWidth: 480,
    frameHeight: 270,
    rect: { x: 420, y: 16, width: 40, height: 20 },
    orientation,
  };
}

test("枠は比で切り出してから枠の大きさへ戻す", () => {
  expect(cropFilter({ x: 10, y: 20, width: 30, height: 40 }, video)).toBe(
    "crop=iw*30/480:ih*40/270:iw*10/480:ih*20/270:exact=1,scale=30:40",
  );
});

test("重なりは辺が触れるだけなら重ならない", () => {
  const a = { x: 0, y: 0, width: 10, height: 10 };
  expect(overlaps(a, { x: 5, y: 5, width: 10, height: 10 })).toBe(true);
  expect(overlaps(a, { x: 10, y: 0, width: 10, height: 10 })).toBe(false);
});

describe("覚える", () => {
  test("コマが 1 つも届かなければ在り処を割り出せない", () => {
    const reader = learnReader(video);
    expect(reader.args.input).toEqual(["-skip_frame", "nokey"]);
    expect(reader.result()).toBe("no-area");
  });

  test("ロゴが上下 1/5 の範囲の内側の端に近くても、型を作れる枠と向きを返す", () => {
    const band = 54; // 270 の 1/5
    const { width, height } = video;
    // 上の範囲の下端の 4 行上で終わるロゴ (右上) と、下の範囲の上端の 4 行下から始まるロゴ (右下)
    for (const top of [band - 4 - 16, band + 4]) {
      const reader = learnReader(video);
      const frame = new Uint8Array(width * band * 2);
      // 中は幅 3 の縦縞
      for (let y = top; y < top + 16; y++)
        for (let x = 420; x < 456; x++)
          if (Math.floor((x - 420) / 3) % 2 === 0) frame[y * width + x] = 200;
      for (let n = 0; n < 20; n++) reader.onStdout(frame);
      const learned = reader.result();
      if (typeof learned === "string") throw new Error(learned);
      const { rect } = learned;
      const y = top < band ? top : top - band + (height - band);
      expect(rect.y).toBeLessThanOrEqual(y);
      expect(rect.y + rect.height).toBeGreaterThanOrEqual(y + 16);
      expect(typeof tracker(learned, video)).toBe("object");
    }
  });
});

describe("当てる", () => {
  test("縁が足りない型は当てない", () => {
    expect(tracker(model(0), video)).toBe("few-edges");
  });

  test("届いたコマごとに点を付け、数える", () => {
    const opened = tracker(model(10), video);
    if (typeof opened === "string") throw new Error(opened);
    const frame = new Uint8Array(opened.scan.size);
    opened.scan.onFrame(frame, 0);
    opened.scan.onFrame(frame, 1);
    expect(opened.frames()).toBe(2);
    expect(opened.scores()).toHaveLength(2);
    // 真っ平らなコマには縁が無いので当たらない
    expect(opened.read(30).spans).toEqual([]);
  });
});

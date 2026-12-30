import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import type { Fmp4Sample } from "#lib/ts/fmp4.js";
import { MkvDemuxer } from "#lib/ts/mkv-media.js";

import { mkvFromClip } from "../../../tests/fake/mkv-clip";
import { type Fmp4Video, jumped } from "./fmp4";
import { MkvInput } from "./mkv";

/**
 * **末尾まで読んだら、待たせているコマを出しきる** (`finish`)。dts を起こすために数コマ待たせるので、
 * 出しきらないと最後の数コマがデコードされないまま終わる。
 * 流すのは作り置きの fMP4 から組んだ Matroska (`tests/fake/mkv-clip.ts`。映像はトラック 1)
 */
const av1 = mkvFromClip(
  new Uint8Array(
    readFileSync(new URL("../../../tests/fake/live-av1.mp4", import.meta.url)),
  ),
  3,
);
const videoAt = new MkvDemuxer()
  .feed(av1)
  .blocks.filter((b) => b.track === 1)
  .map((b) => b.at);

/** 渡されたコマを控えるだけのテスト用の実装 (`Fmp4Video` のメソッドのうち、MkvInput が使うものだけ) */
function receiver() {
  const video: Fmp4Sample[] = [];
  const target = {
    configure: () => {},
    push: (samples: readonly Fmp4Sample[]) => {
      video.push(...samples.filter((s) => s.track === 1));
    },
  } as unknown as Fmp4Video;
  return { video, input: new MkvInput(target) };
}

describe("MkvInput", () => {
  test("読んでいる間は数コマ待たせ、末尾まで読んだら残りを出しきる", () => {
    const { video, input } = receiver();
    input.feed(av1);
    expect(videoAt.length).toBeGreaterThan(10);
    // 先のコマを見るまで待たせているぶんが、まだ渡っていない
    expect(video.length).toBeLessThan(videoAt.length);

    input.finish();
    expect(video.map((s) => s.pts)).toEqual(videoAt);
    for (const [i, sample] of video.entries()) {
      expect(sample.dts).toBeLessThanOrEqual(sample.pts);
      if (i > 0) expect(sample.dts).toBeGreaterThanOrEqual(video[i - 1]!.dts);
    }

    // 2 度言われても同じものは出さない
    input.finish();
    expect(video.length).toBe(videoAt.length);
  });

  /*
   * **B フレームのある H.264 (x264 の既定) で、dts が 1 コマずつ進む。** 29.97 コマ・160x90・3 秒を
   * x264 の medium (録画を H.264 でエンコードするときと同じ。`server/encoder.ts`) でエンコードした Matroska
   * (`tests/fake/x264-bframes.mkv`)。作り方:
   *
   *     ffmpeg -f lavfi -i testsrc2=size=160x90:rate=30000/1001 -t 3 \
   *       -c:v libx264 -preset medium -crf 30 -pix_fmt yuv420p -an -f matroska x264-bframes.mkv
   *
   * 先の数枚の最小をそのまま dts にすると、dts が止まったり飛んだりして受け取る側が「時刻が飛んだ」と
   * 見なし (`jumped`)、90 コマ中 86 コマをキーフレームまで捨てる (iPhone で真っ黒のまま音だけ進んだ)
   */
  test("B フレームがあっても dts は 1 コマずつ進み、受け取る側に捨てられない", () => {
    const mkv = new Uint8Array(
      readFileSync(
        new URL("../../../tests/fake/x264-bframes.mkv", import.meta.url),
      ),
    );
    const video: Fmp4Sample[] = [];
    const target = {
      configure: () => {},
      push: (samples: readonly Fmp4Sample[]) => {
        video.push(...samples);
      },
    } as unknown as Fmp4Video;
    const input = new MkvInput(target);
    input.feed(mkv);
    input.finish();
    expect(video.length).toBe(90);
    // 見せる順と違う (B フレームがある) ことを先に確かめる。無ければこの試験は何も見ていない
    expect(video.some((s, i) => i > 0 && s.pts < video[i - 1]!.pts)).toBe(true);
    // 時刻の刻みは 1 ms。90 kHz に直してから比べる (`Fmp4Video.push`)
    const ticks = (ms: number) => Math.round(ms * 90);
    for (const [i, sample] of video.entries()) {
      expect(sample.dts).toBeLessThanOrEqual(sample.pts);
      if (i === 0) continue;
      const before = video[i - 1]!;
      expect(
        jumped(
          ticks(before.dts + before.duration),
          ticks(sample.dts),
          ticks(sample.duration),
        ),
      ).toBe(false);
    }
  });

  /*
   * 放送が途切れた録画をエンコードしたものは、欠けた所が時刻の隙間になる (Matroska は可変のコマ数で書く)。
   * コマの中身は続いているので、隙間のあとも捨てられずに渡ること
   */
  test("欠けた所の時刻の隙間があっても、受け取る側に捨てられない", () => {
    const { video, input } = receiver();
    // 2 つ目から後ろの Cluster を 0.5 秒後ろへずらす (ID 4 バイト・大きさ 8 バイトのあとの Timestamp。どれも `mkv-clip.ts` が 8 バイトで書く)
    const gapped = av1.slice();
    const view = new DataView(gapped.buffer);
    let clusters = 0;
    for (let at = 0; at + 29 <= gapped.length; at++) {
      if (view.getUint32(at) !== 0x1f43b675 || gapped[at + 12] !== 0xe7)
        continue;
      if (clusters++ > 0)
        view.setUint32(at + 25, view.getUint32(at + 25) + 500);
    }
    input.feed(gapped);
    input.finish();
    expect(video.length).toBe(videoAt.length);
    expect(video.some((s, i) => i > 0 && s.pts - video[i - 1]!.pts > 400)).toBe(
      true,
    );
    const ticks = (ms: number) => Math.round(ms * 90);
    for (const [i, sample] of video.entries()) {
      if (i === 0) continue;
      const before = video[i - 1]!;
      expect(
        jumped(
          ticks(before.dts + before.duration),
          ticks(sample.dts),
          ticks(sample.duration),
        ),
      ).toBe(false);
    }
  });

  test("飛んだら (reset) 待たせていたものは捨てる", () => {
    const { video, input } = receiver();
    input.feed(av1);
    const before = video.length;
    input.reset();
    input.finish();
    expect(video.length).toBe(before);
  });
});

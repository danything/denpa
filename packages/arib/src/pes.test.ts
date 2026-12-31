import { describe, expect, test } from "bun:test";

import { AdtsSplitter, parsePes, PesDemuxer, unwrap, WRAP } from "./pes.js";
import {
  AUDIO_TICKS,
  FRAME_TICKS,
  mpeg2Frame,
  packetizePes,
  pes,
  silentAac,
} from "./synth-av.js";
import { packetize, patSection, programMap } from "./synth.js";

/**
 * 変換せずに送る経路の受け側。**ffmpeg がやっていた「TS を PES に戻す」を自前でやる**ので、
 * 組み立てた放送 (`synth-av.ts`) を渡して、映像の 1 枚・音声の 1 フレームが時刻ごと
 * そのまま戻ってくるかを見る。
 */

const VIDEO = 0x100;
const AUDIO: [number, number] = [0x110, 0x111];

function head(): Uint8Array {
  return Uint8Array.from([
    ...packetize(0x0000, patSection([[1024, 0x1f0]])),
    ...packetize(
      0x1f0,
      programMap(1024, VIDEO, [
        [0x02, VIDEO],
        [0x0f, AUDIO[0]],
        [0x0f, AUDIO[1]],
      ]),
    ),
  ]);
}

describe("PesDemuxer", () => {
  test("映像の 1 枚と時刻が戻る。**長さ 0 の PES は次の PES の先頭で出てくる**", () => {
    const demuxer = new PesDemuxer();
    const frames = [0, 1, 2].map((n) => mpeg2Frame(n));
    let counter = 0;
    const parts: number[] = [...head()];
    frames.forEach((frame, n) => {
      const out = packetizePes(
        VIDEO,
        pes(0xe0, 90_000 + n * FRAME_TICKS, frame),
        counter,
        80_000,
      );
      counter = out.counter;
      parts.push(...out.packets);
    });
    const { pes: found, changed } = demuxer.feed(Uint8Array.from(parts));
    expect(changed).toBe(true);
    expect(demuxer.streams).toEqual({ video: VIDEO, audio: AUDIO });
    // 3 枚目は次の PES の先頭が来るまで終わりが分からない
    expect(found.map((p) => p.pts)).toEqual([90_000, 90_000 + FRAME_TICKS]);
    expect(found[0]!.data).toEqual(frames[0]!);
    expect(found[1]!.kind).toBe("video");
  });

  test("64KB を超える 1 枚も欠けずに戻り、返した中身は次の PES を組み立てても変わらない", () => {
    const demuxer = new PesDemuxer();
    // 中身は読まないので、決まった並びのバイトで足りる。1 枚目はバッファを何度か広げる大きさ
    const big = Uint8Array.from({ length: 200_000 }, (_, i) => (i * 7) & 0xff);
    const small = Uint8Array.from({ length: 1000 }, (_, i) => i & 0xff);
    let counter = 0;
    const feed = (frames: Uint8Array[], from: number) => {
      const parts: number[] = [];
      frames.forEach((frame, n) => {
        const out = packetizePes(
          VIDEO,
          pes(0xe0, 90_000 + (from + n) * FRAME_TICKS, frame),
          counter,
          80_000,
        );
        counter = out.counter;
        parts.push(...out.packets);
      });
      return demuxer.feed(Uint8Array.from(parts)).pes;
    };
    demuxer.feed(head());
    const first = feed([big, small], 0);
    expect(first.map((p) => p.data.length)).toEqual([big.length]);
    const kept = first[0]!.data;
    expect(kept).toEqual(big);
    // 広げたバッファの余りは詰めてある (キューや worker へ余りごと渡さない)
    expect(kept.buffer.byteLength).toBeLessThanOrEqual(big.length * 1.25);
    const next = feed([big, small], 2);
    expect(next.map((p) => p.data.length)).toEqual([small.length, big.length]);
    expect(kept).toEqual(big);
  });

  test("音声は選んだ 1 本だけ組み立てる。長さが書いてあるので揃った時点で出る", () => {
    const demuxer = new PesDemuxer();
    demuxer.feed(head());
    const frame = silentAac();
    const two = Uint8Array.from([...frame, ...frame]);
    const first = packetizePes(AUDIO[0], pes(0xc0, 5000, two), 0).packets;
    const second = packetizePes(AUDIO[1], pes(0xc0, 7000, two), 0).packets;
    const got = demuxer.feed(Uint8Array.from([...first, ...second])).pes;
    expect(got.map((p) => [p.pid, p.pts])).toEqual([[AUDIO[0], 5000]]);

    demuxer.selectAudio(1);
    const again = demuxer.feed(Uint8Array.from([...first, ...second])).pes;
    expect(again.map((p) => [p.pid, p.pts])).toEqual([[AUDIO[1], 7000]]);
  });

  test("無い番号の音声を指定されたら先頭の音声にする (番組が変わって減ったとき)", () => {
    const demuxer = new PesDemuxer();
    demuxer.audioIndex = 5;
    demuxer.feed(head());
    expect(demuxer.audioPid).toBe(AUDIO[0]);
  });

  /*
   * v2.81.0 までのエージェントは、前の選局で覚えた PAT・PMT を先頭に差し込むことがある。
   * 差し込んだぶんのあとに本物の PAT・PMT が続き、連続性カウンタは本物とつながらない
   */
  test("先頭に差し込んだ PAT・PMT で読み始め、あとから来た同じ本物の PAT・PMT (連続性カウンタが飛ぶ) では作り直さない", () => {
    const demuxer = new PesDemuxer();
    const frames = [0, 1, 2].map((n) => mpeg2Frame(n));
    let counter = 0;
    const video = (n: number) => {
      const out = packetizePes(
        VIDEO,
        pes(0xe0, 90_000 + n * FRAME_TICKS, frames[n]!),
        counter,
        80_000,
      );
      counter = out.counter;
      return out.packets;
    };
    const real = Uint8Array.from([
      ...packetize(0x0000, patSection([[1024, 0x1f0]]), 7),
      ...packetize(
        0x1f0,
        programMap(1024, VIDEO, [
          [0x02, VIDEO],
          [0x0f, AUDIO[0]],
          [0x0f, AUDIO[1]],
        ]),
        11,
      ),
    ]);

    const first = demuxer.feed(Uint8Array.from([...head(), ...video(0)]));
    expect(first.changed).toBe(true);
    const second = demuxer.feed(
      Uint8Array.from([...real, ...video(1), ...video(2)]),
    );
    expect(second.changed).toBe(false);
    expect(second.pes.map((p) => p.pts)).toEqual([
      90_000,
      90_000 + FRAME_TICKS,
    ]);
    expect(second.pes[0]!.data).toEqual(frames[0]!);
  });

  test("先頭に差し込んだ PMT とあとから来た本物の PMT が違えば、本物の ES に移る", () => {
    const demuxer = new PesDemuxer();
    demuxer.feed(head());
    expect(demuxer.audioPid).toBe(AUDIO[0]);
    const changed = demuxer.feed(
      packetize(
        0x1f0,
        programMap(1024, VIDEO, [
          [0x02, VIDEO],
          [0x0f, 0x112],
        ]),
        9,
      ),
    ).changed;
    expect(changed).toBe(true);
    expect(demuxer.streams).toEqual({ video: VIDEO, audio: [0x112] });
    expect(demuxer.audioPid).toBe(0x112);
  });
});

describe("parsePes", () => {
  test("PTS と DTS を読む。DTS が無ければ PTS と同じ", () => {
    const parsed = parsePes(
      pes(0xe0, 2 ** 32 + 12345, Uint8Array.from([1, 2, 3])),
    );
    expect(parsed?.pts).toBe(2 ** 32 + 12345);
    expect(parsed?.dts).toBe(2 ** 32 + 12345);
    expect([...(parsed?.data ?? [])]).toEqual([1, 2, 3]);
  });

  test("ヘッダが壊れていれば null", () => {
    expect(
      parsePes(Uint8Array.from([0, 0, 2, 0xe0, 0, 0, 0x80, 0x80, 5])),
    ).toBeNull();
  });
});

describe("AdtsSplitter", () => {
  test("フレームごとに割り、続くフレームには 1 フレームぶんずつ時刻を足す", () => {
    const splitter = new AdtsSplitter();
    const frame = silentAac();
    const out = splitter.feed(
      Uint8Array.from([...frame, ...frame, ...frame]),
      1000,
    );
    expect(out.map((f) => f.pts)).toEqual([
      1000,
      1000 + AUDIO_TICKS,
      1000 + 2 * AUDIO_TICKS,
    ]);
    expect(out[0]).toMatchObject({
      sampleRate: 48000,
      channels: 2,
      duration: AUDIO_TICKS,
    });
  });

  test("PES をまたいだフレームは、前の続きの時刻で出る", () => {
    const splitter = new AdtsSplitter();
    const frame = silentAac();
    const joined = Uint8Array.from([...frame, ...frame]);
    const cut = frame.length + 3;
    expect(
      splitter.feed(joined.subarray(0, cut), 1000).map((f) => f.pts),
    ).toEqual([1000]);
    // 次の PES の時刻は、余りから始まるフレームには使わない
    expect(
      splitter.feed(joined.subarray(cut), 99_999).map((f) => f.pts),
    ).toEqual([1000 + AUDIO_TICKS]);
  });

  test("どの PES もフレームの途中で終わる放送で PES が落ちても、次の PES の時刻に合わせ直す", () => {
    const frame = silentAac();
    const count = 40;
    const all = new Uint8Array(frame.length * count);
    for (let n = 0; n < count; n++) all.set(frame, n * frame.length);
    // 1 フレームの長さでは割り切れない大きさに切る。PTS はその PES で始まる最初のフレームの時刻
    const size = frame.length * 2 + 1;
    const cut = Array.from({ length: 13 }, (_, k) => ({
      data: all.subarray(k * size, (k + 1) * size),
      pts: 1000 + Math.ceil((k * size) / frame.length) * AUDIO_TICKS,
    }));
    const times = (lost: number | null) => {
      const splitter = new AdtsSplitter();
      return cut.map(({ data, pts }, k) =>
        k === lost ? [] : splitter.feed(data, pts).map((f) => f.pts),
      );
    };
    const whole = times(null);
    expect(whole.flat()).toEqual(
      whole.flat().map((_, n) => 1000 + n * AUDIO_TICKS),
    );
    // PES 8 の前の余りにはヘッダが全部入っている。PES 9 は途中のフレームが壊れるので、PES 9 から始まるフレームは
    // 1 つぶんずれる (最後のものは PES 10 で出る)。そのあとは元の時刻
    expect(times(8).slice(11)).toEqual(whole.slice(11));
  });
});

describe("unwrap", () => {
  test("一周をまたいでも基準の時刻にいちばん近い周に置く", () => {
    expect(unwrap(100, WRAP + 50)).toBe(WRAP + 100);
    expect(unwrap(WRAP - 100, WRAP + 50)).toBe(WRAP - 100);
    expect(unwrap(500, 400)).toBe(500);
  });
});

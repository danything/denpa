import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  Fmp4Splitter,
  type Fmp4Track,
  readFragment,
  readInit,
} from "#lib/ts/fmp4.js";

import { audioOnly, clipFrom, readClip } from "../../../tests/fake/fmp4-clip";
import {
  audioCodec,
  audioFrame,
  type Fmp4Host,
  Fmp4Video,
  newestKey,
  PendingQueue,
} from "./fmp4";

/**
 * **追っかけで抱えきれなくなったとき** (`follow`)。圧縮のまま持つのが上限を超えたら、受け取るのを
 * やめて `full` を 1 回だけ返し、以降は捨てる。リクエストし直す (`reset` → 新しい init) と元に戻る。
 *
 * 映像はデコードさせない (刻まないので VideoDecoder に渡らない)。VideoDecoder と 2D のコンテキストは形だけの偽物。
 * 流すのは E2E と同じ作り置き (本物の ffmpeg が書いた AV1 + Opus。`tests/fake/fmp4-loop.ts`)
 */

/** いちばん新しく作ったデコーダの出口。描く大きさを見るテストで、フレームを手で出す */
let output: VideoFrameOutputCallback | null = null;

class FakeDecoder {
  state = "unconfigured";
  decodeQueueSize = 0;
  constructor(init: VideoDecoderInit) {
    output = init.output;
  }
  configure(): void {
    this.state = "configured";
  }
  reset(): void {
    this.state = "unconfigured";
  }
  decode(): void {
    decoded++;
  }
  flush(): Promise<void> {
    flushes.push(decoded);
    return Promise.resolve();
  }
}
/** 渡したコマの数と、flush を呼んだときにそれまで渡していた数 */
let decoded = 0;
let flushes: number[] = [];

const globals = globalThis as {
  VideoDecoder?: unknown;
  EncodedVideoChunk?: unknown;
};
let saved: unknown;
let savedChunk: unknown;
beforeAll(() => {
  saved = globals.VideoDecoder;
  savedChunk = globals.EncodedVideoChunk;
  globals.VideoDecoder = FakeDecoder;
  globals.EncodedVideoChunk = class {};
});
afterAll(() => {
  globals.VideoDecoder = saved;
  globals.EncodedVideoChunk = savedChunk;
});

const file = new Uint8Array(
  readFileSync(new URL("../../../tests/fake/live-av1.mp4", import.meta.url)),
);
const segments = new Fmp4Splitter().feed(file);
const init = segments.find((s) => s.kind === "init")!.data;
const media = segments.filter((s) => s.kind === "media").map((s) => s.data);

function watcher(follow: boolean) {
  const seen = { full: 0, sounds: 0, failed: [] as string[] };
  const host: Fmp4Host = {
    audio: {
      open: () => true,
      push: () => {
        seen.sounds++;
      },
    },
    drew: () => {},
    fail: (reason) => seen.failed.push(reason),
    record: () => {},
    full: () => {
      seen.full++;
    },
  };
  const canvas = { getContext: () => ({}) } as unknown as OffscreenCanvas;
  return { video: new Fmp4Video(canvas, host, follow), seen };
}

/** 2 秒ぶんを繰り返し流す (作り置きの時刻のまま。キーフレームから入り直すので、圧縮の待ちは積み増していく) */
function feedRounds(video: Fmp4Video, rounds: number): void {
  for (let i = 0; i < rounds; i++) for (const data of media) video.feed(data);
}

describe("Fmp4Video (追っかけで抱えきれないとき)", () => {
  test("上限を超えたら full を 1 回だけ返し、以降は音も映像も捨てる。リクエストし直せば戻る", () => {
    const { video, seen } = watcher(true);
    video.feed(init);
    // 作り置きは 2 秒で 140 KB ほど。120 MB を超えるまで流す
    for (let round = 0; round < 2_000 && seen.full === 0; round++)
      feedRounds(video, 1);
    expect(seen.full).toBe(1);
    expect(seen.failed).toEqual([]);

    const sounds = seen.sounds;
    feedRounds(video, 3);
    expect(seen.full).toBe(1);
    expect(seen.sounds).toBe(sounds);

    // リクエストし直す。選局し直すときと同じく reset のあとに新しい init
    video.reset();
    video.feed(init);
    feedRounds(video, 1);
    expect(seen.sounds).toBeGreaterThan(sounds);
    expect(seen.full).toBe(1);
  });

  test("音声だけでも、鳴らしている位置より 120 秒先の音が届いたら full を返す。鳴らす前と追っかけでないときは返さない", () => {
    // 音声だけ (回線に合わせて下げる最後の手) の作り置き。300 秒ぶんを時刻を進めて並べる
    const clip = readClip(
      audioOnly(
        new Uint8Array(
          readFileSync(
            new URL("../../../tests/fake/live-h264.mp4", import.meta.url),
          ),
        ),
      ),
    );
    const parts = new Fmp4Splitter().feed(clipFrom(clip, 0, 300));
    const play = (follow: boolean, clock: number | null) => {
      const { video, seen } = watcher(follow);
      video.tick(clock);
      for (const part of parts) video.feed(part.data);
      return seen;
    };
    // 鳴らしている位置 (0 秒) から 120 秒を超えたところで 1 回だけ。そこから先は受け取らない
    const playing = play(true, 0);
    expect(playing.full).toBe(1);
    expect(playing.sounds).toBeGreaterThan(0);
    // AAC は 1 秒で 47 コマほど。120 秒の少し先で止まる
    expect(playing.sounds).toBeLessThan(125 * 47);
    // 鳴らしている位置 (200 秒) から 100 秒先までなら返さない
    expect(play(true, 200 * 90_000).full).toBe(0);
    // 鳴らし始める前 (観る画面は始めに先をまとめて読む) と、追っかけでないときも返さない
    expect(play(true, null).full).toBe(0);
    expect(play(false, 0).full).toBe(0);
  });

  test("追っかけでなければ溢れを言わない (いちばん新しいキーフレームから持ち直す)", () => {
    const { video, seen } = watcher(false);
    video.feed(init);
    feedRounds(video, 50);
    expect(seen.full).toBe(0);
  });
});

describe("Fmp4Video (読めない init)", () => {
  test("読めるトラックが 1 つも無ければ、黒いまま待たせずに打ち切る", () => {
    const { video, seen } = watcher(false);
    // 中身の無い moov
    video.feed(Uint8Array.of(0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76));
    expect(seen.failed).toEqual(["再生できない形式です"]);
  });
});

/*
 * **末尾まで読んだら、渡しきってから 1 回だけ flush する** (`finish`)。B フレームを並べ替えるデコーダは
 * 最後の数枚を次のコマが来るまで持っているので、呼ばないと録画の最後の数コマが描かれない
 */
describe("Fmp4Video (末尾)", () => {
  /** 時計をずっと先に進めて刻む (待たせているコマを全部渡す) */
  const drain = (video: Fmp4Video) => {
    for (let i = 0; i < 200; i++) video.tick(2 ** 40);
  };

  test("finish のあと、待たせているコマを渡しきってから flush を 1 回呼ぶ", () => {
    decoded = 0;
    flushes = [];
    const { video } = watcher(false);
    video.feed(init);
    for (const data of media) video.feed(data);
    video.finish();
    drain(video);
    expect(decoded).toBeGreaterThan(1);
    expect(flushes).toEqual([decoded]);
  });

  test("finish が無ければ flush しない。reset で取り消す", () => {
    decoded = 0;
    flushes = [];
    const { video } = watcher(false);
    video.feed(init);
    for (const data of media) video.feed(data);
    drain(video);
    expect(flushes).toEqual([]);

    video.finish();
    video.reset();
    video.feed(init);
    for (const data of media) video.feed(data);
    drain(video);
    expect(flushes).toEqual([]);
  });
});

/*
 * **描く大きさは pasp を掛けた幅** (`Fmp4Track.displayWidth`)。Safari のフレームは画素の数 (1440) を、
 * Chrome は H.264 の SAR を掛けた幅 (1920) を返す。どちらでも同じ大きさで描き、二重に掛けない
 */
describe("Fmp4Video (描く大きさ)", () => {
  const track = (displayWidth?: number): Fmp4Track => ({
    id: 1,
    kind: "video",
    timescale: 90000,
    codec: "avc1.640029",
    config: new Uint8Array(),
    width: 1440,
    height: 1080,
    ...(displayWidth === undefined ? {} : { displayWidth }),
    defaults: { duration: 1500, size: 0, flags: 0 },
  });

  for (const [name, shown, returned, size] of [
    [
      "pasp があればフレームが画素の数を返しても 1920",
      1920,
      1440,
      [1920, 1080],
    ],
    [
      "pasp があればフレームが SAR を掛けて返しても 1920",
      1920,
      1920,
      [1920, 1080],
    ],
    ["pasp が無ければフレームに合わせる", undefined, 1440, [1440, 1080]],
  ] as const) {
    test(name, () => {
      const drawn: number[][] = [];
      const canvas = {
        width: 0,
        height: 0,
        getContext: () => ({
          drawImage: (_: unknown, ...at: number[]) => drawn.push(at),
        }),
      };
      const host: Fmp4Host = {
        audio: { open: () => true, push: () => {} },
        drew: () => {},
        fail: (reason) => {
          throw new Error(reason);
        },
        record: () => {},
        full: () => {},
      };
      const video = new Fmp4Video(canvas as unknown as OffscreenCanvas, host);
      video.configure([track(shown)]);
      let closed = false;
      output!({
        displayWidth: returned,
        displayHeight: 1080,
        timestamp: 0,
        close: () => {
          closed = true;
        },
      } as unknown as VideoFrame);
      video.tick(null);
      expect([canvas.width, canvas.height]).toEqual([...size]);
      expect(drawn).toEqual([[0, 0, ...size]]);
      expect(closed).toBe(true);
    });
  }
});

/**
 * **音の開き方と 1 コマの渡し方** (`audioCodec`・`audioFrame`)。canvas に描く worker が使う。
 * 作り置きの H.264 は AAC、AV1 は Opus (本物の ffmpeg が書いたもの)
 */
describe("audioCodec・audioFrame", () => {
  const audioOf = (name: string) => {
    const bytes = new Uint8Array(
      readFileSync(new URL(`../../../tests/fake/${name}`, import.meta.url)),
    );
    const tracks = readInit(bytes);
    const track = tracks.find((t) => t.kind === "audio")!;
    const sample = readFragment(bytes, tracks).find(
      (s) => s.track === track.id,
    )!;
    return { track, sample };
  };

  test("AAC は設定なしで開き、1 コマに ADTS のヘッダ (7 バイト。長さはヘッダを含む) を付ける", () => {
    const { track, sample } = audioOf("live-h264.mp4");
    expect(audioCodec(track)).toEqual({ codec: "aac", config: null });
    const frame = audioFrame(track, sample.data)!;
    expect(frame.length).toBe(sample.data.length + 7);
    expect([frame[0], frame[1]! & 0xf6]).toEqual([0xff, 0xf0]);
    expect(((frame[3]! & 3) << 11) | (frame[4]! << 3) | (frame[5]! >> 5)).toBe(
      frame.length,
    );
    expect(frame.subarray(7)).toEqual(sample.data);
  });

  test("Opus は OpusHead を添えて開き、1 コマはそのまま渡す", () => {
    const { track, sample } = audioOf("live-av1.mp4");
    const open = audioCodec(track)!;
    expect(open.codec).toBe("opus");
    expect(new TextDecoder().decode(open.config!.subarray(0, 8))).toBe(
      "OpusHead",
    );
    expect(audioFrame(track, sample.data)).toBe(sample.data);
  });

  test("OpusHead を組めない Opus は開かない", () => {
    const { track } = audioOf("live-av1.mp4");
    expect(audioCodec({ ...track, config: new Uint8Array(2) })).toBeNull();
  });
});

describe("newestKey", () => {
  const items = [
    { dts: 0, key: true },
    { dts: 10, key: false },
    { dts: 20, key: true },
    { dts: 30, key: false },
    { dts: 40, key: true },
  ];

  test("dts が飛び先までのうち、いちばん新しいキーフレームの位置を返す", () => {
    expect(newestKey(items, 35)).toBe(2);
    expect(newestKey(items, Number.POSITIVE_INFINITY)).toBe(4);
  });

  test("先頭より後ろにキーフレームが無ければ 0 以下を返す (飛ばない)", () => {
    expect(newestKey(items, 15)).toBe(0);
    expect(newestKey([{ dts: 0, key: false }], 10)).toBe(-1);
    expect(newestKey([], 10)).toBe(-1);
  });
});

describe("PendingQueue", () => {
  const item = (dts: number, key: boolean, size: number) => ({
    dts,
    key,
    data: new Uint8Array(size),
  });
  const filled = () => {
    const queue = new PendingQueue<ReturnType<typeof item>>();
    queue.push(item(0, true, 1));
    queue.push(item(10, false, 2));
    queue.push(item(20, true, 4));
    queue.push(item(30, false, 8));
    return queue;
  };

  test("長さかバイト数が上限を超えたら over。1 つだけなら長さは 0", () => {
    const queue = filled();
    expect(queue.over(29)).toBe(true);
    expect(queue.over(30)).toBe(false);
    expect(queue.over(30, 14)).toBe(true);
    expect(queue.over(30, 15)).toBe(false);
    const one = new PendingQueue<ReturnType<typeof item>>();
    one.push(item(0, true, 1));
    expect(one.over(0)).toBe(false);
  });

  test("飛ぶ・取り出す・空にすると、バイト数を数え直す", () => {
    const queue = filled();
    expect(queue.skipTo(25)).toBe(true);
    expect(queue.first?.dts).toBe(20);
    expect(queue.over(Number.POSITIVE_INFINITY, 11)).toBe(true);
    expect(queue.over(Number.POSITIVE_INFINITY, 12)).toBe(false);
    // 先頭がもうキーフレームなら飛ばない
    expect(queue.skipTo(25)).toBe(false);
    expect(queue.shift().dts).toBe(20);
    expect(queue.over(Number.POSITIVE_INFINITY, 7)).toBe(true);
    // キーフレームが無ければ空にして false
    expect(queue.fromFirstKey()).toBe(false);
    expect(queue.length).toBe(0);
    expect(queue.over(0, 0)).toBe(false);
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { codecsFor } from "./live";
import { remuxPlayer, STUCK, type StreamHeard } from "./remux-player";
import type { MediaSourceClass } from "./ts/media-source";
import { AUDIO_TYPE } from "./ts/playback";

/*
 * MSE を真似た最小の入れ物。中身の代わりに「このチャンクは何秒から何秒か」を Float64 2 つで運ぶ。
 * 足す・捨てるは次の刻みで終わる (本物と同じく、その間は `updating`)
 */
type Range = [number, number];

class FakeSourceBuffer extends EventTarget {
  updating = false;
  mode = "segments";
  ranges: Range[] = [];
  get buffered(): TimeRanges {
    const ranges = [...this.ranges].sort((a, b) => a[0] - b[0]);
    return {
      length: ranges.length,
      start: (i: number) => ranges[i]![0],
      end: (i: number) => ranges[i]![1],
    } as TimeRanges;
  }
  private later(change: () => void): void {
    this.updating = true;
    setTimeout(() => {
      change();
      this.updating = false;
      this.dispatchEvent(new Event("updateend"));
    }, 1);
  }
  appendBuffer(data: BufferSource): void {
    const [start, end] = new Float64Array((data as Uint8Array).slice().buffer);
    this.later(() => {
      const last = this.ranges.find(
        (range) => Math.abs(range[1] - start!) < 0.01,
      );
      if (last !== undefined) last[1] = end!;
      else this.ranges.push([start!, end!]);
    });
  }
  remove(start: number, end: number): void {
    this.later(() => {
      this.ranges = this.ranges
        .map(([a, b]): Range =>
          a >= start && b <= end
            ? [0, 0]
            : a < end && a >= start
              ? [end, b]
              : [a, b],
        )
        .filter(([a, b]) => b > a);
    });
  }
  /** `changeType` で替えた型 (順に) */
  types: string[] = [];
  abort(): void {}
  changeType(type: string): void {
    this.types.push(type);
  }
}

class FakeMediaSource extends EventTarget {
  static last: FakeMediaSource | null = null;
  readyState = "open";
  duration = Number.NaN;
  buffer: FakeSourceBuffer | null = null;
  /** SourceBuffer を作ったときの型 */
  created: string | null = null;
  constructor() {
    super();
    FakeMediaSource.last = this;
    setTimeout(() => this.dispatchEvent(new Event("sourceopen")), 1);
  }
  static isTypeSupported(): boolean {
    return true;
  }
  addSourceBuffer(type: string): FakeSourceBuffer {
    this.created = type;
    this.buffer = new FakeSourceBuffer();
    return this.buffer;
  }
  endOfStream(): void {
    this.readyState = "ended";
  }
}

class FakeVideo extends EventTarget {
  src = "";
  error = null;
  disableRemotePlayback = false;
  paused = true;
  play(): Promise<void> {
    this.paused = false;
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  }
  pause(): void {
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  }
  private at = 0;
  get currentTime(): number {
    return this.at;
  }
  set currentTime(value: number) {
    this.at = value;
    this.dispatchEvent(new Event("seeking"));
  }
}

/** リクエストされた位置から、2 秒ずつのチャンクを `count` 個流す。`gate` がデコードできるまで 2 つ目から先を止められる */
let requests: string[] = [];
let gate: Promise<void> = Promise.resolve();
const realFetch = globalThis.fetch;
const realCreate = URL.createObjectURL;

/** 応答に付けるヘッダ (段を下げた変換の `X-Denpa-Codec` など) */
let headers: Record<string, string> = {};

/** リクエストした URL。リクエストごとに変わる `?window=` (`stream-window.ts`) は、付いているかだけを見て外す */
function asked(url: string): string {
  expect(url).toMatch(/&window=[0-9a-f]{32}$/);
  return url.replace(/&window=.*$/, "");
}

const fakeFetch = (async (url: string, init?: RequestInit) => {
  requests.push(asked(url));
  const from = Number(new URL(url, "http://x").searchParams.get("from"));
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (i > 0) await gate;
      if (init?.signal?.aborted || i >= 3) {
        controller.close();
        return;
      }
      controller.enqueue(
        new Uint8Array(
          new Float64Array([from + i * 2, from + i * 2 + 2]).buffer,
        ),
      );
      i++;
    },
  });
  return new Response(body, { headers });
}) as typeof fetch;

beforeEach(() => {
  requests = [];
  headers = {};
  gate = Promise.resolve();
  URL.createObjectURL = () => "blob:fake";
  URL.revokeObjectURL = () => {};
  globalThis.fetch = fakeFetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  URL.createObjectURL = realCreate;
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

const H264 = 'video/mp4; codecs="avc1.640028,mp4a.40.2"';

function start(from = 100, codecs: string | null = H264) {
  const video = new FakeVideo();
  const states: string[] = [];
  const heard: StreamHeard[] = [];
  const player = remuxPlayer(
    video as unknown as HTMLVideoElement,
    { Source: FakeMediaSource as unknown as MediaSourceClass, managed: false },
    {
      url: (at, audio) => `remux?from=${at}&audio=${audio}`,
      codecs,
      duration: 600,
      start: from,
      audio: "0",
      state: (state) => states.push(state),
      heard: (stream) => heard.push(stream),
    },
  );
  return { video, player, states, heard, media: () => FakeMediaSource.last! };
}

describe("その場で流すものの受け方 (remuxPlayer)", () => {
  test("尺を先に渡し、続きの位置からリクエストして、末尾まで読んだら endOfStream を呼ぶ", async () => {
    const { video, media, player } = start(100);
    await settle();
    expect(media().duration).toBe(600);
    expect(video.currentTime).toBe(100);
    expect(requests).toEqual(["remux?from=100&audio=0"]);
    expect(media().buffer?.ranges).toEqual([[100, 106]]);
    expect(media().readyState).toBe("ended");
    // 速さを測れる前に読み終えた。残りが減るのを回線のせいにしない
    expect(player.throughput()).toBeNull();
    expect(player.filled()).toBe(true);
  });

  test("開く位置は、溜まってから currentTime に入れる。それまでの詰まりでは先頭からリクエストし直さない", async () => {
    // 応答を止めておき、2 つ目のチャンクから先も止める
    let respond!: () => void;
    const held = new Promise<void>((resolve) => {
      respond = resolve;
    });
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      await held;
      return fakeFetch(url, init);
    }) as typeof fetch;
    gate = new Promise(() => {});
    const { video, media, player } = start(100);
    await settle();
    // まだ何も足していない。入れると macOS の WebKit が止まることがある
    expect(video.currentTime).toBe(0);
    // 画面が CM を飛ばすかを決める位置は、先頭ではなく開く位置
    expect(player.pendingStart()).toBe(100);
    video.dispatchEvent(new Event("waiting"));
    respond();
    await settle();
    // 1 つ目のチャンク (100〜102 秒) を足したところで入れる
    expect(video.currentTime).toBe(100);
    expect(player.pendingStart()).toBeNull();
    expect(requests).toEqual(["remux?from=100&audio=0"]);
    expect(media().buffer?.ranges).toEqual([[100, 102]]);
    expect(player.origin()).toContain("100.0");
    player.destroy();
  });

  test("開く位置を入れる前に飛ばれたら、飛んだ先を採る", async () => {
    let respond!: () => void;
    const held = new Promise<void>((resolve) => {
      respond = resolve;
    });
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      await held;
      return fakeFetch(url, init);
    }) as typeof fetch;
    const { video, player } = start(100);
    await settle();
    video.currentTime = 300;
    respond();
    await settle();
    expect(video.currentTime).toBe(300);
    expect(requests).toContain("remux?from=300&audio=0");
    player.destroy();
  });

  test("開く位置まで届かずに終わったら、届いた末尾に入れる", async () => {
    // 応答は 100〜106 秒。尺の端より後ろの 110 秒を開いた
    globalThis.fetch = (async (url: string, init?: RequestInit) =>
      fakeFetch(url.replace("from=110", "from=100"), init)) as typeof fetch;
    const { video, player } = start(110);
    await settle();
    expect(video.currentTime).toBe(106);
    player.destroy();
  });

  test("開く位置を入れる前に流すようにリクエストされたら止めておき、入れてから流す (先頭から映さない)", async () => {
    let respond!: () => void;
    const held = new Promise<void>((resolve) => {
      respond = resolve;
    });
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      await held;
      // 100 秒を開いたが、サーバは 96 秒の始められるキーフレームから送る
      return fakeFetch(url.replace("from=100", "from=96"), init);
    }) as typeof fetch;
    const { video, player } = start(100);
    // 観る画面は作ってすぐ play() を呼ぶ
    void video.play();
    await settle();
    expect(video.paused).toBe(true);
    respond();
    await settle();
    // 96〜98・98〜100 秒では入れず、100〜102 秒が届いてから入れて流す
    expect(video.currentTime).toBe(100);
    expect(video.paused).toBe(false);
    player.destroy();
  });

  test("開く位置を入れる前は、ブラウザが送り込みを止めても (ManagedMediaSource) 開く位置まで読む", async () => {
    class Stopped extends FakeMediaSource {
      streaming = false;
    }
    globalThis.fetch = (async (url: string, init?: RequestInit) =>
      fakeFetch(url.replace("from=100", "from=96"), init)) as typeof fetch;
    const video = new FakeVideo();
    const player = remuxPlayer(
      video as unknown as HTMLVideoElement,
      { Source: Stopped as unknown as MediaSourceClass, managed: true },
      {
        url: (at, audio) => `remux?from=${at}&audio=${audio}`,
        codecs: H264,
        duration: 600,
        start: 100,
        audio: "0",
        state: () => {},
      },
    );
    await settle();
    expect(video.currentTime).toBe(100);
    player.destroy();
  });

  test("止めている間に画面が一時停止したら、開く位置を入れても流さない", async () => {
    let respond!: () => void;
    const held = new Promise<void>((resolve) => {
      respond = resolve;
    });
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      await held;
      return fakeFetch(url, init);
    }) as typeof fetch;
    const { video, player } = start(100);
    void video.play();
    await settle();
    expect(video.paused).toBe(true);
    video.pause();
    respond();
    await settle();
    expect(video.currentTime).toBe(100);
    expect(video.paused).toBe(true);
    player.destroy();
  });

  test("止めている間に飛ばれたら、飛んだ先から流す", async () => {
    let respond!: () => void;
    const held = new Promise<void>((resolve) => {
      respond = resolve;
    });
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      await held;
      return fakeFetch(url, init);
    }) as typeof fetch;
    const { video, player } = start(100);
    void video.play();
    await settle();
    video.currentTime = 300;
    expect(video.paused).toBe(false);
    respond();
    await settle();
    expect(video.currentTime).toBe(300);
    player.destroy();
  });

  test("開く位置を入れる前に差し替えたら、溜まるまで currentTime に触らず、そこからリクエストし直す", async () => {
    let respond!: () => void;
    const held = new Promise<void>((resolve) => {
      respond = resolve;
    });
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      await held;
      return fakeFetch(url, init);
    }) as typeof fetch;
    const { video, player } = start(100);
    await settle();
    expect(player.moveStart(300)).toBe(true);
    expect(video.currentTime).toBe(0);
    expect(player.pendingStart()).toBe(300);
    respond();
    await settle();
    expect(video.currentTime).toBe(300);
    // 入れたあとは、ふつうに飛ぶ
    expect(player.moveStart(400)).toBe(false);
    player.destroy();
  });

  test("手前だけ届いているときに前へ差し替えても、残っている手前の映像へは飛ばない", async () => {
    let next!: () => void;
    gate = new Promise((resolve) => (next = resolve));
    globalThis.fetch = (async (url: string, init?: RequestInit) =>
      fakeFetch(url.replace("from=110", "from=100"), init)) as typeof fetch;
    const { video, player, media } = start(110);
    await settle();
    // 開く位置 (110 秒) の手前の 2 秒だけ届いている
    expect(media().buffer?.ranges).toEqual([[100, 102]]);
    expect(player.pendingStart()).toBe(110);
    expect(player.moveStart(50)).toBe(true);
    expect(video.currentTime).toBe(0);
    expect(player.pendingStart()).toBe(50);
    next();
    await settle();
    expect(video.currentTime).toBe(50);
    expect(requests.at(-1)).toBe("remux?from=50&audio=0");
    player.destroy();
  });

  test("止めている間に開く位置まで届かずに終わったら、届いた末尾に入れて流す", async () => {
    globalThis.fetch = (async (url: string, init?: RequestInit) =>
      fakeFetch(url.replace("from=110", "from=100"), init)) as typeof fetch;
    const { video, player } = start(110);
    void video.play();
    await settle();
    expect(video.currentTime).toBe(106);
    expect(video.paused).toBe(false);
    player.destroy();
  });

  test("流すようにリクエストされていなければ、入れたあとも止めたまま", async () => {
    const { video, player } = start(100);
    await settle();
    expect(video.currentTime).toBe(100);
    expect(video.paused).toBe(true);
    player.destroy();
  });

  test("大きな塊は 1 MB ずつに分けて足す (空の SourceBuffer に入りきらない塊で止まらない)", async () => {
    const big = new Uint8Array(2.5 * 1024 * 1024);
    big.set(new Uint8Array(new Float64Array([100, 102]).buffer));
    globalThis.fetch = (async (url: string) => {
      requests.push(asked(url));
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(big);
            controller.close();
          },
        }),
      );
    }) as typeof fetch;
    const sizes: number[] = [];
    const original = FakeSourceBuffer.prototype.appendBuffer;
    FakeSourceBuffer.prototype.appendBuffer = function (data: BufferSource) {
      const bytes = data as Uint8Array;
      sizes.push(bytes.byteLength);
      // 2 つ目からは中身を見ない (範囲は先頭の 16 バイトにだけ書いてある)
      if (sizes.length === 1) original.call(this, data);
      else
        original.call(
          this,
          new Uint8Array(new Float64Array([102, 102]).buffer),
        );
    };
    try {
      const { video, player } = start(100);
      await settle();
      expect(sizes).toEqual([1024 * 1024, 1024 * 1024, 0.5 * 1024 * 1024]);
      expect(video.currentTime).toBe(100);
      player.destroy();
    } finally {
      FakeSourceBuffer.prototype.appendBuffer = original;
    }
  });

  test("溜まっている所・読んでいるストリームの少し先へはリクエストし直さない。遠くへ飛べばリクエストし直して前を捨てる", async () => {
    const { video, media } = start(100);
    await settle();
    video.currentTime = 104;
    await settle();
    expect(requests).toHaveLength(1);
    video.currentTime = 300;
    await settle();
    expect(requests).toEqual([
      "remux?from=100&audio=0",
      "remux?from=300&audio=0",
    ]);
    expect(media().buffer?.ranges).toEqual([[300, 306]]);
  });

  test("読んでいる最中に飛んでも、古いストリームの残りは新しいストリームに混ざらない", async () => {
    let open!: () => void;
    gate = new Promise((resolve) => {
      open = resolve;
    });
    const { video, media } = start(100);
    await settle();
    // 1 つ目のチャンクだけ届いて、残りは止まっている
    expect(media().buffer?.ranges).toEqual([[100, 102]]);
    video.currentTime = 300;
    open();
    await settle();
    expect(media().buffer?.ranges).toEqual([[300, 306]]);
  });

  test("音声を選び直すと、いまの位置からリクエストし直す", async () => {
    const { video, player } = start(100);
    await settle();
    video.currentTime = 103;
    player.setAudio("1");
    await settle();
    expect(requests.at(-1)).toBe("remux?from=103&audio=1");
  });

  test("手元を使い切っても何も届かず、切れたとも分からなければ、続きからリクエストし直す (#4063)", async () => {
    // 1 つ目のチャンク (100〜102 秒) のあと、終わりも例外も来ない
    gate = new Promise(() => {});
    const { video, player } = start(100);
    void video.play();
    await settle();
    const real = performance.now.bind(performance);
    let late = 0;
    performance.now = () => real() + late;
    try {
      late = STUCK;
      // まだ 2 秒ぶん残っているうちは待つ
      await Bun.sleep(1100);
      expect(requests).toHaveLength(1);
      expect(player.filled()).toBe(false);
      // 使い切った。飛んだのではないので `seeking` は起こさない
      Object.defineProperty(video, "currentTime", { value: 102 });
      await Bun.sleep(1100);
      expect(requests).toEqual([
        "remux?from=100&audio=0",
        "remux?from=102&audio=0",
      ]);
    } finally {
      performance.now = real;
      player.destroy();
    }
  });

  test("先頭 (init segment) だけ届いて映像がまだなら、10 秒たってもリクエストし直さない (出だしの遅い変換を切らない)", async () => {
    // 長さ 0 の区間は溜まらない (init segment の代わり)
    globalThis.fetch = (async (url: string) => {
      requests.push(asked(url));
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(new Float64Array([0, 0]).buffer));
          },
        }),
      );
    }) as typeof fetch;
    const append = FakeSourceBuffer.prototype.appendBuffer;
    FakeSourceBuffer.prototype.appendBuffer = function () {
      this.remove(0, 0);
    };
    const real = performance.now.bind(performance);
    const { video, player } = start(0);
    try {
      void video.play();
      await settle();
      performance.now = () => real() + STUCK;
      await Bun.sleep(1100);
      expect(requests).toHaveLength(1);
    } finally {
      performance.now = real;
      FakeSourceBuffer.prototype.appendBuffer = append;
      player.destroy();
    }
  });

  test("読めない中身で打ち切ったら、読んでいたストリームを閉じる (サーバの ffmpeg を残さない)", async () => {
    let signal: AbortSignal | null | undefined;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      signal = init?.signal;
      return fakeFetch(url, init);
    }) as typeof fetch;
    const original = FakeSourceBuffer.prototype.appendBuffer;
    FakeSourceBuffer.prototype.appendBuffer = () => {
      throw new Error("読めない");
    };
    try {
      const { states, player } = start(100);
      await settle();
      expect(states).toEqual(["failed"]);
      expect(signal?.aborted).toBe(true);
      player.destroy();
    } finally {
      FakeSourceBuffer.prototype.appendBuffer = original;
    }
  });

  /** 10 秒ずつのチャンクを、読まれるぶんだけ流し続ける */
  function endless(): void {
    globalThis.fetch = (async (url: string) => {
      requests.push(asked(url));
      let at = 0;
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              if (at >= 600) return controller.close();
              controller.enqueue(
                new Uint8Array(new Float64Array([at, at + 10]).buffer),
              );
              at += 10;
            },
          },
          { highWaterMark: 0 },
        ),
        { headers },
      );
    }) as typeof fetch;
  }

  test("段を下げていなければ、速さを測れていなくても 60 秒より先は溜めない (#4063)", async () => {
    endless();
    const { media, player } = start(0);
    await settle();
    await settle();
    expect(media().buffer?.ranges).toEqual([[0, 60]]);
    // 速さを測れる前に埋まった。回線が足りている印になる (無いと、回線のせいでない詰まりで段を下げる)
    expect(player.throughput()).toBeNull();
    expect(player.filled()).toBe(true);
    player.destroy();
  });

  test("1 回の読み出しで長く返っても、60 秒より先は足さずに待ち、観て減ったら続きを足す (#4063)", async () => {
    // 1 MB ごとに 10 秒ぶん。全部で 100 秒ぶんが 1 つの塊で届く
    const MB = 1024 * 1024;
    const big = new Uint8Array(10 * MB);
    for (let i = 0; i < 10; i++)
      big.set(
        new Uint8Array(new Float64Array([i * 10, i * 10 + 10]).buffer),
        i * MB,
      );
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(big);
            controller.close();
          },
        }),
      )) as unknown as typeof fetch;
    const { video, media, player } = start(0);
    await settle();
    expect(media().buffer?.ranges).toEqual([[0, 60]]);
    video.currentTime = 25;
    await settle();
    expect(media().buffer?.ranges).toEqual([[0, 90]]);
    player.destroy();
  });

  test("段を下げていれば、速さを測れるまで 60 秒より先も読む (上げてよいかを決めるため)", async () => {
    headers = { "X-Denpa-Rung": "2" };
    endless();
    const { media, player } = start(0);
    await settle();
    await settle();
    expect(media().buffer!.ranges[0]![1]).toBeGreaterThan(60);
    player.destroy();
  });

  test("閉じたら読むのをやめる", async () => {
    const { video, player } = start(100);
    await settle();
    player.destroy();
    video.currentTime = 400;
    await settle();
    expect(requests).toHaveLength(1);
  });
});

describe("混んでいて断られたとき", () => {
  test("「サーバが混んでいます」の 503 はリクエストし直さずに知らせる。ほかの 5xx はリクエストし直す", async () => {
    let answer: Response = Response.json(
      { message: "サーバが混んでいます" },
      { status: 503 },
    );
    globalThis.fetch = (async (url: string) => {
      requests.push(asked(url));
      return answer.clone();
    }) as typeof fetch;
    const { states } = start(100);
    await settle();
    expect(states).toEqual(["busy"]);
    expect(requests).toHaveLength(1);

    answer = new Response("Bad Gateway", { status: 502 });
    const other = start(100);
    await settle();
    expect(other.states).toEqual(["retrying"]);
    other.player.destroy();
  });
});

describe("段の切り替え (switchTo)", () => {
  const AV1 = codecsFor("av1");
  // 小文字の opus を受け取れる端末 (偽の MediaSource はどれも受け取る) には小文字で渡す (`live.ts` の `mseType`)
  const AV1_MSE = AV1.replace(",Opus", ",opus");
  const rung = (at: number, audio: string) => `rung?from=${at}&audio=${audio}`;

  test("いまの位置を含む区間の末尾から新しい段をリクエストし、そこまでは残して続ける。型が違えば changeType で替える", async () => {
    const { video, player, media } = start(100);
    await settle();
    video.currentTime = 101;
    expect(await player.switchTo(AV1, rung)).toBe("switched");
    await settle();
    expect(requests.at(-1)).toBe("rung?from=106&audio=0");
    expect(media().buffer?.types).toEqual([AV1_MSE]);
    // 残した 100〜106 に、106 から先が続く
    expect(media().buffer?.ranges).toEqual([[100, 112]]);
  });

  test("切り替えたあとのシークと繋ぎ直しは、新しい段でリクエストする。型が同じなら替えない", async () => {
    const { video, player, media } = start(100);
    await settle();
    expect(await player.switchTo(H264, rung)).toBe("switched");
    await settle();
    video.currentTime = 300;
    await settle();
    expect(requests.at(-1)).toBe("rung?from=300&audio=0");
    expect(media().buffer?.types).toEqual([]);
  });

  test("混んでいて断られたら、前のストリームを止めずにそのまま続ける", async () => {
    let open!: () => void;
    gate = new Promise((resolve) => {
      open = resolve;
    });
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (!url.startsWith("rung")) return fakeFetch(url, init);
      requests.push(asked(url));
      return Response.json(
        { message: "サーバが混んでいます" },
        { status: 503 },
      );
    }) as typeof fetch;
    const { player, media, states } = start(100);
    await settle();
    // 1 つ目のチャンクだけ届いて、残りは止まっている
    expect(media().buffer?.ranges).toEqual([[100, 102]]);
    expect(await player.switchTo(AV1, rung)).toBe("busy");
    open();
    await settle();
    expect(media().buffer?.ranges).toEqual([[100, 106]]);
    expect(media().buffer?.types).toEqual([]);
    // 作り直しを勧める「混んでいます」は出さない
    expect(states).toEqual([]);
  });

  test("応答を待つ間に飛んだら、切り替えをやめて飛んだ先を前の段で読む", async () => {
    let answer!: () => void;
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.startsWith("rung")) await held;
      return fakeFetch(url, init);
    }) as typeof fetch;
    const { video, player, media } = start(100);
    await settle();
    const result = player.switchTo(AV1, rung);
    video.currentTime = 300;
    answer();
    expect(await result).toBe("failed");
    await settle();
    expect(requests.filter((url) => url.startsWith("remux"))).toEqual([
      "remux?from=100&audio=0",
      "remux?from=300&audio=0",
    ]);
    expect(media().buffer?.ranges).toEqual([[300, 306]]);
  });

  test("型を渡さずに始めたら、応答の X-Denpa-Codec から SourceBuffer の型を決める。段と送り出しの具合の id も受け取る", async () => {
    headers = {
      "X-Denpa-Codec": "av1",
      "X-Denpa-Rung": "2",
      "X-Denpa-Pace": "p1",
    };
    const { media, heard } = start(100, null);
    await settle();
    expect(media().created).toBe(AV1_MSE);
    expect(heard).toEqual([{ codec: "av1", rung: 2, pace: "p1" }]);
    expect(media().buffer?.ranges).toEqual([[100, 106]]);
  });

  test("音声だけの応答には音声の型を使う", async () => {
    headers = { "X-Denpa-Codec": "audio" };
    const { media } = start(100, null);
    await settle();
    expect(media().created).toBe(AUDIO_TYPE);
  });
});

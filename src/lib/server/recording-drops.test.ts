import { describe, expect, test } from "bun:test";

import { MOST_DROP_PLACES } from "../format";
import { DropPlaces } from "./recording-drops";

const VIDEO = 0x100;
const AUDIO = 0x110;
const CAPTION = 0x130;
const STREAMS = `2:${VIDEO},15:${AUDIO},6:${CAPTION}`;
const START = 1_800_000_000_000;
/** 番組が始まる前に作った行 */
const BEFORE = { start_at: START, created_at: START - 10_000 };

/** 連続性カウンタを PID ごとに進めながら、塊を作って渡す */
class Feeder {
  private readonly cc = new Map<number, number>();
  streams: string | null = STREAMS;

  constructor(readonly drops: DropPlaces) {}

  packet(pid: number, { tei = false, payload = true } = {}): Uint8Array {
    const out = new Uint8Array(188);
    const cc = this.cc.get(pid) ?? 0;
    out[0] = 0x47;
    out[1] = (tei ? 0x80 : 0) | (pid >> 8);
    out[2] = pid & 0xff;
    out[3] = (payload ? 0x10 : 0x20) | cc;
    if (payload) this.cc.set(pid, (cc + 1) & 0x0f);
    return out;
  }

  /** `count` 個ぶん届かなかった */
  lose(count = 1, pids = [VIDEO, AUDIO]): void {
    for (const pid of pids)
      this.cc.set(pid, ((this.cc.get(pid) ?? 0) + count) & 0x0f);
  }

  /** 番組の始まりから `at` 秒に、塊を 1 つ受ける */
  at(at: number, packets?: Uint8Array[]): void {
    const now = START + at * 1000;
    const list = packets ?? [this.packet(VIDEO), this.packet(AUDIO)];
    const out = new Uint8Array(list.length * 188);
    list.forEach((packet, i) => out.set(packet, i * 188));
    this.drops.feed(out, this.streams, now);
    this.drops.drained(now);
  }

  /** `from` 秒から `to` 秒まで、0.5 秒ごとに受ける */
  run(from: number, to: number): void {
    for (let at = from; at < to; at += 0.5) this.at(at);
  }

  /** 番組の始まりからの秒で見たか所 */
  get seconds(): number[] {
    return this.drops.places.map((at) => (at - START) / 1000);
  }
}

/** 番組の 10 秒前から録り始めた */
function started(row = BEFORE, from = -10): Feeder {
  const feeder = new Feeder(new DropPlaces(row, null));
  feeder.drops.opened(START + from * 1000);
  return feeder;
}

describe("パケットの抜け", () => {
  test("抜けが無ければ空の配列", () => {
    const f = started();
    f.run(-10, 60);
    expect(f.drops.end(START + 60_000)).toEqual([]);
  });

  test("多くの PID で一緒に起きた飛びは 1 か所で、10 秒より後は次のか所", () => {
    const f = started();
    f.run(-10, 30);
    f.lose();
    f.run(30, 35);
    f.lose();
    f.run(35, 41);
    f.lose();
    f.run(41, 50);
    expect(f.seconds).toEqual([30, 41]);
  });

  test("誤りの印のあるパケットも抜けにする", () => {
    const f = started();
    f.run(-10, 30);
    f.at(30, [f.packet(VIDEO, { tei: true })]);
    f.run(30.5, 40);
    expect(f.seconds).toEqual([30]);
  });

  test("字幕と、PMT に無い PID の飛びは数えない", () => {
    const f = started();
    f.run(-10, 5);
    f.at(5, [f.packet(CAPTION), f.packet(0x12)]);
    f.lose(3, [CAPTION, 0x12]);
    f.at(5.5, [f.packet(CAPTION), f.packet(0x12), f.packet(VIDEO)]);
    expect(f.seconds).toEqual([]);
  });

  test("番組の替わり目で並びが変わったら、カウンタを忘れる", () => {
    const f = started();
    f.run(-10, 30);
    f.lose(5);
    f.streams = `2:${VIDEO},15:${AUDIO}`;
    f.run(30, 40);
    expect(f.seconds).toEqual([]);
  });

  test("開いてから 1 秒の飛びは数えない", () => {
    const f = started(BEFORE, 0);
    f.at(0);
    f.lose();
    f.at(0.5);
    f.lose();
    f.at(1);
    expect(f.seconds).toEqual([1]);
  });

  test("番組が始まる前の抜けは残さず、始まってからの抜けとまとめない", () => {
    const f = started();
    f.run(-10, -3);
    f.lose();
    f.run(-3, 4);
    f.lose();
    f.run(4, 10);
    expect(f.seconds).toEqual([4]);
  });

  test("上限より後は足さない", () => {
    const f = started();
    f.run(-10, 0);
    for (let at = 0; at < (MOST_DROP_PLACES + 5) * 10; at += 0.5) {
      f.lose();
      f.at(at);
    }
    expect(f.seconds).toHaveLength(MOST_DROP_PLACES);
    expect(f.seconds.slice(0, 3)).toEqual([0, 10, 20]);
  });
});

describe("届かなかった空き", () => {
  test("カウンタが続いていれば、2 秒以上空いても数えない (書き込みやサーバの処理が止まっただけ)", () => {
    const f = started();
    f.run(-10, 30);
    f.run(37, 60);
    expect(f.drops.end(START + 60_000)).toEqual([]);
  });

  test("カウンタが飛んでいれば、長さに関わらず空きの始まりに 1 か所", () => {
    for (const length of [5, 60, 180]) {
      const f = started();
      f.run(-10, 30);
      f.lose(7);
      f.run(30 + length, 60 + length);
      expect(f.seconds).toEqual([29.5]);
    }
  });

  test("明けてから遅れて飛びが見えても、空きの始まりにする", () => {
    const f = started();
    f.run(-10, 30);
    f.at(40, [f.packet(VIDEO)]);
    f.lose(3, [AUDIO]);
    f.run(40.5, 60);
    expect(f.seconds).toEqual([29.5]);
  });

  test("空いている途中に誤りの印のあるパケットが続いても 1 か所", () => {
    const f = started();
    f.run(-10, 30);
    for (let at = 50; at < 90; at += 0.5)
      f.at(at, [f.packet(VIDEO, { tei: true })]);
    f.lose(3);
    f.run(90, 95);
    expect(f.seconds).toEqual([29.5]);
  });

  test("空きのあとの最初の字幕を、別のか所にしない", () => {
    const f = started();
    f.run(-10, 5);
    f.at(5, [f.packet(CAPTION), f.packet(VIDEO), f.packet(AUDIO)]);
    f.lose(3, [VIDEO, AUDIO, CAPTION]);
    f.run(100, 130);
    f.at(130, [f.packet(CAPTION)]);
    expect(f.seconds).toEqual([5]);
  });

  test("空きが明けてすぐ並びが変わったら、比べられないので時間だけで決める", () => {
    const f = started();
    f.run(-10, 30);
    f.at(40);
    f.streams = `2:${VIDEO}`;
    f.at(40.5);
    expect(f.seconds).toEqual([29.5]);
  });

  test("空いている途中で並びが変わっても 1 か所", () => {
    const f = started();
    f.run(-10, 30);
    f.streams = `2:${VIDEO}`;
    f.run(40, 45);
    expect(f.seconds).toEqual([29.5]);
  });

  test("選局を取り直したら、2 秒以上の空きを 1 か所にする", () => {
    const f = started();
    f.run(-10, 30);
    f.lose(4);
    f.drops.opened(START + 90_000);
    f.run(90, 120);
    expect(f.seconds).toEqual([29.5]);
  });

  test("番組の始まりをまたぐ空きは、番組の始まりから", () => {
    const f = started();
    f.run(-10, -5);
    f.lose(4);
    f.run(5, 20);
    expect(f.seconds).toEqual([0]);
  });

  test("前のか所から 10 秒以内に始まった長い空きは、同じか所に入れる", () => {
    const f = started();
    f.run(-10, 30);
    f.lose();
    f.run(30, 33);
    f.lose();
    f.run(80, 85);
    f.lose();
    f.run(85, 100);
    expect(f.seconds).toEqual([30]);
  });

  test("空きが続けて来たら、離れていれば別のか所", () => {
    const f = started();
    f.run(-10, 30);
    f.lose();
    f.run(40, 60);
    f.lose();
    f.run(70, 80);
    expect(f.seconds).toEqual([29.5, 59.5]);
  });
});

describe("始まりと終わり", () => {
  test("番組が始まってから届き始めたら、番組の始まりに 1 か所", () => {
    const f = started();
    f.run(20, 40);
    expect(f.seconds).toEqual([0]);
  });

  test("番組の途中で作った行は、30 秒までの選局を抜けにしない", () => {
    const row = { start_at: START, created_at: START + 600_000 };
    const quick = started(row, 600);
    quick.run(612, 640);
    expect(quick.seconds).toEqual([]);
    const slow = started(row, 600);
    slow.run(700, 720);
    expect(slow.seconds).toEqual([630]);
  });

  test("止まったまま録り終えたら、最後に届いた所に 1 か所", () => {
    const f = started();
    f.run(-10, 30);
    expect(f.drops.end(START + 31_000)).toEqual([]);
    expect(f.drops.end(START + 60_000)).toEqual([START + 29_500]);
  });

  test("書き込みを待った時間は、終わりの空きに入れない", () => {
    const f = started();
    f.run(-10, 30);
    f.drops.drained(START + 59_000);
    expect(f.drops.end(START + 60_000)).toEqual([]);
  });

  test("再起動をまたいだら、残っているか所に続けて、短くても 1 か所足す", () => {
    const drops = new DropPlaces(BEFORE, {
      places: [START + 5_000],
      writtenAt: START + 30_000,
    });
    const f = new Feeder(drops);
    drops.opened(START + 31_000);
    f.run(31, 60);
    expect(f.seconds).toEqual([5, 30]);
  });
});

describe("数えない間", () => {
  test("コピー禁止で保存を止めている間は空きにしない", () => {
    const f = started();
    f.run(-10, 30);
    f.drops.pause();
    f.lose(5);
    f.run(90, 100);
    f.drops.pause();
    expect(f.drops.end(START + 200_000)).toEqual([]);
  });

  test("コピー禁止の間に再起動しても空きにしない", () => {
    const drops = new DropPlaces(BEFORE, {
      places: [],
      writtenAt: START + 30_000,
    });
    const f = new Feeder(drops);
    drops.opened(START + 60_000);
    drops.pause();
    f.run(90, 100);
    expect(f.seconds).toEqual([]);
  });

  test("映像も音声も無い局は、数えていないことにする", () => {
    const f = started();
    f.streams = "";
    f.at(0, [f.packet(0x12)]);
    expect(f.drops.end(START + 60_000)).toBeNull();
  });

  test("映像も音声も無い時間が終わったら、そこから数える", () => {
    const f = started();
    f.streams = `6:${CAPTION}`;
    f.at(-10, [f.packet(CAPTION)]);
    f.streams = STREAMS;
    f.run(60, 70);
    f.lose();
    f.run(70, 80);
    expect(f.drops.end(START + 80_000)).toEqual([START + 70_000]);
  });

  test("音声だけの局は数える", () => {
    const f = started();
    f.streams = `15:${AUDIO}`;
    for (let at = -10; at < 30; at += 0.5) f.at(at, [f.packet(AUDIO)]);
    f.lose(2);
    f.at(30, [f.packet(AUDIO)]);
    expect(f.seconds).toEqual([30]);
  });
});

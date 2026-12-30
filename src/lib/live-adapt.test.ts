import { describe, expect, test } from "bun:test";

import { LAG_STEADY, stepOrder } from "./adapt";
import type { Notice } from "./live";
import {
  answersTo,
  holdsDown,
  LAG_LATE,
  LagMeter,
  LIGHT_NOTE,
  PROBE_LEAST,
  PROBE_MOST,
  probeBytes,
  probeRate,
  probeSize,
  RATE_LEAST,
  RATE_WINDOW,
  replacesWarning,
  RESTARTING_MOST,
  retryAfterMs,
  servedStep,
  settleStep,
  stepFields,
  Throughput,
  videoFrozen,
} from "./live-adapt";

type Tuned = Extract<Notice, { type: "tuned" }>;

const tuned = (over: Partial<Tuned>): Tuned => ({
  type: "tuned",
  channelType: "GR",
  channel: "27",
  codecs: "",
  codec: "h264",
  raw: false,
  rung: 0,
  audio: "0",
  audios: [],
  ...over,
});

/** **答えの段から、次にリクエストする段を決める** (`settleStep`) */
describe("答えの段に合わせる", () => {
  test("下げられなかったら、答えの段に合わせる", () => {
    expect(settleStep(0, 2, 2, null)).toEqual({
      asked: 0,
      settled: { from: 2, to: 0 },
      refused: true,
    });
  });

  test("前のリクエストへの答えが遅れて届いても、いまのリクエストへの答えで段を戻す", () => {
    // 段 2 をリクエストしたあとに、その前の段 0 への答え、段 2 への答えの順に届いた
    const late = settleStep(0, 2, 2, null);
    expect(settleStep(2, late.asked, late.asked, late.settled)).toEqual({
      asked: 2,
      settled: null,
      refused: false,
    });
  });

  test("答え直しで同じ段がもう一度届いても、合わせた段のまま", () => {
    const refused = settleStep(0, 2, 2, null);
    expect(
      settleStep(0, refused.asked, refused.asked, refused.settled),
    ).toEqual({ asked: 0, settled: refused.settled, refused: false });
  });

  test("データセーバーの上限で下がった答えは、リクエストした段を変えない", () => {
    expect(settleStep(3, 0, 3, null)).toEqual({
      asked: 0,
      settled: null,
      refused: false,
    });
  });
});

/** **段を変えてリクエストし直すときの指示** (`stepFields`。選局と追っかけで同じ) */
describe("段の指示の組み立て", () => {
  test("段 0 は再生できるコーデックだけを足す (形式はメニューの選択どおり。家の中なら MPEG-2 のまま)", () => {
    expect(stepFields(0, ["av1", "h264"])).toEqual({
      playable: ["av1", "h264"],
    });
  });

  test("段 0 には、段を下げて映らなかったものも外さない並び (`all`) を足す", () => {
    expect(stepFields(0, ["h264"], ["av1", "h264"])).toEqual({
      playable: ["av1", "h264"],
    });
    expect(stepFields(1, ["h264"], ["av1", "h264"])).toEqual({
      rung: 1,
      playable: ["h264"],
      raw: false,
    });
  });

  test("段 1〜3 は段と再生できるコーデックを足し、放送のままを外す (家の中の MPEG-2 から変換へ移る)", () => {
    expect(stepFields(2, ["hevc", "h264"])).toEqual({
      rung: 2,
      playable: ["hevc", "h264"],
      raw: false,
    });
  });

  test("音声だけは codec: audio と、音声を 96k にする段 3 (追っかけも同じ)", () => {
    expect(stepFields("audio", ["h264"])).toEqual({
      codec: "audio",
      rung: 3,
      raw: false,
    });
  });
});

/** **`tuned` から読む段** (`servedStep`) */
describe("再生中の段", () => {
  test("段を下げた変換はその段、音声だけは audio、放送のままは 0", () => {
    expect(servedStep(tuned({ rung: 2 }))).toBe(2);
    expect(servedStep(tuned({ codec: "audio", rung: 3 }))).toBe("audio");
    expect(servedStep(tuned({ raw: true, rung: 0 }))).toBe(0);
  });

  test("音声だけがいちばん軽い", () => {
    expect(stepOrder("audio")).toBeGreaterThan(stepOrder(3));
    expect(stepOrder(1)).toBeGreaterThan(stepOrder(0));
  });
});

/** **受け取りの速さ** (`Throughput`) */
describe("受け取りの速さ", () => {
  test("測り始めて少しの間は分からない", () => {
    const meter = new Throughput();
    meter.reset(0);
    meter.push(500, 100_000);
    expect(meter.rate(RATE_LEAST - 1)).toBeNull();
  });

  test("窓の中で受け取った量を bit/s にする", () => {
    const meter = new Throughput();
    meter.reset(0);
    // 1 秒に 125,000 バイト = 1 Mbit/s
    for (let at = 1_000; at <= 4_000; at += 1_000) meter.push(at, 125_000);
    expect(meter.rate(4_000)).toBe(1_000_000);
  });

  test("窓より古いものは数えない", () => {
    const meter = new Throughput();
    meter.reset(0);
    meter.push(1_000, 10_000_000);
    for (let at = 7_000; at <= 11_000; at += 1_000) meter.push(at, 125_000);
    expect(meter.rate(11_000)).toBe((5 * 125_000 * 8 * 1000) / RATE_WINDOW);
  });

  test("選局し直したら前のぶんは捨てて測り直す", () => {
    const meter = new Throughput();
    meter.reset(0);
    meter.push(3_000, 125_000);
    meter.reset(4_000);
    expect(meter.rate(5_000)).toBeNull();
  });
});

/** **`encode`・`pinned` の断り書きを、いまの断り書きの代わりに出すか** (`replacesWarning`) */
describe("断り書きの上書き", () => {
  const encode = "サーバのエンコードが追いつかないため、再生が止まります";

  test("何も出ていないときと、前に出した同じ文が残っているときは出す", () => {
    expect(replacesWarning("encode", "", null)).toBe(true);
    expect(replacesWarning("pinned", "", null)).toBe(true);
    expect(replacesWarning("encode", encode, encode)).toBe(true);
  });

  test("ほかの理由の断り書き (GPU からソフトウェアに切り替えた・混んでいた) は上書きしない", () => {
    const busy = "サーバが混んでいるため、画質を下げられませんでした";
    expect(replacesWarning("encode", busy, null)).toBe(false);
    expect(replacesWarning("pinned", busy, null)).toBe(false);
  });

  test("サーバが軽くしたあとも遅れているなら、軽くしたという文をエンコードの遅れの文で替える", () => {
    expect(replacesWarning("encode", LIGHT_NOTE.half, null)).toBe(true);
    expect(replacesWarning("encode", LIGHT_NOTE.gpu, null)).toBe(true);
    // 手で選んでいて回線が足りないのは別の理由。軽くした文は残す
    expect(replacesWarning("pinned", LIGHT_NOTE.half, null)).toBe(false);
  });
});

/** **放送に対する遅れの伸び** (`LagMeter`)。実時間と、届いた映像の端の差がどれだけ伸びたか */
describe("放送に対する遅れ", () => {
  /** `rate` 倍の速さで届く映像の端を、0.5 秒ごとに `seconds` 秒ぶん渡す */
  function feed(meter: LagMeter, seconds: number, rate: number): number {
    let now = 0;
    for (; now <= seconds * 1000; now += 500)
      meter.push(now, (now / 1000) * rate);
    return now - 500;
  }

  test("届く速さが足りていれば伸びない", () => {
    const meter = new LagMeter();
    const now = feed(meter, 10, 1);
    expect(meter.growth(now)).toBeCloseTo(0);
  });

  test("足りなければ、足りないぶん伸びる (2/3 しか届かなければ 4 秒で 1.3 秒ほど)", () => {
    const meter = new LagMeter();
    const now = feed(meter, 10, 2 / 3);
    expect(meter.growth(now)!).toBeGreaterThan(1);
  });

  test("4 秒ぶん測れるまでは null", () => {
    const meter = new LagMeter();
    const now = feed(meter, 3, 1);
    expect(meter.growth(now)).toBeNull();
  });

  test("キーフレームの塊が遅れて届く揺れは、両端のいちばん小さい遅れどうしで比べるので数えない", () => {
    const meter = new LagMeter();
    let now = 0;
    for (; now <= 10_000; now += 250) {
      // 1 秒に 1 回、0.4 秒遅れて届く
      const late = now % 1_000 === 500 ? 0.4 : 0;
      meter.push(now, now / 1000 - late);
    }
    expect(Math.abs(meter.growth(now - 250)!)).toBeLessThan(0.1);
  });

  test("前の刻みから LAG_LATE より空いた刻み (メインスレッドが塞がっていた) の端は使わず、最後に使えた端で比べる", () => {
    const meter = new LagMeter();
    const now = feed(meter, 10, 1);
    // 塞がっていた間に届いたものはまだ読まれていない (端は 0.7 秒遅れて見える)
    const late = now + LAG_LATE + 200;
    meter.push(late, late / 1000 - 0.7);
    expect(meter.growth(late)).toBeCloseTo(0);
    // 次の刻みは読み終えている
    meter.push(late + 500, (late + 500) / 1000);
    expect(meter.growth(late + 500)).toBeCloseTo(0);
  });

  test("端を測れない刻み (null) も刻みに数え、その次の読み終えた端を捨てない", () => {
    // CI で見た並び: 塞がって 1 秒空いた刻みで音を使い切って端が null、次は読み終えた端、その次は塞がった直後の古い端
    const meter = new LagMeter();
    const now = feed(meter, 10, 1);
    meter.push(now + 1_000, null);
    meter.push(now + 1_500, (now + 1_500) / 1000);
    const stale = now + 2_490;
    meter.push(stale, stale / 1000 - 0.7);
    expect(meter.growth(stale)!).toBeLessThan(LAG_STEADY);
  });

  test("端が大きく戻ったら (別のストリーム)、前の値と比べない", () => {
    const meter = new LagMeter();
    feed(meter, 10, 1);
    meter.push(11_000, 0.5);
    expect(meter.growth(11_000)).toBeNull();
  });
});

/** **上げる前に取る試しのデータ** (`probeBytes`・`probeRate`) */
describe("試しのデータ", () => {
  test("再生中の段のぶんを引いた残りを、1 秒ぶん取る。下限と上限に丸める", () => {
    // 6 Mbit/s 要って、いま 2 Mbit/s の段を再生中。残り 4 Mbit/s の 1 秒 = 500,000 バイト
    expect(probeBytes(6_000_000, 2_000_000)).toBe(500_000);
    expect(probeBytes(1_000_000, 2_000_000)).toBe(PROBE_LEAST);
    expect(probeBytes(1e9, 0)).toBe(PROBE_MOST);
  });

  test("最初の塊から最後の塊までで割る (最初の塊までは往復の待ち)", () => {
    expect(
      probeRate({
        startAt: 0,
        firstAt: 100,
        firstBytes: 10_000,
        lastAt: 1_100,
        bytes: 260_000,
      }),
    ).toBe(2_000_000);
  });

  test("塊が 1 つしか来なければ、取り始めてからで割る。何も来なければ null", () => {
    expect(
      probeRate({
        startAt: 0,
        firstAt: 50,
        firstBytes: 65_536,
        lastAt: 50,
        bytes: 65_536,
      }),
    ).toBeCloseTo((65_536 * 8 * 1000) / 50);
    expect(
      probeRate({
        startAt: 0,
        firstAt: null,
        firstBytes: 0,
        lastAt: 2_000,
        bytes: 0,
      }),
    ).toBeNull();
  });
});

/** **試しのデータの量の丸め** (`probeSize`。`GET /api/playback/probe?bytes=`) */
describe("試しのデータの量", () => {
  test("下限と上限に丸め、読めない値・無い値は下限にする", () => {
    expect(probeSize("500000")).toBe(500_000);
    expect(probeSize("10")).toBe(PROBE_LEAST);
    expect(probeSize("-5")).toBe(PROBE_LEAST);
    expect(probeSize("1e12")).toBe(PROBE_MOST);
    expect(probeSize("abc")).toBe(PROBE_LEAST);
    expect(probeSize(null)).toBe(PROBE_LEAST);
  });
});

/** **断られたあと次に測ってよいまで** (`retryAfterMs`) */
describe("Retry-After", () => {
  test("秒をミリ秒にする。無い・空・読めない値は既定の 10 秒", () => {
    expect(retryAfterMs("7")).toBe(7_000);
    expect(retryAfterMs(null)).toBe(10_000);
    expect(retryAfterMs("")).toBe(10_000);
    expect(retryAfterMs("soon")).toBe(10_000);
    expect(retryAfterMs("-1")).toBe(10_000);
  });
});

/** **音は進むのに映像だけ止まっているか** (`videoFrozen`) */
describe("映像だけの詰まり", () => {
  const base = {
    now: 10_000,
    frameAt: 8_000,
    least: 1_500,
    playing: true,
    audioOnly: false,
    hidden: false,
  };

  test("最後にコマが映ってから least たてば止まっている。届かなければ止まっていない", () => {
    expect(videoFrozen(base)).toBe(true);
    expect(videoFrozen({ ...base, frameAt: 8_600 })).toBe(false);
    expect(videoFrozen({ ...base, frameAt: 8_500 })).toBe(true);
  });

  test("まだ映っていない・鳴らしていない・音声だけ・画面が裏のときは見ない", () => {
    expect(videoFrozen({ ...base, frameAt: 0 })).toBe(false);
    expect(videoFrozen({ ...base, playing: false })).toBe(false);
    expect(videoFrozen({ ...base, audioOnly: true })).toBe(false);
    expect(videoFrozen({ ...base, hidden: true })).toBe(false);
  });
});

/**
 * サーバの入れ替え (`restarting`) と繋ぎ直しの前後は、回線が細いとして下げない (`holdsDown`)。上げることとデコードの遅れは止めない
 */
describe("入れ替えの前後に下げない", () => {
  test("restarting を受けてから RESTARTING_MOST の間と、holdUntil までは slow を見送る", () => {
    expect(holdsDown("slow", 1_000, 0, 0)).toBe(true);
    expect(holdsDown("slow", RESTARTING_MOST, 0, 0)).toBe(false);
    expect(holdsDown("slow", 1_000, null, 2_000)).toBe(true);
    expect(holdsDown("slow", 2_000, null, 2_000)).toBe(false);
  });

  test("slow でなければ見送らない (上げる・デコードの遅れ)", () => {
    expect(holdsDown("restored", 1_000, 0, 5_000)).toBe(false);
    expect(holdsDown("decode", 1_000, 0, 5_000)).toBe(false);
  });

  test("上げた段が映らずに戻すとき (revert) は、slow でも見送らない (前の段へ戻す)", () => {
    expect(holdsDown("slow", 1_000, 0, 5_000, true)).toBe(false);
    expect(holdsDown("slow", 1_000, null, 5_000, true)).toBe(false);
    expect(holdsDown("slow", 1_000, null, 5_000, false)).toBe(true);
  });
});

/** 接続は局を替えても使い回すので、前の局への答えがあとから届くことがある (`answersTo`) */
describe("tuned がどの局への答えか", () => {
  test("いま開いている局への答えだけを使う。前の局と追っかけへの答えは使わない", () => {
    expect(answersTo(tuned({ serviceId: 2 }), 2, null)).toBe(true);
    expect(answersTo(tuned({ serviceId: 1, broadcast: "hevc" }), 2, null)).toBe(
      false,
    );
    expect(
      answersTo(tuned({ channelType: "chase", channel: "2" }), 2, null),
    ).toBe(false);
  });

  test("追っかけ中は、その録画への答えだけを使う。直前のライブへの答えは使わない", () => {
    const chase = tuned({ channelType: "chase", channel: "7" });
    expect(answersTo(chase, null, 7)).toBe(true);
    expect(answersTo(chase, null, 8)).toBe(false);
    expect(answersTo(tuned({ channel: "7", serviceId: 1 }), null, 7)).toBe(
      false,
    );
  });
});

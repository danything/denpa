import { describe, expect, test } from "bun:test";

import { GRACE } from "#lib/adapt.js";

import {
  BEHIND_SPAN,
  DecodeLag,
  DROP_SPAN,
  FRAME_GAP_MOST,
  SETTLE_JUMP_AFTER,
  SLIP_MOST,
  slipHidden,
  SLIPPING_SPAN,
  UNSLIP_EVERY,
  UNSLIP_STEP,
  unslipper,
} from "./unslip";

/** 再生位置と止まっているかだけ持つ `<video>` */
function fakeVideo(currentTime: number, paused = false, seeking = false) {
  return { currentTime, paused, seeking } as HTMLVideoElement;
}

describe("映像だけ遅れたら飛び直す", () => {
  test("映した 1 枚が 0.1 秒を超えて遅れたら、1 コマぶん前へ飛ぶ", () => {
    const video = fakeVideo(10);
    const fix = unslipper(() => 0);
    expect(fix.check(video, 10 - SLIP_MOST - 0.01)).toBe(true);
    expect(video.currentTime).toBeCloseTo(10 + UNSLIP_STEP, 6);
  });

  test("0.1 秒までの遅れと、映像が先にあるときは飛ばない", () => {
    const video = fakeVideo(10);
    const fix = unslipper(() => 0);
    expect(fix.check(video, 10 - SLIP_MOST)).toBe(false);
    expect(fix.check(video, 10.5)).toBe(false);
    expect(video.currentTime).toBe(10);
  });

  test("飛ぶのは 3 秒に 1 回まで", () => {
    let now = 0;
    const video = fakeVideo(10);
    const fix = unslipper(() => now);
    expect(fix.check(video, 9)).toBe(true);
    now = UNSLIP_EVERY - 1;
    expect(fix.check(video, 9)).toBe(false);
    now = UNSLIP_EVERY;
    expect(fix.check(video, 9)).toBe(true);
  });

  test("止めている間と、飛んでいる最中は飛ばない", () => {
    const fix = unslipper(() => 0);
    expect(fix.check(fakeVideo(10, true), 9)).toBe(false);
    expect(fix.check(fakeVideo(10, false, true), 9)).toBe(false);
  });

  test("`jump` は遅れを見ずに飛び、`check` と同じく 3 秒に 1 回まで", () => {
    let now = 0;
    const video = fakeVideo(10);
    const fix = unslipper(() => now);
    expect(fix.jump(video)).toBe(true);
    expect(video.currentTime).toBeCloseTo(10 + UNSLIP_STEP, 6);
    now = UNSLIP_EVERY - 1;
    expect(fix.check(video, 9)).toBe(false);
    expect(fix.jump(video)).toBe(false);
  });
});

describe("映像の遅れが見えない端末 (詰まったら測らずに飛ぶ)", () => {
  test("Windows は見えない", () => {
    expect(
      slipHidden({
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0",
        userAgentData: { platform: "Windows" },
      }),
    ).toBe(true);
    expect(
      slipHidden({
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:145.0) Gecko/20100101 Firefox/145.0",
      }),
    ).toBe(true);
  });

  test("Android・Mac・iPhone は見える (映した 1 枚ごとの `check` が直す)", () => {
    expect(
      slipHidden({
        userAgent:
          "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36",
        userAgentData: { platform: "Android" },
      }),
    ).toBe(false);
    expect(
      slipHidden({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
      }),
    ).toBe(false);
    expect(
      slipHidden({
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1",
      }),
    ).toBe(false);
  });

  test("navigator が無い (サーバで描くとき) は見えるとして扱う", () => {
    expect(slipHidden(undefined)).toBe(false);
  });
});

describe("飛んだ直後の 1 コマは測らない", () => {
  test("自分で飛んだあと、次の 1 コマは測らず、その次から測る", () => {
    const video = fakeVideo(10);
    const fix = unslipper(() => 0);
    expect(fix.check(video, 9)).toBe(true);
    // 飛ぶ前のコマの時刻が残っている。遅れに数えない
    expect(fix.measure(video, 1)).toBeNull();
    expect(fix.measure(video, video.currentTime - 0.05)).toBeCloseTo(0.05, 6);
  });

  test("シークを知らされたら (`seeked`)、次の 1 コマは測らない", () => {
    const video = fakeVideo(100);
    const fix = unslipper(() => 0);
    fix.seeked(video);
    // 8 秒前のコマの時刻 (Android のエミュレータで「映像の遅れ 最大」が 8016ms になった)
    expect(fix.measure(video, 92)).toBeNull();
    expect(fix.check(video, 92)).toBe(true);
  });

  test("シークの最中は測らず、終わった次の 1 コマも測らない", () => {
    const state = { currentTime: 100, paused: false, seeking: true };
    const video = state as unknown as HTMLVideoElement;
    const fix = unslipper(() => 0);
    expect(fix.measure(video, 50)).toBeNull();
    state.seeking = false;
    expect(fix.measure(video, 50)).toBeNull();
    expect(fix.measure(video, 99.99)).toBeCloseTo(0.01, 6);
  });
});

/** 時計を進めながら、映したコマを `frames` 枚渡す。間隔は `gap` (ms)。飛んだら true */
function show(
  clock: { now: number },
  fix: ReturnType<typeof unslipper>,
  video: HTMLVideoElement,
  frames: number,
  gap = 40,
): boolean {
  let jumped = false;
  for (let i = 0; i < frames; i++) {
    clock.now += gap;
    if (fix.settleJump(video, {})) jumped = true;
  }
  return jumped;
}

/** 遅れを測れない端末の `unslipper` と、その時計 */
function hiddenFix(hidden = true) {
  const clock = { now: 0 };
  return { clock, fix: unslipper(() => clock.now, hidden) };
}

describe("遅れを測れない端末は、読み込んでから 5 秒映したところで 1 回飛ぶ", () => {
  test("5 秒前は飛ばず、5 秒で 1 回だけ飛ぶ", () => {
    const { clock, fix } = hiddenFix();
    const video = fakeVideo(10);
    // 最初のコマは前のコマが無いので足さない。40 ms ずつ 125 コマで 4,960 ms
    expect(show(clock, fix, video, SETTLE_JUMP_AFTER / 40)).toBe(false);
    expect(show(clock, fix, video, 1)).toBe(true);
    expect(video.currentTime).toBeCloseTo(10 + UNSLIP_STEP, 6);
    clock.now += UNSLIP_EVERY;
    expect(show(clock, fix, video, 500)).toBe(false);
  });

  test("コマの間隔が 250 ms を超えたぶんは足さない", () => {
    const { clock, fix } = hiddenFix();
    const video = fakeVideo(10);
    // 1 コマ 1 秒でも 250 ms ずつ。最初のコマは足さないので、21 コマ目で 5 秒
    expect(
      show(clock, fix, video, SETTLE_JUMP_AFTER / FRAME_GAP_MOST, 1_000),
    ).toBe(false);
    expect(show(clock, fix, video, 1, 1_000)).toBe(true);
  });

  test("止めている・シークの最中のコマは足さない", () => {
    const { clock, fix } = hiddenFix();
    const state = { currentTime: 10, paused: true, seeking: false };
    const video = state as unknown as HTMLVideoElement;
    expect(show(clock, fix, video, 200)).toBe(false);
    state.paused = false;
    state.seeking = true;
    expect(show(clock, fix, video, 200)).toBe(false);
    state.seeking = false;
    // 前のコマの時刻はシークの最中も進めているので、次のコマから 40 ms ずつ
    expect(show(clock, fix, video, 124)).toBe(false);
    expect(show(clock, fix, video, 1)).toBe(true);
  });

  test("5 秒になったとき飛べなければ飛ばず、飛べるようになった次のコマで飛ぶ", () => {
    const { clock, fix } = hiddenFix();
    const state = { currentTime: 10, paused: false, seeking: false };
    const video = state as unknown as HTMLVideoElement;
    expect(show(clock, fix, video, 120)).toBe(false);
    // 途切れで飛んだ。そこから 3 秒は飛べない
    expect(fix.stalled(video)).toBe(true);
    expect(show(clock, fix, video, 6)).toBe(false);
    clock.now += UNSLIP_EVERY;
    state.seeking = true;
    expect(fix.settleJump(video, {})).toBe(false);
    state.seeking = false;
    expect(fix.settleJump(video, {})).toBe(true);
  });

  test("`begin` で数え直し、もう 1 回飛べる。シークでは数え直さない", () => {
    const { clock, fix } = hiddenFix();
    const video = fakeVideo(10);
    expect(show(clock, fix, video, 126)).toBe(true);
    clock.now += UNSLIP_EVERY;
    fix.seeked(video);
    expect(show(clock, fix, video, 200)).toBe(false);
    fix.begin(video);
    expect(show(clock, fix, video, 125)).toBe(false);
    expect(show(clock, fix, video, 1)).toBe(true);
  });

  test("別の `<video>` の `begin` は映した時間を消さない", () => {
    const { clock, fix } = hiddenFix();
    const video = fakeVideo(10);
    const spare = fakeVideo(10);
    expect(show(clock, fix, video, 100)).toBe(false);
    fix.begin(spare);
    expect(show(clock, fix, video, 26)).toBe(true);
  });

  test("状態の無い `<video>` は、`begin` を呼んだ直後と同じに扱う", () => {
    const { clock, fix } = hiddenFix();
    const fresh = fakeVideo(10);
    const begun = fakeVideo(10);
    fix.begin(begun);
    expect(show(clock, fix, fresh, 126)).toBe(true);
    clock.now += UNSLIP_EVERY;
    expect(show(clock, fix, begun, 126)).toBe(true);
  });

  test("コマの時刻が無い (`requestVideoFrameCallback` が無い) ときは数えない", () => {
    const { clock, fix } = hiddenFix();
    const video = fakeVideo(10);
    for (let i = 0; i < 500; i++) {
      clock.now += 40;
      expect(fix.settleJump(video)).toBe(false);
    }
  });

  test("測れる端末では飛ばない。途切れても飛ばない", () => {
    const { clock, fix } = hiddenFix(false);
    const video = fakeVideo(10);
    expect(show(clock, fix, video, 500)).toBe(false);
    expect(fix.stalled(video)).toBe(false);
    expect(video.currentTime).toBe(10);
  });

  test("測れない端末は、途切れたら飛ぶ (3 秒に 1 回まで)", () => {
    const { clock, fix } = hiddenFix();
    const video = fakeVideo(10);
    expect(fix.stalled(video)).toBe(true);
    clock.now += UNSLIP_EVERY - 1;
    expect(fix.stalled(video)).toBe(false);
  });
});

describe("観る画面の途切れ (`waited` で印を付け、`resumed` で飛ぶ)", () => {
  test("最初のコマから 3 秒たったあとの途切れは、動き出したところで 1 回飛ぶ", () => {
    const { clock, fix } = hiddenFix();
    const video = fakeVideo(10);
    show(clock, fix, video, 1);
    clock.now += GRACE;
    fix.waited(video);
    expect(fix.resumed(video)).toBe(true);
    clock.now += UNSLIP_EVERY;
    expect(fix.resumed(video)).toBe(false);
  });

  test("最初のコマから 3 秒までと、まだコマが映っていないときの途切れは捨てる", () => {
    const { clock, fix } = hiddenFix();
    const video = fakeVideo(10);
    fix.waited(video);
    expect(fix.resumed(video)).toBe(false);
    show(clock, fix, video, 1);
    clock.now += GRACE - 1;
    fix.waited(video);
    expect(fix.resumed(video)).toBe(false);
    // `begin` で最初のコマも数え直す
    clock.now += 1;
    fix.begin(video);
    fix.waited(video);
    expect(fix.resumed(video)).toBe(false);
  });

  test("最後の `seeking` (自分で飛んだものも含む) から 3 秒までの途切れは捨てる", () => {
    const { clock, fix } = hiddenFix();
    const video = fakeVideo(10);
    show(clock, fix, video, 1);
    clock.now += GRACE;
    fix.seeked(video);
    clock.now += GRACE - 1;
    fix.waited(video);
    expect(fix.resumed(video)).toBe(false);
    clock.now += 1;
    fix.waited(video);
    expect(fix.resumed(video)).toBe(true);
    // 自分で飛んだ (`jump`) あとの `seeking`。そこから 3 秒の途切れも捨てる (飛ぶ → 途切れる → また飛ぶ、を回さない)
    fix.seeked(video);
    clock.now += GRACE - 1;
    fix.waited(video);
    // 3 秒に 1 回の間を過ぎても、印が無いので飛ばない
    clock.now += 1;
    expect(fix.resumed(video)).toBe(false);
  });

  test("シークの最中の途切れは捨てる", () => {
    const { clock, fix } = hiddenFix();
    const state = { currentTime: 10, paused: false, seeking: true };
    const video = state as unknown as HTMLVideoElement;
    show(clock, fix, video, 1);
    clock.now += GRACE;
    fix.waited(video);
    state.seeking = false;
    expect(fix.resumed(video)).toBe(false);
  });

  test("印を付けたあとシークしたら、その印では飛ばない", () => {
    const { clock, fix } = hiddenFix();
    const video = fakeVideo(10);
    show(clock, fix, video, 1);
    clock.now += GRACE;
    fix.waited(video);
    fix.seeked(video);
    expect(fix.resumed(video)).toBe(false);
  });

  test("飛べない間 (CM の先へ飛んでいる最中など) に動き出したら、印を下ろすだけ", () => {
    const { clock, fix } = hiddenFix();
    const video = fakeVideo(10);
    show(clock, fix, video, 1);
    clock.now += GRACE;
    fix.waited(video);
    expect(fix.resumed(video, false)).toBe(false);
    expect(fix.resumed(video)).toBe(false);
    expect(video.currentTime).toBe(10);
  });

  test("測れる端末では印を付けない", () => {
    const { clock, fix } = hiddenFix(false);
    const video = fakeVideo(10);
    show(clock, fix, video, 1);
    clock.now += GRACE;
    fix.waited(video);
    expect(fix.resumed(video)).toBe(false);
  });
});

describe("自分で飛んだシーク (`own`)", () => {
  test("`jump` のあとの `seeking` (`seeked`) で立ち、その `<video>` の `landed` で下りる", () => {
    const { fix } = hiddenFix();
    const video = fakeVideo(10);
    const spare = fakeVideo(10);
    expect(fix.own(video)).toBe(false);
    expect(fix.jump(video)).toBe(true);
    // 印は `seeking` を受けてから立つ
    expect(fix.own(video)).toBe(false);
    fix.seeked(video);
    expect(fix.own(video)).toBe(true);
    expect(fix.own(spare)).toBe(false);
    fix.landed(spare);
    expect(fix.own(video)).toBe(true);
    fix.landed(video);
    expect(fix.own(video)).toBe(false);
  });

  test("着く前に利用者がシークしたら (次の `seeking`)、そちらは自分で飛んだものにしない", () => {
    const { fix } = hiddenFix();
    const video = fakeVideo(10);
    fix.jump(video);
    fix.seeked(video);
    expect(fix.own(video)).toBe(true);
    fix.seeked(video);
    expect(fix.own(video)).toBe(false);
  });

  test("飛んでから 3 秒過ぎて受けた `seeking` は、自分で飛んだものにしない", () => {
    const { clock, fix } = hiddenFix();
    const video = fakeVideo(10);
    fix.jump(video);
    clock.now += GRACE;
    fix.seeked(video);
    expect(fix.own(video)).toBe(false);
  });

  test("`seeked` が来なくても 3 秒たてば下りる", () => {
    const { clock, fix } = hiddenFix();
    const video = fakeVideo(10);
    fix.jump(video);
    fix.seeked(video);
    clock.now += GRACE - 1;
    expect(fix.own(video)).toBe(true);
    clock.now += 1;
    expect(fix.own(video)).toBe(false);
  });

  test("測った遅れで飛んだときも立つ", () => {
    const { fix } = hiddenFix(false);
    const video = fakeVideo(10);
    expect(fix.check(video, 9)).toBe(true);
    fix.seeked(video);
    expect(fix.own(video)).toBe(true);
  });
});

describe("デコードが追いついていないか (`DecodeLag`)", () => {
  test("測った遅れで 15 秒に 3 回飛んだら追いついていない。2 回までと、古いものは数えない", () => {
    const lag = new DecodeLag();
    lag.jumped(0);
    lag.jumped(3_000);
    expect(lag.behind(3_000)).toBe(false);
    lag.jumped(6_000);
    expect(lag.behind(6_000)).toBe(true);
    // 最初の 1 回が 15 秒より古くなれば、また 2 回
    expect(lag.behind(BEHIND_SPAN + 1)).toBe(false);
  });

  test("捨てたコマが 10 秒で 2 割を超えたら追いついていない。Windows Edge の 5.6% では数えない", () => {
    const lag = new DecodeLag();
    lag.frames(0, 0, 0);
    // 30 コマ/秒で 10 秒、5.6% 捨てた
    lag.frames(DROP_SPAN, 300, 17);
    expect(lag.behind(DROP_SPAN)).toBe(false);
    // 次の 10 秒で半分捨てた (エミュレータの AV1 1080p)
    lag.frames(2 * DROP_SPAN, 600, 167);
    expect(lag.behind(2 * DROP_SPAN)).toBe(true);
  });

  test("コマが少ない間 (止めていた・裏) は、捨てた割合を数えない", () => {
    const lag = new DecodeLag();
    lag.frames(0, 0, 0);
    lag.frames(DROP_SPAN, 20, 10);
    expect(lag.behind(DROP_SPAN)).toBe(false);
  });

  test("遅れたあと 5 秒は再生を速めない", () => {
    const lag = new DecodeLag();
    expect(lag.slipping(0)).toBe(false);
    lag.late(1_000);
    expect(lag.slipping(1_000 + SLIPPING_SPAN - 1)).toBe(true);
    expect(lag.slipping(1_000 + SLIPPING_SPAN)).toBe(false);
  });

  test("作り直したら前の段のぶんを持ち越さない", () => {
    const lag = new DecodeLag();
    for (const at of [0, 3_000, 6_000]) lag.jumped(at);
    lag.reset();
    expect(lag.behind(6_000)).toBe(false);
    expect(lag.slipping(6_000)).toBe(false);
  });
});

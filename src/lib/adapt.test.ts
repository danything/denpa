import { describe, expect, test } from "bun:test";

import {
  type AdaptDecision,
  adaptNote,
  type AdaptSample,
  AUDIO_AFTER,
  AUDIO_SHARE,
  AUDIO_WINDOW,
  autoValue,
  BASE_GUESS_KBPS,
  ENCODE_LAG,
  GRACE,
  HOLD,
  LAG_GROW,
  LAG_STEADY,
  LIVE_UP_MARGIN,
  PROBE,
  PROBE_START,
  RungAdapter,
  stepLabel,
  THIN,
  UP_WAIT_LIVE,
  UP_WAIT_MOST,
  UP_WAIT_WATCH,
} from "./adapt";
import { ENCODE_SLOW, type Pace, SOURCE_GAP } from "./rungs";

/** HTTP の変換で、ffmpeg を待たずに済んでいるときの `speed` (`server/pace.ts` の `SPEED_MOST`) */
const SPEED_CAP = 10;

const calm: Omit<AdaptSample, "now"> = {
  route: "watch",
  current: 0,
  manual: false,
  throughput: null,
  ahead: 30,
  waiting: false,
  pace: null,
  baseKbps: null,
};

/** 先を使い切って詰まった (観る画面は、先が 2 秒を切っていないと詰まりを回線のせいにしない) */
const STUCK = { waiting: true, ahead: 0 };

type Over = Partial<AdaptSample> | ((now: number) => Partial<AdaptSample>);

/** `from` から `to` まで 1 秒ごとに刻み、最初に返したものとその時刻を返す */
function first(
  adapter: RungAdapter,
  from: number,
  to: number,
  over: Over,
): { at: number; decision: AdaptDecision } | null {
  for (let now = from; now <= to; now += 1_000) {
    const o = typeof over === "function" ? over(now) : over;
    const decision = adapter.tick({ ...calm, ...o, now });
    if (decision !== null) return { at: now, decision };
  }
  return null;
}

/**
 * ライブで、いつ見ても測ったばかりの十分な回線の速さ (`capacity`)。`at` を Infinity にすると、上げてよい状態が始まったあとに
 * 測ったもので、古くもない (`liveUp`)
 */
const ROOMY = { bps: 1e9, at: Number.POSITIVE_INFINITY };

/** 2 秒ごとに新しい `pace` を作る (サーバが送る間隔) */
function paces(make: (n: number) => Pace): (now: number) => Pace {
  const made = new Map<number, Pace>();
  return (now) => {
    const n = Math.floor(now / 2_000);
    if (!made.has(n)) made.set(n, make(n));
    return made.get(n)!;
  };
}

describe("下げる", () => {
  test("詰まったら、測った速さの 7 割から音声を引いた値に収まるいちばん高い段へ下げる", () => {
    const a = new RungAdapter();
    // 5 Mbit/s × 0.7 = 3.5 Mbit/s。段 1 (3 + 0.096 Mbit/s) が収まる
    expect(
      first(a, 0, 10_000, { waiting: true, ahead: 0, throughput: 5_000_000 }),
    ).toEqual({ at: GRACE, decision: { step: 1, reason: "slow" } });

    // 2.5 Mbit/s × 0.7 = 1.75 Mbit/s。段 2 (1.5 + 0.096) が収まる
    const b = new RungAdapter();
    expect(
      first(b, 0, 10_000, { waiting: true, ahead: 0, throughput: 2_500_000 })
        ?.decision,
    ).toEqual({ step: 2, reason: "slow" });

    // どの段も収まらなければ段 3
    const c = new RungAdapter();
    expect(
      first(c, 0, 10_000, { waiting: true, ahead: 0, throughput: 300_000 })
        ?.decision.step,
    ).toBe(3);
  });

  test("速さを測れなければ 2 段下げ、段 0 からは段 1 に移る", () => {
    const a = new RungAdapter();
    expect(
      first(a, 0, 10_000, { route: "live", current: 1, waiting: true })
        ?.decision.step,
    ).toBe(3);
    const b = new RungAdapter();
    expect(
      first(b, 0, 10_000, { route: "live", current: 0, waiting: true })
        ?.decision.step,
    ).toBe(1);
  });

  test("バッファが 2 秒を切って減り続けたら、詰まる前に下げる", () => {
    const a = new RungAdapter();
    // 1 秒に 0.5 秒ずつ減る。2 秒続いて 2 秒を切った 7 秒目に下げる
    const hit = first(a, 0, 20_000, (now) => ({
      route: "live",
      current: 1,
      ahead: Math.max(0, 4.5 - (now / 1_000) * 0.5),
    }));
    expect(hit).toEqual({ at: 6_000, decision: { step: 3, reason: "slow" } });
  });

  test("遅れを詰めるために少しずつ減るだけなら下げない", () => {
    const a = new RungAdapter();
    expect(
      first(a, 0, 20_000, (now) => ({
        route: "live",
        current: 1,
        ahead: 1.5 - (now / 1_000) * 0.05,
      })),
    ).toBeNull();
  });

  test("サーバの backlog が 3 秒続けて伸びたら下げる。伸びが止まれば下げない", () => {
    const a = new RungAdapter();
    const growing = paces((n) => ({
      backlog: n * 100_000,
      dropped: 0,
      speed: null,
    }));
    expect(
      first(a, 0, 20_000, (now) => ({
        route: "live",
        current: 1,
        ahead: 1,
        pace: growing(now),
      }))?.decision,
    ).toEqual({ step: 3, reason: "slow" });

    const b = new RungAdapter();
    const flat = paces(() => ({ backlog: 300_000, dropped: 0, speed: null }));
    expect(
      first(b, 0, 20_000, (now) => ({
        route: "live",
        current: 1,
        ahead: 1,
        pace: flat(now),
      })),
    ).toBeNull();
  });

  test("サーバが塊を捨てたら下げる。同じ pace の捨てた数は 1 回だけ数える", () => {
    const a = new RungAdapter();
    const pace: Pace = { backlog: 0, dropped: 2, speed: null };
    const at = (now: number) =>
      a.tick({ ...calm, route: "live", current: 1, manual: true, pace, now });
    expect(at(0)).toBeNull();
    // GRACE の間に届いた pace は、そのあとも数えない
    expect(at(GRACE)).toBeNull();
    const fresh = { ...pace };
    expect(
      a.tick({
        ...calm,
        route: "live",
        current: 1,
        manual: true,
        pace: fresh,
        now: GRACE + 1_000,
      }),
    ).toEqual({ step: 1, reason: "pinned" });
    expect(
      a.tick({
        ...calm,
        route: "live",
        current: 1,
        manual: true,
        pace: fresh,
        now: GRACE + 2_000,
      }),
    ).toBeNull();
  });
});

describe("観る画面で速さが足りないとき", () => {
  test("測った速さの 7 割がいまの段に足りない状態が 10 秒続いたら、バッファがあっても下げる", () => {
    const a = new RungAdapter();
    // 16 Mbit/s の MPEG-2 に 20 Mbit/s × 0.7 = 14 Mbit/s では足りない
    expect(
      first(a, 0, 60_000, {
        current: 0,
        baseKbps: 16_000,
        throughput: 20_000_000,
        ahead: 50,
      }),
    ).toEqual({ at: GRACE + THIN, decision: { step: 1, reason: "slow" } });

    // 段 2 (1.596 Mbit/s) に 2 Mbit/s × 0.7 = 1.4 Mbit/s では足りない
    const b = new RungAdapter();
    expect(
      first(b, 0, 60_000, { current: 2, throughput: 2_000_000, ahead: 50 })
        ?.decision,
    ).toEqual({ step: 3, reason: "slow" });
  });

  test("段 0 のビットレートが分からなければ BASE_GUESS_KBPS と比べる", () => {
    const a = new RungAdapter();
    // 12 Mbit/s × 0.7 = 8.4 Mbit/s は 10.5 Mbit/s に足りない
    expect(
      first(a, 0, 60_000, { current: 0, throughput: 12_000_000, ahead: 50 })
        ?.at,
    ).toBe(GRACE + THIN);
    expect(BASE_GUESS_KBPS).toBe(10_500);
  });

  test("足りていれば下げず、途中で足りれば数え直す", () => {
    const a = new RungAdapter();
    expect(
      first(a, 0, 60_000, {
        current: 0,
        baseKbps: 16_000,
        throughput: 25_000_000,
        ahead: 50,
      }),
    ).toBeNull();
    const b = new RungAdapter();
    expect(
      first(b, 0, 60_000, (now) => ({
        current: 0,
        baseKbps: 16_000,
        throughput: now % 8_000 === 0 ? 25_000_000 : 20_000_000,
        ahead: 50,
      })),
    ).toBeNull();
  });

  test("ライブでは速さを下げる引き金に使わない", () => {
    const a = new RungAdapter();
    expect(
      first(a, 0, 60_000, {
        route: "live",
        current: 0,
        baseKbps: 16_000,
        throughput: 2_000_000,
        ahead: 1,
      }),
    ).toBeNull();
  });
});

describe("観る画面で、届く速さがエンコードに縛られているとき", () => {
  /** 段 1 (3 + 0.096 Mbit/s) を実時間の 1.2 倍でエンコードしている。受け取りの速さもその 1.2 倍 */
  const BOUND = 1.2 * 3_096_000;
  const encodeBound = (wait: number | null) =>
    paces(() => ({ backlog: 0, dropped: 0, speed: 1.2, wait }));

  test("サーバが ffmpeg を待っていた割合のぶん回線は空いていたと見て、ローカルネットで下げない", () => {
    // 割合が届かなければ、受け取りの速さ × 0.7 (2.6 Mbit/s) が段 1 に足りず、10 秒で下げる (直す前の動き)
    const before = encodeBound(null);
    expect(
      first(new RungAdapter(), 0, 60_000, (now) => ({
        current: 1,
        throughput: BOUND,
        ahead: 20,
        pace: before(now),
      })),
    ).toEqual({ at: GRACE + THIN, decision: { step: 2, reason: "slow" } });
    // 8 割待っていたなら、回線は受け取りの速さの 5 倍出る
    const bound = encodeBound(0.8);
    expect(
      first(new RungAdapter(), 0, 60_000, (now) => ({
        current: 1,
        throughput: BOUND,
        ahead: 20,
        pace: bound(now),
      })),
    ).toBeNull();
  });

  test("回線が細ければ ffmpeg をほとんど待たないので、これまでどおり 10 秒で下げる", () => {
    // 2 Mbit/s ÷ 0.95 × 0.7 ≈ 1.47 Mbit/s は段 2 (1.596 Mbit/s) にも足りない
    const thin = paces(() => ({
      backlog: 0,
      dropped: 0,
      speed: SPEED_CAP,
      wait: 0.05,
    }));
    expect(
      first(new RungAdapter(), 0, 60_000, (now) => ({
        current: 1,
        throughput: 2_000_000,
        ahead: 20,
        pace: thin(now),
      })),
    ).toEqual({ at: GRACE + THIN, decision: { step: 3, reason: "slow" } });
  });

  test("割合が 1 でも、受け取りの速さの 10 倍までしか見ない", () => {
    // 0.3 Mbit/s × 10 × 0.7 = 2.1 Mbit/s は段 1 に足りない
    const full = encodeBound(1);
    expect(
      first(new RungAdapter(), 0, 60_000, (now) => ({
        current: 1,
        throughput: 300_000,
        ahead: 20,
        pace: full(now),
      }))?.at,
    ).toBe(GRACE + THIN);
  });

  test("割合が 1 に近くても、詰まれば受け取りの速さで比べて下げる (応答を溜める中継があると、回線が細くてもサーバは待たされない)", () => {
    // 2 Mbit/s ÷ (1 − 0.9) × 0.7 = 14 Mbit/s は段 1 に足りるが、受け取りの速さ × 0.7 = 1.4 Mbit/s は段 2 にも足りない
    const relayed = paces(() => ({
      backlog: 0,
      dropped: 0,
      speed: 1.2,
      wait: 0.9,
    }));
    expect(
      first(new RungAdapter(), 0, 60_000, (now) => ({
        current: 1,
        throughput: 2_000_000,
        ...STUCK,
        pace: relayed(now),
      })),
    ).toEqual({ at: GRACE, decision: { step: 3, reason: "slow" } });
  });

  test("先が埋まってサーバが測れなくなっても (wait が null)、最後に測った割合を使う", () => {
    const paused = paces((n) => ({
      backlog: 0,
      dropped: 0,
      speed: n < 3 ? 1.2 : null,
      wait: n < 3 ? 0.8 : null,
    }));
    expect(
      first(new RungAdapter(), 0, 60_000, (now) => ({
        current: 1,
        throughput: BOUND,
        ahead: 20,
        pace: paused(now),
      })),
    ).toBeNull();
  });

  test("止めていた時間を、送り残しが伸び続けた時間に数えない (止めている間の reset)", () => {
    // 10 秒まで観て、30 秒まで止めて、再開する。送り残しは再開した直後に 1 度だけ伸びる
    const resumed = (reset: boolean) => {
      const a = new RungAdapter();
      const before = { backlog: 0, dropped: 0, speed: 1.2, wait: null };
      const after = { ...before, backlog: 100_000 };
      const live = { route: "live", ahead: 3 } as const;
      expect(first(a, 0, 10_000, { ...live, pace: before })).toBeNull();
      if (reset) a.reset(30_000);
      return first(a, 30_500, 40_000, { ...live, pace: after });
    };
    expect(resumed(false)).toEqual({
      at: 30_500,
      decision: { step: 1, reason: "slow" },
    });
    expect(resumed(true)).toBeNull();
  });

  test("シークしたら (reset) 覚えた割合を捨て、新しいストリームで測り直す", () => {
    const a = new RungAdapter();
    const bound = encodeBound(0.8);
    expect(
      first(a, 0, 9_000, (now) => ({
        current: 1,
        throughput: BOUND,
        ahead: 20,
        pace: bound(now),
      })),
    ).toBeNull();
    a.reset(10_000);
    const fresh = encodeBound(null);
    expect(
      first(a, 10_000, 60_000, (now) => ({
        current: 1,
        throughput: BOUND,
        ahead: 20,
        pace: fresh(now),
      }))?.at,
    ).toBe(10_000 + GRACE + THIN);
  });

  test("上げるときは受け取りの速さだけを見る (エンコードが縛っている間に重い段へ上げない)", () => {
    // 4 Mbit/s は段 1 の 2 倍 (6.2 Mbit/s) に届かない。割合で割ると届くが、上げない
    const bound = paces(() => ({
      backlog: 0,
      dropped: 0,
      speed: 2.5,
      wait: 0.9,
    }));
    expect(
      first(new RungAdapter(), 0, 120_000, (now) => ({
        current: 2,
        throughput: 4_000_000,
        ahead: 20,
        pace: bound(now),
      })),
    ).toBeNull();
  });
});

describe("観る画面で、回線が足りているのに詰まったとき", () => {
  test("先にバッファがあるのに詰まったのは回線のせいにしない (ファイルの直再生で、デコードが一瞬遅れた)", () => {
    // AV1 のファイル (1.9 Mbit/s) を `<video>` で直再生。速さは測れない。先は 25 秒あり、10 秒目に 1 刻みだけ詰まった
    const a = new RungAdapter();
    expect(
      first(a, 0, 30_000, (now) => ({
        baseKbps: 1_900,
        ahead: 25,
        waiting: now === 10_000,
      })),
    ).toBeNull();
    // 先を使い切って詰まったのは、速さを測れなくても回線のせいと見る
    const b = new RungAdapter();
    expect(
      first(b, 0, 30_000, (now) => ({
        baseKbps: 1_900,
        ahead: now >= 10_000 ? 0 : 25,
        waiting: now >= 10_000,
      })),
    ).toEqual({ at: 10_000, decision: { step: 1, reason: "slow" } });
  });

  test("測った速さが段に足りている間は、接続が切れて先を使い切っても回線のせいにしない", () => {
    // MPEG-2 (13.7 Mbit/s) を 300 Mbit/s で受け取っていた。10 秒目に接続が切れ、先の 20 秒を使い切って詰まった。
    // 読んでいないので、速さは最後に測った値のまま
    const a = new RungAdapter();
    const cut = (now: number): Partial<AdaptSample> => {
      const ahead =
        now < 10_000 ? 20 : Math.max(0, 20 - (now - 10_000) / 1_000);
      return {
        baseKbps: 13_700,
        throughput: 300_000_000,
        ahead,
        waiting: ahead === 0,
      };
    };
    expect(first(a, 0, 60_000, cut)).toBeNull();
    // 手で選んでいても、足りないとは言わない
    const b = new RungAdapter();
    expect(
      first(b, 0, 60_000, (now) => ({ ...cut(now), manual: true })),
    ).toBeNull();
  });

  test("ファイルの直再生で、ブラウザが読むのを止めていれば、終わり際にバッファが減っても回線のせいにしない", () => {
    // 30 秒のファイルを読み終えている。先は終わりまでの長さなので、終わり際に 2 秒を切って減り続ける
    const ending = (now: number): Partial<AdaptSample> => ({
      baseKbps: 1_900,
      ahead: Math.max(0, 30 - now / 1_000),
    });
    // 読むのを止めていることを渡さなければ、終わり際に下げてしまう (直す前の動き)
    expect(first(new RungAdapter(), 0, 29_000, ending)).toEqual({
      at: 29_000,
      decision: { step: 1, reason: "slow" },
    });
    expect(
      first(new RungAdapter(), 0, 29_000, (now) => ({
        ...ending(now),
        idle: true,
      })),
    ).toBeNull();
  });

  test("飛んだ先をデコードし終えるまで詰まっても、ブラウザが読むのを止めていれば回線のせいにしない", () => {
    // AV1 のファイルを直再生。10 秒目に飛び、飛んだ先を出すまで 5 秒詰まる。先はブラウザの数え方で 1 秒しか無い
    const seek = (idle: boolean) => {
      const a = new RungAdapter();
      expect(first(a, 0, 9_000, { baseKbps: 1_900, idle })).toBeNull();
      a.reset(10_000);
      return first(a, 10_000, 15_000, (now) => ({
        baseKbps: 1_900,
        ahead: 1,
        waiting: now < 15_000,
        idle,
      }));
    };
    expect(seek(false)).toEqual({
      at: 10_000 + GRACE,
      decision: { step: 1, reason: "slow" },
    });
    expect(seek(true)).toBeNull();
  });

  test("ファイルの直再生で、ブラウザが読み続けたまま先を使い切ったら、これまでどおり下げる", () => {
    // 回線が細く、先が埋まらないのでブラウザは読むのを止めない。先が 10 秒から減っていき、使い切って詰まる
    const a = new RungAdapter();
    expect(
      first(a, 0, 30_000, (now) => {
        const ahead = Math.max(0, 10 - now / 1_000);
        return { baseKbps: 1_900, ahead, waiting: ahead === 0, idle: false };
      })?.decision,
    ).toEqual({ step: 1, reason: "slow" });
  });

  test("測った速さが段に足りなければ、これまでどおり詰まりで下げる", () => {
    // 15 Mbit/s × 0.7 = 10.5 Mbit/s は MPEG-2 の 13.7 Mbit/s に足りない
    const a = new RungAdapter();
    expect(
      first(a, 0, 30_000, {
        baseKbps: 13_700,
        throughput: 15_000_000,
        ahead: 0,
        waiting: true,
      }),
    ).toEqual({ at: GRACE, decision: { step: 1, reason: "slow" } });
  });

  test("ライブは先のバッファがあっても詰まりを数える (先は数秒しか溜めない)", () => {
    const a = new RungAdapter();
    expect(
      first(a, 0, 30_000, {
        route: "live",
        current: 1,
        ahead: 3,
        waiting: true,
      })?.decision,
    ).toEqual({ step: 3, reason: "slow" });
  });
});

describe("GRACE", () => {
  test("選局の直後 3 秒は詰まっても下げない", () => {
    const a = new RungAdapter();
    expect(first(a, 0, GRACE - 1_000, STUCK)).toBeNull();
    expect(first(a, GRACE, GRACE, STUCK)).not.toBeNull();
  });

  test("シークした直後も 3 秒は数えない", () => {
    const a = new RungAdapter();
    expect(first(a, 0, 5_000, {})).toBeNull();
    a.reset(6_000);
    expect(first(a, 6_000, 6_000 + GRACE - 1_000, STUCK)).toBeNull();
    expect(first(a, 6_000 + GRACE, 6_000 + GRACE, STUCK)).not.toBeNull();
  });
});

describe("行き来しない", () => {
  test("下げたあと 20 秒は、詰まっても続けて下げない", () => {
    const a = new RungAdapter();
    first(a, 0, 0, { route: "live", current: 1 });
    // 10 秒目に画面が段 2 に切り替えた
    const hit = first(a, 10_000, 60_000, {
      route: "live",
      current: 2,
      waiting: true,
    });
    expect(hit).toEqual({
      at: 10_000 + HOLD,
      decision: { step: 3, reason: "slow" },
    });
  });

  test("速さが次の段の 2 倍に届かなければ上げない", () => {
    const a = new RungAdapter();
    // 段 1 は 3.096 Mbit/s。2 倍は 6.192 Mbit/s
    expect(
      first(a, 0, 120_000, { current: 2, throughput: 6_000_000 }),
    ).toBeNull();
  });
});

describe("上げる", () => {
  test("観る画面は、次の段の 2 倍以上の速さが 20 秒続いたら 1 段上げる", () => {
    const a = new RungAdapter();
    expect(first(a, 0, 120_000, { current: 2, throughput: 6_500_000 })).toEqual(
      {
        at: GRACE + UP_WAIT_WATCH,
        decision: { step: 1, reason: "restored" },
      },
    );
  });

  test("段 0 へは、ファイルのビットレートの 2 倍以上が続いたときだけ戻す", () => {
    const a = new RungAdapter();
    // 16 Mbit/s の MPEG-2。2 倍は 32 Mbit/s
    expect(
      first(a, 0, 120_000, {
        current: 1,
        baseKbps: 16_000,
        throughput: 30_000_000,
      }),
    ).toBeNull();
    const b = new RungAdapter();
    expect(
      first(b, 0, 120_000, {
        current: 1,
        baseKbps: 16_000,
        throughput: 33_000_000,
      })?.decision,
    ).toEqual({ step: 0, reason: "restored" });
  });

  test("ライブは、足りない兆しが無い状態が 30 秒続き、測った回線の速さが次の段の 1.2 倍あれば 1 段上げる", () => {
    const a = new RungAdapter();
    const clear = paces(() => ({ backlog: 0, dropped: 0, speed: null }));
    expect(
      first(a, 0, 120_000, (now) => ({
        route: "live",
        current: 2,
        ahead: 1,
        pace: clear(now),
        capacity: ROOMY,
      })),
    ).toEqual({
      at: GRACE + UP_WAIT_LIVE,
      decision: { step: 1, reason: "restored" },
    });
  });

  test("ライブは時間がたっただけでは上げず、上げてよい状態が始まってから測った回線の速さを求める", () => {
    const a = new RungAdapter();
    const live = { route: "live" as const, current: 2 as const, ahead: 1 };
    // 測っていなければ上げない。待ちが明けたら、次の段 (3.096 Mbit/s) の 1.2 倍を測ってほしいと返す
    expect(first(a, 0, GRACE + UP_WAIT_LIVE - 1_000, live)).toBeNull();
    expect(a.wantProbe()).toBeNull();
    expect(
      first(a, GRACE + UP_WAIT_LIVE, GRACE + UP_WAIT_LIVE, live),
    ).toBeNull();
    expect(a.wantProbe()).toBeCloseTo(LIVE_UP_MARGIN * 3_096_000);
    // 上げてよい状態が始まる前に測ったものは使わない
    const stale = { bps: 1e9, at: GRACE - 1_000 };
    expect(
      first(a, GRACE + UP_WAIT_LIVE + 1_000, GRACE + UP_WAIT_LIVE + 1_000, {
        ...live,
        capacity: stale,
      }),
    ).toBeNull();
    // 測ったばかりで足りていれば上げる
    const at = GRACE + UP_WAIT_LIVE + 2_000;
    expect(
      first(a, at, at, { ...live, capacity: { bps: 4_000_000, at } })?.decision,
    ).toEqual({ step: 1, reason: "restored" });
  });

  test("ライブで測った回線の速さが足りなければ上げず、30 秒待ち直してまた測る (待ちは倍にしない)", () => {
    const a = new RungAdapter();
    const live = { route: "live" as const, current: 2 as const, ahead: 1 };
    const at = GRACE + UP_WAIT_LIVE;
    first(a, 0, at - 1_000, live);
    // 2 Mbit/s しか出ない回線。次の段 (3.096 Mbit/s) の 1.2 倍に届かない
    expect(
      first(a, at, at + 50_000, { ...live, capacity: { bps: 2_000_000, at } }),
    ).toBeNull();
    expect(a.upWait("live")).toBe(UP_WAIT_LIVE);
    // 足りないと分かった次の刻みから待ち直し、30 秒で明けたらまた測ってほしいと返す
    first(a, at + 51_000, at + 51_000, live);
    expect(a.wantProbe()).not.toBeNull();
  });

  test("ライブで段 0 へ戻すときは、段 0 で足りていたときに受け取っていた速さと比べる", () => {
    const a = new RungAdapter();
    // 段 0 で 15 Mbit/s 受け取っていた
    first(a, 0, 10_000, {
      route: "live",
      current: 0,
      ahead: 1,
      throughput: 15_000_000,
    });
    const live = { route: "live" as const, current: 1 as const, ahead: 1 };
    // 段を替えたあとの GRACE と HOLD、上げるまでの待ちを過ぎるまで刻む
    first(a, 11_000, 11_000 + HOLD + UP_WAIT_LIVE, live);
    expect(a.wantProbe()).toBeCloseTo(LIVE_UP_MARGIN * 15_000_000);
  });

  test("ライブで送れずに溜まっている間は上げない", () => {
    const a = new RungAdapter();
    const held = paces(() => ({ backlog: 50_000, dropped: 0, speed: null }));
    expect(
      first(a, 0, 120_000, (now) => ({
        route: "live",
        current: 2,
        ahead: 1,
        pace: held(now),
      })),
    ).toBeNull();
  });

  test("段 0 より上には上げない", () => {
    const a = new RungAdapter();
    expect(
      first(a, 0, 120_000, { current: 0, throughput: 100_000_000 }),
    ).toBeNull();
  });
});

describe("待ちの倍増", () => {
  test("上げて足りなければすぐ戻し、次に上げるまでの待ちを倍にする (上限 5 分)", () => {
    const a = new RungAdapter();
    const live = { route: "live" as const, ahead: 1, capacity: ROOMY };
    let now = 0;
    let current: 1 | 2 = 2;
    const waits: number[] = [];
    for (let round = 0; round < 6; round++) {
      // 上げるまで待つ
      const up = first(a, now, now + 600_000, { ...live, current });
      expect(up?.decision).toEqual({ step: 1, reason: "restored" });
      waits.push(a.upWait("live"));
      current = 1;
      // 上げた 5 秒後に詰まる。HOLD の間でもすぐ戻す
      first(a, up!.at + 1_000, up!.at + 1_000, { ...live, current });
      const back = first(a, up!.at + 5_000, up!.at + 5_000, {
        ...live,
        current,
        waiting: true,
      });
      expect(back?.decision).toEqual({ step: 2, reason: "slow" });
      current = 2;
      now = back!.at + 1_000;
    }
    expect(waits[0]).toBe(UP_WAIT_LIVE);
    expect(a.upWait("live")).toBe(UP_WAIT_MOST);
    expect(waits.slice(1)).toEqual([
      60_000, 120_000, 240_000, 300_000, 300_000,
    ]);
  });

  test("上げて 1 分足りていれば、待ちを元に戻す", () => {
    const a = new RungAdapter();
    const live = { route: "live" as const, ahead: 1, capacity: ROOMY };
    const up = first(a, 0, 120_000, { ...live, current: 2 })!;
    first(a, up.at + 1_000, up.at + 1_000, { ...live, current: 1 });
    first(a, up.at + 5_000, up.at + 5_000, {
      ...live,
      current: 1,
      waiting: true,
    });
    expect(a.upWait("live")).toBe(UP_WAIT_LIVE * 2);
    // 段 2 に戻したあと、また上げて今度は 1 分以上続いた
    first(a, up.at + 6_000, up.at + 6_000, { ...live, current: 2 });
    const again = first(a, up.at + 7_000, up.at + 600_000, {
      ...live,
      current: 2,
    })!;
    // 段 0 へ上げないように、送れずに溜まっている量を変えずに置く
    const queued: Pace = { backlog: 1, dropped: 0, speed: null };
    first(a, again.at + 1_000, again.at + PROBE + 2_000, {
      ...live,
      current: 1,
      pace: queued,
    });
    expect(a.upWait("live")).toBe(UP_WAIT_LIVE);
  });
});

describe("エンコードの遅れ", () => {
  test("エンコードが実時間に追いつかない間は、詰まっても段を下げず encode を返す", () => {
    const a = new RungAdapter();
    const slow = paces(() => ({ backlog: 0, dropped: 0, speed: 0.8 }));
    expect(
      first(a, 0, 30_000, (now) => ({
        route: "live",
        current: 0,
        waiting: true,
        ahead: 0,
        pace: slow(now),
      })),
    ).toEqual({
      at: GRACE + ENCODE_LAG,
      decision: { step: 0, reason: "encode" },
    });
  });

  test("速さ 0.99 のような 1 の前後の揺れは遅れと読まない (サーバと同じ ENCODE_SLOW で切る)", () => {
    const a = new RungAdapter();
    const jitter = paces(() => ({ backlog: 0, dropped: 0, speed: 0.99 }));
    expect(
      first(a, 0, 30_000, (now) => ({
        route: "live",
        current: 1,
        waiting: true,
        ahead: 0,
        pace: jitter(now),
      })),
    ).toEqual({ at: GRACE, decision: { step: 3, reason: "slow" } });
    expect(ENCODE_SLOW).toBeLessThan(0.99);
  });

  test("速さ 0 は測れていないと読み、encode を返さずに回線のぶんとして下げる (#2152)", () => {
    const a = new RungAdapter();
    const zero = paces(() => ({ backlog: 0, dropped: 0, speed: 0 }));
    expect(
      first(a, 0, 30_000, (now) => ({
        route: "live",
        current: 1,
        waiting: true,
        ahead: 0,
        pace: zero(now),
      })),
    ).toEqual({ at: GRACE, decision: { step: 3, reason: "slow" } });
  });
});

describe("手で選んでいるとき", () => {
  test("段を動かさず、足りないときに pinned だけを返す", () => {
    const a = new RungAdapter();
    expect(
      first(a, 0, 10_000, {
        current: 0,
        manual: true,
        waiting: true,
        ahead: 0,
        throughput: 1_000_000,
      }),
    ).toEqual({ at: GRACE, decision: { step: 0, reason: "pinned" } });
    const b = new RungAdapter();
    expect(
      first(b, 0, 120_000, {
        current: 2,
        manual: true,
        throughput: 100_000_000,
      }),
    ).toBeNull();
  });
});

describe("音声だけ", () => {
  test("段 3 に移って 10 秒たっても足りないままなら音声だけにする", () => {
    const a = new RungAdapter();
    expect(
      first(a, 0, 60_000, { route: "live", current: 3, waiting: true }),
    ).toEqual({
      at: GRACE + AUDIO_AFTER,
      decision: { step: "audio", reason: "slow" },
    });
  });

  test("止まっては少し動くを繰り返しても、直近 15 秒の 3 割以上が足りなければ音声だけにする", () => {
    const a = new RungAdapter();
    // 手元で 0.25 Mbit/s に絞って 360p を流したときの形。2 秒止まって 1 秒動く
    const got = first(a, 0, 60_000, (now) => ({
      route: "live",
      current: 3,
      waiting: now % 3_000 !== 0,
    }));
    expect(got?.decision).toEqual({ step: "audio", reason: "slow" });
    expect(got!.at).toBeGreaterThanOrEqual(GRACE + AUDIO_AFTER);
    expect(got!.at).toBeLessThan(GRACE + AUDIO_WINDOW);
  });

  test("足りない時間が 3 割に届かなければ、段 3 のまま", () => {
    const a = new RungAdapter();
    // 5 秒に 1 回、1 秒詰まる (2 割)
    expect(
      first(a, 0, 120_000, (now) => ({
        route: "live",
        current: 3,
        waiting: now % 5_000 === 0,
      })),
    ).toBeNull();
    expect(AUDIO_SHARE).toBeGreaterThan(0.2);
  });

  test("段 3 に下げた直後は、切り替えのあとの 20 秒 (HOLD) を待ってから音声だけにする", () => {
    const a = new RungAdapter();
    first(a, 0, 10_000, { route: "live", current: 2 });
    expect(
      first(a, 11_000, 60_000, { route: "live", current: 3, waiting: true }),
    ).toEqual({
      at: 11_000 + HOLD,
      decision: { step: "audio", reason: "slow" },
    });
  });

  test("シークしても (reset)、段 3 で足りなかった時間は持ち越す", () => {
    const a = new RungAdapter();
    first(a, 0, GRACE + 8_000, { route: "live", current: 3, waiting: true });
    a.reset(GRACE + 8_500);
    const got = first(a, GRACE + 9_000, 60_000, {
      route: "live",
      current: 3,
      waiting: true,
    });
    // reset のあとの GRACE は数えない。段 3 に着いてから 10 秒たっているので、数える最初の刻みで決める
    expect(got).toEqual({
      at: GRACE + 8_500 + GRACE + 500,
      decision: { step: "audio", reason: "slow" },
    });
  });

  test("音声だけから、段 3 の 2 倍の速さが続けば段 3 に戻す", () => {
    const a = new RungAdapter();
    // 段 3 は 0.696 Mbit/s。2 倍は 1.392 Mbit/s
    expect(
      first(a, 0, 120_000, { current: "audio", throughput: 1_400_000 })
        ?.decision,
    ).toEqual({ step: 3, reason: "restored" });
  });
});

/**
 * **放送に対する遅れの伸び** (`lag`)。バッファが中継・カーネル・リバースプロキシに隠れると、サーバの `backlog` は 0 のまま。
 * 手元で 2 Mbit/s に絞り 3 Mbit/s の段を流したとき、`backlog` は 0 のままで、2 Mbit/s のまま段 0 まで上がっていった
 */
describe("放送に対する遅れの伸び", () => {
  test("ライブで遅れが 4 秒に 0.6 秒以上伸びたら、backlog が 0 でも下げる", () => {
    const a = new RungAdapter();
    const clear: Pace = { backlog: 0, dropped: 0, speed: null };
    expect(
      first(a, 0, 10_000, {
        route: "live",
        current: 1,
        ahead: 1,
        pace: clear,
        lag: LAG_GROW - 0.1,
      }),
    ).toBeNull();
    expect(
      first(a, 11_000, 11_000, {
        route: "live",
        current: 1,
        ahead: 1,
        pace: clear,
        lag: LAG_GROW,
        throughput: 2_000_000,
      })?.decision,
    ).toEqual({ step: 3, reason: "slow" });
  });

  test("観る画面では使わない (先を溜めて読むので、遅れという物差しが無い)", () => {
    const a = new RungAdapter();
    expect(
      first(a, 0, 30_000, { current: 1, throughput: 5_000_000, lag: 5 }),
    ).toBeNull();
  });

  test("上げてみた段で遅れが伸びたら、HOLD の間でもすぐ戻す", () => {
    const a = new RungAdapter();
    const live = { route: "live" as const, ahead: 1, capacity: ROOMY };
    const up = first(a, 0, 120_000, { ...live, current: 2 })!;
    expect(up.decision).toEqual({ step: 1, reason: "restored" });
    first(a, up.at + 1_000, up.at + 1_000, { ...live, current: 1 });
    // GRACE (3 秒) のあとの最初の刻みで戻す
    expect(
      first(a, up.at + 2_000, up.at + 20_000, {
        ...live,
        current: 1,
        lag: 2,
      }),
    ).toEqual({
      at: up.at + 1_000 + GRACE,
      decision: { step: 2, reason: "slow" },
    });
    expect(a.upWait("live")).toBe(UP_WAIT_LIVE * 2);
  });

  test("上げた段が映り始めないとき (abandon) は、上げてみて足りなかったときと同じに待ちを倍にし、20 秒は動かさない", () => {
    const a = new RungAdapter();
    const live = { route: "live" as const, ahead: 1, capacity: ROOMY };
    const up = first(a, 0, 120_000, { ...live, current: 2 })!;
    a.abandon(up.at + PROBE_START);
    expect(a.upWait("live")).toBe(UP_WAIT_LIVE * 2);
    expect(
      first(
        a,
        up.at + PROBE_START + 1_000,
        up.at + PROBE_START + HOLD - 1_000,
        {
          ...live,
          current: 2,
          waiting: true,
        },
      ),
    ).toBeNull();
  });
});

describe("上げてみている間", () => {
  const live = { route: "live" as const, ahead: 1, capacity: ROOMY };
  // 段 0 へ上げないように、送れずに溜まっている量を変えずに置く
  const queued: Pace = { backlog: 1, dropped: 0, speed: null };

  test("手で選んだら上げてみていたことを捨て、手動を外した直後に前の段へ戻さない", () => {
    const a = new RungAdapter();
    const up = first(a, 0, 120_000, { ...live, current: 2 })!;
    first(a, up.at + 1_000, up.at + 1_000, { ...live, current: 1 });
    expect(
      first(a, up.at + 5_000, up.at + 8_000, {
        ...live,
        current: 1,
        manual: true,
      }),
    ).toBeNull();
    // 手動を外して詰まっても、HOLD の間は動かさない (上げてみて足りなかったとは見ない)
    expect(
      first(a, up.at + 9_000, up.at + 9_000, {
        ...live,
        current: 1,
        waiting: true,
      }),
    ).toBeNull();
    expect(a.upWait("live")).toBe(UP_WAIT_LIVE);
  });

  test("期限の刻みでちょうど足りなくても、待ちの倍数はその刻みで戻す", () => {
    const a = new RungAdapter();
    // 1 回失敗して待ちを倍にしておく
    const up = first(a, 0, 120_000, { ...live, current: 2 })!;
    first(a, up.at + 1_000, up.at + 1_000, { ...live, current: 1 });
    first(a, up.at + 5_000, up.at + 5_000, {
      ...live,
      current: 1,
      waiting: true,
    });
    first(a, up.at + 6_000, up.at + 6_000, { ...live, current: 2 });
    const again = first(a, up.at + 7_000, up.at + 600_000, {
      ...live,
      current: 2,
    })!;
    const switchedAt = again.at + 1_000;
    first(a, switchedAt, switchedAt + PROBE - 1_000, {
      ...live,
      current: 1,
      pace: queued,
    });
    const hit = first(a, switchedAt + PROBE, switchedAt + PROBE, {
      ...live,
      current: 1,
      waiting: true,
    });
    // 上げる前の段 (2) に戻すのではなく、ふつうに下げる
    expect(hit?.decision).toEqual({ step: 3, reason: "slow" });
    expect(a.upWait("live")).toBe(UP_WAIT_LIVE);
  });
});

describe("サーバが切り替えなかったとき", () => {
  test("refused のあと 20 秒は同じ段をリクエストし直さない", () => {
    const a = new RungAdapter();
    const short = { waiting: true, ahead: 0, throughput: 5_000_000 };
    expect(first(a, 0, 10_000, short)).toEqual({
      at: GRACE,
      decision: { step: 1, reason: "slow" },
    });
    a.refused(GRACE);
    expect(first(a, GRACE + 1_000, 60_000, short)).toEqual({
      at: GRACE + HOLD,
      decision: { step: 1, reason: "slow" },
    });
  });
});

/** **画面に出す文** (`stepLabel`・`autoValue`・`adaptNote`)。ライブも観る画面も同じ文 */
describe("画面に出す文", () => {
  test("自動の行の値は、段 0 は形式だけ、下げたら高さを添える、音声だけはそう出す", () => {
    expect(stepLabel(0, "MPEG-2")).toBe("MPEG-2");
    expect(stepLabel(2, "H.264")).toBe("H.264 540p");
    expect(stepLabel(1, "H.265")).toBe("H.265 720p");
    // 応答を受ける前はコーデックが分からない
    expect(stepLabel(3, "")).toBe("360p");
    expect(stepLabel("audio", "H.264")).toBe("音声だけ");
  });

  test("「自動」の行は添えるものを括弧に入れ、添えるものが無ければ「自動」だけ", () => {
    expect(autoValue(0, "MPEG-2")).toBe("自動 (MPEG-2)");
    expect(autoValue(2, "H.264")).toBe("自動 (H.264 540p)");
    expect(autoValue("audio", "")).toBe("自動 (音声だけ)");
    expect(autoValue(0, "")).toBe("自動");
  });

  test("段を動かしたときは、理由と替えた先を書く", () => {
    expect(adaptNote({ step: 2, reason: "slow" }, 0)).toBe(
      "回線が細いため、540p に下げました",
    );
    expect(adaptNote({ step: "audio", reason: "slow" }, 3)).toBe(
      "回線が細いため、音声だけにしました",
    );
    expect(adaptNote({ step: 1, reason: "restored" }, 2)).toBe(
      "回線が戻ったため、720p に上げました",
    );
    expect(adaptNote({ step: 3, reason: "restored" }, "audio")).toBe(
      "回線が戻ったため、360p の映像に戻しました",
    );
    expect(adaptNote({ step: 0, reason: "restored" }, 1)).toBe(
      "回線が戻ったため、元の画質に戻しました",
    );
  });

  test("エンコードの遅れと手で選んでいるときは、段を動かさない理由とすること", () => {
    expect(adaptNote({ step: 1, reason: "encode" }, 1)).toBe(
      "サーバのエンコードが追いつかないため、再生が止まります",
    );
    expect(adaptNote({ step: 0, reason: "pinned" }, 0)).toBe(
      "回線が細いため、再生が止まります。コーデックを「自動」にすると、画質を下げて再生を続けます",
    );
  });
});

describe("端末のデコードが追いつかない (`behind`)", () => {
  test("「自動」なら 1 段下げ、その段から上へはもう上げない", () => {
    const adapter = new RungAdapter();
    expect(
      first(adapter, 0, 2 * GRACE, {
        route: "live",
        current: 1,
        behind: true,
      }),
    ).toEqual({ at: GRACE, decision: { step: 2, reason: "decode" } });
    // 下げたあとは回線が十分でも、追いつかなかった段 (1) へは戻さない
    expect(
      first(adapter, 2 * GRACE, 2 * GRACE + UP_WAIT_MOST + HOLD, {
        route: "live",
        current: 2,
        capacity: ROOMY,
      }),
    ).toBeNull();
  });

  test("形式を手で選んでいるときは段を動かさない", () => {
    const adapter = new RungAdapter();
    expect(
      first(adapter, 0, 60_000, {
        route: "live",
        current: 1,
        manual: true,
        behind: true,
      }),
    ).toBeNull();
  });

  test("いちばん軽い段からは下げない (音声だけにはしない)", () => {
    const adapter = new RungAdapter();
    expect(
      first(adapter, 0, 60_000, { route: "live", current: 3, behind: true }),
    ).toBeNull();
  });

  test("いちばん軽い段で追いつかなくても、あとで音声だけになったら段 3 へは戻す", () => {
    const adapter = new RungAdapter();
    first(adapter, 0, 10_000, { current: 3, behind: true });
    expect(
      first(adapter, 10_000, 130_000, {
        current: "audio",
        throughput: 1_400_000,
      })?.decision,
    ).toEqual({ step: 3, reason: "restored" });
  });

  test("断り書きは追いつかない理由と下げた先", () => {
    expect(adaptNote({ step: 2, reason: "decode" }, 1)).toBe(
      "再生が追いつかないため、540p に下げました",
    );
  });
});

/**
 * **ライブで、届いた端が放送に遅れていないのに詰まったのは、回線のせいにしない** (`LAG_STEADY`)。メインスレッドを 1.5 秒ごとに
 * 0.7 秒塞いだ E2E では、遅れの伸びは 0.05 秒のまま、音を使い切って止まったのを「回線が細いため」と下げていた
 */
describe("届いているのに詰まったとき", () => {
  const live = { route: "live" as const, current: 0 as const, ahead: 0 };

  test("遅れが伸びていなければ、詰まってもバッファが減っても下げない", () => {
    const a = new RungAdapter();
    expect(
      first(a, 0, 30_000, {
        ...live,
        waiting: true,
        lag: LAG_STEADY - 0.15,
        throughput: 16_000_000,
      }),
    ).toBeNull();
  });

  test("遅れが少しでも伸びていれば (届く速さが段の 95% ほどを切る)、詰まったら下げる", () => {
    const a = new RungAdapter();
    expect(
      first(a, 0, 30_000, {
        ...live,
        waiting: true,
        lag: LAG_STEADY,
        throughput: 16_000_000,
      })?.decision,
    ).toEqual({ step: 1, reason: "slow" });
  });

  test("遅れを測れていない間 (選局から 4 秒) は、これまでどおり詰まりで下げる", () => {
    const a = new RungAdapter();
    expect(
      first(a, 0, 30_000, { ...live, waiting: true, lag: null })?.decision,
    ).toEqual({ step: 1, reason: "slow" });
  });
});

/**
 * **チューナーから届かない間があったら、段を下げず、エンコードの遅れにも数えない** (`Pace.gap`・`SOURCE_GAP`)。
 * サーバが送る量そのものが減るので、画面からは細い回線と同じに見える
 */
describe("チューナーの途切れ", () => {
  const gapped = (speed: number | null) =>
    paces(() => ({ backlog: 0, dropped: 0, speed, gap: SOURCE_GAP }));

  test("詰まっても段は下げず、source を返す (段はいまのまま)", () => {
    const a = new RungAdapter();
    const pace = gapped(null);
    expect(
      first(a, 0, 30_000, (now) => ({
        route: "live",
        current: 0,
        ahead: 0,
        waiting: true,
        lag: 2,
        pace: pace(now),
      }))?.decision,
    ).toEqual({ step: 0, reason: "source" });
  });

  test("足りない兆しが無ければ何も返さない", () => {
    const a = new RungAdapter();
    const pace = gapped(null);
    expect(
      first(a, 0, 30_000, (now) => ({
        route: "live",
        current: 0,
        ahead: 1,
        lag: 0,
        pace: pace(now),
      })),
    ).toBeNull();
  });

  test("届かない間に下がったエンコードの速さは、エンコードの遅れに数えない", () => {
    const a = new RungAdapter();
    const pace = gapped(0.8);
    expect(
      first(a, 0, 30_000, (now) => ({
        route: "live",
        current: 1,
        ahead: 1,
        lag: 0,
        pace: pace(now),
      })),
    ).toBeNull();
  });

  test("途切れが窓から外れたら (gap が SOURCE_GAP 未満)、これまでどおり下げる", () => {
    const a = new RungAdapter();
    const pace = paces(() => ({
      backlog: 0,
      dropped: 0,
      speed: null,
      gap: SOURCE_GAP - 1,
    }));
    expect(
      first(a, 0, 30_000, (now) => ({
        route: "live",
        current: 0,
        ahead: 0,
        waiting: true,
        lag: 2,
        pace: pace(now),
      }))?.decision,
    ).toEqual({ step: 1, reason: "slow" });
  });

  test("断り書きは、チューナーから届かないことと再生が止まることを書く", () => {
    expect(adaptNote({ step: 0, reason: "source" }, 0)).toBe(
      "チューナーから放送が届かない間があるため、再生が止まります",
    );
  });
});

describe("上限 (`top`。データセーバー)", () => {
  test("観る画面は、回線が十分でも上限より重い段へ上げない", () => {
    const a = new RungAdapter();
    expect(
      first(a, 0, 120_000, { current: 3, throughput: 1e9, top: 3 }),
    ).toBeNull();
  });

  test("ライブは上限で止め、上げる前に回線も測らない", () => {
    const a = new RungAdapter();
    const clear = paces(() => ({ backlog: 0, dropped: 0, speed: null }));
    expect(
      first(a, 0, 120_000, (now) => ({
        route: "live",
        current: 3,
        ahead: 1,
        pace: clear(now),
        capacity: ROOMY,
        top: 3,
      })),
    ).toBeNull();
    expect(a.wantProbe()).toBeNull();
  });

  test("段 0 で詰まっても、下げ先は上限より重くしない (速さを測れなければ段 1 だったところを段 3)", () => {
    const a = new RungAdapter();
    expect(
      first(a, 0, 10_000, {
        route: "live",
        current: 0,
        waiting: true,
        top: 3,
      })?.decision,
    ).toEqual({ step: 3, reason: "slow" });
  });

  test("端末のデコードが追いつかないときも、上限より重い段にしない", () => {
    const a = new RungAdapter();
    expect(
      first(a, 0, 2 * GRACE, {
        route: "live",
        current: 0,
        behind: true,
        top: 3,
      })?.decision,
    ).toEqual({ step: 3, reason: "decode" });
  });

  test("段 3 で足りなければ、これまでどおり音声だけにする", () => {
    const a = new RungAdapter();
    const decision = first(a, 0, AUDIO_AFTER + AUDIO_WINDOW + 60_000, {
      current: 3,
      ...STUCK,
      throughput: 50_000,
      top: 3,
    })?.decision;
    expect(decision?.step).toBe("audio");
  });

  test("音声だけからは、上限の段まで戻す", () => {
    const a = new RungAdapter();
    expect(
      first(a, 0, 300_000, { current: "audio", throughput: 1e9, top: 3 })
        ?.decision,
    ).toEqual({ step: 3, reason: "restored" });
  });
});

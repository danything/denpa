/**
 * **映像だけ遅れたら、その場へ飛び直す。** ライブ・追っかけ (`player/core.svelte.ts`) と観る画面で同じ決まり。
 *
 * デコードが間に合わないと映像だけ取り残され、Chrome は遅れたまま出し続けて戻らない (実機の Android)。
 * 音と字幕は再生位置に乗るので、口の動きだけずれる。飛び直すとデコーダは積み残しを捨てて出し直す。
 * 遅れは映した 1 枚の時刻 (`requestVideoFrameCallback` の `mediaTime`) と再生位置の差で測る
 * ([frames.ts](frames.ts))。
 *
 * **遅れを測れない端末 (`slipHidden`。Windows) では、測らずに飛ぶ。** `<video>` に動画を読み込んでから (`loadstart`) 映した時間が
 * `SETTLE_JUMP_AFTER` になったところで 1 回と、途切れたあと動き出したとき。ライブ・追っかけ・観る画面で同じ決まり。
 * 映像の遅れは overlay の表示の遅れで、開いた直後に GPU が混むとできると見ている (#3484。実機では確かめていない)
 */

import { GRACE } from "#lib/adapt.js";

/**
 * 映像だけがこれだけ遅れたら飛び直す (秒)。声と口のずれが分かりはじめるのが 0.1 秒あたり。
 * 実機で無事なときの遅れは最大 0.058 秒だったので、飛んでばかりにはならない (0.15 では分かるのに直らなかった)
 */
export const SLIP_MOST = 0.1;

/** 飛び直す間隔の下限 (ms)。**デコードが追いつかない状態は飛んでも直らない** */
export const UNSLIP_EVERY = 3_000;
/*
 * コマ落ちでは飛び直さない。実機の Windows Edge は落ち着いたあとでも絶えず 5.6% 落ちていて、合図にすると
 * 3 秒ごとに飛び続けた (飛ぶたびに音が 0.02 秒飛ぶ)。飛んでもコマ落ちは減らなかった
 */

/** 飛び直す幅 (秒)。**同じ値を入れ直すのは飛んだことにならない**ので、1 コマぶんだけ前へ */
export const UNSLIP_STEP = 0.02;

/**
 * 遅れを測れない端末で、`<video>` に動画を読み込んでから映した時間がこれだけ (ms) になったら、測らずに 1 回飛ぶ (`settleJump`)。
 * 選局の直後にコマ落ちが増える間と、サーバのエンコーダの立ち上がりが済む見込みで決めた。実測の値ではない。
 * 遅すぎると最初のうちずれたまま、早すぎると GPU が混んでいる最中に飛んで遅れがまたできる
 */
export const SETTLE_JUMP_AFTER = 5_000;
/** 映した時間に 1 コマで足す上限 (ms)。止めていた間や裏のタブにいた間を、映した時間に数えない */
export const FRAME_GAP_MOST = 250;

/** 映した 1 枚が再生位置からどれだけ遅れているか (秒。進んでいれば 0) */
function slipOf(currentTime: number, mediaTime: number): number {
  return Math.max(currentTime - mediaTime, 0);
}

/** `<video>` ごとの状態 (`unslipper`)。状態の無い `<video>` は、`begin` を呼んだ直後と同じに扱う */
interface Watch {
  /** 映した時間 (ms) */
  shown: number;
  /** 前に映したコマの時刻 (ms)。`begin` の直後は null */
  lastAt: number | null;
  /** `begin` のあと最初に映したコマの時刻 (ms) */
  firstAt: number | null;
  /** `begin` のあと、もう飛んだ (`settleJump`) */
  spent: boolean;
  /** 最後の `seeking` の時刻 (ms。自分で飛んだものも含む) */
  seekAt: number;
  /** 途切れた (`waited`)。動き出したら飛ぶ (`resumed`) */
  waited: boolean;
  /** 自分で飛んだ時刻 (ms)。その `seeking` を受けたら null (`seeked`) */
  ownAt: number | null;
  /** 自分で飛んだシークの `seeking` を受けた時刻 (ms)。そのシークが着く (`landed`) か、次の `seeking` を受けたら null (`own`) */
  landingAt: number | null;
}

function fresh(): Watch {
  return {
    shown: 0,
    lastAt: null,
    firstAt: null,
    spent: false,
    seekAt: Number.NEGATIVE_INFINITY,
    waited: false,
    ownAt: null,
    landingAt: null,
  };
}

/**
 * 飛び直しの処理 (ライブと観る画面で 1 つずつ)。映した 1 枚ごとに `check` を呼ぶ (測るだけなら `measure`、測った遅れで
 * 飛ぶなら `fix`)。遅れが測れなくても飛び直すときは `jump`。どれも飛び直したら true。止めている間・飛んでいる最中は
 * 飛ばない。連発はさせない (`UNSLIP_EVERY`)
 *
 * **飛んだ直後の 1 コマは測らない。** 飛んだあと最初に届くコマは、飛ぶ前のコマの時刻を持っていることがある。
 * 再生位置だけ先へ進んでいるので、遅れが飛んだ幅ぶん (8〜10 秒) に見え、「映像の遅れ 最大」が 8016ms になった
 * (Android のエミュレータ)。自分で飛んだとき (`jump`) と、`seeking` を知らされたとき (`seeked`) に立てる
 *
 * `hidden` は遅れを測れない端末か (`slipHidden`)。そのときだけ `settleJump`・`stalled`・`resumed` が測らずに飛ぶ。
 * 映した時間は `<video>` ごとに数える。観る画面は裏の `<video>` で次の段を用意し、ライブも段の入れ替えで 2 つを行き来するので、
 * 1 つにすると裏の `loadstart` が表の `<video>` の映した時間を消す
 */
export function unslipper(now: () => number = Date.now, hidden = false) {
  let after = 0;
  /** 次の 1 コマは飛ぶ前の時刻かもしれない */
  let stale = false;
  const watches = new WeakMap<HTMLVideoElement, Watch>();
  function watch(video: HTMLVideoElement): Watch {
    let found = watches.get(video);
    if (found === undefined) {
      found = fresh();
      watches.set(video, found);
    }
    return found;
  }
  function jump(video: HTMLVideoElement): boolean {
    const at = now();
    if (at < after || video.paused || video.seeking) return false;
    after = at + UNSLIP_EVERY;
    video.currentTime += UNSLIP_STEP;
    stale = true;
    watch(video).ownAt = at;
    return true;
  }
  /** 測らずに飛ぶ (遅れを測れない端末だけ) */
  function stalled(video: HTMLVideoElement): boolean {
    return hidden && jump(video);
  }
  /** 映した 1 枚の遅れ (秒)。飛んでいる最中と、飛んだ直後の 1 コマは null */
  function measure(video: HTMLVideoElement, mediaTime: number): number | null {
    if (video.seeking) {
      stale = true;
      return null;
    }
    if (stale) {
      stale = false;
      return null;
    }
    return slipOf(video.currentTime, mediaTime);
  }
  /** 測った遅れが `SLIP_MOST` を超えていたら飛ぶ */
  function fix(video: HTMLVideoElement, slip: number): boolean {
    if (slip <= SLIP_MOST) return false;
    return jump(video);
  }
  return {
    check(video: HTMLVideoElement, mediaTime: number): boolean {
      const slip = measure(video, mediaTime);
      return slip !== null && fix(video, slip);
    },
    measure,
    fix,
    jump,
    stalled,
    /**
     * 再生位置が飛んだ (`seeking`。自分で飛んだものも含む)。次の 1 コマは測らない。
     * 自分で飛んだ印は、飛んだあと最初に受けた `seeking` 1 回にだけ使う。そのシークが着く前に利用者がシークしても、
     * そちらを自分で飛んだものと取り違えない
     */
    seeked(video: HTMLVideoElement): void {
      stale = true;
      const watched = watch(video);
      const at = now();
      watched.seekAt = at;
      watched.landingAt =
        watched.ownAt !== null && at < watched.ownAt + GRACE ? at : null;
      watched.ownAt = null;
      // シークでデコーダの積み残しは捨てられるので、その前の途切れでは飛ばない
      watched.waited = false;
    },
    /**
     * 動画を読み込みはじめた (`loadstart`)。映した時間と途切れの印を消し、また 1 回飛べるようにする。
     * 同じ MediaSource のまま段を替えたときとシークでは `loadstart` が来ないので、数え直さない
     */
    begin(video: HTMLVideoElement): void {
      const watched = watch(video);
      watched.shown = 0;
      watched.lastAt = null;
      watched.firstAt = null;
      watched.spent = false;
      watched.waited = false;
    },
    /**
     * 映した 1 枚ごとに呼ぶ。遅れを測れない端末で、映した時間が `SETTLE_JUMP_AFTER` になったら 1 回飛ぶ。
     * 足すのは再生していてシークの最中でないコマだけで、1 コマで `FRAME_GAP_MOST` まで。飛べなかったら次のコマで試し直す。
     * `frame` が無い (`requestVideoFrameCallback` が無く、止めていても呼ばれる) ときは数えない
     */
    settleJump(video: HTMLVideoElement, frame?: unknown): boolean {
      if (!hidden || frame === undefined) return false;
      const watched = watch(video);
      const at = now();
      watched.firstAt ??= at;
      if (watched.lastAt !== null && !video.paused && !video.seeking)
        watched.shown += Math.min(at - watched.lastAt, FRAME_GAP_MOST);
      watched.lastAt = at;
      if (watched.spent || watched.shown < SETTLE_JUMP_AFTER) return false;
      if (!jump(video)) return false;
      watched.spent = true;
      return true;
    },
    /**
     * 途切れた (観る画面の `waiting`)。動き出したら飛ぶ印を付ける。最初のコマから `GRACE` までと、
     * 最後の `seeking` から `GRACE` までと、シークの最中は付けない (読み込みとシークでは必ず上がる)
     */
    waited(video: HTMLVideoElement): void {
      if (!hidden || video.seeking) return;
      const watched = watch(video);
      const at = now();
      if (watched.firstAt === null || at < watched.firstAt + GRACE) return;
      if (at < watched.seekAt + GRACE) return;
      watched.waited = true;
    },
    /** 動き出した (観る画面の `playing`)。途切れの印があれば下ろし、`jump` なら飛ぶ (CM の先へ飛んでいる最中などは印を下ろすだけ) */
    resumed(video: HTMLVideoElement, jump = true): boolean {
      const watched = watch(video);
      if (!watched.waited) return false;
      watched.waited = false;
      return jump && stalled(video);
    },
    /**
     * 自分で飛んだシークの最中か。その `seeking` を受けて (`seeked`) から、着くか (`landed`)、次の `seeking` を受けるか、
     * `seeking` を受けてから `GRACE` が過ぎるまで
     */
    own(video: HTMLVideoElement): boolean {
      const at = watches.get(video)?.landingAt ?? null;
      return at !== null && now() < at + GRACE;
    },
    /** シークが着いた (DOM の `seeked`)。自分で飛んだ印を下ろす */
    landed(video: HTMLVideoElement): void {
      const watched = watches.get(video);
      if (watched !== undefined) watched.landingAt = null;
    },
  };
}

/**
 * **映像の遅れが JS から見えない端末か。** Windows のブラウザは映像を overlay に出すので、`mediaTime` は
 * 再生位置どおりのまま、画面の映像だけ遅れる (`slip` が 0 のままずれる)。`requestVideoFrameCallback` の
 * `presentationTime`・`expectedDisplayTime` もコンポジタに渡した時刻と見込みで、画面に出た時刻を含まない (Chromium の
 * `video_frame_compositor.cc`)。こういう端末だけ、読み込んでから 5 秒後と、途切れたあとに測らずに飛び直す (`unslipper`)。
 * **測れる端末で詰まるたびに飛ぶと、遅れていなくても音が 0.02 秒ずつ飛ぶ** (回線を絞った
 * 手元の再現で、遅れは最大 0.022 秒なのに 20 秒で 5 回飛んだ)。測れる端末の遅れは、映した 1 枚ごとの `check` が直す
 */
export function slipHidden(
  nav:
    | { userAgent: string; userAgentData?: { platform?: string } }
    | undefined = typeof navigator === "undefined" ? undefined : navigator,
): boolean {
  if (nav === undefined) return false;
  const platform = nav.userAgentData?.platform;
  if (platform !== undefined && platform !== "") return platform === "Windows";
  return /Windows/.test(nav.userAgent);
}

/** 測った遅れで飛び直したのがこの回数… */
const BEHIND_JUMPS = 3;
/** …この長さ (ms) の中に続いたら、デコードが追いついていない */
export const BEHIND_SPAN = 15_000;
/**
 * 捨てたコマがこの割合を超えたら、デコードが追いついていない。Windows Edge は落ち着いていても 5.6% 捨て続けるので、
 * その 3 倍より上にする。エミュレータで AV1 1080p が追いつかなかったときは約 50% だった
 */
const BEHIND_DROPS = 0.2;
/** 捨てたコマの割合を見る長さ (ms)。これより短い間と、`BEHIND_FRAMES` に満たない間は数えない */
export const DROP_SPAN = 10_000;
const BEHIND_FRAMES = 150;
/** 遅れたか飛んだあと、これだけ (ms) は再生を速めない */
export const SLIPPING_SPAN = 5_000;

/**
 * **デコードが追いついていないか** (ライブの `<video>`)。飛び直しても遅れが戻るなら、その端末にはその段が重い。
 * エミュレータで AV1 1080p を観たとき、3 秒ごとに 82 回飛び直しても遅れはすぐ戻り、コマも半分捨てていた。
 * 「自動」の画質ならこれを合図に段を下げる (`adapt.ts` の `AdaptSample.behind`)。
 * **遅れているあいだは再生を速めない** (`slipping`)。遅れを詰めようと 1.05 倍で回すと、デコードがさらに重くなる。
 * 数えるのは測った遅れで飛んだときだけ (`jumped`)。測れない端末が測らずに飛ぶぶん (`slipHidden`) は数えない
 */
export class DecodeLag {
  private jumps: number[] = [];
  private lateAt = Number.NEGATIVE_INFINITY;
  private from: { at: number; total: number; dropped: number } | null = null;
  private share = 0;

  /** 測った遅れが `SLIP_MOST` を超えた (飛んだかどうかによらない) */
  late(now: number): void {
    this.lateAt = now;
  }

  /** 測った遅れで飛び直した */
  jumped(now: number): void {
    this.late(now);
    this.jumps.push(now);
    while (this.jumps.length > 0 && this.jumps[0]! <= now - BEHIND_SPAN)
      this.jumps.shift();
  }

  /** 出したコマと捨てたコマの数 (通し。`getVideoPlaybackQuality`) */
  frames(now: number, total: number, dropped: number): void {
    if (this.from === null || total < this.from.total) {
      this.from = { at: now, total, dropped };
      return;
    }
    if (now - this.from.at < DROP_SPAN) return;
    const shown = total - this.from.total;
    this.share =
      shown >= BEHIND_FRAMES ? (dropped - this.from.dropped) / shown : 0;
    this.from = { at: now, total, dropped };
  }

  /** デコードが追いついていない (段を下げる合図) */
  behind(now: number): boolean {
    const recent = this.jumps.filter((at) => at > now - BEHIND_SPAN).length;
    return recent >= BEHIND_JUMPS || this.share > BEHIND_DROPS;
  }

  /** 遅れている最中 (再生を速めない) */
  slipping(now: number): boolean {
    return now - this.lateAt < SLIPPING_SPAN;
  }

  /** MediaSource を作り直した・段を替えた。前の段のぶんは持ち越さない */
  reset(): void {
    this.jumps = [];
    this.lateAt = Number.NEGATIVE_INFINITY;
    this.from = null;
    this.share = 0;
  }
}

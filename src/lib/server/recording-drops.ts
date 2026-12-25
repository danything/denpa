import { PACKET, packetPid } from "@danything/arib/psi";

import { MOST_DROP_PLACES } from "../format";
import { Continuity } from "./continuity";

/** 空きとみなす、映像も音声も届かない長さ (ms)。`video_loss` の「映像が無かった所」と同じ */
const GAP = 2_000;
/** 1 か所にまとめる長さ (ms)。か所の始まりから数えるので、長く乱れた録画は 10 秒ごとに 1 か所になる */
const MERGE = 10_000;
/** 選局の直後に数えない長さ (ms)。落ち着く前の並びが混じる (エージェントの `ContinuityCount.Settle` と同じ) */
const SETTLE = 1_000;
/** 空きが明けてから、カウンタの飛びを待つ長さ (ms) */
const AFTER_GAP = 1_000;
/** 番組が始まってから作った行で、選局にかかってよい長さ (ms) */
const TUNE_GRACE = 30_000;

/** 字幕・文字スーパーの stream_type。間が空くので見ない */
const CAPTION = "6";

/** `ServiceFilter.streams` (`種別:PID` の並び) から、映像と音声の PID を読む */
function mediaPids(streams: string): Set<number> {
  const pids = new Set<number>();
  for (const entry of streams.split(",")) {
    const [type, pid] = entry.split(":");
    if (pid !== undefined && type !== CAPTION) pids.add(Number(pid));
  }
  return pids;
}

/**
 * **録画のドロップを、起きた時刻ごとのか所にまとめる** (`recordings.drop_places`。docs/data.md)。
 *
 * 保存する TS の映像と音声のパケットを見て、連続性カウンタの飛び・誤りの印と、2 秒以上届かなかった空きを数える。
 * 同じ接続の中の空きは、前後でカウンタが飛んでいたときだけ数える。保存先が遅かったりサーバの処理が止まったりしただけなら、
 * TS は手前のバッファに残り、カウンタが続いたまま後から届く。取り直しや再起動をまたぐ空きは比べられないので、時間だけで決める
 */
export class DropPlaces {
  readonly places: number[];
  private readonly startAt: number;
  private readonly continuity = new Continuity();
  private streams: string | null = null;
  private pids = new Set<number>();
  /** 映像か音声を、この回に見たか */
  private sawMedia = false;
  /** 映像か音声のパケットを最後に受け取った時刻 */
  private seen: number;
  /** 前の `seen` から後でカウンタを忘れたか。空きの前後をカウンタで比べられない */
  private blind = true;
  /** 直前に明けた空きの始まりと、明けた時刻 */
  private gap: { from: number; ended: number } | null = null;
  /** 最後のか所にまとめる終わりの時刻 */
  private until = -Infinity;
  /** 再起動をまたいだ。最初に届いたら、2 秒に満たなくても空きとして扱う */
  private resumed: boolean;
  /** コピー禁止で保存を止めているか */
  private paused = false;
  /** ストリームを開いてからまだ書いていないか */
  private opening = true;
  private settledAt = -Infinity;
  /** 今の塊で映像か音声を受け取ったか (`drained`) */
  private fed = false;

  /**
   * @param from 続きから録るときは、残っているか所と、書き足す前のファイルの更新時刻。録り始めなら null
   */
  constructor(
    recording: { start_at: number; created_at: number },
    from: { places: readonly number[]; writtenAt: number } | null,
  ) {
    this.startAt = recording.start_at;
    this.places = [...(from?.places ?? [])];
    this.resumed = from !== null;
    if (from !== null) {
      this.seen = from.writtenAt;
      const last = this.places.at(-1);
      if (last !== undefined) this.until = last + MERGE;
    } else {
      this.seen =
        recording.created_at < recording.start_at
          ? recording.start_at
          : recording.created_at + TUNE_GRACE;
    }
  }

  /** ストリームを開いた (最初の選局も、取り直しも) */
  opened(now: number): void {
    this.forget(now);
    this.opening = true;
  }

  /** コピー禁止なので保存しなかった。この間は空きに数えない */
  pause(): void {
    this.paused = true;
  }

  /**
   * 保存する塊を渡す。か所が増えたら true。
   * `out` は `ServiceFilter` が返したもの (188 バイトのパケットの並び)、`streams` はそのあとの `ServiceFilter.streams`
   */
  feed(out: Uint8Array, streams: string | null, now: number): boolean {
    const before = this.places.length;
    this.fed = false;
    if (this.opening) {
      this.opening = false;
      this.settledAt = now + SETTLE;
    }
    let fresh = this.paused;
    if (streams !== null && streams !== this.streams) {
      // 映像も音声も無い時間が終わった。PMT を読む前 (null) からの変化は含めない
      if (this.streams !== null && this.pids.size === 0) fresh = true;
      this.streams = streams;
      this.pids = mediaPids(streams);
      this.forget(now);
    }
    if (this.paused) this.forget(now);
    this.paused = false;
    if (fresh) {
      this.seen = now;
      this.blind = false;
      this.resumed = false;
    }
    if (this.pids.size > 0) {
      this.sawMedia = true;
      for (let at = 0; at + PACKET <= out.length; at += PACKET) {
        const packet = out.subarray(at, at + PACKET);
        if (this.pids.has(packetPid(packet))) this.packet(packet, now);
      }
    }
    return this.places.length > before;
  }

  /** 塊を書き終えた。書き込みを待った時間を空きに入れない */
  drained(now: number): void {
    if (this.fed) this.seen = now;
  }

  /**
   * 録り終えた。`stopped` は録画を止めた時刻。残す値を返す。
   * 映像も音声も一度も無ければ、何も数えていないので null
   */
  end(stopped: number): number[] | null {
    const silent = this.streams !== null && this.pids.size === 0;
    if (!this.paused && !silent && stopped - this.seen >= GAP)
      this.add(this.seen, stopped);
    return this.sawMedia || this.places.length > 0 ? this.places : null;
  }

  private packet(packet: Uint8Array, now: number): void {
    const lost = this.continuity.push(packet);
    if (lost !== 0 && now >= this.settledAt) this.add(this.lostAt(now), now);
    if (lost === "error") return;
    if (now - this.seen >= GAP || this.resumed) {
      this.gap = { from: this.seen, ended: now };
      if (this.blind) this.add(this.seen, now);
    }
    this.seen = now;
    this.blind = false;
    this.resumed = false;
    this.fed = true;
  }

  /** 見つけた抜けの時刻。空いている途中か、明けてすぐなら、空きの始まりにする */
  private lostAt(now: number): number {
    if (now - this.seen >= GAP) return this.seen;
    return this.gapJustEnded(now)?.from ?? now;
  }

  private gapJustEnded(now: number): { from: number; ended: number } | null {
    return this.gap !== null && now - this.gap.ended <= AFTER_GAP
      ? this.gap
      : null;
  }

  /** カウンタを忘れる。空きが明けた直後なら、もう比べられないので時間だけで 1 か所にする */
  private forget(now: number): void {
    const gap = this.gapJustEnded(now);
    if (gap !== null) this.add(gap.from, now);
    this.gap = null;
    this.continuity.forget();
    this.blind = true;
  }

  private add(from: number, now: number): void {
    // 番組が始まる前の抜けは残さない。始まりをまたぐ空きは、番組の始まりからにする
    if (now < this.startAt) return;
    const at = Math.max(from, this.startAt);
    if (at >= this.until) {
      if (this.places.length < MOST_DROP_PLACES) this.places.push(at);
      this.until = at + MERGE;
    }
    if (at < now) this.until = Math.max(this.until, now + MERGE);
  }
}

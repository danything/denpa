/**
 * **控えから、いまの放送時刻までに書かれたものを順に出す** (画面に触らない所。単体テストで見る)。
 *
 * - **前の W から今の W までに書かれたもの**を出す。W が戻った・大きく飛んだ (シーク・局の切り替え) ときは、
 *   飛んだ先から出し直す (飛んだぶんをまとめて出さない)
 * - 届いたときに W を過ぎていても 10 秒以内なら次に出す (サーバを通るぶん遅れて届く)。
 *   それより古いものは出さない
 * - 録画は `ahead` ms 先まで出せる (枠の外から流し始めるぶん。`lanes.ts` の `lead`)。飛んだかどうかは W だけで見る
 *   (光を消して `ahead` が縮んでも、飛んだことにしない)
 */
import { type Comment, CommentStore } from "./comments";

/** 届いたのが遅れても出す幅 */
const LATE_MS = 10_000;
/** これより大きく W が進んだら、飛んだとみなす (再生の詰まりで 1 回に進む幅より十分大きく) */
const JUMP_MS = 10_000;
/**
 * これより大きく W が戻ったら、飛んだとみなす。時計の合わせ直し (`clock` の通知) で W は少し戻ることがあり、
 * そのたびに流れているものを消さないように
 */
const BACK_MS = 1_000;

/**
 * 放送時刻が飛んだか (シーク・局の切り替え。流すほうの `Cursor` と右の一覧で同じ)。一覧は、飛んだら
 * 上へスクロールしていてもいちばん下 (飛んだ先のいま) へ戻す
 */
export function jumped(last: number | null, w: number): boolean {
  return last !== null && (w < last - BACK_MS || w - last > JUMP_MS);
}
/** ライブで、控えを前後あわせて 2 時間に収め直す間隔 (放送時刻の ms)。毎回見るほどのことではない */
const TRIM_EVERY = 60_000;

/** 1 回の `take` の結果 */
export interface Take {
  comments: Comment[];
  /** 飛んだ。流れているものを消して、行を空ける */
  jumped: boolean;
}

export class Cursor {
  store = new CommentStore();
  /**
   * 控えを捨てないか (録画と追っかけ)。番組のぶんしか増えず、録画の過去ログは開いたときの 1 回しか取らないので、
   * 捨てると 2 時間を超える録画の途中からコメントが出なくなる
   */
  keepsAll = false;
  /** 前の W */
  private last: number | null = null;
  /** ここまで出した (W に `ahead` を足したところの、いちばん先) */
  private upTo = 0;
  private late: Comment[] = [];
  private trimmedAt = Number.NEGATIVE_INFINITY;

  /** コメントを控えに足す。`span` はその区間を埋めたことにする */
  receive(comments: readonly Comment[], span?: [number, number]): void {
    const added = this.store.add(comments, span);
    if (this.last === null) return;
    const upTo = this.upTo;
    // 届いたときにもう出したところを過ぎていたもの。10 秒以内なら次の `take` で出す
    for (const comment of added)
      if (comment.at <= upTo && comment.at > upTo - LATE_MS)
        this.late.push(comment);
  }

  /** いまの放送時刻 `w` (録画はその `ahead` ms 先) までに書かれたもののうち、まだ出していないもの */
  take(w: number, ahead = 0): Take {
    const last = this.last;
    if (last === null || jumped(last, w)) {
      this.last = w;
      this.upTo = w;
      this.late = [];
      return { comments: [], jumped: last !== null };
    }
    // 少し戻った・進んでいない。遅れて届いたものだけ出し、W は進めない
    const late = this.late.filter((c) => c.at > w - LATE_MS);
    this.late = [];
    if (w > last) this.last = w;
    const to = w + Math.max(0, ahead);
    if (to <= this.upTo) return { comments: late, jumped: false };
    const comments = [...late, ...this.store.between(this.upTo, to)];
    this.upTo = to;
    if (!this.keepsAll && Math.abs(w - this.trimmedAt) > TRIM_EVERY) {
      this.trimmedAt = w;
      this.store.trim(w);
    }
    return { comments, jumped: false };
  }

  /** 流していない間 (オフ) に進んだぶんは出さない。次の `take` で出し直す */
  pause(): void {
    this.last = null;
    this.late = [];
  }

  /** 局が替わった。控えも捨てる */
  reset(): void {
    this.store = new CommentStore();
    this.pause();
  }
}

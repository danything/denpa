/**
 * **実況のコメントの形と、時刻つきの控え** (端末の中)。
 *
 * 持つのは本文と投稿時刻と、`mail` のうち色・位置・大きさのコマンドだけ (`command.ts`)。
 * 端末が受けるのはどれも denpa のサーバが詰め直したもの (`live.ts` の `readLiveComment`)
 */
import type { Style } from "./command";

/** 流すコメント。`at` は投稿時刻 (unix ms。公式のものはニコニコ、ほかは NX-Jikkyo のサーバの時計) */
export interface Comment {
  at: number;
  text: string;
  /** 色・位置・大きさ。既定 (白・流れる・中) なら無い */
  style?: Style;
  /** この端末から書き込んだもの (流れる字の下に空色の短い線) */
  mine?: true;
  /** 同じ回を流した別の局のコメントなら、その局名 (録画だけ) */
  station?: string;
}

/** ライブで控えに持つ長さ。前後あわせてこれを超えたら、再生位置から遠いほうから捨てる (長く観てもメモリが増え続けない) */
export const KEEP_SPAN = 2 * 60 * 60_000;

type Span = [from: number, to: number];

/** 同じ時刻・同じ本文のものを 1 つにするキー (控えと、右の一覧の行で同じ) */
export function commentKey(comment: Comment): string {
  return `${comment.at}\u0000${comment.text}`;
}

/**
 * **時刻つきのコメントの控え。** 観ている局 (録画) ごとに 1 つ。
 *
 * - コメントは投稿時刻の順に並べる。同じ時刻・同じ本文のものは 1 つにする (過去ログとライブの購読
 *   (`/api/jikkyo/feed`) の境目で同じものが 2 度来る。公式から取り込んだものはどちらも同じ投稿時刻を持つ)
 * - **埋めた区間** (`[from, to)` の集まり) も持つ。過去ログに何度も同じ区間を訊かないため
 */
export class CommentStore {
  private readonly list: Comment[] = [];
  private readonly keys = new Set<string>();
  private spans: Span[] = [];

  /**
   * コメントを足す。`span` を渡すと、その区間を「埋めた」ことにする (中にコメントが無くても)。
   * 足したもののうち、前から持っていなかったものを返す
   */
  add(comments: readonly Comment[], span?: Span): Comment[] {
    const added: Comment[] = [];
    for (const comment of comments) {
      const key = commentKey(comment);
      if (this.keys.has(key)) continue;
      this.keys.add(key);
      this.list.splice(this.after(comment.at), 0, comment);
      added.push(comment);
    }
    if (span !== undefined && span[0] < span[1]) this.mark(span);
    return added;
  }

  /** `from < at ≤ to` のコメント (時刻の順) */
  between(from: number, to: number): Comment[] {
    return this.list.slice(this.after(from), this.after(to));
  }

  /** `from < at ≤ to` のコメントの数 (勢い。並べ直さずに数える) */
  count(from: number, to: number): number {
    return Math.max(0, this.after(to) - this.after(from));
  }

  /**
   * `from < at ≤ to` のうち、`keep` を満たす新しいほうから `limit` 件 (時刻の順で返す)。
   * 後ろから見ていき、`limit` 件そろったら止める (区間が長くても、見るのは要るぶんだけ)
   */
  latest(
    from: number,
    to: number,
    limit: number,
    keep: (comment: Comment) => boolean = () => true,
  ): Comment[] {
    const out: Comment[] = [];
    const lo = this.after(from);
    for (let i = this.after(to) - 1; i >= lo && out.length < limit; i--) {
      const comment = this.list[i]!;
      if (keep(comment)) out.push(comment);
    }
    return out.reverse();
  }

  /** `from < at ≤ to` のうち、`keep` を満たす古いほうから `limit` 件 (`latest` の逆向き。一覧の「この先」) */
  earliest(
    from: number,
    to: number,
    limit: number,
    keep: (comment: Comment) => boolean = () => true,
  ): Comment[] {
    const out: Comment[] = [];
    const hi = this.after(to);
    for (let i = this.after(from); i < hi && out.length < limit; i++) {
      const comment = this.list[i]!;
      if (keep(comment)) out.push(comment);
    }
    return out;
  }

  /** `[from, to)` のうち、まだ埋めていない区間 */
  missing(from: number, to: number): Span[] {
    const gaps: Span[] = [];
    let at = from;
    for (const [start, end] of this.spans) {
      if (end <= at) continue;
      if (start >= to) break;
      if (start > at) gaps.push([at, start]);
      at = Math.max(at, end);
      if (at >= to) break;
    }
    if (at < to) gaps.push([at, to]);
    return gaps;
  }

  /**
   * 前後あわせて `KEEP_SPAN` に収める。`center` (いまの放送時刻) を含む窓を残し、
   * 外のコメントと埋めた区間を捨てる
   */
  trim(center: number): void {
    const first = this.list[0]?.at;
    const last = this.list[this.list.length - 1]?.at;
    if (first === undefined || last === undefined) return;
    if (last - first <= KEEP_SPAN) return;
    let lo = center - KEEP_SPAN / 2;
    let hi = center + KEEP_SPAN / 2;
    if (first > lo) [lo, hi] = [first, first + KEEP_SPAN];
    else if (last < hi) [lo, hi] = [last - KEEP_SPAN, last];
    const keep = this.list.filter((c) => c.at >= lo && c.at <= hi);
    for (const comment of this.list)
      if (comment.at < lo || comment.at > hi)
        this.keys.delete(commentKey(comment));
    this.list.splice(0, this.list.length, ...keep);
    this.spans = this.spans
      .map(([start, end]): Span => [Math.max(start, lo), Math.min(end, hi)])
      .filter(([start, end]) => start < end);
  }

  /** `at` より後ろに来る最初の位置 (同じ時刻のものの後ろ) */
  private after(at: number): number {
    let lo = 0;
    let hi = this.list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.list[mid]!.at <= at) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private mark(span: Span): void {
    const all = [...this.spans, span].sort((a, b) => a[0] - b[0]);
    const merged: Span[] = [];
    for (const [start, end] of all) {
      const last = merged[merged.length - 1];
      if (last !== undefined && start <= last[1])
        last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    }
    this.spans = merged;
  }
}

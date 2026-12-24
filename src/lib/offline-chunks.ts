/**
 * Background Fetch に**動画を分けて預け**、運び終えたぶんを塊に移す ([docs/offline.md](../../docs/offline.md))。
 *
 * 1 本を丸ごと預けていた頃は、途中で失敗すると受け取ったぶんが全部無駄になった。分けて預ければ、
 * 運び終えたぶんは残る。残りはページで受け取る
 *
 * 預けるのは画面 (`offline.svelte.ts`)、移すのは SW (`service-worker/index.ts`)
 */

import type { PartStore } from "./offline-receive";
import { PART_BYTES, type PartsHeld, streamParts } from "./stream-parts";

/**
 * 1 つのリクエストで受け取る大きさ。Android でアプリを終了すると、Chrome は受け取りかけのリクエスト (同時に 2 つ) を
 * ほぼ初めから受け取り直す。64 MiB だった頃は、最大で 128 MiB を失った。小さくするほど、リクエストの数だけ
 * 余分に時間が掛かる (Chrome 133 で 400 MB を 40 MB/s ほどで受け取ると、64 MiB の 7.5 秒が 10.2 秒になった)
 */
const CHUNK_BYTES = 16 * 1024 * 1024;

/** `from` バイト目から末尾 (`size`) までを分けた `Range` の並び */
export function chunkRanges(from: number, size: number): string[] {
  const ranges: string[] = [];
  for (let at = from; at < size; at += CHUNK_BYTES)
    ranges.push(`bytes=${at}-${Math.min(at + CHUNK_BYTES, size) - 1}`);
  return ranges;
}

/**
 * 渡した順に受け取られるように並べ替える。Chrome は預けた並びを、番号を文字列として比べた順
 * (0・1・10・11…19・2…) に受け取る (Chrome 133)。そのまま預けると、途中で止まったときに先頭から続くのは
 * 初めの 2 つだけで、ほかは受け取ってあっても使えない
 */
export function inFetchOrder<T>(requests: T[]): T[] {
  const sorted = [...requests.keys()].map(String).sort();
  const placed = Array.from<T>({ length: requests.length });
  sorted.forEach((at, turn) => (placed[Number(at)] = requests[turn]!));
  return placed;
}

/**
 * 付属のデータのほかに、これだけ届いていれば動画が届き始めている。Chrome の `downloaded` には HTTP の
 * ヘッダも入り、付属のデータだけでも中身の大きさの合計を超える
 */
const BEGUN_BYTES = 1024 * 1024;

/**
 * 預けた動画が届き始めたか。
 *
 * @param downloaded ブラウザが受け取った大きさ
 * @param total 預けた大きさの合計 (付属のデータと動画)
 * @param video そのうちの動画の大きさ
 */
export function videoBegun(
  downloaded: number,
  total: number,
  video: number,
): boolean {
  return (
    downloaded >= Math.max(0, total - video) + Math.min(BEGUN_BYTES, video)
  );
}

/** 返事が動画のどこか (`end` は含まない)。位置が書いていなければ null */
function spanOf(
  response: Response,
): { from: number; end: number; size: number } | null {
  if (response.status === 206) {
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
      response.headers.get("content-range") ?? "",
    );
    if (match === null) return null;
    return {
      from: Number(match[1]),
      end: Number(match[2]) + 1,
      size: Number(match[3]),
    };
  }
  // 丸ごとの返事 (大きさが分からず、分けずに預けたとき)
  const length = Number(response.headers.get("content-length"));
  return length > 0 ? { from: 0, end: length, size: length } : null;
}

/**
 * 運び終えた動画を、置いてある塊の続きに移す。**続きになるものだけを移す。** 間が抜けている・録画の大きさが
 * 変わったものは使わない。途中までしか読めなければ、読めたところまで移して終える
 *
 * @param size 預けたときに測った録画の大きさ。分からなければ null
 * @returns 塊の数と大きさ、返事の形式、最後まで揃ったか
 */
export async function stowVideo(
  responses: Response[],
  store: PartStore,
  size: number | null,
): Promise<PartsHeld & { type: string; whole: boolean }> {
  let held = await store.held();
  let whole = size !== null && held.bytes === size;
  let type = "";
  const spans = responses
    .map((response) => ({ response, span: spanOf(response) }))
    .sort((a, b) => (a.span?.from ?? 0) - (b.span?.from ?? 0));
  for (const { response, span } of spans) {
    if (span === null || response.body === null) continue;
    if (span.from !== held.bytes || (size !== null && span.size !== size))
      continue;
    await streamParts(
      response.body,
      PART_BYTES,
      (part, index) => store.put(index, part),
      null,
      () => {},
      { from: held },
    ).catch(() => {});
    // 途中で失敗しても、書けたところまでは残っている
    held = await store.held();
    type = response.headers.get("content-type") ?? type;
    if (held.bytes !== span.end) break;
    whole = span.end === span.size;
  }
  return { ...held, type, whole };
}

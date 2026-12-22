/**
 * Background Fetch に**動画を分けて預け**、運び終えたぶんを塊に移す ([docs/offline.md](../../docs/offline.md))。
 *
 * 1 本を丸ごと預けていた頃は、途中で失敗すると受け取ったぶんが全部無駄になった。Android の Chrome では、
 * 長い録画の中身が空で届くこともあった。分けて預ければ、運び終えたぶんは残り、残りだけを預け直せる。
 *
 * 預けるのは画面 (`offline.svelte.ts`)、移すのは SW (`service-worker/index.ts`)
 */

import type { PartStore } from "./offline-receive";
import { PART_BYTES, type PartsHeld, streamParts } from "./stream-parts";

/** 1 つのリクエストで受け取る大きさ */
const CHUNK_BYTES = 64 * 1024 * 1024;

/** `from` バイト目から末尾 (`size`) までを分けた `Range` の並び */
export function chunkRanges(from: number, size: number): string[] {
  const ranges: string[] = [];
  for (let at = from; at < size; at += CHUNK_BYTES)
    ranges.push(`bytes=${at}-${Math.min(at + CHUNK_BYTES, size) - 1}`);
  return ranges;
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

/**
 * **ライブのソフトウェアの AV1・H.265 を、どの段で使えて、1 本がどれだけ重いか** (測った結果 `encode_measurements` から)。
 * 使えるかを決めるのは `live.softwareFits`、重さで残りを数えるのは `encode-room.transcodeRoom`、動いているものに重さを書き込むのは
 * `device-use.holdUse`。決め方は `encode-choose.ladderLoads`
 */

import { ladderLoads, x264Unit } from "./encode-choose";
import { memoryHalf } from "./encode-memory";
import { CPU, type LiveLoad } from "./encode-room";
import { MEASURE_POINTS } from "./measure-material";
import {
  LADDER_ENCODERS,
  LADDER_RUNGS,
  type LadderCodec,
} from "./measure-read";
import { hasEncoder, measuredRows } from "./measure-store";

/**
 * **並べられる本数** (場所ごと。失敗していない行のうち小さいもの)。CPU の値が無ければ null (まだ測っていない)。
 * 枠を取るたびに表を読む (表に書いた値がすぐ効く)
 */
export function parallelCounts(): Map<string, number> | null {
  const counts = new Map<string, number>();
  for (const row of measuredRows("parallel")) {
    if (row.error !== null || row.parallel === null) continue;
    const before = counts.get(row.encoder);
    counts.set(
      row.encoder,
      before === undefined ? row.parallel : Math.min(before, row.parallel),
    );
  }
  return counts.has(CPU) ? counts : null;
}

/** 段ごとに測るコーデックか (ソフトウェアの AV1・H.265) */
export function isLadderCodec(codec: string): codec is LadderCodec {
  return codec in LADDER_ENCODERS;
}

/** **そのコーデックのソフトウェアのライブを使える段と、その重さ** (`encode-choose.ladderLoads`)。H.264 は空 (重さはいつも 1) */
export function liveLoads(codec: string): Map<number, LiveLoad> {
  if (!isLadderCodec(codec)) return new Map();
  const rows = measuredRows("live").filter((r) => r.encoder === CPU);
  return ladderLoads({
    rows: rows.filter((r) => r.codec === codec),
    rungs: LADDER_RUNGS,
    points: MEASURE_POINTS,
    parallel: parallelCounts()?.get(CPU) ?? null,
    unit: x264Unit(rows),
    half: memoryHalf(),
    encoder: hasEncoder(LADDER_ENCODERS[codec]),
  });
}

/** 数えるもののコーデック・段・1080i か (`device-use.holdUse`)。録画と測るものはコーデックだけ */
export interface UseForm {
  codec: string | null;
  /** 段 (`#lib/rungs.ts`)。省けば 0 */
  rung?: number;
  /** 1080i の MPEG-2 を変換しているか。省けば偽 */
  interlaced?: boolean;
}

/**
 * **動いているもの 1 つの、測った行から取る重さと maxrss。** CPU で動く、1080i の MPEG-2 を変換するソフトウェアの AV1・H.265 で、
 * その段が使えるもの (`liveLoads`) だけ。ほかは null (CPU は 1 本、GPU は `share`、メモリは変換 1 本の値で数える)
 */
export function usageLoad(place: string, form: UseForm): LiveLoad | null {
  if (place !== CPU || form.interlaced !== true || form.codec === null)
    return null;
  return liveLoads(form.codec).get(form.rung ?? 0) ?? null;
}

/**
 * **ライブのソフトウェアの AV1・H.265 を、どの段で使えて、1 本がどれだけ重いか** (測った結果 `encode_measurements` から)。
 * 使えるかを決めるのは `live.softwareFits`、重さで残りを数えるのは `encode-room.transcodeRoom`、動いているものに重さを書き込むのは
 * `device-use.holdUse`。決め方は `encode-choose.ladderLoads`
 */

import { HW_SOFTWARE, hwUsable } from "../hw";
import { ladderLoads, x264Unit } from "./encode-choose";
import { memoryHalf } from "./encode-memory";
import { CPU, type LiveLoad } from "./encode-room";
import type { HwDevice } from "./hwenc";
import { MEASURE_POINTS } from "./measure-material";
import {
  LADDER_ENCODERS,
  LADDER_RUNGS,
  type LadderCodec,
} from "./measure-read";
import { hasEncoder, measuredRows } from "./measure-store";
import { settings } from "./settings";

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

/**
 * **ソフトウェアの AV1・H.265 を使える段と、使わない理由** (測った結果で決まり、CPU とメモリの残りは見ない)。
 * ライブで流してよいか (`live.softwareFits`) と、設定の「詳しく」の行 (`encode-choice.choiceView`) が同じ決まりを使う。
 *
 * - 測った結果で、その段とそれより軽い段の全部が間に合い、起動時に読んだ ffmpeg にエンコーダがある段 (`liveLoads`)
 * - H.265 は、ライブの H.265 の欄で「使わない」を選んでいない (欄が出ている、H.265 をエンコードできる GPU があるときだけ見る)。
 *   そのうえで、同じ段で AV1 を GPU かソフトウェアで出せる段だけ。x265 は AV1 を再生できない端末のためのもので、
 *   並びは AV1 → H.265 → H.264 なので、ソフトウェアの H.265 は AV1 を再生できない端末にだけ届く
 *
 * `why` は使わない段があるときの理由。`off` は「使わない」を選んでいる、`no-av1` は AV1 を出せない段がある。
 * `av1Gpu` は AV1 を GPU で出せるか (H.265 のときだけ呼ぶ)。1080i の MPEG-2 を変換するかは呼ぶ側が見る
 */
export function softwareRungs(
  codec: LadderCodec,
  devices: readonly HwDevice[],
  av1Gpu: () => boolean,
): { usable: Set<number>; why: "off" | "no-av1" | null } {
  const fits = [...liveLoads(codec).keys()];
  if (codec === "av1") return { usable: new Set(fits), why: null };
  if (
    hwUsable(devices, "hevc").length > 0 &&
    settings().liveHwChoice.hevc === HW_SOFTWARE
  )
    return { usable: new Set(), why: "off" };
  const gpu = fits.length > 0 && av1Gpu();
  const av1 = gpu ? null : liveLoads("av1");
  const usable = fits.filter((rung) => av1 === null || av1.has(rung));
  return {
    usable: new Set(usable),
    why: usable.length < fits.length ? "no-av1" : null,
  };
}

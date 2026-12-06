/**
 * **GPU のデバイスと CPU で、いま何が動いているかを数える。** その場の変換を断るか (`transcode.ts`)、録画のエンコードをどのデバイスで
 * 始めるか (`encoder.pump`)、エンコーダを測ってよいか (`encode-measure.ts`) は、ここで数えたものから決める
 * (決め方は `encode-room.ts`。考え方は docs/encode.md「同時に動かす本数」)。
 *
 * | | 数える | 断るか |
 * | --- | --- | --- |
 * | 録画をその場で変換して流す (`/api/recordings/<id>/stream`)・追っかけ・段を下げたライブ (`live.rungSlot`。同じ段を共有するなら数えない) | `transcode` | 枠が無ければ断る (503「サーバが混んでいます」・段を下げない) |
 * | ライブ (段 0) の変換 | `live` | 断らない (いつも優先) |
 * | 録画をエンコードしている ffmpeg | `record` | 録画は始める前に GPU のデバイスの空きを見る (`encoder.pump`) |
 * | エンコーダを測っている GPU の ffmpeg | `measure` | |
 * | 詰め替えるだけ (映像を写す)・元の TS をそのまま・音声だけ | 数えない (軽い) | |
 *
 * 動かす場所が途中で替わったら (GPU で起こせずにソフトウェアへ移った)、数えた場所も移す (`Held.move`。上限を超えてもよい)
 */

import type { Usage, Use } from "./encode-room";
import {
  measureYield,
  noteConversionEnd,
  sendMeasureSignal,
} from "./measure-signals";

const usages = new Set<Usage>();
/** 数えたものが減ったときに呼ぶもの (`encoder.pump` と、録画のエンコードのデバイスの空き待ち) */
const freed = new Set<() => void>();

/** 数えたもの 1 つ。`move` で場所を移し、`release` で返す (何度呼んでも 1 回だけ) */
export interface Held {
  readonly place: string;
  /** 数えているもの (`usesNow` の `except` で外して、抜けたときの残りを出す) */
  readonly usage: Readonly<Usage>;
  move(place: string, codec?: string | null): void;
  release(): void;
  /** 変換に譲る測定が終わるまで (`measure-signals.measureYield`)。GPU のエンコーダを開く前に待つ */
  settled: Promise<void>;
}

const isConversion = (use: Use) => use === "live" || use === "transcode";

/** 減ったことを伝える。数えている最中の呼び出しに割り込まないよう、あとで呼ぶ */
function tellFreed(): void {
  queueMicrotask(() => {
    for (const listener of freed) {
      try {
        listener();
      } catch (error) {
        console.warn(`[device-use] 空きを伝えられませんでした: ${error}`);
      }
    }
  });
}

/** **数えたものが減ったときに呼ぶ。** 返す関数でやめる */
export function onFreed(listener: () => void): () => void {
  freed.add(listener);
  return () => {
    freed.delete(listener);
  };
}

/**
 * **1 つ数える。** 断らない (断るかは呼ぶ側が `transcode.transcodeRoom` などで決める)。変換 (`live`・`transcode`) なら、
 * エンコーダを測る流れに伝え、GPU と空いている前提で測っているものを止めさせる (`measure-signals.ts`)
 */
export function holdUse(
  place: string,
  use: Use,
  codec: string | null = null,
): Held {
  const usage: Usage = { place, use, codec };
  usages.add(usage);
  const conversion = isConversion(use);
  if (conversion) sendMeasureSignal("conversion-start");
  let held = true;
  return {
    get place() {
      return usage.place;
    },
    usage,
    move(next, nextCodec) {
      if (!held) return;
      const was = usage.place;
      usage.place = next;
      if (nextCodec !== undefined) usage.codec = nextCodec;
      if (was === next) return;
      // 移った先の GPU を測っていれば止めさせ、移る前のデバイスの空きを待つものに伝える
      if (conversion) sendMeasureSignal("conversion-start");
      tellFreed();
    },
    release() {
      if (!held) return;
      held = false;
      usages.delete(usage);
      if (conversion) noteConversionEnd();
      tellFreed();
    },
    settled: conversion ? measureYield() : Promise.resolve(),
  };
}

/** いま数えているもの。`except` は外す (抜けたときの残りを出す。`live.attend`) */
export function usesNow(except: readonly Held[] = []): Usage[] {
  const skip = new Set(except.map((h) => h.usage));
  return [...usages].filter((u) => !skip.has(u)).map((u) => ({ ...u }));
}

/** 変換 (変換するライブ・追っかけ・その場の変換) の数。`place` を渡せばその場所だけ */
export function conversionsInUse(place?: string): number {
  let n = 0;
  for (const u of usages)
    if (isConversion(u.use) && (place === undefined || u.place === place)) n++;
  return n;
}

/** その GPU のデバイスで動いている録画のエンコードと、測っている ffmpeg の数 */
export function recordsOn(place: string): number {
  let n = 0;
  for (const u of usages)
    if (u.place === place && (u.use === "record" || u.use === "measure")) n++;
  return n;
}

/** 段 0 を変換しているライブの数 */
export function livesInUse(): number {
  let n = 0;
  for (const u of usages) if (u.use === "live") n++;
  return n;
}

/** その場の変換・追っかけ・段を下げたライブの数 */
export function transcodesInUse(): number {
  let n = 0;
  for (const u of usages) if (u.use === "transcode") n++;
  return n;
}

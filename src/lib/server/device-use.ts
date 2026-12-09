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
 * 動かす場所が途中で替わったら (GPU で起動できずにソフトウェアへ移った)、数えた場所も移す (`Held.move`。上限を超えてもよい)。
 * CPU で動くソフトウェアの AV1・H.265 は、数えた時点と移した時点で、測った行から重さを書き込む (`live-load.usageLoad`)。
 * 動いている間に測り直しても、動いているものの重さは変えない
 */

import type { Usage, Use } from "./encode-room";
import { usageLoad, type UseForm } from "./live-load";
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
  /** 場所を移す。コーデック・段・1080i か (`form`) を渡せば、それも替える。重さは移した場所とそれらで決め直す */
  move(place: string, form?: UseForm): void;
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
 * エンコーダを測る処理に伝え、GPU と空いている前提で測っているものを止めさせる (`measure-signals.ts`)。
 * `form` はコーデック・段・1080i の MPEG-2 を変換するか。重さと maxrss は、これと場所だけで決める (`live-load.usageLoad`)
 */
export function holdUse(
  place: string,
  use: Use,
  form: UseForm = { codec: null },
): Held {
  let shape = form;
  const usage: Usage = {
    place,
    use,
    codec: form.codec,
    rung: form.rung ?? 0,
    load: usageLoad(place, form),
  };
  usages.add(usage);
  const conversion = isConversion(use);
  if (conversion) sendMeasureSignal("conversion-start");
  let held = true;
  return {
    get place() {
      return usage.place;
    },
    usage,
    move(next, nextForm) {
      if (!held) return;
      const was = usage.place;
      usage.place = next;
      if (nextForm !== undefined) shape = nextForm;
      usage.codec = shape.codec;
      usage.rung = shape.rung ?? 0;
      usage.load = usageLoad(next, shape);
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

/** 段 0 を変換しているライブの、測った maxrss (`Usage.load`)。無いものは null (`encode-room.recordBudget`) */
export function liveRssInUse(): (number | null)[] {
  const out: (number | null)[] = [];
  for (const u of usages) if (u.use === "live") out.push(u.load?.rss ?? null);
  return out;
}

/** その場の変換・追っかけ・段を下げたライブの数 */
export function transcodesInUse(): number {
  let n = 0;
  for (const u of usages) if (u.use === "transcode") n++;
  return n;
}

/**
 * **録画のエンコード・変換・測る ffmpeg のメモリの見積もり。** 録画のエンコードの上限 (`encode-choice.recordLimitNow`)、
 * ジョブを始める前の確かめ (`encoder.pump`)、その場の変換の残り (`transcode.ts`)、測り始めてよいか (`encode-measure.ts`) が読む。
 * 考え方は docs/encode.md「同時に動かす本数」
 *
 * - 測った maxrss は表 `encode_measurements` (いまの機材の組み合わせの行)
 * - 実際のジョブのピークは、Linux では動いている ffmpeg の VmHWM (`encoder.ts` が読む)、ほかの OS では終わったときの `-benchmark`
 * - 前の起動で落ちたか (正常に終わった印が無く、待ち行列に戻したジョブがある) を覚え、落ちたときの本数より減らす
 */

import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { and, eq, isNotNull, max } from "drizzle-orm";

import { config } from "./config";
import { orm } from "./db";
import { measureRig, type MeasureRow, usableMemory } from "./measure-store";
import { encodeMeasurements } from "./schema";

/**
 * **4K の局の録画のエンコード 1 本を、1080p の何本ぶんに数えるか。** 4K の svt-av1 の maxrss は 1080p の数倍あるはずなので、
 * 4K のジョブの値を実際のジョブで覚えるまでは画素の数の比で数える
 */
export const UHD_FACTOR = 4;

/** 実際の録画のエンコードで見たメモリのピーク (バイト)。1080p と 4K の局で分ける */
let hdPeak = 0;
let uhdPeak = 0;
/** 終わったジョブの値を 1 つでも覚えたか */
let known = false;
/** 前の起動で落ちたときの上限 (落ちた本数 − 1)。実際のジョブが終わって値を覚え直したら外す */
let crashCap: number | null = null;
/** 測っている ffmpeg の見積もり (バイト)。測っていなければ 0 */
let measuring = 0;
/** 動いている録画のエンコードの ffmpeg のピークの和を返す関数 (`encoder.ts` が置く) */
let runningRecord: () => number = () => 0;

/**
 * 実際のジョブのピークを覚える (動いている間の VmHWM と、終わったときの `-benchmark`)。`done` は終わったときの値。
 * 動いている間の値は始めたばかりだとピークに届いていないので、それだけでは「確かめた」としない (`jobsKnown`)
 */
export function noteJobPeak(rss: number, uhd: boolean, done = false): void {
  if (!(rss > 0)) return;
  if (done) known = true;
  if (uhd) uhdPeak = Math.max(uhdPeak, rss);
  else hdPeak = Math.max(hdPeak, rss);
}

/** 終わった実際のジョブの値を 1 つでも覚えているか */
export function jobsKnown(): boolean {
  return known;
}

/** 実際のジョブ (1080p) のピーク。無ければ 0 */
export function jobPeak(): number {
  return hdPeak;
}

/** 録画のエンコードを 1 本エンコードし終えた。前の起動で落ちたときの上限を外す (実際のジョブの値を覚え直したため) */
export function noteJobDone(): void {
  if (crashCap !== null)
    console.log(
      "[encode] 録画のエンコードが 1 本終わったため、前に落ちたときの本数の上限を外します",
    );
  crashCap = null;
}

/** 正常に止まった印のファイル。止まるときに書き (`runtime.ts` の `stop`)、起動したときに読んで消す */
function cleanStopPath(): string {
  return join(config.dataDir, "clean-stop");
}

/** 正常に止まる。次の起動で、待ち行列に戻したジョブを落ちたものと数えない */
export function markCleanStop(): void {
  try {
    writeFileSync(cleanStopPath(), "");
  } catch (error) {
    console.warn(`[encode] 正常に止まった印を書けませんでした: ${error}`);
  }
}

/**
 * **起動したときに、前の終了で落ちたかを見る** (`runtime.ts`)。`requeued` は待ち行列に戻したジョブの数。
 * 正常に止まった印が無く、戻したジョブがあれば落ちたものとし、メモリから出す本数を「落ちた本数 − 1」(2 本まで) にする
 */
export function noteBoot(requeued: number): void {
  const path = cleanStopPath();
  const clean = existsSync(path);
  rmSync(path, { force: true });
  if (clean || requeued === 0) return;
  crashCap = Math.max(1, requeued - 1);
  console.warn(
    `[encode] 前の起動はエンコードの途中 (${requeued} 件) で落ちたため、録画のエンコードを ${Math.min(crashCap, 2)} 本までにします`,
  );
}

/** 落ちたときの上限。無ければ null */
export function crashLimit(): number | null {
  return crashCap;
}

/** 測っている ffmpeg の見積もりを置く (`encode-measure.ts`)。終わったら 0 */
export function setMeasuring(bytes: number): void {
  measuring = bytes;
}

/** 測っている ffmpeg の見積もり。測っていなければ 0 */
export function measuringRss(): number {
  return measuring;
}

/** 動いている録画のエンコードのピークの和を返す関数を置く (`encoder.ts`) */
export function setRecordRss(read: () => number): void {
  runningRecord = read;
}

/** 動いている録画のエンコードのピークの和 */
export function recordRss(): number {
  return runningRecord();
}

/** いまの機材の組み合わせの行の、maxrss のいちばん大きいもの。用途とエンコーダ (とライブの段 0 の H.264) で絞れる。無ければ 0 */
function measuredRss(
  purpose?: MeasureRow["purpose"],
  encoder?: string,
  x264Live = false,
): number {
  const rig = measureRig();
  if (rig === null) return 0;
  return (
    orm()
      .select({ rss: max(encodeMeasurements.maxrss) })
      .from(encodeMeasurements)
      .where(
        and(
          eq(encodeMeasurements.rig, rig),
          isNotNull(encodeMeasurements.maxrss),
          ...(purpose === undefined
            ? []
            : [eq(encodeMeasurements.purpose, purpose)]),
          ...(encoder === undefined
            ? []
            : [eq(encodeMeasurements.encoder, encoder)]),
          ...(x264Live
            ? [
                eq(encodeMeasurements.codec, "h264"),
                eq(encodeMeasurements.rung, 0),
              ]
            : []),
        ),
      )
      .get()?.rss ?? 0
  );
}

/** 分かっている maxrss のいちばん大きいもの (測った値と、実際のジョブのピーク)。測る ffmpeg の見積もりに使う */
export function largestRss(): number {
  return Math.max(hdPeak, measuredRss());
}

/**
 * **録画のエンコード 1 本の見積もり。** 測った録画の maxrss と実際のジョブのピークの大きいほう。4K の局は、4K のジョブの値を覚えるまでは
 * 1080p の `UHD_FACTOR` 倍。分からなければ 0
 */
export function recordEstimate(uhd: boolean): number {
  const hd = Math.max(hdPeak, measuredRss("record"));
  if (!uhd) return hd;
  return uhdPeak > 0 ? uhdPeak : hd * UHD_FACTOR;
}

/**
 * **その場の変換 1 本の maxrss。** 並べられる本数を測った値 (1 本目)。まだ無ければ、ライブの x264 を 1 本ずつ測った値。
 * どちらも無ければ null (メモリでは絞らない)
 */
export function transcodeRss(): number | null {
  const parallel = measuredRss("parallel");
  if (parallel > 0) return parallel;
  // ソフトウェアの AV1・H.265 の行は、変換 1 本 (x264) の見積もりに混ぜない
  const live = measuredRss("live", "software", true);
  return live > 0 ? live : null;
}

/** 音声から字幕を作っている数 (`generated-captions.ts`。多くて 1) */
let asrRunning = 0;

/** 音声から字幕を作り始めた。返す関数を、終わったら 1 回だけ呼ぶ */
export function reserveForAsr(): () => void {
  asrRunning++;
  return () => {
    asrRunning--;
  };
}

/** 音声から字幕を作っているか。その間は、空いている前提の測定を始めない (`encode-measure.ts`) */
export function asrInUse(): boolean {
  return asrRunning > 0;
}

/**
 * **録画のエンコードの予算 (`encode-room.recordBudget`) のもと。** `memoryHalf` から、音声から字幕を作っている分を引く。
 * その場の変換の計算には使わない (引くと、メモリの少ない機械で変換を断る)
 */
export function recordHalf(): number {
  return memoryHalf() - (asrInUse() ? ASR_MEMORY : 0);
}

/** 文字起こしに見込むメモリ (バイト)。測ったピークは 0.53 GB で、ffmpeg 2 つと余裕を足した */
export const ASR_MEMORY = 1_200_000_000;

/** 使えるメモリの半分 (バイト)。残りはライブ・その場の変換とページキャッシュに残す */
export function memoryHalf(): number {
  return usableMemory() / 2;
}

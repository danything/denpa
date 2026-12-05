/**
 * **エンコーダを測る流れ (`encode-measure.ts`) に、ほかの重い処理が動いたことを伝える。**
 *
 * 測る ffmpeg は録画のエンコードの枠の外で動き、ほかの処理を待たせない。そのかわり、録画のエンコードのジョブが始まったときと、
 * 変換するライブ・追っかけ・その場の変換が始まったときに、測るほうが止まって結果を捨てる (docs/encode.md「エンコーダを測る」)。
 * ライブ・変換・エンコードの側から測る流れを読み込むと循環するので、ここで合図だけを受け渡す。
 *
 * 変換はデバイスを問わずに数える。GPU のデバイスごとの枠はまだ無いので、変換が 1 本でもあれば、どの GPU も使っているものとして扱う
 */

/** 合図の種類。`material` は測る素材を切り出し終えたとき (`measure-material.ts`) */
export type MeasureSignal =
  | "encode-start"
  | "encode-end"
  | "conversion-start"
  | "conversion-end"
  | "material";

const listeners = new Set<(signal: MeasureSignal) => void>();
let conversions = 0;
/** 最後の変換が終わった時刻 (`performance.now()`)。まだ無ければ -Infinity */
let lastConversionEnd = -Infinity;
/** 測っている ffmpeg のうち、変換に譲るものが終わるのを待つ関数 (`encode-measure.ts` が置く) */
let yielded: () => Promise<void> = () => Promise.resolve();

/** 合図を受ける。返す関数で受けるのをやめる */
export function onMeasureSignal(
  listener: (signal: MeasureSignal) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 合図を送る。受け手の例外は送り手に返さない (ライブやエンコードを止めない) */
export function sendMeasureSignal(signal: MeasureSignal): void {
  for (const listener of listeners) {
    try {
      listener(signal);
    } catch (error) {
      console.warn(`[measure] 合図を受けられませんでした: ${error}`);
    }
  }
}

/** 終わった録画のエンコードのジョブで見た、メモリのピークの最大 (バイト)。まだ無ければ null */
let jobRss: number | null = null;

/**
 * **終わった録画のエンコードのジョブのメモリのピークを覚える** (ffmpeg の `-benchmark` の `maxrss`)。
 * Linux 以外では動いているジョブのピークを /proc で読めないので、測るときのメモリの見積もりにこの値を使う
 */
export function noteJobRss(rss: number): void {
  jobRss = Math.max(jobRss ?? 0, rss);
}

/** 終わった録画のエンコードのジョブで見たメモリのピークの最大 (`noteJobRss`) */
export function jobRssSeen(): number | null {
  return jobRss;
}

/** 変換に譲る測定が終わるのを待つ関数を置く (`encode-measure.ts`) */
export function setMeasureYield(wait: () => Promise<void>): void {
  yielded = wait;
}

/** 最後の変換が終わってからの時間 (ms)。まだ終わったことが無ければ Infinity */
export function sinceConversionEnd(): number {
  return performance.now() - lastConversionEnd;
}

/** いま動いている変換 (変換するライブ・追っかけ・その場の変換) の数 */
export function conversionsInUse(): number {
  return conversions;
}

/**
 * **変換を 1 本始める。** 測っている ffmpeg のうち GPU と、空いている前提で測っているものはここで止まる。
 * `settled` はそれが終わったら解ける。GPU のエンコーダを開く前に待つと、測る ffmpeg とセッションを取り合わない。
 * `release` は変換が終わったときに呼ぶ (何度呼んでも 1 回だけ数える)
 */
export function holdConversion(): {
  release: () => void;
  settled: Promise<void>;
} {
  conversions++;
  sendMeasureSignal("conversion-start");
  let held = true;
  return {
    release: () => {
      if (!held) return;
      held = false;
      conversions--;
      lastConversionEnd = performance.now();
      sendMeasureSignal("conversion-end");
    },
    settled: yielded(),
  };
}

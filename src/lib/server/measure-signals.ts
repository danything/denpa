/**
 * **エンコーダを測る処理 (`encode-measure.ts`) に、ほかの重い処理が動いたことを伝える。**
 *
 * 測る ffmpeg は録画のエンコードの枠の外で動き、ほかの処理を待たせない。そのかわり、録画のエンコードのジョブが始まったときと、
 * 変換するライブ・追っかけ・その場の変換が始まったときに、測るほうが止まって結果を捨てる (docs/encode.md「エンコーダを測る」)。
 * ライブ・変換・エンコードの側から測る処理を読み込むと循環するので、ここで合図だけを受け渡す。
 * 変換をデバイスごとに数えるのは `device-use.ts`
 */

/**
 * 合図の種類。`material` は測る素材を切り出し終えたとき (`encoder.runJob` が `measure-material.cutMaterial` のあとで送る)。
 * `encode-blocked` は、始められる録画のエンコードのジョブを、デバイスかメモリの空き待ちで飛ばしたとき (`encoder.pump`)
 */
export type MeasureSignal =
  | "encode-start"
  | "encode-end"
  | "encode-blocked"
  | "conversion-start"
  | "conversion-end"
  | "material";

/**
 * `encode-blocked` に添える、ジョブを待たせたデバイス。`all` はメモリの空き待ち (どこで測っていても待たせる)。
 * 無ければ、空いている前提で測っているものだけを止める
 */
export type BlockedOn = ReadonlySet<string> | "all";

const listeners = new Set<
  (signal: MeasureSignal, blocked?: BlockedOn) => void
>();
/** 最後の変換が終わった時刻 (`performance.now()`)。まだ無ければ -Infinity */
let lastConversionEnd = -Infinity;
/** 測っている ffmpeg のうち、変換に譲るものが終わるのを待つ関数 (`encode-measure.ts` が置く) */
let yielded: () => Promise<void> = () => Promise.resolve();

/** 合図を受ける。返す関数で受けるのをやめる */
export function onMeasureSignal(
  listener: (signal: MeasureSignal, blocked?: BlockedOn) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 合図を送る。受け手の例外は送り手に返さない (ライブやエンコードを止めない) */
export function sendMeasureSignal(
  signal: MeasureSignal,
  blocked?: BlockedOn,
): void {
  for (const listener of listeners) {
    try {
      listener(signal, blocked);
    } catch (error) {
      console.warn(`[measure] 合図を受けられませんでした: ${error}`);
    }
  }
}

/** 変換に譲る測定が終わるのを待つ関数を置く (`encode-measure.ts`) */
export function setMeasureYield(wait: () => Promise<void>): void {
  yielded = wait;
}

/**
 * **変換に譲る測定が終わるまで待つ。** 変換を始めたところ (`device-use.holdUse`) で呼ぶ。GPU のエンコーダを開く前に待つと、
 * 測る ffmpeg とセッションを取り合わない
 */
export function measureYield(): Promise<void> {
  return yielded();
}

/** 変換が 1 本終わった (`device-use.ts`) */
export function noteConversionEnd(): void {
  lastConversionEnd = performance.now();
  sendMeasureSignal("conversion-end");
}

/** 最後の変換が終わってからの時間 (ms)。まだ終わったことが無ければ Infinity */
export function sinceConversionEnd(): number {
  return performance.now() - lastConversionEnd;
}

/**
 * **エンコーダを測る素材** (`encode-measure.ts`)。その機械にある録画の元の TS から、300 秒と 600 秒の所を 60 秒ずつ切り出して取っておく。
 *
 * 置き場は `RAW_DIR/.measure/`。`DATA_DIR` には置かない (DB の置き場で小さく、バックアップに入るため)。
 * 元の TS は「元の TS を残す」をオフにすると消えるので、素材が無いときだけ、エンコードのジョブが復号したあとに切り出す (`encoder.runJob`)。
 * 切り出したものは消さずに残し、denpa を上げたときや GPU を挿し替えたときの測り直しに使う。録画 1 本より十分小さいため。
 * 照合の片付け (`files.sweepLeftovers`) はこのフォルダを読まない
 */

import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";

import { config } from "./config";
import { removeIfExists } from "./fsx";
import { recordingInput } from "./recording-io";
import { run } from "./stream";

/** 素材を切り出す位置 (録画の先頭からの秒)。docs/encode.md の手で測ったときと同じ */
export const MEASURE_POINTS = [300, 600] as const;
/** 素材 1 つの長さ (秒) */
export const MEASURE_SECONDS = 60;
/** これより短い録画からは切り出さない (後ろの素材が録画に収まる長さ。11 分) */
export const MEASURE_SHORTEST = 660;
/** 切り出し 1 つに待つ上限 (ms)。`-c copy` で 60 秒ぶん写すだけなので、ディスクが遅くても足りる */
const CUT_TIMEOUT = 5 * 60_000;

/** 素材の置き場 (`RAW_DIR/.measure`) */
export function measureDir(): string {
  return join(config.rawDir, ".measure");
}

/** その位置の素材のパス */
export function materialPath(point: number): string {
  return join(measureDir(), `${point}.ts`);
}

/** 素材が揃っているか */
export function hasMaterial(): boolean {
  return MEASURE_POINTS.every((point) => existsSync(materialPath(point)));
}

/**
 * **素材を切り出すか。** 揃っていないときだけ。11 分より短い録画、4K の局の録画は使わない
 * (映像の無い録画はエンコードのジョブがその前に断る)
 */
export function wantsMaterial(o: { duration: number; uhd: boolean }): boolean {
  return (
    !o.uhd &&
    Number.isFinite(o.duration) &&
    o.duration >= MEASURE_SHORTEST &&
    !hasMaterial()
  );
}

/** 切り出しているか (`cutMaterial`) */
let cutting = false;

/**
 * **素材を切り出す。** 映像だけを `-c copy` で写す (測るのは映像だけ)。別名に書いてから置き換えるので、途中で落ちても半端な素材は残らない。
 * 失敗したら (空きが足りないなど) ログに 1 行出し、素材を残さずに戻る。エンコードのジョブは止めない
 */
export async function cutMaterial(
  source: string,
  signal: AbortSignal,
): Promise<boolean> {
  /*
   * 切り出しは 1 つずつ。2 つのジョブが同じ `.cutting` に書くと、先に置き換えたあとももう片方が書き続け、
   * 壊れた素材が残る (揃っていれば切り出し直さない)。切り出している間に来たジョブは切り出さずに進む
   */
  if (cutting) return false;
  cutting = true;
  try {
    return await cutOnce(source, signal);
  } finally {
    cutting = false;
  }
}

async function cutOnce(source: string, signal: AbortSignal): Promise<boolean> {
  try {
    mkdirSync(measureDir(), { recursive: true });
    for (const point of MEASURE_POINTS) {
      const target = materialPath(point);
      if (existsSync(target)) continue;
      const working = `${target}.cutting`;
      const result = await run(
        [
          config.ffmpeg,
          "-hide_banner",
          "-nostdin",
          "-y",
          "-ss",
          String(point),
          "-t",
          String(MEASURE_SECONDS),
          ...recordingInput(source),
          "-map",
          "0:v:0",
          "-c",
          "copy",
          "-f",
          "mpegts",
          working,
        ],
        { signal, timeoutMs: CUT_TIMEOUT, stderr: true, lowPriority: true },
      );
      if (result.code !== 0) {
        removeIfExists(working);
        console.warn(
          `[measure] 測る素材を切り出せませんでした (${point} 秒の所): ${result.stderr.trim().split("\n").at(-1) ?? ""}`,
        );
        return false;
      }
      renameSync(working, target);
    }
    console.log(`[measure] 測る素材を切り出しました: ${source}`);
    return true;
  } catch (error) {
    console.warn(`[measure] 測る素材を切り出せませんでした: ${error}`);
    return false;
  }
}

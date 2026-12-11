import { type Scan, scanReader, type ScanWant } from "@danything/arib/cm-scan";

import { config } from "./config";
import { recordingInput } from "./recording-io";
import { run } from "./stream";

/**
 * **CM 検出の材料を、自分で ffmpeg を起動して取る** (エンコードと一緒に読まないとき)。
 * 引数と読み取りは `@danything/arib/cm-scan`。ここは起動と、進み具合・落ちた理由の読み取りだけ。
 *
 * 起動するのは、ロゴを覚え直して枠だけ読み直すとき、CM 検出だけやり直すとき、エンコードのあとに音だけ読み直すとき。
 */

interface ScanOptions extends ScanWant {
  /** 無音を測る音声 (`-map` の指定)。省けば 1 本目の音声 (`@danything/arib/cm-scan` の `ScanOptions`) */
  audioStream?: string | undefined;
  signal?: AbortSignal | undefined;
  timeoutMs: number;
  /** 入力の前に置く引数。エンコードと同じだけ先頭を捨てる (`-ss`) ときに */
  before?: string[];
}

/** 自分で ffmpeg を起動して読むときの引数 (`before` は入力の前に置く) */
function scanArgs(
  input: string,
  outputs: string[],
  before: string[] = [],
): string[] {
  // 読んだ所は標準エラーへ (`-progress`)。CM 検出だけやり直すときの進み具合 (`onTime`)
  return [
    config.ffmpeg,
    "-hide_banner",
    "-nostats",
    "-v",
    "info",
    "-progress",
    "pipe:2",
    ...before,
    ...recordingInput(input),
    ...outputs,
  ];
}

const PROGRESS = /^out_time_us=(\d+)$/;

/** 録画を 1 回だけデコードして、CM 検出の材料を取る (エンコードと一緒に読まないとき) */
export async function scan(
  input: string,
  options: ScanOptions & { onTime?: (seconds: number) => void },
): Promise<Scan> {
  const reader = scanReader(
    options,
    options.audioStream === undefined
      ? {}
      : { audioStream: options.audioStream },
  );
  const other: string[] = [];
  const result = await run(scanArgs(input, reader.outputs, options.before), {
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    // 録ったあとの処理なので、ライブに CPU を譲る (stream.lowerPriority)
    lowPriority: true,
    ...(reader.onStdout ? { onStdout: reader.onStdout } : {}),
    onStderrLine: (line) => {
      if (reader.line(line)) return;
      const progress = PROGRESS.exec(line);
      if (progress !== null) {
        options.onTime?.(Number(progress[1]) / 1e6);
        return;
      }
      // 落ちた理由を読むために、材料でない行 (警告・エラー) の末尾だけ残す
      if (line !== "" && !line.includes("=")) other.push(line);
      if (other.length > 5) other.shift();
    },
  }).catch((error) => {
    // 一時フォルダを消す (`result` が消す)
    reader.result(-1, "");
    throw error;
  });
  return reader.result(result.code, other.join("\n"));
}

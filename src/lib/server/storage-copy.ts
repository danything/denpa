import { mkdirSync, unlinkSync } from "node:fs";
import { open, rename, rm, stat, unlink, utimes } from "node:fs/promises";
import { dirname } from "node:path";

import { syncDir } from "./library-file";
import { ensureDir } from "./storage";

/**
 * 保存先へファイルを非同期でコピーする (保存先を移す処理と、録り終えた録画を置く処理)。
 * 同期でコピーすると、数 GB の間 bun のイベントループが止まり、ライブ・録画の受信・画面の応答も止まるため
 */

/** 書きかけのファイルに付ける名前。移す処理と置く処理が残したものは、続きから進めるときと中断で消す */
export const PARTIAL = ".denpa-move";

/** 1 回に読み書きする大きさ */
const CHUNK = 1024 * 1024;

/** コピーを止めた (中断) */
export class Stopped extends Error {
  constructor() {
    super("中断しました");
  }
}

/**
 * 1 回の読み書きを待つ長さの上限 (ms)。応答しない NAS・外れかけのディスクで、コピーが終わらないまま残らないため。
 * 置く処理は 1 本ずつ順に流すので (`recorder.placeRecorded`)、1 本が止まるとあとの録画も置けなくなる
 */
export const STALL_MS = 2 * 60_000;

/** `task` が `STALL_MS` のうちに終わらなければ失敗にする */
async function stalled<T>(task: Promise<T>, path: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `${path} の読み書きが ${STALL_MS / 60_000} 分進まないため、止めました`,
              ),
            ),
          STALL_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface CopyOptions {
  /** 合わせる更新時刻 (ms)。無ければ元の更新時刻 */
  mtimeMs?: number;
  /** 立てると、次の読み書きの前で例外 `Stopped` にする */
  abort?: { stopped: boolean };
  /** 書いたバイト数を受ける (進み具合) */
  onBytes?: (bytes: number) => void;
  /** フォルダを作る直前に呼ぶ。新しい保存先に繋がっているかを確かめ、繋がらなければ例外にする */
  beforeMkdir?: () => void;
}

/**
 * 1 つコピーする。`<名前>.denpa-move` に書いて fsync し、大きさが元と同じかを見てから本当の名前に rename し、フォルダも fsync する
 * (Windows ではフォルダの fsync を省く)。更新時刻を元に合わせる (照合の `sweepLeftovers` が作りたてと読まないため)。
 * **読み直して確かめない。** 書いたばかりのファイルは OS のキャッシュから返るので、読み直してもディスクに書けたかは分からない
 */
export async function copyFile(
  from: string,
  to: string,
  options: CopyOptions = {},
): Promise<void> {
  const source = await stat(from);
  options.beforeMkdir?.();
  mkdirSync(dirname(to), { recursive: true });
  const temporary = `${to}${PARTIAL}`;
  const input = await open(from, "r");
  let written = 0;
  try {
    const output = await open(temporary, "w");
    try {
      const buffer = Buffer.allocUnsafe(CHUNK);
      for (;;) {
        if (options.abort?.stopped === true) throw new Stopped();
        const { bytesRead } = await stalled(
          input.read(buffer, 0, CHUNK, written),
          from,
        );
        if (bytesRead === 0) break;
        await stalled(output.write(buffer, 0, bytesRead), to);
        written += bytesRead;
        options.onBytes?.(bytesRead);
      }
      await stalled(output.sync(), to);
    } finally {
      await stalled(output.close(), to);
    }
  } catch (thrown) {
    await rm(temporary, { force: true });
    throw thrown;
  } finally {
    await input.close();
  }
  const size = (await stat(temporary)).size;
  if (size !== written || size !== source.size) {
    await rm(temporary, { force: true });
    throw new Error(
      `${to} の大きさが合いません (書いた ${size} バイト・元 ${source.size} バイト)`,
    );
  }
  await rename(temporary, to);
  syncDir(dirname(to));
  const at = new Date(options.mtimeMs ?? source.mtimeMs);
  await utimes(to, at, at);
}

/**
 * 録り終えた元の TS を保存先へ移す (`recorder.ts`)。フォルダは `storage.ensureDir` で作る (繋がらなければ `StorageUnreachable`)。
 * 同じボリュームなら rename、違えば (`EXDEV`) 非同期でコピーしてから元を消す
 */
export async function placeFile(from: string, to: string): Promise<void> {
  ensureDir(dirname(to));
  try {
    await stalled(rename(from, to), to);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
  }
  await copyFile(from, to);
  try {
    await unlink(from);
  } catch (error) {
    // 置けたので失敗にはしない。残った元の TS は照合が片付けない (`RAW_DIR` のもの) ので記録に残す
    console.warn(
      `[storage] 置いた元の TS を消せませんでした (${from}): ${error}`,
    );
  }
}

/** 同期で消す (無ければ何もしない) */
export function unlinkQuiet(path: string): boolean {
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

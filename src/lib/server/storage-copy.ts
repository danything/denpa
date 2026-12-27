import { mkdirSync } from "node:fs";
import {
  type FileHandle,
  open,
  rename,
  rm,
  stat,
  unlink,
  utimes,
} from "node:fs/promises";
import { dirname } from "node:path";

import { size } from "../format";
import { readFreeBytes } from "./disk";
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
 * 1 MB ずつの読み書きと rename を待つ長さの上限 (ms)。応答しない NAS・外れかけのディスクで、コピーが終わらないまま残らないため。
 * 置く処理は 1 本ずつ順に流すので (`recorder.placeRecorded`)、1 本が止まるとあとの録画も置けなくなる。
 * fsync と close には付けない。遅いディスクでは fsync が長くかかり、close も書き残しの fsync を待つことがあるので、付けると毎回失敗する
 */
const STALL_MS = 2 * 60_000;

/** 読み書きが `STALL_MS` のうちに終わらなかった */
class StallError extends Error {}

/** タイマーが予定よりこれ以上遅れて動いたら、その間 PC がスリープしていたとみなす (ms) */
const SLEPT_MS = 30_000;

/**
 * `task` が `STALL_MS` のうちに終わらなければ `StallError` にする。`what` は文言に出す操作の名前、`ms` はテストが短くする。
 * **途中で PC がスリープしていたら、復帰してから待ち直す。** スリープしていた時間も数えると、復帰した直後に、
 * 続きから進められる読み書きまで打ち切る (保存先を移すコピーは、打ち切ると「再試行」を押すまで止まる)
 */
export async function stalled<T>(
  task: Promise<T>,
  path: string,
  what: "読み書き" | "名前の変更" | "削除" | "空きの確認",
  ms = STALL_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        const wait = () => {
          const from = Date.now();
          timer = setTimeout(() => {
            if (Date.now() - from > ms + SLEPT_MS) return wait();
            reject(
              new StallError(
                `${path} の${what}が ${STALL_MS / 60_000} 分終わらないため、止めました`,
              ),
            );
          }, ms);
        };
        wait();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** 開いたファイルを閉じる。打ち切ったあと (`StallError`) は、閉じるのも止まり得るので待たない */
async function closeAfter(handle: FileHandle, error: unknown): Promise<void> {
  if (error instanceof StallError) void handle.close().catch(() => {});
  else await handle.close();
}

interface CopyOptions {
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
  let failure: unknown = null;
  try {
    const output = await open(temporary, "w");
    try {
      const buffer = Buffer.allocUnsafe(CHUNK);
      for (;;) {
        if (options.abort?.stopped === true) throw new Stopped();
        const { bytesRead } = await stalled(
          input.read(buffer, 0, CHUNK, written),
          from,
          "読み書き",
        );
        if (bytesRead === 0) break;
        await stalled(output.write(buffer, 0, bytesRead), to, "読み書き");
        written += bytesRead;
        options.onBytes?.(bytesRead);
      }
      await output.sync();
    } catch (thrown) {
      failure = thrown;
      throw thrown;
    } finally {
      await closeAfter(output, failure);
    }
  } catch (thrown) {
    failure = thrown;
    /*
     * 打ち切ったあとも元の読み書きは終わっていないことがあり、Windows ではこの削除が失敗して `.denpa-move` が残る。
     * 残ったものは次の周の書きかけの片付け (`partials`) が消す
     */
    await stalled(rm(temporary, { force: true }), temporary, "削除").catch(
      () => {},
    );
    throw thrown;
  } finally {
    await closeAfter(input, failure);
  }
  const size = (await stat(temporary)).size;
  if (size !== written || size !== source.size) {
    await stalled(rm(temporary, { force: true }), temporary, "削除").catch(
      () => {},
    );
    throw new Error(
      `${to} の大きさが合いません (書いた ${size} バイト・元 ${source.size} バイト)`,
    );
  }
  await stalled(rename(temporary, to), to, "名前の変更");
  syncDir(dirname(to));
  const at = new Date(options.mtimeMs ?? source.mtimeMs);
  /*
   * 合わせられなくても、コピーは済んでいるので失敗にしない (ファイルの持ち主を付け替える NFS では、時刻を指定した変更を断られる)。
   * 失敗にすると、置く処理が更新時刻の違うファイルを自分のものと見分けられず (`recorder.placedBefore`)、5 分ごとに 2 本目を作る
   */
  try {
    await utimes(to, at, at);
  } catch (error) {
    console.warn(`[storage] ${to} の更新時刻を元に合わせられません: ${error}`);
  }
}

/**
 * コピーする前に、保存先の空きが足りるかを確かめる。足りなければ例外にする。前に途切れた書きかけは先に消す。
 * 確かめないと、入りきらない録画を途中まで書いて失敗するのを 5 分ごとに繰り返す。コピーの間はスリープさせないので (`power.ts`)、
 * PC がスリープできなくなる。空きを読めなければ、そのままコピーする
 */
export async function ensureRoom(from: string, to: string): Promise<void> {
  await stalled(rm(`${to}${PARTIAL}`, { force: true }), to, "削除");
  const need = (await stat(from)).size;
  const free = await stalled(readFreeBytes(dirname(to)), to, "空きの確認");
  if (free !== null && free < need)
    throw new Error(
      `保存先の空きが足りません (要る ${size(need)}・空き ${size(free)})`,
    );
}

/**
 * 録り終えた元の TS を保存先へ移す (`recorder.ts`)。フォルダは `storage.ensureDir` で作る (繋がらなければ `StorageUnreachable`)。
 * 同じボリュームなら rename、違えば (`EXDEV`) 空きを確かめ、非同期でコピーしてから元を消す
 */
export async function placeFile(from: string, to: string): Promise<void> {
  ensureDir(dirname(to));
  try {
    await stalled(rename(from, to), to, "名前の変更");
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
  }
  await ensureRoom(from, to);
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

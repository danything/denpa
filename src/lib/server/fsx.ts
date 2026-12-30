import { createHash } from "node:crypto";
import {
  existsSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { stat, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

import { config } from "./config";

export function removeIfExists(path: string | null | undefined): void {
  if (path == null || path === "" || !existsSync(path)) return;
  unlinkSync(path);
}

/** 裏で消すファイルに付ける接尾辞 (`removeInBackground`) */
export const DELETING = ".deleting";

/** 裏で消すのを待っているファイル (接尾辞を付けた名前) */
const waiting = new Set<string>();
let queue: Promise<void> = Promise.resolve();

/**
 * **大きなファイルを裏で消す。** 先に名前を変えるので、戻った時点で元の名前では見えない。
 * 実体は 1 つずつ非同期で消す。大きなファイルや応答の遅い保存先を同期で消すと、その間ほかの返事とライブまで止まる。
 *
 * 名前を変えるのは、消し終わる前に落ちても、照合 (`files.restoreFound`) が削除済みの録画のファイルとみて一覧へ戻さないため。
 * 残ったものは照合が片付ける (`files.sweepLeftovers`)。名前を変えられなければ (長すぎる名前など) その場で消す
 */
export function removeInBackground(path: string | null | undefined): void {
  if (path == null || path === "" || !existsSync(path)) return;
  const away = `${path}${DELETING}`;
  try {
    renameSync(path, away);
  } catch {
    unlinkSync(path);
    pruneEmptyDirs(path);
    return;
  }
  finishRemoval(away);
}

/** 名前を変え終えたファイルを、裏で消す順番に入れる。もう入っていれば何もせず偽を返す */
export function finishRemoval(away: string): boolean {
  if (waiting.has(away)) return false;
  waiting.add(away);
  queue = queue.then(async () => {
    try {
      await unlink(away);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        console.warn(
          `[files] 消せませんでした。次の照合で消します: ${away}`,
          error,
        );
    }
    waiting.delete(away);
    pruneEmptyDirs(away);
  });
  return true;
}

/** 裏で消しているものが片付くまで待つ (テスト用) */
export function removalsDone(): Promise<void> {
  return queue;
}

/**
 * ファイルを消した後に空になったフォルダ (シリーズ) を消す。
 * encodedDir 自身より上には絶対に遡らない。encodedDir の外 (名前の先頭が同じだけの隣のフォルダも) には触らない
 */
export function pruneEmptyDirs(path: string): void {
  const inside = (dir: string) =>
    relative(config.encodedDir, dir) !== "" && within(config.encodedDir, dir);
  let dir = dirname(path);
  while (inside(dir)) {
    try {
      rmdirSync(dir);
    } catch {
      // 空でなければここで止まる。それが正常な終了条件
      return;
    }
    dir = dirname(dir);
  }
}

/** いまのファイルの大きさ。無いか、ふつうのファイルでなければ (フォルダなど) null (消された・まだ書き始めていない) */
export function fileSize(path: string): number | null {
  try {
    const stat = statSync(path);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

/** ファイルの更新時刻 (unix ms)。無ければ null */
export function modifiedAt(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * `fileSize` の非同期。**定期処理と一覧など、ライブを観ている間にも走る所では、保存先をこちらで読む。**
 * 保存先が NAS や回転を止めたディスクだと応答に数秒かかることがあり、同期で読むとその間 bun のイベントループが止まって、
 * 関係のないライブの配信と `/api/health` まで止まる
 */
export async function readFileSize(path: string): Promise<number | null> {
  try {
    const found = await stat(path);
    return found.isFile() ? found.size : null;
  } catch {
    return null;
  }
}

/** 在るか。`gone` は無いと分かったとき、`unknown` は読めなかったとき (応答の時間切れ・権限など) */
export type Presence = "here" | "gone" | "unknown";

/** `path` が在るかを非同期で確かめる */
export async function presence(path: string): Promise<Presence> {
  try {
    await stat(path);
    return "here";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "gone" : "unknown";
  }
}

/** 一度に確かめるファイルの数 (`mapFiles`)。応答の遅い保存先で、bun が使うスレッドを一覧だけで埋めないため */
const AT_ONCE = 4;

/** ファイルを確かめながら変換する。一度に動かすのは `AT_ONCE` 件まで。並びは元のまま */
export async function mapFiles<T, R>(
  items: readonly T[],
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const at = next++;
      out[at] = await fn(items[at]!);
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, lane));
  return out;
}

/** `path` が `root` そのものか、その下か。名前の先頭が同じだけの隣のフォルダ (`/media/raw2`) は外 */
export function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

/**
 * **元の TS から作る作業ファイルの名前の元** (`<これ>.decoded.m2ts`・`<これ>.remux.mp4`・`<これ>.<ジョブ>.chapters.txt`)。
 * 置き場 (`RAW_DIR`・`ENCODED_DIR`) の中の TS は今までどおりその隣に作る。**置き場の外の TS (取り込んだもの。`ts-import.ts`) は
 * `RAW_DIR/.import/` の下に作り、ユーザーのフォルダには書かない。** 名前はパスのハッシュと元の名前で、同じ TS なら同じ名前になる
 * (落ちたあとの後始末 (`encoder.clearScratch`) が同じ名前を消せる)。動画の拡張子で終わるものは、置き場の片付け (`files.sweepLeftovers`) では消えない
 */
export function scratchBase(input: string): string {
  if (within(config.rawDir, input) || within(config.encodedDir, input))
    return input;
  const hash = createHash("sha256").update(input).digest("hex").slice(0, 16);
  return join(config.rawDir, ".import", `${hash}-${basename(input)}`);
}

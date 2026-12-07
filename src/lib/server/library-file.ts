import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, posix, win32 } from "node:path";

/** 絶対パスか。Windows の書き方 (`E:\denpa`・UNC) はどの OS でも絶対パスとして読む (テストを Linux で流すため) */
const absolute = (path: string) =>
  posix.isAbsolute(path) || win32.isAbsolute(path);

/**
 * `library.json` (設定から選んだ録画の保存先) の読み書き。`config.ts` からも読むので、`config` を読まない
 * (`storage.ts` が `config` を読むため、ここに置かないと import が循環する)
 */

/** 移している途中の記録 (`storage-move.ts`) */
export interface LibraryMove {
  to: string;
  id: string;
  state: "copying" | "stopped";
  reason: string | null;
}

/** 切り替えたあと、前の保存先のものを消し終えるまでの記録 */
export interface LibraryCleanup {
  from: string;
  /** 前の保存先の目印ファイルの `id`。最初の場所なら null */
  fromId: string | null;
  stage: "sync" | "delete";
  /** 最後の 1 周 (`stage: sync`) が思わぬ例外で 1 度失敗した。2 度目は前の保存先へ戻す (`storage-move.finalPass`) */
  failed?: true;
}

/** `library.json` の中身。`path` の無いものは、最初の場所から初めて移している途中 */
export interface LibraryFile {
  path?: string;
  id?: string;
  move?: LibraryMove;
  cleanup?: LibraryCleanup;
  detach?: string;
}

const ID = /^[0-9a-f]{32}$/;

/** 目印ファイルの `id` の形か */
export function isLibraryId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value);
}

/** `library.json` を読む OS か (`auth.warnIfProxyHidden` と同じ見分け方) */
export function selectable(platform: string = process.platform): boolean {
  return (
    platform === "win32" || platform === "darwin" || platform === "android"
  );
}

/**
 * 読む。無ければ null。**読めない中身は例外にする** (起動をやめる)。選んだ保存先を忘れて最初の場所に置き始めると、
 * 照合が保存先にある録画を全部消えたものと読むため
 */
export function readLibraryFile(file: string): LibraryFile | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (thrown) {
    if ((thrown as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw thrown;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${file} を読めません`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error(`${file} を読めません`);
  const { path, id, move, cleanup, detach } = parsed as Record<string, unknown>;
  const bad = (what: string) => new Error(`${file} の ${what} を読めません`);
  if (
    path !== undefined &&
    (typeof path !== "string" || !absolute(path) || !isLibraryId(id))
  )
    throw bad("path・id");
  if (detach !== undefined && (typeof detach !== "string" || !absolute(detach)))
    throw bad("detach");
  const out: LibraryFile = {};
  if (typeof path === "string") {
    out.path = path;
    out.id = id as string;
  }
  if (move !== undefined) {
    const m = move as {
      to?: unknown;
      id?: unknown;
      state?: unknown;
      reason?: unknown;
    };
    if (
      typeof m.to !== "string" ||
      !absolute(m.to) ||
      !isLibraryId(m.id) ||
      (m.state !== "copying" && m.state !== "stopped")
    )
      throw bad("move");
    out.move = {
      to: m.to,
      id: m.id,
      state: m.state,
      reason: typeof m.reason === "string" ? m.reason : null,
    };
  }
  if (cleanup !== undefined) {
    const c = cleanup as {
      from?: unknown;
      fromId?: unknown;
      stage?: unknown;
      failed?: unknown;
    };
    if (
      typeof c.from !== "string" ||
      !absolute(c.from) ||
      (c.fromId !== null && !isLibraryId(c.fromId)) ||
      (c.stage !== "sync" && c.stage !== "delete")
    )
      throw bad("cleanup");
    out.cleanup = { from: c.from, fromId: c.fromId, stage: c.stage };
    if (c.failed === true) out.cleanup.failed = true;
  }
  if (typeof detach === "string") out.detach = detach;
  return out;
}

/**
 * 書く。隣に書いて fsync してから rename で置き換え、フォルダも fsync する (途中で電源が落ちても、前のものか新しいもののどちらかが残る)。
 * Windows ではフォルダを開いて fsync できないので、フォルダの fsync は省く
 */
export function writeLibraryFile(file: string, value: LibraryFile): void {
  const temporary = `${file}.writing`;
  const fd = openSync(temporary, "w");
  try {
    writeSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, file);
  syncDir(dirname(file));
}

/** 消す (最初の場所に戻したとき)。消したことも残るようにフォルダを fsync する */
export function removeLibraryFile(file: string): void {
  rmSync(file, { force: true });
  syncDir(dirname(file));
}

/** フォルダを fsync する。Windows では開けないので何もしない */
export function syncDir(dir: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

import {
  appendFileSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  type Stats,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, posix, win32 } from "node:path";

import { and, eq, gt, isNull, lte, sql } from "drizzle-orm";

import { size } from "../format";
import type { StorageState } from "../storage-text";
import type { Recording } from "../types";
import { clipsBusy } from "./clips";
import { config } from "./config";
import { now, orm } from "./db";
import { emit } from "./events";
import { retireMissing } from "./files";
import type { LibraryCleanup, LibraryFile, LibraryMove } from "./library-file";
import { status as migrateStatus } from "./migrate";
import { activeRecordingIds, placingRecordings } from "./recorder";
import { captionIndex, encodeJobs, recordings, reservations } from "./schema";
import { settings } from "./settings";
import {
  chosenLibrary,
  currentFile,
  hasMarker,
  isSwitching,
  isUnc,
  MARKER_PREFIX,
  markerName,
  newId,
  reachable,
  saveFile,
  setSwitching,
  writeMarker,
} from "./storage";
import {
  checkTarget,
  cleanupMessage,
  junk,
  MOVE_MESSAGE,
  overlaps,
  samePath,
  type StorageCheck,
  type Target,
} from "./storage-check";
import { copyFile, PARTIAL, Stopped } from "./storage-copy";
import { freeAndTotal } from "./storage-volumes";
import { probe, storageState } from "./storage-watch";
import { busy as transferBusy, restartSoon } from "./transfer";
import { running as importRunning } from "./ts-import";
import { openConnections } from "./ws";

/**
 * 保存先を移す (設定の「録画」にある「保存先」の「変更」)。
 *
 * 1. コピー: 今の保存先のファイルを 1 つずつ新しい保存先へ非同期でコピーする (`storage-copy.copyFile`)
 * 2. 追いつく: 初めの 1 周を終えたら、5 分ごとにもう 1 周たどって、新しいもの・変わったもの・元から消えたものを合わせる
 * 3. 切り替え: 録画・エンコード・ライブ視聴などが無いときに `library.json` を書いて再起動する
 * 4. 最後の 1 周: 起動の最初に、前の保存先と突き合わせ直す (`finalPass`)
 * 5. 前のものを消す (`cleanupPass`)
 *
 * 移動の一覧 (`library-move.jsonl`。DB の隣) に、コピーするファイルの相対パス・大きさ・元の更新時刻を、書き始める前に足す。
 * 一覧にあるものだけを、中断と前のものを消す処理が消す。
 *
 * 移さずに切り替える (`detach`) と、別の場所に付き直した保存先を選び直す (`relink`) は、確定したら切り替えを待つ間 (`pending`) に入り、
 * 待っているものが無くなったところで `library.json` を書いて再起動する。`pending` はメモリにだけ持つ
 */

// ---- 移動の一覧 ----

/** 移動の一覧の 1 行。同じ相対パスは後のものを使う */
interface ListEntry {
  /** 保存先からの相対パス (`/` 区切り) */
  rel: string;
  size?: number;
  /** 元の更新時刻 (ms) */
  mtime?: number;
  /** 移す先に前からあった (最初の場所に戻すとき)。中断では消さない */
  pre?: boolean;
  /** 元から消えたので一覧から外す */
  gone?: boolean;
  /** 初めの 1 周を終えた印 */
  firstDone?: boolean;
}

/**
 * 一覧を引くときの鍵。Windows と Mac のファイルシステムは大文字と小文字を区別しないことが多いので、そろえて引く。
 * 名前の大文字と小文字だけを変えたファイルを、別のファイルとしてコピーして元のほうを「元から消えた」と読まないため
 */
function listKey(rel: string): string {
  return process.platform === "win32" || process.platform === "darwin"
    ? rel.toLowerCase()
    : rel;
}

export function listFile(): string {
  return join(dirname(config.dbPath), "library-move.jsonl");
}

/** 移動の一覧を読む。相対パスごとに最後の行と、初めの 1 周を終えたか */
export function readList(): {
  entries: Map<string, ListEntry>;
  firstDone: boolean;
} {
  const entries = new Map<string, ListEntry>();
  let firstDone = false;
  let text: string;
  try {
    text = readFileSync(listFile(), "utf8");
  } catch {
    return { entries, firstDone };
  }
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let entry: ListEntry;
    try {
      entry = JSON.parse(line) as ListEntry;
    } catch {
      // 書きかけの最後の行 (落ちたとき)
      continue;
    }
    if (entry.firstDone === true) firstDone = true;
    else if (entry.gone === true) entries.delete(listKey(entry.rel));
    else entries.set(listKey(entry.rel), entry);
  }
  return { entries, firstDone };
}

function appendList(entry: ListEntry): void {
  appendFileSync(listFile(), `${JSON.stringify(entry)}\n`);
}

function removeList(): void {
  rmSync(listFile(), { force: true });
}

// ---- たどる ----

/** 移すときにコピーしないもの (目印ファイル・書きかけ・作業ファイル・OS が作るファイル) */
export function skipped(rel: string): boolean {
  const name = basename(rel);
  if (name.startsWith(MARKER_PREFIX)) return true;
  if (name.endsWith(PARTIAL)) return true;
  if (junk(name)) return true;
  // エンコードの作業ファイル
  if (/\.(?:encoding|post|chapters\.txt)$/i.test(name)) return true;
  // 再エンコードの一時ファイル (`encoder.scratchPath`)
  if (/\.(?:decoded\.m2ts|remux\.mp4)$/i.test(name)) return true;
  const parts = rel.split("/");
  return parts[0] === "clips" && parts[1] === ".work";
}

/** フォルダが読めなかった。その周を失敗にする */
class Unreadable extends Error {}

/** RAW_DIR か DB のフォルダ (`collect` で飛ばす) */
function ownDir(path: string): boolean {
  return (
    samePath(path, config.rawDir) || samePath(path, dirname(config.dbPath))
  );
}
/**
 * 保存先の下のファイルを、相対パス (`/` 区切り) で集める。リンクはたどらない。コピーしないもの (`skipped`) は除く。
 * **読めないフォルダは例外にする** (`files.walk` は空として返すので使わない)。読めなかったフォルダの中身を「元から消えた」と読んで、
 * 新しい保存先から消さないため。保存先の下にある RAW_DIR と DB のフォルダは、録画の置き場ではないので飛ばす
 */
export function collect(root: string, under = ""): string[] {
  const out: string[] = [];
  let list: Dirent[];
  try {
    list = readdirSync(join(root, under), { withFileTypes: true });
  } catch (thrown) {
    throw new Unreadable(
      `${join(root, under)} を読めません (${(thrown as Error).message})`,
    );
  }
  for (const entry of list) {
    const rel = under === "" ? entry.name : `${under}/${entry.name}`;
    const type = kindOf(entry, join(root, rel));
    if (type === "directory") {
      if (rel === "clips/.work" || ownDir(join(root, rel))) continue;
      out.push(...collect(root, rel));
    } else if (type === "file" && !skipped(rel)) out.push(rel);
  }
  return out;
}

/**
 * フォルダの中の 1 つの種類。リンクは `link` (たどらない)。ファイルシステムが種類を返さないとき (NAS など) は lstat で見る。
 * lstat で読めなければ周を止める (`Unreadable`)
 */
function kindOf(
  entry: Dirent,
  path: string,
): "file" | "directory" | "link" | "other" {
  if (entry.isSymbolicLink()) return "link";
  if (entry.isDirectory()) return "directory";
  if (entry.isFile()) return "file";
  if (
    entry.isBlockDevice() ||
    entry.isCharacterDevice() ||
    entry.isFIFO() ||
    entry.isSocket()
  )
    return "other";
  let stats: Stats;
  try {
    stats = lstatSync(path);
  } catch (thrown) {
    throw new Unreadable(`${path} を読めません (${(thrown as Error).message})`);
  }
  if (stats.isSymbolicLink()) return "link";
  if (stats.isDirectory()) return "directory";
  return stats.isFile() ? "file" : "other";
}

/** `dir` の下の書きかけ (`.denpa-move`)。読めないフォルダは飛ばす */
function partials(dir: string): string[] {
  const out: string[] = [];
  let list: Dirent[];
  try {
    list = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of list) {
    if (entry.isSymbolicLink()) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...partials(path));
    else if (entry.name.endsWith(PARTIAL)) out.push(path);
  }
  return out;
}

/**
 * `dir` の下の空のフォルダを消す (`dir` そのものは残す)。OS が作るファイル (`.DS_Store` など) は無いものとして一緒に消す。
 * @returns `dir` が空になったか
 */
function pruneEmpty(dir: string, top = true): boolean {
  let list: Dirent[];
  try {
    list = readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  let empty = true;
  for (const entry of list) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      if (!pruneEmpty(path, false)) empty = false;
    } else if (!junk(entry.name)) empty = false;
  }
  if (!empty || top) return empty;
  try {
    for (const name of readdirSync(dir)) rmSync(join(dir, name));
    rmdirSync(dir);
  } catch {
    return false;
  }
  return true;
}

function statOrNull(path: string): Stats | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

/**
 * 周の中で読む。無ければ null。**無いほかの理由 (権限・使用中・読み取りの失敗) で読めなければ周を止める** (`MoveStop`)。
 * 読めなかったファイルを「元から消えた」と読んで、新しい保存先から消さないため
 */
function statInPass(path: string): Stats | null {
  try {
    return statSync(path);
  } catch (thrown) {
    if ((thrown as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new MoveStop(`${path} を読めません (${(thrown as Error).message})`);
  }
}

// ---- 進み具合 ----

/** 進み具合 (画面に出す)。今の周で見るファイルの合計と、済んだぶん */
export const progress = { done: 0, total: 0 };

/** 速さを見る長さ (ms)。残りの見込みは直近のこの間にコピーした量から出す */
const SPEED_WINDOW = 60_000;
/** 進み具合を画面に知らせる間隔 (ms)。知らせるたびに画面が読み直すので、細かくしない */
const PROGRESS_EVERY = 5_000;
/** コピーした量の記録 (時刻とその時点までの合計)。古いものから捨てる */
let copied: { at: number; bytes: number }[] = [];
let copiedTotal = 0;
let lastProgress = 0;

/** コピーした量を足し、間隔を空けて画面に知らせる */
export function noteCopied(bytes: number, at: number = Date.now()): void {
  progress.done += bytes;
  copiedTotal += bytes;
  copied.push({ at, bytes: copiedTotal });
  while (copied.length > 2 && at - copied[0]!.at > SPEED_WINDOW) copied.shift();
  if (at - lastProgress >= PROGRESS_EVERY) {
    lastProgress = at;
    emit("storage");
  }
}

/** 残りの見込み (ms)。直近の速さで残りを割る。測れていないか、しばらくコピーしていなければ null */
export function etaMs(at: number = Date.now()): number | null {
  const first = copied[0];
  const last = copied.at(-1);
  if (first === undefined || last === undefined || at - last.at > SPEED_WINDOW)
    return null;
  const span = last.at - first.at;
  const bytes = last.bytes - first.bytes;
  if (span < 1000 || bytes <= 0) return null;
  const left = progress.total - progress.done;
  return left <= 0 ? null : (left / bytes) * span;
}

/** 中断・移さずに切り替えるときに立てる */
const abort = { stopped: false };
/** 動いている周。最後まで終えたら true */
let running: Promise<boolean> | null = null;
/** 最後に周を終えた時刻 */
let lastPass = 0;
/** 切り替えのために再起動をリクエストした */
let restarting = false;

/** 追いつく周の間隔 (ms)。切り替えを何日も待つ間、ディスクを回し続けないため */
export const CATCH_UP_EVERY = 5 * 60_000;
/** 切り替える直前に追いつく周を省く、最後に周を終えてからの長さ (ms) */
const FRESH_PASS = 30_000;

/** 周を止める理由 (画面に出す) */
class MoveStop extends Error {}

export const FROM_UNREACHABLE = "今の保存先に繋がりません";
export const TO_UNREACHABLE = "新しい保存先に繋がりません";
export const PREVIOUS_UNREACHABLE = "前の保存先に繋がりません";
/** FAT32 で 4 GB を超えるファイルを書けなかった (EFBIG)。確かめるときの文言 (`storage-check.checkPath`) とそろえる */
const fat32Message = () =>
  `FAT32 のディスクには 4 GB を超える録画を置けないため、使えません。${process.platform === "darwin" ? "exFAT か APFS" : "exFAT か NTFS"} でフォーマットしてから選んでください`;

/** 2 つの場所が同じボリュームか (`st_dev`)。読めなければ違うとみなす */
function sameVolume(a: string, b: string): boolean {
  try {
    return statSync(a).dev === statSync(b).dev;
  } catch {
    return false;
  }
}

/** 再起動して切り替えている途中の断り */
export const RESTARTING_MESSAGE =
  "保存先を切り替えるため再起動しています。しばらく待ってから開き直してください";

/**
 * 保存先のフォルダを作ってよいか。作ってよいのは最後の 1 段だけで、親 (ボリューム・Android のアプリだけの置き場・UNC の共有の下) が
 * 無ければ作らない。Mac では `/Volumes/<名前>` の `st_dev` が `/Volumes` と違うこと (外れている HDD の名前で起動ディスクに残った
 * 普通のフォルダでないこと) も見る。作れなければ理由
 */
export function missingParent(
  to: string,
  platform: string = process.platform,
): string | null {
  const parent = dirname(to);
  if (!existsSync(parent)) return `${parent} がありません`;
  if (platform === "darwin" && to.startsWith("/Volumes/")) {
    const volume = join("/Volumes", to.split("/")[2] ?? "");
    if (sameVolume(volume, "/Volumes"))
      return `${volume} にディスクが付いていません`;
  }
  return null;
}

interface Pass {
  from: string;
  to: string;
  /** 新しい保存先の目印ファイルの `id` */
  id: string;
  /** 元に繋がっているか。繋がらなければ理由 */
  fromCheck: () => string | null;
  /** 元の目印ファイルの `id`。目印ファイルが無ければ null (開けるかだけを見る) */
  fromId: string | null;
  /** UNC の元を、消えたと決める直前か、元を読めずに止める直前に確かめて、読めなかったときに投げるもの */
  fromLost: () => Error;
  /** 新しい保存先に繋がらないときの理由 */
  toReason: string;
  /** 移す先に前からあるファイルと比べるときに、更新時刻の違いを 2 秒まで同じとみなす (最初の場所へ戻すとき。FAT の刻み) */
  loose: boolean;
}

/**
 * 1 周たどって、元と新しい保存先を合わせる (初めの 1 周・追いつく周・最後の 1 周)。
 * 一覧と比べて、新しいものと大きさか更新時刻が変わったものをコピーし、元から消えたものを新しい保存先と一覧から消す。
 * **周の初めと、元から消えたと決める前に、両方に繋がっているかを確かめる。** 新しい保存先はフォルダを作る前にも確かめる。
 * UNC の元は、消えたと決める直前と、元の一覧・stat・コピーで読めずに止める直前に、その場で目印ファイルを確かめ
 * (`storage-watch.probe`)、読めなければ `fromLost` を投げる
 */
async function syncPass(pass: Pass): Promise<void> {
  const checkFrom = () => {
    const reason = pass.fromCheck();
    if (reason !== null) throw new MoveStop(reason);
  };
  const checkTo = () => {
    if (!hasMarker(pass.to, pass.id)) throw new MoveStop(pass.toReason);
  };
  // Windows は届かない UNC を ENOENT に読み替え、`fromCheck` は UNC では 5 分ごとの確認の結果を返す。
  // そのため UNC の元は、消えたと決める直前と、元を読めずに止める直前に、その場で目印ファイルを確かめる。
  // 読めなければ何も消さず、止めもせずに `fromLost` を投げる (移す周は見送る)
  const confirmFrom = async () => {
    if (isUnc(pass.from) && (await probe(pass.from, pass.fromId)) !== "ok")
      throw pass.fromLost();
  };
  checkFrom();
  checkTo();
  let rels: string[];
  try {
    rels = collect(pass.from);
  } catch (thrown) {
    if (!(thrown instanceof Unreadable)) throw thrown;
    await confirmFrom();
    throw new MoveStop(thrown.message);
  }
  const { entries } = readList();
  const stats = new Map<string, Stats>();
  for (const rel of rels) {
    let found: Stats | null;
    try {
      found = statInPass(join(pass.from, rel));
    } catch (thrown) {
      await confirmFrom();
      throw thrown;
    }
    if (found !== null) stats.set(rel, found);
  }
  progress.total = [...stats.values()].reduce((sum, s) => sum + s.size, 0);
  progress.done = 0;
  copied = [];
  const reserve = sameVolume(pass.to, config.rawDir)
    ? config.diskLowThreshold
    : 0;
  const tolerance = pass.loose ? 2000 : 0;

  for (const [rel, source] of stats) {
    if (abort.stopped) throw new Stopped();
    const entry = entries.get(listKey(rel));
    const target = join(pass.to, rel);
    const there = statInPass(target);
    if (
      entry !== undefined &&
      entry.size === source.size &&
      entry.mtime === source.mtimeMs &&
      there?.size === source.size
    ) {
      progress.done += source.size;
      continue;
    }
    if (entry === undefined && there !== null) {
      // 一覧に無い同じ名前のファイル。大きさと更新時刻が同じならコピーを飛ばし、「前からあった」印を付けて足す
      if (
        there.size === source.size &&
        Math.abs(there.mtimeMs - source.mtimeMs) <= tolerance
      ) {
        appendList({
          rel,
          size: source.size,
          mtime: source.mtimeMs,
          pre: true,
        });
        progress.done += source.size;
        continue;
      }
      throw new MoveStop(
        `${pass.to} に同じ名前の別のファイルがあります (${rel})`,
      );
    }
    const free = freeAndTotal(pass.to).free;
    if (free - source.size < reserve)
      throw new MoveStop(
        `空きが足りません (残りの空き ${size(free)}・次のファイル ${size(source.size)})`,
      );
    appendList({
      rel,
      size: source.size,
      mtime: source.mtimeMs,
      ...(entry?.pre === true ? { pre: true } : {}),
    });
    try {
      await copyFile(join(pass.from, rel), target, {
        mtimeMs: source.mtimeMs,
        abort,
        onBytes: (bytes) => noteCopied(bytes),
        beforeMkdir: checkTo,
      });
    } catch (thrown) {
      if (thrown instanceof Stopped || thrown instanceof MoveStop) throw thrown;
      const code = (thrown as NodeJS.ErrnoException).code;
      // コピーの途中で元が消えた (照合や削除が消した)。止めずに、元から消えたものとして扱う
      if (code === "ENOENT" && !existsSync(join(pass.from, rel))) {
        await confirmFrom();
        stats.delete(rel);
        continue;
      }
      if (code === "EFBIG") throw new MoveStop(fat32Message());
      if (code === "ENOSPC") throw new MoveStop("空きが足りません");
      await confirmFrom();
      throw new MoveStop(
        `${rel} をコピーできません (${(thrown as Error).message})`,
      );
    }
  }

  const seen = new Set([...stats.keys()].map(listKey));
  const gone = [...readList().entries.values()].filter(
    (entry) => !seen.has(listKey(entry.rel)),
  );
  if (gone.length === 0) return;
  checkFrom();
  checkTo();
  await confirmFrom();
  for (const entry of gone) {
    // 前からあったものは、移す先のファイルとして残す
    if (entry.pre !== true) {
      rmSync(join(pass.to, entry.rel), { force: true });
      rmSync(`${join(pass.to, entry.rel)}${PARTIAL}`, { force: true });
    }
    appendList({ rel: entry.rel, gone: true });
  }
}

/** 周を見送る (止めずに、次の確認で読めれば続ける) */
class PassSkipped extends Error {}

/**
 * 今の保存先に繋がっているか (移している間)。`path` のある `library.json` があれば目印ファイル、無ければ開けるか。
 * **UNC (NAS) の保存先は、5 分ごとの確認で読めなかった間、止めずにその周を見送る** (`PassSkipped`)。`reachable()` はその確認の結果だけを
 * 返すので、NAS が 1 回答えなかっただけで移すのを止めないため。外れたことは保存先の確認が知らせる (`storage-watch.ts`)
 */
function currentCheck(): string | null {
  const chosen = chosenLibrary() !== null;
  if (chosen && isUnc(config.encodedDir) && !reachable())
    throw new PassSkipped();
  const ok = chosen ? reachable() : existsSync(config.encodedDir);
  return ok ? null : FROM_UNREACHABLE;
}

/** 最初の場所へ移すか */
function toFirst(to: string): boolean {
  return samePath(to, config.defaultEncodedDir);
}

function movePass(move: LibraryMove): Pass {
  return {
    from: config.encodedDir,
    to: move.to,
    id: move.id,
    fromCheck: currentCheck,
    fromId: chosenLibrary()?.id ?? null,
    fromLost: () => new PassSkipped(),
    toReason: TO_UNREACHABLE,
    loose: toFirst(move.to),
  };
}

/** `library.json` の `move` を書き換える */
function updateMove(change: Partial<LibraryMove>): void {
  const file = currentFile();
  if (file?.move === undefined) return;
  saveFile({ ...file, move: { ...file.move, ...change } });
}

/** 止めて、理由を出す。今の保存先はそのまま使う */
function stopMove(reason: string): void {
  console.warn(`[storage] 保存先を移すのを止めました: ${reason}`);
  updateMove({ state: "stopped", reason });
  emit("storage");
}

/**
 * 1 周を始める (もう動いていれば、その周を返す)。周を最後まで終えたら true。
 * 止めた・中断した・始めなかった (最後の 1 周の間・片付けの途中・移していない) ときは false
 */
function startPass(): Promise<boolean> {
  if (running !== null) return running;
  const file = currentFile();
  const move = file?.move;
  if (
    isSwitching() ||
    file?.cleanup !== undefined ||
    move === undefined ||
    move.state !== "copying"
  )
    return Promise.resolve(false);
  const task = (async () => {
    try {
      await syncPass(movePass(move));
      if (!readList().firstDone) appendList({ rel: "", firstDone: true });
      lastPass = Date.now();
      return !abort.stopped;
    } catch (thrown) {
      if (thrown instanceof Stopped || thrown instanceof PassSkipped)
        return false;
      stopMove(
        thrown instanceof MoveStop
          ? thrown.message
          : `移せませんでした (${(thrown as Error).message})`,
      );
      return false;
    }
  })().finally(() => {
    running = null;
    emit("storage");
  });
  running = task;
  emit("storage");
  return task;
}

// ---- 切り替えを待つ間 ----

/** 録画を待つ範囲 (ms)。これより先に始まる録画は、切り替えのあとに録る */
const RECORDING_SOON = 10 * 60_000;

function clock(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/**
 * 切り替えを待っているもの。無ければ null。
 * 録画中と 10 分以内に始まる録画・保存先に置いている途中の録画・動いているエンコード (CM 検出・スクランブルの復号も)・ライブ視聴と追っかけ・切り抜きを撮っている途中・
 * EPGStation と EDCB からの引き継ぎ・録画ファイルの取り込み・別の機械へ移す書き出しと取り込み
 */
export function waitingFor(at: number = Date.now()): string | null {
  const labels: string[] = [];
  const soon = orm()
    .select({ start_at: reservations.start_at })
    .from(reservations)
    .where(
      and(
        eq(reservations.state, "scheduled"),
        gt(reservations.end_at, at),
        lte(reservations.start_at, at + RECORDING_SOON),
      ),
    )
    .all();
  if (activeRecordingIds().length > 0 || placingRecordings() || soon.length > 0)
    labels.push("録画");
  const encoding = orm()
    .select({ id: encodeJobs.id })
    .from(encodeJobs)
    .where(eq(encodeJobs.state, "running"))
    .get();
  if (encoding !== undefined) labels.push("エンコード");
  if (openConnections().size > 0) labels.push("ライブ視聴");
  if (clipsBusy()) labels.push("切り抜き");
  if (migrateStatus().state === "running") labels.push("引き継ぎ");
  if (importRunning()) labels.push("録画ファイルの取り込み");
  if (transferBusy()) labels.push("別の機械へ移す処理");
  if (labels.length === 0) return null;
  const upcoming = soon
    .map((row) => row.start_at)
    .filter((start) => start > at)
    .sort((a, b) => a - b)[0];
  const after =
    upcoming === undefined
      ? ""
      : `${clock(upcoming)} からの録画のあとに切り替えます。`;
  return `${labels.join("と")}が終わるのを待っています。${after}`;
}

/**
 * 移し終えていれば、待っているものが無いときに切り替える。書く直前に追いつく周を 1 回回す。
 * `library.json` の `path`・`id` を新しい保存先にし、`cleanup` (`stage: sync`) を足して再起動する
 */
async function maybeSwitch(): Promise<void> {
  if (restarting || pending !== null) return;
  const file = currentFile();
  const move = file?.move;
  if (move === undefined || move.state !== "copying" || file?.cleanup) return;
  if (!readList().firstDone || waitingFor() !== null) return;
  // 30 秒以内に周を終えていれば (`moveTick` が回した直後)、追いつく周を省く
  const done =
    Date.now() - lastPass < FRESH_PASS && running === null
      ? true
      : await startPass();
  // 周を最後まで終えていて、その間に中断・移さずに切り替える・ほかの切り替えが入っていないときだけ書く
  if (!done || abort.stopped || restarting || pending !== null) return;
  const after = currentFile();
  if (
    after?.move?.state !== "copying" ||
    after.move.id !== move.id ||
    after.cleanup !== undefined ||
    waitingFor() !== null
  )
    return;
  const library = chosenLibrary();
  // 前の切り替えで残った失敗の記録を、この切り替えの 2 度目と読まないため
  clearFailure();
  saveFile({
    path: move.to,
    id: move.id,
    move: after.move,
    cleanup: {
      from: config.encodedDir,
      fromId: library?.id ?? null,
      stage: "sync",
    },
  });
  console.log(
    `[storage] ${move.to} へコピーし終えました。再起動して保存先を切り替えます`,
  );
  restarting = true;
  restart();
}

// ---- 移し始める・再試行・中断 ----

/** 移し始める (`storageMove` で `kind` が `move`)。止めた理由があれば返す */
export function startMove(check: StorageCheck): string | null {
  if (check.kind !== "move") return "移せません";
  // 2 回続けて送られたときに、動いている移動の記録を上書きしない
  const before = currentFile();
  if (pending !== null) return pendingMessage(pending.to);
  if (before?.cleanup !== undefined) return cleanupMessage(before.cleanup.from);
  if (before?.move !== undefined) return MOVE_MESSAGE;
  if (restarting) return RESTARTING_MESSAGE;
  const to = check.to;
  const missing = missingParent(to);
  if (missing !== null) return missing;
  const id = newId();
  const file = currentFile() ?? {};
  // 先に library.json へ書き、そのあとで目印ファイルを書く。目印ファイルだけが記録されずに残らないため
  saveFile({ ...file, move: { to, id, state: "copying", reason: null } });
  removeList();
  writeFileSync(listFile(), "");
  try {
    if (!existsSync(to)) mkdirSync(to);
    writeMarker(to, id);
  } catch (thrown) {
    stopMove(`${to} に書き込めません (${(thrown as Error).message})`);
    return null;
  }
  console.log(`[storage] ${config.encodedDir} から ${to} へ移し始めます`);
  lastPass = 0;
  void startPass().then(maybeSwitch);
  return null;
}

/** 待っている切り替えの文 (`pending` があるときの断り) */
export const pendingMessage = (to: string) =>
  `${to} への切り替えを待っています。ほかの場所を選ぶには、先に「取消」を押してください`;
const pendingRetryMessage = (to: string) =>
  `${to} への切り替えを待っています。「再試行」と「中断」を使うには、先に「取消」を押してください`;
export const NO_MOVE = "止まった移動はありません";

/** 「再試行」と「中断」を断る理由 */
function retryRefusal(): string | null {
  if (pending !== null) return pendingRetryMessage(pending.to);
  const file = currentFile();
  if (file?.cleanup !== undefined) return cleanupMessage(file.cleanup.from);
  if (file?.move === undefined) return NO_MOVE;
  if (restarting) return RESTARTING_MESSAGE;
  return null;
}

/** 止まった移動の「再試行」。続きから進める */
export function retryMove(): string | null {
  const refused = retryRefusal();
  if (refused !== null) return refused;
  const move = currentFile()!.move!;
  if (move.state === "copying") return null;
  updateMove({ state: "copying", reason: null });
  clearPartials(move);
  lastPass = 0;
  void startPass().then(maybeSwitch);
  return null;
}

/** 移す先の書きかけ (`.denpa-move`) を消す。移す先に `move.id` の目印ファイルがあるときだけ */
function clearPartials(move: LibraryMove): void {
  if (!hasMarker(move.to, move.id)) return;
  for (const path of partials(move.to)) rmSync(path, { force: true });
}

/**
 * 移す先にコピーしたものを消す (`cancelMove`)。移す先に `move.id` の目印ファイルが
 * あるときだけ、移動の一覧にあるもの (「前からあった」ものを除く) と書きかけ・目印ファイルを消す。一覧は消さない (呼ぶ側が消す)
 */
function discardMoved(move: LibraryMove): void {
  if (!hasMarker(move.to, move.id)) return;
  for (const entry of readList().entries.values()) {
    if (entry.pre === true) continue;
    rmSync(join(move.to, entry.rel), { force: true });
  }
  for (const path of partials(move.to)) rmSync(path, { force: true });
  rmSync(join(move.to, markerName(move.id)), { force: true });
  const empty = pruneEmpty(move.to);
  // 作った保存先のフォルダも消す。最初の場所はフォルダだけ残す
  if (empty && !toFirst(move.to)) {
    try {
      for (const name of readdirSync(move.to)) rmSync(join(move.to, name));
      rmdirSync(move.to);
    } catch {
      // 消せなければ残す
    }
  }
}

/**
 * 移している途中か止まった移動の「中断」。コピーを止め、新しい保存先に `move.id` の目印ファイルがあるのを確かめてから、
 * 移動の一覧にあるもの (「前からあった」ものを除く) と書きかけ・目印ファイルを消し、一覧も消して、選ぶ前に戻す。
 * 新しい保存先が外れているか目印ファイルが無ければ、何も消さずに一覧だけを捨てる
 */
export async function cancelMove(): Promise<string | null> {
  const refused = retryRefusal();
  if (refused !== null) return refused;
  // 消し始める前に止まった印を書く。周の終わりの切り替え (`maybeSwitch`) が、ここから先で library.json を書かないため
  updateMove({ state: "stopped", reason: "中断しています" });
  abort.stopped = true;
  await running;
  abort.stopped = false;
  // 待っている間に切り替えが入っていれば、消さずに断る
  const file = currentFile();
  if (restarting) return RESTARTING_MESSAGE;
  if (file?.cleanup !== undefined) return cleanupMessage(file.cleanup.from);
  const move = file?.move;
  if (file === null || move === undefined) return NO_MOVE;
  discardMoved(move);
  removeList();
  const { move: _, ...rest } = file;
  saveFile(rest.path === undefined && rest.cleanup === undefined ? null : rest);
  progress.done = 0;
  progress.total = 0;
  console.log(`[storage] ${move.to} へ移すのを中断しました`);
  emit("storage");
  return null;
}

// ---- 切り替えを待つ (移さずに切り替える・選び直す) ----

interface Pending {
  kind: "detach" | "relink";
  to: string;
  target: Target;
  /** 目印ファイルか `library.json` を書き始めた。取り消せない */
  started: boolean;
}

let pending: Pending | null = null;
/** 切り替えを待つ間に確かめ直して通らなかった理由。次の `storageCheck` で消す */
let notice: string | null = null;

export function clearNotice(): void {
  notice = null;
}

/**
 * 移さずに切り替える (`detach`) か選び直す (`relink`) と確定する。待っているものが無ければ、その場で切り替える。
 * 移さずに切り替えるときにコピーしている途中の移動があれば、コピーを止めて `stopped` にしてから待つ
 */
export async function confirmPending(
  check: StorageCheck,
  target: Target,
): Promise<void> {
  if (check.kind !== "detach" && check.kind !== "relink") return;
  if (check.kind === "detach" && currentFile()?.move?.state === "copying") {
    abort.stopped = true;
    await running;
    abort.stopped = false;
    stopMove("移さずに切り替えるため、移すのを止めました");
  }
  pending = { kind: check.kind, to: check.to, target, started: false };
  emit("storage");
  await tryPending();
}

/** 切り替えを待っている間の「取消」。書き始めたあとは断る */
export function cancelPending(): string | null {
  if (pending === null) return "切り替えを待っているものはありません";
  if (pending.started)
    return `${pending.to} への切り替えを始めたため、取り消せません`;
  pending = null;
  emit("storage");
  return null;
}

/**
 * 待っているものが無ければ、確かめ直してから目印ファイルと `library.json` を書いて再起動する。
 * 確かめ直して通らないときと書けなかったときは、`pending` を捨てて理由を `notice` に出す
 */
async function tryPending(): Promise<void> {
  const wait = pending;
  if (wait === null || wait.started || restarting) return;
  if (waitingFor() !== null) return;
  const again = await checkTarget(wait.target);
  if (pending !== wait) return;
  if (!again.ok || again.kind !== wait.kind) {
    pending = null;
    notice = again.ok
      ? `${wait.to} の状態が変わったため、切り替えませんでした`
      : again.message;
    emit("storage");
    return;
  }
  wait.started = true;
  const file = currentFile() ?? {};
  const library = chosenLibrary();
  const to = wait.to;
  let wrote: string | null = null;
  /** `library.json` を書けたあとの片付け (detach で、止まっていた移動の先を選んだとき) */
  let tidy: (() => void) | null = null;
  try {
    if (wait.kind === "detach") {
      // 前の保存先が戻ってきても、その中のファイルを消さないため、移動と片付けは同じ書き込みで消す
      const move = file.move;
      const id = newId();
      if (!existsSync(to)) {
        const missing = missingParent(to);
        if (missing !== null) throw new Error(missing);
        mkdirSync(to);
      }
      writeMarker(to, id);
      wrote = join(to, markerName(id));
      saveFile({ path: to, id, detach: config.encodedDir });
      wrote = null;
      /*
       * 止まった移動の先からは、書きかけと `move.id` の目印ファイルだけを消す。コピーしたものは残す。
       * 別の場所を選んだときは、壊れた前の保存先の、残っている唯一のコピーかもしれないため
       */
      tidy = () => {
        if (move !== undefined) {
          const chosenMoveTo = samePath(to, move.to);
          if (chosenMoveTo || hasMarker(move.to, move.id)) {
            for (const { rel: entry } of readList().entries.values())
              rmSync(`${join(move.to, entry)}${PARTIAL}`, { force: true });
            rmSync(join(move.to, markerName(move.id)), { force: true });
          }
          if (!chosenMoveTo)
            console.log(`[storage] ${move.to} にコピーした録画は残します`);
        }
        // 一覧は library.json を書けたあとに消す
        removeList();
      };
    } else {
      if (library === null) throw new Error("保存先を選んでいません");
      if (!hasMarker(to, library.id)) {
        writeMarker(to, library.id);
        wrote = join(to, markerName(library.id));
      }
      // 片付けの途中 (`cleanup`) と移動の一覧は残す
      saveFile({
        ...file,
        path: to,
        id: library.id,
        detach: config.encodedDir,
      });
      wrote = null;
    }
  } catch (thrown) {
    if (wrote !== null) rmSync(wrote, { force: true });
    pending = null;
    notice = `${to} に切り替えられませんでした (${(thrown as Error).message})`;
    emit("storage");
    return;
  }
  // library.json は書けたので、片付けに失敗しても記録に残して必ず再起動する (残った一覧は次の起動の最初に片付ける。`bootStorage`)
  try {
    tidy?.();
  } catch (thrown) {
    console.warn(
      `[storage] 止まっていた移動の書きかけを片付けられませんでした: ${thrown}`,
    );
  }
  console.log(
    `[storage] ${wait.kind === "detach" ? "移さずに" : "選び直した"} ${to} へ切り替えます。再起動します`,
  );
  restarting = true;
  restart();
}

// ---- 片付け ----

/**
 * 前の保存先に繋がっているか。`fromId` が null (最初の場所) なら開けるか。
 * **UNC (NAS) の前の保存先は、ファイルシステムに触らず、最後に確かめた結果 (`probePrevious`) だけを返す** (`storage.reachable` と同じ理由)
 */
function previousReachable(from: string, fromId: string | null): boolean {
  if (isUnc(from)) return previousProbed?.dir === from && previousProbed.ok;
  return fromId === null ? existsSync(from) : hasMarker(from, fromId);
}

/** UNC の前の保存先を最後に確かめた結果。まだ確かめていなければ null (繋がらない) */
let previousProbed: { dir: string; ok: boolean } | null = null;

/** 前の保存先をその場で確かめ直す。UNC は打ち切り付きで非同期に確かめて覚え (`storage-watch.probe`)、ほかは `previousReachable` と同じ */
async function probePrevious(
  from: string,
  fromId: string | null,
): Promise<boolean> {
  if (!isUnc(from)) return previousReachable(from, fromId);
  const ok = (await probe(from, fromId)) === "ok";
  previousProbed = { dir: from, ok };
  return ok;
}

/** 前のものを消す段 (`stage` が `delete`) なら、前の保存先を確かめ直す (`cleanupPass` の前) */
async function probeCleanup(): Promise<void> {
  const cleanup = currentFile()?.cleanup;
  if (cleanup?.stage === "delete")
    await probePrevious(cleanup.from, cleanup.fromId);
}

/** `library.json` から `cleanup` を消す。最初の場所に戻したなら `library.json` を消し、そのあとで最初の場所の目印ファイルを消す */
function dropCleanup(file: LibraryFile): void {
  const { cleanup: _, ...rest } = file;
  if (
    rest.path !== undefined &&
    rest.id !== undefined &&
    toFirst(rest.path) &&
    rest.detach === undefined &&
    rest.move === undefined
  ) {
    saveFile(null);
    rmSync(join(rest.path, markerName(rest.id)), { force: true });
  } else saveFile(rest);
}

/**
 * **前のものを消す** (`cleanup.stage` が `delete`)。新しい保存先に自分の目印ファイルがあり (`reachable()`)、前の保存先にも
 * `fromId` の目印ファイルがあるのを確かめてから (最初の場所なら開けるかだけ)、前の保存先のファイルのうち、移動の一覧にあり、大きさと
 * 更新時刻が一覧と同じで、新しい保存先の同じ相対パスに同じ大きさのものがあるものを消す。コピーしなかった作業ファイルも消す。
 * そのあと、空のフォルダ → 移動の一覧 → `library.json` の `cleanup` → 前の保存先の目印ファイルの順に消す。
 * 消せないもの (Windows で開いている) があれば、次の周期でもう一度消す
 *
 * @returns 片付け終えたか
 */
export function cleanupPass(): boolean {
  const file = currentFile();
  const cleanup = file?.cleanup;
  if (file === null || cleanup === undefined || cleanup.stage !== "delete")
    return false;
  if (!reachable() || !previousReachable(cleanup.from, cleanup.fromId))
    return false;
  // 前の保存先が今の保存先と重なっていれば (選び直した保存先が前の保存先だったなど)、何も消さずに片付けをやめる
  if (overlaps(cleanup.from, config.encodedDir)) {
    console.warn(
      `[storage] 前の保存先 (${cleanup.from}) が今の保存先と重なるため、何も消さずに片付けをやめます`,
    );
    removeList();
    dropCleanup(file);
    emit("storage");
    return true;
  }
  let failed = false;
  const remove = (path: string) => {
    try {
      rmSync(path, { force: true });
    } catch (thrown) {
      failed = true;
      console.warn(`[storage] ${path} を消せません: ${thrown}`);
    }
  };
  for (const entry of readList().entries.values()) {
    const source = statOrNull(join(cleanup.from, entry.rel));
    if (source === null || !source.isFile()) continue;
    if (source.size !== entry.size || source.mtimeMs !== entry.mtime) continue;
    const there = statOrNull(join(config.encodedDir, entry.rel));
    if (there === null || there.size !== source.size) continue;
    remove(join(cleanup.from, entry.rel));
  }
  for (const rel of workFiles(cleanup.from)) remove(join(cleanup.from, rel));
  pruneEmpty(cleanup.from);
  if (failed) return false;
  removeList();
  dropCleanup(file);
  if (cleanup.fromId !== null)
    rmSync(join(cleanup.from, markerName(cleanup.fromId)), { force: true });
  console.log(`[storage] 前の保存先 (${cleanup.from}) を片付けました`);
  emit("storage");
  return true;
}

/** 前の保存先に残ったコピーしなかった作業ファイル (目印ファイルを除く)。読めないフォルダは飛ばす */
function workFiles(root: string, under = ""): string[] {
  const out: string[] = [];
  let list: Dirent[];
  try {
    list = readdirSync(join(root, under), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of list) {
    if (entry.isSymbolicLink()) continue;
    const rel = under === "" ? entry.name : `${under}/${entry.name}`;
    if (entry.isDirectory()) out.push(...workFiles(root, rel));
    else if (
      entry.isFile() &&
      skipped(rel) &&
      !junk(entry.name) &&
      !entry.name.startsWith(MARKER_PREFIX)
    )
      out.push(rel);
  }
  return out;
}

/** 前の保存先と今の保存先のどちらかが外れたままのときの「片付けを中断」。`cleanup` と一覧を捨てる。前の保存先のファイルは残す */
export async function cancelCleanup(): Promise<string | null> {
  const file = currentFile();
  const cleanup = file?.cleanup;
  if (file === null || cleanup === undefined || cleanup.stage !== "delete")
    return "片付けの途中ではありません";
  const fromOk = await probePrevious(cleanup.from, cleanup.fromId);
  // 確かめている間に別の処理が片付けを終えていれば、何もしない。続いていれば、読み直した library.json から cleanup を消す
  const now = currentFile();
  if (now?.cleanup === undefined) return null;
  if (reachable() && fromOk)
    return "両方の保存先に繋がっているため、片付けを続けます";
  removeList();
  dropCleanup(now);
  if (fromOk && cleanup.fromId !== null)
    rmSync(join(cleanup.from, markerName(cleanup.fromId)), { force: true });
  console.log(`[storage] 前の保存先 (${cleanup.from}) の片付けを中断しました`);
  emit("storage");
  return null;
}

// ---- 行の書き換え ----

/** Windows の書き方のパス (`E:\…`・UNC) か */
const windowsPath = (path: string) =>
  /^[A-Za-z]:[\\/]/.test(path) || /^[\\/]{2}[^\\/]/.test(path);

/**
 * `value` が `base` の下を指す絶対パスなら、`base` からの相対パス (`/` 区切り) を返す。ほかは null。
 * Windows の書き方では、大文字と小文字と区切りの違いを無視して比べる
 */
export function relativeTo(base: string, value: string): string | null {
  if (windowsPath(base) || windowsPath(value)) {
    if (!win32.isAbsolute(value)) return null;
    const b = win32.resolve(base).replace(/\\+$/, "");
    const v = win32.resolve(value);
    if (!v.toLowerCase().startsWith(`${b.toLowerCase()}\\`)) return null;
    const rel = v.slice(b.length + 1);
    return rel === "" ? null : rel.split("\\").join("/");
  }
  if (!posix.isAbsolute(value)) return null;
  const rel = posix.relative(posix.resolve(base), posix.resolve(value));
  if (rel === "" || rel === ".." || rel.startsWith("../")) return null;
  return rel;
}

/** 素の値のまま読む (`schema.ts` の `mediaPath` を通さない) */
const raw = (column: unknown) => sql<string | null>`${column}`;

/**
 * **`base` の下を指す絶対パスの行を、`base` からの相対パスに書き直す** (Windows で書かれた古い行。`drizzle/0002`)。
 * 対象は `recordings` の `library_path`・`hevc_path`・`alt_path` と `caption_index.library_path`。
 * 最後の 1 周では `cleanup.from` を、移さずに切り替えたあとは `detach` を基準にする
 *
 * @returns 書き直した列の数
 */
export function relativizeRows(base: string): number {
  let changed = 0;
  const rows = orm()
    .select({
      id: recordings.id,
      library_path: raw(recordings.library_path),
      hevc_path: raw(recordings.hevc_path),
      alt_path: raw(recordings.alt_path),
    })
    .from(recordings)
    .all();
  for (const row of rows) {
    for (const column of ["library_path", "hevc_path", "alt_path"] as const) {
      const value = row[column];
      if (value === null) continue;
      const rel = relativeTo(base, value);
      if (rel === null) continue;
      orm()
        .update(recordings)
        .set({ [column]: sql`${rel}` })
        .where(eq(recordings.id, row.id))
        .run();
      changed++;
    }
  }
  const indexed = orm()
    .select({
      recording_id: captionIndex.recording_id,
      library_path: raw(captionIndex.library_path),
    })
    .from(captionIndex)
    .all();
  for (const row of indexed) {
    if (row.library_path === null) continue;
    const rel = relativeTo(base, row.library_path);
    if (rel === null) continue;
    orm()
      .update(captionIndex)
      .set({ library_path: sql`${rel}` })
      .where(eq(captionIndex.recording_id, row.recording_id))
      .run();
    changed++;
  }
  return changed;
}

/** 行の書き換え 1 つ。控えの列を直す (主を繰り上げるなら `library` も) か、`files.retireMissing` に渡す */
type Rewrite =
  | {
      kind: "sidecars";
      id: number;
      library?: string;
      hevc: string | null;
      alt: string | null;
    }
  | { kind: "retire"; id: number };

/**
 * ファイルがあるか。無い (ENOENT・ENOTDIR) ときだけ false。**ほかの理由 (権限・読み取りの失敗) で読めなければ例外にする。**
 * 読めないファイルを「無い」と読んで、行を削除済みにしないため
 */
function existsOrThrow(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (thrown) {
    const code = (thrown as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw new Error(`${path} を読めません (${(thrown as Error).message})`);
  }
}

/**
 * **移さずに切り替えたあと (`detach` がある間) の行の書き換え。** 起動の最初と、繋がった 5 分ごとの確認で照合より先に呼ぶ。
 * 新しい保存先に自分の目印ファイルがあるときだけ書き換える (`detach` がある間は `reachable()` が偽なので、目印ファイルを直に見る)。
 *
 * まず `detach` の下を指す絶対パスの行を相対パスに直す。そのうえで、保存先からの相対パスを持つ行のうち、ファイルが新しい保存先に無いものを直す。
 * 主が無くても H.265・H.264 が見つかれば繰り上げ、見つからない控えの列は空にする。どれも無い録画は `files.retireMissing` に渡す
 * (元の TS を残した録画は列を空にして残し、ほかは削除済み)。**ファイルは消さない**
 *
 * 全部の行の判定を作ってから書く。ファイルを読めない (権限など) ときは何も書かずに `detach` を残し、5 分後の確認でやり直す。
 * 書く直前に目印ファイルをもう一度確かめる
 *
 * @returns 書き換えたか
 */
export function rewriteDetached(): boolean {
  const file = currentFile();
  const library = chosenLibrary();
  if (file === null || library === null || file.detach === undefined)
    return false;
  if (!hasMarker(config.encodedDir, library.id)) {
    console.warn(
      `[storage] 新しい保存先 (${config.encodedDir}) に繋がらないため、行の書き換えを見送ります`,
    );
    return false;
  }
  const relativized = relativizeRows(file.detach);
  const rows = orm()
    .select({
      id: recordings.id,
      library_path: raw(recordings.library_path),
      hevc_path: raw(recordings.hevc_path),
      alt_path: raw(recordings.alt_path),
    })
    .from(recordings)
    .where(isNull(recordings.deleted_at))
    .all();
  const relative = (value: string | null): value is string =>
    value !== null && !posix.isAbsolute(value) && !win32.isAbsolute(value);
  // 先に全部の行の判定を作る。1 つでも読めなければ何も書かない
  const plans: Rewrite[] = [];
  try {
    const here = (value: string | null) =>
      relative(value) && existsOrThrow(join(config.encodedDir, value));
    const missing = (value: string | null) =>
      relative(value) && !existsOrThrow(join(config.encodedDir, value));
    for (const row of rows) {
      const hevc = missing(row.hevc_path) ? null : row.hevc_path;
      const alt = missing(row.alt_path) ? null : row.alt_path;
      if (!missing(row.library_path)) {
        if (hevc !== row.hevc_path || alt !== row.alt_path)
          plans.push({ kind: "sidecars", id: row.id, hevc, alt });
        continue;
      }
      // 繰り上げるのは新しい保存先で見つかったものだけ。H.265 → H.264 の順
      const next = here(hevc) ? hevc : here(alt) ? alt : null;
      if (next !== null)
        plans.push({
          kind: "sidecars",
          id: row.id,
          library: next,
          hevc: next === hevc ? null : hevc,
          alt: next === alt ? null : alt,
        });
      else plans.push({ kind: "retire", id: row.id });
    }
  } catch (thrown) {
    console.warn(
      `[storage] 新しい保存先を読めないため、行の書き換えを見送ります。5 分後にもう一度確かめます: ${(thrown as Error).message}`,
    );
    return false;
  }
  // 判定を作っている間に外れていれば書かない
  if (!hasMarker(config.encodedDir, library.id)) {
    console.warn(
      `[storage] 新しい保存先 (${config.encodedDir}) に繋がらないため、行の書き換えを見送ります`,
    );
    return false;
  }
  let retired = 0;
  let emptied = 0;
  for (const plan of plans) {
    if (plan.kind === "sidecars") {
      orm()
        .update(recordings)
        .set({
          ...(plan.library === undefined
            ? {}
            : { library_path: sql`${plan.library}` }),
          hevc_path: sql`${plan.hevc}`,
          alt_path: sql`${plan.alt}`,
          updated_at: now(),
        })
        .where(eq(recordings.id, plan.id))
        .run();
      continue;
    }
    const recording = orm()
      .select()
      .from(recordings)
      .where(eq(recordings.id, plan.id))
      .get() as Recording | undefined;
    if (recording === undefined) continue;
    if (retireMissing(recording)) retired++;
    else emptied++;
  }
  const { detach: _, ...rest } = file;
  if (
    toFirst(config.encodedDir) &&
    rest.move === undefined &&
    rest.cleanup === undefined
  ) {
    saveFile(null);
    rmSync(join(config.encodedDir, markerName(library.id)), { force: true });
  } else saveFile(rest);
  console.log(
    `[storage] 保存先を切り替えたあとの行を書き換えました (相対パスに直した列 ${relativized}・削除済み ${retired} 本・元の TS で残した ${emptied} 本)`,
  );
  emit("recordings");
  emit("storage");
  return true;
}

// ---- 起動の最初 ----

/**
 * **最後の 1 周** (`cleanup.stage` が `sync`)。前の保存先と新しい保存先を突き合わせ直し、変わったものをコピーし、
 * 移動の一覧にあって元から消えたものだけを新しい保存先と一覧から消す。`cleanup.from` の下を指す絶対パスの行を相対パスに直す。
 * 終えたら、`cleanup.stage` を `delete` にし、同じ書き込みで `move` を消す。
 *
 * この間は `reachable()` を偽に固定し、ページと `/api/*` に 503 を返す (`storage.setSwitching`)。
 * 前の保存先に繋がらないか途中で失敗したら、切り替えを確定しない。`path` と `id` を前の保存先に戻し、`move` を `stopped` にして、
 * もう 1 度再起動する
 *
 * @returns 切り替えを確定したら true。戻して再起動するなら false
 */
export async function finalPass(): Promise<boolean> {
  const file = currentFile();
  const library = chosenLibrary();
  const cleanup = file?.cleanup;
  if (file === null || library === null || cleanup?.stage !== "sync")
    return true;
  setSwitching(true);
  console.log(
    `[storage] 前の保存先 (${cleanup.from}) と突き合わせ直しています`,
  );
  /*
   * 思わぬ例外 (ほとんどは library.json を書けない) でも、503 を返したまま残らないようにする。
   * 1 度目は失敗したことを library.json の外 (`switchFailedFile`) に移す先の id で書いて再起動する。
   * 同じ移す先で 2 度目か、記録を書けなければ、再起動を繰り返さないよう「確定しない」と同じく前の保存先に戻す。
   * 戻す間も 503 は外さない。再起動を待つ間 (録画が終わるまで) に、新しい保存先へ録画を置かないため。
   * 503 を外すのは、戻せなかったとき (再起動もしない) だけ
   */
  let confirmed: boolean;
  try {
    confirmed = await confirmOrRevert(file, library.id, cleanup);
  } catch (thrown) {
    const reason = `切り替えられませんでした (${(thrown as Error).message})`;
    const again = failedBefore(library.id);
    if (!again && recordFailure(library.id)) {
      console.error(
        `[storage] 保存先の切り替えの途中で失敗しました。再起動します: ${reason}`,
      );
      restarting = true;
      restart();
      return false;
    }
    console.error(
      again
        ? `[storage] 保存先の切り替えに 2 度続けて失敗したため、前の保存先に戻します: ${reason}`
        : `[storage] 失敗したことを記録できないため、前の保存先に戻します: ${reason}`,
    );
    try {
      revert(file, library.id, cleanup, reason);
    } catch (error) {
      setSwitching(false);
      console.error(`[storage] 前の保存先に戻せませんでした: ${error}`);
      return false;
    }
    clearFailure();
    return false;
  }
  clearFailure();
  return confirmed;
}

/** 最後の 1 周が思わぬ例外で失敗したときに、移す先の id を書くファイル (DB の隣) */
export function switchFailedFile(): string {
  return join(dirname(config.dbPath), "library-switch-failed");
}

/** 同じ移す先 (`id`) で、最後の 1 周が前にも思わぬ例外で失敗したか */
function failedBefore(id: string): boolean {
  try {
    return readFileSync(switchFailedFile(), "utf8") === id;
  } catch {
    return false;
  }
}

/** 失敗したことを書く。書けなければ false */
function recordFailure(id: string): boolean {
  try {
    writeFileSync(switchFailedFile(), id);
    return true;
  } catch (error) {
    console.error(`[storage] 失敗したことを記録できませんでした: ${error}`);
    return false;
  }
}

/** 失敗の記録を消す。消せなくても切り替えは進める (記録は移す先の id で比べるので、別の切り替えでは 2 度目と読まない) */
function clearFailure(): void {
  try {
    rmSync(switchFailedFile(), { force: true });
  } catch (error) {
    console.warn(`[storage] 失敗の記録を消せませんでした: ${error}`);
  }
}

/** 切り替えを確定しない。`path` と `id` を前の保存先に戻し、`move` を `stopped` にして再起動する */
function revert(
  file: LibraryFile,
  libraryId: string,
  cleanup: LibraryCleanup,
  reason: string,
): void {
  const move: LibraryMove = {
    ...(file.move ?? { to: config.encodedDir, id: libraryId }),
    state: "stopped",
    reason,
  };
  saveFile(
    cleanup.fromId === null
      ? { move }
      : { path: cleanup.from, id: cleanup.fromId, move },
  );
  restarting = true;
  restart();
}

/** `finalPass` の中身。突き合わせ直して確定するか、前の保存先に戻して再起動する */
async function confirmOrRevert(
  file: LibraryFile,
  libraryId: string,
  cleanup: LibraryCleanup,
): Promise<boolean> {
  const library = { id: libraryId };
  try {
    // UNC の前の保存先は、ここで確かめた結果を周の初めの確認 (`fromCheck`) に使う
    await probePrevious(cleanup.from, cleanup.fromId);
    await syncPass({
      from: cleanup.from,
      to: config.encodedDir,
      id: library.id,
      fromCheck: () =>
        previousReachable(cleanup.from, cleanup.fromId)
          ? null
          : PREVIOUS_UNREACHABLE,
      fromId: cleanup.fromId,
      fromLost: () => new MoveStop(PREVIOUS_UNREACHABLE),
      toReason: TO_UNREACHABLE,
      loose: toFirst(config.encodedDir),
    });
    relativizeRows(cleanup.from);
  } catch (thrown) {
    const reason =
      thrown instanceof MoveStop
        ? thrown.message
        : `切り替えられませんでした (${(thrown as Error).message})`;
    console.warn(
      `[storage] 保存先の切り替えを確定しません: ${reason}。前の保存先に戻して再起動します`,
    );
    revert(file, library.id, cleanup, reason);
    return false;
  }
  const { move: _, ...rest } = file;
  saveFile({ ...rest, cleanup: { ...cleanup, stage: "delete" } });
  setSwitching(false);
  console.log(`[storage] 保存先を ${config.encodedDir} に切り替えました`);
  return true;
}

/**
 * 起動の最初 (照合・エンコード・置く処理・切り抜きより前) に、移す処理の続きをする。
 *
 * - 最後の 1 周 (`finalPass`)。確定しなければ false を返し、呼ぶ側はほかを始めない (再起動する)
 * - `move` も `cleanup` も無いのに移動の一覧が残っていれば (移さずに切り替える途中で落ちた)、今の保存先に自分の目印ファイルがあるのを
 *   直に確かめてから書きかけ (`.denpa-move`) を消し、一覧を消す。目印ファイルが無ければ一覧だけを捨てる
 * - 移さずに切り替えたあとの行の書き換え (`rewriteDetached`)
 * - 移している途中なら、書きかけを消して続きから進める
 */
export async function bootStorage(): Promise<boolean> {
  if (!(await finalPass())) return false;
  const file = currentFile();
  const library = chosenLibrary();
  if (
    file?.move === undefined &&
    file?.cleanup === undefined &&
    existsSync(listFile())
  ) {
    if (library !== null && hasMarker(config.encodedDir, library.id))
      for (const { rel } of readList().entries.values())
        rmSync(`${join(config.encodedDir, rel)}${PARTIAL}`, { force: true });
    removeList();
  }
  if (file?.detach !== undefined) rewriteDetached();
  const move = currentFile()?.move;
  if (move !== undefined && currentFile()?.cleanup === undefined) {
    clearPartials(move);
    if (move.state === "copying") void startPass().then(maybeSwitch);
  }
  // UNC の前の保存先は確かめるまで繋がらないとみなすので、ここでは何もしない。照合の回 (`storageTick`。起動の直後と 5 分ごと) が確かめて消す
  cleanupPass();
  return true;
}

/**
 * 定期の確認 (1 分ごと)。移している途中なら 5 分ごとに追いつく周を回し、待っているものが無ければ切り替える。
 * 切り替えを待っている (`pending`) なら、待っているものが無くなったところで切り替える
 */
export async function moveTick(): Promise<void> {
  if (pending !== null) {
    await tryPending();
    return;
  }
  // 最後の 1 周の間と片付けの途中は、移す周を回さない
  if (isSwitching() || currentFile()?.cleanup !== undefined) return;
  const move = currentFile()?.move;
  if (move?.state !== "copying" || running !== null) return;
  if (!readList().firstDone || Date.now() - lastPass >= CATCH_UP_EVERY)
    await startPass();
  await maybeSwitch();
}

/**
 * 5 分ごとの確認。移さずに切り替えたあとの行の書き換え (照合より先) と、前のものを消す処理
 */
export async function storageTick(): Promise<void> {
  if (currentFile()?.detach !== undefined) rewriteDetached();
  await probeCleanup();
  cleanupPass();
}

// ---- 画面 ----

/** 設定の「録画」の「保存先」に出すもの (`load` の `storage`) */
export interface StorageView {
  path: string;
  /** 今の保存先の空き。繋がらない間は null */
  free: number | null;
  choosable: boolean;
  /** Windows か (ネットワークの共有を入れる欄を出す) */
  windows: boolean;
  /** 2 回続けて読めなかったら `missing`・`foreign` (`storage-watch.storageState`) */
  state: StorageState;
  rawKept: boolean;
  /** 元の TS の置き場 (「元の TS も残す」がオンのときに出す) */
  rawDir: string;
  move: {
    to: string;
    done: number;
    total: number;
    /** 残りの見込み (ms)。直近の速さから出す。測れていなければ null */
    etaMs: number | null;
    state: "copying" | "stopped";
    reason: string | null;
    waitingFor: string | null;
  } | null;
  cleanup: {
    from: string;
    fromReachable: boolean;
    currentReachable: boolean;
  } | null;
  pending: {
    to: string;
    kind: "detach" | "relink";
    waitingFor: string | null;
  } | null;
  notice: string | null;
}

export function storageView(choosable: boolean): StorageView {
  const file = currentFile();
  const move = file?.move;
  const cleanup = file?.cleanup;
  const state = storageState();
  const wait = move !== undefined || pending !== null ? waitingFor() : null;
  return {
    path: config.encodedDir,
    // UNC の保存先は、5 分ごとの確認で読めた間だけ測る (`storage.reachable` は確認の結果だけを返す)。
    // 読めた間は同期で測るので、確認のあとに NAS が落ちると、この 1 回は SMB の応答を待つ
    free:
      state === "ok" && reachable()
        ? freeAndTotal(config.encodedDir).free
        : null,
    choosable,
    windows: process.platform === "win32",
    state,
    rawKept: settings().keepOriginal,
    rawDir: config.rawDir,
    move:
      move === undefined
        ? null
        : {
            to: move.to,
            done: progress.done,
            total: progress.total,
            etaMs: move.state === "copying" ? etaMs() : null,
            state: move.state,
            reason: move.reason,
            waitingFor:
              move.state === "copying" && readList().firstDone ? wait : null,
          },
    cleanup:
      cleanup === undefined
        ? null
        : {
            from: cleanup.from,
            fromReachable: previousReachable(cleanup.from, cleanup.fromId),
            currentReachable: reachable(),
          },
    pending:
      pending === null
        ? null
        : { to: pending.to, kind: pending.kind, waitingFor: wait },
    notice,
  };
}

/** `storageMove` が `pending` のほかに断る理由より先に返す文。`pending` が無ければ null */
export function pendingRefusal(): string | null {
  return pending === null ? null : pendingMessage(pending.to);
}

/** テストから状態を戻す */
export function resetForTest(): void {
  pending = null;
  previousProbed = null;
  notice = null;
  restarting = false;
  lastPass = 0;
  abort.stopped = false;
  progress.done = 0;
  progress.total = 0;
  copied = [];
  copiedTotal = 0;
  lastProgress = 0;
}

/** テストから、今の周が終わるのを待つ */
export async function settled(): Promise<void> {
  await running;
}

/** 再起動の仕方。別の機械へ移す取り込みと同じ止め方 (`transfer.restartSoon`)。テストは置き換える */
let restart: () => void = restartSoon;

/** テストから再起動の仕方を置き換える */
export function useRestart(fn: () => void): void {
  restart = fn;
}

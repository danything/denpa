import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { config } from "./config";

/**
 * 録画の保存先 (`ENCODED_DIR`) を設定から選んだときの記録と、保存先に繋がっているかの判定 ([docs/library.md](../../../docs/library.md))。
 *
 * 選んだ場所は DB の隣の `library.json` に持つ。DB の `settings` に持たないのは、別の機械へ移す取り込みが DB を丸ごと入れ替えるため
 * (`transfer.swapAtBoot`)。保存先はその機械のディスクの場所なので、古い機械の値を新しい機械に持ち込まない。
 * 読むのは Windows・Mac・Android だけ (`auth.warnIfProxyHidden` と同じ見分け方)。Docker・Helm と Linux の上で直に動かす denpa は
 * マウントで場所を決めるので、データのボリュームに `library.json` が紛れ込んでも読まない
 */

/** `library.json` の中身のうち、繋がっているかの判定に使うもの */
export interface Library {
  /** 保存先の絶対パス */
  path: string;
  /** 目印ファイルの名前に入れる乱数 (`markerName`) */
  id: string;
  /**
   * 移さずに切り替えたときの前の保存先。起動の最初に、ファイルの無い行を書き換えたら消す (書き換えは保存先を移す処理とともに入る予定)。
   * ある間は `reachable()` が偽を返し、照合も置く処理も止める
   */
  detach?: string;
}

/** `library.json` を読む OS か */
export function selectable(platform: string = process.platform): boolean {
  return (
    platform === "win32" || platform === "darwin" || platform === "android"
  );
}

export function libraryFile(): string {
  return join(dirname(config.dbPath), "library.json");
}

/**
 * `library.json` を読む。無い、`path` が無い (最初の場所から初めて移している途中)、読めない、のどれかなら null。
 *
 * **壊れた `library.json` は例外にする** (起動をやめる)。選んだ保存先を忘れて最初の場所に置き始めると、
 * 照合が保存先にある録画を全部消えたものと読むため
 */
export function readLibrary(
  platform: string = process.platform,
): Library | null {
  if (!selectable(platform)) return null;
  let text: string;
  try {
    text = readFileSync(libraryFile(), "utf8");
  } catch (thrown) {
    if ((thrown as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw thrown;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error(`${libraryFile()} を読めません`);
  const { path, id, detach } = parsed as Record<string, unknown>;
  if (detach !== undefined && typeof detach !== "string")
    throw new Error(`${libraryFile()} の detach を読めません`);
  if (path === undefined) return null;
  if (
    typeof path !== "string" ||
    typeof id !== "string" ||
    !/^[0-9a-f]{32}$/.test(id)
  )
    throw new Error(`${libraryFile()} の path・id を読めません`);
  return { path, id, ...(typeof detach === "string" ? { detach } : {}) };
}

/** 起動のときに 1 度だけ読んだ `library.json` (`load`)。動いている間に書き換えても、効くのは次の起動から */
let chosen: Library | null | undefined;

/** `library.json` を読み直して覚える。起動のとき (`runtime.ts`) とテストから呼ぶ */
export function load(platform: string = process.platform): Library | null {
  chosen = readLibrary(platform);
  return chosen;
}

/** 起動のときに読んだ `library.json`。まだ読んでいなければ読む */
export function chosenLibrary(): Library | null {
  return chosen === undefined ? load() : chosen;
}

/** 保存先に置く目印ファイルの名前。`id` を入れるのは、手で写した古い目印ファイルが新しいものを上書きしないため */
export function markerName(id: string): string {
  return `.denpa-library-${id}`;
}

/** `dir` に `id` の目印ファイルがあるか。読めなければ無いとみなす */
export function hasMarker(dir: string, id: string): boolean {
  return existsSync(join(dir, markerName(id)));
}

/**
 * **保存先に繋がっているか。** `library.json` があるときは、保存先 (`config.encodedDir`) に自分の目印ファイルがあるかで決める。
 * 開けないときも、別のディスクが同じ場所に付いていて目印ファイルが無いときも偽。移さずに切り替えたあと、行を書き換え終えるまで
 * (`detach` がある間) も偽を返す。
 *
 * `library.json` が無い (選んだことが無い) denpa は真を返し、今までどおりに動く。保存先が開けるかは、使う側が今までどおり見る
 */
export function reachable(): boolean {
  const library = chosenLibrary();
  if (library === null) return true;
  if (library.detach !== undefined) return false;
  return hasMarker(config.encodedDir, library.id);
}

/** 断るときの文。「保存先 (<場所>) に繋がらないため、」に続けて、できないことを書く */
export function unreachableReason(what: string): string {
  return `保存先 (${config.encodedDir}) に繋がらないため、${what}`;
}

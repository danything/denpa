import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";

import { config } from "./config";
import { presence, within } from "./fsx";
import {
  isLibraryId,
  type LibraryFile,
  readLibraryFile,
  removeLibraryFile,
  selectable,
  writeLibraryFile,
} from "./library-file";

/**
 * 録画の保存先 (`ENCODED_DIR`) を設定から選んだときの記録と、保存先に繋がっているかの判定 ([docs/library.md](../../../docs/library.md))。
 *
 * 選んだ場所は DB の隣の `library.json` に持つ。DB の `settings` に持たないのは、別の機械へ移す取り込みが DB を丸ごと入れ替えるため
 * (`transfer.swapAtBoot`)。保存先はその機械のディスクの場所なので、古い機械の値を新しい機械に持ち込まない。
 * 読むのは Windows・Mac・Android だけ (`auth.warnIfProxyHidden` と同じ見分け方)。Docker・Helm と Linux の上で直に動かす denpa は
 * マウントで場所を決めるので、データのボリュームに `library.json` が紛れ込んでも読まない。
 * `config.encodedDir` も起動のときに同じファイルから決める (`config.ts`)
 */

/** 起動のときに決めた保存先。繋がっているかの判定に使う */
export interface Library {
  /** 保存先の絶対パス */
  path: string;
  /** 目印ファイルの名前に入れる乱数 (`markerName`) */
  id: string;
  /**
   * 移さずに切り替えたときの前の保存先。ファイルの無い行を書き換え終えたら消す。
   * ある間は `reachable()` が偽を返し、照合も置く処理も止める
   */
  detach?: string;
}

export function libraryFile(): string {
  return join(dirname(config.dbPath), "library.json");
}

/**
 * `library.json` を読む。この OS で読まないか、無ければ null。**壊れていれば例外にする** (起動をやめる)。
 * 選んだ保存先を忘れて最初の場所に置き始めると、照合が保存先にある録画を全部消えたものと読むため
 */
export function readFile(
  platform: string = process.platform,
): LibraryFile | null {
  return selectable(platform) ? readLibraryFile(libraryFile()) : null;
}

/** `library.json` から、起動のときに決める保存先を取り出す。`path` が無い (最初の場所から初めて移している途中) なら null */
export function readLibrary(
  platform: string = process.platform,
): Library | null {
  const file = readFile(platform);
  if (file?.path === undefined || file.id === undefined) return null;
  return {
    path: file.path,
    id: file.id,
    ...(file.detach === undefined ? {} : { detach: file.detach }),
  };
}

/** 起動のときに読んだ保存先 (`load`)。`library.json` を動いている間に書き換えても、効くのは次の起動から (`detach` と、消したときを除く) */
let chosen: Library | null | undefined;
/** `library.json` の今の中身 (`saveFile` が書くたびに替わる) */
let file: LibraryFile | null = null;
/** 読んだ OS。テストが `win32` として読ませる */
let platformRead: string = process.platform;

/** `library.json` を読み直して覚える。起動のとき (`runtime.ts`) とテストから呼ぶ */
export function load(platform: string = process.platform): Library | null {
  platformRead = platform;
  file = readFile(platform);
  chosen = readLibrary(platform);
  return chosen;
}

/** 起動のときに読んだ保存先。まだ読んでいなければ読む */
export function chosenLibrary(): Library | null {
  return chosen === undefined ? load() : chosen;
}

/** `library.json` の今の中身。無ければ null */
export function currentFile(): LibraryFile | null {
  if (chosen === undefined) load();
  return file;
}

/** この denpa で保存先を選べるか (Windows・Mac・Android) */
export function choosable(): boolean {
  if (chosen === undefined) load();
  return selectable(platformRead);
}

/**
 * `library.json` を書く (null なら消す)。**起動のときに決めた保存先は変えない** (`config.encodedDir` は次の起動から)。
 * 例外は 2 つで、その場で効かせる。`detach` を消したとき (行を書き換え終えたので照合を戻す) と、
 * 最初の場所に戻して `library.json` を消したとき (その起動の間も `library.json` が無いときの動きにする)
 */
export function saveFile(next: LibraryFile | null): void {
  if (next === null) removeLibraryFile(libraryFile());
  else writeLibraryFile(libraryFile(), next);
  file = next;
  if (chosen === undefined || chosen === null) return;
  if (next === null) chosen = null;
  else if (next.detach === undefined && chosen.detach !== undefined) {
    const { detach: _, ...rest } = chosen;
    chosen = rest;
  }
}

/** 目印ファイルの名前の先頭。後ろに `id` が付く */
export const MARKER_PREFIX = ".denpa-library-";

/** 保存先に置く目印ファイルの名前。`id` を入れるのは、手で写した古い目印ファイルが新しいものを上書きしないため */
export function markerName(id: string): string {
  return `${MARKER_PREFIX}${id}`;
}

/** 新しい `id` (16 バイトの乱数を 16 進で) */
export function newId(): string {
  return randomBytes(16).toString("hex");
}

/** `dir` に `id` の目印ファイルがあるか。読めなければ無いとみなす */
export function hasMarker(dir: string, id: string): boolean {
  return existsSync(join(dir, markerName(id)));
}

/** `dir` にある目印ファイルの `id`。読めなければ空 */
export function markerIds(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => name.startsWith(MARKER_PREFIX))
      .map((name) => name.slice(MARKER_PREFIX.length))
      .filter(isLibraryId);
  } catch {
    return [];
  }
}

/**
 * 目印ファイルを書く。中身に「消さないでください」と書き、Windows では隠し属性にする。
 * **フォルダは作らない** (呼ぶ側が、作ってよい最後の 1 段だけを作ってから呼ぶ)
 */
export function writeMarker(dir: string, id: string): void {
  const path = join(dir, markerName(id));
  // 既にあれば書かない。Windows で隠し属性の付いたファイルを上書きすると EPERM になるため
  if (existsSync(path)) return;
  writeFileSync(path, "denpa の保存先の印です。消さないでください\n");
  if (process.platform === "win32")
    spawnSync("attrib", ["+h", path], { windowsHide: true });
}

/** 2 つの場所が同じボリュームか (`st_dev`)。読めなければ違うとみなす */
export function sameVolume(a: string, b: string): boolean {
  try {
    return statSync(a).dev === statSync(b).dev;
  } catch {
    return false;
  }
}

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

/**
 * 起動の最初に、移した保存先と前の保存先を突き合わせ直している間 (`storage-move.finalPass`)。
 * この間は `reachable()` を偽に固定し、ページと `/api/*` に 503 を返す (`hooks.server.ts`)
 */
let switching = false;

/** 最後の 1 周の間か */
export function isSwitching(): boolean {
  return switching;
}

/** 最後の 1 周を始める・終える (`storage-move.finalPass` だけが呼ぶ) */
export function setSwitching(value: boolean): void {
  switching = value;
}

/** 最後の 1 周の間に返す文 */
const SWITCHING_MESSAGE = "保存先を切り替えています";

/**
 * 最後の 1 周の間なら、ページと `/api/*` に返す 503 (`hooks.server.ts` の `handle`)。ほかは null。
 * 静的ファイル (`/_app/`) と `/api/health` は通す
 */
export function switchingResponse(pathname: string): Response | null {
  if (!switching) return null;
  if (pathname.startsWith("/_app/") || pathname === "/api/health") return null;
  return new Response(SWITCHING_MESSAGE, {
    status: 503,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "retry-after": "10",
    },
  });
}

/**
 * **保存先に繋がっているか。** `library.json` があるときは、保存先 (`config.encodedDir`) に自分の目印ファイルがあるかで決める。
 * 開けないときも、別のディスクが同じ場所に付いていて目印ファイルが無いときも偽。移さずに切り替えたあと、行を書き換え終えるまで
 * (`detach` がある間) と、起動してすぐの最後の 1 周の間 (`isSwitching`) も偽を返す。
 *
 * `library.json` が無い (選んだことが無い) denpa は真を返し、今までどおりに動く。保存先が開けるかは、使う側が今までどおり見る。
 *
 * **ローカルのボリュームの目印ファイルを同期で読む。** ライブを観ている間にも走る定期処理と一覧は `readReachable` を使う
 */
export function reachable(): boolean {
  return reachableUnread() ?? hasMarker(config.encodedDir, chosenLibrary()!.id);
}

/** `reachable` の非同期。応答が遅い保存先 (回転を止めたディスク) を待つ間、ライブを止めない (`fsx.readFileSize`) */
export async function readReachable(): Promise<boolean> {
  const known = reachableUnread();
  if (known !== null) return known;
  const found = await presence(
    join(config.encodedDir, markerName(chosenLibrary()!.id)),
  );
  // 待っている間に、最後の 1 周が始まったり `library.json` が消えたりしたら、そちらに合わせる
  return reachableUnread() ?? found === "here";
}

/** 保存先を読まずに決まるなら、繋がっているか。目印ファイルを見ないと決まらなければ null */
function reachableUnread(): boolean | null {
  if (switching) return false;
  const library = chosenLibrary();
  if (library === null) return true;
  if (library.detach !== undefined) return false;
  if (isUnc(config.encodedDir)) return probed === true;
  return null;
}

/**
 * 5 分ごとの確認 (`storage-watch.watchStorage`) で、自分の目印ファイルを読めたか。まだ確かめていなければ null。
 * **UNC (NAS) の保存先は、`reachable()` がファイルシステムに触らず、この値だけを返す** (null と偽は繋がらない)。NAS が落ちていると
 * SMB の応答を数十秒待ち、その間 bun のイベントループが止まるため。起動したときは、エンコードなどを始める前に 1 回確かめる (`runtime.ts`)。
 * ローカルのボリュームは、その場で目印ファイルを確かめる。
 * 確認で読めた間は、次の所が UNC を同期で読む。確認のあとに NAS が落ちると、その 1 回は SMB の応答を待つ。
 * - 設定の「保存先」の空き (`storage-move.storageView` の `freeAndTotal`)
 * - 保存先を移す周 (`storage-move.syncPass`)。元の一覧と stat (`collect`・`statInPass`)、移す先の目印ファイルと空き
 *   (`checkTo` の `hasMarker`・`freeAndTotal(pass.to)`)。消えたと決める前と、元を読めずに止める前は、非同期で確かめ直す (`storage-watch.probe`)
 * - 移す処理の目印ファイル (`clearPartials`・`cancelMove`・`bootStorage`・`rewriteDetached` の `hasMarker`) と、
 *   選んだ場所を確かめる処理 (`storage-check.checkTarget` の目印ファイルと空き)
 * - 前の保存先の片付け (`storage-move.cleanupPass`) の stat と削除。前の保存先が UNC なら、非同期で確かめて読めた回だけ (`probePrevious`)
 */
let probed: boolean | null = null;

/** 5 分ごとの確認の結果を覚える (`storage-watch.ts` とテストだけが呼ぶ) */
export function rememberProbe(ok: boolean | null): void {
  probed = ok;
}

/** Windows のネットワークの共有のパス (`\\nas\share\…`) か */
export function isUnc(path: string): boolean {
  return path.startsWith("\\\\");
}

/** 断るときの文。「保存先 (<場所>) に繋がらないため、」に続けて、できないことを書く */
export function unreachableReason(what: string): string {
  return `保存先 (${config.encodedDir}) に繋がらないため、${what}`;
}

/** 保存先に繋がらないので置けない (`ensureDir`)。エンコードはこれを受けたらジョブを待ち行列に戻す */
export class StorageUnreachable extends Error {
  constructor() {
    super(`保存先 (${config.encodedDir}) に繋がりません`);
  }
}

/**
 * **保存先の下にフォルダを作るときは、すべてここを通す。** 保存先に繋がらなければ作らずに `StorageUnreachable` を送出する。
 * Mac で HDD が外れている間に `/Volumes/<名前>/denpa` を作ると起動ディスクに書いてしまい、Windows で別の USB メモリが同じドライブ文字に
 * 付くとそちらに置いてしまうため。`library.json` があるときは、保存先そのものは作らない (目印ファイルがあれば、もうある)。
 * 保存先の外のパスは受けない (取り違えを防ぐため例外にする)
 */
export function ensureDir(dir: string): void {
  if (!within(resolve(config.encodedDir), resolve(dir)))
    throw new Error(`${dir} は保存先 (${config.encodedDir}) の外です`);
  if (!reachable()) throw new StorageUnreachable();
  mkdirSync(dir, { recursive: true });
}

/** 本体が Windows の SYSTEM で動いているか (SYSTEM のユーザー名は `SYSTEM`、環境によって `<PC の名前>$`) */
function runningAsSystem(): boolean {
  if (process.platform !== "win32") return false;
  const name = userInfo().username.toUpperCase();
  return name === "SYSTEM" || name.endsWith("$");
}

/**
 * 保存先に書き込めなかったときの理由 (`storage-check.writeRefusal` と、取り込んだあとの起動で最初に呼ぶ `transfer.placeMarker`)。
 * SYSTEM で動いていてネットワークの共有に書けないときと、Mac のプライバシー保護で書けないときは、直し方を返す
 */
export function writeFailure(
  dir: string,
  unc: boolean,
  thrown: unknown,
): string {
  const code = (thrown as NodeJS.ErrnoException).code ?? "";
  if (unc && runningAsSystem())
    return "本体が SYSTEM で動いているため、ネットワークの共有に書き込めません。-User を付けて install.ps1 を実行し直し、本体をユーザーで動かしてください";
  if (process.platform === "darwin" && code === "EPERM")
    // 足すのは動いている実行ファイル (インストーラが入れる本体は `server/app/denpa`。前のバージョンは `server/bun`)
    return `macOS のプライバシー保護のため、このディスクに書き込めません。システム設定の「プライバシーとセキュリティ」の「フルディスクアクセス」に ${process.execPath} を足してください`;
  return `${dir} に書き込めません (${(thrown as Error).message})`;
}

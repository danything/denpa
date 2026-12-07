import {
  type Dirent,
  existsSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { access, lstat, readdir, stat } from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

import { and, isNotNull, isNull } from "drizzle-orm";

import { size } from "../format";
import { config } from "./config";
import { orm } from "./db";
import { within } from "./fsx";
import { recordings } from "./schema";
import {
  chosenLibrary,
  currentFile,
  hasMarker,
  MARKER_PREFIX,
  markerIds,
} from "./storage";
import { parseUnc, uncRefusal } from "./storage-unc";
import { freeAndTotal, isFat32, type Volume } from "./storage-volumes";
import { busy as transferBusy } from "./transfer";

/**
 * 「変更」で選んだ保存先を、移し始める前に確かめる (設定の「録画」の「保存先」)。
 * **確かめる間に書くのは、書き込めるかを見る仮のファイルだけ。** `library.json` と移動の一覧は書かない
 */

/** 確定したら何をするか */
export type CheckKind =
  /** 今の保存先の中身をコピーして移す */
  | "move"
  /** 今の保存先に繋がらないので、移さずに切り替える */
  | "detach"
  /** 別の場所に付き直した保存先か、目印ファイルが消えた保存先を選び直す (コピーしない) */
  | "relink";

export interface StorageCheck {
  ok: boolean;
  kind: CheckKind | null;
  /** 保存先にするフォルダ */
  to: string;
  /** 移す量 */
  bytes: number;
  free: number;
  /** 画面に出す文。断る理由か、確かめた結果 */
  message: string;
  /** 2 回押させるか (移さずに切り替える・選び直す) */
  needsConfirm: boolean;
  /** 選んだ場所にあった目印ファイル。`relink` で、目印ファイルが消えた保存先なら null */
  marker: "ours" | "moving" | null;
}

/** 空かどうかを見るときに無いものとして扱う、OS が勝手に作るファイル */
export function junk(name: string): boolean {
  return (
    name === ".DS_Store" ||
    name === "Thumbs.db" ||
    name === "desktop.ini" ||
    name.startsWith("._")
  );
}

/** 移す量に足す余り */
export const SPARE = 10 * 1024 ** 3;

/**
 * リンクとジャンクションをたどった形。無いパスは、ある一番近い祖先をたどってから残りをつなぐ。
 * 無いフォルダの下を選んだときも、リンクの先が今の保存先の中なら重なりに数えるため
 */
function real(path: string): string {
  const rest: string[] = [];
  let at = resolve(path);
  for (;;) {
    try {
      return join(realpathSync.native(at), ...rest);
    } catch {
      const parent = dirname(at);
      if (parent === at) return resolve(path);
      rest.unshift(basename(at));
      at = parent;
    }
  }
}

/** 同じ場所か (`real` で比べる)。Windows では大文字と小文字を区別しない */
export function samePath(a: string, b: string): boolean {
  return within(real(a), real(b)) && within(real(b), real(a));
}

/** 2 つの場所が重なるか (どちらかがどちらかを含む。`real` で比べる) */
export function overlaps(a: string, b: string): boolean {
  const x = real(a);
  const y = real(b);
  return within(x, y) || within(y, x);
}

/**
 * `dir` の祖先に、この denpa の目印ファイル (今の保存先か移す先) があるか。
 * UNC の名前の付け方 (名前とアドレス) が違っても、今の保存先の中を見分けるため
 */
function insideOurs(dir: string, ids: readonly string[]): boolean {
  let at = dirname(resolve(dir));
  for (;;) {
    if (ids.some((id) => hasMarker(at, id))) return true;
    const parent = dirname(at);
    if (parent === at) return false;
    at = parent;
  }
}

/** 保存先にあるはずの録画 (エンコードしたもの・置いた TS) の、保存先からの相対パス */
export function expectedFiles(): string[] {
  const root = resolve(config.encodedDir);
  return orm()
    .select({ library_path: recordings.library_path })
    .from(recordings)
    .where(
      and(isNotNull(recordings.library_path), isNull(recordings.deleted_at)),
    )
    .all()
    .flatMap(({ library_path }) =>
      library_path !== null && within(root, resolve(library_path))
        ? [relative(root, resolve(library_path))]
        : [],
    );
}

/** `dir` に、保存先にあるはずの録画が何本あるか。NAS で待たされてもイベントループを止めないよう、非同期で見る */
export async function countFound(
  dir: string,
): Promise<{ found: number; total: number }> {
  const expected = expectedFiles();
  let found = 0;
  for (const rel of expected) {
    try {
      await access(join(dir, rel));
      found++;
    } catch {
      // 無いものは数えない
    }
  }
  return { found, total: expected.length };
}

/** `dir` の中身 (OS が作るファイルを除く)。無ければ null、読めなければ例外 */
function entries(dir: string): string[] | null {
  try {
    return readdirSync(dir).filter((name) => !junk(name));
  } catch (thrown) {
    if ((thrown as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw thrown;
  }
}

/** 選んだ場所の目印ファイルから、この denpa にとって何か */
export type Marked = "ours" | "moving" | "other" | "unmarked" | null;

/** 選んだ場所が、この denpa の何にあたるか (`GET …/storage/volumes` の `library`) */
export function marked(dir: string): Marked {
  const ids = markerIds(dir);
  const library = chosenLibrary();
  const move = currentFile()?.move;
  if (library !== null && ids.includes(library.id)) return "ours";
  if (move !== undefined && ids.includes(move.id)) return "moving";
  if (ids.length > 0) return "other";
  const names = entries(dir);
  return names !== null && names.length > 0 ? "unmarked" : null;
}

/**
 * 保存先の下を 1 回たどり、ファイルの大きさの合計と、シンボリックリンク・ジャンクションの数を出す。
 * リンクはたどらない (リンクの先の録画は移せない)。読めないフォルダは数えない。非同期でたどる
 */
export async function survey(
  dir: string,
): Promise<{ bytes: number; links: number }> {
  let bytes = 0;
  let links = 0;
  let list: Dirent[];
  try {
    list = await readdir(dir, { withFileTypes: true });
  } catch {
    return { bytes, links };
  }
  for (const entry of list) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) links++;
    else if (entry.isDirectory()) {
      // Windows のジャンクションは isSymbolicLink に出ないことがあるので lstat でも見る
      let link = false;
      try {
        link = (await lstat(path)).isSymbolicLink();
      } catch {
        // 読めないものは数えない
      }
      if (link) links++;
      else {
        const below = await survey(path);
        bytes += below.bytes;
        links += below.links;
      }
    } else if (entry.isFile()) {
      try {
        bytes += (await stat(path)).size;
      } catch {
        // 消えたものは数えない
      }
    }
  }
  return { bytes, links };
}

/** 本体が Windows の SYSTEM で動いているか (SYSTEM のユーザー名は `SYSTEM`、環境によって `<PC の名前>$`) */
function runningAsSystem(): boolean {
  if (process.platform !== "win32") return false;
  const name = userInfo().username.toUpperCase();
  return name === "SYSTEM" || name.endsWith("$");
}

/**
 * 書き込めるかを、仮のファイルを書いて消して確かめる。`denpa` フォルダが無ければその親に書く。書ければ null、書けなければ理由
 */
export function writeRefusal(dir: string, unc: boolean): string | null {
  const at = existsSync(dir) ? dir : dirname(dir);
  const probe = join(at, `.denpa-write-check-${process.pid}`);
  try {
    writeFileSync(probe, "");
    rmSync(probe, { force: true });
    return null;
  } catch (thrown) {
    const code = (thrown as NodeJS.ErrnoException).code ?? "";
    if (unc && runningAsSystem())
      return "本体が SYSTEM で動いているため、ネットワークの共有に書き込めません。-User を付けて install.ps1 を実行し直し、本体をユーザーで動かしてください";
    if (process.platform === "darwin" && code === "EPERM")
      return "macOS のプライバシー保護のため、このディスクに書き込めません。システム設定の「プライバシーとセキュリティ」の「フルディスクアクセス」に /Library/Application Support/denpa/server/bun を足してください";
    return `${dir} に書き込めません (${(thrown as Error).message})`;
  }
}

/** 選ぶ場所 */
export type Target =
  | { kind: "volume"; volume: Volume }
  | { kind: "default" }
  | { kind: "unc"; text: string };

/** 断る */
const refuse = (to: string, message: string): StorageCheck => ({
  ok: false,
  kind: null,
  to,
  bytes: 0,
  free: 0,
  message,
  needsConfirm: false,
  marker: null,
});

export const MOVE_MESSAGE =
  "保存先を移している途中です。ほかの場所を選ぶには、先に「中断」を押してください";
export const IMPORT_MESSAGE =
  "別の機械からの取り込みの途中です。取り込みを終えるか「取消」を押してから選んでください";
export const cleanupMessage = (from: string) =>
  `前の保存先 (${from}) の片付けが終わっていません。両方の保存先を繋いだまま待ってください。どちらかが外れたままなら「片付けを中断」を押してください`;

/**
 * 選んだ場所を確かめる。UNC は名前とアドレスを、ファイルシステムに触る前に確かめる
 * (先に SMB で繋ぐと、確かめる前に NTLM が外へ出るため)
 */
export async function checkTarget(target: Target): Promise<StorageCheck> {
  let to: string;
  let fs = "";
  let unc = false;
  if (target.kind === "unc") {
    const parsed = parseUnc(target.text);
    if ("error" in parsed) return refuse(target.text, parsed.error);
    const refused = await uncRefusal(parsed.host);
    if (refused !== null) return refuse(parsed.path, refused);
    to = parsed.path;
    unc = true;
  } else if (target.kind === "default") {
    to = config.defaultEncodedDir;
  } else {
    if (target.volume.reason !== null)
      return refuse(target.volume.root, target.volume.reason);
    to = target.volume.root;
    fs = target.volume.fs;
  }
  return checkPath(to, { fs, unc, first: target.kind === "default" });
}

/** 組み立てた保存先のパスを確かめる (`checkTarget` の後半。テストから直に呼ぶ) */
export async function checkPath(
  to: string,
  { fs, unc, first }: { fs: string; unc: boolean; first: boolean },
): Promise<StorageCheck> {
  const file = currentFile();
  const library = chosenLibrary();
  // 繋がっているかは目印ファイルで見る。`detach` が残っていて `reachable()` が偽の間も、ディスクを挿し直せば繋がったと読む
  const connected =
    library === null || hasMarker(config.encodedDir, library.id);
  const current = config.encodedDir;

  if (transferBusy()) return refuse(to, IMPORT_MESSAGE);
  if (fs !== "" && isFat32(fs))
    return refuse(
      to,
      `FAT32 のディスクには 4 GB を超える録画を置けないため、使えません。${process.platform === "darwin" ? "exFAT か APFS" : "exFAT か NTFS"} でフォーマットしてから選んでください`,
    );

  let names: string[] | null;
  try {
    names = entries(to);
  } catch (thrown) {
    return refuse(to, `${to} を読めません (${(thrown as Error).message})`);
  }
  const ids = markerIds(to);
  const ours = library !== null && ids.includes(library.id);
  const moving = file?.move !== undefined && ids.includes(file.move.id);
  const others = ids.filter(
    (id) => id !== library?.id && id !== file?.move?.id,
  );
  const empty = names === null || names.length === 0;
  // 目印ファイルが消えた保存先: 空でなく、目印ファイルが無く、今の保存先に繋がらず、録画の半分以上が見つかる
  const lostCount =
    !empty && ids.length === 0 && library !== null && !connected
      ? await countFound(to)
      : null;
  const markerLost =
    lostCount !== null &&
    lostCount.total > 0 &&
    lostCount.found * 2 >= lostCount.total;

  // 同じ場所は、目印ファイルが消えた今の保存先を選び直すときだけ通す
  if (samePath(to, current) && !(markerLost && markerIds(current).length === 0))
    return refuse(to, "いまの保存先です");
  const ourIds = [library?.id, file?.move?.id, file?.cleanup?.fromId].filter(
    (id): id is string => typeof id === "string",
  );
  if (
    !samePath(to, current) &&
    (overlaps(to, current) || insideOurs(to, ourIds))
  )
    return refuse(to, "いまの保存先と重なる場所には移せません");
  for (const other of [config.rawDir, dirname(config.dbPath)])
    if (overlaps(to, other))
      return refuse(to, `${other} と重なる場所には置けません`);

  // 片付けを終えていない前の保存先は選ばせない。選び直すと、片付けが新しい保存先と同じ場所を消す対象にするため
  if (file?.cleanup !== undefined && overlaps(to, file.cleanup.from))
    return refuse(to, cleanupMessage(file.cleanup.from));

  if (!ours && !moving && others.length > 0)
    return refuse(
      to,
      `${to} は別の denpa の保存先です。使っていなければ ${MARKER_PREFIX}${others[0]} を消してから選んでください`,
    );

  const write = writeRefusal(to, unc);
  if (write !== null) return refuse(to, write);
  const free = freeAndTotal(existsSync(to) ? to : dirname(to)).free;

  // 付き直した保存先か、目印ファイルが消えた保存先を選び直す
  if (ours || markerLost) {
    if (connected)
      return refuse(
        to,
        `いまの保存先に繋がっているため、${to} には切り替えられません`,
      );
    if (file?.move !== undefined) return refuse(to, MOVE_MESSAGE);
    const { found, total } = lostCount ?? (await countFound(to));
    if (total > 0 && found * 2 < total)
      return refuse(
        to,
        `${to} には、この denpa の録画が ${total} 本中 ${found} 本しかありません`,
      );
    return {
      ok: true,
      kind: "relink",
      to,
      bytes: 0,
      free,
      message: `${total} 本中 ${found} 本が見つかりました。見つからない ${total - found} 本は削除済みになります。元の TS を残していた録画は、元の TS で観られるまま残ります`,
      needsConfirm: true,
      marker: ours ? "ours" : null,
    };
  }

  // 空でないフォルダは、止まった移動の先と最初の場所のほかは断る
  if (!empty && !moving && !first)
    return refuse(
      to,
      `${to} は空ではありません。別のディスクを選ぶか、中身を移してから選んでください`,
    );

  // 今の保存先に繋がらなければ、移さずに切り替える
  if (library !== null && !connected) {
    const { found, total } = await countFound(to);
    const missing = total - found;
    return {
      ok: true,
      kind: "detach",
      to,
      bytes: 0,
      free,
      message: `いまの保存先 (${current}) に繋がらないため、録画を移さずに切り替えます。${missing} 本は削除済みになります。元の TS を残していた録画は、元の TS で観られるまま残ります。2 週間以内に、前の保存先にある録画を新しい保存先へコピーすれば、denpa が録った録画は戻ります`,
      needsConfirm: true,
      marker: moving ? "moving" : null,
    };
  }
  if (file?.move !== undefined) return refuse(to, MOVE_MESSAGE);
  // 移し始めることは、片付けの途中には断る (移さずに切り替えることは上で通す)
  if (file?.cleanup !== undefined)
    return refuse(to, cleanupMessage(file.cleanup.from));

  const { bytes, links } = await survey(current);
  if (links > 0)
    return refuse(
      to,
      `${current} の下にリンクが ${links} 個あります。リンクの先の録画は移せないため、先に実体に置き換えてください`,
    );
  const sameAsRaw = sameVolume(
    existsSync(to) ? to : dirname(to),
    config.rawDir,
  );
  const need = bytes + SPARE + (sameAsRaw ? config.diskLowThreshold : 0);
  if (free < need)
    return refuse(
      to,
      `空きが足りません (移す録画 ${size(bytes)}・空き ${size(free)})`,
    );
  return {
    ok: true,
    kind: "move",
    to,
    bytes,
    free,
    message: `録画 ${size(bytes)} を ${to} に移します。空きは ${size(free)} です`,
    needsConfirm: false,
    marker: null,
  };
}

/** 2 つの場所が同じボリュームか (`st_dev`)。読めなければ違うとみなす */
function sameVolume(a: string, b: string): boolean {
  try {
    return statSync(a).dev === statSync(b).dev;
  } catch {
    return false;
  }
}

/** 「変更」の一覧の 1 行 (`GET /settings/recording/storage/volumes`) */
export interface VolumeView {
  /** 選ぶときに送り返す値。最初の場所は `default` */
  volume: string;
  label: string;
  fs: string;
  free: number;
  total: number;
  /** この denpa にとって何か (`marked`) */
  library: Marked;
  /** `ours` と `unmarked` で、保存先にあるはずの録画が何本見つかったか */
  count: { found: number; total: number } | null;
  usable: boolean;
  /** 選べない理由 */
  reason: string | null;
}

/** 最初の場所の 1 行の名前 */
export function defaultLabel(platform: string = process.platform): string {
  return platform === "android"
    ? "この端末 (最初の場所)"
    : "この PC (最初の場所)";
}

/** 並べたボリュームに、この denpa にとって何かを足す。先頭は最初の場所 */
export async function volumeViews(
  volumes: Volume[],
  platform: string = process.platform,
): Promise<VolumeView[]> {
  const view = async (
    volume: string,
    label: string,
    root: string,
    fs: string,
    space: { free: number; total: number },
    reason: string | null,
  ): Promise<VolumeView> => {
    const library = reason === null ? marked(root) : null;
    return {
      volume,
      label,
      fs,
      ...space,
      library,
      count:
        library === "ours" || library === "unmarked"
          ? await countFound(root)
          : null,
      usable: reason === null,
      reason,
    };
  };
  const first = config.defaultEncodedDir;
  return Promise.all([
    view(
      "default",
      defaultLabel(platform),
      first,
      "",
      freeAndTotal(existsSync(first) ? first : dirname(first)),
      null,
    ),
    ...volumes.map((volume) =>
      view(
        volume.volume,
        volume.label,
        volume.root,
        volume.fs,
        { free: volume.free, total: volume.total },
        volume.reason,
      ),
    ),
  ]);
}

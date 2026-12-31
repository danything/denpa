import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statfsSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * 録画の保存先に選べるボリュームを OS ごとに並べる (設定の「録画」の「保存先」)。
 *
 * **並べるのはボリュームだけで、フォルダはたどらない。** 保存先のパスはここで組み立て、画面からはパスを受けない
 * (Windows の UNC を除く。`storage-unc.ts`)。読み方は OS ごとに違うので、OS から読む部分と、読んだものから一覧を作る部分を分ける。
 * 後者は偽の答えでテストする
 */

/** 並べるボリューム 1 つ */
export interface Volume {
  /** 選ぶときに送り返す値。Windows `E:`・Mac `/Volumes/録画用`・Android `/storage/1234-5678` */
  volume: string;
  /** 画面の 1 段目 (「録画用 (E:)」) */
  label: string;
  /** ファイルシステムの名前。分からなければ空 (Android) */
  fs: string;
  free: number;
  total: number;
  /** 保存先にするフォルダ (サーバが組み立てる) */
  root: string;
  /** 選べないなら理由 */
  reason: string | null;
}

export const FAT32_REASON = "FAT32 のため使えません";
const READ_ONLY_MAC = "macOS から書き込めないため使えません";
const READ_ONLY = "読み取り専用のため使えません";

/** 保存先のフォルダ名。ボリュームの直下 (Android はアプリだけの置き場の下) に作る */
const FOLDER = "denpa";

// ---- Windows ----

/** kernel32 から読んだドライブ 1 つ */
export interface WindowsDrive {
  /** `E:` */
  letter: string;
  /** `GetDriveTypeW` の答え (2 リムーバブル・3 固定・4 ネットワーク・5 CD・6 RAM) */
  type: number;
  label: string;
  fs: string;
  readOnly: boolean;
  free: number;
  total: number;
  /** `QueryDosDeviceW` の答えが `\??\` で始まる (`subst` で作ったドライブ) */
  substituted: boolean;
}

const DRIVE_REMOVABLE = 2;
const DRIVE_FIXED = 3;

/**
 * Windows のドライブから一覧を作る。並べるのは固定とリムーバブルだけで、システムのドライブ (`SystemDrive`) は
 * 「この PC (最初の場所)」の 1 行にするので外す。`subst` で作ったドライブはログオンごとのものなので外す
 */
export function windowsVolumes(
  drives: WindowsDrive[],
  systemDrive: string,
): Volume[] {
  return drives
    .filter(
      (drive) =>
        (drive.type === DRIVE_FIXED || drive.type === DRIVE_REMOVABLE) &&
        !drive.substituted &&
        drive.letter.toUpperCase() !== systemDrive.toUpperCase(),
    )
    .map((drive) => ({
      volume: drive.letter,
      label: `${drive.label === "" ? "ローカル ディスク" : drive.label} (${drive.letter})`,
      fs: drive.fs,
      free: drive.free,
      total: drive.total,
      root: `${drive.letter}\\${FOLDER}`,
      reason: drive.readOnly
        ? READ_ONLY
        : isFat32(drive.fs)
          ? FAT32_REASON
          : null,
    }));
}

/** FAT32 のディスクを選んだとき・4 GB を超えるファイルを書けなかった (EFBIG) ときの断り (`storage-check`・`storage-move`) */
export const fat32Message = () =>
  `FAT32 のディスクには 4 GB を超える録画を置けないため、使えません。${process.platform === "darwin" ? "exFAT か APFS" : "exFAT か NTFS"} でフォーマットしてから選んでください`;

/** FAT32 (と FAT) か。4 GB を超えるファイルを置けない */
export function isFat32(fs: string): boolean {
  return /^(?:fat|ms-dos.*|msdos)$/i.test(fs.trim()) || /fat32/i.test(fs);
}

const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le");
const unwide = (buffer: Buffer) => {
  const text = buffer.toString("utf16le");
  const end = text.indexOf("\0");
  return end === -1 ? text : text.slice(0, end);
};

/** kernel32 でドライブを読む (Windows だけ)。読めなければ空 */
async function readWindowsDrives(): Promise<WindowsDrive[]> {
  const { dlopen, FFIType } = await import("bun:ffi");
  const kernel32 = dlopen("kernel32.dll", {
    GetLogicalDrives: { args: [], returns: FFIType.u32 },
    GetDriveTypeW: { args: [FFIType.ptr], returns: FFIType.u32 },
    GetVolumeInformationW: {
      args: [
        FFIType.ptr,
        FFIType.ptr,
        FFIType.u32,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.u32,
      ],
      returns: FFIType.i32,
    },
    GetDiskFreeSpaceExW: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    QueryDosDeviceW: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.u32],
      returns: FFIType.u32,
    },
  });
  const k = kernel32.symbols;
  const mask = k.GetLogicalDrives();
  const drives: WindowsDrive[] = [];
  try {
    for (let bit = 0; bit < 26; bit++) {
      if ((mask & (1 << bit)) === 0) continue;
      const letter = `${String.fromCharCode(65 + bit)}:`;
      const root = wide(`${letter}\\`);
      const type = k.GetDriveTypeW(root);
      if (type !== DRIVE_FIXED && type !== DRIVE_REMOVABLE) continue;
      const label = Buffer.alloc(261 * 2);
      const fs = Buffer.alloc(261 * 2);
      const flags = new Uint32Array(1);
      const ok = k.GetVolumeInformationW(
        root,
        label,
        261,
        null,
        null,
        flags,
        fs,
        261,
      );
      // 読めないボリューム (中身の無いカードリーダー・ロックされた BitLocker) は並べない
      if (ok === 0) continue;
      const free = new BigUint64Array(1);
      const total = new BigUint64Array(1);
      const space = k.GetDiskFreeSpaceExW(root, free, total, null);
      const device = Buffer.alloc(1024 * 2);
      const dos = k.QueryDosDeviceW(wide(letter), device, 1024);
      drives.push({
        letter,
        type,
        label: unwide(label),
        fs: unwide(fs),
        // FILE_READ_ONLY_VOLUME
        readOnly: (flags[0]! & 0x80000) !== 0,
        free: space === 0 ? 0 : Number(free[0]),
        total: space === 0 ? 0 : Number(total[0]),
        substituted: dos !== 0 && unwide(device).startsWith("\\??\\"),
      });
    }
  } finally {
    kernel32.close();
  }
  return drives;
}

// ---- Mac ----

/** `diskutil info -plist` から読むもの */
interface MacDisk {
  mount: string;
  name: string;
  fs: string;
  fsType: string;
  writable: boolean;
  free: number;
  total: number;
}

/** ネットワークのボリューム。Finder で繋いだ共有はそのユーザーのもので、root で動く本体からは読めないことがある */
const NETWORK_FS = /^(?:smbfs|nfs|afpfs|webdav|cifs)$/i;

/** `diskutil info -plist` の XML から、文字・数・真偽の値を読む。入れ子の dict の中のキーも読み、同じキーが複数あれば最初の値を使う */
function parsePlist(xml: string): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  const body = /<dict>([\s\S]*)<\/dict>/.exec(xml)?.[1] ?? "";
  const pattern =
    /<key>([^<]+)<\/key>\s*(?:<(string|integer|real)>([^<]*)<\/\2>|<(true|false)\/>)/g;
  for (const match of body.matchAll(pattern)) {
    const key = match[1]!;
    if (key in out) continue;
    out[key] =
      match[4] !== undefined ? match[4] === "true" : decode(match[3] ?? "");
  }
  return out;
}

const decode = (text: string) =>
  text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");

/** `diskutil info -plist` の答えを `MacDisk` にする。読めなければ null */
export function macDisk(mount: string, xml: string): MacDisk | null {
  const plist = parsePlist(xml);
  if (typeof plist["MountPoint"] !== "string") return null;
  const number = (key: string) =>
    typeof plist[key] === "string" ? Number(plist[key]) : 0;
  return {
    mount,
    name:
      typeof plist["VolumeName"] === "string" && plist["VolumeName"] !== ""
        ? plist["VolumeName"]
        : mount.split("/").at(-1)!,
    fs:
      typeof plist["FilesystemName"] === "string"
        ? plist["FilesystemName"]
        : "",
    fsType:
      typeof plist["FilesystemType"] === "string"
        ? plist["FilesystemType"]
        : "",
    writable: plist["WritableVolume"] === true,
    free: number("APFSContainerFree") || number("FreeSpace"),
    total: number("TotalSize") || number("Size"),
  };
}

/**
 * Mac のボリュームから一覧を作る。並べるのはローカルのものだけで、ネットワークのボリュームと Time Machine のディスクは外す。
 * 読み取り専用のもの (NTFS を含む) は選べない形で並べる
 */
export function macVolumes(disks: MacDisk[]): Volume[] {
  return disks
    .filter((disk) => !NETWORK_FS.test(disk.fsType))
    .map((disk) => ({
      volume: disk.mount,
      label: disk.name,
      fs: disk.fs,
      free: disk.free,
      total: disk.total,
      root: join(disk.mount, FOLDER),
      reason: !disk.writable
        ? READ_ONLY_MAC
        : isFat32(disk.fs) || /^msdos$/i.test(disk.fsType)
          ? FAT32_REASON
          : null,
    }));
}

/** `/Volumes/` の下を並べ、1 つずつ `diskutil info -plist` で読む (Mac だけ) */
function readMacDisks(volumes = "/Volumes"): MacDisk[] {
  let names: string[];
  try {
    names = readdirSync(volumes);
  } catch {
    return [];
  }
  const parent = statSync(volumes).dev;
  const disks: MacDisk[] = [];
  for (const name of names) {
    const mount = join(volumes, name);
    try {
      // 起動ディスクへのリンク (`Macintosh HD` → `/`) と、マウントされていない普通のフォルダは外す
      const stat = statSync(mount);
      if (!stat.isDirectory() || stat.dev === parent) continue;
      if (statSync("/").dev === stat.dev) continue;
    } catch {
      continue;
    }
    // Time Machine のバックアップのディスク
    if (
      existsSync(join(mount, "Backups.backupdb")) ||
      existsSync(join(mount, ".timemachine"))
    )
      continue;
    const result = spawnSync("diskutil", ["info", "-plist", mount], {
      encoding: "utf8",
      timeout: 10_000,
    });
    if (result.status !== 0) continue;
    const disk = macDisk(mount, result.stdout);
    if (disk !== null) disks.push(disk);
  }
  return disks;
}

// ---- Android ----

/** このアプリだけの置き場 (ボリュームの直下からの相対)。Android はアプリにボリュームの直下を書かせない */
export const ANDROID_APP_DIR = "Android/data/io.github.danything.denpa/files";

/**
 * Android のボリュームを並べる。並べるのは、このアプリだけの置き場があるボリューム (アプリが `getExternalFilesDirs` で作らせる)。
 * 内部ストレージ (`emulated`・`self`) は「この端末 (最初の場所)」の 1 行にするので外す。ファイルシステムは FUSE 越しで見分けられない
 */
export function readAndroidVolumes(storage = "/storage"): Volume[] {
  let names: string[];
  try {
    names = readdirSync(storage);
  } catch {
    return [];
  }
  const volumes: Volume[] = [];
  for (const name of names) {
    if (name === "emulated" || name === "self") continue;
    const volume = join(storage, name);
    const app = join(volume, ANDROID_APP_DIR);
    if (!existsSync(app)) continue;
    const space = freeAndTotal(app);
    volumes.push({
      volume,
      label: name,
      fs: "",
      ...space,
      root: join(app, FOLDER),
      reason: null,
    });
  }
  return volumes;
}

/** 空きと大きさ。読めなければ 0 */
export function freeAndTotal(dir: string): { free: number; total: number } {
  try {
    const stat = statfsSync(dir);
    return { free: stat.bavail * stat.bsize, total: stat.blocks * stat.bsize };
  } catch {
    return { free: 0, total: 0 };
  }
}

/** この OS で並べられるボリューム。Windows・Mac・Android のほかは空 */
export async function listVolumes(
  platform: string = process.platform,
): Promise<Volume[]> {
  if (platform === "win32")
    return windowsVolumes(
      await readWindowsDrives().catch(() => []),
      process.env["SystemDrive"] ?? "C:",
    );
  if (platform === "darwin") return macVolumes(readMacDisks());
  if (platform === "android") return readAndroidVolumes();
  return [];
}

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ANDROID_APP_DIR,
  FAT32_REASON,
  macDisk,
  macVolumes,
  readAndroidVolumes,
  type WindowsDrive,
  windowsVolumes,
} from "./storage-volumes";

const drive = (patch: Partial<WindowsDrive>): WindowsDrive => ({
  letter: "E:",
  type: 3,
  label: "録画用",
  fs: "NTFS",
  readOnly: false,
  free: 100,
  total: 200,
  substituted: false,
  ...patch,
});

describe("Windows のドライブ", () => {
  test("固定とリムーバブルだけを並べ、システムのドライブ・subst・ネットワークドライブは外す", () => {
    const volumes = windowsVolumes(
      [
        drive({ letter: "C:" }),
        drive({ letter: "E:" }),
        drive({ letter: "F:", type: 2, label: "" }),
        drive({ letter: "S:", substituted: true }),
        drive({ letter: "Z:", type: 4 }),
        drive({ letter: "D:", type: 5 }),
      ],
      "C:",
    );
    expect(volumes.map((volume) => volume.volume)).toEqual(["E:", "F:"]);
    expect(volumes[0]).toMatchObject({
      label: "録画用 (E:)",
      root: "E:\\denpa",
      reason: null,
    });
    expect(volumes[1]!.label).toBe("ローカル ディスク (F:)");
  });

  test("FAT32 と読み取り専用は、理由を付けて並べる", () => {
    const [fat, readOnly] = windowsVolumes(
      [
        drive({ letter: "E:", fs: "FAT32" }),
        drive({ letter: "F:", readOnly: true }),
      ],
      "C:",
    );
    expect(fat!.reason).toBe(FAT32_REASON);
    expect(readOnly!.reason).toBe("読み取り専用のため使えません");
    expect(
      windowsVolumes([drive({ fs: "exFAT" })], "C:")[0]!.reason,
    ).toBeNull();
  });
});

/** `diskutil info -plist` の答え (要るところだけ) */
const plist = (entries: Record<string, string | boolean>) =>
  `<?xml version="1.0"?><plist version="1.0"><dict>${Object.entries(entries)
    .map(([key, value]) =>
      typeof value === "boolean"
        ? `<key>${key}</key><${value}/>`
        : `<key>${key}</key><string>${value}</string>`,
    )
    .join("")}</dict></plist>`;

describe("Mac のボリューム", () => {
  test("diskutil の答えを読み、ネットワークのボリュームを外す", () => {
    const disk = (mount: string, fields: Record<string, string | boolean>) =>
      macDisk(mount, plist({ MountPoint: mount, ...fields }))!;
    const volumes = macVolumes([
      disk("/Volumes/録画用", {
        VolumeName: "録画用",
        FilesystemName: "ExFAT",
        FilesystemType: "exfat",
        WritableVolume: true,
        FreeSpace: "1000",
        TotalSize: "2000",
      }),
      disk("/Volumes/古い", {
        VolumeName: "古い",
        FilesystemName: "MS-DOS (FAT32)",
        FilesystemType: "msdos",
        WritableVolume: true,
      }),
      disk("/Volumes/Windows", {
        VolumeName: "Windows",
        FilesystemName: "NTFS",
        FilesystemType: "ntfs",
        WritableVolume: false,
      }),
      disk("/Volumes/nas", { FilesystemType: "smbfs", WritableVolume: true }),
    ]);
    expect(volumes.map((volume) => [volume.volume, volume.reason])).toEqual([
      ["/Volumes/録画用", null],
      ["/Volumes/古い", FAT32_REASON],
      ["/Volumes/Windows", "macOS から書き込めないため使えません"],
    ]);
    expect(volumes[0]).toMatchObject({
      root: "/Volumes/録画用/denpa",
      free: 1000,
      total: 2000,
      fs: "ExFAT",
    });
  });

  test("読めない答えは並べない", () => {
    expect(macDisk("/Volumes/x", "<plist/>")).toBeNull();
  });
});

describe("Android のボリューム", () => {
  test("アプリだけの置き場があるボリュームだけを並べ、内部ストレージを外す", () => {
    const storage = mkdtempSync(join(tmpdir(), "denpa-storage-"));
    mkdirSync(join(storage, "emulated", "0", ANDROID_APP_DIR), {
      recursive: true,
    });
    mkdirSync(join(storage, "1234-5678", ANDROID_APP_DIR), { recursive: true });
    mkdirSync(join(storage, "ABCD-EF01"));
    const volumes = readAndroidVolumes(storage);
    expect(volumes.map((volume) => volume.volume)).toEqual([
      join(storage, "1234-5678"),
    ]);
    expect(volumes[0]!.root).toBe(
      join(storage, "1234-5678", ANDROID_APP_DIR, "denpa"),
    );
  });
});

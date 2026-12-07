import { describe, expect, test } from "bun:test";

import {
  storageAlert,
  storageBytes,
  storageEta,
  storageProgress,
} from "./storage-text";

const TB = 1024 ** 4;
const GB = 1024 ** 3;

describe("保存先の文言", () => {
  test("移している途中の進み具合", () => {
    expect(storageProgress(300 * GB, 1.2 * TB, 2 * 3_600_000)).toBe(
      "1.2 TB 中 300.0 GB (24%)・残り約 2 時間",
    );
    expect(storageProgress(0, 500 * GB, null)).toBe("500.0 GB 中 0 MB (0%)");
  });

  test("大きさと残りの見込み", () => {
    expect(storageBytes(3.6 * TB)).toBe("3.6 TB");
    expect(storageBytes(800 * GB)).toBe("800.0 GB");
    expect(storageBytes(0)).toBe("0 MB");
    expect(storageBytes(5 * 1024 ** 2)).toBe("5 MB");
    expect(storageEta(30_000)).toBe("残り 1 分未満");
    expect(storageEta(25 * 60_000)).toBe("残り約 25 分");
    expect(storageEta(null)).toBe("");
  });

  test("繋がらないときの文。繋がっていれば無い", () => {
    expect(storageAlert("ok", "E:\\denpa")).toBeNull();
    expect(storageAlert("foreign", "E:\\denpa")).toBe(
      "E:\\denpa はこの denpa の保存先ではありません。保存先のディスクを繋いでください",
    );
  });
});

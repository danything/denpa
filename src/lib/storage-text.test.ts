import { describe, expect, test } from "bun:test";

import {
  storageAlert,
  storageBytes,
  storageEta,
  storageProgress,
  volumeFacts,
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
    expect(storageEta(59.7 * 60_000)).toBe("残り約 1 時間");
    expect(storageEta(null)).toBe("");
  });

  test("繋がらないときの文。繋がっていれば無い", () => {
    expect(storageAlert("ok", "E:\\denpa")).toBeNull();
    expect(storageAlert("foreign", "E:\\denpa")).toBe(
      "E:\\denpa はこの denpa の保存先ではありません。保存先のディスクを繋いでください",
    );
  });
});

describe("ボリュームの一覧の 2 段目", () => {
  const row = {
    fs: "exFAT",
    free: 3.6 * TB,
    reason: null,
    library: null,
    count: null,
  } as const;

  test("この denpa にとって何かと、見つかった本数を並べる", () => {
    expect(volumeFacts(row)).toBe("exFAT・空き 3.6 TB");
    expect(volumeFacts({ ...row, library: "unmarked" })).toBe(
      "exFAT・空き 3.6 TB・denpa の録画があります",
    );
    expect(volumeFacts({ ...row, library: "other" })).toBe(
      "exFAT・空き 3.6 TB・別の denpa の保存先です",
    );
    expect(
      volumeFacts({ ...row, library: "ours", count: { found: 3, total: 4 } }),
    ).toBe(
      "exFAT・空き 3.6 TB・この denpa の保存先です・4 本中 3 本が見つかりました",
    );
  });

  test("選べないものは、何かの代わりに理由を出す", () => {
    expect(
      volumeFacts({
        ...row,
        fs: "",
        reason: "読み取り専用です",
        library: "other",
      }),
    ).toBe("空き 3.6 TB・読み取り専用です");
  });
});

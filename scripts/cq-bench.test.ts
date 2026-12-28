import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { encodeSteps, squarePixels } from "../src/lib/server/encoder";

const SCRIPTS_DIR = new URL(".", import.meta.url).pathname;

function readTsv(): {
  name: string;
  bucket: string;
  smooth: boolean;
  scale: string;
  h26x: string;
  av1: string;
}[] {
  const lines = readFileSync(join(SCRIPTS_DIR, "cq-materials.tsv"), "utf8")
    .trim()
    .split("\n");
  return lines.slice(1).map((line) => {
    // tsv の列は固定なので、読めない行は落とす (型を string に保つ)
    const [name = "", bucket = "", smooth, scale = "", h26x = "", av1 = ""] =
      line.split("\t");
    return { name, bucket, smooth: smooth === "1", scale, h26x, av1 };
  });
}

describe("NVENC -cq 検証スクリプト群", () => {
  test("全 5 本のシェルスクリプトが bash -n を通る", () => {
    for (const file of [
      "make-materials.sh",
      "measure-cq.sh",
      "eval-cq.sh",
      "summarize-cq.sh",
      "run-cq-bench.sh",
    ]) {
      const res = Bun.spawnSync(["bash", "-n", join(SCRIPTS_DIR, file)]);
      expect(res.exitCode).toBe(0);
    }
  });

  test("cq-materials.tsv のフィルタが encoder.ts の encodeSteps と一致し、make-materials.sh の SPECS と過不足なく揃う", () => {
    const rows = readTsv();
    expect(rows.length).toBeGreaterThan(0);

    const makeScript = readFileSync(
      join(SCRIPTS_DIR, "make-materials.sh"),
      "utf8",
    );
    const specNames = [
      ...makeScript.matchAll(/^\s*\("([a-z0-9-]+)",\s+\d+,\s+\d+,/gm),
    ].map((m) => m[1] ?? "");
    expect(rows.map((r) => r.name)).toEqual(specNames);

    for (const r of rows) {
      // scale が none の素材は縮小しない (720p は元から 1280x720)
      const scale = r.scale === "none" ? "" : r.scale;
      const size = scale
        ? (() => {
            const [w = 0, h = 0] = scale.split(":").map(Number);
            return { width: w, height: h };
          })()
        : undefined;
      const expected = encodeSteps(r.smooth, squarePixels(size)).join(",");
      const actual = [
        r.smooth
          ? "bwdif=deint=interlaced"
          : "bwdif=mode=send_frame:deint=interlaced",
        ...(scale ? [`scale=${scale},setsar=1`] : []),
      ].join(",");
      expect(actual).toBe(expected);
      expect(r.h26x.split(" ").every((n) => /^\d+$/.test(n))).toBe(true);
      expect(r.av1.split(" ").every((n) => /^\d+$/.test(n))).toBe(true);
    }
  });

  test("引数エラー (未知オプション・値欠落) を各スクリプトが検出する", () => {
    for (const [file, badArgs] of [
      ["make-materials.sh", ["--unknown"]],
      ["measure-cq.sh", ["--out"]],
      ["measure-cq.sh", ["--cq"]],
      ["eval-cq.sh", ["--results"]],
      ["summarize-cq.sh", ["--exclude"]],
      ["run-cq-bench.sh", ["--gpu"]],
    ] as const) {
      const res = Bun.spawnSync(["bash", join(SCRIPTS_DIR, file), ...badArgs]);
      expect(res.exitCode).not.toBe(0);
    }
  });

  test("eval-cq.sh が eval-vmaf.py の --json 出力から正しい vmaf.csv を生成し、--codecs と --materials を反映する", () => {
    const dir = mkdtempSync(join(tmpdir(), "denpa-eval-cq-"));
    try {
      const matDir = join(dir, "mats");
      const resDir = join(dir, "out");
      const clipDir = join(resDir, "clips", "tos24-1080i");
      mkdirSync(matDir, { recursive: true });
      mkdirSync(clipDir, { recursive: true });
      writeFileSync(join(matDir, "tos24-1080i.ts"), "dummy");
      writeFileSync(join(clipDir, "tos24-1080i-x264-crf23.mkv"), "dummy");
      writeFileSync(join(clipDir, "tos24-1080i-h264-cq26.mkv"), "dummy");
      writeFileSync(join(clipDir, "tos24-1080i-av1-cq34.mkv"), "dummy");

      // eval-vmaf.py のモック: --json を受け取り、FAIL 時終了コード 1 を返す
      const mockEval = join(dir, "mock-eval.py");
      writeFileSync(
        mockEval,
        `#!/usr/bin/env python3
import json, sys
assert "--json" in sys.argv
target = sys.argv[sys.argv.index("--target") + 1]
is_fail = "cq26" in target
rep = {
  "verdict": "FAIL" if is_fail else "PASS",
  "checks": [
    {"id": "vmaf_mean", "diff": -0.32 if is_fail else 0.15},
    {"id": "vmaf_p1", "diff": -2.27 if is_fail else -0.50},
    {"id": "vmaf_neg_mean", "diff": -0.18 if is_fail else 0.20},
    {"id": "vmaf_neg_p1", "diff": -1.94 if is_fail else -0.40},
    {"id": "ssim_mean", "diff": -0.0007},
    {"id": "cambi_mean", "diff": 0.37},
    {"id": "size_ratio", "ratio": 0.9491},
  ],
}
print(json.dumps(rep))
sys.exit(1 if is_fail else 0)
`,
      );
      chmodSync(mockEval, 0o755);

      const res = Bun.spawnSync(
        [
          "bash",
          join(SCRIPTS_DIR, "eval-cq.sh"),
          "--results",
          resDir,
          "--materials",
          matDir,
          "--codecs",
          "h264",
        ],
        { env: { ...process.env, EVAL_VMAF: mockEval } },
      );
      expect(res.exitCode).toBe(0);

      const csv = readFileSync(join(resDir, "vmaf.csv"), "utf8")
        .trim()
        .split("\n");
      // h264 のみ絞り込まれて 1 行 (+ ヘッダ 1 行)
      expect(csv).toHaveLength(2);
      expect(csv[1]).toBe(
        "tos24-1080i,h264,26,FAIL,-0.3200,-2.2700,-0.1800,-1.9400,-0.000700,+0.3700,0.9491",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("summarize-cq.sh が欠損素材を含む cq を誤採用せず、数値サイズ比と meta.json を出力する", () => {
    const dir = mkdtempSync(join(tmpdir(), "denpa-sum-cq-"));
    try {
      writeFileSync(
        join(dir, "meta.json"),
        JSON.stringify({
          gpu_label: "RTX 5090 (620.85.02)",
          ffmpeg: "ffmpeg version 9.1",
          nvenc_extra: "-maxrate 50M",
        }),
      );
      writeFileSync(
        join(dir, "vmaf.csv"),
        [
          "素材,コーデック,cq,判定,VMAF平均差,VMAF下位1%差,NEG平均差,NEG下位1%差,SSIM差,CAMBI差,サイズ比",
          // 1080p-30: cq28 は bbb24 のみ計測 (tos24 欠損) -> 採用してはいけない
          "bbb24-1080i,h264,28,PASS,+0.16,-1.15,+0.47,-0.77,-0.0006,+0.08,0.96",
          // cq26 は両方計測だが tos24 が p1 FAIL
          "bbb24-1080i,h264,26,PASS,+0.80,+0.10,+0.90,+0.20,-0.0002,+0.05,1.31",
          "tos24-1080i,h264,26,FAIL,-0.32,-2.27,-0.18,-1.94,-0.0007,+0.37,0.95",
          // cq25 は両方 PASS -> これが選ばれるべき
          "bbb24-1080i,h264,25,WARN,+1.20,+0.50,+1.30,+0.60,-0.0001,+0.03,1.50",
          "tos24-1080i,h264,25,WARN,+0.49,-0.71,+0.71,+0.27,-0.0003,+0.25,1.07",
          // ストレス枠 (除外テスト)。tsv にある素材名でないと --exclude の検証にならない
          "uvg-readysetgo60-1080i,h264,30,FAIL,-5.00,-8.00,-5.00,-8.00,-0.01,+0.10,0.60",
          "bbb60-1080i,h264,30,WARN,+0.55,-1.54,+0.90,-0.73,-0.0007,+0.07,1.09",
        ].join("\n") + "\n",
      );

      const res = Bun.spawnSync([
        "bash",
        join(SCRIPTS_DIR, "summarize-cq.sh"),
        "--results",
        dir,
        "--exclude",
        "uvg-readysetgo60-1080i",
      ]);
      expect(res.exitCode).toBe(0);

      const md = readFileSync(join(dir, "summary.md"), "utf8");
      expect(md).toContain("GPU: RTX 5090 (620.85.02)");
      expect(md).toContain("NVENC 追加引数: `-maxrate 50M`");
      expect(md).toContain("| 1080p-30 | h264 | **25** | 2 | tos24-1080i:");
      // 除外した素材が残っていれば cq30 は FAIL になり「該当なし」になる (対象素材数 1 が除外の検証)
      expect(md).toContain("| 1080p-60 | h264 | **30** | 1 | bbb60-1080i:");
      // 数値サイズ比の範囲 (0.95x - 1.31x) が出ること
      expect(md).toContain("0.95x - 1.31x");
      // cq28 の未計測数が 1 として記録されること
      expect(md).toContain("| 28 | 1 | 0 | 1 | 0.96x - 0.96x |");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

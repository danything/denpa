import { afterAll, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LogoModel } from "@danything/arib/logo-detect";

/**
 * **CM 検出が自分で起動する ffmpeg の引数を丸ごと固める** (`cm-run.scan`、`logo-own.openLogo` の覚える所と当てる枠)。
 * 偽 ffmpeg (`tests/fake/ffmpeg.sh`) とテスト (`tests/e2e/26-hwenc-hevc.spec.ts`) は引数の形を見ているので、
 * 置き場を移すときも 1 字も変えない。期待値はそのとき触らない。
 *
 * ffmpeg は起動しない。起動する `run` だけ差し替えて、渡された引数を残す (`hwenc-probe.test.ts` と同じ。`--isolate` で回る)
 */
const real = await import("./stream");
const realRun = real.run;
const calls: string[][] = [];
/** 差し替えた `run` が返す終了コード。null なら本物を呼ぶ */
let answer: number | null = null;
mock.module("./stream", () => ({
  ...real,
  run: async (argv: string[], options?: Parameters<typeof realRun>[1]) => {
    if (answer === null) return realRun(argv, options);
    calls.push(argv);
    return { code: answer, stdout: new Uint8Array(), stderr: "" };
  },
}));

const { config } = await import("./config");
const ffmpegBefore = config.ffmpeg;
config.ffmpeg = "/opt/ffmpeg/bin/ffmpeg";
const { scan } = await import("./cm-run");
const { openLogo, save } = await import("./logo-own");
const { emptyOrientation } = await import("@danything/arib/logo-detect");

const root = mkdtempSync(join(tmpdir(), "cm-args-"));
afterAll(() => {
  answer = null;
  config.ffmpeg = ffmpegBefore;
  rmSync(root, { recursive: true, force: true });
});

/** 一時フォルダの名前は乱数が付くので、決まった名前に置き換えてから比べる */
function fixed(args: string[]): string[] {
  const at = join(tmpdir(), "denpa-scan-");
  return args.map((a) =>
    a.replaceAll(new RegExp(`${at}[^/']{6}`, "g"), "/tmp/denpa-scan-XXXXXX"),
  );
}

const video = { width: 1440, height: 1080, duration: 1800 };
const limits = { timeoutMs: 1000 };

describe("自分で読むときの引数", () => {
  test("進み具合を標準エラーへ出させ、入力の前に before、後ろに材料の出力を置く", async () => {
    calls.length = 0;
    answer = 0;
    await scan("/rec/in.m2ts", {
      video: true,
      audio: true,
      logo: { filter: "crop=10:10:0:0", size: 100, onFrame: () => {} },
      before: ["-ss", "1.500"],
      ...limits,
    });
    expect(calls.map(fixed)).toEqual([
      [
        "/opt/ffmpeg/bin/ffmpeg",
        "-hide_banner",
        "-nostats",
        "-v",
        "info",
        "-progress",
        "pipe:2",
        "-ss",
        "1.500",
        "-i",
        "/rec/in.m2ts",
        "-an",
        "-sn",
        "-dn",
        "-fps_mode",
        "passthrough",
        "-vf",
        "scdet=threshold=100,metadata=mode=print:key=lavfi.scd.score:file='/tmp/denpa-scan-XXXXXX/cuts',crop=10:10:0:0,format=gray",
        "-f",
        "rawvideo",
        "pipe:1",
        "-map",
        "0:a:0",
        "-af",
        "silencedetect=noise=0.00152587890625:d=0.15,ametadata=mode=print:file='/tmp/denpa-scan-XXXXXX/silences'",
        "-f",
        "null",
        "-",
      ],
    ]);
  });
});

/** 型の置き場。テストごとに別のフォルダ */
let repos = 0;
const newRepo = () => join(root, `repo-${repos++}`);

/** 向きが一様に揃った型 (どの画素も縁になる)。在り処は 1440x1080 の右上 */
function model(fill: number): LogoModel {
  const orientation = emptyOrientation(60, 30);
  orientation.count = 10;
  orientation.sx.fill(fill);
  return {
    frameWidth: 1440,
    frameHeight: 1080,
    rect: { x: 1300, y: 30, width: 60, height: 30 },
    orientation,
  };
}

describe("ロゴを覚えるときの引数", () => {
  test("キーフレームだけを 3 秒おきに 600 コマ抜き、上下 1/5 を縦に並べて白黒で出す", async () => {
    calls.length = 0;
    answer = 1;
    const opened = await openLogo("/rec/in.m2ts", video, {
      repo: newRepo(),
      ...limits,
    });
    expect(opened).toBe("学習用のコマを取り出せませんでした (code 1)");
    expect(calls).toEqual([
      [
        "/opt/ffmpeg/bin/ffmpeg",
        "-v",
        "error",
        "-skip_frame",
        "nokey",
        "-i",
        "/rec/in.m2ts",
        "-an",
        "-sn",
        "-dn",
        "-vf",
        "fps=1/3.000,split[a][b];" +
          "[a]crop=iw*1440/1440:ih*216/1080:iw*0/1440:ih*0/1080:exact=1,scale=1440:216[t];" +
          "[b]crop=iw*1440/1440:ih*216/1080:iw*0/1440:ih*864/1080:exact=1,scale=1440:216[u];" +
          "[t][u]vstack,format=gray",
        "-frames:v",
        "600",
        "-f",
        "rawvideo",
        "pipe:1",
      ],
    ]);
  });
});

describe("ロゴを当てるときの枠", () => {
  test("型の枠に余白を足して比で切り出し、枠の大きさへ戻す", async () => {
    const repo = newRepo();
    save(repo, model(10));
    calls.length = 0;
    answer = 0;
    const opened = await openLogo("/rec/in.m2ts", video, { repo, ...limits });
    if (typeof opened === "string") throw new Error(opened);
    const { filter, size } = opened.scan();
    expect(filter).toBe(
      "crop=iw*74/1440:ih*44/1080:iw*1293/1440:ih*23/1080:exact=1,scale=74:44",
    );
    expect(size).toBe(74 * 44);
    // 覚えていれば ffmpeg を起動しない
    expect(calls).toEqual([]);
  });
});

/** 失敗の理由は録画の覚え書き (`cm_note`) に入り、画面と API に出る。文を変えない */
describe("ロゴを使えない理由", () => {
  test("在り処を割り出せない", async () => {
    answer = 0;
    const opened = await openLogo("/rec/in.m2ts", video, {
      repo: newRepo(),
      ...limits,
    });
    expect(opened).toBe("ロゴの位置を特定できませんでした");
  });

  test("型の縁が少なすぎる", async () => {
    const repo = newRepo();
    save(repo, model(0));
    answer = 0;
    const opened = await openLogo("/rec/in.m2ts", video, { repo, ...limits });
    expect(opened).toBe("ロゴの輪郭が少なすぎて学習できませんでした");
  });
});

import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  filterPath,
  parseCuts,
  parseSilences,
  scanLine,
  scanOutputs,
  scanReader,
} from "./cm-scan.js";

/**
 * CM 検出の材料を 1 回のデコードで取るところ (`cm-scan.ts`)。ffmpeg は動かさず、
 * 渡す引数と、書き出しの読み方だけを見る
 */
const files = { cuts: "/tmp/x.cuts", silences: "/tmp/x.silences" };

describe("書き出しを読む", () => {
  test("切れ目はコマごとの時刻と点 (metadata の 1 コマ 2 行)", () => {
    const text = [
      "frame:0    pts:58316   pts_time:0.647956",
      "lavfi.scd.score=0.000",
      "frame:1    pts:61319   pts_time:0.681322",
      "lavfi.scd.score=12.760",
      "",
    ].join("\n");
    expect(parseCuts(text)).toEqual({
      times: [0.647956, 0.681322],
      cuts: [0, 12.76],
    });
  });

  test("無音は始まりと終わりの印から。始まりが負なら 0、終わりまで続いたものは尺で閉じる", () => {
    const text = [
      "frame:880  pts:901120  pts_time:18.773333",
      "lavfi.silence_start=-0.02",
      "frame:941  pts:963584  pts_time:20.074667",
      "lavfi.silence_end=20.092417",
      "lavfi.silence_duration=1.449896",
      "frame:1377 pts:1410048 pts_time:29.376",
      "lavfi.silence_start=598",
    ].join("\n");
    expect(parseSilences(text, 599.5)).toEqual([
      { start: 0, end: 20.092417 },
      { start: 598, end: 599.5 },
    ]);
    // 尺が分からなければ閉じない
    expect(parseSilences(text, Number.NaN)).toHaveLength(1);
  });

  test("標準エラーからは入れ物の尺だけ", () => {
    expect(
      scanLine("  Duration: 00:30:00.50, start: 6115.51, bitrate: 15000 kb/s"),
    ).toEqual({
      duration: 1800.5,
    });
    expect(
      scanLine(
        "[Parsed_scdet_0 @ 0x1] lavfi.scd.score: 100.000, lavfi.scd.time: 1.0",
      ),
    ).toBeNull();
    expect(scanLine("[mpeg2video @ 0x1] ac-tex damaged at 12 34")).toBeNull();
  });
});

describe("ffmpeg に渡す出力", () => {
  test("映像は切れ目の点を書き出してからロゴの枠を白黒で切り出し、音は主音声の無音を書き出す", () => {
    const args = scanOutputs(
      {
        video: true,
        audio: true,
        logo: { filter: "crop=10:10:0:0", size: 100, onFrame: () => {} },
      },
      files,
    );
    expect(args).toContain(
      "scdet=threshold=100,metadata=mode=print:key=lavfi.scd.score:file='/tmp/x.cuts',crop=10:10:0:0,format=gray",
    );
    // コマを間引かない (時刻とロゴの枠を順番で突き合わせる)
    expect(args.join(" ")).toContain("-fps_mode passthrough");
    expect(args.join(" ")).toContain("-f rawvideo pipe:1");
    expect(args.join(" ")).toContain("-map 0:a:0");
    expect(
      args.some(
        (a) =>
          a.startsWith("silencedetect=") &&
          a.endsWith("ametadata=mode=print:file='/tmp/x.silences'"),
      ),
    ).toBe(true);
  });

  test("音だけなら映像をデコードしない", () => {
    const args = scanOutputs({ video: false, audio: true }, files);
    expect(args.some((a) => a.includes("scdet"))).toBe(false);
    expect(args).not.toContain("pipe:1");
  });

  test("ロゴの枠だけ読み直すときは音を読まない", () => {
    const args = scanOutputs(
      {
        video: true,
        audio: false,
        logo: { filter: "crop=10:10:0:0", size: 100, onFrame: () => {} },
      },
      files,
    );
    expect(args.some((a) => a.startsWith("silencedetect="))).toBe(false);
  });
});

describe("読み取り", () => {
  test("書き出しを読んで片付ける。ロゴの枠は塊の境目に関わらずコマごとに渡す", () => {
    const frames: number[] = [];
    const reader = scanReader({
      video: true,
      audio: true,
      logo: {
        filter: "crop=2:2:0:0",
        size: 4,
        onFrame: (_f, i) => frames.push(i),
      },
    });
    const cuts = /file='([^']+\/cuts)'/.exec(reader.outputs.join(" "))![1]!;
    const silences = /file='([^']+\/silences)'/.exec(
      reader.outputs.join(" "),
    )![1]!;
    writeFileSync(
      cuts,
      "frame:0 pts:0 pts_time:0.5\nlavfi.scd.score=1\nframe:1 pts:1 pts_time:0.533\nlavfi.scd.score=30\n",
    );
    writeFileSync(
      silences,
      "frame:1 pts:1 pts_time:1\nlavfi.silence_start=1\n",
    );
    reader.onStdout?.(new Uint8Array(6));
    reader.onStdout?.(new Uint8Array(2));
    expect(
      reader.line(
        "  Duration: 00:10:00.00, start: 1.400000, bitrate: 15000 kb/s",
      ),
    ).toBe(true);
    const found = reader.result(0, "", 599.5);
    expect(found.times).toEqual([0.5, 0.533]);
    expect(found.cuts).toEqual([1, 30]);
    expect(found.silences).toEqual([{ start: 1, end: 599.5 }]);
    expect(found.logoFrames).toBe(2);
    expect(frames).toEqual([0, 1]);
    expect(found.duration).toBe(600);
    // 一時フォルダごと片付ける
    expect(existsSync(dirname(cuts))).toBe(false);
  });
});

/**
 * 書き出しのパスはフィルタの引数に入る。Windows の一時フォルダ (`C:\Windows\Temp\…`) は `:` と `\` で崩れ、
 * CM 検出が毎回「読み込みに失敗しました」になっていた (#2816)。本物の ffmpeg 7.1 で、下の形のパスに書き出せることを確かめた
 */
describe("フィルタの引数に入れるパス", () => {
  test("Windows のパスは / にして : をエスケープし、' で囲む", () => {
    expect(filterPath("C:\\Windows\\Temp\\denpa-scan-jmsQ9b\\cuts")).toBe(
      "'C\\:/Windows/Temp/denpa-scan-jmsQ9b/cuts'",
    );
  });

  test("' は引数の中でエスケープし、囲みをいったん閉じて挟む。, [ ] ; は囲みの中ならそのまま", () => {
    expect(filterPath("/tmp/C:x y'z,[a];b/cuts")).toBe(
      "'/tmp/C\\:x y\\'\\''z,[a];b/cuts'",
    );
  });
});

/**
 * **出力の引数を丸ごと固める。** 偽 ffmpeg (`tests/fake/ffmpeg.sh`) とテスト (`tests/e2e/26-hwenc-hevc.spec.ts`) は引数の形を見ているので、
 * 置き場を移すときも 1 字も変えない。期待値はそのとき触らない
 */
describe("出力の引数", () => {
  const logo = { filter: "crop=10:10:0:0", size: 100, onFrame: () => {} };
  const places = [
    {
      name: "Linux のパス",
      files: { cuts: "/tmp/x/cuts", silences: "/tmp/x/silences" },
      cuts: "file='/tmp/x/cuts'",
      silences: "file='/tmp/x/silences'",
    },
    {
      name: "Windows のパス",
      files: {
        cuts: "C:\\Windows\\Temp\\denpa-scan-jmsQ9b\\cuts",
        silences: "C:\\Windows\\Temp\\denpa-scan-jmsQ9b\\silences",
      },
      cuts: "file='C\\:/Windows/Temp/denpa-scan-jmsQ9b/cuts'",
      silences: "file='C\\:/Windows/Temp/denpa-scan-jmsQ9b/silences'",
    },
  ];
  for (const place of places) {
    const head = ["-an", "-sn", "-dn", "-fps_mode", "passthrough", "-vf"];
    const cuts = `scdet=threshold=100,metadata=mode=print:key=lavfi.scd.score:${place.cuts}`;
    const audio = [
      "-map",
      "0:a:0",
      "-af",
      `silencedetect=noise=0.00152587890625:d=0.15,ametadata=mode=print:${place.silences}`,
      "-f",
      "null",
      "-",
    ];
    const cases = [
      {
        name: "映像・ロゴ・音",
        want: { video: true, logo, audio: true },
        args: [
          ...head,
          `${cuts},crop=10:10:0:0,format=gray`,
          "-f",
          "rawvideo",
          "pipe:1",
          ...audio,
        ],
      },
      {
        name: "映像・ロゴ",
        want: { video: true, logo, audio: false },
        args: [
          ...head,
          `${cuts},crop=10:10:0:0,format=gray`,
          "-f",
          "rawvideo",
          "pipe:1",
        ],
      },
      {
        name: "映像・音",
        want: { video: true, audio: true },
        args: [...head, cuts, "-f", "null", "-", ...audio],
      },
      {
        name: "映像だけ",
        want: { video: true, logo: null, audio: false },
        args: [...head, cuts, "-f", "null", "-"],
      },
      { name: "音だけ", want: { video: false, audio: true }, args: audio },
      {
        name: "どちらも読まない",
        want: { video: false, audio: false },
        args: [],
      },
    ];
    for (const c of cases)
      test(`${place.name}: ${c.name}`, () => {
        expect(scanOutputs(c.want, place.files)).toEqual(c.args);
      });
  }
});

describe("読み取りの約束", () => {
  /** 書き出しの置き場を取り出して、切れ目を書く */
  function withCuts(reader: { outputs: string[] }, text: string): string {
    const cuts = /file='([^']+\/cuts)'/.exec(reader.outputs.join(" "))![1]!;
    writeFileSync(cuts, text);
    return cuts;
  }

  test("2 回目の result は 1 回目と同じものを返す (一時フォルダはもう無い)", () => {
    const reader = scanReader({ video: true, audio: false });
    withCuts(reader, "frame:0 pts:0 pts_time:0.5\nlavfi.scd.score=1\n");
    const first = reader.result(0, "");
    expect(first.times).toEqual([0.5]);
    expect(reader.result(1, "x")).toBe(first);
  });

  test("映像も音も読まないなら、一時フォルダを作る前に投げる", () => {
    expect(() => scanReader({ video: false, audio: false })).toThrow(
      RangeError,
    );
  });

  test("一時フォルダは dir の下に作る。音声は audioStream で選べる", () => {
    const parent = mkdtempSync(join(tmpdir(), "cm-scan-dir-"));
    try {
      const reader = scanReader(
        { video: false, audio: true },
        { dir: parent, audioStream: "0:a:1" },
      );
      expect(reader.outputs.slice(0, 2)).toEqual(["-map", "0:a:1"]);
      expect(readdirSync(parent)).toHaveLength(1);
      reader.result(0, "");
      expect(readdirSync(parent)).toEqual([]);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("読めなかった行は warnings に出す。読み切れなかった回は出さない", () => {
    const text = [
      "frame:0 pts:0 pts_time:0.5",
      "lavfi.scd.score=1",
      "frame:1 pts:NOPTS pts_time:NOPTS",
      "lavfi.scd.score=2",
      "lavfi.scd.score=3",
      "",
    ].join("\n");
    const ok = scanReader({ video: true, audio: false });
    withCuts(ok, text);
    const found = ok.result(0, "");
    expect(found.times).toEqual([0.5]);
    expect(found.warnings).toEqual([
      "時刻の無いコマが 1 コマありました (材料に入れていない)",
      "コマの行の無い切れ目の点が 1 個ありました",
    ]);

    const empty = scanReader({ video: true, audio: false });
    expect(empty.result(0, "").warnings).toEqual([
      "場面の切れ目の書き出しを 1 コマも読めませんでした",
    ]);
    const failed = scanReader({ video: true, audio: false });
    expect(failed.result(1, "").warnings).toEqual([]);
  });
});

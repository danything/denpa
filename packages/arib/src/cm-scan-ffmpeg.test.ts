import { afterAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { concatBytes } from "./bytes.js";
import { type ScanLogo, type ScanReader, scanReader } from "./cm-scan.js";
import { bandHeight } from "./logo-detect.js";
import { cropFilter, learnReader } from "./logo-scan.js";
import { PID_PAT } from "./psi.js";
import {
  AUDIO_TICKS,
  FRAME_TICKS,
  mpeg2Frame,
  packetizePes,
  pes,
  silentAac,
} from "./synth-av.js";
import { packetize, patSection, programMap } from "./synth.js";

/**
 * **本物の ffmpeg に `scanReader` と `learnReader` の引数を渡して読む。** 引数の形と書き出しの読み方が、組んだ ffmpeg で通るかを見る
 * (ffmpeg を上げて `metadata` の書き出しの形が変わったら、ここが落ちる)。
 *
 * ffmpeg の無い所 (CI の単体テスト・開発のコンテナ) では外れる。denpa のイメージの中では `.github/image-smoke.sh` が
 * `FFMPEG` にイメージの ffmpeg を入れて回す
 */
const ffmpeg = process.env["FFMPEG"] ?? Bun.which("ffmpeg");

const root = mkdtempSync(join(tmpdir(), "cm-scan-ffmpeg-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const SERVICE = 1024;
const PMT_PID = 0x1f0;
const VIDEO_PID = 0x100;
const AUDIO_PID = 0x110;
const BASE = 10 * 90_000;
/** 作る録画のコマ数 (29.97 コマ/秒で 3 秒) */
const FRAMES = 90;

/** 放送と同じ形の録画 (MPEG-2 の映像と、無音の AAC) */
function recording(): Uint8Array {
  const counters = new Map<number, number>();
  const out: Uint8Array[] = [];
  const put = (pid: number, data: Uint8Array, pcr: number | null = null) => {
    const { packets, counter } = packetizePes(
      pid,
      data,
      counters.get(pid) ?? 0,
      pcr,
    );
    counters.set(pid, counter);
    out.push(packets);
  };
  let audioAt = 0;
  for (let n = 0; n < FRAMES; n++) {
    const at = n * FRAME_TICKS;
    if (n % 3 === 0) {
      out.push(packetize(PID_PAT, patSection([[SERVICE, PMT_PID]])));
      out.push(
        packetize(
          PMT_PID,
          programMap(SERVICE, VIDEO_PID, [
            [0x02, VIDEO_PID],
            [0x0f, AUDIO_PID],
          ]),
        ),
      );
    }
    put(VIDEO_PID, pes(0xe0, BASE + at, mpeg2Frame(n)), BASE + at - 9_000);
    for (; audioAt <= at; audioAt += AUDIO_TICKS)
      put(AUDIO_PID, pes(0xc0, BASE + audioAt, silentAac()));
  }
  return concatBytes(out);
}

/** ffmpeg を起動して、出力を読み取りに渡す */
function read(input: string[], reader: ScanReader) {
  return new Promise<ReturnType<ScanReader["result"]>>((resolve) => {
    const child = spawn(
      ffmpeg!,
      ["-hide_banner", "-nostdin", "-v", "info", ...input, ...reader.outputs],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    child.stdout.on("data", (chunk: Uint8Array) => reader.onStdout?.(chunk));
    let rest = "";
    const tail: string[] = [];
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text: string) => {
      const lines = (rest + text).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        if (reader.line(line)) continue;
        tail.push(line);
        if (tail.length > 20) tail.shift();
      }
    });
    child.on("close", (code) =>
      resolve(reader.result(code ?? -1, tail.join("\n"))),
    );
  });
}

test.skipIf(ffmpeg === null)(
  "放送と同じ形の録画: コマごとに時刻と点があり、無音は先頭から尺まで 1 つ、ロゴの枠はコマと同じ数",
  async () => {
    const input = join(root, "in.ts");
    writeFileSync(input, recording());
    const frames: number[] = [];
    const rect = { x: 192, y: 8, width: 48, height: 24 };
    const logo: ScanLogo = {
      filter: cropFilter(rect, { width: 256, height: 144, duration: 3 }),
      size: rect.width * rect.height,
      onFrame: (frame, index) => {
        expect(frame).toHaveLength(rect.width * rect.height);
        frames.push(index);
      },
    };
    // 空白や , を含むフォルダの下にも書き出せる (フィルタの引数のエスケープ)
    const dir = join(root, "a b,c");
    mkdirSync(dir);
    const found = await read(
      ["-i", input],
      scanReader({ video: true, logo, audio: true }, { dir }),
    );
    expect(found.code, found.stderr).toBe(0);
    expect(found.warnings).toEqual([]);
    expect(found.times).toHaveLength(FRAMES);
    expect(found.cuts).toHaveLength(FRAMES);
    for (const cut of found.cuts) expect(Number.isFinite(cut)).toBe(true);
    expect(found.logoFrames).toBe(found.times.length);
    expect(frames).toEqual(found.times.map((_, i) => i));
    expect(found.silences).toHaveLength(1);
    expect(found.silences[0]!.start).toBe(0);
    expect(found.silences[0]!.end).toBeCloseTo(found.duration, 0);
  },
);

test.skipIf(ffmpeg === null)(
  "音の鳴り続ける映像: 無音は無い。音声は 2 つめの入力から選べる",
  async () => {
    const found = await read(
      [
        ..."-f lavfi -i testsrc2=size=320x180:rate=30:duration=2".split(" "),
        ..."-f lavfi -i sine=frequency=1000:duration=2".split(" "),
      ],
      scanReader({ video: true, audio: true }, { audioStream: "1:a:0" }),
    );
    expect(found.code, found.stderr).toBe(0);
    expect(found.warnings).toEqual([]);
    expect(found.times).toHaveLength(60);
    expect(found.silences).toEqual([]);
  },
);

test.skipIf(ffmpeg === null)(
  "ロゴを覚える引数: キーフレームを散らして抜き、上下の範囲を縦に並べた白黒のコマを出す",
  async () => {
    const input = join(root, "learn.ts");
    writeFileSync(input, recording());
    const video = { width: 256, height: 144, duration: 3 };
    const reader = learnReader(video);
    let bytes = 0;
    const code = await new Promise<number>((resolve) => {
      const child = spawn(
        ffmpeg!,
        [
          "-hide_banner",
          "-nostdin",
          "-v",
          "error",
          ...reader.args.input,
          "-i",
          input,
          ...reader.args.output,
        ],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      child.stdout.on("data", (chunk: Uint8Array) => {
        bytes += chunk.length;
        reader.onStdout(chunk);
      });
      child.on("close", (exit) => resolve(exit ?? -1));
    });
    expect(code).toBe(0);
    // 0.5 秒おきに 3 秒ぶん (6 コマほど)
    const frame = video.width * bandHeight(video.height) * 2;
    expect(bytes).toBeGreaterThanOrEqual(frame * 2);
    expect(bytes % frame).toBe(0);
    const learned = reader.result();
    if (learned !== "no-area") expect(learned.frameWidth).toBe(video.width);
  },
);

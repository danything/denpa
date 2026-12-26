import { createHash } from "node:crypto";
import { mkdirSync, renameSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { SpeechToken } from "#lib/speech-lines.js";

import { config } from "./config";
import { ASR_MEMORY, memoryHalf } from "./encode-memory";
import { removeIfExists } from "./fsx";
import { usableCores } from "./measure-store";
import { chunks, endInput, lines, lowerPriority, run } from "./stream";

/**
 * **音声を文字にする子プロセス (`denpa-asr`。asr/main.cpp) と、そのモデル。** 使うのは `generated-captions.ts` だけ。
 *
 * モデルはイメージに入れず、設定をオンにしたときに Hugging Face から取得して `DENPA_DB` の隣の `models/` に置く。
 * 録画の音声と文字は外に送らない
 */

/** haas-ja-v1.5 (Apache-2.0) の 4 bit。中身が変わらないよう、コミットと sha256 で固定する */
export const MODEL = {
  name: "haas-ja-v1.5-q4_k.gguf",
  url: "https://huggingface.co/third-intelligence/Haas-ja-v1.5-GGUF/resolve/eee41edbda83f73f995d07d05a6e4444dbb32255/haas-ja-v1.5-q4_k.gguf",
  size: 360_813_344,
  sha256: "fe234ae245c963b980c11db1a4f77bac202442d73224baa2846b5e2748f1a820",
};

/** モデルの置き場。テストは `config.dbPath` を差し替えるので、呼ばれるたびに組み立てる */
export function modelPath(): string {
  return join(dirname(config.dbPath), "models", MODEL.name);
}

/** 取得し終えたモデルがあるか。中身は取得したときに sha256 で確かめてある */
export function modelReady(model = MODEL): boolean {
  try {
    return statSync(modelPath()).size === model.size;
  } catch {
    return false;
  }
}

/** モデルを消す (設定をオフにした)。書きかけも */
export function removeModel(): void {
  removeIfExists(modelPath());
  removeIfExists(`${modelPath()}.part`);
}

/** 読めないまま待つ時間 (ms)。応答が途切れた取得を止める */
const STALL = 60_000;

/**
 * モデルを取得する。`.part` に書き、大きさと sha256 が合ってから名前を変える。失敗したら書きかけを消して例外。
 * `progress` には取得したバイト数を渡す
 */
export async function downloadModel(
  signal: AbortSignal,
  progress: (bytes: number) => void,
  model = MODEL,
): Promise<void> {
  const path = modelPath();
  const part = `${path}.part`;
  mkdirSync(dirname(path), { recursive: true });
  const stalled = new AbortController();
  const stop = AbortSignal.any([signal, stalled.signal]);
  let timer = setTimeout(() => stalled.abort(), STALL);
  const file = await open(part, "w");
  try {
    const response = await fetch(model.url, { signal: stop });
    if (!response.ok || response.body === null)
      throw new Error(`HTTP ${response.status}`);
    const hash = createHash("sha256");
    let got = 0;
    for await (const chunk of chunks(response.body)) {
      stop.throwIfAborted();
      clearTimeout(timer);
      timer = setTimeout(() => stalled.abort(), STALL);
      got += chunk.length;
      if (got > model.size) break;
      hash.update(chunk);
      await file.writeFile(chunk);
      progress(got);
    }
    stop.throwIfAborted();
    if (got !== model.size || hash.digest("hex") !== model.sha256)
      throw new Error("取得したモデルの中身が違います");
    await file.close();
    // 閉じている間にオフにされたら、置かない
    stop.throwIfAborted();
    renameSync(part, path);
  } catch (error) {
    await file.close().catch(() => undefined);
    removeIfExists(part);
    throw stalled.signal.aborted && !signal.aborted
      ? new Error("モデルの取得が途中で止まりました")
      : error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * この機械で動かせるか。`denpa-asr` が無い (Windows・Mac・開発環境)、CPU に要る命令が無い、
 * メモリの半分が見積もりに足りない、のどれかなら false
 */
export async function asrAvailable(): Promise<boolean> {
  if (memoryHalf() < ASR_MEMORY) return false;
  return (await run([config.asr, "--check"], { timeoutMs: 10_000 })).code === 0;
}

/** 文字起こしの結果。`silent` は音声が 1 本も無い */
export type AsrResult =
  | { kind: "tokens"; tokens: SpeechToken[] }
  | { kind: "silent" }
  | { kind: "failed"; reason: string };

/** 2 つ目の ffmpeg。欠けた所と先頭の遅れを無音で埋めた 16 kHz・モノラルの PCM にする */
const FILL = [
  "-v",
  "error",
  "-copyts",
  "-f",
  "matroska",
  "-i",
  "pipe:0",
  "-map",
  "0:a:0",
  "-af",
  "aresample=async=1:first_pts=0",
  "-c:a",
  "pcm_s16le",
  "-f",
  "s16le",
  "pipe:1",
];

/** ffmpeg の「その音声は無い」 */
const NO_AUDIO = /matches no streams/;

/**
 * **音声を文字にする。** `argv` は 16 kHz・モノラルの PCM を Matroska で標準出力に書く ffmpeg の引数 (`playback.speechInput`)。
 *
 * ffmpeg を 2 つに分けるのは、音声の構成が途中で変わる録画 (2ch の番組のあとに 5.1ch) のため。ffmpeg は変わった所でフィルタを
 * 作り直し、`first_pts=0` の無音をもう 1 度先頭から入れる (30 秒の所で変わる TS で、後ろが 30 秒ずれた)。
 * 1 つ目で形式をそろえてから、2 つ目で無音を埋める
 */
export async function transcribe(
  argv: string[],
  signal: AbortSignal,
): Promise<AsrResult> {
  if (signal.aborted) return { kind: "failed", reason: "中止されました" };
  const threads = Math.max(1, Math.floor(usableCores() / 2));
  const started: Bun.Subprocess<"pipe" | "ignore", "pipe", "pipe">[] = [];
  const kill = (): void => {
    for (const proc of started) proc.kill("SIGKILL");
  };
  const spawn = (args: string[], stdin: "pipe" | "ignore") => {
    const proc = Bun.spawn(args, { stdin, stdout: "pipe", stderr: "pipe" });
    started.push(proc);
    lowerPriority(proc.pid);
    return { proc, log: new Response(proc.stderr).text().catch(() => "") };
  };
  signal.addEventListener("abort", kill, { once: true });
  try {
    const decode = spawn([config.ffmpeg, ...argv], "ignore");
    const fill = spawn([config.ffmpeg, ...FILL], "pipe");
    const asr = spawn(
      [config.asr, "-m", modelPath(), "-t", String(threads)],
      "pipe",
    );
    const pumps = [pump(decode.proc, fill.proc), pump(fill.proc, asr.proc)];
    const tokens: SpeechToken[] = [];
    for await (const line of lines(asr.proc.stdout)) {
      if (line === "") continue;
      tokens.push(...(JSON.parse(line) as { tokens: SpeechToken[] }).tokens);
    }
    await Promise.all(pumps);
    // 手前から見る。1 つ目が失敗すると、後ろの 2 つも空の入力で失敗するため
    for (const [name, { proc, log }] of [
      ["ffmpeg", decode],
      ["ffmpeg", fill],
      ["denpa-asr", asr],
    ] as const) {
      const code = await proc.exited;
      if (code === 0) continue;
      const text = (await log).trim();
      if (NO_AUDIO.test(text)) return { kind: "silent" };
      return {
        kind: "failed",
        reason: `${name} が終了コード ${code} で終わりました: ${text.split("\n").at(-1) ?? ""}`,
      };
    }
    return { kind: "tokens", tokens };
  } catch (error) {
    return { kind: "failed", reason: String(error) };
  } finally {
    signal.removeEventListener("abort", kill);
    kill();
  }
}

/** 前の子プロセスの標準出力を、次の標準入力へ。書けたことを待つので、次が詰まれば読むのも止まる */
async function pump(
  from: { stdout: ReadableStream<Uint8Array> },
  to: { stdin: unknown },
): Promise<void> {
  const sink = to.stdin as import("bun").FileSink;
  try {
    for await (const chunk of chunks(from.stdout)) {
      await sink.write(chunk);
      await sink.flush();
    }
  } catch {
    // 次が先に終わった。理由は終了コードと標準エラーで見る
  } finally {
    endInput(to);
  }
}

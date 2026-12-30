/**
 * **エンコーダを測る。** エンコーダごとに、同じ素材 (`measure-material.ts`) で速さ・CPU の使い方・メモリ・大きさ・画質 (XPSNR) を測り、
 * 表 `encode_measurements` に置く。考え方は docs/encode.md「エンコーダを測る」。
 *
 * - **測るもの。** 録画の引数で svt-av1・x264 と、起動時の試しのエンコードが通った GPU のエンコーダ (デバイス × コーデック)。
 *   ライブの段 0 の引数で x264 と GPU のエンコーダ。ライブのソフトウェアの AV1 (SVT-AV1) と H.265 (x265) は段 0〜3 の引数で測る
 *   (段ごとに測るもの。下)。
 *   引数はエンコードする関数 (`encoder.videoArgs`・`live.videoArgs`) で作る
 * - **ffmpeg は 2 回に分ける。** 1 回目はエンコードだけをして `-benchmark` から速さ・CPU・メモリを、出力から大きさを取る。
 *   2 回目で出力と元を xpsnr で比べる。元にはエンコードと同じ前処理を通す (`encoder.encodeSteps`)。同じ ffmpeg で比べると、
 *   デコードと xpsnr の計算が速さに入るため
 * - **並べられる本数。** GPU のデバイスごとと x264 で、ライブの段 0 の引数の変換を 1 本ずつ増やし、どれかが実時間を割る手前の本数
 *   (8 本まで。`measure-read.parallelNext`)
 * - **いつ測るか。** 機材の組み合わせ (`measure-read.rigKey`) の結果が無いとき。起動して組み合わせが変わっていれば、取っておいた素材ですぐ測り直す。
 *   失敗したものは 1 日あけて測り直す。決まった間隔では測らない。`requestMeasure` で全部を測り直す
 * - **邪魔しない。** 録画のエンコードの枠の外で、1 つずつ nice 19 で動かす (並べられる本数だけは 8 本まで同時)。ほかのジョブは止めず、待たせもしない。
 *   始めてよいか・止めるかは `measure-read.measureGate`・`measureAbort`。ほかと並んで測った速さと CPU には印 (`busy`) を付け、
 *   録画のエンコードも変換も無いときに速さと CPU だけを測り直して印を外す
 * - **段ごとに測るもの** (ライブのソフトウェアの AV1・H.265)。軽い段から 1 つずつ、録画のエンコードも変換も無いときだけ測り、
 *   画質は比べない。最初の出力から素材の長さ ÷ 1.25 (`SOFTWARE_LIVE_SPEED`) を過ぎたら止め、間に合わない (`unfit`) と書く。
 *   間に合わないと分かったら、それより重い段は測らずに `unfit` を書く (`measure-read.dueTasks`)。ffmpeg にエンコーダが無ければ
 *   ffmpeg を実行せずに `unfit` を書く。並べられる本数は測らない
 *
 * 測った結果は録画とライブのエンコーダの選び方 (`encode-choice.ts`) と、同時に動かす本数 (`encode-room.ts`・`transcode.ts`) が読む
 */

import { existsSync, statSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { basename, join } from "node:path";

import { and, desc, eq, max, ne } from "drizzle-orm";

import {
  HW_CODECS,
  HW_SOFTWARE,
  type HwCodec,
  type HwKind,
  SOFTWARE_CODECS,
} from "../hw";
import type { Rung } from "../rungs";
import { probeVideo } from "./cm";
import { config } from "./config";
import { now, orm } from "./db";
import {
  conversionsInUse,
  type Held,
  holdUse,
  liveRssInUse,
} from "./device-use";
import {
  largestRss,
  memoryHalf,
  recordHalf,
  asrInUse,
  recordRss,
  setMeasuring,
  transcodeRss,
} from "./encode-memory";
import { ENCODE_DEFAULT, recordBudget } from "./encode-room";
import {
  deinterlace,
  encodeSlotsInUse,
  encodeSteps,
  failureReason,
  measureSmoothMotion,
  squarePixels,
  squareSize,
  videoArgs as recordVideoArgs,
} from "./encoder";
import { emit } from "./events";
import { removeIfExists } from "./fsx";
import { hwChain, type HwDevice, hwReady, liveHw, nvencBusy } from "./hwenc";
import { videoArgs as liveVideoArgs } from "./live";
import {
  hasMaterial,
  materialPath,
  MEASURE_POINTS,
  measureDir,
} from "./measure-material";
import {
  CONVERSION_QUIET,
  deviceIdentity,
  type DueTask,
  dueTasks,
  type GateInput,
  type GateWait,
  LADDER_ENCODERS,
  LADDER_RUNGS,
  measureAbort,
  measureGate,
  type MeasureKind,
  parallelNext,
  parseBenchmark,
  parseXpsnr,
  rigKey,
  SOFTWARE_LIVE_SPEED,
} from "./measure-read";
import {
  type BlockedOn,
  type MeasureSignal,
  onMeasureSignal,
  setMeasureYield,
  sinceConversionEnd,
} from "./measure-signals";
import {
  cpuIdentity,
  hasEncoder,
  parseEncoders,
  readLink,
  readText,
  setEncoders,
  setMeasureRig,
  usableCores,
} from "./measure-store";
import { encodeMeasurements } from "./schema";
import { run } from "./stream";

/** 並べる本数の上限 (`scripts/rung-bench.ts` と同じ) */
const PARALLEL_MOST = 8;
/** 失敗したものを測り直すまでの間 (ms) */
const RETRY_AFTER = 24 * 60 * 60_000;
/** 測る ffmpeg 1 本に待つ上限 (ms)。60 秒の素材を遅い機材の svt-av1 でエンコードしても収まる長さ */
const MEASURE_TIMEOUT = 30 * 60_000;
/** 測るものが無いかを見直す間隔 (ms)。ジョブの終わり・変換の終わり・素材の切り出しでも見直す */
const TICK = 60_000;
/** 測っている間に、止めるかを見直す間隔 (ms)。2 本目のコーデックが枠を取ったときのように、合図の無い変化を見つける */
const WATCH = 2_000;

const LADDER_CODECS = Object.keys(
  LADDER_ENCODERS,
) as (keyof typeof LADDER_ENCODERS)[];

/** 測るエンコーダ 1 つ */
interface Candidate {
  purpose: "record" | "live";
  codec: HwCodec;
  /** `software` か、GPU のデバイスの path */
  encoder: string;
  kind: HwKind | "software";
  identity: string;
  /** ライブの段。録画は 0 */
  rung: Rung;
  /** 段ごとに測るライブのソフトウェアの AV1・H.265 (`measure-read.DueCandidate`) */
  ladder: boolean;
  /** 素材ごとの映像の引数。`input` は `-i` より前、`encoder` は `-c:v` から */
  video: (material: Material) => {
    input: string[];
    filter: string;
    encoder: string[];
  };
  /** 比べる元に通す前処理 */
  reference: (material: Material) => string[];
}

/** 素材 1 つ。大きさとコマ数は録画のエンコードと同じ決め方 (`encoder.squareSize`・`measureSmoothMotion`) */
interface Material {
  point: number;
  path: string;
  duration: number;
  smooth: boolean;
  height: number;
  size: { width: number; height: number } | undefined;
}

/** 1 回ぶんの測る仕事 */
type Task = DueTask<Candidate>;

type Row = typeof encodeMeasurements.$inferSelect;

/** 測っている仕事。止める合図をここへ送る */
interface Current {
  task: Task;
  kind: MeasureKind;
  /** いま GPU を使っているか (xpsnr の回は CPU だけ) */
  gpu: boolean;
  controller: AbortController;
  /** 始めてから一度でも、ほかの録画のエンコードか変換と並んだか */
  busy: boolean;
  /** 測っている GPU のデバイス (ソフトウェアは null) */
  device: string | null;
  /** GPU を使っている間、そのデバイスに数えたもの (`device-use.holdUse` の `measure`) */
  use: Held | null;
}

let started = false;
/** いまの機材の組み合わせ。GPU を確かめ終わるまでは null */
let rig: string | null = null;
let candidates: Candidate[] = [];
/** `requestMeasure` を押した時刻。これより前の行は測り直す */
let requestedAt = 0;
let stepping: Promise<void> | null = null;
let current: Current | null = null;
/** 待っている理由 (`measureStatus`) */
let waiting: GateWait | "material" | null = null;
/** 待っているのが段ごとに測るソフトウェアの AV1・H.265 か (`measureStatus`。画面の文を分ける) */
let waitingSoftware = false;
/** 待っているのが GPU のエンコーダか (`measureStatus`。ほかはソフトウェアの x264・SVT-AV1 と、並べられる本数) */
let waitingGpu = false;
/** 古い組み合わせの行を消したか (組み合わせが変わるたびに 1 回) */
let pruned: string | null = null;
/** 読んだ素材と、そのときの更新時刻。素材を切り出し直したら読み直す */
const materials = new Map<number, { material: Material; mtime: number }>();

/** 録画の引数で測るエンコーダ。GPU はデバイスごとに、試しのエンコードが通った最初の方式 */
function recordCandidate(
  codec: HwCodec,
  device: HwDevice | null,
): Candidate | null {
  const way = device === null ? null : (hwChain(codec, 0, [device])[0] ?? null);
  if (device !== null && way === null) return null;
  return {
    purpose: "record",
    codec,
    encoder: device?.path ?? HW_SOFTWARE,
    kind: way?.kind ?? "software",
    identity: device === null ? "" : identityOf(device),
    rung: 0,
    ladder: false,
    video: (m) => {
      const v = recordVideoArgs(
        codec,
        m.smooth,
        squarePixels(m.size),
        way,
        m.height,
      );
      return {
        input: v.device,
        filter: v.filter,
        encoder: ["-c:v", ...v.encoder],
      };
    },
    reference: (m) => [
      ...encodeSteps(m.smooth, squarePixels(m.size)),
      ...COMPARED,
    ],
  };
}

/** ライブの引数で測るエンコーダ。GPU は `liveHw` と同じ選び方 (デコードから GPU で通せればそれ)。`rung` は段 (ソフトウェアの AV1・H.265 だけ 1〜3 も測る) */
function liveCandidate(
  codec: HwCodec,
  device: HwDevice | null,
  rung: Rung = 0,
): Candidate | null {
  const hw = device === null ? null : liveHw(codec, 0, [device]);
  if (device !== null && hw === null) return null;
  const ladder = device === null && codec !== "h264";
  return {
    purpose: "live",
    codec,
    encoder: device?.path ?? HW_SOFTWARE,
    kind: hw?.way.kind ?? "software",
    identity: device === null ? (ladder ? cpuName() : "") : identityOf(device),
    rung,
    ladder,
    video: () => {
      const v = liveVideoArgs(codec, hw, true, rung);
      // コマ数の上限はライブと同じ (`live.encodeArgs`)
      return {
        input: v.input,
        filter: v.filter,
        encoder: ["-fpsmax", "60000/1001", ...v.encoder],
      };
    },
    /*
     * ライブは引き伸ばさず、60 コマで出す (`live.videoArgs`)。デコードから GPU で通す方式 (`hw.full`) も段 0 はフィールドごとに 1 コマ
     * (`rate=field`) で出すので、コマは元と 1 対 1 で並ぶ。XPSNR には GPU のインタレ解除と bwdif の違いも入る
     */
    reference: () => [deinterlace(true), ...COMPARED],
  };
}

/** CPU の型番と使えるコアの数 (段ごとに測る行の `identity`。`measure-store.cpuIdentity`) */
function cpuName(): string {
  return cpuIdentity(cpus()[0]?.model ?? "", usableCores());
}

function identityOf(device: HwDevice): string {
  return deviceIdentity(device, readText, readLink);
}

/** 測るエンコーダを並べる。ソフトウェアが先 */
function listCandidates(devices: HwDevice[]): Candidate[] {
  const found: (Candidate | null)[] = [
    ...SOFTWARE_CODECS.map((codec) => recordCandidate(codec, null)),
    ...devices.flatMap((device) =>
      HW_CODECS.map((codec) => recordCandidate(codec, device)),
    ),
    liveCandidate("h264", null),
    // ソフトウェアの AV1・H.265 は段ごとに、ffmpeg のエンコーダの一覧にかかわらず並べる (組み合わせの印を一覧に左右させないため。
    // 一覧に無いものは測らずに `unfit` の行を書く)
    ...LADDER_CODECS.flatMap((codec) =>
      LADDER_RUNGS.map((rung) => liveCandidate(codec, null, rung)),
    ),
    ...devices.flatMap((device) =>
      HW_CODECS.map((codec) => liveCandidate(codec, device)),
    ),
  ];
  return found.filter((c): c is Candidate => c !== null);
}

/**
 * 並べられる本数を測るエンコーダ。x264 と、GPU のデバイスごとにライブの H.264 (無ければ最初に通ったコーデック)
 */
function parallelCandidates(): Candidate[] {
  const live = candidates.filter((c) => c.purpose === "live" && !c.ladder);
  const devices = [...new Set(live.map((c) => c.encoder))];
  return devices.flatMap((encoder) => {
    const own = live.filter((c) => c.encoder === encoder);
    const pick = own.find((c) => c.codec === "h264") ?? own[0];
    return pick === undefined ? [] : [pick];
  });
}

/** 組み合わせの印に入れる、引数の見本 (1080i の放送を 60 コマ・1920x1080 に引き伸ばす) */
const SAMPLE: Material = {
  point: 0,
  path: "",
  duration: 60,
  smooth: true,
  height: 1080,
  size: { width: 1920, height: 1080 },
};

/** `ffmpeg -encoders` のエンコーダの名前。読めなければ null (その起動ではライブのソフトウェアの AV1・H.265 を使わない) */
async function readEncoders(): Promise<string[] | null> {
  try {
    const result = await run([config.ffmpeg, "-hide_banner", "-encoders"], {
      stdout: true,
    });
    if (result.code !== 0) return null;
    const names = parseEncoders(new TextDecoder().decode(result.stdout));
    return names.length === 0 ? null : names;
  } catch {
    return null;
  }
}

/** いまの機材の組み合わせを出す */
async function currentRig(devices: HwDevice[]): Promise<string> {
  const version = await run([config.ffmpeg, "-version"], { stdout: true });
  const ffmpeg =
    new TextDecoder().decode(version.stdout).split("\n")[0]?.trim() ?? "";
  return rigKey({
    cpu: cpus()[0]?.model ?? "",
    cores: usableCores(),
    devices: devices.map((d) => `${d.path} ${identityOf(d)}`),
    ffmpeg,
    args: [
      ...candidates.map((c) =>
        JSON.stringify([
          c.purpose,
          c.encoder,
          c.kind,
          c.codec,
          c.rung,
          c.video(SAMPLE),
          c.reference(SAMPLE),
        ]),
      ),
      /*
       * ffmpeg に無いと分かっている段ごとのエンコーダ。無いために書いた `unfit` の行は測り直さないので、`-version` の 1 行目が
       * 同じまま libx265 入りの ffmpeg に替えたときに測り直せるよう、印に入れる。一覧を読めなかったときは、あるものとして数える
       */
      JSON.stringify(
        Object.values(LADDER_ENCODERS).filter((e) => hasEncoder(e) === false),
      ),
    ],
  });
}

/** この組み合わせの行 */
function rowsOf(key: string): Row[] {
  return orm()
    .select()
    .from(encodeMeasurements)
    .where(eq(encodeMeasurements.rig, key))
    .all();
}

/**
 * **始めてよいか・止めるかの材料を、いまの様子から作る。** `device` は測る GPU のデバイス (ソフトウェアは null)。
 * GPU は、そのデバイスの変換だけを数える (ほかのデバイスの変換とはセッションを取り合わない)。空いている前提のものは全部を数える
 */
function gateInput(kind: MeasureKind, device: string | null): GateInput {
  const largest = largestRss();
  const transcode = transcodeRss();
  return {
    kind,
    gpu: device !== null,
    // 音声から字幕を作っている間も、空いている前提の測定は待つ
    encodes: encodeSlotsInUse() + (kind === "idle" && asrInUse() ? 1 : 0),
    conversions:
      kind === "one" && device !== null
        ? conversionsInUse(device)
        : conversionsInUse(),
    sinceConversion: sinceConversionEnd(),
    firstLimit: Math.min(
      config.encodeConcurrency ?? ENCODE_DEFAULT,
      ENCODE_DEFAULT,
    ),
    memory: {
      known: largest > 0,
      // 動いている録画のエンコードのピーク (読めないものは見積もり。`encoder.ts`)
      running: recordRss(),
      estimate: largest,
      // 録画のエンコードと測る ffmpeg に使ってよい量。半分から、その場の変換の下限 2 本ぶんと、段 0 を変換しているライブのぶんを先に引く
      budget: recordBudget({
        half: recordHalf(),
        transcode,
        measure: 0,
        lives: liveRssInUse(),
      }),
    },
  };
}

/** 測っている仕事を、いまの様子で止めるか見る。並んでいれば印を付ける */
function watchCurrent(): void {
  if (current === null || current.controller.signal.aborted) return;
  const input = gateInput(current.kind, current.gpu ? current.device : null);
  if (input.encodes > 0 || input.conversions > 0) current.busy = true;
  if (measureAbort(input)) current.controller.abort();
}

/** 素材の大きさとコマ数。素材の隣に書いておき、素材が変わらなければ読み直さない */
async function loadMaterial(
  point: number,
  signal: AbortSignal,
): Promise<Material | null> {
  const path = materialPath(point);
  let mtime: number;
  try {
    mtime = statSync(path).mtimeMs;
  } catch {
    return null;
  }
  const cached = materials.get(point);
  if (cached?.mtime === mtime) return cached.material;
  const note = `${path}.json`;
  const saved = readText(note);
  if (saved !== null) {
    try {
      const parsed = JSON.parse(saved) as Material & { mtime: number };
      if (parsed.mtime === mtime) {
        const material: Material = { ...parsed, path, point };
        materials.set(point, { material, mtime });
        return material;
      }
    } catch {
      // 壊れていれば測り直す
    }
  }
  const probed = await probeVideo(path);
  if (!Number.isFinite(probed.duration)) return null;
  const smooth = await measureSmoothMotion(path, probed.duration, signal);
  if (signal.aborted) return null;
  const material: Material = {
    point,
    path,
    duration: probed.duration,
    smooth,
    height: probed.height,
    size: squareSize(probed),
  };
  writeFileSync(note, JSON.stringify({ ...material, mtime }));
  materials.set(point, { material, mtime });
  return material;
}

/**
 * ffmpeg を 1 本動かして、`-benchmark` の値と出力の大きさ・最初の出力までの時間を取る。
 * `limit` (ms) を渡すと、最初の出力が届いてからその時間を過ぎたら止めて `timedOut` を立てる (段ごとに測るもの。間に合わないと分かるため)。
 * 起動と入力を開く時間は rtime に入らないので、最初の出力から数える。この止め方は `signal` (結果を捨てる止め方) と分ける
 */
async function encodeOnce(
  candidate: Candidate,
  material: Material,
  output: string | null,
  signal: AbortSignal,
  limit: number | null = null,
): Promise<{
  code: number;
  stderr: string;
  bench: ReturnType<typeof parseBenchmark>;
  bytes: number;
  latency: number | null;
  timedOut: boolean;
}> {
  const v = candidate.video(material);
  const bench: string[] = [];
  let bytes = 0;
  let latency: number | null = null;
  const timed = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const sink = output === null ? null : Bun.file(output).writer();
  const startedAt = performance.now();
  let result: Awaited<ReturnType<typeof run>>;
  try {
    result = await run(
      [
        config.ffmpeg,
        "-hide_banner",
        "-nostdin",
        "-nostats",
        "-benchmark",
        "-y",
        ...v.input,
        "-i",
        material.path,
        "-map",
        "0:v:0",
        "-an",
        "-sn",
        "-dn",
        ...(v.filter === "" ? [] : ["-vf", v.filter]),
        ...v.encoder,
        ...(output === null
          ? ["-f", "null", "-"]
          : ["-f", "matroska", "-flush_packets", "1", "pipe:1"]),
      ],
      {
        signal: AbortSignal.any([signal, timed.signal]),
        timeoutMs: MEASURE_TIMEOUT,
        lowPriority: true,
        onStderrLine: (line) => {
          if (line.includes("bench:")) bench.push(line);
        },
        ...(sink === null
          ? {}
          : {
              onStdout: (chunk: Uint8Array) => {
                /*
                 * 最初に届くのは Matroska の先頭 (EBML・トラック)。ffmpeg はエンコーダを開いたとき (最初のコマがエンコーダに届いたとき) に書く。
                 * 遅れはそこまでで、エンコーダの中で溜めるコマのぶんは入らない (docs/encode.md)
                 */
                if (latency === null) {
                  latency = performance.now() - startedAt;
                  if (limit !== null)
                    timer = setTimeout(() => timed.abort(), limit);
                }
                bytes += chunk.length;
                void sink.write(chunk);
              },
            }),
      },
    );
  } finally {
    if (timer !== null) clearTimeout(timer);
    // 失敗しても書き込み先を閉じる (閉じないと出力のファイルを消せない OS がある)
    await sink?.end();
  }
  return {
    code: result.code,
    stderr: result.stderr,
    bench: parseBenchmark(bench.join("\n")),
    bytes,
    latency,
    timedOut: timed.signal.aborted && !signal.aborted,
  };
}

/**
 * 比べる 2 つの映像の両方の最後に通すフィルタ。**時刻をコマの番号に替えて、同じ番号のコマどうしを比べる。**
 * xpsnr は時刻で組にするので、替えないと、Matroska がミリ秒に丸めた時刻のために 1 つ前のコマと比べることがあり、値が低く出る。
 * `settb` が無いと、入力ごとに時刻の単位が違って番号がそろわない
 */
const COMPARED = ["format=yuv420p", "settb=1/1", "setpts=N"];

/** 出力と元を xpsnr で比べる。元にはエンコードと同じ前処理を通す */
async function compare(
  candidate: Candidate,
  material: Material,
  output: string,
  signal: AbortSignal,
): Promise<{ xpsnr: number | null; stderr: string }> {
  const lines: string[] = [];
  const result = await run(
    [
      config.ffmpeg,
      "-hide_banner",
      "-nostdin",
      "-nostats",
      "-i",
      material.path,
      "-i",
      output,
      "-filter_complex",
      `[0:v:0]${candidate.reference(material).join(",")}[r];[1:v:0]${COMPARED.join(",")}[d];[r][d]xpsnr`,
      "-f",
      "null",
      "-",
    ],
    {
      signal,
      timeoutMs: MEASURE_TIMEOUT,
      lowPriority: true,
      onStderrLine: (line) => {
        if (line.includes("XPSNR")) lines.push(line);
      },
    },
  );
  return {
    xpsnr: result.code === 0 ? parseXpsnr(lines.join("\n")) : null,
    stderr: result.stderr,
  };
}

/** 測った 1 行を置く (同じ組み合わせ・用途・エンコーダ・コーデック・段・位置の行は置き換える) */
function save(
  task: Task,
  values: Partial<
    Pick<
      Row,
      | "speed"
      | "cores"
      | "cpu_seconds"
      | "maxrss"
      | "bytes"
      | "xpsnr"
      | "latency_ms"
      | "parallel"
      | "busy"
      | "error"
      | "unfit"
    >
  >,
  replace: boolean,
): void {
  if (rig === null) return;
  const { candidate } = task;
  const row = {
    rig,
    purpose:
      task.mode === "parallel" ? ("parallel" as const) : candidate.purpose,
    encoder: candidate.encoder,
    kind: candidate.kind,
    identity: candidate.identity,
    codec: candidate.codec,
    rung: candidate.rung,
    point: task.point,
    // 時計が「再測定」を押した時刻より前に戻っても、書いた行を古い行として測り直し続けない
    measured_at: Math.max(now(), requestedAt),
    ...(replace
      ? {
          speed: null,
          cores: null,
          cpu_seconds: null,
          maxrss: null,
          bytes: null,
          xpsnr: null,
          latency_ms: null,
          parallel: null,
          busy: false,
          error: null,
          unfit: false,
        }
      : {}),
    ...values,
  };
  orm()
    .insert(encodeMeasurements)
    .values(row)
    .onConflictDoUpdate({
      target: [
        encodeMeasurements.rig,
        encodeMeasurements.purpose,
        encodeMeasurements.encoder,
        encodeMeasurements.kind,
        encodeMeasurements.codec,
        encodeMeasurements.rung,
        encodeMeasurements.point,
      ],
      set: row,
    })
    .run();
}

/** 画面とログに出す、測るものの名前 */
function taskLabel(task: Task): string {
  const { candidate } = task;
  const what =
    task.mode === "parallel"
      ? "並べる本数"
      : candidate.ladder
        ? `ライブの段 ${candidate.rung}`
        : candidate.purpose === "live"
          ? "ライブ"
          : "録画";
  return `${candidate.encoder === HW_SOFTWARE ? "ソフトウェア" : `${basename(candidate.encoder)} の ${candidate.kind}`} (${candidate.codec}・${what}・${task.point} 秒の所)`;
}

function failed(task: Task, reason: string): void {
  console.warn(`[measure] ${taskLabel(task)} を測れませんでした: ${reason}`);
  // 速さと CPU だけの測り直し (`redo`) が失敗しても、前に測った大きさと画質は残す
  save(task, { error: reason }, task.mode !== "redo");
}

/** 段ごとに測るものを、間に合わないとして書く (値は持たない)。失敗ではないので測り直さない (`measure-read.dueTasks`) */
function unfit(task: Task, reason: string): void {
  console.log(`[measure] ${taskLabel(task)} は間に合いません: ${reason}`);
  save(task, { unfit: true }, true);
}

/** 1 本ずつ測る (`new`) か、印の付いた値の速さと CPU だけを測り直す (`redo`) */
async function measureOne(task: Task, material: Material): Promise<void> {
  const own = current!;
  const output = join(measureDir(), "measuring.mkv");
  try {
    const ladder = task.candidate.ladder;
    const encoded = await encodeOnce(
      task.candidate,
      material,
      output,
      own.controller.signal,
      ladder ? (material.duration / SOFTWARE_LIVE_SPEED) * 1000 : null,
    );
    if (own.controller.signal.aborted) return;
    const bench = encoded.bench;
    if (ladder && (bench === null || encoded.code !== 0)) {
      // 時間で止めたもの・ffmpeg にエンコーダが無いものは、失敗ではなく間に合わないとして書く (測り直さない)
      if (encoded.timedOut) return unfit(task, "時間内に終わりませんでした");
      if (encoded.stderr.includes("Unknown encoder"))
        return unfit(task, "ffmpeg にエンコーダがありません");
    }
    if (encoded.code !== 0) return failed(task, failureReason(encoded.stderr));
    if (bench === null || bench.rtime <= 0)
      return failed(task, "-benchmark の値を読めませんでした");
    // 印は速さを測った 1 回目のぶんだけ (2 回目の xpsnr は速さに入らない)
    const timing = {
      speed: material.duration / bench.rtime,
      cores: (bench.utime + bench.stime) / bench.rtime,
      cpu_seconds: (bench.utime + bench.stime) / material.duration,
      busy: own.busy,
    };
    if (task.mode === "redo") {
      // 大きさと画質はほかが動いていても変わらないので、速さと CPU だけを置き換える。また並んでいたら印は残る
      save(task, timing, false);
      return;
    }
    if (ladder) {
      /*
       * 段ごとに測るものは画質を比べない (ライブの選び方は画質を使わない)。メモリ・遅れ・大きさはここで書く。
       * 最後まで終わっても速さが基準に届かなければ、値を書いたうえで間に合わないとする
       */
      const fits = timing.speed >= SOFTWARE_LIVE_SPEED;
      save(
        task,
        {
          ...timing,
          maxrss: bench.maxrss,
          bytes: encoded.bytes,
          latency_ms:
            encoded.latency === null ? null : Math.round(encoded.latency),
          unfit: !fits,
        },
        true,
      );
      console.log(
        `[measure] ${taskLabel(task)} を測りました (${timing.speed.toFixed(2)} 倍速${fits ? "" : "。間に合いません"})`,
      );
      return;
    }
    // 2 回目は CPU だけを使う。GPU の印を外し、変換が始まっても止めない
    own.gpu = false;
    own.use?.release();
    own.use = null;
    const compared = await compare(
      task.candidate,
      material,
      output,
      own.controller.signal,
    );
    if (own.controller.signal.aborted) return;
    if (compared.xpsnr === null)
      return failed(
        task,
        `XPSNR を読めませんでした: ${failureReason(compared.stderr)}`,
      );
    save(
      task,
      {
        ...timing,
        maxrss: bench.maxrss,
        bytes: encoded.bytes,
        xpsnr: Number.isFinite(compared.xpsnr) ? compared.xpsnr : null,
        latency_ms:
          task.candidate.purpose === "live" && encoded.latency !== null
            ? Math.round(encoded.latency)
            : null,
      },
      true,
    );
    console.log(`[measure] ${taskLabel(task)} を測りました`);
  } finally {
    removeIfExists(output);
  }
}

/** 並べられる本数を測る。1 本ずつ増やし、どれかが実時間を割る手前で止める */
async function measureParallel(task: Task, material: Material): Promise<void> {
  const own = current!;
  let firstRss: number | null = null;
  /** 1 本少ない本数のときの、いちばん遅い 1 本の速さ */
  let accepted: number | null = null;
  for (let count = 1; ; count++) {
    const runs = await Promise.all(
      Array.from({ length: count }, () =>
        encodeOnce(task.candidate, material, null, own.controller.signal),
      ),
    );
    if (own.controller.signal.aborted) return;
    const speeds = runs.map((r) =>
      r.code === 0 &&
      r.bench !== null &&
      r.bench.rtime > 0 &&
      !nvencBusy(r.stderr)
        ? material.duration / r.bench.rtime
        : null,
    );
    if (count === 1) {
      // 1 本でも測れなければ 0 本と置かず、失敗にして 1 日あける
      if (speeds[0] === null)
        return failed(
          task,
          runs[0]!.code !== 0
            ? failureReason(runs[0]!.stderr)
            : "-benchmark の値を読めませんでした",
        );
      firstRss = runs[0]!.bench?.maxrss ?? null;
    }
    const slowest = Math.min(...speeds.map((s) => s ?? 0));
    const done = parallelNext({
      count,
      speeds,
      firstRss,
      memoryHalf: memoryHalf(),
      most: PARALLEL_MOST,
    });
    if (done === null) {
      accepted = slowest;
      continue;
    }
    save(
      task,
      {
        parallel: done,
        speed: done === count ? slowest : accepted,
        maxrss: firstRss,
      },
      true,
    );
    console.log(`[measure] ${taskLabel(task)}: ${done} 本`);
    return;
  }
}

/** 1 つ測る。止められたら結果を捨てて (行を書かずに) true を返す */
async function runTask(task: Task, kind: MeasureKind): Promise<boolean> {
  const device =
    task.candidate.encoder === HW_SOFTWARE ? null : task.candidate.encoder;
  const own: Current = {
    task,
    kind,
    gpu: device !== null,
    controller: new AbortController(),
    busy: false,
    device,
    // 測る GPU の ffmpeg もそのデバイスの本数に数える。止めるより先にライブがエンコーダを開いても、セッションの上限で開けなくならないため
    use: device === null ? null : holdUse(device, "measure"),
  };
  current = own;
  // 録画のエンコードの上限とその場の変換の残りは、測る ffmpeg 1 本ぶんのメモリを先に引く
  setMeasuring(largestRss());
  const timer = setInterval(watchCurrent, WATCH);
  try {
    try {
      watchCurrent();
      // 素材が無い (切り出し直している) なら、失敗にせずに素材を待つ
      if (!existsSync(materialPath(task.point))) {
        waiting = "material";
        waitingSoftware = false;
        waitingGpu = false;
        return false;
      }
      const material = await loadMaterial(task.point, own.controller.signal);
      /*
       * 素材はあるのに読めなければ消して、失敗にして 1 日あける。消すと次の録画で切り出し直す (`measure-material.wantsMaterial`)。
       * 失敗にしないと、同じ素材を読み直し続ける
       */
      if (!own.controller.signal.aborted && material === null) {
        removeIfExists(materialPath(task.point));
        removeIfExists(`${materialPath(task.point)}.json`);
        materials.delete(task.point);
        failed(task, "素材の長さを読めませんでした");
      } else if (!own.controller.signal.aborted && material !== null)
        await (task.mode === "parallel"
          ? measureParallel(task, material)
          : measureOne(task, material));
    } catch (error) {
      // 書き込めない (RAW_DIR がいっぱい) などの例外も失敗にして 1 日あける。そのままにすると、見直すたびに同じ重い測定をやり直す
      if (!own.controller.signal.aborted) failed(task, String(error));
    }
    if (own.controller.signal.aborted)
      console.log(
        `[measure] ほかの処理が始まったため、${taskLabel(task)} を測るのを止めました (あとで測り直します)`,
      );
    return own.controller.signal.aborted;
  } finally {
    clearInterval(timer);
    own.use?.release();
    setMeasuring(0);
    current = null;
  }
}

/**
 * **古い組み合わせの行を消す。** 新しい組み合わせで全部を失敗なく測れたら、ほかの組み合わせの行は要らない。
 * それまでは、いまの組み合わせの 1 つ前 (いちばん新しく測ったもの) だけを残す。いつも失敗するエンコーダがあっても、
 * 組み合わせが変わるたびに行が溜まらないようにする
 */
function pruneRigs(key: string): void {
  if (pruned === key) return;
  if (rowsOf(key).every((row) => row.error === null)) {
    orm()
      .delete(encodeMeasurements)
      .where(ne(encodeMeasurements.rig, key))
      .run();
    pruned = key;
    return;
  }
  const previous = orm()
    .select({ rig: encodeMeasurements.rig })
    .from(encodeMeasurements)
    .where(ne(encodeMeasurements.rig, key))
    .groupBy(encodeMeasurements.rig)
    .orderBy(desc(max(encodeMeasurements.measured_at)))
    .limit(1)
    .get()?.rig;
  if (previous === undefined) return;
  orm()
    .delete(encodeMeasurements)
    .where(
      and(
        ne(encodeMeasurements.rig, key),
        ne(encodeMeasurements.rig, previous),
      ),
    )
    .run();
}

/**
 * **測るものを 1 つ選んで測る。** 測り終えたら次を見る。止められたときは、次の合図か見直しまで待つ
 * (すぐ始めると同じ所で止まり続ける)。始められるものが無ければ、待っている理由を覚えておく
 */
async function step(): Promise<void> {
  if (rig === null) return;
  if (!hasMaterial()) {
    waiting = "material";
    waitingSoftware = false;
    waitingGpu = false;
    return;
  }
  const tasks = dueTasks({
    candidates,
    parallel: parallelCandidates(),
    rows: rowsOf(rig),
    points: MEASURE_POINTS,
    at: now(),
    requestedAt,
    retryAfter: RETRY_AFTER,
  });
  if (tasks.length === 0) {
    waiting = null;
    pruneRigs(rig);
    return;
  }
  // 測らずに書くだけのもの (軽い段か同じ段のほかの位置が間に合わなかった) は、待たずにまとめて書く (ffmpeg を動かさない)
  for (const task of tasks)
    if (task.mode === "unfit")
      unfit(task, "軽い段か同じ段のほかの位置が間に合いませんでした");
  if (tasks.every((task) => task.mode === "unfit")) {
    setTimeout(kick, 0);
    return;
  }
  let reason: GateWait | null = null;
  let reasonSoftware = false;
  let reasonGpu = false;
  for (const task of tasks) {
    if (task.mode === "unfit") continue;
    const { candidate } = task;
    // ffmpeg に無いと分かっているエンコーダは、ffmpeg を実行せずに書く。一覧を読めなかったときは ffmpeg を実行し、「Unknown encoder」で決める
    if (
      candidate.ladder &&
      hasEncoder(
        LADDER_ENCODERS[candidate.codec as keyof typeof LADDER_ENCODERS],
      ) === false
    ) {
      unfit(task, "ffmpeg にエンコーダがありません");
      setTimeout(kick, 0);
      return;
    }
    // 段ごとに測るものは、はじめから空いているときだけ測る (ほかと並んで測った値で、CPU が間に合うかを決めないため)
    const kind: MeasureKind =
      task.mode === "new" && !candidate.ladder ? "one" : "idle";
    const wait = measureGate(
      gateInput(
        kind,
        task.candidate.encoder === HW_SOFTWARE ? null : task.candidate.encoder,
      ),
    );
    if (wait !== null) {
      // 画面に出すのは最初に待ったものの理由。段ごとに測るものは `dueTasks` の最後に並ぶので、ほかに待っているものがあれば
      // そちらの文 (GPU の文) を出し、段ごとに測るものだけが待っているときにソフトウェアの文を出す
      if (reason === null) {
        reason = wait;
        reasonSoftware = candidate.ladder;
        reasonGpu = task.candidate.encoder !== HW_SOFTWARE;
      }
      continue;
    }
    waiting = null;
    waitingSoftware = false;
    waitingGpu = false;
    const running = runTask(task, kind);
    emit("measure");
    const stopped = await running;
    emit("measure");
    if (!stopped) setTimeout(kick, 0);
    return;
  }
  if (waiting !== reason) emit("measure");
  waiting = reason;
  waitingSoftware = reasonSoftware;
  waitingGpu = reasonGpu;
}

/** 測るものがあれば測り始める。測っている間は何もしない */
function kick(): void {
  if (stepping !== null || rig === null) return;
  stepping = step()
    .catch((error: unknown) => {
      console.warn(`[measure] 測れませんでした: ${error}`);
    })
    .finally(() => {
      stepping = null;
    });
}

/** ほかの処理の合図。測っていれば止めるかを見る。測っていなければ、終わった合図で測るものを探す */
function onSignal(signal: MeasureSignal, blocked?: BlockedOn): void {
  // 変換が終わってから空ける時間 (`measure-read.CONVERSION_QUIET`) がたったら、もう一度見る。測っている最中でも置く
  if (signal === "conversion-end")
    setTimeout(kick, CONVERSION_QUIET + 1_000).unref();
  if (current !== null) {
    /*
     * 始められる録画のエンコードのジョブを、デバイスかメモリの空き待ちで飛ばした (`encoder.pump`)。空いている前提で測っているものは
     * 止めて捨てる。GPU に何本も開いたまま、録画のエンコードとライブが待たないため。
     * 新しいエンコーダを測っているもの (`one`) も、ジョブを待たせたデバイス (メモリの空き待ちならどこでも) で測っていれば止める。
     * 測ることでジョブを待たせないため
     */
    if (
      signal === "encode-blocked" &&
      (current.kind === "idle" ||
        blocked === "all" ||
        (current.device !== null && blocked?.has(current.device) === true))
    )
      current.controller.abort();
    watchCurrent();
    return;
  }
  if (
    signal !== "encode-start" &&
    signal !== "conversion-start" &&
    signal !== "encode-blocked"
  )
    kick();
}

/**
 * **測り始める** (起動したとき。`runtime.ts`)。GPU を確かめ終わってから、機材の組み合わせを出して測るものを探す。
 * 組み合わせが変わっていれば、素材があればすぐ測り直す
 */
export function startMeasuring(): void {
  if (started) return;
  started = true;
  onMeasureSignal(onSignal);
  // 変換が GPU のエンコーダを開く前に待つもの。止めた測定が終わるまで (`measure-signals.measureYield`)
  setMeasureYield(() =>
    current !== null && (current.gpu || current.kind === "idle")
      ? (stepping ?? Promise.resolve())
      : Promise.resolve(),
  );
  void hwReady()
    .then(async (hw) => {
      setEncoders(await readEncoders());
      candidates = listCandidates(hw.devices);
      rig = await currentRig(hw.devices);
      // 選び方 (`encode-choice.ts`) が読む行を決める
      setMeasureRig(
        rig,
        new Map(hw.devices.map((d) => [d.path, identityOf(d)])),
        cpuName(),
      );
      kick();
    })
    .catch((error: unknown) => {
      console.warn(`[measure] 機材の組み合わせを出せませんでした: ${error}`);
    });
  setInterval(kick, TICK).unref();
}

/** **全部を測り直す** (設定の「再測定」)。結果が出るまでは前の値を使う */
export function requestMeasure(): void {
  requestedAt = now();
  kick();
}

/** 測っているか、何を待っているか (設定の画面に出す) */
export function measureStatus(): {
  measuring: boolean;
  waiting: GateWait | "material" | null;
  /** 待っているのが段ごとに測るソフトウェアの AV1・H.265 か */
  software: boolean;
  /** 待っているのが GPU のエンコーダか */
  gpu: boolean;
} {
  return {
    measuring: current !== null,
    waiting,
    software: waiting !== null && waitingSoftware,
    gpu: waiting !== null && waitingGpu,
  };
}

/**
 * **エンコーダを測る。** エンコーダごとに、同じ素材 (`measure-material.ts`) で速さ・CPU の使い方・メモリ・大きさ・画質 (XPSNR) を測り、
 * 表 `encode_measurements` に置く。考え方は docs/encode.md「エンコーダを測る」。
 *
 * - **測るもの。** 録画の引数で svt-av1・x264 と、起動時の試しのエンコードが通った GPU のエンコーダ (デバイス × コーデック)。
 *   ライブの段 0 の引数で x264 と GPU のエンコーダ。ソフトウェアの AV1 はライブでは測らない (メニューに出さない経路のため)。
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
 *
 * 測った結果はまだ使っていない (エンコーダの選び方と本数は、この表を読むように直す予定)
 */

import {
  existsSync,
  readFileSync,
  readlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, cpus, totalmem } from "node:os";
import { basename, join } from "node:path";

import { and, desc, eq, isNotNull, max, ne } from "drizzle-orm";

import { HW_CODECS, type HwCodec, type HwKind, SOFTWARE_CODECS } from "../hw";
import { probeVideo } from "./cm";
import { config } from "./config";
import { now, orm } from "./db";
import { ENCODE_DEFAULT } from "./encode-slots";
import {
  deinterlace,
  encodePids,
  encodeSlotsInUse,
  encodeSteps,
  failureReason,
  measureSmoothMotion,
  squarePixels,
  squareSize,
  videoArgs as recordVideoArgs,
} from "./encoder";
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
  cgroupLimits,
  CONVERSION_QUIET,
  deviceIdentity,
  type DueTask,
  dueTasks,
  type GateInput,
  type GateWait,
  measureAbort,
  measureGate,
  type MeasureKind,
  parallelNext,
  parseBenchmark,
  parseVmHwm,
  parseXpsnr,
  rigKey,
} from "./measure-read";
import {
  conversionsInUse,
  jobRssSeen,
  type MeasureSignal,
  onMeasureSignal,
  setMeasureYield,
  sinceConversionEnd,
} from "./measure-signals";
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

/** 測るエンコーダ 1 つ */
interface Candidate {
  purpose: "record" | "live";
  codec: HwCodec;
  /** `software` か、GPU のデバイスの path */
  encoder: string;
  kind: HwKind | "software";
  identity: string;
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
/** 実際の録画のエンコードで見たメモリのピーク (バイト)。測った値が無い間の目安と、和の見積もりに使う */
let jobPeak = 0;
/** 古い組み合わせの行を消したか (組み合わせが変わるたびに 1 回) */
let pruned: string | null = null;
/** 読んだ素材と、そのときの更新時刻。素材を切り出し直したら読み直す */
const materials = new Map<number, { material: Material; mtime: number }>();

/** ファイルを文字で読む。読めなければ null */
function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** リンク先の名前。読めなければ null */
function readLink(path: string): string | null {
  try {
    return basename(readlinkSync(path));
  } catch {
    return null;
  }
}

/** 使えるコアの数。cgroup の上限があればそちら、無ければ論理コアの数 */
export function usableCores(): number {
  const cores = availableParallelism();
  const limit = cgroupLimits(readText).cpus;
  return limit === null ? cores : Math.min(cores, limit);
}

/** 使えるメモリ (バイト)。cgroup の上限があればそちら、無ければ総量 (空きはページキャッシュで小さく出るので使わない) */
export function usableMemory(): number {
  const total = totalmem();
  const limit = cgroupLimits(readText).memory;
  return limit === null ? total : Math.min(total, limit);
}

/** 録画の引数で測るエンコーダ。GPU はデバイスごとに、試しのエンコードが通った最初の方式 */
function recordCandidate(
  codec: HwCodec,
  device: HwDevice | null,
): Candidate | null {
  const way =
    device === null ? null : (hwChain(codec, {}, 0, [device])[0] ?? null);
  if (device !== null && way === null) return null;
  return {
    purpose: "record",
    codec,
    encoder: device?.path ?? "software",
    kind: way?.kind ?? "software",
    identity: device === null ? "" : identityOf(device),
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
      "format=yuv420p",
    ],
  };
}

/** ライブの段 0 の引数で測るエンコーダ。GPU は `liveHw` と同じ選び方 (デコードから GPU で通せればそれ) */
function liveCandidate(
  codec: HwCodec,
  device: HwDevice | null,
): Candidate | null {
  const hw = device === null ? null : liveHw(codec, {}, 0, [device]);
  if (device !== null && hw === null) return null;
  return {
    purpose: "live",
    codec,
    encoder: device?.path ?? "software",
    kind: hw?.way.kind ?? "software",
    identity: device === null ? "" : identityOf(device),
    video: () => {
      const v = liveVideoArgs(codec, hw, true, 0);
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
    reference: () => [deinterlace(true), "format=yuv420p"],
  };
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
  const live = candidates.filter((c) => c.purpose === "live");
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
    args: candidates.map((c) =>
      JSON.stringify([
        c.purpose,
        c.encoder,
        c.kind,
        c.codec,
        c.video(SAMPLE),
        c.reference(SAMPLE),
      ]),
    ),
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

/** 動いている録画のエンコードの ffmpeg のメモリのピーク。読めないもの (Windows・Mac) は `fallback` で数える */
function runningRss(fallback: number): number {
  let sum = 0;
  for (const pid of encodePids()) {
    const peak = parseVmHwm(readText(`/proc/${pid}/status`));
    if (peak !== null) jobPeak = Math.max(jobPeak, peak);
    sum += peak ?? fallback;
  }
  return sum;
}

/** この組み合わせで分かっている maxrss のいちばん大きいもの (測った値と、実際のジョブのピーク)。用途とエンコーダで絞れる */
function largestRss(purpose?: Row["purpose"], encoder?: string): number {
  // 実際のジョブのピーク。Linux は動いている ffmpeg の VmHWM、ほかの OS は終わったジョブの `-benchmark` (`noteJobRss`)
  const jobs = Math.max(jobPeak, jobRssSeen() ?? 0);
  if (rig === null) return purpose === undefined ? jobs : 0;
  const found = orm()
    .select({ rss: max(encodeMeasurements.maxrss) })
    .from(encodeMeasurements)
    .where(
      and(
        eq(encodeMeasurements.rig, rig),
        isNotNull(encodeMeasurements.maxrss),
        ...(purpose === undefined
          ? []
          : [eq(encodeMeasurements.purpose, purpose)]),
        ...(encoder === undefined
          ? []
          : [eq(encodeMeasurements.encoder, encoder)]),
      ),
    )
    .get()?.rss;
  return purpose === undefined ? Math.max(jobs, found ?? 0) : (found ?? 0);
}

/**
 * その場の変換 1 本の maxrss。並べられる本数を測った値 (1 本目)。まだ無ければ、ライブの x264 を 1 本ずつ測った値。
 * 動いているライブの変換のぶんは数えていない (ライブの側から ffmpeg を見られるようにしてから足す予定)
 */
function transcodeRss(): number {
  const parallel = largestRss("parallel");
  return parallel > 0 ? parallel : largestRss("live", "software");
}

/** 始めてよいか・止めるかの材料を、いまの様子から作る */
function gateInput(kind: MeasureKind, gpu: boolean): GateInput {
  const largest = largestRss();
  const running = runningRss(largest);
  // 録画のエンコードと測る ffmpeg に使ってよい量。使えるメモリの半分から、その場の変換の下限 2 本ぶんを先に引く
  const transcode = transcodeRss();
  return {
    kind,
    gpu,
    encodes: encodeSlotsInUse(),
    conversions: conversionsInUse(),
    sinceConversion: sinceConversionEnd(),
    firstLimit: Math.min(config.encodeConcurrency, ENCODE_DEFAULT),
    memory: {
      known: largest > 0,
      running,
      estimate: largest,
      budget: usableMemory() / 2 - 2 * transcode,
    },
  };
}

/** 測っている仕事を、いまの様子で止めるか見る。並んでいれば印を付ける */
function watchCurrent(): void {
  if (current === null || current.controller.signal.aborted) return;
  const input = gateInput(current.kind, current.gpu);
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

/** ffmpeg を 1 本動かして、`-benchmark` の値と出力の大きさ・最初の出力までの時間を取る */
async function encodeOnce(
  candidate: Candidate,
  material: Material,
  output: string | null,
  signal: AbortSignal,
): Promise<{
  code: number;
  stderr: string;
  bench: ReturnType<typeof parseBenchmark>;
  bytes: number;
  latency: number | null;
}> {
  const v = candidate.video(material);
  const bench: string[] = [];
  let bytes = 0;
  let latency: number | null = null;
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
        signal,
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
                latency ??= performance.now() - startedAt;
                bytes += chunk.length;
                void sink.write(chunk);
              },
            }),
      },
    );
  } finally {
    // 失敗しても書き込み先を閉じる (閉じないと出力のファイルを消せない OS がある)
    await sink?.end();
  }
  return {
    code: result.code,
    stderr: result.stderr,
    bench: parseBenchmark(bench.join("\n")),
    bytes,
    latency,
  };
}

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
      `[0:v:0]${candidate.reference(material).join(",")}[r];[1:v:0]format=yuv420p[d];[r][d]xpsnr`,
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

/** 測った 1 行を置く (同じ組み合わせ・用途・エンコーダ・コーデック・位置の行は置き換える) */
function save(
  task: Task,
  values: Partial<
    Pick<
      Row,
      | "speed"
      | "cores"
      | "maxrss"
      | "bytes"
      | "xpsnr"
      | "latency_ms"
      | "parallel"
      | "busy"
      | "error"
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
    point: task.point,
    measured_at: now(),
    ...(replace
      ? {
          speed: null,
          cores: null,
          maxrss: null,
          bytes: null,
          xpsnr: null,
          latency_ms: null,
          parallel: null,
          busy: false,
          error: null,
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
      : candidate.purpose === "live"
        ? "ライブ"
        : "録画";
  return `${candidate.encoder === "software" ? "ソフトウェア" : `${basename(candidate.encoder)} の ${candidate.kind}`} (${candidate.codec}・${what}・${task.point} 秒の所)`;
}

function failed(task: Task, reason: string): void {
  console.warn(`[measure] ${taskLabel(task)} を測れませんでした: ${reason}`);
  // 速さと CPU だけの測り直し (`redo`) が失敗しても、前に測った大きさと画質は残す
  save(task, { error: reason }, task.mode !== "redo");
}

/** 1 本ずつ測る (`new`) か、印の付いた値の速さと CPU だけを測り直す (`redo`) */
async function measureOne(task: Task, material: Material): Promise<void> {
  const own = current!;
  const output = join(measureDir(), "measuring.mkv");
  try {
    const encoded = await encodeOnce(
      task.candidate,
      material,
      output,
      own.controller.signal,
    );
    if (own.controller.signal.aborted) return;
    if (encoded.code !== 0) return failed(task, failureReason(encoded.stderr));
    const bench = encoded.bench;
    if (bench === null || bench.rtime <= 0)
      return failed(task, "-benchmark の値を読めませんでした");
    // 印は速さを測った 1 回目のぶんだけ (2 回目の xpsnr は速さに入らない)
    const timing = {
      speed: material.duration / bench.rtime,
      cores: (bench.utime + bench.stime) / bench.rtime,
      busy: own.busy,
    };
    if (task.mode === "redo") {
      // 大きさと画質はほかが動いていても変わらないので、速さと CPU だけを置き換える。また並んでいたら印は残る
      save(task, timing, false);
      return;
    }
    // 2 回目は CPU だけを使う。GPU の印を外し、変換が始まっても止めない
    own.gpu = false;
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
      memoryHalf: usableMemory() / 2,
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
  const own: Current = {
    task,
    kind,
    gpu: task.candidate.encoder !== "software",
    controller: new AbortController(),
    busy: false,
  };
  current = own;
  const timer = setInterval(watchCurrent, WATCH);
  try {
    try {
      watchCurrent();
      // 素材が無い (切り出し直している) なら、失敗にせずに素材を待つ
      if (!existsSync(materialPath(task.point))) {
        waiting = "material";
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
  // 実際のジョブのピークを覚える (測る前の目安)
  runningRss(0);
  if (!hasMaterial()) {
    waiting = "material";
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
  let reason: GateWait | null = null;
  for (const task of tasks) {
    const kind: MeasureKind = task.mode === "new" ? "one" : "idle";
    const wait = measureGate(
      gateInput(kind, task.candidate.encoder !== "software"),
    );
    if (wait !== null) {
      reason ??= wait;
      continue;
    }
    waiting = null;
    if (!(await runTask(task, kind))) setTimeout(kick, 0);
    return;
  }
  waiting = reason;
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
function onSignal(signal: MeasureSignal): void {
  // 変換が終わってから空ける時間 (`measure-read.CONVERSION_QUIET`) がたったら、もう一度見る。測っている最中でも置く
  if (signal === "conversion-end")
    setTimeout(kick, CONVERSION_QUIET + 1_000).unref();
  if (current !== null) {
    watchCurrent();
    return;
  }
  if (signal !== "encode-start" && signal !== "conversion-start") kick();
}

/**
 * **測り始める** (起動したとき。`runtime.ts`)。GPU を確かめ終わってから、機材の組み合わせを出して測るものを探す。
 * 組み合わせが変わっていれば、素材があればすぐ測り直す
 */
export function startMeasuring(): void {
  if (started) return;
  started = true;
  onMeasureSignal(onSignal);
  // 変換が GPU のエンコーダを開く前に待つもの。止めた測定が終わるまで (`measure-signals.holdConversion`)
  setMeasureYield(() =>
    current !== null && (current.gpu || current.kind === "idle")
      ? (stepping ?? Promise.resolve())
      : Promise.resolve(),
  );
  void hwReady()
    .then(async (hw) => {
      candidates = listCandidates(hw.devices);
      rig = await currentRig(hw.devices);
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
} {
  return { measuring: current !== null, waiting };
}

/**
 * **測った結果から、録画とライブのエンコーダを選ぶ純粋な関数** (`encode-choice.ts` が使う)。
 * 表の行・設定・1 日の録画時間を受け取り、ファイルも時計も DB も見ずに決める。考え方は docs/encode.md「エンコーダの選び方」
 */

import { CODEC_LABEL, HW_EVERY, HW_SOFTWARE, type HwCodec } from "../hw";
import {
  HEADROOM,
  type Limit,
  type LimitInput,
  type LiveLoad,
  recordLimit,
} from "./encode-room";
import { SOFTWARE_LIVE_SPEED } from "./measure-read";

/**
 * **画質の目標より、これだけ低い所が 1 か所でもあれば「画質の劣る候補」にする (dB)。** GPU の値を選んだときに 2 か所とも
 * 許した幅 (−0.26 dB 以内) と、1 段粗くしたときに外れた幅 (−0.38〜−0.58 dB) の間 (docs/encode.md「GPU でエンコードする (VA-API)」)
 */
const QUALITY_MARGIN = 0.3;

/** 1 日の秒数。追いつくかは 1 日あたりで見る */
export const DAY_SECONDS = 24 * 60 * 60;

/** 表 `encode_measurements` の 1 行のうち、選ぶのに使うもの */
export interface ChoiceRow {
  point: number;
  speed: number | null;
  cores: number | null;
  cpu_seconds: number | null;
  bytes: number | null;
  xpsnr: number | null;
  /** メモリのピーク (バイト)。録画のエンコードの上限に使う */
  maxrss?: number | null;
  busy: boolean;
  error: string | null;
}

/** 録画の引数で測った 1 つのエンコーダの値 (素材の位置をまとめたもの) */
export interface RecordMeasure {
  /** 素材の位置ごとの XPSNR (輝度。dB)。並びは素材の位置の並び */
  xpsnr: number[];
  /** 映像のバイト数 (位置の和) */
  bytes: number;
  /** 素材の長さ ÷ かかった時間 (位置の平均)。ほかと並んで測った値も使う (遅く出るので、追いつくかの判断では控えめな側) */
  speed: number | null;
  /** 1 秒の素材に使う CPU 秒 (位置の平均)。GPU のエンコーダもデコードとインタレ解除のぶんを持つ */
  cpu: number | null;
  /** 1 本が使うコアの数 (位置の平均)。ほかと並んで測った値 (`busy`) があれば null (小さく出るため) */
  cores: number | null;
  /** メモリのピーク (位置のいちばん大きいもの。バイト)。分からなければ null */
  maxrss?: number | null;
}

function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function known(values: (number | null)[]): values is number[] {
  return values.every((v) => v !== null && Number.isFinite(v));
}

/** 行のメモリのピークのいちばん大きいもの。1 つも無ければ null */
function rssOf(rows: readonly ChoiceRow[]): number | null {
  const values = rows
    .map((r) => r.maxrss ?? null)
    .filter((v): v is number => v !== null && v > 0);
  return values.length === 0 ? null : Math.max(...values);
}

/**
 * **録画の行を、エンコーダ 1 つの値にまとめる。** 素材の位置ごとに失敗していない行があり、大きさと XPSNR が揃っていなければ null (測る前)。
 * 失敗した行 (`error`) は前の速さを残していることがあるので、どの値も使わない
 */
export function recordMeasure(
  rows: readonly ChoiceRow[],
  points: readonly number[],
): RecordMeasure | null {
  const found = points.map((point) => rows.find((r) => r.point === point));
  const all: ChoiceRow[] = [];
  for (const row of found) {
    if (
      row === undefined ||
      row.error !== null ||
      row.xpsnr === null ||
      row.bytes === null
    )
      return null;
    all.push(row);
  }
  if (all.length === 0) return null;
  const speeds = all.map((r) =>
    r.speed !== null && r.speed > 0 ? r.speed : null,
  );
  const cpu = all.map((r) =>
    r.cpu_seconds !== null
      ? r.cpu_seconds
      : r.cores !== null && r.speed !== null && r.speed > 0
        ? r.cores / r.speed
        : null,
  );
  const cores = all.map((r) => (r.busy ? null : r.cores));
  return {
    xpsnr: all.map((r) => r.xpsnr as number),
    bytes: all.reduce((a, r) => a + (r.bytes as number), 0),
    speed: known(speeds) ? mean(speeds) : null,
    cpu: known(cpu) ? mean(cpu) : null,
    cores: known(cores) ? mean(cores) : null,
    maxrss: rssOf(all),
  };
}

/**
 * **ライブの行から速さを出す。** 素材の位置ごとに、失敗しておらず、ほかと並ばずに測った行があるときの、遅いほう。
 * どれかが欠ければ null (測る前と同じに扱う)。ライブでは控えめな側が「GPU や形式を外す」になり、今より悪くなるため
 */
export function liveSpeed(
  rows: readonly ChoiceRow[],
  points: readonly number[],
): number | null {
  const speeds: number[] = [];
  for (const point of points) {
    const row = rows.find((r) => r.point === point);
    if (
      row === undefined ||
      row.error !== null ||
      row.busy ||
      row.speed === null
    )
      return null;
    speeds.push(row.speed);
  }
  return speeds.length === 0 ? null : Math.min(...speeds);
}

/**
 * **x264 の段 0 で測った、素材 1 秒に使う CPU 秒** (ソフトウェアの AV1・H.265 の重さの単位。`ladderLoads`)。失敗しておらず、ほかと
 * 並ばずに測った行の平均 (`transcode.gpuShares` と同じ取り方)。無ければ null
 */
export function x264Unit(
  rows: readonly (ChoiceRow & {
    encoder: string;
    codec: string;
    rung: number;
  })[],
): number | null {
  const values = rows
    .filter(
      (r) =>
        r.encoder === HW_SOFTWARE &&
        r.codec === "h264" &&
        r.rung === 0 &&
        r.error === null &&
        !r.busy &&
        r.cpu_seconds !== null,
    )
    .map((r) => r.cpu_seconds as number);
  if (values.length === 0) return null;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return mean > 0 ? mean : null;
}

/**
 * **ライブのソフトウェアの AV1・H.265 を使える段と、その重さ** (段 → 重さ)。使えない段は入らない。
 * 段は、その段と、候補にあるそれより軽い段の全部で、素材の位置ごとの行が次を満たすときだけ使える。
 *
 * - 失敗・ほかと並んで測った・間に合わない (`unfit`) 行ではなく、速さが `SOFTWARE_LIVE_SPEED` (1.25) 以上
 * - 1 本の重さ (行の CPU 秒の大きいほう ÷ x264 の段 0 の CPU 秒 `unit`) が並べられる本数 (`parallel`) 以下
 * - 行の maxrss が使えるメモリの半分 (`half`) 以下
 *
 * 並べられる本数が無いか 1 未満、`unit` が無い、ffmpeg にそのエンコーダが無い (`encoder` が真でない) なら、どの段も使えない。
 * 軽い段も見るのは、再測定の途中で、今回は間に合わなかった段より重い段に前の合格の行が残っていても使わないため
 */
export function ladderLoads(o: {
  /** そのコーデックのソフトウェアのライブの行 */
  rows: readonly (ChoiceRow & { rung: number; unfit: boolean })[];
  /** 候補にある段 */
  rungs: readonly number[];
  points: readonly number[];
  parallel: number | null;
  unit: number | null;
  half: number;
  /** ffmpeg にそのエンコーダがあるか (`measure-store.hasEncoder`)。読めなければ null */
  encoder: boolean | null;
}): Map<number, LiveLoad> {
  const loads = new Map<number, LiveLoad>();
  const { parallel, unit } = o;
  if (o.encoder !== true || parallel === null || parallel < 1 || unit === null)
    return loads;
  // 軽い段 (大きい番号) から見て、間に合わない段があればそれより重い段は使わない
  for (const rung of [...o.rungs].sort((a, b) => b - a)) {
    let cpu = 0;
    let rss: number | null = null;
    for (const point of o.points) {
      const row = o.rows.find((r) => r.rung === rung && r.point === point);
      if (
        row === undefined ||
        row.error !== null ||
        row.busy ||
        row.unfit ||
        row.speed === null ||
        row.speed < SOFTWARE_LIVE_SPEED ||
        row.cpu_seconds === null
      )
        return loads;
      cpu = Math.max(cpu, row.cpu_seconds);
      if (row.maxrss !== null && row.maxrss !== undefined)
        rss = Math.max(rss ?? 0, row.maxrss);
    }
    const weight = cpu / unit;
    if (weight > parallel || (rss !== null && rss > o.half)) return loads;
    loads.set(rung, { weight, rss });
  }
  return loads;
}

/**
 * **画質の目標 (素材の位置ごとの XPSNR)。** AV1 は svt-av1、H.264 は x264 を同じ素材で測った値。
 * H.265 は録画をソフトウェアでエンコードしないので、2 つの高いほう。値が無ければ null (GPU の画質を決められないので、測る前の順にする)
 */
export function recordTarget(
  codec: HwCodec,
  software: { av1: RecordMeasure | null; h264: RecordMeasure | null },
): number[] | null {
  if (codec === "av1") return software.av1?.xpsnr ?? null;
  if (codec === "h264") return software.h264?.xpsnr ?? null;
  const { av1, h264 } = software;
  if (av1 === null || h264 === null || av1.xpsnr.length !== h264.xpsnr.length)
    return null;
  return av1.xpsnr.map((v, i) => Math.max(v, h264.xpsnr[i] as number));
}

/** 録画の候補 1 つ。同じ型番の GPU は 1 つにまとめる */
export interface RecordCandidate {
  /** `software` か、まとめた GPU の先頭のデバイスの path */
  encoder: string;
  /** GPU のデバイス。同じ型番が 2 枚あれば 2 つ。ソフトウェアは空 */
  devices: string[];
  /** 測った値。測る前・測るのに失敗した・前の機材の組み合わせで別のデバイスだったものは null */
  measure: RecordMeasure | null;
}

/** 候補の画質。`unmeasured` は測る前 (目標か、その候補の値が無い) */
type Quality = "good" | "poor" | "unmeasured";

export interface Ranked {
  candidate: RecordCandidate;
  quality: Quality;
  /** 目標よりいちばん低い所の差 (dB。正なら低い)。測る前は null */
  short: number | null;
}

function isSoftware(candidate: RecordCandidate): boolean {
  return candidate.encoder === HW_SOFTWARE;
}

/**
 * **自動で選ぶときの並び。** 画質を満たすものを小さい順、そのあとに画質の劣るものを目標との差の小さい順。
 *
 * 測る前の GPU は、ソフトウェアに対して「測る前の順」の位置に置く。AV1 はソフトウェアのあと、H.264 と H.265 は前
 * (録画の H.265 はソフトウェアの候補が無いので、画質を満たすもののあと)。AV1 は GPU の大きさが svt-av1 の 1.7〜2.1 倍になりうるのでソフトウェアを先にし、
 * H.264 は A310 で x264 とほぼ同じかやや小さかったので GPU を先にする。目標が無ければ全部を測る前の順にする
 */
export function rankRecord(
  codec: HwCodec,
  candidates: readonly RecordCandidate[],
  target: number[] | null,
): Ranked[] {
  const software = candidates.filter(isSoftware);
  const gpus = candidates.filter((c) => !isSoftware(c));
  const unmeasured = (c: RecordCandidate): Ranked => ({
    candidate: c,
    quality: "unmeasured",
    short: null,
  });
  if (target === null) {
    const order =
      codec === "av1" ? [...software, ...gpus] : [...gpus, ...software];
    return order.map(unmeasured);
  }
  const rated: Ranked[] = candidates.map((c) => {
    const measure = c.measure;
    if (measure === null || measure.xpsnr.length !== target.length)
      return unmeasured(c);
    // 1/1000 dB に丸める。丸めないと 40 − 39.7 が浮動小数の誤差で 0.3 をわずかに割り、ちょうど 0.3 低い候補を画質を満たすものにする
    const short =
      Math.round(
        Math.max(...measure.xpsnr.map((v, i) => (target[i] as number) - v)) *
          1000,
      ) / 1000;
    return {
      candidate: c,
      quality: isSoftware(c) || short < QUALITY_MARGIN ? "good" : "poor",
      short,
    };
  });
  const bytes = (r: Ranked) => r.candidate.measure?.bytes ?? 0;
  const good = rated
    .filter((r) => r.quality === "good")
    .sort((a, b) => bytes(a) - bytes(b));
  const poor = rated
    .filter((r) => r.quality === "poor")
    .sort((a, b) => (a.short ?? 0) - (b.short ?? 0));
  const waiting = rated.filter((r) => r.quality === "unmeasured");
  const softwareAt = good.findIndex((r) => isSoftware(r.candidate));
  if (softwareAt === -1) return [...good, ...waiting, ...poor];
  const at = codec === "av1" ? softwareAt + 1 : softwareAt;
  return [...good.slice(0, at), ...waiting, ...good.slice(at), ...poor];
}

/** 試す 1 段。GPU は `devices` を回して使う (同じ型番のまとまりか、手で選んだ「GPU を順番に使う」) */
export interface Slot {
  /** `software`・デバイスの path・`every` */
  encoder: string;
  devices: string[];
}

interface CodecPlan {
  codec: HwCodec;
  /** 手で選んだエンコーダを使う */
  manual: boolean;
  /** 試す順。先頭が選んだもの。失敗したら次へ */
  order: Slot[];
  /** 自動のときの並びと、候補ごとの画質 (画面の「詳しく」) */
  ranked: Ranked[];
  /** 画質を満たす候補が無く、画質の劣る候補を選んだときの、目標との差 (dB) */
  short: number | null;
}

export interface RecordPlan {
  codecs: CodecPlan[];
  /** 1 日あたりの録画時間 (秒) */
  daily: number;
  /** 選んだ組で 1 日ぶんの録画をエンコードするのにかかる時間 (秒)。速さが 1 つも分からなければ null */
  need: number | null;
  /** 画質を満たすうちでいちばん速いものにしても追いつかない */
  behind: boolean;
  /** 新しく始めるジョブの組で出した、録画のエンコードの上限 (`setLimit`) */
  limit: Limit;
}

export interface RecordInput {
  /** 選び方を出すコーデック (画面は全部、エンコードするときは選んだコーデック) */
  codecs: readonly HwCodec[];
  /** エンコードするコーデック。追いつくかはこれだけで見る */
  encode: readonly HwCodec[];
  /** コーデックごとの候補。ソフトウェアでエンコードできるコーデックには `software` を入れる */
  candidates: Partial<Record<HwCodec, RecordCandidate[]>>;
  /** 素材の位置ごとの目標を出す、ソフトウェアの値 */
  software: { av1: RecordMeasure | null; h264: RecordMeasure | null };
  /** 手で選んだエンコーダ。いま使えるものだけ (`#lib/hw.ts` の `manualChoice`) */
  manual: Partial<Record<HwCodec, string>>;
  /** 1 日あたりの録画時間 (秒) */
  daily: number;
  /** 使えるコアの数 (cgroup の上限があればそちら) */
  cores: number;
  /**
   * 録画のエンコードの上限を出す材料 (`encode-room.recordLimit`)。並べる本数は候補の組ごとに出す。`rss` は実際のジョブのピーク
   * (選んだエンコーダの測った値と大きいほうを使う)
   */
  limits: Omit<LimitInput, "avgCores" | "cores">;
  /** 待っている録画の元の TS が `RAW_DIR` の空きを埋めつつある (新しく始めるジョブだけ速い候補にする) */
  pressure: boolean;
}

/**
 * **選んだ組の、録画のエンコードの上限** (`encode-room.recordLimit`)。1 本が使うコアの数は分かっているものの平均、
 * メモリは選んだものの maxrss と実際のジョブのピークのいちばん大きいもの
 */
export function setLimit(
  chosen: readonly (RecordCandidate | undefined)[],
  o: { cores: number; limits: Omit<LimitInput, "avgCores" | "cores"> },
): Limit {
  const cores: number[] = [];
  let rss = o.limits.rss ?? 0;
  for (const candidate of chosen) {
    const measure = candidate?.measure;
    if (measure === null || measure === undefined) continue;
    if (measure.cores !== null && measure.cores > 0) cores.push(measure.cores);
    rss = Math.max(rss, measure.maxrss ?? 0);
  }
  return recordLimit({
    ...o.limits,
    cores: o.cores,
    avgCores: cores.length === 0 ? null : mean(cores),
    rss: rss > 0 ? rss : null,
  });
}

function slotOf(candidate: RecordCandidate): Slot {
  return { encoder: candidate.encoder, devices: candidate.devices };
}

/** 手で選んだときの試す順。今までの `hwChain` と同じく、選んだもののあとにソフトウェア (あれば) */
function manualOrder(
  choice: string,
  candidates: readonly RecordCandidate[],
): { order: Slot[]; chosen: RecordCandidate | undefined } {
  const software = candidates.find(isSoftware);
  const tail = software === undefined ? [] : [slotOf(software)];
  if (choice === HW_SOFTWARE) return { order: tail, chosen: software };
  const gpus = candidates.filter((c) => !isSoftware(c));
  if (choice === HW_EVERY)
    return {
      order: [
        { encoder: HW_EVERY, devices: gpus.flatMap((c) => c.devices) },
        ...tail,
      ],
      chosen: gpus[0],
    };
  return {
    order: [{ encoder: choice, devices: [choice] }, ...tail],
    chosen: gpus.find((c) => c.devices.includes(choice)),
  };
}

/**
 * **選んだ組で、1 日ぶんの録画をエンコードするのにかかる時間 (秒)。** CPU と GPU のまとまりごとに出し、いちばん長いもの。
 *
 * - CPU は、1 日の録画時間 × 選んだものの「1 秒の素材に使う CPU 秒」の和を、使えるコアで割る。使えるコアは
 *   「コア数 × `HEADROOM`」と「並べる本数 × 1 本が使うコアの数の平均」の小さいほう (並べる本数で切り捨てた端数のコアは使われない)。
 *   平均は CPU 秒で重みを付ける (GPU の 1 本は CPU をほとんど使わないので、使えるコアを小さく見積もらない)。
 *   1 本が使うコアの数が分からなければ前者だけ
 * - GPU は、まとまりごとに 1 日の録画時間 × 「1 秒の素材にかかる秒」(1 ÷ 速さ) の和を、枚数 × `HEADROOM` で割る。
 *   並べたぶん速くなるとは数えない (録画の引数で並べた速さは測らないので、控えめな側に寄せる)
 *
 * 速さの分からないものは数えない。1 つも分からなければ null
 */
export function encodeTime(
  chosen: readonly (RecordCandidate | undefined)[],
  o: { daily: number; cores: number; concurrency: number },
): number | null {
  let cpuNeed = 0;
  let coresWeighted = 0;
  let coresWeight = 0;
  const gpu = new Map<string, { need: number; count: number }>();
  let any = false;
  for (const candidate of chosen) {
    const measure = candidate?.measure;
    if (candidate === undefined || measure === null || measure === undefined)
      continue;
    if (measure.cpu !== null) {
      cpuNeed += o.daily * measure.cpu;
      any = true;
      if (measure.cores !== null && measure.cpu > 0) {
        coresWeighted += measure.cores * measure.cpu;
        coresWeight += measure.cpu;
      }
    }
    if (!isSoftware(candidate) && measure.speed !== null) {
      const group = gpu.get(candidate.encoder) ?? {
        need: 0,
        count: Math.max(candidate.devices.length, 1),
      };
      group.need += o.daily / measure.speed;
      gpu.set(candidate.encoder, group);
      any = true;
    }
  }
  if (!any) return null;
  const byCores = o.cores * HEADROOM;
  const usable =
    coresWeight === 0
      ? byCores
      : Math.min(byCores, (o.concurrency * coresWeighted) / coresWeight);
  let time = usable > 0 ? cpuNeed / usable : 0;
  for (const group of gpu.values())
    time = Math.max(time, group.need / (group.count * HEADROOM));
  return time;
}

/**
 * **録画のエンコーダを選ぶ。** コーデックごとに、手で選んでいればそれ。自動なら画質を満たすうちでいちばん小さいもの (`rankRecord`)。
 *
 * - **追いつかなければ選び直す。** 「大きさの増え方あたりに減らせる時間」がいちばん大きいコーデックを、並びの次の候補 (画質を満たすもの) に替え、
 *   追いつくまで繰り返す。替えても減らないなら、画質を満たすうちでいちばん速いものの組が今より速いときだけそれにし、`behind` にする。
 *   画質の劣る候補までは下げない (小ささより先に画質を守るため)
 * - **待ち行列が `RAW_DIR` を埋めつつあれば (`pressure`)、自動のコーデックは速い候補を先にする。** 測った速さがあれば画質を満たすうちでいちばん速いもの、
 *   それより速いものが無いときと測る前は測る前の GPU (今までの順の GPU → ソフトウェア)。手で選んだコーデックは替えない
 * - 試す順は、選んだもの → 並びの残り (画質を満たすものが先)。ソフトウェアを選んでいれば、失敗したときに GPU を試す
 */
export function chooseRecord(input: RecordInput): RecordPlan {
  const ranks = new Map<HwCodec, Ranked[]>();
  const current = new Map<HwCodec, RecordCandidate | undefined>();
  const manualOrders = new Map<HwCodec, Slot[]>();
  for (const codec of input.codecs) {
    const candidates = input.candidates[codec] ?? [];
    const ranked = rankRecord(
      codec,
      candidates,
      recordTarget(codec, input.software),
    );
    ranks.set(codec, ranked);
    const choice = input.manual[codec];
    if (choice !== undefined) {
      const manual = manualOrder(choice, candidates);
      manualOrders.set(codec, manual.order);
      current.set(codec, manual.chosen);
    } else current.set(codec, ranked[0]?.candidate);
  }
  const encoded = input.encode.filter((codec) => current.has(codec));
  const auto = encoded.filter((codec) => !manualOrders.has(codec));
  // 並べる本数は組ごとに出す (選んだエンコーダで 1 本が使うコアの数とメモリが変わるため)
  const timeOf = (picked: Map<HwCodec, RecordCandidate | undefined>) => {
    const chosen = encoded.map((codec) => picked.get(codec));
    return encodeTime(chosen, {
      daily: input.daily,
      cores: input.cores,
      concurrency: setLimit(chosen, input).limit,
    });
  };

  let time = timeOf(current);
  let behind = false;
  for (let round = 0; time !== null && time > DAY_SECONDS; round++) {
    let best: {
      codec: HwCodec;
      next: RecordCandidate;
      time: number;
      score: number;
    } | null = null;
    for (const codec of auto) {
      const ranked = ranks.get(codec) ?? [];
      const was = current.get(codec);
      const at = ranked.findIndex((r) => r.candidate === was);
      for (const later of ranked.slice(at + 1)) {
        if (later.quality !== "good") continue;
        const trial = new Map(current).set(codec, later.candidate);
        const after = timeOf(trial);
        if (after === null || after >= time) continue;
        const grow = Math.max(
          (later.candidate.measure?.bytes ?? 0) - (was?.measure?.bytes ?? 0),
          1,
        );
        const score = (time - after) / grow;
        if (best === null || score > best.score)
          best = { codec, next: later.candidate, time: after, score };
        break;
      }
    }
    if (best === null || round > 32) {
      // 替えても減らない。32 回は止まらなかったときの備え (替えるたびに時間が減り、候補の数で止まる)。
      // 画質を満たすうちでいちばん速いものの組を試し、今の組より速いときだけ替える (速くならないのに大きくしない)
      const fastestSet = new Map(current);
      for (const codec of auto) {
        const fastest = fastestGood(ranks.get(codec) ?? []);
        if (fastest !== undefined) fastestSet.set(codec, fastest);
      }
      const fastestTime = timeOf(fastestSet);
      if (fastestTime !== null && fastestTime < time) {
        for (const [codec, candidate] of fastestSet)
          current.set(codec, candidate);
        time = fastestTime;
      }
      behind = time > DAY_SECONDS;
      break;
    }
    current.set(best.codec, best.next);
    time = best.time;
  }

  /** 新しく始めるジョブが使う組 (待ち行列の決まりで替えたあと)。録画のエンコードの上限はこの組で出す */
  const starting = new Map(current);
  const codecs = input.codecs.map((codec): CodecPlan => {
    const ranked = ranks.get(codec) ?? [];
    const manual = manualOrders.get(codec);
    if (manual !== undefined)
      return { codec, manual: true, order: manual, ranked, short: null };
    let chosen = current.get(codec);
    // 待ち行列の決まりは溜まっている間だけの一時の替え先なので、`need`・`behind` (ふだんの組で追いつくか) には入れない
    if (input.pressure) chosen = quicker(ranked, chosen);
    starting.set(codec, chosen);
    const rest = ranked.filter((r) => r.candidate !== chosen);
    const first = ranked.find((r) => r.candidate === chosen);
    const good = ranked.some((r) => r.quality === "good");
    return {
      codec,
      manual: false,
      order: [
        ...(chosen === undefined ? [] : [slotOf(chosen)]),
        ...rest.map((r) => slotOf(r.candidate)),
      ],
      ranked,
      short: !good && first?.quality === "poor" ? (first.short ?? null) : null,
    };
  });
  const limit = setLimit(
    encoded.map((codec) => starting.get(codec)),
    input,
  );
  return { codecs, daily: input.daily, need: time, behind, limit };
}

/** 画質を満たすうちで、測った速さがいちばん速いもの */
function fastestGood(ranked: readonly Ranked[]): RecordCandidate | undefined {
  let best: RecordCandidate | undefined;
  for (const r of ranked) {
    const speed = r.candidate.measure?.speed ?? null;
    if (r.quality !== "good" || speed === null) continue;
    if (best === undefined || speed > (best.measure?.speed ?? 0))
      best = r.candidate;
  }
  return best;
}

/**
 * 待ち行列が溜まったときに先にする候補。画質を満たすうちで測った速さがいちばん速いもの (選んだものより速いとき。
 * 選んだソフトウェアの速さが分からなければ、それでも替える)。それより速いものが無ければ、ソフトウェアを選んでいるときだけ
 * 測る前の GPU (今までの順で GPU が先)。測る前の GPU も無ければ選んだまま。画質の劣る GPU には替えない。
 * 選んだ GPU の速さが分からないときは、そのまま (今までの順の先頭なので、測ったソフトウェアに戻さない)
 */
function quicker(
  ranked: readonly Ranked[],
  chosen: RecordCandidate | undefined,
): RecordCandidate | undefined {
  if (chosen === undefined) return chosen;
  const speed = chosen.measure?.speed ?? null;
  const fastest = fastestGood(ranked);
  if (
    fastest !== undefined &&
    fastest !== chosen &&
    (speed === null
      ? isSoftware(chosen)
      : (fastest.measure?.speed ?? 0) > speed)
  )
    return fastest;
  if (!isSoftware(chosen)) return chosen;
  return (
    ranked.find((r) => !isSoftware(r.candidate) && r.quality === "unmeasured")
      ?.candidate ?? chosen
  );
}

/** 画面に出す、選び方の注意。画質の目標に届かないコーデックと、追いつかないとき */
export function recordNotes(plan: RecordPlan): string[] {
  const notes: string[] = [];
  for (const codec of plan.codecs) {
    if (codec.short === null) continue;
    notes.push(
      `${CODEC_LABEL[codec.codec]} は画質の目標に届いていません (目標より ${codec.short.toFixed(1)} dB 低い)`,
    );
  }
  if (plan.behind && plan.need !== null)
    notes.push(
      `エンコードが録画に追いつきません (1 日 ${hours(plan.daily)} 時間の録画に ${hours(plan.need)} 時間かかります)`,
    );
  return notes;
}

/** 秒を時間にして、10 時間までは小数 1 桁で出す */
function hours(seconds: number): string {
  const h = seconds / 3600;
  return h < 10 ? h.toFixed(1) : String(Math.round(h));
}

/** ライブの GPU の候補 1 つ */
interface LiveGpu {
  device: string;
  /** ライブの段 0 の引数で測った速さ (`liveSpeed`)。測る前は null */
  speed: number | null;
}

/**
 * **ライブのエンコーダを選ぶ。** 返すのは使う GPU のデバイス (順に割り振る)。空ならソフトウェア (H.265 と AV1 は、測った結果で
 * ソフトウェアが間に合う段だけ。`live.softwareFits`)。
 *
 * - 手で選んでいればそれ (`software` は GPU を使わない。H.265 は「使わない」)
 * - 自動は、実時間に間に合う GPU (速さが 1.0 以上か、測る前)。CPU を録画のエンコードとその場の変換に残すため GPU を先にする
 * - 間に合う GPU が無ければ、H.265 と AV1 はソフトウェア。H.264 は x264 が間に合えば x264、x264 も間に合わなければ
 *   測った速さがいちばん速いもの (x264 の速さが無ければ今までの順の GPU) にして `slow` にする
 */
export function chooseLive(o: {
  codec: HwCodec;
  gpus: readonly LiveGpu[];
  /** x264 の速さ (H.264 だけ)。測る前は null */
  software: number | null;
  /** 手で選んだもの (いま使えるものだけ)。自動は null */
  manual: string | null;
}): { devices: string[]; slow: boolean } {
  if (o.manual === HW_SOFTWARE) return { devices: [], slow: false };
  if (o.manual === HW_EVERY)
    return { devices: o.gpus.map((g) => g.device), slow: false };
  if (o.manual !== null) return { devices: [o.manual], slow: false };
  const realtime = o.gpus.filter((g) => g.speed === null || g.speed >= 1);
  if (realtime.length > 0)
    return { devices: realtime.map((g) => g.device), slow: false };
  if (o.codec !== "h264") return { devices: [], slow: false };
  const software = o.software;
  if (software === null && o.gpus.length === 0)
    return { devices: [], slow: false };
  if (software !== null && software >= 1) return { devices: [], slow: false };
  const fastest = o.gpus.reduce<LiveGpu | null>(
    (best, g) =>
      best === null || (g.speed ?? 0) > (best.speed ?? 0) ? g : best,
    null,
  );
  if (
    fastest === null ||
    (software !== null && software > (fastest.speed ?? 0))
  )
    return { devices: [], slow: true };
  return { devices: [fastest.device], slow: true };
}

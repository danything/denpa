/**
 * **同時に動かす本数を決める純粋な関数** (録画のエンコードの上限・GPU に載せる録画の本数・その場の変換の残り)。
 * 測った値と、いま動いているものを受け取り、ファイルも時計も DB も見ずに決める。動いているものを数えるのは `device-use.ts`、
 * 考え方は docs/encode.md「同時に動かす本数」
 */

import { HW_SOFTWARE } from "../hw";

/**
 * **録画のエンコードに使ってよい CPU と GPU の割合。** 残りの 2 割はライブとその場の変換に残す。測った値ではなく、
 * 設計で決めた初期値で、ライブの記録から出す仕組みは作らない。録画のエンコードは nice 19 で動くが、SMT の同じ物理コアの
 * もう一方は取り返せず、GPU には nice が効かないため、使い切る前提では見積もらない
 */
export const HEADROOM = 0.8;

/**
 * **測る前と、測れないときの本数。** 録画のエンコードは 2 本 (`ENCODE_CONCURRENCY` があればその本数)。
 * その場の変換は GPU が無ければ 2 本、あれば 4 本。ドライバから同時にエンコードできる本数を取得する方法は無いので、今までの既定をそのまま使う。
 * VA-API はセッション数の上限を返さず、NVENC の消費者向けの上限もドライバからは取得できない。
 * 測ったあとも、録画の CPU の本数とその場の変換の CPU の枠の下限に使う。2 本を同時に動かしたときの合計の速さは測らないので、今より減らす根拠が無い
 */
export const ENCODE_DEFAULT = 2;
const TRANSCODE_DEFAULT = { cpu: 2, gpu: 4 } as const;

/** CPU の場所の名前 (表 `encode_measurements` の `encoder` と同じ)。GPU はデバイスの path */
export const CPU = HW_SOFTWARE;

/**
 * 数えるものの種類。
 *
 * - `live` … 段 0 を変換しているライブ (同じ局を何人で観ていてもエンコードが 1 本なら 1)
 * - `transcode` … その場の変換・追っかけ・段を下げたライブ (枠を取って断るもの)
 * - `record` … 録画のエンコード (ソフトウェアも `CPU` に数えるが、本数を見るのは GPU のデバイスだけ。CPU の本数は `encode-slots.ts`)
 * - `measure` … エンコーダを測っている GPU の ffmpeg
 */
export type Use = "live" | "transcode" | "record" | "measure";

/**
 * ライブのソフトウェアの AV1・H.265 の 1 本の重さ (x264 の段 0 の 1 本を 1 とする) と maxrss (バイト。分からなければ null)。
 * 測った行から取る (`encode-choose.ladderLoads`)
 */
export interface LiveLoad {
  weight: number;
  rss: number | null;
}

/** 動いているもの 1 つ */
export interface Usage {
  /** `CPU` か GPU のデバイスの path */
  place: string;
  use: Use;
  /** 変換のコーデック (CPU の AV1 を数えるのに使う)。録画と測るものは null */
  codec: string | null;
  /** 段 (`#lib/rungs.ts`)。省けば 0 */
  rung?: number;
  /**
   * 測った行から取った重さと maxrss (`live-load.usageLoad`)。CPU で 1080i の MPEG-2 を変換するソフトウェアの AV1・H.265 で、
   * その段が使えるものだけ。数えた時点 (`device-use.holdUse`・`Held.move`) で決め、動いている間は変えない。
   * 無ければ CPU は 1 本、GPU は `share`、メモリは変換 1 本の値 (`RoomInput.memory.transcode`) で数える
   */
  load?: LiveLoad | null;
}

/** 始めるもの (`transcodeRoom`) */
export interface RoomForm {
  codec: string;
  /** 段 (`#lib/rungs.ts`)。省けば 0 */
  rung?: number;
  /** 1080i の MPEG-2 を変換するか。省けば偽 */
  interlaced?: boolean;
  /** 段 0 のライブか、枠を取る変換か。省けば `transcode` */
  use?: "live" | "transcode";
}

/** その場の変換の残りを出す材料 */
export interface RoomInput {
  /**
   * 並べられる本数 (場所ごと)。null は並べられる本数をまだ測っていない (CPU の値が無い)。
   * そのときは今までの 1 つの枠 (`TRANSCODE_DEFAULT`) で数え、ライブと録画は数えない
   */
  parallel: ReadonlyMap<string, number> | null;
  /** GPU の変換 1 本が使う CPU を、x264 の変換 1 本を 1 として表したもの (デバイスごと)。分からないデバイスは 0 */
  share: ReadonlyMap<string, number>;
  /** いま動いているもの */
  uses: readonly Usage[];
  /** 測る前の枠を決める、ライブで GPU を使えるか */
  gpuAny: boolean;
  /**
   * ソフトウェアの AV1・H.265 の、使える段ごとの重さ (`<コーデック>:<段>`。`live-load.liveLoads`)。1080i の MPEG-2 を
   * CPU で変換するものを始めるときに引く。無いものは 1 本で数える
   */
  loads: ReadonlyMap<string, LiveLoad>;
  /**
   * メモリ。`half` は使えるメモリの半分、`held` は動いている録画のエンコードと測る ffmpeg の maxrss の和、
   * `transcode` は変換 1 本の maxrss (分からなければ null。メモリでは絞らない)。単位はバイト
   */
  memory: { half: number; held: number; transcode: number | null };
}

/** 変換のうち、CPU の AV1 (svt-av1) に許す本数。x264 より重く nice も付かないので、今の既定の本数まで */
const CPU_AV1_MOST = TRANSCODE_DEFAULT.cpu;

/** 変換 (段 0 のライブと、枠を取る変換) か */
export const isConversion = (use: Use) => use === "live" || use === "transcode";

/** 場所ごとの数 */
function countOn(
  uses: readonly Usage[],
  place: string,
  match: (u: Usage) => boolean,
): number {
  return uses.filter((u) => u.place === place && match(u)).length;
}

/** 浮動小数の割り算で 1.9999… になったものを 2 にして切り捨てる */
const floorOf = (value: number) => Math.floor(value + 1e-9);

/** 動いているもの 1 つが使う CPU (x264 の段 0 の 1 本を 1 とする)。CPU は測った重さか 1 本、GPU は `share` */
function cpuOf(input: RoomInput, u: Usage): number {
  if (!isConversion(u.use)) return 0;
  if (u.place === CPU) return u.load?.weight ?? 1;
  return input.share.get(u.place) ?? 0;
}

/** 始めるものの、測った重さと maxrss (`RoomInput.loads`)。CPU で 1080i の MPEG-2 を変換するソフトウェアの AV1・H.265 だけ */
function loadOf(
  input: RoomInput,
  place: string,
  form: RoomForm,
): LiveLoad | null {
  if (place !== CPU || form.interlaced !== true) return null;
  return input.loads.get(`${form.codec}:${form.rung ?? 0}`) ?? null;
}

/**
 * **今の下限 2 本と `CPU_AV1_MOST` をかけるか。** 枠を取る変換 (`transcode`) のうち、前からソフトウェアで変換してよいもの
 * (H.264 と段 0 の AV1) だけ。段 1〜3 の AV1 と H.265、段 0 のライブは、残りが重さ以上のときだけ始める
 */
function floored(form: RoomForm): boolean {
  return (
    (form.use ?? "transcode") === "transcode" &&
    (form.codec === "h264" || (form.codec === "av1" && (form.rung ?? 0) === 0))
  );
}

/** 測ったあとの、その場所の残り (メモリを見る前) */
function placeRoom(input: RoomInput, place: string, form: RoomForm): number {
  const parallel = input.parallel as ReadonlyMap<string, number>;
  const { uses } = input;
  if (place !== CPU) {
    // 並べられる本数を測れなかった GPU は、測る前の GPU の枠と同じ本数とみる
    const most = parallel.get(place) ?? TRANSCODE_DEFAULT.gpu;
    return most - countOn(uses, place, () => true);
  }
  const most = parallel.get(CPU) ?? TRANSCODE_DEFAULT.cpu;
  let used = 0;
  for (const u of uses) used += cpuOf(input, u);
  const weight = loadOf(input, place, form)?.weight ?? 1;
  let room = floorOf((most - used) / weight);
  if (!floored(form)) return room;
  // 下限の 2 本からはライブを引かない (今の数え方と同じ)。x264 の段 0 が 1 本でも間に合わない機械で、追っかけと変換が全部閉じないため
  const transcodes = countOn(uses, CPU, (u) => u.use === "transcode");
  room = Math.max(room, TRANSCODE_DEFAULT.cpu - transcodes);
  if (form.codec === "av1")
    room = Math.min(
      room,
      CPU_AV1_MOST -
        countOn(uses, CPU, (u) => u.use === "transcode" && u.codec === "av1"),
    );
  return room;
}

/**
 * **その場所で、あと何本始められるか。** 0 以下なら始めない (負になりうる)。
 *
 * - 測る前 (`parallel` が null) は今までの 1 つの枠。GPU が無ければ 2 本、あれば 4 本から、その場の変換・追っかけ・段を下げたライブの本数を引く
 * - 測ったあとの GPU は、並べられる本数から、そのデバイスで動いているもの全部 (ライブ・変換・録画・測っているもの) を引く
 * - 測ったあとの CPU は、並べられる本数から CPU の変換とライブ、GPU の変換が使う CPU (`share`) を引く。録画は nice 19 で譲るので引かない。
 *   CPU で動くものは x264 の段 0 の 1 本を 1 とし、ソフトウェアの AV1・H.265 は測った重さで数える (`Usage.load`)。
 *   残りを始めるものの重さで割って切り捨てる。H.264 と段 0 の AV1 の変換には今の既定の 2 本を下限にし (下限からはライブを引かない)、
 *   AV1 は 2 本まで (`floored`)
 * - メモリは全部の場所で 1 つ。半分から録画と測るもののぶんと、動いている変換のぶん (測った maxrss か変換 1 本の値) を引き、
 *   始めるもののぶんで割る。CPU の下限より優先する (超えて OOM になると、録っている途中の録画も切れるため)
 */
export function transcodeRoom(
  input: RoomInput,
  place: string,
  form: RoomForm,
): number {
  if (input.parallel === null)
    return (
      (input.gpuAny ? TRANSCODE_DEFAULT.gpu : TRANSCODE_DEFAULT.cpu) -
      input.uses.filter((u) => u.use === "transcode").length
    );
  const room = placeRoom(input, place, form);
  const { transcode, half, held } = input.memory;
  const one = loadOf(input, place, form)?.rss ?? transcode;
  if (one === null || !(one > 0)) return room;
  let used = 0;
  for (const u of input.uses)
    if (isConversion(u.use)) used += u.load?.rss ?? transcode ?? 0;
  return Math.min(room, floorOf((half - held - used) / one));
}

/**
 * **画面に出す、その場の変換の本数。** 何も動いていないときに、全部の場所で始められる本数の和 (H.264 で数える)。
 * 測る前は今の 1 つの枠の本数
 */
export function transcodeTotal(input: RoomInput): number {
  const idle: RoomInput = { ...input, uses: [] };
  const h264: RoomForm = { codec: "h264" };
  if (input.parallel === null) return transcodeRoom(idle, CPU, h264);
  const places = new Set([CPU, ...input.parallel.keys()]);
  let sum = 0;
  for (const place of places) sum += Math.max(0, placeRoom(idle, place, h264));
  const { transcode, half, held } = input.memory;
  if (transcode !== null && transcode > 0)
    sum = Math.min(sum, Math.max(0, Math.floor((half - held) / transcode)));
  return sum;
}

/**
 * **GPU に載せる録画の本数の上限** (デバイスごと)。min(並べられる本数 − 1, 2) で、少なくとも 1 本。1 本はライブのために残す。
 * 2 を超えないのは、並べられる本数はライブの引数で測った値で、録画の引数はそれより重いため。
 * 並べられる本数をまだ測っていないデバイスと、手で選んだ GPU は 2 本 (今と同じ本数)
 */
export function recordCap(parallel: number | null, manual: boolean): number {
  if (manual || parallel === null) return ENCODE_DEFAULT;
  return Math.max(1, Math.min(parallel - 1, ENCODE_DEFAULT));
}

/** 録画のエンコードの上限を出す材料 */
export interface LimitInput {
  /** 使えるコアの数 (cgroup の上限があればそちら) */
  cores: number;
  /** 選んだエンコーダの、1 本が使うコアの数の平均。分からなければ null (測る前) */
  avgCores: number | null;
  /** 録画のエンコードに使ってよいメモリ (バイト。`recordBudget`) */
  budget: number;
  /** 録画のエンコード 1 本の maxrss の見積もり (バイト)。分からなければ null */
  rss: number | null;
  /** 終わった実際のジョブの maxrss を 1 つでも覚えているか (`encode-memory.jobsKnown`) */
  jobsKnown: boolean;
  /** 前の起動で落ちたときの上限 (落ちた本数 − 1)。無ければ null */
  crashCap: number | null;
  /** 環境変数 `ENCODE_CONCURRENCY`。無ければ null */
  env: number | null;
}

/** 録画のエンコードの上限と、何で絞ったか (画面の 1 行に添える) */
export interface Limit {
  limit: number;
  /**
   * CPU で出した本数より少なくした理由。`crash` は前の起動がエンコードの途中で終了した、`unknown` は録画のエンコードのメモリを
   * まだ確かめていない、`memory` は使えるメモリ、`env` は `ENCODE_CONCURRENCY`
   */
  by: "crash" | "unknown" | "memory" | "env" | null;
}

/**
 * **録画のエンコードの上限** (ffmpeg の本数)。
 *
 * - CPU: 使えるコア × `HEADROOM` ÷ 1 本が使うコアの数の平均を切り捨て、`ENCODE_DEFAULT` を下限にする。分からなければ
 *   `ENCODE_CONCURRENCY` (無ければ 2)
 * - メモリ: 予算 ÷ 1 本の maxrss を切り捨て、少なくとも 1 本。実際のジョブの値を 1 つも覚えていない間は 2 本まで、前の起動で落ちたら
 *   落ちた本数 − 1 まで (2 本まで)。CPU の下限より優先する
 * - 最後に `ENCODE_CONCURRENCY` 以下にする (下限の 2 より優先)
 */
export function recordLimit(o: LimitInput): Limit {
  const byCpu =
    o.avgCores === null || !(o.avgCores > 0)
      ? (o.env ?? ENCODE_DEFAULT)
      : Math.max(Math.floor((o.cores * HEADROOM) / o.avgCores), ENCODE_DEFAULT);
  // 同じ本数なら先に並べた理由を出す (落ちた・まだ確かめていない・メモリ)
  const caps: [number, NonNullable<Limit["by"]>][] = [];
  if (o.crashCap !== null)
    caps.push([Math.min(ENCODE_DEFAULT, Math.max(1, o.crashCap)), "crash"]);
  if (!o.jobsKnown) caps.push([ENCODE_DEFAULT, "unknown"]);
  if (o.rss !== null && o.rss > 0)
    caps.push([Math.max(1, Math.floor(o.budget / o.rss)), "memory"]);
  let limit = byCpu;
  let by: Limit["by"] = null;
  let least = Infinity;
  for (const [cap, reason] of caps)
    if (cap < least) {
      least = cap;
      if (cap < byCpu) {
        limit = cap;
        by = reason;
      }
    }
  if (o.env !== null && o.env < limit) {
    limit = o.env;
    by = "env";
  }
  return { limit: Math.max(1, limit), by };
}

/**
 * **録画のエンコードに使ってよいメモリ** (バイト)。使えるメモリの半分から、その場の変換の下限 2 本ぶん、測る ffmpeg 1 本ぶん、
 * 動いている段 0 を変換しているライブのぶんを先に引いた残り。ライブは測った maxrss (`Usage.load`) があればそれ、無ければ変換 1 本の値
 */
export function recordBudget(o: {
  half: number;
  transcode: number | null;
  measure: number;
  /** 動いている段 0 のライブの、測った maxrss (無ければ null。`device-use.liveRssInUse`) */
  lives: readonly (number | null)[];
}): number {
  const one = o.transcode ?? 0;
  let lives = 0;
  for (const rss of o.lives) lives += rss ?? one;
  return o.half - TRANSCODE_DEFAULT.cpu * one - o.measure - lives;
}

/** 録画のエンコードを始める方式を選ぶ材料 (`pickStart`)。`W` は方式 (GPU のデバイスを持つ)。`undefined` はソフトウェア */
export interface StartInput<W extends { device: string }> {
  /** 試す段 (`encode-choice.recordSteps`)。`good` は画質の劣る候補でないか */
  steps: readonly { ways: readonly (W | undefined)[]; good: boolean }[];
  /** 手で選んだか (次の候補が無いのと同じに扱う) */
  manual: boolean;
  /** ジョブの 1 本目のコーデック (`encoder.pump` が選ぶ)。2 本目からは上限だけを見る */
  lead: boolean;
  /** 元の TS が置き場を埋めつつあるか (画質の劣らない次の段も選べる) */
  pressure: boolean;
  /** そのデバイスで数える録画の本数 (録画のエンコード・測っている ffmpeg・先に空きを待っているコーデック) */
  busy: (device: string) => number;
  /** そのデバイスの上限 (`recordCap`) */
  cap: (device: string) => number;
  /** 並べられる本数を測ったデバイスで、ライブかその場の変換が動いているか */
  live: (device: string) => boolean;
}

/**
 * **録画のエンコードを始める方式を選ぶ。** 空いていなければ null。段ごとに、上限より下の GPU (かソフトウェア) を選ぶ。
 *
 * - 選ぶのは先頭の段だけ。`lead` で `pressure` なら、画質の劣らない次の段も選べる
 * - `lead` は、同じ段の中でライブの無い GPU を先に選ぶ。全部にライブがあれば、次の候補が無いコーデック (段が 1 つだけ・手で選んだ)
 *   だけ選ぶ (ほかへ逃がせない)。そうでなければ次の段を見る (無ければ null)
 * - 2 本目からのコーデックは上限だけを見る
 */
export function pickStart<W extends { device: string }>(
  o: StartInput<W>,
): { way: W | undefined } | null {
  if (o.steps.length === 0) return { way: undefined };
  const noNext = o.manual || o.steps.length === 1;
  const tried =
    o.lead && o.pressure
      ? o.steps.filter((step, i) => i === 0 || step.good)
      : o.steps.slice(0, 1);
  for (const step of tried) {
    const open = step.ways.filter(
      (way) => way === undefined || o.busy(way.device) < o.cap(way.device),
    );
    if (open.length === 0) continue;
    if (!o.lead) return { way: open[0] };
    const quiet = open.findIndex(
      (way) => way === undefined || !o.live(way.device),
    );
    if (quiet >= 0) return { way: open[quiet] };
    if (noNext) return { way: open[0] };
  }
  return null;
}

/** デバイスの空きを待っている 1 つ (`waitQueue`)。`devices` は待っているデバイス (選んだ段の GPU) */
export interface Waiter {
  devices: ReadonlySet<string>;
}

/**
 * **デバイスの空きを待っている、録画の 2 本目からのコーデックの列** (待ち始めた順)。`ahead` をデバイスの本数に足して選び
 * (`pickStart` の `busy`)、空いたデバイスを、新しいジョブの 1 本目より先に、先に待っていたコーデックへ回す
 */
export function waitQueue() {
  const list: Waiter[] = [];
  return {
    join(waiter: Waiter): void {
      list.push(waiter);
    },
    leave(waiter: Waiter): void {
      const at = list.indexOf(waiter);
      if (at >= 0) list.splice(at, 1);
    },
    /** そのデバイスを待っている数。`self` を渡せば、それより先に待ち始めたものだけ */
    ahead(device: string, self: Waiter | null = null): number {
      let n = 0;
      for (const waiter of list) {
        if (waiter === self) break;
        if (waiter.devices.has(device)) n++;
      }
      return n;
    },
  };
}

/** 4K の局の録画を同時にエンコードする本数。4K の svt-av1 は 1 本で 1080p の数倍のメモリを使い、測っていない (4K の局は測らない) ため */
export const UHD_MOST = 2;

/**
 * **待っているジョブを今始めてよいか** (`encoder.pump`。方式を選ぶ前に見る)。始めてよければ null。
 *
 * - `uhd`: 4K の局の録画が `UHD_MOST` 本動いている。そのジョブ (同じ録画のジョブも) を飛ばして次を見る
 * - `memory`: 動いているジョブのメモリに見積もりを足すと予算を超える。そこで止める (後ろのジョブも始めない)。
 *   動いているジョブが無ければ始める (1 本も動かせなくならないため)
 */
export function admitJob(o: {
  uhd: boolean;
  /** 動いている 4K の局の録画の本数 */
  uhdRunning: number;
  /** 動いているジョブの本数 */
  running: number;
  /** 動いているジョブのメモリの和 (バイト。`encoder.runningRss`) */
  rss: number;
  /** このジョブの見積もり (バイト。`encode-memory.recordEstimate`。分からなければ 0) */
  estimate: number;
  /** 録画のエンコードに使ってよいメモリ (バイト。`recordBudget`) */
  budget: number;
}): "uhd" | "memory" | null {
  if (o.uhd && o.uhdRunning >= UHD_MOST) return "uhd";
  if (o.running > 0 && o.estimate > 0 && o.rss + o.estimate > o.budget)
    return "memory";
  return null;
}

/** 1 回の `encoder.pump` で飛ばす録画の数の上限 (`recordsClosed`) */
export const SKIP_MOST = 8;

/**
 * **この回の `encoder.pump` で、もう録画のエンコードを始められないか。** 始められなければ CM 検出のジョブだけを見る
 * (GPU を使わないので、飛ばした録画の後ろで待たせない)。
 *
 * - 飛ばした録画が `SKIP_MOST` に達した。飛ばすたびに待ち行列を引き直し、元の TS を読んで 4K か確かめることもあるので、
 *   取り込んだ録画が何百も待っていると、ライブの間もイベントループを止めるため。始めたジョブは数えない (枠の数で止まる)
 * - 1080p の方式を選べず、4K も選べないか 4K の局の録画が `UHD_MOST` 本動いている
 */
export function recordsClosed(o: {
  /** この回で飛ばした録画の数 */
  skipped: number;
  /** この回で 1080p・4K の方式を選べなかったか */
  noHd: boolean;
  noUhd: boolean;
  uhdRunning: number;
}): boolean {
  return (
    o.skipped >= SKIP_MOST || (o.noHd && (o.noUhd || o.uhdRunning >= UHD_MOST))
  );
}

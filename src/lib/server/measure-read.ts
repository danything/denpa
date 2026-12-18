/**
 * **エンコーダを測るときの、読む・決める純粋な関数** (`encode-measure.ts` が使う)。
 * ffmpeg の出力 (`-benchmark`・xpsnr)、cgroup の上限、機材の組み合わせ、測り始めてよいか・止めるかを、ファイルも時計も見ずに決める
 */

import { createHash } from "node:crypto";

import type { Rung } from "../rungs";

/** `-benchmark` の値。時間は秒、maxrss はバイト */
interface Benchmark {
  utime: number;
  stime: number;
  rtime: number;
  maxrss: number | null;
}

const BENCH_TIME = /bench: utime=([\d.]+)s stime=([\d.]+)s rtime=([\d.]+)s/;
/** ffmpeg 7 からは `KiB`、それより前は `kB`。どちらも 1024 バイト */
const BENCH_RSS = /bench: maxrss=(\d+)(?:KiB|kB)/;

/**
 * **ffmpeg の `-benchmark` の行を読む。** 終わったときに出る 2 行 (`bench: utime=… stime=… rtime=…` と
 * `bench: maxrss=…KiB`)。時間の行が無ければ null (途中で落ちた・`-benchmark` を付け忘れた)。
 * maxrss の行が無い OS では maxrss だけ null にする
 */
export function parseBenchmark(
  stderr: string,
  platform: string = process.platform,
): Benchmark | null {
  const time = BENCH_TIME.exec(stderr);
  if (time === null) return null;
  return {
    utime: Number(time[1]),
    stime: Number(time[2]),
    rtime: Number(time[3]),
    maxrss: parseMaxrss(stderr, platform),
  };
}

/**
 * `-benchmark` の `bench: maxrss=…` の行だけを読む (バイト)。録画のエンコードが終わったときのピークにも使う。無ければ null。
 *
 * ffmpeg (`fftools/ffmpeg.c` の `getmaxrss`) は `getrusage` の `ru_maxrss` に 1024 を掛けてバイトとみなし、1024 で割って KiB として出す。
 * Linux の `ru_maxrss` は KiB なので出た数は KiB だが、macOS の `ru_maxrss` はもともとバイトなので、出た数がそのままバイトになる。
 * Windows は `PeakPagefileUsage` (バイト) を使うので KiB
 */
export function parseMaxrss(
  stderr: string,
  platform: string = process.platform,
): number | null {
  const rss = BENCH_RSS.exec(stderr);
  if (rss === null) return null;
  return platform === "darwin" ? Number(rss[1]) : Number(rss[1]) * 1024;
}

/**
 * **Linux の `/proc/<pid>/status` から、メモリのピーク (VmHWM) をバイトで読む。** 動いている録画のエンコードの値に使う
 * (`-benchmark` は終わったときにしか出ず、OOM で落ちると残らないため)。読めなければ null
 */
export function parseVmHwm(status: string | null): number | null {
  const found = status === null ? null : /^VmHWM:\s+(\d+)\s+kB/m.exec(status);
  return found === null ? null : Number(found[1]) * 1024;
}

/** xpsnr が終わったときに出す行の輝度。同じ映像なら `inf` */
const XPSNR_LUMA = /XPSNR\s+y:\s*(inf|[\d.]+)/i;

/** **xpsnr の輝度 (dB) を読む。** 行が無ければ null (フィルタが組まれていない・映像の大きさが合わない) */
export function parseXpsnr(stderr: string): number | null {
  const found = XPSNR_LUMA.exec(stderr);
  if (found === null) return null;
  return found[1]!.toLowerCase() === "inf"
    ? Number.POSITIVE_INFINITY
    : Number(found[1]);
}

/** 機材の組み合わせ。どれかが変われば、測った結果は前の組み合わせのものになる */
export interface RigParts {
  /** CPU の型番 */
  cpu: string;
  /** 使えるコアの数 (`usableCores`) */
  cores: number;
  /** GPU のデバイスごとの名前と作り手・ドライバ (`deviceIdentity`)。見つかった順 */
  devices: string[];
  /** `ffmpeg -version` の 1 行目 */
  ffmpeg: string;
  /** 測るエンコーダごとの引数 (エンコードの引数を作る関数が返したもの) */
  args: string[];
}

/**
 * **機材の組み合わせの印。** 部品を並べた文字列の SHA-256 の先頭 16 文字。
 * GPU の挿し替え、denpa を上げてエンコードの引数か ffmpeg が変わったときに変わる
 */
export function rigKey(parts: RigParts): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        parts.cpu,
        parts.cores,
        parts.devices,
        parts.ffmpeg,
        parts.args,
      ]),
    )
    .digest("hex")
    .slice(0, 16);
}

/**
 * **デバイスの作り手とドライバの名前。** 測った結果を使うのは、これまで一致したエンコーダだけ (同じパスに挿し替えた別の GPU を測る前として扱う)。
 *
 * - `/dev/dri/renderD*` は sysfs の PCI の作り手と型番 (`vendor`・`device`) と、カーネルのドライバの名前 (`driver` のリンク先)
 * - NVIDIA の GPU (`/dev/nvidia*`) はドライバのバージョンの 1 行目 (`/proc/driver/nvidia/version`)
 * - それ以外 (Windows・Mac・Android・Rockchip MPP・V4L2 M2M) は画面に出す名前 (`label`) だけ
 *
 * `read` はファイルの中身、`link` はリンク先の名前を返す。読めなければ null
 */
export function deviceIdentity(
  device: { path: string; label: string },
  read: (path: string) => string | null,
  link: (path: string) => string | null,
): string {
  const parts = [device.label];
  const drm = drmParts(device.path, read, link);
  if (drm !== null) parts.push(...drm);
  else if (/\/dev\/nvidia\d+$/.test(device.path)) {
    parts.push(
      read("/proc/driver/nvidia/version")?.split("\n")[0]?.trim() ?? "",
    );
  }
  return parts.join(" ");
}

/**
 * `/dev/dri/renderD*` の sysfs の PCI の作り手と型番 (`vendor`・`device`) と、カーネルのドライバの名前 (`driver` のリンク先)。
 * 読めなかったものは空。`/dev/dri/renderD*` でなければ null
 */
function drmParts(
  path: string,
  read: (path: string) => string | null,
  link: (path: string) => string | null,
): string[] | null {
  const render = /\/dev\/dri\/(renderD\d+)$/.exec(path);
  if (render === null) return null;
  const base = `/sys/class/drm/${render[1]}/device`;
  return [
    read(`${base}/vendor`)?.trim() ?? "",
    read(`${base}/device`)?.trim() ?? "",
    link(`${base}/driver`) ?? "",
  ];
}

/**
 * **GPU の型番** (作り手と型番の番号・ドライバ)。同じ型番の GPU は同じ結果になるので、録画の選び方で 1 つの候補にまとめる
 * (`encode-choice.ts`)。`/dev/dri/renderD*` の sysfs から 3 つとも読めたときだけ返す。ほか (NVIDIA・Windows・Mac・Android など) は
 * 型番を読めないので null (まとめない)
 */
export function deviceModel(
  device: { path: string },
  read: (path: string) => string | null,
  link: (path: string) => string | null,
): string | null {
  const parts = drmParts(device.path, read, link);
  return parts !== null && parts.every((p) => p !== "")
    ? parts.join(" ")
    : null;
}

/** 上限なしとみなす値。cgroup v1 は上限なしを 2^63 に近い数 (ページの大きさで切り捨てたもの) で書く */
const UNLIMITED = 2 ** 60;

/**
 * cgroup v2 の `cpu.max` (`<quota> <period>`。上限なしは `max <period>`) を、使えるコアの数にする。上限なし・読めなければ null
 */
export function parseCpuMax(text: string | null): number | null {
  if (text === null) return null;
  const [quota, period] = text.trim().split(/\s+/);
  return cpuQuota(quota, period);
}

/** cgroup v1 の `cpu.cfs_quota_us` と `cpu.cfs_period_us` を、使えるコアの数にする。上限なし (`-1`) なら null */
function cpuQuota(
  quota: string | undefined,
  period: string | undefined,
): number | null {
  const q = Number(quota);
  const p = Number(period);
  if (!Number.isFinite(q) || !Number.isFinite(p) || q <= 0 || p <= 0)
    return null;
  return q / p;
}

/** cgroup のメモリの上限 (バイト)。v2 の `max`、v1 の `-1` やとても大きな数は上限なしで null */
export function parseMemoryLimit(text: string | null): number | null {
  if (text === null) return null;
  const value = Number(text.trim());
  if (!Number.isFinite(value) || value <= 0 || value >= UNLIMITED) return null;
  return value;
}

/**
 * **コンテナの CPU とメモリの上限を cgroup から読む。** v2 (`/sys/fs/cgroup/cpu.max`・`memory.max`) を先に、
 * 無ければ v1 (`cpu.cfs_quota_us`・`memory.limit_in_bytes`。Synology などで多い)。上限なしは null。
 * `os.cpus()` と `os.totalmem()` はホストの値を返すので、上限を付けたポッドではこちらが要る
 */
export function cgroupLimits(read: (path: string) => string | null): {
  cpus: number | null;
  memory: number | null;
} {
  const v2Cpu = read("/sys/fs/cgroup/cpu.max");
  const v2Memory = read("/sys/fs/cgroup/memory.max");
  const cpus =
    v2Cpu !== null
      ? parseCpuMax(v2Cpu)
      : (["cpu", "cpu,cpuacct"]
          .map((dir) =>
            cpuQuota(
              read(`/sys/fs/cgroup/${dir}/cpu.cfs_quota_us`)?.trim(),
              read(`/sys/fs/cgroup/${dir}/cpu.cfs_period_us`)?.trim(),
            ),
          )
          .find((value) => value !== null) ?? null);
  const memory =
    v2Memory !== null
      ? parseMemoryLimit(v2Memory)
      : parseMemoryLimit(read("/sys/fs/cgroup/memory/memory.limit_in_bytes"));
  return { cpus, memory };
}

/**
 * 測るものの種類。`one` はエンコーダを 1 本ずつ測るもの (ほかと並んでも測り、印を付ける)。
 * `idle` は空いている前提で測るもの (印を外す測り直しと、並べられる本数)
 */
export type MeasureKind = "one" | "idle";

/** 測り始めてよいか・止めるかを決める材料 */
export interface GateInput {
  kind: MeasureKind;
  /** GPU のエンコーダを測るか */
  gpu: boolean;
  /** 録画のエンコードの枠の使われている数 (`encode-slots.ts`。ffmpeg の本数) */
  encodes: number;
  /** 変換するライブ・追っかけ・その場の変換の数 (`device-use.conversionsInUse`) */
  conversions: number;
  /** 最後の変換が終わってからの時間 (ms)。まだ終わったことが無ければ Infinity */
  sinceConversion: number;
  /** maxrss が 1 つも分かっていない間に、測ってよい録画のエンコードの本数 (min(`ENCODE_CONCURRENCY`, `ENCODE_DEFAULT`)) */
  firstLimit: number;
  /**
   * メモリ。`known` は測った ffmpeg か実際のジョブの maxrss が 1 つでも分かっているか。`running` は動いている録画のエンコードの maxrss の和、
   * `estimate` は測る ffmpeg の見積もり、`budget` は録画のエンコードと測る ffmpeg に使ってよい量 (バイト)
   */
  memory: { known: boolean; running: number; estimate: number; budget: number };
}

/** 待っている理由。画面の「〜が終わってから測ります」に使う */
export type GateWait = "conversion" | "encode" | "memory";

/**
 * **変換が終わってから、GPU と空いている前提の測定を始めるまで空ける時間 (ms)。** ライブの局を切り替えると、前の変換が終わってから
 * 次の変換が始まるまでに少し間が空く。その間に測り始めると、次のライブが測る ffmpeg の終わるのを待つ (`live.MEASURE_YIELD_WAIT`)。
 * 局を続けて切り替えても待たないよう、切り替えの間より十分長くする
 */
export const CONVERSION_QUIET = 30_000;

/**
 * **測り始めてよいか。** よければ null、待つなら理由。
 *
 * - 空いている前提で測るもの (`idle`) は、録画のエンコードも変換も 1 本も無いときだけ
 * - GPU は nice が効かないので、変換が無いときだけ (デバイスを問わずに数える。`measure-signals.ts`)
 * - 空いている前提のものと GPU は、最後の変換が終わってから `CONVERSION_QUIET` たつまで待つ
 * - maxrss が 1 つも分かっていない間は、録画のエンコードが `firstLimit` 本より少ないときだけ。
 *   分かっていれば、動いているものの和に見積もりを足して予算に収まるときだけ。録画のエンコードが 1 本も無ければ、予算を超えても測る
 *   (始まらないままだと値を覚える機会も来ないため)
 */
export function measureGate(input: GateInput): GateWait | null {
  const quiet = input.sinceConversion >= CONVERSION_QUIET;
  if (input.kind === "idle") {
    if (input.conversions > 0 || !quiet) return "conversion";
    if (input.encodes > 0) return "encode";
    return null;
  }
  if (input.gpu && (input.conversions > 0 || !quiet)) return "conversion";
  if (!input.memory.known)
    return input.encodes < input.firstLimit ? null : "encode";
  return overBudget(input) ? "memory" : null;
}

/** 録画のエンコードが動いていて、そのピークの和に測る ffmpeg の見積もりを足すと予算を超えるか (maxrss が分かっているとき) */
function overBudget(input: GateInput): boolean {
  return (
    input.memory.known &&
    input.encodes > 0 &&
    input.memory.running + input.memory.estimate > input.memory.budget
  );
}

/**
 * **測っている ffmpeg を止めて結果を捨てるか。** 測り始めたあとで、次のどれかになったとき。
 *
 * - 空いている前提で測るもの (`idle`) で、録画のエンコードか変換が始まった
 * - GPU を測っていて、変換が始まった
 * - maxrss が 1 つも分かっていない間に、録画のエンコードが `firstLimit` 本に達した
 * - maxrss が分かっていて、録画のエンコードが始まり、始めるときと同じ予算を超えた
 *   (録画のエンコードが無いときに測り始めると、あとで `ENCODE_CONCURRENCY` 本が並んでメモリが足りなくなるため)
 */
export function measureAbort(input: GateInput): boolean {
  if (input.kind === "idle") return input.encodes > 0 || input.conversions > 0;
  if (input.gpu && input.conversions > 0) return true;
  if (!input.memory.known) return input.encodes >= input.firstLimit;
  return overBudget(input);
}

/**
 * **並べた本数を 1 本増やすか。** 今の本数 `count` のどれかが実時間を割った (速さ 1.0 未満) か、開けなかったら、1 本少ない本数で終える。
 * 上限 (`most`) に達したとき、次の 1 本でメモリの半分 (`memoryHalf`) を超える (1 本目の maxrss × 本数) ときも終える。
 * 返すのは、増やすなら null、終えるなら並べられる本数
 */
export function parallelNext(o: {
  count: number;
  speeds: (number | null)[];
  firstRss: number | null;
  memoryHalf: number;
  most: number;
}): number | null {
  if (o.speeds.some((speed) => speed === null || speed < 1)) return o.count - 1;
  if (o.count >= o.most) return o.count;
  if (o.firstRss !== null && o.firstRss * (o.count + 1) > o.memoryHalf)
    return o.count;
  return null;
}

/**
 * **ライブのソフトウェアの AV1・H.265 が間に合うとみる速さ。** 素材の長さ ÷ かかった時間がこれ以上。1.25 は設計で決めた値で、測った値ではない。
 * 録画のエンコードは nice 19 でもライブと SMT の同じ物理コアを取り合い、測るときに入らない音声のエンコードと TS の読み取りもあるので、
 * そのぶんの余裕を見る。測るときは、最初の出力から素材の長さ ÷ これを過ぎたら止めて間に合わないとする (`encode-measure.ts`)
 */
export const SOFTWARE_LIVE_SPEED = 1.25;

/** 段ごとに測るライブのソフトウェアのコーデックと、ffmpeg のエンコーダの名前 */
export const LADDER_ENCODERS = { av1: "libsvtav1", hevc: "libx265" } as const;

/** 段ごとに測るライブのソフトウェアのコーデック */
export type LadderCodec = keyof typeof LADDER_ENCODERS;

/** 段ごとに測る段。測る順は `dueTasks` が決める (軽い段から) */
export const LADDER_RUNGS: readonly Rung[] = [0, 1, 2, 3];

/** 測るエンコーダのうち、行を引くのに使うもの */
export interface DueCandidate {
  purpose: "record" | "live";
  encoder: string;
  kind: string;
  codec: string;
  /** ライブの段。省けば 0 */
  rung?: number;
  /**
   * 段ごとに測るライブのソフトウェアの AV1・H.265 か。軽い段から 1 つずつ、空いているときだけ測り、間に合わないと分かったら
   * 重い段を測らずに `unfit` の行を書く (`dueTasks`)
   */
  ladder?: boolean;
}

/** 表 `encode_measurements` の行のうち、測り直すかを決めるのに使うもの */
export interface DueRow {
  purpose: string;
  encoder: string;
  kind: string;
  codec: string;
  rung: number;
  point: number;
  measured_at: number;
  busy: boolean;
  error: string | null;
  unfit: boolean;
}

/**
 * 1 回ぶんの測る仕事。`redo` は印の付いた値の速さと CPU だけを測り直す。`parallel` は並べられる本数。
 * `unfit` は測らずに「間に合わない」の行を書くだけ (軽い段か同じ段のほかの位置が間に合わなかった)
 */
export interface DueTask<C extends DueCandidate> {
  candidate: C;
  point: number;
  mode: "new" | "redo" | "parallel" | "unfit";
}

/** 仕事に当たる行 */
function rowFor<R extends DueRow>(
  rows: R[],
  task: DueTask<DueCandidate>,
): R | undefined {
  const purpose =
    task.mode === "parallel" ? "parallel" : task.candidate.purpose;
  const rung = task.candidate.rung ?? 0;
  return rows.find(
    (row) =>
      row.purpose === purpose &&
      row.encoder === task.candidate.encoder &&
      row.kind === task.candidate.kind &&
      row.codec === task.candidate.codec &&
      row.rung === rung &&
      row.point === task.point,
  );
}

/**
 * **測る仕事を、測る順に並べる。** 1 本ずつ測るもの (`candidates` の順。素材の位置ごと)、印を外す測り直し、並べられる本数 (最初の位置だけ)、
 * 段ごとに測るもの (`ladder`)。
 *
 * - 行が無いか、`requestedAt` (全部を測り直すよう押した時刻) より前の行は測る
 * - 失敗した行は、`retryAfter` あけてから測る
 * - ほかと並んで測った印 (`busy`) のある行は、速さと CPU だけを測り直す
 * - 段ごとに測るものは、エンコーダとコーデックごとに軽い段 (3 → 0) から、位置の順に 1 つずつ測る。前のものが済むまで次は測らない
 *   (前のものが失敗なら、1 日あけて測り直すまで待つ)。どれかが間に合わない (`unfit`) と分かったら、そのあとの位置 (同じ段の残りと
 *   重い段の全部) は測らずに `unfit` の行を書く仕事を返す。前の組み合わせの合格した行を `measuredRows` が代わりに使わないため。
 *   並べられる本数よりあとに測るのは、録画の選び方とその場の変換の枠に使う値を先に出すため
 */
export function dueTasks<C extends DueCandidate>(o: {
  candidates: C[];
  parallel: C[];
  rows: DueRow[];
  points: readonly number[];
  at: number;
  requestedAt: number;
  retryAfter: number;
}): DueTask<C>[] {
  const isDue = (row: DueRow | undefined): "new" | "redo" | null => {
    if (row === undefined || row.measured_at < o.requestedAt) return "new";
    if (row.error !== null)
      return o.at - row.measured_at >= o.retryAfter ? "new" : null;
    return row.busy ? "redo" : null;
  };
  const fresh: DueTask<C>[] = [];
  const redo: DueTask<C>[] = [];
  for (const candidate of o.candidates) {
    if (candidate.ladder === true) continue;
    for (const point of o.points) {
      const due = isDue(rowFor(o.rows, { candidate, point, mode: "new" }));
      if (due === "new") fresh.push({ candidate, point, mode: "new" });
      if (due === "redo") redo.push({ candidate, point, mode: "redo" });
    }
  }
  const first = o.points[0];
  const parallel =
    first === undefined
      ? []
      : o.parallel
          .map((candidate): DueTask<C> => ({
            candidate,
            point: first,
            mode: "parallel",
          }))
          .filter((task) => isDue(rowFor(o.rows, task)) !== null);
  return [...fresh, ...redo, ...parallel, ...ladderTasks(o, isDue)];
}

/** 段ごとに測るもの (`dueTasks` の説明)。エンコーダとコーデックごとに、軽い段から位置の順に並べて見る */
function ladderTasks<C extends DueCandidate>(
  o: {
    candidates: C[];
    rows: DueRow[];
    points: readonly number[];
    requestedAt: number;
  },
  isDue: (row: DueRow | undefined) => "new" | "redo" | null,
): DueTask<C>[] {
  const ladders = new Map<string, C[]>();
  for (const candidate of o.candidates) {
    if (candidate.ladder !== true) continue;
    const key = `${candidate.encoder}\n${candidate.kind}\n${candidate.codec}`;
    ladders.set(key, [...(ladders.get(key) ?? []), candidate]);
  }
  const tasks: DueTask<C>[] = [];
  for (const steps of ladders.values()) {
    const order = [...steps].sort((a, b) => (b.rung ?? 0) - (a.rung ?? 0));
    let unfit = false;
    let waiting = false;
    for (const candidate of order) {
      for (const point of o.points) {
        const task: DueTask<C> = { candidate, point, mode: "new" };
        const row = rowFor(o.rows, task);
        const current = row !== undefined && row.measured_at >= o.requestedAt;
        if (unfit) {
          if (!(current && row.unfit)) tasks.push({ ...task, mode: "unfit" });
          continue;
        }
        if (waiting) continue;
        if (current && row.unfit) {
          unfit = true;
          continue;
        }
        const due = isDue(row);
        // 印の付いた行 (`redo`) は段ごとに測るものには無いが、あれば測り直す (止まらないため)
        if (due !== null) tasks.push(task);
        // 測る仕事を出したか、失敗して測り直すのを待っているなら、そのあとは前のものが済むまで測らない
        if (due !== null || row?.error !== null) waiting = true;
      }
    }
  }
  return tasks;
}

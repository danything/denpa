/**
 * **測った結果を読む側の置き場。** いまの機材の組み合わせ (`encode-measure.ts` が出して置く) と、選び方 (`encode-choice.ts`) が読む行、
 * 終わった録画のエンコードの速さを足し込む処理。`encode-measure.ts` は録画とライブの引数を作るために `encoder.ts`・`live.ts` を読むので、
 * そちらから選び方が読めるよう、ここは DB と機材の読み取りだけにする
 */

import { readFileSync, readlinkSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { basename } from "node:path";

import { and, eq, isNotNull, isNull, ne } from "drizzle-orm";

import { orm } from "./db";
import { cgroupLimits } from "./measure-read";
import { encodeMeasurements } from "./schema";

export type MeasureRow = typeof encodeMeasurements.$inferSelect;

/**
 * **終わったジョブの値を混ぜる重み。** 新しい 1 本を 2 割 (設計で決めた初期値)。熱で遅くなる機械や、ほかのソフトと CPU を取り合う機械では
 * 短い測定より実際のジョブの値のほうが正しいので、測った値を少しずつ寄せる
 */
const JOB_WEIGHT = 0.2;

/** いまの機材の組み合わせ。GPU を確かめ終わるまでは null */
let rig: string | null = null;
/** デバイスの path → 作り手とドライバの名前 (`measure-read.deviceIdentity`) */
let identities = new Map<string, string>();

/** ファイルを文字で読む。読めなければ null */
export function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** リンク先の名前。読めなければ null */
export function readLink(path: string): string | null {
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

/** CPU の型番と使えるコアの数 (`cpuIdentity`)。出す前は空 */
let cpu = "";

/**
 * **CPU の型番と使えるコアの数。** ライブのソフトウェアの AV1・H.265 の行の `identity` に入れ、前の組み合わせの行を CPU が同じときだけ
 * 引き継ぐ (`measuredRows`)。DB を遅い機械に移したとき、前の機械で間に合った行を使わないため
 */
export function cpuIdentity(model: string, cores: number): string {
  return `${model} ${cores}`;
}

/** いまの機材の組み合わせと、デバイスごとの名前、CPU (`cpuIdentity`) を置く (`encode-measure.startMeasuring`) */
export function setMeasureRig(
  key: string,
  devices: ReadonlyMap<string, string>,
  cpuName = "",
): void {
  rig = key;
  identities = new Map(devices);
  cpu = cpuName;
}

/** 起動時に読んだ `ffmpeg -encoders` のエンコーダの名前。読む前・読めなかったときは null */
let encoders: ReadonlySet<string> | null = null;

/** `ffmpeg -encoders` の一覧を置く (`encode-measure.startMeasuring`)。読めなければ null */
export function setEncoders(names: Iterable<string> | null): void {
  encoders = names === null ? null : new Set(names);
}

/**
 * **ffmpeg にそのエンコーダがあるか。** 一覧を読む前・読めなかったときは null。ライブのソフトウェアの AV1・H.265 は、
 * 一覧にあると分かったときだけ使い (`live.softwareFits`)、無いと分かれば測らずに `unfit` の行を書く (`encode-measure.ts`)
 */
export function hasEncoder(name: string): boolean | null {
  return encoders === null ? null : encoders.has(name);
}

/**
 * `ffmpeg -hide_banner -encoders` の出力からエンコーダの名前を読む。行は ` V....D libx264  …` の形 (先頭の 6 文字が印、次が名前)。
 * 一覧の前の説明の行 (` V..... = Video` など) と区切り (` ------`) は飛ばす
 */
export function parseEncoders(stdout: string): string[] {
  const names: string[] = [];
  let listing = false;
  for (const line of stdout.split("\n")) {
    if (/^\s*-+\s*$/.test(line)) {
      listing = true;
      continue;
    }
    if (!listing) continue;
    const found = /^\s*[VAS][A-Z.]{5}\s+(\S+)/.exec(line);
    if (found !== null) names.push(found[1]!);
  }
  return names;
}

/** いまの機材の組み合わせ。出す前は null */
export function measureRig(): string | null {
  return rig;
}

/**
 * **選び方に使う行。** いまの組み合わせの行があればそれ。無い所は、ほかの組み合わせの行のうち新しいものを使う
 * (新しい結果が出るまでは前の結果を使う)。ほかの組み合わせの行は、ソフトウェアか、デバイスの作り手とドライバの名前まで
 * いまと同じものだけ (同じ path に挿し替えた別の GPU は測る前として扱う)。ソフトウェアのうちライブの AV1・H.265 の行は、
 * CPU の型番とコアの数 (`cpuIdentity`) がいまと同じものだけ。組み合わせを出す前は空
 */
export function measuredRows(purpose: MeasureRow["purpose"]): MeasureRow[] {
  if (rig === null) return [];
  const rows = orm()
    .select()
    .from(encodeMeasurements)
    .where(eq(encodeMeasurements.purpose, purpose))
    .all();
  const key = (r: MeasureRow) =>
    `${r.encoder}\n${r.kind}\n${r.codec}\n${r.rung}\n${r.point}`;
  const picked = new Map<string, MeasureRow>();
  for (const row of rows) {
    if (row.rig === rig) {
      picked.set(key(row), row);
      continue;
    }
    const same =
      row.encoder === "software"
        ? row.identity === "" || row.identity === cpu
        : identities.get(row.encoder) === row.identity;
    if (!same) continue;
    const before = picked.get(key(row));
    if (
      before === undefined ||
      (before.rig !== rig && before.measured_at < row.measured_at)
    )
      picked.set(key(row), row);
  }
  return [...picked.values()];
}

/**
 * **終わった録画のエンコードの速さと CPU 秒を、測った値に混ぜる** (指数移動平均。重みは `JOB_WEIGHT`)。
 * `seconds` はエンコードした元の長さ、`rtime`・`cpu` は `-benchmark` のかかった時間と utime + stime。
 * 混ぜるのは、いまの組み合わせで失敗していない行の速さ (`speed`) と「1 秒の素材に使う CPU 秒」(`cpu_seconds`) だけ。
 * 大きさと画質は測ったときの値を使い、1 本が使うコアの数 (`cores`。本数の上限に使う) も混ぜない。
 * ほかと並んだ印 (`busy`) は外さない。ジョブの値は録画全体の 1 つなので、素材の位置ごとの行に同じ値を混ぜる
 * (位置どうしの差は混ぜるたびに縮むが、録画の選び方は位置の平均の速さしか使わない)
 */
export function noteJobSpeed(o: {
  codec: string;
  encoder: string;
  kind: string;
  seconds: number;
  rtime: number;
  cpu: number;
}): void {
  if (rig === null || !(o.seconds > 0) || !(o.rtime > 0)) return;
  const speed = o.seconds / o.rtime;
  const cpu = o.cpu / o.seconds;
  if (!Number.isFinite(speed) || !Number.isFinite(cpu)) return;
  const where = and(
    eq(encodeMeasurements.rig, rig),
    eq(encodeMeasurements.purpose, "record"),
    eq(encodeMeasurements.encoder, o.encoder),
    eq(encodeMeasurements.kind, o.kind),
    eq(encodeMeasurements.codec, o.codec as MeasureRow["codec"]),
    isNull(encodeMeasurements.error),
    isNotNull(encodeMeasurements.speed),
    ne(encodeMeasurements.speed, 0),
  );
  for (const row of orm()
    .select()
    .from(encodeMeasurements)
    .where(where)
    .all()) {
    const before = row.speed as number;
    const beforeCpu =
      row.cpu_seconds ?? (row.cores === null ? cpu : row.cores / before);
    orm()
      .update(encodeMeasurements)
      .set({
        speed: before * (1 - JOB_WEIGHT) + speed * JOB_WEIGHT,
        cpu_seconds: beforeCpu * (1 - JOB_WEIGHT) + cpu * JOB_WEIGHT,
      })
      .where(eq(encodeMeasurements.id, row.id))
      .run();
  }
}

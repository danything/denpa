/**
 * **その場の変換の枠。** 録画を観る人が増えても、サーバの CPU (GPU) とメモリを使い切らないため。
 * いま動いているものは `device-use.ts` が数え、残りは測った並べられる本数から出す (`encode-room.transcodeRoom`)。
 * 枠を取るのは `live.holdTranscode` (ライブと同じ順で、残りのある場所を選ぶ)。考え方は docs/encode.md「同時に動かす本数」。
 *
 * 埋まっていたら断る (503「サーバが混んでいます」)。画面はエンコード済みのファイルか MPEG-2 を勧める。
 * 手前に始めてよいコマが無い録画の変換 (`playback.ts` の `missingStart`) は、同じ観る画面の前の変換を先に止めて枠を譲らせる
 * (`yieldTranscodes`)。それでも埋まっていれば、断らずに詰め替える
 */

import { jstDate } from "../season";
import { type Held, usesNow } from "./device-use";
import { liveDevices, recordLimitNow } from "./encode-choice";
import {
  measuringRss,
  memoryHalf,
  recordRss,
  transcodeRss,
} from "./encode-memory";
import {
  CPU,
  type Limit,
  type LiveLoad,
  type RoomForm,
  type RoomInput,
  transcodeRoom as roomOf,
  transcodeTotal,
} from "./encode-room";
import { type HwDevice, hwEncode, liveHw } from "./hwenc";
import { liveLoads, parallelCounts } from "./live-load";
import { LADDER_ENCODERS } from "./measure-read";
import { measuredRows } from "./measure-store";

/**
 * GPU でエンコードできるか (H.264 か AV1 のどちらかを、ライブの選び方で GPU に載せる)。並べられる本数を測る前の枠の本数を決める。
 * `devices` はテストで差し替えるときだけ渡す
 */
export function gpuReady(devices: HwDevice[] = hwEncode().devices): boolean {
  return (
    liveHw("h264", 0, liveDevices("h264", devices)) !== null ||
    liveHw("av1", 0, liveDevices("av1", devices)) !== null
  );
}

/** 並べられる本数 (`live-load.parallelCounts`) */
export { parallelCounts };

/** ソフトウェアの AV1・H.265 の、使える段ごとの重さ (`RoomInput.loads`。`<コーデック>:<段>`) */
function ladderLoadsNow(): Map<string, LiveLoad> {
  const loads = new Map<string, LiveLoad>();
  for (const codec of Object.keys(LADDER_ENCODERS))
    for (const [rung, load] of liveLoads(codec))
      loads.set(`${codec}:${rung}`, load);
  return loads;
}

/**
 * **GPU の変換 1 本が使う CPU を、x264 の変換 1 本を 1 として表したもの** (デバイスごと)。ライブの段 0 の引数で、ほかと並ばずに測った
 * 1 本が使うコアの数の比。GPU の変換もデコードとインタレ解除で CPU を使うので、CPU の残りから引く
 */
function gpuShares(): Map<string, number> {
  const cores = new Map<string, number[]>();
  for (const row of measuredRows("live")) {
    if (row.error !== null || row.busy || row.cores === null) continue;
    // CPU も GPU も、ライブの段 0 の H.264 の行だけ (ソフトウェアの AV1・H.265 の行を x264 の平均に混ぜない)
    if (row.codec !== "h264" || row.rung !== 0) continue;
    const list = cores.get(row.encoder) ?? [];
    list.push(row.cores);
    cores.set(row.encoder, list);
  }
  const mean = (values: number[]) =>
    values.reduce((a, b) => a + b, 0) / values.length;
  const software = cores.get(CPU);
  const shares = new Map<string, number>();
  if (software === undefined || !(mean(software) > 0)) return shares;
  for (const [place, values] of cores)
    if (place !== CPU) shares.set(place, mean(values) / mean(software));
  return shares;
}

/** その場の変換の残りを出す材料 (`encode-room.transcodeRoom`)。`except` は数えないもの (抜けたときの残り) */
function roomInput(except: readonly Held[] = []): RoomInput {
  const parallel = parallelCounts();
  return {
    parallel,
    share: parallel === null ? new Map() : gpuShares(),
    uses: usesNow(except),
    gpuAny: parallel === null ? gpuReady() : false,
    loads: parallel === null ? new Map() : ladderLoadsNow(),
    memory: {
      half: memoryHalf(),
      held: recordRss() + measuringRss(),
      transcode: transcodeRss(),
    },
  };
}

/**
 * **その場所で、あと何本始められるか** (`encode-room.transcodeRoom`)。`place` は CPU (`software`) か GPU のデバイスの path。
 * `form` は始めるもののコーデック・段・1080i の MPEG-2 を変換するか・使い方 (段 0 のライブか、枠を取る変換か)
 */
export function transcodeRoom(
  place: string,
  form: RoomForm,
  except: readonly Held[] = [],
): number {
  return roomOf(roomInput(except), place, form);
}

/** 並べられる本数を測ったか。測る前は 1 つの枠で数え、ライブと録画は数えない */
export function perDevice(): boolean {
  return parallelCounts() !== null;
}

/** 譲らせられる変換 (`ownTranscode`) */
const owned = new Set<{ owner: string; stop: () => void }>();

/**
 * **`owner` が持っている変換を、譲らせられるものとして覚える。** 返す関数で忘れる (変換が止まったときに呼ぶ)。
 * `stop` は変換を止めて枠を返す関数で、`yieldTranscodes` が呼ぶ
 */
export function ownTranscode(owner: string, stop: () => void): () => void {
  const entry = { owner, stop };
  owned.add(entry);
  return () => {
    owned.delete(entry);
  };
}

/**
 * **`owner` が持っている変換を止めて、枠を返させる。** 止めた本数を返す。
 * 観る画面が別の位置をリクエストし直すと前の応答を閉じるが、サーバが気づくまで前の変換は枠を持ったままになる。
 * シークを続けて押すと、そのぶん枠が埋まるため (`playback.ts` の `missingStart`)。枠は止めた変換のデバイスで空く
 */
export function yieldTranscodes(owner: string): number {
  let stopped = 0;
  for (const entry of [...owned]) {
    if (entry.owner !== owner) continue;
    owned.delete(entry);
    entry.stop();
    stopped++;
  }
  return stopped;
}

/** 録画のエンコードを絞っている理由 (`encode-room.Limit` の `by`) を、画面の 1 行に続ける文 */
const LIMIT_REASONS: Record<NonNullable<Limit["by"]>, string> = {
  crash: "前の起動がエンコードの途中で終了したため、本数を減らしています",
  unknown: "録画のエンコードのメモリを確かめるまで 2 本にしています",
  memory: "録画のエンコードの本数は、使えるメモリで抑えています",
  env: "録画のエンコードの本数は、ENCODE_CONCURRENCY で抑えています",
};

/**
 * **いま同時に動かせる本数** (設定の画面と「バージョンと環境」に出す 1 行)。録画のエンコードは `encode-choice.recordLimitNow`、
 * その場の変換は何も動いていないときの残りの和 (`encode-room.transcodeTotal`)。測った日は並べられる本数を測った行のいちばん新しいもの。
 * 録画のエンコードを絞っていれば、その理由を続ける
 */
export function concurrencyView(): string {
  const { limit, by } = recordLimitNow();
  const input = roomInput();
  const transcodes = transcodeTotal(input);
  let at = 0;
  for (const row of measuredRows("parallel"))
    if (row.error === null) at = Math.max(at, row.measured_at);
  const when =
    input.parallel === null || at === 0
      ? "まだ測っていません"
      : `${jstDate(at).month} 月 ${jstDate(at).day} 日に測りました`;
  const line = `録画のエンコード ${limit} 本・その場の変換 ${transcodes} 本 (${when})`;
  return by === null ? line : `${line}。${LIMIT_REASONS[by]}`;
}

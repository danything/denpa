import { statfsSync } from "node:fs";
import { statfs } from "node:fs/promises";

import { and, desc, gte, isNotNull, isNull, or } from "drizzle-orm";

import { size } from "../format";
import { config } from "./config";
import { orm } from "./db";
import { readFileSize } from "./fsx";
import { activeEncodeJobId, recordings } from "./schema";
import { readReachable } from "./storage";
import { notify } from "./webhook";

/**
 * ディスクの残量を定期的に確かめる。**録画が全部失敗して初めて気付く、を防ぐ。**
 *
 * 保存先が埋まると、始まる録画が片っ端から書けずに失敗する。埋まってからでは遅いので、
 * 残量が閾値を下回ったら知らせる。照合と同じ周期で回す (`runtime.ts`)。
 *
 * **境目をまたいだときに一度だけ通知する。** 毎周期ごとに通知すると、空けるまで数分おきに
 * 通知が飛び続ける。下回った置き場を覚えておいて、戻ったら忘れる (次に下回ればまた通知する)。
 * 通知するだけで、録画を止めたり消したりはしない
 */

/** いま「残りわずか」を通知済みの置き場。境目をまたぐたびに 1 回だけ通知するために覚えておく */
const warned = new Set<string>();

/** その置き場の空きバイト数。読めなければ null (統計が取れない環境もある) */
export function freeBytes(dir: string): number | null {
  try {
    const stat = statfsSync(dir);
    return stat.bsize * stat.bavail;
  } catch {
    return null;
  }
}

/** `freeBytes` の非同期。保存先 (`ENCODED_DIR`) はこちらで読む (応答が遅いとライブまで止まるため。`fsx.readFileSize`) */
export async function readFreeBytes(dir: string): Promise<number | null> {
  try {
    const stat = await statfs(dir);
    return stat.bsize * stat.bavail;
  } catch {
    return null;
  }
}

/**
 * 監視する置き場。元の TS の作業領域とエンコード済みの保存先。
 * **選んだ保存先に繋がらない間は、元の TS の置き場だけを見る** (`storage.readReachable`)。同じ場所に付いた別のディスクや、
 * Mac で外れた HDD の名前の残った起動ディスクの空きを、保存先の空きとして出さないため
 */
async function watched(): Promise<string[]> {
  if (!(await readReachable())) return [config.rawDir];
  // 同じパスを指していることもあるので重複はまとめる
  return [...new Set([config.rawDir, config.encodedDir])];
}

export async function checkDisk(): Promise<void> {
  if (config.diskLowThreshold <= 0) return;

  for (const dir of await watched()) {
    const free = await readFreeBytes(dir);
    if (free === null) continue;

    if (free < config.diskLowThreshold) {
      // すでに知らせてある置き場は、空くまで通知しない
      if (warned.has(dir)) continue;
      warned.add(dir);
      console.warn(`[disk] 残量わずか: ${dir} (残り ${size(free)})`);
      notify({
        event: "disk.low",
        text: `ディスクの残りがわずかです: ${dir} (残り ${size(free)} / 閾値 ${size(config.diskLowThreshold)})`,
      });
    } else if (warned.has(dir)) {
      // 閾値より上へ戻った。覚えた置き場から外して、次に下回ればまた通知する
      warned.delete(dir);
      console.log(`[disk] 残量が戻りました: ${dir} (残り ${size(free)})`);
    }
  }
}

/**
 * 録画の見出しに出す**空きと、あと何時間録れるかの目安** (issue #505)。読めなければ null。
 *
 * 空きは置き場のうち**いちばん少ないもの**。元の TS (`rawDir`) は録っている間に書かれ、
 * エンコードしたもの (`encodedDir`) はその後に残る。録れなくなるのはどちらかが先に埋まったときで、
 * たいていは同じパーティションに載っている。
 *
 * 時間は空き ÷ **最近の録画が 1 時間あたりに置いていった量**。エンコードしたもの・残した元の TS・
 * H.265・H.264 の控えを全部足す (設定で残すものが変わっても、実際に残った量で決まる)。
 * 置き場が分かれているときも両方の量を少ないほうの空きで割るので、短めに出る。
 * 目安なので、外れるなら少なく見積もるほうにしておく。エンコードする前の録画は元の TS の大きさしか
 * 持たず、エンコードすると縮むので数えない。エンコードするジョブの無いもの (エンコードしない設定・エンコードするのに失敗したもの) は
 * 元の TS のまま残るので、その大きさで数える。本数が足りなければ時間は出さない (null)
 *
 * **しばらく覚えておく** (`CAPACITY_TTL`)。一覧は通知 (`emit('recordings')`) のたびに
 * 読み直すので、そのたびに statfs と標本の stat を回すことになる。目安なので数十秒古くても困らない
 */
export function capacity(): Promise<Capacity | null> {
  const at = Date.now();
  if (cached === null || at - cached.at >= CAPACITY_TTL) {
    const value = measure();
    cached = { at, value };
    // 失敗は覚えない。次に読んだときに量り直す
    value.catch(() => {
      if (cached?.value === value) cached = null;
    });
  }
  return cached.value;
}

type Capacity = { free: number; hours: number | null };
/** 空きを覚えておく長さ (ms) */
const CAPACITY_TTL = 30_000;
let cached: { at: number; value: Promise<Capacity | null> } | null = null;

/** 量り直す (`capacity`)。テストは覚えておいた値を使わずにこちらを呼ぶ */
export async function measure(): Promise<Capacity | null> {
  const frees = (
    await Promise.all((await watched()).map(readFreeBytes))
  ).filter((free) => free !== null);
  if (frees.length === 0) return null;
  const free = Math.min(...frees);

  const rows = orm()
    .select({
      duration: recordings.duration_ms,
      size: recordings.ts_size,
      ts: recordings.ts_path,
      library: recordings.library_path,
      hevc: recordings.hevc_path,
      alt: recordings.alt_path,
    })
    .from(recordings)
    .where(
      and(
        isNotNull(recordings.finished_at),
        isNull(recordings.deleted_at),
        gte(recordings.duration_ms, SAMPLE_MIN_MS),
        or(
          isNotNull(recordings.library_path),
          isNull(activeEncodeJobId(recordings.id)),
        ),
      ),
    )
    .orderBy(desc(recordings.finished_at))
    .limit(SAMPLES)
    .all();
  if (rows.length < SAMPLES_MIN) return { free, hours: null };

  let bytes = 0;
  let ms = 0;
  for (const row of rows) {
    // `ts_size` はいま配っているもの (エンコードしていればエンコードしたもの) の大きさ。残した元の TS と控えは別に量る
    bytes += row.size;
    if (row.library !== null && row.ts !== null)
      bytes += (await readFileSize(row.ts)) ?? 0;
    for (const other of [row.hevc, row.alt])
      if (other !== null) bytes += (await readFileSize(other)) ?? 0;
    ms += row.duration ?? 0;
  }
  const perHour = bytes / (ms / 3_600_000);
  return { free, hours: perHour > 0 ? free / perHour : null };
}

/** 目安に使う録画の本数。新しいものから。設定を変えたらすぐ追いつくように多くは見ない */
const SAMPLES = 20;
/** これより少なければ時間は出さない。1 本だけだと、その番組の映像の細かさに引きずられる */
const SAMPLES_MIN = 3;
/** 短すぎる録画は目安に入れない (途中で止めたものなど。先頭の固定分で 1 時間あたりが膨らむ) */
const SAMPLE_MIN_MS = 5 * 60_000;

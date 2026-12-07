import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

import {
  storageAlert,
  storageBackText,
  type StorageState,
} from "../storage-text";
import { config } from "./config";
import { emit } from "./events";
import {
  chosenLibrary,
  isSwitching,
  isUnc,
  MARKER_PREFIX,
  markerName,
  rememberProbe,
} from "./storage";
import { junk } from "./storage-check";
import { parseUnc, uncRefusal } from "./storage-unc";
import { notify } from "./webhook";

/**
 * **保存先が外れたことの見つけ方** ([docs/library.md](../../../docs/library.md#保存先が外れたとき))。照合と同じ 5 分ごとに、
 * 保存先を非同期で確かめる (`runtime.ts` が照合の前に呼ぶ)。
 *
 * - 自分の目印ファイルを読めるかで決める。保存先は開けるが目印ファイルが無ければ、別のディスクが同じ場所に付いている (`foreign`)。
 *   **`library.json` が無い (選んだことが無い) denpa は確かめず、通知も画面の文も出さない** (今までどおり)
 * - **通知 (`storage.down`) と画面の「繋がりません」は、2 回続けて読めなかったときに出す。** 起動の直後に USB の機材が遅れて見えるときや、
 *   回転を止めたディスクを初めて読み書きするときに、切断と復帰の通知を繰り返さないため。戻ったら 1 回で `storage.up` を送る。
 *   照合を飛ばすか・置く直前に置けるかは、ここを待たずにその場の 1 回で決める (`storage.reachable`)。UNC の保存先だけは、この確認の最後の結果を使う
 * - **stat は 5 秒で打ち切り、読めなかったことにする。** NAS が落ちていると SMB の応答を数十秒待つため。打ち切った stat が終わるまでは
 *   次の stat を出さない (読めなかったことにする)。1 分を過ぎても終わらない stat は待たずに捨て、次の stat を出す
 * - 確かめている途中で呼ばれたら (起動したときと照合の 1 回目が重なったとき)、同じ確認の終わりを待つ。読めなかった回数は 1 回だけ数える
 * - UNC の保存先は、ファイルシステムに触る前に名前を引き直し、LAN の中のアドレスでなければ読めなかったことにする
 *   (確かめたあとで名前の向き先が変わったとき。`storage-unc.uncRefusal`)
 */

/** 1 回の確認を打ち切る長さ (ms) */
export const PROBE_TIMEOUT = 5_000;
/** 何回続けて読めなかったら「繋がりません」にするか */
const MISSES = 2;

/** 画面と通知に出している状態。起動してすぐは繋がっているとみなす */
let state: StorageState = "ok";
/** 続けて読めなかった回数 */
let misses = 0;
/** 打ち切ったあとも終わっていない stat を、待たずに捨てるまでの長さ (ms) */
export const INFLIGHT_LIMIT = 60_000;
/** 終わっていない stat と、出した時刻。終わるまで (`INFLIGHT_LIMIT` まで) 次を出さない */
let inflight: { run: Promise<StorageState>; at: number } | null = null;
/** 終わっていない確認 (`watchStorage`)。重ねて呼ばれたら同じものを返す */
let watching: Promise<void> | null = null;

/** 保存先を 1 回確かめる。`id` が null なら開けるかだけを見る */
export async function look(
  dir: string,
  id: string | null,
): Promise<StorageState> {
  if (isUnc(dir)) {
    const unc = parseUnc(dir);
    if ("error" in unc || (await uncRefusal(unc.host)) !== null)
      return "missing";
  }
  if (id === null) {
    try {
      await stat(dir);
      return "ok";
    } catch {
      return "missing";
    }
  }
  try {
    await stat(join(dir, markerName(id)));
    return "ok";
  } catch {
    // 目印ファイルが無い。開けて、ほかの目印ファイルか中身があれば別のディスク
  }
  try {
    const names = await readdir(dir);
    return names.some((name) => name.startsWith(MARKER_PREFIX) || !junk(name))
      ? "foreign"
      : "missing";
  } catch {
    return "missing";
  }
}

/**
 * 打ち切り付きで 1 回確かめる。前の stat が終わっていなければ出さずに読めなかったことにする
 * (`INFLIGHT_LIMIT` を過ぎていれば捨てて出し直す)。保存先を移す周も、UNC の元から消えたと決める直前にこれで確かめる (`storage-move.syncPass`)
 */
export async function probe(
  dir: string,
  id: string | null,
): Promise<StorageState> {
  if (inflight !== null && Date.now() - inflight.at < INFLIGHT_LIMIT)
    return "missing";
  const run = seam.look(dir, id).finally(() => {
    if (inflight?.run === run) inflight = null;
  });
  inflight = { run, at: Date.now() };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<StorageState>((resolve) => {
    timer = setTimeout(() => resolve("missing"), seam.timeout);
  });
  try {
    return await Promise.race([run, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 5 分ごとの確認。境目をまたいだときだけ通知し (`agent.down`・`agent.up` と同じ)、開いている画面に読み直させる。
 * 最後の 1 周の間 (`isSwitching`) は確かめない
 */
export function watchStorage(): Promise<void> {
  watching ??= check().finally(() => {
    watching = null;
  });
  return watching;
}

async function check(): Promise<void> {
  if (isSwitching()) return;
  const library = chosenLibrary();
  if (library === null) {
    // 選んだことが無い。今までどおりに動き、外れたことは出さない
    rememberProbe(null);
    misses = 0;
    if (state === "ok") return;
    state = "ok";
    changed();
    return;
  }
  const seen = await probe(config.encodedDir, library.id);
  rememberProbe(seen === "ok");
  if (seen === "ok") {
    misses = 0;
    if (state === "ok") return;
    state = "ok";
    console.log(`[storage] 保存先 (${config.encodedDir}) に繋がりました`);
    notify({
      event: "storage.up",
      text: storageBackText(config.encodedDir),
    });
    changed();
    return;
  }
  misses += 1;
  if (misses < MISSES || state === seen) return;
  const was = state;
  state = seen;
  const text = storageAlert(seen, config.encodedDir) ?? "";
  console.warn(`[storage] ${text}`);
  // 外れたまま、開けない ↔ 別のディスクが付いた に変わったときは通知し直さない (境目をまたいだのは 1 度だけ)
  if (was === "ok") notify({ event: "storage.down", text });
  changed();
}

/** 設定の「保存先」と録画の一覧の「状態」に読み直させる */
function changed(): void {
  emit("storage");
  emit("recordings");
}

/** 画面に出す今の状態 (2 回続けて読めなかったら `missing`・`foreign`) */
export function storageState(): StorageState {
  return state;
}

/** 録画の一覧の「状態」と設定の「保存先」に出す文。繋がっていれば null */
export function storageNotice(): string | null {
  return storageAlert(state, config.encodedDir);
}

/** テストから状態を戻す */
export function resetWatchForTest(): void {
  state = "ok";
  misses = 0;
  inflight = null;
  watching = null;
  probeForTest(null);
  rememberProbe(null);
}

/** 確かめる関数と打ち切る長さ。テストだけが差し替える (`probeForTest`) */
const seam = { look, timeout: PROBE_TIMEOUT };

/** テストから、確かめる関数と打ち切る長さを差し替える。null で元に戻す */
export function probeForTest(
  next: { look: typeof look; timeout: number } | null,
): void {
  seam.look = next?.look ?? look;
  seam.timeout = next?.timeout ?? PROBE_TIMEOUT;
}

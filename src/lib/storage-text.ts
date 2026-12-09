/**
 * 録画の保存先の文言。設定の「保存先」・録画の一覧の「状態」・通知 (`storage.down`・`storage.up`) で同じ文を出すので、
 * 画面からも読める所に置く ([docs/library.md](../../docs/library.md#保存先が外れたとき))
 */

import { size } from "./format";

/** 今の保存先の状態。`missing` は開けない、`foreign` は開けるが自分の目印ファイルが無い (別のディスクが同じ場所に付いている) */
export type StorageState = "ok" | "missing" | "foreign";

/** 保存先に繋がらないときの文。繋がっていれば null */
export function storageAlert(state: StorageState, path: string): string | null {
  if (state === "missing")
    return `保存先 (${path}) に繋がりません。繋がるまで、録画は元の TS のまま残し、エンコードを待ちます`;
  if (state === "foreign")
    return `${path} はこの denpa の保存先ではありません。保存先のディスクを繋いでください`;
  return null;
}

/** 保存先に繋がり直したときの文 */
export function storageBackText(path: string): string {
  return `保存先 (${path}) に繋がりました。待っていたエンコードを始めます`;
}

/** 空きと移す量の大きさ (`format.size`)。空きが無いときと移し始めは「-」ではなく「0 MB」 */
export function storageBytes(bytes: number): string {
  return bytes <= 0 ? "0 MB" : size(bytes);
}

/** 残りの見込み (「残り約 2 時間」)。見積もれなければ空 */
export function storageEta(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return "";
  const minutes = ms / 60_000;
  if (minutes < 1) return "残り 1 分未満";
  // 丸めた値で分か時間かを決める (59.5 分を「残り約 60 分」と出さない)
  if (Math.round(minutes) < 60) return `残り約 ${Math.round(minutes)} 分`;
  return `残り約 ${Math.round(minutes / 60)} 時間`;
}

/** 移している途中の進み具合 (「1.2 TB 中 300.0 GB (24%)・残り約 2 時間」) */
export function storageProgress(
  done: number,
  total: number,
  etaMs: number | null,
): string {
  const ratio = total > 0 ? Math.min(1, done / total) : 0;
  const head = `${storageBytes(total)} 中 ${storageBytes(done)} (${Math.floor(ratio * 100)}%)`;
  const eta = storageEta(etaMs);
  return eta === "" ? head : `${head}・${eta}`;
}

/** 保存先に繋がらない間、エンコードを待つ録画に添える文 (一覧の行とサイドバーの「エンコード」) */
export const STORAGE_WAIT = "保存先に繋がるまで待っています";

/** ボリュームの一覧の 1 行 (`GET /settings/recording/storage/volumes` の `VolumeView`) のうち、2 段目に使うもの */
export interface VolumeFactsSource {
  fs: string;
  free: number;
  reason: string | null;
  /** この denpa にとって何か (`storage-check.Marked`) */
  library: "ours" | "moving" | "other" | "unmarked" | null;
  count: { found: number; total: number } | null;
}

/**
 * 一覧の行の 2 段目 (「exFAT・空き 3.6 TB・denpa の録画があります」)。選べないものは理由。
 * 設定の「保存先」と、取り込みの「保存先を選ぶ」で同じ文を出す
 */
export function volumeFacts(volume: VolumeFactsSource): string {
  const parts: string[] = [];
  if (volume.fs !== "") parts.push(volume.fs);
  parts.push(`空き ${storageBytes(volume.free)}`);
  if (volume.reason !== null) parts.push(volume.reason);
  else if (volume.library === "ours") parts.push("この denpa の保存先です");
  else if (volume.library === "unmarked") parts.push("denpa の録画があります");
  else if (volume.library === "moving") parts.push("止まった移動の先です");
  else if (volume.library === "other") parts.push("別の denpa の保存先です");
  if (volume.count !== null && volume.count.total > 0)
    parts.push(
      `${volume.count.total} 本中 ${volume.count.found} 本が見つかりました`,
    );
  return parts.join("・");
}

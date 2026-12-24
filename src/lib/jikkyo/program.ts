/**
 * **公式のニコニコ実況の番組の区切り** (日本時間の 4:00)。公式のコメントを読めるのは今の番組の中だけ。
 * サーバ (過去のコメントを読む区間) と観る画面 (コメントが無い録画の案内) が使う
 */

/** 番組が替わる時刻 (日本時間の 4:00) の間隔と、UTC からのずれ (ms) */
const DAY = 24 * 60 * 60_000;
const PROGRAM_START_UTC = 19 * 60 * 60_000;

/** `at` を含む公式の実況の番組の始まり (`at` 以前でいちばん近い日本時間の 4:00。unix ms) */
export function programStart(at: number): number {
  return Math.floor((at - PROGRAM_START_UTC) / DAY) * DAY + PROGRAM_START_UTC;
}

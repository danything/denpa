import type { Step } from "#lib/adapt.js";
import { LOWEST_RUNG, type Rung } from "#lib/rungs.js";

/**
 * **データセーバー** (⚙ の「データセーバー」。ライブ・追っかけ・観る画面で同じ 1 つ)。オンの間は段 3 (360p。`rungs.ts`) より
 * 上げず、開いたときから段 3 で流す。段 3 でも足りなければ今までどおり音声だけにする。
 * **端末ごとに覚える** (`keep.ts`)。既定はオフ。同じ人でも、手元のスマホでは通信量を抑え、居間のテレビでは抑えない、のように端末で変わる。
 *
 * データセーバーは「自動」の上限で、オンの間は覚えているコーデックの選択を読まずに「自動」として扱う。
 * 「自動」以外を選んだらオフにする (2 つの行が食い違わないように)。段を動かせない端末 (段を下げた変換を受け取れない) では段は動かさない
 */

/** 覚えるキー。`1` / `0`。接頭辞の `player-` は、画面をまたいで効くもの (`player-background` と同じ) */
export const DATA_SAVER_KEY = "player-data-saver";

/** 覚えていた値。**既定はオフ** */
export function storedDataSaver(saved: string | null): boolean {
  return saved === "1";
}

/** ⚙ の行に添える注記 (オンの間だけ) */
export const DATA_SAVER_NOTE = "360p まで";

/** 段に上限を掛ける。オンなら段 0〜2 を段 3 にする。段 3 と音声だけはそのまま */
export function capStep(step: Step, on: boolean): Step {
  if (!on || step === "audio") return step;
  return step < LOWEST_RUNG ? LOWEST_RUNG : step;
}

/** 段を決めるのに渡す上限 (`adapt.ts` の `AdaptSample.top`)。掛けないなら何も渡さない */
export function saverTop(on: boolean): { top?: Rung } {
  return on ? { top: LOWEST_RUNG } : {};
}

/**
 * **エンコードしたものを、この端末の MSE で再生できるか。** ライブ・追っかけ (`player/core.svelte.ts`) と観る画面
 * (`player/core-recording.svelte.ts`・`player/feed-recording.ts`) で同じ答えを使う。
 *
 * AV1 は `isTypeSupported` が受け取れると答えても、デコードできない端末がある。iOS 27.2 のシミュレータの Safari は
 * 受け取ってバッファにも入れるが、1 コマも出さず、エラーも出さない (「読み込み中」のまま止まっていた)。
 * そこで `mediaCapabilities.decodingInfo` にも問い合わせる (`probeAv1`)
 */

import { pickMediaSource } from "./ts/media-source";

/**
 * 問い合わせる AV1。Safari は codecs の Level と大きさ・コマ数を突き合わせ、収まらなければデコードできないと答えるので
 * (`offline.svelte.ts` の `AV1`)、Level 4.0 (`codecsFor` と同じ) に収まる値にする。音声は型に入れられない
 */
export const AV1_VIDEO = {
  contentType: 'video/mp4; codecs="av01.0.08M.08"',
  width: 1280,
  height: 720,
  framerate: 30,
  bitrate: 2_000_000,
} as const;

type DecodingInfo = (config: {
  type: "media-source";
  video: typeof AV1_VIDEO;
}) => Promise<{ supported: boolean }>;

/** AV1 をデコードできないと答えたか。問い合わせられない・失敗したときは false (`isTypeSupported` の答えだけで決める) */
export async function av1Refused(
  decodingInfo: DecodingInfo | undefined,
): Promise<boolean> {
  if (decodingInfo === undefined) return false;
  try {
    return !(await decodingInfo({ type: "media-source", video: AV1_VIDEO }))
      .supported;
  } catch {
    return false;
  }
}

let refused = false;
let probing: Promise<void> | null = null;

/** AV1 をデコードできるかを問い合わせて覚える (ページを開いてから 1 回だけ)。形式を選ぶ前に待つ */
export function probeAv1(): Promise<void> {
  probing ??= av1Refused(
    typeof navigator.mediaCapabilities?.decodingInfo === "function"
      ? (config) => navigator.mediaCapabilities.decodingInfo(config)
      : undefined,
  ).then((answer) => {
    refused = answer;
  });
  return probing;
}

/** MSE で再生できるか。AV1 は `probeAv1` の答えも見る */
export function msePlayable(type: string): boolean {
  if (refused && type.includes("av01")) return false;
  return pickMediaSource()?.Source.isTypeSupported(type) ?? false;
}

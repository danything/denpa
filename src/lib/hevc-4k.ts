/**
 * **4K の局の放送の HEVC を、この端末で再生できるか** (ライブの「放送のまま」。`#lib/live-choice.ts` の `BroadcastCodec`)。
 *
 * MSE が受け取れるか (`isTypeSupported`) に加えて、`mediaCapabilities.decodingInfo` に放送の値 (3840x2160・59.94 コマ・
 * 10 ビット・HLG・BT.2020) を渡して決める。HEVC を受け取れると答えても、4K の 10 ビットをデコードできない端末があるため (推定)。
 * `mediaCapabilities` が無い端末は、受け取れるかだけで決める。画面は 1 回だけ調べて覚える (`player/core.svelte.ts`)。
 * テレビのアプリの `?playable=` の `hevc` も、4K の局では同じ値で確かめたものを送る (docs/api.md「形式をサーバに選ばせる」)
 */

import { BROADCAST_HEVC } from "./live";

/**
 * 放送の 4K の映像 (実機のケーブルの BS4K の MPT。docs/stream.md「4K の局のライブ」)。
 * `contentType` は `BROADCAST_HEVC` から音声を除いた型。`decodingInfo` の `video` に渡せるコーデックは 1 つだけで
 * (Media Capabilities の仕様)、音声も入れると Chrome はデコードできる端末でも `supported: false` を返す
 */
export const BROADCAST_HEVC_VIDEO = {
  contentType: 'video/mp4; codecs="hvc1.2.4.L153.B0"',
  width: 3840,
  height: 2160,
  framerate: 60000 / 1001,
  // 1 局で約 33 Mbit/s (推定)
  bitrate: 33_000_000,
  transferFunction: "hlg",
  colorGamut: "rec2020",
} as const;

/** 調べるのに使うもの。ブラウザでは `MediaSource.isTypeSupported` と `navigator.mediaCapabilities.decodingInfo` */
interface HevcProbe {
  isTypeSupported: (type: string) => boolean;
  decodingInfo?: (config: {
    type: "media-source";
    video: typeof BROADCAST_HEVC_VIDEO;
  }) => Promise<{ supported: boolean }>;
}

/**
 * ブラウザで調べるもの。MSE は `pickMediaSource` の `Source` で調べ、`Source` が無ければ `isTypeSupported` はいつも false を返す。`decodingInfo` は `navigator.mediaCapabilities` にあるときだけ渡す。
 * ライブ (`player/core.svelte.ts`) と観る画面 (4K の局の録画を、放送の HEVC のまま流すとき) で同じものを使う
 */
export function browserHevcProbe(
  source: { isTypeSupported(type: string): boolean } | undefined,
): HevcProbe {
  return {
    isTypeSupported: (type) => source?.isTypeSupported(type) ?? false,
    ...(typeof navigator.mediaCapabilities?.decodingInfo === "function"
      ? {
          decodingInfo: (config) =>
            navigator.mediaCapabilities.decodingInfo(config),
        }
      : {}),
  };
}

/** 4K の局の放送の HEVC を再生できるか。`decodingInfo` が失敗したときは、再生できないとみなす */
export async function broadcastHevcPlayable(
  probe: HevcProbe,
): Promise<boolean> {
  if (!probe.isTypeSupported(BROADCAST_HEVC)) return false;
  if (probe.decodingInfo === undefined) return true;
  try {
    const info = await probe.decodingInfo({
      type: "media-source",
      video: BROADCAST_HEVC_VIDEO,
    });
    return info.supported;
  } catch {
    return false;
  }
}

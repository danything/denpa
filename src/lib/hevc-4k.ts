/**
 * **4K の局の放送の HEVC を、この端末で再生できるか** (ライブの「放送のまま」。`#lib/live-choice.ts` の `BroadcastCodec`)。
 *
 * MSE が受け取れるか (`isTypeSupported`) に加えて、`mediaCapabilities.decodingInfo` に放送の値 (3840x2160・59.94 コマ・
 * 10 ビット・HLG・BT.2020) を渡して決める。HEVC を受け取れると答えても、4K の 10 ビットをデコードできない端末があるため (推定)。
 * `mediaCapabilities` が無い端末は、受け取れるかだけで決める。画面は型ごとに 1 回だけ調べて覚える (`BroadcastHevcMemory`)。
 * 8K の局 (Level 6 以上の型。`#lib/live.ts` の `broadcastHevc`) は、8K の値 (7680x4320・100 Mbit/s) を渡す。
 * エンコード済みの 4K の録画も同じ値で決める (`uhdDecodable`)。
 * テレビのアプリの `?playable=` の `hevc` も、4K の局では同じ値で確かめたものを送る (docs/api.md「形式をサーバに選ばせる」)
 */

import { BROADCAST_HEVC, hevcLevel } from "./live";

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

/** Level 6。これ以上は 8K の値で調べる */
const LEVEL_8K = 180;

/** `decodingInfo` に渡す値。`type` は MSE に渡す型 (`broadcastHevc`) */
type BroadcastVideo = Omit<
  typeof BROADCAST_HEVC_VIDEO,
  "contentType" | "width" | "height" | "framerate" | "bitrate"
> & {
  contentType: string;
  width: number;
  height: number;
  framerate: number;
  bitrate: number;
};

/** `uhd8k` は 8K の値で問うか。AV1 の型は `hevcLevel` で読めないので、`uhdDecodable` は自分で決めて渡す */
function broadcastVideo(
  type: string,
  uhd8k = (hevcLevel(type) ?? 0) >= LEVEL_8K,
): BroadcastVideo {
  return {
    ...BROADCAST_HEVC_VIDEO,
    contentType: type.replace(",mp4a.40.2", ""),
    // 8K の放送の量は確かめていない。MusiQ-DA さんのフォークが使う 85 Mbit/s より多めにする
    ...(uhd8k ? { width: 7680, height: 4320, bitrate: 100_000_000 } : {}),
  };
}

/** `navigator.mediaCapabilities.decodingInfo` */
type DecodingInfo = (config: {
  type: "file" | "media-source";
  video: BroadcastVideo;
}) => Promise<{ supported: boolean }>;

/** ブラウザの `decodingInfo`。無ければ undefined */
function browserDecodingInfo(): DecodingInfo | undefined {
  return typeof navigator.mediaCapabilities?.decodingInfo === "function"
    ? (config) => navigator.mediaCapabilities.decodingInfo(config)
    : undefined;
}

/** 調べるのに使うもの。ブラウザでは `MediaSource.isTypeSupported` と `navigator.mediaCapabilities.decodingInfo` */
interface HevcProbe {
  isTypeSupported: (type: string) => boolean;
  decodingInfo?: DecodingInfo;
}

/**
 * ブラウザで調べるもの。MSE は `pickMediaSource` の `Source` で調べ、`Source` が無ければ `isTypeSupported` はいつも false を返す。`decodingInfo` は `navigator.mediaCapabilities` にあるときだけ渡す。
 * ライブ (`player/core.svelte.ts`) と観る画面 (4K の局の録画を、放送の HEVC のまま流すとき) で同じものを使う
 */
export function browserHevcProbe(
  source: { isTypeSupported(type: string): boolean } | undefined,
): HevcProbe {
  const decodingInfo = browserDecodingInfo();
  return {
    isTypeSupported: (type) => source?.isTypeSupported(type) ?? false,
    ...(decodingInfo === undefined ? {} : { decodingInfo }),
  };
}

/** 放送の HEVC を再生できるか。`type` はサーバが答えた型。`decodingInfo` が失敗したときは、再生できないとみなす */
export async function broadcastHevcPlayable(
  probe: HevcProbe,
  type: string = BROADCAST_HEVC,
): Promise<boolean> {
  if (!probe.isTypeSupported(type)) return false;
  if (probe.decodingInfo === undefined) return true;
  try {
    const info = await probe.decodingInfo({
      type: "media-source",
      video: broadcastVideo(type),
    });
    return info.supported;
  } catch {
    return false;
  }
}

/**
 * **エンコード済みの 4K の録画の映像の codec** (`encoder.ts`。放送と同じ 2160p・10 ビット・HLG)。`codecs` は
 * `playback` の `offers` のもの (`hvc1.2.4.L153.90,opus`)。H.265 は Main 10、AV1 は 10 ビットで、どちらも Level 5 以上
 * (AV1 の 12)。ほかは null
 */
export function uhdCodec(codecs: string): string | null {
  const video = codecs.split(",")[0] ?? "";
  return (tenBitLevel(video) ?? 0) >= 5 ? video : null;
}

/** 10 ビットの H.265・AV1 の Level (5.1 なら 5.1)。ほかは null */
function tenBitLevel(video: string): number | null {
  const av1 = /^av01\.0\.(\d+)[MH]\.10/.exec(video);
  // AV1 の番号は 2.0 が 0 で、0.1 ごとに 1 (整数の段は 4 つずつ)
  if (av1 !== null)
    return 2 + Math.floor(Number(av1[1]) / 4) + (Number(av1[1]) % 4) / 10;
  const hevc = video.startsWith("hvc1.2.") ? hevcLevel(video) : null;
  return hevc === null ? null : hevc / 30;
}

/**
 * エンコード済みの 4K の映像 (`uhdCodec`) を、この端末でデコードできるか。放送と同じ値を渡して決める。
 * ただし Level 5.0 の映像は 30 コマの値で問う。4K の 60 コマは 5.0 に収まらず、Safari は Level とコマ数が合わないと断るため。
 * 問い合わせられない・失敗したときは null (`canPlayType` と `isTypeSupported` の答えだけで決める)
 */
export async function uhdDecodable(
  codec: string,
  decodingInfo = browserDecodingInfo(),
): Promise<boolean | null> {
  if (decodingInfo === undefined) return null;
  const level = tenBitLevel(codec) ?? 0;
  try {
    const info = await decodingInfo({
      type: "file",
      video: {
        ...broadcastVideo(`video/mp4; codecs="${codec}"`, level >= 6),
        // 25 Mbit/s は H.265 の Level 5.0 (Main Tier) の上限
        ...(level === 5
          ? { framerate: 30000 / 1001, bitrate: 25_000_000 }
          : {}),
      },
    });
    return info.supported;
  } catch {
    return null;
  }
}

/**
 * **放送の HEVC を再生できるかを、型ごとに覚える** (`player/core.svelte.ts`)。4K と 8K で答えが違う端末があるので、
 * 8K の局で再生できなくても、4K の局では放送のまま流す。画面を開いている間だけ覚える
 */
export class BroadcastHevcMemory {
  /** 調べた結果 */
  private readonly plays = new Map<string, boolean>();
  /** 流してみて断られたもの。選び直せば試し直す (`retry`) */
  private readonly quits = new Set<string>();
  /** 局か録画ごとの、サーバが答えた型 */
  private readonly types = new Map<string, string>();

  /** その局 (か録画) の型。まだ答えを受けていなければ 4K の型 */
  typeOf(key: string | null): string {
    return (key === null ? undefined : this.types.get(key)) ?? BROADCAST_HEVC;
  }

  /** サーバが答えた型を覚える */
  learn(key: string | null, type: string): void {
    if (key !== null) this.types.set(key, type);
  }

  /** 調べた結果を覚える */
  found(type: string, playable: boolean): void {
    this.plays.set(type, playable);
  }

  /** もう調べたか */
  known(type: string): boolean {
    return this.plays.has(type);
  }

  /** 放送のままを選んでよいか。まだ調べていなければ false */
  can(type: string): boolean {
    return this.plays.get(type) === true && !this.quits.has(type);
  }

  /** 再生できないと分かっているか。まだ調べていなければ false */
  refused(type: string): boolean {
    return this.plays.get(type) === false || this.quits.has(type);
  }

  /** 流してみて断られたので、選び直すまで使わない */
  quit(type: string): void {
    this.quits.add(type);
  }

  /** もうやめたか */
  hasQuit(type: string): boolean {
    return this.quits.has(type);
  }

  /** 形式を選び直した。断られたものも試し直す (調べた結果は変わらないので残す) */
  retry(): void {
    this.quits.clear();
  }
}

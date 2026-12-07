/**
 * GPU でエンコードする話の、**画面とサーバで共有する型と名前**。
 * 探し方・エンコード方式の本体は `server/hwenc.ts` (画面からは読み込めない)
 */

/**
 * GPU でエンコードできるコーデック。**並びは小さくなる順 (AV1 → H.265 → H.264)**。主 (`library_path`) を
 * 選ぶ順、端末で観るものを選ぶ順と同じ。**録画の H.265 (`hevc`) は GPU でだけエンコードする** (ソフトウェアの
 * エンコーダは録画に使わない。`SOFTWARE_CODECS`)。ライブは GPU に載るか、ソフトウェアの x265 で流せると測ったときだけ H.265 を出し、
 * 段 0 の追っかけは出さない (`#lib/live.ts` の `LiveCodec`)
 */
export const HW_CODECS = ["av1", "hevc", "h264"] as const;
export type HwCodec = (typeof HW_CODECS)[number];

/**
 * GPU でエンコードする方式。並びがそのまま試す順。Linux の Intel・AMD は VA-API (QSV を使わない理由は server/hwenc.ts)。
 * `rkmpp` は Rockchip (RK3588 / RK3588S) のハードウェアエンコーダ、`nvenc` は NVIDIA の GPU の
 * エンコーダで、どちらもデバイスが VA-API と別 (`/dev/mpp_service`・`/dev/nvidia0`。server/hwenc.ts)。
 * `qsv` (Intel) と `amf` (AMD) は Windows だけ。Windows には VA-API が無いので、GPU の作り手ごとのエンコーダを使う。
 * `videotoolbox` は Mac だけ (Apple の VideoToolbox。H.264 と H.265)。
 * `mediacodec` は Android のアプリだけ (MediaCodec のハードウェアのエンコーダ。アプリが名前を渡したコーデックだけ)。
 * `v4l2m2m` は Linux の V4L2 mem2mem のエンコーダ (Raspberry Pi 4 などの SBC。H.264 と H.265。デバイスは FFmpeg が `/dev/video*` から選ぶ)
 */
export const HW_KINDS = [
  "vaapi",
  "rkmpp",
  "nvenc",
  "qsv",
  "amf",
  "videotoolbox",
  "mediacodec",
  "v4l2m2m",
] as const;
export type HwKind = (typeof HW_KINDS)[number];

export const HW_KIND_LABEL: Record<HwKind, string> = {
  vaapi: "VA-API",
  rkmpp: "Rockchip MPP",
  nvenc: "NVENC",
  qsv: "QSV",
  amf: "AMF",
  videotoolbox: "VideoToolbox",
  mediacodec: "MediaCodec",
  v4l2m2m: "V4L2 M2M",
};
export const CODEC_LABEL: Record<HwCodec, string> = {
  av1: "AV1",
  hevc: "H.265",
  h264: "H.264",
};

/**
 * 録画をソフトウェア (CPU) でもエンコードできるコーデック。H.265 は入らない (ライブはソフトウェアの x265 も使う。
 * `server/live.ts` の `softwareFits`)。録画のエンコードで GPU がどれも失敗しても、ソフトウェアに切り替えず、
 * 設定のエンコーダにも「ソフトウェア」を出さない (docs/encode.md「録画の H.265 は GPU でだけエンコードする」)
 */
export const SOFTWARE_CODECS: readonly HwCodec[] = ["av1", "h264"];

/**
 * **コーデックごとに手で選んだエンコーダ** (設定 `hwChoice` が録画、`liveHwChoice` がライブ・追っかけ・その場の変換。持ち方は同じ)。
 * 値は `HW_SOFTWARE`・デバイスの path・`HW_EVERY`。**書かれていないコーデックは自動** (測った結果で選ぶ。`server/encode-choice.ts`)。
 * ライブの H.265 の `HW_SOFTWARE` は、画面の「使わない」(ライブで H.265 を出さない)
 */
export type HwChoice = Partial<Record<HwCodec, string>>;

/** 設定画面で使うエンコーダの見え方。`server/hwenc.ts` の `HwDevice` の一部 */
export type HwUsable = { path: string } & Record<HwKind, readonly HwCodec[]>;

/** エンコーダの選び方。デバイスの path のほかに、ソフトウェアと「GPU を順番に使う」と「自動」(画面の欄だけ。設定には書かない) */
export const HW_SOFTWARE = "software";
export const HW_EVERY = "every";
export const HW_AUTO = "auto";

/** そのコーデックを GPU でエンコードできる (試しのエンコードが通った) デバイス */
export function hwUsable<D extends HwUsable>(
  devices: readonly D[],
  codec: HwCodec,
): D[] {
  return devices.filter((device) =>
    HW_KINDS.some((kind) => device[kind].includes(codec)),
  );
}

/**
 * **手で選んだエンコーダのうち、いま使えるもの。** 無ければ null (自動)。
 *
 * - `HW_SOFTWARE` は `software` が真のときだけ (録画の H.265 はソフトウェアでエンコードしないので偽)
 * - デバイスの path は、そのコーデックをエンコードできるデバイスが見えているときだけ。見えなくなったら自動に戻す
 * - `HW_EVERY` は、そのコーデックをエンコードできるデバイスが 1 つでもあるとき
 */
export function manualChoice(
  choice: HwChoice,
  devices: readonly HwUsable[],
  codec: HwCodec,
  software: boolean,
): string | null {
  const value = choice[codec];
  if (value === undefined) return null;
  if (value === HW_SOFTWARE) return software ? value : null;
  const usable = hwUsable(devices, codec);
  if (value === HW_EVERY) return usable.length > 0 ? value : null;
  return usable.some((device) => device.path === value) ? value : null;
}

/**
 * **設定画面の欄の値を、前の選択に重ねる。** `HW_AUTO` は消し (自動)、ソフトウェア・`HW_EVERY`・見えているデバイスは書く。
 * 欄が無いコーデックと、知らない値 (画面を開いたあとに GPU が変わった) は前のまま。
 * 前の選択がいま見えないデバイスなら、画面には「自動」と出るので、`HW_AUTO` が来ても消さない (デバイスが戻れば、また使う)
 */
export function applyChoice(
  before: HwChoice,
  devices: readonly HwUsable[],
  codec: HwCodec,
  value: string | null,
  software: boolean,
): HwChoice {
  if (value === null) return before;
  const next: HwChoice = { ...before };
  if (value === HW_AUTO) {
    if (
      before[codec] !== undefined &&
      manualChoice(before, devices, codec, software) === null
    )
      return before;
    delete next[codec];
    return next;
  }
  const known =
    (value === HW_SOFTWARE && software) ||
    (value === HW_EVERY && hwUsable(devices, codec).length > 0) ||
    hwUsable(devices, codec).some((device) => device.path === value);
  if (!known) return before;
  next[codec] = value;
  return next;
}

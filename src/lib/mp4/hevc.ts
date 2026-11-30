/**
 * HEVC の SPS を読み、MP4 の `hvcC` (HEVCDecoderConfigurationRecord、ISO/IEC 14496-15) を組む。
 * 4K の放送の映像を、エンコードせずに fragmented MP4 へ詰め替えるところ (`mmt.ts`) と、ffmpeg が `hev1` で書いた H.265 を `hvc1` にするところ (`hvc1.ts`) で使う。
 *
 * SPS から読むのは、`hvcC` に書く値 (プロファイル・レベル・色の形式・ビット深度) と、映像の大きさ (表示の窓を引いたもの) だけ
 */

import { BitReader } from "@danything/arib/bits";

export const NAL_VPS = 32;
export const NAL_SPS = 33;
export const NAL_PPS = 34;

/** NAL ユニットの種類 (先頭 2 バイトのヘッダーの、2〜7 ビット目) */
export function nalType(nal: Uint8Array): number {
  return ((nal[0] ?? 0) >> 1) & 0x3f;
}

/** パラメータセット (VPS・SPS・PPS) の NAL ユニットか */
export function isParameterSet(nal: Uint8Array): boolean {
  const type = nalType(nal);
  return type === NAL_VPS || type === NAL_SPS || type === NAL_PPS;
}

/** 2 つのバイト列が同じか */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/** 長さ (4 バイト) を前に付けて並べる (MP4 のサンプルの形) */
export function sampleData(nals: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(nals.reduce((n, nal) => n + 4 + nal.length, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const nal of nals) {
    view.setUint32(at, nal.length);
    out.set(nal, at + 4);
    at += 4 + nal.length;
  }
  return out;
}

/** MP4 のサンプル (長さ `lengthSize` バイトを前に付けた NAL の並び) を NAL に分ける。長さが壊れていれば null */
export function sampleNals(
  sample: Uint8Array,
  lengthSize: number,
): Uint8Array[] | null {
  const out: Uint8Array[] = [];
  let at = 0;
  while (at < sample.length) {
    if (at + lengthSize > sample.length) return null;
    let size = 0;
    for (let i = 0; i < lengthSize; i++) size = size * 256 + sample[at + i]!;
    at += lengthSize;
    if (at + size > sample.length) return null;
    out.push(sample.subarray(at, at + size));
    at += size;
  }
  return out;
}

/** SPS から読んだもの */
interface HevcSps {
  /** general_profile_space・general_tier_flag・general_profile_idc を詰めた 1 バイト (`hvcC` の 2 バイト目) */
  profileByte: number;
  /** general_profile_compatibility_flags (4 バイト) と constraint の 48 ビット (6 バイト) と general_level_idc (1 バイト) */
  compatibility: Uint8Array;
  chromaFormat: number;
  bitDepthLuma: number;
  bitDepthChroma: number;
  /** sps_max_sub_layers_minus1 + 1 */
  subLayers: number;
  temporalIdNesting: boolean;
  /** 表示の窓 (conformance window) を引いた大きさ */
  width: number;
  height: number;
}

/** NAL ユニットの中身から、エミュレーション防止の 0x03 (00 00 03 の 03) を外す */
export function rbsp(nal: Uint8Array): Uint8Array {
  const out: number[] = [];
  let zeros = 0;
  for (const byte of nal) {
    if (zeros >= 2 && byte === 0x03) {
      zeros = 0;
      continue;
    }
    zeros = byte === 0 ? zeros + 1 : 0;
    out.push(byte);
  }
  return Uint8Array.from(out);
}

/** SPS の NAL ユニット (2 バイトのヘッダーから) を読む。壊れていれば null */
export function parseSps(nal: Uint8Array): HevcSps | null {
  if (nalType(nal) !== NAL_SPS) return null;
  const data = rbsp(nal.subarray(2));
  const bits = new BitReader(data);
  bits.skip(4); // sps_video_parameter_set_id
  const maxSubLayersMinus1 = bits.bits(3);
  const temporalIdNesting = bits.bit() === 1;
  // profile_tier_level の general の部分 (12 バイト) は、そのまま hvcC に写す
  const general = bits.slice(bits.at, 96);
  bits.skip(96);
  const profilePresent: number[] = [];
  const levelPresent: number[] = [];
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    profilePresent.push(bits.bit());
    levelPresent.push(bits.bit());
  }
  if (maxSubLayersMinus1 > 0) bits.skip(2 * (8 - maxSubLayersMinus1));
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    if (profilePresent[i]) bits.skip(88);
    if (levelPresent[i]) bits.skip(8);
  }
  bits.ue(); // sps_seq_parameter_set_id
  const chromaFormat = bits.ue();
  if (chromaFormat === 3) bits.skip(1); // separate_colour_plane_flag
  let width = bits.ue();
  let height = bits.ue();
  if (bits.bit()) {
    // conformance_window。単位は色差の間引きの幅・高さ
    const unitX = chromaFormat === 1 || chromaFormat === 2 ? 2 : 1;
    const unitY = chromaFormat === 1 ? 2 : 1;
    const left = bits.ue();
    const right = bits.ue();
    const top = bits.ue();
    const bottom = bits.ue();
    width -= unitX * (left + right);
    height -= unitY * (top + bottom);
  }
  const bitDepthLuma = bits.ue() + 8;
  const bitDepthChroma = bits.ue() + 8;
  if (bits.overrun || width <= 0 || height <= 0) return null;
  return {
    profileByte: general[0]!,
    compatibility: general.subarray(1),
    chromaFormat,
    bitDepthLuma,
    bitDepthChroma,
    subLayers: maxSubLayersMinus1 + 1,
    temporalIdNesting,
    width,
    height,
  };
}

/**
 * `hvcC` の中身 (ボックスのヘッダーを除く)。頭出しできるコマにあった VPS・SPS・PPS を全部入れる。
 *
 * **パラメータセットは `hvcC` にだけ置く** (入れ物の名前は `hvc1`。array_completeness は 1)。Safari は `hev1` を受け取らないので、
 * コマの中にある VPS・SPS・PPS は、ここに入れたものと同じならサンプルから外す (`mmt.ts`・`hvc1.ts`)
 */
export function hvcC(
  sps: HevcSps,
  parameterSets: {
    vps: readonly Uint8Array[];
    sps: readonly Uint8Array[];
    pps: readonly Uint8Array[];
  },
): Uint8Array {
  const arrays = [
    [NAL_VPS, parameterSets.vps],
    [NAL_SPS, parameterSets.sps],
    [NAL_PPS, parameterSets.pps],
  ] as const;
  return Uint8Array.from([
    1, // configurationVersion
    sps.profileByte,
    ...sps.compatibility,
    0xf0, // min_spatial_segmentation_idc 0
    0x00,
    0xfc, // parallelismType 0
    0xfc | sps.chromaFormat,
    0xf8 | (sps.bitDepthLuma - 8),
    0xf8 | (sps.bitDepthChroma - 8),
    0x00, // avgFrameRate 0 (書かない)
    0x00,
    // constantFrameRate 0、numTemporalLayers、temporalIdNested、lengthSizeMinusOne 3
    ((sps.subLayers & 0x07) << 3) | (sps.temporalIdNesting ? 0x04 : 0) | 0x03,
    arrays.length,
    ...arrays.flatMap(([type, nals]) => [
      0x80 | (type & 0x3f), // array_completeness 1
      (nals.length >> 8) & 0xff,
      nals.length & 0xff,
      ...nals.flatMap((nal) => [
        (nal.length >> 8) & 0xff,
        nal.length & 0xff,
        ...nal,
      ]),
    ]),
  ]);
}

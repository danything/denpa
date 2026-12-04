/**
 * **放送の字幕 (ARIB STD-B24) を組み立てる** (試験用)。読む側は [b24caption.ts](b24caption.ts)。
 *
 * 出来るのは字幕の PES の中身 (データ識別 0x80 から) で、ffmpeg が `-c:s copy` で
 * Matroska に入れたブロックの中身と同じ形式。TS に載せるなら `synth-av.ts` の `pes(0xbd, …)` で包む。
 */

import { encodeAribText } from "./synth.js";

export { encodeAribText };

/** CRC-16 (ITU-T。データグループの末尾) */
function crc16(data: number[]): number {
  let crc = 0;
  for (const byte of data) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++)
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

const u24 = (n: number) => [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];

/** データユニット。0x20 本文・0x30 1 バイト DRCS・0x31 2 バイト DRCS */
export function unit(parameter: number, data: number[]): number[] {
  return [0x1f, parameter, ...u24(data.length), ...data];
}

/** データグループで包んで PES の中身にする。`id` は 0 (管理) / 1〜8 (第何言語か)、`group` は 0 (A) / 1 (B) */
function dataGroup(id: number, group: number, body: number[]): Uint8Array {
  const groupId = (group << 5) | id;
  const head = [
    groupId << 2,
    0x00,
    0x00,
    (body.length >> 8) & 0xff,
    body.length & 0xff,
    ...body,
  ];
  const crc = crc16(head);
  // データ識別 0x80 / 私的ストリーム識別 0xFF / PES データパケットヘッダ長 0 (上位は予約で 1)
  return Uint8Array.from([0x80, 0xff, 0xf0, ...head, crc >> 8, crc & 0xff]);
}

/**
 * 字幕管理データ。言語は `languages` (ISO 639 の 3 文字。既定は日本語 1 つ)・書式は `format` (SWF+1。既定 8 = 960x540 横書き)。
 * 言語の順に第 1 言語・第 2 言語…になる (言語タグ 0, 1, …)
 */
export function management(
  options: {
    format?: number;
    formats?: number[];
    group?: number;
    units?: number[];
    languages?: string[];
  } = {},
): Uint8Array {
  const {
    format = 8,
    formats = [],
    group = 0,
    units = [],
    languages = ["jpn"],
  } = options;
  const body = [
    0x3f, // TMD 00 (自由)
    languages.length, // 言語の数
    ...languages.flatMap((code, tag) => [
      (tag << 5) | 0x10, // 言語タグ / DMF 0000 (予約ビット 1)
      ...[...code].map((c) => c.charCodeAt(0)),
      ((formats[tag] ?? format) << 4) | 0x00, // 書式 (言語ごと。`formats` で替えられる) / TCS 0 (8 単位符号) / ロールアップ無し
    ]),
    ...u24(units.length),
    ...units,
  ];
  return dataGroup(0, group, body);
}

/** 字幕文。`units` はデータユニットを並べたもの。本文だけなら `text(...)` を使う。`language` は第何言語か (1〜8) */
export function statement(units: number[], language = 1): Uint8Array {
  return dataGroup(language, 0, [0x3f, ...u24(units.length), ...units]);
}

/** 本文 1 つだけの字幕文 (`language` は第何言語か) */
export function text(body: number[], language = 1): Uint8Array {
  return statement(unit(0x20, body), language);
}

/**
 * 1 バイト DRCS (DRCS-1 の面) の定義。`rows` は図で、白黒 (`levels` が 2) なら '#' が点。
 * 4 階調なら '.' が 0、'1'〜'3' がその濃さ ('#' は 3)
 *
 * @param code 符号 (0x21〜0x7E)。呼び出すときは `ESC ( 0x20 0x41` で G0 に載せて、この符号を書く
 */
export function drcsUnit(
  code: number,
  rows: string[],
  levels: 2 | 4 = 2,
): number[] {
  const height = rows.length;
  const width = rows[0]?.length ?? 0;
  const size = levels === 2 ? 1 : 2;
  const bits: number[] = [];
  for (const row of rows)
    for (const cell of row) {
      const value = cell === "#" ? levels - 1 : cell === "." ? 0 : Number(cell);
      for (let b = size - 1; b >= 0; b--) bits.push((value >> b) & 1);
    }
  const bytes: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let b = 0; b < 8; b++) byte = (byte << 1) | (bits[i + b] ?? 0);
    bytes.push(byte);
  }
  return unit(0x30, [
    1, // 符号の数
    0x41, // 文字符号の上位 (DRCS-1 の面)
    code, // 文字符号の下位
    1, // 字体の数
    levels === 2 ? 0x00 : 0x01, // 字体番号 0 / 方式 0000 (2 階調) か 0001 (多階調)
    levels - 2, // 階調 - 2
    width,
    height,
    ...bytes,
  ]);
}

/** EBML の要素 1 つ。大きさは 8 バイトで書く (読む側はどの長さでも読める) */
function element(id: number[], body: number[]): number[] {
  const size = body.length;
  return [...id, 0x01, 0, 0, 0, (size >>> 24) & 0xff, ...u24(size), ...body];
}

/**
 * ffmpeg が `-c:s copy -f matroska` で書くのと同じ骨組みの Matroska (トラック 1 本・字幕 1 つごとに SimpleBlock 1 つ)。
 * 中身は字幕の PES の中身 (`text(...)` など) をそのまま入れる
 *
 * @param frames [時刻 (ミリ秒。65535 まで), 中身] の並び
 */
export function captionMkv(
  frames: [ms: number, data: Uint8Array][],
  codec = "S_ARIBSUB",
): Uint8Array {
  const tracks = element(
    [0x16, 0x54, 0xae, 0x6b],
    element([0xae], element([0x86], [...new TextEncoder().encode(codec)])),
  );
  const clusters = frames.flatMap(([ms, data]) =>
    element(
      [0x1f, 0x43, 0xb6, 0x75],
      [
        ...element([0xe7], [(ms >> 8) & 0xff, ms & 0xff]),
        ...element([0xa3], [0x81, 0x00, 0x00, 0x80, ...data]),
      ],
    ),
  );
  return Uint8Array.from(
    element([0x18, 0x53, 0x80, 0x67], [...tracks, ...clusters]),
  );
}

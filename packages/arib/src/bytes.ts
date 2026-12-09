/**
 * バイト列の細かい道具。**中身の意味は持たない。** 繋ぐ・読むのはここで済ませる (別名で書き直さない)
 */

/** バイト列を新しい 1 本に繋ぐ (いつもコピーする。`Blob` などへ渡せる `ArrayBuffer` の上に作る) */
export function concatBytes(
  parts: readonly Uint8Array[],
): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * バイト列を 1 本に繋ぐ。
 *
 * **1 本しかないときはコピーしません。** 分割された記述子を繋ぎ直すところ
 * ([eit.ts](eit.ts)) では、繋ぐ必要のないほうが多数です
 */
export function joinBytes(parts: readonly Uint8Array[]): Uint8Array {
  return parts.length === 1 ? parts[0]! : concatBytes(parts);
}

/** 大きい桁が先の 16 ビット */
export function u16(data: Uint8Array, at: number): number {
  return (data[at]! << 8) | data[at + 1]!;
}

/** 大きい桁が先の 24 ビット */
export function u24(data: Uint8Array, at: number): number {
  return (data[at]! << 16) | u16(data, at + 1);
}

/** 大きい桁が先の 32 ビット (符号なし) */
export function u32(data: Uint8Array, at: number): number {
  return (
    ((data[at]! << 24) |
      (data[at + 1]! << 16) |
      (data[at + 2]! << 8) |
      data[at + 3]!) >>>
    0
  );
}

/** BCD の桁を左から `digits` 桁ぶん読んで、10 進の整数にする */
export function bcdDigits(
  data: Uint8Array,
  at: number,
  digits: number,
): number {
  let value = 0;
  for (let i = 0; i < digits; i++) {
    const byte = data[at + (i >> 1)] ?? 0;
    value = value * 10 + ((i & 1) === 0 ? byte >> 4 : byte & 0x0f);
  }
  return value;
}

/** `length` バイトをそのまま 1 字ずつの文字列に (MP4 のボックスの種別・PNG のチャンクの名前・言語の符号) */
export function ascii(data: Uint8Array, at: number, length: number): string {
  return String.fromCharCode(...data.subarray(at, at + length));
}

/** base64 → バイト列 (ブラウザでも使える `atob`)。読めなければ例外を投げる */
export function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

/** バイト列 → base64 (ブラウザでも使える `btoa`) */
export function toBase64(data: Uint8Array): string {
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary);
}

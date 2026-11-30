/**
 * input 要素の文字入力 (TR-B14 第二分冊 1.6「文字入力機能」)。
 *
 * - `inputmode` は `direct` (フォーカスが来たらすぐ開く)・`indirect` (決定で開く)・`none` (開かない。既定)。
 *   `none` の欄は、used-key-list が numeric-tuning なら数字キーで末尾に足す (STD-B24 第二編 5.4.13.4 の例・付属 1 A1-5.3.1.2)。
 *   文字入力を開くのは readonly でない欄だけ。disabled の欄にはフォーカスが来ない (付属 1 A1-5.3.1.3)
 * - `charactertype` は打てる字の種類 (表 1-12)。入力の画面には目安として渡し、決まった字をここで合わせる
 * - `maxlength` は字の数 (STD-B24 第二編 付属 1 A1-5.3.1.1。超えたぶんは捨てる)。運用は 1〜40 (付属 2 A2-4.3.3)、書いていなければ 40 (TR-B14 の DTD)
 */

import type { BmlElement } from "./document";
import { typable } from "./euc";

export type CharacterType =
  | "all"
  | "number"
  | "alphabet"
  | "hankaku"
  | "zenkaku"
  | "katakana"
  | "hiragana";

const TYPES = new Set<string>([
  "all",
  "number",
  "alphabet",
  "hankaku",
  "zenkaku",
  "katakana",
  "hiragana",
]);

/** 入力の画面に渡すもの (`BmlOptions.onTextInput`) */
export interface TextInputRequest {
  /** 今の値 */
  value: string;
  /** 打てる字の数 */
  maxLength: number;
  characterType: CharacterType;
  /** type="password"。打った字を伏せて出す */
  password: boolean;
}

export function inputMode(element: BmlElement): "direct" | "indirect" | "none" {
  const mode = element.attr("inputmode")?.toLowerCase();
  return mode === "direct" || mode === "indirect" ? mode : "none";
}

export function characterType(element: BmlElement): CharacterType {
  const type = element.attr("charactertype")?.toLowerCase() ?? "all";
  return TYPES.has(type) ? (type as CharacterType) : "all";
}

export function maxLength(element: BmlElement): number {
  const n = Number.parseInt(element.attr("maxlength") ?? "", 10);
  return Number.isNaN(n) || n < 1 ? 40 : n;
}

/** 書き換えられる欄か (readonly・disabled でない) */
export function editable(element: BmlElement): boolean {
  return (
    element.tag === "input" &&
    element.attr("readonly") === null &&
    element.attr("disabled") === null
  );
}

export function isPassword(element: BmlElement): boolean {
  return element.type === "password";
}

export function request(element: BmlElement): TextInputRequest {
  return {
    value: element.value,
    maxLength: maxLength(element),
    characterType: characterType(element),
    password: isPassword(element),
  };
}

/** 全角の英数字と記号 (U+FF01〜) と ASCII の差 */
const WIDE = 0xff01 - 0x21;
/** カタカナとひらがなの差 */
const KANA = 0x30a1 - 0x3041;

/**
 * 打った字を欄に入れる形にする。字の種類に幅とかなを合わせ、種類に無い字・EUC-JP で持てない字を捨て、
 * `maxLength` 字で切る。かな漢字の別までは見ない (変換は入力の画面の側)
 */
export function fit(text: string, type: CharacterType, max: number): string {
  const narrow = type === "number" || type === "alphabet" || type === "hankaku";
  const wide = type === "zenkaku" || type === "katakana" || type === "hiragana";
  let out = "";
  for (const char of text) {
    let unit = char.length === 1 ? char.charCodeAt(0) : -1;
    if (narrow && unit >= 0xff01 && unit <= 0xff5e) unit -= WIDE;
    if (narrow && unit === 0x3000) unit = 0x20;
    if (wide && unit >= 0x21 && unit <= 0x7e) unit += WIDE;
    if (wide && unit === 0x20) unit = 0x3000;
    if (type === "katakana" && unit >= 0x3041 && unit <= 0x3093) unit += KANA;
    if (type === "hiragana" && unit >= 0x30a1 && unit <= 0x30f3) unit -= KANA;
    if (unit < 0 || !typable(unit)) continue;
    const ascii = unit < 0x80;
    if (type === "number" && !(unit >= 0x30 && unit <= 0x39)) continue;
    if (type === "alphabet" && (!ascii || (unit >= 0x30 && unit <= 0x39)))
      continue;
    if (type === "hankaku" && !ascii) continue;
    out += String.fromCharCode(unit);
    if (out.length >= max) break;
  }
  return out;
}

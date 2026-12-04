/**
 * 放送の字幕 (ARIB STD-B24 の字幕文) をデコードして、**字の置き場所まで決める** ([caption-text.ts](caption-text.ts))。
 *
 * libaribcaption の「デコードする (decoder)」側を写したもの。置き場所・大きさ・色・外字の置き換えまでは
 * 同じ計算で、描く (renderer) 手前で止める。描くのは受け側 (ブラウザ・アプリ)。
 *
 * 写したのは日本の放送で要るところだけで、8 単位符号 (JIS) と Profile A (フルセグ)。言語は 1 つを選んで読む
 * (既定は第 1 言語。`new B24CaptionDecoder(2)` で第 2 言語)。
 * ブラジルの Latin・UTF-8・ワンセグ (Profile C) は持たない。
 *
 * ## libaribcaption と違えたところ
 *
 * - **字幕管理データの「送り直し」の見分け。** あちらは群 (A/B) を `(id & 0xF0) >> 8` で
 *   取っていて常に 0 になり、最初の 1 回しか読まない。ここは群を正しく見る
 *   (番組が変わって群が替わったときに書式を読み直す)
 * - **点滅 (FLC) を読み取る。** あちらは読み捨てている
 * - **JIS X 0213 を最後まで読む。** JIS 互換漢字 2 面 (0x3A) を 2 面の表で、1 面 (0x39) の 85〜94 区を
 *   第 3 水準の漢字で引く。か゚ のような 2 つのコードポイントの字も出す (あちらは空き)
 * - **外字の似た画像の見分けは 4 階調の画像だけ。** あちらの 16x18 の 2 階調 (Profile C) を 36x36 に広げて引く方法は持たない
 * - **表で空いている点 (U+FFFD) はゲタ (〓) にする。** 「�」は Denpa Font に無く、端末の字の
 *   「?」の印で出る。定義されていない外字と同じ扱い
 *
 * 入力は字幕の PES の中身 (データ識別 0x80 から)。ffmpeg が `-c:s copy` で Matroska
 * (`S_ARIBSUB`) に入れたコマの中身がそのままこれになる。
 */

import { createHash } from "node:crypto";

import {
  ADDITIONAL,
  ALNUM_FULL,
  ALNUM_HALF,
  CLUT,
  DRCS_REPLACE,
  HIRAGANA,
  JISX0201,
  JISX0201_HALF,
  KANA_SYMBOLS_HALF,
  KANJI_DIFF_CELLS,
  KANJI_SEQUENCES,
  KANJI_SYMBOLS_HALF,
  KATAKANA,
  PLANE1_HIGH,
  PLANE2,
} from "./b24-tables.js";
import { ascii, u16, u24 } from "./bytes.js";
import {
  CAPTION_TEXT_VERSION,
  type CaptionDrcs,
  type CaptionLanguage,
  captionLanguage,
  type CaptionPage,
  type CaptionRun,
} from "./caption-text.js";
import { smoothDrcs } from "./drcs-smooth.js";

/** 符号の集合。DRCS は 0〜15 の面 */
type GraphicSet =
  | "kanji"
  | "plane1"
  | "plane2"
  | "alnum"
  | "hiragana"
  | "katakana"
  | "mosaic"
  | "jisx0201"
  | "additional"
  | "macro"
  | { drcs: number };

interface Entry {
  set: GraphicSet;
  bytes: 1 | 2;
}

const KANJI: Entry = { set: "kanji", bytes: 2 };
const ALNUM: Entry = { set: "alnum", bytes: 1 };
const HIRA: Entry = { set: "hiragana", bytes: 1 };
const KATA: Entry = { set: "katakana", bytes: 1 };
const MACRO: Entry = { set: "macro", bytes: 1 };
const MOSAIC: Entry = { set: "mosaic", bytes: 1 };

/**
 * 終端バイト → 集合 (G の指示)。プロポーショナルは同じ表で引く (libaribcaption と同じ)。
 *
 * JIS X 0213 の 1 面 (0x39) は 1〜84 区を漢字集合 (0x42) と同じ表で引き (漢字集合でも JIS X 0213 にだけある字を出す)、
 * 85〜94 区は JIS X 0213 の漢字 (`PLANE1_HIGH`)。漢字集合と追加記号 (0x3B) の 85 区から先は追加記号。
 * 2 面 (0x3A) は別の表 (`PLANE2`)。libaribcaption は 1 面・2 面とも漢字集合の表で引いていた
 */
const G_SETS = new Map<number, Entry>([
  [0x42, KANJI],
  [0x4a, ALNUM],
  [0x30, HIRA],
  [0x31, KATA],
  [0x32, MOSAIC],
  [0x33, MOSAIC],
  [0x34, MOSAIC],
  [0x35, MOSAIC],
  [0x36, ALNUM],
  [0x37, HIRA],
  [0x38, KATA],
  [0x49, { set: "jisx0201", bytes: 1 }],
  [0x39, { set: "plane1", bytes: 2 }],
  [0x3a, { set: "plane2", bytes: 2 }],
  [0x3b, { set: "additional", bytes: 2 }],
]);

/** 終端バイト → DRCS の面 (0x40 は 2 バイトの面 0)。0x70 はマクロ */
function drcsSet(final: number): Entry | undefined {
  if (final === 0x70) return MACRO;
  if (final < 0x40 || final > 0x4f) return undefined;
  const index = final - 0x40;
  return { set: { drcs: index }, bytes: index === 0 ? 2 : 1 };
}

/** マクロの終わりはどれも同じで、G3 にマクロを載せて (ESC 0x2B 0x20 0x70)、LS0・LS2R */
const MACRO_TAIL = [0x1b, 0x2b, 0x20, 0x70, 0x0f, 0x1b, 0x7d];

/** 既定のマクロ (0x60〜0x6F)。符号の集合を組み替えるだけ。ここに書くのは G0〜G2 の指示 (ESC 列) */
const MACROS = [
  "1b2442 1b294a 1b2a30",
  "1b2442 1b2931 1b2a30",
  "1b2442 1b292041 1b2a30",
  "1b2832 1b2934 1b2a35",
  "1b2832 1b2933 1b2a35",
  "1b2832 1b292041 1b2a35",
  "1b282041 1b292042 1b2a2043",
  "1b282044 1b292045 1b2a2046",
  "1b282047 1b292048 1b2a2049",
  "1b28204a 1b29204b 1b2a204c",
  "1b28204d 1b29204e 1b2a204f",
  "1b2442 1b292042 1b2a30",
  "1b2442 1b292043 1b2a30",
  "1b2442 1b292044 1b2a30",
  "1b2831 1b2930 1b2a4a",
  "1b284a 1b2932 1b2a2041",
].map((head) => {
  const bytes = [...head.matchAll(/[0-9a-f]{2}/g)].map(([b]) =>
    Number.parseInt(b, 16),
  );
  return Uint8Array.from([...bytes, ...MACRO_TAIL]);
});

const eucjp = new TextDecoder("euc-jp");
/** 漢字の表 (区×94+点 → 字)。EUC-JP で読み、違うところ (`KANJI_DIFF`) だけ差し替える */
const kanjiOverride = new Map<number, number>(
  [...KANJI_DIFF_CELLS].map(([i, char]) => [i, char.codePointAt(0)!]),
);
const kanjiCache = new Map<number, number>();
function kanji(index: number): number {
  const known = kanjiOverride.get(index) ?? kanjiCache.get(index);
  if (known !== undefined) return known;
  const text = eucjp.decode(
    Uint8Array.of(Math.floor(index / 94) + 0xa1, (index % 94) + 0xa1),
  );
  const code = text.codePointAt(0) ?? 0xfffd;
  kanjiCache.set(index, code);
  return code;
}

/** 表の文字列から i 番目のコードポイント (サロゲートを跨ぐので配列にしておく) */
const points = (table: string) => [...table].map((c) => c.codePointAt(0)!);
const T = {
  hiragana: points(HIRAGANA),
  katakana: points(KATAKANA),
  kanaHalf: points(KANA_SYMBOLS_HALF),
  jisx0201: points(JISX0201),
  jisx0201Half: points(JISX0201_HALF),
  alnumFull: points(ALNUM_FULL),
  alnumHalf: points(ALNUM_HALF),
  kanjiHalf: points(KANJI_SYMBOLS_HALF),
  additional: points(ADDITIONAL),
  plane1High: points(PLANE1_HIGH),
  /** 2 面の区 (0 から) → 94 字 */
  plane2: new Map(PLANE2.map(([ku, row]) => [ku - 1, points(row)])),
};
/** 1 区画に 2 つのコードポイントを描く字 (区×94+点 → 字)。JIS X 0213 の か゚ など */
const sequences = new Map(KANJI_SEQUENCES);

/** 色。CLUT の組 (0〜7) と番号 (0〜15) */
function clut(palette: number, index: number): string {
  return `#${CLUT[palette * 16 + index] ?? CLUT[index]}`;
}

/** 区画の幅か高さ。`floor((字の大きさ + 字間・行間) × 倍率)` */
function section(size: number, spacing: number, scale: number): number {
  return Math.floor((size + spacing) * scale);
}

/** 半角の字 (libaribcaption の IsHalfwidthCharacter)。中型でも縮めずに描く */
function isHalfwidth(code: number): boolean {
  return (
    (code !== 0 && code <= 0xff) ||
    (code >= 0xff61 && code <= 0xff9f) ||
    (code >= 0xffe8 && code <= 0xffee)
  );
}

interface Drcs {
  width: number;
  height: number;
  depth: number;
  bits: number;
  pixels: Uint8Array;
  /** 置き換えられた字。無ければ画像のまま */
  replaced: number | null;
  /** 元の画像の MD5。置き換え表を引くキーで、送る画像を覚えておくキーでもある */
  md5: string;
}

/**
 * 外字の画像を置き換える字 (`DRCS_REPLACE`)。無ければ null (画像のまま描く)。
 *
 * **MD5 が表に無い 4 階調の画像は、左右に 2 画素ずらした画像の MD5 でも引く** (libaribcaption の GetDRCSDigest)。
 * 同じ字の外字でも、局や番組によって枠の中の位置が 2 画素ずれた画像が来る。ずらすのは幅が偶数で 36 以下・高さ 36 以下の
 * 画像 (Profile A の外字。ARIB TR-B14) で、はみ出す側の 2 画素が全部の行で空いているときだけ。右へずらしてから左へずらす
 */
function drcsReplacement(
  width: number,
  height: number,
  depth: number,
  pixels: Uint8Array,
  md5: string,
): number | null {
  const found = DRCS_REPLACE.get(md5);
  if (found !== undefined) return found;
  if (depth !== 4 || width % 2 !== 0 || width < 4 || width > 36) return null;
  if (height < 1 || height > 36) return null;
  for (const shift of [1, -1] as const) {
    const moved = shiftPairs(pixels, width / 2, height, shift);
    if (moved === null) continue;
    const code = DRCS_REPLACE.get(
      createHash("md5").update(moved).digest("hex"),
    );
    if (code !== undefined) return code;
  }
  return null;
}

/**
 * 1 画素 2 ビットの画像の各行を、2 画素 (4 ビット) ずつ右 (1) か左 (-1) へずらしたもの。
 * `pairs` は 1 行の 2 画素の組の数。はみ出す側の組が 1 行でも空いていなければ null
 */
function shiftPairs(
  pixels: Uint8Array,
  pairs: number,
  height: number,
  shift: 1 | -1,
): Uint8Array | null {
  const pair = (i: number) => (pixels[i >> 1]! >> ((i & 1) === 0 ? 4 : 0)) & 15;
  const out = new Uint8Array(pixels.length);
  for (let y = 0; y < height; y++) {
    const row = y * pairs;
    if (pair(shift === 1 ? row + pairs - 1 : row) !== 0) return null;
    for (let x = Math.max(0, shift); x < pairs + Math.min(0, shift); x++) {
      const i = row + x;
      const value = pair(i - shift);
      out[i >> 1] = out[i >> 1]! | ((i & 1) === 0 ? value << 4 : value);
    }
  }
  return out;
}

/**
 * 送る画像 (なめらかにした濃淡。drcs-smooth.ts) を元の画像の MD5 ごとに覚えておく。放送は字幕文のたびに
 * 同じ外字を定義し直してくるので、定義ごとではなくここで 1 回だけ作る
 */
const smoothed = new Map<string, CaptionDrcs>();
const SMOOTHED_MAX = 256;

function sendable(drcs: Drcs): CaptionDrcs {
  // MD5 は画素だけから取っているので、大きさもキーに入れる
  const key = `${drcs.md5}:${drcs.width}x${drcs.height}:${drcs.depth}`;
  let sent = smoothed.get(key);
  if (sent === undefined) {
    sent = {
      ...smoothDrcs(
        drcs.width,
        drcs.height,
        drcs.depth,
        drcs.bits,
        drcs.pixels,
      ),
      md5: drcs.md5,
    };
    if (smoothed.size >= SMOOTHED_MAX) smoothed.clear();
    smoothed.set(key, sent);
  }
  return sent;
}

/** デコードした 1 字。libaribcaption の CaptionChar と同じもの */
interface Char {
  code: number;
  /** 1 区画に 2 つのコードポイントを描く字 (JIS X 0213 の か゚ など)。`code` はその 1 つめ */
  joined: string | null;
  /** 置き換えられなかった外字 */
  drcs: number | null;
  x: number;
  y: number;
  charWidth: number;
  charHeight: number;
  hSpacing: number;
  vSpacing: number;
  hScale: number;
  vScale: number;
  fg: string;
  bg: string;
  stroke: string | null;
  underline: boolean;
  bold: boolean;
  italic: boolean;
  box: number;
  flash: boolean;
  ruby: boolean;
}

/** デコードした 1 枚。CS と TIME のあった印つき */
interface Caption {
  chars: Char[];
  clear: boolean;
  /** TIME で言われた待ち時間 (ms)。言われなければ null */
  wait: number | null;
  drcs: Map<number, Drcs>;
}

/**
 * 字幕のストリーム 1 本ぶんのデコーダ。**状態を持つ** (書式・位置・色・外字は字幕文を跨いで続く) ので、
 * ストリームごとに 1 つ作って、届いた順に渡す。
 *
 * **読むのは 1 つの言語だけ** (`language`。1〜8)。言語ごとに書式も位置も別に続くので、2 つの言語を出し分けるなら
 * 言語ごとに 1 つ作って、同じコマを両方に渡す (denpa の `server/captions.ts` の `CaptionText`)
 */
export class B24CaptionDecoder {
  /** 字幕管理データに書いてある言語。まだ届いていなければ空 */
  languages: CaptionLanguage[] = [];
  private gx: Entry[] = [KANJI, ALNUM, HIRA, MACRO];
  private gl = 0;
  private gr = 2;
  private readonly drcsMaps: Map<number, Drcs>[] = Array.from(
    { length: 16 },
    () => new Map(),
  );
  private prevGroup = -1;

  private swf = 7;
  private planeWidth = 960;
  private planeHeight = 540;
  private areaWidth = 960;
  private areaHeight = 540;
  private areaX = 0;
  private areaY = 0;
  private posInited = false;
  private posX = 0;
  private posY = 0;
  private charWidth = 36;
  private charHeight = 36;
  private hSpacing = 4;
  private vSpacing = 24;
  private hScale = 1;
  private vScale = 1;
  private underline = false;
  private bold = false;
  private italic = false;
  private stroke: string | null = null;
  private box = 0;
  private flash = false;
  private palette = 0;
  private fg = clut(0, 7);
  private bg = clut(0, 8);

  private caption: Caption = {
    chars: [],
    clear: false,
    wait: null,
    drcs: new Map(),
  };

  /** @param language 読む言語 (1〜8。データグループの番号) */
  constructor(readonly language = 1) {
    this.resetState();
  }

  /**
   * 字幕の PES の中身を 1 つ渡す。
   *
   * @returns 出す 1 枚。出すものが無ければ (字幕管理データ・送り直し・待ちだけの字幕文) null
   */
  decode(data: Uint8Array): CaptionPage | null {
    const begin = groupAt(data);
    if (begin < 0 || begin + 5 > data.length) return null;
    const groupId = data[begin]! >> 2;
    const size = u16(data, begin + 3);
    if (size === 0 || begin + 5 + size > data.length) return null;
    const body = data.subarray(begin + 5, begin + 5 + size);

    this.caption = { chars: [], clear: false, wait: null, drcs: new Map() };
    const id = groupId & 0x0f;
    const group = groupId >> 4;
    if (id === 0) {
      // 字幕管理データ。**同じ群は送り直し** (ARIB TR-B14 4.2.4)
      if (group === this.prevGroup) return null;
      this.prevGroup = group;
      this.management(body);
    } else {
      // 選んだ言語の字幕文だけ
      if (id !== this.language) return null;
      this.statement(body);
    }
    return toPage(this.caption, [this.planeWidth, this.planeHeight]);
  }

  private resetGraphicSets(): void {
    this.gx = [KANJI, ALNUM, HIRA, MACRO];
    this.gl = 0;
    this.gr = 2;
  }

  /** 書式 (SWF) に合わせた面と字の大きさ。Profile A の表 */
  private resetWritingFormat(): void {
    const [w, h, hs, vs] =
      this.swf === 5
        ? [1920, 1080, 4, 24]
        : this.swf === 8
          ? [960, 540, 12, 24]
          : this.swf === 9
            ? [720, 480, 4, 16]
            : this.swf === 10
              ? [720, 480, 8, 24]
              : [960, 540, 4, 24];
    this.planeWidth = this.areaWidth = w;
    this.planeHeight = this.areaHeight = h;
    this.charWidth = 36;
    this.charHeight = 36;
    this.hSpacing = hs;
    this.vSpacing = vs;
  }

  private resetState(): void {
    this.resetGraphicSets();
    this.resetWritingFormat();
    this.areaX = 0;
    this.areaY = 0;
    this.posInited = false;
    this.posX = 0;
    this.posY = 0;
    this.hScale = 1;
    this.vScale = 1;
    this.underline = false;
    this.bold = false;
    this.italic = false;
    this.stroke = null;
    this.box = 0;
    this.flash = false;
    this.palette = 0;
    this.fg = clut(0, 7);
    this.bg = clut(0, 8);
  }

  private management(data: Uint8Array): void {
    if (data.length < 10) return;
    let at = 1;
    if (data[0]! >> 6 === 0b10) at += 5; // OTM
    const languages = data[at++]!;
    if (languages === 0 || languages > 8) return;
    const found: CaptionLanguage[] = [];
    for (let i = 0; i < languages; i++) {
      if (at + 5 > data.length) return;
      const tag = data[at]! >> 5;
      const dmf = data[at]! & 0x0f;
      at += 1;
      // DC (表示モード) が 1 バイト挟まる
      if (dmf === 0b1100 || dmf === 0b1101 || dmf === 0b1110) at += 1;
      if (at + 4 > data.length) return;
      const code = ascii(data, at, 3);
      at += 3; // ISO 639
      const format = data[at]! >> 4;
      at += 1;
      found.push(captionLanguage(tag + 1, /^[a-z]{3}$/.test(code) ? code : ""));
      // 書式は選んだ言語のものを使う
      if (tag === this.language - 1) {
        this.swf = format - 1;
        this.resetGraphicSets();
        this.resetWritingFormat();
      }
    }
    this.languages = found;
    if (at + 3 > data.length) return;
    const length = u24(data, at);
    at += 3;
    if (length > 0 && at + length <= data.length)
      this.dataUnits(data.subarray(at, at + length));
  }

  private statement(data: Uint8Array): void {
    if (data.length < 4) return;
    let at = 1;
    const tmd = data[0]! >> 6;
    if (tmd === 0b01 || tmd === 0b10) at += 5; // STM
    if (at + 4 > data.length) return;
    const length = u24(data, at);
    at += 3;
    if (length > 0 && at + length <= data.length)
      this.dataUnits(data.subarray(at, at + length));
  }

  private dataUnits(data: Uint8Array): void {
    let at = 0;
    while (at + 5 <= data.length) {
      if (data[at] !== 0x1f) return;
      const parameter = data[at + 1]!;
      const size = u24(data, at + 2);
      if (size === 0 || at + 5 + size > data.length) return;
      const unit = data.subarray(at + 5, at + 5 + size);
      if (parameter === 0x20) this.body(unit);
      else if (parameter === 0x30) this.defineDrcs(unit, 1);
      else if (parameter === 0x31) this.defineDrcs(unit, 2);
      at += 5 + size;
    }
  }

  /** 本文。**読めないところで止める** (そこまでの字は出す。libaribcaption と同じ) */
  private body(data: Uint8Array): void {
    let at = 0;
    while (at < data.length) {
      const byte = data[at]!;
      const used =
        byte <= 0x20
          ? this.c0(data, at)
          : byte < 0x7f
            ? this.graphic(data, at, this.gx[this.gl]!)
            : byte <= 0xa0
              ? this.c1(data, at)
              : byte < 0xff
                ? this.graphic(data, at, this.gx[this.gr]!)
                : 0;
      if (used <= 0) return;
      at += used;
    }
  }

  private defineDrcs(data: Uint8Array, byteCount: 1 | 2): void {
    if (data.length === 0) return;
    let at = 1;
    const codes = data[0]!;
    for (let i = 0; i < codes; i++) {
      if (at + 3 > data.length) return;
      const code = u16(data, at);
      const fonts = data[at + 2]!;
      at += 3;
      for (let j = 0; j < fonts; j++) {
        if (at + 4 > data.length) return;
        const mode = data[at]! & 0x0f;
        at += 1;
        if (mode === 0b0000 || mode === 0b0001) {
          const depth = data[at]! + 2;
          const width = data[at + 1]!;
          const height = data[at + 2]!;
          at += 3;
          let bits = 0;
          for (let n = depth - 1; n > 0; n >>= 1) bits++;
          const size = Math.ceil((width * height * bits) / 8);
          if (at + size > data.length) return;
          const pixels = data.slice(at, at + size);
          at += size;
          const md5 = createHash("md5").update(pixels).digest("hex");
          const drcs: Drcs = {
            width,
            height,
            depth,
            bits,
            pixels,
            replaced: drcsReplacement(width, height, depth, pixels, md5),
            md5,
          };
          if (byteCount === 1) {
            const set = drcsSet(((code & 0x0f00) >> 8) + 0x40);
            if (set !== undefined && typeof set.set === "object") {
              this.drcsMaps[set.set.drcs]!.set(code & 0x7f, drcs);
            }
          } else {
            // 引く側 (`body`) は 2 バイトとも下 7 ビットで組むので、入れる鍵もそろえる
            this.drcsMaps[0]!.set(code & 0x7f7f, drcs);
          }
        } else if (mode === 0b0010 || mode === 0b0011) {
          // 圧縮の形式 (2・3) は運用されない。読み方を持たず、どこまでが 1 字かも分からないので、そこから後ろは読まない (`bml/drcs.ts` と同じ)
          return;
        } else {
          // 幾何図形。読み飛ばす
          if (at + 4 > data.length) return;
          at += 4 + u16(data, at + 2);
        }
      }
    }
  }

  /** @returns 使ったバイト数。0 なら読めない */
  private c0(data: Uint8Array, at: number): number {
    const rest = data.length - at;
    switch (data[at]) {
      case 0x08: // APB
        this.moveRelative(-1, 0);
        return 1;
      case 0x09: // APF
        this.moveRelative(1, 0);
        return 1;
      case 0x0a: // APD
        this.moveRelative(0, 1);
        return 1;
      case 0x0b: // APU
        this.moveRelative(0, -1);
        return 1;
      case 0x0c: // CS
        this.resetState();
        this.caption.clear = true;
        return 1;
      case 0x0d: // APR
        this.newline();
        return 1;
      case 0x0e: // LS1
        this.gl = 1;
        return 1;
      case 0x0f: // LS0
        this.gl = 0;
        return 1;
      case 0x16: // PAPF
        if (rest < 2) return 0;
        this.moveRelative(data[at + 1]! & 0x3f, 0);
        return 2;
      case 0x19: // SS2
      case 0x1d: {
        // SS3
        if (rest < 2) return 0;
        const used = this.graphic(
          data,
          at + 1,
          this.gx[data[at] === 0x19 ? 2 : 3]!,
        );
        return used <= 0 ? 0 : 1 + used;
      }
      case 0x1b: {
        if (rest < 2) return 0;
        const used = this.escape(data, at + 1);
        return used < 0 ? 0 : 1 + used;
      }
      case 0x1c: // APS
        if (rest < 3) return 0;
        this.setAbsolute(data[at + 2]! & 0x3f, data[at + 1]! & 0x3f);
        return 3;
      case 0x20: // SP
        this.push(this.msz() ? 0x20 : 0x3000);
        this.moveRelative(1, 0);
        return 1;
      default:
        return 1;
    }
  }

  private escape(data: Uint8Array, at: number): number {
    const rest = data.length - at;
    const byte = data[at]!;
    switch (byte) {
      case 0x6e: // LS2
        this.gl = 2;
        return 1;
      case 0x6f: // LS3
        this.gl = 3;
        return 1;
      case 0x7e: // LS1R
        this.gr = 1;
        return 1;
      case 0x7d: // LS2R
        this.gr = 2;
        return 1;
      case 0x7c: // LS3R
        this.gr = 3;
        return 1;
    }
    if (byte === 0x24) {
      if (rest < 2) return -1;
      const next = data[at + 1]!;
      if (next >= 0x28 && next <= 0x2b) {
        if (rest < 3) return -1;
        if (data[at + 2] === 0x20) {
          if (rest < 4) return -1;
          const set = drcsSet(data[at + 3]!);
          if (set !== undefined) this.gx[next - 0x28] = set;
          return 4;
        }
        const set = G_SETS.get(data[at + 2]!);
        if (set !== undefined) this.gx[next - 0x28] = set;
        return 3;
      }
      const set = G_SETS.get(next);
      if (set !== undefined) this.gx[0] = set;
      return 2;
    }
    if (byte >= 0x28 && byte <= 0x2b) {
      if (rest < 2) return -1;
      if (data[at + 1] === 0x20) {
        if (rest < 3) return -1;
        const set = drcsSet(data[at + 2]!);
        if (set !== undefined) this.gx[byte - 0x28] = set;
        return 3;
      }
      const set = G_SETS.get(data[at + 1]!);
      if (set !== undefined) this.gx[byte - 0x28] = set;
      return 2;
    }
    // 知らない ESC は、ESC 1 バイトだけ読んだことにする (libaribcaption と同じ)
    return 0;
  }

  private c1(data: Uint8Array, at: number): number {
    const rest = data.length - at;
    const byte = data[at]!;
    if (byte >= 0x80 && byte <= 0x87) {
      // BKF〜WHF
      this.fg = clut(this.palette, byte - 0x80);
      return 1;
    }
    switch (byte) {
      case 0x90: {
        // COL
        if (rest < 2) return 0;
        const p = data[at + 1]!;
        if (p === 0x20) {
          if (rest < 3) return 0;
          this.palette = data[at + 2]! & 0x07;
          return 3;
        }
        if (p >= 0x48 && p <= 0x7f) {
          if ((p & 0xf0) === 0x40) this.fg = clut(this.palette, p & 0x0f);
          else if ((p & 0xf0) === 0x50) this.bg = clut(this.palette, p & 0x0f);
          return 2;
        }
        return 0;
      }
      case 0x93: // POL
      case 0x94: // WMM
        return 2;
      case 0x88: // SSZ
        this.hScale = 0.5;
        this.vScale = 0.5;
        return 1;
      case 0x89: // MSZ
        this.hScale = 0.5;
        this.vScale = 1;
        return 1;
      case 0x8a: // NSZ
        this.hScale = 1;
        this.vScale = 1;
        return 1;
      case 0x8b: // SZX
        if (rest < 2) return 0;
        if (data[at + 1] === 0x41) this.vScale = 2;
        else if (data[at + 1] === 0x44) this.hScale = 2;
        else if (data[at + 1] === 0x45) {
          this.hScale = 2;
          this.vScale = 2;
        }
        return 2;
      case 0x91: // FLC。0x40 正相・0x47 逆相で点滅、0x4F で止める
        if (rest < 2) return 0;
        this.flash = data[at + 1] === 0x40 || data[at + 1] === 0x47;
        return 2;
      case 0x92: // CDC
        if (rest < 2) return 0;
        if (data[at + 1] === 0x20) return rest < 3 ? 0 : 3;
        return 2;
      case 0x9d: // TIME
        if (rest < 3) return 0;
        if (data[at + 1] === 0x20) {
          this.caption.wait =
            (this.caption.wait ?? 0) + (data[at + 2]! & 0x3f) * 100;
          return 3;
        }
        return data[at + 1] === 0x28 ? 3 : 0;
      case 0x95: // MACRO (TR-B14 で使わない)
        return 0;
      case 0x98: // RPC (libaribcaption も繰り返さない)
        return rest < 2 ? 0 : 2;
      case 0x9a: // STL
        this.underline = true;
        return 1;
      case 0x99: // SPL
        this.underline = false;
        return 1;
      case 0x97: // HLC
        if (rest < 2) return 0;
        this.box = data[at + 1]! & 0x0f;
        return 2;
      case 0x9b: {
        const used = this.csi(data, at + 1);
        return used <= 0 ? 0 : 1 + used;
      }
      default:
        return 1;
    }
  }

  private csi(data: Uint8Array, at: number): number {
    const rest = data.length - at;
    let offset = 0;
    let p1 = 0;
    let p2 = 0;
    let count = 0;
    while (offset < rest) {
      const byte = data[at + offset]!;
      if (byte >= 0x30 && byte <= 0x39) {
        if (count <= 1) p2 = p2 * 10 + (byte & 0x0f);
      } else if (byte === 0x20) {
        if (count === 0) p1 = p2;
        count++;
        break;
      } else if (byte === 0x3b) {
        if (count === 0) {
          p1 = p2;
          p2 = 0;
        }
        count++;
      }
      offset++;
    }
    if (++offset >= rest) return 0;
    switch (data[at + offset]) {
      case 0x53: // SWF
        if (count === 1) this.swf = p1;
        this.resetWritingFormat();
        break;
      case 0x56: // SDF
        this.areaWidth = p1;
        this.areaHeight = p2;
        break;
      case 0x57: // SSM
        this.charWidth = p1;
        this.charHeight = p2;
        break;
      case 0x58: // SHS
        this.hSpacing = p1;
        break;
      case 0x59: // SVS
        this.vSpacing = p1;
        break;
      case 0x5f: // SDP
        this.areaX = p1;
        if (count >= 2) this.areaY = p2;
        if (!this.posInited) this.setAbsolute(0, 0);
        break;
      case 0x61: // ACPS
        this.posInited = true;
        this.posX = p1;
        this.posY = p2;
        break;
      case 0x63: // ORN
        if (p1 === 0) this.stroke = null;
        else if (p1 === 1 && count >= 2) {
          const palette = Math.floor(p2 / 100);
          const index = p2 % 100;
          if (palette >= 8 || index >= 16) return 0;
          this.stroke = clut(palette, index);
        }
        break;
      case 0x64: // MDF
        if (p1 === 0) {
          this.bold = false;
          this.italic = false;
        } else if (p1 === 1) this.bold = true;
        else if (p1 === 2) this.italic = true;
        else if (p1 === 3) {
          this.bold = true;
          this.italic = true;
        }
        break;
    }
    return offset + 1;
  }

  /** 中型 (MSZ) か。半角の字にするかの見分けに使う */
  private msz(): boolean {
    return this.hScale * 2 === this.vScale;
  }

  private graphic(data: Uint8Array, at: number, entry: Entry): number {
    const ch = data[at]! & 0x7f;
    if (ch < 0x21 || ch >= 0x7f) return 0;
    let ch2 = 0;
    if (entry.bytes === 2) {
      if (at + 1 >= data.length) return 0;
      ch2 = data[at + 1]! & 0x7f;
      if (ch2 < 0x21 || ch2 >= 0x7f) return 0;
    }
    const set = entry.set;
    const index = ch - 0x21;
    if (set === "hiragana" || set === "katakana") {
      let code = (set === "hiragana" ? T.hiragana : T.katakana)[index]!;
      if (ch >= 0x79 && this.msz()) code = T.kanaHalf[ch - 0x79]!;
      this.push(code);
      this.moveRelative(1, 0);
    } else if (set === "jisx0201") {
      this.push((this.msz() ? T.jisx0201Half : T.jisx0201)[index]!);
      this.moveRelative(1, 0);
    } else if (set === "kanji" || set === "plane1" || set === "additional") {
      const ku = ch - 0x21;
      const ten = ch2 - 0x21;
      let code: number;
      let joined: string | null = null;
      if (ku < 84) {
        const i = ku * 94 + ten;
        joined = sequences.get(i) ?? null;
        code = joined?.codePointAt(0) ?? kanji(i);
        if (this.msz()) {
          if (ku < 2) code = T.kanjiHalf[i]!;
          if (code === 0x3000 || (code >= 0xff01 && code <= 0xff5e))
            code = (code & 0xff) + 0x20;
        }
      } else if (set === "plane1") {
        code = T.plane1High[(ku - 84) * 94 + ten] ?? 0xfffd;
      } else {
        code = T.additional[(ku - 84) * 94 + ten] ?? 0xfffd;
      }
      this.push(code, null, joined);
      this.moveRelative(1, 0);
    } else if (set === "plane2") {
      this.push(T.plane2.get(ch - 0x21)?.[ch2 - 0x21] ?? 0xfffd);
      this.moveRelative(1, 0);
    } else if (set === "alnum") {
      this.push((this.msz() ? T.alnumHalf : T.alnumFull)[index]!);
      this.moveRelative(1, 0);
    } else if (set === "macro") {
      if (ch >= 0x60 && ch <= 0x6f) this.body(MACROS[ch & 0x0f]!);
    } else if (typeof set === "object") {
      const key = entry.bytes === 2 ? (ch << 8) | ch2 : ch;
      const drcs = this.drcsMaps[set.drcs]!.get(key);
      if (drcs === undefined) {
        // 定義されていない外字は、ゲタ (〓) で埋める
        this.push(0x3013);
      } else {
        const code = (set.drcs << 16) | key;
        this.caption.drcs.set(code, drcs);
        if (drcs.replaced !== null) this.push(drcs.replaced);
        else this.push(0x3013, code);
      }
      this.moveRelative(1, 0);
    }
    // モザイクは描かない (libaribcaption と同じ)
    return entry.bytes;
  }

  private push(
    code: number,
    drcs: number | null = null,
    joined: string | null = null,
  ): void {
    this.caption.chars.push({
      // 表で空いている点 (規格の空き・JIS X 0213 にも無い区点) もゲタで埋める
      code: code === 0xfffd ? 0x3013 : code,
      joined,
      drcs,
      x: this.posX,
      y: this.posY - this.sectionHeight(),
      charWidth: this.charWidth,
      charHeight: this.charHeight,
      hSpacing: this.hSpacing,
      vSpacing: this.vSpacing,
      hScale: this.hScale,
      vScale: this.vScale,
      fg: this.fg,
      bg: this.bg,
      stroke: this.stroke,
      underline: this.underline,
      bold: this.bold,
      italic: this.italic,
      box: this.box,
      flash: this.flash,
      ruby:
        (this.hScale === 0.5 && this.vScale === 0.5) ||
        (this.charWidth === 18 && this.charHeight === 18),
    });
  }

  private sectionWidth(): number {
    return section(this.charWidth, this.hSpacing, this.hScale);
  }

  private sectionHeight(): number {
    return section(this.charHeight, this.vSpacing, this.vScale);
  }

  private setAbsolute(x: number, y: number): void {
    this.posInited = true;
    this.posX = this.areaX + x * this.sectionWidth();
    this.posY = this.areaY + (y + 1) * this.sectionHeight();
  }

  private moveRelative(x: number, y: number): void {
    if (this.posX < 0 || this.posY < 0) this.setAbsolute(0, 0);
    this.posInited = true;
    while (x < 0) {
      this.posX -= this.sectionWidth();
      x++;
      if (this.posX < this.areaX) {
        this.posX = this.areaX + this.areaWidth - this.sectionWidth();
        y--;
      }
    }
    while (x > 0) {
      this.posX += this.sectionWidth();
      x--;
      if (this.posX >= this.areaX + this.areaWidth) {
        this.posX = this.areaX;
        y++;
      }
    }
    while (y < 0) {
      this.posY -= this.sectionHeight();
      y++;
      if (this.posY < this.areaY) this.posY = this.areaY + this.areaHeight;
    }
    while (y > 0) {
      this.posY += this.sectionHeight();
      y--;
      if (this.posY > this.areaY + this.areaHeight)
        this.posY = this.areaY + this.sectionHeight();
    }
  }

  private newline(): void {
    if (this.posX < 0 || this.posY < 0) this.setAbsolute(0, 0);
    this.posInited = true;
    this.posX = this.areaX;
    this.posY += this.sectionHeight();
  }
}

/**
 * デコードした 1 枚を、送る形式にする。**同じ見た目で続いている字を 1 つの並びに束ねる。**
 *
 * libaribcaption の描画側 (region_renderer) が字ごとに計算している置き場所を、ここで
 * 面の単位のまま済ませておく。区画は `floor((字の幅 + 字間) × 倍率)`、字の枠は区画の中で
 * 字間の半分だけ右下へずらしたところ。
 *
 * @returns 出すものが無い (待ちだけの字幕文) なら null。CS だけなら「消す」1 枚
 */
function toPage(caption: Caption, plane: [number, number]): CaptionPage | null {
  if (caption.chars.length === 0 && !caption.clear) return null;
  const runs: CaptionRun[] = [];
  const drcs: Record<string, CaptionDrcs> = {};
  let last: { run: CaptionRun; count: number; key: string } | null = null;
  for (const char of caption.chars) {
    const w = section(char.charWidth, char.hSpacing, char.hScale);
    const h = section(char.charHeight, char.vSpacing, char.vScale);
    const size = char.charHeight * char.vScale;
    const glyphWidth = char.charWidth * char.hScale;
    // 中型の半角の字は縮めない (もともと半分の幅。libaribcaption の DrawChar と同じ)
    const halfAsked = Math.abs(glyphWidth / size - 0.5) < 0.05;
    const scaleX = halfAsked && isHalfwidth(char.code) ? 1 : glyphWidth / size;
    const run: CaptionRun = {
      x: char.x,
      y: char.y,
      w,
      h,
      fx: (char.hSpacing * char.hScale) / 2,
      fy: (char.vSpacing * char.vScale) / 2,
      size,
      scaleX,
      text: char.joined ?? String.fromCodePoint(char.code),
      fg: char.fg,
      bg: char.bg,
    };
    if (char.joined !== null) run.joined = true;
    if (char.drcs !== null) {
      const key = String(char.drcs);
      run.drcs = key;
      const found = caption.drcs.get(char.drcs);
      if (found !== undefined && drcs[key] === undefined) {
        drcs[key] = sendable(found);
      }
    }
    if (char.stroke !== null) run.stroke = char.stroke;
    if (char.underline) run.underline = true;
    if (char.bold) run.bold = true;
    if (char.italic) run.italic = true;
    if (char.box !== 0) run.box = char.box;
    if (char.flash) run.flash = true;
    if (char.ruby) run.ruby = true;

    // 見た目が同じで、すぐ右に続いていれば束ねる。外字の画像と、2 つのコードポイントの字は 1 字ずつ
    const { x: _x, y: _y, text: _t, ...looks } = run;
    const key = JSON.stringify(looks);
    if (
      last !== null &&
      run.drcs === undefined &&
      run.joined === undefined &&
      last.key === key &&
      last.run.y === run.y &&
      last.run.x + last.count * last.run.w === run.x
    ) {
      last.run.text += run.text;
      last.count++;
      continue;
    }
    runs.push(run);
    last = { run, count: 1, key };
  }
  const page: CaptionPage = {
    v: CAPTION_TEXT_VERSION,
    plane,
    duration: caption.wait,
    runs,
  };
  if (Object.keys(drcs).length > 0) page.drcs = drcs;
  return page;
}

/**
 * 字幕の PES の中身で、データグループの先頭の位置。データ識別 (0x80 = 字幕) と私的ストリーム識別 (0xFF) が
 * 合わなければ -1
 */
function groupAt(data: Uint8Array): number {
  if (data.length < 3 || data[0] !== 0x80 || data[1] !== 0xff) return -1;
  return 3 + (data[2]! & 0x0f);
}

/** 字幕の PES の中身が字幕管理データか (データグループの番号が 0)。読めないものは false */
export function isManagement(data: Uint8Array): boolean {
  const begin = groupAt(data);
  return (
    begin >= 0 && begin < data.length && ((data[begin]! >> 2) & 0x0f) === 0
  );
}

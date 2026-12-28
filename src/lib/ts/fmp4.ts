/**
 * ffmpeg が出力する fMP4 を、MSE が受け取れる単位に割る。
 *
 * MSE は**最初に init セグメント (`ftyp` + `moov`) を渡さないと**、そのあとの
 * 中身を 1 バイトも受け取らない。ffmpeg は 1 本のストリームとして出してくるので、
 * こちらで切れ目を見つける。
 *
 *     ftyp moov | moof mdat | moof mdat | ...
 *     ~~~~~~~~~   ~~~~~~~~~
 *     init        メディアセグメント (0.05 秒ぶん。`server/live.ts` の `-frag_duration`)
 *
 * **途中から入ってきた人のために init は取っておく** ([stream.md](../../../docs/stream.md#websocket-プロトコル))。
 * ライブは誰がいつ繋いでくるか分からないので、最初の 1 回だけ流して終わりにはできない。
 *
 * MP4 のボックスは `[4バイト: 大きさ][4バイト: 種別][中身]` の繰り返し。
 * 大きさはボックスぜんぶ (ヘッダの 8 バイトを含む) を数えた値。
 */

import { ascii, concatBytes, joinBytes, u32 } from "@danything/arib/bytes";
import { ADTS_RATES } from "@danything/arib/pes";

import type { Fmp4Segment } from "../mp4/fmp4";

/** ボックスのヘッダ。大きさと種別で 8 バイト */
const HEADER = 8;

/**
 * バイト列を渡すと、組み上がったセグメントを返す。
 *
 * **足りないぶんは持ち越す。** ffmpeg の出力はパイプなので、ボックスの切れ目で
 * 届くとは限らない。半端なところで切って渡すと MSE がその場で例外を出す。
 */
export class Fmp4Splitter {
  private buffer = new Uint8Array(0);
  /** `moof` に入るまでが init。入ったら以降はメディアセグメント */
  private started = false;
  /** 組み立て中のメディアセグメント (moof から次の moof の手前まで) */
  private pending: Uint8Array[] = [];
  /** 読めないボックスが来た。以降は持ち越さずに捨てる (持ったままだと、届くたびに溜まり続ける) */
  private broken = false;

  feed(chunk: Uint8Array): Fmp4Segment[] {
    if (this.broken) return [];
    this.buffer = concatBytes([this.buffer, chunk]);
    const out: Fmp4Segment[] = [];
    let at = 0;
    while (this.buffer.length - at >= HEADER) {
      const size = u32(this.buffer, at);
      /*
       * 大きさ 0 は「ここから最後まで」、1 は「次の 8 バイトに本当の大きさ」。
       * ffmpeg の fMP4 では出てこないが、来たら読めないので打ち切る
       * (読めないまま詰めると、以降ずっとずれたまま流れ続ける)
       */
      if (size < HEADER) {
        this.broken = true;
        this.buffer = new Uint8Array(0);
        return out;
      }
      if (this.buffer.length - at < size) break;
      const type = ascii(this.buffer, at + 4, 4);
      const box = this.buffer.slice(at, at + size);
      at += size;

      if (type === "moof") {
        /*
         * **`moof` が来たら、それまでが init。** 先頭の `ftyp` `moov` を
         * 溜めておいて、ここで 1 つにして出す
         */
        if (!this.started && this.pending.length > 0) {
          out.push({ kind: "init", data: joinBytes(this.pending) });
          this.pending = [];
        }
        this.started = true;
      }
      this.pending.push(box);

      /*
       * **`mdat` で 1 つ。** `moof` の次に `mdat` が来たら、その組が
       * 1 フラグメント。次の `moof` を待って区切ると**必ず 1 つぶん遅れる**ので、
       * 細かく出させている (`-frag_duration`) 意味が無くなる。
       *
       * 数で区切らないのは、間に `sidx` などが挟まることがあるため。
       * 「2 つ溜まったら出す」にしていると `moof`+`sidx` を 1 枚として
       * 出してしまい、中身の無いものを MSE に渡すことになる
       */
      if (this.started && type === "mdat") {
        out.push({ kind: "media", data: joinBytes(this.pending) });
        this.pending = [];
      }
    }
    this.buffer = this.buffer.slice(at);
    return out;
  }
}

/*
 * ---------------------------------------------------------------------------
 * 中身を読む (画面の canvas で描く経路の `raw/fmp4.ts`、キーフレームを待つ `key-gate.ts`、
 * サーバが送り出した映像の長さを数える `server/pace.ts`)。
 *
 * MSE に渡すときは割るだけで済んだが、**自分でデコードするときやコマを数えるときは中身が要る。** moov から
 * 何の映像・音声か (avcC / hvcC / av1C / esds / dOps) を、moof から 1 コマずつの時刻と位置を
 * (tfdt / trun) 読む。読むのは denpa の ffmpeg が出す形式 (`server/live.ts` の
 * `+empty_moov+default_base_moof`) に要るものだけ。
 *
 * - 中身の位置は moof の先頭から数える (`default-base-is-moof`)。tfhd の
 *   `base-data-offset` (ストリームの先頭から数える) は、途中から繋いだ受け側には読めないので扱わない
 * - 1 コマの長さ・大きさ・印は trun → tfhd → trex (moov の mvex) の順に探す
 * ---------------------------------------------------------------------------
 */

/** moov から読んだ 1 本 */
export interface Fmp4Track {
  id: number;
  kind: "video" | "audio";
  /** 時刻の刻み (1 秒あたり) */
  timescale: number;
  /** WebCodecs の書き方の codec (`avc1.640029` / `hvc1.1.6.L93.B0` / `av01.0.08M.08` / `mp4a.40.2` / `opus`) */
  codec: string;
  /**
   * デコーダに渡すもの。映像は avcC / hvcC / av1C の中身 (VideoDecoder の `description`)、
   * AAC は AudioSpecificConfig、Opus は dOps の中身 (Matroska から組んだものは OpusHead。`ts/mkv-media.ts` の `asFmp4Track`)
   */
  config: Uint8Array<ArrayBuffer>;
  width: number;
  height: number;
  /**
   * 見せる幅 (画素の縦横比 `pasp` を掛けたもの。1440x1080 の SAR 4:3 なら 1920)。
   * pasp が無い・壊れているなら付けない (デコーダが出す大きさのまま描く)
   */
  displayWidth?: number;
  /** trex に書いてある既定 (trun・tfhd に無いとき) */
  defaults: { duration: number; size: number; flags: number };
}

/** moof から読んだ 1 コマ。時刻はそのトラックの刻み (`Fmp4Track.timescale`) */
export interface Fmp4Sample {
  track: number;
  /** デコードする時刻 */
  dts: number;
  /** 見せる時刻 (dts + 合成時刻のずれ) */
  pts: number;
  duration: number;
  /** 単独でデコードできるコマ (sync sample) か */
  key: boolean;
  data: Uint8Array;
}

interface Box {
  type: string;
  /** 中身 (ヘッダの 8 バイトを除く) */
  body: Uint8Array;
  /** 渡された範囲の先頭から見た、ボックスの先頭の位置 */
  start: number;
}

/** `data` に並んでいるボックスを読む。**壊れていたらそこで止める** (読めたぶんだけ返す) */
export function boxes(data: Uint8Array): Box[] {
  const out: Box[] = [];
  let at = 0;
  while (at + HEADER <= data.length) {
    const size = u32(data, at);
    if (size < HEADER || at + size > data.length) break;
    const body = data.subarray(at + HEADER, at + size);
    out.push({ type: ascii(data, at + 4, 4), body, start: at });
    at += size;
  }
  return out;
}

/**
 * 先頭に並んだボックスの中に `type` があるか (中までは読まない)。canvas に描く経路が、届いたものが init かを見分けるのに使う
 * (`raw/fmp4.ts`)。**ボックスが末尾で切れていても、ヘッダが読めれば数える**
 */
export function hasBox(data: Uint8Array, type: string): boolean {
  for (let at = 0; at + HEADER <= data.length;) {
    if (ascii(data, at + 4, 4) === type) return true;
    const size = u32(data, at);
    if (size < HEADER) return false;
    at += size;
  }
  return false;
}

function child(body: Uint8Array, type: string): Uint8Array | null {
  return boxes(body).find((b) => b.type === type)?.body ?? null;
}

/** ボックスを辿る (`mdia` → `minf` → ...)。**最初に見つかったもの** */
function path(body: Uint8Array, ...types: string[]): Uint8Array | null {
  let at: Uint8Array | null = body;
  for (const type of types) {
    if (at === null) return null;
    at = child(at, type);
  }
  return at;
}

function view(data: Uint8Array): DataView {
  return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

const hex = (value: number) => value.toString(16).padStart(2, "0");

/**
 * tkhd の track_ID と mdhd の timescale。どちらも、作った時刻・変えた時刻 (バージョン 1 は 8 バイトずつ) の次にある。
 * **ボックスが短くて読めなければ 0** (どちらも 0 は使わない値なので、そのトラックを飛ばす)
 */
function afterTimes(body: Uint8Array): number {
  const at = body[0] === 1 ? 20 : 12;
  return at + 4 > body.length ? 0 : view(body).getUint32(at);
}

/** trex に何も無いときの既定 */
const NO_DEFAULTS = { duration: 0, size: 0, flags: 0 };

/** init の映像のトラックの codec。init が無いか、映像が無ければ null */
export function videoCodecOf(init: Uint8Array | undefined): string | null {
  if (init === undefined) return null;
  return readInit(init).find((t) => t.kind === "video")?.codec ?? null;
}

/**
 * init (`ftyp` + `moov`) を読む。**分からないトラック (字幕など) は飛ばす。**
 * moov が無ければ空
 */
export function readInit(data: Uint8Array): Fmp4Track[] {
  const moov = boxes(data).find((b) => b.type === "moov")?.body;
  if (moov === undefined) return [];
  const defaults = new Map<number, Fmp4Track["defaults"]>();
  const mvex = child(moov, "mvex");
  for (const trex of mvex === null
    ? []
    : boxes(mvex).filter((b) => b.type === "trex")) {
    // version+flags(4) track_ID(4) default_sample_description_index(4) 長さ 大きさ 印
    if (trex.body.length < 24) continue;
    const v = view(trex.body);
    defaults.set(v.getUint32(4), {
      duration: v.getUint32(12),
      size: v.getUint32(16),
      flags: v.getUint32(20),
    });
  }
  const tracks: Fmp4Track[] = [];
  for (const trak of boxes(moov).filter((b) => b.type === "trak")) {
    const tkhd = child(trak.body, "tkhd");
    const mdhd = path(trak.body, "mdia", "mdhd");
    const stsd = path(trak.body, "mdia", "minf", "stbl", "stsd");
    if (tkhd === null || mdhd === null || stsd === null || stsd.length < 8)
      continue;
    const id = afterTimes(tkhd);
    const timescale = afterTimes(mdhd);
    // stsd: version+flags(4) entry_count(4) のあとに sample entry が並ぶ
    const entry = boxes(stsd.subarray(8))[0];
    if (entry === undefined || id === 0 || timescale === 0) continue;
    const track = readEntry(
      entry,
      id,
      timescale,
      defaults.get(id) ?? NO_DEFAULTS,
    );
    if (track !== null) tracks.push(track);
  }
  return tracks;
}

/**
 * pasp (`hSpacing` `vSpacing`。画素の横と縦の比) を幅に掛ける。
 *
 * 放送の 1440x1080 は ffmpeg が SAR 4:3 をそのまま写すので、出てくる fMP4 も pasp 4:3 を持つ。
 * **AV1 は映像の中に画素の縦横比を書く場所が無く**、この pasp しか手がかりが無い (H.264 は SPS の VUI にもある)。
 * 0 や、sample entry の幅と同じ 16 ビットに収まらない幅になるものは壊れているとみなす
 */
function paspWidth(pasp: Uint8Array | null, width: number): number | null {
  if (pasp === null || pasp.length < 8) return null;
  const horizontal = view(pasp).getUint32(0);
  const vertical = view(pasp).getUint32(4);
  if (horizontal === 0 || vertical === 0) return null;
  const displayWidth = Math.round((width * horizontal) / vertical);
  return displayWidth >= 1 && displayWidth <= 0xffff ? displayWidth : null;
}

/** sample entry から読む、映像・音声に共通のもの */
type EntryBase = Pick<Fmp4Track, "id" | "timescale" | "defaults">;

/** 映像の sample entry の種類ごとの、設定のボックス (`min` はそのボックスに要る長さ) と codec の起こし方 */
interface VideoEntry {
  box: string;
  min: number;
  codec: (type: string, config: Uint8Array) => string;
}

/**
 * 読む映像の sample entry。H.265 は段を下げた変換で GPU (hevc_rkmpp など) が出す。読めないと映像の長さが
 * 数えられず、サーバの速さ (`server/pace.ts`) が 0 のままになる (#2152)
 */
const VIDEO_ENTRIES = new Map<string, VideoEntry>([
  ["avc1", { box: "avcC", min: 4, codec: (_, config) => avcCodec(config) }],
  ["hvc1", { box: "hvcC", min: 13, codec: hevcCodec }],
  ["hev1", { box: "hvcC", min: 13, codec: hevcCodec }],
  ["av01", { box: "av1C", min: 4, codec: (_, config) => av1Codec(config) }],
]);

function readEntry(
  entry: Box,
  id: number,
  timescale: number,
  defaults: Fmp4Track["defaults"],
): Fmp4Track | null {
  const base = { id, timescale, defaults };
  const video = VIDEO_ENTRIES.get(entry.type);
  if (video !== undefined) return readVideoEntry(entry, video, base);
  if (entry.type === "mp4a" || entry.type === "Opus")
    return readAudioEntry(entry, base);
  return null;
}

function readVideoEntry(
  entry: Box,
  video: VideoEntry,
  base: EntryBase,
): Fmp4Track | null {
  const body = entry.body;
  // VisualSampleEntry: 中身の先頭から 78 バイトが決まった並び (幅は 24、高さは 26)
  if (body.length < 78) return null;
  const v = view(body);
  const inner = body.subarray(78);
  const config = child(inner, video.box);
  if (config === null || config.length < video.min) return null;
  const width = v.getUint16(24);
  const displayWidth = paspWidth(child(inner, "pasp"), width);
  return {
    ...base,
    kind: "video",
    codec: video.codec(entry.type, config),
    config: config.slice(),
    width,
    height: v.getUint16(26),
    ...(displayWidth === null ? {} : { displayWidth }),
  };
}

function readAudioEntry(entry: Box, base: EntryBase): Fmp4Track | null {
  const body = entry.body;
  // AudioSampleEntry: 中身のボックスは 28 から (チャンネル数と標本化周波数はデコーダが中身から読む)
  if (body.length < 28) return null;
  const inner = body.subarray(28);
  const config =
    entry.type === "Opus" ? child(inner, "dOps")?.slice() : aacConfig(inner);
  if (config === undefined) return null;
  return {
    ...base,
    kind: "audio",
    codec: entry.type === "Opus" ? "opus" : aacCodec(config),
    config,
    width: 0,
    height: 0,
  };
}

/** mp4a の中身のボックスから AudioSpecificConfig を読む。無い・短すぎるなら undefined */
function aacConfig(inner: Uint8Array): Uint8Array<ArrayBuffer> | undefined {
  const esds = child(inner, "esds");
  const asc = esds === null ? null : audioSpecificConfig(esds);
  return asc === null || asc.length < 2 ? undefined : asc;
}

/** avcC から `avc1.PPCCLL` を起こす。profile・互換の印・level (avcC の 1〜3 バイト目) */
export function avcCodec(avcC: Uint8Array): string {
  return `avc1.${hex(avcC[1]!)}${hex(avcC[2]!)}${hex(avcC[3]!)}`;
}

/**
 * hvcC から `hvc1.1.6.L93.B0` のような codec を起こす (ISO/IEC 14496-15 の付録 E)。
 * hvcC の 1 バイト目が profile_space (2 ビット)・tier (1 ビット)・profile_idc (5 ビット)、2〜5 バイト目が
 * 互換の印 (32 ビット。ビットを逆順にして 16 進で書く)、6〜11 バイト目が制約の印 (末尾の 0 は省く)、12 バイト目が level
 */
function hevcCodec(type: string, hvcC: Uint8Array): string {
  const space = ["", "A", "B", "C"][hvcC[1]! >> 6]!;
  const tier = (hvcC[1]! >> 5) & 1 ? "H" : "L";
  const profile = hvcC[1]! & 0x1f;
  let flags = 0;
  for (let i = 0; i < 4; i++) flags = (flags << 8) | hvcC[2 + i]!;
  let reversed = 0;
  for (let i = 0; i < 32; i++) reversed = (reversed << 1) | ((flags >>> i) & 1);
  const constraints = [...hvcC.subarray(6, 12)];
  while (constraints.length > 0 && constraints.at(-1) === 0) constraints.pop();
  const tail = constraints
    .map((b) => `.${b.toString(16).toUpperCase()}`)
    .join("");
  return `${type}.${space}${profile}.${(reversed >>> 0).toString(16).toUpperCase()}.${tier}${hvcC[12]!}${tail}`;
}

/** AudioSpecificConfig から `mp4a.40.N` を起こす (N は先頭の 5 ビットのオブジェクトの種類) */
export function aacCodec(asc: Uint8Array): string {
  return `mp4a.40.${asc[0]! >> 3}`;
}

/** av1C から `av01.P.LLT.DD` を起こす (AV1 の ISOBMFF の決まり) */
export function av1Codec(av1C: Uint8Array): string {
  const profile = av1C[1]! >> 5;
  const level = av1C[1]! & 0x1f;
  const tier = av1C[2]! >> 7 ? "H" : "M";
  const high = (av1C[2]! >> 6) & 1;
  const twelve = (av1C[2]! >> 5) & 1;
  const depth = high === 0 ? 8 : twelve === 1 ? 12 : 10;
  return `av01.${profile}.${String(level).padStart(2, "0")}${tier}.${String(depth).padStart(2, "0")}`;
}

/**
 * esds から AudioSpecificConfig を抜く。記述子は `[印 1][長さ 1〜4 (7ビットずつ)][中身]` の入れ子
 * (ES_Descriptor 0x03 → DecoderConfigDescriptor 0x04 → DecoderSpecificInfo 0x05)
 */
function audioSpecificConfig(esds: Uint8Array): Uint8Array<ArrayBuffer> | null {
  let at = 4; // version+flags
  const descriptor = (): { tag: number; start: number; end: number } | null => {
    if (at >= esds.length) return null;
    const tag = esds[at++]!;
    let length = 0;
    for (let i = 0; i < 4 && at < esds.length; i++) {
      const byte = esds[at++]!;
      length = (length << 7) | (byte & 0x7f);
      if ((byte & 0x80) === 0) break;
    }
    return { tag, start: at, end: Math.min(esds.length, at + length) };
  };
  const es = descriptor();
  if (es?.tag !== 0x03) return null;
  // ES_ID(2) 印(1)。印の上 3 ビットで、後ろに付くものが増える
  const flags = esds[at + 2] ?? 0;
  at += 3;
  if (flags & 0x80) at += 2;
  if (flags & 0x40) at += 1 + (esds[at] ?? 0);
  if (flags & 0x20) at += 2;
  const config = descriptor();
  if (config?.tag !== 0x04) return null;
  // objectTypeIndication(1) streamType(1) bufferSize(3) maxBitrate(4) avgBitrate(4)
  at = config.start + 13;
  while (at < config.end) {
    const info = descriptor();
    if (info === null) return null;
    if (info.tag === 0x05) return esds.slice(info.start, info.end);
    at = info.end;
  }
  return null;
}

/** sample_flags の `sample_is_non_sync_sample` (ISO/IEC 14496-12 §8.8.3.1) */
export const NON_SYNC = 0x10000;

/** tfhd の印 (§8.8.7.1) */
export const TFHD_BASE_OFFSET = 0x01;
export const TFHD_DESCRIPTION = 0x02;
export const TFHD_DURATION = 0x08;
export const TFHD_SIZE = 0x10;
const TFHD_SAMPLE_FLAGS = 0x20;
export const TFHD_BASE_IS_MOOF = 0x020000;
/** trun の印 (§8.8.8.1) */
export const TRUN_DATA_OFFSET = 0x01;
export const TRUN_FIRST_FLAGS = 0x04;
export const TRUN_DURATION = 0x100;
export const TRUN_SIZE = 0x200;
export const TRUN_FLAGS = 0x400;
export const TRUN_CTO = 0x800;

/**
 * メディアセグメント (`moof` + `mdat`。間に別のボックスが挟まってもよい) を読む。**知らないトラックのコマは捨てる。**
 * 壊れていたら、そこまでに読めたぶんを返す
 */
export function readFragment(
  data: Uint8Array,
  tracks: readonly Fmp4Track[],
): Fmp4Sample[] {
  const out: Fmp4Sample[] = [];
  for (const moof of boxes(data).filter((b) => b.type === "moof")) {
    for (const traf of boxes(moof.body).filter((b) => b.type === "traf")) {
      if (!readTraf(data, moof.start, traf.body, tracks, out)) return out;
    }
  }
  return out;
}

/** traf 1 つぶん。**壊れていたら false** (呼ぶ側は読むのをやめる) */
function readTraf(
  data: Uint8Array,
  origin: number,
  traf: Uint8Array,
  tracks: readonly Fmp4Track[],
  out: Fmp4Sample[],
): boolean {
  const tfhd = child(traf, "tfhd");
  if (tfhd === null || tfhd.length < 8) return true;
  const h = view(tfhd);
  const flags = h.getUint32(0) & 0xffffff;
  const track = tracks.find((t) => t.id === h.getUint32(4));
  if (track === undefined) return true;
  let at = 8;
  const field = (present: boolean, fallback: number): number => {
    if (!present || at + 4 > tfhd.length) return fallback;
    at += 4;
    return h.getUint32(at - 4);
  };
  if (flags & TFHD_BASE_OFFSET) at += 8; // base-data-offset (扱わない。上の説明)
  if (flags & TFHD_DESCRIPTION) at += 4; // sample-description-index
  const duration0 = field(
    (flags & TFHD_DURATION) !== 0,
    track.defaults.duration,
  );
  const size0 = field((flags & TFHD_SIZE) !== 0, track.defaults.size);
  const flags0 = field((flags & TFHD_SAMPLE_FLAGS) !== 0, track.defaults.flags);

  const tfdt = child(traf, "tfdt");
  let dts = 0;
  if (tfdt !== null) {
    const long = tfdt[0] === 1;
    if (tfdt.length < (long ? 12 : 8)) return false;
    const t = view(tfdt);
    dts = long ? Number(t.getBigUint64(4)) : t.getUint32(4);
    // 2^53 を超える時刻は 1 刻みまで数えられない (壊れている)
    if (!Number.isSafeInteger(dts)) return false;
  }
  for (const trun of boxes(traf).filter((b) => b.type === "trun")) {
    const body = trun.body;
    if (body.length < 8) return false;
    const r = view(body);
    const tflags = r.getUint32(0) & 0xffffff;
    const count = r.getUint32(4);
    // data_offset の無い trun (前の trun の続き) は、denpa の ffmpeg は出さない (いつも付ける) ので扱わない
    if ((tflags & TRUN_DATA_OFFSET) === 0) return false;
    let p = 8;
    if (body.length < p + (tflags & TRUN_FIRST_FLAGS ? 8 : 4)) return false;
    const offset = r.getInt32(p);
    p += 4;
    let first: number | null = null;
    if (tflags & TRUN_FIRST_FLAGS) {
      first = r.getUint32(p);
      p += 4;
    }
    // 1 コマぶんの並び (長さ・大きさ・印・合成時刻のずれのうち、書いてあるもの)
    const each =
      [TRUN_DURATION, TRUN_SIZE, TRUN_FLAGS, TRUN_CTO].filter(
        (bit) => tflags & bit,
      ).length * 4;
    if (p + each * count > body.length) return false;
    // 大きさも長さも既定値なら `each` は 0 で、上では数が正しいか分からない。中身のバイト数より多いコマは無い
    if (count > data.length) return false;
    /** 1 コマぶんの並びから次の 4 バイトを読む。バージョン 1 の合成時刻のずれは符号あり (B フレームで負になる) */
    const next = (signed = false): number => {
      const value = signed ? r.getInt32(p) : r.getUint32(p);
      p += 4;
      return value;
    };
    let position = origin + offset;
    for (let i = 0; i < count; i++) {
      const duration = tflags & TRUN_DURATION ? next() : duration0;
      const size = tflags & TRUN_SIZE ? next() : size0;
      const fallback = i === 0 && first !== null ? first : flags0;
      const sampleFlags = tflags & TRUN_FLAGS ? next() : fallback;
      const shift = tflags & TRUN_CTO ? next(body[0] !== 0) : 0;
      if (position < 0 || position + size > data.length) return false;
      out.push({
        track: track.id,
        dts,
        pts: dts + shift,
        duration,
        key: (sampleFlags & NON_SYNC) === 0,
        data: data.subarray(position, position + size),
      });
      position += size;
      dts += duration;
    }
  }
  return true;
}

/**
 * **MP4 の AAC の 1 コマに付ける ADTS のヘッダ。** デコーダ (`wasm/decoder.c` の `aac_open`) は
 * 放送の ADTS を受け取る作りなので、MP4 の 1 コマ (ヘッダ無し) はそのままでは渡せない。
 * ヘッダに書く種類 (LC なら 2)、標本化周波数の番号、チャンネル数は AudioSpecificConfig (esds) から起こす。
 *
 * ヘッダは 7 バイト (CRC 無し)。ADTS に書ける種類は 1〜4 (Main / LC / SSR / LTP) だけで、
 * それ以外 (HE-AAC など) と、標本化周波数を値で書いたもの (番号 15) は null
 *
 * @param payload 1 コマの大きさ (ヘッダを除く)
 */
export function adtsHeader(
  config: Uint8Array,
  payload: number,
): Uint8Array | null {
  if (config.length < 2) return null;
  const objectType = config[0]! >> 3;
  const rateIndex = ((config[0]! & 0x07) << 1) | (config[1]! >> 7);
  const channels = (config[1]! >> 3) & 0x0f;
  if (objectType < 1 || objectType > 4 || rateIndex >= ADTS_RATES.length)
    return null;
  const length = payload + 7;
  if (length > 0x1fff) return null;
  return Uint8Array.of(
    0xff,
    0xf1, // MPEG-4、層 0、CRC 無し
    ((objectType - 1) << 6) | (rateIndex << 2) | (channels >> 2),
    ((channels & 0x03) << 6) | (length >> 11),
    (length >> 3) & 0xff,
    ((length & 0x07) << 5) | 0x1f,
    0xfc, // バッファの具合は「可変」(0x7ff)、1 つの ADTS に 1 コマ
  );
}

/**
 * dOps (MP4 の Opus の設定) を、FFmpeg の Opus デコーダが受け取る OpusHead (Ogg の形式) に
 * 書き換える。並びは同じで、**数の並べ方だけが違う** (dOps は大きい桁が先、OpusHead は
 * 小さい桁が先)。先頭に `OpusHead`、バージョンは 1。並べ方が読めなければ null。
 * **もう OpusHead ならそのまま返す** (Matroska の CodecPrivate。`ts/mkv-media.ts` の `asFmp4Track`)
 */
export function opusHead(dOps: Uint8Array): Uint8Array | null {
  if (dOps.length >= 19 && isOpusHead(dOps)) return dOps;
  if (dOps.length < 11) return null;
  const v = view(dOps);
  const family = dOps[10]!;
  const table = family === 0 ? new Uint8Array(0) : dOps.subarray(11);
  const out = new Uint8Array(19 + table.length);
  const o = new DataView(out.buffer);
  out.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64]); // OpusHead
  out[8] = 1;
  out[9] = dOps[1]!; // 出すチャンネル数
  o.setUint16(10, v.getUint16(2), true); // 先頭で捨てる標本数
  o.setUint32(12, v.getUint32(4), true); // 元の標本化周波数
  o.setInt16(16, v.getInt16(8), true); // 音量の補正
  out[18] = family;
  out.set(table, 19);
  return out;
}

/** 先頭が `OpusHead` か */
function isOpusHead(bytes: Uint8Array): boolean {
  return ascii(bytes, 0, 8) === "OpusHead";
}

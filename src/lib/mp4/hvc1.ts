/**
 * **ffmpeg が `hev1` で書いた H.265 の fMP4 を `hvc1` にする** (ライブの `Session.drain`、録画の変換の `playback.spawnAttempt`)。
 *
 * Safari の MSE は `hev1` を受け取らないので、配るのは `hvc1`。ffmpeg の mp4 の muxer は `hvc1` のとき、サンプルから VPS・SPS・PPS を外し、
 * `hvcC` をエンコーダの extradata だけから作る (libavformat/movenc.c の `filter_ps`)。Radeon 610M (Mesa 25.3.6 の radeonsi) の
 * hevc_vaapi は extradata とストリームの中のパラメータセットが食い違い、`hvc1` で出させると映像が崩れた (#3377)。
 * そこで ffmpeg には `hev1` で書かせ (サンプルにパラメータセットが残る)、`hvcC` はストリームの中のものから作り直す。
 *
 * - init は、映像の最初のサンプルが届くまで出さない。そのサンプルの VPS・SPS・PPS で `hvcC` を作り、sample entry を `hvc1` にして出す。
 *   最初のサンプルにそろっていなければ、元の `hvcC` のまま名前だけ `hvc1` にし、メディアセグメントは変えない
 * - `hvcC` に入れたパラメータセットはサンプルから外す (array_completeness は 1。`hevc.hvcC`)。違うものが来たらサンプルに残し、
 *   デコーダはそれで切り替える (`mmt.ts` と同じ)。NAL の長さは 4 バイトで書き直す (`hvcC` の lengthSizeMinusOne)
 * - 映像が `hev1` でない init (H.264・AV1・写した H.265) のあとは何も変えない
 * - 読めないメディアセグメント (データの位置が moof から数えたものでない、など) はそのまま出す
 */

import { concatBytes, u32 } from "@danything/arib/bytes";

import { boxes, Fmp4Splitter, type Fmp4Track, readInit } from "../ts/fmp4";
import { be32, box, type Fmp4Segment, fullBox } from "./fmp4";
import {
  hvcC,
  isParameterSet,
  NAL_PPS,
  NAL_SPS,
  NAL_VPS,
  nalType,
  parseSps,
  sameBytes,
  sampleData,
  sampleNals,
} from "./hevc";

/** tfhd の印 */
const TFHD_BASE_OFFSET = 0x01;
const TFHD_DESCRIPTION = 0x02;
const TFHD_DURATION = 0x08;
const TFHD_SIZE = 0x10;
const TFHD_BASE_IS_MOOF = 0x020000;
/** trun の印 */
const TRUN_DATA_OFFSET = 0x01;
const TRUN_FIRST_FLAGS = 0x04;
const TRUN_DURATION = 0x100;
const TRUN_SIZE = 0x200;
const TRUN_FLAGS = 0x400;
const TRUN_CTO = 0x800;

/** `data` に並ぶボックスのうち `path` を辿った先の中身を `edit` で置き換え、包むボックスの大きさを書き直す */
function editPath(
  data: Uint8Array,
  path: readonly string[],
  edit: (body: Uint8Array) => Uint8Array,
): Uint8Array {
  return concatBytes(
    boxes(data).map((b) => {
      if (b.type !== path[0])
        return data.subarray(b.start, b.start + 8 + b.body.length);
      return box(
        b.type,
        path.length === 1
          ? edit(b.body)
          : editPath(b.body, path.slice(1), edit),
      );
    }),
  );
}

/** init の `hev1` を `hvc1` にする。`config` があれば `hvcC` もそれに替える */
function hvc1Init(init: Uint8Array, config: Uint8Array | null): Uint8Array {
  const stsd = ["moov", "trak", "mdia", "minf", "stbl", "stsd"];
  return editPath(init, stsd, (body) =>
    // stsd: version+flags(4) entry_count(4) のあとに sample entry が並ぶ。VisualSampleEntry は先頭 78 バイトが決まった並び
    concatBytes([
      body.subarray(0, 8),
      ...boxes(body.subarray(8)).map((entry) => {
        if (entry.type !== "hev1")
          return body.subarray(
            8 + entry.start,
            16 + entry.start + entry.body.length,
          );
        const inner = entry.body.subarray(78);
        return box(
          "hvc1",
          entry.body.subarray(0, 78),
          config === null ? inner : editPath(inner, ["hvcC"], () => config),
        );
      }),
    ]),
  );
}

/** trun の 1 サンプル。書いていない欄は null */
interface RunSample {
  duration: number | null;
  flags: number | null;
  cto: number | null;
  data: Uint8Array;
}

/** moof の中身を読んだもの。trun は読んだもの、ほかのボックスはそのままのバイト列 */
type MoofPart = Uint8Array | { traf: (Uint8Array | Run)[] };
interface Run {
  version: number;
  flags: number;
  first: number | null;
  samples: RunSample[];
}

/** メディアセグメントを読んだもの。`head` は moof より前のボックス (moof・mdat を除く) のバイト列 */
interface Media {
  head: Uint8Array[];
  parts: MoofPart[];
}

/**
 * メディアセグメント (`moof` + `mdat`) を読み、`edit` で映像のサンプルを書き換えて組み直す。読めなければ null。
 * サンプルの大きさとデータの位置は trun に書き直す (データは trun の順に mdat に並べる)
 */
function editMedia(
  data: Uint8Array,
  tracks: readonly Fmp4Track[],
  video: number,
  edit: (sample: Uint8Array) => Uint8Array,
): Uint8Array | null {
  const media = readMedia(data, tracks, video, edit);
  if (media === null) return null;
  const { head, parts } = media;
  // moof の大きさはデータの位置に依らないので、仮に組んで測る (`fmp4.mediaSegment` と同じ)
  const size = buildMoof(parts, 0).length;
  const payload = concatBytes(
    parts.flatMap((p) =>
      p instanceof Uint8Array
        ? []
        : p.traf.flatMap((r) =>
            r instanceof Uint8Array ? [] : r.samples.map((s) => s.data),
          ),
    ),
  );
  return concatBytes([
    ...head,
    buildMoof(parts, size + 8),
    box("mdat", payload),
  ]);
}

/** メディアセグメントを読み、映像のサンプルを `edit` に通す (組み直さない)。読めなければ null */
function readMedia(
  data: Uint8Array,
  tracks: readonly Fmp4Track[],
  video: number,
  edit: (sample: Uint8Array) => Uint8Array,
): Media | null {
  const top = boxes(data);
  const moof = top.find((b) => b.type === "moof");
  if (moof === undefined || !top.some((b) => b.type === "mdat")) return null;
  const parts: MoofPart[] = [];
  for (const child of boxes(moof.body)) {
    const whole = moof.body.subarray(
      child.start,
      child.start + 8 + child.body.length,
    );
    if (child.type !== "traf") {
      parts.push(whole);
      continue;
    }
    const traf = boxes(child.body);
    const tfhd = traf.find((b) => b.type === "tfhd")?.body;
    if (tfhd === undefined || tfhd.length < 8) return null;
    const tflags = u32(tfhd, 0) & 0xffffff;
    if (tflags & TFHD_BASE_OFFSET || !(tflags & TFHD_BASE_IS_MOOF)) return null;
    const id = u32(tfhd, 4);
    let at = 8;
    if (tflags & TFHD_DESCRIPTION) at += 4;
    if (tflags & TFHD_DURATION) at += 4;
    const size0 =
      tflags & TFHD_SIZE
        ? u32(tfhd, at)
        : (tracks.find((t) => t.id === id)?.defaults.size ?? 0);
    const items: (Uint8Array | Run)[] = [];
    for (const b of traf) {
      const bytes = child.body.subarray(b.start, b.start + 8 + b.body.length);
      if (b.type !== "trun") {
        items.push(bytes);
        continue;
      }
      const run = readRun(b.body, data, moof.start, size0);
      if (run === null) return null;
      if (id === video)
        for (const sample of run.samples) sample.data = edit(sample.data);
      items.push(run);
    }
    parts.push({ traf: items });
  }
  const head = top
    .filter(
      (b) => b.type !== "moof" && b.type !== "mdat" && b.start < moof.start,
    )
    .map((b) => data.subarray(b.start, b.start + 8 + b.body.length));
  return { head, parts };
}

/** trun を読む。データの位置が無い・範囲の外なら null */
function readRun(
  body: Uint8Array,
  data: Uint8Array,
  moof: number,
  size0: number,
): Run | null {
  if (body.length < 8) return null;
  const flags = u32(body, 0) & 0xffffff;
  if (!(flags & TRUN_DATA_OFFSET)) return null;
  const count = u32(body, 4);
  let at = 8;
  const next = () => {
    at += 4;
    return u32(body, at - 4);
  };
  if (body.length < 12 + (flags & TRUN_FIRST_FLAGS ? 4 : 0)) return null;
  let position = moof + (next() | 0);
  const first = flags & TRUN_FIRST_FLAGS ? next() : null;
  const each = [TRUN_DURATION, TRUN_SIZE, TRUN_FLAGS, TRUN_CTO].filter(
    (bit) => flags & bit,
  ).length;
  if (at + each * 4 * count > body.length) return null;
  const samples: RunSample[] = [];
  for (let i = 0; i < count; i++) {
    const duration = flags & TRUN_DURATION ? next() : null;
    const size = flags & TRUN_SIZE ? next() : size0;
    const sampleFlags = flags & TRUN_FLAGS ? next() : null;
    const cto = flags & TRUN_CTO ? next() : null;
    if (position < 0 || position + size > data.length) return null;
    samples.push({
      duration,
      flags: sampleFlags,
      cto,
      data: data.subarray(position, position + size),
    });
    position += size;
  }
  return { version: body[0]!, flags, first, samples };
}

/** moof を組む。データは `offset` (moof の先頭から) から trun の順に並ぶ */
function buildMoof(parts: readonly MoofPart[], offset: number): Uint8Array {
  let at = offset;
  return box(
    "moof",
    ...parts.map((p) =>
      p instanceof Uint8Array
        ? p
        : box(
            "traf",
            ...p.traf.map((r) => {
              if (r instanceof Uint8Array) return r;
              const start = at;
              at += r.samples.reduce((n, s) => n + s.data.length, 0);
              return fullBox(
                "trun",
                r.version,
                r.flags | TRUN_SIZE,
                be32(r.samples.length),
                be32(start),
                r.first === null ? [] : be32(r.first),
                r.samples.flatMap((s) => [
                  ...(s.duration === null ? [] : be32(s.duration)),
                  ...be32(s.data.length),
                  ...(s.flags === null ? [] : be32(s.flags)),
                  ...(s.cto === null ? [] : be32(s.cto)),
                ]),
              );
            }),
          ),
    ),
  );
}

/**
 * init を出さずに溜めるメディアセグメントの上限。ライブ (0.05 秒ずつ) で 1 秒、録画の変換 (1 秒ずつ) で 20 秒ぶん。
 * 超えたら `hvcC` を作り直さず、名前だけ替えて出す
 */
const HELD_LIMIT = 20;

/**
 * fMP4 のセグメント (`ts/fmp4.ts` の `Fmp4Splitter` が割ったもの) を受けて、`hvc1` にしたものを返す (冒頭の説明)。ffmpeg ごとに作る
 */
export class Hvc1Fmp4 {
  private tracks: Fmp4Track[] = [];
  /** 書き換える映像のトラック。null なら何も変えない */
  private video: { id: number; lengthSize: number } | null = null;
  /** まだ出していない `hev1` の init */
  private init: Uint8Array | null = null;
  /** init を出す前に届いたメディアセグメント */
  private held: Uint8Array[] = [];
  /** `hvcC` に入れたパラメータセット */
  private known: Uint8Array[] = [];

  push(segment: Fmp4Segment): Fmp4Segment[] {
    if (segment.kind === "init") {
      this.tracks = readInit(segment.data);
      const hev1 = this.tracks.find(
        (t) => t.kind === "video" && t.codec.startsWith("hev1."),
      );
      this.held = [];
      this.known = [];
      this.init = hev1 === undefined ? null : segment.data;
      this.video =
        hev1 === undefined
          ? null
          : { id: hev1.id, lengthSize: (hev1.config[21]! & 3) + 1 };
      return this.init === null ? [segment] : [];
    }
    if (this.video === null) return [segment];
    if (this.init !== null) {
      this.held.push(segment.data);
      const first = this.firstSample();
      // 映像のサンプルが読めないまま溜まり続けないよう、HELD_LIMIT を超えたら名前だけ替えて出す
      if (first === undefined && this.held.length < HELD_LIMIT) return [];
      const init =
        first === undefined
          ? this.giveUp(this.init)
          : this.start(this.init, first);
      this.init = null;
      const held = this.held;
      this.held = [];
      return [
        { kind: "init", data: init },
        ...held.map((data) => ({
          kind: "media" as const,
          data: this.media(data),
        })),
      ];
    }
    return [{ kind: "media", data: this.media(segment.data) }];
  }

  /** `hvcC` を作り直せないとき (映像のサンプルが読めない、パラメータセットがそろっていない)。元の `hvcC` のまま名前だけ `hvc1` にし、以降は何も変えない */
  private giveUp(init: Uint8Array): Uint8Array {
    this.video = null;
    return hvc1Init(init, null);
  }

  /** 溜めているセグメントの中で、映像の最初のサンプル */
  private firstSample(): Uint8Array | undefined {
    let found: Uint8Array | undefined;
    for (const data of this.held) {
      readMedia(data, this.tracks, this.video!.id, (sample) => {
        found ??= sample;
        return sample;
      });
      if (found !== undefined) return found;
    }
    return undefined;
  }

  /** 最初のサンプルのパラメータセットで `hvcC` を作り、`hvc1` の init を返す。そろっていなければ名前だけ替え、以降は何も変えない */
  private start(init: Uint8Array, sample: Uint8Array): Uint8Array {
    const nals = sampleNals(sample, this.video!.lengthSize) ?? [];
    const all = (type: number) => nals.filter((nal) => nalType(nal) === type);
    const vps = all(NAL_VPS);
    const sps = all(NAL_SPS);
    const pps = all(NAL_PPS);
    const info = sps[0] === undefined ? null : parseSps(sps[0]);
    if (info === null || vps.length === 0 || pps.length === 0)
      return this.giveUp(init);
    this.known = [...vps, ...sps, ...pps];
    return hvc1Init(init, hvcC(info, { vps, sps, pps }));
  }

  /** メディアセグメントの映像のサンプルから、`hvcC` に入れたパラメータセットを外す */
  private media(data: Uint8Array): Uint8Array {
    if (this.video === null) return data;
    const { id, lengthSize } = this.video;
    return (
      editMedia(data, this.tracks, id, (sample) => {
        const nals = sampleNals(sample, lengthSize);
        if (nals === null) return sample;
        return sampleData(
          nals.filter(
            (nal) =>
              !isParameterSet(nal) ||
              !this.known.some((k) => sameBytes(k, nal)),
          ),
        );
      }) ?? data
    );
  }
}

/** ffmpeg の出力のバイト列を `Hvc1Fmp4` に通す。途中で切れたボックスは終わりに捨てる */
export function hvc1Stream(): TransformStream<Uint8Array, Uint8Array> {
  const splitter = new Fmp4Splitter();
  const hvc1 = new Hvc1Fmp4();
  return new TransformStream({
    transform(chunk, controller) {
      for (const segment of splitter.feed(chunk))
        for (const out of hvc1.push(segment)) controller.enqueue(out.data);
    },
  });
}

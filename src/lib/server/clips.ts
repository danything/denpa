import {
  existsSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { error } from "@sveltejs/kit";
import {
  and,
  desc,
  eq,
  getTableColumns,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  type SQL,
  sql,
} from "drizzle-orm";

import {
  type Clip,
  CLIP_BYTES_MOST,
  CLIP_LAYERS,
  CLIP_PAGE,
  type ClipLayer,
  type ClipLayers,
  type ClipPlace,
  type ClipQuery,
  clipVersion,
} from "../clips";
import { pad } from "../format";
import { parseId } from "../id";
import type { FileSource } from "../source";
import { fromTsTime, toTsTime } from "../ts/watch";
import type { Recording } from "../types";
import { config } from "./config";
import { now, orm } from "./db";
import { emit } from "./events";
import { pruneEmptyDirs, removeIfExists } from "./fsx";
import { rulerOf } from "./playback";
import { tsHeadOf } from "./recording";
import { clips, programs, recordings, services } from "./schema";
import { searchQuery, searchWords } from "./search";
import {
  ensureDir,
  reachable,
  StorageUnreachable,
  unreachableReason,
} from "./storage";
import { run } from "./stream";
import { searchable } from "./title";

/**
 * **切り抜き** (観ている 1 コマを、出していた字幕・実況のコメントごと写した静止画) を受けて置く。
 *
 * 画面は撮った 1 コマを WebP か JPEG で、出していた字幕とコメントはそれぞれ透明な PNG (映像と同じ縦横) で、
 * 分けて送ってくる (`components/player/snapshot.ts`)。ここで ffmpeg に通して重ね、**AVIF** (SVT-AV1 の静止画) にし、
 * 一覧用の小さいもの (幅 480) と一緒に置き場 (`clipsDir()`) に置く。受けたときは ffmpeg で**画像として読めるかだけ**を確かめて
 * (読めなければ断る) 返し、AVIF は返したあとに作る (`build`。1080 で 1 秒ほどかかり、押してから保存できたと出るまでを延ばさないため)。
 *
 * **字幕とコメントはあとから出し入れできる** (`setClipLayers`)。受けた元の画像を残しておき、出し入れのたびに
 * 元から重ね直す (AVIF を重ねて作り直すと、そのたびに崩れていくので)。重ねを送らないもの (1 枚だけの画像) は、AVIF を作り終えたら元を消す。
 *
 * 番組の情報はサーバが引く。画面が送るのは「どの録画のどこか」か「どの局のいつか」だけで、
 * 番組名・局名・番組の始めからの位置はここで決めて写しておく (番組表は流れ、録画は消える)。
 *
 * - 置き場は `<年月>/<ID>.avif` と `<年月>/<ID>-small.avif`、元の画像は `<年月>/<ID>.src/` (`frame.webp` などと
 *   `captions.png`・`comments.png`)。**自動では消さない**。録画を消しても残す
 * - EXIF などは書かない (`-map_metadata -1`)。ログに番組名を出さない
 */

/** 一覧用の幅 (px)。グリッドの 1 枚は広い画面でも 240 px ほどなので、2 倍の密度まで */
const SMALL_WIDTH = 480;
/**
 * AVIF の画質 (SVT-AV1 の CRF。小さいほどきれいで大きい)。1080 の 1 コマで数百 KB に収まり、
 * 字幕の縁が崩れない所。一覧用は縮めて見るだけなので粗くてよい
 */
const FULL_CRF = 28;
const SMALL_CRF = 36;
/** SVT-AV1 の速さ。1080 の 1 枚が 1 秒ほどで済む所 */
const PRESET = 6;
/** 受ける縦横の範囲 (px)。SVT-AV1 は小さすぎる画像をエンコードできない。上は 8K まで */
const SIDE_LEAST = 64;
const SIDE_MOST = 8192;
/** ffmpeg 1 回の上限 (ms)。固まった ffmpeg を待ち続けない */
const CONVERT_TIMEOUT = 60_000;
/** 字幕の文字の上限 (字)。字幕 1 枚に収まる量より十分多く */
const CAPTIONS_MOST = 500;
/** まとめて消す数の上限 */
export const DELETE_MOST = 500;

/** 断る理由と HTTP のステータス */
export class ClipError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type ImageType = "png" | "jpeg" | "webp";

/**
 * 送られてきた画像の形式と縦横を先頭から読む。**中身で見る** (`Content-Type` は信じない)。
 * PNG・JPEG・WebP のどれでもなければ null
 */
export function imageInfo(
  bytes: Uint8Array,
): { type: ImageType; width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const has = (offset: number, text: string): boolean =>
    bytes.length >= offset + text.length &&
    [...text].every((c, i) => bytes[offset + i] === c.charCodeAt(0));

  if (bytes.length >= 24 && has(0, "\x89PNG\r\n\x1a\n") && has(12, "IHDR"))
    return {
      type: "png",
      width: view.getUint32(16),
      height: view.getUint32(20),
    };

  if (bytes.length >= 30 && has(0, "RIFF") && has(8, "WEBP")) {
    if (has(12, "VP8 "))
      return {
        type: "webp",
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff,
      };
    if (has(12, "VP8L") && bytes[20] === 0x2f) {
      const b = (i: number) => bytes[21 + i]!;
      return {
        type: "webp",
        width: 1 + (((b(1) & 0x3f) << 8) | b(0)),
        height: 1 + (((b(3) & 0x0f) << 10) | (b(2) << 2) | (b(1) >> 6)),
      };
    }
    if (has(12, "VP8X")) {
      const u24 = (i: number) =>
        bytes[i]! | (bytes[i + 1]! << 8) | (bytes[i + 2]! << 16);
      return { type: "webp", width: 1 + u24(24), height: 1 + u24(27) };
    }
    return null;
  }

  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    // 区切り (FF xx) を辿って、縦横を持つ SOF を探す
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) return null;
      const marker = bytes[i + 1]!;
      if (marker === 0xff) {
        i++;
        continue;
      }
      const sof =
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc;
      if (sof)
        return {
          type: "jpeg",
          width: view.getUint16(i + 7),
          height: view.getUint16(i + 5),
        };
      i += 2 + view.getUint16(i + 2);
    }
    return null;
  }
  return null;
}

/** 送られてきた画像を確かめる。大きすぎれば 413、読めない形式なら 415 */
export function checkImage(bytes: Uint8Array): {
  type: ImageType;
  width: number;
  height: number;
} {
  if (bytes.length > CLIP_BYTES_MOST)
    throw new ClipError(413, "画像が大きすぎます");
  if (bytes.length === 0) throw new ClipError(400, "画像がありません");
  const info = imageInfo(bytes);
  if (info === null)
    throw new ClipError(415, "PNG・JPEG・WebP の画像を送ってください");
  if (info.width > SIDE_MOST || info.height > SIDE_MOST)
    throw new ClipError(413, "画像が大きすぎます");
  if (info.width < SIDE_LEAST || info.height < SIDE_LEAST)
    throw new ClipError(415, "画像が小さすぎます");
  return info;
}

/** 受けた 1 枚。映像 (`frame`) と、出していた重ね (透明な PNG) */
interface ClipParts {
  frame: Uint8Array;
  captions?: Uint8Array | undefined;
  comments?: Uint8Array | undefined;
}

/**
 * multipart の本文から読む。部分の名前は `frame` (映像。要る)・`captions`・`comments` (重ね。任意)。
 * ほかの名前は読み捨てる。映像が無い・ファイルでない部分は 400
 */
export async function readClipForm(form: FormData): Promise<ClipParts> {
  const bytes = async (name: string): Promise<Uint8Array | undefined> => {
    const part = form.get(name);
    if (part === null) return undefined;
    if (typeof part === "string")
      throw new ClipError(400, `${name} は画像のファイルで送ってください`);
    return new Uint8Array(await part.arrayBuffer());
  };
  const frame = await bytes("frame");
  if (frame === undefined) throw new ClipError(400, "画像がありません");
  return {
    frame,
    captions: await bytes("captions"),
    comments: await bytes("comments"),
  };
}

/**
 * 受けた 1 枚を確かめる。映像は `checkImage` と同じ。重ねは**映像と同じ縦横の PNG** だけ (透けている所が要る)。
 * 部分ごとの大きさも `checkImage` の上限で見る (合わせた本文の上限は、読む前に `POST` が見る)
 */
export function checkParts(parts: ClipParts): {
  type: ImageType;
  width: number;
  height: number;
} {
  const info = checkImage(parts.frame);
  for (const layer of CLIP_LAYERS) {
    const bytes = parts[layer];
    if (bytes === undefined) continue;
    const layered = checkImage(bytes);
    if (layered.type !== "png")
      throw new ClipError(415, "字幕・コメントは PNG で送ってください");
    if (layered.width !== info.width || layered.height !== info.height)
      throw new ClipError(
        400,
        "字幕・コメントは映像と同じ縦横で送ってください",
      );
  }
  return info;
}

/** AVIF の色の書き方。canvas の画素は sRGB なので、BT.709 の行列でフルレンジの YUV にする */
const AVIF_COLOR = [
  "-color_range",
  "pc",
  "-colorspace",
  "bt709",
  "-color_primaries",
  "bt709",
  "-color_trc",
  "iec61966-2-1",
];

/**
 * ffmpeg の引数。映像 (`input`) に重ね (`layers`。透明な PNG、下から順に) を重ね、1 回の起動で AVIF を 2 枚
 * (そのままの大きさと一覧用) 書く。4:2:0 は縦横が偶数でないとエンコードできないので、奇数なら 1 画素削る。
 *
 * 重ねるのは RGB で (`overlay=format=rgb`)。既定の YUV 4:2:0 で重ねると、色を半分の細かさにしてから重ねるので
 * 字の縁の色がにじむ。YUV にするのは最後の 1 回だけ (重ねないときと同じ)
 */
export function avifArgs(
  input: string,
  layers: string[],
  full: string,
  small: string,
): string[] {
  const encode = (crf: number) => [
    "-frames:v",
    "1",
    "-c:v",
    "libsvtav1",
    "-preset",
    String(PRESET),
    "-crf",
    String(crf),
    // 静止画向けの設定 (SVT-AV1 の `avif`)
    "-svtav1-params",
    "avif=1",
    ...AVIF_COLOR,
    "-f",
    "avif",
  ];
  const yuv = "out_color_matrix=bt709:out_range=full,format=yuv420p";
  // 映像に 1 枚ずつ重ねる。[0:v:0] → [l1] → [l2] …
  let base = "[0:v:0]";
  let overlays = "";
  layers.forEach((_, i) => {
    overlays += `${base}[${i + 1}:v:0]overlay=format=rgb[l${i + 1}];`;
    base = `[l${i + 1}]`;
  });
  return [
    "-y",
    "-v",
    "error",
    "-nostdin",
    "-i",
    input,
    ...layers.flatMap((layer) => ["-i", layer]),
    "-map_metadata",
    "-1",
    "-filter_complex",
    `${overlays}${base}split[a][b];` +
      `[a]scale=w=trunc(iw/2)*2:h=trunc(ih/2)*2:${yuv}[full];` +
      `[b]scale=w='min(${SMALL_WIDTH},trunc(iw/2)*2)':h=-2:${yuv}[small]`,
    "-map",
    "[full]",
    ...encode(FULL_CRF),
    full,
    "-map",
    "[small]",
    ...encode(SMALL_CRF),
    small,
  ];
}

/**
 * 切り抜きの画像の置き場。**エンコード済みの置き場の下。** 既定の構成で残る置き場は DB (`/data`。5 GB ほどの小さいもの) と
 * 元の TS・エンコード済みだけで、`MEDIA_DIR` そのものはボリュームではない。録画と同じディスクに置けば、
 * 置き場を移すときも一緒に写る
 */
export function clipsDir(): string {
  return join(config.encodedDir, "clips");
}

/** 置き場からの相対の名前 (`2026-10/12.avif`)。年月はサーバの時計で、撮った時刻から */
export function clipFile(id: number, takenAt: number): string {
  const at = new Date(takenAt);
  const month = `${at.getFullYear()}-${pad(at.getMonth() + 1)}`;
  return `${month}/${id}.avif`;
}

/** 一覧用の名前 (`2026-10/12-small.avif`) */
function smallFile(file: string): string {
  return file.replace(/\.avif$/, "-small.avif");
}

/** 画像の置き場の絶対パス。`small` なら一覧用 */
export function clipPath(file: string, small = false): string {
  return join(clipsDir(), small ? smallFile(file) : file);
}

/** 元の画像の置き場 (`2026-10/12.src`)。重ねを分けて受けたものだけが持つ */
export function clipSrcDir(file: string): string {
  // 空の名前だと置き場そのものを指し、`deleteClips` が置き場ごと消してしまう。
  // `saveClip` は最初のバージョンから行と名前を 1 つのトランザクションで書くので、空の名前の行は DB に無い
  if (file === "") throw new Error("切り抜きの画像の名前が空です");
  return join(clipsDir(), file.replace(/\.avif$/, ".src"));
}

/** 元の画像の名前。映像は受けた形式の拡張子で (ffmpeg の image2 は拡張子で読み方を決める) */
function srcName(part: "frame" | ClipLayer, type: ImageType = "png"): string {
  return `${part}.${type}`;
}

/** 元の映像の名前。形式は持っていないので、置き場を見て探す */
function srcFrame(dir: string): string | undefined {
  return readdirSync(dir).find((name) => name.startsWith("frame."));
}

/** 置き場の 1 つのフォルダの中の大きさの合計 (元の画像)。無ければ 0 */
function dirBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  return readdirSync(dir).reduce(
    (sum, name) => sum + statSync(join(dir, name)).size,
    0,
  );
}

/**
 * **一度に 1 枚ずつ変換する。** 続けて押されても SVT-AV1 を並べて CPU を取り合わない
 * (録画のエンコードと同じ機械で動く)。1 枚は 1 秒ほど
 */
let line: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const next = line.then(task, task);
  line = next.catch(() => undefined);
  return next;
}

/** 撮った場所から引いた番組の情報 (DB にそのまま写す) */
export interface Scene {
  place: ClipPlace;
  recording_id: number | null;
  service_id: number;
  service_name: string;
  event_id: number | null;
  program_start_at: number | null;
  program_name: string;
  offset_ms: number | null;
}

/** 番組 ID (`tuner.programKey`) から event_id */
function eventOf(programId: number | null): number | null {
  return programId === null ? null : programId % 100000;
}

/**
 * **録画のどこかで撮った** (観る画面・追っかけ)。位置は観ているものの物差し (`source`) の秒で来るので、
 * 元の TS の物差しに直してから放送時刻にし、番組の始めからの位置を出す
 */
export function recordingScene(
  recording: Recording,
  place: "chase" | "watch",
  at: number,
  source: FileSource | null,
): Scene {
  const tsAt = toTsTime(Math.max(0, at), rulerOf(recording, source));
  const aired = tsHeadOf(recording) + tsAt * 1000;
  return {
    place,
    recording_id: recording.id,
    service_id: recording.service_id,
    service_name: recording.service_name,
    event_id: eventOf(recording.program_id),
    program_start_at: recording.start_at,
    program_name: recording.name,
    offset_ms: Math.round(aired - recording.start_at),
  };
}

/**
 * **ライブで撮った**。局と放送時刻から番組表を引く。同じ番組を録っていれば、その録画を付ける
 * (「この場面から観る」で行ける)。番組表に無い時刻なら番組の情報は空のまま
 */
export function liveScene(serviceId: number, aired: number): Scene {
  const service = orm()
    .select({ name: services.name })
    .from(services)
    .where(eq(services.id, serviceId))
    .get();
  if (service === undefined) throw new ClipError(404, "局が見つかりません");
  const program = orm()
    .select({
      id: programs.id,
      event_id: programs.event_id,
      start_at: programs.start_at,
      name: programs.name,
    })
    .from(programs)
    .where(
      and(
        // 番組の service_id は局の内部 ID (services.id) で持っている
        eq(programs.service_id, serviceId),
        sql`${programs.start_at} <= ${aired}`,
        sql`${programs.end_at} > ${aired}`,
      ),
    )
    .orderBy(desc(programs.start_at))
    .get();
  const recorded =
    program === undefined
      ? undefined
      : orm()
          .select({ id: recordings.id })
          .from(recordings)
          .where(
            and(
              eq(recordings.program_id, program.id),
              isNull(recordings.deleted_at),
            ),
          )
          .orderBy(desc(recordings.id))
          .get();
  return {
    place: "live",
    recording_id: recorded?.id ?? null,
    service_id: serviceId,
    service_name: service.name,
    event_id: program?.event_id ?? null,
    program_start_at: program?.start_at ?? null,
    program_name: program?.name ?? "",
    offset_ms: program === undefined ? null : aired - program.start_at,
  };
}

/**
 * 「この場面から観る」の位置。番組の始めからの位置 (ms) を、観る画面の物差し (`rulerOf(recording, null)`) の秒にする。
 * 録画の先頭より前 (冒頭が欠けた録画) なら 0
 */
export function sceneTime(recording: Recording, offsetMs: number): number {
  const tsAt = Math.max(
    0,
    (recording.start_at + offsetMs - tsHeadOf(recording)) / 1000,
  );
  return fromTsTime(tsAt, rulerOf(recording, null));
}

/** 字幕の文字を揃える (改行と続く空白を 1 つの空白に、長すぎるものは切る) */
function captionsText(raw: string): string {
  return [...raw.replace(/\s+/g, " ").trim()].slice(0, CAPTIONS_MOST).join("");
}

/** 行の重ね (`Clip.layers`)。持っているものだけキーを立てる */
function layersOf(row: {
  has_captions: boolean;
  has_comments: boolean;
  show_captions: boolean;
  show_comments: boolean;
}): ClipLayers {
  const layers: ClipLayers = {};
  if (row.has_comments) layers.comments = row.show_comments;
  if (row.has_captions) layers.captions = row.show_captions;
  return layers;
}

/** DB の行を API の形に。消した録画は付けない */
type ClipRow = typeof clips.$inferSelect & { alive: number | null };
function toClip(row: ClipRow): Clip {
  return {
    id: row.id,
    takenAt: row.taken_at,
    place: row.place,
    recordingId: row.alive === null ? null : row.recording_id,
    serviceId: row.service_id,
    serviceName: row.service_name,
    programName: row.program_name,
    programStartAt: row.program_start_at,
    eventId: row.event_id,
    offsetMs: row.offset_ms,
    captions: row.captions,
    width: row.width,
    height: row.height,
    bytes: row.bytes,
    layers: layersOf(row),
  };
}

/** 録画が生きているか (消した録画を指したままの古い行でも、行き先を出さない) */
const ALIVE = sql<
  number | null
>`(SELECT id FROM recordings WHERE id = ${clips.recording_id} AND deleted_at IS NULL)`;

/** 作業ファイルを残しておく長さ。これより古いものは落ちて残ったもの */
const WORK_KEEP = 60 * 60_000;

/** 落ちて残った作業ファイル (変換の途中で止まったもの) を片付ける。保存先に繋がらない間は、同じ場所に付いた別のディスクのものを消さないよう飛ばす */
function sweepWork(work: string): void {
  if (!reachable()) return;
  let names: string[];
  try {
    names = readdirSync(work);
  } catch {
    return;
  }
  const before = Date.now() - WORK_KEEP;
  for (const name of names) {
    const path = join(work, name);
    try {
      if (statSync(path).mtimeMs < before)
        rmSync(path, { recursive: true, force: true });
    } catch {
      // 読んでいる間に消えた
    }
  }
}

/**
 * ffmpeg で重ねて AVIF を 2 枚書く。読めなければ (画像として壊れている) false。理由はログへ (番組名は出さない)
 */
async function encode(
  input: string,
  layers: string[],
  full: string,
  small: string,
): Promise<boolean> {
  const result = await run(
    [config.ffmpeg, ...avifArgs(input, layers, full, small)],
    { timeoutMs: CONVERT_TIMEOUT, stderr: true },
  );
  if (result.code === 0) return true;
  console.warn(
    `[clips] AVIF にできませんでした (code ${result.code}): ${result.stderr.trim().split("\n").slice(-3).join(" / ")}`,
  );
  return false;
}

/** 作業の名前 (`.work/<時刻>-<乱数>`)。AVIF の 2 枚はこれに `.avif`・`-small.avif` を足した名前 */
function workStem(): { work: string; stem: string } {
  const work = join(clipsDir(), ".work");
  return { work, stem: join(work, `${Date.now()}-${crypto.randomUUID()}`) };
}

/**
 * ffmpeg で読めるかだけを見る引数。映像と重ねを 1 コマずつデコードして捨てる (`-f null`)。
 * 壊れていれば `-xerror` で失敗して終わる。AVIF を作るより一桁速い
 */
export function readableArgs(inputs: string[]): string[] {
  return [
    "-v",
    "error",
    "-nostdin",
    "-xerror",
    ...inputs.flatMap((input) => ["-i", input]),
    ...inputs.flatMap((_, i) => ["-map", `${i}:v:0`]),
    "-frames:v",
    "1",
    "-f",
    "null",
    "-",
  ];
}

/** 画像として読めるか。読めなければ理由をログへ (番組名は出さない) */
async function readable(inputs: string[]): Promise<boolean> {
  const result = await run([config.ffmpeg, ...readableArgs(inputs)], {
    timeoutMs: CONVERT_TIMEOUT,
    stderr: true,
  });
  if (result.code === 0) return true;
  console.warn(
    `[clips] 画像を読めませんでした (code ${result.code}): ${result.stderr.trim().split("\n").slice(-3).join(" / ")}`,
  );
  return false;
}

/** AVIF を作っている切り抜き (ID → 作り終える Promise)。画像を返すときはこれを待つ (`clipReady`) */
const building = new Map<number, Promise<void>>();

/**
 * **AVIF の 2 枚を後から作る** (`saveClip` が返したあと)。変換の列に並べ、元の画像 (`<ID>.src/`) から
 * いまの重ねで作って置き場へ移し、行の大きさを書き換える。重ねの無いものは作り終えたら元を消す。
 * 同じ ID がもう並んでいれば、その Promise を返す
 */
function build(id: number): Promise<void> {
  const running = building.get(id);
  if (running !== undefined) return running;
  const task = oneAtATime(() => buildImages(id))
    .catch((thrown: unknown) => {
      console.warn(`[clips] AVIF を置けませんでした: ${String(thrown)}`);
    })
    .finally(() => building.delete(id));
  building.set(id, task);
  return task;
}

/**
 * `build` の中身。作っている間に消されたら何もしない。作れなかったら (時間切れ・ディスクが一杯など。読めるのは確かめてある)、
 * 行と元の画像を残して戻る。次に画像を開いたときに `clipReady` が作り直す (保存しましたと出たものを消さない)
 */
async function buildImages(id: number): Promise<void> {
  const clip = clipById(id);
  if (clip === undefined) return;
  const dir = clipSrcDir(clip.file);
  const frame = existsSync(dir) ? srcFrame(dir) : undefined;
  if (frame === undefined) return;
  const layers = CLIP_LAYERS.filter((layer) => clip.layers[layer] === true).map(
    (layer) => join(dir, srcName(layer)),
  );
  const { work, stem } = workStem();
  const full = `${stem}.avif`;
  const small = `${stem}-small.avif`;
  try {
    ensureDir(work);
    const encoded = await encode(join(dir, frame), layers, full, small);
    // 作っている間に消された。ここからは await を挟まないので、もう消されない
    if (clipById(id) === undefined) return;
    if (!encoded) return;
    renameSync(full, clipPath(clip.file));
    renameSync(small, clipPath(clip.file, true));
    // 重ねの無いものは元を残さない (出し入れするものが無い)
    const keepSrc = Object.keys(clip.layers).length > 0;
    if (!keepSrc) rmSync(dir, { recursive: true, force: true });
    orm()
      .update(clips)
      .set({
        bytes:
          statSync(clipPath(clip.file)).size +
          statSync(clipPath(clip.file, true)).size +
          (keepSrc ? dirBytes(dir) : 0),
      })
      .where(eq(clips.id, id))
      .run();
    emit("clips");
  } finally {
    rmSync(full, { force: true });
    rmSync(small, { force: true });
  }
}

/**
 * 切り抜きの AVIF ができるのを待つ。作っていなければすぐ返る。
 * 落ちて作り損ねたもの (行と元の画像はあるが AVIF が無い) は、ここで作る
 */
export function clipReady(clip: { id: number; file: string }): Promise<void> {
  const running = building.get(clip.id);
  if (running !== undefined) return running;
  if (!existsSync(clipPath(clip.file)) && existsSync(clipSrcDir(clip.file)))
    return build(clip.id);
  return Promise.resolve();
}

/** 撮っている途中と重ね直している途中の数 (保存先を切り替えるのを待たせる。`storage-move.waitingFor`) */
let working = 0;

/** 切り抜きを撮っている・重ね直している・AVIF を作っている途中か */
export function clipsBusy(): boolean {
  return working > 0 || building.size > 0;
}

/**
 * 保存先に書く処理を、繋がっている間だけ通す。**繋がらなければ 503 で断る** (`storage.reachable`)。
 * 途中で外れてフォルダを作れなかったとき (`storage.ensureDir`) も同じ答えにする
 */
async function whileReachable<T>(
  what: string,
  task: () => Promise<T>,
): Promise<T> {
  if (!reachable()) throw new ClipError(503, unreachableReason(what));
  working++;
  try {
    return await task();
  } catch (thrown) {
    if (thrown instanceof StorageUnreachable)
      throw new ClipError(503, unreachableReason(what));
    throw thrown;
  } finally {
    working--;
  }
}

/** 1 枚を受けて置く (`takeClip`)。保存先に繋がらない間は 503 で断る */
export function saveClip(
  parts: ClipParts,
  scene: Scene,
  captions: string,
): Promise<Clip> {
  return whileReachable("切り抜きを撮れません", () =>
    takeClip(parts, scene, captions),
  );
}

/** 字幕・コメントを出し入れする (`relayer`)。保存先に繋がらない間は 503 で断る */
export function setClipLayers(
  id: number,
  patch: ClipLayers,
): Promise<Clip & { file: string }> {
  return whileReachable("切り抜きを重ね直せません", () => relayer(id, patch));
}

/**
 * 1 枚を受けて置く。画像を確かめ、元の画像を置き場へ移して行を足し、**AVIF は後から作る** (`build`)。
 * 押してから返すまでに AVIF (1080 で 1 秒ほど) を待たせないため。AVIF ができるまで、画像を返す側は `clipReady` で待つ。
 * 撮ったときは受けた重ねをすべて重ねる (出していたものだけが送られてくる)。
 *
 * 読めない画像は 415。ffmpeg でデコードできるかだけを先に確かめる (`readable`)。確かめるのは変換の列に並ばないので、
 * 前の 1 枚の AVIF を作っている間に押されても待たせない
 */
async function takeClip(
  parts: ClipParts,
  scene: Scene,
  captions: string,
): Promise<Clip> {
  const info = checkParts(parts);
  const layered = CLIP_LAYERS.filter((layer) => parts[layer] !== undefined);
  const { work, stem } = workStem();
  const src = `${stem}.src`;
  const input = join(src, srcName("frame", info.type));
  const layerPaths = layered.map((layer) => join(src, srcName(layer)));
  try {
    sweepWork(work);
    ensureDir(src);
    writeFileSync(input, parts.frame);
    layered.forEach((layer, i) => writeFileSync(layerPaths[i]!, parts[layer]!));
    if (!(await readable([input, ...layerPaths])))
      throw new ClipError(415, "画像を読めませんでした");

    const takenAt = now();
    const text = captionsText(captions);
    const has = (layer: ClipLayer) => layered.includes(layer);
    /*
     * **行を足すのと置き場へ移すのは 1 つのトランザクションで。** 名前は ID で決まるので行を先に足すが、
     * 移せなかった (途中で落ちた) ときに、名前の無い行を残さない。
     * 大きさは AVIF ができるまで元の画像のぶんだけ (`build` が書き換える)
     */
    const row = orm().transaction((tx) => {
      const added = tx
        .insert(clips)
        .values({
          ...scene,
          taken_at: takenAt,
          captions: text,
          search_text: searchable(
            [scene.program_name, scene.service_name, text].join("\n"),
          ),
          width: info.width - (info.width % 2),
          height: info.height - (info.height % 2),
          bytes: dirBytes(src),
          has_captions: has("captions"),
          has_comments: has("comments"),
          show_captions: has("captions"),
          show_comments: has("comments"),
        })
        .returning()
        .get();
      const file = clipFile(added.id, takenAt);
      ensureDir(dirname(clipPath(file)));
      renameSync(src, clipSrcDir(file));
      try {
        tx.update(clips).set({ file }).where(eq(clips.id, added.id)).run();
      } catch (error) {
        rmSync(clipSrcDir(file), { recursive: true, force: true });
        throw error;
      }
      return { ...added, file };
    });
    void build(row.id);
    return toClip({ ...row, alive: row.recording_id });
  } finally {
    rmSync(src, { recursive: true, force: true });
  }
}

/**
 * **字幕・コメントを出し入れする** (`PATCH /api/clips/<id>`)。`patch` は変えたいものだけ。元の画像から重ね直して
 * AVIF の 2 枚を差し替え、行の `show_*` と大きさを書き換える。1080 で 1 秒ほど。
 *
 * 持っていない重ねを変えようとしたら 400 (字幕を重ねて 1 枚にした古い切り抜きなど)、元の画像が無ければ 404。
 * 何も変わらなければ作り直さない。**変換と同じ列に並べる。** 続けて押されても、行と画像が食い違わない
 */
async function relayer(
  id: number,
  patch: ClipLayers,
): Promise<Clip & { file: string }> {
  const { work, stem } = workStem();
  const full = `${stem}.avif`;
  const small = `${stem}-small.avif`;
  try {
    return await oneAtATime(async () => {
      const clip = clipById(id);
      if (clip === undefined)
        throw new ClipError(404, "切り抜きが見つかりません");
      for (const layer of CLIP_LAYERS) {
        if (patch[layer] !== undefined && clip.layers[layer] === undefined)
          throw new ClipError(
            400,
            layer === "captions"
              ? "この切り抜きには字幕がありません"
              : "この切り抜きにはコメントがありません",
          );
      }
      const next = { ...clip.layers, ...patch };
      if (CLIP_LAYERS.every((layer) => next[layer] === clip.layers[layer]))
        return clip;

      const dir = clipSrcDir(clip.file);
      const frame = existsSync(dir) ? srcFrame(dir) : undefined;
      if (frame === undefined) throw new ClipError(404, "元の画像がありません");
      const layers = CLIP_LAYERS.filter((layer) => next[layer] === true).map(
        (layer) => join(dir, srcName(layer)),
      );
      sweepWork(work);
      ensureDir(work);
      const encoded = await encode(join(dir, frame), layers, full, small);
      // 作っている間に消された (消すのは列に並ばない。元の画像も消えるので encode も失敗する)。
      // ここからは await を挟まないので、もう消されない
      if (clipById(id) === undefined)
        throw new ClipError(404, "切り抜きが見つかりません");
      if (!encoded) throw new ClipError(500, "重ね直せませんでした");
      renameSync(full, clipPath(clip.file));
      renameSync(small, clipPath(clip.file, true));
      orm()
        .update(clips)
        .set({
          show_captions: next.captions === true,
          show_comments: next.comments === true,
          bytes:
            statSync(clipPath(clip.file)).size +
            statSync(clipPath(clip.file, true)).size +
            dirBytes(dir),
        })
        .where(eq(clips.id, id))
        .run();
      return clipById(id)!;
    });
  } finally {
    rmSync(full, { force: true });
    rmSync(small, { force: true });
  }
}

/**
 * `/api/clips/<id>` 系の前置き。id を確かめて 1 枚引く。数字でなければ 400、無ければ 404
 */
export function clipOr404(idLike: string): Clip & { file: string } {
  const id = parseId(idLike);
  if (id === null || id <= 0) error(400, "切り抜き ID が不正です");
  const clip = clipById(id);
  if (clip === undefined) error(404, "切り抜きが見つかりません");
  return clip;
}

/** 1 枚引く。無ければ undefined */
function clipById(id: number): (Clip & { file: string }) | undefined {
  const row = orm()
    .select({ ...getTableColumns(clips), alive: ALIVE })
    .from(clips)
    .where(eq(clips.id, id))
    .get();
  return row === undefined ? undefined : { ...toClip(row), file: row.file };
}

/** `YYYY-MM-DD` の日の始めと終わり (サーバの時計) */
function dayRange(day: string): [number, number] {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return [new Date(y, m - 1, d).getTime(), new Date(y, m - 1, d + 1).getTime()];
}

/** 条件を SQL に。言葉は空白で区切った語を**すべて**含むもの (揃えた文字で比べる) */
function clipConditions(query: ClipQuery): SQL[] {
  const where: SQL[] = [];
  for (const word of searchWords(searchQuery(query.q)))
    where.push(sql`instr(${clips.search_text}, ${word}) > 0`);
  if (query.service !== undefined)
    where.push(eq(clips.service_id, query.service));
  if (query.recording !== undefined)
    where.push(eq(clips.recording_id, query.recording));
  if (query.kind === "live") where.push(eq(clips.place, "live"));
  if (query.kind === "recorded") where.push(ne(clips.place, "live"));
  if (query.day !== undefined) {
    const [from, to] = dayRange(query.day);
    where.push(gte(clips.taken_at, from), lt(clips.taken_at, to));
  }
  return where;
}

/**
 * 探す。新しい順に `CLIP_PAGE` 件ずつ。**続きは ID で切る** (キーセット)。ID は受け取った順に増えるので、
 * 撮った時刻の順と同じ。`next` は次のページの `before` (もう無ければ null)
 */
export function findClips(query: ClipQuery): {
  clips: Clip[];
  next: number | null;
} {
  const where = clipConditions(query);
  if (query.before !== undefined) where.push(lt(clips.id, query.before));
  const rows = orm()
    .select({ ...getTableColumns(clips), alive: ALIVE })
    .from(clips)
    .where(and(...where))
    .orderBy(desc(clips.id))
    .limit(CLIP_PAGE + 1)
    .all();
  const page = rows.slice(0, CLIP_PAGE).map(toClip);
  return {
    clips: page,
    next: rows.length > CLIP_PAGE ? page.at(-1)!.id : null,
  };
}

/** 絞り込みの手がかり (画面のサイドバー)。局ごとの枚数・撮った日・使っている量 */
interface ClipFacets {
  count: number;
  bytes: number;
  services: { id: number; name: string; count: number }[];
  /** 撮った日 (`YYYY-MM-DD`。サーバの時計の日付) と、その日の枚数。新しい順 */
  days: { day: string; count: number }[];
}

export function clipFacets(): ClipFacets {
  const total = orm()
    .select({
      count: sql<number>`count(*)`,
      bytes: sql<number>`coalesce(sum(${clips.bytes}), 0)`,
    })
    .from(clips)
    .get() ?? { count: 0, bytes: 0 };
  const byService = orm()
    .select({
      id: clips.service_id,
      // 局名は撮ったときのもの。いちばん新しい 1 枚の名前で出す。
      // 外の行の局は "clips"."service_id" と書く。`${clips.service_id}` は表の名前の付かない
      // "service_id" になり、副問い合わせの中では c2 自身の列と読まれて、どの局も全体の最新の 1 枚の名前になっていた
      name: sql<string>`(SELECT c2.service_name FROM clips c2 WHERE c2.service_id = "clips"."service_id" ORDER BY c2.id DESC LIMIT 1)`,
      count: sql<number>`count(*)`,
    })
    .from(clips)
    .groupBy(clips.service_id)
    .orderBy(desc(sql`count(*)`))
    .all();
  // 日付はサーバの時計で (日付の絞り込み `dayRange` と同じ。DB の localtime もサーバの TZ を読む)
  const day = sql<string>`strftime('%Y-%m-%d', ${clips.taken_at} / 1000, 'unixepoch', 'localtime')`;
  const days = orm()
    .select({ day, count: sql<number>`count(*)` })
    .from(clips)
    .groupBy(day)
    .orderBy(desc(day))
    .all();
  return {
    count: total.count,
    bytes: total.bytes,
    services: byService,
    days,
  };
}

/**
 * 消す。画像と行を。消せた数を返す (もう無いものは数えない)。
 * **保存先に繋がらない間は断る** (`storage.reachable`)。画像と `<ID>.src/` を消すので、同じ場所に付いた別のディスクのものを消さないため
 */
export function deleteClips(ids: number[]): number {
  if (ids.length === 0) return 0;
  if (!reachable())
    throw new ClipError(503, unreachableReason("切り抜きを削除できません"));
  const rows = orm()
    .select({ id: clips.id, file: clips.file })
    .from(clips)
    .where(inArray(clips.id, ids))
    .all();
  for (const row of rows) {
    removeIfExists(clipPath(row.file));
    removeIfExists(clipPath(row.file, true));
    rmSync(clipSrcDir(row.file), { recursive: true, force: true });
    pruneEmptyDirs(clipPath(row.file));
  }
  orm()
    .delete(clips)
    .where(
      inArray(
        clips.id,
        rows.map((row) => row.id),
      ),
    )
    .run();
  return rows.length;
}

/**
 * 画像を返す。他の API と同じ認証の内側で、**添付にはしない** (開けばそのまま映る)。
 * 世帯の外の共有のキャッシュには置かせない (`private`)。AVIF を作っている途中なら作り終えるまで待ち (`clipReady`)、
 * それでも置き場に無ければ 404。
 *
 * 端末に持たせてよいのは中身が替わらないときだけ。重ねを持たないもの (ID は使い回さない) と、
 * いまの重ねのバージョン (`clipVersion`) を `?v=` に付けて開いたもの。重ねを持つものをバージョンなしで (古いバージョンで) 開いたら、
 * 出し入れで替わるので毎回取り直させる
 */
export async function clipImage(
  clip: Pick<Clip, "id" | "layers"> & { file: string },
  small: boolean,
  version: string | null,
): Promise<Response> {
  await clipReady(clip);
  const path = clipPath(clip.file, small);
  if (!existsSync(path)) error(404, "画像がありません");
  const current = clipVersion(clip.layers);
  const fixed = current === "" || version === current;
  return new Response(Bun.file(path), {
    headers: {
      "Content-Type": "image/avif",
      "Cache-Control": fixed ? "private, max-age=86400" : "private, no-cache",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** 元の画像の拡張子ごとの `Content-Type` (映像は受けた形式のまま、重ねは PNG) */
const SRC_TYPES: Record<string, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

/**
 * 元の画像を 1 枚返す (`frame` は映像、`captions`・`comments` は透明な PNG)。開いた 1 枚は画面がこれを重ねて見せ、
 * 出し入れで待たせない。**元は替わらない** (ID は使い回さない) ので、`?v=` なしでも端末に持たせる。
 * 認証・`private`・添付にしないのは `clipImage` と同じ。持っていなければ 404 (重ねの無い古い切り抜きなど)
 */
export function clipLayer(
  clip: { file: string },
  part: "frame" | ClipLayer,
): Response {
  const dir = clipSrcDir(clip.file);
  let name: string | undefined;
  if (existsSync(dir))
    name =
      part === "frame"
        ? srcFrame(dir)
        : existsSync(join(dir, srcName(part)))
          ? srcName(part)
          : undefined;
  const type = SRC_TYPES[name?.split(".").at(-1) ?? ""];
  if (name === undefined || type === undefined)
    error(404, "元の画像がありません");
  return new Response(Bun.file(join(dir, name)), {
    headers: {
      "Content-Type": type,
      "Cache-Control": "private, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** 条件に当たる枚数 (検索の結果の節の数) */
export function countClips(query: ClipQuery): number {
  return (
    orm()
      .select({ n: sql<number>`count(*)` })
      .from(clips)
      .where(and(...clipConditions(query)))
      .get()?.n ?? 0
  );
}

/** 録画ごとの切り抜きの数 (録画の一覧の詳細の「この録画の切り抜き (n)」)。切り抜きのある録画だけ */
export function clipCountsByRecording(): Record<number, number> {
  const counts: Record<number, number> = {};
  for (const row of orm()
    .select({ id: clips.recording_id, n: sql<number>`count(*)` })
    .from(clips)
    .where(isNotNull(clips.recording_id))
    .groupBy(clips.recording_id)
    .all())
    if (row.id !== null) counts[row.id] = row.n;
  return counts;
}

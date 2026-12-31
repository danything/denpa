/**
 * **録画の観方を決めて、流す** (`GET /api/recordings/<id>/playback` と `/stream`。取り決めは `ts/playback.ts`)。
 *
 * サーバが決めるのは「何を出せるか・どの形式で出すか・時刻の物差し」まで。どれを使うかは画面が決める
 * (端末で再生できるか、人が選んだコーデック)。端末の種類では決めない。
 *
 * ## 何を出すか
 *
 * | 録画にあるもの | 求められた形式 | 出し方 |
 * | --- | --- | --- |
 * | エンコード済み (同じコーデック) | H.264 / H.265 / AV1 | ファイルそのまま (`file`)。そのまま読めない端末には詰め替え (`stream`、映像は写すだけ) |
 * | エンコード済み (違うコーデック) | H.264 / AV1 | **エンコード済みを元に**その場で変換 (`stream`) |
 * | H.265 のエンコード済みが無い | H.265 | 出さない (H.265 はその場の変換で作らない) |
 * | 元の TS だけ | H.264 / AV1 | TS からその場で変換 (`stream`) |
 * | 元の TS | MPEG-2 | TS を飛び先から流す (`raw`。画面が自分で再生する) |
 * | エンコード済みだけ | MPEG-2 | 出さない |
 * | v2.37 までに CM を切ってエンコードした録画 | MPEG-2 | 出さない (時刻が合わない) |
 * | エンコード済みか元の TS | 段を下げる (`?rung=`) | 同じコーデックでも変換 (`stream`)。コーデックはサーバが選び、H.265 も作る (GPU か、間に合えばソフトウェアの x265。docs/encode.md「ライブのエンコーダ」) |
 * | エンコード済みか元の TS | 音声だけ (`?codec=audio`) | 音声だけを AAC にして流す (`stream`) |
 * | 4K の局の元の録画 (`.mmts`) だけ | H.265 | 放送の HEVC と AAC を詰め替えて流す (`stream`。エンコードしない) |
 * | 4K の局の元の録画 (`.mmts`) だけ | H.264 / AV1 | 詰め替えたものを縮めて SDR にして変換 (`stream`。ライブの `uhdVideoArgs` と同じ) |
 * | 4K の局の元の録画 (`.mmts`) | MPEG-2 | 出さない (MPEG-2 の TS ではない) |
 * | TS で送る 4K の局の元の TS だけ | H.265 | 映像を写して音声を AAC にして流す (`stream`。エンコードしない) |
 * | TS で送る 4K の局の元の TS だけ | H.264 / AV1 | 縮めて SDR にして変換 (`stream`。ライブの `uhdVideoArgs` と同じ) |
 * | TS で送る 4K の局の元の TS | MPEG-2 | 出さない (映像が HEVC) |
 * | 映像の無い録画 (ラジオ・データ放送の局) の元の TS | どれでも | 音声だけを AAC にして流す (`stream`)。音声も無ければ無音 |
 *
 * TS で送る 4K の局の録画は、拡張子では分からないので元の TS の PMT を読んで決める (`recorded-broadcast.ts`)。
 *
 * 時刻の物差しは 1 ページで 1 つ (`PlayAxis`)。エンコード済みがあればその時刻、無ければ元の TS の先頭を 0 にする。
 * どの出し方でもストリームの時刻はこの物差しに乗せる。字幕・チャプター・データ放送・続きの位置を
 * `currentTime` のまま引けるようにするため。
 *
 * ## 飛び方
 *
 * - **エンコード済みが元** … `-ss <from> -copyts`。ファイルの時刻のまま出す (詰め替えの話は `copyArgs`)
 * - **TS が元** … 時刻からバイトの位置を引いて (`ts/seek.ts` の二分探索)、そこから ffmpeg の標準入力へ
 *   流し込む。出力の時刻は `-copyts` と `-output_ts_offset` で物差しに合わせる (`tsOffset`)
 * - **4K の局の録画 (`.mmts`) が元** … バイト比例で当たりを付けて読み (`mmts.mmtsOffset`)、denpa が物差しの時刻の fMP4 に詰め替える
 *   (`mmts.mmtsFmp4`)。変換するときは、それを ffmpeg の標準入力へ流し込んで `-copyts` で時刻を運ぶ
 *
 * ## 枠
 *
 * その場で変換するもの (映像をエンコードし直す) は枠を 1 つ使う (`transcode.ts`)。埋まっていたら
 * 503。詰め替え・元の TS をそのまま流すのは軽いので数えない。**読まれずに詰まった ffmpeg は
 * 5 分で止める** (止めたまま放っておかれた画面のぶんの枠を返すため)。
 *
 * 手前に始めてよいキーフレームが無いエンコード済みの詰め替えは、同じコーデックに変換する (`missingStart`)。同じ観る画面の前の変換は
 * 先に止めて枠を譲らせ (`?viewer=`)、それでも埋まっていれば 503 にせず詰め替える。`?clean=1` なら `FAR` 秒手前までの
 * 始めてよいキーフレームから印を直して詰め替え、それも無ければ 503
 */

import { existsSync, statSync } from "node:fs";

import { CLOCK, WRAP } from "@danything/arib/pes";
import { error } from "@sveltejs/kit";

import {
  type AudioTrack,
  audioTracks,
  DUAL_MONO,
  parseAudios,
  pickTrack,
} from "#lib/arib.js";
import { encodedCodec } from "#lib/encoded-codec.js";
import type { HwCodec } from "#lib/hw.js";
import type { BroadcastCodec } from "#lib/live-choice.js";
import { broadcastHevc, codecsFor, type LiveCodec } from "#lib/live.js";
import { hvc1Stream } from "#lib/mp4/hvc1.js";
import { LOWEST_RUNG, parseRung, type Rung } from "#lib/rungs.js";
import { type FileSource, recordedTransport, tsPathOf } from "#lib/source.js";
import { syncMarksStream } from "#lib/ts/fmp4-marks.js";
import {
  BUSY,
  CODEC_HEADER,
  type EncodedSource,
  OFFSET_HEADER,
  ORIGIN_HEADER,
  PACE_HEADER,
  type PlayAudio,
  type PlaybackInfo,
  type PlayCodec,
  type PlayOffer,
  RUNG_HEADER,
} from "#lib/ts/playback.js";
import {
  inWrap,
  lastMediaPts,
  type ReadAt,
  readHead,
  seekTs,
  sinceHead,
} from "#lib/ts/seek.js";
import { fromTsTime, type Ruler } from "#lib/ts/watch.js";
import type { Recording } from "#lib/types.js";

import { programSpec } from "./captions";
import { cleanFrom, FAR } from "./clean-start";
import { chapterList, probeLiveAudio } from "./cm";
import { config } from "./config";
import { queuePressure } from "./encode-choice";
import { CPU } from "./encode-room";
import { aribServiceId, programSpan } from "./encoder";
import { keepNewest } from "./expiring";
import { fileSize } from "./fsx";
import { lacksExtradata, type LiveHw, nvencBusy } from "./hwenc";
import { PIPE_SHIFT, scanAudioEs, usableAudio } from "./late-audio";
import {
  type EncodedColumns,
  encodedFile,
  encodedFiles,
  readEncodedFiles,
} from "./library";
import {
  audioArgs,
  blameLiveHw,
  HEVC_COPY,
  holdTranscode,
  liveHwAvailable,
  liveRungCodec,
  MEASURE_YIELD_WAIT,
  panArgs,
  parsePlayable,
  pickLiveHw,
  playableOr,
  rungCodec,
  SILENCE,
  type Slot,
  softwareEncodes,
  softwareFor,
  uhdTracks,
  uhdVideoArgs,
  videoArgs,
  writesHev1,
} from "./live";
import { sidecarPaths } from "./metadata";
import { LEAD, type MmtsFile, mmtsFmp4, mmtsOffset, probeMmts } from "./mmts";
import { openPace, StreamPace } from "./pace";
import { recordedBroadcast, recordedMedia } from "./recorded-broadcast";
import {
  readRecording,
  recordingInput,
  recordingProbeInput,
  recordingStream,
} from "./recording-io";
import { parseRange } from "./serve";
import { endInput, run } from "./stream";
import { ownTranscode, transcodeRoom, yieldTranscodes } from "./transcode";
import { probeSize, tsProbe } from "./ts-probe";

/** エンコード済みのファイル 1 本の中身 (ffprobe で読む。`probeMedia`) */
interface MediaFile {
  source: EncodedSource;
  /** 映像の codecs 文字列 (`avc1.640028` / `av01.0.08M.08`)。読めない・無ければ null */
  video: string | null;
  /** 音声の codecs 文字列 (`opus` / `mp4a.40.2`)。読めない・無ければ null */
  audio: string | null;
  /** 音声トラックの名前 (入れ物の title)。無名は空文字 */
  audios: string[];
  /** 尺 (秒)。読めなければ null */
  duration: number | null;
  /** 映像のコマ数 (毎秒)。段を下げた変換で、30 コマ以下ならそのままのコマ数で縮める (`live.videoArgs`)。読めなければ null */
  fps: number | null;
  /**
   * HLG (4K の局の録画を AV1・H.265 にエンコードしたもの。`encoder.ts`) か。変換するときは縮めて SDR に直す
   * (`live.uhdVideoArgs`。ライブの 4K の局と同じ)
   */
  hlg: boolean;
}

interface ProbedStream {
  codec_type?: string;
  codec_name?: string;
  profile?: string;
  level?: number;
  pix_fmt?: string;
  /** 平均のコマ数 (`30000/1001`。読めなければ `0/0`) */
  avg_frame_rate?: string;
  /** 映像の伝達特性 (`arib-std-b67` が HLG) */
  color_transfer?: string;
  tags?: { title?: string; TITLE?: string };
}

/** ffprobe のコマ数 (`24000/1001`) を数にする。読めない・0 なら null */
function frameRate(stream: ProbedStream | undefined): number | null {
  const match = /^(\d+)\/(\d+)$/.exec(stream?.avg_frame_rate ?? "");
  if (match === null) return null;
  const rate = Number(match[1]) / Number(match[2]);
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

/** H.264 の profile 名 → codecs の先頭 (profile_idc と制約の印) */
const AVC_PROFILES: Record<string, string> = {
  Baseline: "4200",
  "Constrained Baseline": "42e0",
  Main: "4d00",
  Extended: "5800",
  High: "6400",
  "High 10": "6e00",
  "High 4:2:2": "7a00",
  "High 4:4:4 Predictive": "f400",
};
/** H.265 の profile 名 → codecs の profile と互換の印 */
const HEVC_PROFILES: Record<string, string> = {
  Main: "1.6",
  "Main 10": "2.4",
};
const AV1_PROFILES: Record<string, number> = {
  Main: 0,
  High: 1,
  Professional: 2,
};

/** 映像の codecs 文字列。H.264・H.265・AV1 のほかは null (判断に使わない) */
function videoCodec(stream: ProbedStream | undefined): string | null {
  if (stream === undefined) return null;
  const level =
    typeof stream.level === "number" && stream.level > 0 ? stream.level : null;
  if (stream.codec_name === "h264") {
    const head = AVC_PROFILES[stream.profile ?? ""] ?? "6400";
    return `avc1.${head}${(level ?? 40).toString(16).padStart(2, "0")}`;
  }
  if (stream.codec_name === "hevc") {
    /*
     * `hvc1.<profile>.<互換の印>.<tier と level>.<制約>` (ISO/IEC 14496-15 の付録 E)。互換の印は profile ごとの
     * 決まった値 (Main は 1 と 2 が立って 6、Main 10 は 2 だけで 4)。ffprobe は tier を出さないので Main tier (L)。
     * 制約は「プログレッシブでフレームだけ」の 90 と決め打つ (ffprobe は出さない。ブラウザはこの値では拒否しない前提)。
     * 詰め替えでも `hvc1` と名乗らせる (`copyArgs`。Safari は `hev1` を受け取らない)
     */
    const head = HEVC_PROFILES[stream.profile ?? ""] ?? "1.6";
    return `hvc1.${head}.L${level ?? 120}.90`;
  }
  if (stream.codec_name === "av1") {
    const profile = AV1_PROFILES[stream.profile ?? ""] ?? 0;
    const depth = /10/.test(stream.pix_fmt ?? "") ? "10" : "08";
    // ffprobe は tier を出さない。放送の再エンコードは Main tier
    return `av01.${profile}.${String(level ?? 8).padStart(2, "0")}M.${depth}`;
  }
  return null;
}

/** 音声の codecs 文字列 */
function audioCodec(stream: ProbedStream | undefined): string | null {
  if (stream?.codec_name === "opus") return "opus";
  if (stream?.codec_name === "aac") return "mp4a.40.2";
  return null;
}

/** ffprobe (`-show_streams -show_format` の JSON) から中身を起こす。読めなければ全部 null */
export function mediaInfo(source: EncodedSource, json: string): MediaFile {
  let parsed: { streams?: ProbedStream[]; format?: { duration?: string } } = {};
  try {
    parsed = JSON.parse(json);
  } catch {
    // 読めない。判断に使わない形式で返す
  }
  const streams = parsed.streams ?? [];
  const audios = streams.filter((stream) => stream.codec_type === "audio");
  const duration = Number(parsed.format?.duration);
  const video = streams.find((stream) => stream.codec_type === "video");
  return {
    source,
    video: videoCodec(video),
    audio: audioCodec(audios[0]),
    audios: audios.map(
      (stream) => stream.tags?.title ?? stream.tags?.TITLE ?? "",
    ),
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
    fps: frameRate(video),
    hlg: video?.color_transfer === "arib-std-b67",
  };
}

/** ffprobe の待ち時間の上限。壊れたファイルで待ち続けない */
export const PROBE_TIMEOUT = 15_000;

/** 読んだ中身の控え。開くたびに聞くので、同じファイル (パスと更新時刻) なら読み直さない */
const probed = new Map<string, { mtime: number; file: MediaFile }>();
/** 控えの上限。古いものから捨てる */
const KEEP = 64;

/** 控えに入れる。新しいものを後ろに置き、上限を超えたら古いもの (先頭) から捨てる */
function keep<T>(memo: Map<string, T>, path: string, value: T): void {
  keepNewest(memo, path, value, KEEP);
}

/** エンコードしたファイルの中身を読む (見出しだけ。一瞬で返る) */
async function probeMedia(
  source: EncodedSource,
  path: string,
): Promise<MediaFile> {
  let mtime = -1;
  try {
    mtime = statSync(path).mtimeMs;
  } catch {
    // 無い。読んでも同じなので null で返る
  }
  const held = probed.get(path);
  if (held !== undefined && held.mtime === mtime)
    return { ...held.file, source };
  const result = await run(
    [
      config.ffprobe,
      "-v",
      "error",
      "-show_streams",
      "-show_format",
      "-print_format",
      "json",
      ...recordingProbeInput(path),
    ],
    { timeoutMs: PROBE_TIMEOUT, stdout: true },
  );
  const file = mediaInfo(
    source,
    result.code === 0 ? new TextDecoder().decode(result.stdout) : "",
  );
  if (result.code === 0) keep(probed, path, { mtime, file });
  return file;
}

/** エンコード済みのファイル 1 本 */
interface EncodedFile {
  source: EncodedSource;
  path: string;
  /** 中身から読んだコーデック。読めなければ null */
  codec: HwCodec | null;
  media: MediaFile;
}

/** 元の TS */
interface TsFile {
  path: string;
  size: number;
  /** 入れ物の始まり (90 kHz。`ts/seek.ts` の `tsHead`) */
  head: number;
  /** 先頭から最後の映像 (映像が無ければ音声) の PES まで (秒)。読めなければ null */
  duration: number | null;
}

/** 決めたこと。画面へ渡すもの (`info`) と、流すときに要るもの */
interface PlaybackPlan {
  info: PlaybackInfo;
  encoded: EncodedFile[];
  /** 元の TS。録り終えていて読めて、時刻を物差しに乗せられるときだけ */
  ts: TsFile | null;
  /** 4K の局の元の録画 (`.mmts`)。録り終えていて読めて、エンコード済みが無いときだけ (物差しは録画の先頭) */
  mmts: MmtsFile | null;
  /** 物差しの 0 が、TS の先頭から何秒か (`encode_skip`)。TS が物差しなら 0 */
  skip: number;
  /** TS の音声 (`arib.audioTracks`)。TS から変換するときに使う */
  tracks: AudioTrack[];
  /** ffmpeg に名指しさせる放送の番号 */
  program: number;
  /**
   * 元の録画の放送のコーデック (`recorded-broadcast.ts`)。4K の局の録画 (`.mmts`) と、PMT の映像が HEVC の TS
   * (TS で送る 4K の局) は `hevc`。元の録画が無ければ `mpeg2`
   */
  broadcast: BroadcastCodec;
  /**
   * **映像も音声も無い録画 (データ放送だけの局) か。** 音声だけ (`?codec=audio`) の代わりに、物差しの長さの無音を流す
   * (`audioResponse`)。映像の無い録画は `info.video` が false
   */
  silent: boolean;
}

/** 映像の無い録画 (`info.video` が false) の出せるもの。音声だけの fMP4 1 つ (`streamResponse` はどの形式でも音声だけを返す) */
const VIDEOLESS_OFFER: PlayOffer = {
  codec: "h264",
  way: "stream",
  codecs: "mp4a.40.2",
};

/** 中身の codecs (映像) からコーデックを読む */
function codecOf(video: string | null): HwCodec | null {
  if (video?.startsWith("avc1") === true) return "h264";
  if (video?.startsWith("hvc1") === true) return "hevc";
  if (video?.startsWith("av01") === true) return "av1";
  return null;
}

/**
 * fMP4 にしたときの音声の codecs。H.264 は AAC、AV1 は Opus (ライブと同じ組。`live.audioArgs`)。
 * H.265 は AAC。H.265 を MSE で受け取りたいのは AV1 をデコードできない端末 (Safari など) で、MP4 の Opus を
 * 受け取れるとは限らないため
 */
function streamAudio(codec: HwCodec): string {
  return codec === "av1" ? "Opus" : "mp4a.40.2";
}

/** 変換したときの codecs (`#lib/live.ts` の `codecsFor` の中身) */
function transcodedCodecs(codec: LiveCodec): string {
  return /codecs="([^"]+)"/.exec(codecsFor(codec))?.[1] ?? "";
}

/** ファイルを少しずつ読むリーダー (`ts/seek.ts`) */
function reader(path: string): ReadAt {
  return (offset, length) => readRecording(path, offset, length);
}

/** 尺を出すのに末尾から読む量。最後の映像・音声の PES が入る長さ */
const TAIL_BYTES = 4 * 1024 * 1024;

/** 読んだ TS の控え。開くたびに聞くので、同じファイル (パス・大きさ・更新時刻) なら読み直さない */
const tsProbed = new Map<string, { key: string; ts: TsFile | null }>();

/** 元の TS の先頭と尺を読む。読めなければ null */
async function probeTs(path: string): Promise<TsFile | null> {
  let size = 0;
  let mtime = 0;
  try {
    const stat = statSync(path);
    size = stat.size;
    mtime = stat.mtimeMs;
  } catch {
    return null;
  }
  if (size === 0) return null;
  const key = `${size}:${mtime}`;
  const held = tsProbed.get(path);
  if (held?.key === key) return held.ts;
  const read = reader(path);
  const head = await readHead(read);
  let ts: TsFile | null = null;
  if (head !== null) {
    const last = lastMediaPts(
      await read(Math.max(0, size - TAIL_BYTES), TAIL_BYTES),
    );
    const duration = last === null ? null : sinceHead(last, head);
    ts = {
      path,
      size,
      head,
      duration: duration !== null && duration > 0 ? duration : null,
    };
  }
  keep(tsProbed, path, { key, ts });
  return ts;
}

/** 4K の局の元の録画 (`.mmts`) の先頭と尺 (`mmts.probeMmts`)。読めなければ null */
async function probeMmtsFile(
  path: string,
  serviceId: number,
): Promise<MmtsFile | null> {
  try {
    const stat = statSync(path);
    if (stat.size === 0) return null;
    return await probeMmts(
      path,
      stat.size,
      `${stat.size}:${stat.mtimeMs}`,
      serviceId,
    );
  } catch {
    return null;
  }
}

/** 録画の尺 (秒)。番組表の尺ではなく録れた長さで、エンコードし終えたら出来上がりの長さ (`encoder.ts`)。古い行は予定の長さ */
function recordedSec(recording: Recording): number {
  return (
    (recording.duration_ms ?? recording.end_at - recording.start_at) / 1000
  );
}

/**
 * **何を出せるかを決める。** エンコード済みも元の TS も無ければ null。
 *
 * ffprobe が中身を読めなかったエンコード済み (ffprobe が無い・壊れている) は、置き場の名前のコーデック
 * (`… [H265].mkv` など) でエンコードしたものとみなしてファイルだけ出す (詰め替えも変換も、中身が分からないと組めない)
 */
export async function playbackPlan(
  recording: Recording,
): Promise<PlaybackPlan | null> {
  const encoded: EncodedFile[] = await Promise.all(
    encodedFiles(recording).map(async ({ source, path }) => {
      const media = await probeMedia(source, path);
      return { source, path, codec: codecOf(media.video), media };
    }),
  );

  // エンコードせずに置いた録画 (「エンコードしない」) は、置き場の TS が元の TS そのもの
  const tsPath = tsPathOf(recording);
  const program = aribServiceId(recording.service_id);
  /*
   * 4K の局の録画 (`.mmts`) は MPEG-2 の TS ではないので、TS としては読まない。エンコード済みがあればそちらだけを出し
   * (物差しもそちら)、無いときだけ元の録画を詰め替えて出す
   */
  const uhd = tsPath !== null && recordedTransport(tsPath) === "tlv";
  // 録っている最中の TS は伸びている。追っかけ再生 (`/chase`) の受け持ち
  const done = tsPath !== null && recording.finished_at !== null;
  const ts = done && !uhd ? await probeTs(tsPath) : null;
  const mmts =
    done && uhd && encoded.length === 0
      ? await probeMmtsFile(tsPath, program)
      : null;
  // 映像の無い録画 (ラジオ・データ放送の局) はエンコードせずに置いてある (`recorder.finish`)。音声だけで出す
  if (done && !uhd && encoded.length === 0) {
    const media = recordedMedia(tsPath, program);
    if (!media.video) return videolessPlan(recording, ts, media.audio, program);
  }
  if (encoded.length === 0 && ts === null && mmts === null) return null;
  /*
   * TS で送る 4K の局の録画は、拡張子では分からないので PMT を読む。MPEG-2 の TS としては出さず (画面の MPEG-2 のデコーダは
   * HEVC をデコードできない)、エンコード済みが無ければ 4K の局の元の録画 (`.mmts`) と同じ形式を出す
   */
  const broadcast =
    tsPath === null ? "mpeg2" : recordedBroadcast(tsPath, program);
  const hevcTs = ts !== null && broadcast === "hevc" && encoded.length === 0;

  const axis = encoded.length > 0 ? "encoded" : "ts";
  const skip = axis === "encoded" ? (recording.encode_skip ?? 0) : 0;
  const known = encoded.filter((file) => file.codec !== null);

  const offers: PlayOffer[] = [];
  for (const file of encoded) {
    // 中身を読めなければ、置き場の名前で (`… [H265].mkv`。`encodedPath` の逆)
    const named = encodedCodec(file.path);
    const codec: PlayCodec = file.codec ?? (named === "mpeg2" ? "av1" : named);
    const codecs =
      file.media.video === null
        ? undefined
        : file.media.audio === null
          ? file.media.video
          : `${file.media.video},${file.media.audio}`;
    offers.push({
      codec,
      way: "file",
      source: file.source,
      ...(codecs === undefined ? {} : { codecs }),
    });
  }
  /*
   * H.265 は詰め替えだけ (エンコード済みの H.265 があるときだけ)。その場の変換では H.265 を作らない。
   * ブラウザの H.265 は端末しだいで、AV1 か H.264 に変換すれば足りる (docs/encode.md「録画の H.265 は GPU でだけエンコードする」)
   */
  const hevc = known.find((file) => file.codec === "hevc");
  if (hevc !== undefined) {
    offers.push({
      codec: "hevc",
      way: "stream",
      codecs: `${hevc.media.video},${streamAudio("hevc")}`,
    });
  }
  /*
   * 4K の局の元の録画は、放送の HEVC と AAC の詰め替え (ライブの 4K の局の「放送のまま」と同じ。`broadcastHevc`)。
   * TS で送る 4K の局の録画は、ffmpeg で映像を写して音声を AAC にする (`tsTranscodeArgs`)
   */
  if (mmts !== null || hevcTs) {
    offers.push({
      codec: "hevc",
      way: "stream",
      codecs:
        /codecs="([^"]+)"/.exec(broadcastHevc(mmts?.video ?? null))?.[1] ?? "",
    });
  }
  for (const codec of ["h264", "av1"] as const) {
    const same = known.find((file) => file.codec === codec);
    if (same !== undefined) {
      offers.push({
        codec,
        way: "stream",
        codecs: `${same.media.video},${streamAudio(codec)}`,
      });
    } else if (
      known.length > 0 ||
      (encoded.length === 0 && (ts !== null || mmts !== null))
    ) {
      offers.push({ codec, way: "stream", codecs: transcodedCodecs(codec) });
    }
  }
  /*
   * MPEG-2 は元の TS の時刻をそのまま運ぶので、物差しに乗せられるときだけ。v2.37 までに CM を切ったものは
   * 途中が詰まっていて合わない。捨てた先頭を覚えていない古い録画も合わせようがない
   */
  if (
    ts !== null &&
    broadcast === "mpeg2" &&
    recording.cm_kept === null &&
    (axis === "ts" || recording.encode_skip !== null)
  ) {
    offers.push({ codec: "mpeg2", way: "raw" });
  }

  const all = audioTracks(parseAudios(recording));
  // 4K の局の元の録画で選べるのは、ライブの 4K の局と同じ音声だけ (`live.uhdTracks`)
  const tracks = mmts === null ? all : uhdTracks(all, false);
  const audios: PlayAudio[] =
    axis === "encoded"
      ? (encoded[0]?.media.audios ?? []).map((label, index) => ({
          id: String(index),
          label,
        }))
      : tracks.map((track) => ({ id: track.id, label: track.label }));
  const duration =
    axis === "encoded"
      ? // エンコードし終えた行の `duration_ms` は出来上がりの長さ (先頭を捨てたあと) なので、skip は引かない
        (encoded[0]?.media.duration ?? recordedSec(recording))
      : (ts?.duration ?? mmts?.duration ?? recordedSec(recording));

  return {
    info: {
      duration,
      axis,
      audios,
      offers,
      // 放送のままが HEVC の録画 (4K の局) だけ。自動の順で MPEG-2 の場所に HEVC を入れる (`ts/playback.ts` の `pickOffer`)
      ...(mmts === null && !hevcTs ? {} : { broadcast: "hevc" as const }),
      // 物差しの時刻を元の TS の時刻に戻すための情報。エンコードしたものの物差しのときだけ (`rulerOf` と同じ中身)
      ...(axis === "encoded"
        ? { ruler: { kept: recording.cm_kept, skip } }
        : {}),
    },
    encoded,
    /*
     * エンコードしたものの物差しで TS から変換するのは、TS の時刻を物差しに乗せられるときだけ (MPEG-2 と同じ条件)。
     * v2.37 までに CM を切ったものと、捨てた先頭を覚えていない古い録画は、字幕・チャプター・続きの位置とずれる
     */
    ts:
      axis === "ts" ||
      (recording.cm_kept === null && recording.encode_skip !== null)
        ? ts
        : null,
    mmts,
    skip,
    tracks,
    program,
    broadcast,
    silent: false,
  };
}

/**
 * **映像の無い録画 (ラジオ・データ放送の局) の決めたこと** (`playbackPlan`)。物差しは元の TS で、出せるのは音声だけの fMP4 1 つ
 * (`VIDEOLESS_OFFER`)。画面は段を動かさない (`info.video` が false)。
 * 音声のある録画は TS の音声で、尺は最後の音声の PES まで (`probeTs`)。読めなければ null。
 * 音声も無い録画 (データ放送だけの局) は無音で (`silent`)、尺は録れた長さ (`recordedSec`)。データ放送の時刻は放送の時計で
 * 録画の先頭から数えてある (`recorded-bml.ts`) ので、TS の PES が無くても合う
 */
function videolessPlan(
  recording: Recording,
  ts: TsFile | null,
  audio: boolean,
  program: number,
): PlaybackPlan | null {
  if (audio && ts === null) return null;
  const tracks = audio ? audioTracks(parseAudios(recording)) : [];
  return {
    info: {
      duration: (audio ? ts?.duration : null) ?? recordedSec(recording),
      axis: "ts",
      audios: tracks.map((track) => ({ id: track.id, label: track.label })),
      offers: [VIDEOLESS_OFFER],
      video: false,
    },
    encoded: [],
    ts: audio ? ts : null,
    mmts: null,
    skip: 0,
    tracks,
    program,
    broadcast: "mpeg2",
    silent: !audio,
  };
}

/** 失敗の理由だけ出させる (`transcodeBody` がログへ回す) */
const QUIET = ["-hide_banner", "-nostats", "-loglevel", "error"];

/** 詰め替えと変換で共通の出力。時刻はそのまま書かせる (`copyArgs` の説明) */
const FMP4_OUT = [
  "-f",
  "mp4",
  "-movflags",
  "+empty_moov+default_base_moof+frag_discont+negative_cts_offsets",
  // 1 秒ずつ。キーフレームごと (数秒) だと、最初の映像が出るまでそのぶん待つ
  "-frag_duration",
  "1000000",
  "pipe:1",
];

/**
 * 変換の出力 (`FMP4_OUT`)。`delay` なら moov を最初の塊のあとに書く (`delay_moov`)。映像を写すとき (`tsTranscodeArgs`) と、
 * SPS・PPS を extradata に出さないエンコーダ (V4L2 M2M。`hwenc.lacksExtradata`) のとき
 */
function fmp4Out(delay: boolean): string[] {
  return delay
    ? FMP4_OUT.map((flag) =>
        flag.startsWith("+empty_moov") ? `${flag}+delay_moov` : flag,
      )
    : FMP4_OUT;
}

/**
 * **エンコード済みを詰め替える引数** (映像は写すだけ。音声は H.264・H.265 なら AAC、AV1 なら Opus。`streamAudio`)。
 * H.265 は `hvc1` と名乗らせる。mp4 の muxer の既定は `hev1` で、Safari は `hev1` を受け取らない。
 * `hvc1` は「パラメータセットは入れ物の先頭に」の印で、GPU のエンコーダがキーフレームごとに中にも
 * 書いているものはそのまま残るが、ブラウザはそれで拒否しない前提 (実機では見ていない)。
 * `audio` は入れ物の中の何本目の音声か (主・副で分けてエンコードしてある。`encoder.ts`)。
 *
 * ## 位置はファイルの時刻のまま出す
 *
 * - `-ss` を `-i` の前に置く。映像は写すので、`from` の手前のキーフレームから始まる。
 *   そのキーフレームから始められなければ (印の付いた P のコマ)、呼ぶ側が `from` を手前の始められるキーフレームに寄せてから渡し、
 *   出した fMP4 の sync の印も直す (`clean-start.ts` の `cleanFrom`、`ts/fmp4-marks.ts`)。手前に無ければ変換する (`missingStart`)
 * - `-copyts` で入力の時刻を出力まで運ぶ
 * - mp4 の muxer は既定で先頭を 0 に詰め直す。`frag_discont` で塊の時刻 (tfdt) を
 *   そのまま書かせ、`negative_cts_offsets` で B フレームのぶんを編集リストに逃がさせない
 *   (逃がすと先頭がずれる。ブラウザの MSE は編集リストを当てにできない)
 * - 先頭 (`from` = 0) だけは AAC の前置きと B フレームのぶん時刻が負になり、そのままでは
 *   tfdt が壊れる (負の数が符号なしで書かれる)。`make_non_negative` で全体を揃って
 *   ずらす。ずれは数十 ms (手元で試して 0.067 秒) で、映像と音声の間は崩れない
 *
 * 手元の ffmpeg (9.x の開発ビルド) で試した tfdt (秒、映像・音声の順) は次のとおり。
 *
 *     -ss 10   8.342 (キーフレーム)   9.979 (AAC の前置きぶん手前)
 *     -ss 30  25.025               …
 *     -ss 0    0.067                0.046
 *
 * 音声の無い入れ物でも失敗しないよう `?` を付ける
 */
export function copyArgs(
  path: string,
  from: number,
  audio: number,
  codec: HwCodec,
): string[] {
  return [
    ...QUIET,
    ...(from > 0 ? ["-ss", from.toFixed(3)] : []),
    "-copyts",
    ...recordingInput(path),
    "-map",
    "0:v:0",
    "-map",
    `0:a:${audio}?`,
    "-c:v",
    "copy",
    ...(codec === "hevc" ? ["-tag:v", "hvc1"] : []),
    // モノラル (デュアルモノを分けたもの) も両耳へ。エンコード方法はライブと同じ (`live.audioArgs`)
    ...audioArgs(codec === "av1" ? "av1" : "h264"),
    "-avoid_negative_ts",
    "make_non_negative",
    ...FMP4_OUT,
  ];
}

/**
 * **エンコード済みを別のコーデックに変換する引数。** 飛び方と時刻の運び方は詰め替え (`copyArgs`) と同じ。
 * 映像のエンコード方法はライブと同じ (`live.videoArgs`)。インタレ解除は済んでいるので挟まない。
 * `rung` は回線に合わせて下げた段 (`#lib/rungs.ts`)。段を下げるなら、エンコード済みと同じコーデックにも変換する。
 * `fps` は元のコマ数 (`MediaFile.fps`)。段を下げるとき、30 コマ以下ならそのままのコマ数で縮める。
 * `anywhere` なら、IRAP (IDR) でないコマから読んでもデコーダにコマを出させる (`-flags2 +showall`。`missingStart`)。
 * 付けないと、ffmpeg の H.265 のデコーダは参照するフレームが無いコマを捨て続け、先頭のほかに IRAP の無い録画では
 * 映像が 1 コマも出ない。参照するフレームが揃うまでのコマは崩れて出る
 */
export function fileTranscodeArgs(
  path: string,
  from: number,
  audio: number,
  codec: LiveCodec,
  hw: LiveHw | null,
  rung: Rung = 0,
  fps: number | null = null,
  hlg = false,
  anywhere = false,
): string[] {
  // HLG (4K の局の録画を AV1・H.265 にしたもの) は、縮めて SDR に直す (ライブの 4K の局と同じ)
  const video = hlg
    ? uhdVideoArgs(codec, hw, rung, false)
    : videoArgs(codec, hw, false, rung, fps);
  return [
    ...QUIET,
    ...video.input,
    ...(anywhere ? ["-flags2", "+showall"] : []),
    ...(from > 0 ? ["-ss", from.toFixed(3)] : []),
    "-copyts",
    ...recordingInput(path),
    "-map",
    "0:v:0",
    "-map",
    `0:a:${audio}?`,
    ...(video.filter === "" ? [] : ["-vf", video.filter]),
    ...video.encoder,
    // 時刻を入力のまま運ぶ (`-copyts`)。既定 (mp4 は cfr) にコマを揃え直させない
    "-fps_mode",
    "passthrough",
    ...audioArgs(codec, rung),
    "-avoid_negative_ts",
    "make_non_negative",
    ...fmp4Out(lacksExtradata(hw?.way)),
  ];
}

/**
 * ffmpeg が `-copyts` で出す PTS (秒)。**一周の手前 60 秒に入っていると、負の数にされる。**
 *
 * libavformat の `update_wrap_reference` は、最初に読んだ時刻 `ref` が一周の手前 60 秒より前なら、
 * `ref` の 60 秒前より小さい時刻に一周ぶん足す (一周をまたいだあとも増え続ける)。手前 60 秒に
 * 入っていれば、`ref` の 60 秒前より大きい時刻から一周ぶん引く (今の時刻が負になる)
 */
export function presented(pts: number): number {
  return (pts >= WRAP - 60 * CLOCK ? pts - WRAP : pts) / CLOCK;
}

/**
 * **TS から変換するときの `-output_ts_offset`。** 流し込む最初の映像の PES の PTS (`pts`) が、物差しで
 * `at` 秒になるように。ffmpeg は `-copyts` で入力の時刻 (`presented`) をそのまま運ぶので、差を足せば
 * 出力が物差しの時刻になる。一周をまたいでも ffmpeg が増え続ける数にしてくれる。
 *
 * **`-fps_mode passthrough` が要る。** 既定 (mp4 は cfr) は時刻が負のコマを捨てるので、一周の手前 60 秒から
 * 流し込むと (`presented` が負) 映像がまるごと消えた。`-t` を出力に置くと `-copyts` の絶対時刻で数えるので
 * 置かない。
 *
 * ffmpeg 9.0.2 で、120 秒の MPEG-2 の TS (先頭の PTS が 1000 秒・一周の 30 秒前・40 秒前の 3 本) を
 * 途中から標準入力へ流して測った最初の tfdt (物差しの時刻からの差) は次のとおり。
 *
 *     要求した位置   映像 (次のキーフレームから)   音声 (映像より先に多重化されている)
 *     20 秒        +0.39〜+0.40 秒             -0.43 秒
 *     70 秒        +0.56〜+0.57 秒             -0.09 秒
 *
 * 3 本とも同じ (差は 1 コマ未満)。一周をまたぐところも隙間なく続いた。`-copyts` を付けずに
 * `-output_ts_offset <物差しの時刻>` だけにすると、映像も音声も 65 ms ずれた (流し込んだ位置で変わる)
 */
export function tsOffset(pts: number, at: number): number {
  return at - presented(pts);
}

/**
 * **元の TS を変換する引数。** TS は標準入力から (飛び先から流し込む)。
 *
 * 局と音声は名指しする (`0:p:<局>`。理屈はライブと同じ)。音声は途中から流し込むと探りの間に
 * 見つからないことがあるので `?` を付ける。デュアルモノは選んだ側を両耳へ
 * (`live.encodeArgs` と同じ)。映像のエンコード方法とインタレ解除もライブと同じ (`live.videoArgs`)
 *
 * TS で送る 4K の局の録画 (`broadcast` が `hevc`) は、ライブの TS で送る 4K の局と同じく、`hevc` なら映像を写し (`-c:v copy -tag:v hvc1`)、
 * ほかのコーデックなら縮めて SDR にする (`live.uhdVideoArgs`。段 0 の `hevc` だけが写す。段を下げた H.265 は呼ぶ側が選ばない)
 *
 * @param offset `tsOffset`
 * @param rung 回線に合わせて下げた段 (`#lib/rungs.ts`)
 * @param broadcast 録画の放送のコーデック (`recorded-broadcast.ts`)
 */
export function tsTranscodeArgs(
  program: number,
  audio: AudioTrack,
  codec: LiveCodec,
  hw: LiveHw | null,
  offset: number,
  rung: Rung = 0,
  broadcast: BroadcastCodec = "mpeg2",
): string[] {
  const copy = broadcast === "hevc" && codec === "hevc" && rung === 0;
  const video = copy
    ? HEVC_COPY
    : broadcast === "hevc"
      ? uhdVideoArgs(codec, hw, rung, false)
      : videoArgs(codec, hw, true, rung);
  const from = programSpec(program);
  return [
    ...QUIET,
    ...video.input,
    "-copyts",
    "-f",
    "mpegts",
    "-i",
    "pipe:0",
    "-map",
    `${from}:v:0`,
    "-map",
    `${from}:a:${audio.stream}?`,
    ...(video.filter === "" ? [] : ["-vf", video.filter]),
    ...video.encoder,
    /*
     * 時刻を詰め直させない (`tsOffset` の説明)。既定 (mp4 は cfr) だと負の時刻のコマを捨てる。
     * ライブのようにコマ数の上限 (`-fpsmax`) は付けられない。passthrough と一緒だと ffmpeg が
     * 「矛盾している」というエラーで終了し、変換が始まらない。探りは既定の大きさなのでコマ数を読み違えない。
     * 映像を写すときはエンコーダが無いので付けない
     */
    ...(copy ? [] : ["-fps_mode", "passthrough"]),
    ...panArgs(audio),
    ...audioArgs(codec, rung),
    "-output_ts_offset",
    offset.toFixed(6),
    // 先頭から観るときだけ、AAC の前置きのぶん負になる (`copyArgs` の説明)
    "-avoid_negative_ts",
    "make_non_negative",
    /*
     * 映像を写すときは、moov を最初の映像のパケットを見てから書く (ライブの `HEVC_COPY_PROBE` と同じ理由)。
     * 飛び先から流し込むので、探りの間に VPS・SPS・PPS を読み切れないことがある (推定)
     */
    ...fmp4Out(copy || lacksExtradata(hw?.way)),
  ];
}

/**
 * **4K の局の元の録画を変換する引数。** 入力は denpa が物差しの時刻で詰め替えた fMP4 (`mmts.mmtsFmp4`。標準入力から)。
 * `-copyts` で時刻をそのまま運ぶ。映像は縮めて SDR に直す (ライブの 4K の局と同じ `live.uhdVideoArgs`)。
 * 局は 1 つ、音声は 1 本 (MPT の最初の音声のアセット) なので名指ししない。デュアルモノは選んだ側 (`audio`) を両耳へ
 */
export function mmtsTranscodeArgs(
  codec: LiveCodec,
  hw: LiveHw | null,
  rung: Rung = 0,
  audio: AudioTrack | null = null,
): string[] {
  const video = uhdVideoArgs(codec, hw, rung, false);
  return [
    ...QUIET,
    ...video.input,
    "-copyts",
    "-f",
    "mp4",
    "-i",
    "pipe:0",
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-vf",
    video.filter,
    ...video.encoder,
    // 時刻を詰め直させない (`tsTranscodeArgs` と同じ)
    "-fps_mode",
    "passthrough",
    ...(audio === null ? [] : panArgs(audio)),
    ...audioArgs(codec, rung),
    "-avoid_negative_ts",
    "make_non_negative",
    ...fmp4Out(lacksExtradata(hw?.way)),
  ];
}

/**
 * **音声だけの引数** (`?codec=audio`。段 3 でも回線が足りないときの最後の手)。映像は出さず、音声を AAC の 96k
 * (段を下げたときと同じ。`live.audioArgs`) にして fMP4 で流す。飛び方と時刻の運び方は映像のあるときと同じなので、
 * 映像に戻すときも同じ物差しのまま続けられる。`source` はエンコード済み (`path` と入れ物の中の何本目か)、
 * 元の TS (局と音声・`tsOffset`。TS は標準入力から)、4K の局の元の録画を詰め替えた fMP4 の音声 (`fmp4`)、
 * 映像も音声も無い録画の無音 (`silent` 秒。時刻は `offset` から) のどれか
 */
export function audioOnlyArgs(
  source:
    | { path: string; from: number; audio: number }
    | { program: number; audio: AudioTrack; offset: number }
    | { fmp4: AudioTrack }
    | { silent: number; offset: number },
): string[] {
  const input =
    "fmp4" in source
      ? // 4K の局の元の録画を詰め替えた fMP4 (`mmtsTranscodeArgs` と同じ。時刻は物差しのまま)
        [
          ...["-copyts", "-f", "mp4", "-i", "pipe:0", "-map", "0:a:0?"],
          ...panArgs(source.fmp4),
        ]
      : "silent" in source
        ? // 映像も音声も無い録画 (データ放送だけの局)。物差しの残りの長さの無音
          [
            "-f",
            "lavfi",
            "-t",
            source.silent.toFixed(3),
            "-i",
            SILENCE,
            "-map",
            "0:a",
          ]
        : "path" in source
          ? [
              ...(source.from > 0 ? ["-ss", source.from.toFixed(3)] : []),
              "-copyts",
              ...recordingInput(source.path),
              "-map",
              `0:a:${source.audio}?`,
            ]
          : [
              "-copyts",
              "-f",
              "mpegts",
              "-i",
              "pipe:0",
              "-map",
              `${programSpec(source.program)}:a:${source.audio.stream}?`,
              ...panArgs(source.audio),
            ];
  return [
    ...QUIET,
    ...input,
    "-vn",
    ...audioArgs("h264", LOWEST_RUNG),
    ...("offset" in source
      ? ["-output_ts_offset", source.offset.toFixed(6)]
      : []),
    "-avoid_negative_ts",
    "make_non_negative",
    ...FMP4_OUT,
  ];
}

/**
 * **録画ファイルの音声だけ** (`GET /api/recordings/<id>/file?audio=only`。スマートスピーカーへの Cast など)。
 * 元がどれ (元の TS・4K の局の元の録画・AV1・H.265・H.264) でも同じ形式で出せるよう、主音声を AAC 192k に再エンコードして ADTS で流す。
 * 4K の局の元の録画 (`.mmts`) は ffmpeg が読めないので、denpa が詰め替えた fMP4 を標準入力へ流す (`audioResponse` と同じ)。
 * 読めなければ null。本文は `transcodeBody` で作る。止まった ffmpeg・読まれなくなった応答は、観る画面の変換と同じく止める。
 * 音声だけなので、その場で変換する本数の枠は使わない (`audioResponse` と同じ理由)
 */
export async function fileAudioBody(
  path: string,
  serviceId: number,
  idle?: { limit: number; every: number },
): Promise<ReadableStream<Uint8Array> | null> {
  const output = ["-vn", "-c:a", "aac", "-b:a", "192k", "-f", "adts", "pipe:1"];
  let attempt: Attempt;
  if (recordedTransport(path) === "tlv") {
    const mmts = await probeMmtsFile(path, serviceId);
    if (mmts === null) return null;
    attempt = {
      argv: [
        config.ffmpeg,
        ...QUIET,
        ...["-f", "mp4", "-i", "pipe:0", "-map", "0:a:0"],
        ...output,
      ],
      input: () => mmtsFmp4(mmts, serviceId, 0),
    };
  } else {
    attempt = {
      argv: [
        config.ffmpeg,
        ...QUIET,
        ...recordingInput(path),
        "-map",
        "0:a:0",
        ...output,
      ],
    };
  }
  return transcodeBody(
    [attempt],
    `[audio] 音声だけの取り出し ${path}`,
    () => undefined,
    idle,
  );
}

/** 読まれずに詰まった ffmpeg を止めるまで (ms) */
const IDLE_LIMIT = 5 * 60_000;
/** 詰まりを見る間隔 (ms) */
const IDLE_CHECK = 30_000;

/** ffmpeg を 1 回起こすぶん */
interface Attempt {
  argv: string[];
  /** 標準入力へ流し込むもの (元の TS か、4K の局の録画を詰め替えた fMP4)。起こすたびに読み直す */
  input?: () => ReadableStream<Uint8Array>;
  /**
   * 前の手が 1 バイトも出せずに終了し、これで出せたときに呼ぶ (GPU のせいだったと覚える)。
   * 渡すのは終了した前の手の標準エラーの全文 (理由で覚えるかを決める。`hwenc.nvencBusy`)
   */
  blame?: (failed: string) => void;
  /**
   * これが 1 バイトも出せずに終了し、次の手も無いときに呼ぶ (標準エラーの全文を渡す)。ソフトウェアに切り替えられない GPU
   * (段を下げた AV1・H.265) が、失敗した方式を覚えるのに使う (`withFallback`)
   */
  gaveUp?: (failed: string) => void;
  /** 前の手に替えて起こすときに呼ぶ (数えた場所をソフトウェアへ移す。`withFallback`) */
  started?: () => void;
  /**
   * 前の手に替えて始めてよいか。偽なら始めず、前の手の `gaveUp` を呼んで止める。段を下げた AV1・H.265 を
   * ソフトウェアで始める前に、CPU の残りと録画のエンコードを先にするかを見る (`withFallback`)
   */
  gate?: () => boolean;
}

/**
 * **ffmpeg の出力を応答の本文にする。** 録画をその場で変換・詰め替えして HTTP で流すものは全部これを通す
 * (録画ファイルの音声だけ `fileAudioBody` も)。
 *
 * - 読まれたぶんしか読み出さない。相手が読まなければ出力が詰まり、ffmpeg も止まる
 * - 1 バイトも出さずに終了したら、次の手 (GPU → ソフトウェア) で起こし直す。次で出せたら、失敗した手の標準エラーを添えて `blame` を呼ぶ
 * - `IDLE_LIMIT` のあいだ読まれなければ止める。閉じられた・読み切った・落ちたときも止める
 * - **読みに来て ffmpeg が出すのを待っている間は、「読まれない」ではなく「ffmpeg が出さない」として数える。**
 *   上限は同じ `IDLE_LIMIT`。分けないと、出だしの遅い ffmpeg を待っている相手を「読まれない」(`idle`) で切ってしまう。
 *   何も出さずに固まった ffmpeg は、相手が切らなくても止める (枠を持ったまま残さない)
 * - 止めたら `done` を呼ぶ (枠を返す)
 * - `pace` があれば、読みに来た時刻と出したものを渡す (送り出しの具合。`server/pace.ts`)
 * - `stop` が中断されたら止める (同じ観る画面が別の位置をリクエストし直し、枠を譲らせた。`transcode.yieldTranscodes`)
 */
export function transcodeBody(
  attempts: Attempt[],
  what: string,
  done: () => void,
  idle = { limit: IDLE_LIMIT, every: IDLE_CHECK },
  pace: StreamPace | null = null,
  stop: AbortSignal | null = null,
  ready: Promise<void> | null = null,
): ReadableStream<Uint8Array> {
  let index = 0;
  let proc: ReturnType<typeof spawnAttempt> | null = null;
  let sent = false;
  /** 1 つ前の手が失敗したときの標準エラー (`Attempt.blame` に渡す) */
  let failed = "";
  let finished = false;
  let lastRead = Date.now();
  /** 読みに来て ffmpeg が出すのを待ちはじめた時刻。待っていなければ null */
  let waitingSince: number | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const finish = () => {
    if (finished) return;
    finished = true;
    if (timer !== null) clearInterval(timer);
    proc?.stop();
    done();
  };

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      /*
       * GPU で変換するなら、止めたエンコーダの測定が終わるのを待ってから起こす (`live.MEASURE_YIELD_WAIT` まで。ライブと同じ)。
       * 待っている間に閉じられたら起こさない
       */
      if (ready !== null)
        await Promise.race([ready, Bun.sleep(MEASURE_YIELD_WAIT)]);
      if (finished) return;
      // 待っている間に枠を譲らせた (`stop` が中断された)。あとから足す `abort` の受け手は呼ばれないので、ここで止める
      if (stop?.aborted === true) {
        finish();
        controller.error(new Error("yielded"));
        return;
      }
      // 起こせなければ (ffmpeg が無いなど) 枠を返してから断る。返さないと変換の枠が減ったままになる
      try {
        proc = spawnAttempt(attempts[0]!);
      } catch (error) {
        finish();
        throw error;
      }
      timer = setInterval(() => {
        const now = Date.now();
        // 待っている間は ffmpeg の側、待っていなければ相手の側を見る
        const stalled =
          waitingSince !== null && now - waitingSince >= idle.limit;
        const unread = waitingSince === null && now - lastRead >= idle.limit;
        if (!stalled && !unread) return;
        console.warn(
          stalled
            ? `${what}の ffmpeg が何も出さないので止めます`
            : `${what}が読まれないので止めます`,
        );
        finish();
        try {
          controller.error(new Error(stalled ? "stalled" : "idle"));
        } catch {
          // もう閉じている
        }
      }, idle.every);
      stop?.addEventListener(
        "abort",
        () => {
          console.log(
            `${what}を止めます (同じ観る画面が別の位置をリクエストし直しました)`,
          );
          finish();
          try {
            controller.error(new Error("yielded"));
          } catch {
            // もう閉じている
          }
        },
        { once: true },
      );
    },
    async pull(controller) {
      waitingSince = Date.now();
      pace?.ask(waitingSince);
      try {
        await fill(controller);
      } catch (error) {
        // エラーになったストリームに `cancel` は来ない。ここで枠を返し、ffmpeg を止める
        finish();
        throw error;
      } finally {
        waitingSince = null;
        lastRead = Date.now();
      }
    },
    cancel() {
      finish();
    },
  });

  /** ffmpeg の出力から 1 つ渡す (1 バイトも出さずに終了していたら次の手で起こし直す) */
  async function fill(
    controller: ReadableStreamDefaultController<Uint8Array>,
  ): Promise<void> {
    for (;;) {
      const current = proc;
      if (current === null || finished) return;
      const { done: ended, value } = await current.read();
      if (finished) return;
      if (!ended) {
        if (!sent && index > 0) attempts[index]?.blame?.(failed);
        sent = true;
        pace?.output(value);
        controller.enqueue(value);
        return;
      }
      const code = await current.exited;
      if (finished) return;
      if (code === 0) {
        finish();
        controller.close();
        return;
      }
      const why = await current.why();
      if (finished) return;
      if (
        !sent &&
        index + 1 < attempts.length &&
        attempts[index + 1]!.gate?.() !== false
      ) {
        console.warn(`${what}をやり直します (${code}): ${why}`);
        failed = await current.log();
        // 待っている間に接続が切れた。ここで次を起こすと、その ffmpeg は止められずに残る
        if (finished) return;
        index++;
        attempts[index]!.started?.();
        proc = spawnAttempt(attempts[index]!);
        continue;
      }
      console.warn(`${what}が止まりました (${code}): ${why}`);
      if (!sent) attempts[index]?.gaveUp?.(await current.log());
      finish();
      controller.error(new Error(`ffmpeg exited with ${code}`));
      return;
    }
  }
}

/** ffmpeg を起こして、標準入力へ流し込む (あれば) */
function spawnAttempt(attempt: Attempt) {
  const proc = Bun.spawn(attempt.argv, {
    stdin: attempt.input === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = new Response(proc.stderr).text().catch(() => "");
  // H.265 にエンコードしたものは `hev1` を `hvc1` にして渡す (`live.HEV1`)
  const out = (
    writesHev1(attempt.argv)
      ? proc.stdout.pipeThrough(hvc1Stream())
      : proc.stdout
  ).getReader();
  const source = attempt.input?.().getReader() ?? null;
  if (source !== null) {
    // 流し込み。**書けたことを待つ** (ffmpeg が詰まったら読むのも止まる)
    void (async () => {
      const writer = proc.stdin as import("bun").FileSink;
      try {
        for (;;) {
          const { done, value } = await source.read();
          if (done) break;
          await writer.write(value);
          await writer.flush();
        }
      } finally {
        endInput(proc);
        // ffmpeg が先に終了したときも、読みかけのファイルを閉じる
        source.cancel().catch(() => undefined);
      }
    })().catch(() => undefined);
  }
  return {
    read: () => out.read(),
    exited: proc.exited,
    why: async () => (await stderr).trim().split("\n").slice(-3).join(" / "),
    /** 標準エラーの全文。失敗した理由の行が最後の 3 行に入るとは限らない (`Attempt.blame`) */
    log: () => stderr,
    stop: () => {
      source?.cancel().catch(() => undefined);
      // SIGTERM では終わらない。ffmpeg は書きかけの出力を書き終えてから終わろうとするが、もう誰も読まないので
      // 満杯のパイプに書けるのを待ち続ける (#4064)。出力は捨てるので、後始末を待たずに終わらせる
      proc.kill("SIGKILL");
    },
  };
}

/** 物差しの `from` 秒を流すために、TS のどこから読むか (`ts/seek.ts`)。読めなければ null */
function seekFrom(ts: TsFile, skip: number, from: number) {
  return seekTs(
    reader(ts.path),
    ts.size,
    ts.head,
    Math.max(0, from + skip - LEAD),
  );
}

/** `?audio=` の、入れ物の中の何本目か (エンコード済みが元)。読めなければ 0 */
function audioIndex(asked: string | null): number {
  const n = Number(asked ?? 0);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

/** `?viewer=` (観る画面ごとに作る値)。英数字と `-`・`_` の 8〜64 文字でなければ null */
function viewerOf(asked: string | null): string | null {
  return asked !== null && /^[\w-]{8,64}$/.test(asked) ? asked : null;
}

/**
 * **`GET /api/recordings/<id>/stream` に答える。** `codec` は `h264` / `hevc` / `av1` / `mpeg2` / `audio`、`from` は物差しの秒、
 * `audio` は `playback` の `audios` の `id`。出せない形式は 404、枠が埋まっていれば 503。
 *
 * - `rung` (1〜3) は回線に合わせて下げた段 (`#lib/rungs.ts`)。エンコード済みと同じコーデックでも写さずに変換し、
 *   コーデックはサーバが `playable` から選ぶ (`live.rungCodec`)。H.265 のエンコード済みでも、GPU で出せれば H.265 のまま下げられる (エンコード済みはプログレッシブなので、ソフトウェアの x265 は使わない)。
 *   `mpeg2` では効かない (放送のまま流す)
 * - `codec=audio` は音声だけ (AAC 96k の fMP4。`audioOnlyArgs`)。段 3 でも足りないときの最後の手で、枠は使わない
 * - `offset` は `mpeg2` だけ。秒で探さずにそのバイト位置から流す (`rawResponse`)
 * - `clean=1` は、始めてよいコマから始まるものを求める印 (観る画面が WebKit で付ける。`ts/media-source.ts` の `wantsCleanStart`)。
 *   エンコード済みの詰め替えで、手前に始めてよいキーフレームが無いのに変換できないとき、印を直さずに詰め替えるのをやめ、
 *   `FAR` 秒手前までの始めてよいキーフレームから印を直して詰め替える。それも無く枠が埋まっていれば 503
 * - `viewer` は観る画面ごとに作る値。同じ録画と同じ値の前の変換 (`missingStart`) を止めて枠を譲らせる
 *
 * fMP4 の応答には、中身のコーデック (`CODEC_HEADER`)・段 (`RUNG_HEADER`)・送り出しの具合を読む id (`PACE_HEADER`) を付ける
 */
export async function streamResponse(
  recording: Recording,
  query: URLSearchParams,
  /** リクエストの `Range`。長さの決まっている元の TS (`codec=mpeg2`) だけで効く */
  range: string | null = null,
): Promise<Response> {
  const asked = query.get("codec");
  const codec: PlayCodec | "audio" | null =
    asked === "h264" ||
    asked === "hevc" ||
    asked === "av1" ||
    asked === "mpeg2" ||
    asked === "audio"
      ? asked
      : null;
  if (codec === null)
    error(400, "codec は h264 / hevc / av1 / mpeg2 / audio のどれかです");
  const fromRaw = Number(query.get("from") ?? 0);
  const from = Number.isFinite(fromRaw) ? Math.max(0, fromRaw) : 0;

  const plan = await playbackPlan(recording);
  if (plan === null) error(404, "再生できない形式です");
  // 変換の元。エンコード済み (中身を読めたもの) があればそれ、無ければ元の TS
  const source = plan.encoded.find((file) => file.codec !== null);
  const label = `[stream] 録画 ${recording.id} (${codec})`;
  // 映像の無い録画は、どの形式をリクエストされても音声だけ (`videolessPlan`)
  if (codec === "audio" || plan.info.video === false)
    return audioResponse(plan, source, from, query, label);
  if (codec === "mpeg2") {
    if (!plan.info.offers.some((o) => o.codec === "mpeg2"))
      error(404, "再生できない形式です");
    return rawResponse(plan, from, query.get("offset"), range);
  }

  // 段を下げないなら `offers` にあるものだけ。下げるなら、変換の元があればどの形式でもよい (コーデックはサーバが選ぶ)
  const rung = parseRung(query.get("rung"));
  const offered =
    rung === 0
      ? plan.info.offers.some((o) => o.codec === codec && o.way !== "file")
      : source !== undefined || plan.ts !== null || plan.mmts !== null;
  if (!offered) error(404, "再生できない形式です");

  // 4K の局の元の録画の H.265 は、放送の HEVC と AAC の詰め替え (エンコードしない。枠も使わない)
  if (plan.mmts !== null && codec === "hevc" && rung === 0)
    return mmtsPassthrough(plan.mmts, plan.program, from);

  // TS で送る 4K の局の元の録画の H.265 は、映像を写して音声を AAC にする (`tsTranscodeArgs`。エンコードしないので枠を使わない)
  if (
    source === undefined &&
    plan.broadcast === "hevc" &&
    plan.ts !== null &&
    codec === "hevc" &&
    rung === 0
  ) {
    const attempts = await tsAttempts(
      plan,
      from,
      pickTrack(plan.tracks, query.get("audio") ?? undefined),
      "hevc",
      0,
    );
    if (attempts === null) error(404, "再生できない形式です");
    const pace = new StreamPace(false);
    const opened = openPace(() => pace.read());
    return new Response(
      transcodeBody(attempts, `${label} の写し`, opened.close, undefined, pace),
      { headers: mp4Headers("hevc", 0, opened.id) },
    );
  }

  const same = plan.encoded.find((file) => file.codec === codec);
  if (same !== undefined && rung === 0) {
    let start = await cleanFrom(same.path, from);
    const audio = audioIndex(query.get("audio"));
    if (start.missing) {
      // 手前に始めてよいキーフレームが無い。詰め替えると WebKit が始められないので、同じコーデックに変換する (`missingStart`)
      const viewer = viewerOf(query.get("viewer"));
      const converted = missingStart(
        same,
        from,
        start.decodeFrom,
        audio,
        codec,
        label,
        viewer === null ? null : `${recording.id}:${viewer}`,
      );
      if (converted instanceof Response) return converted;
      const why =
        converted === "busy" ? "変換の枠が埋まっている" : "変換もできない";
      // 変換できない。始めてよいコマから始まるものを求められていれば、もっと手前の始めてよいキーフレームから詰め替える。
      // たどり直して読めなかった (`marks` が null) ときも、見つからなかったのと同じに扱う
      if (query.get("clean") === "1") {
        const far = await cleanFrom(same.path, from, FAR);
        if (!far.missing && far.marks !== null) {
          console.warn(
            `${label}: ${from.toFixed(3)} 秒の手前に始められるキーフレームが無く、${why}ので、${far.from.toFixed(3)} 秒から詰め替えます`,
          );
          start = far;
        } else if (converted === "busy") {
          console.warn(
            `${label}: ${from.toFixed(3)} 秒の手前 ${FAR} 秒に始められるキーフレームが無く、変換の枠も埋まっているので断ります`,
          );
          error(503, BUSY);
        }
      }
      if (start.missing)
        console.warn(
          `${label}: ${from.toFixed(3)} 秒の手前に始められるキーフレームが無く、${why}ので、印を直さずに詰め替えます`,
        );
    }
    const pace = new StreamPace(false);
    const opened = openPace(() => pace.read());
    const body = transcodeBody(
      [
        {
          argv: [
            config.ffmpeg,
            ...copyArgs(same.path, start.from, audio, codec),
          ],
        },
      ],
      `${label} の詰め替え`,
      opened.close,
      undefined,
      pace,
    );
    // 変換できずに詰め替えるときは、印を直さない。直すと始めてよいコマが 1 つも無くなり、どのブラウザも始められない
    const marks = start.missing ? null : start.marks;
    return new Response(
      marks === null
        ? body
        : body.pipeThrough(syncMarksStream(marks.codec, marks.lengthSize)),
      { headers: mp4Headers(codec, 0, opened.id) },
    );
  }
  // 段を下げないなら H.265 は詰め替えだけ (`playbackPlan`)。offers にあればファイルがあるので、ここには来ない
  if (codec === "hevc" && rung === 0) error(404, "再生できない形式です");

  /*
   * 段を下げるならコーデックはサーバが選ぶ。H.265・AV1 は、GPU があるか、その段をソフトウェアで間に合うと測ったとき (元が 1080i の TS のときだけ) に選ばれる (`live.rungCodec`)。
   * 4K の局 (元の録画か、HLG のエンコード済み) は H.265 にエンコードしない (`live.liveRungCodec`。ライブと同じ)。
   * 元の録画が TS で送る 4K の局のもの (`broadcast` が `hevc`) も同じ
   */
  const stated = parsePlayable(query.get("playable"));
  const playable = playableOr(stated, codec);
  const uhd =
    source === undefined ? plan.broadcast === "hevc" : source.media.hlg;
  const choice = { rung, stated };
  const output =
    rung === 0
      ? codec
      : uhd
        ? liveRungCodec(playable, "hevc", choice)
        : rungCodec(playable, source === undefined, choice);

  /*
   * **残りのある場所 (間に合う GPU → ソフトウェア) を選んで枠を取る** (`live.holdTranscode`)。どこにも無ければ 503 で断る。
   * 断るのはここだけで、読み出しの途中で GPU からソフトウェアに替わったときは、数えた場所を移して続ける (もう 200 を返している)
   */
  const interlaced = source === undefined && !uhd;
  const held = holdTranscode(output, rung, interlaced, stated);
  if (held === null) error(503, BUSY);
  const pace = new StreamPace(true);
  const opened = openPace(() => pace.read());
  const release = () => {
    held.release();
    opened.close();
  };
  let attempts: Attempt[] | null;
  try {
    attempts =
      source !== undefined
        ? fileAttempts(
            source,
            from,
            audioIndex(query.get("audio")),
            output,
            rung,
            false,
            held,
            stated,
          )
        : plan.mmts !== null
          ? mmtsAttempts(
              plan.mmts,
              plan.program,
              from,
              pickTrack(plan.tracks, query.get("audio") ?? undefined),
              output,
              rung,
              held,
              stated,
            )
          : await tsAttempts(
              plan,
              from,
              pickTrack(plan.tracks, query.get("audio") ?? undefined),
              output,
              rung,
              held,
              stated,
            );
  } catch (failure) {
    // TS を読めなかった (消されたなど)。取った枠は返す
    release();
    throw failure;
  }
  if (attempts === null) {
    release();
    error(404, "再生できない形式です");
  }
  return new Response(
    transcodeBody(
      attempts,
      `${label} の変換`,
      release,
      undefined,
      pace,
      null,
      held.settled,
    ),
    { headers: mp4Headers(output, rung, opened.id) },
  );
}

/** fMP4 の応答ヘッダ。中身のコーデック・段・送り出しの具合を読む id (`#lib/ts/playback.ts`) */
function mp4Headers(
  codec: LiveCodec | "audio",
  rung: Rung,
  pace: string,
): Record<string, string> {
  return {
    "Content-Type": codec === "audio" ? "audio/mp4" : "video/mp4",
    "Cache-Control": "no-store",
    [CODEC_HEADER]: codec,
    [RUNG_HEADER]: String(rung),
    [PACE_HEADER]: pace,
  };
}

/**
 * 音声だけ (`?codec=audio`。`audioOnlyArgs`)。**その場で変換する本数の枠は使わない。** 枠は映像のデコードとエンコードで
 * CPU (GPU) を食い潰さないためのもので、音声だけなら映像はデコードもエンコードもしない (`-vn`)。AAC 96k のエンコードは
 * 映像のエンコードと比べてずっと軽い (本数ごとの重さは測っていない)。録画ファイルの `?audio=only` とライブの `?audio=only` も
 * 数えていないので、同じ扱いにする。上限の設定は足さない
 */
async function audioResponse(
  plan: PlaybackPlan,
  source: EncodedFile | undefined,
  from: number,
  query: URLSearchParams,
  label: string,
): Promise<Response> {
  let attempt: Attempt | null = null;
  if (plan.silent) {
    // 映像も音声も無い録画 (データ放送だけの局)。`from` から尺の終わりまでの無音
    const left = plan.info.duration - from;
    if (left > 0)
      attempt = {
        argv: [config.ffmpeg, ...audioOnlyArgs({ silent: left, offset: from })],
      };
  } else if (source !== undefined) {
    attempt = {
      argv: [
        config.ffmpeg,
        ...audioOnlyArgs({
          path: source.path,
          from,
          audio: audioIndex(query.get("audio")),
        }),
      ],
    };
  } else if (plan.mmts !== null) {
    const mmts = plan.mmts;
    const track = pickTrack(plan.tracks, query.get("audio") ?? undefined);
    attempt = {
      argv: [config.ffmpeg, ...audioOnlyArgs({ fmp4: track })],
      input: () => mmtsFmp4(mmts, plan.program, mmtsOffset(mmts, from)),
    };
  } else if (plan.ts !== null) {
    const ts = plan.ts;
    const mark = await seekFrom(ts, plan.skip, from);
    if (mark !== null) {
      attempt = {
        argv: [
          config.ffmpeg,
          ...audioOnlyArgs({
            program: plan.program,
            audio: pickTrack(plan.tracks, query.get("audio") ?? undefined),
            offset: tsOffset(
              mark.pts,
              sinceHead(mark.pts, ts.head) - plan.skip,
            ),
          }),
        ],
        input: () => recordingStream(ts.path, mark.at),
      };
    }
  }
  if (attempt === null) error(404, "再生できない形式です");
  const pace = new StreamPace(false);
  const opened = openPace(() => pace.read());
  return new Response(
    transcodeBody(
      [attempt],
      `${label} の音声だけ`,
      opened.close,
      undefined,
      pace,
    ),
    { headers: mp4Headers("audio", 0, opened.id) },
  );
}

/**
 * GPU でエンコードできるなら GPU、駄目ならソフトウェア。GPU が 1 バイトも出せずに失敗したら覚える。
 * NVENC の同時に開ける数を超えただけなら覚えない (`live.blameLiveHw`)。
 *
 * **ソフトウェアで送ってはいけないもの** (`live.softwareFor`。流せると測っていない段を下げた AV1・H.265、AV1 を再生できる端末への H.265) は
 * ソフトウェアに切り替えない。GPU が失敗したらそこで止め、失敗した方式を記録する (`gaveUp`)。ソフトウェアで送ってよい段を下げた AV1・H.265 も、
 * 切り替えるときに CPU の残りが無いか録画のエンコードを先にしていれば同じく止める (`gate`。自分の枠は残りに数えない)。
 * 画面が同じ段をリクエストし直すと、覚えている間は次のコーデックになる (`live.rungCodec`)
 *
 * `slot` は取った変換の枠 (`live.holdTranscode`)。枠を取ったときに選んだ場所を先に試し、使えなければ選び直して、数えた場所を移す。
 * ソフトウェアに替えて起こすときも移す (上限を超えてもよい。もう 200 を返している)
 */
export function withFallback(
  codec: LiveCodec,
  interlaced: boolean,
  build: (hw: LiveHw | null) => Attempt,
  rung: Rung,
  slot: Slot | null,
  /** 端末が送ってきた再生できるコーデック (`?playable=`)。送っていなければ null */
  playable: readonly LiveCodec[] | null,
): Attempt[] {
  const software = softwareFor(codec, rung, interlaced, playable);
  const form = { codec, rung, interlaced };
  const hw =
    slot?.place === CPU && software
      ? null
      : slot !== null && slot.hw !== null
        ? slot.hw.full && !interlaced
          ? { ...slot.hw, full: false }
          : slot.hw
        : pickLiveHw(codec, interlaced);
  slot?.move(hw, form);
  if (hw === null) return [build(null)];
  const blame = (failed: string) => {
    blameLiveHw(codec, hw, nvencBusy(failed));
  };
  if (!software) return [{ ...build(hw), gaveUp: blame }];
  const fresh = codec === "hevc" || (codec === "av1" && rung !== 0);
  return [
    fresh ? { ...build(hw), gaveUp: blame } : build(hw),
    {
      ...build(null),
      blame,
      started: () => slot?.move(null, form),
      ...(fresh
        ? {
            gate: () =>
              !queuePressure() &&
              transcodeRoom(
                CPU,
                { ...form, use: "transcode" },
                slot === null || slot.own === null ? [] : [slot.own],
              ) > 0,
          }
        : {}),
    },
  ];
}

/**
 * **手前に始めてよいキーフレームが無い録画を、その位置から同じコーデックに変換して送る** (`cleanFrom` の `missing`)。
 * 詰め替えると、送る中に始めてよいコマが無く、WebKit は目標の手前の印の付いた P のコマからデコーダに渡して
 * MEDIA_ERR_DECODE になる (#2884)。変換すれば先頭は IDR になる。
 * 読み始めるのは `decodeFrom` (`CleanStart` の説明)。IRAP でないコマから読むので、デコーダにコマを出させる (`fileTranscodeArgs` の `anywhere`)。
 *
 * - `owner` (録画と観る画面。`?viewer=`) が同じ前の変換は、先に止めて枠を譲らせる (`transcode.yieldTranscodes`)。
 *   観る画面は飛ぶたびにリクエストし直すので、前の変換は要らない。止めないと、シークを続けて押したぶん枠が埋まる
 * - 変換できない (HLG の H.265 は、縮めて H.265 にする変換が無い (`live.uhdVideoArgs`)。または H.265 をエンコードできる GPU が無い。エンコード済みの録画はプログレッシブなので、ソフトウェアの x265 は使わない) なら `"encoder"`、変換の枠が埋まっていれば `"busy"`。
 *   呼ぶ側は詰め替える (`?clean=1` なら `FAR` 秒手前までの始めてよいキーフレームから)。
 *   Chrome・Edge は印の付いた P のコマからでも始められ、断ると (503) そちらも観られなくなるため
 */
function missingStart(
  file: EncodedFile,
  from: number,
  decodeFrom: number,
  audio: number,
  codec: HwCodec,
  label: string,
  owner: string | null,
): Response | "encoder" | "busy" {
  if (codec === "hevc" && file.media.hlg) return "encoder";
  // 見るだけなので GPU の振り分けの順は進めない (`live.liveHwAvailable`。進めると、変換するときに同じ GPU に寄る)
  if (
    !softwareEncodes(codec, 0, false) &&
    liveHwAvailable(codec, false) === null
  )
    return "encoder";
  // 譲らせた変換は止めたデバイスの枠を返すので、そのあと残りのある場所を選ぶ
  if (owner !== null) yieldTranscodes(owner);
  const held = holdTranscode(codec, 0, false, [codec]);
  if (held === null) return "busy";
  console.log(
    `${label}: ${from.toFixed(3)} 秒の手前に始められるキーフレームが無いので、変換して送ります`,
  );
  const pace = new StreamPace(true);
  const opened = openPace(() => pace.read());
  const stop = new AbortController();
  const forget =
    owner === null ? () => undefined : ownTranscode(owner, () => stop.abort());
  const release = () => {
    forget();
    held.release();
    opened.close();
  };
  let attempts: Attempt[];
  try {
    attempts = fileAttempts(file, decodeFrom, audio, codec, 0, true, held, [
      codec,
    ]);
  } catch (failure) {
    // 引数を組めなかった。取った枠は返す
    release();
    throw failure;
  }
  return new Response(
    transcodeBody(
      attempts,
      `${label} の変換`,
      release,
      undefined,
      pace,
      stop.signal,
      held.settled,
    ),
    { headers: mp4Headers(codec, 0, opened.id) },
  );
}

function fileAttempts(
  source: EncodedFile,
  from: number,
  audio: number,
  codec: LiveCodec,
  rung: Rung,
  anywhere = false,
  slot: Slot | null = null,
  /** 端末が送ってきた再生できるコーデック (`?playable=`)。送っていなければ null (`withFallback`) */
  playable: readonly LiveCodec[] | null = null,
): Attempt[] {
  return withFallback(
    codec,
    false,
    (hw) => ({
      argv: [
        config.ffmpeg,
        ...fileTranscodeArgs(
          source.path,
          from,
          audio,
          codec,
          hw,
          rung,
          source.media.fps,
          source.media.hlg,
          anywhere,
        ),
      ],
    }),
    rung,
    slot,
    playable,
  );
}

/** 4K の局の元の録画から変換する (`mmtsTranscodeArgs`)。プログレッシブなので GPU はインタレ解除の無いものを選ぶ */
function mmtsAttempts(
  mmts: MmtsFile,
  program: number,
  from: number,
  audio: AudioTrack,
  codec: LiveCodec,
  rung: Rung,
  slot: Slot | null = null,
  /** 端末が送ってきた再生できるコーデック (`?playable=`)。送っていなければ null (`withFallback`) */
  playable: readonly LiveCodec[] | null = null,
): Attempt[] {
  const offset = mmtsOffset(mmts, from);
  return withFallback(
    codec,
    false,
    (hw) => ({
      argv: [config.ffmpeg, ...mmtsTranscodeArgs(codec, hw, rung, audio)],
      input: () => mmtsFmp4(mmts, program, offset),
    }),
    rung,
    slot,
    playable,
  );
}

/**
 * **4K の局の元の録画の H.265。** 放送の HEVC と AAC を物差しの時刻の fMP4 に詰め替えて流す (`mmts.mmtsFmp4`)。
 * ffmpeg は起こさず、枠も使わない (エンコード済みの詰め替えと同じく軽い)。時刻は物差しの秒なので、`from` の手前の
 * 頭出しできるコマから始まる
 */
function mmtsPassthrough(
  mmts: MmtsFile,
  program: number,
  from: number,
): Response {
  const pace = new StreamPace(false);
  const opened = openPace(() => pace.read());
  const reader = mmtsFmp4(mmts, program, mmtsOffset(mmts, from)).getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      pace.ask();
      let read: Awaited<ReturnType<typeof reader.read>>;
      try {
        read = await reader.read();
      } catch (error) {
        // 読んでいる途中で録画を消されたなど。送り出しの具合の登録を残さない
        opened.close();
        controller.error(error);
        return;
      }
      const { done, value } = read;
      if (done) {
        opened.close();
        controller.close();
        return;
      }
      pace.output(value);
      controller.enqueue(value);
    },
    async cancel() {
      opened.close();
      await reader.cancel();
    },
  });
  return new Response(body, { headers: mp4Headers("hevc", 0, opened.id) });
}

async function tsAttempts(
  plan: PlaybackPlan,
  from: number,
  audio: AudioTrack,
  codec: LiveCodec,
  rung: Rung,
  slot: Slot | null = null,
  /** 端末が送ってきた再生できるコーデック (`?playable=`)。送っていなければ null (`withFallback`) */
  playable: readonly LiveCodec[] | null = null,
): Promise<Attempt[] | null> {
  const ts = plan.ts;
  if (ts === null) return null;
  const mark = await seekFrom(ts, plan.skip, from);
  if (mark === null) return null;
  const offset = tsOffset(mark.pts, sinceHead(mark.pts, ts.head) - plan.skip);
  const input = () => recordingStream(ts.path, mark.at);
  const build = (hw: LiveHw | null): Attempt => ({
    argv: [
      config.ffmpeg,
      ...tsTranscodeArgs(
        plan.program,
        audio,
        codec,
        hw,
        offset,
        rung,
        plan.broadcast,
      ),
    ],
    input,
  });
  // TS で送る 4K の局の段 0 の H.265 は映像を写す。GPU は使わない
  if (plan.broadcast === "hevc" && codec === "hevc" && rung === 0)
    return [build(null)];
  // 4K の局はプログレッシブなので、GPU はインタレ解除の無いものを選ぶ (`mmtsAttempts` と同じ)
  return withFallback(
    codec,
    plan.broadcast !== "hevc",
    build,
    rung,
    slot,
    playable,
  );
}

/**
 * **MPEG-2 は元の TS を飛び先から流す。** 物差しの 0 にあたる PTS (`ORIGIN_HEADER`) と、流し始めたバイト位置
 * (`OFFSET_HEADER`) をヘッダで渡す。画面は PES の PTS から自分で時刻を出す。枠は使わない (サーバは読んで渡すだけ)。
 *
 * `offset` (`?offset=`) があれば、秒で探さずにそのバイト位置からちょうど流す。途中で切れた画面が、受け取ったバイトの
 * 続きをリクエストする (`ts/raw-resume.ts`)。パケットの切れ目に揃えない (画面は受け取った続きのバイトを待っている)
 *
 * `range` (`Range`) は、流す本文の先頭から数える。テレビのアプリの Media3 は、TS の長さを知るために本文の末尾を
 * Range で求める。読まずに先頭から返していた頃は、アプリが末尾まで読み捨て、大きい録画で再生が始まるまで 10 分ほど掛かっていた
 */
async function rawResponse(
  plan: PlaybackPlan,
  from: number,
  offset: string | null,
  range: string | null,
): Promise<Response> {
  const ts = plan.ts;
  if (ts === null) error(404, "再生できない形式です");
  const start = offset === null ? null : rawOffset(offset, ts.size);
  if (start === undefined)
    error(400, "offset は 0 から録画の大きさまでの整数です");
  const at = start ?? (await seekFrom(ts, plan.skip, from))?.at;
  if (at === undefined) error(404, "再生できない形式です");
  const origin = inWrap(ts.head + Math.round(plan.skip * CLOCK));
  const size = ts.size - at;
  const part = parseRange(range, size);
  if (part === "unsatisfiable")
    return new Response(null, {
      status: 416,
      headers: { "Content-Range": `bytes */${size}` },
    });
  const body =
    part === null
      ? recordingStream(ts.path, at)
      : recordingStream(ts.path, at + part.from, at + part.to + 1);
  return new Response(body, {
    status: part === null ? 200 : 206,
    headers: {
      "Content-Type": "video/mp2t",
      "Cache-Control": "no-store",
      "Accept-Ranges": "bytes",
      ...(part === null
        ? {}
        : {
            "Content-Length": String(part.to - part.from + 1),
            "Content-Range": `bytes ${part.from}-${part.to}/${size}`,
          }),
      // `live`・`chase` の放送のままと同じ値 (`codec=mpeg2` でリクエストされても `raw`)
      [CODEC_HEADER]: "raw",
      [ORIGIN_HEADER]: String(origin),
      [OFFSET_HEADER]: String(at + (part?.from ?? 0)),
    },
  });
}

/** `?offset=` を読む。0 から `size` (末尾。中身は空になる) までの整数でなければ undefined */
export function rawOffset(asked: string, size: number): number | undefined {
  if (!/^\d+$/.test(asked)) return undefined;
  const at = Number(asked);
  return Number.isSafeInteger(at) && at <= size ? at : undefined;
}

/**
 * 続きの位置の物差し (`ts/watch.ts` の `Ruler`)。`source` は観ているファイル (`?source=` と同じ語彙)。
 * null なら観る画面と同じ決め方 (エンコードしたものがあればそれ、無ければ元の TS。`playbackPlan` の `axis`)。
 * 元の TS の物差しなら null
 */
export function rulerOf(
  recording: EncodedColumns & Pick<Recording, "cm_kept" | "encode_skip">,
  source: FileSource | null,
): Ruler | null {
  const encoded =
    source === null ? encodedFile(recording) !== null : source !== "ts";
  return encoded
    ? { kept: recording.cm_kept, skip: recording.encode_skip ?? 0 }
    : null;
}

/**
 * 一覧の「残り」に使う、続きの位置と尺 (ms)。**どちらも観る物差し** (`rulerOf(recording, null)`。
 * エンコードしたものがあればその時刻。`GET /api/recordings` の `resumeMs` と同じ)。
 *
 * - 位置 (`resume_ms`) は元の TS の物差しで覚えているので直す
 * - 尺 (`duration_ms`) はエンコードし終えると出来上がりの長さに書き換わる (`encoder.ts`) ので、
 *   エンコードしたものがあれば、もうその物差し。無い (古い行) ときは番組表の尺を直して代わりにする
 *
 * 元の TS の位置のまま出来上がりの尺から引くと、捨てた先頭 (v2.37 までに CM を切ったものは切った CM も) のぶん食い違う。
 * 続きが無い・直すと先頭になる (捨てた先頭の中で止めた) ものは null
 */
export async function watchProgress(
  recording: Pick<
    Recording,
    | "library_path"
    | "hevc_path"
    | "alt_path"
    | "cm_kept"
    | "encode_skip"
    | "resume_ms"
    | "duration_ms"
    | "start_at"
    | "end_at"
  >,
): Promise<{ at: number; length: number } | null> {
  if (recording.resume_ms === null) return null;
  const encoded = await readEncodedFiles(recording);
  const ruler = rulerOf(recording, encoded[0]?.source ?? "ts");
  const at = Math.round(fromTsTime(recording.resume_ms / 1000, ruler) * 1000);
  if (at <= 0) return null;
  const length =
    recording.duration_ms ??
    Math.round(
      fromTsTime((recording.end_at - recording.start_at) / 1000, ruler) * 1000,
    );
  return { at, length };
}

/**
 * **エンコード済みが無い録画の、CM 飛ばしのチャプター。** 検出した CM の区間 (`cm_ranges`) は
 * 元の TS の先頭からの秒で持っている (`encoder.ts` の `runCmJob`) ので、物差し (`ts`) にそのまま乗る
 */
export async function tsChapters(
  recording: Recording,
): Promise<{ start: number; end: number; title: string }[]> {
  const path = tsPathOf(recording);
  if (
    path === null ||
    recording.cm_ranges === null ||
    recording.cm_ranges.length === 0
  )
    return [];
  // 4K の局の録画 (`.mmts`) の物差しは録画の先頭 (`mmts.ts`)。CM の区間も同じ物差しで覚えている (`encoder.runCmJob`)
  const duration =
    recordedTransport(path) === "tlv"
      ? (await probeMmtsFile(path, aribServiceId(recording.service_id)))
          ?.duration
      : (await probeTs(path))?.duration;
  return chapterList(recording.cm_ranges, duration ?? recordedSec(recording));
}

/**
 * **字幕のストリームだけを抜く引数** (`api/recordings/<id>/captions.json`)。デコードせずに写す (デコードするのは denpa)。
 *
 * エンコード済みがあればそこから。無ければ元の TS から抜き、時刻を物差し (TS の先頭を 0) に揃える
 * (`-copyts` で放送の PTS を運び、先頭のぶん引く。`presented`)。どちらも無ければ null
 */
export async function captionArgs(recording: Recording): Promise<{
  argv: string[];
  /** 抜くファイル */
  path: string;
  /** `path` がエンコード済みか。元の TS なら false (時刻は元の TS の先頭からの秒) */
  encoded: boolean;
} | null> {
  const encoded = encodedFile(recording);
  const out = ["-c:s", "copy", "-f", "matroska", "pipe:1"];
  if (encoded !== null) {
    return {
      argv: [
        "-v",
        "error",
        ...recordingInput(encoded),
        "-map",
        "0:s:0",
        ...out,
      ],
      path: encoded,
      encoded: true,
    };
  }
  const path = tsPathOf(recording);
  // 4K の局の録画は TTML で、ffmpeg では抜けない (`uhdCaptionSource`)
  const ts =
    path === null || recordedTransport(path) === "tlv"
      ? null
      : await probeTs(path);
  if (ts === null) return null;
  /*
   * 探り方と字幕の選び方はエンコードと同じ (`encoder.captionArgs`)。前の番組から録った TS では、本編の字幕が
   * 先頭の探りより後に現れ、ffmpeg は局の外に並べる (#2189)。録画の TS は 1 局に絞ってあるので局は名指ししない
   */
  return {
    argv: [
      "-v",
      "error",
      "-copyts",
      ...tsProbe(programSpan(recording).programStart),
      ...recordingInput(ts.path),
      "-map",
      "0:s:0",
      "-output_ts_offset",
      (-presented(ts.head)).toFixed(6),
      ...out,
    ],
    path: ts.path,
    encoded: false,
  };
}

/**
 * **録画の音声を、16 kHz・モノラルの PCM にして Matroska で標準出力に書く引数** (`generated-captions.ts`)。
 *
 * エンコード済みがあればその 1 本目の音声、無ければ引き継いだ `.mp4` か元の TS。元の TS は、エンコードと同じ探り方と選び方で、
 * 先頭の探りに中身のある 1 本目を選び (`late-audio.usableAudio`)、時刻を TS の先頭からの秒に揃える。
 * ずらすのは入力の時刻 (`-itsoffset`)。出力でずらすと、放送の時刻のままの先頭の遅れが長い無音になる。
 * どちらも、受ける側 (`asr.ts`) が引く `PIPE_SHIFT` を足しておく (音声は映像より先に多重化され、先頭が負になる)。
 *
 * ファイルが置き場に無ければ `absent`、あるのに TS として読めなければ `unreadable`、中身のある音声が 1 本も無ければ `silent`
 */
export async function speechInput(
  recording: Recording,
): Promise<
  { argv: string[]; encoded: boolean } | "absent" | "silent" | "unreadable"
> {
  const out = [
    "-ar",
    "16000",
    "-ac",
    "1",
    "-c:a",
    "pcm_s16le",
    "-f",
    "matroska",
    "pipe:1",
  ];
  const encoded = encodedFile(recording);
  // エンコードせずに置いた TS も `library_path` に入るので、名前で見分ける
  const mp4 =
    recording.library_path?.toLowerCase().endsWith(".mp4") === true &&
    existsSync(recording.library_path)
      ? recording.library_path
      : null;
  const file = encoded ?? mp4;
  if (file !== null)
    return {
      argv: [
        "-v",
        "error",
        "-copyts",
        "-itsoffset",
        String(PIPE_SHIFT),
        ...recordingInput(file),
        "-map",
        "0:a:0",
        ...out,
      ],
      encoded: encoded !== null,
    };
  const path = tsPathOf(recording);
  const ts = path === null ? null : await probeTs(path);
  if (ts === null)
    return path === null || fileSize(path) === null ? "absent" : "unreadable";
  const lead = programSpan(recording).programStart;
  const live = await probeLiveAudio(ts.path, lead);
  const usable =
    live.length === 0
      ? live
      : usableAudio(
          live,
          await scanAudioEs(ts.path, undefined, probeSize(lead)),
        );
  if (live.length > 0 && usable.length === 0) return "silent";
  return {
    argv: [
      "-v",
      "error",
      "-copyts",
      "-itsoffset",
      (PIPE_SHIFT - presented(ts.head)).toFixed(6),
      ...tsProbe(lead),
      ...recordingInput(ts.path),
      "-map",
      `0:a:${usable[0]?.index ?? 0}`,
      // デュアルモノは左が主音声 (`encoder.buildArgs`)
      ...(recording.audio_type === DUAL_MONO ? ["-af", "pan=mono|c0=c0"] : []),
      ...out,
    ],
    encoded: false,
  };
}

/**
 * **4K の局の録画の字幕の在り処** (`api/recordings/<id>/captions.json`)。TTML は ffmpeg では抜けないので (`captionArgs`)、
 * エンコード済みがあればその隣の文字の配置 (`….captions.json`。`encoder.writeCaptions`)、無ければ元の録画 (`.mmts`) を読む
 * (`mmts.mmtsCaptions`)。エンコード済みの隣に文字の配置が無いとき (TS の局の録画と、字幕の無い 4K の局の録画) と、
 * 元の録画が TS のときは null (TS の局の字幕は `captionArgs`)。元の録画 (`.mmts`) を録画中か、読めないときは `missing`
 */
export async function uhdCaptionSource(
  recording: Recording,
): Promise<
  | { sidecar: string }
  | { mmts: MmtsFile; serviceId: number }
  | { missing: true }
  | null
> {
  const encoded = encodedFile(recording);
  if (encoded !== null) {
    const sidecar = sidecarPaths(encoded).captions;
    return existsSync(sidecar) ? { sidecar } : null;
  }
  const path = tsPathOf(recording);
  if (path === null || recordedTransport(path) !== "tlv") return null;
  const serviceId = aribServiceId(recording.service_id);
  const mmts =
    recording.finished_at === null
      ? null
      : await probeMmtsFile(path, serviceId);
  return mmts === null ? { missing: true } : { mmts, serviceId };
}

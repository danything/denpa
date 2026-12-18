import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Range } from "./cm-decide.js";
import { framer } from "./logo-detect.js";

/**
 * **CM 検出の材料を、1 回だけデコードして取る。** ffmpeg に足す出力の引数を作り、出力を読む。ffmpeg を起動するのは使う側。
 *
 * 取るのは 3 つ。どれもコマの時刻 (ffmpeg の時刻) にそろえて返す。
 *
 * - 場面の切れ目は、`scdet` の点をコマごとに `metadata` で一時ファイルへ書く (1 コマ 2 行)
 * - 局ロゴの枠は、枠だけ切り出した白黒のコマを標準出力へ出す。点を付けるのは呼ぶ側 (`logo-scan.tracker`)
 * - 無音は、主音声の `silencedetect` を `ametadata` で一時ファイルへ書く
 *
 * denpa はふだん**エンコードと同じ ffmpeg で一緒に読む** (`scanReader` の `outputs` をエンコードする出力のあとに足す)。
 * 自分で ffmpeg を起動して読むのは、ロゴを覚え直して枠だけ読み直すとき、CM 検出だけやり直すとき、
 * エンコードのあとに音だけ読み直すとき (denpa の `cm-run.scan`)。
 *
 * **材料は標準エラーに出させない。** ffmpeg は書き切れないログの行をエラーにせず捨てるので、エンコードと一緒に読むと
 * 行が落ちる (実測 30 分で 54712 行のうち 1 行)。ファイルへ書かせれば落ちない。標準エラーから読むのはコンテナの尺 (`Duration:`) だけ。
 */

/** 無音とみなす音の大きさ。16 ビットで ±50 */
const SILENCE_NOISE = 50 / 32768;
/** 検出する無音の最短 (秒)。短いものは判定 (`cm-decide`) で捨てる */
const SILENCE_MIN = 0.15;

export interface ScanLogo {
  /** 枠を切り出すフィルタ (`crop=…`)。白黒にするのはこちらで足す */
  filter: string;
  /** 1 コマのバイト数 (枠の幅 × 高さ) */
  size: number;
  /** 1 コマ届くたびに呼ぶ。`index` は `times` と同じ並び。`frame` は毎回同じ置き場で、呼び返しのあとに上書きされる */
  onFrame: (frame: Uint8Array, index: number) => void;
}

/** 何を読むか */
export interface ScanWant {
  /** 映像を見るか (場面の切れ目とロゴ)。音だけ読み直すとき (映像の読み込みが落ちたとき) は要らない */
  video: boolean;
  /** ロゴの枠。無ければ切れ目だけ */
  logo?: ScanLogo | null;
  /** 無音を測るか */
  audio: boolean;
}

export interface Scan {
  /** 0 で読み切れた */
  code: number;
  /** 標準エラーの末尾 (落ちた理由) */
  stderr: string;
  /** コマごとの時刻 (秒) */
  times: number[];
  /** コマごとの場面の変わり方 (`scdet`。0〜100) */
  cuts: number[];
  silences: Range[];
  /** 届いたロゴの枠の数。`times` と食い違えば読み落としがある */
  logoFrames: number;
  /** ffmpeg が出力した入れ物の尺 (秒)。ffprobe で測れなかったときの代わり。無ければ NaN */
  duration: number;
  /**
   * 書き出しのうち読めなかったもの (時刻の無いコマ・コマの行の無い点・1 コマも読めない)。ffmpeg を上げて
   * 書き出しの形が変わったときに出る。使う側はログに出す
   */
  warnings: string[];
}

/** 一時ファイルのパス (`scanOutputs` が書き出し先にする) */
export interface ScanFiles {
  cuts: string;
  silences: string;
}

export interface ScanOptions {
  /** 無音を測る音声 (`-map` の指定)。省けば `0:a:0` (1 つめの入力の 1 本目の音声) */
  audioStream?: string;
}

const DURATION = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/;

/** 標準エラーの 1 行から入れ物の尺 (`Duration:`) を秒で。それ以外は null */
export function scanLine(line: string): { duration: number } | null {
  const length = DURATION.exec(line);
  if (length === null) return null;
  return {
    duration:
      Number(length[1]) * 3600 + Number(length[2]) * 60 + Number(length[3]),
  };
}

const FRAME_TIME = /pts_time:\s*(-?[\d.]+)/;

/**
 * `metadata=mode=print` の書き出しから、コマごとの時刻と `scdet` の点を読み取る。1 コマにつき次の 2 行。
 *
 *     frame:0    pts:58316   pts_time:0.647956
 *     lavfi.scd.score=0.000
 */
export function parseCuts(text: string): { times: number[]; cuts: number[] } {
  const times: number[] = [];
  const cuts: number[] = [];
  let at = Number.NaN;
  for (const line of text.split("\n")) {
    const frame = FRAME_TIME.exec(line);
    if (frame !== null) {
      at = Number(frame[1]);
      continue;
    }
    if (line.startsWith("lavfi.scd.score=") && Number.isFinite(at)) {
      times.push(at);
      cuts.push(Number(line.slice("lavfi.scd.score=".length)));
      at = Number.NaN;
    }
  }
  return { times, cuts };
}

/**
 * `ametadata=mode=print` の書き出しから無音を読み取る (`silencedetect` が付けた印。始まりと終わりは別のコマ)。
 * 終わりまで続いた無音は `end` で閉じる (分からなければ捨てる)
 */
export function parseSilences(text: string, end: number): Range[] {
  const out: Range[] = [];
  let pending: number | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("lavfi.silence_start=")) {
      pending = Math.max(0, Number(line.slice("lavfi.silence_start=".length)));
    } else if (line.startsWith("lavfi.silence_end=") && pending !== null) {
      out.push({
        start: pending,
        end: Math.max(pending, Number(line.slice("lavfi.silence_end=".length))),
      });
      pending = null;
    }
  }
  if (pending !== null && Number.isFinite(end))
    out.push({ start: pending, end });
  return out;
}

/**
 * 材料を取る出力 (ffmpeg の引数の、入力より後ろ)。映像と音で 2 つに分ける。`files` は書き出し先。
 * **エンコードの出力のあとに足しても同じに動く。** `-map` は出力ごとなので、映像の出力は
 * ffmpeg の自動の選び方 (いちばん大きい映像) のまま
 */
export function scanOutputs(
  want: ScanWant,
  files: ScanFiles,
  options: ScanOptions = {},
): string[] {
  const args: string[] = [];
  if (want.video) {
    /*
     * 映像は ffmpeg に選ばせる (いちばん大きいもの)。1 本の TS に局がいくつも入っていても (TOKYO MX)、
     * 中身のある映像を選ぶ。**コマは間引かない・増やさない。** `times` とロゴの枠を順番で突き合わせる。
     * `scdet` は点を全部のコマに付ける。閾値を上げておくのはログを出させないため
     */
    const filters = [
      "scdet=threshold=100",
      `metadata=mode=print:key=lavfi.scd.score:file=${filterPath(files.cuts)}`,
    ];
    if (want.logo) filters.push(want.logo.filter, "format=gray");
    args.push(
      "-an",
      "-sn",
      "-dn",
      "-fps_mode",
      "passthrough",
      "-vf",
      filters.join(","),
    );
    args.push(
      ...(want.logo ? ["-f", "rawvideo", "pipe:1"] : ["-f", "null", "-"]),
    );
  }
  if (want.audio) {
    // 主音声だけ。録画の末尾にだけ現れる副音声を選ばないように (denpa の cm.probeLiveAudio)
    args.push(
      "-map",
      options.audioStream ?? "0:a:0",
      "-af",
      `silencedetect=noise=${SILENCE_NOISE}:d=${SILENCE_MIN},ametadata=mode=print:file=${filterPath(files.silences)}`,
      "-f",
      "null",
      "-",
    );
  }
  return args;
}

/**
 * パスを ffmpeg のフィルタの引数に入れる形にする (ffmpeg-filters の「Notes on filtergraph escaping」)。
 * Windows の一時フォルダ (`C:\Windows\Temp\denpa-scan-…`) は、`:` が引数の区切りに、`\` がエスケープに読まれて崩れる (#2816)。
 * `\` は `/` に替え (Windows の ffmpeg も読める)、引数の中の `'` と `:` を `\` でエスケープしてから、フィルタの並びの側で `'…'` で囲む。
 * `'…'` の中の `'` は、いったん閉じて `\'` を挟んで開き直す
 */
export function filterPath(path: string): string {
  // `\` は `/` に替えたあとなので残らないが、エスケープの対象には入れておく (引数の中の `\` はエスケープの印)
  const value = path.replaceAll("\\", "/").replace(/[\\':]/g, "\\$&");
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** ffmpeg の出力を読んで材料にする。エンコードと一緒に読むときも、自分で読むときも同じもの */
export interface ScanReader {
  /** ffmpeg に足す出力 (`scanOutputs`) */
  outputs: string[];
  /** 標準出力 (ロゴの枠) の塊。ロゴを読まないときは無い */
  onStdout: ((chunk: Uint8Array) => void) | undefined;
  /** 標準エラーの 1 行。材料だったら true (落ちた理由として残さなくてよい) */
  line(line: string): boolean;
  /**
   * 読み終えたら。書き出しを読んで片付ける。`duration` (ffprobe で測った尺。読んだものの物差しで) は
   * 終わりまで続いた無音を閉じるのに使う。**読むのは 1 回目だけ**で、2 回目からは 1 回目と同じものを返す
   */
  result(code: number, stderr: string, duration?: number): Scan;
}

/**
 * 書き出しの置き場。読み取りごとに一時フォルダを 1 つ作る (名前は他と重ならない)。
 * **パスはフィルタの引数に入る**ので、`:` `,` などを含まない一時フォルダの下に固定の名前で置く
 */
function scratch(parent: string): {
  dir: string;
  cuts: string;
  silences: string;
} {
  const dir = mkdtempSync(join(parent, "denpa-scan-"));
  return { dir, cuts: join(dir, "cuts"), silences: join(dir, "silences") };
}

function read(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/**
 * 切れ目の書き出しのうち、読めなかった行。読み方の決まっていない行は飛ばすので (`parseCuts`)、飛ばしたことをここで数える。
 * `metadata` の書き出しの形が変わったとき (ffmpeg を上げたとき) に気づくため
 */
function cutWarnings(text: string, frames: number): string[] {
  let noTime = 0;
  let orphan = 0;
  /** 直前のコマの行。`null` は無い (点の行のあと・先頭) */
  let last: "time" | "no-time" | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("frame:")) {
      last = FRAME_TIME.test(line) ? "time" : "no-time";
      if (last === "no-time") noTime++;
    } else if (line.startsWith("lavfi.scd.score=")) {
      if (last === null) orphan++;
      last = null;
    }
  }
  const out: string[] = [];
  if (frames === 0)
    out.push("場面の切れ目の書き出しを 1 コマも読めませんでした");
  if (noTime > 0)
    out.push(`時刻の無いコマが ${noTime} コマありました (材料に入れていない)`);
  if (orphan > 0) out.push(`コマの行の無い切れ目の点が ${orphan} 個ありました`);
  return out;
}

/**
 * 読み取りを始める。`dir` は一時フォルダを作る親 (省けば `os.tmpdir()`)。
 * `video` と `audio` が両方偽なら、足す出力も取れる材料も無いので投げる
 */
export function scanReader(
  want: ScanWant,
  options: ScanOptions & { dir?: string } = {},
): ScanReader {
  if (!want.video && !want.audio)
    throw new RangeError("映像も音も読まない読み取りは作れません");
  const files = scratch(options.dir ?? tmpdir());
  const { logo } = want;
  let logoFrames = 0;
  let told = Number.NaN;
  let done: Scan | null = null;
  return {
    outputs: scanOutputs(want, files, options),
    // チャンクの境目はコマの境目と揃わない
    onStdout: logo
      ? framer(logo.size, (bytes) => logo.onFrame(bytes, logoFrames++))
      : undefined,
    line(line) {
      const read = scanLine(line);
      if (read === null) return false;
      if (Number.isNaN(told)) told = read.duration;
      return true;
    },
    result(code, stderr, duration) {
      // 一時フォルダはもう無いので読み直さない
      if (done !== null) return done;
      const end =
        duration !== undefined && Number.isFinite(duration) ? duration : told;
      const text = read(files.cuts);
      const { times, cuts } = parseCuts(text);
      const silences = parseSilences(read(files.silences), end);
      rmSync(files.dir, { recursive: true, force: true });
      done = {
        code,
        stderr,
        times,
        cuts,
        silences,
        logoFrames,
        duration: told,
        // 読み切れなかった回は、欠けているのが当たり前なので言わない
        warnings:
          want.video && code === 0 ? cutWarnings(text, times.length) : [],
      };
      return done;
    },
  };
}

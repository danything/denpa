import type { ScanLogo } from "./cm-scan.js";
import type { Rect } from "./logo-area.js";
import {
  addFrame,
  bandHeight,
  cropOrientation,
  emptyOrientation,
  findArea,
  framer,
  level,
  type LogoModel,
  type LogoReading,
  makeTemplate,
  type Orientation,
  readLogo,
  score,
  texture,
} from "./logo-detect.js";

/**
 * **局ロゴを覚える読み取りと、当てる段。** ffmpeg に渡す引数を作り、届いたコマを読む。ffmpeg を起動するのは使う側。
 *
 * 覚え方と当て方は [logo-detect.ts](logo-detect.ts)。
 *
 * 1. 覚えるときは、キーフレームだけ散らして抜き (`-skip_frame nokey`。全部をデコードしないので速い)、
 *    上下 1/5 の範囲で線の向きを足し合わせて在り処を割り出す (`learnReader`)
 * 2. 当てるときは、ロゴの枠を CM 検出の 1 回のデコード (`cm-scan.scanReader`) で全部のコマから切り出してもらい、
 *    点を付けて区間にする。ついでに散らしたコマを足して、覚えたものを育てる (`tracker`)
 */

/** 覚えるときに見るキーフレームの数 */
const LEARN_FRAMES = 600;
/** 当てるついでに覚えたものへ足すコマの間隔 (コマ数)。30 分で 600 コマほど */
const GROW_EVERY = 90;

/** 2 つの枠が重なるか */
export function overlaps(a: Rect, b: Rect): boolean {
  return (
    a.x < b.x + b.width &&
    b.x < a.x + a.width &&
    a.y < b.y + b.height &&
    b.y < a.y + a.height
  );
}

/** 録画の映像の大きさと尺 (秒) */
export interface Video {
  width: number;
  height: number;
  duration: number;
}

/**
 * 枠を切り出す ffmpeg のフィルタ。**座標はコマの大きさに対する比で渡す。**
 *
 * 途中で大きさの変わる録画 (SD の CM が挟まる) で、決め打ちの枠がはみ出すと ffmpeg ごと落ちる。
 * 先にコマ全体を元の大きさへ scale すると、大きさが同じでも毎コマ変換が走って
 * 切り出しの CPU が倍になった (実測 30 分で 112 → 211 秒)。比で切ってから小さい枠だけ
 * 戻せば、同じ大きさのときの scale は何もしない
 */
export function cropFilter(rect: Rect, video: Video): string {
  const { width: w, height: h } = video;
  return (
    `crop=iw*${rect.width}/${w}:ih*${rect.height}/${h}:iw*${rect.x}/${w}:ih*${rect.y}/${h}:exact=1,` +
    `scale=${rect.width}:${rect.height}`
  );
}

/** 覚えられなかった理由。`no-area` は在り処を割り出せない */
export type LearnFailure = "no-area";

/** 覚えるための ffmpeg の引数と、届いたコマの読み取り */
export interface LearnReader {
  /** `input` は入力 (`-i`) の前、`output` は入力の後ろに置く */
  args: { input: string[]; output: string[] };
  /** 標準出力の塊 */
  onStdout: (chunk: Uint8Array) => void;
  /** 読み終えたら。覚えたものか、覚えられなかった理由 */
  result(): LogoModel | LearnFailure;
}

/** キーフレームを散らして抜き、上下 1/5 の範囲で向きを足し合わせて在り処を割り出す */
export function learnReader(video: Video): LearnReader {
  const { width, height, duration } = video;
  const band = bandHeight(height);
  const top = emptyOrientation(width, band);
  const bottom = emptyOrientation(width, band);
  const every = Math.max(
    0.5,
    (Number.isFinite(duration) ? duration : 0) / LEARN_FRAMES,
  );
  return {
    args: {
      // キーフレームしかデコードしない。散らして見るだけなので全部は要らない
      input: ["-skip_frame", "nokey"],
      output: [
        "-an",
        "-sn",
        "-dn",
        "-vf",
        // 上と下の範囲を縦に並べる。境目の行は addFrame が外周として飛ばす
        `fps=1/${every.toFixed(3)},split[a][b];` +
          `[a]${cropFilter({ x: 0, y: 0, width, height: band }, video)}[t];` +
          `[b]${cropFilter({ x: 0, y: height - band, width, height: band }, video)}[u];` +
          `[t][u]vstack,format=gray`,
        "-frames:v",
        String(LEARN_FRAMES),
        "-f",
        "rawvideo",
        "pipe:1",
      ],
    },
    onStdout: framer(width * band * 2, (bytes) => {
      addFrame(top, bytes, 0, width);
      addFrame(bottom, bytes, width * band, width);
    }),
    result() {
      const rect = findArea({ top, bottom }, width, height);
      if (rect === null) return "no-area";
      const inTop = rect.y + rect.height <= band;
      const orientation = cropOrientation(inTop ? top : bottom, {
        ...rect,
        y: inTop ? rect.y : rect.y - (height - band),
      });
      return { frameWidth: width, frameHeight: height, rect, orientation };
    },
  };
}

/** 当てられなかった理由。`few-edges` は型の縁の画素が足りない */
export type TrackFailure = "few-edges";

/** 当てる段。CM 検出のデコードに枠を渡し、届いたコマに点を付ける */
export interface Tracker {
  /** CM 検出のデコード (`cm-scan.scanReader`) に渡す枠 */
  scan: ScanLogo;
  /** 届いたコマから区間と、区間の外で判断できなかった所を出す (コマ番号) */
  read(fps: number): LogoReading;
  /** コマごとの点 */
  scores(): Float32Array;
  frames(): number;
  /** 90 コマおきに足した向き (`logo-detect.mergeModel` に渡す) */
  grow: Orientation;
  /** 型の画素の数 */
  points: number;
}

export function tracker(
  model: LogoModel,
  video: Video,
): Tracker | TrackFailure {
  const template = makeTemplate(model);
  if (template === null) return "few-edges";
  const { crop } = template;
  const { rect } = model;
  const grow = emptyOrientation(rect.width, rect.height);
  const growAt = (rect.y - crop.y) * crop.width + (rect.x - crop.x);
  const scores: number[] = [];
  const levels: number[] = [];
  const textures: number[] = [];
  return {
    scan: {
      filter: cropFilter(crop, video),
      size: crop.width * crop.height,
      onFrame: (bytes) => {
        scores.push(score(template, bytes));
        levels.push(level(template, bytes));
        textures.push(texture(template, bytes));
        if (scores.length % GROW_EVERY === 0)
          addFrame(grow, bytes, growAt, crop.width);
      },
    },
    read: (fps) =>
      readLogo(
        {
          scores: Float32Array.from(scores),
          levels: Uint8Array.from(levels),
          textures: Uint8Array.from(textures),
        },
        fps,
      ),
    scores: () => Float32Array.from(scores),
    frames: () => scores.length,
    grow,
    points: template.points.length,
  };
}

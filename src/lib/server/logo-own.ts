import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type { ScanLogo } from "@danything/arib/cm-scan";
import {
  decodeModel,
  encodeModel,
  type LogoModel,
  mergeModel,
  type Span,
} from "@danything/arib/logo-detect";
import {
  type LearnFailure,
  learnReader,
  overlaps,
  type Tracker,
  tracker,
  type TrackFailure,
  type Video,
} from "@danything/arib/logo-scan";

import { config } from "./config";
import { recordingInput } from "./recording-io";
import { run } from "./stream";

/**
 * **局ロゴの判定。** どのコマにロゴが出ているかを調べる。
 *
 * 覚え方と当て方は `@danything/arib/logo-detect`、ffmpeg に渡す引数と届いたコマの読み方は `@danything/arib/logo-scan`。
 * ここは ffmpeg を起動するところと、覚えたものの置き場と、覚え直すかの判断です。
 *
 * 1. 覚えるときは、キーフレームだけ散らして抜き、上下 1/5 の範囲で線の向きを足し合わせて在り処を割り出す。局のぶんを覚えていれば飛ばす
 * 2. 当てるときは、ロゴの枠を CM 検出の 1 回のデコード (`@danything/arib/cm-scan`) で全部のコマから切り出してもらい、
 *    点を付けて区間にする。ついでに散らしたコマを足して、覚えたものを育てる
 *
 * 覚えたものは局ごとの入れ物に、コマの大きさごとに置く (`logo-data.logoRepo`・`modelFile`)。
 * 「覚え直す」で入れ物ごと捨てると、次の録画で一から覚える。
 */

/**
 * 覚えたものの置き場 (局ごとの入れ物の中)。**コマの大きさごとに分ける。** 同じ局で SD と HD の録画が
 * 交互に来ると、1 つの名前では毎回入れ替わって育たない
 */
export const modelFile = (width: number, height: number) =>
  `own-logo-${width}x${height}.bin`;

export function load(
  repo: string,
  width: number,
  height: number,
): LogoModel | null {
  try {
    const model = decodeModel(
      readFileSync(join(repo, modelFile(width, height))),
    );
    return model?.frameWidth === width && model.frameHeight === height
      ? model
      : null;
  } catch {
    return null;
  }
}

/**
 * 覚えたものを書く。**書けなくても検出は落とさない** (次の録画で覚え直せば済む)。
 * 書きかけを読まれないよう隣に書いてから差し替える。隣の名前は書くたびに変える
 * (エンコードは何本か同時に走るので、同じ局の録画が同時に書きに来ることがある)
 */
export function save(repo: string, model: LogoModel): void {
  const path = join(repo, modelFile(model.frameWidth, model.frameHeight));
  const temp = `${path}.${process.pid}-${Math.random().toString(36).slice(2)}.tmp`;
  try {
    mkdirSync(repo, { recursive: true });
    writeFileSync(temp, encodeModel(model));
    renameSync(temp, path);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // 置き場ごと作れなかった。消すものも無い
    }
    console.warn(`[cm] 覚えたロゴを書けませんでした: ${error}`);
  }
}

/** 止める合図と、ffmpeg 1 回ぶんの時間切れ (ms) */
interface Limits {
  signal?: AbortSignal | undefined;
  timeoutMs: number;
}

/** 覚えられない・当てられない理由の文。録画の覚え書き (`cm_note`) に入り、画面と API に出る */
export function failureText(reason: LearnFailure | TrackFailure): string {
  switch (reason) {
    case "no-area":
      return "ロゴの位置を特定できませんでした";
    case "few-edges":
      return "ロゴの輪郭が少なすぎて学習できませんでした";
  }
}

/** 型を作る。作れなければ理由の文 */
function track(model: LogoModel, video: Video): Tracker | string {
  const opened = tracker(model, video);
  return typeof opened === "string" ? failureText(opened) : opened;
}

/** キーフレームを散らして抜き、上下 1/5 の範囲で向きを足し合わせて在り処を割り出す */
async function learn(
  input: string,
  video: Video,
  limits: Limits,
): Promise<LogoModel | string> {
  const reader = learnReader(video);
  const result = await run(
    [
      config.ffmpeg,
      "-v",
      "error",
      ...reader.args.input,
      ...recordingInput(input),
      ...reader.args.output,
    ],
    {
      signal: limits.signal,
      timeoutMs: limits.timeoutMs,
      // 録ったあとの CM 検出の一部なので、ライブに CPU を譲る (stream.lowerPriority)
      lowPriority: true,
      stderr: true,
      onStdout: reader.onStdout,
    },
  );
  if (result.code !== 0)
    return `学習用のコマを取り出せませんでした (code ${result.code})`;
  const learned = reader.result();
  return typeof learned === "string" ? failureText(learned) : learned;
}

interface LogoResult {
  /** 0 で当たった。それ以外はロゴを使わずに決める */
  code: number;
  /** ロゴの出ていた区間 (コマ番号。CM 検出のデコードの `times` と同じ並び) */
  spans: Span[];
  /** コマごとの点 (同じ並び)。境目でロゴが替わったかを見る (`cm-decide`) */
  scores: Float32Array;
  /** ロゴの区間の外で、後ろが見えずに判断できなかった所 (同じ並び。`logo-detect.readLogo`) */
  blind: Span[];
  /**
   * この回に覚えて持ち帰ったもの (同じ映像の局へ配る合図。`logo-data.share`)。
   * `again` は覚えていたものが当たらず覚え直した (局がロゴを替えた) とき
   */
  learned: { file: string; again: boolean } | null;
  /** 覚え書き (落ちたときの理由 / 通ったときの要約) */
  note: string;
  /** 当てた型の在り処と大きさ (`枠 x,y,幅,高さ、型 N 画素`)。落ちたときは空 */
  model: string;
}

/**
 * ロゴの判定を始める。覚えていれば読み、無ければこの録画から覚える。
 * `scan()` を CM 検出のデコードに渡し、読み終えたら `finish` を呼ぶ。デコードをやり直すとき (エンコードを
 * 別の方式でやり直すとき) は `scan()` をもう一度呼ぶ。点は読むたびに一から数える
 */
export async function openLogo(
  input: string,
  video: Video,
  options: Limits & { repo: string },
): Promise<
  | string
  | {
      scan(): ScanLogo;
      /**
       * 区間を出し、覚えたものを書く。**覚えていたもので 1 コマも当たらなければ覚え直す** (局がロゴを
       * 替えたとき)。覚え直したら枠だけもう一度切り出す (`rescan`。無音と切れ目は取り直さない)
       */
      finish(
        fps: number,
        rescan: (logo: ScanLogo) => Promise<number>,
      ): Promise<LogoResult>;
    }
> {
  const { repo } = options;
  // 覚えていれば使う。コマの大きさが違うもの (SD と HD) には当てない
  const loaded = load(repo, video.width, video.height);
  let learnedNow = loaded === null;
  const initial = loaded ?? (await learn(input, video, options));
  if (typeof initial === "string") return initial;
  let model = initial;
  const opened = track(model, video);
  if (typeof opened === "string") return opened;
  let first: Tracker = opened;

  return {
    scan() {
      // 型は開いたときに作れているので、同じものからはまた作れる
      first = tracker(model, video) as Tracker;
      return first.scan;
    },
    async finish(fps, rescan) {
      const fail = (note: string, code = 1): LogoResult => ({
        code,
        spans: [],
        blind: [],
        scores: new Float32Array(),
        learned: null,
        note,
        model: "",
      });
      let current = first;
      let reading = current.read(fps);
      /** 覚えていたものが当たらず、この録画から覚え直した */
      let relearned = false;
      /** 覚えたものを持ち帰るか。前のロゴと違う所で覚えたなら、この回だけ使って持ち帰らない */
      let keep = true;
      if (!learnedNow && reading.spans.length === 0 && current.frames() > 0) {
        if (options.signal?.aborted === true)
          return fail("中止されました", 143);
        console.warn(
          "[cm] 覚えていたロゴが当たらないので、この録画から覚え直します",
        );
        const learned = await learn(input, video, options);
        if (typeof learned === "string") return fail(learned);
        /*
         * **在り処が前と重ならなければ、この回だけ使って持ち帰らない。** ロゴを替えた局は
         * たいてい同じ所に出すが、ロゴの無い特番では別の動かない縁 (番組の透かし) を
         * 覚えてしまう。それで局の型を上書きすると、次の録画から外れる
         */
        keep = overlaps(model.rect, learned.rect);
        model = learned;
        learnedNow = true;
        relearned = true;
        const next = track(model, video);
        if (typeof next === "string") return fail(next);
        const code = await rescan(next.scan);
        if (code !== 0)
          return fail(`コマを取り出せませんでした (code ${code})`, code);
        current = next;
        reading = current.read(fps);
      }
      if (reading.spans.length === 0)
        return fail("ロゴの写っているコマがありませんでした");

      // 写っていたなら育てる。この回に覚えたものは、覚えるときに足したぶんで足りている
      if (keep)
        save(repo, learnedNow ? model : mergeModel(model, current.grow));

      const { rect } = model;
      const lit = reading.spans.reduce(
        (sum, span) => sum + span.end - span.start + 1,
        0,
      );
      const share = Math.round((lit / Math.max(1, current.frames())) * 100);
      const where = `枠 ${rect.x},${rect.y},${rect.width},${rect.height}、型 ${current.points} 画素`;
      const how = learnedNow
        ? keep
          ? " (この録画で覚えた)"
          : " (この録画だけで覚えた。前の型は残す)"
        : "";
      return {
        code: 0,
        spans: reading.spans,
        blind: reading.blind,
        scores: current.scores(),
        learned:
          learnedNow && keep
            ? {
                file: modelFile(model.frameWidth, model.frameHeight),
                again: relearned,
              }
            : null,
        note: `${where} / ロゴ ${share}%${how}`,
        model: `${where}${how}`,
      };
    },
  };
}

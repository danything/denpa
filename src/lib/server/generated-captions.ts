import type { CaptionPages } from "@danything/arib/caption-text";
import {
  and,
  eq,
  isNotNull,
  isNull,
  lte,
  notInArray,
  or,
  sql,
} from "drizzle-orm";

import {
  speechContinues,
  type SpeechLine,
  speechLines,
  speechPage,
} from "#lib/speech-lines.js";
import { playbackAt, type Ruler, toTsTime } from "#lib/ts/watch.js";
import type { Recording } from "#lib/types.js";

import {
  asrAvailable,
  downloadModel,
  MODEL,
  modelReady,
  removeModel,
  transcribe,
} from "./asr";
import { CAPTION_SETTLE, indexGenerated } from "./caption-index";
import { now, orm } from "./db";
import { conversionsInUse } from "./device-use";
import { measureStatus } from "./encode-measure";
import { reserveForAsr } from "./encode-memory";
import { runningEncodes } from "./encoder";
import { emit } from "./events";
import { encodedFile } from "./library";
import { sendMeasureSignal } from "./measure-signals";
import { speechInput } from "./playback";
import { tsHeadOf } from "./recording";
import {
  activeEncodeJobId,
  captionIndex,
  generatedCaptions,
  recordings,
} from "./schema";
import { settings, store, stored } from "./settings";

/**
 * **放送の字幕が無い録画に、音声から字幕を作る。** 設定の「字幕の無い録画に字幕を自動で作る」がオンの間だけ動く。
 * 文字にするのは `asr.ts` (子プロセス `denpa-asr`)、1 枚ずつに分けるのは `#lib/speech-lines.ts`。
 *
 * - 選ぶのは、字幕のインデックス (`caption-index.ts`) が「字幕なし」とした録画 (CM の中にしか字幕が無いものも) と、エンコード済みの `.mp4` だけを引き継いだ録画。
 *   新しい順に 1 本ずつ
 * - 録画のエンコード・変換・エンコードの測定のどれかが動いている間は始めない。始めたあとに来たものは待たせず、文字起こしも続ける
 *   (いちばん低い優先度で動く)
 * - 作った字幕は `generated_captions` に**元の TS の物差し**で持ち、`captions.json` が今のファイルの物差しに直して返す (`generatedPages`)。
 *   字幕で探せるよう、同じ行を字幕のインデックスにも入れる (`caption-index.indexGenerated`)
 * - 設定をオフにすると、モデルを消し、作った字幕は残したまま出さない
 */

/** 起動してから始めるまで。字幕のインデックス (1 分) より後にして、先にどの録画に字幕が無いかを決めさせる */
const START_DELAY = 2 * 60_000;
/** 次に見るまで。始めるものが無い・ほかの処理が動いている */
const IDLE = 60_000;
/** 1 本終えてから次まで。待っている測定 (`encode-measure.ts`) が先に始められる長さ */
const GAP = 5_000;
/** モデルを取得できなかったときに取得し直すまで */
const MODEL_RETRY = 60 * 60_000;
/** 失敗したときに 1 回だけやり直すまで */
const RETRY = 6 * 60 * 60_000;
const ATTEMPTS = 2;
/** 置き場にファイルが無かった録画を見直すまで */
const ABSENT_RETRY = 10 * 60_000;
/** 1 本にかけてよい時間の下限。録画の長さがこれより長ければ、録画の長さまで */
const LEAST_LIMIT = 10 * 60_000;
/** かけた時間を数える間隔 */
const TICK = 1_000;
/** 取得の進み具合を画面に知らせる間隔 */
const PROGRESS_EVERY = 1_000;

/** この機械では間に合わないと決めた印 (設定の表)。オンにし直すと消す */
const TOO_SLOW = "autoCaptionsTooSlow";

function tooSlow(): boolean {
  return (stored(TOO_SLOW) ?? "") !== "";
}

/** ほかの重い処理が動いているか */
function busyElsewhere(): boolean {
  return (
    runningEncodes() > 0 || conversionsInUse() > 0 || measureStatus().measuring
  );
}

/** 字幕を作る録画の条件。もう作ったもの・やり直しを待っているものも含む */
function wanted(at: number) {
  return and(
    isNotNull(recordings.finished_at),
    lte(recordings.finished_at, at - CAPTION_SETTLE),
    isNull(recordings.deleted_at),
    sql`${activeEncodeJobId(recordings.id)} IS NULL`,
    or(
      and(
        eq(captionIndex.state, "missing"),
        // 4K の局のエンコードしていない録画は、ffmpeg で読めない
        sql`COALESCE(${recordings.library_path}, ${recordings.ts_path}) NOT LIKE '%.mmts'`,
      ),
      and(
        sql`${recordings.library_path} LIKE '%.mp4'`,
        isNull(recordings.ts_path),
        // 放送の字幕を読めた録画には書かない (`writeGenerated`) ので、選ばない
        sql`${captionIndex.state} IS NOT 'done'`,
      ),
    ),
  );
}

/** まだ作っていないか、やり直す時刻を過ぎた */
function due(at: number) {
  return or(
    isNull(generatedCaptions.recording_id),
    lte(generatedCaptions.retry_at, at),
  );
}

/** ファイルが置き場に無かった録画と、次に見る時刻。DB には書かない (繋がればすぐ直るので) */
const absent = new Map<number, number>();

/** 次に作る録画 (新しい順)。無ければ undefined */
export function nextGenerated(at = now()): Recording | undefined {
  for (const [id, until] of absent) if (until <= at) absent.delete(id);
  return orm()
    .select({ recording: recordings })
    .from(recordings)
    .leftJoin(captionIndex, eq(captionIndex.recording_id, recordings.id))
    .leftJoin(
      generatedCaptions,
      eq(generatedCaptions.recording_id, recordings.id),
    )
    .where(
      and(wanted(at), due(at), notInArray(recordings.id, [...absent.keys()])),
    )
    .orderBy(sql`${recordings.id} DESC`)
    .limit(1)
    .get()?.recording;
}

/** これから作る録画の数 (設定の画面の「残り」「対象」) */
export function pendingGenerated(at = now()): number {
  return Number(
    orm()
      .select({ n: sql<number>`count(*)` })
      .from(recordings)
      .leftJoin(captionIndex, eq(captionIndex.recording_id, recordings.id))
      .leftJoin(
        generatedCaptions,
        eq(generatedCaptions.recording_id, recordings.id),
      )
      .where(and(wanted(at), due(at)))
      .get()?.n ?? 0,
  );
}

/** 作った結果 */
export type Generated =
  | { state: "done"; lines: SpeechLine[] }
  | { state: "empty" }
  | { state: "failed"; error: string };

/**
 * 結果を書く。**書く前に、設定がオンのままか、録画が消されていないか、放送の字幕が見つかっていないかを確かめる。**
 * どれかが変わっていれば何も書かずに false
 */
export function writeGenerated(
  recordingId: number,
  result: Generated,
): boolean {
  if (!settings().autoCaptions) return false;
  return orm().transaction((tx) => {
    const current = tx
      .select({
        deleted_at: recordings.deleted_at,
        index: captionIndex.state,
      })
      .from(recordings)
      .leftJoin(captionIndex, eq(captionIndex.recording_id, recordings.id))
      .where(eq(recordings.id, recordingId))
      .get();
    if (
      current === undefined ||
      current.deleted_at !== null ||
      current.index === "done"
    )
      return false;
    const before = tx
      .select({ attempts: generatedCaptions.attempts })
      .from(generatedCaptions)
      .where(eq(generatedCaptions.recording_id, recordingId))
      .get();
    const at = now();
    const attempts =
      result.state === "failed" ? (before?.attempts ?? 0) + 1 : 0;
    const values = {
      recording_id: recordingId,
      state: result.state,
      lines: result.state === "done" ? result.lines : [],
      error: result.state === "failed" ? result.error : null,
      attempts,
      retry_at:
        result.state === "failed" && attempts < ATTEMPTS ? at + RETRY : null,
      updated_at: at,
    };
    tx.insert(generatedCaptions)
      .values(values)
      .onConflictDoUpdate({
        target: generatedCaptions.recording_id,
        set: values,
      })
      .run();
    indexGenerated(tx, recordingId);
    return true;
  });
}

/**
 * 文字起こしの結果を、書く形にする。1 枚ずつに分け、`ruler` で元の TS の物差しに直す。
 * 番組が始まる前の余白 (前の番組) の行は入れない
 */
export function generatedLines(
  recording: Pick<Recording, "start_at" | "ts_head" | "record_from">,
  tokens: Parameters<typeof speechLines>[0],
  ruler: Ruler | null,
): SpeechLine[] {
  const programAt = recording.start_at - tsHeadOf(recording);
  return speechLines(tokens).flatMap(([start, end, text]): SpeechLine[] => {
    const at = Math.round(toTsTime(start / 1000, ruler) * 1000);
    return at < programAt ? [] : [[at, at + (end - start), text]];
  });
}

/** 今のファイルの物差し。エンコード済みがあればその物差し、無ければ元の TS */
function rulerOf(recording: Recording): Ruler | null {
  return encodedFile(recording) === null
    ? null
    : { kept: recording.cm_kept, skip: recording.encode_skip ?? 0 };
}

/**
 * **作った字幕を、放送の字幕と同じ形式で返す** (`captions.json`)。設定がオフか、作っていなければ null。
 * 切った CM の中と、捨てた先頭の行は落とす
 */
export function generatedPages(recording: Recording): CaptionPages | null {
  if (!settings().autoCaptions) return null;
  const row = orm()
    .select({ lines: generatedCaptions.lines })
    .from(generatedCaptions)
    .where(
      and(
        eq(generatedCaptions.recording_id, recording.id),
        eq(generatedCaptions.state, "done"),
      ),
    )
    .get();
  if (row === undefined) return null;
  const ruler = rulerOf(recording);
  const shown = row.lines.flatMap((line) => {
    const at = playbackAt(line[0] / 1000, ruler);
    return typeof at === "number" ? [{ at, line }] : [];
  });
  return {
    v: 1,
    pages: shown.map(({ at, line }, i) => ({
      at,
      page: speechPage(
        line[2],
        line[1] - line[0],
        speechContinues(line, shown[i + 1]?.line),
      ),
    })),
    language: { index: 1, code: "jpn", label: "日本語 (自動生成)" },
  };
}

/** この機械で動かせるか。起動したときに 1 回だけ確かめる */
let available = false;
let stopped = true;
let timer: ReturnType<typeof setTimeout> | null = null;
let abort = new AbortController();
let busy = false;
let working = false;
/** 取得したバイト数。取得していなければ null */
let got: number | null = null;
/** モデルを取得し直す時刻。失敗していなければ 0 */
let modelRetryAt = 0;

/** 設定の画面に出す様子。動かせない機械では null (設定の行を出さない) */
export function generatedStatus(): GeneratedStatus | null {
  if (!available) return null;
  const pending = pendingGenerated();
  if (!settings().autoCaptions) return { state: "off", pending };
  if (tooSlow()) return { state: "slow" };
  if (got !== null) return { state: "download", got, total: MODEL.size };
  if (modelRetryAt > 0) return { state: "download-failed" };
  return { state: working ? "working" : "waiting", pending };
}

export type GeneratedStatus =
  | { state: "off"; pending: number }
  | { state: "slow" }
  | { state: "download"; got: number; total: number }
  | { state: "download-failed" }
  | { state: "working" | "waiting"; pending: number };

function schedule(wait: number): void {
  if (stopped) return;
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(() => void step(), wait);
  timer.unref?.();
}

/** モデルを取得する。取得できたら true */
async function fetchModel(signal: AbortSignal): Promise<boolean> {
  got = 0;
  emit("captions");
  let told = Date.now();
  try {
    await downloadModel(signal, (bytes) => {
      got = bytes;
      if (Date.now() - told < PROGRESS_EVERY) return;
      told = Date.now();
      emit("captions");
    });
    return true;
  } catch (error) {
    if (signal.aborted) return false;
    modelRetryAt = Date.now() + MODEL_RETRY;
    console.error(
      `[captions] 文字起こしのモデルを取得できませんでした。1 時間後に取得し直します: ${error}`,
    );
    return false;
  } finally {
    got = null;
    emit("captions");
  }
}

/** 1 本の録画の字幕を作って書く */
async function generate(
  recording: Recording,
  signal: AbortSignal,
): Promise<void> {
  const input = await speechInput(recording);
  if (input === "absent") {
    absent.set(recording.id, Date.now() + ABSENT_RETRY);
    return;
  }
  // 置き場にあるのに読めない録画は、待っても直らないので `absent` のように見直し続けない
  if (input === "unreadable") {
    writeGenerated(recording.id, {
      state: "failed",
      error: "元の TS を読めません",
    });
    return;
  }
  if (input === "silent") {
    writeGenerated(recording.id, { state: "empty" });
    return;
  }
  // 読み始めたときの物差し。途中で再エンコードが終わっても、これで元の TS の時刻に直せる
  const ruler: Ruler | null = input.encoded
    ? { kept: recording.cm_kept, skip: recording.encode_skip ?? 0 }
    : null;
  /*
   * ほかの重い処理が動いていない時間だけを数え、録画の長さを超えたら間に合わない機械とみなして止める。
   * エンコードやライブの変換に CPU を使われている間の遅さは、この機械の速さではないため
   */
  const limit = Math.max(
    LEAST_LIMIT,
    recording.duration_ms ?? recording.end_at - recording.start_at,
  );
  const slow = new AbortController();
  let spent = 0;
  const clock = setInterval(() => {
    if (!busyElsewhere()) spent += TICK;
    if (spent > limit) slow.abort();
  }, TICK);
  const release = reserveForAsr();
  try {
    const result = await transcribe(
      input.argv,
      AbortSignal.any([signal, slow.signal]),
    );
    if (signal.aborted) return;
    if (slow.signal.aborted) {
      store(TOO_SLOW, String(now()));
      console.warn(
        `[captions] 録画 ${recording.id} の文字起こしが録画の長さより長くかかるため、字幕の自動作成を止めました`,
      );
      return;
    }
    if (result.kind === "failed") {
      console.error(`[captions] 録画 ${recording.id}: ${result.reason}`);
      writeGenerated(recording.id, { state: "failed", error: result.reason });
      return;
    }
    const lines =
      result.kind === "silent"
        ? []
        : generatedLines(recording, result.tokens, ruler);
    writeGenerated(
      recording.id,
      lines.length === 0 ? { state: "empty" } : { state: "done", lines },
    );
  } finally {
    clearInterval(clock);
    release();
    // 待っている測定があれば、次の 1 本より先に始めさせる
    sendMeasureSignal("encode-end");
  }
}

async function step(): Promise<void> {
  timer = null;
  if (busy || stopped || !available || !settings().autoCaptions) return;
  busy = true;
  const { signal } = abort;
  let wait = IDLE;
  try {
    if (tooSlow()) return;
    if (!modelReady()) {
      if (Date.now() < modelRetryAt || !(await fetchModel(signal))) return;
      modelRetryAt = 0;
    }
    if (busyElsewhere()) return;
    const recording = nextGenerated();
    if (recording === undefined) return;
    working = true;
    emit("captions");
    try {
      await generate(recording, signal);
    } catch (error) {
      if (signal.aborted) return;
      console.error(`[captions] 録画 ${recording.id}: ${error}`);
      writeGenerated(recording.id, { state: "failed", error: String(error) });
    }
    wait = GAP;
  } catch (error) {
    console.error(`[captions] ${error}`);
  } finally {
    busy = false;
    if (working) {
      working = false;
      emit("captions");
    }
    // オフにしてすぐオンにし直したときは、止めた回が終わってから始める
    schedule(signal.aborted ? 0 : wait);
  }
}

/** 始める (`runtime.start`)。動かせない機械では何もしない */
export function startGeneratedCaptions(): void {
  if (!stopped) return;
  stopped = false;
  abort = new AbortController();
  void asrAvailable().then((ok) => {
    available = ok;
    if (ok) schedule(START_DELAY);
  });
}

/** 止める (`runtime.stop`)。途中の 1 本は書かず、次の起動で最初から作る */
export function stopGeneratedCaptions(): void {
  stopped = true;
  abort.abort();
  if (timer !== null) clearTimeout(timer);
  timer = null;
}

/** 設定を切り替えたあとに呼ぶ。オンならすぐ始め、オフなら動いているものを止めてモデルを消す */
export function switchGeneratedCaptions(on: boolean): void {
  abort.abort();
  abort = new AbortController();
  modelRetryAt = 0;
  if (on) {
    store(TOO_SLOW, "");
    schedule(0);
  } else removeModel();
  emit("captions");
}

import { once } from "node:events";
import { existsSync, mkdirSync, type Stats, statSync } from "node:fs";
import { dirname, extname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import type { EitEvent } from "@danything/arib/eit";
import { MmtServiceFilter } from "@danything/arib/mmt-service-filter";
import { ServiceFilter } from "@danything/arib/service-filter";
import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";

import { RECORDED_EXT } from "#lib/source.js";
import { TsHead } from "#lib/ts/ts-head.js";

import { time as clockOf } from "../format";
import {
  isSatellite,
  type Recording,
  type Reservation,
  type Transport,
} from "../types";
import { NO_CHANNEL, placesOfService } from "./agent-channels";
import type { Place } from "./agent-order";
import { CAPTION_SETTLE, kickCaptionIndex } from "./caption-index";
import { scheduleJikkyoSave } from "./jikkyo-save";
import { config } from "./config";
import { now, orm, tryWrite } from "./db";
import {
  activeEncodeJob,
  aribServiceId,
  encodeInput,
  enqueue,
  placing,
} from "./encoder";
import { savePrograms } from "./epg";
import { emit } from "./events";
import { retireMissing } from "./files";
import { fileSize, modifiedAt, removeIfExists } from "./fsx";
import { libraryCandidates, libraryPath, recordedPath } from "./library";
import { refreshLineup } from "./lineup-follow";
import {
  removeSidecars,
  sidecarPaths,
  thumbnailPlace,
  writeThumbnail,
} from "./metadata";
import { PfEvent } from "./pf-event";
import { saveRecordedBml } from "./recorded-bml";
import { recordedMedia } from "./recorded-broadcast";
import { fillTsHead, recordingSummary } from "./recording";
import { DropPlaces } from "./recording-drops";
import { appendRecording } from "./recording-io";
import {
  JUDGE_INTERVAL,
  retimeAction,
  retimeEpgReader,
  RetimeWatch,
} from "./retime";
import { duplicateAtStart } from "./rules";
import { programs, recordings, reservations, rules, services } from "./schema";
import { seriesParts } from "./series-heads";
import { settings } from "./settings";
import {
  ensureDir,
  reachable,
  readReachable,
  StorageUnreachable,
} from "./storage";
import { placeFile } from "./storage-copy";
import { chunks } from "./stream";
import { parseTitle } from "./title";
import {
  expectTransport,
  openChannel,
  recordingUse,
  type StreamUse,
  TransportChangedError,
  TuneError,
} from "./tuner";
import { notify } from "./webhook";

/**
 * 録り始めてから PMT でコピー禁止と分かり、1 バイトも保存しなかった録画の理由
 * (番組表が古い・無かったとき。ふだんは予約の時点で止まる。`format.COPY_NEVER_REASON`)
 */
const COPY_NEVER_RECORDING = "コピー禁止の番組なので録画しませんでした";

/** 録画中のストリームを止めるための手段。プロセス内にしか無いので再起動で失われる (起動時に回収する。`recoverOrphanedRecordings`) */
const active = new Map<number, AbortController>();

export function activeRecordingIds(): number[] {
  return [...active.keys()];
}

export function stopRecording(recordingId: number): void {
  active.get(recordingId)?.abort();
}

function fail(recordingId: number, reason: string): void {
  /*
   * 理由を書けば状態は決まる (recordings.state は生成列)。空の理由も失敗なので「理由不明」にする
   * (空のままだと、詳細に失敗の理由が出ない)。
   * チューナーを使うのも終わりなので、録り終えた時刻も同時に埋める
   */
  const error = reason || "理由不明";
  orm()
    .update(recordings)
    .set({
      error,
      finished_at: sql`COALESCE(${recordings.finished_at}, ${now()})`,
      updated_at: now(),
    })
    .where(eq(recordings.id, recordingId))
    .run();
  emit("recordings");
  const rec = recordingById(recordingId);
  if (rec !== undefined) {
    notify({
      event: "recording.failed",
      text: `録画に失敗しました: ${rec.name} (${rec.service_name})`,
      recording: recordingSummary(rec),
      error,
    });
  }
  // 予約側には何も書かない。失敗したことは録画の行が持っている
}

function recordingById(id: number): Recording | undefined {
  return orm().select().from(recordings).where(eq(recordings.id, id)).get();
}

/** 予約から録画の行を作る。スケジューラは、録り始めた時刻を書くのと同じトランザクションの中で呼ぶ */
export function createRecording(reservation: Reservation): Recording {
  const service = orm()
    .select()
    .from(services)
    .where(eq(services.id, reservation.service_id))
    .get();
  const program = orm()
    .select()
    .from(programs)
    .where(eq(programs.id, reservation.program_id))
    .get();

  /*
   * 名前と概要は**録り始める瞬間の番組表**から取る。
   *
   * 番組表は放送直前まで書き換わる (「[新]」が付く、サブタイトルが入る、
   * 誤字が直る)。予約の行が追い付くのは番組表を取得し終えたとき (`epg.settle`) だけ
   * なので、そのまま写すと**古い名前で保存先に並ぶ**ことがある。
   *
   * 逆に、録り終えたあとは動かさない。番組表の行は 24 時間で消えるうえ、
   * ファイル名も画面に出す番組情報 (DB) も既に固まっている (docs/data.md)。
   *
   * シリーズ名 (= エンコードしたものを置くフォルダ) は学んだ先頭で切る (`series-heads.seriesParts`)。
   * 録っている間に p/f で名前が変われば切り直し (`refreshFromPf`)、**録り終えたあとは書き換えない**。
   * あとで学んだ先頭が変わっても、置いたファイルは動かさない (「まとめて表示」は番組名から決め直す)
   */
  const name = program?.name ?? reservation.name;
  const description = program?.description ?? reservation.description;
  // 詳細 (拡張形式) は番組表にしか無い。予約の行は持っていないので program からだけ取る
  const extended = program?.extended ?? null;
  const parsed = seriesParts(name, parseTitle(name).subtitle);
  const at = now();

  const { id } = orm()
    .insert(recordings)
    // finished_at を入れないので、この行は「録画中」として読まれる
    .values({
      reservation_id: reservation.id,
      program_id: reservation.program_id,
      service_id: reservation.service_id,
      service_name: service?.name ?? "",
      name,
      series: parsed.series,
      subtitle: parsed.subtitle,
      description,
      extended,
      start_at: reservation.start_at,
      end_at: reservation.end_at,
      /*
       * **譲った区間を写す。** チューナーの取り合いで先頭か末尾を譲ったときだけ
       * 入っている (`conflict.ts` の「入るところまで録る」)。一覧で
       * 先頭が欠けていると示すのに要る
       */
      record_from: reservation.record_from,
      record_to: reservation.record_to,
      audio_type: program?.audio_type ?? null,
      // 番組表の行は 24 時間で消える。録り直しのときにも要るので写しておく
      genre_detail: program?.genre_detail ?? null,
      // エンコードしたものの音声トラックに番組表と同じ名前を入れるのに要る (`audioTitles`)
      audios: program?.audios ?? null,
      // 番組詳細の「第 N 話」と、同じ回の見分け (`episode.episodeOf`) に要る。番組表の行は 24 時間で消える
      series_episode: program?.series_episode ?? null,
      series_last_episode: program?.series_last_episode ?? null,
      series_repeat: program?.series_repeat ?? null,
      created_at: at,
      updated_at: at,
    })
    .returning({ id: recordings.id })
    .get()!;
  /*
   * ファイル名は録画 ID を含めるため、行を作ってからでないと決まらない。
   * 拡張子は伝送の形式で決まる (`RECORDED_EXT`。4K の局は 1 局に絞った TLV を `.mmts` で置く)
   */
  const path = recordedPath(
    {
      id,
      series: parsed.series,
      subtitle: parsed.subtitle,
      start_at: reservation.start_at,
    },
    RECORDED_EXT[service?.transport ?? "ts"],
  );
  orm()
    .update(recordings)
    .set({ ts_path: path })
    .where(eq(recordings.id, id))
    .run();

  return recordingById(id)!;
}

/**
 * 予約を録画に移す。ストリームの読み出しは待たずにバックグラウンドで動かし、
 * 呼び出し側 (スケジューラの tick) を塞がないようにする。
 *
 * `after` は、同じ定期チェックで止めた録画の利用者。チューナーを使うとき、エージェントはそれらを
 * もう離れたものとして選ぶ (引き継ぎ。docs/agent.md「選ぶ順の約束」)。
 * `recording` は、先に作ってある録画の行 (`scheduler.tick`)
 */
export async function startRecording(
  reservation: Reservation,
  after: readonly StreamUse[] = [],
  recording: Recording = createRecording(reservation),
): Promise<Recording> {
  emit("recordings");
  /*
   * **「同じ回は最初の放送だけ」のルールの予約は、録り始めに同じ回かを見直す** (`pump`)。
   * やめたものに「録画を開始しました」を送らないよう、通知は見直したあと
   */
  const checks = ruleDedupes(reservation);
  if (!checks) announce(recording);
  launch(recording, after, checks);
  return recording;
}

/** 録画を開始したと知らせる (`recording.started`) */
function announce(recording: Recording): void {
  notify({
    event: "recording.started",
    text: `録画を開始しました: ${recording.name} (${recording.service_name})`,
    recording: recordingSummary(recording),
  });
}

/** 「同じ回は最初の放送だけ」を入れた、有効なルールの予約か (`duplicateAtStart` と同じ条件)。手動の予約は見ない */
function ruleDedupes(reservation: Reservation): boolean {
  if (reservation.manual || reservation.rule_id === null) return false;
  const rule = orm()
    .select({ dedupe: rules.dedupe, enabled: rules.enabled })
    .from(rules)
    .where(eq(rules.id, reservation.rule_id))
    .get();
  return rule?.dedupe === true && rule.enabled;
}

/**
 * 読み出しをバックグラウンドで動かす。止める手段 (`active`) はここで立てる。
 * `checks` は録り始めに同じ回かを見直すか (`startRecording`)。見直すものは、開始の通知も `pump` が送る
 */
function launch(
  recording: Recording,
  after: readonly StreamUse[] = [],
  checks = false,
): void {
  const controller = new AbortController();
  active.set(recording.id, controller);
  void pump(recording, controller, after, checks).catch((error) => {
    active.delete(recording.id);
    try {
      fail(recording.id, String(error));
    } catch (thrown) {
      // DB に書けない (容量不足など)。行は録画中のまま残り、書けるようになったら `failStrayRecordings` が終える
      console.error(
        `[recorder] 録画 ${recording.id} の終わりを書けませんでした: ${thrown} (${error})`,
      );
    }
  });
}

/**
 * **録っている番組の EIT[p/f] で、番組の情報を書き直す** (番組表の行と録画の行)。
 *
 * 録画の行は録り始める瞬間の番組表から作る (`createRecording`) が、その番組表は数日前に取得したもので、
 * 局によっては話数を放送の直前の p/f にしか載せない (実機の BS日テレ。数日前の番組表では概要が空、
 * p/f の概要に「第 5 話　副題」)。書き直さないと、あとで別の局に来る同じ回と突き合わせられない
 * (`rules.recordedEpisodes` は録画の行の名前・概要・詳細から回を読む)。
 *
 * **空では塗り潰さない** (`epg.savePrograms` と同じ)。シリーズ記述子は p/f が言っていれば (`series` が
 * undefined でなければ) その値にする。時刻は書かない (延長の追従は `extendIfLonger`)
 */
function refreshFromPf(recording: Recording, event: EitEvent): void {
  const extended =
    Object.keys(event.extended).length === 0 ? null : event.extended;
  const said = event.series !== undefined;
  /** 中身のあるものだけ書く */
  const text = {
    ...(event.name === "" ? {} : { name: event.name }),
    ...(event.description === "" ? {} : { description: event.description }),
    ...(extended === null ? {} : { extended }),
  };
  const at = now();
  if (recording.program_id !== null) {
    orm()
      .update(programs)
      .set({
        ...text,
        ...(said
          ? {
              series_id: event.series?.seriesId ?? null,
              series_repeat: event.series?.repeatLabel ?? null,
              series_episode: event.series?.episode ?? null,
              series_last_episode: event.series?.lastEpisode ?? null,
              series_name: event.series?.name ?? null,
            }
          : {}),
        updated_at: at,
      })
      .where(eq(programs.id, recording.program_id))
      .run();
  }
  const renamed = text.name ?? recording.name;
  const parsed = seriesParts(renamed, parseTitle(renamed).subtitle);
  orm()
    .update(recordings)
    .set({
      ...text,
      series: parsed.series,
      subtitle: parsed.subtitle,
      ...(said
        ? {
            series_episode: event.series?.episode ?? null,
            series_last_episode: event.series?.lastEpisode ?? null,
            series_repeat: event.series?.repeatLabel ?? null,
          }
        : {}),
      updated_at: at,
    })
    .where(eq(recordings.id, recording.id))
    .run();
}

/**
 * **録り始めてから同じ回をもう録ってあると分かった録画を、無かったことにする** (`duplicateAtStart`)。
 *
 * 書いたのは開始マージンと数秒ぶんだけなので、ファイルも録画の行も消す (失敗にすると、録らないと
 * 決めたものが一覧に失敗として残る)。予約は「録画しない」(`skipped`) にして理由を持たせる。
 * **録り始めた時刻 (`started_at`) は消さない。** スケジューラ・チューナーの割り振り・ルールの当て直しは
 * どれも録り始めていない予約だけを対象にするので、もう一度録り始めない。手で予約し直せば録れる
 * (`reservations.reserve` が録り始めた時刻を空に戻す)
 */
function skipDuplicate(recording: Recording, reason: string): void {
  discardRecording(recording);
  if (recording.reservation_id !== null) {
    orm()
      .update(reservations)
      .set({ state: "skipped", conflict_reason: reason, updated_at: now() })
      .where(
        and(
          eq(reservations.id, recording.reservation_id),
          eq(reservations.state, "scheduled"),
        ),
      )
      .run();
  }
  console.log(
    `[recorder] 録画をやめました: ${recording.name} (${recording.service_name})。${reason}`,
  );
  emit("recordings");
  emit("reservations");
}

/**
 * 録らないと決めた録画の、元の TS と録画の行を消す (`skipDuplicate`。`moveReservation` は予約の書き換えと同じトランザクションで消す)。
 * 録画中に作るほかの行は無い (エンコードのジョブ・CM 検出の材料・字幕のインデックスは録り終えてから作る)
 */
function discardRecording(recording: Recording): void {
  removeIfExists(recording.ts_path);
  orm().delete(recordings).where(eq(recordings.id, recording.id)).run();
}

/** 放送時刻が後ろへ動いて録画をやめたときの、予約の移す先 (`judgeRetime`) */
interface Retime {
  startAt: number;
  endAt: number;
  /** 判定したときに読んだ、予約の録り始めた時刻。移すときに、これが変わっていないことを確かめる */
  startedAt: number;
}

/**
 * **繰り下げを 1 回判定する** (`retime.retimeAction`)。移すと決めたら移す先を返す。
 * 終わりを延ばしたとき・録る番組が「いま」に来たときは `"done"` を返し、呼ぶ側はもう判定しない
 */
function judgeRetime(
  recording: Recording,
  watch: RetimeWatch,
): Retime | "done" | null {
  if (watch.onAir) return "done";
  if (recording.reservation_id === null) return "done";
  const rec = orm()
    .select({ end_at: recordings.end_at, record_to: recordings.record_to })
    .from(recordings)
    .where(eq(recordings.id, recording.id))
    .get();
  const held = orm()
    .select({
      state: reservations.state,
      started_at: reservations.started_at,
      retimed_at: reservations.retimed_at,
    })
    .from(reservations)
    .where(eq(reservations.id, recording.reservation_id))
    .get();
  // 取り消した予約は動かさない (録画は取り消しが止める)。予約がこの形から戻ることは無いので、もう判定しない
  if (
    rec === undefined ||
    held === undefined ||
    held.state !== "scheduled" ||
    held.started_at === null
  )
    return "done";
  const action = retimeAction({
    until: recordingUntil(rec),
    onAir: watch.onAir,
    otherOnAir: watch.otherOnAir,
    following: watch.following,
    followingUndecided: watch.followingUndecided,
    scheduled: watch.scheduled,
    moved: held.retimed_at !== null,
    now: Date.now(),
    startMargin: config.startMargin,
  });
  if (action === null) return null;
  if (action.kind === "extend") {
    console.log(
      `[recorder] 録画 ${recording.id}: 放送時刻が ${clockOf(action.startAt)} からに変わりました。` +
        `録り直しが間に合わないので録画を続けます`,
    );
    extendIfLonger(recording, action.endAt);
    return "done";
  }
  const minutes = Math.round((action.startAt - recording.start_at) / 60_000);
  console.log(
    `[recorder] 録画 ${recording.id}: 放送時刻が ${clockOf(action.startAt)} からに変わりました (${minutes} 分の繰り下げ)。` +
      `録画を中断し、予約を移します`,
  );
  return {
    startAt: action.startAt,
    endAt: action.endAt,
    startedAt: held.started_at,
  };
}

/**
 * **放送時刻が後ろへ動いた録画をやめ、予約を新しい時刻に移す** (`judgeRetime`)。
 *
 * 書いたのは番組の前の放送だけなので、ファイルも録画の行も消す (`skipDuplicate` と同じ)。予約は録り始めていない形に戻し
 * (`started_at` を空に戻す)、新しい時刻でチューナーを割り振り直す。新しい開始が来れば、スケジューラがふつうに録り始める。
 * 番組表の行にも新しい時刻を書く。書かないと、次の番組表の取得のあとの追従 (`epg.syncReservationTimes`) が予約を古い時刻へ戻す。
 *
 * 予約は、判定したときと同じ録り始めた時刻のまま「録画予定」で、まだ移していないときだけ書き換える。
 * 当たらなければ (人が取り消した・録り直した) 移さずに false を返し、呼ぶ側はふつうに録画を終える。
 * 開始を知らせたあと (`announced`) なら、終わりの通知を「録画失敗」で送る (このあと録画完了も録画失敗も来ない)。
 * 開始を知らせる前なら何も送らない。録り直しは「録画開始」から知らせる
 */
async function moveReservation(
  recording: Recording,
  to: Retime,
  announced: boolean,
): Promise<boolean> {
  const at = now();
  const row = recordingById(recording.id) ?? recording;
  /*
   * 予約の書き換えと録画の行の削除は 1 つのトランザクションで行う。途中で落ちても、録画の行が無いのに予約が
   * 録り始めたままのもの (もう録り始めない) や、予約を移したのに録画中の行が残るものを作らない。ファイルは書き終えてから消す
   */
  const moved = orm().transaction((tx) => {
    /*
     * 番組表の行は、予約を移せなくても新しい時刻にする。p/f と番組表がそろって言っている放送の時刻で、
     * 録画の行 (ここまで録ったもの) の時刻とは別のもの
     */
    if (recording.program_id !== null) {
      tx.update(programs)
        .set({ start_at: to.startAt, end_at: to.endAt, updated_at: at })
        .where(eq(programs.id, recording.program_id))
        .run();
    }
    if (recording.reservation_id === null) return undefined;
    const done = tx
      .update(reservations)
      .set({
        start_at: to.startAt,
        end_at: to.endAt,
        started_at: null,
        record_from: null,
        record_to: null,
        conflict_reason: null,
        retimed_at: at,
        updated_at: at,
      })
      .where(
        and(
          eq(reservations.id, recording.reservation_id),
          eq(reservations.state, "scheduled"),
          eq(reservations.started_at, to.startedAt),
          isNull(reservations.retimed_at),
        ),
      )
      .returning({ id: reservations.id })
      .get();
    if (done !== undefined)
      tx.delete(recordings).where(eq(recordings.id, recording.id)).run();
    return done;
  });
  emit("programs");
  if (moved === undefined) {
    console.warn(
      `[recorder] 録画 ${recording.id}: 予約が変わっていたので移しません。録画をここで終えます`,
    );
    return false;
  }
  removeIfExists(row.ts_path);
  emit("recordings");
  /*
   * 新しい時刻でチューナーを割り振り直す。scheduler は recorder を読むので、ここで読む。
   * 割り振れなくても移したことは変わらない (次の割り振りで決まる)
   */
  try {
    const { resolveConflicts } = await import("./scheduler");
    await resolveConflicts();
  } catch (error) {
    console.warn(
      `[recorder] 録画 ${recording.id}: チューナーを割り振り直せませんでした: ${error}`,
    );
  }
  emit("reservations");
  if (announced) {
    const after = orm()
      .select({
        state: reservations.state,
        conflict_reason: reservations.conflict_reason,
      })
      .from(reservations)
      .where(eq(reservations.id, moved.id))
      .get();
    const clock = clockOf(to.startAt);
    notify({
      event: "recording.failed",
      text: `録画を中断しました: ${row.name} (${row.service_name})`,
      recording: recordingSummary(row),
      error:
        after?.state === "conflict"
          ? `放送時刻が変わったため、${clock} からの予約に移しましたが、録画できません: ${after.conflict_reason ?? ""}`
          : `放送時刻が変わったため、${clock} から録り直します`,
    });
  }
  return true;
}

/** 選局を試す回数と、次に試すまでの間 (ms) */
const OPEN_RETRIES = 5;
const OPEN_RETRY_WAIT = 2000;

/**
 * 掛け直すまで待つ。**録画を止めたら、そこで待つのをやめる。** 最後まで待っていた頃は、選局の答えを待っている間に
 * 取り消すと、行が 2 秒「録画中」のまま残った
 */
async function retryWait(signal: AbortSignal): Promise<void> {
  await sleep(OPEN_RETRY_WAIT, undefined, { signal }).catch(() => undefined);
}

/**
 * チューナーが空くのを少し待つ。
 *
 * 使えない理由は「本当に足りない」だけとは限らない。番組の先頭を数秒落としてでも
 * 録れたほうがいいので、すぐには打ち切らない。
 */
async function openWithRetry(
  open: (signal: AbortSignal) => Promise<ReadableStream<Uint8Array>>,
  signal: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  let last: unknown;
  for (let attempt = 0; attempt < OPEN_RETRIES; attempt++) {
    if (signal.aborted) throw new Error("録画が中止されました");
    try {
      return await open(signal);
    } catch (error) {
      // 形式が変わったのは、掛け直しても変わらない (スキャンし直すまで)
      if (error instanceof TransportChangedError) throw error;
      last = error;
      if (attempt < OPEN_RETRIES - 1) {
        await retryWait(signal);
      }
    }
  }
  throw new Error(
    `チューナーを ${OPEN_RETRIES} 回試しましたが確保できませんでした: ${last}`,
  );
}

/**
 * 放送の延長に追い付く。**録画中の TS に入っている EIT[p/f] を見る。**
 *
 * **問い合わせる相手が要らない。**
 * いま録っているチャンネルの TS にそのまま流れてくるので、読むだけで分かる。
 *
 * 縮む方向には追わない。番組表が短くなったからといって録画を早く切ると、
 * 実際にはまだ流れていたときに取り返しがつかない。
 */
function extendIfLonger(recording: Recording, endAt: number): void {
  const current = orm()
    .select({ end_at: recordings.end_at, record_to: recordings.record_to })
    .from(recordings)
    .where(eq(recordings.id, recording.id))
    .get();
  if (current === undefined || endAt <= current.end_at) return;

  const at = now();
  orm()
    .update(recordings)
    .set({ end_at: endAt, updated_at: at })
    .where(eq(recordings.id, recording.id))
    .run();
  if (recording.reservation_id !== null) {
    orm()
      .update(reservations)
      .set({ end_at: endAt, updated_at: at })
      .where(eq(reservations.id, recording.reservation_id))
      .run();
  }
  const minutes = Math.round((endAt - current.end_at) / 60000);
  console.log(
    `[recorder] 放送が延びました: ${recording.name} (+${minutes} 分)` +
      // 末尾を譲っていれば譲った時刻で止める (`recordingUntil`)。後ろの録画がそのチューナーを使う
      (current.record_to === null
        ? ""
        : `。末尾を後ろの録画に譲っているので ${clockOf(current.record_to)} で止めます`),
  );
  emit("recordings");
  emit("reservations");
}

/** 実際に録れた長さを足す。再開したぶんも合算するので加算にする */
function addDuration(recordingId: number, ms: number): void {
  if (ms <= 0) return;
  orm()
    .update(recordings)
    .set({ duration_ms: sql`COALESCE(${recordings.duration_ms}, 0) + ${ms}` })
    .where(eq(recordings.id, recordingId))
    .run();
}

/**
 * 録画のドロップを数えるもの。**数えない録画なら null** (4K の局 (TLV)、数えていなかった録画の続き)。
 * 録り始めなら、数えていることを行に書いておく
 */
function dropCounter(
  recording: Recording,
  transport: Transport,
  path: string,
): DropPlaces | null {
  if (transport !== "ts") return null;
  if ((fileSize(path) ?? 0) === 0) {
    saveDrops(recording.id, []);
    return new DropPlaces(recording, null);
  }
  if (recording.drop_places === null) return null;
  const at = Date.now();
  return new DropPlaces(recording, {
    places: recording.drop_places,
    writtenAt: Math.min(modifiedAt(path) ?? at, at),
  });
}

/**
 * 録っている間に DB へ書く (ドロップ・番組表・延長など)。**書けなくても録画は続ける** (null を返す)。
 * 録る処理の中で例外を出すと選局を取り直し、本物の抜けを作る
 */
function whileRecording<T>(
  recordingId: number,
  what: string,
  write: () => T,
): T | null {
  return tryWrite(`[recorder] 録画 ${recordingId}: ${what}`, write);
}

/** ドロップのか所を行に書く。いつも配列ごと書くので、書けなかった回のぶんは次に書けたときに追いつく */
function saveDrops(recordingId: number, places: number[] | null): void {
  whileRecording(recordingId, "ドロップ", () =>
    orm()
      .update(recordings)
      .set({ drop_places: places })
      .where(eq(recordings.id, recordingId))
      .run(),
  );
}

/**
 * 録画中に取得した番組表を書き出す間隔。
 *
 * **ただで手に入るぶん。** 録画で開いているチャンネルには EIT[schedule] も
 * 流れてきているので、読んで捨てる理由が無い。番組表の取得がそのチャンネルへ
 * 行く手間がまるごと省ける
 */
const EPG_SAVE_INTERVAL = 5 * 60_000;

async function pump(
  recording: Recording,
  controller: AbortController,
  after: readonly StreamUse[],
  checks: boolean,
): Promise<void> {
  const path = recording.ts_path!;
  mkdirSync(dirname(path), { recursive: true });
  /** 開始の通知。見直すもの (`checks`) は、録ると決まったとき (か終わるとき) に 1 回だけ送る */
  let announced = !checks;
  const announceOnce = () => {
    if (announced) return;
    announced = true;
    const row = recordingById(recording.id);
    if (row !== undefined) announce(row);
  };

  const service = orm()
    .select()
    .from(services)
    .where(eq(services.id, recording.service_id))
    .get();
  if (service === undefined) {
    announceOnce();
    fail(
      recording.id,
      "局の情報がありません。チャンネルスキャンをやり直してください",
    );
    active.delete(recording.id);
    return;
  }
  /*
   * **物理チャンネルを丸ごと開いて、こちらで局を選り分ける。**
   *
   * エージェントは中身を読まないので、1 本の TS にその中継に入っている局が
   * 全部流れてくる。そのまま保存すると 1 つの録画に複数の番組が入る
   * (実機の TOKYO MX は MX1 と MX2 が同居している)。
   * 4K の局 (TLV) も同じで、1 局に絞った TLV のまま置く (`MmtServiceFilter`。画質を落とさない。docs/library.md)
   */
  const filter = recordFilter(service.transport, service.service_id);
  const eventId =
    recording.program_id === null ? null : recording.program_id % 100000;
  /*
   * **録る番組がまだ始まっていない間、放送時刻が後ろへ動いていないかを見る** (`retime.ts`)。
   * 続きから録るもの (再起動をまたいだもの) は見ない。番組をもう書いたかが分からない
   */
  let watch =
    eventId !== null &&
    recording.reservation_id !== null &&
    (fileSize(path) ?? 0) === 0
      ? new RetimeWatch(service.service_id, eventId)
      : null;
  /*
   * 同じ TS から番組表も読む。**延長の追従はここから。**
   * 番組情報を誰かに聞き直す必要は無い。4K の局は MH-EIT を読む (`MmtEpgReader`)。
   * 読んだ p/f と番組表は繰り下げの判定にも渡す
   */
  const epg = retimeEpgReader(service.transport, (section) =>
    watch?.note(section),
  );
  /** 放送時刻が後ろへ動いたので録画をやめたときの、予約の移す先 (`moveReservation`) */
  let retime: Retime | null = null;
  /** 最後に繰り下げを判定した時刻 */
  let judgedAt = 0;

  let written = 0;
  /** 選局の答えの形式が控えと違った (`expectTransport`)。そこで録画を終える */
  let transportChanged: TransportChangedError | null = null;
  /** いまコピー禁止で保存を止めているか (変わり目でだけログに出す) */
  let copyNever = false;
  /**
   * 番組が始まってから書いたか。開始マージンのぶん (前の番組) は数えない。そこを書いていても、
   * 番組が始まった時点で禁止なら録画をやめる。再起動をまたいで続きから録るときは、
   * 番組の途中までもう書いてあるものとして扱う (`recoverOrphanedRecordings`)
   */
  let wroteProgram =
    Date.now() > recording.start_at && (fileSize(path) ?? 0) > 0;
  /** 始めから禁止だったので録画をやめたか。前の番組のぶんを書いていても失敗にする */
  let stoppedForCopyNever = false;
  /*
   * **書いた TS の先頭の放送時刻を測る** (`recordings.ts_head`。実況のコメントを録画中の追っかけでも合わせるため)。
   * 測れるのはファイルの先頭から書くときだけ。再起動をまたいで続きを足すときは、もう先頭が過ぎている
   * (そのときはエンコードのときに測る。`recorded-bml.ts`)。測れたら行に書いて、あとは渡さない。
   * 4K の局 (TLV) は PCR を持たないので測らない (実況のコメントは録り始める予定の時刻で合わせる。`recording.tsHeadOf`)
   */
  let measure =
    service.transport === "ts" &&
    recording.ts_head === null &&
    (fileSize(path) ?? 0) === 0
      ? new TsHead()
      : null;
  const drops = dropCounter(recording, service.transport, path);
  /** 録画を止めた時刻。止めてから `finally` に着くまで、取り直しの待ちで遅れることがある */
  let stoppedAt: number | null = null;
  controller.signal.addEventListener(
    "abort",
    () => {
      stoppedAt = Date.now();
    },
    { once: true },
  );
  /*
   * **録り始めに、その番組の EIT[p/f] を 1 回読む** (`refreshFromPf`)。局によっては話数を放送の直前の
   * p/f にしか載せないので、番組の情報を書き直す。続きから録るとき (再起動をまたいだとき) は読まない
   * (もう読んである)。届かなければ打ち切って、そのまま録る (`PF_WAIT`)
   */
  let pf =
    eventId !== null && (fileSize(path) ?? 0) === 0
      ? new PfEvent(service.service_id, eventId, service.transport)
      : null;
  // p/f を読まないものは、同じ回を確かめ直せないので録ると決まっている。開始はすぐ知らせる
  if (pf === null) announceOnce();
  /**
   * 書き直した情報で、同じ回をもう録ってあると分かったときの理由 (`rules.duplicateAtStart`)。
   * 見るのは「同じ回は最初の放送だけ」のルールの予約 (`checks`) だけ
   */
  let duplicate: string | null = null;
  // 何を使っているのかが設定の「チューナー」に出る。番組名は載せず、ID だけ渡して表示する側で引く
  const use = recordingUse(recording.id);
  /** ファイルに書けなくなった理由 (容量不足など) */
  let unwritable: Error | null = null;
  /** 録画を失敗にする理由 */
  let failure: string | null = null;

  try {
    // 追記で開く (再起動をまたいで再開したときに、それまでの分を消さない。`appendRecording`)
    const sink = appendRecording(path);
    /*
     * **書けなくなったら録画を失敗で終える。** エラーになったストリームには二度と書けないので、選局を取り直しても続きは録れない。
     * 受け取る関数を付けないと、Node の決まりで `error` がプロセスごと落とす
     */
    sink.on("error", (error: Error) => {
      unwritable ??= error;
      controller.abort();
    });
    // 実際に受け取っていた時間を測る。番組表の尺は予定でしかなく、
    // 途中で止めたときやチューナーを取るのに手間取ったときは実物と合わない。
    // 再開したときは足していく (ファイルも追記なので合計が実物になる)
    const from = Date.now();
    let savedEpgAt = from;
    let interrupted = 0;

    try {
      /*
       * **選局は自分から切るまで終わらない。** 向こうから終わったなら (EOF でも
       * 例外でも) チューナーを取り上げられたか切れたかで、終了時刻 (自分の abort) までは取り直す。
       * EOF を正常終了と読むと、チューナーを取り上げられた録画が末尾の欠けたまま「録れた」に
       * なる (HTTP 越しでは失敗も正常終了に見える。`agent/conformance.test.ts`)。
       * 例外で抜けると、エージェントの Pod を入れ替えただけで番組が丸ごと失敗する (実機)
       */
      // 引き継ぎは最初に使うときだけ。取り直すころには、止めた録画はもう離れている
      let handoff = after;
      /** いま録っているエージェント (`recordings.agent_id`) */
      let agentId: number | null = null;
      while (!controller.signal.aborted) {
        /** 切れた理由。EOF なら null のまま */
        let broke: unknown = null;

        let stream: ReadableStream<Uint8Array>;
        try {
          const leaving = handoff;
          handoff = [];
          stream = await openWithRetry(
            (signal) =>
              openChannel(
                service.type,
                /*
                 * 掛け直すたびに引き直す。放送の一覧が変わってチャンネルを書き換えたら、新しいほうへ行く。
                 * どのエージェントに送るかも掛け直すたびに決める (`tuner.openChannel`)。エージェントが落ちて切れた録画は、
                 * 同じ TS を受けられるほかのエージェントに空きがあればそちらで続く
                 */
                placesOf(service.id),
                signal,
                use,
                undefined,
                leaving,
                null,
                /*
                 * **録る局を渡す。** エージェントは選局の先頭で、この局の PAT・PMT と ECM の答えがそろえば流し始める。
                 * 渡さないと同じ TS の全部の局の PMT を待ち、そろわないまま溜める上限 (8 MB) に達して、
                 * 局の先頭をスクランブルされたまま流していた (#3431。BS の局で 2.3 秒ぶん)。録画はこの局だけを残す (`recordFilter`)
                 */
                service.service_id,
                null,
                // 有料の局は、契約のあるカードで復号するエージェントに振り分ける (`agent-cards.keyRanks`)
                service.id,
              )
                // 選局の答えの形式が控えと違えば録らない。TS の読み方で TLV を読んでも、その逆でも、1 バイトも書けない
                .then((opened) => {
                  // どのエージェントで録ったかを残す (有料の番組を復号できたとき、そのエージェントのカードを契約中にする。`contracts.noteDecoded`)
                  if (opened.place.agent !== agentId) {
                    agentId = opened.place.agent;
                    whileRecording(recording.id, "録ったエージェント", () =>
                      orm()
                        .update(recordings)
                        .set({ agent_id: agentId })
                        .where(eq(recordings.id, recording.id))
                        .run(),
                    );
                  }
                  return expectTransport(opened, service.transport);
                })
                .catch((error: unknown) => {
                  /*
                   * **衛星で選局できなかったら、放送の一覧を読み直す** (`lineup-follow.refreshLineup`)。
                   * 再編で TS が移ったのなら、書き換えたあとの掛け直しで録れる
                   */
                  if (error instanceof TuneError && isSatellite(service.type)) {
                    void refreshLineup(service.type).catch(() => undefined);
                  }
                  throw error;
                }),
            controller.signal,
          );
        } catch (error) {
          // **取り直せなくても失敗にしない。** エージェントの Pod 入れ替えは
          // openWithRetry の数十秒を超えることがあり、そこで失敗にすると
          // 「終了時刻まで掛け直す」という上の約束を破って番組を丸ごと
          // 落とす。終了時刻 (自分での abort) が来るまでは待って掛け直す
          if (controller.signal.aborted) break;
          /*
           * **形式が変わったと分かったら、そこで録画を終える。** スキャンし直すまで何度掛け直しても同じ答えが返り、
           * そのたびにチューナーを取る。それまでに録れたぶんは残す
           */
          if (error instanceof TransportChangedError) {
            transportChanged = error;
            break;
          }
          interrupted++;
          console.warn(
            `[recorder] 録画 ${recording.id}: 選局を取り直せません (${interrupted} 回目: ${error})。` +
              `待って掛け直します`,
          );
          await retryWait(controller.signal);
          continue;
        }

        // 取り直したら PCR が飛ぶので、そこまでに測れていなければ測るのをやめる (エンコードのときに測る)
        if (written > 0) measure = null;
        // 切れる前の p/f では判定しない。新しいストリームで受け取り直す
        watch?.forgetPf();
        drops?.opened(Date.now());

        try {
          for await (const chunk of chunks(stream)) {
            const arrived = Date.now();
            /** この塊で p/f の待ちが終わったか。開始の通知は、繰り下げを判定してから送る */
            let waited = false;
            if (pf !== null) {
              const seen = pf.feed(chunk);
              if (seen !== null) {
                pf = null;
                waited = true;
                if (seen === "timeout") {
                  console.warn(
                    `[recorder] 録画 ${recording.id}: 番組の EIT[p/f] が届かないので、番組表の情報のまま録ります`,
                  );
                } else {
                  whileRecording(recording.id, "番組の情報", () =>
                    refreshFromPf(recording, seen),
                  );
                  if (checks) duplicate = duplicateAtStart(recording.id);
                }
                /*
                 * **同じ回をもう録ってあれば、ここでやめてチューナーを返す。** 書いたのは開始マージンと
                 * p/f を待った数秒だけ。録る側に倒すので、届かなかったとき・回が読めないときは録る
                 */
                if (duplicate !== null) {
                  controller.abort();
                  break;
                }
              }
            }
            if (epg.feed(chunk) && eventId !== null) {
              const present = epg.present.get(service.service_id);
              if (
                present !== undefined &&
                present.eventId === eventId &&
                present.startAt !== null &&
                present.duration !== null
              ) {
                const endAt = present.startAt + present.duration;
                whileRecording(recording.id, "延長", () =>
                  extendIfLonger(recording, endAt),
                );
              }
              if (Date.now() - savedEpgAt >= EPG_SAVE_INTERVAL) {
                savedEpgAt = Date.now();
                whileRecording(recording.id, "番組表", () =>
                  savePrograms(epg.all(), { type: service.type }),
                );
              }
            }
            /*
             * **繰り下げは p/f の待ちが終わってから判定する。** 同じ回の見直し (`duplicateAtStart`) を先に済ませる
             * (同じ回なら録画をやめるほうが勝つ)
             */
            if (
              watch !== null &&
              pf === null &&
              Date.now() - judgedAt >= JUDGE_INTERVAL
            ) {
              judgedAt = Date.now();
              const watching = watch;
              const judged = whileRecording(recording.id, "繰り下げ", () =>
                judgeRetime(recording, watching),
              );
              if (judged === "done") watch = null;
              else if (judged !== null) {
                retime = judged;
                watch = null;
                controller.abort();
                break;
              }
            }
            if (waited) announceOnce();

            const out = filter.filter(chunk);
            /*
             * **コピー禁止のあいだは保存しない** (PMT のデジタルコピー制御記述子)。番組表が
             * 古い・無いときの備えで、ふだんは予約の時点で止まっている (`format.COPY_NEVER_REASON`)。
             * 決めるのは PMT を読んでから。それまでのぶん (PAT・番組表) も書かない
             */
            if (!filter.ready) continue;
            if (filter.copyNever) {
              drops?.pause();
              if (!copyNever) {
                copyNever = true;
                console.warn(
                  `[recorder] 録画 ${recording.id}: コピー禁止なので保存を止めます`,
                );
              }
              /*
               * **番組が始まった時点で禁止なら録画をやめてチューナーを返す。** 番組が始まる前
               * (開始マージン) の PMT は前の番組のものなので、番組が始まるまでは待つ
               * (そのあいだに前の番組のぶんを書いていても、本編を 1 バイトも書いていなければやめる)。
               * 本編を書いたあとで禁止に変わったときは止めない。そこまでのぶんは残し、戻れば続きを書く
               */
              if (!wroteProgram && Date.now() >= recording.start_at) {
                stoppedForCopyNever = true;
                controller.abort();
                break;
              }
              continue;
            }
            if (copyNever) {
              copyNever = false;
              console.warn(
                `[recorder] 録画 ${recording.id}: コピー禁止でなくなったので保存を続けます`,
              );
            }
            if (out.length === 0) continue;
            if (!wroteProgram && Date.now() >= recording.start_at)
              wroteProgram = true;
            written += out.byteLength;
            if (drops?.feed(out, filter.streams, arrived) === true)
              saveDrops(recording.id, drops.places);
            // 書けなくなったあとは `drain` も `error` も来ないので、終えるとき (abort) は待つのをやめる
            if (!sink.write(out))
              await once(sink, "drain", { signal: controller.signal });
            drops?.drained(Date.now());
            if (measure !== null) {
              measure.feed(out);
              if (measure.head !== null) {
                const head = measure.head;
                measure = null;
                whileRecording(recording.id, "先頭の放送時刻", () =>
                  fillTsHead(recording.id, head),
                );
              }
            }
          }
        } catch (error) {
          broke = error ?? new Error("不明な理由");
        }

        // 終了時刻に達して自分で切った。ここだけが正常な終わり方
        if (controller.signal.aborted) break;

        interrupted++;
        console.warn(
          `[recorder] 録画 ${recording.id}: 選局が切れました (${interrupted} 回目` +
            `${broke === null ? "" : `: ${broke}`})。取り直します`,
        );
        await retryWait(controller.signal);
      }
    } finally {
      if (interrupted > 0) {
        console.warn(
          `[recorder] 録画 ${recording.id}: 途中で ${interrupted} 回切れました`,
        );
      }
      if (drops !== null)
        saveDrops(recording.id, drops.end(stoppedAt ?? Date.now()));
      whileRecording(recording.id, "録れた長さ", () =>
        addDuration(recording.id, Date.now() - from),
      );
      await new Promise<void>((resolve, reject) => {
        sink.end((error?: Error | null) => {
          if (!error) return resolve();
          // 止めたあとの最後の書き込みの失敗は、`error` より先にここへ来ることがある
          unwritable ??= error;
          reject(error);
        });
      });
      // 途中で終わっても、読めたぶんの番組表は残す
      whileRecording(recording.id, "番組表", () =>
        savePrograms(epg.all(), { type: service.type }),
      );
    }
  } catch (error) {
    // 終了時刻に達して自分で abort した場合は正常終了。それ以外と、書けなかったものは失敗にする
    if (unwritable !== null || !controller.signal.aborted)
      failure = String(unwritable ?? error);
  } finally {
    active.delete(recording.id);
  }

  if (duplicate !== null) {
    skipDuplicate(recording, duplicate);
    return;
  }
  // 予約を移せなければ (人が取り消した・録り直した)、ここまで録ったものでふつうに終える
  if (retime !== null && (await moveReservation(recording, retime, announced)))
    return;
  // p/f を待っている間に終わった (取り消した・終了時刻が来た) ものも、開始は知らせる
  announceOnce();

  // 行もファイルも消す録画 (同じ回・予約を移した) は、書けなくても上で終えている
  if (failure !== null) {
    fail(recording.id, failure);
    return;
  }
  /*
   * 始めから禁止だったものは失敗にする。開始マージンで前の番組のぶんを書いていても、
   * それだけを「録れた」にしない (元の TS は失敗した録画と同じく残す)
   */
  if (stoppedForCopyNever) {
    fail(recording.id, COPY_NEVER_RECORDING);
    return;
  }

  // 統計が取れなくても書き込み量で代用する
  const size = fileSize(path) ?? written;
  if (transportChanged !== null)
    console.warn(
      `[recorder] 録画 ${recording.id}: ${transportChanged.message}。ここで録画を終えます`,
    );

  if (size === 0) {
    fail(
      recording.id,
      transportChanged?.message ??
        "ストリームから 1 バイトも受信できませんでした",
    );
    return;
  }

  finish(recording.id, size);
}

/** 録画完了。エンコードするならキューに積み、しないならそのまま保存先に置く */
function finish(recordingId: number, size: number): void {
  const at = now();
  // 録り終えた時刻が入った時点で「録画済み」になる (recordings.state は生成列)
  orm()
    .update(recordings)
    .set({ finished_at: at, ts_size: size, updated_at: at })
    .where(eq(recordings.id, recordingId))
    .run();
  // 字幕のインデックスは、エンコードを待ち行列に入れ終えたころに読み始める (`caption-index.ts`)
  kickCaptionIndex(CAPTION_SETTLE);

  const recording = recordingById(recordingId)!;
  const reservation =
    recording.reservation_id == null
      ? undefined
      : orm()
          .select({ encode: reservations.encode })
          .from(reservations)
          .where(eq(reservations.id, recording.reservation_id))
          .get();

  emit("recordings");
  notify({
    event: "recording.finished",
    text: `録画が終わりました: ${recording.name} (${recording.service_name})`,
    recording: recordingSummary(recording),
  });

  /*
   * **エンコードするのは、予約と録り終えたときの設定のどちらもエンコードするときだけ。** 予約したあとに
   * 設定を「エンコードしない」に変えたら、前からある予約も元の TS をそのまま置く (`encoder.runJob` と同じ決まり)。
   * **映像の無い録画 (ラジオ・データ放送の局) はエンコードしない** (`recorded-broadcast.recordedMedia`)。
   * 映像をエンコードできないので、エンコードする設定でも元の TS をそのまま置く
   */
  const program = aribServiceId(recording.service_id);
  const { video } = recordedMedia(recording.ts_path!, program);
  // 実況のコメントを保存する (`jikkyo-save.ts`。エンコードとは関係なく、ファイルには触らない)。映像の無い録画には流さないので保存しない
  if (video) scheduleJikkyoSave(recording.id);
  if (video && (reservation?.encode ?? true) && settings().encode) {
    enqueue(recording.id);
    return;
  }

  /*
   * エンコードしないなら元の TS をそのまま保存先へ移す。**移す前に「置くのを待っている」印を立てる** (`place_pending`)。
   * 保存先に繋がらない間は元の TS を `RAW_DIR` に残して待ち、繋がったら 5 分ごとの確認 (`placePending`) が置く。
   * コピーの途中で落ちても、同じ確認が置き直す。待っている間も元の TS で観られる
   */
  orm()
    .update(recordings)
    .set({ place_pending: true, updated_at: now() })
    .where(eq(recordings.id, recording.id))
    .run();
  placeRecorded(recording.id).catch((error: unknown) =>
    console.warn(
      `[recorder] 録画 ${recording.id} を保存先に置けませんでした: ${String(error)}`,
    ),
  );
}

/**
 * 置く処理を 1 本ずつ順に流すための Promise (最後に足した処理が終わると解決する)。名前を決めてから行を書くまでの間に、
 * 同じ名前の別の録画が同じ保存先のパス (と書きかけの `.denpa-move`) に書かないため。
 * 1 本が止まると、あとの録画も置けなくなる。止まったままにならないよう、コピーの 1 回の読み書きは
 * `storage-copy.STALL_MS` で打ち切る
 */
let placeQueue: Promise<unknown> = Promise.resolve();

/** 置いている途中か、置くのを待っている録画があるか (保存先の切り替えを待たせる。`storage-move.waitingFor`。スリープもさせない。`power.ts`) */
export function placingRecordings(): boolean {
  return placing.size > 0;
}

/**
 * **エンコードしない録画と映像の無い録画を保存先に置く** (`place_pending` が立っているもの)。
 * フォルダは `storage.ensureDir` で作り、ボリュームが違えば非同期でコピーする (`storage-copy.placeFile`)。
 * 保存先に繋がらなければ置かずに待つ (印は立てたまま)。置く処理は 1 本ずつ順に流す (`placeQueue`)。
 * 置いている途中と待っている録画は `encoder.placing` に入れ、5 分ごとの確認が同じ録画を 2 回置かないようにする
 *
 * @returns 置けたら true
 */
export function placeRecorded(recordingId: number): Promise<boolean> {
  if (placing.has(recordingId)) return Promise.resolve(false);
  placing.add(recordingId);
  const run = placeQueue
    .then(() => placeOne(recordingId))
    .finally(() => placing.delete(recordingId));
  placeQueue = run.catch(() => undefined);
  return run;
}

/**
 * 保存先にもう置いてあるものを探す。落ちる前に途中まで置いていた録画で、2 本目を作らないため。
 * 名前の候補 (`libraryCandidates`) にあり、大きさが元の TS と同じで、どの行も指していないものを返す。
 * 元の TS があるときは、更新時刻も 2 秒の違いまで同じかを見る (コピーは更新時刻を元に合わせるため。2 秒は FAT の刻み)。
 * 同じボリュームで rename したあと行を書く前に落ちると元の TS が無いので、そのときは録ったときに測った大きさ (`ts_size`) と比べる
 */
function placedBefore(recording: Recording, ts: string): string | null {
  const source = statOrNull(ts);
  const size =
    source?.size ?? (recording.ts_size > 0 ? recording.ts_size : null);
  if (size === null) return null;
  for (const candidate of libraryCandidates(recording, extname(ts))) {
    const placed = statOrNull(candidate);
    if (placed === null || placed.size !== size) continue;
    if (source !== null && Math.abs(placed.mtimeMs - source.mtimeMs) > 2000)
      continue;
    const owner = orm()
      .select({ id: recordings.id })
      .from(recordings)
      .where(
        or(
          eq(recordings.library_path, candidate),
          eq(recordings.ts_path, candidate),
          eq(recordings.hevc_path, candidate),
          eq(recordings.alt_path, candidate),
        ),
      )
      .get();
    if (owner === undefined) return candidate;
  }
  return null;
}

function statOrNull(path: string): Stats | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

/** 元の TS が無いか。RAW_DIR があって、TS だけが無い (ENOENT) ときだけ true。ほかの理由で読めなければ待つ */
function tsMissing(ts: string): boolean {
  try {
    statSync(ts);
    return false;
  } catch (error) {
    return (
      (error as NodeJS.ErrnoException).code === "ENOENT" &&
      existsSync(dirname(ts))
    );
  }
}

async function placeOne(recordingId: number): Promise<boolean> {
  const recording = recordingById(recordingId);
  if (
    recording === undefined ||
    !recording.place_pending ||
    recording.deleted_at !== null ||
    recording.ts_path === null
  )
    return false;
  /*
   * 待っている間に再エンコードか CM の再検出を押された録画は、そのジョブが終わるまで置かない。元の TS を読んでいる途中で移すと、
   * エンコードが終わったときに行がエンコードしたものを指し、置いた元の TS がどの行も指さないまま残る。
   * エンコードできれば待っている印は下り (`encoder.runJob`)、失敗すれば次の確認で置く
   */
  if (activeEncodeJob(recordingId) !== undefined) return false;
  if (!reachable()) {
    console.log(
      `[recorder] 保存先に繋がらないため、録画 ${recording.id} を置くのを待ちます (元の TS は ${recording.ts_path} に残します)`,
    );
    return false;
  }
  const ts = recording.ts_path;
  const program = aribServiceId(recording.service_id);
  const before = placedBefore(recording, ts);
  // 拡張子 (伝送の形式) はそのまま (`.m2ts`・`.mmts`)
  const dest = before ?? libraryPath(recording, extname(ts));
  /*
   * 元の TS も保存先のものも無ければ、置き直しても同じなので待つのをやめる。照合で見つからない録画と同じく削除済みにする
   * (`files.retireMissing`。理由は MISSING で、ファイルが戻れば `restoreFound` が戻す)。
   * RAW_DIR が見えないとき (ENOENT 以外で読めない) は待つ
   */
  if (before === null && tsMissing(ts)) {
    orm()
      .update(recordings)
      .set({ place_pending: false, updated_at: now() })
      .where(eq(recordings.id, recording.id))
      .run();
    retireMissing({ ...recording, place_pending: false });
    emit("recordings");
    console.warn(
      `[recorder] 録画 ${recording.id} の元の TS (${ts}) が見つからないため、保存先に置くのをやめて削除済みにしました`,
    );
    return false;
  }
  const source = before ?? ts;
  const { video } = recordedMedia(source, program);
  const kind = encodeInput(source, program);
  try {
    /*
     * **サムネイルは、置く前に元の TS から作る。** 一覧は、行に保存先のパスが入ったときに 1 度だけ画像を取りに行く
     * (`home/Poster.svelte`)。置いたあとに作ると間に合わず、開き直すまで灰色のままになる (#3999)。
     * 付け足しなので、作れなくても置く。
     *
     * 4K の局の録画 (TLV) は ffmpeg が読めないので、サムネイルを作らない (エンコードすれば、詰め替えた MP4 から作る。`encoder.ts`)。
     * TS で送る 4K の局の録画は、縮めて SDR に直して取る (`encoder.encodeInput` の `uhd`)。映像の無い録画には作るものが無い
     */
    if (video && !kind.tlv) {
      ensureDir(dirname(dest));
      // 録れた長さ (測れていなければ予定の尺)。途中で切れた録画で、位置が尺を超えないように
      const seconds =
        (recording.duration_ms || recording.end_at - recording.start_at) / 1000;
      await writeThumbnail(
        dest,
        seconds,
        { source, place: thumbnailPlace(seconds) },
        kind.uhd,
      ).catch((error: unknown) =>
        console.warn(
          `[recorder] 録画 ${recording.id} のサムネイルを作れませんでした: ${String(error)}`,
        ),
      );
    }
    if (before === null) await placeFile(ts, dest);
    else {
      console.log(
        `[recorder] 録画 ${recording.id} は ${dest} に置いてあったので、それを使います`,
      );
      removeIfExists(ts);
    }
  } catch (error) {
    // 置けなかった録画のサムネイルを残さない (次に置くときに作り直す)
    if (before === null) removeSidecars(dest);
    if (error instanceof StorageUnreachable) {
      console.log(
        `[recorder] 保存先に繋がらないため、録画 ${recording.id} を置くのを待ちます`,
      );
      return false;
    }
    console.warn(
      `[recorder] 録画 ${recording.id} を保存先に置けませんでした。5 分後にもう一度置きます: ${String(error)}`,
    );
    return false;
  }
  /*
   * 保存先に置いた時点で「視聴可能」になる。**置いている間に消された録画には書かない** (`deleted_at`)。書くと、消した行に
   * 保存先のパスが入り、どの片付けも消さないファイルが残る。そのときは置いたファイルを消す
   */
  const placed = orm()
    .update(recordings)
    .set({
      library_path: dest,
      ts_path: null,
      place_pending: false,
      updated_at: now(),
    })
    .where(and(eq(recordings.id, recording.id), isNull(recordings.deleted_at)))
    .returning({ id: recordings.id })
    .get();
  if (placed === undefined) {
    removeIfExists(dest);
    removeSidecars(dest);
    console.log(
      `[recorder] 置いている間に録画 ${recording.id} が消されたため、置いたファイルを消しました`,
    );
    return false;
  }
  if (!video) {
    /*
     * 映像の無い録画のデータ放送は、エンコードするときと同じくサイドカーに取り出す (`recorded-bml.ts`)。観る画面の物差しは元の TS なので
     * 先頭で捨てた長さは 0。付け足しなので、失敗しても録画は失敗にしない
     */
    void saveRecordedBml(dest, sidecarPaths(dest).dataBroadcast, recording, 0)
      .then(() => emit("recordings"))
      .catch((error: unknown) =>
        console.warn(
          `[recorder] 録画 ${recording.id} のデータ放送を取り出せませんでした: ${String(error)}`,
        ),
      );
  }
  emit("recordings");
  return true;
}

/** 置くのを待っている録画を置き直す (5 分ごと。`runtime.ts`)。保存先に繋がらなければ何もしない */
export async function placePending(): Promise<number> {
  const waiting = orm()
    .select({ id: recordings.id })
    .from(recordings)
    .where(
      and(
        eq(recordings.place_pending, true),
        isNull(recordings.deleted_at),
        isNotNull(recordings.finished_at),
      ),
    )
    .all();
  if (waiting.length === 0 || !(await readReachable())) return 0;
  let placed = 0;
  // 1 本が例外で落ちても、残りは置く
  for (const { id } of waiting) {
    try {
      if (await placeRecorded(id)) placed++;
    } catch (error) {
      console.warn(
        `[recorder] 録画 ${id} を保存先に置けませんでした: ${String(error)}`,
      );
    }
  }
  return placed;
}

/**
 * その録画が終わっているべき時刻。**末尾を譲っていればそこまで** (`record_to`)。
 *
 * 止めるとき (`scheduler.tick`)・起動時に回収するとき・持ち主のいない行を終えるとき
 * (`failStrayRecordings`) で同じ物差しを使う。書き写していると、片方だけ直したときに
 * 「止めた時刻」と「終わっているはずの時刻」がずれる
 */
export function recordingUntil(rec: {
  end_at: number;
  record_to: number | null;
}): number {
  return rec.record_to ?? rec.end_at + config.endMargin;
}

/**
 * プロセスが落ちた時点で録画中だった行を回収する。
 *
 * AbortController はメモリ上にしか無いので、再起動すると録画は止まったままになる。
 * まだ放送中のものは録り直す。元の TS は追記で開くので、落ちるまでに録れていた分は
 * そのまま残り、抜けるのは止まっていた間だけになる。
 * 放送が終わってしまったものは、もう取り返せないので失敗に倒す。
 */
export function recoverOrphanedRecordings(): {
  resumed: number;
  failed: number;
} {
  const orphans = orm()
    .select()
    .from(recordings)
    .where(eq(recordings.state, "recording"))
    .all();

  let resumed = 0;
  let failed = 0;
  const at = now();
  for (const orphan of orphans) {
    if (orphan.ts_path === null || recordingUntil(orphan) <= at) {
      fail(orphan.id, "アプリの再起動により録画が中断されました");
      failed++;
      continue;
    }

    launch(orphan);
    console.log(`[boot] 録画を再開: ${orphan.name} (${orphan.service_name})`);
    resumed++;
  }
  if (resumed > 0) emit("recordings");
  return { resumed, failed };
}

/**
 * 終了時刻を過ぎてから終えるまでの猶予。**正常に終わる録画に手を出さないため。**
 *
 * 止めてから `finish` までは同じ処理の中で続けて終わるので実際には重ならないが、
 * 急いで終えて得るものが何も無い
 */
const STRAY_GRACE = 60_000;

/**
 * **持ち主のいない「録画中」を終える。**
 *
 * 録っている最中の録画はプロセスの中にしか無い (`active`)。ノードごと落とした・Pod を強制終了したなど、
 * **終える前にプロセスが止まった**ときは、DB の行だけが録画中で残る。
 * 起動時にも同じ片付けをするが (`recoverOrphanedRecordings`)、そのとき**まだ放送中なら
 * 録り直す**ので、再開した先でまたプロセスが止まると次の起動まで終わらない。
 *
 * 終わらない行は**一覧の予約の側に残り、録画の側には出てこない**。どちらの振り分けも
 * `recordings.state = 'recording'` で決まっている (`routes/+page.server.ts`)。放送は
 * とうに終わっているのに「録画中」と出たままで、取り消す以外に消す方法が無い。
 *
 * **録っている最中のものには触らない。** 終了時刻を過ぎたものだけを、起動時と同じ理由で
 * 失敗にする。元の TS は消さないので、録れていた分は詳細から再エンコードできる。
 *
 * `at` と `owned` を渡せるようにしてあるのはテストのため (`recorder-stray.test.ts`)
 */
export function failStrayRecordings(
  at = now(),
  owned: ReadonlySet<number> = new Set(active.keys()),
): number {
  const stray = orm()
    .select({
      id: recordings.id,
      end_at: recordings.end_at,
      record_to: recordings.record_to,
    })
    .from(recordings)
    .where(eq(recordings.state, "recording"))
    .all()
    .filter(
      (rec) => !owned.has(rec.id) && at >= recordingUntil(rec) + STRAY_GRACE,
    );

  for (const rec of stray) {
    console.warn(
      `[recorder] 録画 ${rec.id}: 録っている処理が無いまま終了時刻を過ぎました。失敗にします`,
    );
    fail(rec.id, "録画が中断されたまま終了時刻を過ぎました");
  }
  return stray.length;
}

/** 録画が通す、1 局に絞るフィルタ (`ServiceFilter`・`MmtServiceFilter`) の共通の形 */
interface RecordFilter {
  /** 塊を受けて、その局のぶんだけを返す */
  filter(chunk: Uint8Array): Uint8Array;
  /** 局の並び (PMT・MPT) を読めたか。読めるまでは書かない */
  readonly ready: boolean;
  /** いまの番組がコピー禁止か (PMT のデジタルコピー制御記述子) */
  readonly copyNever: boolean;
  /** 映像・音声・字幕の並び (`ServiceFilter.streams`)。ドロップを数えるのに使う。4K の局では数えないので null */
  readonly streams: string | null;
}

/**
 * **伝送の形式ごとに、1 局に絞るフィルタを選ぶ。** TS は `ServiceFilter`、4K の局 (TLV) は `MmtServiceFilter`。
 * 4K の局のコピー禁止は番組表 (MH-EIT のコンテンツコピー制御記述子) で予約の時点に止める (`format.COPY_NEVER_REASON`)。
 * 録っている最中に MPT からは読まない (MPT のコピー制御の読み方を確かめていない)
 */
function recordFilter(transport: Transport, serviceId: number): RecordFilter {
  if (transport === "ts") return new ServiceFilter(serviceId);
  const mmt = new MmtServiceFilter(serviceId);
  return {
    filter: (chunk) => mmt.filter(chunk),
    get ready() {
      return mmt.ready;
    },
    copyNever: false,
    streams: null,
  };
}

/**
 * 局をいま受けられる所 (`agent-channels.placesOfService`)。**分からなければ送出する** (呼ぶ側の掛け直しに任せる)。
 * 上げた直後は、最初の局の取り込みが終わるまでエージェントの控えの写しが無い
 */
function placesOf(serviceId: number): Place[] {
  const places = placesOfService(serviceId);
  if (places.length === 0) throw new Error(NO_CHANNEL);
  return places;
}

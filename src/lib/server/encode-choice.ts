/**
 * **録画とライブのエンコーダを選ぶ** (設定 `hwChoice`・`liveHwChoice` と、測った結果 `encode_measurements`)。
 * 決め方は純粋な関数 (`encode-choose.ts`) にあり、ここは DB・設定・GPU の見立てから材料を集めて渡す。考え方は docs/encode.md「エンコーダの選び方」。
 *
 * - 録画 (`recordWays`): コーデックごとに、手で選んでいればそれ。自動なら同じ画質のうちいちばん小さいもの。追いつかないときと、
 *   待ち行列が `RAW_DIR` を埋めつつあるときだけ速いものに替える
 * - ライブ・追っかけ・その場の変換 (`liveDevices`): 手で選んでいればそれ。自動なら実時間に間に合う GPU、無ければ x264
 */

import {
  and,
  eq,
  exists,
  gte,
  isNotNull,
  isNull,
  lt,
  ne,
  sql,
} from "drizzle-orm";

import {
  HW_CODECS,
  HW_EVERY,
  HW_SOFTWARE,
  type HwCodec,
  hwUsable,
  manualChoice,
  SOFTWARE_CODECS,
} from "../hw";
import { type Rung, rungLabel } from "../rungs";
import { config } from "./config";
import { now, orm } from "./db";
import { liveRssInUse } from "./device-use";
import { freeBytes } from "./disk";
import {
  chooseLive,
  chooseRecord,
  liveSpeed,
  type Ranked,
  type RecordCandidate,
  type RecordInput,
  recordMeasure,
  recordNotes,
  type RecordPlan,
} from "./encode-choose";
import {
  crashLimit,
  jobPeak,
  jobsKnown,
  largestRss,
  memoryHalf,
  transcodeRss,
} from "./encode-memory";
import { CPU, type Limit, type LiveLoad, recordBudget } from "./encode-room";
import { hwChain, type HwDevice, hwEncode, type HwWay } from "./hwenc";
import { isLadderCodec, liveLoads } from "./live-load";
import { MEASURE_POINTS } from "./measure-material";
import {
  deviceModel,
  LADDER_ENCODERS,
  LADDER_RUNGS,
  SOFTWARE_LIVE_SPEED,
} from "./measure-read";
import {
  hasEncoder,
  measuredRows,
  type MeasureRow,
  readLink,
  readText,
  usableCores,
} from "./measure-store";
import { encodeJobs, recordings, reservations } from "./schema";
import { settings } from "./settings";

/** 録画時間を数える期間。録った時間は直近 14 日、予約はこれから 7 日 (週の番組表 1 回りぶん) */
const RECORDED_DAYS = 14;
const RESERVED_DAYS = 7;
const DAY_MS = 24 * 60 * 60_000;

/**
 * **1 日あたりの録画時間 (秒)。** 直近 14 日に denpa が録った時間と、これから 7 日の予約の時間の、多いほうの 1 日平均。
 * 取り込んだ録画 (`imported_ts`) は数えない (一度きりで、毎日の量ではない)。予約と同じく「エンコードする」ものだけ数えるため、
 * 録った時間はエンコードのジョブ (CM 検出を除く) がある録画だけ
 */
export function dailySeconds(at = now()): number {
  const recorded =
    orm()
      .select({
        ms: sql<number>`coalesce(sum(coalesce(${recordings.duration_ms}, ${recordings.end_at} - ${recordings.start_at})), 0)`,
      })
      .from(recordings)
      .where(
        and(
          isNull(recordings.imported_ts),
          isNotNull(recordings.finished_at),
          gte(recordings.start_at, at - RECORDED_DAYS * DAY_MS),
          lt(recordings.start_at, at),
          exists(
            orm()
              .select({ one: sql`1` })
              .from(encodeJobs)
              .where(
                and(
                  eq(encodeJobs.recording_id, recordings.id),
                  ne(encodeJobs.kind, "cm"),
                ),
              ),
          ),
        ),
      )
      .get()?.ms ?? 0;
  const reserved =
    orm()
      .select({
        ms: sql<number>`coalesce(sum(${reservations.end_at} - ${reservations.start_at}), 0)`,
      })
      .from(reservations)
      .where(
        and(
          eq(reservations.state, "scheduled"),
          eq(reservations.encode, true),
          gte(reservations.start_at, at),
          lt(reservations.start_at, at + RESERVED_DAYS * DAY_MS),
        ),
      )
      .get()?.ms ?? 0;
  return Math.max(recorded / RECORDED_DAYS, reserved / RESERVED_DAYS) / 1000;
}

/** 待ち行列の決まりを当てているか。空きの半分を超えたら当て、4 分の 1 まで減ったら外す (行ったり来たりしないよう境目を分ける) */
let pressured = false;

/**
 * **待ち行列が `RAW_DIR` を埋めつつあるか。** 待っている録画のエンコードのジョブ (denpa が録った録画だけ) の元の TS の合計が、
 * `RAW_DIR` の空きの半分を超えたら真、4 分の 1 まで減ったら偽。元の TS が `RAW_DIR` を埋めると録画が失敗するので、守りたいものを直に見る。
 * 空きを読めなければ前のまま
 */
export function queuePressure(): boolean {
  const free = freeBytes(config.rawDir);
  if (free === null) return pressured;
  const queued =
    orm()
      .select({
        bytes: sql<number>`coalesce(sum(${recordings.ts_size}), 0)`,
      })
      .from(encodeJobs)
      .innerJoin(recordings, eq(recordings.id, encodeJobs.recording_id))
      .where(
        and(
          eq(encodeJobs.state, "queued"),
          ne(encodeJobs.kind, "cm"),
          isNull(recordings.imported_ts),
        ),
      )
      .get()?.bytes ?? 0;
  const next = pressured ? queued > free / 4 : queued > free / 2;
  if (next !== pressured)
    console.log(
      next
        ? "[encode] 待っている録画の元の TS が RAW_DIR の空きの半分を超えたため、新しく始めるエンコードは速いエンコーダを使います"
        : "[encode] 待っている録画の元の TS が減ったため、エンコーダを元の選び方に戻します",
    );
  pressured = next;
  return pressured;
}

/** そのエンコーダ・コーデック・段の行。段を省けば段 0 (録画と、x264・GPU のライブの行) */
function rowsFor(
  rows: readonly MeasureRow[],
  encoder: string,
  codec: HwCodec,
  rung = 0,
): MeasureRow[] {
  return rows.filter(
    (r) => r.encoder === encoder && r.codec === codec && r.rung === rung,
  );
}

/** GPU の型番。同じ型番の GPU は同じ結果になるので、録画では 1 つの候補にまとめる */
function modelOf(device: HwDevice): string | null {
  return deviceModel(device, readText, readLink);
}

/** 録画の候補。ソフトウェア (H.265 を除く) と、そのコーデックをエンコードできる GPU (同じ型番はまとめる) */
function recordCandidates(
  codec: HwCodec,
  devices: readonly HwDevice[],
  rows: readonly MeasureRow[],
): RecordCandidate[] {
  const measure = (encoder: string) =>
    recordMeasure(rowsFor(rows, encoder, codec), MEASURE_POINTS);
  const out: RecordCandidate[] = SOFTWARE_CODECS.includes(codec)
    ? [{ encoder: HW_SOFTWARE, devices: [], measure: measure(HW_SOFTWARE) }]
    : [];
  const byModel = new Map<string, RecordCandidate>();
  for (const device of hwUsable(devices, codec)) {
    const model = modelOf(device);
    const same = model === null ? undefined : byModel.get(model);
    if (same !== undefined) {
      same.devices.push(device.path);
      same.measure ??= measure(device.path);
      continue;
    }
    const candidate: RecordCandidate = {
      encoder: device.path,
      devices: [device.path],
      measure: measure(device.path),
    };
    if (model !== null) byModel.set(model, candidate);
    out.push(candidate);
  }
  return out;
}

/** 録画の選び方の材料 (DB と機材を 1 回だけ読む)。手で選んだものと待ち行列は `recordPlan` が足す */
type RecordBase = Omit<RecordInput, "manual" | "pressure"> & {
  /** 手で選んだもののうち、いま使えるもの */
  chosen: Partial<Record<HwCodec, string>>;
  /** 録画の行 (`measuredRows("record")`) */
  rows: MeasureRow[];
};

function recordBase(devices: readonly HwDevice[]): RecordBase {
  const rows = measuredRows("record");
  const candidates: Partial<Record<HwCodec, RecordCandidate[]>> = {};
  for (const codec of HW_CODECS)
    candidates[codec] = recordCandidates(codec, devices, rows);
  const values = settings();
  const chosen: Partial<Record<HwCodec, string>> = {};
  for (const codec of HW_CODECS) {
    const value = manualChoice(
      values.hwChoice,
      devices,
      codec,
      SOFTWARE_CODECS.includes(codec),
    );
    if (value !== null) chosen[codec] = value;
  }
  return {
    codecs: HW_CODECS.filter((codec) => (candidates[codec] ?? []).length > 0),
    encode: values.codecs,
    candidates,
    software: {
      av1: recordMeasure(rowsFor(rows, HW_SOFTWARE, "av1"), MEASURE_POINTS),
      h264: recordMeasure(rowsFor(rows, HW_SOFTWARE, "h264"), MEASURE_POINTS),
    },
    daily: dailySeconds(),
    cores: usableCores(),
    limits: limitsNow(),
    chosen,
    rows,
  };
}

/**
 * **録画のエンコーダの選び方を出す。** コーデックは全部 (画面の「自動 (…)」に使う)、追いつくかはエンコードするコーデックで見る。
 * `manual` を偽にすると、手で選んだものを無視した自動の選び方
 */
function recordPlan(
  base: RecordBase,
  o: { pressure?: boolean; manual?: boolean } = {},
): RecordPlan {
  return chooseRecord({
    codecs: base.codecs,
    encode: base.encode,
    candidates: base.candidates,
    software: base.software,
    daily: base.daily,
    cores: base.cores,
    limits: base.limits,
    manual: o.manual === false ? {} : base.chosen,
    pressure: o.pressure ?? false,
  });
}

/** 同じ型番の GPU と「GPU を順番に使う」を回す番。1 本エンコードするごとに進める */
let turn = 0;

/**
 * 録画で試す 1 段。`ways` はその段の方式 (同じ型番の GPU は並べて入る。`undefined` はソフトウェア)。
 * `good` は画質の劣る候補でないか (待ち行列の決まりで替えてよい先か)
 */
interface RecordStep {
  ways: (HwWay | undefined)[];
  good: boolean;
}

/** 録画で試す段と、手で選んだか (手で選んだ GPU は「次の候補が無いコーデック」と同じに扱う。`encoder.pump`) */
interface RecordSteps {
  steps: RecordStep[];
  manual: boolean;
}

/**
 * **録画をエンコードするときに試す段、順に** (`encoder.ts` の `pump`・`encodeWays`)。先頭が選んだもの。
 *
 * **4K の局の録画は測らないので、今までの決め方** (AV1 はソフトウェアだけ。ほかは手で選んだもの、無ければ GPU → ソフトウェア)。
 * GPU の経路は 8 ビット (nv12) で組んであり、2160p・10 ビットのまま GPU に渡す組み方を確かめていないため
 */
export function recordSteps(codec: HwCodec, uhd: boolean): RecordSteps {
  const devices = hwEncode().devices;
  const software = SOFTWARE_CODECS.includes(codec)
    ? [{ ways: [undefined], good: true }]
    : [];
  const step = turn++;
  const choice = manualChoice(
    settings().hwChoice,
    devices,
    codec,
    SOFTWARE_CODECS.includes(codec),
  );
  if (uhd) {
    if (codec === "av1")
      return { steps: [{ ways: [undefined], good: true }], manual: false };
    if (choice === HW_SOFTWARE) return { steps: software, manual: true };
    const usable =
      choice === null || choice === HW_EVERY
        ? devices
        : devices.filter((d) => d.path === choice);
    const gpu = hwChain(codec, step, usable);
    return {
      steps: [
        ...(gpu.length === 0 ? [] : [{ ways: gpu, good: true }]),
        ...software,
      ],
      manual: choice !== null,
    };
  }
  const plan = recordPlan(recordBase(devices), { pressure: queuePressure() });
  const found = plan.codecs.find((c) => c.codec === codec);
  if (found === undefined) return { steps: [], manual: false };
  const steps = found.order.flatMap((slot): RecordStep[] => {
    const ways =
      slot.encoder === HW_SOFTWARE
        ? [undefined]
        : hwChain(
            codec,
            step,
            devices.filter((d) => slot.devices.includes(d.path)),
          );
    if (ways.length === 0) return [];
    const ranked = found.ranked.find(
      (r) =>
        r.candidate.encoder === slot.encoder ||
        slot.devices.some((d) => r.candidate.devices.includes(d)),
    );
    return [{ ways, good: ranked?.quality !== "poor" }];
  });
  return { steps, manual: found.manual };
}

/** **録画をエンコードするときに試す方式、順に** (`recordSteps` を並べたもの)。`undefined` はソフトウェア */
export function recordWays(
  codec: HwCodec,
  uhd: boolean,
): (HwWay | undefined)[] {
  return recordSteps(codec, uhd).steps.flatMap((s) => s.ways);
}

/** 録画のエンコードの上限を出す材料 (`encode-room.recordLimit`。コアの数と、選んだエンコーダの値は `encode-choose.setLimit` が足す) */
function limitsNow(): RecordInput["limits"] {
  const peak = jobPeak();
  return {
    budget: recordBudget({
      half: memoryHalf(),
      transcode: transcodeRss(),
      measure: largestRss(),
      lives: liveRssInUse(),
    }),
    rss: peak > 0 ? peak : null,
    jobsKnown: jobsKnown(),
    crashCap: crashLimit(),
    env: config.encodeConcurrency,
  };
}

/** 上限を出し直す間隔 (ms)。枠の空きを見るたびに DB を読み直さない */
const LIMIT_TTL = 2_000;
let limitCache: { at: number; limit: Limit } | null = null;

/**
 * **いまの録画のエンコードの上限** (ffmpeg の本数。`encode-slots.ts` の上限)。新しく始めるジョブが使う組 (待ち行列の決まりで替えたあと) で出す。
 * 2 秒は覚えておく
 */
export function recordLimitNow(): Limit {
  const at = performance.now();
  if (limitCache !== null && at - limitCache.at < LIMIT_TTL)
    return limitCache.limit;
  const plan = recordPlan(recordBase(hwEncode().devices), {
    pressure: queuePressure(),
  });
  limitCache = { at, limit: plan.limit };
  return plan.limit;
}

/** ライブの GPU の候補と x264 の速さ。そのコーデックをエンコードできる GPU だけ */
function liveInput(
  codec: HwCodec,
  devices: readonly HwDevice[],
  rows: readonly MeasureRow[],
) {
  return {
    gpus: hwUsable(devices, codec).map((d) => ({
      device: d.path,
      speed: liveSpeed(rowsFor(rows, d.path, codec), MEASURE_POINTS),
    })),
    software:
      codec === "h264"
        ? liveSpeed(rowsFor(rows, HW_SOFTWARE, codec), MEASURE_POINTS)
        : null,
  };
}

/**
 * **ライブ・追っかけ・その場の変換で使ってよい GPU** (`live.findLiveHw`・`transcode.gpuReady`)。並びは見つかった順で、
 * 割り振りは呼ぶ側 (`liveTurn`)。空ならソフトウェア (AV1 と H.265 は、流せると測った段だけ。`live.softwareFits`)
 */
export function liveDevices(
  codec: HwCodec,
  devices: readonly HwDevice[] = hwEncode().devices,
): HwDevice[] {
  const picked = chooseLive({
    codec,
    ...liveInput(codec, devices, measuredRows("live")),
    manual: manualChoice(settings().liveHwChoice, devices, codec, true),
  }).devices;
  return devices.filter((d) => picked.includes(d.path));
}

/** 画面に出すエンコーダの名前 */
function encoderLabel(
  encoder: string,
  codec: HwCodec,
  devices: readonly HwDevice[],
): string {
  if (encoder === HW_SOFTWARE)
    return codec === "av1"
      ? "ソフトウェア (SVT-AV1)"
      : codec === "hevc"
        ? "ソフトウェア (x265)"
        : "ソフトウェア (x264)";
  return devices.find((d) => d.path === encoder)?.label ?? encoder;
}

/** 候補の 1 行 (設定の画面の「詳しく」) */
interface ChoiceDetailRow {
  label: string;
  /** 大きさ (選んだものとの比)。測る前は空 */
  size: string;
  /** 画質 (目標との差) */
  quality: string;
  /** 速さ */
  speed: string;
  /** 選んだ理由・使わない理由 */
  note: string;
}

/** 設定の画面に出す、選び方の見え方 */
interface ChoiceView {
  /** 録画の「自動 (…)」に出す、自動で選んだもの */
  record: Partial<Record<HwCodec, string>>;
  /** ライブの「自動 (…)」 */
  live: Partial<Record<HwCodec, string>>;
  /** 選び方の注意 (画質の目標に届かない・追いつかない・測れなかった・待っている) */
  notes: string[];
  /** コーデックごとの候補 (録画) */
  detail: { codec: HwCodec; rows: ChoiceDetailRow[] }[];
  /** コーデックごとの候補 (ライブ) */
  liveDetail: { codec: HwCodec; rows: ChoiceDetailRow[] }[];
}

/** 段の名前 (「720p」)。段 0 は「1080p」 */
function rungName(rung: Rung): string {
  return rungLabel(rung) ?? "1080p";
}

/**
 * **ライブのソフトウェアの AV1・H.265 の行** (設定の画面の「詳しく」)。速さは軽い段から並べ、間に合わない段で止める
 * (「360p 2.8 倍速・540p 1.9 倍速・720p 間に合わない」)。使える段 (`usable`) は `live.softwareFits` と同じ決め方で、呼ぶ側が渡す
 */
function ladderRow(
  codec: "av1" | "hevc",
  rows: readonly MeasureRow[],
  usable: ReadonlySet<Rung>,
  devices: readonly HwDevice[],
  why: string | null,
): ChoiceDetailRow {
  const speeds: string[] = [];
  /** 間に合うか間に合わないかが分かった段があるか */
  let measured = false;
  /** 速さが 1.25 倍に届いた段があるか (CPU かメモリが足りずに使わないときの理由に使う) */
  let fast = false;
  /** 止めた段で、失敗したか測っている途中か (いちばん軽い段で止めたときは理由の欄にも同じ文を出す) */
  let stopped: string | null = null;
  for (const rung of [...LADDER_RUNGS].sort((a, b) => b - a)) {
    const own = rowsFor(rows, CPU, codec, rung);
    const speed = liveSpeed(own, MEASURE_POINTS);
    // 間に合わないのは、`unfit` の行か、測り終えて 1.25 倍に届かない段だけ
    if (
      own.some((r) => r.unfit) ||
      (speed !== null && speed < SOFTWARE_LIVE_SPEED)
    ) {
      measured = true;
      speeds.push(`${rungName(rung)} 間に合わない`);
      break;
    }
    if (speed === null) {
      // 失敗した行は 1 日あけて、ほかと並んで測った行と位置の欠けた行は次に測る。行が無ければ何も書かずに止める
      if (own.some((r) => r.error !== null)) stopped = "測るのに失敗しました";
      else if (own.length > 0) stopped = "測っています";
      if (stopped !== null) speeds.push(`${rungName(rung)} ${stopped}`);
      break;
    }
    measured = true;
    fast = true;
    speeds.push(`${rungName(rung)} ${speed.toFixed(1)} 倍速`);
  }
  const best = Math.min(...usable) as Rung;
  return {
    label: encoderLabel(HW_SOFTWARE, codec, devices),
    size: "",
    quality: "",
    speed: speeds.join("・"),
    note: !measured
      ? (stopped ?? "まだ測っていません")
      : usable.size > 0
        ? `${rungName(best)} まで間に合います`
        : (why ??
          (fast
            ? "CPU かメモリが足りないため使いません"
            : "360p でも間に合いません")),
  };
}

/** 速さを「1 時間の録画に 9 分」の形にする */
function perHour(speed: number | null): string {
  if (speed === null) return "";
  const minutes = Math.max(1, Math.round(60 / speed));
  return minutes < 120
    ? `1 時間の録画に ${minutes} 分`
    : `1 時間の録画に ${(minutes / 60).toFixed(1)} 時間`;
}

/**
 * **設定の画面に出す、自動で選んだものと注意。** `waiting` は測るのを待っている理由、`software` は待っているのが
 * ライブのソフトウェアの AV1・H.265 か、`gpu` は GPU のエンコーダか (`encode-measure.measureStatus`)
 */
export function choiceView(
  waiting: "conversion" | "encode" | "memory" | "material" | null,
  software = false,
  /** 待っているのが GPU のエンコーダか (`encode-measure.measureStatus`) */
  gpu = false,
): ChoiceView {
  const devices = hwEncode().devices;
  const values = settings();
  const encode = values.codecs;
  const base = recordBase(devices);
  const auto = recordPlan(base, { manual: false });
  const actual = recordPlan(base);
  const record: ChoiceView["record"] = {};
  // 自動のコーデックは、手で選んだコーデックと合わせて追いつくかを見た `actual` の先頭。手で選んだコーデックは、自動にしたときの `auto` の先頭
  for (const autoPlan of auto.codecs) {
    const shown = actual.codecs.find((c) => c.codec === autoPlan.codec);
    const plan = shown === undefined || shown.manual ? autoPlan : shown;
    const first = plan.order[0];
    // 選択肢の「ソフトウェア」と同じ名前にそろえる。同じ型番の GPU は並べて出す (順に使う)
    if (first !== undefined)
      record[plan.codec] =
        first.encoder === HW_SOFTWARE
          ? "ソフトウェア"
          : first.devices
              .map((d) => encoderLabel(d, plan.codec, devices))
              .join("・");
  }
  const live: ChoiceView["live"] = {};
  const liveDetail: ChoiceView["liveDetail"] = [];
  const liveRows = measuredRows("live");
  let slow = false;
  /*
   * ソフトウェアの AV1・H.265 を使える段 (`live.softwareFits` と同じ決め方)。H.265 は同じ段で AV1 を GPU かソフトウェアで出せるときだけで、
   * GPU があってライブの H.265 で「使わない」を選んでいれば使わない
   */
  const loads = (codec: "av1" | "hevc"): Map<number, LiveLoad> =>
    hasEncoder(LADDER_ENCODERS[codec]) === false ? new Map() : liveLoads(codec);
  const av1Gpu =
    chooseLive({
      codec: "av1",
      ...liveInput("av1", devices, liveRows),
      manual: manualChoice(values.liveHwChoice, devices, "av1", true),
    }).devices.length > 0;
  const av1Loads = loads("av1");
  const hevcOff =
    hwUsable(devices, "hevc").length > 0 &&
    values.liveHwChoice.hevc === HW_SOFTWARE;
  const ladder = (
    codec: HwCodec,
  ): { usable: Set<Rung>; why: string | null } | null => {
    // ffmpeg にそのエンコーダがあると分かっているときだけ行を出す (まだ読んでいなければ出さない)
    if (!isLadderCodec(codec) || hasEncoder(LADDER_ENCODERS[codec]) !== true)
      return null;
    const fits = [...loads(codec).keys()] as Rung[];
    if (codec === "av1") return { usable: new Set(fits), why: null };
    if (hevcOff)
      return {
        usable: new Set(),
        why: "「使わない」を選んでいるため使いません",
      };
    const usable = fits.filter((rung) => av1Gpu || av1Loads.has(rung));
    return {
      usable: new Set(usable),
      why: fits.length > 0 ? "AV1 を出せないため使いません" : null,
    };
  };
  for (const codec of HW_CODECS) {
    const soft = ladder(codec);
    if (
      hwUsable(devices, codec).length === 0 &&
      codec !== "h264" &&
      soft === null
    )
      continue;
    const input = liveInput(codec, devices, liveRows);
    const picked = chooseLive({ codec, ...input, manual: null });
    const best =
      soft === null || soft.usable.size === 0
        ? null
        : (Math.min(...soft.usable) as Rung);
    live[codec] =
      picked.devices.length > 0
        ? picked.devices.map((d) => encoderLabel(d, codec, devices)).join("・")
        : codec === "h264" || best === 0
          ? "ソフトウェア"
          : best !== null
            ? `ソフトウェア (${rungName(best)} まで)`
            : "使わない";
    const manual = manualChoice(values.liveHwChoice, devices, codec, true);
    if (codec === "h264" && manual === null && picked.slow) slow = true;
    const encoders = [
      ...input.gpus.map((g) => g.device),
      ...(codec === "h264" ? [HW_SOFTWARE] : []),
    ];
    liveDetail.push({
      codec,
      rows: [
        ...encoders.map((encoder) => {
          const own = rowsFor(liveRows, encoder, codec);
          const speed = liveSpeed(own, MEASURE_POINTS);
          const latency = own
            .filter((r) => r.error === null && r.latency_ms !== null)
            .map((r) => r.latency_ms as number);
          return {
            label: encoderLabel(encoder, codec, devices),
            size: "",
            quality:
              latency.length === 0
                ? ""
                : `遅れ ${(Math.max(...latency) / 1000).toFixed(1)} 秒`,
            speed: speed === null ? "" : `${speed.toFixed(1)} 倍速`,
            note:
              speed === null
                ? "まだ測っていません"
                : speed >= 1
                  ? "実時間に間に合います"
                  : "実時間に間に合いません",
          };
        }),
        ...(soft === null || codec === "h264"
          ? []
          : [
              ladderRow(
                codec as "av1" | "hevc",
                liveRows,
                soft.usable,
                devices,
                soft.why,
              ),
            ]),
      ],
    });
  }

  const notes = recordNotes({
    ...actual,
    codecs: actual.codecs.filter((c) => encode.includes(c.codec)),
  });
  const recordRows = base.rows;
  if (
    encode.includes("av1") &&
    base.chosen.av1 === undefined &&
    recordRows.length > 0 &&
    recordRows.every((r) => r.error !== null)
  )
    notes.push("測れなかったため、AV1 はソフトウェアでエンコードします");
  if (slow) notes.push("ライブの H.264 の変換が実時間に間に合いません");
  if (waiting === "material")
    notes.push("エンコーダを測るため、次の録画を待っています");
  // ソフトウェアの AV1・H.265 を待っているときは、画面の「再測定」の横の文 (`+page.svelte`) だけにする
  if (waiting === "conversion" && !software)
    notes.push(
      gpu
        ? "ライブの変換が続いているため、GPU はまだ測っていません"
        : "ライブの変換が続いているため、ソフトウェアのエンコーダはまだ測っていません",
    );

  const detail = auto.codecs.map((plan) => {
    // 手で選んだコーデックは、手で選んだもの (`actual` の先頭) に印を付ける。「GPU を順番に使う」は GPU の全部
    const slot = (actual.codecs.find((c) => c.codec === plan.codec) ?? plan)
      .order[0];
    const picked = (r: Ranked) =>
      slot !== undefined &&
      (r.candidate.encoder === slot.encoder ||
        r.candidate.devices.includes(slot.encoder) ||
        (slot.encoder === HW_EVERY && r.candidate.encoder !== HW_SOFTWARE));
    const chosen = plan.ranked.find(picked);
    const sizeBase = chosen?.candidate.measure?.bytes ?? null;
    return {
      codec: plan.codec,
      rows: plan.ranked.map((r): ChoiceDetailRow => {
        const m = r.candidate.measure;
        return {
          label: r.candidate.devices
            .map((d) => encoderLabel(d, plan.codec, devices))
            .concat(
              r.candidate.encoder === HW_SOFTWARE
                ? [encoderLabel(HW_SOFTWARE, plan.codec, devices)]
                : [],
            )
            .join("・"),
          size:
            m === null || sizeBase === null || sizeBase <= 0
              ? ""
              : `${Math.round((m.bytes / sizeBase) * 100)}%`,
          quality:
            r.short === null
              ? ""
              : r.short <= 0.05
                ? "目標どおり"
                : `目標より ${r.short.toFixed(2)} dB 低い`,
          speed: perHour(m?.speed ?? null),
          note: picked(r)
            ? "選んでいます"
            : r.quality === "poor"
              ? "画質が目標に届かないため、ほかの候補が無いときだけ使います"
              : r.quality === "unmeasured"
                ? "まだ測っていません"
                : "",
        };
      }),
    };
  });
  return { record, live, notes, detail, liveDetail };
}

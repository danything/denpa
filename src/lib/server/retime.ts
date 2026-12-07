import { type EitSection, EpgReader } from "@danything/arib/eit";
import { MmtEpgReader } from "@danything/arib/mh-eit";

import type { Transport } from "../types";

/**
 * **録っている番組の放送時刻が後ろへ動いたかを、録画中の TS の EIT で見る** (`recorder.ts` の `pump`)。
 *
 * 番組表の時刻で録り始めたあとは、予約の時刻が番組表に追従しない (`epg.syncReservationTimes` は
 * 録り始めていない予約だけを書き換える)。延長の追従 (`recorder.extendIfLonger`) は録る番組が p/f の「いま」に
 * 来てから効くので、番組が始まる前に止める時刻が来るほど大きく繰り下がると、元の時刻のまま別の番組を録って終わる
 * (実機。中継の延長で 1 時間繰り下がった番組を、元の 30 分ぶん録っていた)。
 *
 * 録画中の TS には、その局の EIT[p/f] と番組表 (EIT[schedule]) が流れている。録る番組がまだ始まっていない間、
 * そこで読んだ新しい時刻と録画を止める時刻を比べ、録画をやめて予約を新しい時刻に移すか、終わりだけ延ばすかを決める
 */

/**
 * 移すときに要る、新しい開始 (開始マージンを引いた時刻) までの余裕。
 *
 * やめてから録り直すまでに、スケジューラの定期チェック (5 秒)、選局 (数秒。`recorder.openWithRetry` は 2 秒おきに 5 回まで)
 * が要る。足りないときに移すと、録り直しが番組の冒頭に食い込む
 */
export const RETIME_LEAD = 60_000;

/**
 * 番組表 (schedule) が新しい時刻に追いつくのを待つのは、録画を止める時刻のこの長さ前まで。
 * そこまでに移すと決まらなければ、終わりだけ延ばす。スケジューラは 5 秒おきに止める時刻を見るので、それより十分長くする
 */
export const SETTLE_BEFORE = 30_000;

/** 判定の間隔。EIT は 1 秒に何十本も届くので、塊ごとには判定しない */
export const JUDGE_INTERVAL = 1_000;

/**
 * 自 TS の EIT[p/f] と番組表 (schedule) の table_id (`@danything/arib/eit` と同じ値)。
 * 4K の局の MH-EIT も、TS の番号に直して渡される (`mh-eit.parseMhEit`)
 */
const TABLE_PF_ACTUAL = 0x4e;
const SCHEDULE_ACTUAL_MIN = 0x50;
const SCHEDULE_ACTUAL_MAX = 0x5f;

/** 開始と尺 (ms) */
export interface Timed {
  startAt: number;
  duration: number;
}

/** 録画をどうするか。移す (`move`)、終わりだけ延ばす (`extend`)、何もしない (null) */
export type RetimeAction =
  | { kind: "move"; startAt: number; endAt: number }
  | { kind: "extend"; startAt: number; endAt: number }
  | null;

/**
 * **録画をやめて予約を移すか、終わりだけ延ばすかを決める。** 時刻は ms。
 *
 * - 判定するのは、その局の p/f の「いま」を受け取っていて、それが録る番組と別の番組のときだけ。p/f を流さない局と、
 *   録る番組を「いま」で一度でも見たもの (始まったもの。延長は `extendIfLonger` が追う) は判定しない
 * - 新しい時刻は p/f の「次」、無ければ番組表から取る。p/f のほうが放送に近い (`PresentFollowing` の説明)
 * - p/f の「次」に録る番組が開始か尺の未定で載っていれば (延長が続く中継の後ろ)、番組表の時刻だけでは移さない。
 *   止める時刻の `SETTLE_BEFORE` 前を過ぎて、番組表の終わりが止める時刻より後なら、そこまで延ばす
 * - 新しい開始が録画を止める時刻 (`until`) より前なら何もしない。止める前に「いま」に来て、延長の追従が効く
 * - 移すのは、番組表の時刻が新しい時刻と一致し、新しい開始までに `RETIME_LEAD` の余裕があり、その予約をまだ移していないときだけ。
 *   番組表が食い違う・まだ届いていないときは、止める時刻の `SETTLE_BEFORE` 前まで番組表が追いつくのを待つ
 * - 移せないときは終わりだけ延ばす。開始は動かさない (ファイルの先頭は元の開始のまま。4K の局の実況のコメントは録画の開始で合わせる)
 */
export function retimeAction(input: {
  /** 録画を止める時刻 (`recorder.recordingUntil`) */
  until: number;
  /** 録る番組を p/f の「いま」で見たか */
  onAir: boolean;
  /** p/f の「いま」に、録る番組と別の番組を受け取っているか */
  otherOnAir: boolean;
  /** p/f の「次」で読んだ録る番組。開始と尺が決まっているものだけ */
  following: Timed | undefined;
  /** p/f の「次」に録る番組が載っていて、開始か尺が未定か */
  followingUndecided: boolean;
  /** 番組表 (schedule) で読んだ録る番組 */
  scheduled: Timed | undefined;
  /** その予約をもう移したか (`reservations.retimed_at`) */
  moved: boolean;
  now: number;
  startMargin: number;
}): RetimeAction {
  if (input.onAir || !input.otherOnAir) return null;
  if (input.followingUndecided) {
    /*
     * 移さない。止める時刻の `SETTLE_BEFORE` 前を過ぎたら、番組表の終わりが止める時刻より後のときだけ延ばす
     * (延ばすのは何も消さない。始まれば `extendIfLonger` が追う)
     */
    const scheduled = input.scheduled;
    if (
      scheduled === undefined ||
      input.now < input.until - SETTLE_BEFORE ||
      scheduled.startAt + scheduled.duration <= input.until
    )
      return null;
    return {
      kind: "extend",
      startAt: scheduled.startAt,
      endAt: scheduled.startAt + scheduled.duration,
    };
  }
  const seen = input.following ?? input.scheduled;
  if (seen === undefined || seen.startAt < input.until) return null;
  const startAt = seen.startAt;
  const endAt = seen.startAt + seen.duration;
  const agreed =
    input.scheduled !== undefined &&
    input.scheduled.startAt === seen.startAt &&
    input.scheduled.duration === seen.duration;
  const inTime = startAt - input.startMargin - input.now >= RETIME_LEAD;
  if (!input.moved && inTime) {
    if (agreed) return { kind: "move", startAt, endAt };
    if (input.now < input.until - SETTLE_BEFORE) return null;
  }
  return { kind: "extend", startAt, endAt };
}

/**
 * **録画中の TS で、録る番組の p/f と番組表を控える。** 読むのは録画が持っている `EpgReader` が読んだセクション
 * (`retimeEpgReader`)。同じ EIT を読み直さない。番組表の時刻は p/f と混ぜずに持つ (`EpgReader` の控えは
 * p/f と番組表を後勝ちで混ぜるので、番組表が新しい時刻と一致しているかを見分けられない)
 */
export class RetimeWatch {
  /** p/f の「いま」と「次」。受け取っていなければ undefined、番組が無ければ null */
  private present: (Timed & { eventId: number }) | null | undefined;
  private next: (Timed & { eventId: number }) | null | undefined;
  /** 番組表で最後に読んだ録る番組 */
  scheduled: Timed | undefined;
  /** 録る番組を p/f の「いま」で見たか。一度見たら戻さない */
  onAir = false;

  /**
   * @param serviceId 録る局 (放送が名乗っている service_id)
   * @param eventId 録る番組の event_id
   */
  constructor(
    private readonly serviceId: number,
    private readonly eventId: number,
  ) {}

  /** `EpgReader` が読んだセクションを 1 本。録る局の p/f[actual] と番組表だけを見る */
  note(section: EitSection): void {
    if (section.serviceId !== this.serviceId) return;
    if (section.tableId === TABLE_PF_ACTUAL) {
      if (section.sectionNumber > 1) return;
      const event = section.events[0];
      const held =
        event === undefined
          ? null
          : {
              eventId: event.eventId,
              startAt: event.startAt ?? NaN,
              duration: event.duration ?? NaN,
            };
      if (section.sectionNumber === 0) {
        this.present = held;
        if (held?.eventId === this.eventId) this.onAir = true;
      } else this.next = held;
      return;
    }
    if (
      section.tableId < SCHEDULE_ACTUAL_MIN ||
      section.tableId > SCHEDULE_ACTUAL_MAX
    )
      return;
    for (const event of section.events)
      if (
        event.eventId === this.eventId &&
        event.startAt !== null &&
        event.duration !== null
      )
        this.scheduled = { startAt: event.startAt, duration: event.duration };
  }

  /** p/f の「いま」に、録る番組と別の番組を受け取っているか */
  get otherOnAir(): boolean {
    return (
      this.present !== undefined &&
      this.present !== null &&
      this.present.eventId !== this.eventId
    );
  }

  /**
   * 選局し直したら p/f の控えを捨てる。切れていた間に「いま」と「次」が変わっているかもしれないので、
   * 新しいストリームで受け取り直すまで判定しない (`otherOnAir` が false になる)。番組表と「いま」で見たことは残す
   */
  forgetPf(): void {
    this.present = undefined;
    this.next = undefined;
  }

  /** p/f の「次」に録る番組が載っていて、開始か尺が未定か */
  get followingUndecided(): boolean {
    const next = this.next;
    return (
      next !== undefined &&
      next !== null &&
      next.eventId === this.eventId &&
      (Number.isNaN(next.startAt) || Number.isNaN(next.duration))
    );
  }

  /** p/f の「次」に載っている録る番組。開始か尺が未定なら undefined */
  get following(): Timed | undefined {
    const next = this.next;
    if (
      next === undefined ||
      next === null ||
      next.eventId !== this.eventId ||
      Number.isNaN(next.startAt) ||
      Number.isNaN(next.duration)
    )
      return undefined;
    return { startAt: next.startAt, duration: next.duration };
  }
}

/** 読んだセクションを `tap` にも渡す `EpgReader` */
class TappedEpgReader extends EpgReader {
  constructor(private readonly tap: (section: EitSection) => void) {
    super();
  }

  protected override add(section: EitSection): boolean {
    this.tap(section);
    return super.add(section);
  }
}

/** 4K の局 (TLV) のもの */
class TappedMmtEpgReader extends MmtEpgReader {
  constructor(private readonly tap: (section: EitSection) => void) {
    super();
  }

  protected override add(section: EitSection): boolean {
    this.tap(section);
    return super.add(section);
  }
}

/**
 * 録画が同じ TS から番組表を読む `EpgReader`。読んだセクションを `tap` にも渡す (`RetimeWatch.note`)。
 * 4K の局は MH-EIT を読む (`MmtEpgReader`)
 */
export function retimeEpgReader(
  transport: Transport,
  tap: (section: EitSection) => void,
): EpgReader {
  return transport === "tlv"
    ? new TappedMmtEpgReader(tap)
    : new TappedEpgReader(tap);
}

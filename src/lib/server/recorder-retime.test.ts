import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { concatBytes } from "@danything/arib/bytes";
import { withCrc } from "@danything/arib/psi";
import {
  eitSection,
  packetize,
  stream,
  type SynthEvent,
} from "@danything/arib/synth";
import {
  compressedIp,
  m2SectionMessage,
  mhEitSection,
  signalingPackets,
  tlvPacket,
} from "@danything/arib/synth-mmt";
import { eq } from "drizzle-orm";

/**
 * **録っている間に番組の放送時刻が後ろへ動いたら、録画をやめて予約を新しい時刻に移す** (`recorder.ts` の `pump`、`retime.ts`)。
 *
 * チューナーは差し替えて、EIT[p/f] と番組表 (schedule) だけを流す TS (4K の局は TLV) を返す (PAT・PMT が無いので保存はしない)。
 * 中継の延長で、録る番組が 1 時間繰り下がった放送を作る
 */
const notified: { event: string; error?: string }[] = [];
mock.module("./webhook", () => ({
  notify: (payload: { event: string; error?: string }) =>
    notified.push(payload),
}));

/*
 * p/f の待ち (`PfEvent`) は、録る番組が p/f に載っていなければ 15 秒待つ。試験では短くする
 */
const actualPf = await import("./pf-event");
mock.module("./pf-event", () => ({
  PfEvent: class extends actualPf.PfEvent {
    constructor(
      serviceId: number,
      eventId: number,
      transport: "ts" | "tlv" = "ts",
    ) {
      super(serviceId, eventId, transport, 300);
    }
  },
}));

/** 流す EIT。テストごとに差し替える */
interface Broadcast {
  /** p/f の「いま」。省けば p/f を流さない */
  present?: SynthEvent;
  /** p/f の「次」 */
  following?: SynthEvent;
  /** 番組表 (schedule) に載せる番組 */
  scheduled?: SynthEvent;
  /** p/f の「次」の開始を未定 (全ビット 1) で送る */
  undecided?: boolean;
}
let broadcast: Broadcast = {};
let transport: "ts" | "tlv" = "ts";

const actualTuner = await import("./tuner");
/*
 * **差し替えはこのファイルの中だけで効かせる** (`recorder-dedupe.test.ts` と同じ)
 */
const realOpenChannel = actualTuner.openChannel;
let faking = true;
afterAll(() => {
  faking = false;
});
mock.module("./tuner", () => ({
  ...actualTuner,
  openChannel: async (...args: Parameters<typeof realOpenChannel>) => {
    if (!faking) return realOpenChannel(...args);
    const signal = args[2];
    let timer: ReturnType<typeof setInterval> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const push = () =>
          controller.enqueue(
            transport === "tlv" ? tlvChunk(broadcast) : tsChunk(broadcast),
          );
        push();
        timer = setInterval(push, 50);
        signal.addEventListener("abort", () => {
          clearInterval(timer);
          controller.close();
        });
      },
      cancel() {
        clearInterval(timer);
      },
    });
    return {
      stream,
      tsmfStreams: 1,
      transport,
      place: { agent: 1, channel: transport === "tlv" ? "QC28" : "BS13_0" },
    };
  },
}));

const { config } = await import("./config");
const dir = mkdtempSync(join(tmpdir(), "denpa-rec-retime-"));
config.dbPath = join(dir, "denpa.db");
config.rawDir = join(dir, "raw");
config.encodedDir = join(dir, "encoded");

const { now, orm } = await import("./db");
const { settle } = await import("./epg");
const { placeServices } = await import("./fake-channels");
const { recoverOrphanedRecordings, startRecording, stopRecording } =
  await import("./recorder");
const { programs, recordings, reservations, rules, services } =
  await import("./schema");

const BS = 400141;
/** ケーブルで受けた 4K の局 (`recorder-mmt.test.ts` と同じ) */
const UHD_SID = 0x65;
const UHD = (0x10000 + 0x000b) * 100000 + UHD_SID;
const MX = 3239123608;
const EVENT = 7365;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let service = BS;
const programOf = (id: number) => id * 100000 + EVENT;

/**
 * 節の最初の番組の開始を未定 (全ビット 1) にする。偽の放送の組み立て (`eitSection`) は未定の時刻を書けないので、
 * 組んだ節の start_time (event_id の後ろの 5 バイト) を書き換えて CRC を付け直す
 */
function undecide(section: Uint8Array, apply: boolean): Uint8Array {
  if (!apply) return section;
  const body = [...section.subarray(0, section.length - 4)];
  for (let i = 16; i < 21; i++) body[i] = 0xff;
  return withCrc(body);
}

/** TS の EIT。p/f の 2 節と番組表の 1 節 */
function tsChunk(b: Broadcast): Uint8Array {
  const sid = BS % 100000;
  const section = (
    tableId: number,
    sectionNumber: number,
    event?: SynthEvent,
  ) =>
    packetize(
      0x0012,
      undecide(
        eitSection({
          tableId,
          serviceId: sid,
          transportStreamId: 1,
          originalNetworkId: 4,
          sectionNumber,
          lastSectionNumber: tableId === 0x4e ? 1 : 0,
          segmentLastSectionNumber: tableId === 0x4e ? 1 : 0,
          lastTableId: tableId,
          events: event === undefined ? [] : [event],
        }),
        tableId === 0x4e && sectionNumber === 1 && b.undecided === true,
      ),
    );
  const parts: Uint8Array[] = [];
  if (b.present !== undefined) {
    parts.push(section(0x4e, 0, b.present), section(0x4e, 1, b.following));
  }
  if (b.scheduled !== undefined) parts.push(section(0x50, 0, b.scheduled));
  return stream(...parts);
}

/** 4K の局の MH-EIT。M2 セクションメッセージで TLV に載せる (`mh-eit.test.ts` と同じ) */
function tlvChunk(b: Broadcast): Uint8Array {
  const section = (
    tableId: number,
    sectionNumber: number,
    event: SynthEvent | undefined,
    runningStatus = 0,
  ) =>
    mhEitSection({
      tableId,
      serviceId: UHD_SID,
      tlvStreamId: 1,
      originalNetworkId: 0x000b,
      sectionNumber,
      lastSectionNumber: tableId === 0x8b ? 1 : 0,
      runningStatus,
      events:
        event === undefined
          ? []
          : [
              {
                eventId: event.eventId,
                startAt: event.startAt,
                duration: event.duration,
                name: event.name,
              },
            ],
    });
  const sections: Uint8Array[] = [];
  if (b.present !== undefined)
    sections.push(
      section(0x8b, 0, b.present, 4),
      section(0x8b, 1, b.following),
    );
  if (b.scheduled !== undefined) sections.push(section(0x8c, 0, b.scheduled));
  let sequenceNumber = 0;
  return concatBytes([
    ...sections.flatMap((s) => {
      const packets = signalingPackets(0x8000, [m2SectionMessage(s)], {
        fragment: 200,
        sequenceNumber,
      });
      sequenceNumber += packets.length;
      return packets.map((p) => compressedIp(1, p));
    }),
    tlvPacket(0xff, [0]),
  ]);
}

function clear(): void {
  orm().delete(recordings).run();
  orm().delete(reservations).run();
  orm().delete(programs).run();
  orm().delete(rules).run();
  orm().delete(services).run();
}
afterAll(clear);

const NAME = "テストドラマ";
/** 番組表の開始。録画は開始マージンのうちに始める */
let start = 0;

beforeEach(() => {
  clear();
  notified.length = 0;
  transport = "ts";
  service = BS;
  // EIT の時刻は秒の単位
  start = Math.ceil((now() + 10_000) / 1000) * 1000;
  for (const [id, name, type, channel, kind] of [
    [BS, "BSテスト", "BS", "BS13_0", "ts"],
    [MX, "TOKYO MX1", "GR", "T16", "ts"],
    [UHD, "4K テスト", "CATV", "QC28", "tlv"],
  ] as const) {
    orm()
      .insert(services)
      .values({
        id,
        service_id: id % 100000,
        network_id: Math.floor(id / 100000) % 0x10000,
        name,
        type,
        service_type: 1,
        transport: kind,
        updated_at: now(),
      })
      .run();
    placeServices([{ id, channel }]);
  }
});

/** 番組表の行と、スケジューラが録り始める予約 (録り始めた時刻を立ててから渡す。`scheduler.tick`) */
function reservation(
  options: {
    duration?: number;
    ruleId?: number;
    state?: "scheduled" | "canceled";
    retimedAt?: number;
  } = {},
) {
  const duration = options.duration ?? 30 * MINUTE;
  orm()
    .insert(programs)
    .values({
      id: programOf(service),
      service_id: service,
      network_id: 4,
      event_id: EVENT,
      start_at: start,
      end_at: start + duration,
      name: NAME,
      description: "",
      updated_at: now(),
    })
    .run();
  return orm()
    .insert(reservations)
    .values({
      program_id: programOf(service),
      rule_id: options.ruleId ?? null,
      service_id: service,
      name: NAME,
      start_at: start,
      end_at: start + duration,
      manual: options.ruleId === undefined,
      encode: false,
      state: options.state ?? "scheduled",
      started_at: now(),
      retimed_at: options.retimedAt ?? null,
      created_at: now(),
      updated_at: now(),
    })
    .returning()
    .get();
}

/** 録る番組 (event_id は番組表と同じ) を、番組表の開始から `delay` 後ろへずらしたもの */
const target = (delay: number, duration = 30 * MINUTE): SynthEvent => ({
  eventId: EVENT,
  startAt: start + delay,
  duration,
  name: NAME,
  runningStatus: 1,
});

/** 延びている中継 (p/f の「いま」) */
const sports = (): SynthEvent => ({
  eventId: 100,
  startAt: start - 2 * HOUR,
  duration: 3 * HOUR,
  name: "中継",
  runningStatus: 4,
});

/** 中継のあとに入った別の番組 */
const filler = (): SynthEvent => ({
  eventId: 200,
  startAt: start + HOUR - 30 * MINUTE,
  duration: 30 * MINUTE,
  name: "別の番組",
  runningStatus: 1,
});

async function until(check: () => boolean, ms = 4_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("待ちきれませんでした");
    await Bun.sleep(20);
  }
}

const recordingOf = (id: number) =>
  orm().select().from(recordings).where(eq(recordings.id, id)).get();
const reservationOf = (id: number) =>
  orm().select().from(reservations).where(eq(reservations.id, id)).get()!;
const programRow = () =>
  orm()
    .select()
    .from(programs)
    .where(eq(programs.id, programOf(service)))
    .get();

/** 録画を止めて、終わるまで待つ */
async function stop(id: number): Promise<void> {
  stopRecording(id);
  await until(() => recordingOf(id)?.state !== "recording");
}

describe("録画中に放送時刻が後ろへ動いたとき", () => {
  test("番組表で 1 時間後ろへ動いていれば、録画の行もファイルも消し、予約を新しい時刻に移す", async () => {
    broadcast = {
      present: sports(),
      following: filler(),
      scheduled: target(HOUR),
    };
    const held = reservation();
    const rec = await startRecording(held);
    await until(() => recordingOf(rec.id) === undefined);

    expect(existsSync(rec.ts_path!)).toBe(false);
    const moved = reservationOf(held.id);
    expect(moved.state).toBe("scheduled");
    expect(moved.started_at).toBeNull();
    expect(moved.start_at).toBe(start + HOUR);
    expect(moved.end_at).toBe(start + HOUR + 30 * MINUTE);
    expect(moved.record_from).toBeNull();
    expect(moved.record_to).toBeNull();
    expect(moved.retimed_at).not.toBeNull();
    // 番組表の行にも新しい時刻を書く
    expect(programRow()!.start_at).toBe(start + HOUR);
    expect(programRow()!.end_at).toBe(start + HOUR + 30 * MINUTE);
    // 開始を知らせた録画 (手動の予約) には、終わりを「録画失敗」で知らせる
    await until(() => notified.some((n) => n.event === "recording.failed"));
    const failed = notified.find((n) => n.event === "recording.failed")!;
    expect(failed.error).toMatch(
      /^放送時刻が変わったため、.+ から録り直します$/,
    );

    // 番組表の取得のあとの当て直しで、予約が元の時刻へ戻らない
    settle();
    const settled = reservationOf(held.id);
    expect(settled.start_at).toBe(start + HOUR);
    expect(settled.end_at).toBe(start + HOUR + 30 * MINUTE);
    expect(settled.started_at).toBeNull();
    expect(settled.state).toBe("scheduled");

    // ほかの TS から古い番組表 (もう終わった元の時刻) が届いても、移した予約は戻さない
    const setProgram = (startAt: number, endAt: number) =>
      orm()
        .update(programs)
        .set({ start_at: startAt, end_at: endAt })
        .where(eq(programs.id, programOf(service)))
        .run();
    setProgram(start - 2 * HOUR, start - HOUR);
    settle();
    expect(reservationOf(held.id).start_at).toBe(start + HOUR);
    // まだ終わっていない時刻への書き換えには、ふつうに追従する
    setProgram(start + 2 * HOUR, start + 2 * HOUR + 30 * MINUTE);
    settle();
    expect(reservationOf(held.id).start_at).toBe(start + 2 * HOUR);
    /*
     * 元の枠がまだ終わっていなければ、古い番組表でも元の時刻へ戻る (data.md「残っている穴」)。録り始めたあとは
     * 一度移した予約なので終わりだけ延ばし、番組は元の時刻から始まる長い 1 本に入る (「一度移した予約は…」の試験)
     */
    setProgram(start, start + 30 * MINUTE);
    settle();
    expect(reservationOf(held.id).start_at).toBe(start);
  });

  test("時間帯を絞ったルールの予約は、移した先が時間帯の外でも当て直しで引っ込めない", async () => {
    // 元の開始の 1 分だけを時間帯にする (日本時間の 0:00 からの分)
    const minute = Math.floor(start / MINUTE + 9 * 60) % 1440;
    orm()
      .insert(rules)
      .values({
        id: 1,
        name: NAME,
        keyword: NAME,
        search_fields: "name",
        enabled: true,
        priority: 1,
        time_from: minute,
        time_to: (minute + 1) % 1440,
        created_at: now(),
      })
      .run();
    // 引っ込める猶予 (1 時間) の外へ動かす
    broadcast = {
      present: sports(),
      following: filler(),
      scheduled: target(2 * HOUR),
    };
    const held = reservation({ ruleId: 1 });
    const rec = await startRecording(held);
    await until(() => recordingOf(rec.id) === undefined);
    expect(reservationOf(held.id).start_at).toBe(start + 2 * HOUR);
    settle();
    const after = orm()
      .select()
      .from(reservations)
      .where(eq(reservations.id, held.id))
      .get();
    expect(after).toBeDefined();
    expect(after!.start_at).toBe(start + 2 * HOUR);
    expect(after!.rule_id).toBe(1);
  });

  test("判定のあと移すまでに予約を取り消せば、移さずに録画をふつうに終える", async () => {
    broadcast = {
      present: sports(),
      following: filler(),
      scheduled: target(HOUR),
    };
    const held = reservation();
    // 移すと決めたログを出した瞬間に、人が取り消す (`reservations.cancel` は録画を止めてから取り消しを書く)
    const log = console.log;
    console.log = (...args: unknown[]) => {
      if (String(args[0]).includes("予約を移します"))
        orm()
          .update(reservations)
          .set({ state: "canceled", canceled_by: "user" })
          .where(eq(reservations.id, held.id))
          .run();
      log(...args);
    };
    try {
      const rec = await startRecording(held);
      await until(() => recordingOf(rec.id)?.state !== "recording");
      // 録画の行は消さない。PAT・PMT が無いので 1 バイトも書いていない (ふつうの終わり方の失敗)
      expect(recordingOf(rec.id)!.state).toBe("failed");
      const after = reservationOf(held.id);
      expect(after.state).toBe("canceled");
      expect(after.start_at).toBe(start);
      expect(after.started_at).not.toBeNull();
      expect(after.retimed_at).toBeNull();
    } finally {
      console.log = log;
    }
  });

  test("p/f の「次」と番組表がそろって後ろへ動いていれば移す", async () => {
    broadcast = {
      present: sports(),
      following: target(HOUR),
      scheduled: target(HOUR),
    };
    const held = reservation();
    const rec = await startRecording(held);
    await until(() => recordingOf(rec.id) === undefined);
    expect(reservationOf(held.id).start_at).toBe(start + HOUR);
  });

  test("4K の局 (TLV) でも、MH-EIT の番組表で後ろへ動いていれば移す", async () => {
    transport = "tlv";
    service = UHD;
    broadcast = {
      present: sports(),
      following: filler(),
      scheduled: target(HOUR),
    };
    const held = reservation();
    const rec = await startRecording(held);
    await until(() => recordingOf(rec.id) === undefined);
    const moved = reservationOf(held.id);
    expect(moved.start_at).toBe(start + HOUR);
    expect(moved.started_at).toBeNull();
  });

  test("開始を知らせる前に移した録画 (同じ回を見直すルールの予約) には、何も知らせない", async () => {
    orm()
      .insert(rules)
      .values({
        id: 1,
        name: NAME,
        keyword: NAME,
        search_fields: "name",
        enabled: true,
        priority: 1,
        dedupe: true,
        created_at: now(),
      })
      .run();
    broadcast = {
      present: sports(),
      following: target(HOUR),
      scheduled: target(HOUR),
    };
    const held = reservation({ ruleId: 1 });
    const rec = await startRecording(held);
    await until(() => recordingOf(rec.id) === undefined);
    expect(reservationOf(held.id).start_at).toBe(start + HOUR);
    await Bun.sleep(200);
    expect(notified.map((n) => n.event)).not.toContain("recording.started");
    expect(notified.map((n) => n.event)).not.toContain("recording.failed");
  });

  test("同じ回をもう録ってあれば、繰り下げより見直しが勝つ (「録画しない」にする)", async () => {
    orm()
      .insert(rules)
      .values({
        id: 1,
        name: "テスト令嬢",
        keyword: "テスト令嬢",
        search_fields: "name",
        enabled: true,
        priority: 1,
        dedupe: true,
        created_at: now(),
      })
      .run();
    orm()
      .insert(recordings)
      .values({
        service_id: MX,
        service_name: "TOKYO MX1",
        name: "テスト令嬢ミア・リストン　＃６",
        start_at: start - 24 * HOUR,
        end_at: start - 24 * HOUR + 30 * MINUTE,
        finished_at: start - 23 * HOUR,
        created_at: now(),
        updated_at: now(),
      })
      .run();
    const episode = {
      ...target(HOUR),
      name: "アニメ　テスト令嬢ミア・リストン",
      description: "第6話　魔法映像普及活動会議",
    };
    broadcast = { present: sports(), following: episode, scheduled: episode };
    const held = reservation({ ruleId: 1 });
    orm()
      .update(programs)
      .set({ name: episode.name })
      .where(eq(programs.id, programOf(service)))
      .run();
    const rec = await startRecording({ ...held, name: episode.name });
    await until(() => recordingOf(rec.id) === undefined);
    const after = reservationOf(held.id);
    expect(after.state).toBe("skipped");
    // 移さない
    expect(after.start_at).toBe(start);
    expect(after.retimed_at).toBeNull();
  });

  test("新しい開始まで録り直しが間に合わなければ、録画を続けて終わりだけ延ばす", async () => {
    // 5 秒の番組。止めるのは 20 秒後 (終了マージン 15 秒)
    const held = reservation({ duration: 5_000 });
    // 新しい開始は止める時刻より後だが、開始マージンを引くと余裕が 1 分に足りない
    broadcast = {
      present: sports(),
      following: target(40_000),
      scheduled: target(40_000),
    };
    const rec = await startRecording(held);
    await until(
      () => recordingOf(rec.id)!.end_at === start + 40_000 + 30 * MINUTE,
    );
    expect(recordingOf(rec.id)!.state).toBe("recording");
    expect(recordingOf(rec.id)!.start_at).toBe(start);
    const after = reservationOf(held.id);
    expect(after.end_at).toBe(start + 40_000 + 30 * MINUTE);
    expect(after.start_at).toBe(start);
    expect(after.started_at).not.toBeNull();
    await stop(rec.id);
  });

  test("番組表が p/f の「次」と食い違ったまま止める時刻が近づけば、終わりだけ延ばす", async () => {
    const held = reservation({ duration: 5_000 });
    broadcast = {
      present: sports(),
      following: target(HOUR, 5_000),
      scheduled: target(0, 5_000),
    };
    const rec = await startRecording(held);
    await until(() => recordingOf(rec.id)!.end_at === start + HOUR + 5_000);
    expect(reservationOf(held.id).start_at).toBe(start);
    expect(reservationOf(held.id).retimed_at).toBeNull();
    await stop(rec.id);
  });

  test("一度移した予約は、もう一度後ろへ動いても移さず、終わりだけ延ばす", async () => {
    const held = reservation({ duration: 5_000, retimedAt: now() - HOUR });
    broadcast = {
      present: sports(),
      following: target(HOUR, 5_000),
      scheduled: target(HOUR, 5_000),
    };
    const rec = await startRecording(held);
    await until(() => recordingOf(rec.id)!.end_at === start + HOUR + 5_000);
    expect(reservationOf(held.id).start_at).toBe(start);
    expect(reservationOf(held.id).started_at).not.toBeNull();
    await stop(rec.id);
  });

  test("p/f の「次」の時刻が未定なら移さず、止める時刻が近づいたら番組表の終わりまで延ばす", async () => {
    const held = reservation({ duration: 5_000 });
    broadcast = {
      present: sports(),
      following: target(0, 5_000),
      scheduled: target(HOUR, 5_000),
      undecided: true,
    };
    const rec = await startRecording(held);
    await until(() => recordingOf(rec.id)!.end_at === start + HOUR + 5_000);
    const after = reservationOf(held.id);
    expect(after.start_at).toBe(start);
    expect(after.started_at).not.toBeNull();
    expect(after.retimed_at).toBeNull();
    await stop(rec.id);
  });

  describe("何もしないもの", () => {
    /** 判定が何度か回るまで待って、録画も予約も元のままかを見る */
    async function unchanged(held: { id: number }, recId: number) {
      await Bun.sleep(1_500);
      expect(recordingOf(recId)!.state).toBe("recording");
      expect(recordingOf(recId)!.end_at).toBe(start + 30 * MINUTE);
      const after = reservationOf(held.id);
      expect(after.start_at).toBe(start);
      expect(after.end_at).toBe(start + 30 * MINUTE);
      expect(after.started_at).not.toBeNull();
      expect(after.retimed_at).toBeNull();
      await stop(recId);
    }

    test("録る番組が p/f の「いま」に来ている", async () => {
      broadcast = {
        present: { ...target(0), runningStatus: 4 },
        following: filler(),
        scheduled: target(HOUR),
      };
      const held = reservation();
      const rec = await startRecording(held);
      await unchanged(held, rec.id);
    });

    test("p/f を流さない局 (番組表だけ後ろへ動いている)", async () => {
      broadcast = { scheduled: target(HOUR) };
      const held = reservation();
      const rec = await startRecording(held);
      await unchanged(held, rec.id);
    });

    test("新しい開始が止める時刻より前 (延長の追従に任せる)", async () => {
      broadcast = {
        present: sports(),
        following: target(10 * MINUTE),
        scheduled: target(10 * MINUTE),
      };
      const held = reservation();
      const rec = await startRecording(held);
      await unchanged(held, rec.id);
    });

    test("p/f の「次」に録る番組が未定の時刻で載っている (番組表だけ後ろへ動いている)", async () => {
      broadcast = {
        present: sports(),
        following: target(0),
        scheduled: target(HOUR),
        undecided: true,
      };
      const held = reservation();
      const rec = await startRecording(held);
      await unchanged(held, rec.id);
    });

    test("前へ動いた", async () => {
      broadcast = {
        present: sports(),
        following: target(-5 * MINUTE),
        scheduled: target(-5 * MINUTE),
      };
      const held = reservation();
      const rec = await startRecording(held);
      await unchanged(held, rec.id);
    });

    test("判定の前に予約を取り消した (取り消したまま、録画はふつうに終わる)", async () => {
      broadcast = {
        present: sports(),
        following: filler(),
        scheduled: target(HOUR),
      };
      const held = reservation({ state: "canceled" });
      const rec = await startRecording(held);
      await Bun.sleep(1_500);
      expect(recordingOf(rec.id)!.state).toBe("recording");
      await stop(rec.id);
      // PAT・PMT が無いので 1 バイトも書いていない。ふつうの終わり方 (失敗) になる
      expect(recordingOf(rec.id)!.state).toBe("failed");
      const after = reservationOf(held.id);
      expect(after.state).toBe("canceled");
      expect(after.start_at).toBe(start);
    });

    test("再起動をまたいで続きから録る録画", async () => {
      broadcast = {
        present: sports(),
        following: filler(),
        scheduled: target(HOUR),
      };
      const held = reservation();
      const path = join(config.rawDir, "resume.m2ts");
      mkdirSync(dirname(path), { recursive: true });
      // 落ちるまでに書いてあったぶん (空のパケット 1 つ)
      const packet = new Uint8Array(188).fill(0xff);
      packet.set([0x47, 0x1f, 0xff, 0x10]);
      writeFileSync(path, packet);
      const { id } = orm()
        .insert(recordings)
        .values({
          reservation_id: held.id,
          program_id: programOf(service),
          service_id: service,
          service_name: "BSテスト",
          name: NAME,
          start_at: start,
          end_at: start + 30 * MINUTE,
          ts_path: path,
          created_at: now(),
          updated_at: now(),
        })
        .returning({ id: recordings.id })
        .get();
      expect(recoverOrphanedRecordings().resumed).toBe(1);
      await unchanged(held, id);
    });
  });
});

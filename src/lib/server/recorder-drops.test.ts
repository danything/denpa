import {
  afterAll,
  afterEach,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
  type WriteStream,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";

import {
  packetize,
  patSection,
  programMap,
  stream,
} from "@danything/arib/synth";
import { eq, sql } from "drizzle-orm";

/**
 * **録画が数えたドロップを行に残すところ** (`recorder.ts` の `pump`)。まとめ方の境目は `recording-drops.test.ts`。
 * チューナーを差し替えて、PAT・PMT と、連続性カウンタだけを持つ映像のパケットを流す
 */
// 本物の時間で待つので、既定の 5 秒では足りない
setDefaultTimeout(20_000);

mock.module("./webhook", () => ({ notify: () => undefined }));

const SERVICE_ID = 1024;
const PMT = 0x1f0;
const VIDEO = 0x100;
/** 映像を流す間隔 (ms) */
const EVERY = 50;

/** 流しているストリームを、テストから止めたり抜いたりする */
interface Feed {
  counter: number;
  stalled: boolean;
  cut: () => void;
}
let feed: Feed | null = null;
/** 選局に失敗させる回数 */
let refuse = 0;

const actualTuner = await import("./tuner");
// 差し替えはこのファイルの中だけで効かせる (`recorder-dedupe.test.ts`)
const realOpenChannel = actualTuner.openChannel;
let faking = true;
afterAll(() => {
  faking = false;
});
mock.module("./tuner", () => ({
  ...actualTuner,
  openChannel: async (...args: Parameters<typeof realOpenChannel>) => {
    if (!faking) return realOpenChannel(...args);
    if (refuse > 0) {
      refuse--;
      throw new Error("選局できません");
    }
    const signal = args[2];
    let timer: ReturnType<typeof setInterval> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const mine: Feed = {
          counter: 0,
          stalled: false,
          cut: () => {
            clearInterval(timer);
            controller.close();
          },
        };
        feed = mine;
        timer = setInterval(() => {
          if (mine.stalled) return;
          const video = new Uint8Array(188).fill(0xff);
          video.set([
            0x47,
            VIDEO >> 8,
            VIDEO & 0xff,
            0x10 | (mine.counter++ & 0x0f),
          ]);
          controller.enqueue(
            stream(
              packetize(0, patSection([[SERVICE_ID, PMT]])),
              packetize(PMT, programMap(SERVICE_ID, VIDEO, [[0x02, VIDEO]])),
              video,
            ),
          );
        }, EVERY);
        signal.addEventListener("abort", () => {
          clearInterval(timer);
          try {
            controller.close();
          } catch {
            // `cut` がもう閉じた
          }
        });
      },
      cancel() {
        clearInterval(timer);
      },
    });
    return {
      stream: body,
      tsmfStreams: 1,
      transport: "ts" as const,
      place: { agent: 1, channel: "T16" },
    };
  },
}));

/** 録り終えて閉じるときに書けなくなるファイルにする */
let lastWriteFails = false;
const actualIo = await import("./recording-io");
const realAppendRecording = actualIo.appendRecording;
mock.module("./recording-io", () => ({
  ...actualIo,
  appendRecording: (path: string): WriteStream =>
    lastWriteFails
      ? (new Writable({
          write(chunk: Uint8Array, _encoding, done) {
            appendFileSync(path, chunk);
            done();
          },
          final(done) {
            done(new Error("ENOSPC: no space left on device, write"));
          },
        }) as unknown as WriteStream)
      : realAppendRecording(path),
}));

const { config } = await import("./config");
const dir = mkdtempSync(join(tmpdir(), "denpa-rec-drops-"));
config.dbPath = join(dir, "denpa.db");
config.rawDir = join(dir, "raw");
config.encodedDir = join(dir, "encoded");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { now, orm } = await import("./db");
const { placeServices } = await import("./fake-channels");
const {
  activeRecordingIds,
  failStrayRecordings,
  recoverOrphanedRecordings,
  startRecording,
  stopRecording,
} = await import("./recorder");
const { recordings, reservations, services } = await import("./schema");

const SERVICE = 32736 * 100000 + SERVICE_ID;
orm()
  .insert(services)
  .values({
    id: SERVICE,
    service_id: SERVICE_ID,
    network_id: 32736,
    name: "テスト",
    type: "GR",
    service_type: 1,
    updated_at: now(),
  })
  .run();
placeServices([{ id: SERVICE, channel: "T16" }]);

afterEach(() => {
  feed = null;
  refuse = 0;
  lastWriteFails = false;
});

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("待ちきれませんでした");
    await Bun.sleep(20);
  }
}

const recordingOf = (id: number) =>
  orm().select().from(recordings).where(eq(recordings.id, id)).get()!;

/** 予約は番組ごとに 1 つなので、テストごとに番組を替える */
let programs = 0;

/** 録り始め、選局の直後の数えない 1 秒が過ぎるまで待つ */
async function begin() {
  const start = now();
  const reservation = orm()
    .insert(reservations)
    .values({
      program_id: SERVICE * 100000 + ++programs,
      rule_id: null,
      service_id: SERVICE,
      name: "番組",
      start_at: start,
      end_at: start + 60_000,
      manual: true,
      encode: false,
      state: "scheduled",
      started_at: now(),
      created_at: now(),
      updated_at: now(),
    })
    .returning()
    .get();
  const rec = await startRecording(reservation);
  await until(() => (feed?.counter ?? 0) > 0);
  await settle(rec.ts_path!);
  return rec;
}

/** ファイルに書き始めてから 1 秒あまり待つ */
async function settle(path: string): Promise<void> {
  await until(
    () => (statSync(path, { throwIfNoEntry: false })?.size ?? 0) > 188 * 3,
  );
  await Bun.sleep(1_200);
}

async function finish(id: number) {
  stopRecording(id);
  await until(() => recordingOf(id).finished_at !== null);
  return recordingOf(id);
}

describe("録画のドロップ", () => {
  test("抜けの無い録画は空の配列で、録り始めたときから数えていることが分かる", async () => {
    const rec = await begin();
    expect(recordingOf(rec.id).drop_places).toEqual([]);
    expect((await finish(rec.id)).drop_places).toEqual([]);
  });

  test("途中で抜けたら、録っている間に行へ書く", async () => {
    const rec = await begin();
    const at = Date.now();
    feed!.counter += 3;
    await until(() => recordingOf(rec.id).drop_places?.length === 1);
    const done = await finish(rec.id);
    expect(done.drop_places).toHaveLength(1);
    expect(Math.abs(done.drop_places![0]! - at)).toBeLessThan(1_000);
  });

  test("選局が切れ、取り直しに失敗しても 1 か所", async () => {
    const rec = await begin();
    const before = feed!;
    const at = Date.now();
    refuse = 1;
    before.cut();
    await until(() => feed !== before && feed!.counter > 3, 15_000);
    const done = await finish(rec.id);
    expect(done.drop_places).toHaveLength(1);
    expect(Math.abs(done.drop_places![0]! - at)).toBeLessThan(1_000);
  });

  test("つながったまま届かなくなって終わったら、止まった所に 1 か所", async () => {
    const rec = await begin();
    const at = Date.now();
    feed!.stalled = true;
    await Bun.sleep(2_300);
    const done = await finish(rec.id);
    expect(done.drop_places).toHaveLength(1);
    expect(Math.abs(done.drop_places![0]! - at)).toBeLessThan(1_000);
  });

  test("か所を行に書けなくても、録画は続けて終わる", async () => {
    orm().run(
      sql`CREATE TRIGGER refuse_drops BEFORE UPDATE OF drop_places ON recordings BEGIN SELECT RAISE(ABORT, '書けません'); END`,
    );
    try {
      const rec = await begin();
      const opened = feed;
      feed!.counter += 3;
      await Bun.sleep(300);
      // 選局を取り直していない
      expect(feed).toBe(opened);
      const done = await finish(rec.id);
      expect(done.error).toBeNull();
      expect(done.drop_places).toBeNull();
    } finally {
      orm().run(sql`DROP TRIGGER refuse_drops`);
    }
  });

  test.each([
    ["数えていた録画は、残っているか所に続ける", [1_000], 2, false],
    ["数えていなかった録画は、数えないまま", null, null, false],
    ["何も書かないうちに落ちた録画は、録り始めから数え直す", null, 0, true],
  ] as const)(
    "再起動をまたいで続きから録る: %s",
    async (_, held, count, empty) => {
      const start = now() - 30_000;
      const path = join(config.rawDir, `resume-${count}-${empty}.m2ts`);
      mkdirSync(config.rawDir, { recursive: true });
      const packet = new Uint8Array(188).fill(0xff);
      packet.set([0x47, 0x1f, 0xff, 0x10]);
      // 何も書かないうちに落ちたものは、録り始めと同じに数える
      writeFileSync(path, empty ? new Uint8Array() : packet);
      const { id } = orm()
        .insert(recordings)
        .values({
          service_id: SERVICE,
          service_name: "テスト",
          name: "番組",
          start_at: start,
          end_at: start + 90_000,
          ts_path: path,
          drop_places: held === null ? null : held.map((at) => start + at),
          created_at: start,
          updated_at: start,
        })
        .returning({ id: recordings.id })
        .get();
      expect(recoverOrphanedRecordings().resumed).toBe(1);
      await settle(path);
      const done = await finish(id);
      if (count === null) expect(done.drop_places).toBeNull();
      else expect(done.drop_places).toHaveLength(count);
    },
  );
});

test("選局の掛け直しを待っている間に止めたら、待たずに終える", async () => {
  refuse = Number.POSITIVE_INFINITY;
  const start = now();
  const rec = await startRecording(
    orm()
      .insert(reservations)
      .values({
        program_id: SERVICE * 100000 + ++programs,
        rule_id: null,
        service_id: SERVICE,
        name: "番組",
        start_at: start,
        end_at: start + 60_000,
        manual: true,
        encode: false,
        state: "scheduled",
        started_at: start,
        created_at: start,
        updated_at: start,
      })
      .returning()
      .get(),
  );
  await Bun.sleep(100);
  const at = Date.now();
  await finish(rec.id);
  // 掛け直すまでの間は 2 秒
  expect(Date.now() - at).toBeLessThan(1_000);
});

test("録ったエージェントを行に書けなくても録画する", async () => {
  orm().run(
    sql`CREATE TRIGGER refuse_agent BEFORE UPDATE OF agent_id ON recordings BEGIN SELECT RAISE(ABORT, '書けません'); END`,
  );
  try {
    const rec = await begin();
    const done = await finish(rec.id);
    expect(done.error).toBeNull();
    expect(done.agent_id).toBeNull();
  } finally {
    orm().run(sql`DROP TRIGGER refuse_agent`);
  }
});

// 受け取られない例外が出ると、bun test がこのテストを失敗にする
test("終わりを行に書けないときは例外を外に出さず、書けるようになったら失敗にする", async () => {
  const rec = await begin();
  orm().run(
    sql`CREATE TRIGGER refuse_end BEFORE UPDATE OF finished_at ON recordings BEGIN SELECT RAISE(ABORT, '書けません'); END`,
  );
  try {
    stopRecording(rec.id);
    await until(() => !activeRecordingIds().includes(rec.id));
    await Bun.sleep(100);
    expect(recordingOf(rec.id).state).toBe("recording");
  } finally {
    orm().run(sql`DROP TRIGGER refuse_end`);
  }
  expect(failStrayRecordings(now() + 10 * 60_000)).toBe(1);
  expect(recordingOf(rec.id).state).toBe("failed");
});

test("止めたあとの最後の書き込みに失敗したら、録画済みにせず失敗にする", async () => {
  lastWriteFails = true;
  const rec = await begin();
  expect(recordingOf(rec.id).finished_at).toBeNull();
  const done = await finish(rec.id);
  expect(done.state).toBe("failed");
  expect(done.error).toContain("ENOSPC");
});

// `/dev/full` は書くと必ず容量不足 (ENOSPC) になる。Linux にしか無い
test.skipIf(process.platform !== "linux")(
  "ファイルに書けなくなったら、終了時刻を待たずに録画を失敗にする",
  async () => {
    const start = now() - 30_000;
    const { id } = orm()
      .insert(recordings)
      .values({
        service_id: SERVICE,
        service_name: "テスト",
        name: "番組",
        start_at: start,
        end_at: start + 90_000,
        ts_path: "/dev/full",
        created_at: start,
        updated_at: start,
      })
      .returning({ id: recordings.id })
      .get();
    expect(recoverOrphanedRecordings().resumed).toBe(1);
    await until(() => recordingOf(id).finished_at !== null);
    expect(recordingOf(id).error).toContain("ENOSPC");
  },
);

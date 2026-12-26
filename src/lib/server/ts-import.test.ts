import { beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CLOCK } from "@danything/arib/pes";
import {
  eitSection,
  packetize,
  patSection,
  pcrPacket,
  programMap,
  sdtSection,
  stream,
  type SynthEvent,
  tdtPacket,
} from "@danything/arib/synth";
import { packetizePes, pes } from "@danything/arib/synth-av";
import { eq } from "drizzle-orm";

/**
 * ほかのソフトで録った TS の取り込み (`ts-import.ts`・`ts-import-read.ts`)。偽の TS を一時フォルダに置いて、本物の取り込みを通しで回す。
 * 設定は環境変数ではなく設定そのものを書き換える (`config` は読み込んだときに 1 度だけ環境変数を読むため)
 */
const root = realpathSync(mkdtempSync(join(tmpdir(), "denpa-ts-import-")));
const { config } = await import("./config");
config.dbPath = join(root, "denpa.db");
config.dataDir = join(root, "data");
config.rawDir = join(root, "raw");
config.encodedDir = join(root, "encoded");
const importDir = join(root, "import");
config.importDirs = importDir;

const { orm } = await import("./db");
const { encodeJobs, recordings, services } = await import("./schema");
const tsImport = await import("./ts-import");
const { readTsFacts } = await import("./ts-import-read");
const { deleteRecordingFiles, reconcile } = await import("./files");
const { nextQueuedJob } = await import("./encoder");
const { scratchBase } = await import("./fsx");
const { serveFile } = await import("./serve");
const io = await import("./recording-io");

const ONID = 0x7fe0;
const TSID = 0x7fe0;
const SID = 1024;
const PMT_PID = 0x1f0;
const VIDEO = 0x100;
const AUDIO = 0x110;
/** 録り始め (先頭の TDT) */
const T0 = Date.UTC(2026, 9, 19, 12, 0, 0);
const MIN = 60_000;

/** 前の番組 (先頭の「いま」。録り始めのマージンにだけ掛かる) と、録った番組 (先頭の「次」) */
const before: SynthEvent = {
  eventId: 10,
  startAt: T0 - 30 * MIN,
  duration: 31 * MIN,
  name: "前の番組",
};
const target: SynthEvent = {
  eventId: 11,
  startAt: T0 + MIN,
  duration: 30 * MIN,
  name: "テストアニメ #3「決戦」",
  description: "あらすじ",
  genres: [[7, 0]],
  audios: [{ type: 3 }],
};

/** 映像の ES のパケット (中身は詰め物)。`scrambled` ならスクランブルの印を立てる */
function esPacket(pid: number, scrambled = false): Uint8Array {
  const packet = new Uint8Array(188).fill(0xff);
  packet[0] = 0x47;
  packet[1] = pid >> 8;
  packet[2] = pid & 0xff;
  packet[3] = (scrambled ? 0xc0 : 0x00) | 0x10;
  return packet;
}

/** PTS が `seconds` の PES の先頭 (0xE0 は映像、0xC0 は音声) */
const pesAt = (pid: number, streamId: number, seconds: number) =>
  packetizePes(
    pid,
    pes(streamId, Math.round(seconds * CLOCK), new Uint8Array(7)),
    0,
  ).packets;

/** 空のパケット (PID 0x1FFF) を `bytes` ぶん */
function nulls(bytes: number): Uint8Array {
  const out = new Uint8Array(Math.ceil(bytes / 188) * 188).fill(0xff);
  for (let at = 0; at < out.length; at += 188)
    out.set([0x47, 0x1f, 0xff, 0x10], at);
  return out;
}

/** 偽の録画。先頭に表と TDT、間に ES、末尾に TDT。`eit: false` なら番組表を載せない */
function tsBytes({
  eit = true,
  scrambled = false,
}: { eit?: boolean; scrambled?: boolean } = {}): Uint8Array {
  const tables = [
    packetize(0, patSection([[SID, PMT_PID]], TSID)),
    packetize(
      PMT_PID,
      programMap(SID, VIDEO, [
        [0x02, VIDEO],
        [0x0f, AUDIO],
      ]),
    ),
    packetize(0x11, sdtSection(TSID, ONID, [[SID, 1, "でんぱテレビ"]])),
  ];
  const pf = eit
    ? [
        packetize(
          0x12,
          eitSection({
            tableId: 0x4e,
            serviceId: SID,
            transportStreamId: TSID,
            originalNetworkId: ONID,
            sectionNumber: 0,
            lastSectionNumber: 1,
            events: [before],
          }),
        ),
        packetize(
          0x12,
          eitSection({
            tableId: 0x4e,
            serviceId: SID,
            transportStreamId: TSID,
            originalNetworkId: ONID,
            sectionNumber: 1,
            lastSectionNumber: 1,
            events: [target],
          }),
        ),
      ]
    : [];
  const body = Array.from({ length: 1200 }, (_, i) =>
    esPacket(i % 2 === 0 ? VIDEO : AUDIO, scrambled),
  );
  return stream(
    pcrPacket(VIDEO, 100),
    ...tables,
    ...pf,
    tdtPacket(T0),
    ...body,
    pcrPacket(VIDEO, 100 + 31.5 * 60),
    tdtPacket(T0 + 31.5 * 60_000),
  );
}

/** 置いて、更新時刻を 1 時間前にする (書き込み中とみなさないように) */
function place(path: string, bytes: Uint8Array | string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, bytes);
  const old = new Date(Date.now() - 60 * MIN);
  utimesSync(path, old, old);
  return path;
}

async function runImport(apply: boolean, folder = importDir) {
  const started = await tsImport.start(folder, { apply });
  expect(started.started).toBe(true);
  while (tsImport.running()) await Bun.sleep(5);
  return tsImport.status();
}

beforeEach(() => {
  rmSync(importDir, { recursive: true, force: true });
  mkdirSync(importDir, { recursive: true });
  orm().delete(recordings).run();
  orm().delete(encodeJobs).run();
  orm().delete(services).run();
  config.importDirs = importDir;
});

describe("読み方", () => {
  test("局・番組・先頭と末尾の時刻を読む", async () => {
    const path = place(join(importDir, "a.m2ts"), tsBytes());
    const facts = await readTsFacts(path, tsBytes().length);
    expect(facts).not.toBeNull();
    expect(facts!.program).toBe(SID);
    expect(facts!.networkId).toBe(ONID);
    expect(facts!.serviceName).toBe("でんぱテレビ");
    expect(facts!.video).toBe(true);
    expect(facts!.scrambled).toBe(false);
    expect(facts!.headAt).toBe(T0);
    expect(facts!.tailAt).toBe(T0 + 31.5 * 60_000);
    expect(facts!.events.map((event) => event.eventId).sort()).toEqual([
      10, 11,
    ]);
  });

  test("先頭は入れ物の始まり (映像と音声の最初の PTS) の放送時刻。最初の PCR より後になる", async () => {
    // 最初の PCR は 100 秒。音声は 0.6 秒後、映像は 0.9 秒後に映る (再生位置 0 は `ts/seek.ts` の `tsHead`)
    const whole = tsBytes();
    const bytes = stream(
      whole.subarray(0, 188),
      pesAt(VIDEO, 0xe0, 100.9),
      pesAt(AUDIO, 0xc0, 100.6),
      whole.subarray(188),
    );
    const path = place(join(importDir, "pes.m2ts"), bytes);
    const facts = await readTsFacts(path, bytes.length);
    expect(facts!.headAt).toBe(T0 + 600);
  });

  test("大きいファイルでも、PCR が候補を過ぎるまで先頭を読み続ける (音声の PES が後ろの read に入っていても読み取る)", async () => {
    // 表と TDT は映像の PES と同じ最初の read に入る。音声の PES はその 2 MB 後ろで、そのあとの PCR (100.7 秒) で決まる
    const whole = tsBytes();
    const tail = 188 * 2;
    const bytes = stream(
      whole.subarray(0, 188),
      pesAt(VIDEO, 0xe0, 100.9),
      whole.subarray(188, whole.length - tail),
      nulls(2 * 1024 * 1024),
      pesAt(AUDIO, 0xc0, 100.6),
      pcrPacket(VIDEO, 100.7),
      nulls(40 * 1024 * 1024),
      whole.subarray(whole.length - tail),
    );
    const path = place(join(importDir, "late-audio.m2ts"), bytes);
    const facts = await readTsFacts(path, bytes.length);
    expect(facts!.headAt).toBe(T0 + 600);
  });

  test("大きいファイルは先頭と末尾だけ読む", async () => {
    const whole = tsBytes();
    // 先頭 (表と最初の TDT) と末尾 (最後の PCR と TDT) の間に 40 MB ほどの詰め物を挟む
    const tail = 188 * 2;
    const filler = new Uint8Array(188 * 220_000);
    for (let at = 0; at < filler.length; at += 188) {
      filler[at] = 0x47;
      filler[at + 1] = 0x1f;
      filler[at + 2] = 0xff;
      filler[at + 3] = 0x10;
    }
    const bytes = stream(
      whole.subarray(0, whole.length - tail),
      filler,
      whole.subarray(whole.length - tail),
    );
    const path = place(join(importDir, "big.m2ts"), bytes);
    const facts = await readTsFacts(path, bytes.length);
    expect(facts!.headAt).toBe(T0);
    expect(facts!.tailAt).toBe(T0 + 31.5 * 60_000);
    expect(facts!.pcrSpan).toBeCloseTo(31.5 * 60, 3);
  });

  test("TS でないものは null", async () => {
    const path = place(join(importDir, "app.ts"), "export const a = 1;\n");
    expect(await readTsFacts(path, 20)).toBeNull();
  });

  test("いちばん長く重なる番組を選ぶ (先頭のいまは前の番組)", () => {
    const events = [
      { ...before, startAt: before.startAt, duration: before.duration },
      { ...target, startAt: target.startAt, duration: target.duration },
    ] as never[];
    expect(tsImport.pickEvent(events, T0, T0 + 31.5 * 60_000)?.eventId).toBe(
      11,
    );
    // 時刻を 1 回しか読めなかった (区間が点) なら、その時刻を含む番組
    expect(
      tsImport.pickEvent(events, T0 + 5 * MIN, T0 + 5 * MIN)?.eventId,
    ).toBe(11);
    // どれにも掛からなければ選ばない
    expect(tsImport.pickEvent(events, T0 + 60 * MIN, T0 + 61 * MIN)).toBeNull();
  });
});

describe("フォルダの確かめ", () => {
  test("IMPORT_DIRS が空なら使えない", async () => {
    config.importDirs = "";
    const result = await tsImport.resolveFolder(importDir);
    expect(result.ok).toBe(false);
  });

  test("IMPORT_DIRS の外・相対パス・置き場と重なるものは断る", async () => {
    mkdirSync(config.rawDir, { recursive: true });
    expect((await tsImport.resolveFolder(root)).ok).toBe(false);
    expect((await tsImport.resolveFolder("import")).ok).toBe(false);
    config.importDirs = root;
    expect((await tsImport.resolveFolder(config.rawDir)).ok).toBe(false);
    // 置き場を中に含むフォルダも断る
    expect((await tsImport.resolveFolder(root)).ok).toBe(false);
  });

  test("リンクで外へ出られない", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside, { recursive: true });
    const link = join(importDir, "link");
    symlinkSync(outside, link);
    expect((await tsImport.resolveFolder(link)).ok).toBe(false);
    // 指したフォルダの中のリンクも辿らない
    place(join(outside, "x.m2ts"), tsBytes());
    const status = await runImport(false);
    expect(status.total).toBe(0);
  });

  test("下のフォルダは指せる", async () => {
    mkdirSync(join(importDir, "sub"), { recursive: true });
    const result = await tsImport.resolveFolder(join(importDir, "sub"));
    expect(result.ok).toBe(true);
  });
});

describe("取り込み", () => {
  test("下見は DB に書かない", async () => {
    place(join(importDir, "a.m2ts"), tsBytes());
    const status = await runImport(false);
    expect(status.state).toBe("done");
    expect(status.imported).toBe(1);
    expect(orm().select().from(recordings).all()).toHaveLength(0);
  });

  test("番組の情報で入れ、置いたまま指す。2 回目は飛ばす", async () => {
    const path = place(join(importDir, "sub", "a.m2ts"), tsBytes());
    const status = await runImport(true);
    expect(status.imported).toBe(1);
    const [row] = orm().select().from(recordings).all();
    expect(row!.name).toBe(target.name);
    expect(row!.description).toBe("あらすじ");
    expect(row!.start_at).toBe(target.startAt);
    expect(row!.end_at).toBe(target.startAt + target.duration);
    expect(row!.service_id).toBe(0);
    expect(row!.service_name).toBe("でんぱテレビ");
    expect(row!.ts_path).toBe(path);
    expect(row!.imported_ts).toBe(path);
    expect(row!.ts_head).toBe(T0);
    expect(row!.duration_ms).toBe(31.5 * 60_000);
    expect(row!.watched_at).not.toBeNull();
    expect(row!.state).toBe("recorded");
    // 映像があるので、エンコードの待ち行列に入る (既定はエンコードする)
    expect(
      orm()
        .select()
        .from(encodeJobs)
        .where(eq(encodeJobs.recording_id, row!.id))
        .all(),
    ).toHaveLength(1);

    const again = await runImport(true);
    expect(again.imported).toBe(0);
    expect(again.skipped).toBe(1);
  });

  test("denpa の局があればその局で入れ、番組表のマスと結ぶ", async () => {
    orm()
      .insert(services)
      .values({
        id: ONID * 100000 + SID,
        service_id: SID,
        network_id: ONID,
        name: "でんぱ 1",
        type: "GR",
        updated_at: Date.now(),
      })
      .run();
    place(join(importDir, "a.m2ts"), tsBytes());
    await runImport(true);
    const [row] = orm().select().from(recordings).all();
    expect(row!.service_id).toBe(ONID * 100000 + SID);
    expect(row!.service_name).toBe("でんぱ 1");
    expect(row!.program_id).toBe((ONID * 100000 + SID) * 100000 + 11);
  });

  test("同じ番組の録画があれば飛ばす (同じ実行の 2 本目も)", async () => {
    place(join(importDir, "a.m2ts"), tsBytes());
    place(join(importDir, "b.ts"), tsBytes());
    const status = await runImport(true);
    expect(status.imported).toBe(1);
    expect(status.overlap).toBe(1);
  });

  test("番組を読めなければファイルの名前と時刻で入れる", async () => {
    place(join(importDir, "2026-10-19 録画.m2ts"), tsBytes({ eit: false }));
    await runImport(true);
    const [row] = orm().select().from(recordings).all();
    expect(row!.name).toBe("2026-10-19 録画");
    expect(row!.start_at).toBe(T0);
    expect(row!.end_at).toBe(T0 + 31.5 * 60_000);
  });

  test("TS でないもの・スクランブル・書き込み中は入れない", async () => {
    place(join(importDir, "app.ts"), "export const a = 1;\n");
    place(join(importDir, "s.m2ts"), tsBytes({ scrambled: true }));
    writeFileSync(join(importDir, "new.m2ts"), tsBytes());
    const status = await runImport(true);
    expect(status.unreadable).toBe(3);
    expect(orm().select().from(recordings).all()).toHaveLength(0);
  });

  test("削除しても元の TS は消さない。消したあとは入れ直さない", async () => {
    const path = place(join(importDir, "a.m2ts"), tsBytes());
    await runImport(true);
    const [row] = orm().select().from(recordings).all();
    deleteRecordingFiles(row!, "削除");
    expect(existsSync(path)).toBe(true);
    const [after] = orm().select().from(recordings).all();
    expect(after!.ts_path).toBeNull();
    expect(after!.deleted_at).not.toBeNull();
    const again = await runImport(true);
    expect(again.skipped).toBe(1);
  });
});

describe("エンコード", () => {
  test("取り込んだ録画の最初のジョブは、denpa が録ったものより後ろ", () => {
    const at = Date.now();
    const base = {
      service_id: 0,
      name: "x",
      start_at: at,
      end_at: at,
      finished_at: at,
      created_at: at,
      updated_at: at,
    };
    const imported = orm()
      .insert(recordings)
      .values({ ...base, imported_ts: "/x/a.m2ts", ts_path: "/x/a.m2ts" })
      .returning()
      .get();
    const own = orm().insert(recordings).values(base).returning().get();
    const first = orm()
      .insert(encodeJobs)
      .values({ recording_id: imported.id, created_at: at })
      .returning()
      .get();
    const mine = orm()
      .insert(encodeJobs)
      .values({ recording_id: own.id, created_at: at })
      .returning()
      .get();
    expect(nextQueuedJob()?.id).toBe(mine.id);
    // 取り込んだ録画でも、前のジョブがある (人が押した再エンコード) なら id 順
    orm()
      .update(encodeJobs)
      .set({ state: "done" })
      .where(eq(encodeJobs.id, first.id))
      .run();
    orm()
      .update(encodeJobs)
      .set({ state: "done" })
      .where(eq(encodeJobs.id, mine.id))
      .run();
    const again = orm()
      .insert(encodeJobs)
      .values({ recording_id: imported.id, created_at: at })
      .returning()
      .get();
    const later = orm()
      .insert(encodeJobs)
      .values({ recording_id: own.id, created_at: at })
      .returning()
      .get();
    expect(nextQueuedJob()?.id).toBe(again.id);
    expect(later.id).toBeGreaterThan(again.id);
  });

  test("`..` で始まる名前のフォルダは中", async () => {
    const { within } = await import("./fsx");
    expect(within(importDir, join(importDir, "..foo", "a.m2ts"))).toBe(true);
    expect(within(importDir, join(importDir, "..", "a.m2ts"))).toBe(false);
    expect(within(importDir, `${importDir}2`)).toBe(false);
  });

  test("置き場の外の TS の作業ファイルは RAW_DIR の下に作る", () => {
    const outside = join(importDir, "a.m2ts");
    const base = scratchBase(outside);
    expect(base.startsWith(join(config.rawDir, ".import"))).toBe(true);
    const inside = join(config.rawDir, "a.m2ts");
    expect(scratchBase(inside)).toBe(inside);
  });

  test("落ちたジョブの作業ファイルは置き場の片付けが消す。元の TS には触らない", async () => {
    const source = place(join(importDir, "a.m2ts"), tsBytes());
    const chapters = `${scratchBase(source)}.99.chapters.txt`;
    place(chapters, "");
    await reconcile();
    expect(existsSync(chapters)).toBe(false);
    expect(existsSync(source)).toBe(true);
  });
});

describe("取り込んだあとに読む", () => {
  /** 取り込んだ TS を配る。`range` を付ければ Range で */
  async function fetchTs(
    path: string,
    range?: string,
  ): Promise<{ status: number; bytes: Uint8Array }> {
    const response = serveFile(
      path,
      "video/mp2t",
      new Request("http://denpa/file", {
        headers: range === undefined ? {} : { range },
      }),
    );
    return {
      status: response.status,
      bytes: new Uint8Array(await response.arrayBuffer()),
    };
  }

  /** 取り込みの外に置いた、読まれてはいけないファイル */
  function canary(name: string): { dir: string; path: string } {
    const dir = join(root, `outside-${name}`);
    rmSync(dir, { recursive: true, force: true });
    const path = place(join(dir, "a.m2ts"), "outside canary\n");
    return { dir, path };
  }

  async function importOne(path: string): Promise<string> {
    const bytes = tsBytes();
    place(path, bytes);
    expect((await runImport(true)).imported).toBe(1);
    const [row] = orm().select().from(recordings).all();
    expect(row!.ts_path).toBe(path);
    return row!.ts_path!;
  }

  test("取り込んだときのファイルなら、全体も Range も配る", async () => {
    const path = await importOne(join(importDir, "keep", "a.m2ts"));
    const bytes = tsBytes();
    const whole = await fetchTs(path);
    expect(whole.status).toBe(200);
    expect(whole.bytes).toEqual(bytes);
    const part = await fetchTs(path, "bytes=188-375");
    expect(part.status).toBe(206);
    expect(part.bytes).toEqual(bytes.subarray(188, 376));
    expect(io.recordingSize(path)).toBe(bytes.length);
    expect(io.recordingInput(path)).toEqual(["-i", path]);
  });

  test("ファイルをリンクに替えたら、全体も Range も配らない", async () => {
    const path = await importOne(join(importDir, "swap", "a.m2ts"));
    const outside = canary("file");
    renameSync(path, `${path}.original`);
    symlinkSync(outside.path, path);

    for (const range of [undefined, "bytes=0-3", "bytes=-4"]) {
      const result = await fetchTs(path, range);
      expect(result.status).toBe(404);
      expect(new TextDecoder().decode(result.bytes)).not.toContain("canary");
    }
    expect(io.recordingSize(path)).toBeNull();
    expect(() => io.recordingInput(path)).toThrow(io.ReplacedFileError);
    expect(() => io.recordingProbeInput(path)).toThrow(io.ReplacedFileError);
    expect(() => io.openRecordingSync(path)).toThrow(io.ReplacedFileError);
    await expect(io.openRecording(path)).rejects.toThrow(io.ReplacedFileError);
    await expect(io.readRecording(path, 0, 4)).rejects.toThrow(
      io.ReplacedFileError,
    );
    await expect(
      new Response(io.recordingStream(path)).arrayBuffer(),
    ).rejects.toThrow(io.ReplacedFileError);
  });

  test("途中のフォルダをリンクに替えても配らない", async () => {
    const path = await importOne(join(importDir, "dir", "a.m2ts"));
    const outside = canary("dir");
    renameSync(join(importDir, "dir"), join(importDir, "dir.original"));
    symlinkSync(outside.dir, join(importDir, "dir"));

    expect((await fetchTs(path)).status).toBe(404);
    expect((await fetchTs(path, "bytes=0-3")).status).toBe(404);
    expect(io.recordingSize(path)).toBeNull();
  });

  test("起動したときに DB の取り込んだ TS を確かめる対象に足す", async () => {
    const path = place(join(importDir, "boot", "a.m2ts"), tsBytes());
    const at = Date.now();
    orm()
      .insert(recordings)
      .values({
        service_id: 0,
        name: "前に取り込んだ録画",
        start_at: at,
        end_at: at,
        ts_path: path,
        imported_ts: path,
        created_at: at,
        updated_at: at,
      })
      .run();
    tsImport.guardImportedOnBoot();
    const outside = canary("boot");
    renameSync(path, `${path}.original`);
    symlinkSync(outside.path, path);
    expect((await fetchTs(path)).status).toBe(404);
  });
});

test("取り込みの間は、別の機械へ移す書き出しと取り込みを断る", async () => {
  const { migrating } =
    await import("../../routes/settings/integrations/transfer/guard.server");
  expect(migrating()).toBeNull();
  place(join(importDir, "a.m2ts"), tsBytes());
  expect((await tsImport.start(importDir, { apply: true })).started).toBe(true);
  expect(migrating()?.status).toBe(409);
  while (tsImport.running()) await Bun.sleep(5);
  expect(migrating()).toBeNull();
});

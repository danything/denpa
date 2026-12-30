import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { eq } from "drizzle-orm";

/**
 * 保存先を移す処理 (`storage-move.ts`)。DB・今の保存先・新しい保存先を一時フォルダへ向け、`library.json` を書いて
 * Windows として読ませる。再起動は置き換えて数えるだけにする
 */
const { config } = await import("./config");
const root = mkdtempSync(join(tmpdir(), "denpa-move-"));
config.dbPath = join(root, "data", "denpa.db");
config.dataDir = dirname(config.dbPath);
mkdirSync(join(root, "data"));
config.rawDir = join(root, "raw");
mkdirSync(config.rawDir);
config.diskLowThreshold = 0;

const { orm } = await import("./db");
const { captionIndex, encodeJobs, recordings, reservations } =
  await import("./schema");
const storage = await import("./storage");
const { libraryFile, load, markerName, saveFile, currentFile, reachable } =
  storage;
const move = await import("./storage-move");
const watch = await import("./storage-watch");
const { copyFile, ensureRoom, placeFile, PARTIAL, stalled, Stopped } =
  await import("./storage-copy");

const ID = "0123456789abcdef0123456789abcdef";
const OLD = "ffffffffffffffffffffffffffffffff";

let restarts = 0;
move.useRestart(() => {
  restarts++;
});

let n = 0;
let current: string;
let next: string;
beforeEach(() => {
  n++;
  current = join(root, `current${n}`);
  next = join(root, `next${n}`);
  config.encodedDir = current;
  config.defaultEncodedDir = join(root, `first${n}`);
  mkdirSync(current);
  orm().delete(recordings).run();
  orm().delete(reservations).run();
  orm().delete(captionIndex).run();
  restarts = 0;
  block();
});

/** 10 分以内に始まる録画を置いて、切り替えを待たせる */
function block(): void {
  orm()
    .insert(reservations)
    .values({
      program_id: n,
      service_id: 1,
      name: "x",
      start_at: Date.now() + 60_000,
      end_at: Date.now() + 120_000,
      created_at: 0,
      updated_at: 0,
    })
    .run();
}

/** 待たせている録画を消す */
function unblock(): void {
  orm().delete(reservations).run();
}
afterEach(async () => {
  await move.settled();
  move.resetForTest();
  storage.setSwitching(false);
  storage.rememberProbe(null);
  rmSync(libraryFile(), { force: true });
  rmSync(move.listFile(), { force: true });
  rmSync(move.switchFailedFile(), { force: true });
  load("win32");
});

/** 保存先を選んでいて、今の保存先に繋がっている */
function chosen(extra = {}): void {
  writeFileSync(join(current, markerName(OLD)), "");
  saveFile({ path: current, id: OLD, ...extra });
  load("win32");
}

function put(dir: string, rel: string, body = "x", mtime?: number): string {
  const path = join(dir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  if (mtime !== undefined) utimesSync(path, mtime / 1000, mtime / 1000);
  return path;
}

const okMove = (to: string) => ({
  ok: true,
  kind: "move" as const,
  to,
  bytes: 0,
  free: 0,
  message: "",
  needsConfirm: false,
  marker: null,
});

async function startAndSettle(to: string): Promise<void> {
  expect(move.startMove(okMove(to))).toBeNull();
  await move.settled();
}

describe("1 つコピーする", () => {
  test("書きかけに書いて大きさを確かめてから本当の名前にし、更新時刻を元に合わせる", async () => {
    const from = put(current, "a.mkv", "hello", 1_700_000_000_000);
    const to = join(next, "番組", "a.mkv");
    await copyFile(from, to);
    expect(readFileSync(to, "utf8")).toBe("hello");
    expect(statSync(to).mtimeMs).toBe(statSync(from).mtimeMs);
    expect(existsSync(`${to}${PARTIAL}`)).toBe(false);
  });

  test("更新時刻を合わせられなくても、コピーは済んだことにする", async () => {
    const from = put(current, "a.mkv", "hello");
    const to = join(next, "a.mkv");
    // 数でない時刻は書けない。時刻を指定した変更を断る NFS の代わり
    await copyFile(from, to, { mtimeMs: Number.NaN });
    expect(readFileSync(to, "utf8")).toBe("hello");
  });

  test("中断したら書きかけを残さない", async () => {
    const from = put(current, "a.mkv", "hello");
    const to = join(next, "a.mkv");
    await expect(
      copyFile(from, to, { abort: { stopped: true } }),
    ).rejects.toBeInstanceOf(Stopped);
    expect(existsSync(to)).toBe(false);
    expect(existsSync(`${to}${PARTIAL}`)).toBe(false);
  });
});

describe("終わらない読み書きを打ち切る", () => {
  test("上限のうちに終わらなければ止める", async () => {
    const never = new Promise<void>(() => {});
    await expect(stalled(never, "a.mkv", "読み書き", 20)).rejects.toThrow(
      "終わらないため、止めました",
    );
  });

  test("待っている間に PC がスリープしていたら、復帰してから待ち直す", async () => {
    const slow = Bun.sleep(300).then(() => "終わった");
    const waiting = stalled(slow, "a.mkv", "読み書き", 200);
    setSystemTime(new Date(Date.now() + 3_600_000));
    try {
      expect(await waiting).toBe("終わった");
    } finally {
      setSystemTime();
    }
  });
});

describe("保存先に置く (ensureDir を通す)", () => {
  test("繋がらなければフォルダを作らずに StorageUnreachable", async () => {
    saveFile({ path: current, id: OLD });
    load("win32");
    const from = put(config.rawDir, `t${n}.m2ts`);
    await expect(
      placeFile(from, join(current, "番組", "t.m2ts")),
    ).rejects.toBeInstanceOf(storage.StorageUnreachable);
    expect(existsSync(join(current, "番組"))).toBe(false);
    expect(existsSync(from)).toBe(true);
  });

  test("繋がっていれば置く", async () => {
    chosen();
    const from = put(config.rawDir, `t${n}.m2ts`);
    await placeFile(from, join(current, "番組", "t.m2ts"));
    expect(existsSync(join(current, "番組", "t.m2ts"))).toBe(true);
    expect(existsSync(from)).toBe(false);
  });

  test("空きが足りなければコピーを始めない。前の書きかけは消してから数える", async () => {
    const from = put(config.rawDir, `t${n}.m2ts`, "hello");
    const to = join(current, "t.m2ts");
    put(current, `t.m2ts${PARTIAL}`, "he");
    const free = spyOn(await import("./disk"), "readFreeBytes");
    try {
      free.mockResolvedValue(4);
      await expect(ensureRoom(from, to)).rejects.toThrow("空きが足りません");
      expect(existsSync(`${to}${PARTIAL}`)).toBe(false);
      free.mockResolvedValue(5);
      await ensureRoom(from, to);
      free.mockResolvedValue(null);
      await ensureRoom(from, to);
    } finally {
      free.mockRestore();
    }
  });
});

describe("コピーと移動の一覧", () => {
  test("移している間と起動の最初の最後の 1 周の間は、コピーが動いていると答える (スリープさせない)", async () => {
    chosen();
    put(current, "a.mkv", "aaa");
    expect(move.copyingLibrary()).toBe(false);
    expect(move.startMove(okMove(next))).toBeNull();
    expect(move.copyingLibrary()).toBe(true);
    await move.settled();
    expect(move.copyingLibrary()).toBe(false);
    storage.setSwitching(true);
    expect(move.copyingLibrary()).toBe(true);
  });

  test("今の保存先のファイルを同じ相対パスへコピーし、一覧に足す。エンコード中の作業ファイル・切り抜きの作業フォルダ・Thumbs.db はコピーしない", async () => {
    chosen();
    put(current, "番組/1.mkv", "one");
    put(current, "番組/1.mkv.1.encoding", "work");
    put(current, "番組/1.mkv.1.encoding.audio-273-0.mka", "work");
    put(current, "clips/.work/x.avif", "work");
    put(current, "Thumbs.db", "junk");
    await startAndSettle(next);
    expect(readFileSync(join(next, "番組/1.mkv"), "utf8")).toBe("one");
    expect(existsSync(join(next, "番組/1.mkv.1.encoding"))).toBe(false);
    expect(
      existsSync(join(next, "番組/1.mkv.1.encoding.audio-273-0.mka")),
    ).toBe(false);
    expect(existsSync(join(next, "clips/.work/x.avif"))).toBe(false);
    expect(existsSync(join(next, "Thumbs.db"))).toBe(false);
    const file = currentFile();
    expect(file?.move?.state).toBe("copying");
    expect(existsSync(join(next, markerName(file!.move!.id)))).toBe(true);
    const list = move.readList();
    expect(list.firstDone).toBe(true);
    expect([...list.entries.keys()]).toEqual(["番組/1.mkv"]);
  });

  test("書きかけを残して落ちたあとは、書きかけを消し、一覧にあって大きさが合うものは飛ばして続きから進める", async () => {
    chosen();
    put(current, "a.mkv", "aaa");
    put(current, "b.mkv", "bbb");
    await startAndSettle(next);
    const file = currentFile()!;
    // b を写す前に落ちた跡
    rmSync(join(next, "b.mkv"));
    put(next, `b.mkv${PARTIAL}`, "b");
    const before = statSync(join(next, "a.mkv")).ino;
    saveFile({
      ...file,
      move: { ...file.move!, state: "stopped", reason: "x" },
    });
    expect(move.retryMove()).toBeNull();
    await move.settled();
    expect(existsSync(join(next, `b.mkv${PARTIAL}`))).toBe(false);
    expect(readFileSync(join(next, "b.mkv"), "utf8")).toBe("bbb");
    expect(statSync(join(next, "a.mkv")).ino).toBe(before);
  });

  test("追いつく周: 新しいもの・変わったものをコピーし、元から消えたものを新しい保存先と一覧から消す", async () => {
    chosen();
    put(current, "a.mkv", "aaa");
    put(current, "b.mkv", "bbb");
    await startAndSettle(next);
    put(current, "c.mkv", "ccc");
    put(current, "a.mkv", "aaaa");
    rmSync(join(current, "b.mkv"));
    // 待っているもの (10 分以内の録画。`block`) があれば切り替えない
    move.resetForTest();
    await move.moveTick();
    await move.settled();
    expect(readFileSync(join(next, "a.mkv"), "utf8")).toBe("aaaa");
    expect(readFileSync(join(next, "c.mkv"), "utf8")).toBe("ccc");
    expect(existsSync(join(next, "b.mkv"))).toBe(false);
    expect([...move.readList().entries.keys()].sort()).toEqual([
      "a.mkv",
      "c.mkv",
    ]);
    expect(restarts).toBe(0);
    expect(move.waitingFor()).toContain("録画");
  });

  test("今の保存先に繋がらなければ止めて理由を出す (元から消えたと読まない)", async () => {
    chosen();
    put(current, "a.mkv", "aaa");
    await startAndSettle(next);
    rmSync(join(current, markerName(OLD)));
    rmSync(join(current, "a.mkv"));
    move.resetForTest();
    await move.moveTick();
    await move.settled();
    expect(currentFile()?.move?.state).toBe("stopped");
    expect(currentFile()?.move?.reason).toBe(move.FROM_UNREACHABLE);
    expect(existsSync(join(next, "a.mkv"))).toBe(true);
  });

  test("読めないフォルダは空として扱わず、例外にする", () => {
    const file = put(current, "a.mkv");
    expect(() => move.collect(file)).toThrow();
  });

  test("待っているものが無ければ、library.json を新しい保存先にし、cleanup を足して再起動する", async () => {
    chosen();
    put(current, "a.mkv", "aaa");
    await startAndSettle(next);
    unblock();
    await move.moveTick();
    await move.settled();
    const file = currentFile()!;
    expect(file.path).toBe(next);
    expect(file.cleanup).toEqual({ from: current, fromId: OLD, stage: "sync" });
    expect(file.move).toBeDefined();
    expect(restarts).toBe(1);
  });
});

describe("中断", () => {
  test("一覧にあるものと目印ファイルだけを消し、前からあったものは残す", async () => {
    config.defaultEncodedDir = next;
    chosen();
    const at = 1_700_000_000_000;
    put(current, "a.mkv", "aaa", at);
    put(current, "b.mkv", "bbb", at);
    // 最初の場所に前からある同じファイル (更新時刻が 1 秒違うのは FAT の刻み)
    put(next, "b.mkv", "bbb", at + 1000);
    put(next, "keep.mkv", "keep");
    await startAndSettle(next);
    const id = currentFile()!.move!.id;
    expect(move.readList().entries.get("b.mkv")?.pre).toBe(true);
    expect(await move.cancelMove()).toBeNull();
    expect(existsSync(join(next, "a.mkv"))).toBe(false);
    expect(existsSync(join(next, "b.mkv"))).toBe(true);
    expect(existsSync(join(next, "keep.mkv"))).toBe(true);
    expect(existsSync(join(next, markerName(id)))).toBe(false);
    expect(existsSync(move.listFile())).toBe(false);
    expect(currentFile()?.move).toBeUndefined();
    expect(currentFile()?.path).toBe(current);
  });

  test("最初の場所に同じ名前の違うファイルがあれば止める", async () => {
    config.defaultEncodedDir = next;
    chosen();
    put(current, "a.mkv", "aaa");
    put(next, "a.mkv", "different");
    await startAndSettle(next);
    expect(currentFile()?.move?.state).toBe("stopped");
    expect(currentFile()?.move?.reason).toContain("同じ名前の別のファイル");
  });

  test("新しい保存先に目印ファイルが無ければ何も消さずに一覧だけを捨てる", async () => {
    chosen();
    put(current, "a.mkv", "aaa");
    await startAndSettle(next);
    rmSync(join(next, markerName(currentFile()!.move!.id)));
    expect(await move.cancelMove()).toBeNull();
    expect(existsSync(join(next, "a.mkv"))).toBe(true);
    expect(existsSync(move.listFile())).toBe(false);
  });

  test("移動も片付けも無ければ断る", async () => {
    chosen();
    expect(await move.cancelMove()).toBe(move.NO_MOVE);
    expect(move.retryMove()).toBe(move.NO_MOVE);
  });
});

/** 切り替えて再起動したあとの状態にする (新しい保存先を今の保存先として読み直す) */
async function switched(): Promise<void> {
  chosen();
  put(current, "番組/a.mkv", "aaa");
  await startAndSettle(next);
  unblock();
  await move.moveTick();
  await move.settled();
  config.encodedDir = next;
  load("win32");
}

describe("最後の 1 周", () => {
  test("前の保存先と合わせ直し、絶対パスの行を前の保存先からの相対パスに直し、stage を delete にして move を消す", async () => {
    await switched();
    put(current, "番組/b.mkv", "bbb");
    orm()
      .insert(recordings)
      .values({
        id: 1,
        service_id: 1,
        name: "a",
        start_at: 0,
        end_at: 0,
        finished_at: 0,
        library_path: join(current, "番組", "a.mkv"),
        created_at: 0,
        updated_at: 0,
      })
      .run();
    // 書き込みは今の保存先 (next) からの相対を作るので、前の保存先の絶対パスはそのまま入る
    const promise = move.finalPass();
    expect(reachable()).toBe(false);
    expect(storage.switchingResponse("/api/recordings")?.status).toBe(503);
    expect(storage.switchingResponse("/api/health")).toBeNull();
    expect(storage.switchingResponse("/_app/immutable/x.js")).toBeNull();
    expect(await promise).toBe(true);
    expect(storage.switchingResponse("/")).toBeNull();
    expect(readFileSync(join(next, "番組/b.mkv"), "utf8")).toBe("bbb");
    const file = currentFile()!;
    expect(file.move).toBeUndefined();
    expect(file.cleanup?.stage).toBe("delete");
    const row = orm().select().from(recordings).get();
    expect(row?.library_path).toBe(join(next, "番組", "a.mkv"));
  });

  test("前の保存先に繋がらなければ切り替えを確定せず、fromId で戻して move を止め、もう 1 度再起動する", async () => {
    await switched();
    rmSync(join(current, markerName(OLD)));
    restarts = 0;
    expect(await move.finalPass()).toBe(false);
    const file = currentFile()!;
    expect(file.path).toBe(current);
    expect(file.id).toBe(OLD);
    expect(file.cleanup).toBeUndefined();
    expect(file.move?.state).toBe("stopped");
    expect(file.move?.reason).toBe(move.PREVIOUS_UNREACHABLE);
    expect(restarts).toBe(1);
  });

  test("最後の 1 周の間は、選んでいない denpa でも照合が何もせず、保存先にフォルダを作らない", async () => {
    const { reconcile } = await import("./files");
    storage.setSwitching(true);
    expect((await reconcile()).skipped).toBe(true);
    expect(() => storage.ensureDir(join(current, "番組"))).toThrow(
      storage.StorageUnreachable,
    );
    storage.setSwitching(false);
    expect((await reconcile()).skipped).toBe(false);
  });

  test("cleanup がある間は再試行と中断を断る", async () => {
    await switched();
    expect(move.retryMove()).toContain("片付けが終わっていません");
    expect(await move.cancelMove()).toContain("片付けが終わっていません");
  });
});

describe("前のものを消す", () => {
  test("一覧にあり、大きさと更新時刻が同じで、新しい保存先にあるものだけを消す。一覧 → cleanup → 目印ファイルの順", async () => {
    await switched();
    await move.finalPass();
    put(current, "手で置いた.mkv", "mine");
    put(current, "番組/a.mkv.3.encoding", "work");
    expect(move.cleanupPass()).toBe(true);
    expect(existsSync(join(current, "番組"))).toBe(false);
    expect(existsSync(join(current, "手で置いた.mkv"))).toBe(true);
    expect(existsSync(join(current, markerName(OLD)))).toBe(false);
    expect(existsSync(move.listFile())).toBe(false);
    expect(currentFile()?.cleanup).toBeUndefined();
    expect(readFileSync(join(next, "番組/a.mkv"), "utf8")).toBe("aaa");
  });

  test("前の保存先の下にある RAW_DIR は、作業ファイルも空のフォルダも消さない", async () => {
    const raw = config.rawDir;
    try {
      config.rawDir = join(current, "raw");
      const work = put(config.rawDir, "1.m2ts.decoded.m2ts", "work");
      const empty = join(config.rawDir, ".import");
      mkdirSync(empty);
      await switched();
      await move.finalPass();
      expect(move.cleanupPass()).toBe(true);
      expect(existsSync(work)).toBe(true);
      expect(existsSync(empty)).toBe(true);
      expect(existsSync(join(current, "番組"))).toBe(false);
    } finally {
      config.rawDir = raw;
    }
  });

  test("前の保存先の下にある空の RAW_DIR を消さない", async () => {
    const raw = config.rawDir;
    try {
      config.rawDir = join(current, "raw");
      mkdirSync(config.rawDir);
      await switched();
      await move.finalPass();
      expect(move.cleanupPass()).toBe(true);
      expect(existsSync(config.rawDir)).toBe(true);
    } finally {
      config.rawDir = raw;
    }
  });

  test("前の保存先で変わったものは消さない。どちらかに繋がらなければ何もしない", async () => {
    await switched();
    await move.finalPass();
    rmSync(join(current, markerName(OLD)));
    expect(move.cleanupPass()).toBe(false);
    expect(existsSync(join(current, "番組/a.mkv"))).toBe(true);
    writeFileSync(join(current, markerName(OLD)), "");
    put(current, "番組/a.mkv", "changed!");
    expect(move.cleanupPass()).toBe(true);
    expect(readFileSync(join(current, "番組/a.mkv"), "utf8")).toBe("changed!");
  });

  test("片付けを中断: 両方に繋がっていれば断り、外れていれば cleanup と一覧を捨ててファイルを残す", async () => {
    await switched();
    await move.finalPass();
    expect(await move.cancelCleanup()).not.toBeNull();
    rmSync(join(current, markerName(OLD)));
    expect(await move.cancelCleanup()).toBeNull();
    expect(currentFile()?.cleanup).toBeUndefined();
    expect(existsSync(move.listFile())).toBe(false);
    expect(existsSync(join(current, "番組/a.mkv"))).toBe(true);
  });

  test("最初の場所に戻したら、片付けのあとで library.json を消し、そのあとで最初の場所の目印ファイルを消す", async () => {
    config.defaultEncodedDir = next;
    await switched();
    await move.finalPass();
    const id = currentFile()!.id!;
    expect(move.cleanupPass()).toBe(true);
    expect(existsSync(libraryFile())).toBe(false);
    expect(existsSync(join(next, markerName(id)))).toBe(false);
    expect(reachable()).toBe(true);
  });
});

/** 録画の行を足す。パスは素の値で書く */
function row(
  id: number,
  values: Partial<typeof recordings.$inferInsert>,
): void {
  orm()
    .insert(recordings)
    .values({
      id,
      service_id: 1,
      name: `録画${id}`,
      start_at: 0,
      end_at: 0,
      finished_at: 0,
      created_at: 0,
      updated_at: 0,
      ...values,
    })
    .run();
}

describe("移さずに切り替えたあとの行の書き換え", () => {
  test("新しい保存先に目印ファイルが無ければ見送る", () => {
    saveFile({ path: current, id: ID, detach: join(root, "gone") });
    load("win32");
    row(1, { library_path: join(current, "a.mkv") });
    expect(move.rewriteDetached()).toBe(false);
    expect(currentFile()?.detach).toBeDefined();
  });

  test("ファイルの無い行だけを直し、ファイルは消さない。元の TS を残した録画は列を空にし、控えがあれば繰り上げる", () => {
    const gone = join(root, `gone${n}`);
    writeFileSync(join(current, markerName(ID)), "");
    saveFile({ path: current, id: ID, detach: gone });
    load("win32");
    put(current, "found.mkv");
    put(current, "b.hevc.mkv");
    const ts = put(config.rawDir, `kept${n}.m2ts`);
    // detach の下を指す絶対パスの行は、相対パスに直してから見る
    row(1, { library_path: join(gone, "found.mkv") });
    row(2, { library_path: join(current, "lost.mkv") });
    row(3, { library_path: join(current, "lost3.mkv"), ts_path: ts });
    row(4, {
      library_path: join(current, "b.mkv"),
      hevc_path: join(current, "b.hevc.mkv"),
    });
    expect(move.rewriteDetached()).toBe(true);
    const rows = new Map(
      orm()
        .select()
        .from(recordings)
        .all()
        .map((r) => [r.id, r]),
    );
    expect(rows.get(1)?.library_path).toBe(join(current, "found.mkv"));
    expect(rows.get(1)?.deleted_at).toBeNull();
    expect(rows.get(2)?.deleted_at).not.toBeNull();
    expect(rows.get(3)?.deleted_at).toBeNull();
    expect(rows.get(3)?.library_path).toBeNull();
    expect(existsSync(ts)).toBe(true);
    expect(rows.get(4)?.library_path).toBe(join(current, "b.hevc.mkv"));
    expect(rows.get(4)?.hevc_path).toBeNull();
    expect(currentFile()?.detach).toBeUndefined();
    expect(reachable()).toBe(true);
  });
});

describe("相対パスに直す", () => {
  test("Windows の書き方は大文字と小文字と区切りの違いを無視する", () => {
    expect(move.relativeTo("E:\\denpa", "e:/DENPA/番組\\a.mkv")).toBe(
      "番組/a.mkv",
    );
    expect(move.relativeTo("E:\\denpa", "E:\\denpa2\\a.mkv")).toBeNull();
    expect(move.relativeTo("/media/a", "/media/a/x/y.mkv")).toBe("x/y.mkv");
    expect(move.relativeTo("/media/a", "/media/ab/y.mkv")).toBeNull();
    expect(move.relativeTo("/media/a", "x/y.mkv")).toBeNull();
  });
});

describe("切り替えを待つ (pending)", () => {
  const detachCheck = (to: string) => ({
    ...okMove(to),
    kind: "detach" as const,
    needsConfirm: true,
  });

  test("待っているものがある間は切り替えず、取消で捨てる。再試行と中断は pending の文言で断る", async () => {
    saveFile({ path: current, id: OLD });
    load("win32");
    await move.confirmPending(detachCheck(next), {
      kind: "unc",
      text: next,
    });
    expect(move.storageView(true).pending?.to).toBe(next);
    expect(move.pendingRefusal()).toContain("への切り替えを待っています");
    expect(move.retryMove()).toContain("「取消」を押してください");
    expect(restarts).toBe(0);
    expect(move.cancelPending()).toBeNull();
    expect(move.storageView(true).pending).toBeNull();
  });

  test("待っているものが無ければ、新しい id の目印ファイルと detach を書いて再起動する。書き始めたら取り消せない", async () => {
    saveFile({ path: current, id: OLD });
    load("win32");
    unblock();
    config.defaultEncodedDir = next;
    await move.confirmPending(detachCheck(next), { kind: "default" });
    const file = currentFile()!;
    expect(file.path).toBe(next);
    expect(file.id).not.toBe(OLD);
    expect(file.detach).toBe(current);
    expect(existsSync(join(next, markerName(file.id!)))).toBe(true);
    expect(restarts).toBe(1);
    expect(move.cancelPending()).toContain("取り消せません");
  });

  test("確かめ直している間に定期の確認が重なっても、切り替えるのは 1 回だけ", async () => {
    saveFile({ path: current, id: OLD });
    load("win32");
    unblock();
    config.defaultEncodedDir = next;
    await Promise.all([
      move.confirmPending(detachCheck(next), { kind: "default" }),
      move.moveTick(),
    ]);
    expect(restarts).toBe(1);
    expect(storage.markerIds(next)).toEqual([currentFile()!.id!]);
  });

  test("確かめ直している間に待つものが増えたら、無くなるまで切り替えない", async () => {
    saveFile({ path: current, id: OLD });
    load("win32");
    unblock();
    config.defaultEncodedDir = next;
    const confirming = move.confirmPending(detachCheck(next), {
      kind: "default",
    });
    block();
    await confirming;
    expect(restarts).toBe(0);
    expect(move.storageView(true).pending?.to).toBe(next);
    unblock();
    await move.moveTick();
    expect(restarts).toBe(1);
  });

  test("確かめ直して通らなければ pending を捨てて notice に理由を出す", async () => {
    saveFile({ path: current, id: OLD });
    load("win32");
    unblock();
    // UNC の形式で断られる場所を渡す (確かめ直しで通らない)
    await move.confirmPending(detachCheck(next), {
      kind: "unc",
      text: "not-a-unc",
    });
    const view = move.storageView(true);
    expect(view.pending).toBeNull();
    expect(view.notice).not.toBeNull();
    expect(restarts).toBe(0);
    move.clearNotice();
    expect(move.storageView(true).notice).toBeNull();
  });
});

describe("権限", () => {
  test("アクセストークンでは保存先の action をどれも 403 で断る", async () => {
    const { actions } =
      await import("../../routes/settings/recording/+page.server");
    const locals = { token: 1 } as App.Locals;
    const request = new Request("http://localhost/settings/recording", {
      method: "POST",
      body: new FormData(),
    });
    for (const name of [
      "storageCheck",
      "storageMove",
      "storageRetry",
      "storageCancel",
      "storageCleanupCancel",
      "storagePendingCancel",
    ] as const) {
      const result = (await actions[name]({
        request: request.clone(),
        locals,
      } as never)) as { status: number };
      expect(result.status).toBe(403);
    }
  });
});

describe("周を止める", () => {
  test("無いほかの理由で読めなければ (ENOTDIR など)、元から消えたと読まずに止める", async () => {
    chosen();
    put(current, "sub/a.mkv", "aaa");
    // 新しい保存先の sub がファイルなので、sub/a.mkv を読むと ENOTDIR
    mkdirSync(next);
    put(next, "sub", "file");
    await startAndSettle(next);
    expect(currentFile()?.move?.state).toBe("stopped");
    expect(currentFile()?.move?.reason).toContain("を読めません");
  });

  test("空きが「ディスク残量わずか」のしきい値を下回るなら止める", async () => {
    chosen();
    put(current, "a.mkv", "aaa");
    const threshold = config.diskLowThreshold;
    config.diskLowThreshold = Number.MAX_SAFE_INTEGER;
    try {
      await startAndSettle(next);
    } finally {
      config.diskLowThreshold = threshold;
    }
    expect(currentFile()?.move?.reason).toContain("空きが足りません");
    expect(existsSync(join(next, "a.mkv"))).toBe(false);
  });

  test("周の途中で新しい保存先が外れたら、空きの不足ではなく、繋がらないことを理由に出す", async () => {
    chosen();
    put(current, "a.mkv", "aaa");
    // 外れた保存先の空きは 0 と読める (`freeAndTotal`)
    const free = spyOn(
      await import("./storage-volumes"),
      "freeAndTotal",
    ).mockImplementationOnce((dir) => {
      rmSync(dir, { recursive: true });
      return { free: 0, total: 0 };
    });
    try {
      await startAndSettle(next);
      expect(currentFile()?.move?.reason).toBe("新しい保存先に繋がりません");
    } finally {
      free.mockRestore();
    }
  });

  test("追いつく周の途中で中断したら、切り替えずに選ぶ前へ戻す", async () => {
    chosen();
    for (let i = 0; i < 20; i++) put(current, `${i}.mkv`, "x".repeat(4096));
    await startAndSettle(next);
    for (let i = 0; i < 20; i++) put(current, `${i}.mkv`, "y".repeat(8192));
    unblock();
    move.resetForTest();
    const tick = move.moveTick();
    const cancel = move.cancelMove();
    await tick;
    expect(await cancel).toBeNull();
    await move.settled();
    expect(restarts).toBe(0);
    expect(currentFile()?.move).toBeUndefined();
    expect(currentFile()?.path).toBe(current);
    expect(currentFile()?.cleanup).toBeUndefined();
  });

  test("2 回続けて送られても、動いている移動を上書きしない", async () => {
    chosen();
    put(current, "a.mkv", "aaa");
    await startAndSettle(next);
    expect(move.startMove(okMove(join(root, `other${n}`)))).not.toBeNull();
    expect(currentFile()?.move?.to).toBe(next);
  });
});

describe("前のものを消す (重なり)", () => {
  test("前の保存先が今の保存先と重なれば、何も消さずに cleanup と一覧を捨てる", () => {
    writeFileSync(join(current, markerName(OLD)), "");
    put(current, "a.mkv", "aaa");
    saveFile({
      path: current,
      id: OLD,
      cleanup: { from: current, fromId: null, stage: "delete" },
    });
    load("win32");
    const at = statSync(join(current, "a.mkv"));
    writeFileSync(
      move.listFile(),
      `${JSON.stringify({ rel: "a.mkv", size: at.size, mtime: at.mtimeMs })}\n`,
    );
    expect(move.cleanupPass()).toBe(true);
    expect(existsSync(join(current, "a.mkv"))).toBe(true);
    expect(currentFile()?.cleanup).toBeUndefined();
    expect(existsSync(move.listFile())).toBe(false);
  });
});

describe("起動の最初", () => {
  test("move も cleanup も無いのに一覧が残っていれば、目印ファイルを確かめてから書きかけを消し、一覧を消す", async () => {
    chosen();
    put(current, `a.mkv${PARTIAL}`, "a");
    writeFileSync(move.listFile(), `${JSON.stringify({ rel: "a.mkv" })}\n`);
    expect(await move.bootStorage()).toBe(true);
    expect(existsSync(join(current, `a.mkv${PARTIAL}`))).toBe(false);
    expect(existsSync(move.listFile())).toBe(false);
  });

  test("目印ファイルが無ければ何も消さずに一覧だけを捨てる", async () => {
    saveFile({ path: current, id: OLD });
    load("win32");
    put(current, `a.mkv${PARTIAL}`, "a");
    writeFileSync(move.listFile(), `${JSON.stringify({ rel: "a.mkv" })}\n`);
    expect(await move.bootStorage()).toBe(true);
    expect(existsSync(join(current, `a.mkv${PARTIAL}`))).toBe(true);
    expect(existsSync(move.listFile())).toBe(false);
  });
});

describe("移さずに切り替える (止まった移動の先を選ぶ)", () => {
  test("library.json を書いたあと、一覧の書きかけと move.id の目印ファイルを消し、一覧を消す。コピーしたファイルは残る", async () => {
    const MOVING = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    unblock();
    mkdirSync(next);
    writeFileSync(join(next, markerName(MOVING)), "");
    put(next, "a.mkv", "aaa");
    put(next, `b.mkv${PARTIAL}`, "b");
    saveFile({
      path: current,
      id: OLD,
      move: { to: next, id: MOVING, state: "stopped", reason: "x" },
    });
    load("win32");
    writeFileSync(
      move.listFile(),
      `${JSON.stringify({ rel: "a.mkv" })}\n${JSON.stringify({ rel: "b.mkv" })}\n`,
    );
    config.defaultEncodedDir = next;
    await move.confirmPending(
      {
        ...okMove(next),
        kind: "detach",
        needsConfirm: true,
      },
      { kind: "default" },
    );
    expect(restarts).toBe(1);
    const file = currentFile()!;
    expect(file.path).toBe(next);
    expect(file.move).toBeUndefined();
    expect(existsSync(join(next, markerName(MOVING)))).toBe(false);
    expect(existsSync(join(next, `b.mkv${PARTIAL}`))).toBe(false);
    expect(existsSync(join(next, "a.mkv"))).toBe(true);
    expect(existsSync(move.listFile())).toBe(false);
  });
});

describe("保存先に置くのを待つ (エンコードしない録画)", () => {
  test("繋がらなければ元の TS を RAW_DIR に残して待ち、繋がったら placePending が置く", async () => {
    const { placePending, placeRecorded } = await import("./recorder");
    saveFile({ path: current, id: OLD });
    load("win32");
    // 4K の局の録画 (`.mmts`) にして、中身を読まずに映像ありとみなし、サムネイルも作らせない
    const ts = put(config.rawDir, `place${n}.mmts`, "tlv");
    row(50 + n, { ts_path: ts, place_pending: true, series: "番組" });
    expect(await placeRecorded(50 + n)).toBe(false);
    let got = orm().select().from(recordings).get()!;
    expect(got.place_pending).toBe(true);
    expect(got.library_path).toBeNull();
    expect(existsSync(ts)).toBe(true);
    writeFileSync(join(current, markerName(OLD)), "");
    expect(await placePending()).toBe(1);
    got = orm().select().from(recordings).get()!;
    expect(got.place_pending).toBe(false);
    expect(got.ts_path).toBeNull();
    expect(got.library_path?.startsWith(current)).toBe(true);
    expect(existsSync(got.library_path!)).toBe(true);
    expect(existsSync(ts)).toBe(false);
  });
});

describe("切り抜き", () => {
  test("保存先に繋がらない間は、撮るのも重ね直すのも 503 で断る", async () => {
    const { ClipError, saveClip, setClipLayers } = await import("./clips");
    saveFile({ path: current, id: OLD });
    load("win32");
    const take = saveClip({} as never, {} as never, "");
    await expect(take).rejects.toBeInstanceOf(ClipError);
    await take.catch((thrown: { status: number; message: string }) => {
      expect(thrown.status).toBe(503);
      expect(thrown.message).toContain("切り抜きを撮れません");
    });
    const relayer = setClipLayers(1, {});
    await relayer.catch((thrown: { status: number; message: string }) => {
      expect(thrown.status).toBe(503);
      expect(thrown.message).toContain("切り抜きを重ね直せません");
    });
  });
});

describe("保存先に置く (同じ名前・消された録画・落ちたあと)", () => {
  /** 同じ番組名と開始時刻の、置くのを待っている録画 */
  function waiting(id: number, body: string): string {
    const ts = put(config.rawDir, `same${n}-${id}.m2ts`, body);
    row(id, {
      ts_path: ts,
      place_pending: true,
      series: "同じ名前",
      start_at: 1_700_000_000_000,
    });
    return ts;
  }

  test("同じ名前の 2 本を同時に置いても、1 本ずつ置いて別の名前にする", async () => {
    chosen();
    const { placeRecorded } = await import("./recorder");
    // 大きさも同じにして、落ちたあとの置き直し (`placedBefore`) が相手のファイルを使わないことも確かめる
    waiting(1, "aaa");
    waiting(2, "bbb");
    const [a, b] = await Promise.all([placeRecorded(1), placeRecorded(2)]);
    expect([a, b]).toEqual([true, true]);
    const rows = orm().select().from(recordings).all();
    const paths = rows.map((r) => r.library_path!);
    expect(new Set(paths).size).toBe(2);
    expect(
      rows.map((r) => readFileSync(r.library_path!, "utf8")).sort(),
    ).toEqual(["aaa", "bbb"]);
  });

  test("待っている間に再エンコードを押された録画は、そのジョブが終わるまで置かない", async () => {
    chosen();
    const { placeRecorded } = await import("./recorder");
    const ts = waiting(1, "aaa");
    orm()
      .insert(encodeJobs)
      .values({ recording_id: 1, state: "queued", created_at: 0 })
      .run();
    try {
      expect(await placeRecorded(1)).toBe(false);
      expect(existsSync(ts)).toBe(true);
      expect(orm().select().from(recordings).get()!.place_pending).toBe(true);
      orm().update(encodeJobs).set({ state: "failed" }).run();
      expect(await placeRecorded(1)).toBe(true);
      expect(existsSync(ts)).toBe(false);
    } finally {
      orm().delete(encodeJobs).run();
    }
  });

  test("置いている間に録画が消されたら、行に書かずに置いたファイルを消す", async () => {
    chosen();
    const copy = await import("./storage-copy");
    const { placeRecorded } = await import("./recorder");
    const real = copy.placeFile;
    const spy = spyOn(copy, "placeFile").mockImplementationOnce(
      async (from, to) => {
        orm()
          .update(recordings)
          .set({ deleted_at: 1 })
          .where(eq(recordings.id, 1))
          .run();
        await real(from, to);
      },
    );
    waiting(1, "aaa");
    try {
      expect(await placeRecorded(1)).toBe(false);
    } finally {
      spy.mockRestore();
    }
    const got = orm().select().from(recordings).get()!;
    expect(got.library_path).toBeNull();
    expect(
      collectFiles(current).filter((rel) => rel.endsWith(".m2ts")),
    ).toEqual([]);
  });

  test("サムネイルは行に保存先を書く前に、元の TS から作る。置けなければ残さない (#3999)", async () => {
    const { placeRecorded } = await import("./recorder");
    const metadata = await import("./metadata");
    const broadcast = await import("./recorded-broadcast");
    const copy = await import("./storage-copy");
    const media = spyOn(broadcast, "recordedMedia").mockReturnValue({
      ...broadcast.recordedMedia("/none", 0),
      video: true,
    });
    const seen: { source?: string; path: string | null }[] = [];
    const thumbnail = spyOn(metadata, "writeThumbnail").mockImplementation(
      async (dest, _seconds, from) => {
        const row = orm().select().from(recordings).get()!;
        seen.push({ source: from!.source, path: row.library_path });
        writeFileSync(metadata.sidecarPaths(dest).thumbnail, "jpg");
      },
    );
    const failing = spyOn(copy, "placeFile").mockRejectedValueOnce(
      new Error("空きが足りません"),
    );
    const posters = () =>
      collectFiles(current).filter((rel) => rel.endsWith("-poster.jpg"));
    waiting(1, "aaa");
    const ts = orm().select().from(recordings).get()!.ts_path!;
    try {
      expect(await placeRecorded(1)).toBe(false);
      expect(posters()).toEqual([]);
      expect(await placeRecorded(1)).toBe(true);
      expect(posters()).toHaveLength(1);
    } finally {
      failing.mockRestore();
      thumbnail.mockRestore();
      media.mockRestore();
    }
    expect(seen).toEqual([
      { source: ts, path: null },
      { source: ts, path: null },
    ]);
  });

  test("落ちる前に置いてあった同じ大きさのものは、2 本目を作らずに使う", async () => {
    chosen();
    const { placeRecorded } = await import("./recorder");
    const { libraryCandidates } = await import("./library");
    const ts = waiting(1, "aaa");
    const recording = orm().select().from(recordings).get()!;
    const [bare] = libraryCandidates(recording, ".m2ts");
    put(dirname(bare!), basename(bare!), "aaa");
    expect(await placeRecorded(1)).toBe(true);
    expect(orm().select().from(recordings).get()!.library_path).toBe(bare!);
    expect(existsSync(ts)).toBe(false);
    expect(
      collectFiles(current).filter((rel) => rel.endsWith(".m2ts")),
    ).toHaveLength(1);
  });

  test("大きさが同じでも更新時刻が元の TS と違うものは使わず、別の名前で置く", async () => {
    chosen();
    const { placeRecorded } = await import("./recorder");
    const { libraryCandidates } = await import("./library");
    waiting(1, "aaa");
    const recording = orm().select().from(recordings).get()!;
    const [bare] = libraryCandidates(recording, ".m2ts");
    put(dirname(bare!), basename(bare!), "bbb");
    const old = new Date(Date.now() - 60_000);
    utimesSync(bare!, old, old);
    expect(await placeRecorded(1)).toBe(true);
    const placed = orm().select().from(recordings).get()!.library_path;
    expect(placed).not.toBe(bare!);
    expect(readFileSync(bare!, "utf8")).toBe("bbb");
    expect(readFileSync(placed!, "utf8")).toBe("aaa");
  });

  test("同じボリュームで rename したあと行を書く前に落ちた録画は、録ったときの大きさで見つけて使う", async () => {
    chosen();
    const { placeRecorded } = await import("./recorder");
    const { libraryCandidates } = await import("./library");
    const ts = waiting(1, "aaa");
    orm()
      .update(recordings)
      .set({ ts_size: 3 })
      .where(eq(recordings.id, 1))
      .run();
    const recording = orm().select().from(recordings).get()!;
    const [bare] = libraryCandidates(recording, ".m2ts");
    put(dirname(bare!), basename(bare!), "aaa");
    rmSync(ts);
    expect(await placeRecorded(1)).toBe(true);
    const got = orm().select().from(recordings).get()!;
    expect(got.library_path).toBe(bare!);
    expect(got.ts_path).toBeNull();
  });
});

/** 目印ファイルを除いた、置き場のファイル */
function collectFiles(dir: string): string[] {
  return move.collect(dir);
}

describe("移さずに切り替えたあとの行の書き換え (読めないとき)", () => {
  test("読めないパス (リンクの輪) があれば、行を変えずに detach を残す", () => {
    writeFileSync(join(current, markerName(ID)), "");
    saveFile({ path: current, id: ID, detach: join(root, `gone${n}`) });
    load("win32");
    // 自分を指すリンク。その下を stat すると ELOOP になる
    symlinkSync(join(current, "loop"), join(current, "loop"));
    row(1, { library_path: join(current, "loop", "a.mkv") });
    row(2, { library_path: join(current, "lost.mkv") });
    expect(move.rewriteDetached()).toBe(false);
    for (const got of orm().select().from(recordings).all())
      expect(got.deleted_at).toBeNull();
    expect(currentFile()?.detach).toBeDefined();
  });

  test("選び直す (relink) と確定したら、行を書き換えてから detach を消す", async () => {
    saveFile({ path: current, id: OLD });
    load("win32");
    unblock();
    mkdirSync(next);
    writeFileSync(join(next, markerName(OLD)), "");
    put(next, "a.mkv");
    row(1, { library_path: join(current, "a.mkv") });
    row(2, { library_path: join(current, "b.mkv") });
    config.defaultEncodedDir = next;
    await move.confirmPending(
      { ...okMove(next), kind: "relink", needsConfirm: true },
      { kind: "default" },
    );
    expect(restarts).toBe(1);
    expect(currentFile()).toMatchObject({
      path: next,
      id: OLD,
      detach: current,
    });
    config.encodedDir = next;
    load("win32");
    expect(move.rewriteDetached()).toBe(true);
    const rows = new Map(
      orm()
        .select()
        .from(recordings)
        .all()
        .map((r) => [r.id, r]),
    );
    expect(rows.get(1)?.library_path).toBe(join(next, "a.mkv"));
    expect(rows.get(2)?.deleted_at).not.toBeNull();
    expect(currentFile()?.detach).toBeUndefined();
  });
});

describe("最後の 1 周 (続き)", () => {
  test("前の保存先が最初の場所 (fromId が null) で繋がらなければ、library.json の path を消して最初の場所に戻す", async () => {
    mkdirSync(next);
    writeFileSync(join(next, markerName(ID)), "");
    saveFile({
      path: next,
      id: ID,
      move: { to: next, id: ID, state: "copying", reason: null },
      cleanup: {
        from: join(root, `first-gone${n}`),
        fromId: null,
        stage: "sync",
      },
    });
    config.encodedDir = next;
    load("win32");
    expect(await move.finalPass()).toBe(false);
    const file = currentFile()!;
    expect(file.path).toBeUndefined();
    expect(file.cleanup).toBeUndefined();
    expect(file.move?.state).toBe("stopped");
    expect(restarts).toBe(1);
  });

  test("元から消えたものを新しい保存先から消す", async () => {
    await switched();
    rmSync(join(current, "番組/a.mkv"));
    expect(await move.finalPass()).toBe(true);
    expect(existsSync(join(next, "番組/a.mkv"))).toBe(false);
  });
});

describe("移している途中に、別の場所へ移さずに切り替える", () => {
  test("library.json を書けたら、移す先の目印ファイルと一覧を消し、コピーしたものは残す", async () => {
    chosen();
    put(current, "a.mkv", "aaa");
    await startAndSettle(next);
    expect(existsSync(join(next, "a.mkv"))).toBe(true);
    const other = join(root, `other${n}`);
    // 移さずに切り替えられるのは、今の保存先に繋がらないときだけ
    rmSync(join(current, markerName(OLD)));
    unblock();
    config.defaultEncodedDir = other;
    await move.confirmPending(
      { ...okMove(other), kind: "detach", needsConfirm: true },
      { kind: "default" },
    );
    expect(restarts).toBe(1);
    expect(currentFile()?.path).toBe(other);
    expect(currentFile()?.move).toBeUndefined();
    // 壊れた前の保存先の、残っている唯一のコピーかもしれないので残す
    expect(readFileSync(join(next, "a.mkv"), "utf8")).toBe("aaa");
    expect(
      readdirSync(next).filter((name) => name.startsWith(".denpa-library-")),
    ).toEqual([]);
    expect(existsSync(move.listFile())).toBe(false);
    // 元の保存先のものは消さない
    expect(existsSync(join(current, "a.mkv"))).toBe(true);
  });
});

describe("移動の一覧の鍵", () => {
  test("Windows では大文字と小文字だけが違う名前を同じファイルとして引く", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      writeFileSync(
        move.listFile(),
        `${JSON.stringify({ rel: "番組/A.mkv", size: 1, mtime: 1 })}\n${JSON.stringify({ rel: "番組/a.mkv", gone: true })}\n`,
      );
      expect(move.readList().entries.size).toBe(0);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
    // ほかの OS では別のファイル
    expect(move.readList().entries.size).toBe(1);
  });
});

describe("最後の 1 周が思わぬ例外で失敗したとき", () => {
  test("1 度目は記録して再起動し、2 度目は 503 を外さずに前の保存先へ戻して記録を消す", async () => {
    await switched();
    restarts = 0;
    // 移す先の id で記録する
    const movingId = currentFile()!.id!;
    const real = storage.saveFile;
    // 確定の書き込み (stage を delete にする) だけを失敗させる
    const fail = () =>
      spyOn(storage, "saveFile").mockImplementationOnce(() => {
        throw new Error("書けません");
      });
    let spy = fail();
    try {
      expect(await move.finalPass()).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(restarts).toBe(1);
    expect(readFileSync(move.switchFailedFile(), "utf8")).toBe(movingId);
    expect(currentFile()?.cleanup?.stage).toBe("sync");
    expect(storage.isSwitching()).toBe(true);

    move.resetForTest();
    spy = fail();
    try {
      expect(await move.finalPass()).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(storage.saveFile).toBe(real);
    expect(restarts).toBe(2);
    const file = currentFile()!;
    expect(file.path).toBe(current);
    expect(file.id).toBe(OLD);
    expect(file.cleanup).toBeUndefined();
    expect(file.move?.state).toBe("stopped");
    expect(file.move?.reason).toContain("書けません");
    // 再起動を待つ間も、新しい保存先へ録画を置かない
    expect(storage.isSwitching()).toBe(true);
    expect(existsSync(move.switchFailedFile())).toBe(false);
  });
});

describe("最後の 1 周が思わぬ例外で失敗したとき (記録を消せない)", () => {
  test("2 度目に戻したあと記録を消せなくても、503 を外さない", async () => {
    await switched();
    restarts = 0;
    const fs = await import("node:fs");
    writeFileSync(move.switchFailedFile(), currentFile()!.id!);
    const save = spyOn(storage, "saveFile").mockImplementationOnce(() => {
      throw new Error("書けません");
    });
    const realRm = fs.rmSync;
    const rm = spyOn(fs, "rmSync").mockImplementation((path, options) => {
      if (path === move.switchFailedFile()) throw new Error("消せません");
      realRm(path, options);
    });
    try {
      expect(await move.finalPass()).toBe(false);
    } finally {
      save.mockRestore();
      rm.mockRestore();
    }
    expect(restarts).toBe(1);
    expect(currentFile()?.path).toBe(current);
    expect(storage.isSwitching()).toBe(true);
    // 消せなかった記録は残る (差し替えた rmSync を通った)
    expect(existsSync(move.switchFailedFile())).toBe(true);
  });
});

describe("元の TS も保存先のものも無い録画", () => {
  test("RAW_DIR に TS だけが無ければ、置くのを待つのをやめて削除済みにする (ファイルが戻れば照合が戻す)", async () => {
    chosen();
    const { placeRecorded } = await import("./recorder");
    row(1, {
      ts_path: join(config.rawDir, `missing${n}.m2ts`),
      place_pending: true,
      series: "無い",
    });
    expect(await placeRecorded(1)).toBe(false);
    const got = orm().select().from(recordings).get()!;
    expect(got.place_pending).toBe(false);
    expect(got.deleted_at).not.toBeNull();
    expect(got.ts_path).toBeNull();
  });

  test("RAW_DIR が見えなければ待つ", async () => {
    chosen();
    const { placeRecorded } = await import("./recorder");
    row(1, {
      ts_path: join(root, `gone-raw${n}`, "a.m2ts"),
      place_pending: true,
      series: "見えない",
    });
    expect(await placeRecorded(1)).toBe(false);
    const got = orm().select().from(recordings).get()!;
    expect(got.place_pending).toBe(true);
    expect(got.deleted_at).toBeNull();
  });
});

describe("UNC の今の保存先", () => {
  test("5 分ごとの確認で読めなかった間は、移すのを止めずにその周を見送る", async () => {
    // 無い NAS の名前。`reachable()` は確認の結果だけを返し、ここを読みに行かない
    const unc = "\\\\denpa-no-such-nas\\share\\denpa";
    config.encodedDir = unc;
    mkdirSync(next);
    writeFileSync(join(next, markerName(ID)), "");
    saveFile({
      path: unc,
      id: OLD,
      move: { to: next, id: ID, state: "copying", reason: null },
    });
    load("win32");
    storage.rememberProbe(false);
    await move.moveTick();
    await move.settled();
    expect(currentFile()?.move).toEqual({
      to: next,
      id: ID,
      state: "copying",
      reason: null,
    });
    expect(move.readList().firstDone).toBe(false);
  });
});

describe("進み具合", () => {
  test("直近の速さで残りを見込む。しばらくコピーしていなければ出さない", () => {
    move.progress.total = 10_000;
    const at = 1_000_000;
    move.noteCopied(1000, at);
    expect(move.etaMs(at)).toBeNull();
    move.noteCopied(1000, at + 2000);
    expect(move.progress.done).toBe(2000);
    // 2 秒で 1000 バイト。残り 8000 バイトは 16 秒
    expect(move.etaMs(at + 2000)).toBe(16_000);
    expect(move.etaMs(at + 2000 + 60_001)).toBeNull();
  });

  test("1 分より前のコピーは速さに数えない", () => {
    move.progress.total = 100_000;
    const at = 1_000_000;
    move.noteCopied(10_000, at);
    move.noteCopied(1000, at + 60_000);
    move.noteCopied(1000, at + 61_000);
    // 最初の 1 つは捨て、60 秒から 61 秒の 1000 バイトで見込む。残り 88000 バイトは 88 秒
    expect(move.etaMs(at + 61_000)).toBe(88_000);
  });
});

describe("保存先の表示", () => {
  test("今の保存先に繋がらない間は、空きを出さない (null)", () => {
    chosen();
    expect(move.storageView(true).free).toBeGreaterThan(0);
    rmSync(join(current, markerName(OLD)));
    expect(move.storageView(true).free).toBeNull();
  });
});

describe("UNC の保存先から移す", () => {
  test("確認で覚えた結果が読めたままでも、その場で目印ファイルを読めなければ、新しい保存先のファイルを消さず、一覧で消えたことにもしない", async () => {
    // Linux では `\\nas\denpa` は今のフォルダの中の 1 つの名前になる。一時フォルダの中に作る
    const cwd = process.cwd();
    process.chdir(root);
    try {
      current = `\\\\nas${n}\\denpa`;
      config.encodedDir = current;
      mkdirSync(current);
      chosen();
      storage.rememberProbe(true);
      put(current, "a.mkv", "aaa");
      await startAndSettle(next);
      expect(readFileSync(join(next, "a.mkv"), "utf8")).toBe("aaa");
      // NAS が落ちた。Windows は届かない UNC を ENOENT に読み替えるので、元のファイルが消えたように見える
      rmSync(join(current, "a.mkv"));
      watch.probeForTest({ look: async () => "missing", timeout: 1000 });
      move.resetForTest();
      await move.moveTick();
      await move.settled();
      expect(storage.reachable()).toBe(true);
      expect(readFileSync(join(next, "a.mkv"), "utf8")).toBe("aaa");
      expect([...move.readList().entries.keys()]).toEqual(["a.mkv"]);
      expect(currentFile()?.move?.state).toBe("copying");
      // その場で読めれば、消えたものとして消す
      watch.probeForTest({ look: async () => "ok", timeout: 1000 });
      move.resetForTest();
      await move.moveTick();
      await move.settled();
      expect(existsSync(join(next, "a.mkv"))).toBe(false);
      expect(move.readList().entries.size).toBe(0);
    } finally {
      watch.probeForTest(null);
      process.chdir(cwd);
    }
  });

  test("元のフォルダを読めなくなっても、その場で目印ファイルを読めなければ止めずに周を見送る", async () => {
    const cwd = process.cwd();
    process.chdir(root);
    try {
      current = `\\\\nas${n}\\denpa`;
      config.encodedDir = current;
      mkdirSync(current);
      chosen();
      storage.rememberProbe(true);
      put(current, "a.mkv", "aaa");
      await startAndSettle(next);
      // NAS が落ちた。一覧を読む readdir が失敗する (`collect` の `Unreadable`)
      renameSync(current, `${current}.down`);
      watch.probeForTest({ look: async () => "missing", timeout: 1000 });
      move.resetForTest();
      await move.moveTick();
      await move.settled();
      expect(currentFile()?.move?.state).toBe("copying");
      expect(readFileSync(join(next, "a.mkv"), "utf8")).toBe("aaa");
      // その場で読めるのに一覧を読めなければ、理由を出して止める
      watch.probeForTest({ look: async () => "ok", timeout: 1000 });
      move.resetForTest();
      await move.moveTick();
      await move.settled();
      expect(currentFile()?.move?.state).toBe("stopped");
      expect(existsSync(join(next, "a.mkv"))).toBe(true);
    } finally {
      watch.probeForTest(null);
      process.chdir(cwd);
    }
  });
});

describe("UNC の前の保存先", () => {
  /** 前の保存先を UNC にして切り替え、最後の 1 周を終えた状態にする。`fn` のあとで今のフォルダと確かめる関数を戻す */
  async function uncSwitched(fn: () => Promise<void>): Promise<void> {
    const cwd = process.cwd();
    process.chdir(root);
    try {
      current = `\\\\nas${n}\\denpa`;
      config.encodedDir = current;
      mkdirSync(current);
      storage.rememberProbe(true);
      watch.probeForTest({ look: async () => "ok", timeout: 1000 });
      await switched();
      expect(await move.finalPass()).toBe(true);
      expect(currentFile()?.cleanup?.stage).toBe("delete");
      await fn();
    } finally {
      watch.probeForTest(null);
      process.chdir(cwd);
    }
  }

  test("片付けは、その場で確かめた結果だけで動く・止まる", async () => {
    await uncSwitched(async () => {
      // ファイルは読めるが、確かめた結果が missing なら消さない
      watch.probeForTest({ look: async () => "missing", timeout: 1000 });
      await move.storageTick();
      expect(existsSync(join(current, "番組/a.mkv"))).toBe(true);
      expect(currentFile()?.cleanup).toBeDefined();
      expect(move.cleanupPass()).toBe(false);
      watch.probeForTest({ look: async () => "ok", timeout: 1000 });
      await move.storageTick();
      expect(existsSync(join(current, "番組/a.mkv"))).toBe(false);
      expect(currentFile()?.cleanup).toBeUndefined();
    });
  });

  test("片付けを中断は、その場で確かめて読めなければ外れているとみなす", async () => {
    await uncSwitched(async () => {
      expect(await move.cancelCleanup()).not.toBeNull();
      watch.probeForTest({ look: async () => "missing", timeout: 1000 });
      expect(await move.cancelCleanup()).toBeNull();
      expect(currentFile()?.cleanup).toBeUndefined();
      expect(existsSync(join(current, "番組/a.mkv"))).toBe(true);
      expect(existsSync(join(current, markerName(OLD)))).toBe(true);
    });
  });
});

/** テレビのアプリは HTTP で観る。画面の WebSocket だけを見ると、観ている最中に再起動する (docs/library.md「移すとき」) */
describe("待っているもの (waitingFor)", () => {
  test("HTTP のライブ・追っかけも、応答を閉じるまで待つ", async () => {
    const { sessionStream } = await import("./live");
    const label = "ライブ視聴・追っかけ";
    expect(move.waitingFor() ?? "").not.toContain(label);
    const stream = sessionStream(() => null);
    expect(move.waitingFor()).toContain(label);
    await stream.cancel();
    expect(move.waitingFor() ?? "").not.toContain(label);
  });
});

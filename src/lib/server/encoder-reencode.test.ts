import { afterEach, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { eq, sql } from "drizzle-orm";

/**
 * **再エンコードは出来上がってから前のものと置き換える** (`encoder.runJob`、#3238)。偽 ffmpeg (`tests/fake/ffmpeg.sh`) で通す。
 * 失敗・元の TS が見つからないときは、前のエンコード済みと録画の行をそのまま残す
 */
const root = mkdtempSync(join(tmpdir(), "denpa-reencode-"));
const failFile = join(root, "fail");
/** 置いてあれば、偽 ffmpeg は何も出さずに失敗する */
const silentFile = join(root, "silent");
/** 置いてあれば、偽 ffmpeg はエンコードするときに進み具合を 1 回だけ出し、自分の PID をここに書いて動き続ける */
const hangFile = join(root, "hang");
/*
 * 偽 ffmpeg に失敗の目印 (`FAKE_FFMPEG_FAIL_FILE`) を渡す包み。Bun.spawn は、テストの中で足した `process.env` を子に渡さない
 */
const ffmpeg = join(root, "ffmpeg.sh");
writeFileSync(
  ffmpeg,
  `#!/bin/sh\n[ -f '${silentFile}' ] && exit 1\nif [ -f '${hangFile}' ]; then case "$*" in *.encoding*) echo $$ > '${hangFile}'; printf 'frame=1\\nprogress=continue\\n' >&3; exec sleep 600;; esac; fi\nFAKE_FFMPEG_FAIL_FILE='${failFile}' exec '${join(process.cwd(), "tests/fake/ffmpeg.sh")}' "$@"\n`,
  { mode: 0o755 },
);
const { config } = await import("./config");
config.dbPath = join(root, "denpa.db");
config.cmLogoDir = join(root, "logos");
config.rawDir = join(root, "raw");
config.encodedDir = join(root, "encoded");
config.ffmpeg = ffmpeg;
config.ffprobe = join(root, "no-ffprobe");
mkdirSync(config.rawDir, { recursive: true });

const { orm } = await import("./db");
const { encodeJobs, recordings } = await import("./schema");
const { enqueue, pump, runningEncodes } = await import("./encoder");
const { encodedPath } = await import("./library");
const { sidecarPaths } = await import("./metadata");
const { saveSettings } = await import("./settings");

const now = Date.now();
const ts = join(config.rawDir, "番組-1.m2ts");
const name = {
  id: 1,
  series: "番組",
  subtitle: "",
  start_at: now,
};
const av1 = encodedPath(name, "av1");
const h264 = encodedPath(name, "h264");
const PREVIOUS = "前のエンコード済み";

/** TS の null パケット (中身は読まない。偽 ffmpeg が読んだことにする) */
function writeTs(): void {
  const packet = new Uint8Array(188);
  packet[0] = 0x47;
  packet[1] = 0x1f;
  packet[2] = 0xff;
  packet[3] = 0x10;
  writeFileSync(
    ts,
    Buffer.concat(Array.from({ length: 64 }, () => Buffer.from(packet))),
  );
}

/** 前にエンコードし終えた録画。置き場に前のものを置いて、行がそれを指す */
function seed(previous: { alt?: boolean } = {}): void {
  orm().delete(recordings).run();
  orm().delete(encodeJobs).run();
  writeTs();
  mkdirSync(dirname(av1), { recursive: true });
  writeFileSync(av1, PREVIOUS);
  if (previous.alt === true) writeFileSync(h264, PREVIOUS);
  orm()
    .insert(recordings)
    .values({
      id: 1,
      service_id: 1,
      name: "番組",
      series: "番組",
      start_at: now,
      end_at: now + 600_000,
      finished_at: now + 600_000,
      ts_path: ts,
      library_path: av1,
      alt_path: previous.alt === true ? h264 : null,
      created_at: now,
      updated_at: now,
    })
    .run();
}

function row() {
  return orm().select().from(recordings).where(eq(recordings.id, 1)).get()!;
}

async function finished(jobId: number) {
  for (;;) {
    const job = orm()
      .select()
      .from(encodeJobs)
      .where(eq(encodeJobs.id, jobId))
      .get()!;
    if (job.state !== "queued" && job.state !== "running") return job;
    await Bun.sleep(50);
  }
}

async function reencode() {
  const jobId = enqueue(1);
  pump();
  return finished(jobId);
}

afterEach(() => {
  rmSync(failFile, { force: true });
  rmSync(silentFile, { force: true });
  rmSync(hangFile, { force: true });
  saveSettings({ codecs: ["av1"], keepOriginal: true });
}, 60_000);
saveSettings({ codecs: ["av1"], keepOriginal: true });

test("出来上がったら同じ名前の前のものを置き換える", async () => {
  seed();
  // 前のもののデータ放送の変化ログ。新しいもの (データ放送の無い TS) には書かれないので、残っていてはいけない
  const bml = av1.replace(/\.mkv$/, ".bml.jsonl");
  writeFileSync(bml, "{}\n");
  const job = await reencode();
  expect(job.error).toBeNull();
  expect(job.state).toBe("done");
  expect(row().library_path).toBe(av1);
  // 偽 ffmpeg が書いたものに入れ替わっている
  expect(readFileSync(av1, "utf8")).not.toBe(PREVIOUS);
  // 作業ファイルは残らない
  expect(existsSync(`${av1}.${job.id}.av1.encoding`)).toBe(false);
  expect(existsSync(bml)).toBe(false);
}, 60_000);

test("元の TS を置くのを待っていた録画は、エンコードできたら待つのをやめる (エンコードしたものの列を元の TS で上書きしない)", async () => {
  seed();
  orm().update(recordings).set({ place_pending: true }).run();
  const job = await reencode();
  expect(job.state).toBe("done");
  expect(row().place_pending).toBe(false);
  expect(row().library_path).toBe(av1);
  expect(row().ts_path).toBe(ts);
}, 60_000);

test("もう一方の隣にサムネイルを複製できなくても、置いた動画を行に書いて終える", async () => {
  seed();
  saveSettings({ codecs: ["av1", "h264"], keepOriginal: true });
  // 複製先の名前がフォルダなので、書き込みが例外になる
  const blocked = sidecarPaths(h264).thumbnail;
  mkdirSync(blocked, { recursive: true });
  try {
    const job = await reencode();
    expect(job.error).toBeNull();
    expect(job.state).toBe("done");
    expect(existsSync(sidecarPaths(av1).thumbnail)).toBe(true);
    expect(row().library_path).toBe(av1);
    expect(row().alt_path).toBe(h264);
  } finally {
    rmSync(blocked, { recursive: true, force: true });
  }
}, 60_000);

test("エンコードが失敗したら、前のものと行をそのまま残す", async () => {
  seed();
  writeFileSync(failFile, "1");
  const job = await reencode();
  expect(job.state).toBe("failed");
  // エンコードする ffmpeg まで進んでから落ちた (前のものを消していた所より後ろ)
  expect(job.error).toContain("Error initializing the encoder");
  expect(readFileSync(av1, "utf8")).toBe(PREVIOUS);
  expect(row().library_path).toBe(av1);
}, 60_000);

test("ffmpeg が何も出さずに失敗しても、失敗の理由を空にしない", async () => {
  seed();
  writeFileSync(silentFile, "1");
  const job = await reencode();
  expect(job.state).toBe("failed");
  expect(job.error).toBe("エンコードできませんでした");
  expect(readFileSync(av1, "utf8")).toBe(PREVIOUS);
}, 60_000);

test("進み具合を DB に書けずに失敗したら、動いている ffmpeg を止めてから終える", async () => {
  seed();
  writeFileSync(hangFile, "");
  orm().run(
    sql`CREATE TRIGGER full BEFORE UPDATE OF percent ON encode_jobs WHEN NEW.log LIKE 'frame:%' BEGIN SELECT RAISE(ABORT, 'full'); END`,
  );
  try {
    const job = await reencode();
    expect(job.state).toBe("failed");
    const pid = Number(readFileSync(hangFile, "utf8"));
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(existsSync(`${av1}.${job.id}.av1.encoding`)).toBe(false);
    expect(readFileSync(av1, "utf8")).toBe(PREVIOUS);
  } finally {
    orm().run(sql`DROP TRIGGER full`);
  }
}, 60_000);

test("エンコードしたものを録画の行に書けなければ、元の TS を消さない", async () => {
  seed();
  saveSettings({ codecs: ["av1"], keepOriginal: false });
  orm().run(
    sql`CREATE TRIGGER full BEFORE UPDATE OF encode_skip ON recordings BEGIN SELECT RAISE(ABORT, 'full'); END`,
  );
  try {
    const job = await reencode();
    expect(job.state).toBe("failed");
    expect(existsSync(ts)).toBe(true);
    expect(row().ts_path).toBe(ts);
  } finally {
    orm().run(sql`DROP TRIGGER full`);
  }
  // 書けるようになれば、エンコードし直して元の TS を消す
  expect((await reencode()).state).toBe("done");
  expect(existsSync(ts)).toBe(false);
  expect(row().ts_path).toBeNull();
}, 60_000);

test("復号している間に録画が消されたら、復号した TS を残さずに中止で終える", async () => {
  seed();
  // 掛かったままの TS (transport_scrambling_control を立てる)
  const scrambled = readFileSync(ts);
  for (let i = 3; i < scrambled.length; i += 188) scrambled[i] = 0xd0;
  writeFileSync(ts, scrambled);
  const descramble = spyOn(
    await import("./scramble"),
    "descramble",
  ).mockImplementationOnce(async (input, output) => {
    writeFileSync(output, "復号した TS");
    rmSync(input);
    orm().update(recordings).set({ deleted_at: now, ts_path: null }).run();
    return { ok: true, error: "" };
  });
  try {
    expect((await reencode()).state).toBe("canceled");
    expect(descramble).toHaveBeenCalledTimes(1);
    expect(existsSync(ts)).toBe(false);
    expect(existsSync(`${ts}.decoded.m2ts`)).toBe(false);
  } finally {
    descramble.mockRestore();
  }
}, 60_000);

test("エンコードしている間に録画が消されたら、エンコードしたものを置かずに中止で終える", async () => {
  seed();
  // 削除は前のエンコード済みも消す
  rmSync(av1);
  // エンコードする ffmpeg が進み具合を出したところで、録画の行を削除済みにする
  orm().run(
    sql`CREATE TRIGGER gone AFTER UPDATE OF percent ON encode_jobs WHEN NEW.log LIKE 'frame:%' BEGIN UPDATE recordings SET deleted_at = 1, ts_path = NULL, library_path = NULL; END`,
  );
  // 置いたあとの処理。置いていなければ呼ばれない
  const saveBml = spyOn(await import("./recorded-bml"), "saveRecordedBml");
  try {
    const job = await reencode();
    expect(job.state).toBe("canceled");
    expect(row().deleted_at).toBe(1);
    expect(row().library_path).toBeNull();
    expect(saveBml).not.toHaveBeenCalled();
    expect(existsSync(av1)).toBe(false);
    expect(existsSync(`${av1}.${job.id}.av1.encoding`)).toBe(false);
  } finally {
    saveBml.mockRestore();
    orm().run(sql`DROP TRIGGER gone`);
  }
}, 60_000);

test("元の TS が見つからなければ始めず、前のものを残す", async () => {
  seed();
  rmSync(ts);
  const job = await reencode();
  expect(job.state).toBe("failed");
  expect(job.error).toBe("元の TS が見つかりません");
  expect(readFileSync(av1, "utf8")).toBe(PREVIOUS);
  expect(row().library_path).toBe(av1);
  expect(row().ts_path).toBe(ts);
}, 60_000);

test("選ぶコーデックを減らしたら、置き換わらなかった前のものは行を書き換えてから消す", async () => {
  seed({ alt: true });
  const job = await reencode();
  expect(job.state).toBe("done");
  const rec = row();
  expect(rec.library_path).toBe(av1);
  expect(rec.alt_path).toBeNull();
  expect(existsSync(h264)).toBe(false);
  expect(readFileSync(av1, "utf8")).not.toBe(PREVIOUS);
}, 60_000);

/*
 * **二重に走っているおそれがあるときは、録画のファイルを消さない** (#4096)。もう 1 つの denpa が走っているジョブの行を待ち行列へ戻し、
 * 同じジョブが 2 本走って、元の TS と出来上がった動画の両方が消えた
 */
test("走っているジョブの行が待ち行列に戻っても、2 本目を始めない", async () => {
  seed();
  writeFileSync(hangFile, "");
  const jobId = enqueue(1);
  pump();
  const deadline = Date.now() + 20_000;
  while (readFileSync(hangFile, "utf8") === "") {
    if (Date.now() > deadline) throw new Error("待ちきれませんでした");
    await Bun.sleep(20);
  }
  const job = () =>
    orm().select().from(encodeJobs).where(eq(encodeJobs.id, jobId)).get()!;
  orm().update(encodeJobs).set({ state: "queued" }).run();
  pump();
  expect(job()).toMatchObject({ state: "queued", attempts: 1 });
  process.kill(Number(readFileSync(hangFile, "utf8")));
  rmSync(hangFile);
  await finished(jobId);
}, 60_000);

test("もう一方だけが無くなっていたら、主を行に書いて失敗にし、元の TS を残す", async () => {
  seed();
  saveSettings({ codecs: ["av1", "h264"], keepOriginal: false });
  const saveBml = spyOn(
    await import("./recorded-bml"),
    "saveRecordedBml",
  ).mockImplementationOnce(async () => {
    rmSync(h264);
    return 0;
  });
  try {
    const job = await reencode();
    expect(job.state).toBe("failed");
    expect(job.error).toContain("保存先に見つかりません");
  } finally {
    saveBml.mockRestore();
  }
  expect(row()).toMatchObject({
    library_path: av1,
    alt_path: null,
    ts_path: ts,
  });
  expect(existsSync(ts)).toBe(true);
}, 60_000);

test("エンコードの途中でジョブの行が変わったら、出来たものを置かず、何も消さない", async () => {
  seed({ alt: true });
  saveSettings({ codecs: ["av1"], keepOriginal: false });
  orm().run(
    sql`CREATE TRIGGER taken AFTER UPDATE OF percent ON encode_jobs WHEN NEW.log LIKE 'frame:%' AND NEW.attempts = 1 BEGIN UPDATE encode_jobs SET attempts = 2 WHERE id = NEW.id; END`,
  );
  const warn = spyOn(console, "warn");
  try {
    enqueue(1);
    pump();
    const deadline = Date.now() + 30_000;
    while (
      !warn.mock.calls.some(([line]) =>
        String(line).includes("出来たものを置かずに終えます"),
      )
    ) {
      if (Date.now() > deadline) throw new Error("待ちきれませんでした");
      await Bun.sleep(20);
    }
  } finally {
    warn.mockRestore();
    orm().run(sql`DROP TRIGGER taken`);
  }
  expect(row()).toMatchObject({ library_path: av1, alt_path: h264 });
  for (const path of [av1, h264])
    expect(readFileSync(path, "utf8")).toBe(PREVIOUS);
  expect(existsSync(ts)).toBe(true);
}, 60_000);

test("置いたあとにジョブの行が変わったら、行は書き、元の TS も前のものも消さない", async () => {
  seed({ alt: true });
  saveSettings({ codecs: ["av1"], keepOriginal: false });
  const saveBml = spyOn(
    await import("./recorded-bml"),
    "saveRecordedBml",
  ).mockImplementationOnce(async () => {
    orm().update(encodeJobs).set({ attempts: 2 }).run();
    return 0;
  });
  try {
    expect((await reencode()).state).toBe("done");
  } finally {
    saveBml.mockRestore();
  }
  expect(row()).toMatchObject({ library_path: av1, ts_path: ts });
  expect(readFileSync(av1, "utf8")).not.toBe(PREVIOUS);
  expect(existsSync(ts)).toBe(true);
  expect(existsSync(h264)).toBe(true);
}, 60_000);

/** 復号している間に `during` を走らせて再エンコードし、走り終わるのを待つ */
async function reencodeScrambled(during: (input: string) => void) {
  const scrambled = readFileSync(ts);
  for (let i = 3; i < scrambled.length; i += 188) scrambled[i] = 0xd0;
  writeFileSync(ts, scrambled);
  const clear = readFileSync(ts);
  for (let i = 3; i < clear.length; i += 188) clear[i] = 0x10;
  const descramble = spyOn(
    await import("./scramble"),
    "descramble",
  ).mockImplementationOnce(async (input, output) => {
    writeFileSync(output, clear);
    during(input);
    return { ok: true, error: "" };
  });
  try {
    enqueue(1);
    pump();
    const deadline = Date.now() + 30_000;
    while (descramble.mock.calls.length === 0 || runningEncodes() > 0) {
      if (Date.now() > deadline) throw new Error("待ちきれませんでした");
      await Bun.sleep(20);
    }
    return scrambled;
  } finally {
    descramble.mockRestore();
  }
}

test("復号している間にジョブの行が変わったら、元の TS を復号したもので置き換えない", async () => {
  seed();
  const scrambled = await reencodeScrambled(() =>
    orm().update(encodeJobs).set({ attempts: 2 }).run(),
  );
  expect(readFileSync(ts).equals(scrambled)).toBe(true);
}, 60_000);

test("始めたあとに行が指すようになったファイルは、取り残されたものとして消さない", async () => {
  seed();
  await reencodeScrambled(() => {
    writeFileSync(h264, "ほかの実行が置いたもの");
    orm().update(recordings).set({ alt_path: h264 }).run();
  });
  expect(readFileSync(h264, "utf8")).toBe("ほかの実行が置いたもの");
}, 60_000);

test("元の TS が無くなっていたら、行が指していない動画も消さない", async () => {
  seed();
  await reencodeScrambled((input) => {
    writeFileSync(h264, "ほかの実行が置いたもの");
    rmSync(input);
    orm().update(encodeJobs).set({ attempts: 2 }).run();
  });
  expect(readFileSync(h264, "utf8")).toBe("ほかの実行が置いたもの");
}, 60_000);

test("置いたはずの動画が無くなっていたら失敗にし、元の TS と行を残す", async () => {
  seed();
  saveSettings({ codecs: ["av1"], keepOriginal: false });
  // 置いたあと、行に書く前に消える
  const saveBml = spyOn(
    await import("./recorded-bml"),
    "saveRecordedBml",
  ).mockImplementationOnce(async () => {
    rmSync(av1);
    return 0;
  });
  try {
    const job = await reencode();
    expect(job.state).toBe("failed");
    expect(job.error).toContain("保存先に見つかりません");
  } finally {
    saveBml.mockRestore();
  }
  expect(existsSync(ts)).toBe(true);
  expect(row().ts_path).toBe(ts);
}, 60_000);

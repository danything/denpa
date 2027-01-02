import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";

/**
 * **CM 検出だけやり直す** ジョブ (`encoder.runCmJob`)。偽 ffmpeg (`tests/fake/ffmpeg.sh`) で通す。
 * 偽 ffmpeg は 300 秒と 360 秒に 1 秒の無音を返す (尺 600 秒)。ffprobe は無い。
 * 元の TS は持たせず、エンコードしたもの (mkv) から読ませる
 */
const root = mkdtempSync(join(tmpdir(), "denpa-cmredo-"));
const { config } = await import("./config");
config.dbPath = join(root, "denpa.db");
config.cmLogoDir = join(root, "logos");
config.encodedDir = join(root, "encoded");
// 元の TS (`a.mmts`) は作業領域に置く。置き場の外の TS の作業ファイルは作業領域の下に作るので (`fsx.scratchBase`)、既定の /media/raw を見に行かせない
config.rawDir = root;
config.ffmpeg = "tests/fake/ffmpeg.sh";
config.ffprobe = join(root, "no-ffprobe");
mkdirSync(config.encodedDir, { recursive: true });

const { orm } = await import("./db");
const { encodeJobs, recordings } = await import("./schema");
const { CM_CUT_ALREADY, enqueue, pump } = await import("./encoder");

const now = Date.now();
const mkv = join(config.encodedDir, "a.mkv");
writeFileSync(mkv, "mkv");

function seed(kept: { start: number; end: number }[] | null): void {
  orm().delete(recordings).run();
  orm().delete(encodeJobs).run();
  orm()
    .insert(recordings)
    .values({
      id: 1,
      service_id: 1,
      name: "番組",
      start_at: now,
      end_at: now + 600_000,
      library_path: mkv,
      cm_kept: kept,
      encode_skip: 0.5,
      created_at: now,
      updated_at: now,
    })
    .run();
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

test("エンコードしたものから読み直し、入れ物の先頭からの秒で覚える (エンコードしたときに捨てた先頭を足す)", async () => {
  seed(null);
  const jobId = enqueue(1, "cm");
  pump();
  const job = await finished(jobId);
  expect(job.state).toBe("done");
  const rec = orm()
    .select()
    .from(recordings)
    .where(eq(recordings.id, 1))
    .get()!;
  expect(rec.cm_ranges).toEqual([{ start: 300.5, end: 360.5 }]);
  // エンコードしたものの置き場所は変わらない (再エンコードしていない)
  expect(rec.library_path).toBe(mkv);
});

test("CM を切ってエンコードしたものは受けない", async () => {
  seed([{ start: 0, end: 300 }]);
  const jobId = enqueue(1, "cm");
  pump();
  const job = await finished(jobId);
  expect(job.state).toBe("failed");
  expect(job.error).toBe(CM_CUT_ALREADY);
});

/** チャプターを書き直したもの (`.post`) を置き換える前に `during` を走らせる。`ended` はジョブの終わりを待つ */
async function redoWhile(
  during: () => void,
  ended: (jobId: number, post: string) => Promise<void>,
): Promise<void> {
  seed(null);
  orm().update(recordings).set({ finished_at: now }).run();
  // 書き直したもの (`.post`) を書いてから、`hold` が消えるまで終わらない ffmpeg
  const hold = join(root, "hold");
  const slow = join(root, "ffmpeg.sh");
  writeFileSync(hold, "");
  writeFileSync(
    slow,
    `#!/bin/sh\n'${join(process.cwd(), "tests/fake/ffmpeg.sh")}' "$@" || exit 1\ncase "$*" in *.post) while [ -f '${hold}' ]; do sleep 0.05; done;; esac\n`,
    { mode: 0o755 },
  );
  const ffmpeg = config.ffmpeg;
  config.ffmpeg = slow;
  try {
    const jobId = enqueue(1, "cm");
    pump();
    const post = `${mkv}.${jobId}.post`;
    await until(() => existsSync(post));
    during();
    rmSync(hold);
    await ended(jobId, post);
    expect(existsSync(post)).toBe(false);
  } finally {
    rmSync(hold, { force: true });
    config.ffmpeg = ffmpeg;
    // あとのテストのために戻す
    writeFileSync(mkv, "mkv");
  }
}

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("待ちきれませんでした");
    await Bun.sleep(20);
  }
}

test("チャプターを書き直している間に録画を消したら、動画を戻さずに中止にする", async () => {
  const { removeRecording } = await import("./files");
  await redoWhile(
    () =>
      expect(
        removeRecording(orm().select().from(recordings).get()!, "手動削除"),
      ).toBeNull(),
    async (jobId) => {
      expect((await finished(jobId)).state).toBe("canceled");
      expect(existsSync(mkv)).toBe(false);
    },
  );
}, 60_000);

test("チャプターを書き直している間にジョブの行が変わったら、動画を置き換えない (#4096)", async () => {
  await redoWhile(
    () => orm().update(encodeJobs).set({ attempts: 2 }).run(),
    async (jobId, post) => {
      await until(() => !existsSync(post));
      expect(readFileSync(mkv, "utf8")).toBe("mkv");
      // 行はいまの持ち主のもの。終わりを書かない
      expect(
        orm().select().from(encodeJobs).where(eq(encodeJobs.id, jobId)).get()!
          .state,
      ).toBe("running");
    },
  );
}, 60_000);

test("同じ録画に 2 つは積まない (エンコードするジョブがあればそれを返す)", () => {
  seed(null);
  const encode = enqueue(1);
  expect(enqueue(1, "cm")).toBe(encode);
});

test("材料の控えがあれば読み直さずに決める (控えの物差しに先頭を足す)", async () => {
  seed(null);
  const { cmMaterials } = await import("./schema");
  const { saveMaterial } = await import("./cm-material-store");
  // 控え: 尺 600 秒、100〜160 秒にロゴが無い (CM 60 秒)。継ぎ目は無音と切れ目。エンコードしたときに先頭を 0.5 秒捨てた
  const fps = 10;
  const times = Float64Array.from({ length: 6000 }, (_, i) => i / fps);
  const cuts = new Float32Array(6000);
  const joints = [100, 115, 130, 145, 160];
  for (const t of joints) cuts[t * fps] = 30;
  saveMaterial(1, {
    offset: 0.5,
    duration: 600,
    fps,
    silences: joints.map((t) => ({ start: t - 0.5, end: t + 0.5 })),
    times,
    cuts,
    logo: {
      spans: [
        { start: 0, end: 999 },
        { start: 1600, end: 5999 },
      ],
      scores: new Float32Array(6000),
      blind: [],
    },
    why: "",
  });
  const jobId = enqueue(1, "cm");
  pump();
  const job = await finished(jobId);
  expect(job.state).toBe("done");
  const rec = orm()
    .select()
    .from(recordings)
    .where(eq(recordings.id, 1))
    .get()!;
  // 偽 ffmpeg の無音 (300・360) ではなく、控えから決めたもの
  expect(rec.cm_ranges).toEqual([{ start: 100.5, end: 160.5 }]);
  orm().delete(cmMaterials).run();
});

test("コマを 1 つも読めなかったものは控えない (次も読み直す)", async () => {
  seed(null);
  const { loadMaterial } = await import("./cm-material-store");
  const jobId = enqueue(1, "cm");
  pump();
  expect((await finished(jobId)).state).toBe("done");
  // 偽 ffmpeg は無音しか返さない
  expect(loadMaterial(1)).toBeNull();
});

test("4K の局の元の録画 (.mmts) は、MP4 に詰め替えてから読み直し、録画の物差しのまま覚える。詰め替えたものは消す", async () => {
  orm().delete(recordings).run();
  orm().delete(encodeJobs).run();
  const { services } = await import("./schema");
  const { MmtServiceFilter } =
    await import("@danything/arib/mmt-service-filter");
  const { SynthMmtAv } = await import("@danything/arib/synth-mmt-av");
  const { concatBytes } = await import("@danything/arib/bytes");
  const SERVICE = 6_554_700_301;
  orm()
    .insert(services)
    .values({
      id: SERVICE,
      service_id: 301,
      network_id: 0x000b,
      name: "4K テスト",
      type: "CATV",
      service_type: 1,
      transport: "tlv",
      updated_at: now,
    })
    .run();
  // 偽の放送と同じ素材を、録画と同じく 1 局に絞って書く (`recorder.ts`)
  const av = new SynthMmtAv({
    serviceId: 301,
    mptPacketId: 0x9000,
    startMs: now,
  });
  const filter = new MmtServiceFilter(301);
  const mmts = join(root, "a.mmts");
  writeFileSync(
    mmts,
    concatBytes(Array.from({ length: 20 }, () => filter.filter(av.next()))),
  );
  orm()
    .insert(recordings)
    .values({
      id: 2,
      service_id: SERVICE,
      name: "4K の番組",
      start_at: now,
      end_at: now + 600_000,
      finished_at: now + 600_000,
      ts_path: mmts,
      created_at: now,
      updated_at: now,
    })
    .run();
  const jobId = enqueue(2, "cm");
  pump();
  const job = await finished(jobId);
  expect(job.error).toBeNull();
  expect(job.state).toBe("done");
  const rec = orm()
    .select()
    .from(recordings)
    .where(eq(recordings.id, 2))
    .get()!;
  // 偽 ffmpeg の無音 (300・360)。詰め替えた MP4 の時刻は録画の物差しなので足し引きしない
  expect(rec.cm_ranges).toEqual([{ start: 300, end: 360 }]);
  expect(existsSync(`${mmts}.remux.mp4`)).toBe(false);
});

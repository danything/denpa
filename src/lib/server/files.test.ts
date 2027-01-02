import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { eq, sql } from "drizzle-orm";

/**
 * 古い履歴の片付け。
 *
 * 本物の pruneHistory を動かす。DB の置き場は一時ファイルへ向ける (設定そのものを書き換える)。
 */
const { config } = await import("./config");
config.dbPath = join(mkdtempSync(join(tmpdir(), "denpa-files-")), "denpa.db");
config.historyRetention = 14 * 24 * 60 * 60 * 1000;

const { orm } = await import("./db");
const {
  cmMaterials,
  deletedRecordings,
  encodeJobs,
  jikkyoSaves,
  recordings,
  reservations,
} = await import("./schema");
const { pruneHistory, reconcile, removeRecording } = await import("./files");
const { removalsDone } = await import("./fsx");
const { subscribe } = await import("./events");
const { encodedCandidates } = await import("./library");
const {
  libraryFile,
  load: loadLibrary,
  markerName,
} = await import("./storage");

const DAY = 24 * 60 * 60 * 1000;
const now = Date.now();

function seed(): void {
  orm().delete(reservations).run();
  orm().delete(recordings).run();
  orm().delete(encodeJobs).run();
  orm().delete(cmMaterials).run();
  orm().delete(jikkyoSaves).run();
  orm().delete(deletedRecordings).run();

  /*
   * 「終わった予約」は取り消し・録り逃しか、録り始めたもの (started_at が入る)。
   * 予約の行に 'done' や 'failed' は入らない。顛末は録画の行が持っている
   */
  const reservation = (
    id: number,
    name: string,
    at: number,
    state: "scheduled" | "canceled",
    started_at: number | null,
  ) => ({
    id,
    program_id: id,
    service_id: 1,
    name,
    start_at: at,
    end_at: at,
    state,
    started_at,
    created_at: now,
    updated_at: now,
  });
  orm()
    .insert(reservations)
    .values([
      reservation(1, "古い完了", now - 30 * DAY, "scheduled", now - 30 * DAY),
      reservation(2, "古い取り消し", now - 30 * DAY, "canceled", null),
      reservation(3, "これから", now + DAY, "scheduled", null),
      reservation(4, "最近の完了", now - DAY, "scheduled", now - DAY),
    ])
    .run();

  // state は生成列なので入れられない。録り終えた時刻と保存先で「視聴可能」になる
  const recording = (
    id: number,
    name: string,
    at: number,
    deleted_at: number | null,
  ) => ({
    id,
    service_id: 1,
    name,
    start_at: at,
    end_at: at,
    finished_at: at,
    library_path: "/library/x.mkv",
    deleted_at,
    created_at: now,
    updated_at: now,
  });
  orm()
    .insert(recordings)
    .values([
      recording(1, "古い削除済み", now - 30 * DAY, now - 30 * DAY),
      recording(2, "最近の削除済み", now - DAY, now - DAY),
      recording(3, "残っている録画", now - 30 * DAY, null),
    ])
    .run();

  const job = (
    id: number,
    recording_id: number,
    state: "done" | "failed",
    at: number,
  ) => ({
    id,
    recording_id,
    state,
    created_at: at,
    finished_at: at,
  });
  orm()
    .insert(encodeJobs)
    .values([
      // 消える録画にぶら下がっているもの
      job(1, 1, "done", now),
      // 残る録画の、古い失敗と新しい成功。古いほうだけ消えて、最新は残る
      job(2, 3, "failed", now - 30 * DAY),
      job(3, 3, "done", now - 30 * DAY),
    ])
    .run();
}

const ids = (
  table: typeof reservations | typeof recordings | typeof encodeJobs,
) =>
  orm()
    .select({ id: sql<number>`id` })
    .from(table)
    .orderBy(sql`id`)
    .all()
    .map((row) => row.id);

describe("古い履歴の片付け", () => {
  test("2 週間より古い「終わったもの」だけ消える", () => {
    seed();
    expect(pruneHistory()).toEqual({ reservations: 2, recordings: 1, jobs: 1 });
    // 残るのは「これから」と最近のもの
    expect(ids(reservations)).toEqual([3, 4]);
    // ファイルが残っている録画は、古くても消さない
    expect(ids(recordings)).toEqual([2, 3]);
  });

  test("録画の行が指している予約は、古くても残す (何で録れたかを予約から引くため)", () => {
    seed();
    orm()
      .update(recordings)
      .set({ reservation_id: 1 })
      .where(eq(recordings.id, 3))
      .run();
    expect(pruneHistory().reservations).toBe(1);
    expect(ids(reservations)).toEqual([1, 3, 4]);
  });

  test("録画の行と一緒にエンコードの記録も消える", () => {
    seed();
    pruneHistory();
    // 1 は録画ごと消えた。2 は古い失敗なので消える。
    // 3 はその録画の最新なので、古くても残す (一覧の状態表示がこれを見ている)
    expect(ids(encodeJobs)).toEqual([3]);
  });

  test("録画の行と一緒に CM 検出の材料の控えも消える", () => {
    seed();
    const row = (recording_id: number) => ({
      recording_id,
      version: 1,
      data: Buffer.from("x"),
      created_at: now,
    });
    orm()
      .insert(cmMaterials)
      .values([row(1), row(2), row(3)])
      .run();
    pruneHistory();
    // 外部キーは効かせていないので、消えるのは片付けで消したから
    expect(
      orm()
        .select({ id: cmMaterials.recording_id })
        .from(cmMaterials)
        .orderBy(cmMaterials.recording_id)
        .all()
        .map((r) => r.id),
    ).toEqual([2, 3]);
  });

  test("録画の行と一緒に保存した実況のコメントも消える", () => {
    seed();
    const row = (recording_id: number) => ({
      recording_id,
      channel: "jk1",
      from_at: 0,
      to_at: 1,
      kakolog: "complete" as const,
      version: 1,
    });
    orm()
      .insert(jikkyoSaves)
      .values([row(1), row(2), row(3)])
      .run();
    pruneHistory();
    // 外部キーは効かせていないので、消えるのは片付けで消したから
    expect(
      orm()
        .select({ id: jikkyoSaves.recording_id })
        .from(jikkyoSaves)
        .orderBy(jikkyoSaves.recording_id)
        .all()
        .map((r) => r.id),
    ).toEqual([2, 3]);
  });

  test("録画を消したら、保存した実況のコメントもすぐ消える", () => {
    seed();
    orm()
      .insert(recordings)
      .values({
        id: 90,
        service_id: 1,
        name: "消す録画",
        start_at: now,
        end_at: now + 60_000,
        finished_at: now + 60_000,
        created_at: now,
        updated_at: now,
      })
      .run();
    orm()
      .insert(jikkyoSaves)
      .values({
        recording_id: 90,
        channel: "jk1",
        from_at: 0,
        to_at: 1,
        kakolog: "complete",
        version: 1,
      })
      .run();
    const row = orm()
      .select()
      .from(recordings)
      .where(eq(recordings.id, 90))
      .get()!;
    expect(removeRecording(row, "手動削除")).toBeNull();
    expect(orm().select().from(jikkyoSaves).all()).toEqual([]);
  });

  test("何度やっても同じ", () => {
    seed();
    pruneHistory();
    expect(pruneHistory()).toEqual({ reservations: 0, recordings: 0, jobs: 0 });
  });

  const tombstones = () =>
    orm().select().from(deletedRecordings).orderBy(deletedRecordings.id).all();

  test("録れた録画は、行を消す前に控えに写す。失敗した録画と録画中のものは写さない", () => {
    seed();
    orm()
      .insert(recordings)
      .values([
        {
          id: 4,
          service_id: 1,
          service_name: "でんぱテレビ",
          name: "失敗して消した",
          start_at: now - 30 * DAY,
          end_at: now - 30 * DAY + DAY,
          finished_at: now - 30 * DAY,
          error: "チューナーが切れました",
          deleted_at: now - 30 * DAY,
          deleted_reason: "手動削除",
          created_at: now,
          updated_at: now,
        },
        {
          id: 5,
          service_id: 1,
          service_name: "BSでんぱ",
          name: "観て消した",
          series: "観て消した",
          description: "第 3 話",
          extended: { あらすじ: "三話" },
          series_episode: 3,
          start_at: now - 20 * DAY,
          end_at: now - 20 * DAY + 2 * DAY,
          duration_ms: null,
          finished_at: now - 20 * DAY,
          watched_at: now - 19 * DAY,
          deleted_at: now - 15 * DAY,
          deleted_reason: "手動削除",
          created_at: now,
          updated_at: now,
        },
      ])
      .run();
    expect(pruneHistory().recordings).toBe(3);
    expect(ids(recordings)).toEqual([2, 3]);
    expect(tombstones()).toEqual([
      {
        id: 1,
        service_name: "",
        name: "古い削除済み",
        series: "",
        description: "",
        extended: null,
        series_episode: null,
        start_at: now - 30 * DAY,
        length_ms: 0,
        watched_at: null,
      },
      {
        id: 5,
        service_name: "BSでんぱ",
        name: "観て消した",
        series: "観て消した",
        description: "第 3 話",
        extended: { あらすじ: "三話" },
        series_episode: 3,
        start_at: now - 20 * DAY,
        // 測れていない行は番組の尺
        length_ms: 2 * DAY,
        watched_at: now - 19 * DAY,
      },
    ]);
  });

  test("控えは、放送か観終えた時刻のどちらか新しいほうから 400 日で消す", () => {
    seed();
    const tombstone = (
      id: number,
      start_at: number,
      watched_at: number | null,
    ) => ({ id, name: `控え${id}`, start_at, length_ms: 0, watched_at });
    orm().delete(deletedRecordings).run();
    orm()
      .insert(deletedRecordings)
      .values([
        tombstone(101, now - 399 * DAY, null),
        tombstone(102, now - 401 * DAY, null),
        tombstone(103, now - 500 * DAY, now - 399 * DAY),
        tombstone(104, now - 500 * DAY, now - 401 * DAY),
      ])
      .run();
    pruneHistory();
    expect(tombstones().map((row) => row.id)).toEqual([1, 101, 103]);
  });
});

/**
 * 実体との照合。**両方向を見る。**
 *
 * 行はあるが実体が無いものは削除済みに倒す。逆に、動画が消えたあとに残った
 * サイドカー (作業ファイル・サムネイル・データ放送) は片付ける。**動画そのものには触らない。**
 * 手で置いたものかもしれないので、数えるだけ。
 */
describe("実体との照合", () => {
  /** 元の TS の置き場にあるファイルの一覧 */
  function files(): string[] {
    return readdirSync(config.rawDir).sort();
  }

  /**
   * ファイルを置く。**既定では「書き終えて時間が経ったもの」にする。**
   * 照合は書きたてに触らないので、置いたままだと何も片付かない
   */
  function put(root: string, name: string, settled = true): string {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "x");
    if (settled) {
      const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
      utimesSync(path, old, old);
    }
    return path;
  }

  function fresh(): void {
    const root = mkdtempSync(join(tmpdir(), "denpa-recon-"));
    config.rawDir = join(root, "recorded");
    config.encodedDir = join(root, "library");
    mkdirSync(config.rawDir, { recursive: true });
    mkdirSync(config.encodedDir, { recursive: true });
    orm().delete(recordings).run();
  }

  /*
   * 作業ファイルは `<入力>.…` に置く。元の TS を残さない設定だと TS が消えたあとも
   * サイドカーだけが残り、録るたびに積もる
   */
  test("元の動画が消えた作業ファイルを片付ける", async () => {
    fresh();
    put(config.rawDir, "のこる.m2ts");
    put(config.rawDir, "のこる.m2ts.chapters.txt");
    put(config.rawDir, "きえた.m2ts.post");
    put(config.rawDir, "きえた.m2ts.chapters.txt");

    expect((await reconcile()).swept).toBe(2);
    expect(files()).toEqual(["のこる.m2ts", "のこる.m2ts.chapters.txt"]);
  });

  test("動画の残っているポスターとデータ放送は残す", async () => {
    fresh();
    put(config.encodedDir, "番組/番組 - 1.mkv");
    put(config.encodedDir, "番組/番組 - 1.bml.jsonl");
    put(config.encodedDir, "番組/番組 - 1-poster.jpg");

    expect((await reconcile()).swept).toBe(0);
  });

  test("動画の消えたポスターとデータ放送は、シリーズごと片付ける", async () => {
    fresh();
    put(config.encodedDir, "番組/番組 - 1.bml.jsonl");
    put(config.encodedDir, "番組/番組 - 1-poster.jpg");

    expect((await reconcile()).swept).toBe(2);
    expect(existsSync(join(config.encodedDir, "番組"))).toBe(false);
  });

  /*
   * **ファイルの無いフォルダは、サイドカーの掃除では消えない。** サイドカーの掃除は
   * ファイルを消したフォルダしか消さないので、すでに空のフォルダは
   * ずっと残っていた (実機の保存先に 7 組)。フォルダを辿るプレイヤーには
   * 中身の無いシリーズとして並び続ける
   */
  test("すでに空のフォルダも消す", async () => {
    fresh();
    const season = join(config.encodedDir, "消した番組/Season 2026");
    mkdirSync(season, { recursive: true });
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(season, old, old);
    utimesSync(dirname(season), old, old);

    expect((await reconcile()).pruned).toBe(2);
    expect(existsSync(join(config.encodedDir, "消した番組"))).toBe(false);
  });

  /*
   * **作りたてのフォルダは消さない。** エンコードが `mkdir` してから
   * ファイルを置くまでの間に照合が走ると、置き場を消してしまう
   */
  test("作りたての空フォルダは消さない", async () => {
    fresh();
    mkdirSync(join(config.encodedDir, "エンコードしている番組"), {
      recursive: true,
    });

    expect((await reconcile()).pruned).toBe(0);
    expect(existsSync(join(config.encodedDir, "エンコードしている番組"))).toBe(
      true,
    );
  });

  /** 動画の残っているフォルダは、当然そのまま */
  test("中身のあるフォルダは消さない", async () => {
    fresh();
    put(config.encodedDir, "生きている番組/生きている番組 - 1.mkv");
    // フォルダ自体も古くしておく (作りたて避けに引っかからないように)
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(join(config.encodedDir, "生きている番組"), old, old);

    expect((await reconcile()).pruned).toBe(0);
    expect(existsSync(join(config.encodedDir, "生きている番組"))).toBe(true);
  });

  test("DB に無い動画は数えるだけ。手で置いたものかもしれない", async () => {
    fresh();
    put(config.encodedDir, "手で置いた/手で置いた - 1.mkv");

    const result = await reconcile();
    expect(result.strays).toBe(1);
    expect(result.swept).toBe(0);
    expect(
      existsSync(join(config.encodedDir, "手で置いた/手で置いた - 1.mkv")),
    ).toBe(true);
  });

  /*
   * **エンコードしている途中のものに触らない。**
   *
   * エンコードは出来上がるまで `<最終の名前>.<jobId>.<codec>.encoding` に書いていて、その `.mkv` は
   * まだどこにも無い。名前だけで見ると「元の動画の無いサイドカー」そのものなので、
   * 実機では 5 分ごとの照合がこれを消し、ffmpeg が書き終えて置き換えるところで
   * `ENOENT ... rename` になっていた
   */
  test("エンコードしている途中の .encoding は消さない", async () => {
    fresh();
    const working = put(config.encodedDir, "番組/番組 - 1.mkv.encoding", false);

    expect((await reconcile()).swept).toBe(0);
    expect(existsSync(working)).toBe(true);
  });

  test("EPGStation の引き継ぎの書きかけは、時間が経っても残す (次の実行で続きから取る)", async () => {
    fresh();
    const raw = put(config.rawDir, ".epgstation-12.m2ts.migrating");
    const encoded = put(config.encodedDir, "番組/.epgstation-13.mp4.migrating");

    expect((await reconcile()).swept).toBe(0);
    expect([existsSync(raw), existsSync(encoded)]).toEqual([true, true]);
  });

  test("落ちて取り残された .encoding は、時間が経てば片付く", async () => {
    fresh();
    const left = put(config.encodedDir, "番組/番組 - 1.mkv.encoding");

    expect((await reconcile()).swept).toBe(1);
    expect(existsSync(left)).toBe(false);
  });

  /*
   * 再エンコードやチャプターの書き直しで落ちると、置き換える前の動画が同じ名前で残る。
   * 動画の有る無しだけで見ていた頃は、作業ファイルがずっと片付かなかった
   */
  test("落ちたエンコードの作業ファイルは、同じ名前の動画があっても片付ける。走っているジョブのものは残す", async () => {
    fresh();
    orm().delete(encodeJobs).run();
    orm()
      .insert(recordings)
      .values({
        id: 50,
        service_id: 1,
        name: "番組",
        start_at: now,
        end_at: now,
        created_at: now,
        updated_at: now,
      })
      .run();
    orm()
      .insert(encodeJobs)
      .values([
        { id: 7, recording_id: 50, state: "running", created_at: now },
        {
          id: 8,
          recording_id: 50,
          state: "failed",
          created_at: now,
          finished_at: now,
        },
      ])
      .run();
    const video = put(config.encodedDir, "番組/番組 - 1.mkv");
    const ts = put(config.rawDir, "番組.m2ts");
    const left = [
      put(config.encodedDir, "番組/番組 - 1.mkv.8.av1.encoding"),
      put(config.encodedDir, "番組/番組 - 1.mkv.8.av1.encoding.post"),
      put(
        config.encodedDir,
        "番組/番組 - 1.mkv.8.av1.encoding.audio-273-0.mka",
      ),
      put(config.encodedDir, "番組/番組 - 1.mkv.8.post"),
      put(config.rawDir, "番組.m2ts.8.chapters.txt"),
    ];
    // 書き終えて、同じジョブがほかのコーデックをエンコードしている間 (更新時刻は古い)
    const running = put(config.encodedDir, "番組/番組 - 1.mkv.7.av1.encoding");

    expect((await reconcile()).swept).toBe(5);
    for (const path of left) expect(existsSync(path)).toBe(false);
    for (const path of [video, ts, running])
      expect(existsSync(path)).toBe(true);
    orm().delete(encodeJobs).run();
  });

  test("復号したばかりの TS は「実体だけ」に数えない", async () => {
    fresh();
    put(config.rawDir, "番組.m2ts");
    put(config.rawDir, "番組.m2ts.decoded.m2ts", false);

    // 元の TS のほうは DB に無いので 1 件。書きたての .decoded.m2ts は数えない
    expect((await reconcile()).strays).toBe(1);
  });

  test("エンコーダを測る素材 (RAW_DIR/.measure) は数えず、消さない", async () => {
    fresh();
    const material = put(config.rawDir, ".measure/300.ts");
    const cutting = put(config.rawDir, ".measure/600.ts.cutting");
    const note = put(config.rawDir, ".measure/300.ts.json");

    expect((await reconcile()).strays).toBe(0);
    for (const path of [material, cutting, note])
      expect(existsSync(path)).toBe(true);
  });

  /** AV1 と H.264 の 2 つでエンコードした録画を 1 件入れる。返り値は {av1, h264} の実パス */
  function twoCodec(): { av1: string; h264: string } {
    const av1 = put(config.encodedDir, "二本立て/二本立て - 1.mkv");
    const h264 = put(config.encodedDir, "二本立て/二本立て - 1 [H264].mkv");
    orm()
      .insert(recordings)
      .values({
        id: 9,
        service_id: 1,
        name: "二本立て",
        start_at: 0,
        end_at: 0,
        finished_at: 0,
        library_path: av1,
        alt_path: h264,
        created_at: 0,
        updated_at: 0,
      })
      .run();
    return { av1, h264 };
  }

  /*
   * **AV1 と H.264 でエンコードした録画の H.264 は「DB に無い動画」ではない。** known 集合に
   * `alt_path` も入れておかないと、もう一方が野良動画として数えられてしまう
   */
  test("もう一方のコーデックは stray に数えない", async () => {
    fresh();
    twoCodec();
    expect((await reconcile()).strays).toBe(0);
  });

  /*
   * **主が外から消えても、もう一方が残っていれば繰り上げる。** 外のファイル
   * 操作で AV1 のほうだけ消されたときに録画ごと消してしまわないため
   */
  test("主が消えたら、もう一方を主に繰り上げる", async () => {
    fresh();
    const { av1, h264 } = twoCodec();
    rmSync(av1);

    const result = await reconcile();
    // 削除済みには倒さない
    expect(result.removed).toBe(0);
    const row = orm()
      .select({ lib: recordings.library_path, alt: recordings.alt_path })
      .from(recordings)
      .where(eq(recordings.id, 9))
      .get()!;
    expect(row.lib).toBe(h264);
    expect(row.alt).toBeNull();
  });

  // もう一方 (H.264) だけが消えたときは、控えを外すだけで録画は残る
  test("もう一方が消えたら、控えだけ外す", async () => {
    fresh();
    const { av1, h264 } = twoCodec();
    rmSync(h264);

    const result = await reconcile();
    expect(result.removed).toBe(0);
    const row = orm()
      .select({ lib: recordings.library_path, alt: recordings.alt_path })
      .from(recordings)
      .where(eq(recordings.id, 9))
      .get()!;
    expect(row.lib).toBe(av1);
    expect(row.alt).toBeNull();
  });

  /** 3 つのコーデックでエンコードした録画。返り値は実パス */
  function threeCodec(): { av1: string; hevc: string; h264: string } {
    const av1 = put(config.encodedDir, "三本立て/三本立て - 1.mkv");
    const hevc = put(config.encodedDir, "三本立て/三本立て - 1 [H265].mkv");
    const h264 = put(config.encodedDir, "三本立て/三本立て - 1 [H264].mkv");
    orm()
      .insert(recordings)
      .values({
        id: 10,
        service_id: 1,
        name: "三本立て",
        start_at: 0,
        end_at: 0,
        finished_at: 0,
        library_path: av1,
        hevc_path: hevc,
        alt_path: h264,
        created_at: 0,
        updated_at: 0,
      })
      .run();
    return { av1, hevc, h264 };
  }
  const row10 = () =>
    orm()
      .select({
        lib: recordings.library_path,
        hevc: recordings.hevc_path,
        alt: recordings.alt_path,
      })
      .from(recordings)
      .where(eq(recordings.id, 10))
      .get()!;

  test("3 本あるとき、H.265 も stray に数えず、主が消えたら H.265 を繰り上げる", async () => {
    fresh();
    const { av1, hevc, h264 } = threeCodec();
    expect((await reconcile()).strays).toBe(0);
    rmSync(av1);
    expect((await reconcile()).removed).toBe(0);
    expect(row10()).toEqual({ lib: hevc, hevc: null, alt: h264 });
  });

  test("主と H.265 が消えたら H.264 を繰り上げる。H.265 だけ消えたら控えだけ外す", async () => {
    fresh();
    const { av1, hevc, h264 } = threeCodec();
    rmSync(hevc);
    await reconcile();
    expect(row10()).toEqual({ lib: av1, hevc: null, alt: h264 });
    rmSync(av1);
    await reconcile();
    expect(row10()).toEqual({ lib: h264, hevc: null, alt: null });
  });

  /** 置くときと同じ名前で置いた録画。`codecs` に挙げたものだけ実体を置く。返り値は実パス */
  function placedRecording(id: number, codecs: ("av1" | "h264")[]) {
    const rec = {
      id,
      series: `番組${id}`,
      subtitle: "",
      start_at: Date.UTC(2026, 10, 1, 12),
    };
    const [av1, h264] = (["av1", "h264"] as const).map((codec) => {
      const path = encodedCandidates(rec, codec)[0]!;
      if (codecs.includes(codec))
        put(config.encodedDir, relative(config.encodedDir, path));
      return path;
    });
    const ts = put(config.rawDir, `番組${id}.m2ts`);
    orm()
      .insert(recordings)
      .values({
        ...rec,
        service_id: 1,
        name: rec.series,
        end_at: rec.start_at,
        finished_at: rec.start_at,
        library_path: av1,
        alt_path: h264,
        ts_path: ts,
        created_at: 0,
        updated_at: 0,
      })
      .run();
    return { av1: av1!, h264: h264!, ts };
  }
  const rowOf = (id: number) =>
    orm()
      .select({
        lib: recordings.library_path,
        alt: recordings.alt_path,
        deleted: recordings.deleted_at,
        error: recordings.error,
        reason: recordings.deleted_reason,
      })
      .from(recordings)
      .where(eq(recordings.id, id))
      .get()!;

  /*
   * **保存先に 1 本も見つからない回は、行を書き換えない。** NAS に置いた録画を、NAS の資格情報を持たない
   * ユーザー (Windows の SYSTEM) で動かした denpa が照合すると、全部が消えたように見える。
   * 削除済みに倒すと一覧から全部消え、手元の元の TS まで消していた
   */
  test("保存先に 1 本も見つからない回は、削除済みにせず元の TS も残す", async () => {
    fresh();
    const one = placedRecording(21, []);
    placedRecording(22, []);
    const result = await reconcile();
    expect(result.unreachable).toBe(true);
    expect(result.removed).toBe(0);
    expect(rowOf(21).deleted).toBeNull();
    expect(rowOf(22).deleted).toBeNull();
    expect(existsSync(one.ts)).toBe(true);
  });

  test("1 本でも見つかれば、消えたものは削除済みにする。元の TS があれば消さずに残す", async () => {
    fresh();
    placedRecording(21, ["av1"]);
    rmSync(placedRecording(22, []).ts);
    const kept = placedRecording(23, []);
    const result = await reconcile();
    expect(result).toMatchObject({
      unreachable: false,
      removed: 1,
      emptied: 1,
    });
    expect(rowOf(21).deleted).toBeNull();
    expect(rowOf(22).deleted).not.toBeNull();
    expect(rowOf(23)).toMatchObject({ lib: null, deleted: null });
    expect(existsSync(kept.ts)).toBe(true);
    expect(
      orm()
        .select({ size: recordings.ts_size })
        .from(recordings)
        .where(eq(recordings.id, 23))
        .get()!.size,
    ).toBe(statSync(kept.ts).size);
  });

  test("録画が 1 本だけなら、外から消したものとして削除済みにする", async () => {
    fresh();
    rmSync(placedRecording(21, []).ts);
    const result = await reconcile();
    expect(result.unreachable).toBe(false);
    expect(result.removed).toBe(1);
  });

  test("保存先そのものが開けなければ、1 本だけでも削除済みにしない", async () => {
    fresh();
    placedRecording(21, []);
    rmSync(config.encodedDir, { recursive: true });
    const result = await reconcile();
    expect(result.unreachable).toBe(true);
    expect(rowOf(21).deleted).toBeNull();
  });

  /*
   * **照合は保存先の応答を待つ間に、ほかの処理を進める** (待つ間もライブを止めないため)。その間に置かれたファイルと
   * 書き換わった行を、待つ前に見た結果で消さない
   */
  test("照合している間に同じ名前で置き直されたら、削除済みにしない", async () => {
    fresh();
    placedRecording(21, ["av1"]);
    const again = placedRecording(22, []);
    const result = reconcile();
    put(config.encodedDir, relative(config.encodedDir, again.av1));
    expect((await result).removed).toBe(0);
    expect(rowOf(22).deleted).toBeNull();
    expect(existsSync(again.av1)).toBe(true);
    expect(existsSync(again.ts)).toBe(true);
  });

  test("照合している間に行が書き換わったら、その回は手を付けない", async () => {
    fresh();
    placedRecording(21, ["av1"]);
    const moved = placedRecording(22, []);
    const next = put(config.encodedDir, "番組22/置き直し.mkv");
    const result = reconcile();
    // 照合が行を読み終えて、ファイルを確かめている間に書き換える
    await new Promise((resolve) => setImmediate(resolve));
    orm()
      .update(recordings)
      .set({ library_path: next, updated_at: now })
      .where(eq(recordings.id, 22))
      .run();
    expect((await result).removed).toBe(0);
    expect(rowOf(22)).toMatchObject({ lib: next, deleted: null });
    expect(existsSync(moved.ts)).toBe(true);
  });

  test("在るかを読めなかった録画は、削除済みにしない", async () => {
    fresh();
    placedRecording(21, ["av1", "h264"]);
    const { av1, ts } = placedRecording(22, ["h264"]);
    // 自分を指すリンクは、無い (ENOENT) のではなく読めない (ELOOP)
    symlinkSync(av1, av1);
    expect((await reconcile()).removed).toBe(0);
    expect(rowOf(22)).toMatchObject({ lib: av1, deleted: null });
    expect(existsSync(ts)).toBe(true);
  });

  test("走っている間に呼ばれたら、終わってからもう 1 回走らせる", async () => {
    fresh();
    placedRecording(21, ["av1"]);
    const { av1, ts } = placedRecording(22, ["av1"]);
    rmSync(ts);
    const first = reconcile();
    const second = reconcile();
    expect(reconcile()).toBe(second);
    await first;
    rmSync(av1);
    expect((await second).removed).toBe(1);
    expect(rowOf(22).deleted).not.toBeNull();
  });

  /*
   * **削除済みにした録画のファイルが置き場に戻れば、行を戻す。** 上の決まりより前の照合が削除済みにした録画は、
   * 行が消える (2 週間) までに保存先に繋がれば一覧に戻る
   */
  test("削除済みにした録画のファイルが置き場で見つかれば、行を戻す", async () => {
    fresh();
    const { av1, h264 } = placedRecording(23, ["av1", "h264"]);
    orm()
      .update(recordings)
      .set({
        deleted_at: now,
        library_path: null,
        alt_path: null,
        ts_path: null,
        deleted_reason: "保存先から消えていました",
      })
      .where(eq(recordings.id, 23))
      .run();

    const result = await reconcile();
    expect(result.restored).toBe(1);
    expect(rowOf(23)).toEqual({
      lib: av1,
      alt: h264,
      deleted: null,
      error: null,
      reason: null,
    });
    expect((await reconcile()).restored).toBe(0);
  });

  test("H.264 だけ残っていれば、それを主にして戻す", async () => {
    fresh();
    const { h264 } = placedRecording(24, ["h264"]);
    orm()
      .update(recordings)
      .set({
        deleted_at: now,
        library_path: null,
        alt_path: null,
        deleted_reason: "保存先から消えていました",
      })
      .where(eq(recordings.id, 24))
      .run();
    expect((await reconcile()).restored).toBe(1);
    expect(rowOf(24)).toMatchObject({ lib: h264, alt: null, deleted: null });
  });

  test("画面から消した録画は、行が指していないファイルが残っていても戻さない", async () => {
    fresh();
    const { h264 } = placedRecording(25, ["av1", "h264"]);
    orm()
      .update(recordings)
      .set({ alt_path: null })
      .where(eq(recordings.id, 25))
      .run();
    const row = orm()
      .select()
      .from(recordings)
      .where(eq(recordings.id, 25))
      .get()!;
    expect(removeRecording(row, "削除")).toBeNull();
    expect(existsSync(h264)).toBe(true);
    expect((await reconcile()).restored).toBe(0);
    expect(rowOf(25).deleted).not.toBeNull();
  });

  test("エンコードのジョブが走っている間は、消した録画の置いたばかりの動画を見つけても戻さない", async () => {
    fresh();
    const { av1 } = placedRecording(27, ["av1"]);
    orm()
      .update(recordings)
      .set({
        deleted_at: now,
        library_path: null,
        alt_path: null,
        deleted_reason: "保存先から消えていました",
      })
      .where(eq(recordings.id, 27))
      .run();
    orm().delete(encodeJobs).run();
    orm()
      .insert(encodeJobs)
      .values({ id: 27, recording_id: 27, state: "running", created_at: now })
      .run();
    try {
      expect((await reconcile()).restored).toBe(0);
      expect(rowOf(27).deleted).not.toBeNull();
      expect(existsSync(av1)).toBe(true);
    } finally {
      orm().delete(encodeJobs).run();
    }
  });

  test("裏で消している途中に落ちて残ったものは、同じ名前の動画があっても消し、録画は戻さない", async () => {
    fresh();
    const { av1 } = placedRecording(26, ["av1"]);
    // 消す前に落ちたのと同じ: 名前だけ変わり、行は削除済み
    writeFileSync(`${av1}.deleting`, "前の録画");
    const left = await reconcile();
    await removalsDone();
    expect(left.swept).toBe(1);
    expect(existsSync(`${av1}.deleting`)).toBe(false);
    expect(existsSync(av1)).toBe(true);

    renameSync(av1, `${av1}.deleting`);
    orm()
      .update(recordings)
      .set({
        deleted_at: now,
        library_path: null,
        deleted_reason: "保存先から消えていました",
      })
      .where(eq(recordings.id, 26))
      .run();
    expect((await reconcile()).restored).toBe(0);
    await removalsDone();
    expect(existsSync(`${av1}.deleting`)).toBe(false);
  });

  /*
   * **失敗した録画も照合を通る。** 途中まで録れた TS を再エンコードすると保存先に置かれ、外から消されれば削除済みになる。
   * 失敗の理由は消しても戻しても残り、削除の理由だけが付いて外れる
   */
  test("失敗した録画は、削除済みにしても戻しても失敗の理由が残る", async () => {
    fresh();
    const { av1, h264, ts } = placedRecording(26, ["av1", "h264"]);
    rmSync(ts);
    orm()
      .update(recordings)
      .set({ error: "チューナーが切れました" })
      .where(eq(recordings.id, 26))
      .run();
    const moved = join(dirname(config.encodedDir), "退けた26.mkv");
    renameSync(av1, moved);
    rmSync(h264);
    expect((await reconcile()).removed).toBe(1);
    expect(rowOf(26)).toMatchObject({
      lib: null,
      error: "チューナーが切れました",
      reason: "保存先から消えていました",
    });
    // 消したときに空のフォルダも片付けているので、作り直して戻す
    mkdirSync(dirname(av1), { recursive: true });
    renameSync(moved, av1);
    expect((await reconcile()).restored).toBe(1);
    expect(rowOf(26)).toMatchObject({
      lib: av1,
      deleted: null,
      error: "チューナーが切れました",
      reason: null,
    });
  });

  /*
   * **照合は、保存先を選んでいても (`library.json` がある)、いなくてもファイルを消さない。** 選んでいるときは、HDD を丸ごと写した
   * 古い写しが同じ場所に付いて目印ファイルで繋がったと判定されることもある。そのときも `RAW_DIR` に残した元の TS を消さない
   */
  describe("保存先を選んでいるとき", () => {
    const ID = "0123456789abcdef0123456789abcdef";
    /** `library.json` を書いて読み直す。`marker` が真なら保存先に目印ファイルも置く */
    function choose(
      marker: boolean,
      extra: Record<string, unknown> = {},
    ): void {
      writeFileSync(
        libraryFile(),
        JSON.stringify({ path: config.encodedDir, id: ID, ...extra }),
      );
      if (marker) writeFileSync(join(config.encodedDir, markerName(ID)), "");
      loadLibrary("win32");
    }
    afterEach(() => {
      rmSync(libraryFile(), { force: true });
      loadLibrary("win32");
    });

    test("元の TS を残した録画は、列を空にして残す。TS は消さない", async () => {
      fresh();
      placedRecording(31, ["av1"]);
      const kept = placedRecording(32, []);
      choose(true);
      const result = await reconcile();
      expect(result).toMatchObject({ removed: 0, emptied: 1, skipped: false });
      expect(rowOf(32)).toMatchObject({ lib: null, alt: null, deleted: null });
      expect(existsSync(kept.ts)).toBe(true);
    });

    test("元の TS の無い録画は削除済みにし、写し戻せば戻す", async () => {
      fresh();
      placedRecording(33, ["av1"]);
      const gone = placedRecording(34, ["av1", "h264"]);
      rmSync(gone.ts);
      // 保存先の外へ移しておく (中に置くと、照合が元の動画の無い付属ファイルとして片付ける)
      const moved = join(dirname(config.encodedDir), "退けた.mkv");
      renameSync(gone.av1, moved);
      rmSync(gone.h264);
      choose(true);
      expect(await reconcile()).toMatchObject({ removed: 1, emptied: 0 });
      expect(rowOf(34)).toMatchObject({
        lib: null,
        error: null,
        reason: "保存先から消えていました",
      });
      expect(rowOf(34).deleted).not.toBeNull();
      renameSync(moved, gone.av1);
      expect((await reconcile()).restored).toBe(1);
      expect(rowOf(34)).toMatchObject({
        lib: gone.av1,
        deleted: null,
        error: null,
        reason: null,
      });
    });

    test("目印ファイルが無ければ、何もしない (戻す・片付けるも)", async () => {
      fresh();
      placedRecording(35, ["av1"]);
      const kept = placedRecording(36, []);
      const leftover = put(config.encodedDir, "きえた.m2ts.chapters.txt");
      choose(false);
      expect(await reconcile()).toMatchObject({
        checked: 0,
        skipped: true,
        unreachable: true,
        swept: 0,
      });
      expect(rowOf(36).lib).not.toBeNull();
      expect(existsSync(kept.ts)).toBe(true);
      expect(existsSync(leftover)).toBe(true);
    });

    test("移さずに切り替えたあと (`detach` がある間) は、目印ファイルがあっても何もしない", async () => {
      fresh();
      placedRecording(37, []);
      placedRecording(38, ["av1"]);
      choose(true, { detach: "/old" });
      expect((await reconcile()).skipped).toBe(true);
      expect(rowOf(37).lib).not.toBeNull();
    });

    test("2 本以上ある録画が 1 本も見つからない回は、今までどおり行を書き換えない", async () => {
      fresh();
      placedRecording(39, []);
      placedRecording(40, []);
      choose(true);
      expect(await reconcile()).toMatchObject({
        unreachable: true,
        skipped: false,
        removed: 0,
        emptied: 0,
      });
      expect(rowOf(39).lib).not.toBeNull();
    });

    test("Docker・Linux でも、エンコードしたものが消えた録画の元の TS は消さず、元の TS だけで残す", async () => {
      fresh();
      placedRecording(41, ["av1"]);
      const gone = placedRecording(42, []);
      writeFileSync(
        libraryFile(),
        JSON.stringify({ path: config.encodedDir, id: ID }),
      );
      loadLibrary("linux");
      expect(await reconcile()).toMatchObject({ removed: 0, emptied: 1 });
      expect(existsSync(gone.ts)).toBe(true);
      expect(rowOf(42)).toMatchObject({ lib: null, deleted: null });
    });

    test("繋がらない間は、保存先にファイルがある録画を消さない。元の TS だけの録画は消せる", () => {
      fresh();
      placedRecording(43, ["av1"]);
      choose(false);
      const row = (id: number) =>
        orm().select().from(recordings).where(eq(recordings.id, id)).get()!;
      expect(removeRecording(row(43), "手動削除")).toBe(
        `保存先 (${config.encodedDir}) に繋がらないため、削除できません`,
      );
      expect(rowOf(43).deleted).toBeNull();
      orm()
        .update(recordings)
        .set({ library_path: null, alt_path: null })
        .where(eq(recordings.id, 43))
        .run();
      expect(removeRecording(row(43), "手動削除")).toBeNull();
      expect(rowOf(43).deleted).not.toBeNull();
    });

    test("繋がっていれば、保存先にファイルがある録画も消せる", () => {
      fresh();
      const { av1 } = placedRecording(44, ["av1"]);
      choose(true);
      const row = orm()
        .select()
        .from(recordings)
        .where(eq(recordings.id, 44))
        .get()!;
      expect(removeRecording(row, "手動削除")).toBeNull();
      expect(existsSync(av1)).toBe(false);
    });
  });
});

describe("人が消す", () => {
  const insert = (id: number, finished_at: number | null) => {
    orm().delete(recordings).where(eq(recordings.id, id)).run();
    orm()
      .insert(recordings)
      .values({
        id,
        service_id: 1,
        name: "消す録画",
        start_at: now,
        end_at: now + DAY,
        finished_at,
        created_at: now,
        updated_at: now,
      })
      .run();
    return orm().select().from(recordings).where(eq(recordings.id, id)).get()!;
  };
  const deletedAt = (id: number) =>
    orm()
      .select({ at: recordings.deleted_at })
      .from(recordings)
      .where(eq(recordings.id, id))
      .get()!.at;
  /** 消してみて、消したかと、飛んだ通知を返す */
  const remove = (id: number, finishedAt: number | null) => {
    const recording = insert(id, finishedAt);
    const events: string[] = [];
    const stop = subscribe((event) => events.push(event));
    const removed = removeRecording(recording, "手動削除") === null;
    stop();
    return { removed, events };
  };

  test("録画中は消さず、通知もしない", () => {
    expect(remove(20, null)).toEqual({ removed: false, events: [] });
    expect(deletedAt(20)).toBeNull();
  });

  test("録り終えたものは消して、一覧の取り直しを通知する", () => {
    expect(remove(21, now)).toEqual({ removed: true, events: ["recordings"] });
    expect(deletedAt(21)).not.toBeNull();
  });

  test("削除の理由は deleted_reason に書き、失敗の理由 (error) には触らない", () => {
    const reasons = (id: number) =>
      orm()
        .select({
          error: recordings.error,
          reason: recordings.deleted_reason,
        })
        .from(recordings)
        .where(eq(recordings.id, id))
        .get()!;
    remove(22, now);
    expect(reasons(22)).toEqual({ error: null, reason: "手動削除" });
    const failed = insert(23, now);
    orm()
      .update(recordings)
      .set({ error: "チューナーが切れました" })
      .where(eq(recordings.id, 23))
      .run();
    expect(
      removeRecording(
        { ...failed, error: "チューナーが切れました" },
        "手動削除",
      ),
    ).toBeNull();
    expect(reasons(23)).toEqual({
      error: "チューナーが切れました",
      reason: "手動削除",
    });
  });
});

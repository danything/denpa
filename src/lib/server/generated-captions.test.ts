import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";

/**
 * 音声から作った字幕 (`generated-captions.ts`・`asr.ts`)。DB は一時ファイルへ、ffmpeg と denpa-asr は偽物 (sh) に差し替える
 */
const dir = mkdtempSync(join(tmpdir(), "denpa-gencap-"));
const { config } = await import("./config");
const before = { ffmpeg: config.ffmpeg, asr: config.asr };
config.dbPath = join(dir, "denpa.db");
config.encodedDir = join(dir, "encoded");
mkdirSync(config.encodedDir, { recursive: true });

const { orm } = await import("./db");
const {
  captionIndex,
  captionLines,
  encodeJobs,
  generatedCaptions,
  recordings,
} = await import("./schema");
const { captionSnapshot, dropCaptionIndex, writeCaptionIndex } =
  await import("./caption-index");
const { deleteRecordingFiles } = await import("./files");
const { saveSettings } = await import("./settings");
const { searchCaptions } = await import("./search");
const { downloadModel, modelPath, modelReady, transcribe } =
  await import("./asr");
const {
  generatedLines,
  generatedPages,
  nextGenerated,
  pendingGenerated,
  writeGenerated,
} = await import("./generated-captions");

const MIN = 60_000;
const START = Date.UTC(2026, 9, 1, 12);

function add(id: number, extra: Partial<typeof recordings.$inferInsert> = {}) {
  orm()
    .insert(recordings)
    .values({
      id,
      service_id: 1,
      name: `録画 ${id}`,
      start_at: START,
      end_at: START + 30 * MIN,
      record_from: START,
      ts_head: START,
      finished_at: START + 30 * MIN,
      library_path: join(config.encodedDir, `${id}.mkv`),
      created_at: START,
      updated_at: START,
      ...extra,
    })
    .run();
  return row(id);
}

function row(id: number) {
  return orm().select().from(recordings).where(eq(recordings.id, id)).get()!;
}

/** 字幕を読んだ結果を書く。行が無ければ「字幕なし」 */
function read(id: number, texts: string[] = []) {
  expect(
    writeCaptionIndex(captionSnapshot(row(id)), {
      state: "done",
      lines: texts.map((text, i) => ({ at_ms: i * 1000, language: 1, text })),
    }),
  ).toBe(true);
}

const found = (word: string) =>
  searchCaptions(word, { limit: 10 }).rows.map((hit) => hit.id);

function script(name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

afterAll(() => {
  Object.assign(config, before);
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  for (const { id } of orm()
    .select({ id: recordings.id })
    .from(recordings)
    .all())
    dropCaptionIndex(id);
  orm().delete(generatedCaptions).run();
  orm().delete(encodeJobs).run();
  orm().delete(recordings).run();
  saveSettings({ autoCaptions: true });
});

describe("字幕を作る録画", () => {
  test("字幕の無い録画と、引き継いだ .mp4 だけを新しい順に選ぶ", () => {
    add(1);
    read(1);
    add(2);
    read(2, ["放送の字幕"]);
    // まだ字幕を読んでいない
    add(3);
    add(4, { library_path: join(config.encodedDir, "4.mp4") });
    add(5, { deleted_at: START });
    // 放送の字幕を読めた .mp4 は、書かないので選ばない
    add(7, { library_path: join(config.encodedDir, "7.mp4") });
    read(7, ["放送の字幕"]);
    add(6);
    read(6);
    orm()
      .insert(encodeJobs)
      .values({ recording_id: 6, state: "queued", created_at: START })
      .run();
    expect(pendingGenerated()).toBe(2);
    expect(nextGenerated()?.id).toBe(4);
    writeGenerated(4, { state: "empty" });
    expect(nextGenerated()?.id).toBe(1);
  });

  test("失敗したら 6 時間後にもう 1 回だけ試す", () => {
    add(1);
    read(1);
    const later = Date.now() + 7 * 60 * MIN;
    writeGenerated(1, { state: "failed", error: "壊れている" });
    expect(nextGenerated()).toBeUndefined();
    expect(nextGenerated(later)?.id).toBe(1);
    writeGenerated(1, { state: "failed", error: "壊れている" });
    expect(nextGenerated(later)).toBeUndefined();
  });
});

describe("書く", () => {
  test("途中で消した・放送の字幕が見つかった・設定をオフにしたら書かない", () => {
    add(1);
    read(1);
    add(2);
    read(2, ["放送の字幕"]);
    const done = { state: "done", lines: [[0, 1000, "こんにちは"]] } as const;
    const result = {
      ...done,
      lines: [...done.lines] as [number, number, string][],
    };
    expect(writeGenerated(2, result)).toBe(false);
    expect(writeGenerated(9, result)).toBe(false);
    saveSettings({ autoCaptions: false });
    expect(writeGenerated(1, result)).toBe(false);
    saveSettings({ autoCaptions: true });
    expect(writeGenerated(1, result)).toBe(true);
    deleteRecordingFiles(row(1), "消した");
    expect(orm().select().from(generatedCaptions).all()).toEqual([]);
    expect(writeGenerated(1, result)).toBe(false);
  });

  test("字幕で探せる。インデックスを作り直しても入り直し、オフの間は出ない", () => {
    add(1);
    read(1);
    writeGenerated(1, {
      state: "done",
      lines: [[5000, 7000, "渋滞の情報です"]],
    });
    expect(found("渋滞")).toEqual([1]);
    saveSettings({ autoCaptions: false });
    expect(found("渋滞")).toEqual([]);
    saveSettings({ autoCaptions: true });
    dropCaptionIndex(1);
    expect(found("渋滞")).toEqual([]);
    read(1);
    expect(found("渋滞")).toEqual([1]);
    // 放送の字幕が後から読めたら、そちらに替える
    read(1, ["天気の情報です"]);
    expect(found("渋滞")).toEqual([]);
    expect(found("天気")).toEqual([1]);
    expect(orm().select().from(generatedCaptions).all()).toEqual([]);
    expect(orm().select().from(captionLines).all()).toHaveLength(1);
    expect(orm().select().from(captionIndex).get()?.state).toBe("done");
  });
});

describe("時刻", () => {
  test("前の番組の行を落とし、CM を切った録画から作った時刻を元の TS に直す", () => {
    const recording = {
      start_at: START,
      ts_head: START - MIN,
      record_from: START - MIN,
    };
    const tokens: [number, string][] = [
      [10, "前の番組。"],
      [100, "本編です。"],
    ];
    expect(generatedLines(recording, tokens, null)).toEqual([
      [99_800, 100_800, "本編です。"],
    ]);
    expect(
      generatedLines(recording, tokens, {
        skip: 0,
        kept: [
          { start: 60, end: 120 },
          { start: 180, end: 300 },
        ],
      }).map((line) => line[0]),
    ).toEqual([69_800, 219_800]);
  });

  test("今のファイルの物差しで配り、切った CM の中は落とす", () => {
    const path = join(config.encodedDir, "1.mkv");
    writeFileSync(path, "");
    add(1, {
      library_path: path,
      cm_kept: [
        { start: 60, end: 120 },
        { start: 180, end: 300 },
      ],
    });
    read(1);
    writeGenerated(1, {
      state: "done",
      lines: [
        [70_000, 72_000, "本編"],
        [72_000, 74_000, "本編です。"],
        [118_000, 119_900, "切る前、"],
        [120_100, 122_000, "切った所"],
        [190_000, 193_000, "続き"],
      ],
    });
    const pages = generatedPages(row(1));
    expect(pages?.pages.map((p) => [p.at, p.page.duration])).toEqual([
      [10, 2000],
      [12, 2000],
      [58, 1900],
      [70, 3000],
    ]);
    // 次へ続くものにだけ「➡」を付ける。次が切った CM の中なら付けない
    expect(pages?.pages.map((p) => p.page.runs[0]!.text)).toEqual([
      "本編➡",
      "本編です。",
      "切る前、",
      "続き",
    ]);
    expect(pages?.language?.label).toBe("日本語 (自動生成)");
    saveSettings({ autoCaptions: false });
    expect(generatedPages(row(1))).toBeNull();
  });
});

describe("子プロセス", () => {
  const signal = () => new AbortController().signal;

  test("ffmpeg 2 つと denpa-asr をつなぎ、出た文字を集める", async () => {
    config.ffmpeg = script(
      "ffmpeg",
      'case "$*" in *pipe:0*) cat;; *) printf 12345;; esac',
    );
    config.asr = script(
      "asr",
      'n=$(wc -c); echo "{\\"start\\":0,\\"end\\":1,\\"tokens\\":[[0.5,\\"$n\\"]]}"; echo "{\\"start\\":1,\\"end\\":2,\\"tokens\\":[[1.5,\\"字\\"]]}"',
    );
    const result = await transcribe(["-i", "x"], signal());
    expect(result.kind).toBe("tokens");
    if (result.kind !== "tokens") return;
    expect(result.tokens.map(([at, text]) => [at, text.trim()])).toEqual([
      [0.5, "5"],
      [1.5, "字"],
    ]);
  });

  test("音声が無いのと、失敗したのと、止めたのを見分ける", async () => {
    config.asr = script("asr", "cat > /dev/null");
    config.ffmpeg = script(
      "ffmpeg",
      'case "$*" in *pipe:0*) cat;; *) echo "Stream map matches no streams." >&2; exit 1;; esac',
    );
    expect(await transcribe(["-i", "x"], signal())).toEqual({ kind: "silent" });
    // denpa-asr が先に落ちると ffmpeg も書き込めずに失敗する。理由は denpa-asr のものを出す
    config.ffmpeg = script("ffmpeg", "head -c 1000000 /dev/zero || exit 1");
    config.asr = script("asr", "echo 壊れたモデル >&2; exit 1");
    expect(await transcribe(["-i", "x"], signal())).toMatchObject({
      kind: "failed",
      reason: expect.stringContaining("壊れたモデル"),
    });
    config.asr = script("asr", "exec sleep 30");
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    expect((await transcribe(["-i", "x"], stop.signal)).kind).toBe("failed");
  });
});

describe("モデルの取得", () => {
  const body = new Uint8Array(200_000).fill(7);
  const sha256 = new Bun.CryptoHasher("sha256").update(body).digest("hex");
  const server = Bun.serve({ port: 0, fetch: () => new Response(body) });
  afterAll(() => server.stop(true));
  const model = {
    name: "test",
    url: server.url.href,
    size: body.length,
    sha256,
  };

  test("中身が合えば置く。違えば何も残さない", async () => {
    const bad = { ...model, sha256: "0".repeat(64) };
    const { signal } = new AbortController();
    await expect(downloadModel(signal, () => {}, bad)).rejects.toThrow();
    expect(existsSync(modelPath())).toBe(false);
    let got = 0;
    await downloadModel(signal, (bytes) => (got = bytes), model);
    expect(got).toBe(body.length);
    expect(modelReady(model)).toBe(true);
    expect(existsSync(`${modelPath()}.part`)).toBe(false);
    rmSync(modelPath());
  });

  test("途中で止めたら何も残さない", async () => {
    const stop = new AbortController();
    await expect(
      downloadModel(stop.signal, () => stop.abort(), model),
    ).rejects.toThrow();
    expect(existsSync(modelPath())).toBe(false);
    expect(existsSync(`${modelPath()}.part`)).toBe(false);
  });
});

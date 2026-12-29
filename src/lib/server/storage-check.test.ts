import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 選んだ保存先を確かめる (設定の「録画」の「保存先」)。DB と置き場を一時フォルダへ向け、`library.json` を書いて
 * Windows として読ませる
 */
const { config } = await import("./config");
const root = mkdtempSync(join(tmpdir(), "denpa-check-"));
config.dbPath = join(root, "data", "denpa.db");
mkdirSync(join(root, "data"));
config.rawDir = join(root, "raw");
config.diskLowThreshold = 0;

const { orm } = await import("./db");
const { recordings } = await import("./schema");
const { libraryFile, load, markerName, saveFile } = await import("./storage");
const { checkPath, countFound, marked, volumeViews } =
  await import("./storage-check");

const ID = "0123456789abcdef0123456789abcdef";
const OTHER = "ffffffffffffffffffffffffffffffff";
const MOVE = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const options = { fs: "", unc: false, first: false };

let n = 0;
beforeEach(async () => {
  n++;
  config.encodedDir = join(root, `current${n}`);
  config.defaultEncodedDir = join(root, `first${n}`);
  mkdirSync(config.encodedDir);
  mkdirSync(config.rawDir, { recursive: true });
  orm().delete(recordings).run();
});
afterEach(async () => {
  rmSync(libraryFile(), { force: true });
  load("win32");
});

/** 今の保存先に録画を置き、行も足す */
function recording(id: number, rel: string): void {
  const path = join(config.encodedDir, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "x");
  orm()
    .insert(recordings)
    .values({
      id,
      service_id: 1,
      name: rel,
      start_at: 0,
      end_at: 0,
      finished_at: 0,
      library_path: path,
      created_at: 0,
      updated_at: 0,
    })
    .run();
}

/** 保存先を選んでいる (目印ファイルを置けば繋がっている) */
function chosen(connected: boolean, extra = {}): void {
  saveFile({ path: config.encodedDir, id: ID, ...extra });
  if (connected) writeFileSync(join(config.encodedDir, markerName(ID)), "");
  load("win32");
}

const target = (name: string) => join(root, `${name}${n}`);

describe("選んだ場所を確かめる", async () => {
  test("空の場所へは移せる。移す量と空きを出す", async () => {
    recording(1, "番組/1.mkv");
    const result = await checkPath(target("new"), options);
    expect(result).toMatchObject({ ok: true, kind: "move", bytes: 1 });
    expect(result.message).toContain("に移します");
  });

  test("今の保存先の下にある RAW_DIR は、移す量に数えない", async () => {
    recording(1, "番組/1.mkv");
    const raw = config.rawDir;
    config.rawDir = join(config.encodedDir, "raw");
    mkdirSync(config.rawDir);
    writeFileSync(join(config.rawDir, "a.m2ts"), "x".repeat(100));
    try {
      expect(await checkPath(target("new"), options)).toMatchObject({
        kind: "move",
        bytes: 1,
      });
    } finally {
      config.rawDir = raw;
    }
  });

  test("今の保存先と同じ場所・重なる場所・RAW_DIR と DB の置き場と重なる場所を断る", async () => {
    expect((await checkPath(config.encodedDir, options)).message).toBe(
      "今の保存先です",
    );
    expect(
      (await checkPath(join(config.encodedDir, "下"), options)).message,
    ).toBe("今の保存先と重なる場所には移せません");
    expect(
      (await checkPath(join(config.rawDir, "下"), options)).message,
    ).toContain("と重なる場所には置けません");
    expect((await checkPath(join(root, "data"), options)).ok).toBe(false);
  });

  test("FAT32 を断る", async () => {
    expect(
      (await checkPath(target("fat"), { ...options, fs: "FAT32" })).message,
    ).toContain("FAT32 のディスクには 4 GB を超える録画を置けないため");
  });

  test("空でない場所と、別の denpa の保存先 (中身が目印ファイルだけでも) を断る", async () => {
    const full = target("full");
    mkdirSync(full);
    writeFileSync(join(full, "何か.mkv"), "x");
    writeFileSync(join(full, ".DS_Store"), "");
    expect((await checkPath(full, options)).message).toContain(
      "は空ではありません",
    );
    const other = target("other");
    mkdirSync(other);
    writeFileSync(join(other, markerName(OTHER)), "");
    expect((await checkPath(other, options)).message).toContain(
      "は別の denpa の保存先です",
    );
  });

  test("OS が作るファイルだけなら空とみなす。最初の場所は空でなくても戻せる", async () => {
    const junk = target("junk");
    mkdirSync(junk);
    writeFileSync(join(junk, "Thumbs.db"), "");
    expect((await checkPath(junk, options)).ok).toBe(true);
    mkdirSync(config.defaultEncodedDir);
    writeFileSync(join(config.defaultEncodedDir, "残り.jpg"), "");
    expect(
      (await checkPath(config.defaultEncodedDir, { ...options, first: true }))
        .kind,
    ).toBe("move");
  });

  test("今の保存先に繋がらなければ、移さずに切り替える (2 回押させる)", async () => {
    recording(1, "番組/1.mkv");
    chosen(false);
    const result = await checkPath(target("new"), options);
    expect(result).toMatchObject({
      ok: true,
      kind: "detach",
      needsConfirm: true,
    });
    expect(result.message).toContain("1 本は削除済みになります");
  });

  test("今の保存先に繋がらず、最初の場所に残りのファイルがあっても、移さずに切り替えられる", async () => {
    recording(1, "番組/1.mkv");
    chosen(false);
    mkdirSync(config.defaultEncodedDir);
    writeFileSync(join(config.defaultEncodedDir, "残り.jpg"), "");
    expect(
      (await checkPath(config.defaultEncodedDir, { ...options, first: true }))
        .kind,
    ).toBe("detach");
  });

  test("リンクをたどった先や、目印ファイルのあるフォルダの下が今の保存先の中なら断る", async () => {
    chosen(true);
    const link = target("link");
    symlinkSync(config.encodedDir, link, "dir");
    expect((await checkPath(join(link, "下"), options)).message).toBe(
      "今の保存先と重なる場所には移せません",
    );
    // 別の名前で見える今の保存先 (UNC の名前とアドレスの違いなど) は、目印ファイルで見分ける
    const alias = target("alias");
    mkdirSync(alias);
    writeFileSync(join(alias, markerName(ID)), "");
    expect((await checkPath(join(alias, "下"), options)).message).toBe(
      "今の保存先と重なる場所には移せません",
    );
  });

  test("目印ファイルが消えた別の場所は、録画の半分以上があるときだけ選び直せる", async () => {
    recording(1, "番組/1.mkv");
    recording(2, "番組/2.mkv");
    const lost = target("lost");
    mkdirSync(join(lost, "番組"), { recursive: true });
    writeFileSync(join(lost, "番組", "1.mkv"), "x");
    chosen(false);
    expect(await checkPath(lost, options)).toMatchObject({
      kind: "relink",
      marker: null,
    });
    rmSync(join(lost, "番組", "1.mkv"));
    writeFileSync(join(lost, "番組", "ほか.mkv"), "x");
    expect((await checkPath(lost, options)).message).toContain(
      "は空ではありません",
    );
  });

  test("片付けを終えていない前の保存先は、繋がらないときも選ばせない。移さずに切り替えることは通す", async () => {
    recording(1, "番組/1.mkv");
    const before = config.defaultEncodedDir;
    mkdirSync(join(before, "番組"), { recursive: true });
    writeFileSync(join(before, "番組", "1.mkv"), "x");
    chosen(false, { cleanup: { from: before, fromId: null, stage: "delete" } });
    expect(
      (await checkPath(before, { ...options, first: true })).message,
    ).toContain("の片付けが終わっていません");
    expect((await checkPath(target("new"), options)).kind).toBe("detach");
    // 前の保存先に目印ファイルがあっても、「別の denpa」より先に片付けの文言を出す
    writeFileSync(join(before, markerName(OTHER)), "");
    chosen(false, { cleanup: { from: before, fromId: OTHER, stage: "sync" } });
    expect((await checkPath(before, options)).message).toContain(
      "の片付けが終わっていません",
    );
    // 付き直した保存先は、片付けの途中でも選び直せる
    const moved = target("moved");
    mkdirSync(join(moved, "番組"), { recursive: true });
    writeFileSync(join(moved, markerName(ID)), "");
    writeFileSync(join(moved, "番組", "1.mkv"), "x");
    expect((await checkPath(moved, options)).kind).toBe("relink");
  });

  test("今の保存先に繋がらず移動が止まっていれば、移す先とほかの空の場所へは移さずに切り替える", async () => {
    recording(1, "番組/1.mkv");
    const to = target("to");
    mkdirSync(to);
    writeFileSync(join(to, markerName(MOVE)), "");
    chosen(false, {
      move: { to, id: MOVE, state: "stopped", reason: null },
    });
    expect(await checkPath(to, options)).toMatchObject({
      kind: "detach",
      marker: "moving",
    });
    expect((await checkPath(target("new"), options)).kind).toBe("detach");
  });

  test("付き直した保存先は、今の保存先が繋がらず、録画の半分以上があるときだけ選び直せる", async () => {
    recording(1, "番組/1.mkv");
    recording(2, "番組/2.mkv");
    const moved = target("moved");
    mkdirSync(join(moved, "番組"), { recursive: true });
    writeFileSync(join(moved, markerName(ID)), "");
    writeFileSync(join(moved, "番組", "1.mkv"), "x");
    chosen(true);
    expect((await checkPath(moved, options)).message).toContain(
      "今の保存先に繋がっているため",
    );
    rmSync(join(config.encodedDir, markerName(ID)));
    expect(await checkPath(moved, options)).toMatchObject({
      ok: true,
      kind: "relink",
      marker: "ours",
    });
    rmSync(join(moved, "番組", "1.mkv"));
    expect((await checkPath(moved, options)).message).toBe(
      `${moved} には、この denpa の録画が 2 本中 0 本しかありません`,
    );
  });

  test("目印ファイルが消えた今の保存先も、同じ場所で選び直せる", async () => {
    recording(1, "番組/1.mkv");
    chosen(false);
    expect(await checkPath(config.encodedDir, options)).toMatchObject({
      ok: true,
      kind: "relink",
      marker: null,
    });
  });

  test("移動の途中と片付けの途中は断る", async () => {
    chosen(true, {
      move: { to: target("x"), id: MOVE, state: "stopped", reason: null },
    });
    expect((await checkPath(target("new"), options)).message).toContain(
      "保存先を移している途中です",
    );
    chosen(true, {
      cleanup: { from: "D:\\denpa", fromId: null, stage: "delete" },
    });
    expect((await checkPath(target("new"), options)).message).toContain(
      "前の保存先 (D:\\denpa) の片付けが終わっていません",
    );
  });

  test("空きが足りなければ断る", async () => {
    recording(1, "番組/1.mkv");
    config.diskLowThreshold = Number.MAX_SAFE_INTEGER / 2;
    try {
      // 同じボリュームなので「ディスク残量わずか」のしきい値も足す
      expect((await checkPath(target("new"), options)).message).toContain(
        "空きが足りません",
      );
    } finally {
      config.diskLowThreshold = 0;
    }
  });
});

describe("一覧の印", async () => {
  test("自分・止まった移動の先・別の denpa・目印ファイルの無い空でないフォルダ・空", async () => {
    recording(1, "番組/1.mkv");
    chosen(true, {
      move: { to: target("x"), id: MOVE, state: "stopped", reason: null },
    });
    const dir = (name: string, ...files: string[]) => {
      const path = target(name);
      mkdirSync(path);
      for (const file of files) writeFileSync(join(path, file), "");
      return path;
    };
    expect(marked(dir("a", markerName(ID)))).toBe("ours");
    expect(marked(dir("b", markerName(MOVE)))).toBe("moving");
    expect(marked(dir("c", markerName(OTHER)))).toBe("other");
    expect(marked(dir("d", "x.mkv"))).toBe("unmarked");
    expect(marked(dir("e"))).toBeNull();
    expect(marked(target("none"))).toBeNull();
    expect(await countFound(config.encodedDir)).toEqual({ found: 1, total: 1 });
  });

  test("保存先になる所がフォルダではなくて読めないボリュームがあっても、ほかのボリュームを並べる", async () => {
    const volume = (name: string) => ({
      volume: name,
      label: name,
      fs: "",
      free: 1,
      total: 2,
      root: target(name),
      reason: null,
    });
    const broken = volume("broken");
    writeFileSync(broken.root, "");
    const fine = volume("fine");
    mkdirSync(fine.root);
    writeFileSync(join(fine.root, "x.mkv"), "");
    const views = await volumeViews([broken, fine]);
    expect(views.map((view) => [view.volume, view.library])).toEqual([
      ["default", null],
      ["broken", null],
      ["fine", "unmarked"],
    ]);
    // 選んだときは理由を付けて断る
    const check = await checkPath(broken.root, options);
    expect(check.ok).toBe(false);
    expect(check.message).toContain("を読めません");
  });
});

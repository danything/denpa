import { afterEach, describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 保存先が外れたことの見つけ方 (`storage-watch.watchStorage`)。**2 回続けて読めなかったときだけ切断を、戻ったら 1 回で復帰を送る。**
 * Webhook は差し替えて、送った種類を数える
 */
const posted: { event: string; text: string }[] = [];
mock.module("./webhook", () => ({
  notify: (payload: { event: string; text: string }) => posted.push(payload),
}));

const { config } = await import("./config");
const root = mkdtempSync(join(tmpdir(), "denpa-storage-watch-"));
config.dbPath = join(root, "data", "denpa.db");
mkdirSync(join(root, "data"));
config.encodedDir = join(root, "library");
mkdirSync(config.encodedDir);

const storage = await import("./storage");
const { libraryFile, load, markerName, reachable, rememberProbe } = storage;
const { look, resetWatchForTest, storageNotice, storageState, watchStorage } =
  await import("./storage-watch");

const ID = "0123456789abcdef0123456789abcdef";
const marker = join(config.encodedDir, markerName(ID));

function choose(): void {
  writeFileSync(
    libraryFile(),
    JSON.stringify({ path: config.encodedDir, id: ID }),
  );
  load("win32");
}

afterEach(() => {
  rmSync(libraryFile(), { force: true });
  rmSync(config.encodedDir, { recursive: true, force: true });
  mkdirSync(config.encodedDir);
  load("win32");
  resetWatchForTest();
  posted.length = 0;
});

describe("繋がっているかを確かめる", () => {
  test("自分の目印ファイルがあれば ok。無くて中身があれば別のディスク、空か開けなければ外れている", async () => {
    expect(await look(config.encodedDir, ID)).toBe("missing");
    writeFileSync(join(config.encodedDir, "Thumbs.db"), "");
    expect(await look(config.encodedDir, ID)).toBe("missing");
    writeFileSync(join(config.encodedDir, "録画.mkv"), "");
    expect(await look(config.encodedDir, ID)).toBe("foreign");
    writeFileSync(marker, "");
    expect(await look(config.encodedDir, ID)).toBe("ok");
    expect(await look(join(root, "無い"), ID)).toBe("missing");
  });

  test("library.json が無ければ、開けるかだけを見る", async () => {
    expect(await look(config.encodedDir, null)).toBe("ok");
    expect(await look(join(root, "無い"), null)).toBe("missing");
  });
});

describe("通知", () => {
  test("2 回続けて読めなかったら 1 度だけ切断を送り、戻ったら復帰を送る", async () => {
    choose();
    writeFileSync(marker, "");
    await watchStorage();
    expect(storageState()).toBe("ok");

    rmSync(marker);
    await watchStorage();
    // 1 回目では知らせない (USB の機材が遅れて見えるとき・回転を止めたディスク)
    expect(posted).toHaveLength(0);
    expect(storageState()).toBe("ok");
    expect(storageNotice()).toBeNull();

    await watchStorage();
    expect(posted.map((p) => p.event)).toEqual(["storage.down"]);
    expect(posted[0]!.text).toBe(
      `保存先 (${config.encodedDir}) に繋がりません。繋がるまで、録画は元の TS のまま残し、エンコードを待ちます`,
    );
    expect(storageState()).toBe("missing");
    expect(storageNotice()).toBe(posted[0]!.text);

    // 外れたままなら送り直さない。別のディスクが付いても、境目はまたいでいない
    await watchStorage();
    writeFileSync(join(config.encodedDir, "別の.mkv"), "");
    await watchStorage();
    expect(posted).toHaveLength(1);
    expect(storageState()).toBe("foreign");

    writeFileSync(marker, "");
    await watchStorage();
    expect(posted.map((p) => p.event)).toEqual(["storage.down", "storage.up"]);
    expect(posted[1]!.text).toBe(
      `保存先 (${config.encodedDir}) に繋がりました。待っていたエンコードを始めます`,
    );
    expect(storageState()).toBe("ok");
  });

  test("間に 1 回読めれば数え直す", async () => {
    choose();
    await watchStorage();
    writeFileSync(marker, "");
    await watchStorage();
    rmSync(marker);
    await watchStorage();
    expect(posted).toHaveLength(0);
  });
});

describe("UNC の保存先", () => {
  test("最後の確認で読めなかった間は、同期で触らずに繋がっていないとみなす", () => {
    const encoded = config.encodedDir;
    config.encodedDir = "\\\\nas\\share\\denpa";
    try {
      writeFileSync(
        libraryFile(),
        JSON.stringify({ path: config.encodedDir, id: ID }),
      );
      load("win32");
      rememberProbe(false);
      expect(reachable()).toBe(false);
    } finally {
      config.encodedDir = encoded;
    }
  });

  test("ローカルのボリュームは、確認の結果を使わずにその場で目印ファイルを見る", () => {
    choose();
    writeFileSync(marker, "");
    rememberProbe(false);
    expect(reachable()).toBe(true);
  });
});

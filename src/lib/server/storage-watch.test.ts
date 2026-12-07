import {
  afterEach,
  describe,
  expect,
  mock,
  setSystemTime,
  test,
} from "bun:test";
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
const {
  INFLIGHT_LIMIT,
  look,
  probe,
  probeForTest,
  resetWatchForTest,
  storageNotice,
  storageState,
  watchStorage,
} = await import("./storage-watch");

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
  setSystemTime();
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

describe("UNC の保存先 (確認の結果だけを使う)", () => {
  test("確認で読めた間は、ファイルシステムに触らずに繋がっているとみなす。まだ確かめていなければ繋がっていない", () => {
    const encoded = config.encodedDir;
    // 無い NAS の名前。読みに行けば偽になる
    config.encodedDir = "\\\\denpa-no-such-nas\\share\\denpa";
    try {
      writeFileSync(
        libraryFile(),
        JSON.stringify({ path: config.encodedDir, id: ID }),
      );
      load("win32");
      rememberProbe(null);
      expect(reachable()).toBe(false);
      rememberProbe(true);
      expect(reachable()).toBe(true);
    } finally {
      config.encodedDir = encoded;
    }
  });
});

describe("library.json が無い denpa", () => {
  test("保存先が無くても、通知も画面の文も出さない", async () => {
    rmSync(config.encodedDir, { recursive: true, force: true });
    await watchStorage();
    await watchStorage();
    expect(posted).toHaveLength(0);
    expect(storageState()).toBe("ok");
    expect(storageNotice()).toBeNull();
  });
});

describe("打ち切りと、終わっていない stat", () => {
  /** 答えない stat (落ちた NAS)。`release` で終わらせる */
  function hanging(): { calls: number; release: () => void } {
    const box = { calls: 0, release: () => {} };
    const done = new Promise<"ok">((resolve) => {
      box.release = () => resolve("ok");
    });
    probeForTest({
      look: () => {
        box.calls += 1;
        return done;
      },
      timeout: 10,
    });
    return box;
  }

  test("答えなければ打ち切って読めなかったことにし、終わるまで次の stat を出さない", async () => {
    choose();
    writeFileSync(marker, "");
    const nas = hanging();
    await watchStorage();
    expect(nas.calls).toBe(1);
    await watchStorage();
    // 2 回目は stat を出さずに読めなかったことにする。2 回続いたので切断を送る
    expect(nas.calls).toBe(1);
    expect(posted.map((p) => p.event)).toEqual(["storage.down"]);
    nas.release();
    await Bun.sleep(0);
    probeForTest(null);
    await watchStorage();
    expect(posted.map((p) => p.event)).toEqual(["storage.down", "storage.up"]);
  });

  test("1 分を過ぎても終わらない stat は捨てて、次の stat を出す", async () => {
    choose();
    const nas = hanging();
    const start = Date.now();
    setSystemTime(start);
    await watchStorage();
    setSystemTime(start + INFLIGHT_LIMIT - 1);
    await watchStorage();
    expect(nas.calls).toBe(1);
    setSystemTime(start + INFLIGHT_LIMIT);
    await watchStorage();
    expect(nas.calls).toBe(2);
    nas.release();
  });

  test("確かめている途中で呼ばれたら、同じ確認を待ち、読めなかった回数を 1 回だけ数える", async () => {
    choose();
    const nas = hanging();
    await Promise.all([watchStorage(), watchStorage()]);
    expect(nas.calls).toBe(1);
    // 1 回だけ数えたので、まだ知らせない
    expect(posted).toHaveLength(0);
    nas.release();
  });

  test("打ち切らずに終わる stat が重なっても、どちらも読めたことにする", async () => {
    let calls = 0;
    probeForTest({
      look: async () => {
        calls += 1;
        await Bun.sleep(5);
        return "ok";
      },
      timeout: 1000,
    });
    const both = await Promise.all([
      probe(config.encodedDir, null),
      probe(config.encodedDir, null),
    ]);
    expect(both).toEqual(["ok", "ok"]);
    expect(calls).toBe(2);
  });

  test("打ち切った stat は、その場所への次の stat だけを止める", async () => {
    const nas = hanging();
    expect(await probe("\\\\nas\\denpa", null)).toBe("missing");
    probeForTest({ look: async () => "ok", timeout: 1000 });
    expect(await probe(config.encodedDir, null)).toBe("ok");
    expect(await probe("\\\\nas\\denpa", null)).toBe("missing");
    nas.release();
  });
});

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 同時に動かす本数 (`transcode.concurrencyView`) が設定と測った値を読むので、DB は一時ファイルへ */
const dir = mkdtempSync(join(tmpdir(), "denpa-diagnostics-"));
const { config } = await import("#lib/server/config.js");
const before = config.dbPath;
config.dbPath = join(dir, "denpa.db");
afterAll(() => {
  config.dbPath = before;
  rmSync(dir, { recursive: true, force: true });
});

const { load } = await import("./diagnostics.server");

describe("「バージョンと環境」と「ログ」の読み込み", () => {
  test("アクセストークンには、ログとエージェントごとのものを返さない", async () => {
    const data = load(new URL("http://denpa.local/settings/general"), {
      token: 1,
    });
    expect(data.agentsError).toContain("アクセストークンでは使えません");
    expect(data.serverLogs).toEqual([]);
    expect(data.faults).toEqual([]);
    // サーバの機材 (CPU・GPU) はエージェントのある場所に繋がらないので返す
    expect(typeof data.environment.cpu).toBe("string");
    expect(typeof data.environment.gpu).toBe("string");
    expect(data.environment.concurrency).toContain("録画のエンコード");
    // 録画の前にスリープから起こすのは Windows と Mac だけ (単体テストは Linux で流す)
    if (process.platform === "linux") expect(data.wake).toBeNull();
    expect(data.hosts).toEqual([]);
    expect(data.agents).toEqual([]);
    expect(await data.agentLogs).toEqual([]);
    expect(await data.agentAbout).toEqual([]);
    expect((await data.tuners).list).toEqual([]);
    const card = await data.card;
    expect(card.readers).toEqual([]);
    expect(card.remote).toBeUndefined();
  });
});

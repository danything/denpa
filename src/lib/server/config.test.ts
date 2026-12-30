import { describe, expect, test } from "bun:test";

import { parseBool, parseNum } from "./config";

describe("環境変数の読み方", () => {
  test("空か空白だけなら既定を使い、前後の空白は落とす", () => {
    expect(parseNum("END_MARGIN", undefined, 5000)).toBe(5000);
    expect(parseNum("END_MARGIN", "", 5000)).toBe(5000);
    expect(parseNum("END_MARGIN", "  ", 5000)).toBe(5000);
    expect(parseNum("END_MARGIN", " 1000 ", 5000)).toBe(1000);
    expect(parseBool("DENPA_AUTOSTART", " ", true)).toBe(true);
  });

  test("読めない数は既定に戻さずに例外を送出する", () => {
    expect(() => parseNum("END_MARGIN", "5s", 5000)).toThrow(
      "END_MARGIN は数で書きます (いまは「5s」)",
    );
  });

  test("SHUTDOWN_WAIT は 0 以上の整数だけを読む (エージェントと同じ)", () => {
    const wait = { min: 0, integer: true };
    expect(parseNum("SHUTDOWN_WAIT", "0", 1, wait)).toBe(0);
    expect(parseNum("SHUTDOWN_WAIT", "60000", 1, wait)).toBe(60000);
    for (const bad of ["-1", "1.5", "6h", "1e3", "0x10"]) {
      expect(() => parseNum("SHUTDOWN_WAIT", bad, 1, wait)).toThrow(
        "SHUTDOWN_WAIT は 0 以上の整数で書きます",
      );
    }
  });

  test("下限より小さい値も読めない値と同じく止める", () => {
    expect(() => parseNum("ENCODE_CONCURRENCY", "0", 2, { min: 1 })).toThrow(
      "ENCODE_CONCURRENCY は 1 以上の数で書きます (いまは「0」)",
    );
    expect(parseNum("START_MARGIN", "0", 10000, { min: 0 })).toBe(0);
    expect(() => parseNum("START_MARGIN", "-1", 10000, { min: 0 })).toThrow(
      "START_MARGIN は 0 以上の数で書きます",
    );
  });

  test("オン/オフは 1・true・0・false だけを読む", () => {
    expect(parseBool("DENPA_AUTOSTART", "1", false)).toBe(true);
    expect(parseBool("DENPA_AUTOSTART", "TRUE", false)).toBe(true);
    expect(parseBool("DENPA_AUTOSTART", "0", true)).toBe(false);
    expect(parseBool("DENPA_AUTOSTART", "false", true)).toBe(false);
    expect(() => parseBool("DENPA_AUTOSTART", "yes", true)).toThrow(
      "DENPA_AUTOSTART に使える値は 1・true・0・false です (いまは「yes」)",
    );
  });
});

test("BML_DNS は、書かなければ公開の DNS、空なら OS の設定どおり", async () => {
  const read = async (value: string | undefined) => {
    const env = { ...process.env };
    delete env["BML_DNS"];
    if (value !== undefined) env["BML_DNS"] = value;
    const script = `
      const { config } = await import(${JSON.stringify(`${import.meta.dir}/config.ts`)});
      console.log("dns=[" + config.bmlDns + "]");
    `;
    const proc = Bun.spawn([process.execPath, "-e", script], {
      env,
      stdout: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    return out;
  };
  expect(await read(undefined)).toContain("dns=[1.1.1.1,8.8.8.8]");
  expect(await read("")).toContain("dns=[]");
});

describe("保存先 (library.json)", () => {
  test("Windows・Mac・Android だけが、library.json の path を保存先にする", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { chosenEncodedDir } = await import("./config");
    const dir = mkdtempSync(join(tmpdir(), "denpa-config-"));
    expect(chosenEncodedDir(dir, "win32")).toBeNull();
    writeFileSync(
      join(dir, "library.json"),
      JSON.stringify({
        path: "E:\\denpa",
        id: "0123456789abcdef0123456789abcdef",
      }),
    );
    expect(chosenEncodedDir(dir, "win32")).toBe("E:\\denpa");
    expect(chosenEncodedDir(dir, "darwin")).toBe("E:\\denpa");
    expect(chosenEncodedDir(dir, "linux")).toBeNull();
  });
});

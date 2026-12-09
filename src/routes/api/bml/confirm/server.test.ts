import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { config } = await import("#lib/server/config.js");
config.dbPath = join(
  mkdtempSync(join(tmpdir(), "denpa-bml-confirm-")),
  "denpa.db",
);
const { GET } = await import("./+server");

/** `error()` が送出した状態コード。断らずに進んだら null */
async function status(dest: string): Promise<number | null> {
  const url = new URL("http://denpa.test/api/bml/confirm?to=");
  try {
    await GET({
      url,
      request: new Request(url, { headers: { "sec-fetch-dest": dest } }),
    } as Parameters<typeof GET>[0]);
    return null;
  } catch (failure) {
    return (failure as { status?: number }).status ?? null;
  }
}

describe("データ放送の疎通確認", () => {
  test("画面の fetch でなければ相手に繋ぐ前に 403。fetch なら宛先を確かめに進む", async () => {
    expect(await status("image")).toBe(403);
    // `to` が空なので、fetch からなら宛先の確認で 400
    expect(await status("empty")).toBe(400);
  });
});

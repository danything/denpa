import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** `POST /api/eew/<秘密>` の返事。秘密が合わなければ本文の大きさに関わらず 404、合えば 413・400・204 */
const dir = mkdtempSync(join(tmpdir(), "denpa-eew-route-"));
const { config } = await import("#lib/server/config.js");
config.dbPath = join(dir, "denpa.db");
config.dataDir = dir;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { issueEewSecret, eewState } = await import("#lib/server/eew.js");
const { POST } = await import("./+server");

const secret = issueEewSecret();

async function call(
  given: string,
  body: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  const url = new URL(`http://denpa.test/api/eew/${given}`);
  return POST({
    params: { secret: given },
    request: new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    }),
  } as never);
}

/** SvelteKit の `error()` は例外を送出する。その状態を読む */
async function status(response: Promise<Response>): Promise<number> {
  try {
    return (await response).status;
  } catch (thrown) {
    return (thrown as { status: number }).status;
  }
}

describe("緊急地震速報を受ける", () => {
  test("秘密が合わなければ、本文が大きくても 404", async () => {
    expect(await status(call("A".repeat(43), "{}"))).toBe(404);
    expect(await status(call("A".repeat(43), "x".repeat(20_000)))).toBe(404);
    expect(await status(call("short", "{}"))).toBe(404);
  });

  test("16 KB を超える本文は 413 (Content-Length が無くても)", async () => {
    const big = JSON.stringify({ text: "x".repeat(17_000) });
    expect(await status(call(secret, big))).toBe(413);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(big));
        controller.close();
      },
    });
    const response = await POST({
      params: { secret },
      request: new Request("http://denpa.test/", {
        method: "POST",
        body: stream,
        // @ts-expect-error Bun は本文がストリームのとき duplex を求める
        duplex: "half",
      }),
    } as never);
    expect(response.status).toBe(413);
  });

  test("JSON でなければ 400、読めたら 204 で最後に受けた時刻を書く", async () => {
    expect(await status(call(secret, "{"))).toBe(400);
    expect(await status(call(secret, '{"text":"テスト"}'))).toBe(204);
    expect(eewState().receivedAt).not.toBeNull();
  });
});

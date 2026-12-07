import { describe, expect, test } from "bun:test";

const { POST } = await import("./+server");

const url = new URL("http://denpa.test/settings/integrations/transfer/storage");

function event(
  locals: { token?: number },
  site: string,
  body: unknown = { volume: "E:" },
): never {
  return {
    locals,
    url,
    request: new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json", "sec-fetch-site": site },
      body: JSON.stringify(body),
    }),
  } as never;
}

describe("別の機械へ移す画面から保存先を選ぶ", () => {
  test("アクセストークンとほかのサイトからは 403", async () => {
    expect((await POST(event({ token: 1 }, "same-origin"))).status).toBe(403);
    expect((await POST(event({}, "cross-site"))).status).toBe(403);
  });

  test("本文の形が違えば 400", async () => {
    for (const body of [
      null,
      [],
      {},
      { volume: 1 },
      { volume: "E:", unc: "\\\\nas\\share" },
    ])
      expect((await POST(event({}, "same-origin", body))).status).toBe(400);
  });

  test("選べない OS (Docker・Linux) では 404", async () => {
    if (process.platform !== "linux") return;
    expect((await POST(event({}, "same-origin"))).status).toBe(404);
  });
});

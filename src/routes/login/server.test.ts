import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { config } = await import("#lib/server/config.js");
const original = { ...config };
config.dbPath = join(mkdtempSync(join(tmpdir(), "denpa-login-")), "denpa.db");
config.oidcIssuer = "https://login.example/tenant/v2.0";
config.oidcClientId = "denpa-test-client";
config.oidcClientSecret = "secret";
const { forget } = await import("#lib/server/oidc.js");
const { GET } = await import("./+server");

const realFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
  Object.assign(config, original);
  forget();
});

describe("ログインを始める", () => {
  test("IdP に繋がらなければ、理由を画面に返し、途中経過の Cookie を置かない", async () => {
    forget();
    globalThis.fetch = (() =>
      Promise.reject(
        new Error("IdP に繋がりません"),
      )) as unknown as typeof fetch;
    const url = new URL("http://denpa.test/login?to=/recordings");
    const placed: string[] = [];
    const res = (await GET({
      url,
      request: new Request(url),
      cookies: { set: (name: string) => placed.push(name) },
    } as unknown as Parameters<typeof GET>[0])) as Response;
    expect(res.status).toBe(502);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).toBe(
      "ログインできませんでした: IdP に繋がりません",
    );
    expect(placed).toEqual([]);
  });
});

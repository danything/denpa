import { describe, expect, mock, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { config } = await import("./lib/server/config");
config.dbPath = join(mkdtempSync(join(tmpdir(), "denpa-hooks-")), "denpa.db");

// 読み込んだだけで番組表の取得やスケジューラを立ち上げないように
mock.module("./lib/server/runtime", () => ({ start: () => {} }));

const { APP_COOKIE, approve, issueAppCookie, issueCode, poll, verifyToken } =
  await import("./lib/server/device-auth");
const { handle } = await import("./hooks.server");

/** ペアリングを済ませてアクセストークンを受け取る */
function pairedToken(): string {
  const at = Date.now();
  const issued = issueCode("居間", "192.0.2.10", at)!;
  approve(issued.userCode, "trusted-network", at);
  const got = poll(issued.deviceCode, at + 10_000);
  return (got as { token: string }).token;
}

function request(
  path: string,
  init: { bearer?: string; cookie?: string } = {},
): Promise<Response> {
  const url = new URL(`http://denpa.test${path}`);
  const headers = new Headers();
  if (init.bearer !== undefined)
    headers.set("authorization", `Bearer ${init.bearer}`);
  const event = {
    url,
    request: new Request(url, { headers }),
    cookies: {
      get: (name: string) => (name === APP_COOKIE ? init.cookie : undefined),
    },
    locals: {},
    getClientAddress: () => "192.0.2.20",
  };
  return handle({
    event,
    resolve: async () => new Response("ok"),
  } as never) as Promise<Response>;
}

describe("ログイン方法が 1 つも無いとき", () => {
  test("前に出したアクセストークンとアプリの Cookie でも 403。素通しの所は通す", async () => {
    const token = pairedToken();
    const owner = verifyToken(token)!;
    const cookie = issueAppCookie(owner.id).value;

    const original = config.trustedNetworks;
    config.trustedNetworks = "10.10.0.0/16";
    try {
      // 設定してある間は通る
      expect((await request("/api/recordings", { bearer: token })).status).toBe(
        200,
      );
      config.trustedNetworks = "";
      expect(config.oidcIssuer).toBe("");

      expect((await request("/api/recordings", { bearer: token })).status).toBe(
        403,
      );
      expect((await request("/api/recordings", { cookie })).status).toBe(403);
      expect((await request("/api/health")).status).toBe(200);
    } finally {
      config.trustedNetworks = original;
    }
  });
});

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 設定の「連携」の「緊急地震速報」。アクセストークンでは触れず、URL は接頭辞を含めて 1 度だけ返す */
const dir = mkdtempSync(join(tmpdir(), "denpa-eew-settings-"));
const { config } = await import("#lib/server/config.js");
config.dbPath = join(dir, "denpa.db");
config.dataDir = dir;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { eewSecretMatches, eewState } = await import("#lib/server/eew.js");
const { actions, load } = await import("./eew.server");

const url = new URL("http://denpa.test/settings/integrations?/issueEew");

function event(locals: { token?: number }, headers: Record<string, string>) {
  return {
    url,
    locals,
    request: new Request(url, { method: "POST", headers }),
  } as never;
}

describe("緊急地震速報の URL", () => {
  test("アクセストークンでは発行・再発行・削除できない", () => {
    for (const action of [
      actions.issueEew,
      actions.reissueEew,
      actions.deleteEew,
    ])
      expect(action(event({ token: 1 }, {}))).toMatchObject({ status: 403 });
    expect(eewState().issued).toBe(false);
  });

  test("Home Assistant の Ingress の下では発行しない", () => {
    expect(
      actions.issueEew(
        event({}, { "x-ingress-path": "/api/hassio_ingress/x" }),
      ),
    ).toMatchObject({ status: 400 });
    expect(
      load(
        new Request(url, {
          headers: { "x-ingress-path": "/api/hassio_ingress/x" },
        }),
      ).eew.ingress,
    ).toBe(true);
  });

  test("URL はリバースプロキシの接頭辞を含めて返し、その秘密が合う", () => {
    const result = actions.issueEew(
      event({}, { "x-forwarded-prefix": "/denpa" }),
    ) as { eewUrl: string };
    const match =
      /^http:\/\/denpa\.test\/denpa\/api\/eew\/([A-Za-z0-9_-]{43})$/.exec(
        result.eewUrl,
      );
    expect(match).not.toBeNull();
    expect(eewSecretMatches(match![1]!)).toBe(true);
    // 発行してあれば「発行」は断る (作り直すのは再発行だけ)
    expect(actions.issueEew(event({}, {}))).toMatchObject({ status: 409 });
    expect(eewSecretMatches(match![1]!)).toBe(true);
    actions.deleteEew(event({}, {}));
    expect(eewState().issued).toBe(false);
  });
});

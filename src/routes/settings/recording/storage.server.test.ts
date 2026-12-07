import { describe, expect, test } from "bun:test";

const { actions } = await import("./+page.server");

describe("保存先を確かめる action", () => {
  test("アクセストークンでは 403。選べない OS (Docker・Linux) では 404", async () => {
    const request = () => new Request("http://denpa.local", { method: "POST" });
    const refused = await actions.storageCheck({
      request: request(),
      locals: { token: 1 },
    } as never);
    expect(refused).toMatchObject({ status: 403 });
    if (process.platform === "linux")
      expect(
        await actions.storageCheck({ request: request(), locals: {} } as never),
      ).toMatchObject({ status: 404 });
  });
});

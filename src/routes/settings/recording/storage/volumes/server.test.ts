import { describe, expect, test } from "bun:test";

const { GET } = await import("./+server");

/** SvelteKit の `error` が送出するものの状態コード */
async function status(run: () => Promise<unknown>): Promise<number> {
  try {
    await run();
    return 200;
  } catch (thrown) {
    return (thrown as { status: number }).status;
  }
}

describe("保存先に選べるボリュームの一覧", () => {
  test("アクセストークンでは 403。選べない OS (Docker・Linux) では 404", async () => {
    expect(await status(() => GET({ locals: { token: 1 } } as never))).toBe(
      403,
    );
    if (process.platform === "linux")
      expect(await status(() => GET({ locals: {} } as never))).toBe(404);
  });
});

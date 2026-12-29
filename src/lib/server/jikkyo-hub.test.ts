import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sql } from "drizzle-orm";

const dir = mkdtempSync(join(tmpdir(), "denpa-jikkyo-hub-"));
const { config } = await import("./config");
config.dbPath = join(dir, "denpa.db");

/** 偽の hub。渡したトークンの数と、呼ばれたときに付いていたトークン */
let issued = 0;
const used: (string | null)[] = [];
const hub = Bun.serve({
  port: 0,
  fetch(request) {
    if (new URL(request.url).pathname === "/jikkyo/tokens")
      return Response.json({ token: `token-${++issued}` }, { status: 201 });
    used.push(request.headers.get("authorization"));
    return new Response("ok");
  },
});
config.hubUrl = `http://127.0.0.1:${hub.port}`;
afterAll(() => {
  void hub.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

const { hubFetch } = await import("./jikkyo-hub");
const { orm } = await import("./db");
const { jikkyoLink } = await import("./schema");

test("受け取ったトークンを DB に書けなければ、持ったまま使い、書けるようになったら書く", async () => {
  orm().run(
    sql`CREATE TRIGGER full BEFORE INSERT ON jikkyo_link BEGIN SELECT RAISE(ABORT, 'full'); END`,
  );
  expect((await hubFetch("/jikkyo/channels")).status).toBe(200);
  expect((await hubFetch("/jikkyo/channels")).status).toBe(200);
  expect(issued).toBe(1);
  orm().run(sql`DROP TRIGGER full`);
  await hubFetch("/jikkyo/channels");
  expect(issued).toBe(1);
  expect(used).toEqual(Array(3).fill("Bearer token-1"));
  expect(orm().select().from(jikkyoLink).get()?.token).toBe("token-1");
});

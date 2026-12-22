import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { config } = await import("#lib/server/config.js");
config.dbPath = join(
  mkdtempSync(join(tmpdir(), "denpa-kakolog-route-")),
  "denpa.db",
);

/** hub の返事。テストごとに替える */
let reply = () => new Response("{}");
let hubCalls = 0;
/** 最後に hub に渡したパス */
let hubPath = "";
mock.module("#lib/server/jikkyo-hub.js", () => ({
  hubFetch: async (path: string) => {
    hubCalls++;
    hubPath = path;
    return reply();
  },
}));

const { orm } = await import("#lib/server/db.js");
const { jikkyoSaves } = await import("#lib/server/schema.js");
const { store } = await import("#lib/server/settings.js");
const { decodeComments, encodeComments, JIKKYO_SAVE_VERSION } =
  await import("#lib/server/jikkyo-save.js");
const { niconicoLive } = await import("#lib/server/niconico-live.js");
const { GET } = await import("./+server");

/** 返事か、`error()` が送出した状態コード */
async function call(from = 0, to = 60_000): Promise<Response | number> {
  const url = new URL(
    `http://denpa.test/api/jikkyo/kakolog?channel=jk1&from=${from}&to=${to}`,
  );
  try {
    return await GET({ url } as Parameters<typeof GET>[0]);
  } catch (failure) {
    return (failure as { status: number }).status;
  }
}

/** 保存を 1 本置く */
function save(opts: {
  id?: number;
  from?: number;
  to?: number;
  kakolog: "pending" | "complete" | "partial";
  official?: [number, number] | null;
  comments: { at: number; text: string; src: string }[];
}): void {
  orm()
    .insert(jikkyoSaves)
    .values({
      recording_id: opts.id ?? 1,
      channel: "jk1",
      from_at: opts.from ?? 0,
      to_at: opts.to ?? 60_000,
      official: opts.official == null ? "none" : "complete",
      official_from: opts.official?.[0] ?? null,
      official_to: opts.official?.[1] ?? null,
      kakolog: opts.kakolog,
      version: JIKKYO_SAVE_VERSION,
      data: encodeComments(opts.comments),
      count: opts.comments.length,
    })
    .run();
}

beforeEach(() => {
  store("jikkyo", "true");
  orm().delete(jikkyoSaves).run();
  hubCalls = 0;
});

describe("録画の実況のコメントの中継", () => {
  test("hub の返事をそのまま返す", async () => {
    reply = () => Response.json({ comments: [], complete: true });
    const res = (await call()) as Response;
    expect(await res.json()).toEqual({ comments: [], complete: true });
  });

  test("hub が JSON でない本文を返したら 503", async () => {
    reply = () => new Response("<html>", { status: 200 });
    expect(await call()).toBe(503);
  });

  test("hub がエラーを返したら 503", async () => {
    reply = () => new Response("", { status: 502 });
    expect(await call()).toBe(503);
  });

  test("世帯の設定がオフなら 403", async () => {
    store("jikkyo", "false");
    expect(await call()).toBe(403);
    expect(hubCalls).toBe(0);
  });
});

describe("保存したコメント", () => {
  test("保存で全部覆われ、過去ログも取りきれていれば hub を呼ばない", async () => {
    save({
      kakolog: "complete",
      comments: [
        { at: 1_000, text: "a", src: "official" },
        { at: 70_000, text: "外", src: "nx" },
      ],
    });
    const res = (await call(0, 30_000)) as Response;
    expect(await res.json()).toEqual({
      comments: [{ at: 1_000, text: "a", src: "official" }],
      complete: true,
    });
    expect(hubCalls).toBe(0);
  });

  test("覆いきれなければ hub から取り、保存した公式のコメントを混ぜる (公式で埋めた区間の nicolive は捨てる)", async () => {
    save({
      to: 30_000,
      kakolog: "complete",
      official: [0, 30_000],
      comments: [{ at: 1_000, text: "公式", src: "official" }],
    });
    reply = () =>
      Response.json({
        comments: [
          { at: 1_000, text: "公式", src: "nicolive" },
          { at: 2_000, text: "hub", src: "hub", id: "h1" },
          { at: 40_000, text: "後", src: "nicolive" },
        ],
        complete: true,
      });
    const res = (await call()) as Response;
    expect(hubCalls).toBe(1);
    expect(await res.json()).toEqual({
      comments: [
        { at: 1_000, text: "公式", src: "official" },
        { at: 2_000, text: "hub", src: "hub", id: "h1" },
        { at: 40_000, text: "後", src: "nicolive" },
      ],
      complete: true,
    });
  });

  test("過去ログを取りきれないまま保存したものは、hub にはその区間まで広げて渡し、取りきれたら書き直す。返すのはリクエストされた区間だけ", async () => {
    // 観る画面は録画の先頭からリクエストする。保存の区間はそれより前から始まる
    save({
      kakolog: "partial",
      official: [0, 60_000],
      comments: [{ at: 1_000, text: "公式", src: "official" }],
    });
    reply = () =>
      Response.json({
        comments: [
          { at: 1_000, text: "公式", src: "nicolive" },
          { at: 3_000, text: "前", src: "nx" },
          { at: 20_000, text: "中", src: "nx" },
          { at: 55_000, text: "後", src: "nx" },
        ],
        complete: true,
      });
    const res = (await call(10_000, 50_000)) as Response;
    expect(hubPath).toBe("/jikkyo/channels/jk1/kakolog?from=0&to=60000");
    expect(await res.json()).toEqual({
      comments: [{ at: 20_000, text: "中", src: "nx" }],
      complete: true,
    });
    const row = orm().select().from(jikkyoSaves).get()!;
    expect(row.kakolog).toBe("complete");
    expect(decodeComments(row.data!)).toEqual([
      { at: 1_000, text: "公式", src: "official" },
      { at: 3_000, text: "前", src: "nx" },
      { at: 20_000, text: "中", src: "nx" },
      { at: 55_000, text: "後", src: "nx" },
    ]);
    // 次は hub を呼ばない
    await call(10_000, 50_000);
    expect(hubCalls).toBe(1);
  });

  test("書き直すとき、前に保存した nicolive は残す (hub は公式のコメントを返さない)", async () => {
    save({
      kakolog: "partial",
      comments: [
        { at: 1_000, text: "取り込み", src: "nicolive" },
        { at: 2_000, text: "NX", src: "nx" },
      ],
    });
    reply = () =>
      Response.json({
        comments: [{ at: 2_000, text: "NX", src: "nx" }],
        complete: true,
      });
    await call();
    const row = orm().select().from(jikkyoSaves).get()!;
    expect(row.kakolog).toBe("complete");
    expect(decodeComments(row.data!)).toEqual([
      { at: 1_000, text: "取り込み", src: "nicolive" },
      { at: 2_000, text: "NX", src: "nx" },
    ]);
  });

  test("書き直せない保存の区間までは広げない", async () => {
    save({ kakolog: "pending", comments: [] });
    reply = () => Response.json({ comments: [], complete: true });
    await call(10_000, 50_000);
    expect(hubPath).toBe("/jikkyo/channels/jk1/kakolog?from=10000&to=50000");
  });

  test("重なる別の保存で公式から読めた区間の nicolive は、保存したものからも捨てる", async () => {
    save({
      id: 1,
      to: 30_000,
      kakolog: "complete",
      official: [0, 30_000],
      comments: [{ at: 1_000, text: "公式", src: "official" }],
    });
    save({
      id: 2,
      kakolog: "complete",
      comments: [
        { at: 1_000, text: "取り込み", src: "nicolive" },
        { at: 40_000, text: "後", src: "nicolive" },
      ],
    });
    const res = (await call()) as Response;
    expect(hubCalls).toBe(0);
    expect(await res.json()).toEqual({
      comments: [
        { at: 1_000, text: "公式", src: "official" },
        { at: 40_000, text: "後", src: "nicolive" },
      ],
      complete: true,
    });
  });

  test("hub が取りきれていなければ書き直さない", async () => {
    save({ kakolog: "partial", comments: [] });
    reply = () => Response.json({ comments: [], complete: false });
    await call();
    expect(orm().select().from(jikkyoSaves).get()!.kakolog).toBe("partial");
  });

  test("hub に届かなければ、保存したものを complete: false で返す", async () => {
    save({
      kakolog: "partial",
      comments: [{ at: 1_000, text: "a", src: "nx" }],
    });
    reply = () => new Response("", { status: 502 });
    const res = (await call()) as Response;
    expect(await res.json()).toEqual({
      comments: [{ at: 1_000, text: "a", src: "nx" }],
      complete: false,
    });
  });
});

describe("公式から保存していない、今の番組の区間", () => {
  test("公式から読めなければ、hub が取りきれていても complete: false で返す (端末が取り直す)", async () => {
    const to = Date.now() - 10 * 60_000;
    const read = spyOn(niconicoLive, "readPast").mockResolvedValue({
      kind: "down",
    });
    try {
      const nx = { at: to - 500, text: "NX", src: "nx" };
      reply = () => Response.json({ comments: [nx], complete: true });
      expect(await ((await call(to - 1_000, to)) as Response).json()).toEqual({
        comments: [nx],
        complete: false,
      });
    } finally {
      read.mockRestore();
    }
  });

  test("公式から読んで混ぜ、同じ区間の nicolive を捨てる。hub に届かなくても返す", async () => {
    const to = Date.now() - 10 * 60_000;
    const from = to - 1_000;
    const read = spyOn(niconicoLive, "readPast").mockResolvedValue({
      kind: "read",
      from,
      to,
      chats: [{ id: "1", at: from + 10, text: "公式", mail: "", own: false }],
      malformed: 0,
      failed: false,
      timedOut: false,
      packed: 0,
      start: false,
    });
    try {
      reply = () =>
        Response.json({
          comments: [
            { at: from + 20, text: "取り込み", src: "nicolive" },
            { at: from + 30, text: "NX", src: "nx" },
          ],
          complete: true,
        });
      const official = { at: from + 10, text: "公式", src: "official" };
      expect(await ((await call(from, to)) as Response).json()).toEqual({
        comments: [official, { at: from + 30, text: "NX", src: "nx" }],
        complete: true,
      });
      reply = () => new Response("", { status: 502 });
      expect(await ((await call(from, to)) as Response).json()).toEqual({
        comments: [official],
        complete: false,
      });
    } finally {
      read.mockRestore();
    }
  });
});

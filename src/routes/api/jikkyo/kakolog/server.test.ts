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
  HUB_TIMEOUT: 25_000,
  hubFetch: async (path: string) => {
    hubCalls++;
    hubPath = path;
    return reply();
  },
}));

const { orm } = await import("#lib/server/db.js");
const { jikkyoSaves } = await import("#lib/server/schema.js");
const { store } = await import("#lib/server/settings.js");
const { decodeComments, encodeComments, hubKakolog, JIKKYO_SAVE_VERSION } =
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
  /** null なら、まだ何も書いていない */
  comments: { at: number; text: string; src: string }[] | null;
  /** 同じ回を流した別の局のコメント */
  others?: { at: number; text: string; src: string; station: string }[];
}): void {
  orm()
    .insert(jikkyoSaves)
    .values({
      recording_id: opts.id ?? 1,
      channel: "jk1",
      from_at: opts.from ?? 0,
      to_at: opts.to ?? 60_000,
      kakolog: opts.kakolog,
      version: JIKKYO_SAVE_VERSION,
      data: opts.comments === null ? null : encodeComments(opts.comments),
      count: opts.comments?.length ?? 0,
      others: opts.others === undefined ? null : encodeComments(opts.others),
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
        { at: 1_000, text: "a", src: "nx" },
        { at: 70_000, text: "外", src: "nx" },
      ],
    });
    const res = (await call(0, 30_000)) as Response;
    expect(await res.json()).toEqual({
      comments: [{ at: 1_000, text: "a", src: "nx" }],
      complete: true,
    });
    expect(hubCalls).toBe(0);
  });

  test("同じ回を流した別の局のコメントを、局名付きで混ぜる。hub に届かなくても返す", async () => {
    const other = { at: 2_000, text: "b", src: "nx", station: "ＢＳ１１" };
    const comments = [{ at: 1_000, text: "a", src: "nx" }];
    save({
      kakolog: "complete",
      comments,
      others: [other, { ...other, at: 40_000 }],
    });
    const res = (await call(0, 30_000)) as Response;
    expect(await res.json()).toEqual({
      comments: [...comments, other],
      complete: true,
    });
    // 覆いきれない区間でも混ざり、hub に届かなくても返る
    reply = () => new Response("", { status: 500 });
    const partial = (await call(0, 90_000)) as Response;
    expect(await partial.json()).toEqual({
      comments: [...comments, other, { ...other, at: 40_000 }],
      complete: false,
    });
  });

  test("覆いきれなければ hub から取り、保存したものを混ぜる", async () => {
    save({
      to: 30_000,
      kakolog: "complete",
      comments: [{ at: 1_000, text: "保存", src: "nx" }],
    });
    reply = () =>
      Response.json({
        comments: [
          { at: 1_000, text: "保存", src: "nx" },
          { at: 2_000, text: "hub", src: "hub", id: "h1" },
        ],
        complete: true,
      });
    const res = (await call()) as Response;
    expect(hubCalls).toBe(1);
    expect(await res.json()).toEqual({
      comments: [
        { at: 1_000, text: "保存", src: "nx" },
        { at: 2_000, text: "hub", src: "hub", id: "h1" },
      ],
      complete: true,
    });
  });

  test.each([
    ["取れたぶんだけを保存した", [{ at: 1_000, text: "前", src: "nx" }]],
    ["まだ何も書いていない", null],
  ])(
    "過去ログを取りきれなかったもの (%s) は、hub にはその区間まで広げて渡し、取りきれたら書き直す。返すのはリクエストされた区間だけ",
    async (_name, comments) => {
      // 観る画面は録画の先頭からリクエストする。保存の区間はそれより前から始まる
      save({ kakolog: "partial", comments });
      const all = [
        { at: 1_000, text: "前", src: "nx" },
        { at: 20_000, text: "中", src: "nx" },
        { at: 55_000, text: "後", src: "nx" },
      ];
      reply = () => Response.json({ comments: all, complete: true });
      const res = (await call(10_000, 50_000)) as Response;
      expect(hubPath).toBe("/jikkyo/channels/jk1/kakolog?from=0&to=60000");
      expect(await res.json()).toEqual({ comments: [all[1]], complete: true });
      const row = orm().select().from(jikkyoSaves).get()!;
      expect(row.kakolog).toBe("complete");
      expect(decodeComments(row.data!)).toEqual(all);
      // 次は hub を呼ばない
      await call(10_000, 50_000);
      expect(hubCalls).toBe(1);
    },
  );

  test("hub が公式から取り込んだコメントを返しても、保存も返却もしない", async () => {
    save({ kakolog: "partial", comments: null });
    const nx = { at: 2_000, text: "NX", src: "nx" };
    reply = () =>
      Response.json({
        comments: [
          { at: 1_000, text: "取り込み", src: "nicolive" },
          nx,
          { at: 3_000, text: "公式", src: "official" },
        ],
        complete: true,
      });
    const res = (await call()) as Response;
    expect(await res.json()).toEqual({ comments: [nx], complete: true });
    expect(
      decodeComments(orm().select().from(jikkyoSaves).get()!.data!),
    ).toEqual([nx]);
    // 録り終えたときの保存も同じ
    expect(await hubKakolog("jk1", 0, 60_000)).toEqual({
      comments: [nx],
      complete: true,
    });
  });

  test("書き直せない保存の区間までは広げない", async () => {
    save({ kakolog: "pending", comments: [] });
    reply = () => Response.json({ comments: [], complete: true });
    await call(10_000, 50_000);
    expect(hubPath).toBe("/jikkyo/channels/jk1/kakolog?from=10000&to=50000");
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

describe("今の番組の区間の公式のコメント", () => {
  test("公式にも書いたものの写しは、前の番組のものだけを返し、保存には残す", async () => {
    // 前の番組 (60 秒の区間は 1970 年) では返す。印は保存しても残る
    const old = { at: 1_000, text: "前の番組", src: "hub", official: true };
    reply = () => Response.json({ comments: [old], complete: true });
    const before = (await ((await call()) as Response).json()) as {
      comments: { text: string }[];
    };
    expect(before.comments.map((c) => c.text)).toEqual(["前の番組"]);
    expect((await hubKakolog("jk1", 0, 60_000)).comments).toEqual([
      { at: 1_000, text: "前の番組", src: "hub", official: true },
    ]);
    expect(
      decodeComments(
        encodeComments([
          { at: 1_000, text: "前の番組", src: "hub", official: true },
        ]),
      ),
    ).toEqual([{ at: 1_000, text: "前の番組", src: "hub", official: true }]);

    // 今の番組の中では返さない (公式から読む)。hub に直接書かれたものは返す
    const now = Date.now();
    const from = now - 1_000;
    reply = () =>
      Response.json({
        comments: [
          { at: now - 500, text: "今の番組", src: "hub", official: true },
          { at: now - 400, text: "hub に書いたもの", src: "hub" },
        ],
        complete: true,
      });
    const after = (await ((await call(from, now)) as Response).json()) as {
      comments: { text: string }[];
    };
    expect(after.comments.map((c) => c.text)).toEqual(["hub に書いたもの"]);
  });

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

  test("公式から読んで混ぜる。保存で覆われていても読み、保存には書かない。hub に届かなくても返す", async () => {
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
      const nx = { at: from + 30, text: "NX", src: "nx" };
      reply = () => Response.json({ comments: [nx], complete: true });
      const official = { at: from + 10, text: "公式", src: "official" };
      expect(await ((await call(from, to)) as Response).json()).toEqual({
        comments: [official, nx],
        complete: true,
      });
      reply = () => new Response("", { status: 502 });
      expect(await ((await call(from, to)) as Response).json()).toEqual({
        comments: [official],
        complete: false,
      });
      hubCalls = 0;
      save({ from, to, kakolog: "complete", comments: [nx] });
      expect(await ((await call(from, to)) as Response).json()).toEqual({
        comments: [official, nx],
        complete: true,
      });
      expect(hubCalls).toBe(0);
      expect(
        decodeComments(orm().select().from(jikkyoSaves).get()!.data!),
      ).toEqual([nx]);
    } finally {
      read.mockRestore();
    }
  });
});

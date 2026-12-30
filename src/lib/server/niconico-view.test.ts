import { describe, expect, test } from "bun:test";

import { programStart } from "../jikkyo/program";
import {
  PAST_DEADLINE,
  type PastChats,
  readPast,
  type ViewDeps,
} from "./niconico-view";

/*
 * view から過去のコメントを遡って読む (`readPast`)。返事はここで組む (本物のサーバには繋がない)
 */

function v(n: number): number[] {
  const out: number[] = [];
  let rest = n;
  while (rest >= 128) {
    out.push((rest % 128) | 0x80);
    rest = Math.floor(rest / 128);
  }
  out.push(rest);
  return out;
}
function vf(no: number, n: number): number[] {
  return [...v(no * 8), ...v(n)];
}
function bf(no: number, body: number[] | string): number[] {
  const bytes =
    typeof body === "string" ? [...new TextEncoder().encode(body)] : body;
  return [...v(no * 8 + 2), ...v(bytes.length), ...bytes];
}
function delimited(body: number[]): number[] {
  return [...v(body.length), ...body];
}
function stamp(at: number): number[] {
  return [...vf(1, Math.floor(at / 1000)), ...vf(2, (at % 1000) * 1_000_000)];
}
function chat(id: string, at: number, text = id): number[] {
  return [
    ...bf(1, [...bf(1, id), ...bf(2, stamp(at))]),
    ...bf(2, bf(1, bf(1, text))),
  ];
}
function seg(uri: string, from: number, until: number): number[] {
  return [...bf(1, stamp(from)), ...bf(2, stamp(until)), ...bf(3, uri)];
}

const T = Date.UTC(2026, 11, 19, 3, 0, 0);
const VIEW = "https://mpn.example/api/view/v4/v1";
const S1 = "https://mpn.example/data/segment/v4/s1";
const P1 = "https://mpn.example/data/segment/v4/p1";
const B1 = "https://mpn.example/data/backward/v4/b1";
const B0 = "https://mpn.example/data/backward/v4/b0";

/** 返事の組。URL (クエリを除く) → 本文と状態 */
type Replies = Record<string, { body?: number[]; status?: number }>;

function standard(opts: { b1Next?: string | null } = {}): Replies {
  const b1Next = opts.b1Next === undefined ? B0 : opts.b1Next;
  return {
    [VIEW]: {
      body: [
        ...delimited(bf(2, [...bf(1, stamp(T - 26_000)), ...bf(2, bf(1, B1))])),
        ...delimited(bf(3, seg(P1, T - 26_000, T - 10_000))),
        ...delimited(bf(1, seg(S1, T - 10_000, T + 6_000))),
        ...delimited(bf(4, vf(1, Math.floor(T / 1000) + 6))),
      ],
    },
    [S1]: {
      body: [
        ...delimited(chat("s-a", T - 5_000)),
        // 区間の後ろ (to より後) は捨てる
        ...delimited(chat("s-late", T + 3_000)),
      ],
    },
    [P1]: { body: delimited(chat("p-a", T - 20_000)) },
    [B1]: {
      body: [
        ...bf(1, chat("b1-a", T - 40_000)),
        ...bf(1, chat("b1-b", T - 60_000)),
        // セグメントと重なったもの。ID で 1 つにする
        ...bf(1, chat("p-a", T - 20_000)),
        ...(b1Next === null ? [] : bf(2, bf(1, b1Next))),
      ],
    },
    [B0]: { body: bf(1, chat("b0-a", T - 120_000)) },
  };
}

function harness(replies: Replies) {
  const asked: string[] = [];
  const deps: ViewDeps = {
    fetch: async (url) => {
      const key = url.split("?")[0]!;
      asked.push(key);
      const reply = replies[key];
      const status = reply?.status ?? (reply === undefined ? 404 : 200);
      return new Response(
        status === 200 ? new Uint8Array(reply?.body ?? []) : null,
        { status },
      );
    },
    now: () => T + 60_000,
    // 試し直しの間 (1〜2 秒) はすぐ、止まったとみなす時間 (30 秒より長い) は来ないものにする
    setTimeout: (run, ms) => (ms < 10_000 ? setTimeout(run, 0) : null),
    clearTimeout: () => {},
  };
  return { deps, asked };
}

/** 読めたもの (view を読めなかったら失敗にする) */
async function readOk(
  ...args: Parameters<typeof readPast>
): Promise<PastChats> {
  const got = await readPast(...args);
  if (got === null) throw new Error("view を読めませんでした");
  return got;
}

describe("過去のコメントを遡って読む", () => {
  test("from まで遡ったら止め、区間の外を捨てる。ID で重なりを除く", async () => {
    const h = harness(standard());
    const got = await readOk(VIEW, null, T - 50_000, T, h.deps);
    expect(got.chats.map((c) => c.id)).toEqual(["b1-a", "p-a", "s-a"]);
    expect(got.from).toBe(T - 50_000);
    expect(got.to).toBe(T);
    expect(got.packed).toBe(1);
    expect(got.start).toBe(false);
    expect(got.failed).toBe(false);
    expect(got.malformed).toBe(0);
    expect(h.asked).not.toContain(B0);
  });

  test("view に at を渡す", async () => {
    const urls: string[] = [];
    const h = harness(standard());
    const fetch = h.deps.fetch;
    h.deps.fetch = (url, init) => {
      urls.push(url);
      return fetch(url, init);
    };
    await readPast(VIEW, null, T - 15_000, T, h.deps);
    expect(urls[0]).toBe(`${VIEW}?at=${T / 1000}`);
  });

  test("区間がセグメントで足りれば、前をまとめたものは読まない", async () => {
    const h = harness(standard());
    const got = await readOk(VIEW, null, T - 15_000, T, h.deps);
    expect(got.chats.map((c) => c.id)).toEqual(["s-a"]);
    expect(h.asked).not.toContain(B1);
  });

  test("番組の始まりまで来たら止め、読めた区間は実際に読んだいちばん古いコメントから", async () => {
    const h = harness(standard({ b1Next: null }));
    const from = programStart(T) - 60 * 60_000;
    const got = await readOk(VIEW, null, from, T, h.deps);
    expect(got.start).toBe(true);
    expect(got.from).toBe(T - 60_000);
    expect(got.failed).toBe(false);
    expect(got.chats.map((c) => c.id)).toEqual(["b1-b", "b1-a", "p-a", "s-a"]);
  });

  test("セグメントを読めなければ、そこで止めて新しい側だけを返す", async () => {
    const replies = standard();
    replies[P1] = { status: 503 };
    const h = harness(replies);
    const got = await readOk(VIEW, null, T - 50_000, T, h.deps);
    expect(got.chats.map((c) => c.id)).toEqual(["s-a"]);
    expect(got.from).toBe(T - 10_000);
    expect(h.asked.filter((u) => u === P1)).toHaveLength(3);
    expect(got.failed).toBe(true);
    expect(h.asked).not.toContain(B1);
  });

  test("コメントの無いまとまりは飛ばして、その前まで遡る", async () => {
    const replies = standard();
    replies[B1] = { body: bf(2, bf(1, B0)) };
    const h = harness(replies);
    const got = await readOk(VIEW, null, T - 100_000, T, h.deps);
    expect(got.chats.map((c) => c.id)).toEqual(["p-a", "s-a"]);
    expect(got.from).toBe(T - 100_000);
    expect(h.asked).toContain(B0);
  });

  test("コメントの無いまとまりが自分を指していたら、1 度だけ読んで止める", async () => {
    const replies = standard();
    replies[B1] = { body: bf(2, bf(1, B1)) };
    const h = harness(replies);
    const got = await readOk(VIEW, null, T - 100_000, T, h.deps);
    expect(got.from).toBe(T - 26_000);
    expect(h.asked.filter((u) => u === B1)).toHaveLength(1);
  });

  test("前をまとめたものを読めなければ、読めたところまで", async () => {
    const replies = standard();
    replies[B0] = { status: 503 };
    const h = harness(replies);
    const got = await readOk(VIEW, null, T - 200_000, T, h.deps);
    expect(got.from).toBe(T - 60_000);
    expect(got.chats.map((c) => c.id)).toEqual(["b1-b", "b1-a", "p-a", "s-a"]);
    expect(got.failed).toBe(true);
  });

  test("いちばん新しいセグメントから読めなければ null (呼ぶ側が試し直す)", async () => {
    const replies = standard();
    replies[S1] = { status: 503 };
    const h = harness(replies);
    expect(await readPast(VIEW, null, T - 50_000, T, h.deps)).toBeNull();
    expect(h.asked).not.toContain(P1);
  });

  test("読み取れないメッセージの数を返す", async () => {
    const replies = standard();
    replies[S1] = {
      body: [
        ...delimited(chat("s-a", T - 5_000)),
        // 長さが中身より長いフィールド
        ...delimited([...v(1 * 8 + 2), 5, 1]),
      ],
    };
    const h = harness(replies);
    const got = await readOk(VIEW, null, T - 15_000, T, h.deps);
    expect(got.chats.map((c) => c.id)).toEqual(["s-a"]);
    expect(got.malformed).toBe(1);
  });

  test("view を読めなければ null (呼ぶ側が試し直す)", async () => {
    for (const status of [403, 503]) {
      const h = harness({ [VIEW]: { status } });
      expect(await readPast(VIEW, null, T - 50_000, T, h.deps)).toBeNull();
    }
  });

  test(`全体で ${PAST_DEADLINE / 60_000} 分を過ぎたら、読めたところまでにする (timedOut。failed は付けない)`, async () => {
    const h = harness(standard());
    let now = T + 60_000;
    h.deps.now = () => now;
    const fetch = h.deps.fetch;
    h.deps.fetch = (url, init) => {
      now += 3 * 60_000;
      return fetch(url, init);
    };
    const got = await readOk(VIEW, null, T - 50_000, T, h.deps);
    expect(got.chats.map((c) => c.id)).toEqual(["s-a"]);
    expect(got.from).toBe(T - 10_000);
    expect(h.asked).not.toContain(P1);
    expect(got.failed).toBe(false);
    expect(got.timedOut).toBe(true);
  });
});

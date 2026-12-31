import { afterEach, expect, test } from "bun:test";

import { StreamReceipt, windowedUrl } from "./stream-window";

const MB = 1024 * 1024;
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** 知らせた合計を順に控える。`statuses` は返す状態 (尽きたら 204) */
function capture(statuses: number[] = []): string[] {
  const told: string[] = [];
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    told.push(`${init.method} ${url.pathname}${url.search}`);
    return new Response(null, { status: statuses.shift() ?? 204 });
  }) as unknown as typeof fetch;
  return told;
}

const url = "http://denpa/api/recordings/1/stream?codec=h264&from=5&window=ab";

test("リクエストごとに違う値を付ける", () => {
  const one = windowedUrl("/stream?codec=h264");
  expect(one).toMatch(/^\/stream\?codec=h264&window=[0-9a-f]{32}$/);
  expect(windowedUrl("/stream?codec=h264")).not.toBe(one);
});

test("2 MB 処理するたびに、同じ URL へ合計を知らせる", async () => {
  const told = capture();
  const receipt = new StreamReceipt(url, new AbortController().signal);
  receipt.take(MB);
  await Bun.sleep(1);
  expect(told).toEqual([]);
  receipt.take(MB);
  receipt.take(3 * MB);
  await Bun.sleep(5);
  expect(told).toEqual([
    `POST /api/recordings/1/stream?window=ab&read=${2 * MB}`,
    `POST /api/recordings/1/stream?window=ab&read=${5 * MB}`,
  ]);
});

test("届かなければ、続きが来なくても送り直す", async () => {
  const told = capture([502]);
  const receipt = new StreamReceipt(url, new AbortController().signal);
  receipt.take(2 * MB);
  await Bun.sleep(1_100);
  expect(told).toHaveLength(2);
});

test("値の無い応答 (端末に保存した録画) と、やめた応答では知らせない", async () => {
  const told = capture();
  new StreamReceipt("", new AbortController().signal).take(9 * MB);
  new StreamReceipt("http://denpa/stream", new AbortController().signal).take(
    9 * MB,
  );
  new StreamReceipt(url, AbortSignal.abort()).take(9 * MB);
  await Bun.sleep(5);
  expect(told).toEqual([]);
});

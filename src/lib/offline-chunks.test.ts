import { describe, expect, test } from "bun:test";

import {
  chunkRanges,
  inFetchOrder,
  stowVideo,
  videoBegun,
} from "./offline-chunks";
import type { PartStore } from "./offline-receive";

const MB = 1024 * 1024;
const video = Uint8Array.from({ length: 1000 }, (_, i) => i % 251);

function memory() {
  const parts: Blob[] = [];
  const store: PartStore = {
    held: async () => ({
      parts: parts.length,
      bytes: parts.reduce((sum, part) => sum + part.size, 0),
    }),
    put: async (index, part) => {
      expect(index).toBe(parts.length);
      parts.push(part);
    },
    clear: async () => {
      parts.length = 0;
    },
  };
  const bytes = async () => new Uint8Array(await new Blob(parts).arrayBuffer());
  return { store, bytes };
}

/** `from` から `end` の手前までの 206。`sent` を渡すと、そこまでで中身が終わる */
function piece(from: number, end: number, sent = end, size = 1000): Response {
  return new Response(new Blob([video.slice(from, sent)]).stream(), {
    status: 206,
    headers: {
      "content-type": "video/x-matroska",
      "content-range": `bytes ${from}-${end - 1}/${size}`,
    },
  });
}

describe("分けて預ける (chunkRanges)", () => {
  test("16 MiB ずつ、最後は末尾まで。続きからも分けられる", () => {
    expect(chunkRanges(0, 34 * MB)).toEqual([
      `bytes=0-${16 * MB - 1}`,
      `bytes=${16 * MB}-${32 * MB - 1}`,
      `bytes=${32 * MB}-${34 * MB - 1}`,
    ]);
    expect(chunkRanges(100, 200)).toEqual(["bytes=100-199"]);
    expect(chunkRanges(200, 200)).toEqual([]);
  });
});

describe("預ける並び (inFetchOrder)", () => {
  test("番号を文字列として比べた順に取り出すと、渡した順になる", () => {
    for (const length of [0, 1, 10, 11, 25, 213]) {
      const given = Array.from({ length }, (_, i) => i);
      const placed = inFetchOrder(given);
      const fetched = [...placed.keys()]
        .map(String)
        .sort()
        .map((key) => placed[Number(key)]);
      expect(fetched).toEqual(given);
    }
  });
});

describe("動画が届き始めたか (videoBegun)", () => {
  const video = 600_000_000;
  const total = video + 4_098;

  test("付属のデータだけが届いたうちは、始まっていない", () => {
    expect(videoBegun(0, total, video)).toBe(false);
    // ヘッダも数えるので、付属のデータの合計を超える (Android の Chrome 133 で実際に止まった値)
    expect(videoBegun(11_755, total, video)).toBe(false);
  });

  test("動画が届けば始まっている", () => {
    expect(videoBegun(16 * 1024 * 1024, total, video)).toBe(true);
    // 小さい動画は、全部届いたとき
    expect(videoBegun(5_000, 5_000, 4_000)).toBe(true);
  });
});

describe("運び終えた動画を移す (stowVideo)", () => {
  test("順番が入れ替わっていても、先頭から 1 本にする", async () => {
    const { store, bytes } = memory();
    const got = await stowVideo(
      [piece(600, 1000), piece(0, 300), piece(300, 600)],
      store,
      1000,
    );
    expect(got).toEqual({
      parts: 3,
      bytes: 1000,
      type: "video/x-matroska",
      whole: true,
    });
    expect(await bytes()).toEqual(video);
  });

  test("間が抜けていたら、その手前まで", async () => {
    const { store } = memory();
    const got = await stowVideo([piece(0, 300), piece(600, 1000)], store, 1000);
    expect(got).toMatchObject({ bytes: 300, whole: false });
  });

  test("前に受け取ったぶんの続きに移す", async () => {
    const { store, bytes } = memory();
    await store.put(0, new Blob([video.slice(0, 450)]));
    const got = await stowVideo([piece(450, 1000)], store, 1000);
    expect(got.whole).toBe(true);
    expect(await bytes()).toEqual(video);
  });

  test("中身が空・途中で終わる返事は、揃ったことにしない", async () => {
    const empty = memory();
    expect(
      await stowVideo([piece(0, 1000, 0)], empty.store, 1000),
    ).toMatchObject({ bytes: 0, whole: false });
    const short = memory();
    expect(
      await stowVideo(
        [piece(0, 300, 200), piece(300, 1000)],
        short.store,
        1000,
      ),
    ).toMatchObject({ bytes: 200, whole: false });
  });

  test("大きさが変わった録画は混ぜない", async () => {
    const { store } = memory();
    const got = await stowVideo([piece(0, 300, 300, 2000)], store, 1000);
    expect(got).toMatchObject({ bytes: 0, whole: false });
  });

  test("分けずに預けた丸ごとの返事も移せる", async () => {
    const { store, bytes } = memory();
    const response = new Response(new Blob([video]).stream(), {
      headers: { "content-length": "1000" },
    });
    expect((await stowVideo([response], store, null)).whole).toBe(true);
    expect(await bytes()).toEqual(video);
  });
});

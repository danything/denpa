import { describe, expect, test } from "bun:test";

import {
  BROADCAST_HEVC_VIDEO,
  BroadcastHevcMemory,
  broadcastHevcPlayable,
  uhdCodec,
  uhdDecodable,
} from "./hevc-4k";
import { BROADCAST_HEVC, broadcastHevc, hevcLevel } from "./live";

/** 8K の局の型 */
const UHD_8K = 'video/mp4; codecs="hvc1.2.4.L183.B0,mp4a.40.2"';

/** **4K の局の放送の HEVC を再生できるか** (`broadcastHevcPlayable`)。MSE と、放送の値を渡した `decodingInfo` の両方で決める */
describe("4K の HEVC を再生できるか", () => {
  const asked: unknown[] = [];
  const probe = (mse: boolean, decode?: boolean | "throw") => ({
    isTypeSupported: (type: string) => mse && type === BROADCAST_HEVC,
    ...(decode === undefined
      ? {}
      : {
          decodingInfo: async (config: unknown) => {
            asked.push(config);
            if (decode === "throw") throw new Error("decodingInfo が失敗した");
            return { supported: decode };
          },
        }),
  });

  test("MSE が受け取れなければ再生できない (decodingInfo は呼ばない)", async () => {
    asked.length = 0;
    expect(await broadcastHevcPlayable(probe(false, true))).toBe(false);
    expect(asked).toHaveLength(0);
  });

  test("受け取れても、放送の値 (2160p・59.94 コマ・HLG・BT.2020) でデコードできなければ再生できない", async () => {
    asked.length = 0;
    expect(await broadcastHevcPlayable(probe(true, false))).toBe(false);
    expect(asked).toEqual([
      { type: "media-source", video: BROADCAST_HEVC_VIDEO },
    ]);
    expect(BROADCAST_HEVC_VIDEO).toMatchObject({
      width: 3840,
      height: 2160,
      transferFunction: "hlg",
      colorGamut: "rec2020",
    });
    expect(await broadcastHevcPlayable(probe(true, true))).toBe(true);
  });

  test("decodingInfo に渡す型は、MSE に渡す型から音声を除いたもの", () => {
    expect(BROADCAST_HEVC.replace(",mp4a.40.2", "")).toBe(
      BROADCAST_HEVC_VIDEO.contentType,
    );
    expect(BROADCAST_HEVC_VIDEO.contentType).not.toContain(",");
  });

  test("decodingInfo が無ければ MSE だけで決め、例外を投げたら再生できないとみなす", async () => {
    expect(await broadcastHevcPlayable(probe(true))).toBe(true);
    expect(await broadcastHevcPlayable(probe(true, "throw"))).toBe(false);
  });
});

describe("8K の局の型", () => {
  test("fMP4 の映像の codec が 4K の型に収まれば 4K の型のまま、超えたら映像の codec を名乗る", () => {
    expect(broadcastHevc(null)).toBe(BROADCAST_HEVC);
    expect(broadcastHevc("hvc1.2.4.L153.B0")).toBe(BROADCAST_HEVC);
    expect(broadcastHevc("hvc1.2.4.L153.90")).toBe(BROADCAST_HEVC);
    expect(broadcastHevc("hvc1.2.4.L30.90")).toBe(BROADCAST_HEVC);
    expect(broadcastHevc("hvc1.2.4.L183.B0")).toBe(UHD_8K);
    expect(broadcastHevc("hvc1.2.4.H183.B0")).toContain("H183");
    expect(broadcastHevc("avc1.640029")).toBe(BROADCAST_HEVC);
    expect(hevcLevel(UHD_8K)).toBe(183);
  });

  test("8K の型は 8K の値 (4320p・100 Mbit/s) で調べる", async () => {
    const asked: unknown[] = [];
    const playable = await broadcastHevcPlayable(
      {
        isTypeSupported: (type) => type === UHD_8K,
        decodingInfo: async (config) => {
          asked.push(config.video);
          return { supported: true };
        },
      },
      UHD_8K,
    );
    expect(playable).toBe(true);
    expect(asked).toEqual([
      {
        ...BROADCAST_HEVC_VIDEO,
        contentType: 'video/mp4; codecs="hvc1.2.4.L183.B0"',
        width: 7680,
        height: 4320,
        bitrate: 100_000_000,
      },
    ]);
  });
});

describe("エンコード済みの 4K の録画", () => {
  test("10 ビットの Level 5 以上の H.265 と AV1 だけを 4K とみなす", () => {
    expect(uhdCodec("hvc1.2.4.L153.90,opus")).toBe("hvc1.2.4.L153.90");
    expect(uhdCodec("av01.0.13M.10,opus")).toBe("av01.0.13M.10");
    // 1080p にエンコードした録画
    expect(uhdCodec("hvc1.1.6.L123.90,opus")).toBeNull();
    expect(uhdCodec("hvc1.2.4.L123.90,opus")).toBeNull();
    expect(uhdCodec("av01.0.09M.08,opus")).toBeNull();
    expect(uhdCodec("av01.0.09M.10,opus")).toBeNull();
    expect(uhdCodec("avc1.640028,opus")).toBeNull();
    expect(uhdCodec("")).toBeNull();
  });

  test("Level 5.0 (4K の 30 コマ) は、30 コマの値で問い合わせる", async () => {
    const asked: number[] = [];
    for (const codec of ["hvc1.2.4.L150.90", "av01.0.12M.10"])
      await uhdDecodable(codec, async ({ video }) => {
        asked.push(video.framerate, video.bitrate);
        return { supported: true };
      });
    expect(asked).toEqual([30000 / 1001, 25_000_000, 30000 / 1001, 25_000_000]);
  });

  test("Level 6 以上 (8K の局の録画) は、H.265 も AV1 も 8K の値で問い合わせる", async () => {
    const asked: number[][] = [];
    for (const codec of ["hvc1.2.4.L183.90", "av01.0.16M.10", "av01.0.17M.10"])
      await uhdDecodable(codec, async ({ video }) => {
        asked.push([video.width, video.height, video.bitrate]);
        return { supported: true };
      });
    expect(asked).toEqual([
      [7680, 4320, 100_000_000],
      [7680, 4320, 100_000_000],
      [7680, 4320, 100_000_000],
    ]);
  });

  test("放送と同じ値で decodingInfo に問い合わせ、答えが無ければ null", async () => {
    const asked: unknown[] = [];
    for (const codec of ["hvc1.2.4.L153.90", "av01.0.13M.10"])
      expect(
        await uhdDecodable(codec, async (config) => {
          asked.push(config);
          return { supported: false };
        }),
      ).toBe(false);
    expect(asked).toEqual(
      ["hvc1.2.4.L153.90", "av01.0.13M.10"].map((codec) => ({
        type: "file",
        video: {
          ...BROADCAST_HEVC_VIDEO,
          contentType: `video/mp4; codecs="${codec}"`,
        },
      })),
    );
    expect(await uhdDecodable("av01.0.13M.10")).toBeNull();
    expect(
      await uhdDecodable("av01.0.13M.10", () =>
        Promise.reject(new Error("decodingInfo が失敗した")),
      ),
    ).toBeNull();
  });
});

/** 4K と 8K の局を行き来したときに、片方の答えをもう片方に使わない (`BroadcastHevcMemory`) */
describe("放送の HEVC を再生できるかの控え", () => {
  test("局ごとに答えの型を覚え、8K をやめても 4K の局は放送のまま選べる", () => {
    const memory = new BroadcastHevcMemory();
    expect(memory.typeOf(null)).toBe(BROADCAST_HEVC);
    expect(memory.can(BROADCAST_HEVC)).toBe(false);
    memory.found(BROADCAST_HEVC, true);
    memory.learn("8k", UHD_8K);
    expect(memory.typeOf("8k")).toBe(UHD_8K);
    expect(memory.typeOf("4k")).toBe(BROADCAST_HEVC);
    // まだ調べていない型は、選びもしないが、断りもしない
    expect(memory.known(UHD_8K)).toBe(false);
    expect(memory.can(UHD_8K)).toBe(false);
    expect(memory.refused(UHD_8K)).toBe(false);
    memory.found(UHD_8K, false);
    expect(memory.refused(UHD_8K)).toBe(true);
    expect(memory.can(BROADCAST_HEVC)).toBe(true);
  });

  test("流して断られた型は、選び直したら試し直す。調べて再生できなかった型は試し直さない", () => {
    const memory = new BroadcastHevcMemory();
    memory.found(BROADCAST_HEVC, true);
    memory.found(UHD_8K, false);
    memory.quit(BROADCAST_HEVC);
    memory.quit(UHD_8K);
    expect(memory.can(BROADCAST_HEVC)).toBe(false);
    expect(memory.refused(BROADCAST_HEVC)).toBe(true);
    memory.retry();
    expect(memory.can(BROADCAST_HEVC)).toBe(true);
    expect(memory.refused(UHD_8K)).toBe(true);
  });
});

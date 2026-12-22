import { describe, expect, test } from "bun:test";

import { codecsFor } from "./live";
import { AV1_VIDEO, av1Refused } from "./mse-playable";

describe("AV1 をデコードできないと答えたか", () => {
  test("decodingInfo の答えで決める", async () => {
    const asked: unknown[] = [];
    const answer = (supported: boolean) => async (config: unknown) => {
      asked.push(config);
      return { supported };
    };
    expect(await av1Refused(answer(false))).toBe(true);
    expect(await av1Refused(answer(true))).toBe(false);
    expect(asked[0]).toEqual({ type: "media-source", video: AV1_VIDEO });
  });

  test("問い合わせられない・失敗したときは、デコードできないとみなさない", async () => {
    expect(await av1Refused(undefined)).toBe(false);
    expect(
      await av1Refused(async () => {
        throw new Error("decodingInfo が失敗した");
      }),
    ).toBe(false);
  });

  test("流すものと同じ codecs で問い合わせる", () => {
    const codecs = /codecs="([^",]+)/.exec(AV1_VIDEO.contentType)?.[1];
    expect(codecsFor("av1")).toContain(codecs ?? "無い");
  });
});

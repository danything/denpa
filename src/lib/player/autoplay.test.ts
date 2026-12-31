import { describe, expect, test } from "bun:test";

import { autoplay, type AutoplayMedia } from "./autoplay";

/** `play()` を呼ばれた順に、そのときの `muted` を残す `<video>`。`allows` が false を返すと断る */
function media(allows: (muted: boolean) => boolean): AutoplayMedia & {
  tried: boolean[];
} {
  const tried: boolean[] = [];
  return {
    muted: false,
    tried,
    play() {
      tried.push(this.muted);
      if (allows(this.muted)) return Promise.resolve();
      return Promise.reject(new DOMException("not allowed", "NotAllowedError"));
    },
  };
}

describe("ライブ・追っかけの自動再生", () => {
  test("通れば、指定した音のまま鳴らす", async () => {
    const video = media(() => true);
    expect(await autoplay(video, false)).toBe("played");
    expect(video.tried).toEqual([false]);
    expect(video.muted).toBe(false);
  });

  test("音を出して断られたら、消音で試し直す", async () => {
    const video = media((muted) => muted);
    expect(await autoplay(video, false)).toBe("muted");
    expect(video.tried).toEqual([false, true]);
    expect(video.muted).toBe(true);
  });

  test("消音でも断られたら refused を返し、消音のままにする (#3432)", async () => {
    const video = media(() => false);
    expect(await autoplay(video, false)).toBe("refused");
    expect(video.tried).toEqual([false, true]);
    expect(video.muted).toBe(true);
  });

  test("消していたら初めから消音で鳴らす。断られれば消音で試し直して refused", async () => {
    const played = media(() => true);
    expect(await autoplay(played, true)).toBe("played");
    expect(played.tried).toEqual([true]);

    const refused = media(() => false);
    expect(await autoplay(refused, true)).toBe("refused");
    expect(refused.tried).toEqual([true, true]);
  });
});

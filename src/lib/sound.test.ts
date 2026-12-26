import { afterEach, describe, expect, test } from "bun:test";

import { playbackSession } from "./sound";

describe("「再生する音」だと Safari に言う (playbackSession)", () => {
  const had = Object.getOwnPropertyDescriptor(navigator, "audioSession");
  afterEach(() => {
    if (had === undefined) Reflect.deleteProperty(navigator, "audioSession");
    else Object.defineProperty(navigator, "audioSession", had);
  });

  test("2 か所で使っていたら、両方がやめるまで戻さない", () => {
    const session = { type: "auto" };
    Object.defineProperty(navigator, "audioSession", {
      configurable: true,
      value: session,
    });
    const engine = {};
    playbackSession(true);
    playbackSession(true, engine);
    expect(session.type).toBe("playback");
    // 同じ側が続けて言っても 1 つに数える
    playbackSession(true, engine);
    playbackSession(false, engine);
    expect(session.type).toBe("playback");
    playbackSession(false);
    expect(session.type).toBe("auto");
  });
});

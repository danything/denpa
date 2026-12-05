import { describe, expect, test } from "bun:test";

import {
  applyChoice,
  HW_AUTO,
  HW_EVERY,
  HW_SOFTWARE,
  type HwUsable,
  manualChoice,
} from "./hw";

/*
 * 設定画面ではコーデックごとにエンコーダを 1 つ選ぶ。持ち方はコーデックごとの選択 (`HwChoice`) で、
 * 書かれていないコーデックは自動 (`manualChoice` が null)
 */
const A: HwUsable = {
  path: "/dev/dri/renderD128",
  vaapi: ["av1", "h264"],
  rkmpp: [],
  nvenc: [],
  qsv: [],
  amf: [],
  videotoolbox: [],
  mediacodec: [],
  v4l2m2m: [],
};
/** AV1 をエンコードできない (Arc より前) */
const B: HwUsable = { ...A, path: "/dev/dri/renderD129", vaapi: ["h264"] };
/** Rockchip MPP (`/dev/mpp_service`)。H.264 だけ */
const R: HwUsable = {
  ...A,
  path: "/dev/mpp_service",
  vaapi: [],
  rkmpp: ["h264"],
};

describe("手で選んだエンコーダ", () => {
  test("書かれていないコーデックは自動", () => {
    expect(manualChoice({}, [A], "av1", true)).toBeNull();
    expect(manualChoice({ h264: A.path }, [A], "av1", true)).toBeNull();
  });

  test("ソフトウェア・デバイス・順番に使うは、そのまま使う", () => {
    expect(manualChoice({ av1: HW_SOFTWARE }, [A], "av1", true)).toBe(
      HW_SOFTWARE,
    );
    expect(manualChoice({ h264: B.path }, [A, B], "h264", true)).toBe(B.path);
    expect(manualChoice({ h264: R.path }, [A, R], "h264", true)).toBe(R.path);
    expect(manualChoice({ h264: HW_EVERY }, [A, B], "h264", true)).toBe(
      HW_EVERY,
    );
  });

  test("選んだデバイスが見えなくなったら自動に戻す", () => {
    expect(manualChoice({ h264: B.path }, [A], "h264", true)).toBeNull();
    // そのコーデックをエンコードできないデバイスも同じ
    expect(manualChoice({ av1: B.path }, [A, B], "av1", true)).toBeNull();
    expect(manualChoice({ av1: HW_EVERY }, [B], "av1", true)).toBeNull();
  });

  test("ソフトウェアの無いコーデック (録画の H.265) のソフトウェアは自動", () => {
    expect(manualChoice({ hevc: HW_SOFTWARE }, [A], "hevc", false)).toBeNull();
  });
});

describe("画面の欄を重ねる", () => {
  test("自動を選ぶとそのコーデックだけ消える", () => {
    expect(
      applyChoice(
        { av1: HW_SOFTWARE, h264: A.path },
        [A],
        "av1",
        HW_AUTO,
        true,
      ),
    ).toEqual({ h264: A.path });
  });

  test("見えているデバイス・ソフトウェア・順番に使うは書く", () => {
    expect(applyChoice({}, [A, B], "h264", B.path, true)).toEqual({
      h264: B.path,
    });
    expect(applyChoice({}, [A, B], "h264", HW_EVERY, true)).toEqual({
      h264: HW_EVERY,
    });
    expect(applyChoice({}, [A], "av1", HW_SOFTWARE, true)).toEqual({
      av1: HW_SOFTWARE,
    });
  });

  test("欄が無い・知らない値は前のまま", () => {
    const before = { av1: A.path };
    expect(applyChoice(before, [A], "av1", null, true)).toBe(before);
    expect(applyChoice(before, [A], "av1", "/dev/dri/renderD200", true)).toBe(
      before,
    );
    // 録画の H.265 にソフトウェアは無い
    expect(applyChoice(before, [A], "hevc", HW_SOFTWARE, false)).toBe(before);
  });

  test("いま見えないデバイスを選んでいれば、自動が来ても消さない", () => {
    const before = { h264: B.path };
    expect(applyChoice(before, [A], "h264", HW_AUTO, true)).toBe(before);
    expect(applyChoice(before, [A, B], "h264", HW_AUTO, true)).toEqual({});
  });
});

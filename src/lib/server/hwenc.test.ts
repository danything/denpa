import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  findDevices,
  findNvidia,
  findV4l2,
  hwArgs,
  hwBitrate,
  hwChain,
  type HwDevice,
  type HwWay,
  type Picture,
  lacksExtradata,
  liveHw,
  liveHwArgs,
  missingAdapter,
  nvencBusy,
  nvencCq,
  parseMediacodecEncoders,
} from "./hwenc";

const A: HwDevice = {
  path: "/dev/dri/renderD128",
  label: "A",
  vaapi: ["h264", "av1"],
  rkmpp: [],
  nvenc: [],
  qsv: [],
  amf: [],
  videotoolbox: [],
  mediacodec: [],
  v4l2m2m: [],
  cqp: [],
  amfTranscoding: [],
  qsvSystem: [],
  bDepth1: [],
  lowPower: [],
  fullPlain: [],
  full: [],
};
const B: HwDevice = {
  path: "/dev/dri/renderD129",
  label: "B",
  vaapi: ["h264"],
  rkmpp: [],
  nvenc: [],
  qsv: [],
  amf: [],
  videotoolbox: [],
  mediacodec: [],
  v4l2m2m: [],
  cqp: [],
  amfTranscoding: [],
  qsvSystem: [],
  bDepth1: [],
  lowPower: [],
  fullPlain: [],
  full: [],
};

describe("GPU の方式の選び方", () => {
  test("AV1 をエンコードできるデバイスだけ", () => {
    expect(hwChain("av1", 0, [A, B])).toEqual([
      { device: A.path, kind: "vaapi" },
    ]);
  });

  test("デバイスはジョブごとに回す。両方エンコードできる H.264 は先頭が入れ替わる", () => {
    const first = hwChain("h264", 0, [A, B]).map((w) => w.device);
    const second = hwChain("h264", 1, [A, B]).map((w) => w.device);
    expect(first).toEqual([A.path, B.path]);
    expect(second).toEqual([B.path, A.path]);
  });

  test("デバイスは最後の段の * で探し、名前順", () => {
    const dir = mkdtempSync(join(tmpdir(), "dri-"));
    for (const name of ["renderD129", "renderD128", "card0"])
      writeFileSync(join(dir, name), "");
    expect(findDevices(`${dir}/renderD*`)).toEqual([
      `${dir}/renderD128`,
      `${dir}/renderD129`,
    ]);
    expect(findDevices("/nonexistent/renderD*")).toEqual([]);
  });
});

describe("VA-API の画質の指定", () => {
  test("H.264 は CQP の qp 24 に、品質寄りの段と B フレームのピラミッドを足す", () => {
    expect(hwArgs({ device: A.path, kind: "vaapi" }, "h264").encoder).toEqual([
      "h264_vaapi",
      "-rc_mode",
      "CQP",
      "-qp",
      "24",
      "-compression_level:v",
      "1",
      "-bf",
      "3",
      "-b_depth",
      "2",
      "-b_qfactor",
      "1.3",
    ]);
  });

  test("AV1 は ICQ 26 に品質寄りの段だけ足す (B フレームと GOP は既定のまま)", () => {
    expect(hwArgs({ device: A.path, kind: "vaapi" }, "av1").encoder).toEqual([
      "av1_vaapi",
      "-rc_mode",
      "ICQ",
      "-global_quality:v",
      "26",
      "-compression_level:v",
      "1",
    ]);
  });

  /*
   * **`-compression_level` は `:v` 付きで。** 付けないと libopus が計算の手間 (complexity) として読み、
   * 10 から 1 に落とす。`-bf 7 -b_depth 3` は A310 で映像が壊れたので、どのコーデックにも出さない
   */
  test("品質寄りの段は映像にだけ効かせ、壊れる深さのピラミッドは出さない", () => {
    for (const way of [
      { device: A.path, kind: "vaapi" },
      { device: A.path, kind: "vaapi", cqp: true },
    ] as const) {
      for (const codec of ["h264", "hevc", "av1"] as const) {
        const args = hwArgs(way, codec).encoder;
        expect(args).not.toContain("-compression_level");
        expect(args).toContain("-compression_level:v");
        expect(args.join(" ")).not.toContain("-bf 7");
        expect(args.join(" ")).not.toContain("-b_depth 3");
      }
    }
  });
});

describe("ICQ を持たないドライバの AV1 (i965・Mesa)", () => {
  const C: HwDevice = {
    ...A,
    path: "/dev/dri/renderD130",
    cqp: ["av1"],
    amfTranscoding: [],
    qsvSystem: [],
    bDepth1: [],
    lowPower: [],
    fullPlain: [],
  };

  test("AV1 が CQP でだけエンコードできた VA-API には印を付けて渡す", () => {
    expect(hwChain("av1", 0, [C])).toEqual([
      { device: C.path, kind: "vaapi", cqp: true },
    ]);
    // CQP に落ちたのは AV1 だけ。H.264 には印を付けない
    expect(hwChain("h264", 0, [C])[0]).toEqual({
      device: C.path,
      kind: "vaapi",
    });
  });

  test("AV1 の CQP は -qp を受けないので -global_quality の 75 で", () => {
    // AV1 の量子化の値は 0〜255。`-qp` はエラーにならずに無視されるので使わない
    expect(
      hwArgs({ device: C.path, kind: "vaapi", cqp: true }, "av1").encoder,
    ).toEqual([
      "av1_vaapi",
      "-rc_mode",
      "CQP",
      "-global_quality:v",
      "75",
      "-compression_level:v",
      "1",
    ]);
    // H.264 は印があってもなくても同じ CQP
    expect(
      hwArgs({ device: C.path, kind: "vaapi", cqp: true }, "h264").encoder,
    ).toEqual(hwArgs({ device: C.path, kind: "vaapi" }, "h264").encoder);
  });
});

describe("ライブを GPU でエンコードする経路", () => {
  const FULL: HwDevice = { ...A, full: ["h264"] };

  test("使えなければソフトウェア", () => {
    expect(liveHw("h264", 0, [])).toBeNull();
  });

  test("デコードから GPU で通せる VA-API を、ほかのデバイスより先に採る", () => {
    // 回す番では B が先頭でも、デコードから GPU で通せる A を採る
    expect(liveHw("h264", 1, [FULL, B])).toEqual({
      way: { device: A.path, kind: "vaapi" },
      full: true,
    });
    // 通せないコーデックは録画と同じ順で、エンコードするところだけ
    expect(liveHw("av1", 0, [FULL])).toEqual({
      way: { device: A.path, kind: "vaapi" },
      full: false,
    });
  });

  test("遅れを作らない引数を足す (B フレームなし・先積みなし)", () => {
    const vaapi = liveHwArgs(
      { way: { device: A.path, kind: "vaapi" }, full: false },
      "h264",
    );
    expect(vaapi.input).toEqual([
      "-init_hw_device",
      `vaapi=va:${A.path}`,
      "-filter_hw_device",
      "va",
    ]);
    expect(vaapi.filter).toEqual(["format=nv12", "hwupload"]);
    // 録画の品質寄りの段とピラミッドは足さず、qp も前のままの 25
    expect(vaapi.encoder.join(" ")).toBe(
      "h264_vaapi -rc_mode CQP -qp 25 -bf 0 -async_depth 1",
    );
    const av1 = liveHwArgs(
      { way: { device: A.path, kind: "vaapi" }, full: false },
      "av1",
    );
    expect(av1.encoder.join(" ")).toBe(
      "av1_vaapi -rc_mode ICQ -global_quality:v 26 -bf 0 -async_depth 1",
    );
    // デコードから GPU のときも同じ
    for (const codec of ["h264", "av1"] as const) {
      const full = liveHwArgs(
        { way: { device: A.path, kind: "vaapi" }, full: true },
        codec,
      ).encoder;
      expect(full).not.toContain("-compression_level:v");
      expect(full).not.toContain("-b_depth");
      expect(full.join(" ")).toContain("-bf 0 -async_depth 1");
    }
  });

  test("デコードから GPU なら、フレームを GPU に置いたままインタレ解除してエンコードする", () => {
    const full = liveHwArgs(
      { way: { device: A.path, kind: "vaapi", cqp: true }, full: true },
      "av1",
    );
    expect(full.input.join(" ")).toBe(
      `-init_hw_device vaapi=va:${A.path} -hwaccel vaapi -hwaccel_output_format vaapi -hwaccel_device va`,
    );
    // CPU のフィルタ (format / hwupload) は挟まない
    expect(full.filter).toEqual(["deinterlace_vaapi=rate=field"]);
    expect(full.encoder.join(" ")).toBe(
      "av1_vaapi -rc_mode CQP -global_quality:v 75 -bf 0 -async_depth 1",
    );
  });
});

describe("Rockchip MPP", () => {
  /** `/dev/mpp_service`。renderD* とは別の行 (ここでは H.264 だけ) */
  const R: HwDevice = {
    path: "/dev/mpp_service",
    label: "mpp_service (Rockchip)",
    vaapi: [],
    rkmpp: ["h264"],
    nvenc: [],
    qsv: [],
    amf: [],
    videotoolbox: [],
    mediacodec: [],
    v4l2m2m: [],
    cqp: [],
    amfTranscoding: [],
    qsvSystem: [],
    bDepth1: [],
    lowPower: [],
    fullPlain: [],
    full: [],
  };

  test("AV1 は受け持たず、ほかの GPU と同じくジョブごとに回す", () => {
    expect(hwChain("av1", 0, [R])).toEqual([]);
    expect(hwChain("h264", 0, [B, R])).toEqual([
      { device: B.path, kind: "vaapi" },
      { device: R.path, kind: "rkmpp" },
    ]);
    expect(hwChain("h264", 1, [B, R])[0]).toEqual({
      device: R.path,
      kind: "rkmpp",
    });
  });

  test("ビットレートは出す高さとコマ数で決まり、高さが測れなければ 1080 の値", () => {
    const hd30 = hwBitrate("h264", { height: 1080, smooth: false });
    const hd60 = hwBitrate("h264", { height: 1080, smooth: true });
    const p720 = hwBitrate("h264", { height: 720, smooth: true });
    const sd60 = hwBitrate("h264", { height: 480, smooth: true });
    expect(hd60).toBeGreaterThan(hd30);
    expect(hd60).toBeGreaterThan(p720);
    expect(p720).toBeGreaterThan(sd60);
    expect(hwBitrate("h264", { height: Number.NaN, smooth: true })).toBe(hd60);
    expect(hwBitrate("h264", { height: Number.NaN, smooth: false })).toBe(hd30);
    // MPP が受ける幅 (1K〜100M bit/s)。外れると MPP はエラーにせず既定の 2 Mbit/s に戻す
    for (const bps of [hd30, hd60, p720, sd60]) {
      expect(bps).toBeGreaterThan(1000);
      expect((bps * 17) / 16).toBeLessThan(100_000_000);
    }
  });

  test("録画は CPU で作ったフレームを nv12 で渡し、AVBR に上限と下限も添える", () => {
    const picture = { height: 1080, smooth: false };
    const bps = hwBitrate("h264", picture);
    const args = hwArgs({ device: R.path, kind: "rkmpp" }, "h264", picture);
    // デバイスは MPP が自分で開く
    expect(args.device).toEqual([]);
    expect(args.filter).toEqual(["format=nv12"]);
    expect(args.encoder).toEqual([
      "h264_rkmpp",
      "-rc",
      "avbr",
      "-b:v",
      String(bps),
      "-maxrate",
      String(Math.round((bps * 17) / 16)),
      "-minrate",
      String(Math.round(bps / 16)),
      "-g",
      "250",
    ]);
  });

  test("ライブは 1080 の 60 コマの値で、MPP が持たない引数 (-async_depth) を渡さない", () => {
    const live = liveHwArgs(
      { way: { device: R.path, kind: "rkmpp" }, full: false },
      "h264",
    );
    expect(live.input).toEqual([]);
    expect(live.filter).toEqual(["format=nv12"]);
    expect(live.encoder.slice(0, 5)).toEqual([
      "h264_rkmpp",
      "-rc",
      "avbr",
      "-b:v",
      String(hwBitrate("h264", { height: 1080, smooth: true })),
    ]);
    expect(live.encoder).not.toContain("-async_depth");
    // -g はライブの側が足す
    expect(live.encoder).not.toContain("-g");
    expect(liveHw("h264", 0, [R])).toEqual({
      way: { device: R.path, kind: "rkmpp" },
      full: false,
    });
  });
});

describe("NVIDIA NVENC", () => {
  /** `/dev/nvidia0` (RTX 40 以降。AV1 も) と `/dev/nvidia1` (それより前。H.264 だけ) */
  const N0: HwDevice = {
    path: "/dev/nvidia0",
    label: "nvidia0 (NVIDIA)",
    vaapi: [],
    rkmpp: [],
    nvenc: ["av1", "h264"],
    qsv: [],
    amf: [],
    videotoolbox: [],
    mediacodec: [],
    v4l2m2m: [],
    gpu: 0,
    cqp: [],
    amfTranscoding: [],
    qsvSystem: [],
    bDepth1: [],
    lowPower: [],
    fullPlain: [],
    full: [],
  };
  const N1: HwDevice = {
    ...N0,
    path: "/dev/nvidia1",
    nvenc: ["h264"],
    qsv: [],
    amf: [],
    videotoolbox: [],
    mediacodec: [],
    v4l2m2m: [],
    gpu: 1,
  };

  test("デバイスファイルは nvidia<番号> だけを番号の順に並べ、その位置を GPU の番号にする", () => {
    const dir = mkdtempSync(join(tmpdir(), "nvidia-"));
    for (const name of [
      "nvidia10",
      "nvidia2",
      "nvidia0",
      "nvidiactl",
      "nvidia-uvm",
      "nvidia-modeset",
    ])
      writeFileSync(join(dir, name), "");
    expect(findNvidia(dir)).toEqual([
      `${dir}/nvidia0`,
      `${dir}/nvidia2`,
      `${dir}/nvidia10`,
    ]);
    expect(findNvidia(join(dir, "無い"))).toEqual([]);
  });

  test("方式に GPU の番号を添え、ほかの GPU と同じくジョブごとに回す", () => {
    expect(hwChain("av1", 0, [N0, N1])).toEqual([
      { device: N0.path, kind: "nvenc", gpu: 0 },
    ]);
    expect(hwChain("h264", 1, [N0, N1])).toEqual([
      { device: N1.path, kind: "nvenc", gpu: 1 },
      { device: N0.path, kind: "nvenc", gpu: 0 },
    ]);
  });

  test("録画は CPU で作ったフレームを nv12 で渡し、画質 (-cq) で指定する", () => {
    const picture = { height: 1080, smooth: true };
    for (const codec of ["av1", "h264", "hevc"] as const) {
      const args = hwArgs(
        { device: N1.path, kind: "nvenc", gpu: 1 },
        codec,
        picture,
      );
      // デバイスは開かない (番号で選ぶ)
      expect(args.device).toEqual([]);
      expect(args.filter).toEqual(["format=nv12"]);
      expect(args.encoder).toEqual([
        `${codec}_nvenc`,
        "-gpu",
        "1",
        "-preset",
        "p4",
        "-rc",
        "vbr",
        "-cq",
        String(nvencCq(codec, picture)),
        "-b:v",
        "0",
        // 1080p の H.265 だけ Level 4.1 Main Tier にする
        ...(codec === "hevc" ? ["-level", "4.1"] : []),
        "-g",
        "250",
      ]);
    }
  });

  test("-level 4.1 は 1080p の H.265 にだけ付く", () => {
    const way = { device: N1.path, kind: "nvenc" as const, gpu: 1 };
    // `-level` の値まで見る (付くかだけでは 4.0 に戻す壊れ方を通過する)
    const level = (codec: "h264" | "hevc" | "av1", picture: Picture) => {
      const args = hwArgs(way, codec, picture).encoder;
      const at = args.indexOf("-level");
      return at === -1 ? undefined : args[at + 1];
    };
    for (const smooth of [false, true]) {
      expect(level("hevc", { height: 1080, smooth })).toBe("4.1");
      // 721 は 720 より上なので付く
      expect(level("hevc", { height: 721, smooth })).toBe("4.1");
      // 720p と 480p は Level 4.0 のまま (20 Mbit/s も 12 Mbit/s も要らない)
      expect(level("hevc", { height: 720, smooth })).toBeUndefined();
      expect(level("hevc", { height: 480, smooth })).toBeUndefined();
      // 高さを読めないときは 1080p として扱う (`nvencCq` と同じ判定)
      expect(level("hevc", { height: Number.NaN, smooth })).toBe("4.1");
      expect(level("hevc", { height: 0, smooth })).toBe("4.1");
      // H.264・AV1 には付けない
      expect(level("h264", { height: 1080, smooth })).toBeUndefined();
      expect(level("av1", { height: 1080, smooth })).toBeUndefined();
    }
  });

  test("NVENC の画質はコーデックとコマ数ごとに変わる", () => {
    const frame = { height: 1080, smooth: false };
    const smooth = { height: 1080, smooth: true };
    // H.265 と AV1 は 60 コマの方が大きい。H.264 は 60 コマでスポーツが外れるため
    // 30 コマと同じ 28 にする (cq29 は uvg-readysetgo60 で VMAF -1.99)
    expect(nvencCq("hevc", smooth)).toBeGreaterThan(nvencCq("hevc", frame));
    expect(nvencCq("av1", smooth)).toBeGreaterThan(nvencCq("av1", frame));
    expect(nvencCq("h264", smooth)).toBe(nvencCq("h264", frame));
    // 値は docs/encode.md の表 (実機で測った値)
    expect(nvencCq("h264", frame)).toBe(28);
    expect(nvencCq("hevc", frame)).toBe(28);
    expect(nvencCq("av1", frame)).toBe(36);
    // 60 コマはコーデックごとに値が違う (H.264 は cq29 でスポーツが外れる)
    expect(nvencCq("h264", smooth)).toBe(28);
    expect(nvencCq("hevc", smooth)).toBe(29);
    expect(nvencCq("av1", smooth)).toBe(37);
  });

  test("720p は H.264・H.265 を 30、AV1 を 38。480p は H.264・H.265 を 26、AV1 を 34", () => {
    // 720p は cq30 で全素材 PASS、cq31 で bbb60-720p が FAIL する (RTX 5090 で測った)
    for (const smooth of [false, true]) {
      // 720p は cq30 で全素材 PASS、480p は cq26 で全素材 PASS
      expect(nvencCq("h264", { height: 720, smooth })).toBe(30);
      expect(nvencCq("hevc", { height: 720, smooth })).toBe(30);
      expect(nvencCq("av1", { height: 720, smooth })).toBe(38);
      expect(nvencCq("h264", { height: 480, smooth })).toBe(26);
      expect(nvencCq("hevc", { height: 480, smooth })).toBe(26);
      expect(nvencCq("av1", { height: 480, smooth })).toBe(34);
      // 境界。721 は 1080p 側、481 は 720p 側 (<= の誤りを落とす)
      expect(nvencCq("hevc", { height: 721, smooth })).toBe(smooth ? 29 : 28);
      expect(nvencCq("hevc", { height: 481, smooth })).toBe(30);
      expect(nvencCq("av1", { height: 721, smooth })).toBe(smooth ? 37 : 36);
      expect(nvencCq("av1", { height: 481, smooth })).toBe(38);
      // 高さを読めないときと 0 以下は 1080p として扱う
      expect(nvencCq("hevc", { height: Number.NaN, smooth })).toBe(
        smooth ? 29 : 28,
      );
      expect(nvencCq("av1", { height: Number.NaN, smooth })).toBe(
        smooth ? 37 : 36,
      );
      expect(nvencCq("h264", { height: 0, smooth })).toBe(28);
    }
  });

  test("AV1 の表は H.264 と別に引くが、測るまでは同じ値", () => {
    for (const picture of [
      { height: 1080, smooth: true },
      { height: 720, smooth: false },
      { height: 480, smooth: true },
    ]) {
      expect(hwBitrate("av1", picture)).toBe(hwBitrate("h264", picture));
    }
  });

  test("ライブは低遅延の NVENC の引数で、-async_depth は渡さない", () => {
    const live = liveHwArgs(
      { way: { device: N0.path, kind: "nvenc", gpu: 0 }, full: false },
      "h264",
    );
    expect(live.input).toEqual([]);
    expect(live.filter).toEqual(["format=nv12"]);
    const line = live.encoder.join(" ");
    expect(line).toStartWith("h264_nvenc -gpu 0 -preset p2 -tune ll -rc vbr");
    expect(line).toContain(
      `-b:v ${hwBitrate("h264", { height: 1080, smooth: true })}`,
    );
    expect(line).toEndWith("-bf 0 -zerolatency 1 -delay 0");
    expect(live.encoder).not.toContain("-async_depth");
    expect(live.encoder).not.toContain("-g");
    // デコードから GPU は VA-API と QSV だけ (NVENC は実機で確かめてから)
    expect(liveHw("h264", 0, [N0])).toEqual({
      way: { device: N0.path, kind: "nvenc", gpu: 0 },
      full: false,
    });
  });

  test("同時に開ける数を超えて失敗したかを、ffmpeg のエラー文で見分ける", () => {
    // 新しいドライバと古いドライバのエラー文 (FFmpeg の nvenc.c が出す形式)
    expect(
      nvencBusy(
        "[h264_nvenc @ 0x5581] OpenEncodeSessionEx failed: out of memory (10): (no details)",
      ),
    ).toBe(true);
    expect(
      nvencBusy(
        "Stream mapping:\n[av1_nvenc @ 0x1] OpenEncodeSessionEx failed: incompatible client key (21): (no details)\n[av1_nvenc @ 0x1] No capable devices found\n",
      ),
    ).toBe(true);
    // ほかの理由で失敗したものは GPU のせい (覚えて外す)
    expect(
      nvencBusy(
        "[h264_nvenc @ 0x1] OpenEncodeSessionEx failed: unsupported device (2): (no details)",
      ),
    ).toBe(false);
    expect(nvencBusy("[h264_nvenc @ 0x1] Cannot load libcuda.so.1")).toBe(
      false,
    );
    expect(nvencBusy("Device creation failed: -19.")).toBe(false);
  });
});

describe("Windows の QSV・AMF", () => {
  const Q: HwWay = { device: "qsv1", kind: "qsv", gpu: 1 };
  const M: HwWay = { device: "amf0", kind: "amf", gpu: 0 };
  const picture = { height: 1080, smooth: true };

  test("QSV の録画は veryslow の ICQ で、アダプタの番号の Direct3D 11 から開き、フレームを hwupload で渡す", () => {
    const args = hwArgs(Q, "h264", picture);
    expect(args.device).toEqual([
      "-init_hw_device",
      "qsv=qs,child_device=1,child_device_type=d3d11va",
      "-filter_hw_device",
      "qs",
    ]);
    expect(args.filter).toEqual(["format=nv12", "hwupload", "format=qsv"]);
    expect(args.encoder).toEqual([
      "h264_qsv",
      "-preset:v",
      "veryslow",
      "-global_quality:v",
      "23",
      "-g",
      "250",
    ]);
    expect(hwArgs(Q, "av1", picture).encoder).toContain("26");
    // 画質の指定は映像にだけ効かせる (音のエンコーダに効かせない)
    for (const codec of ["h264", "hevc", "av1"] as const) {
      expect(hwArgs(Q, codec, picture).encoder).not.toContain(
        "-global_quality",
      );
    }
  });

  test("AMF の録画は高画質の指定で、表のビットレートを VBR (ピーク制限) で渡す", () => {
    const bps = hwBitrate("hevc", picture);
    const args = hwArgs(M, "hevc", picture);
    expect(args.device).toEqual(["-init_hw_device", "d3d11va=d3d:0"]);
    expect(args.filter).toEqual(["format=nv12"]);
    expect(args.encoder).toEqual([
      "hevc_amf",
      "-usage",
      "high_quality",
      "-quality",
      "high_quality",
      "-rc",
      "vbr_peak",
      "-b:v",
      String(bps),
      "-maxrate",
      String(bps * 2),
      "-bufsize",
      String(bps * 2),
      "-g",
      "250",
    ]);
  });

  test("ライブは低遅延の速い段で、段を下げたときは QSV も段の値を平均と上限に渡す", () => {
    const qsv = liveHwArgs({ way: Q, full: false }, "h264");
    expect(qsv.input).toEqual(hwArgs(Q, "h264").device);
    expect(qsv.encoder.join(" ")).toBe(
      "h264_qsv -preset:v veryfast -global_quality:v 23 -bf 0 -async_depth 1",
    );
    const capped = liveHwArgs({ way: Q, full: false }, "h264", {
      height: 540,
      bps: 2_000_000,
    });
    expect(capped.encoder.join(" ")).toBe(
      "h264_qsv -preset:v veryfast -b:v 2000000 -maxrate 2000000 -bf 0 -async_depth 1",
    );
    const amf = liveHwArgs({ way: M, full: false }, "av1");
    expect(amf.encoder.slice(0, 7)).toEqual([
      "av1_amf",
      "-usage",
      "ultralowlatency",
      "-quality",
      "speed",
      "-rc",
      "vbr_latency",
    ]);
    // 段を下げたら、AMF も上限を段の値で止める
    expect(
      liveHwArgs({ way: M, full: false }, "av1", {
        height: 540,
        bps: 2_000_000,
      }).encoder.join(" "),
    ).toContain("-b:v 2000000 -maxrate 2000000");
    // デコードから GPU で通せると確かめていない QSV は、エンコードするところだけ
    const gpu: HwDevice = {
      path: "qsv1",
      label: "qsv1 (Intel)",
      vaapi: [],
      rkmpp: [],
      nvenc: [],
      qsv: ["h264"],
      amf: [],
      videotoolbox: [],
      mediacodec: [],
      v4l2m2m: [],
      gpu: 1,
      cqp: [],
      amfTranscoding: [],
      qsvSystem: [],
      bDepth1: [],
      lowPower: [],
      fullPlain: [],
      full: [],
    };
    expect(liveHw("h264", 0, [gpu])).toEqual({ way: Q, full: false });
    expect(liveHw("h264", 0, [{ ...gpu, full: ["h264"] }])).toEqual({
      way: Q,
      full: true,
    });
  });

  test("QSV もデコードから GPU なら、QSV のデコーダと vpp_qsv でインタレ解除して、フレームを GPU に置いたままエンコードする", () => {
    const full = liveHwArgs({ way: Q, full: true }, "h264");
    expect(full.input.join(" ")).toBe(
      "-init_hw_device qsv=qs,child_device=1,child_device_type=d3d11va -filter_hw_device qs -hwaccel qsv -hwaccel_output_format qsv -hwaccel_device qs -c:v mpeg2_qsv",
    );
    // CPU のフィルタ (format / hwupload) は挟まない。CPU のメモリから渡す印があっても同じ。
    // mpeg2_qsv は SAR をコマに付けないので、最後に 16:9 と決める (issue #3440。1440x1080 が 4:3 で表示された)
    expect(full.filter).toEqual([
      "vpp_qsv=deinterlace=advanced:rate=field",
      "setsar=16*h/(9*w)",
    ]);
    expect(
      liveHwArgs({ way: { ...Q, qsvSystem: true }, full: true }, "h264").filter,
    ).toEqual(full.filter);
    // エンコーダの引数はエンコードするところだけのときと同じ
    expect(full.encoder).toEqual(
      liveHwArgs({ way: Q, full: false }, "h264").encoder,
    );
    // 遅れたときの 30 コマは、フレームごとに 1 コマ
    expect(
      liveHwArgs({ way: Q, full: true }, "h264", null, true).filter,
    ).toEqual(["vpp_qsv=deinterlace=advanced:rate=frame", "setsar=16*h/(9*w)"]);
    // 段を下げたら、同じフィルタで 30 コマにして縮める
    const capped = liveHwArgs({ way: Q, full: true }, "hevc", {
      height: 720,
      bps: 3_000_000,
    });
    expect(capped.filter).toEqual([
      "vpp_qsv=deinterlace=advanced:rate=frame:w=-1:h=720",
      "setsar=16*h/(9*w)",
    ]);
    expect(capped.encoder.join(" ")).toBe(
      "hevc_qsv -preset:v veryfast -b:v 3000000 -maxrate 3000000 -bf 0 -async_depth 1",
    );
  });
});

describe("無い Direct3D 11 のアダプタの番号 (missingAdapter)", () => {
  // `-v repeat+level+verbose` の行の形 (hwcontext_d3d11va.c の `d3d11va_device_create`)
  const select = (n: number) =>
    `[AVHWDeviceContext @ 000001c2a3f0] [verbose] Selecting d3d11va adapter ${n}`;
  const using =
    "[AVHWDeviceContext @ 000001c2a3f0] [info] Using device 8086:46d1 (Intel(R) UHD Graphics).";

  test("アダプタを取れた番号は使う", () => {
    expect(missingAdapter([select(0), using].join("\r\n"))).toBeNull();
  });

  test("番号を選んだのにアダプタの行が無ければ、無い番号 (既定のアダプタで開いた)", () => {
    expect(missingAdapter([select(2), "[info] frame=1"].join("\n"))).toBe(2);
  });

  test("番号を選ぶ行が出ないときは外さない", () => {
    expect(missingAdapter("")).toBeNull();
    expect(missingAdapter(using)).toBeNull();
  });
});

describe("Mac の VideoToolbox", () => {
  const V: HwWay = { device: "videotoolbox", kind: "videotoolbox" };
  const picture = { height: 1080, smooth: true };

  test("録画は画質を取る指定で、表のビットレートを渡す。H.264 は High", () => {
    const bps = hwBitrate("h264", picture);
    const args = hwArgs(V, "h264", picture);
    expect(args.device).toEqual([]);
    expect(args.filter).toEqual(["format=nv12"]);
    expect(args.encoder).toEqual([
      "h264_videotoolbox",
      "-profile:v",
      "high",
      "-prio_speed",
      "0",
      "-bf",
      "2",
      "-b:v",
      String(bps),
      "-maxrate",
      String(bps * 2),
      "-g",
      "250",
    ]);
    // H.265 は既定の Main のまま。ソフトウェアのエンコーダに切り替わる指定 (-allow_sw) は渡さない
    const hevc = hwArgs(V, "hevc", picture).encoder;
    expect(hevc[0]).toBe("hevc_videotoolbox");
    expect(hevc).not.toContain("-profile:v");
    expect(hevc).not.toContain("-allow_sw");
  });

  test("ライブは実時間の速い指定で B フレームを作らず、段を下げたときは上限も段の値", () => {
    const live = liveHwArgs({ way: V, full: false }, "hevc");
    const bps = hwBitrate("hevc", { height: 1080, smooth: true });
    expect(live.input).toEqual([]);
    expect(live.encoder.join(" ")).toBe(
      `hevc_videotoolbox -realtime 1 -prio_speed 1 -b:v ${bps} -maxrate ${bps * 2} -bf 0`,
    );
    const capped = liveHwArgs({ way: V, full: false }, "h264", {
      height: 540,
      bps: 2_000_000,
    });
    expect(capped.encoder.join(" ")).toBe(
      "h264_videotoolbox -profile:v high -realtime 1 -prio_speed 1 -b:v 2000000 -maxrate 2000000 -bf 0",
    );
  });
});

describe("Android の MediaCodec", () => {
  const M: HwWay = {
    device: "mediacodec",
    kind: "mediacodec",
    codecName: "c2.qti.avc.encoder",
  };
  const picture = { height: 720, smooth: false };

  test("録画はエンコーダを名前で開き、表のビットレートを VBR で渡す。H.264 は High", () => {
    const args = hwArgs(M, "h264", picture);
    expect(args.device).toEqual([]);
    expect(args.filter).toEqual(["format=nv12"]);
    expect(args.encoder).toEqual([
      "h264_mediacodec",
      "-ndk_codec",
      "1",
      "-codec_name",
      "c2.qti.avc.encoder",
      "-profile:v",
      "high",
      "-bitrate_mode",
      "vbr",
      "-b:v",
      String(hwBitrate("h264", picture)),
      "-g",
      "250",
    ]);
    const hevc = hwArgs(
      { ...M, codecName: "c2.qti.hevc.encoder" },
      "hevc",
      picture,
    ).encoder;
    expect(hevc.slice(0, 5)).toEqual([
      "hevc_mediacodec",
      "-ndk_codec",
      "1",
      "-codec_name",
      "c2.qti.hevc.encoder",
    ]);
    expect(hevc).not.toContain("-profile:v");
  });

  test("名前が無ければ引数を作らない (MIME で選ぶとソフトウェアのエンコーダを開くことがある)", () => {
    expect(() =>
      hwArgs({ device: "mediacodec", kind: "mediacodec" }, "h264"),
    ).toThrow();
  });

  test("ライブは VBR、段を下げたら上限を持たないので CBR で段の値", () => {
    const bps = hwBitrate("h264", { height: 1080, smooth: true });
    const live = liveHwArgs({ way: M, full: false }, "h264");
    expect(live.input).toEqual([]);
    expect(live.filter).toEqual(["format=nv12"]);
    expect(live.encoder.join(" ")).toBe(
      `h264_mediacodec -ndk_codec 1 -codec_name c2.qti.avc.encoder -profile:v high -bitrate_mode vbr -b:v ${bps}`,
    );
    const capped = liveHwArgs({ way: M, full: false }, "h264", {
      height: 540,
      bps: 2_000_000,
    });
    expect(capped.encoder.join(" ")).toBe(
      "h264_mediacodec -ndk_codec 1 -codec_name c2.qti.avc.encoder -profile:v high -bitrate_mode cbr -b:v 2000000",
    );
  });

  test("hwChain は試しのエンコードが通った名前を方式に添える", () => {
    const device: HwDevice = {
      ...A,
      path: "mediacodec",
      label: "mediacodec (Android)",
      vaapi: [],
      mediacodec: ["hevc", "h264"],
      v4l2m2m: [],
      mediacodecNames: {
        hevc: "c2.exynos.hevc.encoder",
        h264: "c2.exynos.h264.encoder",
      },
    };
    expect(hwChain("hevc", 0, [device])).toEqual([
      {
        device: "mediacodec",
        kind: "mediacodec",
        codecName: "c2.exynos.hevc.encoder",
      },
    ]);
    expect(liveHw("h264", 0, [device])).toEqual({
      way: {
        device: "mediacodec",
        kind: "mediacodec",
        codecName: "c2.exynos.h264.encoder",
      },
      full: false,
    });
    expect(hwChain("av1", 0, [device])).toEqual([]);
  });

  test("アプリが渡した名前を読む。HW_CODECS に無いコーデック・使わない文字・2 つ目は捨てる", () => {
    expect(parseMediacodecEncoders("")).toEqual({});
    expect(
      parseMediacodecEncoders(
        "h264=c2.qti.avc.encoder, hevc = OMX.qcom.video.encoder.hevc ,vp9=c2.qti.vp9.encoder,av1=bad name,h264=c2.other.avc.encoder,broken",
      ),
    ).toEqual({
      h264: "c2.qti.avc.encoder",
      hevc: "OMX.qcom.video.encoder.hevc",
    });
  });
});

describe("V4L2 M2M", () => {
  const L: HwWay = { device: "v4l2m2m", kind: "v4l2m2m" };
  const picture = { height: 720, smooth: false };

  test("録画はデバイスを開かず、yuv420p のフレームに表のビットレートを渡す。H.264 は High", () => {
    const args = hwArgs(L, "h264", picture);
    expect(args.device).toEqual([]);
    expect(args.filter).toEqual(["format=yuv420p"]);
    expect(args.encoder).toEqual([
      "h264_v4l2m2m",
      "-profile:v",
      "high",
      "-b:v",
      String(hwBitrate("h264", picture)),
      "-g",
      "250",
    ]);
    expect(hwArgs(L, "hevc", picture).encoder.join(" ")).toBe(
      `hevc_v4l2m2m -b:v ${hwBitrate("hevc", picture)} -g 250`,
    );
  });

  test("ライブはいちばん重い映像の値、段を下げたら段の値を -b:v に (上限は FFmpeg が渡さない)", () => {
    const bps = hwBitrate("h264", { height: 1080, smooth: true });
    const live = liveHwArgs({ way: L, full: false }, "h264");
    expect(live.input).toEqual([]);
    expect(live.filter).toEqual(["format=yuv420p"]);
    expect(live.encoder.join(" ")).toBe(
      `h264_v4l2m2m -profile:v high -b:v ${bps}`,
    );
    const capped = liveHwArgs({ way: L, full: false }, "hevc", {
      height: 540,
      bps: 2_000_000,
    });
    expect(capped.encoder.join(" ")).toBe("hevc_v4l2m2m -b:v 2000000");
  });

  test("SPS・PPS を extradata に出さない方式は V4L2 M2M だけ", () => {
    expect(lacksExtradata(L)).toBe(true);
    expect(lacksExtradata({ device: "/dev/mpp_service", kind: "rkmpp" })).toBe(
      false,
    );
    expect(lacksExtradata(null)).toBe(false);
    expect(lacksExtradata(undefined)).toBe(false);
  });

  test("デバイスファイルは video で始まるものを名前順に", () => {
    const dir = mkdtempSync(join(tmpdir(), "v4l2-"));
    for (const name of ["video11", "video0", "media0", "dri"])
      writeFileSync(join(dir, name), "");
    expect(findV4l2(dir)).toEqual([`${dir}/video0`, `${dir}/video11`]);
    expect(findV4l2(join(dir, "none"))).toEqual([]);
  });
});

describe("H.265 (GPU でだけ)", () => {
  const H: HwDevice = {
    ...A,
    vaapi: ["av1", "hevc", "h264"],
  };
  const R: HwDevice = {
    path: "/dev/mpp_service",
    label: "mpp_service (Rockchip)",
    vaapi: [],
    rkmpp: ["hevc", "h264"],
    nvenc: [],
    qsv: [],
    amf: [],
    videotoolbox: [],
    mediacodec: [],
    v4l2m2m: [],
    cqp: [],
    amfTranscoding: [],
    qsvSystem: [],
    bDepth1: [],
    lowPower: [],
    fullPlain: [],
    full: [],
  };
  const N: HwDevice = {
    ...R,
    path: "/dev/nvidia0",
    label: "nvidia0 (NVIDIA)",
    rkmpp: [],
    nvenc: ["hevc", "h264"],
    qsv: [],
    amf: [],
    videotoolbox: [],
    mediacodec: [],
    v4l2m2m: [],
    gpu: 0,
  };

  test("試しのエンコードが通った方式だけを、ほかのコーデックと同じ順で使う", () => {
    expect(hwChain("hevc", 0, [B])).toEqual([]);
    expect(hwChain("hevc", 0, [B, H, R])).toEqual([
      { device: H.path, kind: "vaapi" },
      { device: R.path, kind: "rkmpp" },
    ]);
  });

  test("VA-API の H.265 は H.264 と同じ CQP の qp 24 (0〜51 の軸) とピラミッドで、B の qp の倍率だけ 1.4", () => {
    expect(hwArgs({ device: H.path, kind: "vaapi" }, "hevc").encoder).toEqual([
      "hevc_vaapi",
      "-rc_mode",
      "CQP",
      "-qp",
      "24",
      "-compression_level:v",
      "1",
      "-bf",
      "3",
      "-b_depth",
      "2",
      "-b_qfactor",
      "1.4",
    ]);
  });

  /*
   * **画質の指定は映像にだけ効かせる** (`-global_quality:v`)。付けないと音のエンコーダにも効き、
   * libopus は開けずに失敗する (AV1 + Opus の録画とライブ)。録画・ライブのどちらの引数にも素の形を出さない
   */
  test("-global_quality は :v 付きで、音のエンコーダに効かせない", () => {
    // `-global_quality` を使うのは AV1 だけ (ICQ・CQP どちらも)。H.264・H.265 は `-qp`
    const ways: HwWay[] = [
      { device: H.path, kind: "vaapi" },
      { device: H.path, kind: "vaapi", cqp: true },
    ];
    for (const way of ways) {
      const record = hwArgs(way, "av1").encoder;
      const live = liveHwArgs({ way, full: false }, "av1").encoder;
      for (const args of [record, live]) {
        expect(args).not.toContain("-global_quality");
        expect(args).toContain("-global_quality:v");
      }
    }
  });

  test("NVENC・Rockchip MPP の表は H.264 と別に引くが、測るまでは同じ値", () => {
    const picture = { height: 720, smooth: true };
    for (const p of [
      { height: 1080, smooth: true },
      picture,
      { height: 480, smooth: false },
    ]) {
      expect(hwBitrate("hevc", p)).toBe(hwBitrate("h264", p));
    }
    const bps = hwBitrate("hevc", picture);
    const nvenc = hwArgs(
      { device: N.path, kind: "nvenc", gpu: 0 },
      "hevc",
      picture,
    );
    expect(nvenc.encoder.slice(0, 5)).toEqual([
      "hevc_nvenc",
      "-gpu",
      "0",
      "-preset",
      "p4",
    ]);
    // 録画の NVENC はビットレートの表を読まない (ライブは読む)
    expect(nvenc.encoder).not.toContain(String(bps));
    expect(
      liveHwArgs(
        { way: { device: N.path, kind: "nvenc", gpu: 0 }, full: false },
        "hevc",
      ).encoder,
    ).not.toContain("-cq");
    const mpp = hwArgs({ device: R.path, kind: "rkmpp" }, "hevc", picture);
    expect(mpp.encoder.slice(0, 5)).toEqual([
      "hevc_rkmpp",
      "-rc",
      "avbr",
      "-b:v",
      String(bps),
    ]);
  });
});

import { afterAll, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HwDevice } from "./hwenc";

/**
 * **試しのエンコードの落とし方** (`hwenc.probe`)。手元にも CI にも GPU は無いので、ffmpeg を
 * 起動する `run` だけ差し替えて、ドライバの返事を作って見る。
 *
 * 作る返事は issue #417 の機材 (Gemini Lake・i965) に寄せたもの。
 * VA-API は ICQ を持たず、MPEG-2 は GPU でデコードできる。AV1 はエンコードできない。
 * H.264・H.265 はいつも CQP で指定するので通る (デコードから GPU は、ライブが使わない H.265 では試さない)。
 * AV1 も CQP で通るドライバ (Mesa) は下の `mesa`
 */
const real = await import("./stream");
/*
 * **差し替えはこのファイルの中だけで効かせる。** `--isolate` を付けずに動かすと `mock.module` は
 * 他のファイルにも残るので、終わったら本物の `run` に戻す (下の `afterAll`)
 */
const realRun = real.run;
const calls: string[][] = [];
let answer: ((argv: string[]) => number) | null = null;
/** 落ちたときに ffmpeg が標準エラーに出すもの */
let failText = "";
/** 通っても落ちても ffmpeg が標準エラーに出すもの。null なら `failText` だけ */
let logText: ((argv: string[]) => string) | null = null;
/**
 * 低電力のエンコーダ (`-low_power 1`) の試しを通すか。ふだんは落とし (低電力を持たないドライバ)、
 * その試しは `calls` にも入れない。下の低電力のテストだけが true にする
 */
let lowPowerOk = false;
mock.module("./stream", () => ({
  ...real,
  run: async (argv: string[], options?: Parameters<typeof realRun>[1]) => {
    if (answer === null) return realRun(argv, options);
    if (argv.includes("-low_power") && !lowPowerOk)
      return { code: 1, stdout: new Uint8Array(), stderr: "" };
    calls.push(argv);
    const code = answer(argv);
    return {
      code,
      stdout: new Uint8Array(),
      stderr: logText?.(argv) ?? (code === 0 ? "" : failText),
    };
  },
}));

const { config } = await import("./config");
const dir = mkdtempSync(join(tmpdir(), "dri-"));
writeFileSync(join(dir, "renderD128"), "");
const devicesBefore = config.hwDevices;
const rkmppBefore = config.rkmppDevice;
config.hwDevices = `${dir}/renderD*`;
// Rockchip MPP のデバイスは下のテストが置くまで無い
const mppService = join(dir, "mpp_service");
config.rkmppDevice = mppService;
// NVIDIA の GPU のデバイスファイルも、下のテストが置くまで無い (本物の /dev は見ない)
const nvidiaDirBefore = config.nvidiaDir;
const nvidiaDir = join(dir, "nvidia");
mkdirSync(nvidiaDir);
config.nvidiaDir = nvidiaDir;
// V4L2 のデバイスファイルも、下のテストが置くまで無い (本物の /dev は見ない)
const v4l2DirBefore = config.v4l2Dir;
const v4l2Dir = join(dir, "v4l2");
mkdirSync(v4l2Dir);
config.v4l2Dir = v4l2Dir;
afterAll(() => {
  answer = null;
  config.hwDevices = devicesBefore;
  config.rkmppDevice = rkmppBefore;
  config.nvidiaDir = nvidiaDirBefore;
  config.v4l2Dir = v4l2DirBefore;
});

const {
  probe,
  describeDevice,
  liveHw,
  hwArgs,
  hwChain,
  hwReady,
  hwEncode,
  liveHwArgs,
} = await import("./hwenc");

/** i965 らしい返事 */
function i965(argv: string[]): number {
  const line = argv.join(" ");
  if (line.includes("-f mpegts")) return 0; // 試し素材を作る (CPU)
  if (line.includes("av1_vaapi")) return 1;
  if (line.includes("-rc_mode ICQ")) return 1;
  return 0;
}

/*
 * **録画のエンコードは確かめ終わるのを待つ** (`hwReady`)。起動した直後のジョブが、確かめる前の「GPU 無し」で
 * H.265 を飛ばしていた。まだなら確かめて待ち、確かめ終わっていれば ffmpeg を起動しない
 */
test("hwReady: まだ確かめていなければ確かめ終わるのを待ち、済んでいれば探し直さない", async () => {
  answer = i965;
  const wasProbed = hwEncode().probed;
  // --isolate を付けずに動かすと、前のファイルが確かめた見立てが残っている。このファイルのデバイスで確かめ直しておく
  if (wasProbed) await probe();
  calls.length = 0;
  const ready = await hwReady();
  expect(ready.probed).toBe(true);
  expect(ready.devices[0]?.vaapi).toEqual(["hevc", "h264"]);
  if (!wasProbed) expect(calls.length).toBeGreaterThan(0);
  calls.length = 0;
  expect(await hwReady()).toBe(hwEncode());
  expect(calls).toEqual([]);
});

test("H.264・H.265 は初めから CQP で試し、ICQ では試さない", async () => {
  answer = i965;
  calls.length = 0;
  const { devices } = await probe();
  expect(devices).toHaveLength(1);
  const device = devices[0]!;
  expect(device.vaapi).toEqual(["hevc", "h264"]);
  // CQP の印は AV1 が ICQ から落ちたときだけ。H.264・H.265 はいつも CQP なので付けない
  expect(device.cqp).toEqual([]);
  const lines = calls.map((argv) => argv.join(" "));
  // 録画と同じ引数 (品質寄りの段と B フレームのピラミッドも) で試す
  for (const [codec, factor] of [
    ["hevc", "1.4"],
    ["h264", "1.3"],
  ]) {
    expect(
      lines.some((l) =>
        l.includes(
          `${codec}_vaapi -rc_mode CQP -qp 24 -compression_level:v 1 -bf 3 -b_depth 2 -b_qfactor ${factor}`,
        ),
      ),
    ).toBe(true);
  }
  expect(lines.some((l) => /(h264|hevc)_vaapi -rc_mode ICQ/.test(l))).toBe(
    false,
  );
  // デコードから GPU の試しは H.265 と H.264 (ライブはどちらも出す)
  expect(
    calls
      .filter((argv) => argv.includes("-hwaccel"))
      .map((argv) => argv.find((a) => a.endsWith("_vaapi"))),
  ).toEqual(["hevc_vaapi", "h264_vaapi"]);
  // デコードから GPU の試しはライブと同じ引数 (qp 25、ピラミッドなし)
  const full = calls.find((argv) => argv.includes("-hwaccel"));
  expect(full?.join(" ")).toContain("-rc_mode CQP -qp 25 -bf 0 -async_depth 1");
  expect(full?.join(" ")).toContain("deinterlace_vaapi=rate=field");
  expect(device.full).toEqual(["hevc", "h264"]);
  expect(describeDevice(device)).toBe(
    "VA-API: H.265 / H.264、ライブはデコードから GPU: H.265 / H.264",
  );
  expect(liveHw("h264", 0, devices)).toEqual({
    way: { device: device.path, kind: "vaapi" },
    full: true,
  });
});

/*
 * **H.265 は低電力のエンコーダでも試す** (#3820)。Intel の Gen12 はシェーダのエンコーダも持ち、FFmpeg は指定が無いと
 * そちらを選んで遅い。通れば録画とライブの CQP を `-low_power 1` でエンコードする
 */
test("H.265 が低電力のエンコーダでも通れば、録画とライブの CQP は低電力で使う。H.264 は試さない", async () => {
  answer = i965;
  lowPowerOk = true;
  calls.length = 0;
  try {
    const { devices } = await probe();
    const device = devices[0]!;
    expect(device.vaapi).toEqual(["hevc", "h264"]);
    expect(device.lowPower).toEqual(["hevc"]);
    expect(describeDevice(device)).toBe(
      "VA-API: H.265 (低電力) / H.264、ライブはデコードから GPU: H.265 / H.264",
    );
    const trials = (codec: string) =>
      calls
        .filter(
          (argv) =>
            argv.includes(`${codec}_vaapi`) && !argv.includes("-hwaccel"),
        )
        .map((argv) => argv.includes("-low_power"));
    // 指定なしを先に試し、通ったら低電力で録画 (CQP) とライブの段 (VBR) を試す
    expect(trials("hevc")).toEqual([false, true, true]);
    expect(trials("h264")).toEqual([false]);
    const way = hwChain("hevc", 0, devices)[0]!;
    expect(way.lowPower).toBe(true);
    expect(hwArgs(way, "hevc").encoder.slice(0, 3)).toEqual([
      "hevc_vaapi",
      "-low_power",
      "1",
    ]);
    // デコードから GPU の試し (ライブと同じ引数) も低電力
    const full = calls.find(
      (argv) => argv.includes("-hwaccel") && argv.includes("hevc_vaapi"),
    );
    expect(full?.join(" ")).toContain("-low_power 1");
    // 段を下げたライブ (VBR) も低電力
    expect(
      liveHwArgs({ way, full: true }, "hevc", { height: 720, bps: 3_000_000 })
        .encoder,
    ).toContain("-low_power");
  } finally {
    lowPowerOk = false;
  }
});

test("低電力でデコードから GPU に通せなければ、デコードから GPU のライブだけ指定なしにし、録画は低電力のまま", async () => {
  // 低電力でデコードから GPU に通す試しだけが落ちる
  answer = (argv) =>
    argv.includes("-hwaccel") && argv.includes("-low_power") ? 1 : i965(argv);
  lowPowerOk = true;
  calls.length = 0;
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { devices } = await probe();
    const device = devices[0]!;
    expect(device.lowPower).toEqual(["hevc"]);
    expect(device.fullPlain).toEqual(["hevc"]);
    expect(device.full).toEqual(["hevc", "h264"]);
    const way = hwChain("hevc", 0, devices)[0]!;
    expect(way.lowPower).toBe(true);
    expect(hwArgs(way, "hevc").encoder).toContain("-low_power");
    const live = liveHw("hevc", 0, devices)!;
    expect(live.full).toBe(true);
    expect(liveHwArgs(live, "hevc").encoder).not.toContain("-low_power");
    // CPU でデコードするライブ (`full` が false) は低電力のまま
    expect(liveHwArgs({ ...live, full: false }, "hevc").encoder).toContain(
      "-low_power",
    );
    expect(
      calls
        .filter(
          (argv) => argv.includes("-hwaccel") && argv.includes("hevc_vaapi"),
        )
        .map((argv) => argv.includes("-low_power")),
    ).toEqual([true, false]);
  } finally {
    lowPowerOk = false;
    warn.mockRestore();
  }
});

test("デコードから GPU が指定なしでも通らなければ、H.265 は低電力のまま", async () => {
  // デコードから GPU に通す試しは、低電力でも指定なしでも落ちる
  answer = (argv) => (argv.includes("-hwaccel") ? 1 : i965(argv));
  lowPowerOk = true;
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { devices } = await probe();
    const device = devices[0]!;
    expect(device.lowPower).toEqual(["hevc"]);
    expect(device.full).toEqual([]);
    expect(hwChain("hevc", 0, devices)[0]!.lowPower).toBe(true);
  } finally {
    lowPowerOk = false;
    warn.mockRestore();
  }
});

test("低電力のエンコーダが落ちても、何もログに出さずに指定なしで試す", async () => {
  answer = i965;
  calls.length = 0;
  const log = spyOn(console, "log").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { devices } = await probe();
    expect(devices[0]!.vaapi).toEqual(["hevc", "h264"]);
    expect(devices[0]!.lowPower).toEqual([]);
    expect(
      hwArgs(hwChain("hevc", 0, devices)[0]!, "hevc").encoder,
    ).not.toContain("-low_power");
    const said = [...log.mock.calls, ...warn.mock.calls].map((args) =>
      String(args[0]),
    );
    expect(said.some((line) => line.includes("-low_power"))).toBe(false);
  } finally {
    log.mockRestore();
    warn.mockRestore();
  }
});

test("B フレームを L1 の参照にできないドライバでは、H.264・H.265 を深度 1 で試し、録画にも使う", async () => {
  answer = (argv) => (argv[argv.indexOf("-b_depth") + 1] === "2" ? 251 : 0);
  failText = "VCN - B-frame as L1 reference not supported";
  calls.length = 0;
  try {
    const { devices } = await probe();
    for (const codec of ["h264", "hevc"] as const) {
      expect(
        calls
          .filter(
            (argv) =>
              argv.includes(`${codec}_vaapi`) && argv.includes("-b_depth"),
          )
          .map((argv) => argv[argv.indexOf("-b_depth") + 1]),
      ).toEqual(["2", "1"]);
      expect(
        hwArgs(hwChain(codec, 0, devices)[0]!, codec).encoder.join(" "),
      ).toContain("-b_depth 1");
    }
  } finally {
    failText = "";
  }
});

test.each([
  ["深度 1 でも落ちる", "VCN - B-frame as L1 reference not supported", 2],
  ["ほかの理由で落ちる", "Encode failed: Input/output error.", 1],
  ["ドライバにエンコーダが無い", "No usable encoding entrypoint found.", 1],
] as const)(
  "H.264 の VA-API は%sとき候補に入らない",
  async (_name, error, attempts) => {
    answer = (argv) => (argv.includes("h264_vaapi") ? 1 : 0);
    failText = `[h264_vaapi @ 0x1234] [error] ${error}`;
    calls.length = 0;
    try {
      const { devices } = await probe();
      expect(hwChain("h264", 0, devices)).toEqual([]);
      expect(calls.filter((argv) => argv.includes("h264_vaapi"))).toHaveLength(
        attempts,
      );
    } finally {
      failText = "";
    }
  },
);

/** Mesa (AMD) らしい返事。ICQ を持たないが、AV1 も CQP ならエンコードできる */
function mesa(argv: string[]): number {
  return argv.join(" ").includes("-rc_mode ICQ") ? 1 : 0;
}

test("AV1 は ICQ が落ちたら CQP (-global_quality 75) で試し、通ったほうを覚える", async () => {
  answer = mesa;
  calls.length = 0;
  const { devices } = await probe();
  const device = devices[0]!;
  expect(device.vaapi).toEqual(["av1", "hevc", "h264"]);
  expect(device.cqp).toEqual(["av1"]);
  const lines = calls.map((argv) => argv.join(" "));
  expect(lines.some((l) => l.includes("av1_vaapi -rc_mode ICQ"))).toBe(true);
  expect(
    lines.some((l) =>
      l.includes(
        "av1_vaapi -rc_mode CQP -global_quality:v 75 -compression_level:v 1",
      ),
    ),
  ).toBe(true);
  // デコードから GPU の試しも、AV1 は CQP のまま
  const fullAv1 = calls.find(
    (argv) => argv.includes("-hwaccel") && argv.includes("av1_vaapi"),
  );
  expect(fullAv1?.join(" ")).toContain("-rc_mode CQP -global_quality:v 75");
  expect(device.full).toEqual(["av1", "hevc", "h264"]);
  // (CQP) を添えるのは AV1 の落とした分だけ
  expect(describeDevice(device)).toBe(
    "VA-API: AV1 (CQP) / H.265 / H.264、ライブはデコードから GPU: AV1 / H.265 / H.264",
  );
  // ライブはデコードから GPU の方式を、AV1 は CQP のまま採る
  expect(liveHw("av1", 0, devices)).toEqual({
    way: { device: device.path, kind: "vaapi", cqp: true },
    full: true,
  });
  expect(liveHw("h264", 0, devices)).toEqual({
    way: { device: device.path, kind: "vaapi" },
    full: true,
  });
});

test("AV1 の ICQ が通れば CQP は試さない", async () => {
  answer = () => 0;
  calls.length = 0;
  const { devices } = await probe();
  expect(devices[0]!.vaapi).toEqual(["av1", "hevc", "h264"]);
  expect(devices[0]!.cqp).toEqual([]);
  expect(
    calls.some((argv) => argv.join(" ").includes("av1_vaapi -rc_mode CQP")),
  ).toBe(false);
  // QSV は試さない (VA-API だけ)
  expect(calls.some((argv) => argv.join(" ").includes("qsv"))).toBe(false);
});

/**
 * ffmpeg 9 が `-v repeat+level+verbose` でエンコーダを開けずに落ちるときの標準エラー。`cause` は開けなかった理由の行。
 * 最後の数行は原因を持たない行で埋まり、エンコードの側は理由にかかわらず `-22 (Invalid argument)` で終わる
 */
function openFailure(cause: string, errno: string): string {
  return [
    "[AVHWDeviceContext @ 0x5501] [verbose] VAAPI driver: Intel i965 driver for Intel(R) Gemini Lake - 2.4.1.",
    "[av1_vaapi @ 0x5502] [verbose] Input surface format is nv12.",
    `[av1_vaapi @ 0x5502] [error] ${cause}`,
    "[vost#0:0/av1_vaapi @ 0x5503] [error] Error while opening encoder - maybe incorrect parameters such as bit_rate, rate, width or height.",
    `[vf#0:0 @ 0x5504] [error] Error while filtering: ${errno}`,
    `[vf#0:0 @ 0x5504] [error] Task finished with error code: -38 (${errno})`,
    `[vf#0:0 @ 0x5504] [error] Terminating thread with return code -38 (${errno})`,
    "[vost#0:0/av1_vaapi @ 0x5503] [error] Could not open encoder before EOF",
    "[vost#0:0/av1_vaapi @ 0x5503] [error] Task finished with error code: -22 (Invalid argument)",
    "[vost#0:0/av1_vaapi @ 0x5503] [error] Terminating thread with return code -22 (Invalid argument)",
    "[out#0/null @ 0x5505] [error] Nothing was written into output file, because at least one of its streams received no packets.",
    "[info] Conversion failed!",
  ].join("\n");
}

test("ドライバに AV1 のエンコードが無ければ、CQP は試さず、警告にせずに理由とドライバの名前を出す", async () => {
  answer = (argv) => (argv.join(" ").includes("av1_vaapi") ? 1 : 0);
  failText = openFailure(
    "No usable encoding profile found.",
    "Function not implemented",
  );
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const log = spyOn(console, "log").mockImplementation(() => {});
  calls.length = 0;
  try {
    const { devices } = await probe();
    expect(devices[0]!.vaapi).toEqual(["hevc", "h264"]);
    expect(devices[0]!.cqp).toEqual([]);
    const lines = calls.map((argv) => argv.join(" "));
    expect(lines.filter((l) => l.includes("av1_vaapi"))).toHaveLength(1);
    // 試しのエンコードはエラーの段を読めるように、段の印を付けて起動する
    expect(
      lines
        .filter((l) => l.includes("_vaapi"))
        .every((l) => l.includes("-v repeat+level+verbose")),
    ).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    expect(log.mock.calls.map((args) => String(args[0]))).toContain(
      `[hwenc] av1_vaapi (${join(dir, "renderD128")}) は使えません。ドライバにこのコーデックのエンコードがありません: [av1_vaapi @ 0x5502] No usable encoding profile found. (ドライバ: Intel i965 driver for Intel(R) Gemini Lake - 2.4.1)`,
    );
  } finally {
    warn.mockRestore();
    log.mockRestore();
    failText = "";
  }
});

test("AV1 の ICQ がドライバに無ければ、警告にせずに CQP で試し、通ったことを出す", async () => {
  answer = mesa;
  failText = openFailure(
    "Driver does not support ICQ RC mode (supported modes: CQP, CBR, VBR).",
    "Invalid argument",
  );
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    const { devices } = await probe();
    expect(devices[0]!.cqp).toEqual(["av1"]);
    expect(warn).not.toHaveBeenCalled();
    const logged = log.mock.calls.map((args) => String(args[0]));
    const path = join(dir, "renderD128");
    expect(logged).toContain(
      `[hwenc] av1_vaapi (${path}) は使えません。ドライバにこのレート制御がありません: [av1_vaapi @ 0x5502] Driver does not support ICQ RC mode (supported modes: CQP, CBR, VBR). (ドライバ: Intel i965 driver for Intel(R) Gemini Lake - 2.4.1)`,
    );
    expect(logged).toContain(
      `[hwenc] av1_vaapi (${path}) は CQP でエンコードできました。CQP で使います`,
    );
  } finally {
    warn.mockRestore();
    log.mockRestore();
    failText = "";
  }
});

test("ほかの理由で落ちたら警告し、原因を持たない ffmpeg の行は外して出す", async () => {
  answer = (argv) => (argv.join(" ").includes("av1_vaapi") ? 1 : 0);
  failText = openFailure(
    "Failed to create encode pipeline configuration: 1 (operation failed).",
    "Invalid argument",
  );
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await probe();
    const path = join(dir, "renderD128");
    expect(warn.mock.calls.map((args) => String(args[0]))).toEqual([
      `[hwenc] av1_vaapi (${path}) の試しのエンコードが落ちました (終了コード 1): [av1_vaapi @ 0x5502] Failed to create encode pipeline configuration: 1 (operation failed). / [vf#0:0 @ 0x5504] Error while filtering: Invalid argument (ドライバ: Intel i965 driver for Intel(R) Gemini Lake - 2.4.1)`,
      `[hwenc] av1_vaapi (${path}、CQP) の試しのエンコードが落ちました (終了コード 1): [av1_vaapi @ 0x5502] Failed to create encode pipeline configuration: 1 (operation failed). / [vf#0:0 @ 0x5504] Error while filtering: Invalid argument (ドライバ: Intel i965 driver for Intel(R) Gemini Lake - 2.4.1)`,
    ]);
  } finally {
    warn.mockRestore();
    failText = "";
  }
});

test("Windows の ffmpeg の書き方 (`Task finished with error: …`) と中身の無い段の行も外して、理由を出す (#3364)", async () => {
  answer = (argv) => (argv.join(" ").includes("av1_vaapi") ? 1 : 0);
  failText = [
    "[av1_vaapi @ 0x5502] [error] Failed to create encode pipeline configuration: 1 (operation failed).",
    "[vf#0:0 @ 0x5504] [error] Error while filtering: Invalid argument",
    "[vost#0:0/av1_vaapi @ 0x5503] [error] Task finished with error: Invalid argument",
    "[vost#0:0/av1_vaapi @ 0x5503] [error] Terminating thread with error: Invalid argument",
    "[verbose] ",
    "[error] ",
  ].join("\n");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await probe();
    const path = join(dir, "renderD128");
    expect(String(warn.mock.calls[0]?.[0])).toBe(
      `[hwenc] av1_vaapi (${path}) の試しのエンコードが落ちました (終了コード 1): [av1_vaapi @ 0x5502] Failed to create encode pipeline configuration: 1 (operation failed). / [vf#0:0 @ 0x5504] Error while filtering: Invalid argument`,
    );
  } finally {
    warn.mockRestore();
    failText = "";
  }
});

test("MPEG-2 を GPU でデコードできなければ、エンコードするところだけ GPU", async () => {
  answer = (argv) => {
    const line = argv.join(" ");
    if (line.includes("-hwaccel")) return 1;
    return 0;
  };
  const { devices } = await probe();
  expect(devices[0]!.vaapi).toEqual(["av1", "hevc", "h264"]);
  expect(devices[0]!.full).toEqual([]);
  expect(liveHw("h264", 0, devices)).toEqual({
    way: { device: devices[0]!.path, kind: "vaapi" },
    full: false,
  });
});

test("試し素材を作れなければ、デコードから GPU は試さない", async () => {
  answer = (argv) => (argv.join(" ").includes("-f mpegts") ? 1 : 0);
  calls.length = 0;
  const { devices } = await probe();
  expect(devices[0]!.full).toEqual([]);
  expect(calls.some((argv) => argv.includes("-hwaccel"))).toBe(false);
});

test("/dev/mpp_service があれば、別の行で H.264 と H.265 だけ MPP で試す", async () => {
  writeFileSync(mppService, "");
  try {
    answer = () => 0;
    calls.length = 0;
    const { devices, message } = await probe();
    expect(devices.map((d) => d.path)).toEqual([
      join(dir, "renderD128"),
      mppService,
    ]);
    const [gpu, mpp] = devices as [HwDevice, HwDevice];
    // renderD* では MPP を試さない (同じエンコーダが GPU の行に並ばない)
    expect(gpu.rkmpp).toEqual([]);
    expect(mpp).toMatchObject({
      label: "mpp_service (Rockchip)",
      vaapi: [],
      rkmpp: ["hevc", "h264"],
      nvenc: [],
      qsv: [],
      amf: [],
      videotoolbox: [],
      mediacodec: [],
      v4l2m2m: [],
      full: [],
    });
    const tried = calls.filter((argv) =>
      argv.some((a) => a.endsWith("_rkmpp")),
    );
    expect(tried.map((argv) => argv.find((a) => a.endsWith("_rkmpp")))).toEqual(
      ["hevc_rkmpp", "h264_rkmpp"],
    );
    expect(describeDevice(mpp)).toBe("Rockchip MPP: H.265 / H.264");
    expect(message).toBe(
      "デバイスが 2 個見つかり、2 個で GPU エンコードできます",
    );

    // MPP が開けなければ (BSP でないカーネル) 行は出るが、使えない
    answer = (argv) => (argv.some((a) => a.endsWith("_rkmpp")) ? 1 : 0);
    const again = await probe();
    expect(again.devices[1]!.rkmpp).toEqual([]);
  } finally {
    rmSync(mppService, { force: true });
  }
});

test("/dev/video* があれば、V4L2 M2M の 1 行で H.264 と H.265 だけ試し、通ったものだけ使う", async () => {
  writeFileSync(join(v4l2Dir, "video11"), "");
  try {
    // H.265 のエンコーダが無い (Raspberry Pi 4)。FFmpeg は /dev/video* のどれも使えないと言う
    failText = "[h264_v4l2m2m @ 0x1] [error] Could not find a valid device";
    const warn = spyOn(console, "warn");
    answer = (argv) => (argv.includes("hevc_v4l2m2m") ? 1 : 0);
    calls.length = 0;
    const { devices } = await probe();
    expect(devices.map((d) => d.path)).toEqual([
      join(dir, "renderD128"),
      "v4l2m2m",
    ]);
    const v4l2 = devices[1]!;
    expect(v4l2).toMatchObject({
      label: "v4l2m2m (V4L2)",
      vaapi: [],
      v4l2m2m: ["h264"],
      full: [],
    });
    // renderD* では V4L2 M2M を試さない。試すのは録画と同じ引数で、デバイスは渡さない (FFmpeg が選ぶ)
    expect(devices[0]!.v4l2m2m).toEqual([]);
    const tried = calls
      .map((argv) => argv.join(" "))
      .filter((line) => line.includes("_v4l2m2m"));
    expect(tried).toHaveLength(2);
    expect(tried[0]).toContain(
      "-vf format=yuv420p -c:v hevc_v4l2m2m -b:v 10500000 -g 250",
    );
    expect(tried[1]).toContain(
      "-vf format=yuv420p -c:v h264_v4l2m2m -profile:v high -b:v 10500000 -g 250",
    );
    // エンコーダが無いだけなので警告にしない (起動のたびに同じ警告が出るだけになる)
    expect(
      warn.mock.calls.some((c) => String(c[0]).includes("hevc_v4l2m2m")),
    ).toBe(false);
    warn.mockRestore();
    expect(describeDevice(v4l2)).toBe("V4L2 M2M: H.264");
    expect(hwChain("h264", 0, [v4l2])).toEqual([
      { device: "v4l2m2m", kind: "v4l2m2m" },
    ]);

    // カメラだけ (どれもエンコーダでない) なら行を作らない
    answer = (argv) => (argv.some((a) => a.endsWith("_v4l2m2m")) ? 1 : 0);
    const again = await probe();
    expect(again.devices.map((d) => d.path)).toEqual([join(dir, "renderD128")]);
  } finally {
    failText = "";
    rmSync(join(v4l2Dir, "video11"), { force: true });
  }
});

test("/dev/video* が無ければ V4L2 M2M は試さない", async () => {
  answer = () => 0;
  calls.length = 0;
  await probe();
  expect(calls.some((argv) => argv.some((a) => a.endsWith("_v4l2m2m")))).toBe(
    false,
  );
});

test("NVIDIA の GPU は 1 枚ずつ別の行で NVENC を試し、GPU の番号で選ぶ", async () => {
  // 2 枚挿し。nvidiactl は GPU ではないので行にしない
  for (const name of ["nvidia0", "nvidia1", "nvidiactl"])
    writeFileSync(join(nvidiaDir, name), "");
  try {
    // 1 枚目 (-gpu 0) は RTX 40 より前で AV1 をエンコードできない
    answer = (argv) => {
      const line = argv.join(" ");
      if (line.includes("av1_nvenc -gpu 0")) return 1;
      return 0;
    };
    calls.length = 0;
    const { devices, message } = await probe();
    expect(devices.map((d) => d.path)).toEqual([
      join(dir, "renderD128"),
      join(nvidiaDir, "nvidia0"),
      join(nvidiaDir, "nvidia1"),
    ]);
    const [gpu, n0, n1] = devices as [HwDevice, HwDevice, HwDevice];
    // renderD* では NVENC を試さない
    expect(gpu.nvenc).toEqual([]);
    expect(n0).toMatchObject({
      label: "nvidia0 (NVIDIA)",
      gpu: 0,
      vaapi: [],
      nvenc: ["hevc", "h264"],
      qsv: [],
      amf: [],
      videotoolbox: [],
      mediacodec: [],
      v4l2m2m: [],
      full: [],
    });
    expect(n1).toMatchObject({
      gpu: 1,
      nvenc: ["av1", "hevc", "h264"],
      qsv: [],
      amf: [],
      videotoolbox: [],
      mediacodec: [],
      v4l2m2m: [],
    });
    // GPU の番号はデバイスファイルの並びの位置。デバイスファイルは ffmpeg に渡さない
    const tried = calls.filter((argv) =>
      argv.some((a) => a.endsWith("_nvenc")),
    );
    expect(tried).toHaveLength(6);
    expect(tried.every((argv) => !argv.join(" ").includes(nvidiaDir))).toBe(
      true,
    );
    expect(describeDevice(n0)).toBe("NVENC: H.265 / H.264");
    expect(describeDevice(n1)).toBe("NVENC: AV1 / H.265 / H.264");
    expect(message).toBe(
      "デバイスが 3 個見つかり、3 個で GPU エンコードできます",
    );
    // ライブも番号を添えて NVENC に載る (デコードから GPU はしない)
    expect(liveHw("av1", 0, [n0, n1])).toEqual({
      way: { device: n1.path, kind: "nvenc", gpu: 1 },
      full: false,
    });
  } finally {
    rmSync(nvidiaDir, { recursive: true, force: true });
    mkdirSync(nvidiaDir);
  }
});

/** Windows の探し方 (`probeWindows`)。OS の名前だけ差し替えて、ffmpeg の返事を作る */
async function onWindows<T>(body: () => Promise<T>): Promise<T> {
  const before = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    return await body();
  } finally {
    Object.defineProperty(process, "platform", before);
  }
}

test("Windows で GPU が無ければ、行は 0 でソフトウェアにする", async () => {
  answer = () => 1;
  calls.length = 0;
  const { devices, message } = await onWindows(() => probe());
  expect(devices).toEqual([]);
  expect(liveHw("h264", 0, devices)).toBeNull();
  expect(hwChain("h264", 0, devices)).toEqual([]);
  expect(message).toContain("ソフトウェアでエンコードします");
  // /dev の探し方は使わない。NVENC は 0 番が落ちたら止め、QSV・AMF は 4 番まで H.264 だけ試す
  // (QSV は番号ごとに GPU のメモリへ移す形と CPU のメモリのまま渡す形、AMF は高画質の指定と古い世代向けの指定の 2 回ずつ)
  const lines = calls.map((argv) => argv.join(" "));
  expect(lines.filter((l) => l.includes("_nvenc"))).toHaveLength(1);
  expect(lines.filter((l) => l.includes("_qsv"))).toHaveLength(8);
  expect(lines.filter((l) => l.includes("_amf"))).toHaveLength(8);
  expect(lines.some((l) => l.includes("_vaapi"))).toBe(false);
});

test("Windows の QSV・AMF は、無いアダプタの番号 (既定のアダプタで開いて通ったもの) を行にしない", async () => {
  // N100 1 枚の機械 (#3615)。アダプタ 0 が Intel、1 が Microsoft Basic Render Driver で、2・3 は無い。
  // FFmpeg は無い番号を既定のアダプタ (Intel) で開くので、2・3 も試しのエンコードは通る
  const adapters = [
    "8086:46d1 (Intel(R) UHD Graphics)",
    "1414:008c (Microsoft Basic Render Driver)",
  ];
  const indexOf = (line: string) =>
    Number(
      /child_device=(\d+)|d3d11va=d3d:(\d+)/.exec(line)?.slice(1).find(Boolean),
    );
  answer = (argv) => {
    const line = argv.join(" ");
    if (!line.includes("_qsv") || line.includes("av1_")) return 1;
    return indexOf(line) === 1 ? 1 : 0;
  };
  logText = (argv) => {
    const n = indexOf(argv.join(" "));
    if (Number.isNaN(n)) return ""; // NVENC は Direct3D 11 のアダプタを選ばない
    const adapter = adapters[n];
    return [
      `[AVHWDeviceContext @ 0000020] [verbose] Selecting d3d11va adapter ${n}`,
      ...(adapter === undefined
        ? []
        : [`[AVHWDeviceContext @ 0000020] [info] Using device ${adapter}.`]),
    ].join("\r\n");
  };
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const log = spyOn(console, "log").mockImplementation(() => {});
  calls.length = 0;
  try {
    const { devices } = await onWindows(() => probe());
    expect(devices.map((d) => d.path)).toEqual(["qsv0"]);
    expect(devices[0]).toMatchObject({ qsv: ["hevc", "h264"], qsvSystem: [] });
    // 無い番号は H.264 を 1 回だけ試し、CPU のメモリから渡す形・ほかのコーデックでは試し直さない
    const lines = calls.map((argv) => argv.join(" "));
    for (const n of [2, 3]) {
      expect(
        lines.filter((l) => l.includes(`child_device=${n},`)),
      ).toHaveLength(1);
      expect(lines.filter((l) => l.includes(`d3d11va=d3d:${n}`))).toHaveLength(
        1,
      );
    }
    expect(log.mock.calls.map((args) => String(args[0]))).toContain(
      "[hwenc] h264_qsv (qsv2) は使いません。Direct3D 11 のアダプタ 2 番が無く、ffmpeg が既定のアダプタで開いたためです",
    );
  } finally {
    warn.mockRestore();
    log.mockRestore();
    logText = null;
  }
});

test("Windows は NVENC・QSV・AMF を番号ごとに試し、通った番号だけを行にする", async () => {
  // NVIDIA 1 枚 (AV1 は RTX 40 より前で無い)、Intel (アダプタ 1。0 は NVIDIA で QSV が落ちる)、AMD 無し
  answer = (argv) => {
    const line = argv.join(" ");
    if (line.includes("av1_")) return 1;
    if (line.includes("_nvenc -gpu 0")) return 0;
    if (line.includes("child_device=1")) return 0;
    return 1;
  };
  calls.length = 0;
  const { devices, message } = await onWindows(() => probe());
  expect(devices.map((d) => d.path)).toEqual(["nvidia0", "qsv1"]);
  expect(devices[0]).toMatchObject({
    label: "nvidia0 (NVIDIA)",
    gpu: 0,
    nvenc: ["hevc", "h264"],
    qsv: [],
    amf: [],
    videotoolbox: [],
    mediacodec: [],
    v4l2m2m: [],
  });
  expect(devices[1]).toMatchObject({
    label: "qsv1 (Intel)",
    gpu: 1,
    qsv: ["hevc", "h264"],
    nvenc: [],
  });
  expect(describeDevice(devices[1]!)).toBe("QSV: H.265 / H.264");
  expect(message).toBe(
    "デバイスが 2 個見つかり、2 個で GPU エンコードできます",
  );
  // 同じコーデックを両方で使える。QSV はアダプタの番号を添える
  expect(hwChain("h264", 1, devices)).toEqual([
    { device: "qsv1", kind: "qsv", gpu: 1 },
    { device: "nvidia0", kind: "nvenc", gpu: 0 },
  ]);
  // 通らなかった H.264 の番号 (AMF) では、AV1・H.265 を試さない
  const lines = calls.map((argv) => argv.join(" "));
  expect(lines.filter((l) => l.includes("_amf"))).toHaveLength(8);
  expect(lines.some((l) => l.includes("hevc_amf"))).toBe(false);
});

test("AMF は高画質の指定で落ちたら古い世代向けの指定で試し、通ったほうで録画する", async () => {
  // VCN 1.0 (Raven Ridge) らしい返事。アダプタ 0 の AMD で、AV1 は持たず、`-usage high_quality` を受けない
  answer = (argv) => {
    const line = argv.join(" ");
    if (!line.includes("d3d11va=d3d:0") || !line.includes("_amf")) return 1;
    if (line.includes("av1_amf")) return 1;
    return line.includes("-usage high_quality") ? 1 : 0;
  };
  failText = [
    "[h264_amf @ 0000020] encoder->Init() failed with error 9",
    "[vost#0:0/h264_amf @ 0000021] Error while opening encoder - maybe incorrect parameters such as bit_rate, rate, width or height.",
    "Error while filtering: Generic error in an external library",
    "Conversion failed!",
  ].join("\n");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const log = spyOn(console, "log").mockImplementation(() => {});
  calls.length = 0;
  try {
    const { devices } = await onWindows(() => probe());
    expect(devices.map((d) => d.path)).toEqual(["amf0"]);
    const device = devices[0]!;
    expect(device).toMatchObject({
      label: "amf0 (AMD)",
      gpu: 0,
      amf: ["hevc", "h264"],
      amfTranscoding: ["hevc", "h264"],
    });
    expect(describeDevice(device)).toBe(
      "AMF: H.265 (古い世代向けの指定) / H.264 (古い世代向けの指定)",
    );
    // 録画もライブも、その行の指定で GPU に載る
    const way = hwChain("h264", 0, devices)[0]!;
    expect(way).toEqual({
      device: "amf0",
      kind: "amf",
      gpu: 0,
      amfTranscoding: true,
    });
    expect(hwArgs(way, "h264").encoder.slice(0, 5)).toEqual([
      "h264_amf",
      "-usage",
      "transcoding",
      "-quality",
      "quality",
    ]);
    expect(liveHw("hevc", 0, devices)?.way).toMatchObject({
      kind: "amf",
      amfTranscoding: true,
    });
    // 高画質の指定を先に試し、落ちたときだけ古い世代向けの指定で試す
    const amf0 = calls
      .map((argv) => argv.join(" "))
      .filter((l) => l.includes("h264_amf") && l.includes("d3d11va=d3d:0"));
    expect(amf0).toHaveLength(2);
    expect(amf0[0]).toContain("-usage high_quality -quality high_quality");
    expect(amf0[1]).toContain("-usage transcoding -quality quality");
    // 落ちた理由は ffmpeg のエラーの最後の 3 行をログに出す。原因を持たない行 (開けなかったという行と Conversion failed!) は外す
    const logged = warn.mock.calls.map((args) => String(args[0]));
    expect(logged).toContain(
      "[hwenc] h264_amf (amf0) の試しのエンコードが落ちました (終了コード 1): [h264_amf @ 0000020] encoder->Init() failed with error 9 / Error while filtering: Generic error in an external library",
    );
    // 警告のあとに、古い世代向けの指定で使えることも出す
    expect(log.mock.calls.map((args) => String(args[0]))).toContain(
      "[hwenc] h264_amf (amf0) は古い世代向けの指定でエンコードできました。この指定で使います",
    );
  } finally {
    warn.mockRestore();
    log.mockRestore();
    failText = "";
  }
});

test("QSV は GPU のメモリへ移す形で落ちたら CPU のメモリのまま渡す形で試し、通ったほうで録画する", async () => {
  // HD Graphics 620 (Kaby Lake) の返事 (#2342)。アダプタ 0 の Intel で、`hwupload` が Direct3D 11 の入れ物を作れずに落ち、AV1 は持たない
  answer = (argv) => {
    const line = argv.join(" ");
    if (!line.includes("child_device=0,") || !line.includes("_qsv")) return 1;
    if (line.includes("av1_qsv")) return 1;
    return line.includes("hwupload") ? 1 : 0;
  };
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const log = spyOn(console, "log").mockImplementation(() => {});
  calls.length = 0;
  try {
    const { devices } = await onWindows(() => probe());
    expect(devices.map((d) => d.path)).toEqual(["qsv0"]);
    const device = devices[0]!;
    expect(device).toMatchObject({
      label: "qsv0 (Intel)",
      gpu: 0,
      qsv: ["hevc", "h264"],
      qsvSystem: ["hevc", "h264"],
    });
    expect(describeDevice(device)).toBe(
      "QSV: H.265 (CPU のメモリから渡す) / H.264 (CPU のメモリから渡す)",
    );
    // 録画もライブも、`hwupload` を挟まずに渡す。デバイスは同じ引数で開ける
    const way = hwChain("h264", 0, devices)[0]!;
    expect(way).toEqual({
      device: "qsv0",
      kind: "qsv",
      gpu: 0,
      qsvSystem: true,
    });
    const args = hwArgs(way, "h264");
    expect(args.filter).toEqual(["format=nv12"]);
    expect(args.device).toContain(
      "qsv=qs,child_device=0,child_device_type=d3d11va",
    );
    expect(liveHw("hevc", 0, devices)?.way).toMatchObject({
      kind: "qsv",
      qsvSystem: true,
    });
    // GPU のメモリへ移す形を先に試し、落ちたときだけ CPU のメモリのまま渡す形で試す
    const qsv0 = calls
      .map((argv) => argv.join(" "))
      .filter((l) => l.includes("h264_qsv") && l.includes("child_device=0,"));
    expect(qsv0).toHaveLength(2);
    expect(qsv0[0]).toContain("hwupload");
    expect(qsv0[1]).not.toContain("hwupload");
    expect(log.mock.calls.map((args) => String(args[0]))).toContain(
      "[hwenc] h264_qsv (qsv0) は GPU のメモリへ移せなかったため、CPU のメモリのまま渡してエンコードします",
    );
  } finally {
    warn.mockRestore();
    log.mockRestore();
  }
});

test("QSV は GPU のメモリへ移す形が通れば、CPU のメモリのまま渡す形を試さない", async () => {
  answer = (argv) => {
    const line = argv.join(" ");
    return line.includes("child_device=0,") && line.includes("_qsv") ? 0 : 1;
  };
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  calls.length = 0;
  try {
    const { devices } = await onWindows(() => probe());
    expect(devices[0]).toMatchObject({
      qsv: ["av1", "hevc", "h264"],
      qsvSystem: [],
    });
    expect(hwArgs(hwChain("h264", 0, devices)[0]!, "h264").filter).toContain(
      "hwupload",
    );
    const lines = calls.map((argv) => argv.join(" "));
    expect(
      lines.some(
        (l) =>
          l.includes("child_device=0,") &&
          l.includes("_qsv") &&
          !l.includes("hwupload"),
      ),
    ).toBe(false);
  } finally {
    warn.mockRestore();
  }
});

test("QSV もデコードから GPU で通せるかを試し、通ったコーデックはライブでデコードから GPU に載せる", async () => {
  // N100 らしい返事。アダプタ 0 の Intel で、H.264・H.265 は QSV のデコーダからエンコードまで通り、AV1 はデコードから GPU だけ落ちる
  answer = (argv) => {
    const line = argv.join(" ");
    if (line.includes("-f mpegts")) return 0; // 試し素材を作る (CPU)
    if (!line.includes("child_device=0,") || !line.includes("_qsv")) return 1;
    return line.includes("mpeg2_qsv") && line.includes("av1_qsv") ? 1 : 0;
  };
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  calls.length = 0;
  try {
    const { devices } = await onWindows(() => probe());
    expect(devices.map((d) => d.path)).toEqual(["qsv0"]);
    const device = devices[0]!;
    expect(device.qsv).toEqual(["av1", "hevc", "h264"]);
    expect(device.full).toEqual(["hevc", "h264"]);
    expect(describeDevice(device)).toBe(
      "QSV: AV1 / H.265 / H.264、ライブはデコードから GPU: H.265 / H.264",
    );
    expect(liveHw("h264", 0, devices)).toEqual({
      way: { device: "qsv0", kind: "qsv", gpu: 0 },
      full: true,
    });
    expect(liveHw("av1", 0, devices)?.full).toBe(false);
    // ライブと同じ引数で、試し素材を QSV のデコーダで読み、vpp_qsv でインタレ解除してエンコードする
    const full = calls
      .map((argv) => argv.join(" "))
      .find((l) => l.includes("h264_qsv") && l.includes("mpeg2_qsv"));
    expect(full).toContain(
      "-hwaccel qsv -hwaccel_output_format qsv -hwaccel_device qs -c:v mpeg2_qsv -i ",
    );
    expect(full).toContain(
      "-vf vpp_qsv=deinterlace=advanced:rate=field,setsar=16*h/(9*w) -c:v h264_qsv -preset:v veryfast",
    );
  } finally {
    warn.mockRestore();
  }
});

test("AMF は高画質の指定が通れば、古い世代向けの指定を試さない", async () => {
  answer = (argv) => {
    const line = argv.join(" ");
    return line.includes("d3d11va=d3d:0") && line.includes("_amf") ? 0 : 1;
  };
  calls.length = 0;
  const { devices } = await onWindows(() => probe());
  expect(devices.map((d) => d.path)).toEqual(["amf0"]);
  expect(devices[0]).toMatchObject({
    amf: ["av1", "hevc", "h264"],
    amfTranscoding: [],
    qsvSystem: [],
  });
  expect(hwChain("av1", 0, devices)).toEqual([
    { device: "amf0", kind: "amf", gpu: 0 },
  ]);
  const lines = calls.map((argv) => argv.join(" "));
  expect(
    lines.some(
      (l) => l.includes("d3d11va=d3d:0") && l.includes("-usage transcoding"),
    ),
  ).toBe(false);
});

/*
 * **試しのエンコードは録画と同じ 1920x1080 で試す** (`PROBE_SOURCE`)。RX 9070 XT の av1_amf は 256x256 の試験映像を
 * `encoder->Init() failed with error 5` で開けず、1920x1080 なら通った。小さい大きさで試すと、録画では使える AV1 が出なかった
 */
test("試しのエンコードは録画と同じ 1920x1080 で試し、小さい大きさで落ちる AV1 も使える", async () => {
  // RX 9070 XT らしい返事。アダプタ 0 の AMD で、av1_amf は 256x256 だと開けない
  answer = (argv) => {
    const line = argv.join(" ");
    if (!line.includes("d3d11va=d3d:0") || !line.includes("_amf")) return 1;
    return line.includes("av1_amf") && line.includes("s=256x256") ? 1 : 0;
  };
  calls.length = 0;
  const { devices } = await onWindows(() => probe());
  expect(devices[0]).toMatchObject({
    path: "amf0",
    amf: ["av1", "hevc", "h264"],
    amfTranscoding: [],
  });
  const sources = calls
    .map((argv) => argv[argv.indexOf("-i") + 1])
    .filter((input) => input?.startsWith("nullsrc"));
  expect(sources.length).toBeGreaterThan(0);
  expect(new Set(sources)).toEqual(new Set(["nullsrc=s=1920x1080:r=30:d=0.2"]));
});

test("AMF の AV1 が開けなければ、AMF のエラーの行をログに出し、AV1 だけ外す", async () => {
  answer = (argv) => {
    const line = argv.join(" ");
    if (!line.includes("d3d11va=d3d:0") || !line.includes("_amf")) return 1;
    return line.includes("av1_amf") ? 1 : 0;
  };
  failText = [
    "[av1_amf @ 0000020] [error] encoder->Init() failed with error 5",
    "[vost#0:0/av1_amf @ 0000021] [error] Error while opening encoder - maybe incorrect parameters such as bit_rate, rate, width or height.",
    "[vf#0:0 @ 0000022] [error] Error while filtering: Internal bug, should not have happened",
    "[out#0/null @ 0000023] [error] Nothing was written into output file, because at least one of its streams received no packets.",
    "Conversion failed!",
  ].join("\n");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    const { devices } = await onWindows(() => probe());
    expect(devices[0]).toMatchObject({ path: "amf0", amf: ["hevc", "h264"] });
    // 高画質の指定と古い世代向けの指定の両方で落ちたことを、エンコーダ・デバイス・指定と ffmpeg のエラーの行で出す
    // (GPU の無い番号の NVENC・QSV・AMF も同じ返事で落ちるので、AMD の 0 番の AV1 の行だけ見る)
    expect(
      warn.mock.calls
        .map((args) => String(args[0]))
        .filter((line) => line.startsWith("[hwenc] av1_amf (amf0")),
    ).toEqual([
      "[hwenc] av1_amf (amf0) の試しのエンコードが落ちました (終了コード 1): [av1_amf @ 0000020] encoder->Init() failed with error 5 / [vf#0:0 @ 0000022] Error while filtering: Internal bug, should not have happened",
      "[hwenc] av1_amf (amf0、古い世代向けの指定) の試しのエンコードが落ちました (終了コード 1): [av1_amf @ 0000020] encoder->Init() failed with error 5 / [vf#0:0 @ 0000022] Error while filtering: Internal bug, should not have happened",
    ]);
  } finally {
    warn.mockRestore();
    log.mockRestore();
    failText = "";
  }
});

/** Mac の探し方 (`probeMac`)。Windows と同じく OS の名前だけ差し替える */
async function onMac<T>(body: () => Promise<T>): Promise<T> {
  const before = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "darwin" });
  try {
    return await body();
  } finally {
    Object.defineProperty(process, "platform", before);
  }
}

test("Mac でハードウェアのエンコーダが見えなければ、行は 0 でソフトウェアにする", async () => {
  answer = () => 1;
  calls.length = 0;
  const { devices, message } = await onMac(() => probe());
  expect(devices).toEqual([]);
  expect(liveHw("hevc", 0, devices)).toBeNull();
  expect(message).toContain("ソフトウェアでエンコードします");
  // VideoToolbox の H.265 と H.264 だけを試す (AV1 のエンコーダは無い)。/dev の探し方は使わない
  const lines = calls.map((argv) => argv.join(" "));
  expect(lines).toHaveLength(2);
  expect(lines.every((l) => /(hevc|h264)_videotoolbox/.test(l))).toBe(true);
});

test("Mac は VideoToolbox の 1 行で、通ったコーデックだけ使う", async () => {
  answer = (argv) => (argv.join(" ").includes("hevc_videotoolbox") ? 1 : 0);
  const { devices, message } = await onMac(() => probe());
  expect(devices).toHaveLength(1);
  expect(devices[0]).toMatchObject({
    path: "videotoolbox",
    label: "videotoolbox (Apple)",
    videotoolbox: ["h264"],
    mediacodec: [],
    v4l2m2m: [],
    vaapi: [],
  });
  expect(describeDevice(devices[0]!)).toBe("VideoToolbox: H.264");
  expect(message).toBe(
    "デバイスが 1 個見つかり、1 個で GPU エンコードできます",
  );
  expect(hwChain("h264", 0, devices)).toEqual([
    { device: "videotoolbox", kind: "videotoolbox" },
  ]);
  expect(hwChain("hevc", 0, devices)).toEqual([]);
});

/** Android の探し方 (`probeAndroid`)。OS の名前と、アプリが渡すエンコーダの名前を差し替える */
async function onAndroid<T>(
  encoders: string,
  body: () => Promise<T>,
): Promise<T> {
  const before = Object.getOwnPropertyDescriptor(process, "platform")!;
  const encodersBefore = config.mediacodecEncoders;
  Object.defineProperty(process, "platform", { value: "android" });
  config.mediacodecEncoders = encoders;
  try {
    return await body();
  } finally {
    Object.defineProperty(process, "platform", before);
    config.mediacodecEncoders = encodersBefore;
  }
}

test("Android でハードウェアのエンコーダの名前が無ければ、何も試さずにソフトウェアにする", async () => {
  answer = () => 0;
  calls.length = 0;
  const { devices, message } = await onAndroid("", () => probe());
  expect(devices).toEqual([]);
  // 名前を渡さずに試すと、ソフトウェアの c2.android.* が開いて通ってしまう。/dev の探し方も使わない
  expect(calls).toEqual([]);
  expect(liveHw("h264", 0, devices)).toBeNull();
  expect(message).toBe(
    "MediaCodec のハードウェアのエンコーダが見つかりません。ソフトウェアでエンコードします",
  );
});

test("Android は名前のあるコーデックだけを名前で試し、通ったものを MediaCodec の 1 行にする", async () => {
  answer = (argv) => (argv.join(" ").includes("hevc_mediacodec") ? 1 : 0);
  calls.length = 0;
  const { devices, message } = await onAndroid(
    "hevc=c2.qti.hevc.encoder,h264=c2.qti.avc.encoder",
    () => probe(),
  );
  const lines = calls.map((argv) => argv.join(" "));
  expect(lines).toHaveLength(2);
  expect(
    lines.some((l) =>
      l.includes(
        "hevc_mediacodec -ndk_codec 1 -codec_name c2.qti.hevc.encoder",
      ),
    ),
  ).toBe(true);
  expect(
    lines.some((l) =>
      l.includes("h264_mediacodec -ndk_codec 1 -codec_name c2.qti.avc.encoder"),
    ),
  ).toBe(true);
  expect(devices).toHaveLength(1);
  expect(devices[0]).toMatchObject({
    path: "mediacodec",
    label: "mediacodec (Android)",
    mediacodec: ["h264"],
    v4l2m2m: [],
    mediacodecNames: { h264: "c2.qti.avc.encoder" },
    vaapi: [],
  });
  expect(describeDevice(devices[0]!)).toBe("MediaCodec: H.264");
  expect(message).toBe(
    "デバイスが 1 個見つかり、1 個で GPU エンコードできます",
  );
  expect(hwChain("h264", 0, devices)).toEqual([
    {
      device: "mediacodec",
      kind: "mediacodec",
      codecName: "c2.qti.avc.encoder",
    },
  ]);
  expect(hwChain("hevc", 0, devices)).toEqual([]);
});

test("Android で名前を渡したエンコーダがどれも落ちれば、行は 0 でソフトウェアにする", async () => {
  answer = () => 1;
  const { devices, message } = await onAndroid("h264=c2.qti.avc.encoder", () =>
    probe(),
  );
  expect(devices).toEqual([]);
  expect(message).toBe(
    "MediaCodec のハードウェアのエンコーダでエンコードできません。ソフトウェアでエンコードします",
  );
});

/*
 * **一時フォルダを作れなくても、確かめ終わる。** 例外のままにすると `hwReady` を待つ録画のエンコードが全部失敗し、
 * 起動も受け取り手の無い例外で止まりうる
 */
test("一時フォルダを作れなければ、デコードから GPU だけを諦めて確かめ終わる", async () => {
  answer = i965;
  const before = process.env["TMPDIR"];
  process.env["TMPDIR"] = join(dir, "missing");
  try {
    const { probed, devices } = await probe();
    expect(probed).toBe(true);
    expect(devices[0]?.vaapi).toEqual(["hevc", "h264"]);
    expect(devices[0]?.full).toEqual([]);
  } finally {
    if (before === undefined) delete process.env["TMPDIR"];
    else process.env["TMPDIR"] = before;
  }
});

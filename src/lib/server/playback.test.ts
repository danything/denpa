import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { concatBytes } from "@danything/arib/bytes";
import { MmtServiceFilter } from "@danything/arib/mmt-service-filter";
import { CLOCK, WRAP } from "@danything/arib/pes";
import { PACKET, SYNC } from "@danything/arib/psi";
import { packetize, patSection, programMap } from "@danything/arib/synth";
import {
  AUDIO_TICKS,
  FRAME_TICKS,
  packetizePes,
  pes,
} from "@danything/arib/synth-av";
import { SynthMmtAv } from "@danything/arib/synth-mmt-av";
import { eq } from "drizzle-orm";

import { DUAL_MONO } from "#lib/arib.js";
import {
  CODEC_HEADER,
  OFFSET_HEADER,
  ORIGIN_HEADER,
  PACE_HEADER,
  RUNG_HEADER,
} from "#lib/ts/playback.js";
import { sinceHead } from "#lib/ts/seek.js";

import { mkvFromClip, notStartable } from "../../../tests/fake/mkv-clip";
import type { LiveHw } from "./hwenc";

/**
 * **録画の観方を決めて流す** (`server/playback.ts`)。ffprobe は偽物 (ファイル名で中身を答える)、
 * 元の TS は合成したもの。DB は一時ファイルへ (変えた設定は終わったら戻す)
 */
const dir = mkdtempSync(join(tmpdir(), "denpa-playback-"));
const { config } = await import("./config");
const before = {
  db: config.dbPath,
  ffprobe: config.ffprobe,
  ffmpeg: config.ffmpeg,
};
config.dbPath = join(dir, "denpa.db");
afterAll(() => {
  config.dbPath = before.db;
  config.ffprobe = before.ffprobe;
  config.ffmpeg = before.ffmpeg;
  rmSync(dir, { recursive: true, force: true });
});

/** 偽 ffprobe。ファイル名に h264 / av1 / hevc があればその中身を、無ければ読めない (終了コード 1 で終わる) */
const PROBE = join(dir, "ffprobe");
writeFileSync(
  PROBE,
  [
    "#!/bin/sh",
    "for last; do :; done",
    'case "$last" in',
    `  *h264*) echo '{"streams":[{"codec_type":"video","codec_name":"h264","profile":"High","level":40},{"codec_type":"audio","codec_name":"opus","tags":{"title":"主音声"}},{"codec_type":"audio","codec_name":"opus","tags":{"title":"副音声"}}],"format":{"duration":"1790.5"}}' ;;`,
    `  *av1*) echo '{"streams":[{"codec_type":"video","codec_name":"av1","profile":"Main","level":8,"pix_fmt":"yuv420p"},{"codec_type":"audio","codec_name":"opus","tags":{"title":"主音声"}}],"format":{"duration":"1790.5"}}' ;;`,
    `  *hlg-hevc*) echo '{"streams":[{"codec_type":"video","codec_name":"hevc","profile":"Main 10","level":153,"color_transfer":"arib-std-b67"},{"codec_type":"audio","codec_name":"opus","tags":{"title":"主音声"}}],"format":{"duration":"1790.5"}}' ;;`,
    `  *hevc*) echo '{"streams":[{"codec_type":"video","codec_name":"hevc","profile":"Main","level":123},{"codec_type":"audio","codec_name":"opus","tags":{"title":"主音声"}}],"format":{"duration":"1790.5"}}' ;;`,
    "  *) exit 1 ;;",
    "esac",
  ].join("\n"),
);
chmodSync(PROBE, 0o755);
config.ffprobe = PROBE;

const { hwEncode } = await import("./hwenc");
const { orm } = await import("./db");
const { recordings, services } = await import("./schema");
const { transcodesInUse } = await import("./device-use");
const { holdTranscode } = await import("./live");
const { readPace } = await import("./pace");
const {
  audioOnlyArgs,
  copyArgs,
  fileAudioBody,
  fileTranscodeArgs,
  mediaInfo,
  mmtsTranscodeArgs,
  playbackPlan,
  presented,
  rawOffset,
  rulerOf,
  speechInput,
  streamResponse,
  transcodeBody,
  tsOffset,
  tsChapters,
  tsTranscodeArgs,
  watchProgress,
} = await import("./playback");

/**
 * **その場の変換の残りが `room` 本になるまで枠を取る。** 返す関数で返す。
 * 本数は測る前の 1 つの枠 (GPU が無ければ 2 本。`encode-room.transcodeRoom`) から出るので、テストは残りの本数で書く
 */
function fillTo(room: number): () => void {
  const held: NonNullable<ReturnType<typeof holdTranscode>>[] = [];
  for (;;) {
    const slot = holdTranscode("h264");
    if (slot === null) break;
    held.push(slot);
  }
  for (let i = 0; i < room; i++) held.pop()?.release();
  return () => {
    for (const slot of held) slot.release();
  };
}

const media = join(dir, "media");
mkdirSync(media);
const h264 = join(media, "a-h264.mkv");
const av1 = join(media, "a-av1.mkv");
const hevc = join(media, "a-hevc.mkv");
const unknown = join(media, "a-unknown.mkv");
const unknownHevc = join(media, "a-unknown [H265].mkv");
for (const path of [h264, av1, hevc, unknown, unknownHevc])
  writeFileSync(path, "mkv");

/**
 * 先頭のほかに始めてよいキーフレームが無い、75 秒の H.264 のエンコード済み (MediaCodec の intra-refresh の形。`clean-start.test.ts`)。
 * 名前に h264 を入れて、偽 ffprobe に H.264 と答えさせる
 */
const longH264 = join(media, "long-h264.mkv");
writeFileSync(
  longH264,
  mkvFromClip(
    new Uint8Array(
      readFileSync(
        new URL("../../../tests/fake/live-h264.mp4", import.meta.url),
      ),
    ),
    75,
    "主音声",
    (data, at) => (at > 0 ? notStartable(data) : data),
  ),
);

/** 合成した元の TS。映像と音声の PES に空のパケットを挟む (`ts/seek.test.ts` と同じ作り) */
function synthTs(start: number, seconds: number): Uint8Array {
  const filler = new Uint8Array(PACKET).fill(0xff);
  filler.set([SYNC, 0x1f, 0xff, 0x10]);
  const parts: Uint8Array[] = [];
  let audio = 0;
  for (let frame = 0; frame * FRAME_TICKS < seconds * CLOCK; frame++) {
    const at = frame * FRAME_TICKS;
    while (audio * AUDIO_TICKS <= at) {
      parts.push(
        packetizePes(
          0x111,
          pes(0xc0, start + audio * AUDIO_TICKS, new Uint8Array(7)),
          audio,
        ).packets,
      );
      audio++;
    }
    parts.push(
      packetizePes(0x100, pes(0xe0, start + at, new Uint8Array(200)), frame)
        .packets,
    );
    for (let i = 0; i < 20; i++) parts.push(filler);
  }
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
const TS_START = 5_000_000;
const ts = join(media, "a.m2ts");
writeFileSync(ts, synthTs(TS_START, 60));

/** 4K の局の元の録画 (`.mmts`)。偽の放送と同じ素材を 1 局に絞って書く (`recorder.ts`) */
const UHD_SERVICE = 301;
const mmts = join(media, "a.mmts");
{
  const av = new SynthMmtAv({
    serviceId: UHD_SERVICE,
    mptPacketId: 0x9000,
    startMs: Date.UTC(2026, 10, 11, 12),
  });
  const filter = new MmtServiceFilter(UHD_SERVICE);
  writeFileSync(
    mmts,
    concatBytes(Array.from({ length: 40 }, () => filter.filter(av.next()))),
  );
}

const now = Date.now();
let nextId = 1;
/** 録画の行を作って読み戻す */
function seed(values: Partial<typeof recordings.$inferInsert>) {
  const id = nextId++;
  orm()
    .insert(recordings)
    .values({
      id,
      service_id: 1,
      name: "番組",
      start_at: now,
      end_at: now + 60_000,
      finished_at: now + 60_000,
      created_at: now,
      updated_at: now,
      ...values,
    })
    .run();
  return orm().select().from(recordings).where(eq(recordings.id, id)).get()!;
}

/** 4K の局の元の録画だけを持つ録画の行。局の行も入れる (放送の service_id を引く。`encoder.aribServiceId`) */
function uhdRecording() {
  const id = 6_554_700_000 + UHD_SERVICE;
  orm()
    .insert(services)
    .values({
      id,
      service_id: UHD_SERVICE,
      network_id: 0x000b,
      name: "4K テスト",
      type: "CATV",
      service_type: 1,
      transport: "tlv",
      updated_at: now,
    })
    .onConflictDoNothing()
    .run();
  return seed({ service_id: id, ts_path: mmts });
}

/** TS で送る 4K の局の放送の番号。元の TS の先頭に、映像が HEVC (0x24) の PAT と PMT を置く */
const HEVC_TS_SERVICE = 0x0400;
const hevcTs = join(media, "a-uhd.m2ts");
writeFileSync(
  hevcTs,
  concatBytes([
    packetize(0x0000, patSection([[HEVC_TS_SERVICE, 0x1f0]])),
    packetize(
      0x1f0,
      programMap(HEVC_TS_SERVICE, 0x100, [
        [0x24, 0x100],
        [0x11, 0x111],
      ]),
    ),
    synthTs(TS_START, 60),
  ]),
);

/** TS で送る 4K の局の元の TS だけを持つ録画の行。局の行も入れる (放送の service_id を引く) */
function hevcTsRecording() {
  const id = 6_554_700_000 + HEVC_TS_SERVICE;
  orm()
    .insert(services)
    .values({
      id,
      service_id: HEVC_TS_SERVICE,
      network_id: 0x000b,
      name: "4K テスト (TS)",
      type: "CATV",
      service_type: 1,
      transport: "ts",
      updated_at: now,
    })
    .onConflictDoNothing()
    .run();
  return seed({ service_id: id, ts_path: hevcTs });
}

describe("何を出せるか (playbackPlan)", () => {
  test("H.264 だけエンコードした録画: ファイル・詰め替え・AV1 への変換。物差しはエンコード済み", async () => {
    const plan = await playbackPlan(seed({ library_path: h264 }));
    expect(plan?.info).toEqual({
      duration: 1790.5,
      axis: "encoded",
      audios: [
        { id: "0", label: "主音声" },
        { id: "1", label: "副音声" },
      ],
      offers: [
        {
          codec: "h264",
          way: "file",
          source: "encoded",
          codecs: "avc1.640028,opus",
        },
        { codec: "h264", way: "stream", codecs: "avc1.640028,mp4a.40.2" },
        { codec: "av1", way: "stream", codecs: "av01.0.08M.08,Opus" },
      ],
      ruler: { kept: null, skip: 0 },
    });
  });

  test("両方エンコードして元の TS も残した録画: どちらも詰め替え、MPEG-2 もそのまま出す", async () => {
    const plan = await playbackPlan(
      seed({
        library_path: av1,
        alt_path: h264,
        ts_path: ts,
        encode_skip: 0.5,
      }),
    );
    expect(plan?.info.offers).toEqual([
      {
        codec: "av1",
        way: "file",
        source: "encoded",
        codecs: "av01.0.08M.08,opus",
      },
      { codec: "h264", way: "file", source: "alt", codecs: "avc1.640028,opus" },
      { codec: "h264", way: "stream", codecs: "avc1.640028,mp4a.40.2" },
      { codec: "av1", way: "stream", codecs: "av01.0.08M.08,Opus" },
      { codec: "mpeg2", way: "raw" },
    ]);
    expect(plan?.skip).toBe(0.5);
  });

  test("CM を切った録画・捨てた先頭を覚えていない録画では MPEG-2 を出さない", async () => {
    const cut = await playbackPlan(
      seed({
        library_path: h264,
        ts_path: ts,
        encode_skip: 0.5,
        cm_kept: [{ start: 0, end: 10 }],
      }),
    );
    expect(cut?.info.offers.some((offer) => offer.codec === "mpeg2")).toBe(
      false,
    );
    const old = await playbackPlan(seed({ library_path: h264, ts_path: ts }));
    expect(old?.info.offers.some((offer) => offer.codec === "mpeg2")).toBe(
      false,
    );
  });

  // アプリは再生位置を元の TS の時刻に戻し、録画の先頭の放送時刻に足して実況のコメントを合わせる (docs/api.md)
  test("エンコードした物差しには、元の TS の時刻に戻す直し方 (ruler) を付ける。元の TS の物差しには付けない", async () => {
    const cut = await playbackPlan(
      seed({
        library_path: h264,
        ts_path: ts,
        encode_skip: 0.5,
        cm_kept: [{ start: 3, end: 10 }],
      }),
    );
    expect(cut?.info.ruler).toEqual({
      kept: [{ start: 3, end: 10 }],
      skip: 0.5,
    });
    const skipped = await playbackPlan(
      seed({ library_path: h264, ts_path: ts, encode_skip: 0.5 }),
    );
    expect(skipped?.info.ruler).toEqual({ kept: null, skip: 0.5 });
    const tsOnly = await playbackPlan(seed({ ts_path: ts }));
    expect(tsOnly?.info.ruler).toBeUndefined();
  });

  test("元の TS だけ: TS から変換と MPEG-2。物差しは TS の先頭、尺は最後の映像まで", async () => {
    const plan = await playbackPlan(seed({ ts_path: ts }));
    expect(plan?.info.axis).toBe("ts");
    expect(plan?.info.offers).toEqual([
      { codec: "h264", way: "stream", codecs: "avc1.640029,mp4a.40.2" },
      { codec: "av1", way: "stream", codecs: "av01.0.08M.08,Opus" },
      { codec: "mpeg2", way: "raw" },
    ]);
    expect(plan?.info.duration).toBeCloseTo(
      (Math.ceil((60 * CLOCK) / FRAME_TICKS) - 1) * (FRAME_TICKS / CLOCK),
      3,
    );
    // 番組表の音声が無ければ「音声」1 つ (`arib.audioTracks`)
    expect(plan?.info.audios).toHaveLength(1);
    expect(plan?.ts?.head).toBe(TS_START);
  });

  test("4K の局の元の録画だけ: 放送の HEVC の詰め替えと H.264・AV1 への変換。MPEG-2 は出さない。物差しは録画の先頭", async () => {
    const plan = await playbackPlan(uhdRecording());
    expect(plan?.info.axis).toBe("ts");
    expect(plan?.info.broadcast).toBe("hevc");
    expect(plan?.info.offers).toEqual([
      { codec: "hevc", way: "stream", codecs: "hvc1.2.4.L153.B0,mp4a.40.2" },
      { codec: "h264", way: "stream", codecs: "avc1.640029,mp4a.40.2" },
      { codec: "av1", way: "stream", codecs: "av01.0.08M.08,Opus" },
    ]);
    expect(plan?.ts).toBeNull();
    expect(plan?.mmts?.duration).toBeGreaterThan(3);
    // 素材は Level 1 の小さな HEVC。4K の型に収まるので、名乗るのは 4K の型
    expect(plan?.mmts?.video).toBe("hvc1.2.4.L30.90");
  });

  test("TS で送る 4K の局の元の TS だけ: PMT で見分けて、放送の HEVC を写したものと H.264・AV1 への変換。MPEG-2 は出さない", async () => {
    const plan = await playbackPlan(hevcTsRecording());
    expect(plan?.info.axis).toBe("ts");
    expect(plan?.info.broadcast).toBe("hevc");
    expect(plan?.info.offers).toEqual([
      { codec: "hevc", way: "stream", codecs: "hvc1.2.4.L153.B0,mp4a.40.2" },
      { codec: "h264", way: "stream", codecs: "avc1.640029,mp4a.40.2" },
      { codec: "av1", way: "stream", codecs: "av01.0.08M.08,Opus" },
    ]);
    expect(plan?.broadcast).toBe("hevc");
    expect(plan?.ts?.head).toBe(TS_START);
  });

  test("録っている最中の TS は出さない (追っかけ再生の受け持ち)。何も無ければ null", async () => {
    expect(
      await playbackPlan(seed({ ts_path: ts, finished_at: null })),
    ).toBeNull();
  });

  test("中身を読めないエンコード済みは、置き場の名前のコーデックとみなしてファイルだけ", async () => {
    const plan = await playbackPlan(seed({ library_path: unknown }));
    expect(plan?.info.offers).toEqual([
      { codec: "av1", way: "file", source: "encoded" },
    ]);
    const named = await playbackPlan(seed({ library_path: unknownHevc }));
    expect(named?.info.offers).toEqual([
      { codec: "hevc", way: "file", source: "encoded" },
    ]);
  });

  test("H.265 もある録画: ファイルと詰め替えは出すが、H.265 への変換は出さない", async () => {
    const plan = await playbackPlan(
      seed({ library_path: av1, hevc_path: hevc, alt_path: h264 }),
    );
    expect(plan?.info.offers).toEqual([
      {
        codec: "av1",
        way: "file",
        source: "encoded",
        codecs: "av01.0.08M.08,opus",
      },
      {
        codec: "hevc",
        way: "file",
        source: "hevc",
        codecs: "hvc1.1.6.L123.90,opus",
      },
      { codec: "h264", way: "file", source: "alt", codecs: "avc1.640028,opus" },
      { codec: "hevc", way: "stream", codecs: "hvc1.1.6.L123.90,mp4a.40.2" },
      { codec: "h264", way: "stream", codecs: "avc1.640028,mp4a.40.2" },
      { codec: "av1", way: "stream", codecs: "av01.0.08M.08,Opus" },
    ]);
    // H.265 のエンコード済みが無ければ H.265 は出さない (その場の変換では作らない)
    const none = await playbackPlan(seed({ library_path: av1 }));
    expect(none?.info.offers.some((offer) => offer.codec === "hevc")).toBe(
      false,
    );
  });
});

describe("エンコード済みが無い録画のチャプター (tsChapters)", () => {
  test("検出した CM の区間 (元の TS の先頭からの秒) から、本編と CM を交互に並べる", async () => {
    const rec = seed({ ts_path: ts, cm_ranges: [{ start: 10, end: 25 }] });
    const chapters = await tsChapters(rec);
    expect(chapters.map((chapter) => [chapter.start, chapter.title])).toEqual([
      [0, "本編"],
      [10, "CM"],
      [25, "本編"],
    ]);
    expect(chapters.at(-1)?.end).toBeCloseTo(60, 0);
  });

  test("検出していなければ空", async () => {
    expect(await tsChapters(seed({ ts_path: ts }))).toEqual([]);
    expect(await tsChapters(seed({ ts_path: ts, cm_ranges: [] }))).toEqual([]);
  });
});

describe("ffmpeg の引数", () => {
  test("詰め替え: 映像は写し、時刻はファイルのまま。AV1 の音声は Opus", () => {
    const args = copyArgs("/m/a.mkv", 612.5, 1, "av1");
    const joined = args.join(" ");
    expect(args.indexOf("-ss")).toBeLessThan(args.indexOf("-i"));
    expect(args[args.indexOf("-ss") + 1]).toBe("612.500");
    expect(joined).toContain(
      "-copyts -i /m/a.mkv -map 0:v:0 -map 0:a:1? -c:v copy -c:a libopus",
    );
    expect(joined).toContain(
      "-movflags +empty_moov+default_base_moof+frag_discont+negative_cts_offsets",
    );
    expect(args.at(-1)).toBe("pipe:1");
    expect(copyArgs("/m/a.mkv", 0, 0, "h264")).not.toContain("-ss");
  });

  test("H.265 の詰め替え: hvc1 と名乗らせ、音声は AAC", () => {
    const joined = copyArgs("/m/a.mkv", 0, 0, "hevc").join(" ");
    expect(joined).toContain("-c:v copy -tag:v hvc1 -c:a aac");
    expect(copyArgs("/m/a.mkv", 0, 0, "h264")).not.toContain("-tag:v");
  });

  test("エンコード済みの変換: インタレ解除を挟まない", () => {
    const args = fileTranscodeArgs("/m/a.mkv", 30, 0, "h264", null);
    expect(args).not.toContain("-vf");
    expect(args.join(" ")).toContain("-ss 30.000 -copyts -i /m/a.mkv");
    expect(args.join(" ")).toContain("-c:v libx264");
  });

  test("手前に始められるキーフレームが無いときの変換: IRAP でないコマからでもデコーダにコマを出させる", () => {
    const args = fileTranscodeArgs(
      "/m/a.mkv",
      30,
      0,
      "h264",
      null,
      0,
      null,
      false,
      true,
    );
    expect(args.join(" ")).toContain(
      "-flags2 +showall -ss 30.000 -copyts -i /m/a.mkv",
    );
    expect(fileTranscodeArgs("/m/a.mkv", 30, 0, "h264", null)).not.toContain(
      "-flags2",
    );
  });

  test("TS の変換: 標準入力から、局を名指しして、出力の時刻をずらす", () => {
    const track = {
      id: "0:sub",
      stream: 0,
      side: "sub" as const,
      label: "副音声",
    };
    const args = tsTranscodeArgs(1024, track, "h264", null, -12345.5);
    const joined = args.join(" ");
    expect(joined).toContain(
      "-copyts -f mpegts -i pipe:0 -map 0:p:1024:v:0 -map 0:p:1024:a:0?",
    );
    expect(joined).toContain("-vf bwdif");
    expect(joined).toContain("-fps_mode passthrough");
    // 上限と passthrough を一緒に渡すと ffmpeg が断る (録画 467 で変換が始まらなかった)
    expect(args).not.toContain("-fpsmax");
    expect(joined).toContain("-af pan=stereo|c0=c1|c1=c1");
    expect(args[args.indexOf("-output_ts_offset") + 1]).toBe("-12345.500000");
  });

  test("TS で送る 4K の局の TS の変換: H.265 は映像を写し、ほかは縮めて SDR にする", () => {
    const track = { id: "0", stream: 0, side: "both" as const, label: "音声" };
    const copy = tsTranscodeArgs(1024, track, "hevc", null, 0, 0, "hevc");
    const joined = copy.join(" ");
    expect(joined).toContain("-c:v copy -tag:v hvc1");
    // 写す映像にフィルタとコマの扱いは付けられない
    expect(copy).not.toContain("-vf");
    expect(copy).not.toContain("-fps_mode");
    expect(copy[copy.indexOf("-movflags") + 1]).toContain("+delay_moov");
    // 音声は AAC (MSE は LATM を受け取らない)
    expect(joined).toContain("-c:a aac");
    const h264 = tsTranscodeArgs(1024, track, "h264", null, 0, 1, "hevc");
    expect(h264[h264.indexOf("-vf") + 1]).toContain("tonemap");
    expect(h264.join(" ")).not.toContain("bwdif");
  });

  test("V4L2 M2M で変換するときは moov を最初の塊のあとに書く (SPS・PPS を extradata に出さない)", () => {
    const v4l2: LiveHw = {
      way: { device: "v4l2m2m", kind: "v4l2m2m" },
      full: false,
    };
    const track = { id: "0", stream: 0, side: "both" as const, label: "音声" };
    const movflags = (args: string[]) => args[args.indexOf("-movflags") + 1];
    for (const args of [
      fileTranscodeArgs("/m/a.mkv", 0, 0, "h264", v4l2),
      tsTranscodeArgs(1024, track, "h264", v4l2, 0),
      mmtsTranscodeArgs("h264", v4l2),
    ]) {
      expect(args.join(" ")).toContain("_v4l2m2m");
      expect(movflags(args)).toContain("+delay_moov");
    }
    expect(
      movflags(fileTranscodeArgs("/m/a.mkv", 0, 0, "h264", null)),
    ).not.toContain("delay_moov");
  });

  test("段を下げた変換: 30 コマにして縮め、音声は 96k。時刻の運び方は同じ", () => {
    const file = fileTranscodeArgs("/m/a.mkv", 30, 0, "h264", null, 2).join(
      " ",
    );
    expect(file).toContain("-ss 30.000 -copyts -i /m/a.mkv");
    expect(file).toContain("-vf fps=30000/1001,scale=-2:540");
    expect(file).toContain("-c:a aac -b:a 96k");
    const track = { id: "0:main", stream: 0, side: "both" as const, label: "" };
    const fromTs = tsTranscodeArgs(1024, track, "h264", null, 0, 1).join(" ");
    expect(fromTs).toContain(
      "-vf bwdif=mode=send_frame:deint=interlaced,fps=30000/1001,scale=-2:720",
    );
    expect(fromTs).toContain("-fps_mode passthrough");
  });

  test("段を下げた変換: 元が 30 コマ以下なら、コマを足さずにそのままのコマ数で縮める", () => {
    const film = fileTranscodeArgs(
      "/m/a.mkv",
      0,
      0,
      "h264",
      null,
      2,
      24000 / 1001,
    ).join(" ");
    expect(film).toContain("-vf scale=-2:540");
    expect(film).not.toContain("fps=");
    expect(film).toContain("-g 24");
    // 60 コマの録画は今までどおり 30 コマに間引く
    const smooth = fileTranscodeArgs(
      "/m/a.mkv",
      0,
      0,
      "h264",
      null,
      2,
      60000 / 1001,
    ).join(" ");
    expect(smooth).toContain("-vf fps=30000/1001,scale=-2:540");
    expect(smooth).toContain("-g 30");
  });

  test("音声だけ: 映像を出さず、AAC 96k の fMP4 を同じ物差しで", () => {
    const file = audioOnlyArgs({ path: "/m/a.mkv", from: 12, audio: 1 });
    const joined = file.join(" ");
    expect(joined).toContain("-ss 12.000 -copyts -i /m/a.mkv -map 0:a:1? -vn");
    expect(joined).toContain("-c:a aac -b:a 96k");
    expect(file).not.toContain("-c:v");
    expect(file.at(-1)).toBe("pipe:1");
    const track = { id: "0:sub", stream: 0, side: "sub" as const, label: "" };
    const fromTs = audioOnlyArgs({
      program: 1024,
      audio: track,
      offset: -5,
    }).join(" ");
    expect(fromTs).toContain("-f mpegts -i pipe:0 -map 0:p:1024:a:0?");
    expect(fromTs).toContain("-af pan=stereo|c0=c1|c1=c1");
    expect(fromTs).toContain("-output_ts_offset -5.000000");
  });

  test("一周の手前 60 秒に入った PTS は、ffmpeg が負にする", () => {
    expect(presented(90_000 * 100)).toBe(100);
    expect(presented(WRAP - 120 * CLOCK)).toBe((WRAP - 120 * CLOCK) / CLOCK);
    expect(presented(WRAP - 30 * CLOCK)).toBe(-30);
    // ずらした先が物差しの時刻になる
    expect(
      presented(WRAP - 30 * CLOCK) + tsOffset(WRAP - 30 * CLOCK, 600),
    ).toBe(600);
  });
});

describe("流す (streamResponse)", () => {
  test("MPEG-2: 飛び先の映像の PES から流し、物差しの 0 の PTS をヘッダで渡す", async () => {
    const rec = seed({ library_path: h264, ts_path: ts, encode_skip: 0.5 });
    const res = await streamResponse(
      rec,
      new URLSearchParams({ codec: "mpeg2", from: "20" }),
    );
    expect(res.headers.get("Content-Type")).toBe("video/mp2t");
    const origin = Number(res.headers.get(ORIGIN_HEADER));
    expect(origin).toBe(TS_START + 0.5 * CLOCK);
    const head = new Uint8Array(await res.arrayBuffer()).subarray(0, 32);
    expect(head[0]).toBe(SYNC);
    // 先頭のパケットは映像の PES の先頭。物差しで 20 秒の 1 秒手前 (`LEAD`) あたり
    const pts =
      ((head[13]! >> 1) & 0x07) * 2 ** 30 +
      (head[14]! << 22) +
      ((head[15]! >> 1) << 15) +
      (head[16]! << 7) +
      (head[17]! >> 1);
    expect(head[7]).toBe(0xe0);
    expect(sinceHead(pts, origin)).toBeCloseTo(19, 1);
  });

  test("MPEG-2: 流し始めたバイト位置を返し、offset ならその位置からちょうど続きを流す (パケットの途中でも)", async () => {
    const rec = seed({ library_path: h264, ts_path: ts, encode_skip: 0.5 });
    const first = await streamResponse(
      rec,
      new URLSearchParams({ codec: "mpeg2", from: "20" }),
    );
    const start = Number(first.headers.get(OFFSET_HEADER));
    expect(start % PACKET).toBe(0);
    const whole = new Uint8Array(await first.arrayBuffer());
    // 1000 バイト受け取ったところで切れた (パケットの切れ目ではない)
    const cut = 1000;
    const next = await streamResponse(
      rec,
      // `from` は効かない
      new URLSearchParams({
        codec: "mpeg2",
        from: "3",
        offset: String(start + cut),
      }),
    );
    expect(next.headers.get(OFFSET_HEADER)).toBe(String(start + cut));
    expect(next.headers.get(ORIGIN_HEADER)).toBe(
      first.headers.get(ORIGIN_HEADER),
    );
    const rest = new Uint8Array(await next.arrayBuffer());
    expect(concatBytes([whole.subarray(0, cut), rest])).toEqual(whole);
  });

  test("MPEG-2: offset が末尾なら空、整数でない・末尾より先なら 400", async () => {
    const rec = seed({ library_path: h264, ts_path: ts, encode_skip: 0.5 });
    const size = Bun.file(ts).size;
    const end = await streamResponse(
      rec,
      new URLSearchParams({ codec: "mpeg2", offset: String(size) }),
    );
    expect((await end.arrayBuffer()).byteLength).toBe(0);
    for (const offset of [String(size + 1), "-1", "1.5", "x", ""])
      await expect(
        streamResponse(rec, new URLSearchParams({ codec: "mpeg2", offset })),
      ).rejects.toMatchObject({ status: 400 });
  });

  test("MPEG-2: Range は流す本文の先頭から数えて 206 で返す (テレビのアプリは末尾を求めて長さを知る)", async () => {
    const rec = seed({ library_path: h264, ts_path: ts, encode_skip: 0.5 });
    const query = new URLSearchParams({ codec: "mpeg2", from: "20" });
    const first = await streamResponse(rec, query);
    const start = Number(first.headers.get(OFFSET_HEADER));
    const whole = new Uint8Array(await first.arrayBuffer());
    const size = whole.length;

    const tail = await streamResponse(rec, query, `bytes=${size - 500}-`);
    expect(tail.status).toBe(206);
    expect(tail.headers.get("Content-Range")).toBe(
      `bytes ${size - 500}-${size - 1}/${size}`,
    );
    expect(tail.headers.get("Content-Length")).toBe("500");
    expect(tail.headers.get(OFFSET_HEADER)).toBe(String(start + size - 500));
    expect(new Uint8Array(await tail.arrayBuffer())).toEqual(
      whole.subarray(size - 500),
    );

    const middle = await streamResponse(rec, query, "bytes=100-299");
    expect(new Uint8Array(await middle.arrayBuffer())).toEqual(
      whole.subarray(100, 300),
    );
    const beyond = await streamResponse(rec, query, `bytes=${size}-`);
    expect(beyond.status).toBe(416);
    expect(beyond.headers.get("Content-Range")).toBe(`bytes */${size}`);
  });

  test("rawOffset は 0 から大きさまでの整数だけを読む", () => {
    expect(rawOffset("0", 10)).toBe(0);
    expect(rawOffset("10", 10)).toBe(10);
    expect(rawOffset("11", 10)).toBeUndefined();
    expect(rawOffset("1e3", 10_000)).toBeUndefined();
    expect(rawOffset("99999999999999999999", Number.MAX_SAFE_INTEGER)).toBe(
      undefined,
    );
  });

  test("出せない形式は 404", async () => {
    const rec = seed({ library_path: h264 });
    await expect(
      streamResponse(rec, new URLSearchParams({ codec: "mpeg2" })),
    ).rejects.toMatchObject({
      status: 404,
    });
    // H.265 はエンコード済みの H.265 が無ければ出さない (変換では作らない)
    await expect(
      streamResponse(rec, new URLSearchParams({ codec: "hevc" })),
    ).rejects.toMatchObject({ status: 404 });
  });

  test("4K の局の元の録画の H.265 は、ffmpeg を起こさずに詰め替えて流す。MPEG-2 は 404", async () => {
    config.ffmpeg = "false";
    const rec = uhdRecording();
    const res = await streamResponse(
      rec,
      new URLSearchParams({ codec: "hevc" }),
    );
    expect(res.headers.get(CODEC_HEADER)).toBe("hevc");
    expect(res.headers.get("content-type")).toBe("video/mp4");
    const reader = res.body!.getReader();
    const init = (await reader.read()).value!;
    expect(new TextDecoder().decode(init.subarray(4, 8))).toBe("ftyp");
    await reader.cancel();
    await expect(
      streamResponse(rec, new URLSearchParams({ codec: "mpeg2" })),
    ).rejects.toMatchObject({ status: 404 });
  });

  test("4K の局の元の録画の変換は、詰め替えたものを標準入力から渡し、縮めて SDR にする", async () => {
    const args = mmtsTranscodeArgs("h264", null, 0);
    expect(args.slice(args.indexOf("-i") - 2, args.indexOf("-i") + 2)).toEqual([
      "-f",
      "mp4",
      "-i",
      "pipe:0",
    ]);
    expect(args).toContain("-copyts");
    expect(args[args.indexOf("-vf") + 1]).toContain("tonemap");
  });

  test("4K の局の元の録画で選べる音声は 1 本目だけ。デュアルモノは選んだ側を両耳へ配る", async () => {
    const plan = await playbackPlan({
      ...uhdRecording(),
      audios: [{ componentType: DUAL_MONO }, { componentType: 3 }],
    });
    expect(plan?.info.audios.map((audio) => audio.id)).toEqual([
      "0:main",
      "0:sub",
      "0:both",
    ]);
    const sub = plan!.tracks[1]!;
    for (const args of [
      mmtsTranscodeArgs("h264", null, 0, sub),
      audioOnlyArgs({ fmp4: sub }),
    ])
      expect(args[args.indexOf("-af") + 1]).toBe("pan=stereo|c0=c1|c1=c1");
  });

  test("変換は枠を使い、埋まっていれば 503。詰め替えは数えない", async () => {
    const release = fillTo(0);
    const rec = seed({ ts_path: ts });
    await expect(
      streamResponse(rec, new URLSearchParams({ codec: "h264" })),
    ).rejects.toMatchObject({
      status: 503,
    });
    // 詰め替えは埋まっていても通る (ffmpeg は起こすだけ。すぐ閉じる)
    config.ffmpeg = "true";
    const copy = await streamResponse(
      seed({ library_path: h264 }),
      new URLSearchParams({ codec: "h264" }),
    );
    await copy.body?.cancel();
    release();
    expect(transcodesInUse()).toBe(0);
  });

  test("段を下げるなら同じコーデックでも変換し、選んだコーデック・段・具合の id をヘッダで返す", async () => {
    // 何も出さずに待つ ffmpeg (閉じるまで枠を持ったままにする)
    const slow = join(dir, "slow-ffmpeg");
    writeFileSync(slow, "#!/bin/sh\nexec sleep 5\n");
    chmodSync(slow, 0o755);
    config.ffmpeg = slow;
    const res = await streamResponse(
      seed({ library_path: h264 }),
      new URLSearchParams({ codec: "h264", rung: "1", playable: "av1,h264" }),
    );
    // GPU が無いのでソフトウェアの H.264
    expect(res.headers.get(CODEC_HEADER)).toBe("h264");
    expect(res.headers.get(RUNG_HEADER)).toBe("1");
    const pace = res.headers.get(PACE_HEADER)!;
    expect(readPace(pace)).toEqual({
      backlog: 0,
      dropped: 0,
      speed: null,
      wait: null,
    });
    // 変換なので枠を使う
    expect(transcodesInUse()).toBe(1);
    await res.body?.cancel();
    expect(transcodesInUse()).toBe(0);
    expect(readPace(pace)).toBeNull();
  });

  test("段を下げるなら H.265 のエンコード済みからも変換できる。下げないなら写すだけ", async () => {
    config.ffmpeg = "true";
    const rec = seed({ hevc_path: hevc });
    const lowered = await streamResponse(
      rec,
      new URLSearchParams({ codec: "hevc", rung: "2", playable: "hevc,h264" }),
    );
    // H.265 を GPU でエンコードできないので H.264
    expect(lowered.headers.get(CODEC_HEADER)).toBe("h264");
    expect(lowered.headers.get(RUNG_HEADER)).toBe("2");
    await lowered.body?.cancel();
    const copy = await streamResponse(
      rec,
      new URLSearchParams({ codec: "hevc" }),
    );
    expect(copy.headers.get(CODEC_HEADER)).toBe("hevc");
    expect(copy.headers.get(RUNG_HEADER)).toBe("0");
    await copy.body?.cancel();
  });

  test("段を下げる変換も、枠が埋まっていれば 503", async () => {
    const release = fillTo(0);
    await expect(
      streamResponse(
        seed({ library_path: h264 }),
        new URLSearchParams({ codec: "h264", rung: "3" }),
      ),
    ).rejects.toMatchObject({ status: 503 });
    release();
  });

  test("TS で送る 4K の局の元の TS: H.265 は写すので枠を使わない。段を下げた H.265 は H.265 を外して選ぶ。MPEG-2 は 404", async () => {
    config.ffmpeg = "true";
    const release = fillTo(0);
    const rec = hevcTsRecording();
    const copy = await streamResponse(
      rec,
      new URLSearchParams({ codec: "hevc" }),
    );
    expect(copy.headers.get(CODEC_HEADER)).toBe("hevc");
    expect(copy.headers.get(RUNG_HEADER)).toBe("0");
    await copy.body?.cancel();
    release();
    const lowered = await streamResponse(
      rec,
      new URLSearchParams({ codec: "hevc", rung: "1", playable: "hevc,h264" }),
    );
    expect(lowered.headers.get(CODEC_HEADER)).toBe("h264");
    expect(lowered.headers.get(RUNG_HEADER)).toBe("1");
    await lowered.body?.cancel();
    await expect(
      streamResponse(rec, new URLSearchParams({ codec: "mpeg2" })),
    ).rejects.toMatchObject({ status: 404 });
  });

  describe("手前に始めてよいキーフレームが無い詰め替え", () => {
    /** 引数を 1 行ずつ書いてから、何も出さずに待つ偽 ffmpeg (閉じるまで枠を持ったままにする) */
    const log = join(dir, "missing-ffmpeg.log");
    const fake = join(dir, "missing-ffmpeg");
    writeFileSync(fake, `#!/bin/sh\necho "$*" >> '${log}'\nexec sleep 5\n`);
    chmodSync(fake, 0o755);

    /** 偽 ffmpeg が書いた `n` 行目まで待って、その行を返す */
    const argv = async (n: number): Promise<string> => {
      for (let i = 0; i < 500; i++) {
        const lines = Bun.file(log).size
          ? (await Bun.file(log).text()).trim().split("\n")
          : [];
        if (lines.length >= n) return lines[n - 1]!;
        await Bun.sleep(10);
      }
      throw new Error(`偽 ffmpeg が ${n} 回起きませんでした`);
    };
    const ss = (line: string) =>
      Number(line.split(" ")[line.split(" ").indexOf("-ss") + 1]);
    const ask = (rec: ReturnType<typeof seed>, query: Record<string, string>) =>
      streamResponse(rec, new URLSearchParams({ codec: "h264", ...query }));

    test("変換して送る。同じ観る画面の前の変換は止めて枠を譲らせ、ほかの観る画面のものは止めない", async () => {
      rmSync(log, { force: true });
      config.ffmpeg = fake;
      const release = fillTo(1);
      const base = transcodesInUse();
      const rec = seed({ library_path: longH264 });
      const first = await ask(rec, { from: "70", viewer: "viewer-a1" });
      expect(await argv(1)).not.toContain("-c:v copy");
      expect(transcodesInUse()).toBe(base + 1);
      // 同じ観る画面が別の位置をリクエストし直した。前の変換を止めて、また変換する
      const second = await ask(rec, { from: "72", viewer: "viewer-a1" });
      expect(await argv(2)).not.toContain("-c:v copy");
      expect(transcodesInUse()).toBe(base + 1);
      await expect(first.body!.getReader().read()).rejects.toThrow("yielded");
      // ほかの観る画面は止めない。枠が埋まっているので、前と同じく印を直さずにその位置から詰め替える
      const other = await ask(rec, { from: "74", viewer: "viewer-b1" });
      const copy = await argv(3);
      expect(copy).toContain("-c:v copy");
      expect(ss(copy)).toBe(74);
      expect(transcodesInUse()).toBe(base + 1);
      await other.body?.cancel();
      await second.body?.cancel();
      release();
      expect(transcodesInUse()).toBe(0);
    });

    test("HLG の H.265 は GPU があっても変換せず、枠を取らずに詰め替える。段を下げるなら H.264", async () => {
      rmSync(log, { force: true });
      config.ffmpeg = fake;
      hwEncode().devices.push({
        path: "/dev/dri/renderD128",
        label: "A",
        vaapi: ["h264", "hevc"],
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
      });
      try {
        // 中身は H.264 だが、偽 ffprobe は名前で HLG の H.265 と答える
        const path = join(media, "long-hlg-hevc.mkv");
        writeFileSync(path, readFileSync(longH264));
        const rec = seed({ library_path: path });
        const copied = await ask(rec, { codec: "hevc", from: "70" });
        expect(await argv(1)).toContain("-c:v copy");
        expect(transcodesInUse()).toBe(0);
        await copied.body?.cancel();
        const lowered = await ask(rec, {
          codec: "hevc",
          rung: "1",
          playable: "hevc,h264",
        });
        expect(lowered.headers.get(CODEC_HEADER)).toBe("h264");
        await lowered.body?.cancel();
        expect(transcodesInUse()).toBe(0);
      } finally {
        hwEncode().devices.splice(0);
      }
    });

    test("枠が埋まっていて clean=1 なら、50 秒手前までの始めてよいキーフレームから詰め替える。それも無ければ 503", async () => {
      rmSync(log, { force: true });
      config.ffmpeg = fake;
      const release = fillTo(0);
      const rec = seed({ library_path: longH264 });
      const far = await ask(rec, { from: "40", clean: "1" });
      const copy = await argv(1);
      expect(copy).toContain("-c:v copy");
      // 先頭の IDR の少し後ろ (ffmpeg がその IDR を選ぶ時刻)
      expect(ss(copy)).toBeGreaterThan(0);
      expect(ss(copy)).toBeLessThanOrEqual(0.5);
      await far.body?.cancel();
      await expect(ask(rec, { from: "70", clean: "1" })).rejects.toMatchObject({
        status: 503,
      });
      release();
      expect(transcodesInUse()).toBe(0);
    });
  });

  test("音声だけは枠を使わない", async () => {
    config.ffmpeg = "true";
    const release = fillTo(0);
    const res = await streamResponse(
      seed({ ts_path: ts }),
      new URLSearchParams({ codec: "audio" }),
    );
    expect(res.headers.get("Content-Type")).toBe("audio/mp4");
    expect(res.headers.get(CODEC_HEADER)).toBe("audio");
    await res.body?.cancel();
    release();
  });
});

describe("ffmpeg の出力を本文にする (transcodeBody)", () => {
  test("1 バイトも出さずに終了したら次の手で起こし直し、次で出せたら前のせいだったと覚える", async () => {
    const blamed: string[] = [];
    let done = 0;
    const body = transcodeBody(
      [
        // 失敗した理由の行は最後の 3 行に入るとは限らない。全文を渡す (覚えるかを理由で決める。`hwenc.nvencBusy`)
        {
          argv: [
            "sh",
            "-c",
            "echo gpu >&2; echo 2 >&2; echo 3 >&2; echo 4 >&2; exit 1",
          ],
        },
        {
          argv: ["sh", "-c", "printf ok"],
          blame: (failed) => blamed.push(failed),
        },
      ],
      "[テスト]",
      () => done++,
    );
    expect(await new Response(body).text()).toBe("ok");
    expect(blamed).toEqual(["gpu\n2\n3\n4\n"]);
    expect(done).toBe(1);
  });

  test("次の手を始める前の確認が例外を投げたら、枠を返してから断る", async () => {
    let done = 0;
    const body = transcodeBody(
      [
        { argv: ["sh", "-c", "exit 1"] },
        {
          argv: ["sh", "-c", "printf ok"],
          gate: () => {
            throw new Error("disk I/O error");
          },
        },
      ],
      "[テスト]",
      () => done++,
    );
    await expect(body.getReader().read()).rejects.toThrow("disk I/O error");
    expect(done).toBe(1);
  });

  test("標準入力へ流し込む", async () => {
    const body = transcodeBody(
      [{ argv: ["cat"], input: () => new Blob(["流し込んだもの"]).stream() }],
      "[テスト]",
      () => undefined,
    );
    expect(await new Response(body).text()).toBe("流し込んだもの");
  });

  /** 止められるまで待つ (上限を超えてから定期チェックが止めるまでの間がある) */
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 500 && !ok(); i++) await Bun.sleep(10);
  };

  /*
   * 読みに来て待っているのは「読まれない」ではない。分けていなかった頃は、ffmpeg の出だしが
   * 上限より遅いと、待っている相手を `idle` で切っていた (CI で `sh` の起動が 50ms に
   * 間に合わなかった回に、下の「読まれない」のテストが最初の読みで落ちた)
   */
  test("ffmpeg の出だしが上限より短く遅れただけなら止めない", async () => {
    let done = 0;
    const body = transcodeBody(
      [{ argv: ["sh", "-c", "sleep 0.3; printf ok"] }],
      "[テスト]",
      () => done++,
      {
        limit: 2000,
        every: 10,
      },
    );
    expect(await new Response(body).text()).toBe("ok");
    expect(done).toBe(1);
  });

  test("待っている間に ffmpeg が何も出さないまま上限を超えたら止める", async () => {
    let done = 0;
    const body = transcodeBody(
      [{ argv: ["sh", "-c", "exec sleep 30"] }],
      "[テスト]",
      () => done++,
      {
        limit: 200,
        every: 10,
      },
    );
    await expect(body.getReader().read()).rejects.toThrow("stalled");
    expect(done).toBe(1);
  });

  test("読まれないまま置かれたら止める", async () => {
    let done = 0;
    // 上限は `sh` の起動より十分長く (最初の読みが「何も出さない」で切られないように)
    const body = transcodeBody(
      [{ argv: ["sh", "-c", "yes"] }],
      "[テスト]",
      () => done++,
      {
        limit: 1000,
        every: 10,
      },
    );
    const reader = body.getReader();
    await reader.read();
    await until(() => done > 0);
    expect(done).toBe(1);
    await expect(
      (async () => {
        for (;;) if ((await reader.read()).done) return;
      })(),
    ).rejects.toThrow("idle");
  });

  test("SIGTERM で終わらない ffmpeg (出力が詰まって書けるのを待っている) も、閉じられたら終わらせる (#4064)", async () => {
    const pidFile = join(dir, "stubborn.pid");
    const body = transcodeBody(
      [
        {
          argv: [
            "sh",
            "-c",
            `trap "" TERM; echo $$ > "${pidFile}"; while :; do echo y; done`,
          ],
        },
      ],
      "[テスト]",
      () => undefined,
    );
    const reader = body.getReader();
    await reader.read();
    const pid = Number(await Bun.file(pidFile).text());
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(alive()).toBe(true);
    await reader.cancel();
    await until(() => !alive());
    expect(alive()).toBe(false);
  });
});

/**
 * 録画ファイルの音声だけ (`file?audio=only`)。前は ffmpeg の出力をそのまま本文にしていて、何も出さずに固まった ffmpeg は
 * 相手が切るまで残っていた。観る画面の変換と同じ `transcodeBody` で止める
 */
describe("録画ファイルの音声だけ (fileAudioBody)", () => {
  test("主音声を AAC の ADTS にする ffmpeg を起こし、出したものを本文にする", async () => {
    const echo = join(dir, "echo-ffmpeg");
    writeFileSync(echo, '#!/bin/sh\nprintf "%s " "$@"\n');
    chmodSync(echo, 0o755);
    config.ffmpeg = echo;
    const argv = (await new Response(await fileAudioBody(ts, 1)).text()).trim();
    expect(argv).toContain(`-i ${ts} -map 0:a:0 -vn -c:a aac`);
    expect(argv.endsWith("-f adts pipe:1")).toBe(true);
  });

  test("4K の局の元の録画 (.mmts) は、詰め替えた fMP4 を標準入力から読ませる (ffmpeg は TLV を読めない)", async () => {
    const echo = join(dir, "echo-stdin-ffmpeg");
    writeFileSync(echo, '#!/bin/sh\ncat >/dev/null\nprintf "%s " "$@"\n');
    chmodSync(echo, 0o755);
    config.ffmpeg = echo;
    const body = await fileAudioBody(mmts, UHD_SERVICE);
    const argv = (await new Response(body).text()).trim();
    expect(argv).toContain("-f mp4 -i pipe:0 -map 0:a:0 -vn -c:a aac");
    expect(argv).not.toContain(mmts);
  });

  test("ffmpeg が何も出さないまま上限を超えたら止める", async () => {
    const stuck = join(dir, "stuck-ffmpeg");
    writeFileSync(stuck, "#!/bin/sh\nexec sleep 30\n");
    chmodSync(stuck, 0o755);
    config.ffmpeg = stuck;
    const body = await fileAudioBody(ts, 1, { limit: 200, every: 10 });
    await expect(body!.getReader().read()).rejects.toThrow("stalled");
  });
});

describe("ffprobe の読み (mediaInfo)", () => {
  const probe = (streams: unknown[], duration = "1800.5") =>
    JSON.stringify({ streams, format: { duration } });

  test("H.264 High / Level 4.0 と Opus 2 本", () => {
    const json = probe([
      { codec_type: "video", codec_name: "h264", profile: "High", level: 40 },
      { codec_type: "audio", codec_name: "opus", tags: { title: "主音声" } },
      { codec_type: "audio", codec_name: "opus" },
      { codec_type: "subtitle", codec_name: "arib_caption" },
    ]);
    expect(mediaInfo("encoded", json)).toEqual({
      source: "encoded",
      video: "avc1.640028",
      audio: "opus",
      audios: ["主音声", ""],
      duration: 1800.5,
      fps: null,
      hlg: false,
    });
  });

  test("AV1 Main / Level 4.0 (8)、10bit も読む", () => {
    const av1 = (pix_fmt: string) =>
      mediaInfo(
        "alt",
        probe([
          {
            codec_type: "video",
            codec_name: "av1",
            profile: "Main",
            level: 8,
            pix_fmt,
          },
        ]),
      ).video;
    expect(av1("yuv420p")).toBe("av01.0.08M.08");
    expect(av1("yuv420p10le")).toBe("av01.0.08M.10");
  });

  test("H.265 Main / Main 10 は hvc1 の書き方で (tier は Main、level はそのまま)", () => {
    const hevc = (profile: string, level?: number) =>
      mediaInfo(
        "hevc",
        probe([
          {
            codec_type: "video",
            codec_name: "hevc",
            profile,
            ...(level === undefined ? {} : { level }),
          },
        ]),
      ).video;
    expect(hevc("Main", 150)).toBe("hvc1.1.6.L150.90");
    expect(hevc("Main 10", 123)).toBe("hvc1.2.4.L123.90");
    // level が無ければ 4.0 (120)
    expect(hevc("Main")).toBe("hvc1.1.6.L120.90");
  });

  test("H.264・H.265・AV1 のほかの形式・読めない出力は null (判断に使わない)", () => {
    expect(
      mediaInfo(
        "encoded",
        probe([{ codec_type: "video", codec_name: "mpeg2video" }]),
      ).video,
    ).toBeNull();
    expect(mediaInfo("encoded", "")).toEqual({
      source: "encoded",
      video: null,
      audio: null,
      audios: [],
      duration: null,
      fps: null,
      hlg: false,
    });
  });

  test("コマ数は平均のコマ数から読む。読めない (0/0) なら null", () => {
    const fps = (avg_frame_rate: string) =>
      mediaInfo(
        "encoded",
        probe([{ codec_type: "video", codec_name: "h264", avg_frame_rate }]),
      ).fps;
    expect(fps("24000/1001")).toBeCloseTo(23.976, 3);
    expect(fps("60000/1001")).toBeCloseTo(59.94, 2);
    expect(fps("0/0")).toBeNull();
    expect(fps("")).toBeNull();
  });
});

/** 続きの位置の物差し (`rulerOf`)。**どのファイルの時刻かの取り違えが、続きがずれる不具合そのもの** */
describe("続きの位置の物差し", () => {
  const kept = [{ start: 10, end: 100 }];
  const encoded = {
    library_path: av1,
    hevc_path: null,
    alt_path: null,
    cm_kept: kept,
    encode_skip: 3,
  };
  const tsOnly = {
    library_path: null,
    hevc_path: null,
    alt_path: null,
    cm_kept: null,
    encode_skip: null,
  };

  test("source を省くと観る画面と同じ。エンコードしたものがあればそれ、無ければ元の TS", () => {
    expect(rulerOf(encoded, null)).toEqual({ kept, skip: 3 });
    expect(rulerOf(tsOnly, null)).toBeNull();
    // エンコードせずに置いた録画は、置き場の TS が元の TS
    expect(
      rulerOf({ ...tsOnly, library_path: "/library/a.ts" }, null),
    ).toBeNull();
  });

  test("名前があってもファイルが無ければ元の TS の物差し (観る画面の `axis` と同じ)", async () => {
    const gone = { ...encoded, library_path: join(media, "gone.mkv") };
    expect(rulerOf(gone, null)).toBeNull();
    const plan = await playbackPlan(
      seed({ library_path: gone.library_path, ts_path: ts }),
    );
    expect(plan?.info.axis).toBe("ts");
  });

  test("名指しされたらそれ。alt も同じ切り方 (2 本目は 1 本目と同じ区間で切る)", () => {
    expect(rulerOf(encoded, "ts")).toBeNull();
    expect(rulerOf(encoded, "encoded")).toEqual({ kept, skip: 3 });
    expect(rulerOf(encoded, "alt")).toEqual({ kept, skip: 3 });
  });
});

/**
 * 一覧の「残り」(`watchProgress`)。**位置と尺を同じ物差しで比べる。** 位置は元の TS の物差しで覚えていて、
 * 尺はエンコードし終えると出来上がりの長さになるので、そのまま引くと CM を切ったものでは食い違う
 */
describe("一覧の残り", () => {
  // 元の TS の 10〜100 秒と 160〜300 秒を残し、100〜160 秒の CM を切った。出来上がりは 230 秒
  const kept = [
    { start: 10, end: 100 },
    { start: 160, end: 300 },
  ];
  const times = {
    start_at: 0,
    end_at: 310_000,
    hevc_path: null,
    alt_path: null,
  };
  const cut = {
    library_path: av1,
    cm_kept: kept,
    encode_skip: 0,
    duration_ms: 230_000,
    ...times,
  };

  test("CM を切ったものは、位置を出来上がりの時刻に直して、出来上がりの尺から引く", async () => {
    // 元の TS の 200 秒は、出来上がりの 130 秒。残りは 100 秒 (元の TS の位置のままだと 30 秒になる)
    expect(await watchProgress({ ...cut, resume_ms: 200_000 })).toEqual({
      at: 130_000,
      length: 230_000,
    });
  });

  test("切っていないものは、捨てた先頭のぶんだけずらす", async () => {
    const plain = {
      library_path: av1,
      cm_kept: null,
      encode_skip: 3,
      duration_ms: 297_000,
      ...times,
    };
    expect(await watchProgress({ ...plain, resume_ms: 100_000 })).toEqual({
      at: 97_000,
      length: 297_000,
    });
  });

  test("エンコードしたものが無ければ、元の TS の位置と録れた長さのまま", async () => {
    const ts = {
      library_path: null,
      cm_kept: null,
      encode_skip: null,
      duration_ms: 310_000,
      ...times,
    };
    expect(await watchProgress({ ...ts, resume_ms: 200_000 })).toEqual({
      at: 200_000,
      length: 310_000,
    });
  });

  test("録れた長さが無い古い行は、番組表の尺を直して代わりにする", async () => {
    expect(
      await watchProgress({ ...cut, duration_ms: null, resume_ms: 200_000 }),
    ).toEqual({
      at: 130_000,
      length: 230_000,
    });
  });

  test("続きが無い・直すと先頭になるものは出さない", async () => {
    expect(await watchProgress({ ...cut, resume_ms: null })).toBeNull();
    // 元の TS の先頭 5 秒は、残した区間 (10 秒から) の前
    expect(await watchProgress({ ...cut, resume_ms: 5_000 })).toBeNull();
  });
});

describe("音声から字幕を作るときの入力 (speechInput)", () => {
  test("置き場に無い TS と、あるのに読めない TS を見分ける", async () => {
    const missing = join(media, "missing.m2ts");
    expect(await speechInput(seed({ ts_path: missing }))).toBe("absent");
    const broken = join(media, "broken.m2ts");
    writeFileSync(broken, "ts ではない");
    expect(await speechInput(seed({ ts_path: broken }))).toBe("unreadable");
  });
});

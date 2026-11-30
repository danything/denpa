import { describe, expect, test } from "bun:test";

import { concatBytes } from "@danything/arib/bytes";
import {
  base64Bytes,
  GOP,
  HEVC,
  hevcPictures,
  VIDEO_TIMES,
} from "@danything/arib/synth-mmt-av";

import { readFragment, readInit } from "../ts/fmp4";
import {
  be32,
  box,
  type Fmp4Segment,
  fullBox,
  initSegment,
  mediaSegment,
} from "./fmp4";
import {
  hvcC,
  isParameterSet,
  NAL_PPS,
  nalType,
  parseSps,
  sampleData,
  sampleNals,
} from "./hevc";
import { Hvc1Fmp4, hvc1Stream } from "./hvc1";

/** 本物の ffmpeg が作った HEVC (`@danything/arib/synth-mmt-av`)。1 つ目のコマに VPS・SPS・PPS がある */
const pictures = hevcPictures(base64Bytes(HEVC));
const first = pictures[0]!;
const ps = (type: number) => first.filter((nal) => nalType(nal) === type);
const [vps, sps, pps] = [32, 33, 34].map(ps) as [
  Uint8Array[],
  Uint8Array[],
  Uint8Array[],
];
const info = parseSps(sps[0]!)!;
const RIGHT = Uint8Array.from(hvcC(info, { vps, sps, pps }));
const AUDIO = Uint8Array.of(0x11, 0x22, 0x33);

/** `hev1` の init。`hvcC` の PPS はわざと壊す (extradata とストリームが食い違うエンコーダ。#3377) */
function hev1Init(entry = "hev1"): Uint8Array {
  const wrong = pps.map((nal) => Uint8Array.from([...nal, 0x80]));
  const init = initSegment([
    {
      kind: "video",
      id: 1,
      width: info.width,
      height: info.height,
      hvcC: hvcC(info, { vps, sps, pps: wrong }),
    },
    {
      kind: "audio",
      id: 2,
      sampleRate: 48000,
      channels: 2,
      audioSpecificConfig: Uint8Array.of(0x11, 0x90),
    },
  ]);
  const at = Buffer.from(init).indexOf("hvc1");
  init.set(
    [...entry].map((c) => c.charCodeAt(0)),
    at,
  );
  return init;
}

/** 映像と音声の 2 つの traf を 1 つの moof に入れる (ffmpeg の出し方) */
function muxed(sequence: number, from: number, count: number): Uint8Array {
  const video = pictures
    .slice(from, from + count)
    .map((nals) => sampleData(nals));
  const traf = (id: number, samples: Uint8Array[], offset: number) =>
    box(
      "traf",
      fullBox("tfhd", 0, 0x020000, be32(id)),
      fullBox("tfdt", 0, 0, be32(from * 3003)),
      fullBox(
        "trun",
        1,
        0x000001 | 0x000100 | 0x000200 | 0x000400 | 0x000800,
        be32(samples.length),
        be32(offset),
        samples.flatMap((s, i) => {
          const [pts, dts] = VIDEO_TIMES[from + i]!;
          return [
            ...be32(3003),
            ...be32(s.length),
            ...be32((from + i) % GOP === 0 ? 0x02000000 : 0x01010000),
            ...be32(id === 1 ? Math.floor((pts - dts) / 2) : 0),
          ];
        }),
      ),
    );
  const build = (offset: number) =>
    box(
      "moof",
      fullBox("mfhd", 0, 0, be32(sequence)),
      traf(1, video, offset),
      traf(2, [AUDIO], offset + video.reduce((n, s) => n + s.length, 0)),
    );
  const size = build(0).length;
  return concatBytes([
    build(size + 8),
    box("mdat", concatBytes([...video, AUDIO])),
  ]);
}

const media = (data: Uint8Array): Fmp4Segment => ({ kind: "media", data });

describe("Hvc1Fmp4", () => {
  test("hvcC をストリームの中のパラメータセットで作り直し、サンプルから外す", () => {
    const hvc1 = new Hvc1Fmp4();
    expect(hvc1.push({ kind: "init", data: hev1Init() })).toEqual([]);
    const out = hvc1.push(media(muxed(1, 0, GOP)));
    expect(out.map((s) => s.kind)).toEqual(["init", "media"]);
    const tracks = readInit(out[0]!.data);
    expect(tracks[0]!.codec).toStartWith("hvc1.");
    expect(tracks[0]!.config).toEqual(RIGHT);

    const later = hvc1.push(media(muxed(2, GOP, GOP)));
    for (const [segment, from] of [
      [out[1]!, 0],
      [later[0]!, GOP],
    ] as const) {
      const samples = readFragment(segment.data, tracks);
      const video = samples.filter((s) => s.track === 1);
      expect(video.map((s) => s.data)).toEqual(
        pictures
          .slice(from, from + GOP)
          .map((nals) =>
            sampleData(nals.filter((nal) => !isParameterSet(nal))),
          ),
      );
      expect(video[0]!.key).toBe(true);
      expect(video.map((s) => s.pts - s.dts)).toEqual(
        VIDEO_TIMES.slice(from, from + GOP).map(([pts, dts]) =>
          Math.floor((pts - dts) / 2),
        ),
      );
      // 映像が縮んでも、音声の位置は合う
      expect(samples.filter((s) => s.track === 2).map((s) => s.data)).toEqual([
        AUDIO,
      ]);
    }
  });

  test("hvcC と違うパラメータセットはサンプルに残す", () => {
    const hvc1 = new Hvc1Fmp4();
    hvc1.push({ kind: "init", data: hev1Init() });
    const [init] = hvc1.push(media(muxed(1, 0, 1)));
    const changed = muxed(2, GOP, 1);
    const at = Buffer.from(changed).indexOf(Buffer.from(pps[0]!));
    expect(at).toBeGreaterThan(0);
    changed[at + pps[0]!.length - 1]! ^= 0x01;
    const [out] = hvc1.push(media(changed));
    const sample = readFragment(out!.data, readInit(init!.data))[0]!.data;
    const kept = sampleNals(sample, 4)!.filter(isParameterSet);
    expect(kept.map(nalType)).toEqual([NAL_PPS]);
  });

  test("最初のサンプルにパラメータセットが無ければ、名前だけ hvc1 にしてほかは変えない", () => {
    const hvc1 = new Hvc1Fmp4();
    hvc1.push({ kind: "init", data: hev1Init() });
    const segment = muxed(1, 1, 2);
    const out = hvc1.push(media(segment));
    expect(readInit(out[0]!.data)[0]!.codec).toStartWith("hvc1.");
    expect(out[1]!.data).toEqual(segment);
  });

  test("映像のサンプルが読めないまま 20 個溜まったら、名前だけ hvc1 にして出す", () => {
    const hvc1 = new Hvc1Fmp4();
    hvc1.push({ kind: "init", data: hev1Init() });
    const junk = media(new Uint8Array(16));
    for (let i = 0; i < 19; i++) expect(hvc1.push(junk)).toEqual([]);
    const out = hvc1.push(junk);
    expect(out).toHaveLength(21);
    expect(readInit(out[0]!.data)[0]!.codec.startsWith("hvc1.")).toBe(true);
  });

  test("hev1 でない init のあとは何も変えない", () => {
    const hvc1 = new Hvc1Fmp4();
    const init: Fmp4Segment = { kind: "init", data: hev1Init("hvc1") };
    const segment = media(mediaSegment(1, 1, 0, []));
    expect(hvc1.push(init)).toEqual([init]);
    expect(hvc1.push(segment)).toEqual([segment]);
  });
});

test("hvc1Stream: 半端に届いても組み直し、ffmpeg がエラー無くデコードできる", async () => {
  const input = concatBytes([hev1Init(), muxed(1, 0, GOP), muxed(2, GOP, GOP)]);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let at = 0; at < input.length; at += 777)
        controller.enqueue(input.subarray(at, at + 777));
      controller.close();
    },
  }).pipeThrough(hvc1Stream());
  const output = new Uint8Array(await new Response(stream).arrayBuffer());
  expect(readInit(output)[0]!.config).toEqual(RIGHT);
  const ffmpeg = Bun.which("ffmpeg");
  if (ffmpeg === null) return;
  const decoded = Bun.spawnSync({
    cmd: [
      ffmpeg,
      "-v",
      "error",
      "-i",
      "pipe:0",
      "-map",
      "0:v",
      "-f",
      "framecrc",
      "-",
    ],
    stdin: output,
  });
  expect(decoded.stderr.toString()).toBe("");
  expect(
    decoded.stdout
      .toString()
      .split("\n")
      .filter((l) => l.startsWith("0,")),
  ).toHaveLength(2 * GOP);
});

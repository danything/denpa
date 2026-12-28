import { describe, expect, test } from "bun:test";

import {
  CLOCK,
  LatmReader,
  type MediaEvent,
  MmtMediaReader,
  ntpToClock,
  parseMpuExtendedTimestamps,
  parseMpuTimestamps,
  splitAccessUnits,
  unitTime,
} from "./mmt-media.js";
import {
  compressedIp,
  latmElement,
  mfuPackets,
  mmtDescriptor,
  mmtpPacket,
  mptTable,
  mpuExtendedTimestampDescriptor,
  mpuTimestampDescriptor,
  paMessage,
  signalingPackets,
  type SynthAsset,
  type SynthNtp,
} from "./synth-mmt.js";

const hex = (text: string) =>
  Uint8Array.from(text.match(/../g)!.map((b) => parseInt(b, 16)));

/**
 * 実機のケーブルの BS4K (QC26) の MPT にあった、映像のアセットの記述子の中身 (最初の MPU のぶん)。
 * timescale 180000、pts_offset はどれも 3003 (59.94 コマ)、1 MPU に 32 コマ
 */
const QC26_TIMESTAMP = hex("0058da25ee9e4b21df125947");
const QC26_EXTENDED = hex(
  "fb0002bf200bbb" +
    "0058da253f233020" +
    "754e3aa8177600000bba23320bba1776".repeat(4),
);

describe("MPU の時刻", () => {
  test("実機の MPT の記述子を読む", () => {
    const [[sequence, presentation]] = parseMpuTimestamps(QC26_TIMESTAMP) as [
      [number, number],
    ];
    expect(sequence).toBe(0x58da25);
    // 2026-11-11 の NTP の秒
    expect(Math.floor(presentation / CLOCK)).toBe(0xee9e4b21);
    const [extended] = parseMpuExtendedTimestamps(QC26_EXTENDED);
    expect(extended).toMatchObject({
      mpuSequenceNumber: 0x58da25,
      timescale: 180000,
      decodingOffset: 9008,
    });
    expect(extended!.dtsPtsOffsets).toHaveLength(32);
    expect(new Set(extended!.durations)).toEqual(new Set([3003]));
  });

  test("デコードの順の 8 コマが、表示の順では隙間なく並び、最初の提示時刻から始まる", () => {
    const [[, presentation]] = parseMpuTimestamps(QC26_TIMESTAMP) as [
      [number, number],
    ];
    const extended = parseMpuExtendedTimestamps(QC26_EXTENDED)[0]!;
    const times = Array.from({ length: 32 }, (_, i) =>
      unitTime(presentation, extended, i)!,
    );
    // DTS は 1 コマずつ (90 kHz で 1501.5) 進む
    for (let i = 1; i < 32; i++)
      expect(times[i]!.dts - times[i - 1]!.dts).toBeOneOf([1501, 1502]);
    // 実機の dts_pts_offset は 180000 の単位で 1 ずれたもの (3002・9010) があり、90 kHz に直すと前後に 1 ずれる
    const pts = times.map((t) => t.pts).sort((a, b) => a - b);
    expect(Math.abs(pts[0]! - presentation)).toBeLessThanOrEqual(1);
    for (let i = 1; i < 32; i++)
      expect(pts[i]! - pts[i - 1]!).toBeOneOf([1500, 1501, 1502, 1503]);
    expect(unitTime(presentation, extended, 32)).toBeNull();
  });

  test("NTP の端数を 90 kHz に直す", () => {
    expect(ntpToClock(hex("0000000180000000"), 0)).toBe(CLOCK + CLOCK / 2);
  });

  test("timescale の無い拡張タイムスタンプは読まない", () => {
    expect(parseMpuExtendedTimestamps(hex("fa0bbb0000000100000001"))).toEqual(
      [],
    );
  });

  test("pts_offset の無い拡張タイムスタンプ (種類 0) は、コマの長さが分からないので読まない", () => {
    expect(
      parseMpuExtendedTimestamps(hex("f9000075300000000a3f0000010000")),
    ).toEqual([]);
  });

  test("予約の種類 3 の拡張タイムスタンプは読まない", () => {
    expect(
      parseMpuExtendedTimestamps(hex("ff000075300000000a3f0000010000")),
    ).toEqual([]);
  });
});

describe("LatmReader", () => {
  const asc = [0x11, 0x90]; // AAC LC、48 kHz、2 チャンネル

  test("設定を読み、あいだの「前と同じ」にも同じ設定を付ける", () => {
    const latm = new LatmReader();
    const first = latm.read(latmElement([1, 2, 3], asc))!;
    expect(first.config).toMatchObject({
      objectType: 2,
      sampleRate: 48000,
      channels: 2,
    });
    expect([...first.config.audioSpecificConfig]).toEqual(asc);
    expect([...first.frame]).toEqual([1, 2, 3]);
    const next = latm.read(latmElement([4, 5]))!;
    expect(next.config).toBe(first.config);
    expect([...next.frame]).toEqual([4, 5]);
  });

  test("255 バイトを越える長さ", () => {
    const frame = Array.from({ length: 600 }, (_, i) => i & 0xff);
    const read = new LatmReader().read(latmElement(frame, asc))!;
    expect([...read.frame]).toEqual(frame);
  });

  test("設定が来るまでのフレームと、切れたフレームは読まない", () => {
    const latm = new LatmReader();
    expect(latm.read(latmElement([1, 2]))).toBeNull();
    expect(latm.read(latmElement([1, 2, 3], asc).subarray(0, 6))).toBeNull();
  });
});

const SERVICE = 0xa1;
const VIDEO = 0xf100;
const AUDIO = 0xf110;
const CAPTION = 0xf130;
const CID = 1;
/** 2026-11-11 ごろの NTP の秒 */
const SECONDS = 0xee9e4b21;
const at = (offset: number): SynthNtp => [SECONDS + offset, 0];

/** 映像 (2 MPU × 3 コマ、30000 で 1 コマ 1000)・音声 (1 MPU × 2 フレーム)・字幕の時刻を載せた MPT */
function mpt(
  assets: Partial<Record<"video" | "audio" | "caption", boolean>> = {},
) {
  const list: SynthAsset[] = [];
  if (assets.video !== false)
    list.push({
      type: "hev1",
      packetId: VIDEO,
      componentTag: 0x00,
      descriptors: [
        ...mpuTimestampDescriptor([
          [10, at(0)],
          [11, at(1)],
        ]),
        ...mpuExtendedTimestampDescriptor(
          30000,
          [
            { sequence: 10, decodingOffset: 1000, dtsPtsOffsets: [2000, 0, 0] },
            { sequence: 11, decodingOffset: 1000, dtsPtsOffsets: [2000, 0, 0] },
          ],
          1000,
        ),
      ],
    });
  if (assets.audio !== false)
    list.push({
      type: "mp4a",
      packetId: AUDIO,
      componentTag: 0x10,
      descriptors: [
        ...mpuTimestampDescriptor([[20, at(0)]]),
        ...mpuExtendedTimestampDescriptor(48000, [
          {
            sequence: 20,
            decodingOffset: 0,
            dtsPtsOffsets: [0, 0],
            durations: [1024, 1024],
          },
        ]),
      ],
    });
  if (assets.caption !== false)
    list.push({
      type: "stpp",
      packetId: CAPTION,
      componentTag: 0x30,
      // 字幕は提示時刻だけ (拡張タイムスタンプ記述子が無くても時刻が付く)
      descriptors: [...mpuTimestampDescriptor([[30, at(0)]])],
    });
  return signalingPackets(0xff01, [
    paMessage(mptTable({ packageId: SERVICE, assets: list })),
  ]).map((p) => compressedIp(CID, p));
}

/** 長さ (4 バイト) を前に付けた NAL ユニット */
function nal(type: number, size: number, fill = 0): number[] {
  const body = [type << 1, 0x01, ...new Array(size).fill(fill)];
  const n = body.length;
  return [n >>> 24, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff, ...body];
}

const ip = (packets: Uint8Array[]) => packets.map((p) => compressedIp(CID, p));

function read(
  packets: Uint8Array[],
  reader = new MmtMediaReader(SERVICE),
): MediaEvent[] {
  const out: MediaEvent[] = [];
  for (const packet of packets) out.push(...reader.feed(packet));
  return out;
}

const units = (events: MediaEvent[]) =>
  events.filter((e) => e.kind !== "assets");

describe("MmtMediaReader", () => {
  test("MPT のアセットを選び、映像のコマを組み立てて時刻を付ける", () => {
    let sequence = 0;
    const picture = (mpu: number, sample: number, key: boolean) => [
      // 小さな NAL ユニットは集約、大きなスライスは分割して送る
      ...mfuPackets(
        VIDEO,
        mpu,
        key
          ? [32, 33, 34].map((type) => ({ sample, data: nal(type, 3) }))
          : [{ sample, data: nal(35, 1) }],
        { aggregate: true, sequenceNumber: sequence++, rap: key },
      ),
      ...mfuPackets(
        VIDEO,
        mpu,
        [{ sample, data: nal(key ? 19 : 1, 500, sample) }],
        {
          fragment: 120,
          sequenceNumber: (sequence += 5) - 5,
        },
      ),
    ];
    const events = read([
      ...mpt(),
      ...ip(picture(10, 0, true)),
      ...ip(picture(10, 1, false)),
      ...ip(picture(10, 2, false)),
      ...ip(picture(11, 0, true)),
    ]);
    expect(events[0]).toEqual({
      kind: "assets",
      assets: [
        { kind: "video", type: "hev1", packetId: VIDEO, componentTag: 0x00 },
        { kind: "audio", type: "mp4a", packetId: AUDIO, componentTag: 0x10 },
        {
          kind: "caption",
          type: "stpp",
          packetId: CAPTION,
          componentTag: 0x30,
        },
      ],
    });
    // MPU 11 の最初のコマは、次が来るまで閉じない
    const video = units(events).filter((e) => e.kind === "video");
    expect(video.map((v) => [v.mpuSequenceNumber, v.keyframe])).toEqual([
      [10, true],
      [10, false],
      [10, false],
    ]);
    expect(video[0]!.nals.map((n) => (n[0]! >> 1) & 0x3f)).toEqual([
      32, 33, 34, 19,
    ]);
    expect(video[0]!.nals[3]!.length).toBe(502);
    // 30000 の 1000 は 90 kHz の 3000。最初の提示時刻は MPU 10 の 2 コマ目 (I の前に B が 1 つ並ぶ)
    const base = SECONDS * CLOCK;
    expect(video.map((v) => [v.dts - base, v.pts - base, v.duration])).toEqual([
      [-3000, 3000, 3000],
      [0, 0, 3000],
      [3000, 3000, 3000],
    ]);
  });

  test("音声は LATM を外し、字幕は文書を返す", () => {
    const asc = [0x11, 0x90];
    const events = read([
      ...mpt(),
      ...ip(
        mfuPackets(AUDIO, 20, [
          { sample: 1, data: latmElement([0xaa, 0xbb], asc) },
          { sample: 2, data: latmElement([0xcc]) },
        ]),
      ),
      ...ip(
        mfuPackets(CAPTION, 30, [
          { sample: 1, data: [...new TextEncoder().encode("<tt>字幕</tt>")] },
        ]),
      ),
      // 次の MPU の始まりで閉じる
      ...ip(
        mfuPackets(AUDIO, 21, [{ sample: 1, data: latmElement([0]) }], {
          sequenceNumber: 2,
        }),
      ),
      ...ip(
        mfuPackets(CAPTION, 31, [{ sample: 1, data: [0x3c] }], {
          sequenceNumber: 1,
        }),
      ),
    ]);
    const audio = units(events).filter((e) => e.kind === "audio");
    expect(audio.map((a) => [...a.frame])).toEqual([[0xaa, 0xbb], [0xcc]]);
    const base = SECONDS * CLOCK;
    expect(audio.map((a) => [a.dts - base, a.duration])).toEqual([
      [0, 1920],
      [1920, 1920],
    ]);
    const caption = units(events).find((e) => e.kind === "caption");
    expect(caption).toMatchObject({ document: "<tt>字幕</tt>", pts: base });
  });

  test("欠けたコマ、スクランブルされたパケット、時刻の分からない MPU は捨てて数える", () => {
    const reader = new MmtMediaReader(SERVICE);
    const slice = (mpu: number, sample: number, from: number) =>
      mfuPackets(VIDEO, mpu, [{ sample, data: nal(1, 300) }], {
        fragment: 100,
        sequenceNumber: from,
      });
    const lost = slice(10, 1, 4);
    read(
      [
        ...mpt(),
        // MPT に時刻の載っていない MPU
        ...ip(slice(9, 1, 0)),
        // 途中の断片が 1 つ欠ける
        ...ip([lost[0]!, lost[2]!, lost[3]!]),
        ...ip(slice(10, 2, 8)),
        ip([
          mmtpPacket({
            packetId: VIDEO,
            payloadType: 0,
            sequenceNumber: 12,
            scrambling: "odd",
            payload: [0, 8, 0x28, 0, 0, 0, 0, 10],
          }),
        ])[0]!,
        ...ip(slice(11, 0, 13)),
      ],
      reader,
    );
    expect(reader.untimed).toBe(1);
    expect(reader.scrambled).toBe(1);
    expect(reader.media).toBeGreaterThan(reader.scrambled);
    // 欠けたコマ (sample 1) と、スクランブルのパケットが割り込んだコマ (sample 2)
    expect(reader.dropped).toBe(2);
  });

  test("先頭の断片が欠けたコマも 1 つと数え、後ろのコマの時刻をずらさない", () => {
    const reader = new MmtMediaReader(SERVICE);
    const sample1 = mfuPackets(VIDEO, 10, [{ sample: 1, data: nal(1, 300) }], {
      fragment: 100,
      sequenceNumber: 1,
    });
    const events = read(
      [
        ...mpt(),
        ...ip(
          mfuPackets(VIDEO, 10, [{ sample: 0, data: nal(19, 10) }], {
            rap: true,
          }),
        ),
        // sample 1 の先頭の断片が欠ける
        ...ip(sample1.slice(1)),
        ...ip(
          mfuPackets(VIDEO, 10, [{ sample: 2, data: nal(1, 10) }], {
            sequenceNumber: 5,
          }),
        ),
        ...ip(
          mfuPackets(VIDEO, 11, [{ sample: 0, data: nal(19, 10) }], {
            sequenceNumber: 6,
          }),
        ),
      ],
      reader,
    );
    // 欠けた所の手前のコマ (sample 0) は、欠けたのがどちらのコマか分からないので捨てる
    const base = SECONDS * CLOCK;
    expect(
      units(events)
        .filter((e) => e.kind === "video")
        .map((v) => [v.dts - base, v.pts - base]),
    ).toEqual([[3000, 3000]]);
    expect(reader.dropped).toBe(2);
  });

  test("ほかの局の MPT は読まない", () => {
    expect(read(mpt(), new MmtMediaReader(0xa2))).toEqual([]);
  });

  test("アセットが変わったら、もう一度 assets を返す", () => {
    const events = read([...mpt(), ...mpt(), ...mpt({ caption: false })]);
    expect(
      events.map((e) => (e.kind === "assets" ? e.assets.length : null)),
    ).toEqual([3, 2]);
  });

  /** 音声だけの MPT から選んだ音声の component_tag。`types` は音声ごとの component_type (null は MH-音声コンポーネント記述子を付けない) */
  const audios = (...types: (number | null)[]) => {
    const table = mptTable({
      packageId: SERVICE,
      assets: types.map((type, i) => ({
        type: "mp4a",
        packetId: AUDIO + i,
        componentTag: 0x10 + i,
        descriptors:
          type === null
            ? []
            : mmtDescriptor(0x8014, [0xf3, type, 0, 0x10 + i, 0x11]),
      })),
    });
    // 最後のパケットは次が来るまで渡されない (`TlvStream`) ので、同じ MPT を 2 回送る
    return read(
      ip(signalingPackets(0xff01, [paMessage(table), paMessage(table)])),
    ).flatMap((e) =>
      e.kind === "assets" ? e.assets.map((a) => a.componentTag) : [],
    );
  };

  test("22.2ch の音声は、ほかの音声があれば選ばない。それだけなら選ぶ", () => {
    expect(audios(0x11, 0x03)).toEqual([0x11]);
    // 上の 3 ビット (ダイアログの制御など) は見ない
    expect(audios(0x51, 0x11, 0x09)).toEqual([0x12]);
    expect(audios(0x11)).toEqual([0x10]);
    // 22.2ch でなければ、今までどおり最初のもの
    expect(audios(0x09, 0x03)).toEqual([0x10]);
    expect(audios(null, 0x03)).toEqual([0x10]);
    expect(audios(0x11, null)).toEqual([0x11]);
  });

  test("sample_number がどれも 0 の映像の MPU は、NAL の区切りでコマに分けて時刻を付ける", () => {
    let sequence = 0;
    const picture = (
      mpu: number,
      key: boolean,
      aud: boolean,
      whole = false,
    ) => [
      ...mfuPackets(
        VIDEO,
        mpu,
        [
          ...(aud ? [{ sample: 0, data: nal(35, 1) }] : []),
          ...(key
            ? [32, 33, 34].map((type) => ({ sample: 0, data: nal(type, 3) }))
            : [{ sample: 0, data: nal(34, 3) }]),
        ],
        { aggregate: true, sequenceNumber: sequence++, rap: key },
      ),
      ...(whole
        ? mfuPackets(VIDEO, mpu, [{ sample: 0, data: nal(1, 40, 0x80) }], {
            sequenceNumber: sequence++,
          })
        : mfuPackets(
            VIDEO,
            mpu,
            [{ sample: 0, data: nal(key ? 19 : 1, 500, 0x80) }],
            {
              fragment: 120,
              sequenceNumber: (sequence += 5) - 5,
            },
          )),
    ];
    const events = read([
      ...mpt(),
      ...ip(picture(10, true, false)),
      ...ip(picture(10, false, true)),
      ...ip(picture(10, false, true, true)),
      // 次の MPU の始まりで MPU 10 の最後のコマまで閉じる
      ...ip(picture(11, true, false)),
    ]);
    const video = units(events).filter((e) => e.kind === "video");
    expect(video.map((v) => v.mpuSequenceNumber)).toEqual([10, 10, 10]);
    expect(video.map((v) => v.keyframe)).toEqual([true, false, false]);
    expect(video.map((v) => v.nals.map((n) => (n[0]! >> 1) & 0x3f))).toEqual([
      [32, 33, 34, 19],
      [35, 34, 1],
      [35, 34, 1],
    ]);
    // 記述子の 3 コマぶんの時刻が、コマごとに付く
    const base = SECONDS * CLOCK;
    expect(video.map((v) => [v.dts - base, v.pts - base, v.duration])).toEqual([
      [-3000, 3000, 3000],
      [0, 0, 3000],
      [3000, 3000, 3000],
    ]);
  });

  test("sample_number がどれも 0 の音声の MPU は、データユニットごとにフレームを返す", () => {
    const asc = [0x11, 0x90];
    const audioOnly = signalingPackets(0xff01, [
      paMessage(
        mptTable({
          packageId: SERVICE,
          assets: [
            {
              type: "mp4a",
              packetId: AUDIO,
              componentTag: 0x10,
              descriptors: [
                ...mpuTimestampDescriptor([[20, at(0)]]),
                ...mpuExtendedTimestampDescriptor(48000, [
                  {
                    sequence: 20,
                    decodingOffset: 0,
                    dtsPtsOffsets: [0, 0, 0, 0],
                    durations: [1024, 1024, 1024, 1024],
                  },
                ]),
              ],
            },
          ],
        }),
      ),
    ]).map((p) => compressedIp(CID, p));
    const events = read([
      ...audioOnly,
      ...ip(
        mfuPackets(AUDIO, 20, [
          { sample: 0, data: latmElement([0xa0], asc) },
          { sample: 0, data: latmElement([0xa1]) },
          { sample: 0, data: latmElement([0xa2]) },
          { sample: 0, data: latmElement([0xa3]) },
        ]),
      ),
      // 次の MPU の始まりで閉じる
      ...ip(
        mfuPackets(AUDIO, 21, [{ sample: 0, data: latmElement([0xb0]) }], {
          sequenceNumber: 4,
        }),
      ),
    ]);
    const audio = units(events).filter((e) => e.kind === "audio");
    expect(audio.map((a) => [...a.frame])).toEqual([
      [0xa0],
      [0xa1],
      [0xa2],
      [0xa3],
    ]);
    const base = SECONDS * CLOCK;
    expect(audio.map((a) => [a.dts - base, a.duration])).toEqual([
      [0, 1920],
      [1920, 1920],
      [3840, 1920],
      [5760, 1920],
    ]);
  });

  /** 映像のコマ 1 つを 1 パケットで送る。スライスはコマの先頭のもの (`fill` が 0x80) */
  const one = (
    mpu: number,
    sample: number,
    sequenceNumber: number,
    fill = 0x80,
  ) =>
    ip(
      mfuPackets(
        VIDEO,
        mpu,
        [{ sample, data: nal(sample === 0 ? 19 : 1, 10, fill) }],
        { sequenceNumber },
      ),
    );
  /** 終わりまで読んで、映像のコマの [MPU の番号, 最初の提示時刻からの DTS] を返す */
  const videoTimes = (packets: Uint8Array[], reader: MmtMediaReader) =>
    [...read(packets, reader), ...reader.end()]
      .filter((e) => e.kind === "video")
      .map((v) => [v.mpuSequenceNumber, v.dts - SECONDS * CLOCK]);

  test("コマが丸ごと欠けても、同じ MPU の後ろのコマの時刻をずらさない", () => {
    const reader = new MmtMediaReader(SERVICE);
    // sample 1 (通し番号 1) が丸ごと欠ける。手前の sample 0 は、欠けたのがどちらか分からないので捨てる
    expect(
      videoTimes([...mpt(), ...one(10, 0, 0), ...one(10, 2, 2)], reader),
    ).toEqual([[10, 3000]]);
    expect(reader.dropped).toBe(1);
  });

  test("MPU の先頭のコマが欠けても、残りのコマに先頭からの時刻を付けない", () => {
    const reader = new MmtMediaReader(SERVICE);
    expect(
      videoTimes(
        [
          ...mpt(),
          ...one(10, 0, 0),
          ...one(10, 1, 1),
          ...one(10, 2, 2),
          // MPU 11 の sample 0 (通し番号 3) が欠ける
          ...one(11, 1, 4),
          ...one(11, 2, 5),
        ],
        reader,
      ),
    ).toEqual([
      [10, -3000],
      [10, 0],
      [11, 90000],
      [11, 93000],
    ]);
  });

  test("MPU の途中から受け始めたら、何番目か分からないコマを捨てる", () => {
    const reader = new MmtMediaReader(SERVICE);
    expect(
      videoTimes([...mpt(), ...one(10, 2, 7), ...one(11, 0, 8)], reader),
    ).toEqual([[11, 87000]]);
    expect(reader.untimed).toBe(1);
  });

  test("sample_number がどれも 0 の MPU は、先頭が欠けたら捨て、そろっていれば欠けた直後でも返す", () => {
    const picture = (mpu: number, sequenceNumber: number) =>
      ip(
        mfuPackets(VIDEO, mpu, [{ sample: 0, data: nal(1, 10, 0x80) }], {
          sequenceNumber,
        }),
      );
    const cut = new MmtMediaReader(SERVICE);
    // MPU 10 の途中から受ける。MPU 11 の 1 コマ目 (通し番号 7) が欠ける
    expect(
      videoTimes(
        [
          ...mpt(),
          ...picture(10, 5),
          ...picture(10, 6),
          ...picture(11, 8),
          ...picture(11, 9),
        ],
        cut,
      ),
    ).toEqual([]);
    // MPU 10 は後ろのパケットが欠けたので 1 つと数えて捨て、MPU 11 の 2 コマは時刻が分からない
    expect([cut.dropped, cut.untimed]).toEqual([1, 2]);
    // 欠けたのが MPU 10 の終わりだけなら、MPU 11 は 3 コマそろっている
    expect(
      videoTimes(
        [
          ...mpt(),
          ...picture(10, 0),
          ...picture(11, 3),
          ...picture(11, 4),
          ...picture(11, 5),
        ],
        new MmtMediaReader(SERVICE),
      ),
    ).toEqual([
      [11, 87000],
      [11, 90000],
      [11, 93000],
    ]);
  });

  test("欠けた直後のコマに先頭のスライスが無ければ捨てる", () => {
    const reader = new MmtMediaReader(SERVICE);
    expect(
      videoTimes(
        [
          ...mpt(),
          ...one(10, 0, 0),
          // sample 0 の終わりと sample 1 の先頭のスライス (通し番号 1) が欠け、sample 1 の残りのスライスが来る
          ...one(10, 1, 2, 0),
          ...one(10, 2, 3),
        ],
        reader,
      ),
    ).toEqual([[10, 3000]]);
    expect(reader.dropped).toBe(2);
  });

  test("ほかのアセットだけが変わったら、映像は MPU の途中でも組み立てを続ける", () => {
    const reader = new MmtMediaReader(SERVICE);
    expect(
      videoTimes(
        [
          ...mpt(),
          ...one(10, 0, 0),
          ...one(10, 1, 1),
          ...mpt({ audio: false }),
          ...one(10, 2, 2),
        ],
        reader,
      ),
    ).toEqual([
      [10, -3000],
      [10, 0],
      [10, 3000],
    ]);
    expect(reader.dropped).toBe(0);
  });
});

describe("splitAccessUnits", () => {
  const nalOf = (type: number, first = false) =>
    Uint8Array.from([type << 1, 0x01, first ? 0x80 : 0x00]);
  const types = (groups: Uint8Array[][]) =>
    groups.map((g) => g.map((n) => (n[0]! >> 1) & 0x3f));

  test("AUD と、スライスの後ろのパラメータセットと、最初のスライスで区切る", () => {
    expect(
      types(
        splitAccessUnits([
          nalOf(32),
          nalOf(33),
          nalOf(34),
          nalOf(19, true),
          nalOf(35),
          nalOf(34),
          nalOf(39),
          nalOf(1, true),
          nalOf(1, true),
          nalOf(1),
          nalOf(40),
        ]),
      ),
    ).toEqual([
      [32, 33, 34, 19],
      [35, 34, 39, 1],
      [1, 1, 40],
    ]);
  });

  test("スライスの間に前置の SEI があっても、次が最初のスライスでなければ同じコマ", () => {
    expect(
      types(
        splitAccessUnits([
          nalOf(35),
          nalOf(1, true),
          nalOf(39),
          nalOf(1),
          nalOf(39),
          nalOf(1, true),
        ]),
      ),
    ).toEqual([
      [35, 1, 39, 1],
      [39, 1],
    ]);
  });

  test("後ろにスライスの無いパラメータセットや AUD は、前のコマに残す", () => {
    expect(
      types(splitAccessUnits([nalOf(1, true), nalOf(34), nalOf(35)])),
    ).toEqual([[1, 34, 35]]);
  });

  test("予約の種類 (41〜44・48〜55) も次のコマの始まりになり、後置の SEI は前のコマに残る", () => {
    expect(
      types(
        splitAccessUnits([
          nalOf(1, true),
          nalOf(40),
          nalOf(41),
          nalOf(1, true),
          nalOf(48),
          nalOf(1, true),
        ]),
      ),
    ).toEqual([
      [1, 40],
      [41, 1],
      [48, 1],
    ]);
  });

  test("1 コマだけなら、そのまま 1 つ", () => {
    expect(
      types(splitAccessUnits([nalOf(32), nalOf(19, true), nalOf(1)])),
    ).toEqual([[32, 19, 1]]);
  });
});

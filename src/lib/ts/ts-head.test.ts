import { describe, expect, test } from "bun:test";

import { CLOCK } from "@danything/arib/pes";
import { PACKET, SYNC } from "@danything/arib/psi";
import {
  BML_TS,
  bmlHead,
  nptReferenceDescriptor,
  packetize,
  pcrPacket,
  stream,
  streamDescriptorSection,
  tdtPacket as tdt,
} from "@danything/arib/synth";
import { packetizePes, pes } from "@danything/arib/synth-av";

import { stcUnixMs } from "./clock";
import { DataBroadcastCapture } from "./data-capture";
import { HEAD_BYTES, tsHead } from "./seek";
import { TsHead } from "./ts-head";

/*
 * 録画の先頭の放送時刻。録っている間 (`recorder.ts`) とエンコードのとき (`data-capture.ts`) で
 * 同じ部品を使うので、**どちらで測っても同じ値になる**ことを見る
 */

const { videoPid } = BML_TS;
const T1 = Date.UTC(2026, 9, 28, 12, 0, 0);

/** PTS が `seconds` の PES (0xC0 は音声、0xE0 は映像、0xBD は字幕) */
const pesAt = (streamId: number, seconds: number) =>
  packetizePes(
    streamId === 0xc0 ? 0x112 : videoPid,
    pes(streamId, Math.round(seconds * CLOCK), new Uint8Array(7)),
    0,
  ).packets;

/** 先頭の PCR は 1000 秒で、同じ時刻の音声の PES が続く。12 秒進んだところで初めて TDT (T1) が来る */
const recorded = () =>
  stream(
    pcrPacket(videoPid, 1000),
    pesAt(0xc0, 1000),
    ...bmlHead(),
    pcrPacket(videoPid, 1006),
    pcrPacket(videoPid, 1012),
    tdt(T1),
    pcrPacket(videoPid, 1017),
    tdt(T1 + 5_000),
  );

/** 空のパケット (PID 0x1FFF) を `bytes` ぶん */
function nulls(bytes: number): Uint8Array {
  const count = Math.ceil(bytes / PACKET);
  const out = new Uint8Array(count * PACKET).fill(0xff);
  for (let at = 0; at < out.length; at += PACKET)
    out.set([SYNC, 0x1f, 0xff, 0x10], at);
  return out;
}

describe("TsHead", () => {
  test("最初の TDT から、そこまでに PCR が進んだぶんを引く", () => {
    const head = new TsHead();
    head.feed(recorded());
    expect(head.head).toBe(T1 - 12_000);
  });

  test("データ放送の取り出しと同じ値になる", () => {
    const head = new TsHead();
    const capture = new DataBroadcastCapture();
    head.feed(recorded());
    capture.feed(recorded());
    expect(head.head).toBe(capture.head);
  });

  test("細かく分けて渡しても同じ", () => {
    const whole = recorded();
    const head = new TsHead();
    for (let at = 0; at < whole.length; at += 100)
      head.feed(whole.subarray(at, at + 100));
    expect(head.head).toBe(T1 - 12_000);
  });

  test("先頭は最初の PCR ではなく入れ物の始まり (映像と音声の最初の PTS)。そのぶん後ろの時刻になる", () => {
    // 音声は PCR の 0.6 秒後、映像は 0.9 秒後に映る。B フレームのぶん後の映像の PES に早い PTS (0.8 秒後) がある
    const bytes = stream(
      pcrPacket(videoPid, 1000),
      pesAt(0xe0, 1000.9),
      pesAt(0xc0, 1000.6),
      pesAt(0xe0, 1000.8),
      ...bmlHead(),
      pcrPacket(videoPid, 1006),
      pcrPacket(videoPid, 1012),
      tdt(T1),
    );
    const head = new TsHead();
    head.feed(bytes);
    expect(head.head).toBe(T1 - 12_000 + 600);
    // 再生位置 0 (`seek.ts` の `tsHead`。ffmpeg の `start_time`) と同じ PTS
    expect(tsHead(bytes)).toBe(Math.round(1000.6 * CLOCK));
  });

  test("PCR が候補を過ぎるまで決めない。あとから届いた早い PTS も入れる", () => {
    const head = new TsHead();
    head.feed(
      stream(
        pcrPacket(videoPid, 1000),
        pesAt(0xc0, 1000.5),
        ...bmlHead(),
        pcrPacket(videoPid, 1000.2),
        tdt(T1),
      ),
    );
    // TDT は来たが、PCR はまだ候補 (0.5 秒後) の手前
    expect(head.head).toBeNull();
    head.feed(
      stream(
        pcrPacket(videoPid, 1000.4),
        pesAt(0xe0, 1000.45),
        pcrPacket(videoPid, 1000.6),
      ),
    );
    // 最初の PCR は T1 の 0.2 秒前。入れ物の始まりはその 0.45 秒後
    expect(head.head).toBe(T1 - 200 + 450);
  });

  test("映像も音声も無ければ、HEAD_BYTES 読んでから最初の PCR の時刻にする", () => {
    const head = new TsHead();
    head.feed(
      stream(
        pcrPacket(videoPid, 1000),
        ...bmlHead(),
        pcrPacket(videoPid, 1012),
        tdt(T1),
      ),
    );
    expect(head.head).toBeNull();
    head.feed(nulls(HEAD_BYTES));
    expect(head.head).toBe(T1 - 12_000);
  });

  test("先頭の PCR と放送時刻の組 (`anchor`) から、PCR の時計の値を放送時刻に直せる", () => {
    const head = new TsHead();
    head.feed(recorded());
    const anchor = head.anchor!;
    expect(anchor).toEqual({ pcr: 1000, unixMs: T1 - 12_000 });
    expect(stcUnixMs(anchor, 1017 * 90_000)).toBe(T1 + 5_000);
    // 先頭より前の STC も、近いほう (前) で数える
    expect(stcUnixMs(anchor, 990 * 90_000)).toBe(T1 - 22_000);
  });

  test("入れ物の始まりが PCR より後でも、`anchor` は最初の PCR の時刻のまま", () => {
    const head = new TsHead();
    head.feed(
      stream(
        pcrPacket(videoPid, 1000),
        pesAt(0xc0, 1000.6),
        ...bmlHead(),
        pcrPacket(videoPid, 1012),
        tdt(T1),
      ),
    );
    expect(head.anchor).toEqual({ pcr: 1000, unixMs: T1 - 12_000 });
  });

  test("録画のデータ放送の NPT 参照に、先頭から PCR が進んだぶんの時刻を付ける", () => {
    const capture = new DataBroadcastCapture();
    capture.feed(
      stream(
        recorded(),
        // STC 1010 秒で NPT 0 の参照。1017 秒の PCR のあとに届く
        packetize(
          BML_TS.bmlPid,
          streamDescriptorSection([nptReferenceDescriptor(1010 * 90_000, 0)]),
        ),
      ),
    );
    const npt = capture
      .result()
      .map((item) => item.message)
      .find((message) => message.type === "nptUpdated");
    expect(npt).toMatchObject({
      stc: 1010 * 90_000,
      timeUnixMillis: T1 - 2_000,
    });
  });

  test("TDT が来なければ null", () => {
    const head = new TsHead();
    head.feed(
      stream(pcrPacket(videoPid, 1000), pesAt(0xc0, 1000), ...bmlHead()),
    );
    expect(head.head).toBeNull();
  });
});

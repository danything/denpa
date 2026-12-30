import { describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";

import type { ResponseMessage } from "./bml-protocol.js";
import { BmlDecoder, inflate, moduleFiles, parseBxmlInfo } from "./bml.js";
import { MAX_MODULE_SIZE, ModuleBuilder } from "./dsmcc.js";
import type { DiiModuleSpec } from "./synth.js";
import {
  BML_TS,
  bmlHead,
  bmlPmt,
  bxmlDescriptor,
  ddbSection,
  diiSection,
  eventMessageDescriptor,
  multipartModule as multipart,
  nptReferenceDescriptor,
  packetize,
  patSection,
  pcrPacket,
  programMap,
  stream,
  streamDescriptorSection,
  tdtPacket,
  withCrc,
} from "./synth.js";

/**
 * データ放送 (ARIB STD-B24 の BML)。
 *
 * PAT → PMT のデータ符号化方式記述子 (0xFD) → DII でモジュールの素性 →
 * DDB でブロック、と辿らないと 1 つのファイルにならない。運び方は衛星のロゴと
 * 同じ DSM-CC で、[dsmcc.ts](dsmcc.ts) を分け合っている。
 */

const { service: SERVICE, pmtPid: PMT_PID, videoPid: VIDEO_PID } = BML_TS;
const {
  bmlPid: BML_PID,
  downloadId: DOWNLOAD_ID,
  componentTag: COMPONENT_TAG,
} = BML_TS;

/** DII と DDB を並べて、1 つのモジュールを配りきる */
function carousel(
  module: Uint8Array,
  options: Partial<DiiModuleSpec> = {},
): Uint8Array[] {
  const blockSize = 4066;
  const spec = {
    moduleId: 1,
    moduleSize: module.length,
    moduleVersion: 1,
    contentType: "multipart/mixed",
    ...options,
  };
  const blocks: Uint8Array[] = [];
  for (let at = 0, n = 0; at < module.length; at += blockSize, n++) {
    blocks.push(
      packetize(
        BML_PID,
        ddbSection(
          DOWNLOAD_ID,
          spec.moduleId,
          spec.moduleVersion,
          n,
          module.subarray(at, at + blockSize),
        ),
      ),
    );
  }
  return [
    packetize(BML_PID, diiSection(DOWNLOAD_ID, blockSize, spec)),
    ...blocks,
  ];
}

/** 渡して、出てきた通知を全部集める */
function decode(...parts: Uint8Array[]): ResponseMessage[] {
  const out: ResponseMessage[] = [];
  const decoder = new BmlDecoder((message) => out.push(message));
  decoder.feed(stream(...parts));
  return out;
}

const head = bmlHead();

describe("parseBxmlInfo", () => {
  test("入口の ES は起動のしかたまで持っている", () => {
    const descriptor = bxmlDescriptor();
    // 記述子の先頭 (tag/length) と data_component_id を落とした残り
    const info = parseBxmlInfo(Uint8Array.from(descriptor.slice(4)));
    expect(info.entryPointFlag).toBe(true);
    expect(info.entryPointInfo?.autoStartFlag).toBe(true);
    // 0011 = 960x540。データ放送でいちばんよく使われる
    expect(info.entryPointInfo?.documentResolution).toBe(3);
    expect(info.additionalAribCarouselInfo?.dataEventId).toBe(0x0f);
  });

  test("TR-B14 表 2-3 のビットの並びで読む (バージョンを書いた地上波の入口)", () => {
    // 0x33: transmission_format 00・entry_point_flag 1・auto_start_flag 1・document_resolution 0011
    // 0x20: use_xml 0・default_version_flag 0・independent_flag 1・style_for_TV_flag 0・reserved
    // 0003 0000: bml_major_version 3・bml_minor_version 0 (default_version_flag が 0 のときだけある)
    // 0x18: data_event_id 1・event_section_flag 1。0x40: ondemand_retrieval_flag 0・file_storable_flag 1
    const info = parseBxmlInfo(
      Uint8Array.from([0x33, 0x20, 0x00, 0x03, 0x00, 0x00, 0x18, 0x40]),
    );
    expect(info.transmissionFormat).toBe(0);
    expect(info.entryPointInfo).toEqual({
      autoStartFlag: true,
      documentResolution: 3,
      useXML: false,
      defaultVersionFlag: false,
      independentFlag: true,
      styleForTVFlag: false,
      bmlMajorVersion: 3,
      bmlMinorVersion: 0,
    });
    expect(info.additionalAribCarouselInfo).toEqual({
      dataEventId: 1,
      eventSectionFlag: true,
      ondemandRetrievalFlag: false,
      fileStorableFlag: true,
      startPriority: 0,
    });
    // auto_start_flag だけを落とす (0x23)
    expect(
      parseBxmlInfo(Uint8Array.from([0x23, 0xe0, 0x18, 0x40])).entryPointInfo
        ?.autoStartFlag,
    ).toBe(false);
  });

  test("入口でない ES は起動のしかたを持たない", () => {
    const descriptor = bxmlDescriptor({ entryPoint: false });
    const info = parseBxmlInfo(Uint8Array.from(descriptor.slice(4)));
    expect(info.entryPointFlag).toBe(false);
    expect(info.entryPointInfo).toBeUndefined();
    // 伝送方式が 00 なら、入口でなくてもカルーセルの覚え書きは付いてくる
    expect(info.additionalAribCarouselInfo?.dataEventId).toBe(0x0f);
  });
});

describe("moduleFiles", () => {
  test("multipart を 1 ファイルずつにデコードする", () => {
    const files = moduleFiles(
      multipart([
        ["/startup.bml", "text/X-arib-bml", "<bml/>"],
        ["/logo.png", "image/png", "PNG"],
      ]),
      "multipart/mixed",
    );
    expect(files.map((file) => file.contentLocation)).toEqual([
      "/startup.bml",
      "/logo.png",
    ]);
    expect(Buffer.from(files[0]!.dataBase64, "base64").toString()).toBe(
      "<bml/>",
    );
    expect(files[1]!.contentType.type).toBe("image");
  });

  /** 中身が 1 つのモジュールは包まれていない。置き場所は BML の文書側で決まる */
  test("multipart でなければ丸ごと 1 ファイル", () => {
    const files = moduleFiles(new TextEncoder().encode("PNG"), "image/png");
    expect(files).toHaveLength(1);
    expect(files[0]!.contentLocation).toBeNull();
    expect(files[0]!.contentType.subtype).toBe("png");
  });
});

describe("inflate", () => {
  test("縮んでいなければそのまま", () => {
    const data = new TextEncoder().encode("abc");
    expect(inflate(data, null)).toBe(data);
  });

  test("zlib なら伸ばす", () => {
    const original = new TextEncoder().encode("a".repeat(1000));
    const squeezed = new Uint8Array(deflateSync(original));
    expect(inflate(squeezed, { type: 0 })).toEqual(original);
  });

  /** 対応していない圧縮方式は諦める。**壊れたものを配るより出さないほうがいい** */
  test("対応していない圧縮方式は null", () => {
    expect(inflate(new Uint8Array(4), { type: 9 })).toBeNull();
  });

  test("展開できなければ null を返し、例外を投げない", () => {
    expect(inflate(Uint8Array.from([1, 2, 3, 4]), { type: 0 })).toBeNull();
  });

  /** 縮めると数十 KB でも、伸ばすと上限 (`MAX_MODULE_SIZE`) を超えるもの */
  test("伸ばすと大きすぎるものは null", () => {
    const bomb = new Uint8Array(
      deflateSync(new Uint8Array(MAX_MODULE_SIZE + 1)),
    );
    expect(bomb.length).toBeLessThan(64 * 1024);
    expect(inflate(bomb, { type: 0 })).toBeNull();
    // 上限ちょうどは伸ばす
    const fits = new Uint8Array(deflateSync(new Uint8Array(MAX_MODULE_SIZE)));
    expect(inflate(fits, { type: 0 })?.length).toBe(MAX_MODULE_SIZE);
  });
});

describe("BmlDecoder", () => {
  test("PMT を見て、データ放送の ES を見分ける", () => {
    const out = decode(...head);
    const pmt = out.find((message) => message.type === "pmt");
    expect(pmt).toBeDefined();
    if (pmt?.type !== "pmt") throw new Error("pmt が出ていない");
    const bml = pmt.components.find(
      (component) => component.componentId === COMPONENT_TAG,
    );
    expect(bml?.pid).toBe(BML_PID);
    expect(bml?.bxmlInfo?.entryPointFlag).toBe(true);
    // 映像の ES には付かない
    expect(
      pmt.components.find((component) => component.componentId === 0)?.bxmlInfo,
    ).toBeUndefined();
  });

  test("PMT の音声は、部品タグの無い ES も PMT の順に null で並べる (audios。components には出ない)", () => {
    const pmt = programMap(SERVICE, VIDEO_PID, [
      [0x02, VIDEO_PID, [0x52, 0x01, 0x00]],
      // 部品タグの無い AAC が先に並ぶ
      [0x0f, 0x111],
      [0x0f, 0x112, [0x52, 0x01, 0x10]],
      [0x0d, BML_PID, [0x52, 0x01, COMPONENT_TAG, ...bxmlDescriptor()]],
    ]);
    const out = decode(
      packetize(0x0000, patSection([[SERVICE, PMT_PID]])),
      packetize(PMT_PID, pmt),
    );
    const message = out.find((item) => item.type === "pmt");
    if (message?.type !== "pmt") throw new Error("pmt が出ていない");
    expect(message.audios).toEqual([null, 0x10]);
    expect(
      message.components
        .filter((component) => component.streamType === 0x0f)
        .map((component) => component.pid),
    ).toEqual([0x112]);
  });

  /** 放送は同じ表を何度も送る。そのまま通すと受け側が画面を組み直し続ける */
  test("PMT は変わったときだけ配る", () => {
    const out = decode(
      ...head,
      packetize(PMT_PID, bmlPmt()),
      packetize(PMT_PID, bmlPmt()),
    );
    expect(out.filter((message) => message.type === "pmt")).toHaveLength(1);
  });

  test("カルーセルを組み立ててファイルにする", () => {
    const module = multipart([
      ["/startup.bml", "text/X-arib-bml", "<bml>これはデータ放送</bml>"],
      ["/40/logo.png", "image/png", "PNG"],
    ]);
    const out = decode(...head, ...carousel(module));

    const list = out.find((message) => message.type === "moduleListUpdated");
    if (list?.type !== "moduleListUpdated")
      throw new Error("moduleListUpdated が出ていない");
    expect(list.componentId).toBe(COMPONENT_TAG);
    expect(list.modules).toEqual([{ id: 1, version: 1, size: module.length }]);

    const done = out.find((message) => message.type === "moduleDownloaded");
    if (done?.type !== "moduleDownloaded")
      throw new Error("moduleDownloaded が出ていない");
    expect(done.componentId).toBe(COMPONENT_TAG);
    expect(done.files.map((file) => file.contentLocation)).toEqual([
      "/startup.bml",
      "/40/logo.png",
    ]);
    expect(
      Buffer.from(done.files[0]!.dataBase64, "base64").toString(),
    ).toContain("データ放送");
  });

  /*
   * **大きさ 0 のモジュールは DDB が来ない。** 揃うのを待っていた頃は、諦めるまで
   * (DII 数周ぶん) 受け側を待たせた末に「無いもの」として外していた
   */
  test("大きさ 0 のモジュールは DII だけで、ファイルの無いモジュールとして配る", () => {
    const out = decode(...head, ...carousel(new Uint8Array(0)));
    const done = out.find((message) => message.type === "moduleDownloaded");
    if (done?.type !== "moduleDownloaded")
      throw new Error("moduleDownloaded が出ていない");
    expect(done.moduleId).toBe(1);
    expect(done.files).toEqual([]);
    // 一覧より先に配ると、受け側はどの回のものか分からず捨てる
    expect(out.findIndex((m) => m.type === "moduleListUpdated")).toBeLessThan(
      out.indexOf(done),
    );
  });

  /** 大きいモジュールは何ブロックにも割れる。順番は保証されない */
  test("ブロックが揃うまで配らない", () => {
    const module = multipart([
      ["/big.bml", "text/X-arib-bml", "x".repeat(9000)],
    ]);
    const parts = carousel(module);
    // DII と、最後の 1 ブロックを除いた全部
    const half = decode(...head, ...parts.slice(0, -1));
    expect(half.some((message) => message.type === "moduleDownloaded")).toBe(
      false,
    );
    expect(
      decode(...head, ...parts).some(
        (message) => message.type === "moduleDownloaded",
      ),
    ).toBe(true);
  });

  test("縮めて送られたモジュールを伸ばす", () => {
    const original = multipart([
      ["/startup.bml", "text/X-arib-bml", `<bml>${"あ".repeat(500)}</bml>`],
    ]);
    const squeezed = new Uint8Array(deflateSync(original));
    const out = decode(
      ...head,
      ...carousel(squeezed, {
        compression: { type: 0, originalSize: original.length },
      }),
    );
    const done = out.find((message) => message.type === "moduleDownloaded");
    if (done?.type !== "moduleDownloaded")
      throw new Error("moduleDownloaded が出ていない");
    expect(
      Buffer.from(done.files[0]!.dataBase64, "base64").toString(),
    ).toContain("あああ");
  });

  /*
   * **カルーセルは回り続ける。** バージョンが上がっていなくても同じモジュールが
   * 何度も揃うので、そのたびに配ると受け側が画面を組み直し続ける
   */
  test("同じバージョンのモジュールは配り直さない", () => {
    const module = multipart([["/startup.bml", "text/X-arib-bml", "<bml/>"]]);
    const out = decode(...head, ...carousel(module), ...carousel(module));
    expect(
      out.filter((message) => message.type === "moduleDownloaded"),
    ).toHaveLength(1);
    // 同じ transaction_id なので、モジュールの一覧も配り直さない
    expect(
      out.filter((message) => message.type === "moduleListUpdated"),
    ).toHaveLength(1);
  });

  /**
   * **DII に載ったのに来ないモジュールは諦める。** 受け側は DII に在るモジュールを待ち続ける
   * (「データ取得中」のまま)。DII が何度も繰り返し、カルーセルが何周も流れても来なければ、
   * 外した一覧を配り直す (受け側はそれで「もう来ない」と決める)
   */
  const twoModules = (here: Uint8Array) =>
    packetize(
      BML_PID,
      diiSection(DOWNLOAD_ID, 4066, [
        {
          moduleId: 1,
          moduleSize: here.length,
          moduleVersion: 1,
          contentType: "multipart/mixed",
        },
        {
          moduleId: 2,
          moduleSize: 100,
          moduleVersion: 1,
          contentType: "multipart/mixed",
        },
      ]),
    );
  const lists = (out: ResponseMessage[]) =>
    out.flatMap((message) =>
      message.type === "moduleListUpdated"
        ? [message.modules.map((module) => module.id)]
        : [],
    );

  test("DII に載ったのに何周しても来ないモジュールは、外した一覧を配り直す", () => {
    const here = multipart([
      ["/startup.bml", "text/X-arib-bml", "x".repeat(2000)],
    ]);
    const round = [twoModules(here), ...carousel(here).slice(1)];
    const out = decode(
      ...head,
      ...Array.from({ length: 6 }, () => round).flat(),
    );
    expect(lists(out)).toEqual([[1, 2], [1]]);
    // 来たほうは 1 回だけ配る
    expect(
      out.filter((message) => message.type === "moduleDownloaded"),
    ).toHaveLength(1);
  });

  /** 配らずに黙ると、受け側は DII に載っている限り待ち続ける */
  test("伸ばせないモジュールは、外した一覧を配り直す", () => {
    const out = decode(
      ...head,
      ...carousel(Uint8Array.from([1, 2, 3, 4]), {
        compression: { type: 0, originalSize: 100 },
      }),
    );
    expect(lists(out)).toEqual([[1], []]);
    expect(out.some((message) => message.type === "moduleDownloaded")).toBe(
      false,
    );
  });

  /** DII の繰り返しはカルーセルの一周より短いことがある。DII が繰り返しただけでは諦めない */
  test("カルーセルが流れていなければ、DII が繰り返しても諦めない", () => {
    const here = multipart([
      ["/startup.bml", "text/X-arib-bml", "x".repeat(2000)],
    ]);
    const out = decode(
      ...head,
      ...Array.from({ length: 10 }, () => twoModules(here)),
    );
    expect(lists(out)).toEqual([[1, 2]]);
  });

  /** バージョンが上がれば中身が変わっている。**配り直さないと古い画面のまま** */
  test("バージョンが上がれば配り直す", () => {
    const first = multipart([
      ["/startup.bml", "text/X-arib-bml", "<bml>1</bml>"],
    ]);
    const second = multipart([
      ["/startup.bml", "text/X-arib-bml", "<bml>2</bml>"],
    ]);
    const out = decode(
      ...head,
      ...carousel(first),
      ...carousel(second, { moduleVersion: 2 }).map((packet, at) =>
        // バージョンを上げるときは DII も新しい回として送られてくる
        at === 0
          ? packetize(
              BML_PID,
              diiSection(
                DOWNLOAD_ID,
                4066,
                {
                  moduleId: 1,
                  moduleSize: second.length,
                  moduleVersion: 2,
                  contentType: "multipart/mixed",
                },
                2,
              ),
            )
          : packet,
      ),
    );
    const done = out.filter((message) => message.type === "moduleDownloaded");
    expect(done).toHaveLength(2);
    expect(
      done.map((message) =>
        message.type === "moduleDownloaded" ? message.version : 0,
      ),
    ).toEqual([1, 2]);
  });

  describe("受け側が捨てたモジュールを配り直す", () => {
    const module = multipart([["/startup.bml", "text/X-arib-bml", "<bml/>"]]);
    const spec = (moduleId: number, moduleVersion = 1): DiiModuleSpec => ({
      moduleId,
      moduleSize: module.length,
      moduleVersion,
      contentType: "multipart/mixed",
    });
    const dii = (transactionId: number, ...specs: DiiModuleSpec[]) =>
      packetize(BML_PID, diiSection(DOWNLOAD_ID, 4066, specs, transactionId));
    const block = (moduleId: number) =>
      packetize(BML_PID, ddbSection(DOWNLOAD_ID, moduleId, 1, 0, module));
    /** 配ったモジュール (部品と moduleId) */
    const downloaded = (out: ResponseMessage[]) =>
      out.flatMap((message) =>
        message.type === "moduleDownloaded"
          ? [[message.componentId, message.moduleId]]
          : [],
      );
    /** データ放送の ES の部品タグが `tag` の PMT。渡さなければ ES ごと無い */
    const pmt = (tag?: number) =>
      packetize(
        PMT_PID,
        programMap(SERVICE, VIDEO_PID, [
          [0x02, VIDEO_PID, [0x52, 0x01, 0x00]],
          ...(tag === undefined
            ? []
            : [
                [0x0d, BML_PID, [0x52, 0x01, tag, ...bxmlDescriptor()]] as [
                  number,
                  number,
                  number[],
                ],
              ]),
        ]),
      );

    test("DII から消えて、同じバージョンで戻ったモジュール", () => {
      const out = decode(
        ...head,
        dii(1, spec(1), spec(2)),
        block(1),
        block(2),
        dii(2, spec(1)),
        block(1),
        dii(3, spec(1), spec(2)),
        block(1),
        block(2),
      );
      // 一覧に残っていた 1 は配り直さない
      expect(downloaded(out)).toEqual([
        [COMPONENT_TAG, 1],
        [COMPONENT_TAG, 2],
        [COMPONENT_TAG, 2],
      ]);
    });

    test("バージョンが替わり、揃う前に元のバージョンへ戻ったモジュール", () => {
      const out = decode(
        ...head,
        dii(1, spec(1)),
        block(1),
        dii(2, spec(1, 2)),
        dii(3, spec(1)),
        block(1),
      );
      expect(downloaded(out)).toEqual([
        [COMPONENT_TAG, 1],
        [COMPONENT_TAG, 1],
      ]);
    });

    test("PMT から消えて、同じカルーセルのまま戻った ES", () => {
      const carousel = [dii(1, spec(1)), block(1)];
      const out = decode(
        ...head,
        ...carousel,
        pmt(),
        pmt(COMPONENT_TAG),
        ...carousel,
      );
      expect(downloaded(out)).toEqual([
        [COMPONENT_TAG, 1],
        [COMPONENT_TAG, 1],
      ]);
    });

    test("PID が同じまま部品タグが替わったら、新しい部品として配る", () => {
      const carousel = [dii(1, spec(1)), block(1)];
      const out = decode(...head, ...carousel, pmt(0x50), ...carousel);
      expect(downloaded(out)).toEqual([
        [COMPONENT_TAG, 1],
        [0x50, 1],
      ]);
    });
  });

  /** TDT。データ放送の時刻 (`currentTime`) はこれから作る */
  test("放送の時刻を配る", () => {
    const at = Date.UTC(2026, 7, 9, 12, 0, 0);
    const out = decode(...head, tdtPacket(at));
    const time = out.find((message) => message.type === "currentTime");
    if (time?.type !== "currentTime")
      throw new Error("currentTime が出ていない");
    expect(time.timeUnixMillis).toBe(at);
  });

  /** データ放送の ES が無い局では、何も出さずに黙っている */
  test("データ放送が載っていなければ何も出さない", () => {
    const out = decode(
      packetize(0x0000, patSection([[SERVICE, PMT_PID]])),
      packetize(
        PMT_PID,
        programMap(SERVICE, VIDEO_PID, [[0x02, VIDEO_PID, [0x52, 0x01, 0x00]]]),
      ),
      ...carousel(multipart([["/startup.bml", "text/X-arib-bml", "<bml/>"]])),
    );
    expect(out.some((message) => message.type === "moduleDownloaded")).toBe(
      false,
    );
  });

  /** 壊れたセクションで例外を投げない。**映像の付け足しが映像を止めてはいけない** */
  test("でたらめを渡しても例外を投げない", () => {
    const junk = packetize(
      BML_PID,
      withCrc([0x3b, 0x00, 0x00, 0xff, 0xff, 0xc1, 0x00, 0x00, 1, 2, 3]),
    );
    expect(() => decode(...head, junk)).not.toThrow();
  });

  /**
   * **放送の中身は外から作れる。** moduleSize は 32 ビットで、言われるままに確保すると
   * DII 1 つで 4 GB になる。大きすぎるモジュールは組み立てず、来ないものとして一覧から外す
   */
  test("大きすぎると言うモジュールは組み立てず、一覧から外す", () => {
    const here = multipart([["/startup.bml", "text/X-arib-bml", "<bml/>"]]);
    const dii = packetize(
      BML_PID,
      diiSection(DOWNLOAD_ID, 4066, [
        {
          moduleId: 1,
          moduleSize: here.length,
          moduleVersion: 1,
          contentType: "multipart/mixed",
        },
        {
          moduleId: 2,
          moduleSize: 0xffffffff,
          moduleVersion: 1,
          contentType: "multipart/mixed",
        },
      ]),
    );
    const out = decode(
      ...head,
      dii,
      ...carousel(here).slice(1),
      packetize(
        BML_PID,
        ddbSection(DOWNLOAD_ID, 2, 1, 0, new Uint8Array(4066)),
      ),
    );
    expect(lists(out)).toEqual([[1]]);
    expect(
      out.filter((message) => message.type === "moduleDownloaded"),
    ).toHaveLength(1);
  });

  test("同時に組み立てるモジュールは合計の大きさを限る", () => {
    // 1 つずつは上限に収まるが、5 つ並べると合計の上限 (64 MiB) を超える
    const modules = Array.from({ length: 5 }, (_, i) => ({
      moduleId: i + 1,
      moduleSize: MAX_MODULE_SIZE,
      moduleVersion: 1,
      contentType: "multipart/mixed",
    }));
    const out = decode(
      ...head,
      packetize(BML_PID, diiSection(DOWNLOAD_ID, 4066, modules)),
    );
    expect(lists(out)).toEqual([[1, 2, 3, 4]]);
  });
});

describe("イベントメッセージ (ストリーム記述子)", () => {
  /** イベントメッセージだけを運ぶ ES。BML の符号化方式は付いていない */
  const EVENT_PID = 0x0801;
  const EVENT_TAG = 0x41;
  const eventHead = () => [
    packetize(0x0000, patSection([[SERVICE, PMT_PID]])),
    packetize(
      PMT_PID,
      programMap(SERVICE, VIDEO_PID, [
        [0x02, VIDEO_PID, [0x52, 0x01, 0x00]],
        [0x0d, BML_PID, [0x52, 0x01, COMPONENT_TAG, ...bxmlDescriptor()]],
        [0x0d, EVENT_PID, [0x52, 0x01, EVENT_TAG]],
      ]),
    ),
  ];
  const events = (out: ResponseMessage[]) =>
    out.flatMap((message) =>
      message.type === "esEventUpdated" ? [message] : [],
    );

  test("BML の符号化方式が付いていない DSM-CC の ES のものも、部品タグを付けて配る", () => {
    const out = decode(
      ...eventHead(),
      packetize(
        EVENT_PID,
        streamDescriptorSection(
          [eventMessageDescriptor({ id: 3, version: 2, data: [0x41] })],
          1,
        ),
      ),
    );
    expect(events(out)).toEqual([
      {
        type: "esEventUpdated",
        componentId: EVENT_TAG,
        dataEventId: 1,
        events: [
          {
            type: "immediateEvent",
            eventMessageGroupId: 0,
            timeMode: 0,
            eventMessageType: 0,
            eventMessageId: 0x0302,
            privateDataByte: [0x41],
          },
        ],
      },
    ]);
  });

  test("イベントメッセージだけの ES では、カルーセルを組み立てない", () => {
    const module = multipart([["/startup.bml", "text/X-arib-bml", "<bml/>"]]);
    const out = decode(
      ...eventHead(),
      packetize(
        EVENT_PID,
        diiSection(DOWNLOAD_ID, 4066, {
          moduleId: 1,
          moduleSize: module.length,
          moduleVersion: 1,
          contentType: "multipart/mixed",
        }),
      ),
    );
    expect(out.some((message) => message.type === "moduleListUpdated")).toBe(
      false,
    );
  });

  test("時刻指定のものは、NPT がその時刻に達してから届いた回で、すぐ起きるものとして配る", () => {
    // STC 10 秒で NPT 0。イベントは NPT 1 秒
    const section = packetize(
      EVENT_PID,
      streamDescriptorSection([
        nptReferenceDescriptor(10 * 90_000, 0),
        eventMessageDescriptor({ id: 5, npt: 90_000 }),
      ]),
    );
    const out = decode(
      ...eventHead(),
      pcrPacket(VIDEO_PID, 10.5),
      section,
      pcrPacket(VIDEO_PID, 11.5),
      section,
    );
    expect(events(out).map((message) => message.events[1]?.type)).toEqual([
      "nptEvent",
      "immediateEvent",
    ]);
    expect(events(out)[1]?.events[1]).toMatchObject({
      timeMode: 0,
      eventMessageId: 0x0501,
    });
  });

  test("達する前の進む参照は、達するまで NPT_Reference で止まっている (TR-B14 の NPT 値の算出)", () => {
    // 参照は STC 20 秒から NPT 0 で進む。PCR は 10 秒なので、NPT は 0 のまま。NPT 0 のイベントは起き、0.5 秒のものはまだ
    const section = packetize(
      EVENT_PID,
      streamDescriptorSection([
        nptReferenceDescriptor(20 * 90_000, 0),
        eventMessageDescriptor({ id: 5, npt: 0 }),
        eventMessageDescriptor({ id: 6, npt: 45_000 }),
      ]),
    );
    const out = decode(
      ...eventHead(),
      pcrPacket(VIDEO_PID, 10),
      section,
      pcrPacket(VIDEO_PID, 19),
      section,
      pcrPacket(VIDEO_PID, 20.5),
      section,
    );
    expect(
      events(out).map((message) =>
        message.events.slice(1).map((event) => event.type),
      ),
    ).toEqual([
      ["immediateEvent", "nptEvent"],
      ["immediateEvent", "nptEvent"],
      ["immediateEvent", "immediateEvent"],
    ]);
    // 届いた時点から使い始め、達しても同じ参照なので送り直さない
    expect(npts(out).map((m) => m.stc)).toEqual([10 * 90_000]);
  });

  test("達する前の止まる参照は、達するまで進んでいて、達した時点で NPT_Reference になる", () => {
    // 参照は STC 20 秒に NPT 30 秒で止まる。PCR 15 秒では NPT 25 秒
    const section = packetize(
      EVENT_PID,
      streamDescriptorSection([
        nptReferenceDescriptor(20 * 90_000, 30 * 90_000, [0, 1]),
        eventMessageDescriptor({ id: 5, npt: 25 * 90_000 }),
        eventMessageDescriptor({ id: 6, npt: 25.5 * 90_000 }),
      ]),
    );
    const out = decode(...eventHead(), pcrPacket(VIDEO_PID, 15), section);
    expect(
      events(out)[0]
        ?.events.slice(1)
        .map((event) => event.type),
    ).toEqual(["immediateEvent", "nptEvent"]);
  });

  test("使っている参照があるときは、まだ達していない参照に替えない", () => {
    const out = decode(
      ...eventHead(),
      pcrPacket(VIDEO_PID, 10.5),
      nptSection(nptReferenceDescriptor(10 * 90_000, 0)),
      pcrPacket(VIDEO_PID, 15),
      nptSection(nptReferenceDescriptor(20 * 90_000, 0)),
    );
    expect(npts(out).map((m) => m.stc)).toEqual([10 * 90_000]);
  });

  const npts = (out: ResponseMessage[]) =>
    out.flatMap((message) => (message.type === "nptUpdated" ? [message] : []));
  const nptSection = (...descriptors: number[][]) =>
    packetize(EVENT_PID, streamDescriptorSection(descriptors));

  test("使い始めた NPT 参照を、参照の STC と一緒に 1 回だけ送る", () => {
    // STC 10 秒で NPT 5 秒。同じ参照は繰り返し届く
    const section = nptSection(nptReferenceDescriptor(10 * 90_000, 450_000));
    const out = decode(
      ...eventHead(),
      pcrPacket(VIDEO_PID, 10.5),
      section,
      pcrPacket(VIDEO_PID, 11),
      section,
    );
    expect(npts(out)).toEqual([
      {
        type: "nptUpdated",
        componentId: EVENT_TAG,
        reference: expect.objectContaining({
          STCReference: 10 * 90_000,
          NPTReference: 450_000,
          scaleNumerator: 1,
          scaleDenominator: 1,
        }),
        stc: 10 * 90_000,
      },
    ]);
    // 送るのはストリーム記述子のイベントより先 (NPTReferred より前に NPT が分かる)
    expect(out.findIndex((m) => m.type === "nptUpdated")).toBeLessThan(
      out.findIndex((m) => m.type === "esEventUpdated"),
    );
  });

  test("参照が替わったら送り直す。達した参照のうち新しいほうを使い、止まる参照 (scale 0/1) も送る", () => {
    const out = decode(
      ...eventHead(),
      pcrPacket(VIDEO_PID, 10.5),
      nptSection(nptReferenceDescriptor(10 * 90_000, 0)),
      pcrPacket(VIDEO_PID, 20.5),
      // 20 秒から止まる参照と、まだ達していない 30 秒からの参照
      nptSection(
        nptReferenceDescriptor(10 * 90_000, 0),
        nptReferenceDescriptor(20 * 90_000, 900_000, [0, 1]),
        nptReferenceDescriptor(30 * 90_000, 900_000),
      ),
    );
    expect(npts(out).map((m) => [m.stc, m.reference?.scaleNumerator])).toEqual([
      [10 * 90_000, 1],
      [20 * 90_000, 0],
    ]);
  });

  test("STC が不連続になったら NPT を無くし、届き直した参照は不連続より前の時点へ戻さずに使う", () => {
    const section = nptSection(nptReferenceDescriptor(10 * 90_000, 0));
    const out = decode(
      ...eventHead(),
      pcrPacket(VIDEO_PID, 12),
      section,
      // 時計が 5 秒へ戻った。同じ参照はまだ達していないが、使っている参照が無いので、届いた 5 秒から使う
      pcrPacket(VIDEO_PID, 5),
      section,
      // 新しい時計で 10 秒を越えた。同じ参照なので送り直さない
      pcrPacket(VIDEO_PID, 13),
      section,
      // 時計が 40 秒へ飛んだ (10 秒より大きい飛び)。参照の 10 秒は不連続より前なので、届いた 40.5 秒から使う
      pcrPacket(VIDEO_PID, 40),
      pcrPacket(VIDEO_PID, 40.5),
      section,
    );
    expect(npts(out).map((m) => [m.reference === null, m.stc])).toEqual([
      [false, 10 * 90_000],
      [true, 5 * 90_000],
      [false, 5 * 90_000],
      [true, 40 * 90_000],
      [false, 40.5 * 90_000],
    ]);
  });

  test("NPT 参照を運ぶ ES が PMT から消えたら、NPT を無くす", () => {
    const out = decode(
      ...eventHead(),
      pcrPacket(VIDEO_PID, 12),
      nptSection(nptReferenceDescriptor(10 * 90_000, 0)),
      ...head,
    );
    expect(npts(out).map((m) => [m.reference === null, m.stc])).toEqual([
      [false, 10 * 90_000],
      [true, 12 * 90_000],
    ]);
  });

  test("PCR が少し途切れただけ (10 秒まで) なら、NPT を無くさない", () => {
    const out = decode(
      ...eventHead(),
      pcrPacket(VIDEO_PID, 12),
      nptSection(nptReferenceDescriptor(10 * 90_000, 0)),
      pcrPacket(VIDEO_PID, 20),
    );
    expect(npts(out)).toHaveLength(1);
  });

  test("PCR を読む前は、時刻指定のまま配る", () => {
    const out = decode(
      ...eventHead(),
      packetize(
        EVENT_PID,
        streamDescriptorSection([
          nptReferenceDescriptor(0, 0),
          eventMessageDescriptor({ id: 5, npt: 0 }),
        ]),
      ),
    );
    expect(events(out)[0]?.events[1]?.type).toBe("nptEvent");
  });
});

describe("ModuleBuilder", () => {
  test("大きさ 0 のモジュールは初めから揃っている", () => {
    expect(new ModuleBuilder(1, 0, 4066).complete).toBe(true);
    const some = new ModuleBuilder(1, 5, 4066);
    expect(some.complete).toBe(false);
    expect(some.add(0, Uint8Array.from([1, 2, 3, 4, 5]))).toBe(true);
    expect(some.complete).toBe(true);
  });

  test("大きすぎるモジュールはブロックを受け取らない", () => {
    const huge = new ModuleBuilder(1, 0xffffffff, 4066);
    expect(huge.add(0, new Uint8Array(4066))).toBe(false);
    expect(huge.blocks).toBe(0);
    expect(huge.complete).toBe(false);
  });

  /** DII の言う大きさを先に確保しない。来たブロックの終わりまでで足りる */
  test("バッファは届いたブロックのぶんだけ広げる", () => {
    const builder = new ModuleBuilder(1, MAX_MODULE_SIZE, 4066);
    expect(builder.add(0, new Uint8Array(4066).fill(7))).toBe(false);
    // 確保した大きさは外から見えないので、private のバッファを覗いて確かめる
    expect((builder as unknown as { buffer: Uint8Array }).buffer.length).toBe(
      4066,
    );
    // 揃ったら DII の言う大きさの中身を返す (届いていないところは 0)
    expect(builder.data.length).toBe(MAX_MODULE_SIZE);
    expect(builder.data[0]).toBe(7);
  });

  test("blockSize を超えるブロックや、モジュールをはみ出すブロックは受けない", () => {
    const builder = new ModuleBuilder(1, 10, 4);
    expect(builder.add(0, new Uint8Array(5))).toBe(false);
    expect(builder.add(3, new Uint8Array(2))).toBe(false);
    expect(builder.add(2, new Uint8Array(3))).toBe(false);
    expect(builder.blocks).toBe(0);
    expect(builder.add(2, new Uint8Array(2))).toBe(false);
    expect(builder.add(2, new Uint8Array(2))).toBe(false);
    expect(builder.blocks).toBe(1);
  });
});

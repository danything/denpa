/**
 * TS のセクションを組み立てる。
 *
 * 実チューナーが無いので、解析のテストにも偽エージェントにも「それらしい TS」が要る。
 * 読む側 (psi.ts・eit.ts・dsmcc.ts・ait.ts、denpa の logo.ts など) と対になる書く側で、TS の PSI・SI の仕様を書き写しているのはここだけ。
 */

import { joinBytes } from "./bytes.js";
import { PACKET, SYNC, withCrc } from "./psi.js";

// 組み立てる道具と一緒にここから取るテストがある (denpa の logo.test.ts) ので、そのまま出しておく
export { withCrc };

/** 大きい桁が先の 16 ビット・32 ビット (synth-mmt.ts・synth-mmt-av.ts も使う) */
export const be = (value: number) => [(value >> 8) & 0xff, value & 0xff];
export const be32 = (value: number) => [
  ...be(value >>> 16),
  ...be(value & 0xffff),
];

/** 表のバージョンと、何本に分けたうちのどれか。指定しなければバージョン 0・セクション 0/0 */
export interface SectionPart {
  version?: number;
  sectionNumber?: number;
  lastSectionNumber?: number;
}

/** セクションの先頭 8 バイト (長さは `withCrc` が埋める) */
function head(
  tableId: number,
  extension: number,
  part: SectionPart = {},
): number[] {
  return [
    tableId,
    0x00,
    0x00,
    ...be(extension),
    0xc1 | (((part.version ?? 0) & 0x1f) << 1),
    part.sectionNumber ?? 0,
    part.lastSectionNumber ?? 0,
  ];
}

/** PCR の基準部 (90kHz) を適応フィールドに書く (フラグは呼ぶ側が立てる)。拡張部 (27MHz の端数) は読む側が見ていないので 0 */
export function putPcr(packet: Uint8Array, pcr: number): void {
  const base = Math.round(pcr) % 2 ** 33;
  packet[6] = Math.floor(base / 2 ** 25) & 0xff;
  packet[7] = Math.floor(base / 2 ** 17) & 0xff;
  packet[8] = Math.floor(base / 2 ** 9) & 0xff;
  packet[9] = Math.floor(base / 2) & 0xff;
  packet[10] = ((base & 1) << 7) | 0x7e;
  packet[11] = 0x00;
}

/**
 * Unicode → JIS X 0208 の区点。**読む側の裏返し。**
 *
 * 表を抱え込まずに、EUC-JP のデコーダを 1 回だけ総当たりして作る
 * (84 区 × 94 点 = 7896 文字)。テストと偽エージェントからしか呼ばないので、
 * 最初に使うときまで作らない。
 */
let jis: Map<string, number> | null = null;

function jisTable(): Map<string, number> {
  if (jis !== null) return jis;
  const decoder = new TextDecoder("euc-jp");
  jis = new Map();
  for (let ku = 0x21; ku <= 0x74; ku++) {
    for (let ten = 0x21; ten <= 0x7e; ten++) {
      const char = decoder.decode(Uint8Array.of(ku | 0x80, ten | 0x80));
      if (char.length !== 1 || char === "�") continue;
      if (!jis.has(char)) jis.set(char, (ku << 8) | ten);
    }
  }
  return jis;
}

/**
 * 文字列を ARIB STD-B24 の 8 単位符号にする。
 *
 * 初期状態 (G0=漢字) から始めて、ASCII のところだけ英数集合へ切り替える。
 * 本物の放送はもっと凝った切り替え方をするが、**読む側が同じ経路を通れば足りる**。
 * 文字の大きさは触らない (字幕は呼ぶ側が MSZ などを前に置く)。SI に書くなら `encodeSiText`
 */
export function encodeAribText(text: string, half = false): number[] {
  const out: number[] = [];
  let alnum = false;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x80) {
      // ESC ( J で英数 (半角で読ませるなら MSZ で中型に)
      if (!alnum) out.push(0x1b, 0x28, 0x4a, ...(half ? [0x89] : []));
      alnum = true;
      out.push(code);
      continue;
    }
    // ESC $ B で漢字 (中型にしていたら NSZ で標準に戻す)
    if (alnum) out.push(0x1b, 0x24, 0x42, ...(half ? [0x8a] : []));
    alnum = false;
    const kuten = jisTable().get(char);
    // 表に無い字は下駄で埋める (2 区 14 点)。長さが変わらないので位置がずれない
    out.push(...be(kuten ?? 0x222e));
  }
  return out;
}

/**
 * 番組名・局名 (SI) に書く形式。**ASCII は中型 (MSZ) で挟んで半角で読ませる。** 標準の大きさの
 * 英数はテレビが全角で描く (読む側 `aribtext.ts` も全角にする)。全角の英数 (「Ｖｅｎｕｅ」) は
 * 漢字の集合の字として書くので、読めば書いたとおりの文字列に戻る
 */
function encodeSiText(text: string): number[] {
  return encodeAribText(text, true);
}

/** 言語の符号 "jpn" (ISO 639-2) */
const JPN = [0x6a, 0x70, 0x6e];

/** 長さ 1 バイトを先頭に付けた文字列。SI の記述子はどこもこの形式 */
const sized = (text: string) => {
  const body = encodeSiText(text);
  return [body.length, ...body];
};

export function sdtSection(
  transportStreamId: number,
  originalNetworkId: number,
  services: [number, number, string?][],
  /** `other` なら SDT[other] (0x46。ほかの TS のもの) */
  options: SectionPart & { other?: boolean } = {},
): Uint8Array {
  const body = [
    ...head(options.other === true ? 0x46 : 0x42, transportStreamId, options),
    ...be(originalNetworkId),
    0xff,
  ];
  for (const [serviceId, serviceType, name] of services) {
    // service_descriptor (0x48): 種別 + 事業者名 + サービス名
    const payload = [serviceType, 0x00, ...sized(name ?? "")];
    const descriptor = [0x48, payload.length, ...payload];
    body.push(
      ...be(serviceId),
      0xfc,
      ...be(0x8000 | descriptor.length),
      ...descriptor,
    );
  }
  return withCrc(body);
}

/** epoch ms → MJD + BCD の 5 バイト。放送の時刻は日本時間で書く */
export function mjdTime(at: number): number[] {
  const jst = Math.floor(at / 1000) + 9 * 3600;
  const mjd = Math.floor(jst / 86400) + 40587;
  const rest = ((jst % 86400) + 86400) % 86400;
  return [
    ...be(mjd),
    ...bcdBytes(Math.floor(rest / 3600), 2),
    ...bcdBytes(Math.floor(rest / 60) % 60, 2),
    ...bcdBytes(rest % 60, 2),
  ];
}

/** ms → BCD 3 バイトの尺 */
export function bcdDuration(ms: number): number[] {
  const total = Math.floor(ms / 1000);
  return [
    ...bcdBytes(Math.floor(total / 3600), 2),
    ...bcdBytes(Math.floor(total / 60) % 60, 2),
    ...bcdBytes(total % 60, 2),
  ];
}

export interface SynthEvent {
  eventId: number;
  /** epoch ms */
  startAt: number;
  /** ms */
  duration: number;
  name: string;
  description?: string;
  extended?: Record<string, string>;
  /**
   * 記述子をそのまま足す。**実際の放送から取ったバイトを試験に使うため。**
   * `extended` は文字列から組み立てるので、分割して送られてきたものや
   * 文字集合の切り替えが混ざったものを再現できない
   */
  rawDescriptors?: number[];
  genres?: [number, number][];
  /** 音声。並べたぶんだけ audio_component_descriptor を積む */
  audios?: SynthAudio[];
  /** component_descriptor の [stream_content, component_type] */
  video?: [number, number];
  isFree?: boolean;
  /** 4 = 放送中。EIT[p/f] で「いま」を表すのに使う */
  runningStatus?: number;
  /**
   * デジタルコピー制御記述子の digital_recording_control_data (2 ビット)。
   * 3 がコピー禁止、2 が 1 世代のみ。省くと記述子を載せない ({@link copyControlDescriptor})
   */
  copyControl?: number;
  /** シリーズ。省くと記述子を載せない ({@link seriesDescriptor}) */
  series?: SynthSeries;
}

/** series_descriptor の中身。省いた数は 0 (話数なら「分からない」) */
export interface SynthSeries {
  seriesId: number;
  repeatLabel?: number;
  programPattern?: number;
  episode?: number;
  lastEpisode?: number;
  name?: string;
}

/**
 * シリーズ記述子 (0xD5。ARIB STD-B10 第 2 部)。
 *
 * series_id(16) / repeat_label(4) program_pattern(3) expire_date_valid_flag(1) /
 * expire_date(16) / episode_number(12) last_episode_number(12) / series_name_char。
 * 有効期限は載せない (flag 0、日付は全ビット 1)
 */
function seriesDescriptor(series: SynthSeries): number[] {
  const episode = series.episode ?? 0;
  const last = series.lastEpisode ?? 0;
  const body = [
    ...be(series.seriesId),
    ((series.repeatLabel ?? 0) << 4) | ((series.programPattern ?? 0) << 1),
    0xff,
    0xff,
    (episode >> 4) & 0xff,
    ((episode & 0x0f) << 4) | ((last >> 8) & 0x0f),
    last & 0xff,
    ...encodeSiText(series.name ?? ""),
  ];
  return [0xd5, body.length, ...body];
}

/**
 * デジタルコピー制御記述子 (0xC1)。EIT の番組と PMT に載る。
 * 中身は 1 バイトだけ: 記録制御 (2) 最大ビットレートの有無 (1) 部品ごとの制御の有無 (1) 出力の制御 (4)
 */
export function copyControlDescriptor(control: number): number[] {
  return [0xc1, 0x01, ((control & 0b11) << 6) | 0b0100];
}

/** 音声 1 本ぶん。**放送が付けた名前まで持てる** (解説放送の見分けに要る) */
interface SynthAudio {
  /** audio_component_descriptor の component_type (3 = ステレオ) */
  type: number;
  /** ISO 639-2。省くと jpn */
  lang?: string;
  /** 「主音声ステレオ」「解説ステレオ」。省くと名乗らない */
  text?: string;
  /** 主音声か。省くと主音声 */
  main?: boolean;
}

export interface EitOptions {
  tableId: number;
  serviceId: number;
  transportStreamId: number;
  originalNetworkId: number;
  version?: number;
  sectionNumber?: number;
  lastSectionNumber?: number;
  segmentLastSectionNumber?: number;
  lastTableId?: number;
  events: SynthEvent[];
}

function eventDescriptors(event: SynthEvent): number[] {
  const out: number[] = [];

  const short = [...JPN, ...sized(event.name)];
  short.push(...sized(event.description ?? ""));
  out.push(0x4d, short.length, ...short);

  const extended = Object.entries(event.extended ?? {});
  if (extended.length > 0) {
    const items = extended.flatMap(([heading, text]) => [
      ...sized(heading),
      ...sized(text),
    ]);
    const body = [0x00, ...JPN, items.length, ...items, 0x00];
    out.push(0x4e, body.length, ...body);
  }

  if (event.rawDescriptors !== undefined) out.push(...event.rawDescriptors);

  if (event.copyControl !== undefined)
    out.push(...copyControlDescriptor(event.copyControl));

  if (event.series !== undefined) out.push(...seriesDescriptor(event.series));

  if (event.genres !== undefined && event.genres.length > 0) {
    const body = event.genres.flatMap(([lv1, lv2]) => [(lv1 << 4) | lv2, 0xff]);
    out.push(0x54, body.length, ...body);
  }

  if (event.video !== undefined) {
    const [streamContent, componentType] = event.video;
    out.push(0x50, 0x06, 0xf0 | streamContent, componentType, 0x00, ...JPN);
  }

  for (const [index, audio] of (event.audios ?? []).entries()) {
    /*
     * stream_content / component_type / component_tag / stream_type /
     * simulcast_group_tag / フラグ / 言語 / **放送が付けた名前**。
     *
     * フラグは 多言語(1) 主音声(1) 品質(2) サンプリング周波数(3) reserved(1)。
     * 名前は、種別も言語も同じ音声が 2 本あるとき**唯一の見分け**になる
     */
    const lang = [...(audio.lang ?? "jpn")].map((c) => c.charCodeAt(0));
    const text = encodeSiText(audio.text ?? "");
    const flags = ((audio.main ?? true) ? 0b0100_0000 : 0) | 0b0000_1110;
    const body = [
      0x02,
      audio.type,
      0x10 + index,
      0x0f,
      0xff,
      flags,
      ...lang,
      ...text,
    ];
    out.push(0xc4, body.length, ...body);
  }

  return out;
}

/** EIT。番組表そのもの。table_id で p/f (0x4E) と schedule (0x50〜) が分かれる */
export function eitSection(options: EitOptions): Uint8Array {
  const body = [
    options.tableId,
    0x00,
    0x00,
    ...be(options.serviceId),
    0xc1 | ((options.version ?? 0) << 1),
    options.sectionNumber ?? 0,
    options.lastSectionNumber ?? 0,
    ...be(options.transportStreamId),
    ...be(options.originalNetworkId),
    options.segmentLastSectionNumber ?? options.lastSectionNumber ?? 0,
    options.lastTableId ?? options.tableId,
  ];

  for (const event of options.events) {
    const descriptors = eventDescriptors(event);
    body.push(
      ...be(event.eventId),
      ...mjdTime(event.startAt),
      ...bcdDuration(event.duration),
      ((event.runningStatus ?? 0) << 5) |
        (event.isFree === false ? 0x10 : 0x00) |
        ((descriptors.length >> 8) & 0x0f),
      descriptors.length & 0xff,
      ...descriptors,
    );
  }

  return withCrc(body);
}

/**
 * NIT。TS ごとに `[TSID, ONID, [サービスID, 種別][], 足す記述子]`。
 * 足す記述子は分配の記述子 (`satelliteDeliveryDescriptor`・`terrestrialDeliveryDescriptor`) など
 */
export function nitSection(
  networkId: number,
  remoteControlKeyId: number | null,
  streams: [number, number, [number, number][], number[]?][],
  /** `other` なら NIT[other] (0x41。ほかのネットワークのもの)。`name` を渡すとネットワーク名の記述子 (0x40) を付ける */
  options: SectionPart & { other?: boolean; name?: string } = {},
): Uint8Array {
  const network = options.name === undefined ? [] : encodeSiText(options.name);
  const networkDescriptors =
    network.length === 0 ? [] : [0x40, network.length, ...network];
  const body = [
    ...head(options.other === true ? 0x41 : 0x40, networkId, options),
    ...be(0xf000 | networkDescriptors.length),
    ...networkDescriptors,
  ];

  const loop: number[] = [];
  for (const [
    transportStreamId,
    originalNetworkId,
    services,
    extra,
  ] of streams) {
    const descriptors: number[] = [];
    // TS information descriptor (0xCD)
    if (remoteControlKeyId !== null)
      descriptors.push(0xcd, 0x02, remoteControlKeyId, 0x00);
    const serviceList = services.flatMap(([id, type]) => [...be(id), type]);
    descriptors.push(0x41, serviceList.length, ...serviceList);
    descriptors.push(...(extra ?? []));

    loop.push(
      ...be(transportStreamId),
      ...be(originalNetworkId),
      ...be(0xf000 | descriptors.length),
      ...descriptors,
    );
  }

  body.push(...be(0xf000 | loop.length), ...loop);
  return withCrc(body);
}

/** 10 進の整数を `digits` 桁の BCD のバイト列にする (桁が奇数なら最後の半バイトは 0) */
function bcdBytes(value: number, digits: number): number[] {
  const text = String(value).padStart(digits, "0");
  const out: number[] = [];
  for (let i = 0; i < digits; i += 2) {
    out.push((Number(text[i]) << 4) | Number(text[i + 1] ?? 0));
  }
  return out;
}

/**
 * 衛星の分配の記述子 (0x43)。周波数は kHz、シンボルレートはシンボル/秒で渡す
 * (BS-1 は 11727480 kHz・28860000)。東経 110 度・右旋・ISDB-S (変調 0x08) にしておく
 */
export function satelliteDeliveryDescriptor(
  frequency: number,
  symbolRate = 28_860_000,
): number[] {
  const symbol = bcdBytes(symbolRate / 100, 7);
  return [
    0x43,
    11,
    ...bcdBytes(frequency / 10, 8),
    ...bcdBytes(1100, 4),
    0x80 | (3 << 5) | 0x08,
    symbol[0]!,
    symbol[1]!,
    symbol[2]!,
    (symbol[3]! & 0xf0) | 0x01,
  ];
}

/**
 * ケーブルの分配の記述子 (0x44)。周波数は Hz で渡す (111000000)。
 * 既定は TS が 1 つの搬送波 (多重フレーム型式番号 0xF)・RS(204,188)・64QAM・5.274 Msym/s・内符号なし
 */
export function cableDeliveryDescriptor(
  frequency: number,
  options: {
    frameType?: number;
    modulation?: number;
    symbolRate?: number;
  } = {},
): number[] {
  const symbol = bcdBytes((options.symbolRate ?? 5_274_000) / 100, 7);
  return [
    0x44,
    11,
    ...bcdBytes(frequency / 100, 8),
    0xff,
    ((options.frameType ?? 0x0f) << 4) | 0x02,
    options.modulation ?? 0x03,
    symbol[0]!,
    symbol[1]!,
    symbol[2]!,
    (symbol[3]! & 0xf0) | 0x0f,
  ];
}

/** 地上の分配の記述子 (0xFA)。周波数は Hz で渡す (1/7 MHz 単位に丸める) */
export function terrestrialDeliveryDescriptor(
  areaCode: number,
  frequencies: number[],
): number[] {
  const body = [
    ...be((areaCode << 4) | (1 << 2) | 0x02),
    ...frequencies.flatMap((hz) => be(Math.round((hz * 7) / 1_000_000))),
  ];
  return [0xfa, body.length, ...body];
}

/** セクションを TS パケットに詰める。最初のパケットには pointer_field が付く */
export function packetize(
  pid: number,
  section: Uint8Array,
  counter = 0,
): Uint8Array {
  const packets: number[] = [];
  let data = [0x00, ...section]; // pointer_field = 0
  let first = true;
  while (data.length > 0) {
    const chunk = data.slice(0, PACKET - 4);
    data = data.slice(PACKET - 4);
    packets.push(
      SYNC,
      (first ? 0x40 : 0x00) | (pid >> 8),
      pid & 0xff,
      0x10 | (counter & 0x0f),
    );
    packets.push(...chunk, ...new Array(PACKET - 4 - chunk.length).fill(0xff));
    counter++;
    first = false;
  }
  return Uint8Array.from(packets);
}

/** 部品を 1 本のバイト列に繋ぐ。組んだパケットを流し込むときに使う */
export function stream(...parts: Uint8Array[]): Uint8Array {
  return joinBytes(parts);
}

/** PCR を 1 つ運ぶだけのパケット */
export function pcrPacket(
  pid: number,
  seconds: number,
  counter = 0,
): Uint8Array {
  const packet = new Uint8Array(PACKET).fill(0xff);
  packet[0] = SYNC;
  packet[1] = pid >> 8;
  packet[2] = pid & 0xff;
  // 適応フィールドのみ (中身なし)
  packet[3] = 0x20 | (counter & 0x0f);
  packet[4] = PACKET - 5;
  packet[5] = 0x10; // PCR_flag
  putPcr(packet, seconds * 90_000);
  return packet;
}

/** 放送の実時刻 (TDT) を 1 パケットに。データ放送の時刻 (`BmlDecoder` の `currentTime`) はこれから作る */
export function tdtPacket(unixMs: number): Uint8Array {
  return packetize(
    0x0014,
    Uint8Array.from([0x70, 0x70, 0x05, ...mjdTime(unixMs)]),
  );
}

/** PAT。サービス ID → PMT の PID。`part` で何セクションかに分けた表の 1 つを作る */
export function patSection(
  programs: [number, number][],
  transportStreamId = 1,
  part: SectionPart = {},
): Uint8Array {
  const body = head(0x00, transportStreamId, part);
  for (const [serviceId, pmtPid] of programs) {
    body.push(...be(serviceId), 0xe0 | (pmtPid >> 8), pmtPid & 0xff);
  }
  return withCrc(body);
}

/**
 * PMT。ロゴのカルーセルを運ぶ ES を 1 つだけ持たせる。
 * 目印は stream_identifier_descriptor (0x52) の component_tag
 */
export function pmtSection(
  serviceId: number,
  esPid: number,
  componentTag: number,
): Uint8Array {
  return withCrc([
    ...head(0x02, serviceId),
    0xe0,
    0x00, // PCR_PID
    0xf0,
    0x00, // program_info_length = 0
    0x0d, // stream_type: DSM-CC セクション
    0xe0 | (esPid >> 8),
    esPid & 0xff,
    0xf0,
    0x03,
    0x52,
    0x01,
    componentTag,
  ]);
}

/**
 * ふつうの PMT。映像・音声のような ES を並べる。
 *
 * ロゴ用の `pmtSection` と違って中身を選べる。局を選り分ける
 * [service-filter.ts](service-filter.ts) を試すのに要る
 */
export function programMap(
  serviceId: number,
  pcrPid: number,
  /** `[種別, PID]`。**3 つ目は記述子**の並び (字幕の部品タグなど) */
  streams: ([number, number] | [number, number, number[]])[],
  ecmPid?: number,
  /** 番組ぜんたいに掛かる記述子 (program_info) に足すもの。コピー制御 ({@link copyControlDescriptor}) など */
  extra: number[] = [],
): Uint8Array {
  const programInfo = [
    ...(ecmPid === undefined
      ? []
      : [0x09, 0x04, 0x00, 0x05, 0xe0 | (ecmPid >> 8), ecmPid & 0xff]),
    ...extra,
  ];
  const body = [
    ...head(0x02, serviceId),
    0xe0 | (pcrPid >> 8),
    pcrPid & 0xff,
    ...be(0xf000 | programInfo.length),
    ...programInfo,
  ];
  for (const [streamType, pid, info = []] of streams) {
    body.push(
      streamType,
      0xe0 | (pid >> 8),
      pid & 0xff,
      ...be(0xf000 | info.length),
      ...info,
    );
  }
  return withCrc(body);
}

/**
 * データ符号化方式記述子 (0xFD)。**BML が載っている ES の目印。**
 *
 * 中身は「入口かどうか」と、自動起動の指定 (`autoStart`。入口のときだけ)。dataEventId は 0xF に固定する。
 * 既定は地上波 (0x0C) の入口つき・自動起動つき・960x540
 */
export function bxmlDescriptor(
  options: {
    dataComponentId?: number;
    entryPoint?: boolean;
    autoStart?: boolean;
  } = {},
): number[] {
  const {
    dataComponentId = 0x0c,
    entryPoint = true,
    autoStart = true,
  } = options;
  const body = [
    ...be(dataComponentId),
    // 伝送方式 00 / 入口 / 自動起動 / 解像度 0011 (960x540)
    ...(entryPoint ? [autoStart ? 0x33 : 0x23, 0x70] : [0x00]),
    0xf8, // dataEventId 0xF / event_section_flag
    0xa0, // 即時取得あり / 蓄積不可 / 起動優先
  ];
  return [0xfd, body.length, ...body];
}

/**
 * 字幕の ES (stream_type 0x06) に付ける記述子。**字幕の目印。**
 *
 * 部品タグ (stream_identifier_descriptor。ふつうの字幕は 0x30〜0x37) と、データ符号化方式記述子の
 * data_component_id 0x0008 (字幕)。続く 1 バイトの DMF・時刻制御モードは denpa も ffmpeg も見ない
 */
export function captionDescriptors(componentTag = 0x30): number[] {
  return [0x52, 0x01, componentTag, 0xfd, 0x03, 0x00, 0x08, 0x3d];
}

/** DSM-CC のセクションで包む */
function dsmccSection(tableId: number, message: number[]): Uint8Array {
  return withCrc([...head(tableId, 0), ...message]);
}

export interface DiiModuleSpec {
  moduleId: number;
  moduleSize: number;
  moduleVersion: number;
  /** 名前 (記述子 0x02)。**ロゴだけが使う** */
  name?: string;
  /** Type 記述子 (0x01)。**データ放送だけが使う** */
  contentType?: string;
  /** Compression Type 記述子 (0xC2)。0 が zlib */
  compression?: { type: number; originalSize: number };
}

/**
 * DII。「このモジュールは何バイトで、名前は何か」を伝える。
 *
 * **複数のモジュールを載せられる。** 本物の BS はここに `LOGO-05` と
 * `CS_LOGO-05` を並べて流していて (実機の `BS15:16625` で確認)、1 つしか
 * 載せられない作りでは CS を取りこぼす経路を試せない。
 */
export function diiSection(
  downloadId: number,
  blockSize: number,
  modules: DiiModuleSpec | DiiModuleSpec[],
  /** カルーセルのバージョン。**同じ番号で送り直しても組み立て直されない** */
  transactionId = 1,
): Uint8Array {
  const list = Array.isArray(modules) ? modules : [modules];
  const entries = list.flatMap((module) => {
    const info: number[] = [];
    if (module.name !== undefined) {
      const name = [...new TextEncoder().encode(module.name)];
      info.push(0x02, name.length, ...name);
    }
    if (module.contentType !== undefined) {
      const type = [...new TextEncoder().encode(module.contentType)];
      info.push(0x01, type.length, ...type);
    }
    if (module.compression !== undefined) {
      const { type, originalSize } = module.compression;
      info.push(0xc2, 5, type & 0xff, ...be32(originalSize));
    }
    return [
      ...be(module.moduleId),
      ...be32(module.moduleSize),
      module.moduleVersion,
      info.length,
      ...info,
    ];
  });
  const rest = [
    ...be32(downloadId),
    ...be(blockSize),
    0x00, // windowSize
    0x00, // ackPeriod
    ...be32(0), // tCDownloadWindow
    ...be32(0), // tCDownloadScenario
    ...be(0), // compatibilityDescriptor: 長さ 0
    ...be(list.length), // numberOfModules
    ...entries,
    ...be(0), // privateDataLength
  ];
  return dsmccSection(0x3b, [
    0x11, // protocolDiscriminator
    0x03, // dsmccType
    ...be(0x1002), // messageId: DII
    ...be32(transactionId),
    0xff,
    0x00, // reserved / adaptationLength
    ...be(rest.length),
    ...rest,
  ]);
}

/** DDB。モジュールを割ったブロックを 1 つ運ぶ */
export function ddbSection(
  downloadId: number,
  moduleId: number,
  moduleVersion: number,
  blockNumber: number,
  block: Uint8Array,
): Uint8Array {
  return dsmccSection(0x3c, [
    0x11,
    0x03,
    ...be(0x1003), // messageId: DDB
    ...be32(downloadId),
    0xff,
    0x00, // reserved / adaptationLength
    ...be(block.length + 6),
    ...be(moduleId),
    moduleVersion,
    0xff,
    ...be(blockNumber),
    ...block,
  ]);
}

/**
 * ストリーム記述子のセクション (table_id 0x3D)。**イベントメッセージと NPT 参照を運ぶ。**
 * table_id_extension の上位 4 ビットが data_event_id
 */
export function streamDescriptorSection(
  descriptors: number[][],
  dataEventId = 0x0f,
  version = 0,
): Uint8Array {
  return withCrc([
    ...head(0x3d, ((dataEventId & 0x0f) << 12) | 0x0fff, { version }),
    ...descriptors.flat(),
  ]);
}

/** 33 ビットの値を、上位 7 ビットを 1 で埋めた 5 バイトに */
const be33 = (value: number) => [
  0xfe | Math.floor(value / 2 ** 32),
  ...be32(value % 2 ** 32),
];

/**
 * 汎用イベントメッセージ記述子 (0x40)。`npt` を渡せば時刻指定 (time_mode 2)、渡さなければすぐ起きるもの (time_mode 0)。
 * `id` は event_msg_id の上位 8 ビット (message_id)、`version` は下位 8 ビット (message_version)
 */
export function eventMessageDescriptor(options: {
  group?: number;
  id: number;
  version?: number;
  npt?: number;
  data?: number[];
}): number[] {
  const { group = 0, id, version = 1, npt, data = [] } = options;
  const body = [
    ...be(((group & 0x0fff) << 4) | 0x0f),
    npt === undefined ? 0 : 2,
    ...(npt === undefined ? [0xff, 0xff, 0xff, 0xff, 0xff] : be33(npt)),
    0x00, // event_msg_type
    id & 0xff,
    version & 0xff,
    ...data,
  ];
  return [0x40, body.length, ...body];
}

/**
 * NPT 参照記述子 (0x17)。STC が `stc` のとき NPT が `npt` で、そこから `scale` の速さで進む
 * (既定は同じ速さの 1/1。0/1 なら `npt` で止まっている)
 */
export function nptReferenceDescriptor(
  stc: number,
  npt: number,
  scale: [numerator: number, denominator: number] = [1, 1],
): number[] {
  const body = [
    0x00, // post_discontinuity_indicator 0・dsm_content_id 0
    ...be33(stc),
    0xff,
    0xff,
    0xff, // reserved (NPT_Reference の手前の 31 ビットのうち 24)
    ...be33(npt),
    ...be(scale[0]), // scale_numerator
    ...be(scale[1]), // scale_denominator
  ];
  return [0x17, body.length, ...body];
}

/** ロゴデータモジュール (ARIB STD-B21)。カルーセルで運ばれる中身 */
export function logoModule(
  logoType: number,
  logos: { logoId: number; services: [number, number][]; data: Uint8Array }[],
): Uint8Array {
  const body = [logoType, ...be(logos.length)];
  for (const logo of logos) {
    body.push(...be(logo.logoId), logo.services.length);
    for (const [networkId, serviceId] of logo.services) {
      body.push(...be(networkId), ...be(0), ...be(serviceId));
    }
    body.push(...be(logo.data.length), ...logo.data);
  }
  return Uint8Array.from(body);
}

/*
 * --- データ放送のテストで使う定番の割り振り ---
 * denpa の databroadcast・data-timeline・recorded-bml・ts-head のテストが、同じ表と同じ組み立てを使う。
 * どのテストも同じ番号を使う。
 */
export const BML_TS = {
  service: 1024,
  pmtPid: 0x1f0,
  videoPid: 0x0111,
  bmlPid: 0x0800,
  downloadId: 0xf0000001,
  componentTag: 0x40,
} as const;

/** BML の ES が 1 本だけ載った PMT (`BML_TS` の割り振り) */
export function bmlPmt(): Uint8Array {
  return programMap(BML_TS.service, BML_TS.videoPid, [
    [0x02, BML_TS.videoPid, [0x52, 0x01, 0x00]],
    [
      0x0d,
      BML_TS.bmlPid,
      [0x52, 0x01, BML_TS.componentTag, ...bxmlDescriptor()],
    ],
  ]);
}

/** PAT と PMT。データ放送のストリームの先頭 */
export function bmlHead(): Uint8Array[] {
  return [
    packetize(0x0000, patSection([[BML_TS.service, BML_TS.pmtPid]])),
    packetize(BML_TS.pmtPid, bmlPmt()),
  ];
}

/**
 * モジュール 1 つぶんの中身。**放送は multipart/mixed で複数のファイルを詰める。**
 * 本物と同じく、先頭に Content-Type、境界で区切って各ファイルに Content-Location
 */
export function multipartModule(
  files: [location: string, type: string, body: string][],
): Uint8Array {
  const boundary = "denpa";
  let out = `Content-Type: multipart/mixed; boundary=${boundary}\r\n\r\n`;
  for (const [location, type, body] of files) {
    out += `--${boundary}\r\nContent-Type: ${type}\r\nContent-Location: ${location}\r\n\r\n${body}\r\n`;
  }
  out += `--${boundary}--\r\n`;
  return new TextEncoder().encode(out);
}

/** PMT の ES に付ける application_signalling_descriptor (0x6F)。**AIT の在りかの印** */
export function aitSignallingDescriptor(
  applicationType = 0x0010,
  version = 1,
): number[] {
  return [0x6f, 0x03, ...be(applicationType), version & 0x1f];
}

export interface SynthHybridcastApp {
  organisationId: number;
  applicationId: number;
  /** `CONTROL` の値。既定は autostart */
  controlCode?: number;
  name?: string;
  /** URL の先頭部分。**通信路で運ぶもの** (protocol_id = 3) として入れる */
  base?: string;
  /** その先のパス */
  path?: string;
}

/**
 * AIT (table_id 0x74)。**Hybridcast のアプリのアドレス (URL) が載っている表。**
 *
 * アプリそのものは放送では送られていないので、ここに入るのは URL と名前だけ
 */
export function aitSection(
  applications: SynthHybridcastApp[],
  applicationType = 0x0010,
): Uint8Array {
  const loop: number[] = [];
  for (const app of applications) {
    const info: number[] = [];
    if (app.name !== undefined) {
      const name = encodeSiText(app.name);
      // application_name_descriptor: 言語 + 長さ + 中身
      info.push(0x01, 4 + name.length, ...JPN, name.length, ...name);
    }
    if (app.base !== undefined) {
      const base = [...new TextEncoder().encode(app.base)];
      // transport_protocol_descriptor: protocol_id=3 (通信路)、label、URL の先頭部分
      info.push(
        0x02,
        5 + base.length,
        ...be(0x0003),
        0x01,
        base.length,
        ...base,
        0x00,
      );
    }
    if (app.path !== undefined) {
      const path = [...new TextEncoder().encode(app.path)];
      info.push(0x15, path.length, ...path);
    }
    loop.push(
      ...be32(app.organisationId),
      ...be(app.applicationId),
      app.controlCode ?? 0x01,
      ...be(0xf000 | info.length),
      ...info,
    );
  }
  return withCrc([
    ...head(0x74, 0x8000 | applicationType),
    ...be(0xf000), // common_descriptors_length = 0
    ...be(0xf000 | loop.length),
    ...loop,
  ]);
}

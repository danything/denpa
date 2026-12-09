/**
 * EIT を読む。番組表の中身そのもの。
 *
 * **denpa が自分で読む。** 番組表を誰かに聞きに行かないので、**チューナーが
 * 空いているだけ並列に回せる**し、録画で開いているチャンネルのぶんはただで
 * 手に入る ([agent.md](https://github.com/danything/denpa/blob/main/docs/agent.md))。
 *
 * 扱うのは 2 種類。
 *
 * - **EIT[p/f]** (table_id 0x4E) … いま流れている番組と次の番組。**放送に追従する。**
 *   野球で延びた終了時刻はここに出る
 * - **EIT[schedule]** (table_id 0x50〜0x5F) … 数日先までの番組表
 *
 * どちらも PID 0x0012 に流れてくる。
 */

import { decodeAribText } from "./aribtext.js";
import { ascii, bcdDigits, joinBytes, u16 } from "./bytes.js";
import {
  DESC_DIGITAL_COPY_CONTROL,
  descriptors,
  isCopyNever,
  PacketStream,
  SectionAssembler,
} from "./psi.js";

const PID_EIT = 0x0012;

const TABLE_PF_ACTUAL = 0x4e;
const SCHEDULE_ACTUAL_MIN = 0x50;
/** 詳細 (extended) の表はここから。基本と同じ並びがもう一度始まる */
const SCHEDULE_ACTUAL_EXTENDED = 0x58;
const SCHEDULE_ACTUAL_MAX = 0x5f;

/** セグメント 1 つが受け持つ時間。0:00 から 3 時間ずつ、1 日 8 つ */
const SEGMENT_SPAN = 3 * 3600_000;
/** 1 つの table_id が持つセグメントの数 (= 4 日ぶん) */
const SEGMENTS_PER_TABLE = 32;

const DESC_SHORT_EVENT = 0x4d;
const DESC_EXTENDED_EVENT = 0x4e;
const DESC_COMPONENT = 0x50;
const DESC_CONTENT = 0x54;
const DESC_AUDIO_COMPONENT = 0xc4;
const DESC_CA_CONTRACT_INFO = 0xcb;
const DESC_SERIES = 0xd5;

/** 自局の表か (p/f 0x4E と schedule 0x50〜0x5F)。ほかの TS の schedule (0x60〜0x6F) は下、他局の p/f (0x4F) は読まない */
function isEitActual(tableId: number): boolean {
  return (
    tableId === TABLE_PF_ACTUAL ||
    (tableId >= SCHEDULE_ACTUAL_MIN && tableId <= SCHEDULE_ACTUAL_MAX)
  );
}

/**
 * 同じネットワークの**ほかの TS の局**の番組表 (EIT[schedule other])。
 * 並びは自局のもの (0x50〜0x5F) と同じで、`OTHER_SHIFT` だけずれている。
 *
 * BS・CS はどの中継にもネットワーク全局ぶんが流れているが、**詳細はほぼ付かない**
 * (実測で BS 45 局のうち 2 局ぶん。denpa の docs/data.md)。いま/次 (0x4F) は読まない
 */
const SCHEDULE_OTHER_MIN = 0x60;
const SCHEDULE_OTHER_MAX = 0x6f;
const OTHER_SHIFT = SCHEDULE_OTHER_MIN - SCHEDULE_ACTUAL_MIN;

interface EventAudio {
  componentType: number;
  /**
   * 部品タグ (component_tag)。**PMT の音声の ES と突き合わせる** (PMT の stream_identifier_descriptor と同じ値)。
   * 番組表の並びと PMT の並びは揃うとは限らず、番組表に無い音声の ES が PMT にだけあることもある。
   * 4K の局 (MH-EIT。`mh-eit.ts`) は PMT が無いので持たない
   */
  componentTag?: number;
  langs: string[];
  samplingRate?: number;
  /**
   * 放送が自分で付けた名前。**「主音声ステレオ」「解説ステレオ」。**
   *
   * 同じ構成の音声が 2 本ある番組 (解説放送・二重音声) は、種別も言語も同じに
   * なるので**符号からは区別が付かない**。実機の日テレでは、どちらも
   * `component_type=3 lang=jpn` で「ステレオ (日本語)」が 2 つ並んでいた。
   * 見分けが付くものはここにしか無い
   */
  text?: string;
  /** 主音声か (`main_component_flag`)。**解説放送はこちらが立っていないほう** */
  main?: boolean;
}

/**
 * シリーズ (series_descriptor。ARIB STD-B10 第 2 部)。**載せる局と載せない局がある。**
 *
 * `seriesId` で決まるのは**その局の中だけ**。番号は局ごとに振るので、別の局の同じ番号は
 * 別のシリーズ。比べるときは局 (original_network_id + service_id) と組にする
 */
export interface EitSeries {
  seriesId: number;
  /**
   * 再放送の印 (repeat_label)。**0 はオリジナル**、それ以外は、オリジナルの放送期間と
   * 重なって流れる再放送のシリーズを別のものとして見分けるための番号。
   * 重ならない再放送は 0 のまま来ることがあるので、**0 でも初回とは言えない**
   */
  repeatLabel: number;
  /**
   * 編成の型 (program_pattern)。0=不定期 1=帯 (毎日・平日のみなど) 2=週 1 回 3=月 1 回
   * 4=同じ日に何話か 5=長い番組を分けたもの。6・7 はここでは意味を読まない
   */
  programPattern: number;
  /** 何話目か (episode_number)。0 (話数が決まっていない) は null */
  episode: number | null;
  /** 全何話か (last_episode_number)。0 (分からない) は null */
  lastEpisode: number | null;
  /** シリーズ名。載っていなければ空文字 */
  name: string;
}

/** ジャンル。大分類 (`lv1`) と中分類 (`lv2`) の番号 */
export interface Genre {
  lv1: number;
  lv2: number;
}

export interface EitEvent {
  serviceId: number;
  transportStreamId: number;
  originalNetworkId: number;
  eventId: number;
  /** 開始時刻 (epoch ms)。未定 (全ビット 1) なら null */
  startAt: number | null;
  /** 尺 (ms)。未定なら null。番組表に入れられるのは決まっているものだけ */
  duration: number | null;
  isFree: boolean;
  /** 0=未定義 1=非実行中 2=数秒以内に開始 3=停止中 4=放送中 (STD-B10)。p/f の「いま」を見分けるのに使う */
  runningStatus: number;
  name: string;
  description: string;
  /** 「出演者」などの見出し付き。extended_event_descriptor を繋ぎ直したもの */
  extended: Record<string, string>;
  /** content_descriptor の大分類・中分類 (ARIB STD-B10 付録 H) */
  genres: Genre[];
  audios: EventAudio[];
  video: { type: string | null; resolution: string | null } | null;
  /**
   * **コピー禁止か** (デジタルコピー制御記述子)。禁止の番組は録らない (denpa の docs/data.md)。
   *
   * `null` は「この表は言っていない」。記述子は基本の表 (と p/f) に載り、詳細の表
   * (0x58〜) には載らないので、詳細だけ届いた回で「禁止ではない」と上書きしないため
   * (`EpgReader.merge`)
   */
  copyNever: boolean | null;
  /**
   * シリーズ (series_descriptor)。載っていなければ null。
   *
   * **この項目が無い**のは「この表は言っていない」。`copyNever` と同じく基本の表 (と p/f) に載り、
   * 詳細の表 (0x58〜) には載らない。詳細だけ届いた回で消さないため (`EpgReader.merge`)
   */
  series?: EitSeries | null;
  /**
   * CA 契約情報記述子 (0xCB) の contract_verification_info。
   * 有料放送の契約確認・復号判定に使う (B-CAS の 0x90 0x3C コマンド)。
   * 載っていなければ null。詳細の表では言っていないので undefined。
   */
  contractVerification?: Uint8Array | null;
}

export interface EitSection {
  tableId: number;
  serviceId: number;
  transportStreamId: number;
  originalNetworkId: number;
  version: number;
  sectionNumber: number;
  lastSectionNumber: number;
  /** このセグメント (8 セクション単位) で実際に使われている最後のセクション */
  segmentLastSectionNumber: number;
  /** この局で使われている最後の table_id。番組表がどこまで先を持っているか */
  lastTableId: number;
  events: EitEvent[];
}

/** MJD (修正ユリウス日) の基準。1970-01-01 が 40587 */
const MJD_EPOCH = 40587;
/** 放送の時刻は日本時間で書かれている */
const JST_OFFSET = 9 * 3600;

const bcd = (data: Uint8Array, at: number) => bcdDigits(data, at, 2);

/** TDT / TOT が流れている PID。**放送の現在時刻** */
export const PID_TIME = 0x0014;
const TABLE_TDT = 0x70;
const TABLE_TOT = 0x73;

/**
 * TDT / TOT のセクションから**放送の実時刻**を読む。別のテーブルなら null。
 *
 * 先頭 3 バイトのあとに MJD + BCD が 5 バイト。**TOT も同じ並び**で、後ろに
 * 時差の記述子が付くだけなので同じに読める。
 *
 * データ放送 (`bml.ts` の `onTime`) が読んで、BML の時計にする
 */
export function parseTimeTable(section: Uint8Array): number | null {
  if (section[0] !== TABLE_TDT && section[0] !== TABLE_TOT) return null;
  return parseMjdTime(section, 3);
}

/**
 * MJD + BCD の 5 バイトを epoch ms に直す。
 *
 * 全ビットが 1 なら「未定」。開始時刻が未定の番組は番組表に置けないので null で返す。
 */
export function parseMjdTime(data: Uint8Array, at: number): number | null {
  if ([0, 1, 2, 3, 4].every((i) => data[at + i] === 0xff)) return null;
  const mjd = u16(data, at);
  const seconds =
    (mjd - MJD_EPOCH) * 86400 +
    bcd(data, at + 2) * 3600 +
    bcd(data, at + 3) * 60 +
    bcd(data, at + 4) -
    JST_OFFSET;
  return seconds * 1000;
}

/** BCD 3 バイトの尺 (時分秒) を ms に。全ビット 1 なら「終了未定」 */
export function parseBcdDuration(data: Uint8Array, at: number): number | null {
  if (data[at] === 0xff && data[at + 1] === 0xff && data[at + 2] === 0xff)
    return null;
  return (
    (bcd(data, at) * 3600 + bcd(data, at + 1) * 60 + bcd(data, at + 2)) * 1000
  );
}

/**
 * 映像の解像度。component_type の上位ニブルで決まる。
 *
 * 480i は 0x01〜0x04 (上位ニブル 0)、そこから先は 0xA?=480p, 0xB?=1080i … と並ぶ。
 * 画面の `videoLabel` がこの文字列をそのまま読む。
 */
const RESOLUTION: Record<number, string> = {
  0: "480i",
  8: "4320p",
  9: "2160p",
  10: "480p",
  11: "1080i",
  12: "720p",
  13: "240p",
  14: "1080p",
  15: "180p",
};

/** stream_content。1=MPEG-2, 5=H.264, 9=H.265 */
const VIDEO_CODEC: Record<number, string> = {
  1: "mpeg2",
  5: "h.264",
  9: "h.265",
};

/** audio_component_descriptor の sampling_rate。3 ビットの符号 (MH-音声コンポーネント記述子も同じ符号。`mh-eit.ts`) */
export const SAMPLING_RATE: Record<number, number> = {
  1: 16000,
  2: 22050,
  3: 24000,
  5: 32000,
  6: 44100,
  7: 48000,
};

/** ISO 639-2 の言語の符号 (3 文字) を小文字で読む */
export const languageCode = (data: Uint8Array, at: number): string =>
  ascii(data, at, 3).toLowerCase();

/**
 * 拡張形式イベントの項目を見出しごとに集める。**部分はバイトのまま持ち、項目の部分が全部揃ってから文字にする**
 * (理由は `readDescriptors`)。見出しが空の項目は直前の項目の続き。見出しがあれば、同じ見出しでも新しい項目。
 * MH-EIT (`mh-eit.ts`) も同じ決まりで使う
 */
export class ExtendedItems {
  /** 見出しごとの項目。項目はバイト列の部分の並び (Map なので見出しの出てきた順に並ぶ) */
  private readonly items = new Map<string, Uint8Array[][]>();
  private lastHeading = "";

  add(heading: string, text: Uint8Array): void {
    if (heading === "") {
      if (this.lastHeading === "") return;
      this.items.get(this.lastHeading)!.at(-1)!.push(text);
      return;
    }
    const items = this.items.get(heading);
    if (items === undefined) this.items.set(heading, [[text]]);
    else items.push([text]);
    this.lastHeading = heading;
  }

  /** 項目ごとに文字にして、同じ見出しの項目は文字で繋ぐ */
  decode(decode: (bytes: Uint8Array) => string): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [heading, items] of this.items)
      result[heading] = items.map((parts) => decode(joinBytes(parts))).join("");
    return result;
  }
}

/**
 * 記述子を読んで番組の中身を埋める。
 *
 * **extended_event は分割して送られてくる。** descriptor_number 順に並んだものを
 * 見出しごとに繋ぎ直さないと、長い説明が途中で切れる。見出しが空の項目は
 * 「直前の項目の続き」という意味なので、そこにも繋ぐ。
 *
 * **繋ぐのはデコードする前、バイトのうちに。** 部分ごとにデコードして文字列を繋ぐと、
 * 続きが**別の文字で出る** (実機の「音楽制作ずはのづ ねふびどっ」。
 * 正しくは「音楽制作:ONE MUSIC」)。分割点は
 *
 * - **二バイト文字の途中**に来ることがある (片割れだけでは字にならない)
 * - **文字集合の状態を持ち越す。** G0〜G3 の指示も GL/GR の呼び出しも、
 *   続きの側には書き直されない。前の状態のまま読む前提で送られてくる
 *
 * ので、部分だけを単独でデコードすると、そこから先が崩れる。
 *
 * **ただし見出しのある項目は、同じ見出しでも別の項目として最初の状態から読む。** 見出しが同じ
 * 項目が 2 つ続けて来る局があり (BS日テレの「番組内容」)、2 つ目は最初の状態 (漢字) から読む前提で
 * 送られている。1 つ目が英数字に切り替えたまま (`0e 21 3f` = LS1 のあと「!?」) 終わっていると、
 * バイトのまま繋ぐと 2 つ目の漢字が英数字で出る (実機の「いずれ「６＇ＭｐＮａ＞ｎ」と８Ｆばれる」。
 * 正しくは「いずれ「凶乱令嬢」と呼ばれる」)。項目ごとにデコードして、文字で繋ぐ
 */
function readDescriptors(event: EitEvent, body: Uint8Array): void {
  const extended = new ExtendedItems();

  for (const [tag, data] of descriptors(body)) {
    switch (tag) {
      case DESC_SHORT_EVENT: {
        if (data.length < 4) break;
        const nameLength = data[3]!;
        const textAt = 4 + nameLength;
        event.name = decodeAribText(data.subarray(4, textAt));
        const textLength = data[textAt] ?? 0;
        event.description = decodeAribText(
          data.subarray(textAt + 1, textAt + 1 + textLength),
        );
        break;
      }
      case DESC_EXTENDED_EVENT: {
        let at = 5;
        const itemsEnd = Math.min(5 + (data[4] ?? 0), data.length);
        // 見出しの後ろに本文の長さまで無い項目 (壊れた記述子) は足さない
        while (at < itemsEnd) {
          const headingLength = data[at]!;
          const heading = decodeAribText(
            data.subarray(at + 1, at + 1 + headingLength),
          );
          at += 1 + headingLength;
          if (at >= itemsEnd) break;
          const textLength = data[at]!;
          const text = data.subarray(at + 1, at + 1 + textLength);
          at += 1 + textLength;
          extended.add(heading, text);
        }
        break;
      }
      case DESC_CONTENT: {
        for (let at = 0; at + 2 <= data.length; at += 2) {
          event.genres.push({ lv1: data[at]! >> 4, lv2: data[at]! & 0x0f });
        }
        break;
      }
      case DESC_COMPONENT: {
        // 短いものを読むと、種別 0 の「480i」と出る
        if (data.length < 2) break;
        const streamContent = data[0]! & 0x0f;
        const componentType = data[1]!;
        event.video = {
          type: VIDEO_CODEC[streamContent] ?? null,
          resolution: RESOLUTION[componentType >> 4] ?? null,
        };
        break;
      }
      /*
       * audio_component_descriptor (ARIB STD-B10 第 2 部)。
       *
       *     [0] reserved(4) stream_content(4)
       *     [1] component_type          … ステレオ・デュアルモノ…
       *     [2] component_tag
       *     [3] stream_type
       *     [4] simulcast_group_tag
       *     [5] 多言語(1) 主音声(1) 品質(2) 標本化周波数(3) reserved(1)
       *     [6..8]   ISO 639-2
       *     [9..11]  ISO 639-2 (多言語のときだけ)
       *     [残り]   text_char … **放送が付けた名前**
       */
      case DESC_AUDIO_COMPONENT: {
        // 言語の符号まで無いものを読むと、言語が空の音声が 1 本増える
        if (data.length < 9) break;
        const flags = data[5]!;
        const multiLingual = (flags & 0x80) !== 0;
        const langs = [languageCode(data, 6)];
        if (multiLingual && data.length >= 12)
          langs.push(languageCode(data, 9));
        const text = decodeAribText(
          data.subarray(6 + (multiLingual ? 6 : 3)),
        ).trim();
        const samplingRate = SAMPLING_RATE[(flags >> 1) & 0x07];
        event.audios.push({
          componentType: data[1]!,
          componentTag: data[2]!,
          langs,
          // 表に無い符号 (予約) なら付けない
          ...(samplingRate === undefined ? {} : { samplingRate }),
          ...(text === "" ? {} : { text }),
          main: (flags & 0x40) !== 0,
        });
        break;
      }
      case DESC_DIGITAL_COPY_CONTROL: {
        event.copyNever = isCopyNever(data);
        break;
      }
      case DESC_CA_CONTRACT_INFO: {
        if (data.length < 4) break;
        const caSystemId = u16(data, 0);
        const numOfComponent = data[2]! & 0x0f;
        let at = 3 + numOfComponent;
        if (at >= data.length) break;
        const cviLength = data[at]!;
        at++;
        if (at + cviLength <= data.length && cviLength > 0) {
          const cvi = data.subarray(at, at + cviLength);
          // B-CAS (0x0005) を優先。まだ無ければこれを使う
          if (
            caSystemId === 0x0005 ||
            event.contractVerification === undefined ||
            event.contractVerification === null
          ) {
            event.contractVerification = cvi;
          }
        }
        break;
      }
      /*
       * series_descriptor (ARIB STD-B10 第 2 部)。
       *
       *     [0..1] series_id
       *     [2]    repeat_label(4) program_pattern(3) expire_date_valid_flag(1)
       *     [3..4] expire_date (MJD) … 使わない
       *     [5..7] episode_number(12) last_episode_number(12)
       *     [残り] series_name_char
       */
      case DESC_SERIES: {
        if (data.length < 8) break;
        const episode = (data[5]! << 4) | (data[6]! >> 4);
        const lastEpisode = ((data[6]! & 0x0f) << 8) | data[7]!;
        event.series = {
          seriesId: u16(data, 0),
          repeatLabel: data[2]! >> 4,
          programPattern: (data[2]! >> 1) & 0x07,
          episode: episode === 0 ? null : episode,
          lastEpisode: lastEpisode === 0 ? null : lastEpisode,
          name: decodeAribText(data.subarray(8)).trim(),
        };
        break;
      }
      default:
        break;
    }
  }

  // 項目ごとに、部分が全部揃ってからデコードする (分割点が二バイト文字や文字集合の途中に来るため)
  event.extended = extended.decode(decodeAribText);
}

/**
 * EIT と MH-EIT のセクションの見出しと番組の並びを読む。**並びは同じで、違うのは記述子の読み方** (`read`)。
 * `tableId`・`lastTableId` は TS の番号に直したもの。詳細の表 (0x58〜) は基本の記述子を載せないので、
 * コピー制御は null (「この表は言っていない」)、基本の表だけに付ける項目 (`basic`) は付けない。
 * 長さの合わない番組の手前まで返す
 */
export function readEitSection(
  section: Uint8Array,
  tableId: number,
  lastTableId: number,
  basic: Partial<EitEvent>,
  read: (event: EitEvent, body: Uint8Array) => void,
): EitSection {
  const extended = tableId >= SCHEDULE_ACTUAL_EXTENDED;
  const result: EitSection = {
    tableId,
    serviceId: u16(section, 3),
    version: (section[5]! >> 1) & 0x1f,
    sectionNumber: section[6]!,
    lastSectionNumber: section[7]!,
    transportStreamId: u16(section, 8),
    originalNetworkId: u16(section, 10),
    segmentLastSectionNumber: section[12]!,
    lastTableId,
    events: [],
  };

  let at = 14;
  const end = section.length - 4;
  while (at + 12 <= end) {
    const descriptorsLength = u16(section, at + 10) & 0x0fff;
    const body = section.subarray(at + 12, at + 12 + descriptorsLength);
    const event: EitEvent = {
      serviceId: result.serviceId,
      transportStreamId: result.transportStreamId,
      originalNetworkId: result.originalNetworkId,
      eventId: u16(section, at),
      startAt: parseMjdTime(section, at + 2),
      duration: parseBcdDuration(section, at + 7),
      runningStatus: (section[at + 10]! >> 5) & 0x07,
      isFree: (section[at + 10]! & 0x10) === 0,
      name: "",
      description: "",
      extended: {},
      genres: [],
      audios: [],
      video: null,
      // 記述子が無ければ「禁止ではない」。詳細の表はもとから載せないので「言っていない」
      copyNever: extended ? null : false,
      ...(extended ? {} : basic),
    };
    at += 12 + descriptorsLength;
    if (body.length < descriptorsLength) break;

    read(event, body);
    result.events.push(event);
  }

  return result;
}

/**
 * EIT のセクションを 1 本読む。自局のもの以外は null (`other` なら、ほかの TS の局の schedule も読む)。
 *
 * 壊れたセクションは `SectionAssembler` が CRC で落としているので、ここに来るのは
 * 中身が揃っているものだけ。それでも長さの辻褄が合わないことはあるので、
 * **読める番組まで返す**。
 */
export function parseEit(
  section: Uint8Array,
  options: { other?: boolean } = {},
): EitSection | null {
  if (section.length < 18) return null;
  const raw = section[0]!;
  /*
   * ほかの TS のものは、**自局の同じ位置の表として読む。** 並びが同じなので、
   * 揃ったかどうかの数え方 (`ScheduleProgress`) をそのまま使える
   */
  const other =
    options.other === true &&
    raw >= SCHEDULE_OTHER_MIN &&
    raw <= SCHEDULE_OTHER_MAX;
  if (!other && !isEitActual(raw)) return null;
  const shift = other ? OTHER_SHIFT : 0;
  return readEitSection(
    section,
    raw - shift,
    section[13]! - shift,
    // シリーズと CA 契約情報もコピー制御と同じ。載っていなければ「無い」(null)、詳細の表なら「言っていない」(項目ごと無い)
    { series: null, contractVerification: null },
    readDescriptors,
  );
}

/**
 * どこまで集まったかを数える。
 *
 * **これが無いと「もう十分」が分からない。** 何分開いておくかを決め打ちにすると、
 * 早く揃った局でも待たされ、遅い局は取りこぼす。EIT は自分がどこまであるかを
 * セクションの中で言っているので、それを数えれば足りる。
 *
 * セクションは**8 本ずつのセグメント**に分かれていて、セグメントの中で実際に
 * 使われている最後の番号が `segment_last_section_number`。使われていない番号は
 * 永久に来ないので、そこまで揃えばそのセグメントは終わり。
 *
 * **過ぎた時間帯のセグメントは流れてこない** (`stale`)。空でも先頭の 1 本は必ず来るものとして
 * 待つと、どのチャンネルも上限まで開いたままになる (実機の 14 チャンネルで、揃って離せたのは 0)。
 */
export class ScheduleProgress {
  /** `table_id` → 受け取ったセクション番号 */
  private readonly seen = new Map<number, Set<number>>();
  /** `table_id:セグメント先頭` → そのセグメントの最後の番号 */
  private readonly segmentLast = new Map<string, number>();
  /** `table_id` → 最後のセクション番号 */
  private readonly lastSection = new Map<number, number>();
  private lastTableId = SCHEDULE_ACTUAL_MIN;
  /**
   * `table_id` → バージョン。変わったらその表だけ数え直す。
   *
   * **バージョンは `table_id` ごとに別々に振られる。** 番組表の 1 つの表 (sub_table) は
   * `table_id` + 局 + TS で決まり、`version_number` はその単位で動く。
   * 局に 1 つだけ持つと、**基本 (0x50〜) と詳細 (0x58〜) を行き来するたびにバージョンが違い、
   * 数えたものを全部捨てる。** 揃ったと分かることが無く、どのチャンネルも
   * denpa が 1 チャンネルを開いておく上限の 10 分まで開いたままになる。
   */
  private readonly version = new Map<number, number>();

  /**
   * @param now いまの時刻。過ぎた時間帯を判断するのに使う。
   *   時計を跨いで開いていることがあるので、値ではなく関数で受ける
   */
  constructor(private readonly now: () => number = Date.now) {}

  add(section: EitSection): void {
    // p/f は番組表の完成度とは関係ない (いつでも 2 番組しか無い)
    if (section.tableId < SCHEDULE_ACTUAL_MIN) return;
    if (section.version !== this.version.get(section.tableId)) {
      for (const key of [...this.segmentLast.keys()]) {
        if (key.startsWith(`${section.tableId}:`)) this.segmentLast.delete(key);
      }
      this.seen.delete(section.tableId);
      this.lastSection.delete(section.tableId);
      this.version.set(section.tableId, section.version);
    }

    const numbers = this.seen.get(section.tableId) ?? new Set<number>();
    numbers.add(section.sectionNumber);
    this.seen.set(section.tableId, numbers);
    this.segmentLast.set(
      `${section.tableId}:${section.sectionNumber & ~7}`,
      section.segmentLastSectionNumber,
    );
    this.lastSection.set(section.tableId, section.lastSectionNumber);
    this.lastTableId = Math.max(this.lastTableId, section.lastTableId);
  }

  /**
   * 使われている table_id を全部揃えられたか。
   *
   * **番号が飛ぶ。** 1 つの `table_id` が受け持つのは 4 日ぶんで、基本は
   * `0x50` から、詳細は `0x58` から始まる。日本の放送は 8 日ぶんなので、
   * 実際に流れてくるのは `0x50` `0x51` と `0x58` `0x59` あたりだけで、
   * **`0x52`〜`0x57` は永久に来ない**。
   *
   * `0x50` から `last_table_id` まで全部を待つと、詳細を持つ局が**一度も「揃った」にならず**、
   * どのチャンネルも denpa が 1 チャンネルを開いておく上限の 10 分まで開いたままになる
   * (実機で、詳細の無い BS11 だけが早く閉じていた)。
   *
   * 見かけた表と、`last_table_id` が指す表だけを見る。
   */
  get complete(): boolean {
    if (this.seen.size === 0) return false;
    // いちばん後ろの表は必ず流れてくる。来ていないなら、まだ途中
    if (!this.seen.has(this.lastTableId)) return false;
    for (const tableId of this.seen.keys()) {
      if (this.holes(tableId).length > 0) return false;
    }
    return true;
  }

  /** その表でまだ来ていないセクション。セグメントの先頭すら来ていなければ、先頭の番号を数える */
  private holes(tableId: number): number[] {
    const numbers = this.seen.get(tableId) ?? new Set<number>();
    const last = this.lastSection.get(tableId) ?? 0;
    const holes: number[] = [];
    for (let start = 0; start <= last; start += 8) {
      // 待っていないものを「足りない」と言わない
      if (this.stale(tableId, start)) continue;
      const segmentLast = this.segmentLast.get(`${tableId}:${start}`);
      if (segmentLast === undefined) {
        holes.push(start);
        continue;
      }
      for (let n = start; n <= segmentLast; n++)
        if (!numbers.has(n)) holes.push(n);
    }
    return holes;
  }

  /**
   * そのセグメントの時間帯がもう過ぎているか。**過ぎたものは待たない。**
   *
   * セグメントは 0:00 から 3 時間ずつの枠で、`table_id` とセクション番号から
   * それがいつの枠なのかが決まる。基本は `0x50` が当日 0:00 から 4 日ぶん、
   * `0x51` がその次の 4 日ぶん。詳細 (`0x58`〜) も同じ並びをもう一度たどる。
   * 終わった枠は放送されない (クラスの説明)。そのぶんの番組は、そこが未来だった数日前に取り込んである。
   */
  private stale(tableId: number, start: number): boolean {
    const base =
      tableId < SCHEDULE_ACTUAL_EXTENDED
        ? SCHEDULE_ACTUAL_MIN
        : SCHEDULE_ACTUAL_EXTENDED;
    const segment = (tableId - base) * SEGMENTS_PER_TABLE + start / 8;
    const now = this.now();
    const offset = JST_OFFSET * 1000;
    const midnight =
      Math.floor((now + offset) / 86400_000) * 86400_000 - offset;
    return midnight + (segment + 1) * SEGMENT_SPAN <= now;
  }

  /**
   * 何が足りないか。**上限まで開いても揃わなかったときに出す。**
   *
   * 電波が弱くて欠けているのか、こちらが来ない表を待っているのかで、直し方がまるで違う。
   */
  report(): string {
    if (this.seen.size === 0) return "EIT[schedule] が 1 つも来ていない";
    if (!this.seen.has(this.lastTableId)) {
      const seen = [...this.seen.keys()].map(hex).join(",");
      return `最後の表 ${hex(this.lastTableId)} が一度も来ない (来たのは ${seen})`;
    }

    const missing: string[] = [];
    for (const tableId of this.seen.keys()) {
      const holes = this.holes(tableId);
      if (holes.length > 0) {
        const head = holes.slice(0, 8).join(",");
        missing.push(
          `${hex(tableId)} の ${head}${holes.length > 8 ? ` ほか ${holes.length - 8}` : ""}`,
        );
      }
    }
    return missing.length === 0
      ? "揃っている"
      : `来ていないセクション: ${missing.join(" / ")}`;
  }
}

const hex = (value: number) => `0x${value.toString(16)}`;

/**
 * 流れてくる TS を読んで番組を溜める。
 *
 * 局ごとに `ScheduleProgress` を持ち、**その物理チャンネルに入っている局が
 * 全部揃ったら**読むのをやめられる。同じ番組が何度も来る (カルーセルなので) ので、
 * event_id で上書きしていく。
 */
export class EpgReader {
  private readonly sections = new SectionAssembler(PID_EIT);
  private readonly packets = new PacketStream();
  private readonly progress = new Map<number, ScheduleProgress>();
  /** `serviceId:eventId` → 番組。あとから来たもので上書きする */
  private readonly events = new Map<string, EitEvent>();

  /** p/f で「いま流れている」と言われた番組。録画の延長追従はこれを見る */
  readonly present = new Map<number, EitEvent>();

  /** `takeChanged` のあとに増えた・変わった番組 (`serviceId:eventId`) */
  private readonly changed = new Set<string>();

  /** 最後に新しい局を見かけた時刻 (`other` のときだけ使う) */
  private lastNewService = 0;

  /**
   * @param now いまの時刻。局ごとの `ScheduleProgress` にそのまま渡す
   * @param options.other ほかの TS の局の番組表も読む。ネットワーク全局ぶんを
   *   1 つの中継から先に入れるときに使う (denpa の `epg-collect.ts` の初回)
   * @param options.settle `other` のとき、新しい局が出てこなくなってから閉じるまで (ms)
   * @param options.expect `other` のとき、来るはずの局 (service_id)。全部見えて揃えば
   *   `settle` を待たずに閉じる。受信できない局が混ざっていれば `settle` で閉じる
   */
  constructor(
    private readonly now: () => number = Date.now,
    private readonly options: {
      other?: boolean;
      settle?: number;
      expect?: readonly number[];
    } = {},
  ) {}

  /** 任意の長さのバイト列を渡す。番組が 1 つでも増えたら true */
  feed(chunk: Uint8Array): boolean {
    let added = false;
    for (const packet of this.packets.feed(chunk)) {
      for (const raw of this.sections.feed(packet)) {
        const section = parseEit(raw, this.options);
        if (section !== null && this.add(section)) added = true;
      }
    }
    return added;
  }

  /**
   * 読んだセクションを 1 つ足す。番組が 1 つでも増えたら true。
   * 4K の放送の番組表 (`mh-eit.ts` の `MmtEpgReader`) は、読み方だけを替えてここに渡す
   */
  protected add(section: EitSection): boolean {
    let added = false;
    if (section.tableId >= SCHEDULE_ACTUAL_MIN) {
      if (!this.progress.has(section.serviceId))
        this.lastNewService = this.now();
      const progress =
        this.progress.get(section.serviceId) ?? new ScheduleProgress(this.now);
      progress.add(section);
      this.progress.set(section.serviceId, progress);
    }
    for (const event of section.events) {
      if (section.tableId === TABLE_PF_ACTUAL && this.onAir(section, event)) {
        this.present.set(event.serviceId, event);
      }
      if (event.startAt === null || event.duration === null) continue;
      this.merge(event);
      added = true;
    }
    return added;
  }

  /**
   * 溜めてあるものと混ぜる。**別の表で来るものを消し合わせない。**
   *
   * 番組表は 2 つの表に分かれて流れてくる。同じ event_id が両方に載っていて、
   * **それぞれ自分のぶんの記述子しか持っていない**。
   *
   * - **基本** (table_id 0x50〜0x57) … タイトルと短い説明 (short_event_descriptor)
   * - **詳細** (0x58〜0x5F) … 「番組内容」「出演者」など (extended_event_descriptor)
   *
   * あとから来たもので丸ごと置き換えると、**詳細のほうが後に届いた番組の
   * タイトルが空になる**。実機では番組 23,000 件のうち 11,000 件が名無しで、
   * うち 2,700 件は「タイトルは無いのに番組内容だけある」状態で、詳細に上書きされた
   * 跡そのもの。番組表には「(番組情報なし)」の列が並んでいた。
   *
   * **中身のあるほうを残す。** 書き換え (「[新]」が付く、誤字が直る) は
   * 空でない値で来るので、これまでどおり新しいほうが勝つ。
   */
  private merge(event: EitEvent): void {
    const id = `${event.serviceId}:${event.eventId}`;
    this.changed.add(id);
    const old = this.events.get(id);
    if (old === undefined) {
      this.events.set(id, event);
      return;
    }
    this.events.set(id, {
      ...event,
      name: event.name === "" ? old.name : event.name,
      description:
        event.description === "" ? old.description : event.description,
      extended:
        Object.keys(event.extended).length === 0
          ? old.extended
          : event.extended,
      genres: event.genres.length === 0 ? old.genres : event.genres,
      audios: event.audios.length === 0 ? old.audios : event.audios,
      video: event.video ?? old.video,
      copyNever: event.copyNever ?? old.copyNever,
      ...(event.series === undefined && old.series !== undefined
        ? { series: old.series }
        : {}),
      ...(event.contractVerification === undefined &&
      old.contractVerification !== undefined
        ? { contractVerification: old.contractVerification }
        : {}),
    });
  }

  /**
   * p/f で「いま流れている」と言えるか。
   *
   * **`running_status` を当てにしきれない。** 4 (放送中) を入れてくる局も
   * あれば、**0 (未定義) しか入れてこない局もある。** 実機の NHK は 74 セクション
   * ぜんぶ 0 だった。4 だけを見ていると、そういう局では延長追従が丸ごと
   * 効かなくなる (denpa の docs/data.md)。
   *
   * そこで 0 のときは**セクションの番号で決める**。p/f は仕様で
   * **section 0 が現在・section 1 が次**と決まっていて、こちらは局の都合で
   * 変わらない。1〜3 (非実行中・数秒以内に開始・停止中) は今までどおり入れない。
   */
  private onAir(section: EitSection, event: EitEvent): boolean {
    if (event.runningStatus === 4) return true;
    return event.runningStatus === 0 && section.sectionNumber === 0;
  }

  /**
   * 前に呼んでから増えた・変わった番組。**読みながら少しずつ保存する**ため
   * (denpa の `epg-collect.ts`)。揃うまで待ってからまとめて書くと、全局読みの数分のあいだ
   * 画面に何も出ない
   */
  takeChanged(): EitEvent[] {
    const out = [...this.changed].flatMap((id) => this.events.get(id) ?? []);
    this.changed.clear();
    return out;
  }

  /** 書けなかったぶんを、次の `takeChanged` でもう一度返す */
  requeue(events: EitEvent[]): void {
    for (const event of events)
      this.changed.add(`${event.serviceId}:${event.eventId}`);
  }

  /** 溜まった番組。開始時刻の順に並べて返す */
  all(): EitEvent[] {
    return [...this.events.values()].sort(
      (a, b) => (a.startAt ?? 0) - (b.startAt ?? 0),
    );
  }

  /** 番組表を 1 つでも見かけた局 */
  services(): number[] {
    return [...this.progress.keys()];
  }

  /**
   * 見かけた局が**全部**揃ったか。
   *
   * 「1 局でも揃えば閉じる」にはしない。1 つの物理チャンネルには複数の局が
   * 入っていて (地上波なら MX1 と MX2)、先に揃ったほうで閉じると残りが
   * 永久に埋まらない。
   */
  get complete(): boolean {
    if (this.progress.size === 0) return false;
    /*
     * ほかの TS の局まで読むときは、**来るはずの局が全部見えるか、しばらく新しい局が
     * 出てこないことも待つ。** 局ごとに流れてくる順はばらばらで、見かけた局が
     * 揃っただけではまだ 1 度も来ていない局を置いていく。来るはずの局 (`expect`) が渡されていれば
     * すぐ閉じられる (WebTS.app・Mirakurun と同じ)
     */
    if (
      this.options.other === true &&
      !this.sawExpected() &&
      this.now() - this.lastNewService < (this.options.settle ?? 60_000)
    ) {
      return false;
    }
    for (const progress of this.progress.values()) {
      if (!progress.complete) return false;
    }
    return true;
  }

  /** 来るはずの局 (`expect`) が渡されていて、それが全部見えたか */
  private sawExpected(): boolean {
    const expect = this.options.expect ?? [];
    return (
      expect.length > 0 &&
      expect.every((serviceId) => this.progress.has(serviceId))
    );
  }

  /**
   * 揃っていない局と、その理由。**上限まで開いてしまったときに出す。**
   *
   * 1 局でも揃わなければチャンネルごと上限まで開き続けるので、
   * 「どの局のせいか」が分からないと直しようがない。
   */
  shortfall(): string[] {
    const out: string[] = [];
    for (const [serviceId, progress] of this.progress) {
      if (!progress.complete) out.push(`局 ${serviceId}: ${progress.report()}`);
    }
    return out;
  }
}

/**
 * **1 局の「いま」と「次」(EIT[p/f]) を追う。** ライブで番組の切り替わりを知るのに使う。
 *
 * 番組表 (schedule) は数日先までの予定で、**延長や繰り下げには追いつかない**
 * (局が送り直してくるのは後になってから)。p/f は放送そのものに追従していて、
 * 野球が延びれば「いま」の尺が延び、終われば「次」が「いま」に繰り上がる。
 *
 * section 0 が「いま」、section 1 が「次」と決まっている (`EpgReader.onAir` と同じ)。
 *
 * **中身で比べる。** 書き換われば version が上がるはずだが、上げずに中身だけ替える
 * 送り手を当てにしないよう、番組の番号・時刻・尺・タイトルで比べる。p/f は 1 局ぶん数百バイトが
 * 数秒おきに来るだけなので、毎回読んでも軽い。
 *
 * 4K の放送 (MMT/TLV) の MH-EIT[p/f] は、読み方だけを替えた `mh-eit.ts` の `MmtPresentFollowing` で追う
 */
export class PresentFollowing {
  private readonly sections = new SectionAssembler(PID_EIT);
  /** section 0 (いま) と 1 (次) で最後に読んだ番組。来ていなければ null */
  private readonly held: [EitEvent | null, EitEvent | null] = [null, null];
  /** 中身の印 (`mark`)。同じものが繰り返し来ても変わったと言わない */
  private readonly marks: [string | null, string | null] = [null, null];

  /** @param serviceId 追う局 (放送が名乗っている service_id) */
  constructor(protected readonly serviceId: number) {}

  /** いま流れている番組。まだ来ていない・放送が空けているなら null */
  get present(): EitEvent | null {
    return this.held[0];
  }

  /** 次の番組 */
  get following(): EitEvent | null {
    return this.held[1];
  }

  /**
   * 188 バイトのパケットを 1 つ。**いまか次のどちらかが変わったら true**。
   * 最初に読めたときも true
   */
  feedPacket(packet: Uint8Array): boolean {
    let changed = false;
    for (const raw of this.sections.feed(packet)) {
      // 番組表 (schedule) と他局の p/f は読まずに捨てる。同じ PID に流れてくる
      if (raw[0] !== TABLE_PF_ACTUAL || raw.length < 18) continue;
      if (u16(raw, 3) !== this.serviceId) continue;
      if (this.hold(parseEit(raw))) changed = true;
    }
    return changed;
  }

  /**
   * 読んだ p/f[actual] のセクションを 1 本覚える。**いまか次のどちらかが変わったら true**。
   * 渡すのは追う局のものだけ (table_id と service_id は呼ぶ側が確かめる)
   */
  protected hold(section: EitSection | null): boolean {
    if (section === null || section.sectionNumber > 1) return false;
    const slot = section.sectionNumber as 0 | 1;
    const event = section.events[0] ?? null;
    const mark = event === null ? "" : markOf(event);
    if (this.marks[slot] === mark) return false;
    this.marks[slot] = mark;
    this.held[slot] = event;
    return true;
  }
}

/** 変わったかどうかを見る中身。**番号・時刻・尺・タイトルだけ** (番組表に入れて画面に出るもの) */
function markOf(event: EitEvent): string {
  return `${event.eventId}:${event.startAt}:${event.duration}:${event.name}`;
}

/**
 * AIT (Application Information Table) を読む。**Hybridcast の在りか。**
 *
 * データ放送 (BML) と違って、**Hybridcast のアプリは放送では送られていません**。
 * 送られているのはこの表だけで、中身は「どこにアプリがあるか」のアドレス (URL) です。
 * アプリそのものは放送局のサーバから HTTP か HTTPS で取ってきます。
 *
 * ```
 * PMT ─ ES に application_signalling_descriptor (0x6F) ─→ その PID に AIT
 * AIT ─ transport_protocol_descriptor (URL の先頭部分)
 *     └ simple_application_location_descriptor (その先のパス)  →  アプリの URL
 * ```
 *
 * ここはアプリの URL を読むだけです。開くのはデータ放送が起動を求めたときで
 * (画面の `HybridcastFrame`)、受信機の API は用意できる範囲だけ。放送局のサーバが
 * 認証された受信機を求めるアプリは、denpa では動きません
 * ([docs/stream.md](https://github.com/danything/denpa/blob/main/docs/stream.md#hybridcast))。
 */

import { decodeAribText } from "./aribtext.js";
import { u16, u32 } from "./bytes.js";
import {
  descriptors,
  packetPid,
  PacketStream,
  pmtStreams,
  PmtTracker,
  SectionAssembler,
} from "./psi.js";

/** AIT のセクション */
const TABLE_AIT = 0x74;

/** PMT の ES に付く。**その PID に AIT が流れている**という印 */
const DESC_APPLICATION_SIGNALLING = 0x6f;

/** AIT の中の記述子 */
const DESC_APPLICATION_NAME = 0x01;
const DESC_TRANSPORT_PROTOCOL = 0x02;
const DESC_SIMPLE_APPLICATION_LOCATION = 0x15;

/** 通信路で運ぶ (HTTP/HTTPS)。1 は放送のカルーセルで運ぶもの */
const PROTOCOL_HTTP = 0x0003;

/**
 * HTML5 のアプリ。**Hybridcast はこれ** (ARIB STD-B23)。
 *
 * 他の値は DVB のもの (DVB-J は 1、DVB-HTML は 2) で、日本の放送には出てきません
 */
export const APPLICATION_TYPE_HTML5 = 0x0010;

/**
 * 起動のしかた (application_control_code)。
 *
 * **`autostart` は「選局したら勝手に始めよ」**で、テレビは黙って動かします。
 * `present` は「用意はあるが、人が呼ぶまで始めるな」。denpa は選局しただけでは
 * どちらも動かさない (開くのはデータ放送が求めたとき) ので、**画面に出すときの言い方と、
 * どれを開くかの手がかりが変わるだけ**です
 */
export const CONTROL = {
  autostart: 0x01,
  present: 0x02,
  destroy: 0x03,
  kill: 0x04,
  prefetch: 0x05,
  remote: 0x06,
  disabled: 0x07,
  playbackAutostart: 0x08,
} as const;

interface HybridcastApp {
  /** 放送局を表す番号 (organisation_id) */
  organisationId: number;
  applicationId: number;
  /** `CONTROL` のどれか。放送の値をそのまま持つ (未知の値でも捨てない) */
  controlCode: number;
  /** アプリの名前。放送が入れていなければ空 */
  name: string;
  /** 取得先。`transport_protocol` と `location` を繋いだもの */
  url: string;
}

export interface Ait {
  /** `APPLICATION_TYPE_HTML5` なら Hybridcast */
  applicationType: number;
  applications: HybridcastApp[];
}

/**
 * PMT から「AIT が流れている PID」を読み取る。
 *
 * **記述子が付いている ES を見るだけ。** `stream_type` では決められません。
 * AIT は DSM-CC セクション (0x0D) で運ばれ、データ放送のカルーセルと同じ型を
 * 名乗るので、型だけでは見分けが付きません
 */
export function aitPidsFromPmt(section: Uint8Array): number[] {
  const pids: number[] = [];
  for (const [, pid, info] of pmtStreams(section)) {
    for (const [tag] of descriptors(info)) {
      if (tag === DESC_APPLICATION_SIGNALLING) {
        pids.push(pid);
        break;
      }
    }
  }
  return pids;
}

/**
 * URL の先頭部分を取り出す (transport_protocol_descriptor)。
 *
 * **通信路で運ぶものだけ見ます。** `protocol_id` が 1 のものは放送のカルーセルで
 * 運ぶアプリ (データ放送と同じ経路) で、Hybridcast の話ではありません
 */
function transportUrl(body: Uint8Array): string | null {
  if (body.length < 4) return null;
  if (u16(body, 0) !== PROTOCOL_HTTP) return null;
  // [0..1] protocol_id, [2] transport_protocol_label, [3] URL_base_length
  const baseLength = body[3]!;
  if (body.length < 4 + baseLength) return null;
  return new TextDecoder().decode(body.subarray(4, 4 + baseLength));
}

/**
 * 名前を取り出す (application_name_descriptor)。
 *
 * 言語ごとに何本も入っていることがあるので**最初の 1 本**を採ります。中身は
 * ARIB の 8 単位符号なので、番組名と同じ方法で読みます (`aribtext.ts`)
 */
function applicationName(body: Uint8Array): string {
  // [0..2] ISO_639_language_code, [3] application_name_length
  if (body.length < 4) return "";
  const length = body[3]!;
  if (body.length < 4 + length) return "";
  return decodeAribText(body.subarray(4, 4 + length)).trim();
}

/**
 * AIT のセクションを 1 つ読む。**壊れていたら `null`** (放送は途中から読むので、
 * 読めないものが来るのは普通のこと)
 */
export function parseAit(section: Uint8Array): Ait | null {
  if (section[0] !== TABLE_AIT || section.length < 16) return null;
  const applicationType = u16(section, 3) & 0x7fff;
  const commonLength = u16(section, 8) & 0x0fff;
  let at = 10 + commonLength;
  const end = section.length - 4;
  if (at + 2 > end) return null;
  const loopLength = u16(section, at) & 0x0fff;
  at += 2;
  const stop = Math.min(at + loopLength, end);

  const applications: HybridcastApp[] = [];
  while (at + 9 <= stop) {
    const organisationId = u32(section, at);
    const applicationId = u16(section, at + 4);
    const controlCode = section[at + 6]!;
    const infoLength = u16(section, at + 7) & 0x0fff;
    const info = section.subarray(at + 9, at + 9 + infoLength);
    at += 9 + infoLength;

    let base: string | null = null;
    let path = "";
    let name = "";
    for (const [tag, descriptor] of descriptors(info)) {
      if (tag === DESC_TRANSPORT_PROTOCOL)
        base = transportUrl(descriptor) ?? base;
      else if (tag === DESC_SIMPLE_APPLICATION_LOCATION)
        path = new TextDecoder().decode(descriptor);
      else if (tag === DESC_APPLICATION_NAME)
        name = applicationName(descriptor);
      // application_descriptor (優先度と可視性) は読まない。動かさないので使い道がない
    }
    // **URL の無いものは出さない。** 在ることだけ言われても行き先が無い
    if (base === null) continue;
    // **http(s) でないものも出さない。** この URL は画面で `window.open` に渡る (`javascript:` などを開かせない。XML の AIT と同じ)
    if (!/^https?:\/\//i.test(base)) continue;
    applications.push({
      organisationId,
      applicationId,
      controlCode,
      name,
      url: base + path,
    });
  }
  return { applicationType, applications };
}

/**
 * TS から Hybridcast のアプリを見つける。
 *
 * **PMT を見てから AIT を読む** という 2 段なので、繋いだ直後は何も返しません。
 * 局を変えたら作り直します。
 *
 * 局に Hybridcast が無ければ、**PMT に印が無い**ので AIT を待つこともしません。
 * その局では永久に何も返さないのが正しい振る舞いです。
 */
export class AitReader {
  private readonly packets = new PacketStream();
  private readonly pmt: PmtTracker;
  /** AIT を組み立てるもの。PID ごとに 1 つ */
  private aits = new Map<number, SectionAssembler>();

  constructor(serviceId: number) {
    this.pmt = new PmtTracker(serviceId);
  }

  /**
   * TS を読んで、見つかったものを返す。**見つからない間は空**。
   *
   * 同じものが何度も返るのは呼ぶ側でまとめてください。放送は同じ表を
   * 繰り返し流すので、ここで覚えると「局を変えても消えない」になります
   */
  public feed(chunk: Uint8Array): Ait[] {
    const found: Ait[] = [];
    for (const packet of this.packets.feed(chunk))
      this.feedPacket(packet, found);
    return found;
  }

  /** 切り分け済みのパケットを 1 つ。見つかったものは `found` に足す (`BmlDecoder.feedPacket` と同じ事情) */
  public feedPacket(packet: Uint8Array, found: Ait[]): void {
    const pid = packetPid(packet);
    const before = this.pmt.pid;
    const sections = this.pmt.feed(packet, pid);
    // 局が変わった。AIT も読み直す
    if (this.pmt.pid !== before) this.aits = new Map();
    for (const section of sections) {
      for (const ait of aitPidsFromPmt(section)) {
        if (!this.aits.has(ait)) this.aits.set(ait, new SectionAssembler(ait));
      }
    }
    for (const section of this.aits.get(pid)?.feed(packet) ?? []) {
      const ait = parseAit(section);
      if (ait !== null) found.push(ait);
    }
  }
}

/**
 * **データ放送の局の PMT を読み、ES の data_component_id を集める** (番組表の取得のついで。`epg-collect.ts`)。
 * 集めた値で Gガイドの局かを決める (`epg.markGGuide`)。
 *
 * 読むのはスクランブルされていない PAT と PMT だけ。PAT から局ごとの PMT の PID を引く読み方は `ca-observe.ts` と同じ。
 * PMT が来なかった局、PAT に無い局 (いま流していない)、PAT の transport_stream_id が控えのチャンネルと違うとき (別の TS を受けた) は、
 * **結果に入れない** (決めない)。これから使う表 (current_next_indicator が 0) は読まない
 */

import { u16 } from "@danything/arib/bytes";
import {
  packetPid,
  PacketStream,
  parsePat,
  patTransportStreamId,
  PID_PAT,
  pmtDataComponentIds,
  SectionAssembler,
  TABLE_PMT,
} from "@danything/arib/psi";

/** 今の表か (current_next_indicator が 1)。セクションの 6 バイト目の最下位ビット */
const current = (section: Uint8Array) =>
  section.length > 7 && (section[5]! & 1) === 1;

/** TS を読みながら集める。1 つの実体は 1 本のストリームからだけ読む */
export class DataServiceWatch {
  private readonly packets = new PacketStream();
  private readonly pat = new SectionAssembler(PID_PAT);
  /** PMT の PID → 組み立て中のセクション */
  private readonly pmts = new Map<number, SectionAssembler>();
  /** 読んでいる PAT の version_number。まだなら null。替わったらセクションを集め直す */
  private patVersion: number | null = null;
  /** PAT の last_section_number */
  private patLast = 0;
  /**
   * PAT のセクションごと (section_number) に、載っていた読む局。**PAT は何セクションかに分かれることがあるので、セクションごとに持って合わせる**
   */
  private readonly patSections = new Map<number, number[]>();
  /** PMT を読めた局 → data_component_id の並び */
  private readonly read = new Map<number, number[]>();

  constructor(
    /** 控えのチャンネルの transport_stream_id。PAT の値が違えば読まない */
    private readonly transportStreamId: number,
    /** 読む局 (service_id)。データ放送の局だけを渡す */
    private readonly serviceIds: readonly number[],
  ) {}

  /** PAT に載っていた読む局 (読んだセクションのぶん) */
  private listed(): Set<number> {
    return new Set([...this.patSections.values()].flat());
  }

  /** PAT のセクションが全部そろい、読む局の PMT を全部読んだ (PAT に無い局は数えない)。揃ったら読むのをやめてよい */
  get done(): boolean {
    if (this.patVersion === null || this.patSections.size <= this.patLast)
      return false;
    const listed = this.listed();
    return this.serviceIds.every((id) => !listed.has(id) || this.read.has(id));
  }

  /** PMT を読めた局 (service_id → data_component_id の並び) */
  found(): Map<number, number[]> {
    return new Map(this.read);
  }

  feed(chunk: Uint8Array): void {
    for (const packet of this.packets.feed(chunk)) this.packet(packet);
  }

  private packet(packet: Uint8Array): void {
    // 誤りの印が立っているものと、スクランブルされているものは読まない
    if (packet[1]! & 0x80 || packet[3]! >> 6 !== 0) return;
    const pid = packetPid(packet);
    if (pid === PID_PAT) {
      for (const section of this.pat.feed(packet)) this.patSection(section);
      return;
    }
    const pmt = this.pmts.get(pid);
    if (pmt === undefined) return;
    for (const section of pmt.feed(packet)) {
      if (section[0] !== TABLE_PMT || !current(section)) continue;
      const serviceId = u16(section, 3);
      if (this.listed().has(serviceId))
        this.read.set(serviceId, pmtDataComponentIds(section));
    }
  }

  private patSection(section: Uint8Array): void {
    if (patTransportStreamId(section) !== this.transportStreamId) return;
    if (!current(section)) return;
    const version = (section[5]! >> 1) & 0x1f;
    if (version !== this.patVersion) {
      this.patVersion = version;
      this.patSections.clear();
    }
    this.patLast = section[7]!;
    const programs = parsePat(section);
    const wanted = this.serviceIds.filter((id) => programs.has(id));
    this.patSections.set(section[6]!, wanted);
    for (const id of wanted) {
      const pmtPid = programs.get(id)!;
      if (!this.pmts.has(pmtPid))
        this.pmts.set(pmtPid, new SectionAssembler(pmtPid));
    }
  }
}

/**
 * **データ放送の局の PMT を読み、ES の data_component_id を集める** (番組表の取得のついで。`epg-collect.ts`)。
 * 集めた値で Gガイドの局かを決める (`epg.markGGuide`)。
 *
 * 読むのはスクランブルされていない PAT と PMT だけ。PAT から局ごとの PMT の PID を引く読み方は `ca-observe.ts` と同じ。
 * PMT が来なかった局、PAT に無い局 (いま流していない)、PAT の transport_stream_id が控えのチャンネルと違うとき (別の TS を受けた) は、
 * **結果に入れない** (決めない)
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

/** TS を読みながら集める。1 つの実体は 1 本のストリームからだけ読む */
export class DataServiceWatch {
  private readonly packets = new PacketStream();
  private readonly pat = new SectionAssembler(PID_PAT);
  /** PMT の PID → 組み立て中のセクション */
  private readonly pmts = new Map<number, SectionAssembler>();
  /** 控えの TS の PAT にあった局 (読む局のうち)。PAT を読むまでは null */
  private listed: Set<number> | null = null;
  /** PMT を読めた局 → data_component_id の並び */
  private readonly read = new Map<number, number[]>();

  constructor(
    /** 控えのチャンネルの transport_stream_id。PAT の値が違えば読まない */
    private readonly transportStreamId: number,
    /** 読む局 (service_id)。データ放送の局だけを渡す */
    private readonly serviceIds: readonly number[],
  ) {}

  /** 読む局の PMT を全部読んだか、PAT に無いと分かったか。揃ったら読むのをやめてよい */
  get done(): boolean {
    const listed = this.listed;
    return (
      listed !== null &&
      this.serviceIds.every((id) => !listed.has(id) || this.read.has(id))
    );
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
      for (const section of this.pat.feed(packet)) {
        if (patTransportStreamId(section) !== this.transportStreamId) continue;
        const programs = parsePat(section);
        this.listed = new Set(this.serviceIds.filter((id) => programs.has(id)));
        for (const id of this.listed) {
          const pmtPid = programs.get(id)!;
          if (!this.pmts.has(pmtPid))
            this.pmts.set(pmtPid, new SectionAssembler(pmtPid));
        }
      }
      return;
    }
    const pmt = this.pmts.get(pid);
    if (pmt === undefined) return;
    for (const section of pmt.feed(packet)) {
      if (section[0] !== TABLE_PMT || section.length < 5) continue;
      const serviceId = u16(section, 3);
      if (this.listed?.has(serviceId))
        this.read.set(serviceId, pmtDataComponentIds(section));
    }
  }
}

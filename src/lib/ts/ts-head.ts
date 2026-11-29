/**
 * **TS の先頭 (再生位置 0。入れ物の始まり) の放送時刻を測る** (サーバ専用)。
 *
 * 録画の先頭は番組の始まり (`start_at`) ではない。前のマージン (`START_MARGIN`) のぶん早く、
 * 予約の定期チェック (5 秒おき) とチューナーを開くぶん遅れ、取り合いで先頭を譲れば
 * (`record_from`) 何分もずれる。DB の予定から推すとこれらがそのままずれになるので、
 * **TS そのものから測る。** 最初の TDT の時刻から、そこまでに PCR が進んだぶんを引くと、ファイルの最初の PCR の放送時刻になる。
 *
 * **再生位置 0 は最初の PCR ではなく入れ物の始まり** (映像と音声の最初の PTS。ffmpeg の `start_time`。`seek.ts` の `HeadPts`)。
 * PTS は PCR と同じ時計で、コマはその PTS に PCR が来たときに映るので、最初の PCR の放送時刻に入れ物の始まりまでの差を足す。
 * 差は 1 秒足らず (コマが届いてから映るまでの間) で、足さないと実況のコメントとデータ放送がそのぶん遅れて出る。
 * PES は届いたときの PCR より後の PTS を持つ (映る前に届く) ので、PCR が入れ物の始まりの候補を過ぎたら、それより早い PTS はもう来ない。
 * そこで決める。`HEAD_BYTES` 読んでも映像と音声の PES が無い TS (データ放送だけの局) は、最初の PCR の時刻にする
 *
 * TDT は局ごとに −0.72〜+0.90 秒ずれている (`clock.ts`) が、使いみちには十分。
 * 使うのは録画のデータ放送 (`data-capture.ts`) と、録っている間に `recordings.ts_head` を書く
 * `server/recorder.ts`
 */

import { parseTimeTable, PID_TIME } from "@danything/arib/eit";
import { CLOCK } from "@danything/arib/pes";
import { PACKET, PacketStream, SectionAssembler } from "@danything/arib/psi";

import { type Anchor, BroadcastClock, PCR_WRAP } from "./clock";
import { delta, HEAD_BYTES, HeadPts, pesMark } from "./seek";

export class TsHead {
  private readonly packets = new PacketStream();
  /** PCR を読む (1 局に絞ってあるので、PMT に書いてある PID のもの) */
  private readonly clock = new BroadcastClock();
  // TDT は CRC を持たない (`bml.ts` と同じ受け方)
  private readonly time = new SectionAssembler(PID_TIME, "syntax");
  /** 入れ物の始まりの候補 */
  private readonly start = new HeadPts();
  /** 入れ物の始まりを決めるまでに読んだバイト数 */
  private read = 0;
  /** ファイルで最初に読めた PCR (秒) */
  private firstPcr = Number.NaN;
  /** 最初の PCR の放送時刻 (unix ms)。TDT を見たところで決まる */
  private pcrAt: number | null = null;
  /** 入れ物の始まりが最初の PCR の何秒後か。決まるまで null */
  private lag: number | null = null;

  /** 先頭 (入れ物の始まり) の放送時刻 (unix ms)。TDT をまだ見ていないか、入れ物の始まりが決まっていなければ null */
  get head(): number | null {
    return this.pcrAt === null || this.lag === null
      ? null
      : Math.round(this.pcrAt + this.lag * 1000);
  }

  /**
   * 先頭の PCR と放送時刻の組。**PCR の時計の値を放送時刻に直す** (`clock.ts` の `stcUnixMs`。録画のデータ放送の NPT 参照)。
   * TDT をまだ見ていなければ null
   */
  get anchor(): Anchor | null {
    return this.pcrAt === null || Number.isNaN(this.firstPcr)
      ? null
      : { pcr: this.firstPcr, unixMs: this.pcrAt };
  }

  /** TS のチャンクを渡す (パケットの切れ目は気にしなくてよい) */
  feed(chunk: Uint8Array): void {
    for (const packet of this.packets.feed(chunk)) this.feedPacket(packet);
  }

  /**
   * 切り分け済みのパケットを 1 つ。測れたあとは何もしない。PCR より先に TDT が来たときは、最初の PCR を読むまで続ける
   * (最初の PCR の時刻は TDT のところで決まり、`anchor` は最初の PCR をその時刻とみなす。PCR は 0.1 秒おきに来るので、ずれはその内に収まる)
   */
  feedPacket(packet: Uint8Array): void {
    if (this.head !== null && !Number.isNaN(this.firstPcr)) return;
    // 時計を先に進める。同じパケットで TDT が揃ったときに、そこまでの PCR で先頭を測る
    this.clock.feedPacket(packet, 0);
    if (Number.isNaN(this.firstPcr)) this.firstPcr = this.clock.now;
    if (this.lag === null) {
      const mark = pesMark(packet);
      if (mark !== null) this.start.add(mark.id, mark.pts);
      this.read += PACKET;
      this.settle();
    }
    if (this.pcrAt !== null) return;
    for (const section of this.time.feed(packet)) {
      const at = parseTimeTable(section);
      if (at === null) continue;
      this.pcrAt = Math.round(at - this.sinceHead() * 1000);
      return;
    }
  }

  /** 入れ物の始まりがもう早まらないなら決める (PCR が候補を過ぎた。PES が無いまま `HEAD_BYTES` 読んだら最初の PCR) */
  private settle(): void {
    if (!Number.isFinite(this.firstPcr)) return;
    const start = this.start.value;
    if (start === null) {
      if (this.read >= HEAD_BYTES) this.lag = 0;
      return;
    }
    const lag = delta(start, Math.round(this.firstPcr * CLOCK)) / CLOCK;
    if (this.sinceHead() >= lag) this.lag = lag;
  }

  /** ファイルの先頭から、いま読んでいるところまでに PCR が進んだ秒。まだ読めていなければ 0 */
  private sinceHead(): number {
    const now = this.clock.now;
    if (!Number.isFinite(this.firstPcr) || !Number.isFinite(now)) return 0;
    return (((now - this.firstPcr) % PCR_WRAP) + PCR_WRAP) % PCR_WRAP;
  }
}

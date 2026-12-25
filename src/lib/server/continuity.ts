import { packetPid } from "@danything/arib/psi";

/**
 * TS のパケットの連続性カウンタを PID ごとに見る。**1 パケットの判定はここだけに置く**
 * (チャンネルの「測定」の `PacketCheck` と、録画のドロップの `DropPlaces` が使う)
 */
export class Continuity {
  /** PID ごとの、前のパケットの連続性カウンタ */
  private readonly last = new Map<number, number>();

  /**
   * パケットを 1 つ見る。返すのは、前のパケットとの間で欠けた数 (0〜15)。
   * 誤りの印 (transport_error_indicator) が立っていれば `"error"`
   */
  push(packet: Uint8Array): number | "error" {
    const pid = packetPid(packet);
    // 誤りのあるパケットは PID もカウンタも当てにならない。その PID は次のパケットから数え直す
    if ((packet[1]! & 0x80) !== 0) {
      this.last.delete(pid);
      return "error";
    }
    // NULL パケットのカウンタは意味を持たない
    if (pid === 0x1fff) return 0;
    const control = packet[3]! >> 4;
    // ペイロードの無いパケットはカウンタを進めない
    if ((control & 0x1) === 0) return 0;
    const cc = packet[3]! & 0x0f;
    // discontinuity_indicator が立っていれば、カウンタは飛んでよい
    const reset =
      (control & 0x2) !== 0 && packet[4]! > 0 && (packet[5]! & 0x80) !== 0;
    const prev = reset ? undefined : this.last.get(pid);
    this.last.set(pid, cc);
    // 同じ値は 2 度送り (規格で 1 回まで許されている)
    if (prev === undefined || cc === prev) return 0;
    return (cc - prev - 1) & 0x0f;
  }

  /** 覚えた値を捨てる。次のパケットから数え直す */
  forget(): void {
    this.last.clear();
  }
}

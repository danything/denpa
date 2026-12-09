/**
 * イベントメッセージ (汎用イベントメッセージ記述子) のうち、**まだ起こしていないもの**を選ぶ。
 * データ放送の `EventMessageFired` (`engine.ts` の `esEvents`) と Hybridcast のアプリ (`hybridcast/app.ts`) が使う。
 *
 * 放送は同じストリーム記述子を繰り返し送るので、同じ message_id と message_version は 1 回だけ起こす。
 * **覚えるのは、message_id ごとに、最後に届いたストリーム記述子に並んでいたバージョンの組。** その組に無いバージョンだけを起こす。
 *
 * - 1 つのストリーム記述子に、同じ message_id のバージョン違いが並ぶことがある (前の分を残したまま新しい分を足す、など)。
 *   最後に起こした 1 つだけを覚えていた頃は、送り直されるたびに、並んだバージョンを交互に起こし続けた
 * - バージョンを 0 と 1 で行き来させる送り方でも、替わるたびに起こす (前の組に無いので)
 * - その message_id が無いストリーム記述子 (別のセクション) が届いても、覚えた組は変えない
 */

/** 覚えておく message_id の数の上限。超えたら古いものから忘れる (忘れたものはもう一度起こしうる) */
const MAX_KEYS = 1024;

export class FiredEventMessages {
  /** キー (message_id。呼ぶ側が部品やグループを足す) → 最後のストリーム記述子に並んでいたバージョン */
  private readonly versions = new Map<string, Set<number>>();

  /**
   * 1 つのストリーム記述子に並んだもの (呼ぶ側が絞ったもの) から、起こすものを届いた順に選ぶ
   *
   * @param key 覚える単位のキー。同じキーのものを同じ message_id として数える
   */
  pick<T extends { eventMessageId: number }>(
    events: readonly T[],
    key: (event: T) => string,
  ): T[] {
    const now = new Map<string, Set<number>>();
    const picked: T[] = [];
    for (const event of events) {
      const k = key(event);
      const version = event.eventMessageId & 0xff;
      let present = now.get(k);
      if (present === undefined) {
        present = new Set();
        now.set(k, present);
      }
      if (present.has(version)) continue;
      present.add(version);
      if (this.versions.get(k)?.has(version) !== true) picked.push(event);
    }
    for (const [k, present] of now) {
      this.versions.delete(k);
      this.versions.set(k, present);
      if (this.versions.size > MAX_KEYS)
        this.versions.delete(this.versions.keys().next().value!);
    }
    return picked;
  }
}

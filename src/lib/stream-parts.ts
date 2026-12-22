/** 端末に保存する動画の 1 塊の大きさ。メモリに抱えるのは 2 塊まで */
export const PART_BYTES = 16 * 1024 * 1024;

/** 受け取って置いてある塊の数と、合わせた大きさ */
export interface PartsHeld {
  parts: number;
  bytes: number;
}

/**
 * 届いた中身を、決まった大きさの塊に分けて渡す。**全部をメモリに抱えない**ための関数。
 *
 * 端末に保存するとき (iPhone の Safari のようにページで受け取る方式。`offline.svelte.ts`)、
 * 900 MB の録画を全部メモリに溜めてから 1 つの Blob にしていた頃は、Safari のタブが
 * だんだん重くなり、最後はブラウザに閉じられて読み込み直しになっていた。塊ごとに
 * IndexedDB へ書いて手放せば、抱えるのは数塊ぶんだけになる。
 *
 * **書き込みと受け取りを重ねる。** 1 塊を IndexedDB に書いている間も次の塊を受け取る
 * (書き込みは 1 つずつ。抱えるのは書き込み中の 1 塊と、受け取り中の 1 塊まで)。書き終わるまで
 * 読むのを止めていた頃は、書いている間は受け取りも止まっていた。
 *
 * 進み具合は**割合が 1% 変わったときだけ**知らせる。届くたびに知らせていた頃は、
 * 数十 KB ごとに一覧を描き直していた (900 MB で 1 万回を超える)
 *
 * @param body 届く中身
 * @param partBytes 1 塊の大きさ。最後の塊だけはこれより小さい
 * @param onPart 塊が 1 つ溜まったら呼ぶ。**前の書き込みが終わってから次を呼ぶ** (重ならない)
 * @param total 全体の大きさ (分からなければ null。割合は知らせない)
 * @param onProgress 0〜1 の割合
 * @param options `from` は前に受け取ったぶん (続きを受け取るとき。番号と割合はその次から数える)。
 *   `onBytes` は届くたびに呼ぶ
 * @returns `from` も合わせた塊の数と大きさ。途中で切れたら、届いたところまで渡してから例外を投げる
 */
export async function streamParts(
  body: ReadableStream<Uint8Array>,
  partBytes: number,
  onPart: (part: Blob, index: number) => Promise<void>,
  total: number | null,
  onProgress: (progress: number) => void,
  {
    from = { parts: 0, bytes: 0 },
    onBytes,
  }: { from?: PartsHeld; onBytes?: () => void } = {},
): Promise<PartsHeld> {
  const reader = body.getReader();
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  let { parts, bytes } = from;
  let told = -1;
  /** 書いている最中の塊。終わるのを待ってから次を書く */
  let writing: Promise<void> = Promise.resolve();

  const flush = async () => {
    if (pendingBytes === 0) return;
    const part = new Blob(pending as BlobPart[]);
    const index = parts;
    pending = [];
    pendingBytes = 0;
    parts += 1;
    await writing;
    writing = onPart(part, index);
    // 失敗は次の await で受け取る。それまでの間、未処理の reject として報告されないようにする
    writing.catch(() => {});
  };

  try {
    while (true) {
      const { done, value } = await reader.read().catch(async (error) => {
        // 接続が切れた。届いたところまでは渡す (続きはその次から受け取れる)
        await flush();
        throw error;
      });
      if (done) break;
      pending.push(value);
      pendingBytes += value.length;
      bytes += value.length;
      onBytes?.();
      if (total !== null && total > 0) {
        const percent = Math.min(100, Math.floor((bytes / total) * 100));
        if (percent !== told) {
          told = percent;
          onProgress(percent / 100);
        }
      }
      if (pendingBytes >= partBytes) await flush();
    }
    await flush();
    await writing;
  } catch (error) {
    // 書けなくなったら受け取りもやめる (回線を使い続けない)。書きかけは終わるまで待つ
    // (返ったあとに書き終わって、後始末で消したはずの塊が残らないように)
    await reader.cancel().catch(() => {});
    await writing.catch(() => {});
    throw error;
  }
  return { parts, bytes };
}

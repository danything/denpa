/**
 * 端末に保存する動画を、ページで**途切れても続きから**受け取る ([docs/offline.md](../../docs/offline.md))。
 *
 * 別のアプリに切り替える・画面を消す・電波が切れると、ブラウザは受け取りを止める。受け取った塊は
 * IndexedDB に残し、繋ぎ直したら Range で残りだけをリクエストする。
 *
 * **全体の大きさに届くまで終わりにしない。** 途中で終わった返事も、中身が空の返事もある。
 * 確かめずに「保存済み」にしていた頃は、再生できない録画が残った。
 *
 * 置き場と待ち方は呼ぶ側 (`offline.svelte.ts`) が渡す
 */

import { PART_BYTES, type PartsHeld, streamParts } from "./stream-parts";

/** 何も届かないまま待つ長さ (ms)。裏に回っている間に切れた接続は、エラーにならずに止まったままのことがある */
const STALL_MS = 30_000;

/** 1 バイトも進まずに続けて失敗したときの、次までの間 (ms)。使い切ったら `refused` の失敗だけ諦める */
const RETRY_MS = [1000, 2000, 5000, 10_000, 20_000, 30_000];

/** 録画がもう無い (404・410)。再試行しても取得できない */
export class GoneError extends Error {}

/** 塊の置き場 */
export interface PartStore {
  held(): Promise<PartsHeld>;
  put(index: number, part: Blob): Promise<void>;
  clear(): Promise<void>;
}

interface Receive {
  url: string;
  signal: AbortSignal;
  store: PartStore;
  /** 全体の大きさ。まだ分からなければ null (返事のヘッダで決める) */
  size: number | null;
  onProgress(progress: number): void;
  /** 途切れて繋がるのを待っているか */
  onWaiting(waiting: boolean): void;
  /** 次に試してよくなるまで待つ (長くて `ms`。繋がった・画面に戻ったら、その場で返る) */
  wait(ms: number, signal: AbortSignal): Promise<void>;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  stallMs?: number;
}

/** 返事が言う全体の大きさ (`Content-Range` の末尾か、`from` + `Content-Length`)。書いていなければ null */
function totalOf(response: Response, from: number): number | null {
  const whole = /\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
  if (whole !== null) return Number(whole[1]);
  const length = Number(response.headers.get("content-length"));
  return Number.isFinite(length) && length > 0 ? from + length : null;
}

/** 受け取り終えるまで続ける。取り消されたら `signal.reason` を、諦めたら最後の失敗を投げる */
export async function receiveVideo(
  options: Receive,
): Promise<{ parts: number; bytes: number; type: string }> {
  const { url, signal, store } = options;
  const request = options.fetch ?? ((input, init) => fetch(input, init));
  let size = options.size;
  let type = "";
  let misses = 0;

  while (true) {
    signal.throwIfAborted();
    const held = await store.held();
    if (size !== null && held.bytes === size && size > 0)
      return { ...held, type };

    /** サーバが断ったか。繋がらないだけなら諦めずに待ち続ける */
    let refused = false;
    let last: unknown;
    const attempt = new AbortController();
    const stop = () => attempt.abort(signal.reason);
    signal.addEventListener("abort", stop);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () => attempt.abort(new Error("動画が届かなくなりました")),
        options.stallMs ?? STALL_MS,
      );
    };
    try {
      alive();
      const response = await request(url, {
        signal: attempt.signal,
        ...(held.bytes > 0
          ? { headers: { range: `bytes=${held.bytes}-` } }
          : {}),
      });
      if (response.status === 404 || response.status === 410)
        throw new GoneError("動画を取得できませんでした");
      const resumed = response.status === 206 && held.bytes > 0;
      const total = response.ok
        ? totalOf(response, resumed ? held.bytes : 0)
        : null;
      if (held.bytes > 0 && response.status === 416) {
        // 録画が受け取ったぶんより短い (再エンコードで変わった)。初めから受け取る
        await store.clear();
        size = null;
        refused = true;
        throw new Error("録画が変わりました");
      }
      if (!response.ok || response.body === null) {
        refused = true;
        throw new Error("動画を取得できませんでした");
      }
      if (
        held.bytes > 0 &&
        (!resumed || (size !== null && total !== null && total !== size))
      ) {
        // 続きが来なかった・受け取っている間に再エンコードで変わった。前のぶんとは繋げない
        await store.clear();
        if (resumed) {
          await response.body.cancel().catch(() => {});
          size = total;
          continue;
        }
      }
      // 返事に大きさが無ければ、下見で測った大きさのまま (間に入るものが外して送ることがある)
      if (total !== null) size = total;
      type = response.headers.get("content-type") ?? type;
      const from = resumed ? held : { parts: 0, bytes: 0 };
      const got = await streamParts(
        response.body,
        PART_BYTES,
        (part, index) => {
          // 取り消されたら書かない (消したあとに塊が戻ってこない)
          signal.throwIfAborted();
          return store.put(index, part);
        },
        size,
        options.onProgress,
        {
          from,
          onBytes: () => {
            misses = 0;
            options.onWaiting(false);
            alive();
          },
        },
      );
      if (got.bytes > 0 && (size === null || got.bytes === size))
        return { ...got, type };
      if (size !== null && got.bytes > size) {
        // 測ってから録画が変わっていた。前の大きさでは終わらないので、測り直す
        await store.clear();
        size = null;
      }
      if (got.bytes === from.bytes) refused = true;
      throw new Error("動画が途中で終わりました");
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof GoneError || isFull(error)) throw error;
      last = error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
    if (refused && misses >= RETRY_MS.length) throw last;
    options.onWaiting(true);
    await options.wait(
      RETRY_MS[Math.min(misses, RETRY_MS.length - 1)]!,
      signal,
    );
    misses += 1;
  }
}

/** 端末の空き容量が足りずに書けなかった。待っても直らない */
function isFull(error: unknown): boolean {
  return error instanceof DOMException && error.name === "QuotaExceededError";
}

import { STREAM_WINDOW } from "#lib/stream-window.js";

/**
 * **画面が処理したぶんだけ先を送る** (`?window=`)。理由と画面の側は `#lib/stream-window.ts`。
 * 送るのを止めている間は元のストリームも読まないので、ffmpeg も出力を書けずに待つ (`playback.transcodeBody`)
 */
interface Open {
  /** 画面が処理したと知らせてきた合計 (バイト) */
  read: number;
  /** `read` より先に、上限のほかに送ってよい量 (バイト。`GRANT`)。画面の処理が進んだら 0 に戻す */
  extra: number;
  /** 送るのを止めていれば、起こす関数 */
  wake: (() => void) | null;
}

/** 画面が待っているのに届いていないとき、上限のほかに送る量 (バイト) */
const GRANT = 256 * 1024;

/** 流している応答。`?window=` の値 → 様子 */
const windows = new Map<string, Open>();

const ID = /^[0-9a-f]{32}$/;

/**
 * 画面が `read` バイトまで処理した。流している応答が無ければ false。
 * `waiting` は、それより先を読みに行ったのに届いていないとき。送るのを止めていれば、少しだけ先を送る
 */
export function windowRead(id: string, read: number, waiting = false): boolean {
  const open = windows.get(id);
  if (open === undefined) return false;
  // 知らせは入れ替わって届くことがある
  if (read > open.read) {
    open.read = read;
    open.extra = 0;
    open.wake?.();
  }
  if (waiting && open.wake !== null) {
    open.extra += GRANT;
    open.wake();
  }
  return true;
}

/** `response` の本文を、画面が処理したぶんより `size` 先までで止める。`id` (`?window=`) が無ければそのまま返す */
export function windowed(
  response: Response,
  id: string | null,
  size = STREAM_WINDOW,
): Response {
  if (id === null || !ID.test(id) || response.body === null) return response;
  const reader = response.body.getReader();
  const open: Open = { read: 0, extra: 0, wake: null };
  windows.set(id, open);
  let sent = 0;
  let closed = false;
  const close = (): void => {
    closed = true;
    if (windows.get(id) === open) windows.delete(id);
    open.wake?.();
  };
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        while (!closed && sent - open.read >= size + open.extra)
          await new Promise<void>((resolve) => {
            open.wake = resolve;
          });
        open.wake = null;
        if (closed) return;
        try {
          const { done, value } = await reader.read();
          if (closed) return;
          if (done) {
            close();
            controller.close();
            return;
          }
          sent += value.byteLength;
          controller.enqueue(value);
        } catch (error) {
          close();
          controller.error(error);
        }
      },
      async cancel(reason) {
        close();
        await reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, {
    status: response.status,
    headers: response.headers,
  });
}

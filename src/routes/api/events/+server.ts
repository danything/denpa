import { eewReplay } from "#lib/server/eew.js";
import { type DenpaEvent, sinceSent, subscribe } from "#lib/server/events.js";

/** 何も起きなくても切られないよう、定期的に `ping` を送る */
const HEARTBEAT = 25_000;

/**
 * サーバ側の変化を流し続ける (Server-Sent Events)。
 * ブラウザは受け取ったら該当画面を読み直す。
 */
export function GET() {
  let unsubscribe: (() => void) | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      const send = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          // 既に閉じられていれば何もしない
        }
      };

      send(": connected\n\n");
      unsubscribe = subscribe((event: DenpaEvent, payload?: unknown) =>
        send(
          `event: ${event}\ndata: ${payload === undefined ? "1" : JSON.stringify(payload)}\n\n`,
        ),
      );
      /*
       * **繋がる前に送った通知が、名前ごとに何ミリ秒前だったか** (`sinceSent`)。受け取る側は、手元の一覧を読んでから
       * 繋がるまでの間に送られたものがあれば読み直す。購読してから測るので、測ったあとの通知は上で届く
       */
      send(`event: hello\ndata: ${JSON.stringify(sinceSent())}\n\n`);
      /*
       * **緊急地震速報は、持っている `tag` ごとの最後の通知を送り直す** (`replay`。音も切り替えも無い)。
       * 追っかけ・録画からライブへ移る間に来た取消と、あとから開いた画面の文を埋める。ほかの通知は送り直さない
       */
      for (const notice of eewReplay())
        send(`event: eew\ndata: ${JSON.stringify(notice)}\n\n`);
      /*
       * **名前付きイベントで送る。** コメント行 (`: ping`) は接続を保つには
       * 十分だが、**EventSource の API からは見えない。** 遅い回線で TCP が
       * 黙って切れると、画面側は「開いているつもりで何も来ない」接続を
       * 見分けられない。見えるイベントにすれば、画面側の監視が
       * 「しばらく何も届いていない」で切れた接続を見分けられる (`live-updates`)
       */
      timer = setInterval(() => send("event: ping\ndata: 1\n\n"), HEARTBEAT);
      timer.unref?.();
    },
    cancel() {
      unsubscribe?.();
      if (timer !== null) clearInterval(timer);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      // 逆プロキシに溜め込まれると届かない
      "X-Accel-Buffering": "no",
    },
  });
}

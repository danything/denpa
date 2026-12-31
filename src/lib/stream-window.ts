/**
 * **サーバが先に送ってよい量を、画面が処理したぶんで決める** (`/api/recordings/<id>/stream` の `?window=`)。
 *
 * Safari は、画面が読むのを止めても応答を受け続け、残りを全部メモリに溜める。macOS 26 の Safari で 5 MB だけ読んで止めたところ、
 * サーバが用意した 3 GB を 6 秒で全部受け取った。メモリの少ない iPad では、溜めている間に再生とページが固まる (#4063)。
 * Chrome は読むのを止めればサーバも止まる (TCP が詰まる) が、ブラウザごとに分けず、どれでも画面から知らせて止めさせる。
 *
 * - 画面はリクエストごとにランダムな値を `?window=` で渡し (`windowedUrl`)、処理したバイト数の合計を同じ URL への POST で知らせる (`StreamReceipt`)
 * - Safari は、読んでいない間に受け取ったぶんを、次のデータが届くまで画面に渡さないことがある。サーバが通知を待って止めていると、
 *   互いに待ち合って止まったままになる。読みに行って `WAIT_ASK` 届かなければそう知らせ、少しだけ先を送らせる (`next`)
 * - サーバは、送ったのにまだ処理されていないぶんが `STREAM_WINDOW` に達したら、次に知らされるまで送らない (`server/stream-window.ts`)
 */

/** 処理されていないまま送ってよい量 (バイト)。通知が往復する間に送り切らない長さにする (100 Mbit/s で 1 秒を超える) */
export const STREAM_WINDOW = 16 * 1024 * 1024;
/** これだけ処理するたびに知らせる (バイト) */
const REPORT_EVERY = 2 * 1024 * 1024;
/** 通知が届かなかったときに、送り直すまで (ms) */
const REPORT_RETRY = 1_000;

/** 読みに行って、これだけ届かなければ、続きを少し送らせる (ms) */
const WAIT_ASK = 1_000;

/** `url` に、新しい `?window=` を付ける。http でも使えるよう `crypto.randomUUID` は使わない */
export function windowedUrl(url: string): string {
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  return `${url}${url.includes("?") ? "&" : "?"}window=${id}`;
}

/** 読み出し 1 回の結果。DOM と Bun で型の名前が違うので、`read` から取る */
type ChunkRead = Awaited<
  ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>
>;

/** 1 つの応答をどこまで処理したかを、サーバに知らせる。`?window=` の無い応答 (端末に保存した録画) では何もしない */
export class StreamReceipt {
  private readonly to: URL | null;
  private read = 0;
  /** 最後に知らせた合計 */
  private told = 0;
  private sending = false;

  /** @param url 応答の URL (`Response.url`) */
  constructor(
    url: string,
    private readonly signal: AbortSignal,
  ) {
    const parsed = url === "" ? null : new URL(url);
    const id = parsed?.searchParams.get("window") ?? null;
    if (parsed !== null) parsed.search = "";
    parsed?.searchParams.set("window", id ?? "");
    this.to = id === null ? null : parsed;
  }

  /** 次の塊を読む。待っても届かなければ、届くまで `WAIT_ASK` ごとにサーバに知らせる */
  async next(
    reader: ReadableStreamDefaultReader<Uint8Array>,
  ): Promise<ChunkRead> {
    if (this.to === null) return reader.read();
    const ask = new URL(this.to);
    ask.searchParams.set("read", String(this.read));
    ask.searchParams.set("waiting", "1");
    // サーバが止めていなければ (変換の出だしなど)、知らせても何も変わらない
    let asking = false;
    const timer = setInterval(() => {
      if (asking || this.signal.aborted) return;
      asking = true;
      void fetch(ask, { method: "POST", signal: this.signal })
        .catch(() => undefined)
        .finally(() => (asking = false));
    }, WAIT_ASK);
    try {
      return await reader.read();
    } finally {
      clearInterval(timer);
    }
  }

  /** `bytes` を処理し終えた */
  take(bytes: number): void {
    this.read += bytes;
    if (this.to !== null && this.read - this.told >= REPORT_EVERY)
      void this.report(this.to);
  }

  /** 合計を知らせる。1 度に 1 つだけ送り、その間に進んだぶんは終わってから送る */
  private async report(to: URL): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    while (!this.signal.aborted && this.read - this.told >= REPORT_EVERY) {
      const read = this.read;
      to.searchParams.set("read", String(read));
      try {
        const response = await fetch(to, {
          method: "POST",
          signal: this.signal,
        });
        // 404 は、もう閉じた応答。送り直しても同じ
        if (response.ok || response.status === 404) this.told = read;
        else throw new Error(`HTTP ${response.status}`);
      } catch {
        // 送らないまま待つと、サーバは送るのを止めたままになる
        await new Promise((resolve) => setTimeout(resolve, REPORT_RETRY));
      }
    }
    this.sending = false;
  }
}

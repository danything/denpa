/**
 * **公式のニコニコ実況のコメントを受ける** (メッセージサーバ。`niconico-live.ts` の接続ごとに 1 つ)。
 *
 * - 視聴の WebSocket の `messageServer` が言う view から始める。`at=now` で次の時刻 (`next`) を受け、その時刻の view で
 *   セグメントの URI を受ける。セグメントは待たずに読み始め (先読み)、view は `next` が来たら次へ進む
 * - 読んだセグメントの URI は覚えて 2 度読まない。コメントはメッセージの ID で重なりを除く (投稿時刻が直近 `ID_SPAN` のもの)
 * - **止まったものを見分ける。** view は `STALL` の間バイトが届かなければ失敗にする。セグメントは区間の終わりから `STALL` 過ぎたら止める
 * - view の失敗 (503・届かない・途中で切れた・止まった) は、1 秒・2 秒…30 秒で頭打ちのバックオフで `at=now` から取り直す。
 *   失敗したらすぐ「受けられていない」にする (`receiving(false)`)。読めたら戻す
 * - view の 403・404 はこの view では直らない。`fatal` を呼び、接続ごと受け取り直してもらう
 * - セグメントは 1 秒・2 秒あけて 3 回まで試す。それでも読めなければ捨てて、受けられていないことにする
 * - `stop` で読んでいるものを全部止める
 * - 録り終えた録画のコメントは、同じ view から遡って読む (`readPast`。`jikkyo-save.ts`)
 *
 * URL は記録に書かない (資格情報が入っていることがある)
 */
import { userAgent } from "./config";
import {
  Delimited,
  type OfficialChat,
  readEntry,
  readMessage,
  readPacked,
} from "./niconico-messages";

/** これだけバイトが届かなければ止まったとみなす (ms)。セグメントは 16 秒ほどの区間なので、それより少し長く */
export const STALL = 30_000;
/** view の取り直しの間隔の頭打ち (ms) */
const VIEW_BACKOFF_MAX = 30_000;
/** セグメントを試す回数 */
const SEGMENT_TRIES = 3;
/** 重なりを除くために ID を持つ長さ (投稿時刻で。ms) */
const ID_SPAN = 3 * 60_000;
/** 古い ID を捨てる間隔 (ms) */
const PRUNE_EVERY = 10_000;

/** 差し替えられるもの (単体テストで偽物を渡す) */
export interface ViewDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  now: () => number;
  setTimeout: (run: () => void, ms: number) => unknown;
  clearTimeout: (id: unknown) => void;
}

interface ViewEvents {
  /** コメントが来た (重なりを除いたもの) */
  chats: (chats: OfficialChat[]) => void;
  /** 受けられているか */
  receiving: (ok: boolean) => void;
  /** この view では直らない (403・404) */
  fatal: (reason: string) => void;
}

/**
 * 繋いでよい URL か。`secure` (`https:`・`wss:`) だけ。テストの偽物 (ループバックのアドレス) だけは `plain` (`http:`・`ws:`) も通す。
 * メッセージサーバ (`allowedHttp`) と視聴の WebSocket (`niconico-live.allowedSocket`) で同じ決め方にする
 */
export function allowedUrl(
  url: string,
  secure: string,
  plain: string,
): boolean {
  try {
    const target = new URL(url);
    if (target.protocol === secure) return true;
    return (
      target.protocol === plain &&
      (target.hostname === "127.0.0.1" || target.hostname === "localhost")
    );
  } catch {
    return false;
  }
}

/** 読んでよい URL か。`https:` だけ (テストの偽物だけは `http:` も。`allowedUrl`) */
export function allowedHttp(url: string): boolean {
  return allowedUrl(url, "https:", "http:");
}

/**
 * `url` を読み、届いたバイト列を `each` に渡す。`deadline` (ms。無ければ `STALL` の間バイトが来なければ) か `abort` で止める。
 * 返すのは HTTP の状態 (届かない・止まった・途中で切れたら 0)
 */
async function readBytes(
  deps: ViewDeps,
  url: string,
  abort: AbortController,
  each: (chunk: Uint8Array) => void,
  deadline?: number,
): Promise<number> {
  let timer: unknown = null;
  const arm = (ms: number) => {
    if (timer !== null) deps.clearTimeout(timer);
    timer = deps.setTimeout(() => abort.abort(), ms);
  };
  arm(deadline ?? STALL);
  try {
    const res = await deps.fetch(url, {
      headers: {
        "User-Agent": userAgent(),
        Accept: "application/octet-stream",
      },
      signal: abort.signal,
    });
    if (!res.ok || res.body === null) {
      await res.body?.cancel().catch(() => {});
      return res.status === 200 ? 0 : res.status;
    }
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (deadline === undefined) arm(STALL);
      each(value);
    }
    return 200;
  } catch {
    return 0;
  } finally {
    if (timer !== null) deps.clearTimeout(timer);
  }
}

/** 長さ付きの並びを読み、1 つずつ `each` に渡す (`readBytes`) */
function readDelimited(
  deps: ViewDeps,
  url: string,
  abort: AbortController,
  each: (message: Uint8Array) => void,
  deadline?: number,
): Promise<number> {
  const split = new Delimited();
  return readBytes(
    deps,
    url,
    abort,
    (chunk) => {
      for (const message of split.push(chunk)) each(message);
    },
    deadline,
  );
}

/** 公式の実況の番組が替わる時刻 (日本時間の 4:00) の間隔と、UTC からのずれ (ms) */
const DAY = 24 * 60 * 60_000;
const PROGRAM_START_UTC = 19 * 60 * 60_000;

/** `at` を含む公式の実況の番組の始まり (`at` 以前でいちばん近い日本時間の 4:00。unix ms) */
export function programStart(at: number): number {
  return Math.floor((at - PROGRAM_START_UTC) / DAY) * DAY + PROGRAM_START_UTC;
}

/**
 * 1 本の録画を読む長さの上限 (ms)。過ぎたら読めたところまでにする。1 回の読み取りは過ぎた区間の HTTP で、遡るのに足りる長さを取りつつ、
 * 保存の仕事と接続の枠を 1 本の録画で長く使わない
 */
export const PAST_DEADLINE = 5 * 60_000;
/** 前をまとめたもの 1 つの大きさの上限 (byte)。コメントの本文と時刻だけなので十分に大きく、壊れた返事でメモリを使い切らない */
const PACKED_MAX_BYTES = 8 * 1024 * 1024;

/** 過去のコメントを読んだ結果 */
export interface PastChats {
  /** 読めた区間 `[from, to)` のコメント (時刻の順。ID で重なりを除いたもの) */
  chats: OfficialChat[];
  /** 読めた区間。読むセグメントが無ければ `from >= to` */
  from: number;
  to: number;
  /** 読んだ前をまとめたもの (`PackedSegment`) の数 (どこまで遡れるかを測るため、記録に残す) */
  packed: number;
  /** 番組の始まりまで来た (それより前は、この view では読めない) */
  start: boolean;
  /** 読めないセグメント・前をまとめたものがあり、途中で止めた (試し直せば読めることがある) */
  failed: boolean;
  /** 全体の上限 (`PAST_DEADLINE`) を過ぎて止めた (試し直しても長さは同じなので、読めたところまでにする。`failed` は付けない) */
  timedOut: boolean;
  /** 受けたメッセージのうち、読み取れなかったものの数 (形式が変わったかを見るため) */
  malformed: number;
}

/**
 * **`[from, to)` に書かれたコメントを、view から遡って読む** (録画の保存。`jikkyo-save.ts`)。`to` は過ぎた時刻 (読むセグメントがもう閉じている) にする。
 *
 * - `at=to` の view から、`at` より前のセグメント (`previous`) と `at` からのセグメント (`segment`)、前をまとめたもの (`backward`) の URI を受ける
 * - 新しいセグメントから古いほうへ読み、`from` まで届かなければ前をまとめたものを、いちばん古いコメントが `from` より前になるまで遡る。
 *   番組の始まりまで来たら止める。読めるのは view の番組 (その日の 4:00 から) の中だけ。読めた区間は、実際に読んだいちばん古いところから
 * - セグメントは 1 秒・2 秒あけて 3 回まで試す。読めないものがあれば、そこで止めて、読めた新しい側だけを `failed` を付けて返す
 * - 遡るのは、いちばん古いコメントが `from` より前になるまで。古いほうへ進まないまとまりが来たら止める。全体で `PAST_DEADLINE` を過ぎたら止める (`timedOut`)
 * - view を読めない・いちばん新しいセグメントから読めなければ null (呼ぶ側が試し直す)
 * - コメントは読んだ場で `readMessage` で読み (投稿者の ID は捨てる)、ID で重なりを除き、読めた区間の外は捨てる
 */
export async function readPast(
  view: string,
  self: string | null,
  from: number,
  to: number,
  deps: ViewDeps,
  signal?: AbortSignal,
): Promise<PastChats | null> {
  const deadline = deps.now() + PAST_DEADLINE;
  let timedOut = false;
  const found = new Map<string, OfficialChat>();
  let malformed = 0;
  const collect = (message: Uint8Array): number | null => {
    let chat: OfficialChat | null;
    try {
      chat = readMessage(message, self);
    } catch {
      malformed++;
      return null;
    }
    if (chat === null) return null;
    if (!found.has(chat.id)) found.set(chat.id, chat);
    return chat.at;
  };
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => deps.setTimeout(resolve, ms));
  /** 3 回まで試す。読めたら true */
  const tries = async (
    read: (abort: AbortController) => Promise<number>,
  ): Promise<boolean> => {
    for (let i = 0; i < SEGMENT_TRIES; i++) {
      if (signal?.aborted === true) return false;
      if (deps.now() > deadline) {
        timedOut = true;
        return false;
      }
      const abort = new AbortController();
      const stop = () => abort.abort();
      signal?.addEventListener("abort", stop);
      const status = await read(abort).finally(() =>
        signal?.removeEventListener("abort", stop),
      );
      if (status === 200) return true;
      if (status === 403 || status === 404 || i + 1 >= SEGMENT_TRIES) break;
      await sleep(1_000 * 2 ** i);
    }
    return false;
  };

  // view から URI を受ける。`next` が来たら、それより後は要らないので止める
  const entries: {
    segments: { uri: string; from: number; until: number }[];
    /** 前をまとめたものの URI (null は番組の始まり)。view に無ければ undefined */
    backward: string | null | undefined;
    ended: boolean;
  } = { segments: [], backward: undefined, ended: false };
  const url = new URL(view);
  url.searchParams.set("at", String(Math.ceil(to / 1000)));
  const viewed = await tries(async (abort) => {
    const status = await readDelimited(
      deps,
      url.toString(),
      abort,
      (message) => {
        let entry;
        try {
          entry = readEntry(message);
        } catch {
          return;
        }
        if (entry === null) return;
        if ("next" in entry) {
          entries.ended = true;
          abort.abort();
        } else if ("segment" in entry)
          entries.segments.push({
            uri: entry.segment,
            from: entry.from,
            until: entry.until,
          });
        else if ("previous" in entry)
          entries.segments.push({
            uri: entry.previous,
            from: entry.from,
            until: entry.until,
          });
        else entries.backward = entry.backward;
      },
    );
    return entries.ended ? 200 : status;
  });
  if (!viewed) return null;
  const segments = entries.segments;

  let low = to;
  let failed = false;
  const overlapping = segments
    .filter((s) => allowedHttp(s.uri) && s.until > from && s.from < to)
    .sort((a, b) => b.from - a.from);
  const seen = new Set<string>();
  for (const seg of overlapping) {
    if (seen.has(seg.uri)) continue;
    seen.add(seg.uri);
    const left = Math.max(0, seg.until - deps.now()) + STALL;
    const ok = await tries((abort) =>
      readDelimited(deps, seg.uri, abort, (m) => void collect(m), left),
    );
    if (!ok) {
      failed = !timedOut;
      break;
    }
    low = Math.min(low, seg.from);
  }
  // いちばん新しいセグメントから読めなければ、読めたものが無い。view を読めないのと同じく試し直してもらう
  if (failed && low >= to) return null;

  let packed = 0;
  let start = false;
  if (
    !failed &&
    overlapping.length > 0 &&
    low > from &&
    entries.backward !== undefined
  ) {
    let uri = entries.backward;
    for (;;) {
      if (uri === null) {
        // 番組の始まりまで来た。読めた区間は実際に読んだところまで (始まりの時刻は決めつけない)
        start = true;
        break;
      }
      if (!allowedHttp(uri)) break;
      const target = uri;
      const got: { body: Uint8Array | null } = { body: null };
      const ok = await tries(async (abort) => {
        const parts: Uint8Array[] = [];
        let size = 0;
        const status = await readBytes(deps, target, abort, (chunk) => {
          size += chunk.length;
          if (size > PACKED_MAX_BYTES) abort.abort();
          else parts.push(chunk);
        });
        if (status === 200) got.body = Buffer.concat(parts);
        return status;
      });
      if (!ok || got.body === null) {
        failed = !timedOut;
        break;
      }
      let page;
      try {
        page = readPacked(got.body);
      } catch {
        break;
      }
      packed++;
      let oldest = Number.POSITIVE_INFINITY;
      for (const message of page.messages) {
        const at = collect(message);
        if (at !== null) oldest = Math.min(oldest, at);
      }
      // 古いほうへ進まなければ (空・同じものの繰り返し) 止める
      if (oldest >= low) break;
      low = oldest;
      if (low <= from) break;
      uri = page.next;
    }
  }

  const coveredFrom = Math.max(from, low);
  const chats = [...found.values()]
    .filter((c) => c.at >= coveredFrom && c.at < to)
    .sort((a, b) => a.at - b.at);
  return {
    chats,
    from: coveredFrom,
    to,
    packed,
    start,
    failed,
    timedOut,
    malformed,
  };
}

/** 1 回の読み取りの結果 */
type Read = { ok: true; next: number | null } | { ok: false; status: number };

export class ViewReader {
  private stopped = false;
  private readonly aborts = new Set<AbortController>();
  /** 読んだ (読んでいる) セグメントの URI と、その区間の終わり */
  private readonly segments = new Map<string, number>();
  /** 受けたメッセージの ID と投稿時刻 */
  private readonly ids = new Map<string, number>();
  private ok: boolean | null = null;
  /** 最後に古い ID を捨てた時刻 */
  private pruned = Number.NEGATIVE_INFINITY;

  constructor(
    readonly view: string,
    /** `messageServer` の `hashedUserId` */
    private readonly self: string | null,
    private readonly deps: ViewDeps,
    private readonly events: ViewEvents,
  ) {}

  start(): void {
    void this.run();
  }

  stop(): void {
    this.stopped = true;
    for (const abort of this.aborts) abort.abort();
    this.aborts.clear();
  }

  private mark(ok: boolean): void {
    if (this.stopped || this.ok === ok) return;
    this.ok = ok;
    this.events.receiving(ok);
  }

  private async run(): Promise<void> {
    let at = "now";
    let failures = 0;
    while (!this.stopped) {
      const read = await this.readView(at);
      if (this.stopped) return;
      if (read.ok && read.next !== null) {
        failures = 0;
        at = String(read.next);
        continue;
      }
      if (!read.ok && (read.status === 403 || read.status === 404)) {
        this.events.fatal(`view を読めません (HTTP ${read.status})`);
        return;
      }
      // 失敗した・次の時刻が来なかった。いまから取り直す
      failures++;
      this.mark(false);
      at = "now";
      await this.sleep(Math.min(VIEW_BACKOFF_MAX, 1_000 * 2 ** (failures - 1)));
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => this.deps.setTimeout(resolve, ms));
  }

  /** 長さ付きの並びを読む (`readDelimited`)。`stop` で止められるよう、読んでいる間は止める手段を持っておく */
  private async stream(
    url: string,
    each: (message: Uint8Array) => void,
    deadline?: number,
  ): Promise<number> {
    const abort = new AbortController();
    this.aborts.add(abort);
    try {
      return await readDelimited(this.deps, url, abort, each, deadline);
    } finally {
      this.aborts.delete(abort);
    }
  }

  private async readView(at: string): Promise<Read> {
    const url = new URL(this.view);
    url.searchParams.set("at", at);
    let next: number | null = null;
    const status = await this.stream(url.toString(), (message) => {
      let entry;
      try {
        entry = readEntry(message);
      } catch {
        return;
      }
      if (entry === null) return;
      if ("next" in entry) next = entry.next;
      // `at` より前 (`previous`・`backward`) は読まない (いまのコメントだけを流す)
      else if ("segment" in entry) this.openSegment(entry.segment, entry.until);
    });
    if (status !== 200) return { ok: false, status };
    return { ok: true, next };
  }

  private openSegment(uri: string, until: number): void {
    if (this.stopped || this.segments.has(uri) || !allowedHttp(uri)) return;
    const now = this.deps.now();
    for (const [known, end] of this.segments)
      if (end < now - ID_SPAN) this.segments.delete(known);
    this.segments.set(uri, until);
    void this.readSegment(uri, until);
  }

  private async readSegment(uri: string, until: number): Promise<void> {
    for (let i = 0; ; i++) {
      const left = Math.max(0, until - this.deps.now()) + STALL;
      const status = await this.stream(
        uri,
        (message) => this.onMessage(message),
        left,
      );
      if (this.stopped || status === 200) return;
      // 試し切った・区間を十分過ぎた・パスが無い。試し直しても読めない
      if (
        i + 1 >= SEGMENT_TRIES ||
        status === 404 ||
        this.deps.now() > until + STALL
      )
        break;
      await this.sleep(1_000 * 2 ** i);
      if (this.stopped) return;
    }
    this.mark(false);
  }

  /** セグメントの 1 メッセージ。届いたら受けられていることにする (コメントの無いセグメントでも、先頭に合図が来る) */
  private onMessage(message: Uint8Array): void {
    this.mark(true);
    let chat: OfficialChat | null;
    try {
      chat = readMessage(message, this.self);
    } catch {
      return;
    }
    if (chat === null || this.ids.has(chat.id)) return;
    const now = this.deps.now();
    this.ids.set(chat.id, chat.at);
    if (now - this.pruned >= PRUNE_EVERY) {
      this.pruned = now;
      for (const [id, at] of this.ids)
        if (at < now - ID_SPAN) this.ids.delete(id);
    }
    this.events.chats([chat]);
  }
}

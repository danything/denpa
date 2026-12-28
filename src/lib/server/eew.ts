/**
 * **緊急地震速報 (警報) を sonae から受け、観ている画面に知らせる** (`POST /api/eew/<秘密>`。docs/api.md)。
 *
 * denpa は自分では緊急地震速報を受けられない (地上波の AC 信号はチューナーが渡す TS に入らない。推定)。sonae の Webhook が
 * 送ってくる本文の `event` (`{ type, kind, cancelled, matched }`) を読み、警報だけを画面へ `eew` で送る (`events.ts`)。
 *
 * - **秘密は URL だけに入れ、denpa は SHA-256 だけを持つ** (アクセストークンと同じ持ち方)。世帯の設定 (`settings`) に置く
 * - **切り替えるか (`tune`) はサーバが決める。** 画面ごとに決めると、ブラウザとテレビのアプリで答えが食い違う
 * - 受けた警報の `tag` は 10 分だけメモリに持つ (DB には書かない。警報は 10 分たてば要らない)。100 件を超えたら古いものから捨てる
 * - 切り替える先は、ライブで観られる NHK総合の本チャンネル (`nhkServices`)。BS や Eテレには切り替えない
 */
import { randomBytes, timingSafeEqual } from "node:crypto";

import { eq, inArray, sql } from "drizzle-orm";

import { jikkyoChannel } from "../jikkyo/channels";
import { EEW_SECRET } from "./auth";
import { orm, tryWrite } from "./db";
import { sha256 } from "./device-auth";
import { SERVICE_ORDER, SERVICE_TYPE_ORDER, watchableServices } from "./epg";
import { emit } from "./events";
import { services, settings as settingsTable } from "./schema";
import { store, stored } from "./settings";

/** 秘密の SHA-256 (16 進) を置く設定の名前 */
const SECRET_KEY = "eewSecret";
/** 最後に受けた時刻 (UNIX ms) を置く設定の名前 */
const RECEIVED_KEY = "eewReceivedAt";

/** 秘密の形式 (`auth.ts` の `OPEN_PATHS` と同じもの) */
// nosemgrep: javascript_dos_rule-non-literal-regexp -- auth.ts と共有する定数の形式
const SECRET_SHAPE = new RegExp(`^${EEW_SECRET}$`);

/** 受ける本文の上限 (バイト)。sonae の本文は 1 KB ほど */
export const EEW_BODY_LIMIT = 16 * 1024;
/** `tag` の長さの上限 (字) */
const TAG_MAX = 100;
/** メモリに持つ `tag` の数の上限。URL を知った相手が `tag` を変えて送り続けても増え続けないため */
const TAG_LIMIT = 100;
/** `tag` を持つ長さ (ms)。画面も、受けてから同じ長さだけ文を出し続ける */
export const EEW_KEEP_MS = 10 * 60_000;
/** 発表から sonae が送るまで (`sentAt` − `timestamp`) がこれを超えた警報では切り替えない (ms) */
const STALE_MS = 60_000;
/** 画面へ送る `body` の長さ (コードポイント) */
const BODY_MAX = 300;

/** 切り替えなかった理由。並びは `tune` を決めるときに見る順 */
type EewReason = "repeat" | "no-service" | "stale" | "unmatched";

/** 画面へ送る `eew` の中身 (docs/api.md の「変化の通知」) */
export interface EewNotice {
  tag: string;
  state: "warning" | "cancelled";
  /** sonae の文 (300 字まで)。画面は文字として出す */
  body: string;
  /** 切り替える先の局 (`services.id`)。無ければ null。取消では null */
  serviceId: number | null;
  /** ライブで観られる NHK総合の局 (`services.id`)。いま観ている局がここに入っていれば切り替えない。取消では空 */
  nhk: number[];
  tune: boolean;
  /** `tune` が false の理由。`replay` と取消では null */
  reason: EewReason | null;
  /** 繋がったときに送り直した、最後の通知か。音も切り替えも無い */
  replay: boolean;
  /** 気象庁の発表の時刻 (sonae の `timestamp` のまま) */
  at: string;
}

interface Entry {
  state: "warning" | "cancelled";
  body: string;
  /** `body` を書いた報の `sentAt` (ms)。古い続報で文を戻さない */
  sentAt: number;
  /** `body` を書いた報の `timestamp` (sonae の文字列のまま) */
  at: string;
  /** この `tag` で切り替えた */
  tuned: boolean;
  /** 最後に画面へ送った通知。取消だけを受けた `tag` は null (送っていない) */
  last: EewNotice | null;
  /** 捨てる時刻 (`performance.now()` の物差し) */
  expires: number;
}

const entries = new Map<string, Entry>();

/** 持っている `tag` を全部捨てる (単体テスト用) */
export function forgetEew(): void {
  entries.clear();
}

/** 単体テスト用: 持っている `tag` (受けた順) */
export function eewTags(): string[] {
  return [...entries.keys()];
}

/** 期限を過ぎた `tag` を捨てる */
function purge(at: number): void {
  for (const [tag, entry] of entries)
    if (entry.expires <= at) entries.delete(tag);
}

/** 新しい `tag` を持つ。上限に達していれば古いものから捨てる */
function keep(tag: string, entry: Entry): void {
  while (entries.size >= TAG_LIMIT) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
  entries.set(tag, entry);
}

/** 発行してあるか・最後に受けた時刻 (設定の「連携」の「緊急地震速報」) */
export function eewState(): { issued: boolean; receivedAt: number | null } {
  const received = Number(stored(RECEIVED_KEY));
  return {
    issued: stored(SECRET_KEY) !== undefined,
    receivedAt: Number.isFinite(received) && received > 0 ? received : null,
  };
}

/**
 * 秘密を作り直す (発行・再発行)。**返すのはこのときだけ。** 持つのは SHA-256 だけで、あとから見返せない。
 * 最後に受けた時刻は消す (前の URL で受けた時刻を新しい URL のものに見せない)
 */
export function issueEewSecret(): string {
  const secret = randomBytes(32).toString("base64url");
  store(SECRET_KEY, sha256(secret));
  forgetReceived();
  return secret;
}

/**
 * 秘密を消す (削除)。前の URL は 404 になる。
 * 持っている警報も捨て、繋がった画面へ送り直さない (連携をやめたあとに、前の警報の文を出し続けない)
 */
export function deleteEewSecret(): void {
  orm().delete(settingsTable).where(eq(settingsTable.key, SECRET_KEY)).run();
  forgetReceived();
  entries.clear();
}

function forgetReceived(): void {
  orm().delete(settingsTable).where(eq(settingsTable.key, RECEIVED_KEY)).run();
}

/** URL の秘密が、発行したものと合うか。形式に合わない・発行していないなら false */
export function eewSecretMatches(secret: string): boolean {
  if (!SECRET_SHAPE.test(secret)) return false;
  const hash = stored(SECRET_KEY);
  // nosemgrep: javascript_timing_rule-possible-timing-attacks -- 有無を見るだけ。秘密は下の timingSafeEqual で比べる
  if (hash === undefined) return false;
  const given = Buffer.from(sha256(secret), "hex");
  const kept = Buffer.from(hash, "hex");
  return given.length === kept.length && timingSafeEqual(given, kept);
}

/**
 * **ライブで観られる NHK総合の局** (`services.id`)。局の一覧と同じ並び (種別 → リモコン番号 → service_id) で、先頭が切り替える先。
 *
 * ライブの画面の一覧と同じ決め方 (`watchableServices`。隠した局・復号できない局・チャンネルの分からない局・放送していない局を外す) で絞り、
 * 実況の対応表で `jk1` に当たる局を NHK総合とみなす (`jikkyoChannel`。世帯の「実況」の設定は見ない)。
 * サブチャンネル (NHK総合2) は表に無いので入らない。ケーブルで再送信された地上波も、元の番号で引く。
 * 表に無い地域の NHK総合は入らない
 */
export function nhkServices(at: number): number[] {
  const ids = watchableServices(at);
  if (ids.length === 0) return [];
  return orm()
    .select({
      id: services.id,
      type: services.type,
      service_id: services.service_id,
      network_id: services.network_id,
    })
    .from(services)
    .where(inArray(services.id, ids))
    .orderBy(sql.raw(SERVICE_TYPE_ORDER), sql.raw(SERVICE_ORDER))
    .all()
    .filter((row) => jikkyoChannel(row) === "jk1")
    .map((row) => row.id);
}

/** 受けた本文を読んだ結果。`400` は形式に合わないもの */
type EewOutcome = { status: 204 } | { status: 400; message: string };

/** sonae の `event` のうち、警報を決めるのに要るもの */
interface EewEvent {
  kind: string;
  cancelled: boolean;
  matched: boolean;
  tag: string;
  body: string;
  timestamp: string;
  sentAt: number;
  issuedAt: number;
}

const bad = (message: string): EewOutcome => ({ status: 400, message });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 時刻として読めるか。読めれば UNIX ms */
function instant(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}

/** `event.type` が `eew` の本文を読む。形式に合わなければ理由を返す */
function readEew(
  body: Record<string, unknown>,
  event: Record<string, unknown>,
): EewEvent | string {
  if (typeof body["body"] !== "string") return "body が文字列ではありません";
  const { kind, cancelled } = event;
  if (typeof kind !== "string") return "event.kind がありません";
  if (typeof cancelled !== "boolean") return "event.cancelled がありません";
  const tag = body["tag"];
  if (typeof tag !== "string" || tag === "") return "tag がありません";
  if ([...tag].length > TAG_MAX) return `tag が ${TAG_MAX} 字を超えています`;
  const issuedAt = instant(body["timestamp"]);
  if (issuedAt === null) return "timestamp を時刻として読めません";
  const sentAt = instant(body["sentAt"]);
  if (sentAt === null) return "sentAt を時刻として読めません";
  return {
    kind,
    cancelled,
    // 警報に `matched` が無ければ条件に合わないとみなす
    matched: event["matched"] === true,
    tag,
    body: body["body"],
    timestamp: body["timestamp"] as string,
    sentAt,
    issuedAt,
  };
}

/** コードポイントで数えて切る */
function clip(text: string): string {
  const chars = [...text];
  return chars.length > BODY_MAX ? chars.slice(0, BODY_MAX).join("") : text;
}

/**
 * **sonae の本文を読み、要れば画面へ `eew` を送る。** 秘密は呼ぶ側 (ルート) が確かめてある。
 *
 * 1. 読めたら最後に受けた時刻を書く。`event` の無いもの (sonae の「試しに送る」と古い sonae) と `eew` でないものは、ほかに何もしない
 * 2. 取消 (`cancelled`) を先に見る。sonae は取消でも `kind` を前のまま残すので、予報のあとの取消は `forecast` のまま来る。
 *    その `tag` の警報を前に受けていれば取消を送る。受けていなくても `tag` は持ち、あとから着いた同じ `tag` の警報を捨てる
 *    (sonae は報ごとに送り、前の報を送り終えるのを待たないので、着く順が入れ替わる)
 * 3. 予報 (`forecast`) は何もしない
 * 4. 警報は送る。文は `sentAt` が今の文と同じか新しいときだけ差し替える (古い続報で新しい文を戻さない)
 *
 * @param now 受けた時刻 (UNIX ms)。最後に受けた時刻と、NHK総合を選ぶ番組表の時刻に使う。切り替えるかの判定には使わない
 */
export function receiveEew(body: unknown, now = Date.now()): EewOutcome {
  if (!isRecord(body)) return bad("本文が JSON のオブジェクトではありません");
  const event = body["event"];
  if (event !== undefined && !isRecord(event))
    return bad("event がオブジェクトではありません");
  if (event !== undefined && typeof event["type"] !== "string")
    return bad("event.type が文字列ではありません");
  const read =
    event !== undefined && event["type"] === "eew"
      ? readEew(body, event)
      : null;
  if (typeof read === "string") return bad(read);

  // 書けなくても、警報は画面へ送る
  tryWrite("[eew] 受けた時刻", () => store(RECEIVED_KEY, String(now)));
  if (read === null) return { status: 204 };

  const clock = performance.now();
  purge(clock);
  const entry = entries.get(read.tag);

  if (read.cancelled) {
    if (entry === undefined) {
      keep(read.tag, {
        state: "cancelled",
        body: read.body,
        sentAt: read.sentAt,
        at: read.timestamp,
        tuned: false,
        last: null,
        expires: clock + EEW_KEEP_MS,
      });
      return { status: 204 };
    }
    if (entry.state === "cancelled") return { status: 204 };
    entry.state = "cancelled";
    // 取消を受けた `tag` も、そこから 10 分持つ (あとから着いた警報を捨てるため)
    entry.expires = clock + EEW_KEEP_MS;
    if (read.sentAt >= entry.sentAt) {
      entry.body = read.body;
      entry.sentAt = read.sentAt;
      entry.at = read.timestamp;
    }
    send(entry, {
      tag: read.tag,
      state: "cancelled",
      body: clip(entry.body),
      serviceId: null,
      nhk: [],
      tune: false,
      reason: null,
      replay: false,
      at: entry.at,
    });
    return { status: 204 };
  }

  if (read.kind !== "warning") return { status: 204 };
  // 取り消された `tag` の警報 (着く順が入れ替わったもの) は捨てる
  if (entry?.state === "cancelled") return { status: 204 };

  const held: Entry = entry ?? {
    state: "warning",
    body: read.body,
    sentAt: read.sentAt,
    at: read.timestamp,
    tuned: false,
    last: null,
    expires: clock + EEW_KEEP_MS,
  };
  if (entry === undefined) keep(read.tag, held);
  else if (read.sentAt >= held.sentAt) {
    held.body = read.body;
    held.sentAt = read.sentAt;
    held.at = read.timestamp;
  }

  const nhk = nhkServices(now);
  const reason: EewReason | null = held.tuned
    ? "repeat"
    : nhk.length === 0
      ? "no-service"
      : read.sentAt - read.issuedAt > STALE_MS
        ? "stale"
        : !read.matched
          ? "unmatched"
          : null;
  const tune = reason === null;
  if (tune) held.tuned = true;
  send(held, {
    tag: read.tag,
    state: "warning",
    body: clip(held.body),
    serviceId: nhk[0] ?? null,
    nhk,
    tune,
    reason,
    replay: false,
    at: held.at,
  });
  return { status: 204 };
}

/** 画面へ送り、繋がったときに送り直せるよう控える */
function send(entry: Entry, notice: EewNotice): void {
  entry.last = notice;
  emit("eew", notice);
}

/**
 * **繋がったときに送り直す通知** (`api/events` の `hello` のすぐあと)。持っている `tag` ごとに、最後に送った通知を 1 件ずつ。
 * 音を鳴らしたか・切り替えたかはサーバが持たないので、`replay` を true、`tune` を false にする
 */
export function eewReplay(): EewNotice[] {
  purge(performance.now());
  return [...entries.values()].flatMap((entry) =>
    entry.last === null
      ? []
      : [{ ...entry.last, tune: false, reason: null, replay: true }],
  );
}

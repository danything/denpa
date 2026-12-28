/**
 * **アプリのペアリングと、アプリに渡すアクセストークン** (docs/auth.md「アプリのペアリング」)。
 *
 * テレビのアプリ (danything/denpa-tv) は Cookie の控えを持てず、リモコンで OIDC の
 * ログイン画面を操作するのもつらい。そこで OAuth のデバイス認可 (RFC 8628) と同じ流れにする。
 *
 * 1. テレビが `POST /api/device/code` で `device_code` (秘密) と `user_code` (QR の URL に入れる短いコード) を貰う
 * 2. テレビは QR (`device?code=…`) を出す。スマホで開くと、denpa のいつものログイン方法
 *    (信頼するネットワークか OIDC) を通ったうえで、端末の名前とコードを見せ、**ボタンを押したら許す** (`/device`)。
 *    開いただけで許すと、人の作ったコードのリンクを開かされただけでその人の端末にアクセストークンが渡る
 *    (コードを出す API は誰でも呼べる)。テレビに出ているコードと見比べてから押してもらう (RFC 8628 の 5.4。docs/auth.md)
 * 3. テレビは `POST /api/device/token` を間を置いて呼び、許されたらアクセストークンを 1 度だけ受け取る
 * 4. 以後は `Authorization: Bearer <アクセストークン>` で API とファイルのエンドポイントに入る
 *
 * **秘密を平文で DB に置かない。** `device_code` もアクセストークンも SHA-256 だけ持つ。アクセストークンは許した瞬間
 * ではなく**渡すときに作る。** 許してから渡すまでの間に、平文のアクセストークンを預かっておく場所が要らない
 */

import { createHash } from "node:crypto";

import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  like,
  lte,
  type SQL,
} from "drizzle-orm";

import { normalize } from "./address";
import { affected, now, orm, tryWrite } from "./db";
import { randomToken } from "./oidc";
import { apiTokens, appCookies, deviceCodes } from "./schema";

/** コードの寿命 (秒で返すのは `expiresIn`) */
export const CODE_TTL_MS = 10 * 60 * 1000;
/** 聞きに来てよい間隔 (`interval`) */
export const POLL_INTERVAL_MS = 5 * 1000;
/**
 * 有効なコードの上限。`/api/device/code` は誰でも呼べるので、溜め込ませない。
 *
 * **埋まったら断るのではなく、古いものから捨てる。** 断ると、呼び続ける 1 台のせいで
 * 誰もペアリングできなくなる。1 つの接続元が持てるのは `MAX_PENDING_PER_SOURCE` まで
 * (それを超えたら、その接続元の古いものを捨てる) なので、全体を埋めて他の人のコードを
 * 押し出すには接続元をいくつも用意しなければならない
 */
export const MAX_PENDING = 20;
/** 1 つの接続元が同時に持てるコード。ペアリングの画面を開き直す程度なら足りる */
export const MAX_PENDING_PER_SOURCE = 3;
/**
 * IPv6 の 1 つの /48 が同時に持てるコード。/56 や /48 を持つ人は /64 をいくつも名乗れるので、
 * 接続元ごとの上限だけでは 1 人で全体 (`MAX_PENDING`) を埋められる。
 * /48 をほかの家と分け合う回線もあるので、接続元 2 つぶんまで許す
 */
export const MAX_PENDING_PER_SITE = 6;
/** 名前の長さ。画面で見分けるためだけのもの */
const NAME_MAX = 40;
/** アクセストークンの接頭辞。ほかの Bearer (前段の SSO など) と取り違えないための印 */
export const TOKEN_PREFIX = "denpa_";
/** 最後に使った時刻を書く間隔。映像は Range ごとに来るので、毎回は書かない */
const TOUCH_INTERVAL_MS = 60 * 1000;
/**
 * 間隔の数え方のゆとり。5 秒ごとに呼ぶアプリでも、タイマーのずれで 4.9 秒になることがある。
 * それを `slow_down` で返すと、アプリが間隔を延ばし続けてしまう
 */
const POLL_SLACK_MS = 1000;

/** 見間違えない字だけ (0/O・1/I を外す)。ちょうど 32 字なので、1 バイトを 32 で割っても偏らない */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** QR の URL に入れるコード。`ABCD-EFGH` (RFC 8628 の user_code の形式) */
export function newUserCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const chars = [...bytes]
    .map((byte) => ALPHABET[byte % ALPHABET.length])
    .join("");
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

/** URL から来たコードを揃える (小文字・ハイフン抜け・空白を許す)。形式が違えば null */
export function normalizeUserCode(input: string): string | null {
  const chars = input.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (chars.length !== 8 || [...chars].some((c) => !ALPHABET.includes(c)))
    return null;
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

interface IssuedCode {
  deviceCode: string;
  userCode: string;
}

/**
 * 接続元をまとめる単位。IPv4 はアドレスそのもの、IPv6 は /64 (家 1 軒に /64 以上が配られるので、
 * アドレスごとに数えると 1 台でいくらでも名乗り替えられる)。読めなければ空 (読めないものどうしで分け合う)
 */
export function sourceKey(address: string): string {
  const normalized = normalize(address);
  if (normalized === null) return "";
  if (!normalized.includes(":")) return normalized;
  return `${normalized.split(":").slice(0, 4).join(":")}::/64`;
}

/** `source` (`sourceKey`) と同じ /48 のコード。IPv6 でなければ undefined */
function sameSite(source: string): SQL | undefined {
  if (!source.includes(":")) return undefined;
  return like(
    deviceCodes.source,
    `${source.split(":").slice(0, 3).join(":")}:%`,
  );
}

/**
 * `where` に当たる有効なコードを `keep` 件まで減らす。**許されていないものを古いものから**切らす
 * (許したものは端末が受け取りに来る途中なので残す)。減らしきれたか
 */
function makeRoom(where: SQL | undefined, keep: number, at: number): boolean {
  const rows = orm()
    .select({ id: deviceCodes.id, approved_at: deviceCodes.approved_at })
    .from(deviceCodes)
    .where(where)
    .orderBy(deviceCodes.created_at, deviceCodes.id)
    .all();
  const over = rows.length - keep;
  if (over <= 0) return true;
  const victims = rows
    .filter((row) => row.approved_at === null)
    .slice(0, over)
    .map((row) => row.id);
  if (victims.length > 0) {
    // 切れたことにする。端末は次に聞きに来たとき `expired_token` を受け取り、コードを貰い直す
    orm()
      .update(deviceCodes)
      .set({ expires_at: at })
      .where(inArray(deviceCodes.id, victims))
      .run();
  }
  return victims.length === over;
}

/**
 * コードを出す。接続元ごと・IPv6 の /48 ごと・全体の上限に達していたら、古いものを切らせて空ける。
 * 空けられない (有効なコードが全部許し済み) ときだけ null (呼ぶ側が 429 で返す)
 */
export function issueCode(
  name: string,
  address: string,
  at = now(),
): IssuedCode | null {
  const source = sourceKey(address);
  const site = sameSite(source);
  const alive = and(
    gt(deviceCodes.expires_at, at),
    isNull(deviceCodes.consumed_at),
  );
  if (
    !makeRoom(
      and(alive, eq(deviceCodes.source, source)),
      MAX_PENDING_PER_SOURCE - 1,
      at,
    ) ||
    (site !== undefined &&
      !makeRoom(and(alive, site), MAX_PENDING_PER_SITE - 1, at)) ||
    !makeRoom(alive, MAX_PENDING - 1, at)
  )
    return null;

  const deviceCode = randomToken(32);
  // コードは短いので、まれに重なる。重なったら引き直す (unique で弾かれる)
  for (let attempt = 0; attempt < 5; attempt++) {
    const userCode = newUserCode();
    try {
      orm()
        .insert(deviceCodes)
        .values({
          device_code_hash: sha256(deviceCode),
          user_code: userCode,
          name: name.trim().slice(0, NAME_MAX) || "テレビ",
          source,
          created_at: at,
          expires_at: at + CODE_TTL_MS,
        })
        .run();
      return { deviceCode, userCode };
    } catch (error) {
      if (!String(error).includes("UNIQUE")) throw error;
    }
  }
  throw new Error("ペアリングコードを作れませんでした");
}

type CodeState = "pending" | "approved" | "expired" | "consumed";

interface CodeView {
  userCode: string;
  name: string;
  state: CodeState;
}

function stateOf(row: typeof deviceCodes.$inferSelect, at: number): CodeState {
  if (row.consumed_at !== null) return "consumed";
  if (row.expires_at <= at) return "expired";
  if (row.approved_at !== null) return "approved";
  return "pending";
}

function codeRow(userCode: string) {
  return orm()
    .select()
    .from(deviceCodes)
    .where(eq(deviceCodes.user_code, userCode))
    .get();
}

/** 許す画面 (`/device`) に出すもの。コードが無ければ null */
export function viewCode(userCode: string, at = now()): CodeView | null {
  const row = codeRow(userCode);
  if (row === undefined) return null;
  return { userCode: row.user_code, name: row.name, state: stateOf(row, at) };
}

/**
 * 許す。**何度呼んでも同じ** (押し直してもアクセストークンは 2 本にならない。作るのは
 * 端末が受け取るときで、ここは印を付けるだけ)。コードの今の様子を返す (無ければ null)。
 *
 * アクセストークンで入った相手を断るのは呼ぶ側 (`/device` のアクション)
 */
export function approve(
  userCode: string,
  by: string,
  at = now(),
): CodeView | null {
  const row = codeRow(userCode);
  if (row === undefined) return null;
  const state = stateOf(row, at);
  if (state === "pending") {
    orm()
      .update(deviceCodes)
      .set({ approved_at: at, approved_by: by })
      .where(eq(deviceCodes.id, row.id))
      .run();
  }
  return {
    userCode: row.user_code,
    name: row.name,
    state: state === "pending" ? "approved" : state,
  };
}

/** 端末への答え (RFC 8628 の名前)。断る手順が無いので `access_denied` は返さない */
type PollError =
  "authorization_pending" | "slow_down" | "expired_token" | "invalid_grant";

/**
 * 端末が聞きに来た。許されていれば**ここでアクセストークンを作り**、1 度だけ返す。
 * 答えの名前は RFC 8628 のものに揃えてある (アプリの側で読み替えずに済むように)
 */
export function poll(
  deviceCode: string,
  at = now(),
): { token: string } | { error: PollError } {
  const row = orm()
    .select()
    .from(deviceCodes)
    .where(eq(deviceCodes.device_code_hash, sha256(deviceCode)))
    .get();
  if (row === undefined) return { error: "invalid_grant" };
  const state = stateOf(row, at);
  if (state === "consumed") return { error: "invalid_grant" };
  if (state === "expired") return { error: "expired_token" };

  const tooSoon =
    row.last_polled_at !== null &&
    at - row.last_polled_at < POLL_INTERVAL_MS - POLL_SLACK_MS;
  orm()
    .update(deviceCodes)
    .set({ last_polled_at: at })
    .where(eq(deviceCodes.id, row.id))
    .run();
  if (tooSoon) return { error: "slow_down" };
  if (state === "pending") return { error: "authorization_pending" };

  const token = `${TOKEN_PREFIX}${randomToken(32)}`;
  orm().transaction((tx) => {
    tx.insert(apiTokens)
      .values({
        name: row.name,
        token_hash: sha256(token),
        created_at: at,
        created_by: row.approved_by,
      })
      .run();
    tx.update(deviceCodes)
      .set({ consumed_at: at })
      .where(eq(deviceCodes.id, row.id))
      .run();
  });
  return { token };
}

interface TokenOwner {
  id: number;
  name: string;
}

/** `Authorization` の値から denpa のアクセストークンを取り出す。denpa のものでなければ null (ほかの Bearer は見ない) */
export function bearerToken(authorization: string | null): string | null {
  if (authorization === null) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  if (match === null || !match[1]?.startsWith(TOKEN_PREFIX)) return null;
  return match[1];
}

/** アクセストークンが有効なら持ち主。無効にした・発行していないものなら null */
export function verifyToken(token: string, at = now()): TokenOwner | null {
  const row = orm()
    .select({
      id: apiTokens.id,
      name: apiTokens.name,
      last_used_at: apiTokens.last_used_at,
    })
    .from(apiTokens)
    .where(
      and(
        eq(apiTokens.token_hash, sha256(token)),
        isNull(apiTokens.revoked_at),
      ),
    )
    .get();
  if (row === undefined) return null;
  touchToken(row, at);
  return { id: row.id, name: row.name };
}

/** 最後に使った時刻を書く (`TOUCH_INTERVAL_MS` に 1 度だけ)。書けなくても、有効なアクセストークンは通す */
function touchToken(
  row: { id: number; last_used_at: number | null },
  at: number,
): void {
  if (row.last_used_at !== null && at - row.last_used_at < TOUCH_INTERVAL_MS)
    return;
  tryWrite("[auth] アクセストークンを使った時刻", () =>
    orm()
      .update(apiTokens)
      .set({ last_used_at: at })
      .where(eq(apiTokens.id, row.id))
      .run(),
  );
}

/** アプリの WebView に入れる Cookie の名前 (`issueAppCookie`) */
export const APP_COOKIE = "denpa_app";
/**
 * アプリの Cookie が、使われないまま置かれたら切れるまで (ms)。**使われるたびに延ばす** (`verifyAppCookie`)。
 * ライブのデータ放送はアプリが WebView へ直に渡すので、WebView から denpa へのリクエストが何時間も無いことがある。
 * 開いたままの WebView で切らさないよう、ログインの控えの既定 (`OIDC_SESSION_TTL` の 30 日) と同じにする
 */
export const APP_COOKIE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * アクセストークン 1 本が同時に持てるアプリの Cookie。超えたら古いものから捨てる。
 * WebView の Cookie はアプリの中で 1 つで、アプリは WebView を作るたびに取り直して上書きする。
 * 作り直しが重なっても、前の値で出たリクエストが通るぶんだけ残す
 */
export const APP_COOKIES_PER_TOKEN = 3;

/**
 * **アクセストークンと引き換えに、アプリの WebView に入れる Cookie を出す** (`POST /api/device/web`)。
 * 値は 1 度だけ返し、DB には SHA-256 だけを持つ。`maxAge` は使われないまま置いたら切れるまでの秒
 */
export function issueAppCookie(
  tokenId: number,
  at = now(),
): { name: string; value: string; maxAge: number } {
  const value = randomToken(32);
  orm().transaction((tx) => {
    tx.insert(appCookies)
      .values({
        value_hash: sha256(value),
        token_id: tokenId,
        created_at: at,
        expires_at: at + APP_COOKIE_TTL_MS,
      })
      .run();
    const old = tx
      .select({ id: appCookies.id })
      .from(appCookies)
      .where(eq(appCookies.token_id, tokenId))
      .orderBy(desc(appCookies.created_at), desc(appCookies.id))
      .all()
      .slice(APP_COOKIES_PER_TOKEN)
      .map((row) => row.id);
    if (old.length > 0)
      tx.delete(appCookies).where(inArray(appCookies.id, old)).run();
  });
  return {
    name: APP_COOKIE,
    value,
    maxAge: Math.floor(APP_COOKIE_TTL_MS / 1000),
  };
}

/**
 * アプリの Cookie が有効なら、結んだアクセストークンの持ち主。切れた・発行していない・アクセストークンを取り消したものなら null。
 * 有効なら期限を延ばす (`TOUCH_INTERVAL_MS` に 1 度だけ書く)
 */
export function verifyAppCookie(value: string, at = now()): TokenOwner | null {
  const row = orm()
    .select({
      cookie: appCookies.id,
      expires_at: appCookies.expires_at,
      id: apiTokens.id,
      name: apiTokens.name,
      last_used_at: apiTokens.last_used_at,
    })
    .from(appCookies)
    .innerJoin(apiTokens, eq(apiTokens.id, appCookies.token_id))
    .where(
      and(
        eq(appCookies.value_hash, sha256(value)),
        gt(appCookies.expires_at, at),
        isNull(apiTokens.revoked_at),
      ),
    )
    .get();
  if (row === undefined) return null;
  if (at + APP_COOKIE_TTL_MS - row.expires_at >= TOUCH_INTERVAL_MS) {
    tryWrite("[auth] Cookie の期限", () =>
      orm()
        .update(appCookies)
        .set({ expires_at: at + APP_COOKIE_TTL_MS })
        .where(eq(appCookies.id, row.cookie))
        .run(),
    );
  }
  touchToken(row, at);
  return { id: row.id, name: row.name };
}

/** アクセストークンを無効にする (設定画面の「取消」と、アプリの「サーバーから外す」) */
export function revokeToken(id: number, at = now()): boolean {
  return (
    affected(
      orm()
        .update(apiTokens)
        .set({ revoked_at: at })
        .where(and(eq(apiTokens.id, id), isNull(apiTokens.revoked_at))),
    ) > 0
  );
}

/** 有効なアクセストークン。設定画面に並べる */
export function liveTokens() {
  return orm()
    .select({
      id: apiTokens.id,
      name: apiTokens.name,
      created_at: apiTokens.created_at,
      last_used_at: apiTokens.last_used_at,
    })
    .from(apiTokens)
    .where(isNull(apiTokens.revoked_at))
    .orderBy(apiTokens.created_at)
    .all();
}

/** 切れたペアリングコードとアプリの Cookie を片付ける。使い終えたコードも、切れたあとは要らない */
export function pruneDeviceAuth(at = now()): number {
  return (
    affected(orm().delete(deviceCodes).where(lte(deviceCodes.expires_at, at))) +
    affected(orm().delete(appCookies).where(lte(appCookies.expires_at, at)))
  );
}

/**
 * **アプリの Cookie で通すリクエストか。** 読むもの (GET・HEAD) と、データ放送の中継 (`/api/bml/`。双方向の送信と Hybridcast の起動の POST) だけ。
 *
 * WebView の中のページは放送の文書を動かす。文書は自前のエンジンの中で動き、ページのスクリプトにはならない (CSP。docs/stream.md) が、
 * それでも破られたときに録画を消す・予約する・設定を書き換えるところまで届かないよう、書き込みはデータ放送が使うものに絞る。
 * 当たらないリクエストは、効く Cookie で来たら hooks が 401 で断る (いつもの認証へ回すと、信頼するネットワークの中では接続元で通る)
 */
export function appCookieAllows(method: string, pathname: string): boolean {
  return (
    method === "GET" || method === "HEAD" || pathname.startsWith("/api/bml/")
  );
}

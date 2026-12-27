/**
 * OIDC (認可コードフロー + PKCE) でのログイン。
 *
 * **ライブラリを入れていません。** 使うエンドポイントは discovery・authorize・token・jwks の
 * 4 つだけで、どれも素の HTTP と WebCrypto で足ります。依存を増やすほうが、
 * 認証まわりで「中で何をしているか分からない」を抱えることになります。
 *
 * 相手は Entra ID を想定していますが、OIDC の標準しか使っていないので
 * Keycloak でも Google でも同じはずです (実際に確かめたのは Entra だけ)。
 *
 * **ここは「誰か」を確かめ、グループとロールでログインさせるかを決めます** (`allowed`)。
 * どのリクエストを通すかは `auth.ts` が決めます。
 */

import {
  array,
  either,
  type Infer,
  number,
  object,
  optional,
  read,
  record,
  string,
  unknown,
} from "../shape";
import { config } from "./config";

/** 有効かどうか。3 つ揃っていなければ、ログインできるのは TRUSTED_NETWORKS だけ (auth.ts) */
export function enabled(): boolean {
  return (
    config.oidcIssuer !== "" &&
    config.oidcClientId !== "" &&
    config.oidcClientSecret !== ""
  );
}

/** 相手のエンドポイントの一覧 (`/.well-known/openid-configuration`)。形式はここで確かめる (`shape.ts`) */
const DISCOVERY = object({
  issuer: string,
  authorization_endpoint: string,
  token_endpoint: string,
  jwks_uri: string,
});
type Discovery = Infer<typeof DISCOVERY>;

/**
 * 相手のエンドポイントの一覧。**一度読んだら覚えておきます。**
 *
 * 鍵の入れ替えと違ってエンドポイントの場所は動かないので、毎回取得する理由がありません。
 * 取れなかったときは覚えないので、次のログインでもう一度取得します。
 */
let discovered: Discovery | null = null;

/** 発行元へのリクエストを待つ上限 (ms)。届かない発行元を待ち続けると、`/login` と `/login/callback` が返らない */
const IDP_TIMEOUT = 10_000;

async function discover(): Promise<Discovery> {
  if (discovered !== null) return discovered;
  const url = `${config.oidcIssuer}/.well-known/openid-configuration`;
  const res = await fetch(url, { signal: AbortSignal.timeout(IDP_TIMEOUT) });
  if (!res.ok)
    throw new Error(`OIDC の設定を読めません (${res.status}) ${url}`);
  const doc = read(DISCOVERY, await res.json(), "OIDC の設定");
  /*
   * **返ってきた issuer が設定と同じでなければ使わない** (OpenID Connect Discovery 1.0 の 4.3)。
   * 違うものを受けると、別の発行元の鍵とエンドポイントでログインを通してしまう。
   * ID トークンの `iss` はこの値と比べる (`verify`)。
   * 末尾の `/` だけは除いて比べる。設定のほうも除いてあり (`config.ts`)、
   * Auth0 のように `/` で終わる issuer を返す相手もいるため
   */
  if (doc.issuer.replace(/\/+$/, "") !== config.oidcIssuer) {
    throw new Error(
      `OIDC の設定の issuer (${doc.issuer}) が OIDC_ISSUER (${config.oidcIssuer}) と一致しません`,
    );
  }
  discovered = doc;
  return discovered;
}

/** 試験用。覚えているものを捨てる */
export function forget(): void {
  discovered = null;
  keys.clear();
}

const encoder = new TextEncoder();

function base64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.from(value, "base64url"));
}

/** ID トークンの 1 節 (base64url の JSON) を開く */
function decodePart(value: string): unknown {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(value)));
}

/** 推測できない文字列。state・nonce・セッション ID に使う */
export function randomToken(bytes = 32): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** PKCE の code_challenge (code_verifier の SHA-256)。S256 しか使いません (plain は相手が受けても使わない) */
export async function challengeOf(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(verifier),
  );
  return base64Url(new Uint8Array(digest));
}

interface Pending {
  state: string;
  nonce: string;
  verifier: string;
  /** ログインし終わったら戻る先 */
  to: string;
}

/**
 * 戻る先。**自分のところの絶対パスだけ**受ける。
 *
 * そのまま使うと `?to=//evil.example` で外へ飛ばす踏み台になる
 * (`//` で始まる URL は「同じ scheme の別ホスト」を指す)。`/\` やタブの入ったものも、ブラウザは `//` と読むので、
 * URL として読んだ結果で見る
 */
export function safeReturn(to: string | null): string {
  if (to === null || !to.startsWith("/")) return "/";
  const here = "http://denpa.invalid";
  return URL.parse(to, here)?.origin === here ? to : "/";
}

/**
 * 戻ってくる先の URL。**Entra のアプリ登録に、名前ごとに 1 つずつ足しておくこと。**
 *
 * denpa は名前をいくつも持てる (外向けと家の中向けなど) ので、決め打ちにせず
 * 来たリクエストから組み立てる。**認可のときと引き換えのときで同じ値**を渡す
 * 必要があるので、両方ここから取る
 */
export function redirectUri(base: string): string {
  return `${base}/login/callback`;
}

/** 預けておいた途中の控えを読み直す。壊れていれば null (最初からやり直させる) */
export function readPending(raw: string | undefined): Pending | null {
  if (raw === undefined) return null;
  try {
    const value = JSON.parse(raw) as Partial<Pending>;
    const ok = (["state", "nonce", "verifier", "to"] as const).every(
      (key) => typeof value[key] === "string" && value[key] !== "",
    );
    return ok ? (value as Pending) : null;
  } catch {
    return null;
  }
}

/**
 * ログインできなかった理由を、人が読む画面として返す。
 * 何が起きたか読めないと、設定のどこが悪いのか追えない
 */
export function loginFailed(cause: unknown, status = 403): Response {
  const message = cause instanceof Error ? cause.message : String(cause);
  return new Response(`ログインできませんでした: ${message}`, {
    status,
    // 本文に URL で受け取った文 (`error_description`) が入るので、HTML として読ませない (`auth.denied` と同じ)
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff",
    },
  });
}

export async function start(
  redirectUri: string,
  to: string,
): Promise<{ url: string; pending: Pending }> {
  const doc = await discover();
  const pending: Pending = {
    state: randomToken(),
    nonce: randomToken(),
    verifier: randomToken(),
    to,
  };
  const params = new URLSearchParams({
    client_id: config.oidcClientId,
    response_type: "code",
    redirect_uri: redirectUri,
    // groups は openid だけで載る (アプリ登録側の設定次第)。profile は表示名のため
    scope: "openid profile",
    state: pending.state,
    nonce: pending.nonce,
    code_challenge: await challengeOf(pending.verifier),
    code_challenge_method: "S256",
  });
  return { url: `${doc.authorization_endpoint}?${params}`, pending };
}

/** トークンエンドポイントの答え。断られたときは `error_description` だけが来る */
const TOKEN = object({
  id_token: optional(string),
  error_description: optional(string),
});

/**
 * 受け取ったコードを ID トークンに換える。
 *
 * **秘密はここでしか使いません。** 本文に入れて (`client_secret_post`) 送ります。
 * Entra はどちらも受けますが、ヘッダに入れる方式は URL 符号化の解釈が実装で割れるので、
 * 迷いようのないほうにしてあります。
 */
async function exchange(
  code: string,
  redirectUri: string,
  verifier: string,
): Promise<string> {
  const doc = await discover();
  const res = await fetch(doc.token_endpoint, {
    method: "POST",
    signal: AbortSignal.timeout(IDP_TIMEOUT),
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: config.oidcClientId,
      client_secret: config.oidcClientSecret,
      code_verifier: verifier,
    }),
  });
  const body = read(
    TOKEN,
    await res.json().catch(() => ({})),
    "OIDC のトークンの応答",
  );
  if (!res.ok || body.id_token === undefined) {
    throw new Error(
      `トークンを取得できませんでした (${res.status}) ${body.error_description ?? ""}`.trim(),
    );
  }
  return body.id_token;
}

/** kid ごとの公開鍵。相手が鍵を入れ替えたときのために、見つからなければ取り直す */
const keys = new Map<string, CryptoKey>();

/** 署名の鍵の一覧 (`jwks_uri`)。鍵ごとの欄は下で確かめ、読めない鍵は飛ばす (RSA 以外の鍵が混じっても止めない) */
const JWKS = object({ keys: array(record(unknown)) });

async function publicKey(kid: string): Promise<CryptoKey> {
  const cached = keys.get(kid);
  if (cached !== undefined) return cached;

  const doc = await discover();
  const res = await fetch(doc.jwks_uri, {
    signal: AbortSignal.timeout(IDP_TIMEOUT),
  });
  if (!res.ok) throw new Error(`署名の鍵を取得できません (${res.status})`);
  const jwks = read(JWKS, await res.json(), "OIDC の署名の鍵");
  for (const { kid: name, kty, n, e } of jwks.keys) {
    if (
      typeof name !== "string" ||
      kty !== "RSA" ||
      typeof n !== "string" ||
      typeof e !== "string"
    )
      continue;
    try {
      keys.set(
        name,
        await crypto.subtle.importKey(
          "jwk",
          { kty, n, e, key_ops: ["verify"], ext: true },
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          true,
          ["verify"],
        ),
      );
    } catch {
      // 中身の読めない RSA の鍵も飛ばす。ほかの鍵でのログインを止めない
    }
  }
  const found = keys.get(kid);
  if (found === undefined)
    throw new Error(`ID トークンの鍵 (${kid}) が見つかりません`);
  return found;
}

/**
 * ID トークンの中身。**形式はここで確かめる** (`shape.ts`)。相手が入れてくる
 * ほかのクレームは捨てる (通すかどうかに使うのは下の分だけ)
 */
const CLAIMS = object({
  sub: string,
  name: optional(string),
  preferred_username: optional(string),
  email: optional(string),
  groups: optional(array(string)),
  roles: optional(array(string)),
  /** グループが多すぎて載せられなかったときに Entra が入れてくる印 */
  _claim_names: optional(record(string)),
  iss: string,
  aud: either(string, array(string)),
  exp: number,
  nbf: optional(number),
  nonce: optional(string),
});
type Claims = Infer<typeof CLAIMS>;

/** ヘッダのうち見るもの。署名方式と鍵の名前 */
const HEADER = object({ alg: optional(string), kid: optional(string) });

/** 時計のずれの許容 (秒)。RFC 7519 が「小さめに」と言っている程度 */
const SKEW = 60;

/**
 * ID トークンを開いて中身を確かめる。
 *
 * **署名まで見ます。** 認可コードフローでは TLS 越しに相手から直に受け取るので
 * 仕様上は省いてもよいことになっていますが (OIDC Core 3.1.3.7)、
 * 省いた実装は「トークンをどこから受け取ったか」に安全が乗ります。
 * WebCrypto で数行なので、乗せる理由がありません。
 */
export async function verify(
  token: string,
  nonce: string,
  at = Date.now(),
): Promise<Claims> {
  const parts = token.split(".");
  const [rawHeader, rawPayload, rawSignature] = parts;
  if (
    parts.length !== 3 ||
    rawHeader === undefined ||
    rawPayload === undefined ||
    rawSignature === undefined
  ) {
    throw new Error("ID トークンの形式が違います");
  }

  const header = read(HEADER, decodePart(rawHeader), "ID トークンのヘッダ");
  // alg は相手が決めるものだが、こちらが受けるのは RS256 だけ。
  // none を受けると署名を見ない抜け道ができてしまう
  if (header.alg !== "RS256")
    throw new Error(`対応していない署名方式です (${header.alg})`);
  if (typeof header.kid !== "string")
    throw new Error("ID トークンに鍵の名前がありません");

  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    await publicKey(header.kid),
    decodeBase64Url(rawSignature),
    encoder.encode(`${rawHeader}.${rawPayload}`),
  );
  if (!ok) throw new Error("ID トークンの署名が合いません");

  // 署名を見てから開く。形式の違いを言うのは、本物だと分かったものにだけ
  const claims = read(CLAIMS, decodePart(rawPayload), "ID トークン");
  const doc = await discover();
  if (claims.iss !== doc.issuer)
    throw new Error("ID トークンの発行元が違います");

  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audience.includes(config.oidcClientId))
    throw new Error("ID トークンの宛先が違います");

  const seconds = Math.floor(at / 1000);
  if (claims.exp + SKEW < seconds)
    throw new Error("ID トークンの期限が切れています");
  if (claims.nbf !== undefined && claims.nbf - SKEW > seconds) {
    throw new Error("ID トークンがまだ有効ではありません");
  }
  // 出したときの nonce と一致すること。これが「自分が始めたログイン」の証拠になる
  if (claims.nonce !== nonce)
    throw new Error("ID トークンの nonce が合いません");
  if (claims.sub === "") throw new Error("ID トークンに sub がありません");
  return claims;
}

/**
 * 通していい人か。**入っているグループか、割り当てられたロールで決めます**
 * (誰がログインしたかでは決めない)。
 *
 * `OIDC_GROUP` が空なら、入れた人は全員通します。
 */
export function allowed(
  claims: Claims,
): { ok: true } | { ok: false; reason: string } {
  if (config.oidcGroup === "") return { ok: true };

  /*
   * **`groups` と `roles` のどちらでもいい。** Entra のグループクレーム
   * (グループのオブジェクト ID) でもアプリロールでも、置いた名前が入っていれば通す
   */
  const held = [...(claims.groups ?? []), ...(claims.roles ?? [])];

  if (held.length === 0) {
    /*
     * **グループが多い人はここに来ます。** Entra はクレームが大きくなりすぎると
     * `groups` の代わりに `_claim_names` を入れ、Graph から取得するよう示す。
     * 黙って弾くと「なぜか自分だけ入れない」になるので、理由を出す
     */
    const overflow = claims._claim_names?.["groups"] !== undefined;
    return {
      ok: false,
      reason: overflow
        ? "グループが多すぎて ID トークンに載っていません (Entra の _claim_names)"
        : "ID トークンに groups も roles もありません (アプリ登録の groupMembershipClaims を有効にするか、アプリロールを割り当ててください)",
    };
  }
  if (!held.includes(config.oidcGroup)) {
    return {
      ok: false,
      reason: `${config.oidcGroup} のグループにもロールにも入っていません`,
    };
  }
  return { ok: true };
}

/**
 * 控えに残す名前。無ければ空文字 (誰であるかは `sub` が持っている)。
 * **画面には出しません。** 誰で入っているかで、できることは変わらないためです。
 */
export function displayName(claims: Claims): string {
  return claims.name ?? claims.preferred_username ?? claims.email ?? "";
}

/** 受け取ったコードを確かめ切って、中身を返す */
export async function complete(
  code: string,
  redirectUri: string,
  pending: Pending,
): Promise<{ subject: string; name: string }> {
  const token = await exchange(code, redirectUri, pending.verifier);
  const claims = await verify(token, pending.nonce);
  const verdict = allowed(claims);
  if (!verdict.ok) throw new Error(verdict.reason);
  return { subject: claims.sub, name: displayName(claims) };
}

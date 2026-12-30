import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { config } from "./config";
import {
  allowed,
  challengeOf,
  displayName,
  enabled,
  forget,
  safeReturn,
  verify,
} from "./oidc";

/*
 * **`config` を直に差し替える。** 環境変数を入れてから import する手は使えない。
 * `config` は読み込んだときに一度だけ環境変数を写し、import は試験の本文より先に動くので、
 * 本文で入れた環境変数は届かない
 */
const ISSUER = "https://login.example/tenant/v2.0";
const CLIENT_ID = "denpa-test-client";
const original = { ...config };

/** 署名に使う鍵。1 回作って使い回す (作るのがテストの中で一番重い) */
const pair = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
);
const KID = "test-key";

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
const encode = (value: object) =>
  b64url(new TextEncoder().encode(JSON.stringify(value)));

/** 相手が出す ID トークンを組み立てる。header を差し替えられるようにしてある */
async function idToken(claims: object, header: object = {}): Promise<string> {
  const head = encode({ alg: "RS256", kid: KID, typ: "JWT", ...header });
  const body = encode(claims);
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    pair.privateKey,
    new TextEncoder().encode(`${head}.${body}`),
  );
  return `${head}.${body}.${b64url(new Uint8Array(signature))}`;
}

const NOW = Date.UTC(2026, 7, 5, 0, 0, 0);
const base = {
  iss: ISSUER,
  aud: CLIENT_ID,
  sub: "user-1",
  name: "Ruk Doe",
  nonce: "nonce-1",
  exp: Math.floor(NOW / 1000) + 3600,
};

const realFetch = globalThis.fetch;
beforeEach(async () => {
  forget();
  config.oidcIssuer = ISSUER;
  config.oidcClientId = CLIENT_ID;
  config.oidcClientSecret = "shhh";
  config.oidcGroup = "admins";
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/.well-known/openid-configuration")) {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        jwks_uri: `${ISSUER}/keys`,
      });
    }
    if (url.endsWith("/keys"))
      return Response.json({ keys: [{ ...jwk, kid: KID }] });
    throw new Error(`呼ばれるはずのないエンドポイント: ${url}`);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  Object.assign(config, original);
  forget();
});

describe("設定してあるか", () => {
  test("3 つ揃っていれば有効", () => {
    expect(enabled()).toBe(true);
  });
});

/*
 * **PKCE。** code_verifier そのものは送らず、SHA-256 を送ってから後で突き合わせる。
 * RFC 7636 の付録 A に載っている値で確かめる
 */
describe("PKCE の code_challenge", () => {
  test("RFC 7636 の例と一致する", async () => {
    expect(
      await challengeOf("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
    ).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
});

describe("ID トークンを確かめる", () => {
  test("正しいものは中身が読める", async () => {
    const claims = await verify(await idToken(base), "nonce-1", NOW);
    expect(claims.sub).toBe("user-1");
    expect(displayName(claims)).toBe("Ruk Doe");
  });

  test("RSA 以外の鍵や読めない鍵が混じっていても、名指しの鍵で確かめる", async () => {
    const answer = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (!String(input).endsWith("/keys")) return answer(input);
      const { keys } = (await (await answer(input)).json()) as {
        keys: unknown[];
      };
      return Response.json({
        keys: [
          { kty: "EC", kid: "ec-1", crv: "P-256", x: "AA", y: "AA" },
          { kty: "RSA", kid: 7 },
          ...keys,
        ],
      });
    }) as typeof fetch;
    const claims = await verify(await idToken(base), "nonce-1", NOW);
    expect(claims.sub).toBe("user-1");
  });

  /*
   * **nonce が「自分が始めたログイン」の証拠。** ここを見ないと、他所で発行された
   * 同じ相手のトークンを貼られたときに通してしまう
   */
  test("nonce が違えば通さない", async () => {
    await expect(verify(await idToken(base), "べつの", NOW)).rejects.toThrow(
      "nonce",
    );
  });

  test("宛先が自分でなければ通さない", async () => {
    // 同じ Entra で発行された、別のアプリ向けのトークン
    await expect(
      verify(await idToken({ ...base, aud: "someone-else" }), "nonce-1", NOW),
    ).rejects.toThrow("宛先");
  });

  test("発行元が違えば通さない", async () => {
    await expect(
      verify(
        await idToken({ ...base, iss: "https://evil.example" }),
        "nonce-1",
        NOW,
      ),
    ).rejects.toThrow("発行元");
  });

  /*
   * **discovery の issuer が設定と違えば、その設定を使わない** (OpenID Connect Discovery 1.0 の 4.3)。
   * 使うと、別の発行元の鍵で署名したトークンが、その発行元の `iss` のまま通る
   */
  test("discovery の issuer が設定と違えば通さない", async () => {
    const answer = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const res = await answer(input);
      if (!String(input).endsWith("/.well-known/openid-configuration"))
        return res;
      return Response.json({
        ...((await res.json()) as object),
        issuer: "https://evil.example",
      });
    }) as typeof fetch;
    await expect(
      verify(
        await idToken({ ...base, iss: "https://evil.example" }),
        "nonce-1",
        NOW,
      ),
    ).rejects.toThrow("issuer");
  });

  test("discovery の issuer の末尾の / は除いて比べる", async () => {
    const answer = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const res = await answer(input);
      if (!String(input).endsWith("/.well-known/openid-configuration"))
        return res;
      return Response.json({
        ...((await res.json()) as object),
        issuer: `${ISSUER}/`,
      });
    }) as typeof fetch;
    const claims = await verify(
      await idToken({ ...base, iss: `${ISSUER}/` }),
      "nonce-1",
      NOW,
    );
    expect(claims.sub).toBe("user-1");
  });

  test("期限が切れていれば通さない", async () => {
    const expired = { ...base, exp: Math.floor(NOW / 1000) - 3600 };
    await expect(
      verify(await idToken(expired), "nonce-1", NOW),
    ).rejects.toThrow("期限");
  });

  test("少しの時計のずれは許す", async () => {
    // 30 秒前に切れたもの。ここで弾くと、時計が合っていない端末から入れなくなる
    const justExpired = { ...base, exp: Math.floor(NOW / 1000) - 30 };
    expect((await verify(await idToken(justExpired), "nonce-1", NOW)).sub).toBe(
      "user-1",
    );
  });

  test("署名が合わなければ通さない", async () => {
    const token = await idToken(base);
    // 本文だけ差し替える。署名は元のまま
    const [head, , signature] = token.split(".");
    const forged = `${head}.${encode({ ...base, sub: "someone-else" })}.${signature}`;
    await expect(verify(forged, "nonce-1", NOW)).rejects.toThrow("署名");
  });

  /*
   * **`alg: none` を受けない。** 受けると「署名を見ない抜け道」ができ、
   * 中身を好きに書いたトークンが通る。JWT の実装が繰り返し踏んでいる穴
   */
  test("RS256 以外は受けない", async () => {
    const head = encode({ alg: "none", kid: KID });
    await expect(
      verify(`${head}.${encode(base)}.`, "nonce-1", NOW),
    ).rejects.toThrow("署名方式");
  });

  test("形式が違えば通さない", async () => {
    await expect(
      verify("これはトークンではない", "nonce-1", NOW),
    ).rejects.toThrow("形式");
  });
});

/*
 * **通すかどうかはグループかロールで決める。** 誰がログインしたかでは決めない。
 * 人が増えたときに denpa 側を触らなくて済む
 */
describe("通していい人か", () => {
  test("入っていれば通す", () => {
    expect(allowed({ ...base, groups: ["others", "admins"] })).toEqual({
      ok: true,
    });
  });

  test("入っていなければ断る", () => {
    const verdict = allowed({ ...base, groups: ["others"] });
    expect(verdict.ok).toBe(false);
    expect(verdict.ok === false && verdict.reason).toContain("admins");
  });

  /*
   * グループクレームからアプリロールへ移している最中なので、`roles` だけでも通す。
   * 片方ずつしか来なくても、切り替えの途中で誰も入れなくならないように
   */
  test("roles に入っていれば通す", () => {
    expect(allowed({ ...base, roles: ["others", "admins"] })).toEqual({
      ok: true,
    });
  });

  test("roles に入っていなければ断る", () => {
    const verdict = allowed({ ...base, roles: ["others"] });
    expect(verdict.ok).toBe(false);
    expect(verdict.ok === false && verdict.reason).toContain("admins");
  });

  test("groups に無くても roles にあれば通す", () => {
    expect(allowed({ ...base, groups: ["others"], roles: ["admins"] })).toEqual(
      { ok: true },
    );
  });

  test("どちらにも無ければ断る", () => {
    const verdict = allowed({ ...base, groups: ["others"], roles: ["guests"] });
    expect(verdict.ok).toBe(false);
    expect(verdict.ok === false && verdict.reason).toContain("admins");
  });

  test("groups も roles も無いときは、設定のどこを直すか出す", () => {
    // アプリ登録で groupMembershipClaims を有効にせず、ロールも割り当てていないとこうなる
    const verdict = allowed(base);
    expect(verdict.ok).toBe(false);
    expect(verdict.ok === false && verdict.reason).toContain(
      "groupMembershipClaims",
    );
    expect(verdict.ok === false && verdict.reason).toContain("ロール");
  });

  /*
   * グループが多い人はクレームに載らず、代わりに `_claim_names` が来る。
   * 「入っていない」と同じ扱いで黙って弾くと、なぜか自分だけ入れない状態になる
   */
  test("多すぎて載らなかったときは、そうと分かる理由を出す", () => {
    const verdict = allowed({ ...base, _claim_names: { groups: "src1" } });
    expect(verdict.ok).toBe(false);
    expect(verdict.ok === false && verdict.reason).toContain("多すぎて");
  });

  test("多すぎて載らず、ほかのロールだけがあるときも、同じ理由を出す", () => {
    const verdict = allowed({
      ...base,
      roles: ["guests"],
      _claim_names: { groups: "src1" },
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.ok === false && verdict.reason).toContain("多すぎて");
  });

  // groups が載らなくても roles で通るなら、_claim_names は関係ない
  test("多すぎて載らなくても、roles にあれば通す", () => {
    expect(
      allowed({ ...base, roles: ["admins"], _claim_names: { groups: "src1" } }),
    ).toEqual({
      ok: true,
    });
  });
});

describe("控えに残す名前", () => {
  test("name が無ければ別の名乗りを使う", () => {
    const { name: _name, ...nameless } = base;
    expect(
      displayName({ ...nameless, preferred_username: "ruk@example" }),
    ).toBe("ruk@example");
    expect(displayName(nameless)).toBe("");
  });
});

test("ログインのあとに戻る先は、自分のところの絶対パスだけ", () => {
  for (const path of ["/", "/watch/3?t=10#a", "/a//b"])
    expect(safeReturn(path)).toBe(path);
  // `/\` とタブの入った `//` も、ブラウザは別のホストと読む
  for (const path of [
    null,
    "watch",
    "https://evil.example/",
    "//evil.example",
    "/\\evil.example",
    "/\t/evil.example",
  ])
    expect(safeReturn(path)).toBe("/");
});

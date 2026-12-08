import { type Actions, fail } from "@sveltejs/kit";

import { tokenRefusal } from "#lib/server/auth.js";
import { deleteEewSecret, eewState, issueEewSecret } from "#lib/server/eew.js";
import { publicBase } from "#lib/server/paths.js";

/** Home Assistant の Ingress の下で開いているときの断り。接頭辞が毎回変わり、HA のログインも要るので URL を出さない */
const INGRESS =
  "LAN のアドレスか、Ingress を通らない名前で開き直してから発行してください";

/** Home Assistant の Ingress の下か (`X-Ingress-Path` が来ている) */
function underIngress(headers: Headers): boolean {
  return headers.get("x-ingress-path") !== null;
}

/** 緊急地震速報を受ける URL を発行してあるか・最後に受けた時刻・Ingress の下か (`server/eew.ts`) */
export function load(request: Request) {
  return {
    eew: { ...eewState(), ingress: underIngress(request.headers) },
  };
}

/**
 * 発行・再発行して、URL を 1 度だけ返す (`eewUrl`)。持つのはハッシュだけなので、あとから見返せない。
 * URL はほかの画面の URL と同じく、リバースプロキシの接頭辞を含めて作る (`publicBase`)
 */
function issue(
  url: URL,
  request: Request,
  locals: { token?: number },
  again: boolean,
) {
  const refused = tokenRefusal(locals);
  if (refused !== null) return fail(403, { message: refused });
  // 古いタブに残った「発行」で、2 回押しを通らずに今の URL を効かなくしない
  if (!again && eewState().issued)
    return fail(409, {
      message: "もう発行してあります。作り直すときは「再発行」を押してください",
    });
  if (underIngress(request.headers)) return fail(400, { message: INGRESS });
  const secret = issueEewSecret();
  return {
    success: true as const,
    eewUrl: `${publicBase(url, request.headers)}/api/eew/${secret}`,
  };
}

/**
 * **どれもアクセストークン (テレビのアプリ) では断る** (403。`tokenRefusal`)。端末に渡した資格で秘密を手に入れさせない。
 * 再発行と削除は画面で 2 回押させる (押し間違えると、気付くまで警報が届かない)
 */
export const actions = {
  issueEew: ({ url, request, locals }) => issue(url, request, locals, false),
  reissueEew: ({ url, request, locals }) => issue(url, request, locals, true),
  deleteEew: ({ locals }) => {
    const refused = tokenRefusal(locals);
    if (refused !== null) return fail(403, { message: refused });
    deleteEewSecret();
    return { success: true, eewDeleted: true };
  },
} satisfies Actions;

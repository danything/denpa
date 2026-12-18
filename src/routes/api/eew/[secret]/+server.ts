import { error } from "@sveltejs/kit";

import {
  EEW_BODY_LIMIT,
  eewSecretMatches,
  receiveEew,
} from "#lib/server/eew.js";

import type { RequestHandler } from "./$types";

/**
 * **sonae から緊急地震速報を受ける** (docs/api.md の「緊急地震速報を受ける」)。認証の前に通すパス (`auth.ts` の `OPEN_PATHS`) で、
 * 許可証は URL の秘密だけ (`eew.ts`)。
 *
 * - **秘密を確かめてから本文を読む。** 合わなければ、本文の大きさに関わらず無いページと同じ 404 を返す。発行してあるかを外から見分けさせない
 * - 本文は 16 KB まで (超えたら 413)。`BODY_SIZE_LIMIT` を超える本文は、ここに来る前に adapter-bun が断る
 * - 形式に合わない本文は 400、読めたら 204 (`event` が無いもの・切り替えないものも)
 * - URL を書いたログを出さない (秘密がログに残る)。失敗の記録は `[eew]` と理由だけにする
 */
export const POST: RequestHandler = async ({ params, request }) => {
  if (!eewSecretMatches(params.secret)) error(404, "Not Found");

  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > EEW_BODY_LIMIT) return tooLarge();
  const text = await readLimited(request, EEW_BODY_LIMIT);
  if (text === null) return tooLarge();

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    console.warn("[eew] 本文を JSON として読めませんでした");
    return Response.json(
      { error: "本文を JSON として読めません" },
      { status: 400 },
    );
  }
  const outcome = receiveEew(body);
  if (outcome.status === 400) {
    console.warn(`[eew] ${outcome.message}`);
    return Response.json({ error: outcome.message }, { status: 400 });
  }
  return new Response(null, { status: 204 });
};

function tooLarge(): Response {
  return Response.json(
    { error: `本文が ${EEW_BODY_LIMIT / 1024} KB を超えています` },
    { status: 413 },
  );
}

/** 本文を `limit` バイトまで読む。超えたら null (`Content-Length` を付けずに送られても止める) */
async function readLimited(
  request: Request,
  limit: number,
): Promise<string | null> {
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

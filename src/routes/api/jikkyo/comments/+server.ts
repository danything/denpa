import { error, json } from "@sveltejs/kit";

import { readPostStyle } from "#lib/jikkyo/command.js";
import type { PostResult } from "#lib/jikkyo/post.js";
import { refusal } from "#lib/jikkyo/post.js";

import { postHub } from "../post.server";
import { readBody } from "../request.server";
import type { RequestHandler } from "./$types";

/**
 * **実況に書き込む** (denpa-hub の独自コメント。hub が NX-Jikkyo にも書く。docs/api.md)。
 * 本文は `{"channel":"jk1","text":"…","style":{"color":"white","position":"naka","size":"medium"}}`。いつも匿名 (184)。
 * 本文の決まりは `post.ts` の `refusal` (違えば 400)。返すのは `{"result":"sent","id":"…"}` か `{"result":"rejected"|"wait"|"closed"|"unknown"}`。
 *
 * 書いた人の ID は、ログインの subject (OIDC・アクセストークン) から、無ければ端末の Cookie (`denpa_jikkyo`) から作る (`post.server.ts`・`jikkyo-hub.ts`)
 */
export const POST: RequestHandler = async (event) => {
  const body = await readBody(event);
  const text = typeof body["text"] === "string" ? body["text"] : "";
  const refused = refusal(text);
  if (refused !== null)
    error(400, refused === "" ? "本文がありません" : refused);
  const style = readPostStyle(JSON.stringify(body["style"] ?? {}));

  let res: Response;
  try {
    res = await postHub(event, body.channel, text.trim(), style);
  } catch {
    return json({ result: "unknown" satisfies PostResult });
  }
  const reply = (await res.json().catch(() => null)) as {
    id?: unknown;
    error?: unknown;
  } | null;
  if (res.ok && typeof reply?.id === "string")
    return json({ result: "sent" satisfies PostResult, id: reply.id });
  const result: PostResult =
    reply?.error === "wait"
      ? "wait"
      : reply?.error === "rejected" || reply?.error === "blocked"
        ? "rejected"
        : reply?.error === "unknown_channel"
          ? "closed"
          : "unknown";
  return json({ result });
};

import { error, json } from "@sveltejs/kit";

import { readPostStyle } from "#lib/jikkyo/command.js";
import { refusal } from "#lib/jikkyo/post.js";
import { niconicoLive } from "#lib/server/niconico-live.js";

import { postHub } from "../../post.server";
import { readBody } from "../../request.server";
import type { RequestHandler } from "./$types";

/**
 * **公式の実況に書き込む** (ニコニコと連携しているとき。docs/api.md)。
 * 本文は `{"channel":"jk1","text":"…","style":{"color":"white","position":"naka","size":"medium"}}`。
 * いつも匿名 (184)。本文の決まりは denpa-hub に書くときと同じ (`post.ts` の `refusal`。違えば 400)。
 * 書けたら、録画で流せるように denpa-hub にも送る (hub は過去ログでだけ返す)。
 * 返すのは `{"result":"sent"|"unknown"|"not-on-air"|"rejected"|"closed"|"unlinked"|"wait"}`
 */
export const POST: RequestHandler = async (event) => {
  const body = await readBody(event);
  const text = typeof body["text"] === "string" ? body["text"] : "";
  const refused = refusal(text);
  if (refused !== null)
    error(400, refused === "" ? "本文がありません" : refused);
  const style = readPostStyle(JSON.stringify(body["style"] ?? {}));
  const result = await niconicoLive.post(body.channel, text.trim(), style);
  // 公式のコメントは録画のために保存できないので、書けたものは hub にも送る。待たず、送れなくても書き込みの結果は変えない
  if (result === "sent")
    void postHub(event, body.channel, text.trim(), style, true)
      .then(async (res) => {
        await res.body?.cancel();
        if (!res.ok)
          console.warn(
            `[jikkyo] 公式に書いたものを hub に保存できませんでした: HTTP ${res.status}`,
          );
      })
      .catch((failure: unknown) =>
        console.warn(
          `[jikkyo] 公式に書いたものを hub に保存できませんでした: ${failure instanceof Error ? failure.message : String(failure)}`,
        ),
      );
  return json({ result });
};

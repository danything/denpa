import { json } from "@sveltejs/kit";

import { chooseTransferStorage } from "#lib/server/transfer-storage.js";

import { failure, migrating, refuse } from "../guard.server";
import type { RequestHandler } from "./$types";

/**
 * **録画をコピーせずに使う保存先を選ぶ** (`{ volume }` か、Windows だけ `{ unc }`。`{ volume: "default" }` で選ぶ前に戻す)。
 * 選んだ場所は取り込みの作業フォルダ (`transfer/storage.json`) にだけ書き、置き場を確かめ直した結果を返す。
 * `library.json` を書くのは、取り込んだあとの起動の最初 (`transfer.swapAtBoot`)。
 * 選べるのは、確かめ終えたまだ使っていない denpa だけ (`transfer.storageRefusal`)
 */
export const POST: RequestHandler = async (event) => {
  const refused = refuse(event) ?? migrating();
  if (refused !== null) return refused;
  const choice = readChoice(
    (await event.request.json().catch(() => null)) as unknown,
  );
  if (choice === null)
    return json(
      { message: "volume か unc のどちらか 1 つを文字列で送ってください" },
      { status: 400 },
    );
  try {
    return json(await chooseTransferStorage(choice));
  } catch (error) {
    return failure(error);
  }
};

/** 本文を読む。`volume` か `unc` のどちらか 1 つだけが文字列であるものを受ける。形が違えば null */
function readChoice(
  body: unknown,
): { volume: string } | { unc: string } | null {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    return null;
  const { volume, unc } = body as Record<string, unknown>;
  if (typeof volume === "string" && unc === undefined) return { volume };
  if (typeof unc === "string" && volume === undefined) return { unc };
  return null;
}

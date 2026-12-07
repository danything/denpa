import { json } from "@sveltejs/kit";

import { chooseTransferStorage } from "#lib/server/transfer-storage.js";

import { failure, migrating, refuse } from "../guard.server";

/**
 * **録画をコピーせずに使う保存先を選ぶ** (`{ volume }` か、Windows だけ `{ unc }`。`{ volume: "default" }` で選ぶ前に戻す)。
 * 選んだ場所は取り込みの作業フォルダ (`transfer/storage.json`) にだけ書き、置き場を確かめ直した結果を返す。
 * `library.json` を書くのは、取り込んだあとの起動の最初 (`transfer.swapAtBoot`)。
 * 選べるのは、確かめ終えたまだ使っていない denpa だけ (`transfer.storageRefusal`)
 */
export async function POST(event) {
  const refused = refuse(event) ?? migrating();
  if (refused !== null) return refused;
  try {
    const body = (await event.request.json().catch(() => ({}))) as {
      volume?: unknown;
      unc?: unknown;
    };
    return json(await chooseTransferStorage(body));
  } catch (error) {
    return failure(error);
  }
}

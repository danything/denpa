import { error, json } from "@sveltejs/kit";

import { tokenRefusal } from "#lib/server/auth.js";
import { volumeViews } from "#lib/server/storage-check.js";
import { listVolumes } from "#lib/server/storage-volumes.js";
import { choosable } from "#lib/server/storage.js";

import type { RequestHandler } from "./$types";

/**
 * 保存先に選べるボリュームの一覧 (設定の「録画」の「保存先」の「変更」)。**ボリュームだけを返し、フォルダの中身は返さない。**
 * テレビのアプリのアクセストークンでは断る (保存先を変えるのはブラウザからだけ)
 */
export const GET: RequestHandler = async ({ locals }) => {
  const refused = tokenRefusal(locals);
  if (refused !== null) error(403, refused);
  if (!choosable()) error(404, "この denpa では保存先を選べません");
  return json(await volumeViews(await listVolumes()));
};

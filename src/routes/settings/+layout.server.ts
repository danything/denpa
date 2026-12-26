import { generatedStatus } from "#lib/server/generated-captions.js";

import type { LayoutServerLoad } from "./$types";

/** 「字幕」の節を出すか。動かせない機械では画面が節を出さないので、一覧からも外す (`+layout.svelte` の `groups`) */
export const load = (() => ({
  captionsSection: generatedStatus() !== null,
})) satisfies LayoutServerLoad;

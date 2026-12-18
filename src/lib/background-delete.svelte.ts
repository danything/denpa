import { deserialize } from "$app/forms";
import { invalidateAll } from "$app/navigation";
import { resolve } from "$app/paths";
import { SvelteSet } from "svelte/reactivity";

import type { Notice } from "#lib/components/Toasts.svelte";
import { offline, removeLocal } from "#lib/offline.svelte.js";

/**
 * **観る画面から消した録画は、一覧へ戻ってから裏で消す。** 観る画面で消すと決めたら、もう観るものは無いので
 * サーバの返事を待たせない。消している間は一覧のその行の削除ボタンを回す (`deleting`)。
 * 一覧の行で消したときと同じく、消せたら端末のコピーも片付ける
 */
export const backgroundDelete = $state<{
  /** 消している最中の録画の ID */
  deleting: SvelteSet<number>;
  /** 断られた理由。出すのは一覧 (`+page.svelte`)。閉じたら null に戻す */
  refused: Notice | null;
}>({ deleting: new SvelteSet(), refused: null });

/** 一覧の削除 (`/?/delete`) をそのまま呼ぶ。断られたら (録画中・保存先に繋がっていない) 行を元に戻して理由を出す */
export async function deleteInBackground(id: number): Promise<void> {
  backgroundDelete.deleting.add(id);
  const body = new FormData();
  body.set("id", String(id));
  let refused: string | null = null;
  try {
    const response = await fetch(`${resolve("/")}?/delete`, {
      method: "POST",
      body,
      headers: { "x-sveltekit-action": "true" },
    });
    const result = deserialize(await response.text());
    if (result.type === "success") {
      if (offline.entries[id] !== undefined) void removeLocal(id);
    } else if (result.type === "failure") {
      const message: unknown = result.data?.["message"];
      refused = typeof message === "string" ? message : "削除できませんでした";
    } else refused = "削除できませんでした";
  } catch {
    refused = "サーバに繋がらないため削除できませんでした";
  }
  // 消えた行を一覧から外してから回すのを止める (止めてから外すと、一瞬ふつうの行に戻って見える)
  await invalidateAll();
  backgroundDelete.deleting.delete(id);
  if (refused !== null)
    backgroundDelete.refused = {
      key: `background-delete-${id}-${Date.now()}`,
      kind: "error",
      text: refused,
    };
}

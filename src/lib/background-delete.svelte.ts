import { deserialize } from "$app/forms";
import { refreshAll } from "$app/navigation";
import { resolve } from "$app/paths";
import { page } from "$app/state";
import { SvelteSet } from "svelte/reactivity";

import type { Notice } from "#lib/components/Toasts.svelte";
import { offline, removeLocal } from "#lib/offline.svelte.js";

/**
 * **観る画面から消した録画は、一覧へ戻ってから裏で消す。** 観る画面で消すと決めたら、もう観るものは無いので
 * サーバの返事を待たせない。消している間は一覧のその行の削除ボタンを回す (`deleting`)。
 * 一覧の行で消したときと同じく、消せたら端末のコピーも片付ける。
 *
 * 断られた理由は一覧にだけ出す (`+page.svelte`)。押したらすぐ一覧へ戻るので、たいていはそこで出る。
 * 先に別の画面へ移ったときは、次に一覧を開いたときに出る。続けて断られたら新しい理由だけを出す
 */
export const backgroundDelete = $state<{
  /** 消している最中の録画の ID */
  deleting: SvelteSet<number>;
  /** 断られた理由。閉じたら null に戻す */
  refused: Notice | null;
}>({ deleting: new SvelteSet(), refused: null });

/** 一覧の削除 (`/?/delete`) を呼んで、断られた理由を返す (消せたら null) */
async function requestDelete(id: number): Promise<string | null> {
  const body = new FormData();
  body.set("id", String(id));
  let response: Response;
  try {
    response = await fetch(`${resolve("/")}?/delete`, {
      method: "POST",
      body,
      // 一覧へ戻った直後にタブやアプリを閉じても送り終える
      keepalive: true,
      headers: { accept: "application/json", "x-sveltekit-action": "true" },
    });
  } catch {
    return "サーバに繋がらないため削除できませんでした";
  }
  try {
    const result = deserialize(await response.text());
    if (result.type === "success") return null;
    if (result.type === "failure") {
      const message: unknown = result.data?.["message"];
      if (typeof message === "string") return message;
    }
  } catch {
    // 前段のプロキシが HTML のエラーを返したときなど。下の文言にする
  }
  return "削除できませんでした";
}

/**
 * 裏で消す。`navigation` は一覧へ移る遷移 (`goto`)。
 * **読み直すのは遷移が終わってから。** 重ねると、移る前の観る画面を読み直して消えた録画のエラー画面が一瞬出たり、
 * 消す前に読んだ一覧が残って、消えたはずの行がふつうの行に戻って見えたりする
 */
export async function deleteInBackground(
  id: number,
  navigation: Promise<void>,
): Promise<void> {
  // 一覧へ移り終わるまでは 2 回目も押せる。走っている削除に重ねない
  if (backgroundDelete.deleting.has(id)) return;
  backgroundDelete.deleting.add(id);
  const [refused] = await Promise.all([
    requestDelete(id),
    navigation.catch(() => undefined),
  ]);
  if (refused === null && offline.entries[id] !== undefined)
    void removeLocal(id);
  if (refused !== null)
    backgroundDelete.refused = {
      key: `background-delete-${id}-${Date.now()}`,
      kind: "error",
      text: refused,
    };
  // 消えた行を一覧から外してから回すのを止める (止めてから外すと、一瞬ふつうの行に戻って見える)。
  // 一覧の外にいるなら読み直さない (一覧は開いたときに読む)。
  // goto が失敗して観る画面に残ったときもここ。理由は次に一覧を開いたときに出る
  try {
    if (page.route.id === "/") await refreshAll();
  } catch {
    // 読み直せなくても、一覧は録画の通知 (`liveUpdates` の recordings) でもう一度読み直す
  } finally {
    backgroundDelete.deleting.delete(id);
  }
}

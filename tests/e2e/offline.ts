import type { Page } from "@playwright/test";

/** 端末に保存した録画 `id` の中身。IndexedDB の塊をつないで返す (`offline-db.ts`) */
export async function saved(page: Page, id: number): Promise<number[]> {
  return page.evaluate(async (id) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("denpa-offline");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const rows = await new Promise<{ blob: Blob }[]>((resolve, reject) => {
      const req = db
        .transaction("parts")
        .objectStore("parts")
        .getAll(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.close();
    const whole = await new Blob(rows.map((r) => r.blob)).arrayBuffer();
    return [...new Uint8Array(whole)];
  }, id);
}

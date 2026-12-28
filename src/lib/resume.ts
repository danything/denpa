import { resolve } from "$app/paths";

import { forgetResume, rememberResume, renewResume } from "./offline.svelte";
import type { PlayAxis } from "./ts/playback";

/**
 * どこまで観たかをサーバへ (`POST /api/recordings/<id>/resume`)。
 * **観る画面と追っかけで同じ扱いにする**。別々に書いていた頃は、
 * 追っかけに `sendBeacon` もオフラインの控えも無く、閉じ際の位置が落ちえた。
 *
 * - 出ていく間際 (`leaving`) は `sendBeacon` で送る。画面を閉じたあとの
 *   `fetch` はブラウザに捨てられることがあり、**最後に観たところがいちばん要る**
 * - 繋がっていないときに出ていくなら、送らずに端末に覚える。`sendBeacon` は届かなくても分からない
 * - 端末に覚えた前の位置が残っていれば、閉じ際の位置に書き直す。残すと、次に開いたときの `flush` が古い位置を送り、続きが戻る
 * - 届かなければ端末に覚えて、オンライン復帰時にまとめて送る
 *   (`offline.svelte.ts` の resume の控え)。次に届いたら、覚えたものは捨てる
 * - 位置は観ているものの物差し (`axis`) で送る。サーバが元の TS の物差しに直して覚える
 */
export function keepResume(
  id: number,
  at: number,
  length: number,
  /** 観ているものの物差し。分からなければ undefined (サーバが観る画面と同じ決め方をする) */
  axis: PlayAxis | undefined,
  leaving = false,
): void {
  const body = JSON.stringify({ at, length, source: axis });
  if (leaving && !navigator.onLine) {
    void rememberResume(id, at, length, axis).catch(() => undefined);
    return;
  }
  const url = resolve(`api/recordings/${id}/resume`);
  if (leaving && navigator.sendBeacon !== undefined) {
    navigator.sendBeacon(url, new Blob([body], { type: "application/json" }));
    void renewResume(id, at, length, axis).catch(() => undefined);
    return;
  }
  void fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    keepalive: true,
  })
    .then(
      (res) => (res.ok ? forgetResume(id) : undefined),
      // オフラインで観ている。位置は端末に覚えて、復帰時にまとめて送る
      () => rememberResume(id, at, length, axis),
    )
    // IndexedDB を使えない。位置は次の 15 秒でまた送る
    .catch(() => undefined);
}

/** どこまで観たかを書き送る間隔 (ms) */
const RESUME_EVERY = 15_000;

/**
 * 観ている間、`send` を 15 秒おきと閉じ際 (`pagehide`。`unload` はスマホで来ないことがある) に呼ぶ。
 * 閉じ際の 1 回が無いと最後の十数秒が落ちる。返す関数は後始末で、呼ぶと閉じ際の 1 回も送る
 */
export function keepResuming(send: (leaving: boolean) => void): () => void {
  const onLeave = () => send(true);
  window.addEventListener("pagehide", onLeave);
  const timer = setInterval(() => send(false), RESUME_EVERY);
  return () => {
    clearInterval(timer);
    window.removeEventListener("pagehide", onLeave);
    send(true);
  };
}

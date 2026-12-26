/**
 * サーバ側で起きた変化をブラウザへ push するための小さな仕組み。画面が数秒おきに
 * 読み直すやり方では、サーバ側で起きた変化 (待機中のジョブが動き出した等) を伝えられない。
 *
 * WebSocket ではなく SSE を使う。伝えたいのはサーバ→ブラウザの一方向だけで、
 * SSE なら普通の HTTP なので逆プロキシも SvelteKit もそのまま通る
 * (WebSocket は入口の `server.js` でしか受けられない。`ws.ts`)。
 */

import type { YieldedRecording } from "#lib/live.js";

export type DenpaEvent =
  | "recordings"
  | "reservations"
  | "migrate"
  | "import"
  | "scan"
  | "services"
  /** 番組表が増えた・書き換わった。書くたびに飛ぶ (取得している間は読めたぶんを 30 秒ごとに書く。`epg-collect.collectChannel`) */
  | "programs"
  /** 局ロゴを取得している最中の進み具合。1 チャンネルに数分かかる */
  | "logos"
  | "tuners"
  /**
   * エンコードの進み具合。**中身 (`EncodeProgress`) も運ぶ。** 数秒おきに
   * 飛ぶので、そのたびにページ全体を読み直させない。画面は該当行の
   * 数字だけを書き換える (`encode-live.svelte.ts`)
   */
  | "encode"
  /**
   * **ライブがチューナーを録画に譲った** (`server/live.ts` の `lose`)。中身は `Yielded`。
   * HTTP でライブを観ているもの (テレビのアプリ) 向け。ストリームの中では伝えられないので、こちらで伝える。
   * 画面 (WebSocket) は同じものを `lost` の通知で受け取るので、これは読まない
   */
  | "yielded"
  /**
   * **録画のチャプターが書き換わった** (CM 検出のやり直し。`encoder.runCmJob`)。中身は `ChaptersChanged`。
   * 開いている観る画面がチャプターを取り直す。開いたときに読んだきりなので、CM 飛ばしとシークバーが古いままになる
   */
  | "chapters"
  /** 切り抜きが増えた・消えた・字幕やコメントを切り替えた (`server/clips.ts`)。開いている切り抜きの画面が読み直す */
  | "clips"
  /** 保存先を移す処理が進んだ・止まった・切り替えを待ち始めた (`server/storage-move.ts`)。設定の「録画」の「保存先」が読み直す */
  | "storage"
  /** 音声から字幕を作る仕事の様子が変わった (`server/generated-captions.ts`)。設定の「録画」が読み直す */
  | "captions"
  /** エンコードの速さの測定が始まった・終わった・待つ理由が変わった (`server/encode-measure.ts`)。設定の「録画」が読み直す */
  | "measure"
  /**
   * **sonae から緊急地震速報 (警報) を受けた・取り消された** (`server/eew.ts`)。中身は `EewNotice`。
   * 映像を出している画面 (ライブ・追っかけ・観る画面) とテレビのアプリが、文を出して音を鳴らし、`tune` なら NHK総合に切り替える。
   * 繋がったときは `hello` のすぐあとに、持っている `tag` ごとの最後の通知を `replay` で送り直す (`api/events`)
   */
  | "eew";

/** `chapters` イベントの中身 */
export interface ChaptersChanged {
  recordingId: number;
}

/** `yielded` イベントの中身 */
export interface Yielded {
  /** 外されたライブの局 (`services.id`)。その局を観ていた人だけが読む */
  serviceId: number;
  recording: YieldedRecording;
}

/** `encode` イベントの中身。一覧の行を名指しで書き換えられるだけの情報 */
export interface EncodeProgress {
  recordingId: number;
  percent: number;
  etaMs: number | null;
  log: string;
}

type Listener = (event: DenpaEvent, payload?: unknown) => void;

const listeners = new Set<Listener>();

/** 名前ごとに、最後に送った時刻 (`performance.now()`)。繋がったときの `hello` に載せる (`sinceSent`) */
const lastSent = new Map<DenpaEvent, number>();

export function emit(event: DenpaEvent, payload?: unknown): void {
  lastSent.set(event, performance.now());
  for (const listener of listeners) {
    try {
      listener(event, payload);
    } catch {
      // 1 つの購読者の失敗で他に波及させない
    }
  }
}

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * **名前ごとに、最後に送ってから何ミリ秒たったか** (送ったことの無い名前は載せない)。
 * 繋がったときに送る (`api/events` の `hello`)。画面は手元の一覧を読んでから繋がるまでの間に
 * 送られた通知を受け取れないので、それより新しい通知があったかをこれで見分けて読み直す (`live-updates`)。
 * 時刻ではなく経った長さで渡すので、サーバと端末の時計がずれていても比べられる
 */
export function sinceSent(
  at = performance.now(),
): Partial<Record<DenpaEvent, number>> {
  const out: Partial<Record<DenpaEvent, number>> = {};
  for (const [event, sent] of lastSent)
    out[event] = Math.max(0, Math.round(at - sent));
  return out;
}

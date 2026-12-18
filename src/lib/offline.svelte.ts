/**
 * オフライン視聴の画面側 ([docs/offline.md](../../docs/offline.md))。
 *
 * 実体は IndexedDB (`offline-db.ts`)。ここはその状態を画面に映す写し。どの録画が
 * 端末に入っているかを一覧と視聴画面に映し、ダウンロード・削除・サーバへ伝える
 * (outbox) の入口になる。
 *
 * ダウンロードは **Background Fetch** (ブラウザに預ける。タブを閉じても続く)。
 * 対応していないブラウザ (Safari/Firefox) はページ主導の fetch に切り替え、
 * タブを開いたままにしてもらう。
 */

import { browser } from "$app/env";
import type { SubmitFunction } from "$app/forms";
import { resolve } from "$app/paths";

import { afterPrevious } from "./after-previous";
import {
  clearParts,
  downloadRequests,
  fetchId,
  fetchIdPrefix,
  offlineSource,
  type OfflineVideo,
  outbox,
  parseFetchId,
  putPart,
  resumeQueue,
  storeResponse,
  videos,
} from "./offline-db";
import { streamParts } from "./stream-parts";
import type { PlayAxis } from "./ts/playback";

/** 画面に映すぶんだけ。blob はここに持たない (要るときに IndexedDB から) */
interface OfflineEntry {
  state: "downloading" | "ready" | "failed";
  /** 落とせた割合 (0〜1)。測れない間は null (動いているだけのバーにする) */
  progress: number | null;
}

let entries = $state<Record<number, OfflineEntry>>({});
/** サーバからも消すと決めたもの (outbox)。一覧の下に、次にオンラインに戻ったときサーバからも削除する件数を出す */
let pendingDelete = $state<Record<number, boolean>>({});
/** 保存に失敗した録画。画面が読んだら消す (`clearFailed`)。黙って消えると分からない */
let failed = $state<number | null>(null);
/** 控えが変わるたびに増える。`/offline` の一覧はこれを見て読み直す */
let revision = $state(0);
let started = false;

export const offline = {
  /** その録画は端末に入っているか (運んでいる最中も返す) */
  get entries(): Record<number, OfflineEntry> {
    return entries;
  },
  get pendingDelete(): Record<number, boolean> {
    return pendingDelete;
  },
  /** 保存に失敗した録画の ID。画面はこれを見て通知を出す */
  get failed(): number | null {
    return failed;
  },
  /** 控えの読み直しの回数。一覧の映し直しの合図に使う */
  get revision(): number {
    return revision;
  },
  /** この端末で使えるか。IndexedDB と SW があれば、落とし方はどちらかで賄える */
  get usable(): boolean {
    return browser && "indexedDB" in globalThis && "serviceWorker" in navigator;
  },
};

export function clearFailed(): void {
  failed = null;
}

async function refresh(): Promise<void> {
  const all = await videos.all();
  const next: Record<number, OfflineEntry> = {};
  for (const v of all) {
    // 進み具合は IndexedDB に無い (watchProgress が取得する)。読み直しで消さない
    next[v.id] = { state: v.state, progress: entries[v.id]?.progress ?? null };
  }
  entries = next;

  const queued: Record<number, boolean> = {};
  for (const item of await outbox.all()) queued[item.id] = true;
  pendingDelete = queued;
  revision += 1;
}

/** 進み具合を 1 件ぶん書き換える。無い行には書かない (先に消されたもの) */
function setProgress(id: number, progress: number | null): void {
  const held = entries[id];
  if (held === undefined) return;
  entries = { ...entries, [id]: { ...held, progress } };
}

/** 進み具合を見ている最中の録画。同じものを二重に見ない */
const polling = new Set<number>();
/** ページで受け取っている最中の録画 (`downloadInPage`)。取り消されたら止める */
const inPage = new Map<number, AbortController>();

/**
 * ブラウザに預けたダウンロードの進み具合を映す。**イベントとポーリングの両建て。**
 *
 * `progress` イベントだけに任せると、**登録時に受け取ったオブジェクトへの通知は
 * 途中で途切れることがある**。遅い回線でブラウザがダウンロードを止めて
 * 再開すると、その後のイベントが届かず、割合が張り付いたままになっていた
 * (開き直すと取り直すので直る)。かといって訊きに行くだけでは、その間隔でしか
 * 数字が動かない。
 *
 * そこで **2 秒おきに get() で新しく取り直し、取り直したものに毎回 `progress` も
 * 付ける**。イベントが生きている間はコマ落ちなく動き、イベントが届かなくなった登録は
 * 次の取り直しで進み具合を読む。終わったかどうかはここでは決めない。成否は
 * SW の受け取りが伝えてくる
 */
function watchProgress(
  reg: BackgroundFetchRegistration,
  parsed = parseFetchId(reg.id),
): void {
  if (parsed === null || polling.has(parsed.id)) return;
  polling.add(parsed.id);
  const id = parsed.id;

  void (async () => {
    try {
      const sw = await navigator.serviceWorker.ready;
      while (true) {
        const running = await sw.backgroundFetch?.get(reg.id);
        // 終わった (成功・失敗どちらでも登録は消える)。表示は SW の通知が変える
        if (running === undefined || running.result !== "") return;
        const show = () =>
          setProgress(
            id,
            running.downloadTotal > 0
              ? Math.min(1, running.downloaded / running.downloadTotal)
              : null,
          );
        show();
        running.addEventListener("progress", show);
        try {
          // 控えが消えた・状態が変わったなら見続ける理由が無い
          if (entries[id]?.state !== "downloading") return;
          await new Promise((resolve) => setTimeout(resolve, 2000));
        } finally {
          running.removeEventListener("progress", show);
        }
      }
    } finally {
      polling.delete(id);
    }
  })();
}

/**
 * 開き直したとき、運んでいる最中のものに追いつく (預けた側のタブはもう無いかもしれない)。
 *
 * **突き合わせもする。** 控えは「保存中」なのに、ブラウザ側に対応する
 * ダウンロードもページで受け取っているものも無い (ページ主導のフォールバック中に
 * タブを閉じた・読み込み直した、SW が受け取りそこねた) なら、それはもう動いていない。失敗に倒して
 * やり直す入口にする (「保存中」のまま永遠に張り付かない)
 */
async function watchRunning(): Promise<void> {
  try {
    const reg = await navigator.serviceWorker.ready;
    const alive = new Set<number>(inPage.keys());
    // ページで受け取る方式 (Safari など) は、ページを閉じた・読み込み直した時点で止まっている
    for (const id of (await reg.backgroundFetch?.getIds()) ?? []) {
      const running = await reg.backgroundFetch?.get(id);
      if (running === undefined) continue;
      const parsed = parseFetchId(running.id);
      if (parsed === null) continue;
      watchProgress(running, parsed);
      alive.add(parsed.id);
    }

    for (const held of await videos.all()) {
      if (held.state !== "downloading" || alive.has(held.id)) continue;
      held.state = "failed";
      // ページで受け取りかけた塊は捨てて場所を空ける (やり直しは初めから)
      delete held.parts;
      await clearParts(held.id);
      await videos.put(held);
    }
    await refresh();
  } catch {
    // 預けたものが無いだけ
  }
}

/**
 * 起動時に 1 回。控えを読み、オンラインに戻る合図で outbox を流す。
 * SW からの「保存できた/失敗した」も受けて一覧を映し直す
 */
export function startOffline(): void {
  if (started || !offline.usable) return;
  started = true;

  void refresh().then(() => watchRunning());
  window.addEventListener("online", () => void flush());
  navigator.serviceWorker.addEventListener("message", (event) => {
    const data = event.data as { type?: string; id?: number } | null;
    if (data?.type === "offline-saved" || data?.type === "offline-failed")
      void refresh();
    // 失敗は画面に知らせる (`failed`)
    if (data?.type === "offline-failed" && typeof data.id === "number")
      failed = data.id;
  });
  if (navigator.onLine) void flush();
}

/** 端末がそのコーデックをデコードできるか (`navigator.mediaCapabilities`。聞けなければ `canPlayType`) */
async function canDecode(type: string): Promise<boolean> {
  try {
    const info = await navigator.mediaCapabilities.decodingInfo({
      type: "file",
      video: {
        contentType: type,
        width: 1920,
        height: 1080,
        bitrate: 4_000_000,
        framerate: 60,
      },
    });
    return info.supported;
  } catch {
    return document.createElement("video").canPlayType(type) !== "";
  }
}

/**
 * **AV1 は Level 4.1 (`09`) で問う。** `canDecode` は 1080p60 と言っているので、それが収まる Level で
 * なければならない。AV1 の Level 4.0 (`08`) は 30 fps まで。Safari は codecs の Level と
 * 大きさ・コマ数・ビットレートを突き合わせ (WebKit の `validateAV1PerLevelConstraints`)、
 * 収まらなければ「デコードできない」と答える。4.0 で問うていた頃は、AV1 をデコードできる iPhone
 * (15 Pro Max) でも AV1 を保存しなかった。Chrome は突き合わせない
 */
const AV1 = 'video/mp4; codecs="av01.0.09M.08"';
const HEVC = 'video/mp4; codecs="hvc1.1.6.L120.90"';

/**
 * **保存したファイルをこの端末で観られるか** (コーデックごと)。
 *
 * - H.264 … 確かめない (どの端末もデコードできる前提。前からそう)
 * - AV1 … デコードできるか。AV1 の Matroska は WebM としても読める (Safari もそれで読む)
 * - H.265 … デコードできて、**しかも Matroska のまま読めるか** (`canPlayType`)。保存するのは Matroska で、
 *   WebM に H.265 は入れられないので、デコーダがあっても入れ物を読めない端末 (Safari など) がある
 */
async function playable(codec: "av1" | "hevc" | "h264"): Promise<boolean> {
  if (codec === "h264") return true;
  if (codec === "av1") return canDecode(AV1);
  return (
    (await canDecode(HEVC)) &&
    document
      .createElement("video")
      .canPlayType('video/x-matroska; codecs="hvc1.1.6.L120.90"') !== ""
  );
}

/** 保存に使ってよい残り容量か。動画そのもの + 一時領域ぶんの遊びを見る */
async function ensureRoom(bytes: number): Promise<void> {
  // 測れないブラウザではそのまま進む (入らなければ保存のところで失敗する)
  const { usage, quota } = await navigator.storage
    .estimate()
    .catch((): StorageEstimate => ({}));
  if (quota !== undefined && usage !== undefined && quota - usage < bytes * 1.2)
    throw new Error(
      `端末の空き容量が足りません (残り ${Math.round((quota - usage) / 1e6)} MB)`,
    );
  // ブラウザの都合で勝手に消されないようにリクエストする。断られても致命ではない
  await navigator.storage.persist?.().catch(() => {});
}

interface SaveTarget {
  id: number;
  name: string;
  service_name: string;
  start_at: number;
  duration_ms: number | null;
  ts_size: number;
  /** エンコード済みの主。H.264 だけでエンコードした録画は、これが `… [H264].mkv` */
  library_path: string | null;
  /** H.265 (主でないときだけ) */
  hevc_path: string | null;
  /** H.264 (主でないときだけ) */
  alt_path: string | null;
}

/**
 * これから落とすものを HEAD で下見して、**在るものだけ**に絞り、実サイズを足す。
 *
 * どちらも Background Fetch の仕様が理由 (実機の Edge で起きた)。
 *
 * - **404 が 1 つでも混ざると全体が失敗になる** (`failureReason: bad-status`)。
 *   付属のデータ (字幕・データ放送・ポスター) は無い録画もあるので、そのまま
 *   渡すと**動画は落ち終わっているのに**全部が捨てられる。進みは 97% あたりで
 *   止まり、控えごと消えて「無かったことになった」ように見えていた
 * - **downloadTotal を超えた時点で打ち切られる。** 当てずっぽうの見積もりでは
 *   なく、測った合計を渡す
 */
async function probeDownloads(
  requests: string[],
): Promise<{ urls: string[]; total: number | null; videoSize: number | null }> {
  // 一度に訊く。付属のデータの下見はサーバで録画を読む (字幕は ffmpeg、チャプターは ffprobe) ので、
  // 1 つずつ訊いていた頃は押してから始まるまでに数秒待たせていた
  const probed = await Promise.all(
    requests.map(async (url) => {
      const video = url.includes("/file?");
      const res = await fetch(url, { method: "HEAD" }).catch((error) => {
        if (video)
          throw error instanceof Error
            ? error
            : new Error("動画を取得できませんでした");
        return null; // 付属のデータの下見に失敗しただけなら、そのぶんを諦めて先へ
      });
      if (res === null) return null;
      if (!res.ok) {
        if (video) throw new Error("動画を取得できませんでした");
        return null; // 無い付属のデータは落とさない
      }
      const length = Number(res.headers.get("content-length"));
      return {
        url,
        video,
        size: Number.isFinite(length) && length > 0 ? length : 0,
      };
    }),
  );
  const urls: string[] = [];
  let total = 0;
  let videoSize: number | null = null;
  for (const hit of probed) {
    if (hit === null) continue;
    urls.push(hit.url);
    total += hit.size;
    if (hit.video && hit.size > 0) videoSize = hit.size;
  }
  return { urls, total: total > 0 ? total : null, videoSize };
}

/**
 * 端末に保存する。どれを落とすかは `offlineSource` (この端末で観られる最初のエンコード済みファイル。#1806)。
 *
 * **始めたら返る。** ページで受け取る方式 (`"page"`) も終わりを待たない。待っていた頃は
 * 900 MB を受け取り終わるまで押した結果 (通知) が出ず、詳細も閉じなかった。
 * ページで受け取っている間の失敗は控えを「失敗」にして `failed` で知らせる
 * (Background Fetch の失敗と同じ経路)
 *
 * @returns どちらで受け取るか。`"page"` はタブを開いたままにしてもらう
 */
export async function saveOffline(
  rec: SaveTarget,
): Promise<"background" | "page"> {
  // 押したらすぐ「保存中」にする。下見の間 (数百 ms〜) も、押せたのか分からない間を作らない
  entries = { ...entries, [rec.id]: { state: "downloading", progress: null } };
  // 前に保存した行 (保存済み・失敗)。やり直しが始められなかったら、この行に戻す
  const before = await videos.get(rec.id).catch(() => undefined);
  let stored = false as boolean;
  try {
    return await startSave(rec, () => (stored = true));
  } catch (error) {
    // 自分で書き込んだあとだけ手を入れる。下見で失敗したなら、前の行はそのまま
    if (stored) {
      if (before === undefined) await videos.remove(rec.id);
      else await videos.put(before);
    }
    await refresh();
    throw error;
  }
}

async function startSave(
  rec: SaveTarget,
  onStored: () => void,
): Promise<"background" | "page"> {
  const source = await offlineSource(rec, playable);
  const reg = await navigator.serviceWorker.ready;
  const byPage = reg.backgroundFetch === undefined;

  /*
   * 下見して、在るものだけに絞る (Background Fetch は 404 が混ざると全体が失敗になる)。
   * ページで受け取るなら動画だけ。付属のデータは受け取るときに無ければ飛ばせるし、
   * 下見はサーバで録画を読むぶん重い
   */
  const requests = downloadRequests(rec.id, source).map(
    (url) => `${resolve("")}${url.slice(1)}`,
  );
  const { urls, total, videoSize } = await probeDownloads(
    byPage ? requests.filter((url) => url.includes("/file?")) : requests,
  );
  await ensureRoom(total ?? rec.ts_size);

  /*
   * 試みの印。やり直しのたびに変える。Background Fetch は**同じ登録 ID が
   * 生きている間は再登録できない**ので、前回の残骸があっても必ず登録できる。
   * 残骸の中止の通知が遅れて届いても、印が違えばこの控えは消されない (SW の drop)
   */
  const attempt = Math.random().toString(36).slice(2, 10);
  const held: OfflineVideo = {
    id: rec.id,
    name: rec.name,
    serviceName: rec.service_name,
    startAt: rec.start_at,
    durationMs: rec.duration_ms,
    source,
    attempt,
    state: "downloading",
    downloadedAt: Date.now(),
  };
  await videos.put(held);
  onStored();

  if (byPage) {
    // 対応していないブラウザ。タブを開いたまま、ページで落とす (終わりは待たない)
    downloadInPage(held, requests, videoSize);
    return "page";
  }

  // 前回の残骸 (失敗したまま残っている登録) を先に中止する
  await abortRunning(reg, rec.id);
  // ブラウザに預ける。受け取りは SW (`service-worker/index.ts`)。
  // downloadTotal は実測の合計 + 2% (転送の揺れぶん。超えたら打ち切られる)
  const running = await reg.backgroundFetch!.fetch(
    fetchId(rec.id, source, attempt),
    urls,
    {
      title: `denpa: ${rec.name}`,
      ...(total === null ? {} : { downloadTotal: Math.round(total * 1.02) }),
    },
  );
  // 前にページで受け取った塊が残っていたら捨てる (この行はもう塊を持たない)。
  // 預けるのに失敗したときは前の行に戻すので、預けられたあとで捨てる
  await clearParts(rec.id).catch(() => {});
  watchProgress(running);
  return "background";
}

/**
 * 動画を塊ごとに置き場へ書きながら受け取る ([stream-parts.ts](./stream-parts.ts))。
 * **全部をメモリに抱えない。** 900 MB を抱えていた頃は、iPhone の Safari のタブが重くなって
 * 落とされていた。1 塊は 16 MiB (書き込み待ちで抱えるのはこれだけ)
 */
const PART_BYTES = 16 * 1024 * 1024;

/**
 * 全体の大きさ。**届いた返事に無ければ、下見 (HEAD) で測った大きさ。** Cloudflare など
 * 間に入るものが Content-Length を外して送ることがあり、そのときは割合が出ず
 * 流れるだけの表示になっていた
 */
function sizeOf(response: Response, probed: number | null): number | null {
  const length = Number(response.headers.get("content-length"));
  return Number.isFinite(length) && length > 0 ? length : probed;
}

/**
 * ページで受け取っている最中の録画があるか。画面を読み込み直すと受け取りが止まり、失敗として残る
 * (`Shell.svelte` は、その間は新しいバージョンの画面に替えない)
 */
export function savingInPage(): boolean {
  return inPage.size > 0;
}

/** ページで受け取っているなら止める (取り消し・削除) */
function stopInPage(id: number): void {
  inPage.get(id)?.abort();
  inPage.delete(id);
}

/**
 * ページ主導のフォールバック。付属のデータの仕分けは SW の受け取りと同じ (`storeResponse`)。
 *
 * **付属のデータは動画と同時に取得する。** 字幕はサーバが録画から抜き出すので数秒かかる。
 * 動画の後に取得していた頃は、100% になってからしばらく「保存中」のままだった
 */
function downloadInPage(
  held: OfflineVideo,
  requests: string[],
  videoSize: number | null,
): void {
  stopInPage(held.id);
  // 前の試みが終わるのを待ってから始める。abort しても書きかけの `putPart` は終わるまで
  // 続くので、待たずに `clearParts` すると、そのあとに古い塊が書かれて余分な番号が残る
  const control = new AbortController();
  inPage.set(held.id, control);
  void afterPrevious(
    finishing,
    held.id,
    () => receiveInPage(held, requests, videoSize, control),
    (error) => console.warn("端末への保存が止まりました", error),
  );
}

/** ページで受け取っている最中、または後始末の最中の試み (番号ごと。終わるまで次を始めない) */
const finishing = new Map<number, Promise<void>>();

async function receiveInPage(
  held: OfflineVideo,
  requests: string[],
  videoSize: number | null,
  control: AbortController,
): Promise<void> {
  const { signal } = control;
  // 待っている間に取り消された・やり直された。何も始めない
  if (signal.aborted) {
    if (inPage.get(held.id) === control) inPage.delete(held.id);
    return;
  }
  /** どれかが失敗したか (取り消しとは区別する。どちらも `signal` は abort される) */
  let failure = null as { error: unknown } | null;
  /** 1 つ受け取る。動画は塊ごとに書き、付属のデータは仕分ける */
  const receive = async (url: string): Promise<void> => {
    const video = url.includes("/file?");
    const response = await fetch(url, { signal }).catch((error) => {
      if (video || signal.aborted) throw error;
      return null;
    });
    if (response === null || !response.ok) {
      if (video) throw new Error("動画を取得できませんでした");
      return; // 付属のデータは無い録画もある
    }
    if (!video || response.body === null) {
      await storeResponse(held, url, response);
      return;
    }
    const { parts } = await streamParts(
      response.body,
      PART_BYTES,
      async (part, index) => {
        // 取り消されたら書かない (消したあとに塊が戻ってこない)
        if (signal.aborted) throw signal.reason;
        await putPart(held.id, index, part);
      },
      sizeOf(response, videoSize),
      (progress) => setProgress(held.id, progress),
    );
    held.parts = parts;
    const type = response.headers.get("content-type");
    if (type !== null) held.videoType = type;
  };
  try {
    // 前の試みの塊が残っていたら捨てる (同じ番号に上書きすると、短くなったとき後ろが残る)
    await clearParts(held.id);
    /*
     * **1 つ失敗したら残りも止め、全部が終わるのを待つ。** 付属のデータが先に失敗しても、
     * 動画の受け取りは続いて塊を書く。止めずに塊を捨てると、捨てたあとに書かれて残る
     */
    await Promise.all(
      requests.map(async (url) => {
        try {
          await receive(url);
        } catch (error) {
          if (!signal.aborted) {
            failure = { error };
            control.abort();
          }
        }
      }),
    );
    if (failure !== null) throw failure.error;
    if (signal.aborted) {
      // 取り消された。行は消す側が消す。書きかけだった塊は、消したあとに書き終わることが
      // あるので、ここでもう一度捨てる (やり直しが始まっていたらそちらのものなので触らない)
      if (!inPage.has(held.id)) await clearParts(held.id).catch(() => {});
      return;
    }
    held.state = "ready";
    held.downloadedAt = Date.now();
    await videos.put(held);
  } catch {
    if (signal.aborted && failure === null) return;
    // 受け取りの終わりを待つあいだに消された・やり直しが始まった録画には、失敗の行を書き戻さない
    if (inPage.get(held.id) !== control) return;
    // 失敗は消さずに残す (やり直しの入口)。塊は捨てて場所を空ける
    held.state = "failed";
    delete held.parts;
    await clearParts(held.id).catch(() => {});
    await videos.put(held).catch(() => {});
    failed = held.id;
  } finally {
    if (inPage.get(held.id) === control) inPage.delete(held.id);
  }
  // 一覧の読み直しに失敗しても、行は保存できている。画面は次の読み直しで追いつく
  await refresh().catch((error: unknown) =>
    console.warn("一覧を読み直せませんでした", error),
  );
}

/** 端末から消して、**次にオンラインへ戻ったときサーバからも消す** (outbox) */
export async function removeEverywhere(rec: {
  id: number;
  name: string;
}): Promise<void> {
  await stopFetching(rec.id);
  await videos.remove(rec.id);
  await outbox.put({
    id: rec.id,
    op: "delete",
    name: rec.name,
    queuedAt: Date.now(),
  });
  await refresh();
  if (navigator.onLine) await flush();
}

/** その録画の Background Fetch を全部中止する (試みの印が何であっても) */
async function abortRunning(
  reg: ServiceWorkerRegistration,
  id: number,
): Promise<void> {
  if (reg.backgroundFetch === undefined) return;
  const prefix = fetchIdPrefix(id);
  for (const fetched of await reg.backgroundFetch.getIds()) {
    if (!fetched.startsWith(prefix)) continue;
    const running = await reg.backgroundFetch.get(fetched);
    await running?.abort().catch(() => false);
  }
}

/** 保存している最中なら、ブラウザに預けたぶん (Background Fetch) とページで受け取っているぶんを中止する */
async function stopFetching(id: number): Promise<void> {
  stopInPage(id);
  try {
    await abortRunning(await navigator.serviceWorker.ready, id);
  } catch {
    // 預けていなければ何もない
  }
}

/** 端末からだけ消す (サーバの録画は残す)。保存し直したいときや空けたいとき用 */
export async function removeLocal(id: number): Promise<void> {
  await stopFetching(id);
  await videos.remove(id);
  await refresh();
}

/** 録画をサーバから消すフォームに渡す。消し終えたら、端末に保存したコピーも消す (ホームと検索で同じ) */
export function deleteWithLocal(id: number): SubmitFunction {
  return () => async (options) => {
    await options.update();
    if (options.result.type === "success" && offline.entries[id] !== undefined)
      void removeLocal(id);
  };
}

/** 観るとき用。実体を IndexedDB から出す (無ければ null) */
export async function loadOffline(id: number): Promise<OfflineVideo | null> {
  const held = await videos.get(id);
  return held !== undefined && held.state === "ready" ? held : null;
}

/** オフライン中に進んだ視聴位置を覚えておく。復帰時に flush がまとめて送る */
export async function rememberResume(
  id: number,
  at: number,
  length: number,
  axis: PlayAxis | undefined,
): Promise<void> {
  await resumeQueue.put({
    id,
    at,
    length,
    ...(axis === undefined ? {} : { axis }),
    updatedAt: Date.now(),
  });
}

/**
 * オンラインに戻ったらサーバへ伝える。
 * 削除は `DELETE /api/recordings/<id>`、視聴位置は `POST …/resume`。
 * 404 は「もう無い」なので済んだことにする。他の失敗 (まだ繋がっていない) は残して次の復帰で再試行
 */
async function flush(): Promise<void> {
  const send = async <T extends { id: number }>(
    queue: { all(): Promise<T[]>; remove(id: number): Promise<unknown> },
    request: (item: T) => Promise<Response>,
  ) => {
    for (const item of await queue.all()) {
      const res = await request(item).catch(() => null);
      if (res !== null && (res.ok || res.status === 404))
        await queue.remove(item.id);
    }
  };
  await send(outbox, (item) =>
    fetch(resolve(`api/recordings/${item.id}`), { method: "DELETE" }),
  );
  await send(resumeQueue, (item) =>
    fetch(resolve(`api/recordings/${item.id}/resume`), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        at: item.at,
        length: item.length,
        source: item.axis,
      }),
    }),
  );
  await refresh();
}

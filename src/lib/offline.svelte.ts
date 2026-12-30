/**
 * オフライン視聴の画面側 ([docs/offline.md](../../docs/offline.md))。
 *
 * 実体は IndexedDB (`offline-db.ts`)。ここはその状態を画面に映す写し。どの録画が
 * 端末に入っているかを一覧と視聴画面に映し、ダウンロード・削除・サーバへ伝える
 * (outbox) の入口になる。
 *
 * ダウンロードは **Background Fetch** (ブラウザに預ける。タブを閉じても続く)。
 * 対応していないブラウザ (Safari/Firefox) はページで受け取る。裏に回ると止まるので、
 * 受け取ったぶんを残し、戻ったら続きから受け取る (`offline-receive.ts`)。
 */

import { browser } from "$app/env";
import type { SubmitFunction } from "$app/forms";
import { resolve } from "$app/paths";

import {
  clearParts,
  completed,
  downloadRequests,
  fetchId,
  fetchIdPrefix,
  offlineSource,
  type OfflineVideo,
  outbox,
  ownParts,
  partsHeld,
  partStore,
  parseFetchId,
  resumeQueue,
  storeResponse,
  videos,
} from "./offline-db";
import { uhdCodec, uhdDecodable } from "./hevc-4k";
import { chunkRanges, inFetchOrder, videoBegun } from "./offline-chunks";
import { GoneError, receiveVideo } from "./offline-receive";
import type { EncodedSource, PlayAxis, PlaybackInfo } from "./ts/playback";

/** 画面に映すぶんだけ。blob はここに持たない (要るときに IndexedDB から) */
interface OfflineEntry {
  state: "downloading" | "ready" | "failed";
  /** 落とせた割合 (0〜1)。測れない間は null (動いているだけのバーにする) */
  progress: number | null;
  /** 途切れて、繋がるのを待っているか (ページで受け取るとき) */
  waiting: boolean;
}

let entries = $state<Record<number, OfflineEntry>>({});
/** サーバからも消すと決めたもの (outbox)。一覧の下に、次にオンラインに戻ったときサーバからも削除する件数を出す */
let pendingDelete = $state<Record<number, boolean>>({});
/** 保存に失敗した録画。画面が読んだら消す (`clearFailed`)。黙って消えると分からない */
let failed = $state<number | null>(null);
/** ブラウザが受け取りを始めず、ページで受け取ることにした録画。画面が読んだら消す (`clearTaken`) */
let taken = $state<{ id: number; name: string } | null>(null);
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
  /** ページで受け取ることに切り替えた録画。閉じると止まるので、画面はこれを見て通知を出す */
  get taken(): { id: number; name: string } | null {
    return taken;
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

export function clearTaken(): void {
  taken = null;
}

async function refresh(): Promise<void> {
  const all = await videos.all();
  const next: Record<number, OfflineEntry> = {};
  for (const v of all) {
    // 進み具合は IndexedDB に無い (watchProgress が取得する)。読み直しで消さない
    next[v.id] = {
      state: v.state,
      progress: entries[v.id]?.progress ?? null,
      waiting: entries[v.id]?.waiting ?? false,
    };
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

/** 繋がるのを待っているかを 1 件ぶん書き換える。変わらなければ何もしない (届くたびに呼ばれる) */
function setWaiting(id: number, waiting: boolean): void {
  const held = entries[id];
  if (held === undefined || held.waiting === waiting) return;
  entries = { ...entries, [id]: { ...held, waiting } };
}

/** 進み具合を見ている最中の登録。同じものを二重に見ない。録画で見分けると、中断してすぐ保存し直した分を見ない */
const polling = new Set<string>();
/** ページで受け取っている最中の録画 (`receiveInPage`)。取り消されたら止める */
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
  if (parsed === null || polling.has(reg.id)) return;
  polling.add(reg.id);
  const id = parsed.id;

  void (async () => {
    await follow(reg.id, id);
    /*
     * SW の通知は、画面が裏で止められていると届かないことがある。SW が仕舞い終えるのを待ってから自分でも読み直す
     * (読み直さないと「保存中・98%」のまま残る)。SW が始める前に読むと、同じものをもう一度受け取り始めるので、少し置く
     */
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    await ownParts(id, async () => {});
    await refresh();
    if (entries[id]?.state === "downloading") await watchRunning();
  })().catch((error: unknown) =>
    console.warn("保存の状態を読み直せませんでした", error),
  );
}

/** 預けた動画がこの長さ (ms) 届き始めなければ、ページで受け取る */
const BEGIN_MS = 30_000;
/**
 * 預けたもののどれかが最後に進んだ時刻。ブラウザは同じサイトのものを 1 件ずつ受け取るので、
 * ほかの録画が進んでいる間は、始まらなくても待つ
 */
let lastMoved = 0;

/**
 * ブラウザが受け取りを始めないので、中止してページで受け取る。印を変えるので、中止の通知が SW に届いても
 * 「失敗」にならない。ほかのタブが先に切り替えていたら何もしない
 */
async function takeOver(registration: string, id: number): Promise<void> {
  await ownParts(id, async () => {
    const held = await videos.row(id);
    if (
      held?.state !== "downloading" ||
      held.attempt !== parseFetchId(registration)?.attempt
    )
      return;
    const next = { ...held, attempt: newAttempt() };
    await videos.put(next);
    await abortRunning(await navigator.serviceWorker.ready, id);
    receiveInPage(next);
    taken = { id, name: held.name };
  });
}

/** ブラウザが運び終えるか失敗するまで、進み具合を映す。始まらなければページで受け取る (`takeOver`) */
async function follow(registration: string, id: number): Promise<void> {
  try {
    const sw = await navigator.serviceWorker.ready;
    // 預けたのは残りだけ。前に受け取ったぶんも割合に入れる
    const { bytes: kept } = await partsHeld(id);
    const size = (await videos.row(id))?.videoBytes;
    let downloaded = -1;
    const moved = (now: number) => {
      if (now === downloaded) return;
      downloaded = now;
      lastMoved = Date.now();
    };
    while (true) {
      const running = await sw.backgroundFetch?.get(registration);
      // 終わった (成功・失敗どちらでも登録は消える)
      if (running === undefined || running.result !== "") return;
      const show = () => {
        moved(running.downloaded);
        setProgress(
          id,
          running.downloadTotal > 0
            ? Math.min(
                1,
                (kept + running.downloaded) / (kept + running.downloadTotal),
              )
            : null,
        );
      };
      show();
      running.addEventListener("progress", show);
      try {
        // 控えが消えた・状態が変わったなら見続ける理由が無い
        if (entries[id]?.state !== "downloading") return;
        // 繋がっていない間は、ブラウザも待っている。裏にいる間は、切り替えてもページの受け取りが止まる
        if (!navigator.onLine || document.visibilityState !== "visible")
          lastMoved = Date.now();
        else if (
          Date.now() - lastMoved >= BEGIN_MS &&
          size !== undefined &&
          !videoBegun(
            running.downloaded,
            running.downloadTotal / TOTAL_MARGIN,
            size - kept,
          )
        ) {
          // 続けて預けたものは、これを中止すると始まることがある。もう一度待つ
          lastMoved = Date.now();
          await takeOver(registration, id);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
      } finally {
        running.removeEventListener("progress", show);
      }
    }
  } finally {
    polling.delete(registration);
  }
}

/**
 * 開き直したとき、運んでいる最中のものに追いつく (預けた側のタブはもう無いかもしれない)。
 *
 * **突き合わせもする。** 控えは「保存中」なのに、ブラウザ側に対応するダウンロードが無いもの
 * (ページで受け取っている途中で閉じた・読み込み直した、ブラウザが運びきれなかった) は、ページで続きから受け取る。
 * **自動では預け直さない。** 押していないのに預けると、Android の Chrome は「複数のファイルのダウンロード」の
 * 許可を求めて止まる。ページなら端末の空きも残りのぶんだけで済む
 */
async function watchRunning(): Promise<void> {
  try {
    const reg = await navigator.serviceWorker.ready;
    const alive = new Set<number>(inPage.keys());
    for (const id of (await reg.backgroundFetch?.getIds()) ?? []) {
      const running = await reg.backgroundFetch?.get(id);
      // 運び終えている。SW が仕舞い終えていなければ、下で続きを受け取る
      if (running === undefined || running.result !== "") continue;
      const parsed = parseFetchId(running.id);
      if (parsed === null) continue;
      watchProgress(running, parsed);
      alive.add(parsed.id);
    }

    for (const held of await videos.all()) {
      if (held.state !== "downloading" || alive.has(held.id)) continue;
      receiveInPage(held);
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
    // ブラウザが運びきれなかった。残りを受け取る
    if (data?.type === "offline-unfinished") void watchRunning();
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
 * - 4K の録画 (`uhd` が中身の codec。無ければ null) … デコードできるかは、4K の値で問う (`uhdDecodable`)
 */
async function playable(
  codec: "av1" | "hevc" | "h264",
  uhd: string | null,
): Promise<boolean> {
  if (codec === "h264") return true;
  const decodes =
    (uhd === null ? null : await uhdDecodable(uhd)) ??
    (await canDecode(codec === "av1" ? AV1 : HEVC));
  if (codec === "av1" || !decodes) return decodes;
  return (
    document
      .createElement("video")
      .canPlayType(
        `video/x-matroska; codecs="${uhd ?? "hvc1.1.6.L120.90"}"`,
      ) !== ""
  );
}

/** エンコード済みのファイルのうち 4K のものの、中身の codec (`uhdCodec`)。サーバに聞けなければ空 */
async function uhdFiles(id: number): Promise<Map<EncodedSource, string>> {
  const found = new Map<EncodedSource, string>();
  try {
    const res = await fetch(`${resolve("")}api/recordings/${id}/playback`);
    if (!res.ok) return found;
    for (const offer of ((await res.json()) as PlaybackInfo).offers) {
      const codec = offer.way === "file" ? uhdCodec(offer.codecs ?? "") : null;
      if (codec !== null && offer.source !== undefined)
        found.set(offer.source, codec);
    }
  } catch {
    // 聞けなければ、1080p の値で決める
  }
  return found;
}

/** 保存に使ってよい残り容量。測れないブラウザでは Infinity (入らなければ保存のところで失敗する) */
async function freeBytes(): Promise<number> {
  const { usage, quota } = await navigator.storage
    .estimate()
    .catch((): StorageEstimate => ({}));
  return quota === undefined || usage === undefined ? Infinity : quota - usage;
}

/**
 * Background Fetch に預けてよいか。**受け取る大きさの 3 倍の空きが要る。** ダウンロード中のファイル・ブラウザの置き場・
 * IndexedDB の 3 か所に、写し終えるまで同じ動画が置かれる (Android の Chrome 133 で 600 MB の録画を保存すると、
 * 1.7 GB を使った)。足りなければ 1 倍で済むページで受け取る。
 *
 * ここで見えるのはブラウザが決めた上限までの残りで、**端末の実際の空きではない** (Android の Chrome は、端末の空きが
 * 1 GB を切っても 6 GB 残っていると答えた)。端末の空きが足りずに運びきれなければ、
 * 残りをページで受け取る (`watchRunning`)
 */
async function roomForBackground(bytes: number): Promise<boolean> {
  return (await freeBytes()) >= bytes * 3.2;
}

/** 空きが足りなければ断る。動画そのもの + 一時領域ぶんの遊びを見る */
async function ensureRoom(bytes: number): Promise<void> {
  const free = await freeBytes();
  if (free < bytes * 1.2)
    throw new Error(
      `端末の空き容量が足りません (残り ${Math.round(free / 1e6)} MB)`,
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
 * @returns どちらで受け取るか。`"page"` は denpa を閉じている間は進まない
 */
export async function saveOffline(
  rec: SaveTarget,
): Promise<"background" | "page"> {
  // 押したらすぐ「保存中」にする。下見の間 (数百 ms〜) も、押せたのか分からない間を作らない
  entries = {
    ...entries,
    [rec.id]: { state: "downloading", progress: null, waiting: false },
  };
  // 前に保存した行 (保存済み・失敗)。やり直しが始められなかったら、この行に戻す
  const before = await videos.get(rec.id).catch(() => undefined);
  let stored = false as boolean;
  try {
    return await startSave(rec, before, () => (stored = true));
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
  before: OfflineVideo | undefined,
  onStored: () => void,
): Promise<"background" | "page"> {
  const uhd = await uhdFiles(rec.id);
  const source = await offlineSource(rec, (codec, file) =>
    playable(codec, uhd.get(file) ?? null),
  );
  const reg = await navigator.serviceWorker.ready;
  /** 前に失敗したときに受け取れていたぶん。あれば続きから受け取る */
  const kept =
    before?.state === "failed" && before.source === source
      ? (await partsHeld(rec.id)).bytes
      : 0;
  let byPage = reg.backgroundFetch === undefined;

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
  const rest = Math.max(0, (total ?? rec.ts_size) - kept);
  await ensureRoom(rest);
  // 大きさが分からないと残りだけを預けられない。続きはページで受け取る
  byPage ||=
    (kept > 0 && videoSize === null) || !(await roomForBackground(rest));

  const attempt = newAttempt();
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
    ...(videoSize === null ? {} : { videoBytes: videoSize }),
  };
  await videos.put(held);
  onStored();

  // 前回の残骸 (失敗したまま残っている登録) を先に中止する
  await abortRunning(reg, rec.id);
  // 続きが無ければ、残っている塊は別の試みのもの
  if (kept === 0) await clearParts(rec.id);
  if (byPage) {
    receiveInPage(held);
    return "page";
  }
  const extras = urls.filter((url) => !url.includes("/file?"));
  await handOver(reg, held, kept, extras, total === null ? null : rest);
  return "background";
}

/**
 * 試みの印。預けるたびに変える。Background Fetch は**同じ登録 ID が
 * 生きている間は再登録できない**ので、前回の残骸があっても必ず登録できる。
 * 残骸の中止の通知が遅れて届いても、印が違えばこの控えは消されない (SW の `heldFor`)
 */
function newAttempt(): string {
  return Math.random().toString(36).slice(2, 10);
}

/** 預ける大きさの合計に足す転送の揺れぶん。超えたら打ち切られる */
const TOTAL_MARGIN = 1.02;

/**
 * ブラウザに預ける。受け取りは SW (`service-worker/index.ts`)。動画は `kept` バイト目からを分けて預ける
 * (`offline-chunks.ts`)。大きさが分からなければ分けられないので、丸ごと預ける。
 *
 * @param extras 付属のデータの URL。小さいので動画より先に受け取る
 * @param rest 受け取る大きさの合計。分からなければ null
 */
async function handOver(
  reg: ServiceWorkerRegistration,
  held: OfflineVideo,
  kept: number,
  extras: string[],
  rest: number | null,
): Promise<void> {
  const url = videoUrl(held);
  const video =
    held.videoBytes === undefined
      ? [url]
      : chunkRanges(kept, held.videoBytes).map(
          (range) => new Request(url, { headers: { range } }),
        );
  const running = await reg.backgroundFetch!.fetch(
    fetchId(held.id, held.source, held.attempt ?? ""),
    inFetchOrder([...extras, ...video]),
    {
      title: `denpa: ${held.name}`,
      ...(rest === null
        ? {}
        : { downloadTotal: Math.round(rest * TOTAL_MARGIN) }),
    },
  );
  watchProgress(running);
}

function videoUrl(held: OfflineVideo): string {
  return `${resolve("")}${downloadRequests(held.id, held.source)[0]!.slice(1)}`;
}

/** ページで受け取っているなら止める (取り消し・削除) */
function stopInPage(id: number): void {
  inPage.get(id)?.abort();
  inPage.delete(id);
}

/** 次に試すまで待つ。繋がった・画面に戻ったら、その場で試す */
function untilReachable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      window.removeEventListener("online", retry);
      document.removeEventListener("visibilitychange", shown);
      signal.removeEventListener("abort", stop);
    };
    const retry = () => {
      // 繋がっていなければ `online` を待つ
      if (!navigator.onLine) return;
      done();
      resolve();
    };
    const shown = () => {
      if (document.visibilityState === "visible") retry();
    };
    const timer = setTimeout(retry, ms);
    const stop = () => {
      done();
      reject(signal.reason);
    };
    if (signal.aborted) return stop();
    window.addEventListener("online", retry);
    document.addEventListener("visibilitychange", shown);
    signal.addEventListener("abort", stop);
  });
}

/**
 * ページで受け取る。始めるときも、途切れたあとの続きも同じ (受け取ってある塊の次から)。終わりは待たない。
 * 付属のデータの仕分けは SW の受け取りと同じ (`storeResponse`)
 */
function receiveInPage(held: OfflineVideo): void {
  stopInPage(held.id);
  const control = new AbortController();
  inPage.set(held.id, control);
  void ownParts(held.id, async () => {
    // 待っている間に取り消された・ほかのタブか SW が仕舞い終えた・やり直された
    const now = await videos.get(held.id);
    if (
      control.signal.aborted ||
      now?.state !== "downloading" ||
      now.attempt !== held.attempt
    )
      return;
    await receive(now, control);
  })
    .catch((error: unknown) =>
      console.warn("端末への保存が止まりました", error),
    )
    .finally(() => {
      if (inPage.get(held.id) === control) inPage.delete(held.id);
      // 一覧の再読み込みに失敗しても、行は保存できている。画面は次の再読み込みで追いつく
      return refresh().catch((error: unknown) =>
        console.warn("一覧を読み直せませんでした", error),
      );
    });
}

/** 動画を受け取り終えてから、付属のデータを待つ長さ (ms) */
const EXTRAS_MS = 30_000;

async function receive(
  held: OfflineVideo,
  control: AbortController,
): Promise<void> {
  const { signal } = control;
  const { id } = held;
  const store = partStore(id);
  /** この試みの行がまだあるか。ほかのタブで消されたら止める */
  const check = async () => {
    const now = await videos.row(id);
    if (now === undefined || now.attempt !== held.attempt) control.abort();
    signal.throwIfAborted();
  };
  const extras = downloadRequests(id, held.source)
    .slice(1)
    .map((url) => `${resolve("")}${url.slice(1)}`);
  /*
   * 付属のデータは動画と同時に取得する。字幕はサーバが録画から抜き出すので数秒かかり、動画の後に
   * 取得すると、100% になってからしばらく「保存中」のままになる。無い録画もあるので、断られたら飛ばす。
   * 裏に回って途切れたものは、動画のあとでもう一度取得する
   */
  const missing = new Set(extras);
  const takeExtras = () =>
    Promise.all(
      [...missing].map(async (url) => {
        const response = await fetch(url, { signal }).catch(() => null);
        if (response === null) return;
        if (response.ok) await storeResponse(held, url, response);
        missing.delete(url);
      }),
    ).catch(() => {});
  const beside = takeExtras();
  try {
    const got = await receiveVideo({
      url: videoUrl(held),
      signal,
      size: held.videoBytes ?? null,
      store: {
        ...store,
        put: async (index, part) => {
          await check();
          await store.put(index, part);
        },
      },
      onProgress: (progress) => setProgress(id, progress),
      onWaiting: (waiting) => setWaiting(id, waiting),
      wait: untilReachable,
    });
    // 裏に回っている間に切れて止まったままのものは待たない
    await Promise.race([
      beside.then(takeExtras),
      new Promise((resolve) => setTimeout(resolve, EXTRAS_MS)),
    ]);
    await check();
    await videos.put(completed(held, got));
  } catch (error) {
    if (signal.aborted) {
      // 取り消された。行は消す側が消す。書きかけだった塊は、消したあとに書き終わることがあるので、もう一度捨てる
      if ((await videos.row(id)) === undefined) await clearParts(id);
      return;
    }
    // 失敗は消さずに残す (再試行の入口)。受け取った塊も残し、再試行は続きから。録画がもう無ければ捨てる
    if (error instanceof GoneError) await clearParts(id);
    await videos.put({ ...held, state: "failed" });
    failed = id;
  }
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

/** いまの位置がサーバに届いた。前に送れずに覚えた古い位置を捨てる (残すと、次の `flush` がサーバの位置を古いものに戻す) */
export async function forgetResume(id: number): Promise<void> {
  await resumeQueue.remove(id);
}

/** 前に送れずに覚えた位置があるときだけ、いまの位置に書き直す (送って届いたか分からない閉じ際。`resume.ts`) */
export async function renewResume(
  ...now: Parameters<typeof rememberResume>
): Promise<void> {
  if ((await resumeQueue.get(now[0])) !== undefined)
    await rememberResume(...now);
}

/**
 * オンラインに戻ったらサーバへ伝える。
 * 削除は `DELETE /api/recordings/<id>`、視聴位置は `POST …/resume`。
 * 404 は「もう無い」なので済んだことにする。他の失敗 (まだ繋がっていない) は残して次の復帰で再試行。
 * 送っている間に書き直された視聴位置も残す (`offline-db.ts` の `queue`)
 */
async function flush(): Promise<void> {
  const send = async <T extends { id: number }>(
    queue: { all(): Promise<T[]>; sent(item: T): Promise<unknown> },
    request: (item: T) => Promise<Response>,
  ) => {
    for (const item of await queue.all()) {
      const res = await request(item).catch(() => null);
      if (res !== null && (res.ok || res.status === 404))
        await queue.sent(item);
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

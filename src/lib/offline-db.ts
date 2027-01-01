/**
 * オフライン視聴の置き場 (IndexedDB)。**ページとサービスワーカーの両方から使う**ので、
 * Svelte に依存しないただの層にしてある ([docs/offline.md](../../docs/offline.md))。
 *
 * - `videos` … 落とした録画。動画の blob と、観るのに要る付属のデータ
 *   (字幕・チャプター・データ放送・ポスター) を 1 行にまとめて持つ
 * - `parts` … 受け取った動画の塊 (`OfflineVideo.parts`)。途切れても残り、続きはその次から受け取る。読むときに `videos` が
 *   1 本の `video` につないで出すので、観る側は塊を扱わなくてよい
 * - `outbox` … オンラインに戻ったときにサーバへ伝えること (いまは削除だけ)
 * - `resume` … オフライン中に進んだ視聴位置。復帰時にまとめて送る
 */

import { encodedCodec } from "./encoded-codec";
import { CODEC_LABEL } from "./hw";
import {
  ENCODED_ORDER,
  type EncodedSource,
  type PlayAxis,
} from "./ts/playback";
import type { PartStore } from "./offline-receive";
import type { PartsHeld } from "./stream-parts";

/**
 * **どれを落とすか。** エンコード済みのファイルのうち、AV1 → H.265 → H.264 の順で `playable` (その
 * ファイルをこの端末で観られるか) が通る最初のもの (観る画面と同じ順。`ts/playback.ts` の `ENCODED_ORDER`)。コーデックは
 * 置き場の名前で見分ける (`encodedCodec`。H.264 だけでエンコードした録画は主がもう `… [H264].mkv`)。
 * どれも観られなければ投げる (保存できても観られないため)
 */
export async function offlineSource(
  rec: {
    library_path: string | null;
    hevc_path: string | null;
    alt_path: string | null;
  },
  playable: (
    codec: (typeof ENCODED_ORDER)[number],
    source: EncodedSource,
  ) => Promise<boolean>,
): Promise<EncodedSource> {
  const files = (
    [
      ["encoded", rec.library_path],
      ["hevc", rec.hevc_path],
      ["alt", rec.alt_path],
    ] as const
  ).flatMap(([source, path]) => {
    const codec = path === null ? "mpeg2" : encodedCodec(path);
    return codec === "mpeg2" ? [] : [{ source, codec }];
  });
  files.sort(
    (a, b) => ENCODED_ORDER.indexOf(a.codec) - ENCODED_ORDER.indexOf(b.codec),
  );
  for (const file of files) {
    if (await playable(file.codec, file.source)) return file.source;
  }
  throw new Error(
    files.length === 0
      ? "エンコード済みのファイルがありません"
      : `再生できない形式です (${files.map((file) => CODEC_LABEL[file.codec]).join("・")} をデコードできません)`,
  );
}

const DB = "denpa-offline";
/** 2 で `parts` を足した (前に保存したものは `video` のまま読める) */
const VERSION = 2;

/** 落とした録画 1 本。付属のデータは取れなかったら無いまま (観るときに諦める) */
export interface OfflineVideo {
  id: number;
  name: string;
  /** 局名。/offline の一覧に出す */
  serviceName: string;
  startAt: number;
  /** 実際に録れた長さ (ms)。無ければ null */
  durationMs: number | null;
  /** どれを落としたか (`saveOffline`)。主が端末でデコードできなければ hevc (H.265) か alt (H.264) */
  source: EncodedSource;
  /**
   * 何回目の試みか (でたらめな文字列)。**やり直しと前回の残骸を見分ける印。**
   * 前回の失敗を中止してからやり直すとき、その中止の通知が遅れて届いても、
   * 印が違えば新しい控えに触らない (`service-worker/index.ts` の `heldFor`)
   */
  attempt?: string;
  /**
   * `downloading` は Background Fetch がまだ運んでいる最中。
   * `failed` は**消さずに残す**。失敗した瞬間の通知 (トースト) は一瞬で、
   * 控えごと消すと「無かったことになった」ように見える。行に残して、やり直す
   * 入口にする
   */
  state: "downloading" | "ready" | "failed";
  downloadedAt: number;
  /** 動画の実体。downloading の間は無い */
  video?: Blob;
  /**
   * 動画を塊で持っているときの塊の数 (`parts` の置き場)。受け取り終えたら入れる。
   * 全部をメモリに抱えると落とされる (`stream-parts.ts`)。読むときは `videos.get` / `all` が `video` につないで出す
   */
  parts?: number;
  /** 動画の大きさ (サーバの答え)。受け取った大きさがこれに届いて初めて `ready` になる */
  videoBytes?: number;
  /** 塊で持っているときの動画の形式 (`Content-Type`)。つないだ `video` に付ける */
  videoType?: string;
  /**
   * 字幕 (`captions.json`)。以前は画像字幕 (PGS) を `captions` に持っていたが、もう読まない
   * (前に保存した控えに残っていても、使わないだけで害は無い)
   */
  captionText?: unknown;
  poster?: Blob;
  chapters?: unknown;
  databroadcast?: unknown;
}

interface OutboxItem {
  id: number;
  op: "delete";
  /** 何を消すのか、処理の記録に名前で残す */
  name: string;
  queuedAt: number;
}

interface ResumeItem {
  id: number;
  /** 再生位置 (秒)。サーバの `POST …/resume` と同じ形式 */
  at: number;
  length: number;
  /** `at` の物差し (`POST …/resume` の `source`)。無ければサーバの既定 (観る画面と同じ決め方) */
  axis?: PlayAxis;
  updatedAt: number;
}

/**
 * Background Fetch の登録 ID。`rec-<録画ID>-<どちらを落とすか>-<試みの印>`。
 *
 * **試みの印を含める。** 同じ ID が生きている間は再登録できない
 * (`There already is a registration for the given id`)。前回の失敗の残骸が
 * ブラウザに残っていると、やり直しがそのまま断られていた。試みごとに
 * 変えれば必ず登録でき、残骸は登録前に中止する (offline.svelte.ts)
 */
export function fetchId(
  id: number,
  source: EncodedSource,
  attempt: string,
): string {
  return `rec-${id}-${source}-${attempt}`;
}

/** その録画の登録 ID か。残骸を探して中止するときの当たり判定 */
export function fetchIdPrefix(id: number): string {
  return `rec-${id}-`;
}

/** 登録 ID を読み戻す。Background Fetch の成否イベントは ID しか持っていない */
export function parseFetchId(
  value: string,
): { id: number; source: EncodedSource; attempt: string } | null {
  // 印の無い古い形式 (rec-42-encoded) も読める。付ける前に預けたぶんが残っていることがある
  const m = /^rec-(\d+)-(encoded|hevc|alt)(?:-([a-z0-9]+))?$/.exec(value);
  if (m === null) return null;
  return {
    id: Number(m[1]),
    source: m[2] as EncodedSource,
    attempt: m[3] ?? "",
  };
}

/**
 * 落とすものの一覧。動画 + 観るのに要る付属のデータ。
 *
 * **先頭に付ける接頭辞 (前段のもの。server/paths.ts) は呼ぶ側 (offline.svelte.ts) が付ける。** ここは
 * Service Worker からも読まれ、パスの形でどのデータかを見分ける (`kindOf`) ので、ルートからのパスのまま持つ
 */
export function downloadRequests(id: number, source: EncodedSource): string[] {
  return [
    `/api/recordings/${id}/file?source=${source}`,
    `/api/recordings/${id}/captions.json`,
    `/api/recordings/${id}/chapters`,
    `/api/recordings/${id}/databroadcast`,
    `/api/recordings/${id}/poster`,
  ];
}

/** URL がどのデータか。Background Fetch の結果を仕分けるのに使う */
export function kindOf(
  url: string,
): "video" | "captionText" | "chapters" | "databroadcast" | "poster" | null {
  const path = new URL(url, "http://x").pathname;
  if (path.endsWith("/file")) return "video";
  if (path.endsWith("/captions.json")) return "captionText";
  if (path.endsWith("/chapters")) return "chapters";
  if (path.endsWith("/databroadcast")) return "databroadcast";
  if (path.endsWith("/poster")) return "poster";
  return null;
}

/**
 * 落としたものを控えの正しい置き場に仕舞う。**SW の受け取りとページ主導の
 * フォールバックで同じ仕分け** (どちらか片方だけ直すと形式が食い違う)。
 * 動画は塊に分けて書くので、ここでは扱わない (`offline-receive.ts`・SW)
 */
export async function storeResponse(
  held: OfflineVideo,
  url: string,
  response: Response,
): Promise<void> {
  const kind = kindOf(url);
  if (kind === null || kind === "video") return;
  if (kind === "poster") held.poster = await response.blob();
  else held[kind] = await response.json().catch(() => undefined);
}

type Store = "videos" | "outbox" | "resume" | "parts";
const STORES: Exclude<Store, "parts">[] = ["videos", "outbox", "resume"];

/** 動画の塊 1 つ。`[id, index]` で引く (同じ録画の塊は index の順に並ぶ) */
interface VideoPart {
  id: number;
  index: number;
  blob: Blob;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, VERSION);
    req.onupgradeneeded = () => {
      for (const name of STORES)
        if (!req.result.objectStoreNames.contains(name))
          req.result.createObjectStore(name, { keyPath: "id" });
      if (!req.result.objectStoreNames.contains("parts"))
        req.result.createObjectStore("parts", { keyPath: ["id", "index"] });
    };
    req.onsuccess = () => {
      const db = req.result;
      // 別のタブや SW がバージョンを上げようとしたら、この接続を閉じて譲る
      // (閉じないと、上げる側の open が待たされる)
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
}

/**
 * 1 つ読み書きする。**トランザクションが確定するまで待つ。** `put` の受付 (`success`) が済んでも、Blob の中身は
 * 確定までの間に書き込まれ、端末の空きが足りなければそこで失敗する。受付で「書けた」と返していた頃は、
 * 書けていないのに「保存した」と伝えていた (Android の Chrome 133 で確認)
 */
async function tx<T>(
  store: Store,
  mode: IDBTransactionMode,
  run: (s: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(store, mode);
      const req = run(transaction.objectStore(store));
      transaction.oncomplete = () => resolve(req.result);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

/** 1 つの置き場の読み書き。どの置き場も `id` で引く */
function table<T>(store: Store) {
  return {
    get: (id: number) => tx<T | undefined>(store, "readonly", (s) => s.get(id)),
    all: () => tx<T[]>(store, "readonly", (s) => s.getAll()),
    put: (value: T) => tx(store, "readwrite", (s) => s.put(value)),
    remove: (id: number) => tx(store, "readwrite", (s) => s.delete(id)),
  };
}

/**
 * サーバへ送るまで控えておく置き場。`sent` は送り終えた行を消す。**送っている間に書き直された行は残す**
 * (`at` が変わる)。読むのと消すのを 1 つのトランザクションで済ませ、間に書き直されないようにする
 */
function queue<T extends { id: number }>(
  store: "outbox" | "resume",
  at: (item: T) => number,
) {
  return {
    ...table<T>(store),
    sent: (item: T) =>
      tx<T | undefined>(store, "readwrite", (s) => {
        const req: IDBRequest<T | undefined> = s.get(item.id);
        req.addEventListener("success", () => {
          if (req.result !== undefined && at(req.result) === at(item))
            s.delete(item.id);
        });
        return req;
      }),
  };
}

/** その録画の塊ぜんぶ (`[id, 0]` から `[id, 最大]` まで) */
function partRange(id: number): IDBKeyRange {
  return IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
}

/** 動画の塊を 1 つ書く。ページで受け取るとき、溜まった順に呼ぶ */
async function putPart(id: number, index: number, blob: Blob): Promise<void> {
  await tx("parts", "readwrite", (s) => s.put({ id, index, blob }));
}

/** その録画の塊を全部消す。やり直す前と、控えを消すとき */
export async function clearParts(id: number): Promise<void> {
  await tx("parts", "readwrite", (s) => s.delete(partRange(id)));
}

/**
 * 受け取ってある塊の数と大きさ。先頭から番号が続いているぶんだけ数える
 * (続きはその次から受け取る。`offline-receive.ts`)
 */
export async function partsHeld(id: number): Promise<PartsHeld> {
  const rows = await tx<VideoPart[]>("parts", "readonly", (s) =>
    s.getAll(partRange(id)),
  );
  let parts = 0;
  let bytes = 0;
  for (const row of rows) {
    if (row.index !== parts) break;
    parts += 1;
    bytes += row.blob.size;
  }
  return { parts, bytes };
}

/**
 * **1 つの録画の塊を書くのは 1 か所だけにする。** ページと SW、開いている 2 つのタブが同じ録画を受け取ると、
 * 同じ番号の塊を書き合う。先に書いている側が終わるまで待つ。
 *
 * Background Fetch が運んでいる間、ページは同じ録画を受け取らない (`watchRunning`)。重なるのは、運び終えてから
 * SW が始めるまでの間に画面を開いたときだけ。ページが先なら、SW は待ったあと、保存済みと分かって何もしない
 */
export async function ownParts(
  id: number,
  run: () => Promise<void>,
): Promise<void> {
  await navigator.locks.request(`denpa-offline-${id}`, run);
}

/** その録画の塊の置き場 (`offline-receive.ts`・`offline-chunks.ts` に渡す) */
export function partStore(id: number): PartStore {
  return {
    held: () => partsHeld(id),
    put: (index, part) => putPart(id, index, part),
    clear: () => clearParts(id),
  };
}

/** 動画を受け取り終えた行 */
export function completed(
  held: OfflineVideo,
  got: PartsHeld & { type: string },
): OfflineVideo {
  return {
    ...held,
    state: "ready",
    downloadedAt: Date.now(),
    parts: got.parts,
    videoBytes: got.bytes,
    // 続きをリクエストせずに揃っていたら、返事の形式が無い。保存するのはいつも Matroska
    videoType: got.type || "video/x-matroska",
  };
}

/**
 * 塊で持っている動画を 1 本の `video` につなぐ。**中身は写さない。** 置き場から出した
 * Blob はファイルを指しているだけなので、つないでもメモリには載らない。
 * 塊が欠けていたら (書いている途中で落とされた) `video` 無しで返す
 */
async function joinParts(held: OfflineVideo): Promise<OfflineVideo> {
  if (held.parts === undefined) return held;
  const parts = await tx<VideoPart[]>("parts", "readonly", (s) =>
    s.getAll(partRange(held.id)),
  );
  if (parts.length !== held.parts) {
    const { video: _, ...rest } = held;
    return rest;
  }
  return {
    ...held,
    video: new Blob(
      parts.map((p) => p.blob),
      { type: held.videoType ?? "" },
    ),
  };
}

const videoRows = table<OfflineVideo>("videos");

/**
 * **動画の無い「保存済み」は「失敗」として読む。** 大きさを確かめていなかった頃 (v2.81.1 まで) に、中身が空のまま
 * 「保存済み」になった行が残っていることがある。再試行の入口を出す
 */
function checked(held: OfflineVideo): OfflineVideo {
  return held.state === "ready" && (held.video?.size ?? 0) === 0
    ? { ...held, state: "failed" }
    : held;
}

/**
 * 落とした録画。**塊で持っているものも、読むときは `video` がつながった形で出す**
 * (観る画面と /offline は塊を扱わない)。書くときはつないだ `video` を行に戻さない
 * (塊と二重に持つことになる)。消すときは塊も消す
 */
export const videos = {
  get: async (id: number) => {
    const held = await videoRows.get(id);
    return held === undefined ? undefined : checked(await joinParts(held));
  },
  /** 行だけ (塊をつながない) */
  row: (id: number) => videoRows.get(id),
  all: async () =>
    Promise.all(
      (await videoRows.all()).map(async (held) =>
        checked(await joinParts(held)),
      ),
    ),
  put: (value: OfflineVideo) => {
    if (value.parts === undefined) return videoRows.put(value);
    const { video: _, ...rest } = value;
    return videoRows.put(rest);
  },
  remove: async (id: number) => {
    await videoRows.remove(id);
    await clearParts(id);
  },
};
export const outbox = queue<OutboxItem>("outbox", (item) => item.queuedAt);
export const resumeQueue = queue<ResumeItem>(
  "resume",
  (item) => item.updatedAt,
);

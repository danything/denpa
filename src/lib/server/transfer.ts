import { Database } from "bun:sqlite";
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { and, asc, count, eq, gt, inArray, or } from "drizzle-orm";

import { pad, size as formatSize } from "../format";
import { config } from "./config";
import { bootstrap, closeDatabase, MIGRATIONS, orm } from "./db";
import { freeBytes } from "./disk";
import { fileSize } from "./fsx";
import {
  isLibraryId,
  readLibraryFile,
  syncDir,
  writeJsonFile,
  writeLibraryFile,
} from "./library-file";
import {
  encodeJobs,
  recordedHistory,
  recordings,
  reservations,
  rules,
} from "./schema";
import {
  hasMarker,
  isUnc,
  libraryFile,
  markerIds,
  markerName,
  missingParent,
  newId,
  readFile as readLibrarySetting,
  writeFailure,
  writeMarker,
} from "./storage";
import { PARTIAL } from "./storage-copy";
import { readTar, type TarSource, writeTar } from "./tar";

/**
 * **denpa を別の機械へ移す** (設定の「連携」の「denpa を別の機械へ移す」。docs/migrate.md「別の機械へ移す」)。
 *
 * 書き出すのは DB の写しとロゴの置き場 (`logos/`。局ロゴ・CM 検出のために覚えたロゴ・衛星の中継の控え) だけ。
 * **録画のファイルは入れない。** 録画はユーザーがフォルダごと写す (denpa は録画をファイルとして持ち出す機能を持たない)。
 * Windows・Mac では、古い機械の HDD を挿して保存先に選べば、写さずにそのまま使える (`chooseStorage`。`library.json` を書くのは `swapAtBoot`)。
 *
 * 取り込めるのは、まだ使っていない denpa だけ。送られたファイルを検証し、写しに drizzle の migrate を当て、
 * 録画のファイルが置き場にあるかを数えてから、次の起動の最初で入れ替える (`swapAtBoot`)。
 * 動いている DB を差し替えると、予約やエンコードの待ち行列などメモリにある状態が古いまま残るので、
 * 入れ替えはプロセスの再起動に任せる。
 *
 * **形式のバージョンは持たない。** 中身を決めるのは写しの `__drizzle_migrations` だけで、上げるのは
 * 起動と同じ drizzle の migrate。`denpa-export.json` は画面に出すためだけで、無くても取り込める
 */

/** 書き出しのファイルの中の名前 */
const MANIFEST = "denpa-export.json";
const DB_ENTRY = "denpa.db";
const LOGOS = "logos";

/** 送るときの 1 回の大きさの上限。画面は 256 KiB ずつ送る (本文の上限 `BODY_SIZE_LIMIT` は既定 512K) */
export const CHUNK_LIMIT = 512 * 1024;
/** 送れるファイルの大きさの上限 (縮めたもの) */
const UPLOAD_LIMIT = 4 * 1024 ** 3;
/** 開いたときの中身の合計とエントリの数の上限。縮めたものが膨らみすぎるのを止める */
const EXTRACT_LIMITS = { maxBytes: 4 * 1024 ** 3, maxEntries: 50_000 };
/** 送りかけのまま放っておかれたものを消すまで */
const ABANDON_AFTER = 24 * 60 * 60_000;
/** 置き場に無い録画の一覧に出す数 */
const MISSING_LIST = 50;

export class TransferError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** 書き出したときの控え (`denpa-export.json`)。画面に出すだけで、検証には使わない */
interface Manifest {
  version: string;
  exportedAt: number;
  counts: Counts;
  /**
   * 書き出した denpa が保存先に置いた目印ファイルの `id` (`library.json`)。保存先を選んでいなければ null。
   * 取り込みで HDD を保存先に選んだとき、HDD から消す目印ファイルはこの `id` のものだけにする。
   * この欄の無い古い書き出しなら、ほかの目印ファイルを消さない
   */
  libraryId?: string | null;
}

interface Counts {
  rules: number;
  reservations: number;
  recordings: number;
  logos: number;
}

/** 送り始めに伝えるファイルの情報。同じファイルなら続きから送る */
interface UploadMeta {
  name: string;
  size: number;
  lastModified: number;
}

/** 置き場を確かめた結果。**この機械の** `ENCODED_DIR`・`RAW_DIR` で引く */
interface FileCheck {
  /** 削除済みでない録画のうち、ファイルがあったもの */
  present: number;
  /** エンコードしたものが無い (取り込むと起動直後の照合が削除済みにする) */
  missing: number;
  /** 元の TS だけの録画 (エンコード待ち・失敗・エンコードしない設定) で、TS が無いもの */
  rawMissing: number;
  /** 置き場の外の絶対パスで持っていて、そこに無いもの (Windows で書かれた古い行など) */
  outside: number;
  /** 待っているエンコードのうち、元の TS が無いもの */
  jobsMissing: number;
  /** `present` のうち、エンコードしたもの (主・H.265・H.264 のどれか) が保存先 (選んだ場所か `ENCODED_DIR`) の中で見つかったもの */
  stored: number;
  /** `stored` で最初に見つかったファイルの、保存先からの相対パス。無ければ null */
  probe: string | null;
  /** `probe` の大きさ (バイト)。無ければ null */
  probeSize: number | null;
  /** 無いものの先頭から (名前と DB にある場所) */
  list: { name: string; path: string }[];
}

export interface CheckResult {
  manifest: Manifest | null;
  counts: Counts;
  files: FileCheck;
  /** 無いものがあるか。あれば「取り込み」は 2 回押しにする */
  blocked: boolean;
  /** 録画を探した保存先。コピーせずに使う場所を選んでいなければ null (この機械の `ENCODED_DIR` で探した) */
  storage: string | null;
}

interface TransferStatus {
  /** まだ使っていない denpa か (取り込めるのはこのときだけ) */
  empty: boolean;
  upload: (UploadMeta & { received: number }) | null;
  /** 送ったファイルを開いて確かめ終えたか */
  prepared: boolean;
  /** 入れ替えを待っている (次の起動で入れ替わる) */
  ready: boolean;
  /** いちばん近い予約の始まり。書き出したあと古い denpa を止めてもらうために出す */
  nextReservation: number | null;
  /** 録画中か、エンコードを待っている・している録画の数 (`busyRecordings`)。0 でなければ書き出しの上に件数を出す (書き出しは止めない) */
  working: number;
  /** コピーせずに使う保存先を選べる denpa か (Windows・Mac で、設定の「録画」で保存先を選んでいない・移している途中でない) */
  storageChoosable: boolean;
  /** Windows か。ネットワークの共有 (UNC) も選べる */
  storageWindows: boolean;
  /**
   * 起動の最初に入れ替えなかった理由 (選んだ保存先に目印ファイルを書けなかった・入れ替えを待つ間に録画やルールができた)。
   * 画面に「取消」と一緒に出す
   */
  swapBlocked: string | null;
}

const root = () => join(config.dataDir, "transfer");
const uploadMeta = () => join(root(), "upload.json");
const uploadPart = () => join(root(), "upload.part");
const staging = () => join(root(), "staging");
const prepared = () => join(root(), "staging.json");
const ready = () => join(root(), "ready");
/** 別の機械へ移す画面で選んだ、コピーせずに使う保存先 (`{ path }`)。取り込むまでは `library.json` に書かない */
const storageChoice = () => join(root(), "storage.json");
/** 取り込むと決めた保存先 (`ReadyStorage`)。`ready/denpa.db` より先に置く */
const readyStorage = () => join(ready(), "storage.json");
/**
 * 起動の最初で DB を置く直前に `ready/storage.json` を改名したもの。これがあれば DB はもう置いたか置く途中なので、
 * 次の起動は保存先を替える続きをする。`storage.json` のままなら DB を置く前の跡で、`denpa.db` が無ければ捨てる
 */
const readyCommit = () => join(ready(), "storage-commit.json");

/** 取り込むと決めた保存先 */
interface ReadyStorage {
  path: string;
  /** 新しい目印ファイルの `id` */
  id: string;
  /**
   * 書き出した denpa の目印ファイルの `id` (`Manifest.libraryId`)。HDD から消すのはこれだけ。
   * 書き出しに欄が無かった (古いバージョンの書き出し) ときは無く、ほかの目印ファイルを消さない
   */
  previous?: string | null;
  /**
   * 取り込みを押したときに、選んだ場所で見つかったエンコードしたものの本数 (`FileCheck.stored`)。
   * 起動の最初に目印ファイルを書く前に、同じディスクかを見るのに使う (`placeMarker`)
   */
  found?: number;
  /** そのとき見つかった録画 1 本について、選んだ場所からの相対パス (`FileCheck.probe`)。`placeMarker` で同じディスクかを見る */
  probe?: string | null;
  /** `probe` の大きさ (バイト)。`placeMarker` は、ある上に大きさも同じときだけ同じディスクとみなす */
  probeSize?: number | null;
}

/** `ready/` の保存先を読む。無ければ null。**読めない中身は例外にする** (起動をやめる。`library.json` と同じ) */
function readReadyStorage(file: string): ReadyStorage | null {
  const base = readLibraryFile(file);
  if (base === null) return null;
  if (base.path === undefined || base.id === undefined)
    throw new Error(`${file} の path・id を読めません`);
  const raw = readJson<Record<string, unknown>>(file) ?? {};
  const value: ReadyStorage = { path: base.path, id: base.id };
  if ("previous" in raw)
    value.previous = isLibraryId(raw["previous"]) ? raw["previous"] : null;
  const found = raw["found"];
  if (typeof found === "number" && Number.isSafeInteger(found) && found >= 0)
    value.found = found;
  // 選んだ場所の中を指すかは `placeMarker` が見る
  const probe = raw["probe"];
  if (typeof probe === "string") value.probe = probe;
  const probeSize = raw["probeSize"];
  if (
    typeof probeSize === "number" &&
    Number.isSafeInteger(probeSize) &&
    probeSize >= 0
  )
    value.probeSize = probeSize;
  return value;
}

/**
 * コピーせずに使う保存先を、この画面で選べる OS か。**Windows・Mac だけ** (ボリュームの直下の `denpa` を探す)。
 * Android はアプリだけの置き場の下になるので、この流れは作らない (手で写す)
 */
function storageSelectable(platform: string = process.platform): boolean {
  return platform === "win32" || platform === "darwin";
}

/** 起動の最初に入れ替えなかった理由 (`swapAtBoot`) */
let swapBlocked: string | null = null;

let exporting = false;
/** 開いて確かめている最中。2 つ同時に開かない */
let working = false;

/** 取り込みの途中か (送りかけ・確かめ終えて待っている・入れ替えを待っている) */
function importing(): boolean {
  return existsSync(uploadMeta()) || existsSync(join(ready(), DB_ENTRY));
}

/**
 * 書き出しか取り込みの途中か。**この間は EPGStation・EDCB の引き継ぎも断る** (1 回に 1 つだけ)
 */
export function busy(): boolean {
  return exporting || importing();
}

export const BUSY_MESSAGE =
  "denpa の書き出しか取り込みの途中です。取り込みをやめるなら「denpa を別の機械へ移す」の取消を押してください";

/**
 * まだ使っていないか。**録画・ルール・録画の履歴・手動予約が 1 件も無い**こと。
 * 番組表と局は入れたばかりでも持っているが、数えない (丸ごと置き換える)
 */
function isEmpty(): boolean {
  const one = (rows: { n: number } | undefined) => (rows?.n ?? 0) > 0;
  return !(
    one(orm().select({ n: count() }).from(recordings).get()) ||
    one(orm().select({ n: count() }).from(rules).get()) ||
    one(orm().select({ n: count() }).from(recordedHistory).get()) ||
    one(
      orm()
        .select({ n: count() })
        .from(reservations)
        .where(eq(reservations.manual, true))
        .get(),
    )
  );
}

const NOT_EMPTY =
  "この denpa には録画・ルール・手動予約・録画の履歴のどれかがあります。取り込めるのは、まだ使っていない denpa だけです";

function assertEmpty(): void {
  if (!isEmpty()) throw new TransferError(409, NOT_EMPTY);
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

export function status(): TransferStatus {
  const meta = readJson<UploadMeta>(uploadMeta());
  const next = orm()
    .select({ start_at: reservations.start_at })
    .from(reservations)
    .where(
      and(
        eq(reservations.state, "scheduled"),
        gt(reservations.start_at, Date.now()),
      ),
    )
    .orderBy(asc(reservations.start_at))
    .limit(1)
    .get();
  return {
    empty: isEmpty(),
    upload: meta === null ? null : { ...meta, received: received() },
    prepared: existsSync(prepared()),
    ready: existsSync(join(ready(), DB_ENTRY)),
    nextReservation: next?.start_at ?? null,
    working: busyRecordings(),
    storageChoosable:
      storageSelectable() && (libraryBusy() ?? libraryChosen()) === null,
    storageWindows: process.platform === "win32",
    swapBlocked: existsSync(join(ready(), DB_ENTRY)) ? swapBlocked : null,
  };
}

// ---- 書き出す ----

/**
 * **録画中か、エンコードを待っている・している録画の数。** エンコードには CM 検出・スクランブル復号も入る
 * (どれも `encode_jobs` の待ち・実行中)。書き出したあとも、この録画のファイルは作り直されることがある。
 * 再エンコードは出来上がったときにファイルを置き換え、名前が変われば前のものを消す (`encoder.runJob`) ので、その間に録画の
 * フォルダを写すと、移した先で「置き場に無い」になることがある。画面で知らせるだけで、書き出しは止めない
 */
function busyRecordings(): number {
  const queued = orm()
    .select({ id: encodeJobs.recording_id })
    .from(encodeJobs)
    .where(inArray(encodeJobs.state, ["queued", "running"]));
  const row = orm()
    .select({ n: count() })
    .from(recordings)
    .where(
      or(eq(recordings.state, "recording"), inArray(recordings.id, queued)),
    )
    .get();
  return row?.n ?? 0;
}

/**
 * **DB の写しを取る。** 動いているまま `VACUUM INTO` で、読み取りのトランザクション 1 つぶんの
 * 一貫した写しを取る (録画やエンコードの書き込みは止めない。bun:sqlite は backup API を出していない)。
 * 写しからログインの控え (`sessions`)・ペアリングの途中 (`device_codes`)・アプリの WebView の Cookie (`app_cookies`。アプリが取り直す)・ニコニコとの連携 (`niconico_link`。
 * トークンを開く鍵は DB の隣のファイルで写しに入らないうえ、移した先では連携し直す)・番組ランキングへの参加 (`ranking_link`・`ranking_sent`・`ranking_watched`。
 * 前の機械が動き続けると、同じトークンで 2 台が送り合って票を取り消し合う。移した先ではオンにし直す。参加していたら決めた印 (設定の `rankingDecided`) も消し、移した先の検索に参加の案内を出す。観た控えは移した先では送らず、前の機械が送る)・実況のコメントの中継のトークン (`jikkyo_link`。2 台が同じトークンと書いた人の ID を使わないように。移した先で取り直す)・
 * つないだエージェント (`agents`。組んだ相手は `tls/denpa.key` に結び付いていて、移した先では組み直す) と、エージェントごとのチャンネルの写し (`agent_channels`)・
 * 受信の記録 (`channel_reception`)・機材の異常 (`agent_faults`。どちらも移した先ではエージェントの行の ID が変わる)・
 * 音声から字幕を作るのが間に合わなかった印 (設定の `autoCaptionsTooSlow`。前の機械の速さなので、移した先で測り直す) を消し、`secure_delete` と
 * `VACUUM` で消した行の中身もファイルに残さない。
 *
 * **別のスレッド (Worker) で回す。** 数百 MB の DB だと数秒かかり、その間このスレッドが止まると
 * ライブ視聴や画面が詰まる。別のプロセス (`bun -e`) にしないのは、本番の実行ファイル (Dockerfile の
 * `bun build --compile --trim`) に bun のコマンドが入っていないため
 */
const SNAPSHOT = (from: string, to: string) => `
import { Database } from "bun:sqlite";
const from = ${JSON.stringify(from)};
const to = ${JSON.stringify(to)};
const live = new Database(from, { readwrite: true, create: false });
live.exec("PRAGMA busy_timeout = 5000");
live.query("VACUUM INTO ?").run(to);
live.close();
const copy = new Database(to, { readwrite: true, create: false });
copy.exec("PRAGMA journal_mode = DELETE");
copy.exec("PRAGMA secure_delete = ON");
copy.exec("DELETE FROM sessions");
copy.exec("DELETE FROM device_codes");
copy.exec("DELETE FROM app_cookies");
copy.exec("DELETE FROM niconico_link");
// 参加していなかった家の印は残す (「参加しない」と決めたことは、移した先でも同じ。案内を出し直さない)。
// 単体テストは参加していた家 (印が消える) の側だけを置く。残る側はこの EXISTS の条件だけで決まる
copy.exec("DELETE FROM settings WHERE key = 'rankingDecided' AND EXISTS (SELECT 1 FROM ranking_link)");
copy.exec("DELETE FROM ranking_link");
copy.exec("DELETE FROM ranking_sent");
copy.exec("DELETE FROM ranking_watched");
copy.exec("DELETE FROM jikkyo_link");
// 音声から字幕を作るのが間に合わなかった印 (generated-captions.ts の TOO_SLOW)。前の機械で測った結果なので、移した先で測り直す
copy.exec("DELETE FROM settings WHERE key = 'autoCaptionsTooSlow'");
copy.exec("DELETE FROM agents");
copy.exec("DELETE FROM agent_channels");
copy.exec("DELETE FROM channel_reception");
copy.exec("DELETE FROM agent_faults");
copy.exec("VACUUM");
copy.close();
postMessage("done");
`;

async function snapshot(from: string, to: string): Promise<void> {
  const url = URL.createObjectURL(
    new Blob([SNAPSHOT(from, to)], { type: "text/javascript" }),
  );
  const worker = new Worker(url);
  try {
    await new Promise<void>((resolve, reject) => {
      worker.onmessage = () => resolve();
      worker.onerror = (event) =>
        reject(new Error(`DB の写しを取れませんでした: ${event.message}`));
      // 終わりを知らせずに Worker が終了したとき (解決したあとの terminate では何も起きない)
      worker.addEventListener("close", () =>
        reject(
          new Error("DB の写しを取れませんでした (Worker が終了しました)"),
        ),
      );
    });
  } finally {
    worker.terminate();
    URL.revokeObjectURL(url);
  }
}

/** ロゴの置き場の中で、書き出すもの (と、取り込むときに受け入れるもの) */
const LOGO_NAMES = [
  /^logos\/\d+\.png$/,
  /^logos\/satellite-relays\.json$/,
  /^logos\/cm\/\d+\/own-logo-\d+x\d+\.bin$/,
];
const LOGO_DIRS = [/^logos$/, /^logos\/cm$/, /^logos\/cm\/\d+$/];

/** 置き場の下のファイルを `logos/…` の名前で集める。書きかけ (`.writing`) などは外れる */
function logoFiles(dir: string, prefix = LOGOS): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const path = join(dir, name);
    const entry = `${prefix}/${name}`;
    let folder: boolean;
    try {
      folder = statSync(path).isDirectory();
    } catch {
      // 読んでいる間に消えた (ロゴの書き直しと重なった)
      return [];
    }
    if (folder) return logoFiles(path, entry);
    return LOGO_NAMES.some((re) => re.test(entry)) ? [entry] : [];
  });
}

function countRows(db: Database): Omit<Counts, "logos"> {
  const n = (sql: string) => (db.query(sql).get() as { n: number }).n;
  return {
    rules: n("SELECT count(*) AS n FROM rules"),
    reservations: n(
      `SELECT count(*) AS n FROM reservations WHERE state = 'scheduled' AND started_at IS NULL`,
    ),
    recordings: n(
      "SELECT count(*) AS n FROM recordings WHERE deleted_at IS NULL",
    ),
  };
}

/**
 * `YYYYMMDD-HHmm` (書き出しのファイル名)。`seconds` なら秒まで付ける
 * (入れ替えで退けた先の名前。同じ分に 2 回取り込んでも重ねない)
 */
function stamp(at: number, seconds = false): string {
  const d = new Date(at);
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${seconds ? pad(d.getSeconds()) : ""}`;
}

/**
 * 書き出す。tar を zstd で縮めながら流す。受け取る側が読み終える (かやめる) と、写しを消す。
 * 1 回に 1 つだけ。取り込みの途中も断る
 */
export async function exportArchive(): Promise<{
  stream: ReadableStream<Uint8Array>;
  filename: string;
}> {
  if (exporting) throw new TransferError(409, "書き出しの途中です");
  if (importing()) throw new TransferError(409, BUSY_MESSAGE);
  exporting = true;
  const at = Date.now();
  const work = join(root(), `export-${at}`);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    // 消せなくても (Windows で開いたままのファイルがある) 次の書き出しは断らない
    exporting = false;
    rmSync(work, { recursive: true, force: true });
  };
  try {
    mkdirSync(work, { recursive: true });
    const db = join(work, DB_ENTRY);
    await snapshot(config.dbPath, db);

    /*
     * ロゴも写しを取ってから流す。動いている denpa は書き出しの間にもロゴを書き直すので
     * (別名に書いて置き換える)、流している途中で大きさが変わらないように
     */
    const logos = logoFiles(join(config.dataDir, LOGOS)).filter((name) => {
      try {
        mkdirSync(dirname(join(work, name)), { recursive: true });
        copyFileSync(join(config.dataDir, name), join(work, name));
        return true;
      } catch {
        return false;
      }
    });
    const copy = new Database(db, { readonly: true });
    let counts: Counts;
    try {
      counts = {
        ...countRows(copy),
        logos: logos.filter((name) => name.endsWith(".png")).length,
      };
    } finally {
      copy.close();
    }
    const manifest: Manifest = {
      version: config.version,
      exportedAt: at,
      counts,
      libraryId: readLibrarySetting()?.id ?? null,
    };
    const manifestBytes = new TextEncoder().encode(
      JSON.stringify(manifest, null, 2),
    );
    const file = (name: string, path: string): TarSource => ({
      name,
      size: statSync(path).size,
      body: () => Bun.file(path).stream(),
    });
    const entries: TarSource[] = [
      {
        name: MANIFEST,
        size: manifestBytes.length,
        body: () => new Blob([manifestBytes]).stream(),
      },
      file(DB_ENTRY, db),
      ...logos.map((name) => file(name, join(work, name))),
    ];

    const reader = writeTar(entries, at)
      .pipeThrough(new CompressionStream("zstd" as CompressionFormat))
      .getReader();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { value, done } = await reader.read();
          if (done) {
            controller.close();
            cleanup();
          } else controller.enqueue(value);
        } catch (error) {
          cleanup();
          controller.error(error);
        }
      },
      async cancel(reason) {
        // 読んでいる写しを閉じてから消す
        try {
          await reader.cancel(reason);
        } finally {
          cleanup();
        }
      },
    });
    return { stream, filename: `denpa-export-${stamp(at)}.tar.zst` };
  } catch (error) {
    cleanup();
    throw error;
  }
}

// ---- 送る ----

function received(): number {
  try {
    return statSync(uploadPart()).size;
  } catch {
    return 0;
  }
}

/** 送られたもの・確かめるために開いたもの・選んだ保存先を消す (入れ替えを待っている `ready` は残す) */
function clearUpload(): void {
  for (const path of [uploadMeta(), uploadPart(), prepared(), storageChoice()])
    rmSync(path, { force: true });
  rmSync(staging(), { recursive: true, force: true });
}

/** 取り込みのために置いたものを全部消す (書き出しの写しには触らない) */
function clearImport(): void {
  clearUpload();
  rmSync(ready(), { recursive: true, force: true });
}

/**
 * 送り始める。**同じファイル (名前・大きさ・更新時刻) を送りかけていれば、続きの位置を返す**
 * (画面を開き直しても続きから送れる)。違うファイルなら前のものを消して先頭から
 */
export function beginUpload(meta: UploadMeta): {
  offset: number;
  prepared: boolean;
} {
  if (exporting) throw new TransferError(409, "書き出しの途中です");
  if (working) throw new TransferError(409, "確かめている最中です");
  if (existsSync(join(ready(), DB_ENTRY)))
    throw new TransferError(
      409,
      "取り込みはもう決まっていて、再起動を待っています",
    );
  assertEmpty();
  if (!Number.isFinite(meta.lastModified))
    throw new TransferError(400, "ファイルの更新時刻が読めません");
  if (
    !Number.isSafeInteger(meta.size) ||
    meta.size <= 0 ||
    meta.size > UPLOAD_LIMIT
  )
    throw new TransferError(
      400,
      `ファイルの大きさが読めないか、大きすぎます (${formatSize(UPLOAD_LIMIT)} まで)`,
    );

  const current = readJson<UploadMeta>(uploadMeta());
  if (
    current !== null &&
    current.name === meta.name &&
    current.size === meta.size &&
    current.lastModified === meta.lastModified
  ) {
    return { offset: received(), prepared: existsSync(prepared()) };
  }

  clearImport();
  mkdirSync(root(), { recursive: true });
  /*
   * **送る前に空きを見る。** 送ったもの・開いたもの・migrate を当てる写しで、ファイルの 3 倍ほど要る
   * (縮めてあるので開くと大きくなるが、DB は縮みにくい)
   */
  const free = freeBytes(root());
  if (free !== null && free < meta.size * 3)
    throw new TransferError(
      409,
      `DB の置き場の空きが足りません (要る量の目安 ${formatSize(meta.size * 3)}、空き ${formatSize(free)})`,
    );
  writeFileSync(
    uploadMeta(),
    JSON.stringify({
      name: String(meta.name),
      size: meta.size,
      lastModified: meta.lastModified,
    } satisfies UploadMeta),
  );
  writeFileSync(uploadPart(), new Uint8Array(0));
  return { offset: 0, prepared: false };
}

/**
 * 続きを足す。**`offset` が今の大きさと合わなければ足さずに今の大きさを返す** (409)。
 * 途中で切れたら、画面はそこから送り直す
 */
export function appendUpload(
  offset: number,
  chunk: Uint8Array,
): { offset: number } {
  const meta = readJson<UploadMeta>(uploadMeta());
  if (meta === null)
    throw new TransferError(
      409,
      "送りかけのファイルがありません。初めから選び直してください",
    );
  const have = received();
  if (offset !== have) throw new OffsetMismatch(have);
  if (chunk.length === 0 || chunk.length > CHUNK_LIMIT)
    throw new TransferError(400, "送る大きさが読めません");
  if (have + chunk.length > meta.size)
    throw new TransferError(400, "送り始めに伝えた大きさより多く送られました");
  appendFileSync(uploadPart(), chunk);
  return { offset: have + chunk.length };
}

/** 送る位置が食い違った。今の位置を返して、そこから送り直してもらう */
export class OffsetMismatch extends TransferError {
  constructor(readonly offset: number) {
    super(409, "送る位置が食い違いました");
  }
}

// ---- 開いて確かめる ----

/** 写しの migrate がどこまで当たっているか (いちばん新しいものの時刻)。表が無ければ null */
function appliedUpTo(db: Database): number | null {
  const table = db
    .query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'",
    )
    .get();
  if (table === null) return null;
  const row = db
    .query("SELECT max(created_at) AS at FROM __drizzle_migrations")
    .get() as { at: number | null };
  return row.at;
}

/** このバージョンが持っている、いちばん新しいマイグレーションの時刻 (`drizzle/meta/_journal.json`) */
function latestMigration(): number {
  const journal = JSON.parse(
    readFileSync(join(MIGRATIONS, "meta", "_journal.json"), "utf8"),
  ) as { entries: { when: number }[] };
  return Math.max(...journal.entries.map((entry) => entry.when));
}

/** sqlite_master のうち、名前と SQL まで同じであってほしいもの (トリガーとビュー) */
function triggersAndViews(db: Database): string[] {
  return (
    db
      .query(
        "SELECT type, name, sql FROM sqlite_master WHERE type IN ('trigger', 'view') ORDER BY type, name",
      )
      .all() as { type: string; name: string; sql: string | null }[]
  ).map((row) => `${row.type} ${row.name}: ${row.sql ?? ""}`);
}

/**
 * 送られたファイルを開いて、使ってよい写しかを確かめる。
 *
 * 1. tar を開く。**普通のファイルとフォルダだけ、名前は決めたものだけ** (`readTar` と下の名前の一覧)
 * 2. 写しのほうが新しいバージョンの DB なら断る (drizzle の migrate は自分より新しいものを黙って
 *    素通しし、列の確かめも余分な列では止まらないので、ここで見ないと壊れたまま動く)
 * 3. 起動と同じ `bootstrap` (migrate と列の確かめ) を写しに当てる。古い形式を読む層は持たない
 * 4. 整合性・外部キー、トリガーとビューが空の DB に migrate を当てたものと同じか
 *    (手で足したトリガーやビューは、入れ替えたあとの書き込みのたびに動いてしまう)
 */
async function prepare(): Promise<void> {
  rmSync(staging(), { recursive: true, force: true });
  rmSync(prepared(), { force: true });
  mkdirSync(staging(), { recursive: true });

  try {
    await readTar(
      Bun.file(uploadPart())
        .stream()
        .pipeThrough(new DecompressionStream("zstd" as CompressionFormat)),
      EXTRACT_LIMITS,
      (entry) => {
        if (entry.type === "dir") {
          if (!LOGO_DIRS.some((re) => re.test(entry.name)))
            throw new Error(
              `受け付けないフォルダ (${JSON.stringify(entry.name)}) が入っています`,
            );
          return null;
        }
        if (
          entry.name !== MANIFEST &&
          entry.name !== DB_ENTRY &&
          !LOGO_NAMES.some((re) => re.test(entry.name))
        )
          throw new Error(
            `受け付けない名前 (${JSON.stringify(entry.name)}) が入っています`,
          );
        const path = join(staging(), entry.name);
        mkdirSync(dirname(path), { recursive: true });
        // 同じ名前が 2 つあれば、2 つめで断る (`wx`)。ファイルのせいなので、空きが無いときと分けて 400 にする
        let fd: number;
        try {
          fd = openSync(path, "wx");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          throw new Error(
            `同じ名前 (${JSON.stringify(entry.name)}) が 2 つ入っています`,
          );
        }
        return {
          write: (chunk) => {
            for (let at = 0; at < chunk.length;)
              at += writeSync(fd, chunk, at, chunk.length - at);
          },
          close: () => closeSync(fd),
        };
      },
    );
  } catch (error) {
    // 空きが無いなど、ファイルのせいでない失敗はそのまま (送ったものは消さない)
    if ((error as NodeJS.ErrnoException).code !== undefined) throw error;
    throw new TransferError(
      400,
      `denpa の書き出したファイルとして読めません: ${(error as Error).message}`,
    );
  }

  const dbPath = join(staging(), DB_ENTRY);
  if (!existsSync(dbPath))
    throw new TransferError(
      400,
      "denpa の書き出したファイルではありません (DB が入っていません)",
    );
  const head = new Uint8Array(
    await Bun.file(dbPath).slice(0, 16).arrayBuffer(),
  );
  if (new TextDecoder().decode(head) !== "SQLite format 3\u0000")
    throw new TransferError(
      400,
      "入っている DB が SQLite のファイルではありません",
    );
  const manifest = readJson<Manifest>(join(staging(), MANIFEST));

  let db: Database;
  try {
    db = new Database(dbPath, { readwrite: true, create: false });
  } catch (error) {
    throw new TransferError(
      400,
      `DB を開けません: ${(error as Error).message}`,
    );
  }
  try {
    // 写しに仕込まれた関数呼び出しのあるビューやトリガーを、確かめる前に動かさない
    db.exec("PRAGMA trusted_schema = OFF");
    db.exec("PRAGMA journal_mode = DELETE");

    let applied: number | null;
    try {
      applied = appliedUpTo(db);
    } catch (error) {
      throw new TransferError(
        400,
        `DB が読めません: ${(error as Error).message}`,
      );
    }
    if (applied !== null && applied > latestMigration()) {
      const from =
        manifest?.version !== undefined && manifest.version !== "dev"
          ? `denpa ${manifest.version} 以上`
          : "書き出した denpa と同じか新しいバージョン";
      throw new TransferError(
        409,
        `この denpa より新しいバージョンで書き出されたファイルです。${from}に上げてから取り込んでください`,
      );
    }

    try {
      bootstrap(db);
    } catch (error) {
      throw new TransferError(400, (error as Error).message);
    }

    const integrity = db.query("PRAGMA integrity_check").all() as {
      integrity_check: string;
    }[];
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok")
      throw new TransferError(
        400,
        `DB が壊れています (${integrity
          .slice(0, 3)
          .map((row) => row.integrity_check)
          .join(" / ")})`,
      );
    if (db.query("PRAGMA foreign_key_check").all().length > 0)
      throw new TransferError(400, "DB の行どうしの繋がりが壊れています");

    const fresh = new Database(":memory:");
    try {
      bootstrap(fresh);
      const want = triggersAndViews(fresh);
      const have = triggersAndViews(db);
      if (JSON.stringify(want) !== JSON.stringify(have))
        throw new TransferError(
          400,
          "DB に denpa の作らないトリガーかビューがあります",
        );
    } finally {
      fresh.close();
    }
  } finally {
    db.close();
  }

  writeFileSync(prepared(), JSON.stringify({ manifest, at: Date.now() }));
}

/** `base` からの相対パスが、`base` の中を指すか (空・`..` で上に出る・絶対パスは外。`...` で始まる名前は中) */
function insideRelative(rel: string): boolean {
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

/**
 * DB にある場所を、この機械の置き場で引く。置き場の外の絶対パスはそのまま。
 * 相対パスでも、`..` で置き場の外を指すものは外と数える
 */
function locate(raw: string, base: string): { path: string; outside: boolean } {
  const path = isAbsolute(raw) ? raw : join(base, raw);
  return { path, outside: !insideRelative(relative(base, path)) };
}

/** 選んだ保存先 (`storage.json`)。選んでいなければ null */
function chosenStorage(): string | null {
  const value = readJson<{ path?: unknown }>(storageChoice())?.path;
  return typeof value === "string" && value !== "" ? value : null;
}

/** ファイルがあるかと、ふつうのファイルならその大きさ (`inspect` が見るもの) */
interface Seen {
  exists: boolean;
  size: number | null;
}

const MISSING: Seen = { exists: false, size: null };

function lookSync(path: string): Seen {
  try {
    const found = statSync(path);
    return { exists: true, size: found.isFile() ? found.size : null };
  } catch {
    return MISSING;
  }
}

async function lookAsync(path: string): Promise<Seen> {
  try {
    const found = await stat(path);
    return { exists: true, size: found.isFile() ? found.size : null };
  } catch {
    return MISSING;
  }
}

/**
 * 写しの件数と、録画のファイルが置き場にあるか。コピーせずに使う保存先を選んでいれば (`storage.json`)、
 * エンコードしたものはそこで探す。選んでいなければこの機械の `ENCODED_DIR` で探す。
 * ファイルを見るのは `look` (ふだんは同期。選んだ場所を確かめるときは `inspectAsync` が先に集めて渡す)
 */
function inspect(
  storage: string | null = chosenStorage(),
  look: (path: string) => Seen = lookSync,
): CheckResult {
  const encodedDir = storage ?? config.encodedDir;
  const manifest =
    readJson<{ manifest: Manifest | null }>(prepared())?.manifest ?? null;
  const db = new Database(join(staging(), DB_ENTRY), { readonly: true });
  try {
    const rows = db
      .query(
        `SELECT name, ts_path, library_path, hevc_path, alt_path, finished_at FROM recordings
         WHERE deleted_at IS NULL ORDER BY start_at`,
      )
      .all() as {
      name: string;
      ts_path: string | null;
      library_path: string | null;
      hevc_path: string | null;
      alt_path: string | null;
      finished_at: number | null;
    }[];
    const files: FileCheck = {
      present: 0,
      missing: 0,
      rawMissing: 0,
      outside: 0,
      jobsMissing: 0,
      stored: 0,
      probe: null,
      probeSize: null,
      list: [],
    };
    const note = (name: string, path: string) => {
      if (files.list.length < MISSING_LIST) files.list.push({ name, path });
    };
    for (const row of rows) {
      if (row.library_path !== null) {
        const main = locate(row.library_path, encodedDir);
        // 主が無くても、もう一方 (H.265・H.264) があれば観られる (照合で繰り上がる。`files.reconcile`)
        const others = [row.hevc_path, row.alt_path].flatMap((path) =>
          path === null ? [] : [locate(path, encodedDir)],
        );
        const found = [main, ...others].filter(
          (file) => look(file.path).exists,
        );
        if (found.length > 0) {
          files.present++;
          const inside = found.find((file) => !file.outside);
          if (inside !== undefined) {
            files.stored++;
            // 起動のときに `placeMarker` が捨てるものは選ばない。見たあとで消えたものも飛ばす
            const rel = relative(encodedDir, inside.path);
            const size = look(inside.path).size;
            if (
              files.probe === null &&
              size !== null &&
              probePath(encodedDir, rel) !== null
            ) {
              files.probe = rel;
              files.probeSize = size;
            }
          }
          continue;
        }
        if (main.outside) files.outside++;
        else files.missing++;
        note(row.name, row.library_path);
      } else if (row.ts_path !== null && row.finished_at !== null) {
        // 録り終えて、まだエンコードしていない (か、しない) もの。録画中の行は起動時に回収される
        const ts = locate(row.ts_path, config.rawDir);
        if (look(ts.path).exists) {
          files.present++;
          continue;
        }
        if (ts.outside) files.outside++;
        else files.rawMissing++;
        note(row.name, row.ts_path);
      }
    }
    const jobs = db
      .query(
        `SELECT r.ts_path AS ts_path FROM encode_jobs j JOIN recordings r ON r.id = j.recording_id
         WHERE j.state IN ('queued', 'running') AND r.deleted_at IS NULL`,
      )
      .all() as { ts_path: string | null }[];
    files.jobsMissing = jobs.filter(
      (job) =>
        job.ts_path === null ||
        !look(locate(job.ts_path, config.rawDir).path).exists,
    ).length;

    const counts: Counts = {
      ...countRows(db),
      logos: logoFiles(join(staging(), LOGOS)).filter((name) =>
        name.endsWith(".png"),
      ).length,
    };
    return {
      manifest,
      counts,
      files,
      blocked:
        files.missing + files.rawMissing + files.outside + files.jobsMissing >
        0,
      storage,
    };
  } finally {
    db.close();
  }
}

/** `inspectAsync` が同時に見るファイルの数 */
const LOOK_PARALLEL = 8;

/**
 * `inspect` と同じものを、ファイルを非同期に見て返す。選んだ場所が NAS の共有 (UNC) だと 1 つずつ同期で見ると
 * その間サーバが止まるため。1 回目に見るファイルを集め、まとめて見てから、2 回目に結果を引いて数える
 */
async function inspectAsync(storage: string): Promise<CheckResult> {
  const paths = new Set<string>();
  inspect(storage, (path) => {
    paths.add(path);
    return MISSING;
  });
  const seen = new Map<string, Seen>();
  const queue = [...paths];
  // NAS へ同時に出すリクエストを LOOK_PARALLEL 個までにする
  await Promise.all(
    Array.from({ length: LOOK_PARALLEL }, async () => {
      for (let path = queue.pop(); path !== undefined; path = queue.pop())
        seen.set(path, await lookAsync(path));
    }),
  );
  return inspect(storage, (path) => seen.get(path) ?? lookSync(path));
}

/**
 * 確かめる。送り終えていれば、初めの 1 回だけ開いて migrate を当て (`prepare`)、
 * 毎回、置き場と突き合わせる (録画のフォルダを写したあとの「再確認」は送り直さずに済む)。
 * **使えないファイルなら、送ったものを消す**
 */
export async function check(): Promise<CheckResult> {
  if (working) throw new TransferError(409, "確かめている最中です");
  const meta = readJson<UploadMeta>(uploadMeta());
  if (meta === null) throw new TransferError(409, "送ったファイルがありません");
  if (received() !== meta.size)
    throw new TransferError(409, "まだ送り終えていません");
  assertEmpty();
  working = true;
  try {
    if (!existsSync(prepared())) {
      try {
        await prepare();
      } catch (error) {
        /*
         * 検証で断ったものは送ったものごと消す。空きが無いなどのそのほかの失敗は、開きかけだけ消して
         * 送ったものは残す (空けてから確かめ直せば、送り直さずに済む)
         */
        if (error instanceof TransferError) clearImport();
        else {
          rmSync(staging(), { recursive: true, force: true });
          rmSync(prepared(), { force: true });
        }
        throw error;
      }
    }
    // NAS の共有を選んでいれば、ファイルを非同期に見る (1 つずつ同期で見ると、その間サーバが止まる)
    const storage = chosenStorage();
    return storage !== null && isUnc(storage)
      ? await inspectAsync(storage)
      : inspect();
  } finally {
    working = false;
  }
}

/**
 * 取り込む。写しとロゴを `ready/` に移し、次の起動の最初で入れ替える (`swapAtBoot`)。
 * 置き場に無い録画があれば、`force` が無い限り断る (無い行は起動直後の照合が削除済みにする)。
 * 呼んだ側がプロセスを終える (`restartSoon`)。
 *
 * 置き場は同期で見る (`inspect`)。NAS の共有でも同期のままにするのは、取り込みは 1 回だけで、このあとすぐ再起動するため
 */
export function apply(force: boolean): CheckResult {
  if (working) throw new TransferError(409, "確かめている最中です");
  if (!existsSync(prepared()))
    throw new TransferError(409, "先に確かめてください");
  assertEmpty();
  const result = inspect();
  if (result.blocked && !force)
    throw new TransferError(
      409,
      "置き場に無い録画があります。録画のフォルダを写してからもう一度確かめてください",
    );

  const storage = chosenStorage();
  if (storage !== null) {
    const refused = libraryBusy();
    if (refused !== null) throw new TransferError(409, refused);
  }

  rmSync(ready(), { recursive: true, force: true });
  mkdirSync(ready(), { recursive: true });
  writeFileSync(join(ready(), "stamp"), stamp(Date.now(), true));
  if (existsSync(join(staging(), LOGOS)))
    renameSync(join(staging(), LOGOS), join(ready(), LOGOS));
  /*
   * 選んだ保存先は、新しい `id` を決めて DB より先に置く。DB を置く rename が「入れ替えを待っている」印なので、
   * その時点で選んだ場所も揃っているようにする。`library.json` には触らない (書くのは入れ替える起動の `swapAtBoot`)
   */
  if (storage !== null) {
    const manifest =
      readJson<{ manifest: Manifest | null }>(prepared())?.manifest ?? null;
    const value: ReadyStorage = {
      path: storage,
      id: newId(),
      found: result.files.stored,
      probe: result.files.probe,
      probeSize: result.files.probeSize,
    };
    if (manifest !== null && "libraryId" in manifest)
      value.previous = isLibraryId(manifest.libraryId)
        ? manifest.libraryId
        : null;
    writeJsonFile(readyStorage(), value);
  }
  // DB を最後に置く。`ready/denpa.db` があることが「入れ替えを待っている」印
  renameSync(join(staging(), DB_ENTRY), join(ready(), DB_ENTRY));
  clearUpload();
  console.log(
    "[transfer] 取り込む DB を置きました。再起動の最初で入れ替えます",
  );
  return result;
}

/**
 * 取消。送ったもの・開いたもの・選んだ保存先・入れ替えを待っているものを消す。
 * 起動の最初に選んだ場所へ書いた目印ファイルがあれば、その `id` のものだけを消す (ほかの目印ファイルには触らない)
 */
export function cancel(): void {
  if (working) throw new TransferError(409, "確かめている最中です");
  swapBlocked = null;
  for (const file of [readyStorage(), readyCommit()]) {
    let target: ReadyStorage | null;
    try {
      target = readReadyStorage(file);
    } catch {
      continue;
    }
    if (target !== null && hasMarker(target.path, target.id))
      removeOrWarn(join(target.path, markerName(target.id)));
  }
  clearImport();
}

// ---- コピーせずに使う保存先を選ぶ ----

export const LIBRARY_BUSY_MESSAGE =
  "設定の「録画」で保存先を移している途中か、前の保存先を片付けている途中です。終わってから選んでください";

export const LIBRARY_CHOSEN_MESSAGE =
  "設定の「録画」で保存先を選んであるため、ここでは選べません。選んである保存先のまま取り込んでください";

/**
 * `library.json` に保存先 (`path`) があれば断る理由。この画面の「最初の場所」は `ENCODED_DIR` で、
 * 設定の「録画」で選んだ保存先と探す場所がずれるため
 */
function libraryChosen(platform: string = process.platform): string | null {
  return readLibrarySetting(platform)?.path !== undefined
    ? LIBRARY_CHOSEN_MESSAGE
    : null;
}

/**
 * `library.json` に移動 (`move`) か片付け (`cleanup`) があれば断る理由。取り込みで `library.json` を書き直すと、
 * 移動と片付けの記録が消え、コピーしたものや前の保存先のものが残ったままになるため
 */
function libraryBusy(platform: string = process.platform): string | null {
  const file = readLibrarySetting(platform);
  return file?.move !== undefined || file?.cleanup !== undefined
    ? LIBRARY_BUSY_MESSAGE
    : null;
}

/**
 * 別の機械へ移す画面から保存先を選べるか。選べなければ断る理由と状態コード。
 * **選べるのは、取り込みを確かめ終えた (`prepared()` がある) まだ使っていない denpa だけ**
 */
export function storageRefusal(
  platform: string = process.platform,
): TransferError | null {
  if (!storageSelectable(platform))
    return new TransferError(404, "この denpa では保存先を選べません");
  if (working) return new TransferError(409, "確かめている最中です");
  return stateRefusal(platform);
}

/**
 * `storageRefusal` のうち、確かめている最中か (`working`) のほかを見る。
 * `chooseStorage` が選んだ場所を見終えたあとに見直すのに使う (そのときは自分が `working` を立てている)
 */
function stateRefusal(platform: string): TransferError | null {
  if (existsSync(join(ready(), DB_ENTRY)))
    return new TransferError(
      409,
      "取り込みはもう決まっていて、再起動を待っています",
    );
  if (!existsSync(prepared()))
    return new TransferError(409, "先に送って確かめてください");
  if (!isEmpty()) return new TransferError(409, NOT_EMPTY);
  const busyLibrary = libraryBusy(platform) ?? libraryChosen(platform);
  return busyLibrary === null ? null : new TransferError(409, busyLibrary);
}

/**
 * 選んだ保存先を `storage.json` に書き (null なら消して `ENCODED_DIR` に戻す)、確かめ直す。
 * 場所を確かめるのは呼ぶ側 (`transfer-storage.ts`)。ここでは選べる状態かと、ほかの denpa が今使っているフォルダでないかを見る。
 * 選んだ場所のファイルは非同期に見る (`inspectAsync`)
 */
export async function chooseStorage(
  path: string | null,
  platform: string = process.platform,
): Promise<CheckResult> {
  const refused = storageRefusal(platform);
  if (refused !== null) throw refused;
  if (path === null) {
    rmSync(storageChoice(), { force: true });
    return inspect();
  }
  // 見ている間は、取り込み・取消・再確認・ほかの保存先の選択を「確かめている最中です」で断る (staging の DB を消されないように)
  working = true;
  try {
    const result = await inspectAsync(path);
    // 見ている間に変わりうるもの (録画やルールができた・設定の「録画」で保存先を選んだ) を見直す
    const again = stateRefusal(platform);
    if (again !== null) throw again;
    const inUse = inUseRefusal(path, result);
    if (inUse !== null) throw new TransferError(409, inUse);
    writeFileSync(storageChoice(), JSON.stringify({ path }));
    return result;
  } finally {
    working = false;
  }
}

/**
 * ほかの denpa が今使っているフォルダなら断る理由。目印ファイルがあるのに書き出した denpa (`Manifest.libraryId`) のものが無く、
 * 取り込む録画も 1 本も見つからないとき。選ぶと、ほかの denpa の保存先に録画を置き始めるため
 */
function inUseRefusal(path: string, result: CheckResult): string | null {
  const ids = markerIds(path);
  if (ids.length === 0 || result.files.stored > 0) return null;
  const previous = result.manifest?.libraryId;
  if (typeof previous === "string" && ids.includes(previous)) return null;
  return `${path} はほかの denpa の保存先で、書き出した denpa の目印ファイルも取り込む録画もありません。古い機械から外した HDD を選んでください`;
}

/**
 * プロセスを終える。compose (`restart: unless-stopped`)・Helm (Pod の再起動)・Mac (LaunchDaemon の KeepAlive)・Windows (install.ps1 が書く `denpa.cmd` の
 * ループ。Windows ではこの合図で待たずに終わる)・Android (アプリの常駐サービス) が起動し直し、
 * 起動の最初で入れ替わる。いつもの止まり方 (SIGTERM。`runtime.ts` の drain) で終わる。
 * 取り込みのときは空の denpa なので録画を待たない。保存先の切り替え (`storage-move.ts`) では、録画中なら終わるまで待つ
 */
export function restartSoon(): void {
  setTimeout(() => process.kill(process.pid, "SIGTERM"), 500);
}

// ---- 起動の最初 ----

/**
 * **起動の最初 (DB とロゴに触る前) に入れ替える。** `ready/` があれば、今の DB (`-wal`・`-shm` も) と
 * `logos/` を `*.before-import-<時刻>` に退け、`ready/` のものを置く。
 *
 * 途中で止まっても、もう一度起動すれば同じ結果になる。退けた先が既にあれば退け直さず、
 * DB を最後に置く (`ready/denpa.db` が残っている間は、まだ終わっていない)。
 *
 * **コピーせずに使う保存先を選んでいれば (`ready/storage.json`)、保存先も替える。** 順は次のとおりで、どこで落ちても同じ `id` でやり直せる。
 *
 * 1. 選んだ場所に目印ファイルを書く (既にあれば書かない)。**書けなければ例外にせず、DB も入れ替えずに起動を続ける。**
 *    HDD を抜いたときなどに当たる。`ready/` は残し、画面に理由と「取消」を出す (`status().swapBlocked`)。
 *    例外で起動を止めると、繰り返し再起動して画面から取消もできなくなるため。
 *    確かめたときと違うディスクが付いているように見えるときも、書かずに同じく止める (`placeMarker`)
 * 2. `ready/storage.json` を `ready/storage-commit.json` に改名する
 * 3. DB を置く
 * 4. 書き出した denpa の目印ファイル (`Manifest.libraryId`) と、古い機械で止まった移動の残り (`.denpa-move`) を消す。
 *    選んだ場所に自分の目印ファイルがあるのを確かめてから消し、無ければ (2 のあとに落ちて HDD も外れていた) 省く
 * 5. `library.json` を `{ path, id }` だけで書き直し、最後に `ready/` を消す
 *
 * 2 の改名のあとで落ちると、`storage-commit.json` が残る。1 は済んでいる (目印ファイルを書けたと確かめてから改名する) ので、
 * 次の起動では選んだ場所に繋がらなくても止めず、DB を置き終えていなければ置いて、4 と 5 をやり直す
 * (保存先は「繋がりません」の扱いになる)。
 * `denpa.db` が無く `storage.json` だけが残っているのは、`apply` が DB を置く前に落ちた跡なので、`library.json` を書かずに捨てる。
 *
 * 入れ替えを待つ間に、この denpa で録画やルールができていたら入れ替えない (`swapBlocked`)。
 *
 * 返すのは、`none` (何もしなかった・入れ替えなかった)・`swapped` (DB を入れ替えた)・
 * `storage` (保存先も替えた)。`storage` のときは、`config.encodedDir` がこの起動の初めに前の値で決まっているので、
 * 呼ぶ側 (`runtime.start`) はほかを何も始めずにプロセスを終える
 */
export function swapAtBoot(): "none" | "swapped" | "storage" {
  swapBlocked = null;
  const dir = ready();
  const db = join(dir, DB_ENTRY);
  const committed = readReadyStorage(readyCommit());
  if (!existsSync(db)) {
    /*
     * 置き終えて消す前に止まった跡。DB を置く直前に `storage-commit.json` にしてあれば、DB はもう入れ替わっているので 4 と 5 をやり直す。
     * `storage.json` のままなら、`apply` が DB を置く前に落ちた跡なので捨てる (取消と同じ)
     */
    if (committed !== null) finishStorage(committed);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    return committed === null ? "none" : "storage";
  }
  /*
   * 入れ替えを待つ間 (選んだ保存先に繋がらずに起動した間) に、この denpa で録画やルールができていれば入れ替えない。
   * 取り込めるのはまだ使っていない denpa だけで、入れ替えるとそれが消えるため。
   * 見るのは今の DB を退ける前だけにする (退けたあとは、今の DB はもう無い)
   */
  const at = readFileSync(join(dir, "stamp"), "utf8").trim() || "unknown";
  if (
    existsSync(config.dbPath) &&
    !existsSync(`${config.dbPath}.before-import-${at}`)
  ) {
    /*
     * 読めなければ (壊れている)、ログに出して入れ替えを進める。取り込みを押せたのは今の DB が空だったときだけで、
     * 今の DB は `*.before-import-<時刻>` に退けるだけで消さないので、あとから戻せる。
     * 入れ替えずに止めると、読めない DB のまま起動することになる。
     * Windows では、ほかのソフトが DB を開いたままだと退ける rename が失敗し、閉じるまで起動が止まる
     */
    let empty = true;
    try {
      empty = emptyAtBoot(config.dbPath);
    } catch (thrown) {
      console.error(
        `[transfer] 今の DB (${config.dbPath}) を読めないまま、取り込んだ DB に入れ替えます。今の DB は ${config.dbPath}.before-import-${at} に残します: ${(thrown as Error).message}`,
      );
    }
    if (!empty) {
      swapBlocked = NOT_EMPTY_SWAP;
      console.error(`[transfer] ${NOT_EMPTY_SWAP}`);
      return "none";
    }
  }
  const target = committed ?? readReadyStorage(readyStorage());
  // 改名済み (`committed`) なら目印ファイルは書けたと確かめてあるので、繋がらなくても止めずに続きをする
  if (target !== null && committed === null) {
    const refused = placeMarker(target);
    if (refused !== null) {
      swapBlocked = refused.message;
      console.error(
        `[transfer] 選んだ保存先 (${target.path}) に目印ファイルを書かず、取り込んだ DB に入れ替えませんでした: ${refused.reason}`,
      );
      return "none";
    }
    // DB を置く前に印を付ける。これより後に落ちたら、次の起動は DB が無くても保存先を替える続きをする
    renameSync(readyStorage(), readyCommit());
    syncDir(ready());
  }
  // 先にどこかが開いていても、古いファイルを開いたままにしない
  closeDatabase();
  const logos = join(config.dataDir, LOGOS);
  const aside = (path: string) => {
    const to = `${path}.before-import-${at}`;
    if (existsSync(path) && !existsSync(to)) renameSync(path, to);
  };
  // 今の DB を退けたあとの `logos/` は、前の起動が置いた取り込んだロゴのことがあるので退けない
  if (!existsSync(`${config.dbPath}.before-import-${at}`)) aside(logos);
  for (const suffix of ["", "-wal", "-shm"]) aside(`${config.dbPath}${suffix}`);
  if (existsSync(join(dir, LOGOS)) && !existsSync(logos))
    renameSync(join(dir, LOGOS), logos);
  mkdirSync(dirname(config.dbPath), { recursive: true });
  renameSync(db, config.dbPath);
  console.log(
    `[transfer] 取り込んだ DB とロゴに入れ替えました (前のものは *.before-import-${at})`,
  );
  if (target !== null) finishStorage(target);
  rmSync(dir, { recursive: true, force: true });
  return target === null ? "swapped" : "storage";
}

const NOT_EMPTY_SWAP =
  "入れ替えを待つ間に、この denpa で録画・ルール・手動予約・録画の履歴のどれかができたため、取り込んだ DB に入れ替えませんでした。「取消」を押してください";

/**
 * 起動の最初に、今の DB がまだ使っていない denpa のものかを見る (`isEmpty` と同じ 4 つ)。
 * migrate も列の確かめもかけず、素の SQL で数える。読み取り専用で開き、DB には書き込まない。
 * `-wal`・`-shm` ができても、このあと DB と一緒に退ける。
 * 表が無い (一度も起動していない) ものは 0 件と数える
 */
function emptyAtBoot(path: string): boolean {
  const db = new Database(path, { readonly: true });
  try {
    const n = (sql: string) => {
      try {
        return (db.query(sql).get() as { n: number }).n;
      } catch (thrown) {
        if (/no such table/i.test((thrown as Error).message)) return 0;
        throw thrown;
      }
    };
    return (
      n("SELECT count(*) AS n FROM recordings") === 0 &&
      n("SELECT count(*) AS n FROM rules") === 0 &&
      n("SELECT count(*) AS n FROM recorded_history") === 0 &&
      n("SELECT count(*) AS n FROM reservations WHERE manual = 1") === 0
    );
  } finally {
    db.close();
  }
}

/** 再起動を促すときの機械の呼び方 */
const machineName = () => (process.platform === "darwin" ? "Mac" : "PC");

/**
 * `probe` を `dir` の中のパスにする。`dir` の外を指すもの (空・`..` で始まる・絶対パス)、
 * Windows ではドライブ文字やストリーム名の `:` を含むものは null
 */
function probePath(
  dir: string,
  probe: string,
  platform: string = process.platform,
): string | null {
  const base = resolve(dir);
  const path = resolve(base, probe);
  const rel = relative(base, path);
  if (!insideRelative(rel)) return null;
  return platform === "win32" && rel.includes(":") ? null : path;
}

/**
 * 選んだ場所に目印ファイルを書く (`swapAtBoot` の 1)。作ってよいのは最後の 1 段 (`denpa`。UNC は入れたパスの最後の段) だけで、
 * 親が無ければ作らない (`storage.missingParent`)。
 *
 * **自分の目印ファイルがまだ無いときは、確かめたときと同じディスクに見えるときだけ書く。** 再起動の間に別のディスクが同じ場所に付くと、
 * 空のディスクを保存先にしてしまうため。同じディスクとみなすのは次のどれか。
 * - 書き出した denpa の目印ファイル (`previous`) がある
 * - 確かめたときに見つかった録画の 1 本 (`probe`) が、同じ大きさ (`probeSize`) である。選んだ場所の外を指すものは使わない
 * - 書き出した denpa が保存先を選んでいなかった (`previous` が文字列でない) うえで、確かめたときに録画が 1 本も見つからず
 *   (`found` が 0)、目印ファイルが 1 つも無い。このときだけフォルダを作る
 *
 * UNC の名前とアドレスは選ぶときだけ確かめ (`transfer-storage.ts`)、ここでは確かめ直さない。
 * ふだんの起動で `library.json` の保存先を確かめ直さないのと同じ
 *
 * 書かなければ、画面に出す文と、ログに出す理由
 */
function placeMarker(
  target: ReadyStorage,
): { message: string; reason: string } | null {
  const unreachable = (reason: string) => ({
    message: `選んだ保存先 (${target.path}) に繋がりません。繋いでから ${machineName()} を再起動するか、「取消」を押してください`,
    reason,
  });
  const missing = missingParent(target.path);
  if (missing !== null) return unreachable(missing);
  if (!hasMarker(target.path, target.id)) {
    const { previous } = target;
    const probe =
      typeof target.probe === "string"
        ? probePath(target.path, target.probe)
        : null;
    const same =
      (typeof previous === "string" && hasMarker(target.path, previous)) ||
      (probe !== null && fileSize(probe) === target.probeSize);
    // 古い機械が保存先を選んでいた (`previous` がある) なら、録画が 0 本でもその目印ファイルを手がかりにする。
    // 録画が 0 本でも、ほかの denpa の目印ファイルがあるフォルダは、確かめたときと違うディスクとみなす
    const others = markerIds(target.path);
    if (
      !same &&
      (typeof previous === "string" || target.found !== 0 || others.length > 0)
    )
      return {
        message: `選んだ保存先 (${target.path}) に、確かめたときのディスクが付いていません。そのディスクを繋いでから ${machineName()} を再起動するか、「取消」を押してください`,
        reason:
          [
            typeof previous === "string"
              ? `${markerName(previous)} がありません`
              : null,
            others.length > 0 ? `${markerName(others[0]!)} があります` : null,
            typeof target.probe !== "string"
              ? null
              : probe === null
                ? `${target.probe} は選んだ場所の外を指しています`
                : `${probe} が無いか、大きさが ${target.probeSize} バイトではありません`,
          ]
            .filter((part) => part !== null)
            .join("・") || "確かめたときに大きさを読めた録画がありません",
      };
  }
  try {
    // ここでフォルダが無いのは、確かめたときに録画が 1 本も無かったときだけ
    if (!existsSync(target.path)) mkdirSync(target.path);
    writeMarker(target.path, target.id);
  } catch (thrown) {
    const code = (thrown as NodeJS.ErrnoException).code;
    // 繋がっていても書けない (権限・Mac のプライバシー保護・SYSTEM で動いている) ときは、選ぶときと同じ直し方を出す
    if (code === "EPERM" || code === "EACCES")
      return {
        message: `${writeFailure(target.path, isUnc(target.path), thrown)}。直してから ${machineName()} を再起動するか、「取消」を押してください`,
        reason: (thrown as Error).message,
      };
    return unreachable((thrown as Error).message);
  }
  return hasMarker(target.path, target.id)
    ? null
    : unreachable(`${markerName(target.id)} を書けません`);
}

/** 消す。消せなければ (Windows で開いている・権限が無い) ログに出して残す。起動を止めないため */
function removeOrWarn(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch (thrown) {
    console.warn(
      `[transfer] ${path} を消せないため残しました: ${(thrown as Error).message}`,
    );
  }
}

/**
 * 選んだ場所に保存先を替える (`swapAtBoot` の 4 と 5)。書き出した denpa の目印ファイルと `.denpa-move` を消すのは、
 * 自分の目印ファイルがあるとき (選んだ場所に繋がっているとき) だけ。自分と書き出した denpa のほかに目印ファイルがあれば、
 * `.denpa-move` は消さない (ほかの denpa が移している途中かもしれないため)。消せないものは残して進む。
 * `library.json` を書けないときだけ例外にする (書けないまま進むと、保存先を替えずに入れ替えた DB で動くため)
 */
function finishStorage(target: ReadyStorage): void {
  if (hasMarker(target.path, target.id)) {
    // 消すのは書き出した denpa の目印ファイルだけ。同じ HDD を使っているほかの denpa のものは残す
    const previous = target.previous;
    if (typeof previous === "string" && previous !== target.id)
      removeOrWarn(join(target.path, markerName(previous)));
    // ほかの denpa も同じフォルダを使っていれば、その denpa が移している途中かもしれないので残す。
    // 書き出しに古い機械の `id` が無い (前のバージョンの書き出し) ときは、どれがほかの denpa のものか分からないので残す
    const others = markerIds(target.path).filter(
      (id) => id !== target.id && id !== previous,
    );
    if (others.length === 0 && previous !== undefined)
      removePartials(target.path);
    else
      console.warn(
        `[transfer] ${previous === undefined ? "書き出しに古い機械の id が無い" : "ほかの denpa の目印ファイルがある"}ため、${target.path} にある止まった移動の残り (*${PARTIAL}) を残しました`,
      );
  } else
    console.warn(
      `[transfer] 選んだ保存先 (${target.path}) に繋がらないため、書き出した denpa の目印ファイルと止まった移動の残りを残しました`,
    );
  writeLibraryFile(libraryFile(), { path: target.path, id: target.id });
  console.log(
    `[transfer] 保存先を ${target.path} にしました。再起動して切り替えます`,
  );
}

/**
 * 古い機械で止まった移動の残り (`<名前>.denpa-move`) を消す。選んだフォルダの下をたどらず、取り込んだ DB の録画の場所
 * (`library_path`・`hevc_path`・`alt_path`) に `.denpa-move` を付けたもののうち、選んだ場所の中にあるものだけを消す。
 * DB は置き終えたもの (`config.dbPath`) を読み取り専用で開く。読めなければ何も消さない
 */
function removePartials(dir: string): void {
  let rows: {
    library_path: string | null;
    hevc_path: string | null;
    alt_path: string | null;
  }[];
  try {
    const db = new Database(config.dbPath, { readonly: true });
    try {
      rows = db
        .query(
          "SELECT library_path, hevc_path, alt_path FROM recordings WHERE library_path IS NOT NULL OR hevc_path IS NOT NULL OR alt_path IS NOT NULL",
        )
        .all() as typeof rows;
    } finally {
      db.close();
    }
  } catch (thrown) {
    console.warn(
      `[transfer] 取り込んだ DB を読めないため、止まった移動の残りを残しました: ${(thrown as Error).message}`,
    );
    return;
  }
  const base = resolve(dir);
  for (const row of rows)
    for (const raw of [row.library_path, row.hevc_path, row.alt_path]) {
      if (raw === null) continue;
      const path = resolve(base, `${raw}${PARTIAL}`);
      if (insideRelative(relative(base, path)) && existsSync(path))
        removeOrWarn(path);
    }
}

/** 送りかけのまま 1 日たったものと、止まって残った書き出しの写しを消す (`runtime.ts` の片付けの周期) */
export function pruneTransfer(): void {
  if (!existsSync(root())) return;
  if (!exporting) {
    for (const name of readdirSync(root()))
      if (name.startsWith("export-"))
        rmSync(join(root(), name), { recursive: true, force: true });
  }
  if (working || existsSync(join(ready(), DB_ENTRY))) return;
  try {
    if (Date.now() - statSync(uploadPart()).mtimeMs > ABANDON_AFTER) {
      clearImport();
      console.log("[transfer] 送りかけのまま 1 日たった取り込みを消しました");
    }
  } catch {
    // 送りかけは無い
  }
}

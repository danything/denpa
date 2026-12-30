import { type Dirent, existsSync, rmdirSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  max,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";

import { HW_CODECS, type HwCodec } from "#lib/hw.js";

import { escapeRegExp } from "../redact";
import { ownsTs } from "../source";
import type { Recording } from "../types";
import { dropCaptionIndex, pruneCaptionIndex } from "./caption-index";
import { config } from "./config";
import { affected, now, orm } from "./db";
import { emit } from "./events";
import {
  DELETING,
  finishRemoval,
  type Presence,
  presence,
  pruneEmptyDirs,
  removeIfExists,
  removeInBackground,
} from "./fsx";
import { encodedCandidates, encodedPaths, libraryCandidates } from "./library";
import { measureDir } from "./measure-material";
import { removeSidecars, SIDECAR_SUFFIXES } from "./metadata";
import {
  clips,
  cmMaterials,
  deletedRecordings,
  encodeJobs,
  generatedCaptions,
  jikkyoSaves,
  recordedLength,
  recordedRecording,
  recordings,
  reservations,
} from "./schema";
import {
  chosenLibrary,
  reachable,
  readReachable,
  unreachableReason,
} from "./storage";

// nosemgrep: javascript_dos_rule-non-literal-regexp -- 定数の接尾辞をエスケープして作る
const SIDECAR_ORPHAN = new RegExp(
  `^(.+?)(?:${SIDECAR_SUFFIXES.map(escapeRegExp).join("|")})$`,
  "i",
);

/**
 * 録画ファイルの実体まわり。
 *
 * 削除は denpa の画面からする。外から (ファイルマネージャや別のマシンから)
 * 消されることもあるので、DB と実体を突き合わせて消えたものを一覧から落とす仕組みも持つ。
 */

/**
 * 録画のファイルを消し、行を削除済みにする。**動画と元の TS の実体は裏で消す** (`fsx.removeInBackground`)。
 * 戻った時点で元の名前では見えず、行も削除済みになっている
 */
export function deleteRecordingFiles(
  recording: Recording,
  reason: string,
): void {
  // いくつものコーデックでエンコードしていれば最大 3 本ある。どれもサイドカーごと消す
  for (const path of encodedPaths(recording)) {
    removeInBackground(path);
    // サイドカー (サムネイル・データ放送・字幕) も一緒に。取り残すと片付かないゴミになる
    removeSidecars(path);
    pruneEmptyDirs(path);
  }
  // 取り込んだ TS はユーザーのファイルなので消さない (`source.ownsTs`)。行の `ts_path` だけ外す
  if (ownsTs(recording)) removeInBackground(recording.ts_path);
  markDeleted(recording.id, reason);
}

/**
 * 録画の行を削除済みにし、字幕のインデックスと保存した実況のコメントを消し、切り抜きからの行き先を外す (`deleteRecordingFiles`・`retireMissing`)。
 * 理由は `deleted_reason` に書き、`error` (録画そのものの失敗) には触らない。失敗した録画は、消したあとも「録れた」録画に入らない
 */
function markDeleted(id: number, reason: string): void {
  orm()
    .update(recordings)
    .set({
      deleted_at: now(),
      library_path: null,
      hevc_path: null,
      alt_path: null,
      ts_path: null,
      deleted_reason: reason,
      updated_at: now(),
    })
    .where(eq(recordings.id, id))
    .run();
  // 字幕のインデックスも消す (消した録画は検索に出さない。`caption-index.ts`)
  dropCaptionIndex(id);
  // 音声から作った字幕も (`generated-captions.ts`)
  orm()
    .delete(generatedCaptions)
    .where(eq(generatedCaptions.recording_id, id))
    .run();
  // 保存した実況のコメントも消す (`jikkyo-save.ts`。観る画面の過去ログに出さない)
  orm().delete(jikkyoSaves).where(eq(jikkyoSaves.recording_id, id)).run();
  // 切り抜きは残す (撮ったときの番組名を持っている)。録画への行き先だけ外す
  orm()
    .update(clips)
    .set({ recording_id: null })
    .where(eq(clips.recording_id, id))
    .run();
}

/**
 * **ファイルを消さずに、見つからない録画の行だけを直す。** 選んだ保存先 (`library.json`) があるときの照合と、
 * 移さずに保存先を切り替えたあとの行の書き換え (`storage-move.rewriteDetached`) で使う。
 *
 * - 元の TS を残している録画は、エンコードしたものの列を空にして残す。元の TS で観られるまま一覧に残る
 * - ほかの録画は削除済みにする (理由は `MISSING`)。元の TS は残していないので消すものは無い
 *
 * `deleteRecordingFiles` を呼ばないのは、同じ場所に付いた別のディスク (HDD を丸ごと写した古い写しなど) のファイルと、
 * `RAW_DIR` に残した元の TS を消さないため
 *
 * @returns 削除済みにしたら true、元の TS で残したら false
 */
export function retireMissing(recording: Recording): boolean {
  // 取り込んだ TS も、ファイルがあれば元の TS で観られる。`ts_path` があってもファイルが無ければ削除済みにする
  const kept = recording.ts_path !== null && existsSync(recording.ts_path);
  if (kept) {
    // 切り抜きの行き先と字幕のインデックスはそのまま。字幕のインデックスは `library_path` が変わったのを見て作り直す (`caption-index.ts`)
    orm()
      .update(recordings)
      .set({
        library_path: null,
        hevc_path: null,
        alt_path: null,
        updated_at: now(),
      })
      .where(eq(recordings.id, recording.id))
      .run();
    return false;
  }
  // `restoreFound` が戻すときにこの理由を外す
  markDeleted(recording.id, MISSING);
  return true;
}

/**
 * 人が消す (画面の削除と `DELETE /api/recordings/<id>`)。**録画中は消さない** (使っているチューナーと
 * 書きかけのファイルが残る)。消したら `recordings` を通知し、開いているほかの画面の一覧も取り直させる。
 *
 * **保存先に繋がらない間は、保存先にファイルがある録画を消さない** (`storage.reachable`)。消すと同じ場所に付いた別のディスクの
 * ファイルを消すおそれがあり、行だけを削除済みにすると、繋がったあとの照合 (`restoreFound`) が戻してしまうため。
 * 保存先にファイルが無い録画 (元の TS だけ・失敗した録画) は消せる
 *
 * @returns 消したら null、消さなかったら理由
 */
export function removeRecording(
  recording: Recording,
  reason: string,
): string | null {
  if (recording.finished_at === null) return "録画中は消せません";
  if (encodedPaths(recording).length > 0 && !reachable())
    return unreachableReason("削除できません");
  deleteRecordingFiles(recording, reason);
  emit("recordings");
  return null;
}

/**
 * その置き場所を**他の録画**が現に使っているか (`library_path` / `hevc_path` / `alt_path`)。
 * はぐれファイルを片付けるとき、万一の同名衝突で他の録画を巻き添えにしないために見る
 */
export function usedByOther(path: string, recordingId: number): boolean {
  return (
    orm()
      .select({ id: recordings.id })
      .from(recordings)
      .where(
        and(
          or(
            eq(recordings.library_path, path),
            eq(recordings.hevc_path, path),
            eq(recordings.alt_path, path),
          ),
          ne(recordings.id, recordingId),
        ),
      )
      .get() !== undefined
  );
}

/** 照合の結果 (`reconcile`) */
interface Reconciled {
  checked: number;
  removed: number;
  emptied: number;
  restored: number;
  unreachable: boolean;
  skipped: boolean;
  swept: number;
  strays: number;
  pruned: number;
}

/** 走っている照合と、その次に待っている照合 (`reconcile`) */
let running: Promise<Reconciled> | null = null;
let waiting: Promise<Reconciled> | null = null;

/**
 * 保存先の実体と DB を突き合わせる (`reconcileOnce`)。**重ねて走らせない。** 走っている間に呼ばれたら、
 * 終わってからもう 1 回走らせて、その結果を返す (押す直前に消したファイルを、走っている回はもう見終えているかもしれないため)。
 * 待つのは 1 回だけで、待っている間の呼び出しは同じ結果を受け取る
 */
export function reconcile(): Promise<Reconciled> {
  if (waiting !== null) return waiting;
  if (running === null) return begin();
  waiting = running
    .catch(() => {})
    .then(() => {
      waiting = null;
      return begin();
    });
  return waiting;
}

function begin(): Promise<Reconciled> {
  running = reconcileOnce().finally(() => {
    running = null;
  });
  return running;
}

/**
 * 保存先の実体と DB を突き合わせる。**両方向を見る。**
 *
 * **保存先は非同期で読む。** 5 分ごとに走るので、応答の遅い保存先 (NAS・回転を止めたディスク) を同期で読むと、
 * そのたびにライブまで止まる (`fsx.readFileSize`)。待っている間にエンコード・削除・置き直しが進むので、
 * **行とファイルに手を付ける直前に、ファイルが無いことと行が変わっていないことを確かめ直し、そこからは await を挟まない**
 *
 * - **行はあるが実体が無い。** ファイルマネージャなど外から録画を消すと、DB には
 *   実体の無い行だけが残る。削除済みに倒して一覧から外す
 * - **実体はあるが行が無い。** 動画のサイドカー (作業ファイル・サムネイル・データ放送・字幕) は
 *   動画と同じ名前で隣に置くので、動画が消えたあとに取り残されることがある
 *
 * **動画そのものには触らない。** 行の無い動画は、手で置いたものかもしれない。
 * 数だけ数えて、消すかどうかは人が決める。
 *
 * **保存先に繋がっていない回は、行を書き換えない** (`unreachable`)。保存先そのものが開けないか、
 * 2 本以上ある録画が 1 本も見つからない回をそう読む。「全部消された」と読むと、録画が全部削除済みになり、元の TS まで消す。
 * NAS に置いて、NAS の資格情報を持たないユーザー (Windows の SYSTEM) で動かしたときに起きていた。
 * 録画が 1 本だけなら、外から消したものとして削除済みにする (2 本以上を外から全部消したのは、外れたマウントと見分けられない)。
 * 削除済みにした録画のファイルが置き場に戻っていれば、行を戻す (`restoreFound`)
 *
 * **保存先を選んでいる (`library.json` がある) ときは、さらに 2 つを守る。**
 *
 * - 保存先に繋がらない回 (`storage.readReachable` が偽) は、何もしない。行を戻すのも付属ファイルと空のフォルダを片付けるのも飛ばす。
 *   別のディスクが同じ場所に付いていると、そのディスクのファイルを消してしまうため (`skipped`)
 * - 見つからない録画を `deleteRecordingFiles` に回さず、行だけを直す (`retireMissing`)。HDD を丸ごと写した古い写しが同じ場所に付いて
 *   繋がっていると判定されても、`RAW_DIR` に残した元の TS を消さないため。元の TS を残した録画は列を空にして残す (`emptied`)
 */
async function reconcileOnce(): Promise<Reconciled> {
  const library = chosenLibrary();
  // 選んでいない denpa でも、最後の 1 周の間 (`storage.isSwitching`) は偽になる
  if (!(await readReachable())) {
    console.warn(
      `[files] 保存先 (${config.encodedDir}) に繋がらないため、照合しません`,
    );
    return {
      checked: 0,
      removed: 0,
      emptied: 0,
      restored: 0,
      unreachable: true,
      skipped: true,
      swept: 0,
      strays: 0,
      pruned: 0,
    };
  }
  const restored = await restoreFound();
  const placed = orm()
    .select()
    .from(recordings)
    .where(
      and(isNotNull(recordings.library_path), isNull(recordings.deleted_at)),
    )
    .all();
  /** 行にあるファイルが在るか。1 つずつ確かめる (応答の遅い保存先で、bun が使うスレッドを埋めないため) */
  const seen = new Map<string, Presence>();
  for (const path of placed.flatMap(encodedPaths))
    seen.set(path, await presence(path));
  const gone = (path: string) => seen.get(path) === "gone";
  const missing = placed.filter((recording) =>
    encodedPaths(recording).some(gone),
  );
  const found = [...seen].filter(([, state]) => state === "here");
  let unreachable =
    placed.length > 0 &&
    ((await presence(config.encodedDir)) !== "here" ||
      (placed.length > 1 && found.length === 0));
  if (unreachable)
    console.warn(
      `[files] 保存先 (${config.encodedDir}) に録画が 1 本も見つかりません。保存先に繋がっていないとみて、削除済みにしません`,
    );
  else if (missing.length > 0) {
    // 確かめている途中で保存先が外れると、そこから先が全部「消えた」に見える。在ったものがまだ在るかを見て分ける
    const last = found.at(-1)?.[0];
    unreachable =
      !(await readReachable()) ||
      (last !== undefined && (await presence(last)) !== "here");
    if (unreachable)
      console.warn(
        `[files] 照合の途中で保存先 (${config.encodedDir}) のファイルが見えなくなりました。この回は削除済みにしません`,
      );
  }

  let removed = 0;
  let emptied = 0;
  /** 行を書き換えたか。開いている画面に知らせる (定期チェックでも、押したときでも) */
  let changed = restored > 0;
  for (const before of unreachable ? [] : missing) {
    // 確かめてからここまでの間に、同じ名前で置き直されたかもしれない
    for (const path of encodedPaths(before).filter(gone))
      seen.set(path, await presence(path));
    // 行も読み直し、変わっていれば (エンコードし終えた・消した) 次の回に任せる。ここから先は await を挟まない
    const recording = orm()
      .select()
      .from(recordings)
      .where(eq(recordings.id, before.id))
      .get();
    if (
      recording === undefined ||
      recording.updated_at !== before.updated_at ||
      recording.deleted_at !== null
    )
      continue;
    // 主でないもの (H.265・H.264) だけが外から消えたら、その控えだけ外す。主は無事なので録画は残る
    let hevc = recording.hevc_path;
    let alt = recording.alt_path;
    for (const [column, path] of [
      ["hevc_path", hevc],
      ["alt_path", alt],
    ] as const) {
      if (path === null || !gone(path)) continue;
      orm()
        .update(recordings)
        .set({ [column]: null, updated_at: now() })
        .where(eq(recordings.id, recording.id))
        .run();
      removeSidecars(path);
      changed = true;
      if (column === "hevc_path") hevc = null;
      else alt = null;
      console.log(
        `[files] 控えが保存先から消えていたので外しました: ${recording.name}`,
      );
    }
    if (!gone(recording.library_path!)) continue;
    /*
     * **主が外から消えても、もう一方が残っていれば繰り上げる** (H.265 が先、無ければ H.264。小さいほうを主にする
     * 順と同じ)。いくつものコーデックでエンコードした録画で、外から AV1 のほうだけ消されたときに録画ごと
     * 消してしまわないため。どれも無ければ、いつもどおり削除済みに倒す
     */
    const next = hevc ?? alt;
    if (next !== null) {
      orm()
        .update(recordings)
        .set({
          library_path: next,
          hevc_path: next === hevc ? null : hevc,
          alt_path: next === alt ? null : alt,
          updated_at: now(),
        })
        .where(eq(recordings.id, recording.id))
        .run();
      console.log(`[files] 主が消えたので繰り上げました: ${recording.name}`);
      changed = true;
      continue;
    }
    changed = true;
    if (library !== null && !retireMissing(recording)) {
      emptied++;
      console.log(
        `[files] 保存先から消えていたので、元の TS だけを残しました: ${recording.name}`,
      );
      continue;
    }
    if (library === null) deleteRecordingFiles(recording, MISSING);
    removed++;
    console.log(
      `[files] 保存先から消えていたので削除済みにしました: ${recording.name}`,
    );
  }

  if (changed) emit("recordings");

  // 照合の間に保存先が外れたか、別のディスクに替わっていれば、片付けない
  const left = (await readReachable())
    ? await sweepLeftovers()
    : { swept: 0, strays: 0, pruned: 0 };
  return {
    checked: placed.length,
    removed,
    emptied,
    restored,
    unreachable,
    skipped: false,
    ...left,
  };
}

/** 照合が削除済みにした録画に付ける理由 (戻したら外す) */
const MISSING = "保存先から消えていました";

/**
 * **削除済みにした録画のうち、置き場の決まった名前のファイルが在るものを戻す。** 行は消してから 2 週間残る
 * (`pruneHistory`) ので、その間に保存先に繋がれば一覧に戻る。
 *
 * 探すのは置くときと同じ名前 (`libraryCandidates`) で、エンコードしたもの (`encodedCandidates`) が先、無ければ
 * エンコードせずに置いた元の TS。主は AV1 → H.265 → H.264 の先頭 (`encoder.ts` と同じ)。
 * 画面から消した録画はファイルも消してあるので当たらない。ほかの録画が使っている名前も取らない。
 * エンコードのジョブが走っている録画は探さない。エンコードしている間に消された録画では、置いたばかりの動画をジョブが消す (`encoder.runJob`)。
 * EPGStation から引き継いだ録画のうち、拡張子が `.mkv`・`.m2ts`・`.mmts` でないもの (`.mp4` など) は、探す名前に無いので戻らない。
 * 元の TS の置き場 (`ts_path`) と切り抜きの行き先は、削除済みにしたときに外したので戻らない
 */
async function restoreFound(): Promise<number> {
  const rows = orm()
    .select()
    .from(recordings)
    .where(
      and(
        isNotNull(recordings.deleted_at),
        isNull(recordings.library_path),
        isNotNull(recordings.finished_at),
        notInArray(
          recordings.id,
          orm()
            .select({ id: encodeJobs.recording_id })
            .from(encodeJobs)
            .where(eq(encodeJobs.state, "running")),
        ),
      ),
    )
    .all();
  let restored = 0;
  for (const row of rows) {
    const names = HW_CODECS.map((codec) => ({
      codec,
      paths: encodedCandidates(row, codec),
    }));
    const plain = [".m2ts", ".mmts"].flatMap((ext) =>
      libraryCandidates(row, ext),
    );
    const here = new Set<string>();
    for (const path of [...names.flatMap(({ paths }) => paths), ...plain])
      if ((await presence(path)) === "here") here.add(path);
    // ほかの録画が使っているかは、ファイルを確かめ終えてから見る。ここから先は await を挟まない
    const find = (paths: string[]) =>
      paths.find((path) => here.has(path) && !usedByOther(path, row.id)) ??
      null;
    const encoded = names
      .map(({ codec, paths }) => ({ codec, path: find(paths) }))
      .filter((found) => found.path !== null);
    const primary = encoded[0]?.path ?? find(plain);
    if (primary === null) continue;
    const secondary = (codec: HwCodec) =>
      encoded.find((found) => found.codec === codec && found.path !== primary)
        ?.path ?? null;
    orm()
      .update(recordings)
      .set({
        library_path: primary,
        hevc_path: secondary("hevc"),
        alt_path: secondary("h264"),
        deleted_at: null,
        deleted_reason: null,
        updated_at: now(),
      })
      .where(eq(recordings.id, row.id))
      .run();
    restored++;
    console.log(
      `[files] 削除済みにした録画が保存先で見つかったので戻しました: ${row.name}`,
    );
  }
  return restored;
}

/** 動画そのものの拡張子。これの隣に置くものが「サイドカー」 */
const VIDEO_EXTENSIONS = ["m2ts", "mmts", "ts", "mkv", "mp4"];
// nosemgrep: javascript_dos_rule-non-literal-regexp -- 定数の拡張子から作る
const VIDEO = new RegExp(`\\.(?:${VIDEO_EXTENSIONS.join("|")})$`, "i");
/** EPGStation の引き継ぎの書きかけ (`migrate.ts` の `temporaryPath`)。`.epgstation-12.m2ts.migrating` は下の `TRAILING` にも当たる */
export const MIGRATING = /^\.epgstation-\d+\..+\.migrating$/;
/** 作業ファイル。動画の名前をまるごと先頭に持つ (`….m2ts.chapters.txt`) */
// nosemgrep: javascript_dos_rule-non-literal-regexp -- 定数の拡張子から作る
const TRAILING = new RegExp(
  `^(.+\\.(?:${VIDEO_EXTENSIONS.join("|")}))\\.[^/]+$`,
  "i",
);
/**
 * **エンコードの作業ファイル。** 動画の名前のあとにジョブの番号を持つ (`encoder.ts`)。
 * 書いている間の `<動画>.<ジョブ>.<コーデック>.encoding` とその隣の `.post`・`.chapters.txt`・`.audio-<PID>-<番号>.mka`、
 * チャプターの書き直しの `<動画>.<ジョブ>.post` と `<元の TS>.<ジョブ>.chapters.txt`。
 * 1 つめの括弧がジョブの番号
 */
// nosemgrep: javascript_dos_rule-non-literal-regexp -- 定数の拡張子から作る
const WORKING = new RegExp(
  `^.+\\.(?:${VIDEO_EXTENSIONS.join("|")})\\.(\\d+)\\.(?:[a-z0-9]+\\.encoding(?:\\.post|\\.chapters\\.txt|\\.audio-\\d+-\\d+\\.mka)?|post|chapters\\.txt)$`,
  "i",
);

/**
 * 触らずに置いておく、書きたてのもの。
 *
 * **これから動画になるファイルを巻き添えにしないため。** 名前だけで
 * 「元の動画が無い」と決めているので、*まだ出来ていない動画*のサイドカーは
 * 全部そう見える。エンコードは出来上がるまで `<名前>.<jobId>.<codec>.encoding` に書いていて、
 * その `.mkv` はまだどこにも無い (消すと置き換えるところで `ENOENT ... rename` になる)。
 *
 * 書いている最中なら更新時刻が新しいので、そこで避ける。名前で除外しないのは、
 * 作業ファイルの名前がこの先も増えるため。**落ちて取り残されたものも、
 * しばらく経てば普通に片付く。**
 */
const SETTLE = 60 * 60_000;

/** まだ書いている最中かもしれないもの。**読めないものも触らない** */
async function settling(path: string, at: number): Promise<boolean> {
  try {
    return at - (await stat(path)).mtimeMs < SETTLE;
  } catch {
    return true;
  }
}

/**
 * 元の動画を失ったサイドカーを片付ける。
 *
 * サイドカーは**動画と同じ名前で隣に置く**決まりなので、名前から元の動画が分かる。
 *
 * - `<動画>.…` … 作業ファイル (`.chapters.txt` など)
 * - `<動画から拡張子を取ったもの>-poster.jpg` / `.bml.jsonl` / `.captions.json` … サムネイル・録画のデータ放送・4K の局の字幕 (`SIDECAR_SUFFIXES`)
 *
 * 元の TS を残さない設定だと、TS が消えたあともサイドカーだけが残り、録るたびに積もる。
 */
async function sweepLeftovers(): Promise<{
  swept: number;
  strays: number;
  pruned: number;
}> {
  const at = now();
  const raw = await walk(config.rawDir, measureDir());
  const library = await walk(config.encodedDir, measureDir());
  // 行は、ファイルを集め終えてから読む (集めている間に置かれた録画を「実体だけ」に数えないため)
  const known = new Set(
    orm()
      .select({
        ts_path: recordings.ts_path,
        library_path: recordings.library_path,
        hevc_path: recordings.hevc_path,
        alt_path: recordings.alt_path,
      })
      .from(recordings)
      .all()
      .flatMap((row) => [
        ...(row.ts_path === null ? [] : [row.ts_path]),
        ...encodedPaths(row),
      ]),
  );

  let swept = 0;
  let strays = 0;
  // エンコーダを測る素材 (`RAW_DIR/.measure`) は録画ではない。DB に無い動画に数えず、切り出している途中のものも消さない (`measureDir`)
  for (const { files } of [raw, library]) {
    const videos = new Set(files.filter((path) => VIDEO.test(path)));
    for (const path of videos) {
      // 動画は消さない。手で置いたものかもしれないので、数えるだけ。
      // エンコードの途中で作る復号した TS (`<入力>.decoded.m2ts`) と、4K の録画を詰め替えた MP4 (`<入力>.remux.mp4`) を数に入れないよう、書きたては飛ばす
      if (!known.has(path) && !(await settling(path, at))) strays++;
    }
    for (const path of files) {
      if (videos.has(path)) continue;
      // 裏で消している途中に落ちて残ったもの (`fsx.removeInBackground`)。同じ名前の動画が置き直されていても消す
      if (path.endsWith(DELETING)) {
        if (finishRemoval(path)) swept++;
        continue;
      }
      const owner = ownerOf(path);
      if (owner === null) continue;
      if (Array.isArray(owner) && owner.some((video) => videos.has(video)))
        continue;
      if (await settling(path, at)) continue;
      // 集めてからここまでの間に、動画が置かれたか、ジョブが走り始めたかもしれない。消す直前に確かめ直す
      if (Array.isArray(owner) ? !(await allGone(owner)) : isRunning(owner))
        continue;
      removeIfExists(path);
      pruneEmptyDirs(path);
      swept++;
    }
  }

  /*
   * **すでに空のフォルダも消す。**
   *
   * 上の掃除は、ファイルを消したフォルダしか消さない。ファイルの無い
   * フォルダは `walk` のファイルの一覧に出ないので、**ずっと残る**。
   *
   * 深いものから試す。親は子が消えてはじめて空になる。ファイルか作りたてのフォルダが下にあるものは、
   * 消せないので試さない。集めたあとにファイルが置かれていれば `rmdir` が失敗する。
   * 作りたては飛ばす (エンコードがこれからファイルを置くところかもしれない)。
   *
   * **古さは消す前にまとめて見る。** 子を `rmdir` すると親の mtime が
   * いまになるので、消しながら見ると**自分の掃除で親が作りたてに見えて**
   * シリーズのフォルダだけ残る
   */
  const rest = await walk(config.encodedDir);
  /** 下に残すものがあるフォルダ */
  const occupied = new Set<string>();
  const keep = (path: string) => {
    let dir = dirname(path);
    while (!occupied.has(dir) && dir !== dirname(dir)) {
      occupied.add(dir);
      dir = dirname(dir);
    }
  };
  for (const file of rest.files) keep(file);
  const empty: string[] = [];
  for (const dir of rest.dirs.sort((a, b) => b.length - a.length)) {
    if (occupied.has(dir)) continue;
    if (await settling(dir, at)) keep(dir);
    else empty.push(dir);
  }
  let pruned = 0;
  for (const dir of empty) {
    try {
      rmdirSync(dir);
      pruned++;
    } catch {
      // 空でない。それが正常
    }
  }

  if (swept > 0)
    console.log(`[files] 元の動画の無いサイドカーを片付けました: ${swept} 件`);
  if (pruned > 0) console.log(`[files] 空のフォルダを消しました: ${pruned} 件`);
  return { swept, strays, pruned };
}

/**
 * サイドカーの持ち主。元の動画の名前の候補 (**1 つも無ければ片付ける**) か、エンコードのジョブの番号
 * (**走っていなければ片付ける**)。サイドカーでなければ null。
 *
 * **エンコードの作業ファイルは、動画があっても、そのジョブが走っていなければ片付ける** (`WORKING`)。
 * 再エンコードやチャプターの書き直しで落ちたものは、置き換える前の動画が同じ名前で残っているので、
 * 動画の有る無しだけで見ると片付けから外れていた。走っているジョブのものは、書き終えて別のコーデックを
 * エンコードしている間 (更新時刻が古くなる) も残す
 */
function ownerOf(path: string): string[] | number | null {
  // 引き継ぎの書きかけは次の実行で続きから取るので触らない。片付けは引き継ぎがする (`migrate.sweepTemporaries`)
  if (MIGRATING.test(basename(path))) return null;
  const working = WORKING.exec(path);
  if (working?.[1] !== undefined) return Number(working[1]);
  const trailing = TRAILING.exec(path);
  if (trailing?.[1] !== undefined) return [trailing[1]];
  // サムネイル・データ放送・字幕。動画の拡張子を取り替えた名前 (metadata.ts の SIDECAR_SUFFIXES)
  const base = SIDECAR_ORPHAN.exec(path);
  if (base === null) return null;
  // どの入れ物で置いたかまでは名前から分からないので、当てはまるものを全部見る
  return VIDEO_EXTENSIONS.map((extension) => `${base[1]}.${extension}`);
}

/** どれも無いか。読めなかったものがあれば、在るかもしれないので偽 */
async function allGone(paths: string[]): Promise<boolean> {
  for (const path of paths) if ((await presence(path)) !== "gone") return false;
  return true;
}

/** そのエンコードのジョブが走っているか */
function isRunning(id: number): boolean {
  return (
    orm()
      .select({ id: encodeJobs.id })
      .from(encodeJobs)
      .where(and(eq(encodeJobs.id, id), eq(encodeJobs.state, "running")))
      .get() !== undefined
  );
}

/** 置き場の下を全部集める (ファイルとフォルダを分けて)。置き場がまだ無ければ空。`skip` のフォルダは読まない */
async function walk(
  dir: string,
  skip: string | null = null,
  out = { files: [] as string[], dirs: [] as string[] },
): Promise<{ files: string[]; dirs: string[] }> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (path === skip) continue;
      out.dirs.push(path);
      await walk(path, skip, out);
    } else out.files.push(path);
  }
  return out;
}

/**
 * 消した録画の控え (`deleted_recordings`) を残す間。放送か観終えた時刻のどちらか新しいほうから数える。
 * ルールの「録ってある回」(30 日) と、1 月 1〜7 日に出す「denpa の 1 年」(前の年の 1 月 1 日まで遡る) の両方に足りる長さ
 */
const TOMBSTONE_RETENTION = 400 * 24 * 60 * 60 * 1000;

/**
 * 古い履歴を捨てる。
 *
 * 残すのは「録れたか」を後から確かめるためだけなので、期限を切って消す。
 * 対象は**終わった予約**と**消した録画の行**と、消した録画の控えだけ。ファイルが残っているものには
 * 触らない (消すかどうかは人が決める)。
 */
export function pruneHistory(): {
  reservations: number;
  recordings: number;
  jobs: number;
} {
  const cutoff = now() - config.historyRetention;

  /*
   * 録画中や予約中のものは、いつ立てたかに関係なく残す。
   * 「終わった予約」は**取り消し・録り逃し・録画しない (コピー禁止) か、もう録り始めたもの**。
   * 録り始めたあとの顛末は録画の行が持っているので、予約側では見ない。
   * **録画の行が指している予約は残す。** 何で録れたか (ルール・手動) は予約の行から引くので
   * (`/` の一覧の `rule_id`、ルールの一覧の録れた数と最後に録れた日)、消すと 2 週間より前の録画がどれも引き継いだものと同じに見える。
   * 録画の行を消した (`deleted_at` から 2 週間たった) あとの回で消える
   */
  const droppedReservations = affected(
    orm()
      .delete(reservations)
      .where(
        and(
          or(
            inArray(reservations.state, ["canceled", "missed", "skipped"]),
            isNotNull(reservations.started_at),
          ),
          lt(reservations.end_at, cutoff),
          notInArray(
            reservations.id,
            orm()
              .select({ id: recordings.reservation_id })
              .from(recordings)
              .where(isNotNull(recordings.reservation_id)),
          ),
        ),
      ),
  );

  /*
   * 実体はもう無い (deleted_at が立つときに消してある)。**録れた録画は、行を消す前に控え (`deleted_recordings`) に写す。**
   * ルールの「録ってある回」と「denpa の 1 年」の数は 14 日より長く要るため。失敗した録画は写さない。
   * 写すのと消すのは 1 つのトランザクションでする。途中で落ちても、控えと行の両方にある録画も、どちらにも無い録画も作らない
   */
  const expired = and(
    isNotNull(recordings.deleted_at),
    lt(recordings.deleted_at, cutoff),
  );
  const droppedRecordings = orm().transaction((tx) => {
    tx.insert(deletedRecordings)
      .select(
        tx
          .select({
            id: recordings.id,
            service_name: recordings.service_name,
            name: recordings.name,
            series: recordings.series,
            description: recordings.description,
            extended: recordings.extended,
            series_episode: recordings.series_episode,
            start_at: recordings.start_at,
            length_ms: recordedLength().as("length_ms"),
            watched_at: recordings.watched_at,
          })
          .from(recordings)
          .where(
            and(
              expired,
              recordedRecording(),
              // 録画中の行は消さない (`removeRecording` が断り、照合と保存先の切り替えは保存先に置いた録り終えた行だけを見る) ので、
              // ここで外れる行は無い。「denpa の 1 年」と同じく、録り終えた録画だけを数える印として書いておく
              isNotNull(recordings.finished_at),
            ),
          ),
      )
      .run();
    return affected(tx.delete(recordings).where(expired));
  });

  // 控えは、放送か観終えた時刻のどちらか新しいほうから期限を切る
  orm()
    .delete(deletedRecordings)
    .where(
      lt(
        sql`max(${deletedRecordings.start_at}, coalesce(${deletedRecordings.watched_at}, 0))`,
        now() - TOMBSTONE_RETENTION,
      ),
    )
    .run();

  // 録画の行を消したら、ぶら下がっていたエンコードの記録も要らない
  orm()
    .delete(encodeJobs)
    .where(
      notInArray(
        encodeJobs.recording_id,
        orm().select({ id: recordings.id }).from(recordings),
      ),
    )
    .run();
  /*
   * CM 検出の材料の控えも。スキーマの `onDelete: cascade` は外部キーを有効にしていない (`PRAGMA foreign_keys`) ので効かない。
   * 行を消すのはここと、録画の途中でやめた録画 (`recorder.skipDuplicate`・`moveReservation`。エンコードする前なので控えは無い) だけなので、ここで消す
   */
  orm()
    .delete(cmMaterials)
    .where(
      notInArray(
        cmMaterials.recording_id,
        orm().select({ id: recordings.id }).from(recordings),
      ),
    )
    .run();
  // 保存した実況のコメントも同じ (`jikkyo-save.ts`)
  orm()
    .delete(jikkyoSaves)
    .where(
      notInArray(
        jikkyoSaves.recording_id,
        orm().select({ id: recordings.id }).from(recordings),
      ),
    )
    .run();
  // 字幕のインデックスも (消すときに消しているはずのものの念のため。FTS5 の行を先に消す。`caption-index.pruneCaptionIndex`)
  pruneCaptionIndex();
  orm()
    .delete(generatedCaptions)
    .where(
      notInArray(
        generatedCaptions.recording_id,
        orm().select({ id: recordings.id }).from(recordings),
      ),
    )
    .run();

  /*
   * 終わったエンコードの記録も期限を切る (録画の行が残っていても)。
   *
   * **いちばん新しい 1 件だけは残す。** 一覧はそれを見て
   * 「いま失敗しているか」を決めているため、消してしまうと状態が読めなくなる。
   */
  const jobs = affected(
    orm()
      .delete(encodeJobs)
      .where(
        and(
          inArray(encodeJobs.state, ["done", "failed", "canceled"]),
          lt(
            sql`COALESCE(${encodeJobs.finished_at}, ${encodeJobs.created_at})`,
            cutoff,
          ),
          notInArray(
            encodeJobs.id,
            orm()
              .select({ id: max(encodeJobs.id) })
              .from(encodeJobs)
              .groupBy(encodeJobs.recording_id),
          ),
        ),
      ),
  );

  if (droppedReservations > 0 || droppedRecordings > 0 || jobs > 0) {
    console.log(
      `[files] 古い履歴を片付けました: 予約 ${droppedReservations} 件 / 録画 ${droppedRecordings} 件 / エンコード ${jobs} 件`,
    );
  }
  return {
    reservations: droppedReservations,
    recordings: droppedRecordings,
    jobs,
  };
}

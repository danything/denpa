import { mkdirSync } from "node:fs";

import { SOCKET_PATH } from "#lib/live.js";

import { followAgent } from "./agent-admin";
import { forgetAgentCard } from "./agent-cards";
import { agentDownSince, listen } from "./agent-events";
import { recordAgentFault } from "./agent-faults";
import { startDiscovery } from "./agent-mdns";
import { adoptName } from "./agent-name";
import { type Agent, listAgents, syncEnvAgentsOnBoot } from "./agents";
import { warnIfClosed, warnIfProxyHidden } from "./auth";
import { startCaptionIndex, stopCaptionIndex } from "./caption-index";
import { startJikkyoSave, stopJikkyoSave } from "./jikkyo-save";
import { config } from "./config";
import { pruneDeviceAuth } from "./device-auth";
import { checkDisk } from "./disk";
import { startMeasuring } from "./encode-measure";
import { markCleanStop, noteBoot } from "./encode-memory";
import { pump, requeueOrphanedJobs } from "./encoder";
import { readChannels, sync, syncPending, syncServicesOnly } from "./epg";
import { collectChanged, collectOnce } from "./epg-collect";
import { emit } from "./events";
import { pruneHistory, reconcile } from "./files";
import {
  startGeneratedCaptions,
  stopGeneratedCaptions,
} from "./generated-captions";
import { shortenDottedPaths, tryWrite } from "./db";
import { probe } from "./hwenc";
import { announceRestart, attend } from "./live";
import { reconcile as logoReconcile, ride, sweep } from "./logo";
import { checkPower, forgetWake } from "./power";
import {
  CHECK_EVERY as RANKING_CHECK,
  sendIfDue as sendRanking,
} from "./ranking";
import { flushLive } from "./ranking-watch";
import {
  activeRecordingIds,
  placePending,
  recoverOrphanedRecordings,
  stopRecording,
} from "./recorder";
import { restoreWidths } from "./restore-width";
import { fillSatellites } from "./satellite-lineup";
import { recheckContracts, tick } from "./scheduler";
import { forgetRawProbe } from "./scramble";
import { enableRelearn, reloadHeads } from "./series-heads";
import { prune as pruneSessions } from "./session";
import { holdInstance } from "./single";
import {
  beginDraining,
  cutRecordings,
  killChildren,
  stopsAtOnce,
} from "./shutdown";
import { load as loadLibrary } from "./storage";
import { bootStorage, moveTick, storageTick } from "./storage-move";
import { watchStorage } from "./storage-watch";
import { testTiming } from "./test-timing";
import { redeem } from "./tickets";
import { pruneTransfer, swapAtBoot } from "./transfer";
import { guardImportedOnBoot } from "./ts-import";
import { checkForUpdate } from "./update";
import { notify } from "./webhook";
import { serve } from "./ws";

let started = false;
/** スリープの様子を見る間隔 (ms。power.ts)。起こしてから録画を始めるまで (`WAKE_LEAD`。3 分) より十分短くする */
const POWER_CHECK = 30_000;
/** 新しいバージョンを確かめる間隔 (ms)。認証なしの GitHub API は 1 時間に 60 回まで */
const UPDATE_CHECK_INTERVAL = testTiming("UPDATE_CHECK_INTERVAL", 60 * 60_000);
/** 局だけをエージェントから取り直す間隔 (ms)。スキャンの結果はここで届く */
const CHANNEL_SYNC_INTERVAL = testTiming("CHANNEL_SYNC_INTERVAL", 60_000);
/** 番組表を取得し直す局を選び直す間隔 (ms)。チューナーが空いているだけ並列に回すので、短くしても取り合いにはならない */
const EPG_COLLECT_INTERVAL = testTiming("EPG_COLLECT_INTERVAL", 30 * 60_000);
/** 予約チェックの間隔 (ms)。録画を始める・止める時刻に達したかを、この刻みで確かめる */
const SCHEDULER_TICK = testTiming("SCHEDULER_TICK", 5_000);
/** 保存先の実体と DB を突き合わせる間隔 (ms)。ディスク残量の確認と、古い履歴・ログインの控え・ペアリングコードなどの片付けも同じ周期 */
const RECONCILE_INTERVAL = testTiming("RECONCILE_INTERVAL", 5 * 60_000);
/** 保存先を移している間に、追いつく周と切り替えられるかを見る間隔 (ms)。追いつく周そのものは 5 分ごと (`storage-move.CATCH_UP_EVERY`) */
const MOVE_CHECK = 60_000;
const timers: ReturnType<typeof setInterval>[] = [];
/** エージェントごとの通知の購読を止めるもの (`agents.id` →) */
const unlisten = new Map<number, () => void>();

async function guard(
  name: string,
  fn: () => Promise<unknown> | unknown,
): Promise<void> {
  try {
    await fn();
  } catch (error) {
    // ループを止めないことが最優先。次の周回で自然に復帰する
    console.error(`[${name}] ${error}`);
  }
}

function every(
  ms: number,
  name: string,
  fn: () => Promise<unknown> | unknown,
): void {
  const timer = setInterval(() => void guard(name, fn), ms);
  // このタイマーのためにイベントループを生かしておく必要はない
  timer.unref?.();
  timers.push(timer);
}

/** いま 1 回走らせて、あとは `every` と同じ */
function nowAndEvery(
  ms: number,
  name: string,
  fn: () => Promise<unknown> | unknown,
): void {
  void guard(name, fn);
  every(ms, name, fn);
}

export function start(): void {
  if (started) return;
  started = true;

  // **DB にも録画にも触る前に、ほかの denpa が動いていないかを見る** (`single.ts`)
  if (!holdInstance(config.dbPath)) {
    console.error(
      `[boot] 同じ DB (${config.dbPath}) で denpa がもう動いています。録画を壊さないように、何も変えずに終わります`,
    );
    process.exit(1);
  }

  /*
   * **取り込んだ DB に入れ替える** (設定の「連携」の「denpa を別の機械へ移す」。transfer.ts)。
   * DB とロゴに触る前にやる。取り込みはプロセスを終えて、ここで入れ替わる。
   * **入れ替えられなければ起動を止める。** 入れ替えかけのまま動くより、起動し直してやり直すほうがよい
   * (何度やっても同じ結果になる作り)。
   * **保存先も替えたら、ほかを何も始めずにその場で終える。** `config.encodedDir` はこの起動の初めに前の値で決まっているので、
   * 待つとその間に照合・エンコード・置く処理が、入れ替えた DB と前の保存先の組で走る (録画が 1 本だけの DB では照合がそれを削除済みにする)
   */
  let swapped: ReturnType<typeof swapAtBoot>;
  try {
    swapped = swapAtBoot();
  } catch (error) {
    console.error(
      `[transfer] 取り込んだ DB に入れ替えられませんでした: ${error}`,
    );
    throw error;
  }
  if (swapped === "storage") process.exit(0);

  /*
   * 前のバージョンの置き場の変数は読まない (docs/config.md「置き場を変えた」)。黙って既定に変わると
   * 空の置き場を見て「録画が全部消えた」ように見えるので、残っていたら警告する
   */
  for (const old of ["RECORDED_DIR", "LIBRARY_DIR"]) {
    if (process.env[old]) {
      console.warn(
        `[boot] ${old} はもう読みません。RAW_DIR / ENCODED_DIR か MEDIA_DIR に書き直してください`,
      );
    }
  }
  mkdirSync(config.rawDir, { recursive: true });
  // 保存先を選んでいれば作らない。外れている間に作ると、Mac では起動ディスクに書いてしまう (`storage.ensureDir`)
  if (loadLibrary() === null) mkdirSync(config.encodedDir, { recursive: true });
  tryWrite("[boot] 録画の場所", shortenDottedPaths);

  // 取り込んだ TS は、読むたびに取り込んだときのファイルかを確かめる (`recording-io` の「取り込んだ TS」)。何かを読み始める前に足す
  guardImportedOnBoot();

  /*
   * **`TUNER_AGENT_URL` と DB の `agents` を突き合わせる** (agents.ts)。環境変数から消したエージェントの行はここで消える。
   * 読めない書き方なら起動は止めず、エージェントを呼ぶたびに同じ誤りを返す
   */
  syncEnvAgentsOnBoot();

  /*
   * **ログインする方法が無ければ、無いことを起動ログに出す。** 何も設定していなければ
   * 全アクセスを断る作り (auth.configured) なので、閉まっていること自体は安全だが、
   * 気付けないと「なぜか入れない」にしか見えない。
   *
   * `DENPA_AUTOSTART=0` でも出すように、バックグラウンド処理より先に呼ぶ
   */
  warnIfClosed();
  // 前段と同じネットワークを信頼していそうなら知らせる (auth.sharedNetworks)
  warnIfProxyHidden();

  /*
   * **GPU でエンコードできるか、ffmpeg に確かめさせておく** (hwenc.ts)。数秒かかるので
   * 待たずに進む。設定画面は終わるまで「確認中」を出し、エンコードするときは
   * そのとき分かっている範囲で決める。触るのは ffmpeg だけでチューナーには行かないので、
   * `DENPA_AUTOSTART=0` でも回す
   */
  void probe();

  /*
   * **ライブ視聴のエンドポイントを開ける。** ここは `DENPA_AUTOSTART=0` でも開ける。
   * 押されたときだけ動くもので、勝手にチューナーを使いはしない。
   *
   * 認証は使い捨てのチケットで見る。ブラウザは WebSocket のハンドシェイクに `Authorization` を
   * 付けてくれないので、画面が先に `/api/live/ticket` から取ってくる (`tickets.ts`)
   */
  serve(SOCKET_PATH, {
    // **ハンドシェイクより前に見る。** ここで断れば普通の HTTP で理由を返せる
    accept: (url) => redeem(url.searchParams.get("ticket")),
    open: (connection) => attend(connection),
  });

  // 学んだシリーズの先頭を読む。再開する録画も、前と同じフォルダの名前になる (`series-heads.ts`)
  reloadHeads();

  const recovered = recoverOrphanedRecordings();
  const orphanedJobs = requeueOrphanedJobs();
  // 正常に止まった印が無く、戻したジョブがあれば落ちたものとして、録画のエンコードの本数を減らす (`encode-memory.ts`)
  noteBoot(orphanedJobs);
  if (recovered.resumed > 0 || recovered.failed > 0 || orphanedJobs > 0) {
    console.log(
      `[boot] 前回の異常終了を回収: 録画 ${recovered.resumed} 件を再開 / ` +
        `${recovered.failed} 件を失敗扱い / エンコード ${orphanedJobs} 件を再投入`,
    );
  }
  installShutdownHooks();

  /*
   * **保存先を移す処理の続き** (`storage-move.ts`)。最後の 1 周 (`finalPass`) の間は `reachable()` が偽になり、ページと `/api/*` に 503 を返す。
   * そのため照合・エンコード・置く処理・切り抜きは、この周を終えるまで何もしない (録画は `RAW_DIR` に書くので止めない)。
   * 移さずに切り替えたあとの行の書き換え (`rewriteDetached`) もここで照合より先にする。
   * 確定できなければ前の保存先に戻して再起動するので、そのあとは何もしない。
   * 確定したら、置く処理より先に保存先を 1 回確かめる (`storage-watch.watchStorage`)。UNC の保存先は確かめるまで
   * `reachable()` が偽なので、エンコードも置く処理もそれまで始めない
   */
  void guard("storage", async () => {
    if (!(await bootStorage())) return;
    await watchStorage();
    await placePending();
  });
  // 移している途中の追いつく周 (5 分ごと) と、待っているものが無くなったときの切り替え
  every(MOVE_CHECK, "storage-move", moveTick);

  /*
   * **新しいバージョンが出ていないか、GitHub に問い合わせる** (update.ts)。起動時に 1 回と
   * `UPDATE_CHECK_INTERVAL` (1 時間) おき。チューナーには行かないので `DENPA_AUTOSTART=0` でも回す
   */
  nowAndEvery(UPDATE_CHECK_INTERVAL, "update", checkForUpdate);

  if (!config.autostart) {
    console.log(
      "[boot] DENPA_AUTOSTART=0 のためバックグラウンド処理は起動しません",
    );
    return;
  }

  // いまと、番組表を取得し終えるたびに、シリーズの先頭を学び直す (`epg.settle` → `series-heads.scheduleRelearn`)
  enableRelearn();

  /*
   * 局を取り込んで、溜まっている番組表で予約を組み直す。
   * 局の一覧はエージェントが持っている (スキャンの結果) ので、そこから取る
   */
  void guard("epg", sync);
  nowAndEvery(CHANNEL_SYNC_INTERVAL, "services", syncChannels);

  /*
   * **番組表を自分で集める。**
   * チューナーが空いているだけ並列に回し、薄い局から先に行く (epg-collect.ts)。
   * 起動直後に 1 回走らせるので、初回は数分で番組表が出る
   */
  nowAndEvery(EPG_COLLECT_INTERVAL, "epg-collect", collectOnce);

  listenToAgents();

  /*
   * **LAN でエージェントを見つける** (mDNS。agent-mdns.ts)。設定の「エージェントを追加」に候補を出し、
   * 画面から登録したエージェントのアドレスが変わったら、保存した証明書で繋がるときだけ付け替える (agent-admin.followAgent)。
   * マルチキャストが届かない構成 (コンテナのブリッジ・Pod) では何も見つからないだけ
   */
  startDiscovery((found) => {
    void followAgent(found).catch((error: unknown) => {
      console.warn(`[agent] アドレスを追えませんでした: ${error}`);
    });
  });

  every(SCHEDULER_TICK, "scheduler", async () => {
    await tick();
    pump();
  });

  /*
   * **エンコーダを測る** (encode-measure.ts)。録画のエンコードの枠の外で 1 本ずつ動かし、ほかのジョブは待たせない。
   * 素材 (録画から切り出したもの) が無ければ、次の録画を待つ
   */
  startMeasuring();

  /*
   * **Windows と Mac では、録画・視聴・エンコードの間スリープさせず、次の録画の前にスリープから起こす** (power.ts)。
   * ほかの OS では何もしない
   */
  nowAndEvery(POWER_CHECK, "power", checkPower);

  /*
   * 実体と DB を突き合わせ、外から消されたものを一覧から落とす。
   *
   * inotify (fs.watch) で消した瞬間に気づけないか試したが、この構成では
   * 最初の 1 件しかイベントが来ず当てにできなかったので定期実行にしてある。
   * すぐ反映したいときは画面の「ファイルと照合」を押す。
   */
  nowAndEvery(RECONCILE_INTERVAL, "reconcile", async () => {
    /*
     * まず保存先に繋がっているかを確かめ、2 回続けて読めなければ通知する (`storage-watch.watchStorage`)。UNC の保存先は、
     * この回の照合と置く処理もこの結果を使う (`storage.reachable`)。
     * 照合より先に、移さずに切り替えたあとの行の書き換え (繋がった回) と前の保存先の片付けをする (`storage-move.storageTick`)。
     * 照合のあとで、保存先に置くのを待っている録画を置き直す (`recorder.placePending`)
     */
    await watchStorage();
    await storageTick();
    await reconcile();
    await placePending();
  });

  /*
   * ディスク残量を定期的に確かめる。埋まると始まる録画が片っ端から失敗するので、
   * 下回ったところで知らせる (disk.ts)。照合と同じ周期でよい
   */
  nowAndEvery(RECONCILE_INTERVAL, "disk", checkDisk);

  /*
   * 古い履歴を消す。終わった予約と、消した録画の行が対象。
   * 実体はもう無いので、消えて困るものはない。照合と同じ周期でよい
   */
  nowAndEvery(RECONCILE_INTERVAL, "prune", pruneHistory);
  // 送りかけのまま放っておかれた取り込みも、同じ周期で片付ける (transfer.ts)
  nowAndEvery(RECONCILE_INTERVAL, "transfer", pruneTransfer);

  /*
   * **録画の字幕を、字幕で探せるようにする** (caption-index.ts)。すでにある録画も 1 本ずつ後から埋める。
   * 起動から 1 分待ってから始め、1 本読むたびに同じだけ待つ
   */
  startCaptionIndex();
  // 放送の字幕が無い録画に、音声から字幕を作る (generated-captions.ts。設定がオンのときだけ)
  startGeneratedCaptions();
  // 録り終えた録画の実況のコメントを保存する (jikkyo-save.ts)。積んだ行は DB にあるので、止めても次の起動で続きから
  startJikkyoSave();

  /*
   * 番組名を半角に寄せて取り込んでいた頃の録画を、元の TS の EIT から放送のとおりの幅に戻す
   * (restore-width.ts)。見た録画は覚えるので、2 回目からは録り終えた新しいぶんだけ見る
   */
  nowAndEvery(RECONCILE_INTERVAL, "restore-width", async () => {
    const result = await restoreWidths();
    if (result.restored > 0 || result.missed > 0) {
      console.log(
        `[restore-width] 録画 ${result.seen} 件を見ました: 元の TS から戻した ${result.restored} 件 / ` +
          `もとから放送のとおり ${result.already} 件 / 戻せなかった ${result.missed} 件`,
      );
    }
  });

  /*
   * 切れたログインの控えを片付ける。**入れなくなる人はいない。** 切れたものは
   * 読む側 (`session.find`) が既に無視しているので、消しているのは行だけ
   */
  nowAndEvery(RECONCILE_INTERVAL, "sessions", pruneSessions);
  // 切れたペアリングコードとアプリの Cookie も同じく (device-auth.ts)
  nowAndEvery(RECONCILE_INTERVAL, "device-auth", pruneDeviceAuth);

  /*
   * 局ロゴ。放送波から取得するしかないので、持っていない局のぶんを少しずつ取得する。
   * ふだんは開いている選局を共有するので、チューナーは増えない (衛星のロゴが足りない間だけ、空いている
   * チューナーで当たりの中継を開いて待つ。`logo.awaitCarousel`)
   *
   * 起動のたびに、印 (`has_logo`) とファイルを突き合わせ直す。置き場ごと
   * 消えることは実際にあり、印だけ残っていると番組表に壊れた画像が並ぶ
   */
  void guard("logo", () => logoReconcile(true));
  every(config.logoSweepInterval, "logo", sweep);

  /*
   * **番組ランキングに予約と観た番組を送る** (ranking.ts)。参加している世帯だけ、6 時間ごとに家ごとにずらした時刻で送る。
   * ここでは送る時刻が来たかを見るだけで、参加していなければ何もしない。ライブで観ている最中の時間も 1 分ごとに控えに足す
   * (`ranking-watch.flushLive`。長く観ている間にサーバが止まっても、それまでの分を残す)
   */
  every(RANKING_CHECK, "ranking", sendRanking);
  every(RANKING_CHECK, "ranking-live", flushLive);
}

/**
 * 局の一覧をエージェントから取り込む。**BS / CS が無ければ、そのついでに放送の一覧から入れる**
 * (satellite-lineup.ts)。一覧は 1 回だけ読んで両方に使う。エージェントが後から起きても、
 * 次の周期 (`CHANNEL_SYNC_INTERVAL`。1 分) で入る。放送の一覧を読むのは数十秒かかるので待たない
 */
async function syncChannels(): Promise<void> {
  const read = await readChannels();
  syncServicesOnly(read);
  // 放送の一覧から入れるかは、エージェントごとにその控えで決める (預ける先もそのエージェント)。読めなかったエージェントは見送る
  const all = listAgents();
  for (const entry of read) {
    const agent = all.find((a) => a.id === entry.agent);
    if (agent === undefined) continue;
    void fillSatellites(agent, entry.channels).catch((error: unknown) => {
      console.warn(
        `[channels] ${agent.name} の衛星の局を入れられませんでした: ${error}`,
      );
    });
  }
}

/** 呼ばれてから `ms` 置いて `run` を 1 回呼ぶ。待っている間に呼ばれた分はまとめる */
export function settleThen(ms: number, run: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return () => {
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      run();
    }, ms);
    timer.unref?.();
  };
}

/**
 * カードが契約の更新 (EMM) を受け入れたという通知 (`card`) から、契約を確かめ直すまでの間 (ms)。
 * 1 回の受信で個別とグループの EMM を続けて受け入れることがあり (エージェントは 1 秒に 1 件ずつ渡す)、それを 1 回にまとめる
 */
const CARD_SETTLE_MS = 10_000;
const recheckAfterCard = settleThen(
  CARD_SETTLE_MS,
  () => void recheckContracts(),
);

/**
 * 全部のエージェントからの通知を受け取る (agent-events.ts。1 台に 1 つずつ繋ぐ)。上の定期実行は、通知が途切れたときの保険として残す。
 * 読めない `TUNER_AGENT_URL` のときは繋がない (起動は止めない。`start` の突き合わせと同じ)
 */
function listenToAgents(): void {
  let all: Agent[];
  try {
    all = listAgents();
  } catch (error) {
    console.error(
      `[agent] 通知を購読できません: ${error instanceof Error ? error.message : error}`,
    );
    return;
  }
  for (const agent of all) watchAgent(agent);
}

/**
 * 1 台のエージェントの通知を購読する。もう購読していれば止めてから繋ぎ直す (付け替えで宛先が変わったとき)。
 * 起動したときの全部のエージェントと、設定の「エージェント」で登録・付け替えしたときに呼ぶ (`agent-admin.ts`)。
 * 自動の処理を止めている (`DENPA_AUTOSTART=0`) ときは購読しない
 */
export function watchAgent(agent: Agent): void {
  if (!started || !config.autostart) return;
  // 繋がらないと知らせたあとの付け替えなら、繋がったときにも知らせる
  const downAt = agentDownSince(agent.id);
  unlisten.get(agent.id)?.();
  unlisten.set(agent.id, listenToAgent(agent, downAt));
}

/** 1 台のエージェントの購読を止める (設定の「エージェント」で削除したとき) */
export function unwatchAgent(agent: number): void {
  unlisten.get(agent)?.();
  unlisten.delete(agent);
}

/** 行の今の名前 (画面で変えたら、購読を繋ぎ直さずに通知に入れる)。読めなければ購読を始めたときの名前 */
function nameOf(agent: Agent): string {
  try {
    return listAgents().find((a) => a.id === agent.id)?.name ?? agent.name;
  } catch {
    return agent.name;
  }
}

function listenToAgent(agent: Agent, downAt: number | null): () => void {
  return listen(
    agent,
    (event) => {
      switch (event.name) {
        case "tuners":
          emit("tuners");
          /*
           * 誰かがチューナーを開いた、かもしれない。そこへ同じチャンネルを
           * 要求するとエージェントが選局を共有させるので、チューナーを増やさずにロゴを読める。
           * 開いた瞬間に来る通知なので、ここで共有する
           */
          void guard("logo", ride);
          break;
        case "channels":
          /*
           * スキャンで局が入れ替わった。このエージェントの控えだけ取り込み直して (ほかのエージェントは前の写しのまま)、番組表も取得し直す。
           * 局の取り込み (`sync`) が先。取得は全チャンネルで数分かかるので、局の一覧と予約はそれを待たずに変える
           * (取得も始めに局を取り込むので、`POST /api/sync` は逆の順で同じ結果になる)
           */
          void guard("epg", async () => {
            await sync(agent);
            await collectChanged();
          });
          break;
        case "card":
          /*
           * カードが契約の更新を受け入れた。番組表に契約の情報がある局は、カードに聞き直すと
           * 更新後の状態と期限が入る (12 時間ごとに確かめ直すのを待たない)
           */
          console.log(
            "[contracts] カードが契約の更新を受け入れました。10 秒後に契約を確かめ直します",
          );
          forgetAgentCard(agent.id);
          recheckAfterCard();
          break;
        case "fault":
          // 機材の異常 (IT930x のブリッジの溢れ)。エージェントを入れ替えると記録が消えるので、直前の記録と一緒に DB に残す
          recordAgentFault(agent.id, nameOf(agent), event.data);
          break;
        default:
          break;
      }
    },
    // エージェントに繋がらない状態が続いたら通知する。通知しないと、エージェントが止まっても
    // 次の録画が失敗するまで気付けない (agent-events.ts が切り替えを判定)
    (up) => {
      if (up) {
        // 落ちている間にカードや置き場が変わったかもしれない。振り分けと後からの復号の前に訊き直す
        forgetAgentCard(agent.id);
        forgetRawProbe(agent.id);
        const name = nameOf(agent);
        console.log(`[agent] ${name} に繋がりました`);
        notify({
          event: "agent.up",
          text: `エージェント「${name}」に繋がりました`,
        });
      } else {
        const name = nameOf(agent);
        console.error(`[agent] ${name} に繋がりません`);
        notify({
          event: "agent.down",
          text: `エージェント「${name}」に繋がりません。このエージェントのチューナーでは録画できません`,
        });
      }
    },
    /*
     * 局と番組表の取り込みで、このエージェントの控えを読めていなかったなら、通知に繋がったところでやり直す。
     * denpa とエージェントを同時に入れ替えると、denpa の起動直後はエージェントがまだ立っていない。
     * 待つと、局は次の定期の取り込みまで、番組表は次の取得の周期まで入らない。読み直すのはこのエージェントの控えだけ
     */
    () => {
      // 環境変数から足したエージェントの名前を、エージェントが名乗る名前にする (`AGENT_NAME`。画面で変えた名前は残す)
      void guard("agent", async () => {
        if (await adoptName(agent)) emit("tuners");
      });
      if (!syncPending(agent.id)) return;
      console.log(
        `[epg] ${agent.name} の通知に繋がりました。読めていなかった局と番組表を取り込み直します`,
      );
      void guard("epg", async () => {
        await sync(agent);
        await collectChanged();
      });
    },
    downAt,
  );
}

function stop(): void {
  // 正常に止まった印を書く。次の起動で、待ち行列に戻したジョブを落ちたものと数えない (`encode-memory.noteBoot`)
  markCleanStop();
  // 観ている画面に、このあと途切れるのは入れ替えのためだと知らせる (画面は段を下げない。`live.announceRestart`)
  announceRestart();
  for (const timer of timers) clearInterval(timer);
  timers.length = 0;
  for (const off of unlisten.values()) off();
  unlisten.clear();
  // Mac: 録画の前に起こす予約を取り消す (止まった本体のために起こさない。power.ts)
  forgetWake();
  // 字幕のインデックスを後から埋める仕事も止める (読んでいる ffmpeg も止める。caption-index.ts)
  stopCaptionIndex();
  // 音声から字幕を作る仕事も止める (generated-captions.ts)
  stopGeneratedCaptions();
  // 実況のコメントの保存も止める (jikkyo-save.ts)
  stopJikkyoSave();
  started = false;
}

/** 入口 (`server.js`) が見る名前。あちらと揃えること */
const TAKE_OVER = "__denpaTakeOverSignals";
/** 入口が読む `hold-signals.ts` が、起動の途中に来た合図を置く名前。あちらと揃えること */
const HELD = "__denpaHeldSignals";

/**
 * Pod の入れ替えなどで止められたときの後始末。
 *
 * **録画中は、終わるまで待ってから止まる。** 追記で開いているので落ちても
 * 次の起動で続きから録れるが、入れ替わるまでの十数秒はどうやっても落ちる。
 * ArgoCD の同期は待てるが、放送は待ってくれない。
 *
 * **待っている間も、始まる録画は始める** (`scheduler.ts`)。始めないでいた頃は、
 * 待っている間に始まる番組の先頭が丸ごと落ちていた。そのぶん待つ時間は伸びるが、
 * Pod はどのみち残っているので、新しく待たせるものは無い。
 * エンコードは待たない (再起動でやり直せる)。
 *
 * 待つのをやめる上限が `SHUTDOWN_WAIT`。0 にすると待たずに止まる。
 * **Kubernetes の `terminationGracePeriodSeconds`・docker compose の `stop_grace_period`・
 * Mac の plist の `ExitTimeOut` (install.sh) を、これ以上に伸ばしておくこと。** 伸ばさないと、
 * 待っている途中で SIGKILL され、待った意味が無くなる。
 */
function installShutdownHooks(): void {
  /*
   * **停止の処理は 1 度だけ。** 引き取りは 2 度ある (下) ので、`takeOverSignals` の中の印だけでは
   * 1 度目の引き取りのあとに受けた合図と、2 度目のあとに受けた合図で 2 度停止の処理を始めかねない
   */
  let draining = false;
  /*
   * **失敗しても終了する。** `drain` が例外で終わると、受け取る処理が無いので
   * **プロセスが生きたまま残り**、入れ替えが止まる。
   * catch して、使っているものだけ放して終了する
   */
  const onSignal = (signal: NodeJS.Signals) => {
    // 録画の終わりを待っている間に来たものも受ける (Android の「すぐ終了」。`shutdown.stopsAtOnce`)
    if (stopsAtOnce(signal)) hurry.abort();
    if (draining) return;
    draining = true;
    drain(signal).catch((error) => {
      console.warn(`[boot] 停止の途中で失敗しました: ${error}`);
      exit();
    });
  };
  const take = () => takeOverSignals(onSignal, onSignal);
  take();
  /*
   * **もう一度、あとから引き取り直す。** adapter-bun が後始末を登録するのは
   * `build/index.js` の**いちばん最後**で、こちら (`hooks.server.ts`) はその手前なので、
   * 最初の引き取りでは外すリスナーがまだ無い (外す理由は `takeOverSignals`)。
   * 入口の `server.js` が `build/index.js` を読み終えたところで呼ぶ。
   * `setImmediate` では足りない。adapter はアプリの初期化を `await` してから登録するので、
   * 先に走ることがありうる。
   */
  (globalThis as Record<string, unknown>)[TAKE_OVER] = (): number => {
    const taken = take();
    if (taken > 0)
      console.log(`[boot] 停止のシグナルを引き取りました (${taken} 件)`);
    return taken;
  };
}

/**
 * 停止のシグナルを**こちらで受け取る**。先に入っていた後始末は外す。
 *
 * 外すのは adapter-bun のリスナーで、SIGTERM を受けた**その場で listen を閉じる**。
 * 両方残すと、録画が終わるのを待っている間、プロセスは生きているのにポートだけ
 * 閉じて画面がどこからも開けなかった (実機で 34 分。`/proc/net/tcp` に listen が
 * 1 つも無く、当時の前段 (Traefik) は「no available server」)。
 *
 * 終了するのはこちらの `drain` の最後で `process.exit` するときだけにする (開いている応答はそこで切れる)。
 *
 * **外れたかどうかは数で分かる。** 0 なら adapter がまだ登録していないので、
 * 呼ぶ側があとでもう一度引き取る (`installShutdownHooks`)。
 *
 * **2 度目の合図でも終了しないようにする。** `once` にすると、1 度目で
 * 自分のリスナーが外れ、2 度目を受けるリスナーが無くなる。そこへ
 * デプロイがもう一度走ると、録画の途中でも既定どおりその場で終わる。
 *
 * **自分を先に入れてから、ほかを外す。** 外してから入れると、そのすき間に来た合図を受けるリスナーが無い。
 * PID 1 (コンテナ) では、そこへ来た合図は捨てられる (`hold-signals.ts`)。
 *
 * **起動の途中に来た合図を受け直す。** 入口の `hold-signals.ts` が取っておいたものがあれば、
 * 引き取ったところで来た順に受けたことにする。録画があれば待ち、無ければすぐ止まる (いつもと同じ)
 *
 * `onAgain` を渡すと、2 度目からの合図をそちらに渡す (停止の処理をやり直すかは、受け取った側が決める)
 */
export function takeOverSignals(
  onSignal: (signal: NodeJS.Signals) => void,
  onAgain?: (signal: NodeJS.Signals) => void,
): number {
  let taken = 0;
  let draining = false;
  const receive = (signal: NodeJS.Signals) => {
    // もう停止の処理の最中。2 度目からは `onAgain` に渡すだけで、停止の処理をやり直さない
    if (draining) {
      onAgain?.(signal);
      return;
    }
    draining = true;
    onSignal(signal);
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    const others = process.listeners(signal);
    process.on(signal, () => receive(signal));
    for (const other of others) process.removeListener(signal, other);
    taken += others.length;
  }
  const global = globalThis as Record<string, unknown>;
  const held = (global[HELD] ?? []) as NodeJS.Signals[];
  delete global[HELD];
  for (const signal of held) receive(signal);
  return taken;
}

/** 5 秒ごとに様子を見る。録画は分単位なので、これ以上細かく見ても意味が無い */
const DRAIN_CHECK = 5000;
/** 待っている間、これだけおきに「まだ待っている」と残す (ms) */
const DRAIN_REPORT = 60_000;

/**
 * 止まる前に画面へ送った通知 (`live.announceRestart`) が送り出されるまで待つ時間 (ms)。
 * `process.exit` はまだ送り出していないデータを捨てるので、待たないと通知が届かないことがある。短い待ちで足りると見ている (推定)
 */
const RESTART_NOTICE_FLUSH = 200;

/** 録画の終わりを待たずに止まると決まったら abort する (`shutdown.stopsAtOnce`) */
const hurry = new AbortController();

/** プロセスを終える。Android では、起動した ffmpeg などの子プロセスも終わらせる (`shutdown.killChildren`) */
function exit(): never {
  if (process.platform === "android") killChildren();
  process.exit(0);
}

/**
 * 何があっても終了する。**終了できずに残ったままにしない。**
 *
 * 実機で、消しはじめられた Pod が **40 分たっても終了しない**ことがあった
 * (録画はとうに終わり、`activeRecordingIds()` も 0、SIGTERM は捕まえていて
 * `/proc/1/status` の `SigCgt` に 15 が立っている。それでも生きている)。
 * こうなると `terminationGracePeriodSeconds` (6 時間) を使い切るまで
 * **新しい Pod が上がらない**。Recreate なので、その間ずっと古いまま。
 *
 * 待つループを回す前に**先にタイマーを掛ける**。ループの中で何が起きても、
 * `SHUTDOWN_WAIT` を過ぎたら終了する。原因が分からなくても、
 * 「入れ替えが 6 時間止まる」だけは起こさない
 */
function forceExitAfter(ms: number, why: string): void {
  // setTimeout は 2^31−1 ms (約 24.8 日) を超えると、待たずに呼ぶ
  const wait = Math.min(ms, 2 ** 31 - 1);
  const timer = setTimeout(() => {
    console.warn(`[boot] ${why}。これ以上待たずに停止します`);
    try {
      stop();
    } catch (error) {
      console.warn(`[boot] 後始末に失敗しました: ${error}`);
    }
    setTimeout(exit, RESTART_NOTICE_FLUSH);
  }, wait);
  // このタイマーのためにプロセスを残し続けない
  timer.unref?.();
}

async function drain(signal: string): Promise<void> {
  /*
   * **まず残す。** 何をしているかを先に書いておかないと、この先で失敗したときに
   * 「合図を受け取ったのかどうか」すら分からない。実際、終了しない Pod を
   * 調べたときに、記録から読み取れることが何も無かった
   */
  const recordings = activeRecordingIds().length;
  console.log(`[boot] ${signal} を受けました (録画 ${recordings} 件)`);

  if (config.shutdownWait <= 0 || recordings === 0) {
    stop();
    await Bun.sleep(RESTART_NOTICE_FLUSH);
    exit();
  }

  // ループを回す前に掛ける。**この先で何が起きても終了する**
  forceExitAfter(config.shutdownWait, "待ち時間を使い切りました");

  beginDraining();
  console.log(`[boot] 録画が終わるまで待ちます (この間も画面は開けます)`);

  const until = Date.now() + config.shutdownWait;
  let reported = Date.now();
  const hurried = new Promise<void>((resolve) =>
    hurry.signal.addEventListener("abort", () => resolve(), { once: true }),
  );
  while (
    !hurry.signal.aborted &&
    activeRecordingIds().length > 0 &&
    Date.now() < until
  ) {
    await Promise.race([Bun.sleep(DRAIN_CHECK), hurried]);
    // **待っている間もログを出力する。** 何を待っているのかが分からないと、外からは固まって見える
    if (Date.now() - reported >= DRAIN_REPORT) {
      reported = Date.now();
      console.log(
        `[boot] まだ待っています (録画 ${activeRecordingIds().length} 件)`,
      );
    }
  }

  if (hurry.signal.aborted) {
    console.log("[boot] 録画の終わりを待たず、ここまでを残して止めます");
    await cutRecordings(activeRecordingIds, stopRecording);
  }

  const left = activeRecordingIds().length;
  if (left > 0) {
    console.warn(
      `[boot] 待ち時間を使い切りました。録画 ${left} 件を残して停止します`,
    );
  } else {
    console.log("[boot] 録画が終わったので停止します");
  }
  stop();
  await Bun.sleep(RESTART_NOTICE_FLUSH);
  exit();
}

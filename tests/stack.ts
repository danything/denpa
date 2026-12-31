import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";

import { type BrowserContext, test as base } from "@playwright/test";

import { jstDate } from "../src/lib/season";
import { fakeAgentUrl } from "../src/lib/server/fake-agent";
import type { TimingName } from "../src/lib/server/test-timing";

/**
 * ワーカーごとに 1 式ずつ、denpa と偽チューナーエージェント / 偽通知先を立てる。
 *
 * 以前は 1 つのアプリと 1 つの DB を全テストで共有していたので、直列に流すしかなかった。
 * 予約も録画もルールも同じ表に入るため、2 つのテストが同時に動くと件数が合わない。
 *
 * ワーカーごとに**ポートも置き場も DB も別**にすれば、その制約が消えて素直に並べられる。
 * ファイルの中は今までどおり順番に流れる (Playwright の既定) ので、
 * 1 つのファイルの中でテストが前のテストの結果を当てにしている書き方はそのまま通る。
 */

/** 作業領域。global-setup で毎回まっさらにする */
export const TEST_ROOT = "/tmp/denpa-e2e";

/*
 * ワーカー番号ごとにずらす幅。
 * 10 ずつ空けておけば、あとでポートを 1 つ 2 つ増やしても衝突しない
 */
const STRIDE = 10;
const APP_PORT = 4173;
const AGENT_PORT = 25252;
const WEBHOOK_PORT = 8096;

/** 立ち上がりを待つ上限。ここを短くすると混んでいるマシンで落ちる */
const BOOT_TIMEOUT = 120_000;
const BOOT_POLL = 200;
/** 立ち上がりを訊く 1 回ぶんの上限。返事の来ない接続に捕まったまま BOOT_TIMEOUT を使い切らないように */
const BOOT_ASK = 5_000;

/**
 * denpa の定期処理と番組表を読む待ち時間を差し替える (`DENPA_TEST_TIMING`。src/lib/server/test-timing.ts)。
 * 定期処理は止め、テストからボタンや API で明示的に走らせる (タイミング依存を避ける)
 */
const TEST_TIMING = {
  RECONCILE_INTERVAL: 86_400_000,
  EPG_COLLECT_INTERVAL: 86_400_000,
  CHANNEL_SYNC_INTERVAL: 86_400_000,
  // 1 チャンネル読むのに待つ上限。偽エージェントは開いた直後に全部流す
  EPG_CHANNEL_TIMEOUT: 10_000,
  // 偽の放送にはほかの中継の番組表が無い。初回の全局読みで待たない
  EPG_SWEEP_SETTLE: 500,
  SCHEDULER_TICK: 500,
} satisfies Partial<Record<TimingName, number>>;

export interface Stack {
  /** このワーカーの作業領域 */
  root: string;
  appUrl: string;
  /** 偽エージェントの平文のポート。テストが `/__control/...` を呼ぶ */
  agentUrl: string;
  /** denpa が繋ぐ偽エージェントの宛先 (TLS。`TUNER_AGENT_URL`) */
  tunerAgentUrl: string;
  webhookUrl: string;
  rawDir: string;
  encodedDir: string;
  /** 録画ファイルの取り込みで指せるフォルダ (`IMPORT_DIRS`) */
  importDir: string;
  /** 偽の EPGStation (`tests/fake/epgstation.ts`)。引き継ぎの画面から繋ぐ先 */
  epgstationUrl: string;
  /** 偽の EpgTimerSrv (`tests/fake/edcb.ts`) の宛先 `127.0.0.1:<port>`。EDCB からの引き継ぎで繋ぐ先 */
  edcbTarget: string;
  /** 偽の EpgTimerSrv の振る舞いを変える HTTP (`/__control/mode`) */
  edcbControlUrl: string;
  /** 偽の denpa-hub (`tests/fake/denpa-hub.ts`)。ニコニコとの連携の中継。`/__control/mode` で断らせられる */
  hubUrl: string;
  /** これを置くと偽 ffmpeg がエンコードに失敗する */
  failFile: string;
  /** エンコーダの名前 (`libx264` など) を書いて置くと、偽 ffmpeg はそのエンコーダを使うエンコードだけ失敗する */
  failEncoderFile: string;
  /**
   * これを置くと偽 ffmpeg のエンコードが長引く (20 秒ほど)。
   * **走っている最中に押す**ものを試すのに使う (エンコード中止)
   */
  slowFile: string;
  /** ライブ視聴で偽 ffmpeg に渡された引数。エンコード方式の指定を確かめるのに使う */
  liveArgsFile: string;
  /**
   * これを置くとライブ視聴の映像側の偽 ffmpeg が、実機と同じメッセージを残して終了する。
   * **黙って消えず、画面に理由が出る**ことを確かめるのに使う
   */
  liveFailFile: string;
  /**
   * これを置くとライブ視聴の偽 ffmpeg が、字幕を持たない放送を受けた本物と同じく、字幕の出口をリクエストされたら終了する。
   * 偽の放送の PMT は既定で字幕を載せない (`/__control/captions` で載せる)
   */
  liveNoCaptionsFile: string;
  /** ライブ視聴で偽 ffmpeg に渡された TS の先頭。1 局に絞れているかを見る */
  liveTsFile: string;
  /**
   * これを置くとライブの AV1 の偽 ffmpeg が、本物の AV1 + Opus の fMP4 を流す (`tests/fake/fmp4-loop.ts`)。
   * 互換モード (canvas に描く経路) が実際にデコードして描くところまで見るのに使う
   */
  liveFmp4File: string;
  /**
   * これを `liveFmp4File` と一緒に置くと、録画をその場で流す偽 ffmpeg (`tests/fake/fmp4-out.ts`) が、実時間の何倍かでしか出せない
   * エンコードのふりをする。中身は「倍率 ビットレート (kbit/s)」(`1.2 6000`)
   */
  streamPaceFile: string;
  /**
   * **偽の GPU の置き場。** ここに `renderD128` のような名前でファイルを置くと、
   * denpa は `HW_DEVICES` (`<ここ>/renderD*`) のデバイスとして見つけ、偽 ffmpeg は渡された
   * デバイスが在るのを見て「GPU がある」と答える (VA-API の試しのエンコードが通る)。
   * 消せば、エンコードしようとした GPU の経路が本物と同じく初期化で落ちる。
   * `mpp_service` を置けば Rockchip MPP (`RKMPP_DEVICE`)、`nvidia0` を置けば NVIDIA の GPU (`NVIDIA_DIR`) として同じく見える
   */
  hwDir: string;
  /** エンコードするときに偽 ffmpeg へ渡された引数 (1 回ずつ `---` で区切って足される) */
  encodeArgsFile: string;
  /** 偽 ffmpeg がエンコードしていた間 (`start`/`end`・ミリ秒・入力・出力をタブで区切った行が 1 行ずつ足される。`helpers.encodeSpans`) */
  encodeSpansFile: string;
  /**
   * 本数を書いて置くと、偽 ffmpeg は同じ録画のエンコードがその本数そろって始まるまで終えない (30 秒で諦める)。
   * コーデックを同時にエンコードしていることを、時刻の差に頼らずに確かめるのに使う
   */
  encodeTogetherFile: string;
}

/** 資格情報を持たずに呼ぶ関数。返るのは素の Response */
type Anonymous = (path: string, init?: RequestInit) => Promise<Response>;

interface Started {
  proc: ChildProcess;
  /** 立ち上がらなかったときに出す。何も出ないと原因が分からない */
  output: () => string;
}

function start(
  command: [string, ...string[]],
  env: Record<string, string>,
): Started {
  const [bin, ...args] = command;
  const proc = spawn(bin, args, {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  const keep = (chunk: Buffer) => {
    if (process.env["DENPA_E2E_LOG"] === "1") process.stdout.write(chunk);
    log += chunk.toString();
    // 落ちたときの手掛かりが欲しいだけなので、後ろだけ持つ
    if (log.length > 20_000) log = log.slice(-20_000);
  };
  proc.stdout?.on("data", keep);
  proc.stderr?.on("data", keep);
  return { proc, output: () => log };
}

async function waitFor(
  url: string,
  started: Started,
  what: string,
): Promise<void> {
  const until = Date.now() + BOOT_TIMEOUT;
  /*
   * **最後に何が返ったかを持っておく。** 待ち受けているのに応答しないとき、断られたのか
   * (ECONNREFUSED)、返事が来ないのか (時間切れ)、ok でない状態が返ったのかで、原因が違う。
   * 1 回ずつ上限を切る。返事の来ない接続を 1 つ待ち続けると、BOOT_TIMEOUT を丸ごと使ってしまう
   */
  let last = "まだ一度も訊いていません";
  while (Date.now() < until) {
    if (started.proc.exitCode !== null) {
      throw new Error(`${what} が起動直後に終了しました:\n${started.output()}`);
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(BOOT_ASK) });
      if (res.ok) return;
      last = `HTTP ${res.status} ${(await res.text()).slice(0, 200)}`;
    } catch (error) {
      // まだ待ち受けていない (ECONNREFUSED)・返事が来ない (時間切れ)・fetch が断った (bad port) など。
      // 何だったかは cause にしか書かれていない
      last = `${error} (${String((error as { cause?: unknown }).cause)})`;
    }
    await new Promise((resolve) => setTimeout(resolve, BOOT_POLL));
  }
  throw new Error(
    `${what} が ${url} で応答しませんでした (最後: ${last}):\n${started.output()}`,
  );
}

async function stop(started: Started): Promise<void> {
  if (started.proc.exitCode !== null) return;
  started.proc.kill("SIGTERM");
  // SHUTDOWN_WAIT=0 なのですぐ止まる。それでも終了しなければ強制終了する
  const until = Date.now() + 5000;
  while (started.proc.exitCode === null && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (started.proc.exitCode === null) started.proc.kill("SIGKILL");
}

/** 1 式立てる。テストはワーカーごとに下の `stack` から、スクリーンショットを撮るときは scripts/capture-docs.ts から */
export async function boot(
  index: number,
): Promise<{ stack: Stack; shutdown: () => Promise<void> }> {
  const appPort = APP_PORT + index * STRIDE;
  const agentPort = AGENT_PORT + index * STRIDE;
  const webhookPort = WEBHOOK_PORT + index * STRIDE;
  const epgstationPort = WEBHOOK_PORT + index * STRIDE + 1;
  const edcbPort = WEBHOOK_PORT + index * STRIDE + 2;
  const edcbControlPort = WEBHOOK_PORT + index * STRIDE + 3;
  const hubPort = WEBHOOK_PORT + index * STRIDE + 4;

  const root = `${TEST_ROOT}/w${index}`;
  const stack: Stack = {
    root,
    appUrl: `http://127.0.0.1:${appPort}`,
    agentUrl: `http://127.0.0.1:${agentPort}`,
    tunerAgentUrl: fakeAgentUrl(agentPort + 1),
    webhookUrl: `http://127.0.0.1:${webhookPort}`,
    epgstationUrl: `http://127.0.0.1:${epgstationPort}`,
    edcbTarget: `127.0.0.1:${edcbPort}`,
    edcbControlUrl: `http://127.0.0.1:${edcbControlPort}`,
    hubUrl: `http://127.0.0.1:${hubPort}`,
    rawDir: `${root}/raw`,
    encodedDir: `${root}/encoded`,
    // DB の置き場 (`root`) の外に置く。DB の置き場と重なるフォルダは取り込めない (`ts-import.resolveFolder`)
    importDir: `${TEST_ROOT}/import-w${index}`,
    failFile: `${root}/fail-encode`,
    failEncoderFile: `${root}/fail-encoder`,
    slowFile: `${root}/slow-encode`,
    liveArgsFile: `${root}/live-ffmpeg-args`,
    liveFailFile: `${root}/fail-live`,
    liveNoCaptionsFile: `${root}/no-captions-live`,
    liveTsFile: `${root}/live-ffmpeg-ts`,
    liveFmp4File: `${root}/live-fmp4`,
    streamPaceFile: `${root}/stream-pace`,
    hwDir: `${root}/gpu`,
    encodeArgsFile: `${root}/encode-ffmpeg-args`,
    encodeSpansFile: `${root}/encode-ffmpeg-spans`,
    encodeTogetherFile: `${root}/encode-together`,
  };

  rmSync(root, { recursive: true, force: true });
  mkdirSync(stack.rawDir, { recursive: true });
  mkdirSync(stack.importDir, { recursive: true });
  mkdirSync(stack.encodedDir, { recursive: true });
  mkdirSync(stack.hwDir, { recursive: true });

  const started: Started[] = [];
  const shutdown = async () => {
    await Promise.all(started.map(stop));
  };

  try {
    const agent = start(["bun", "tests/fake/agent.ts"], {
      FAKE_AGENT_PORT: String(agentPort),
      // `/denpa/about` のバージョン。本物と同じく denpa と揃える (下の denpa の DENPA_VERSION)
      DENPA_VERSION: "v1.0.0",
      // 尺は tests/fake/services.ts で局ごとに決めている
      FAKE_SLOTS: "30",
      // スクランブルの復号はパスだけ受け取って直接ファイルを触る。
      // 本物でも denpa とエージェントの両方に同じ置き場を見せている
      RAW_DIR: stack.rawDir,
    });
    started.push(agent);

    const webhook = start(["bun", "tests/fake/webhook.ts"], {
      FAKE_WEBHOOK_PORT: String(webhookPort),
    });
    started.push(webhook);

    const epgstation = start(["bun", "tests/fake/epgstation.ts"], {
      FAKE_EPGSTATION_PORT: String(epgstationPort),
    });
    started.push(epgstation);

    const edcb = start(["bun", "tests/fake/edcb.ts"], {
      FAKE_EDCB_PORT: String(edcbPort),
      FAKE_EDCB_CONTROL_PORT: String(edcbControlPort),
    });
    started.push(edcb);

    const hub = start(["bun", "tests/fake/denpa-hub.ts"], {
      FAKE_HUB_PORT: String(hubPort),
    });
    started.push(hub);

    const app = start(["bun", "./server.js"], {
      TZ: "Asia/Tokyo",
      HOST: "127.0.0.1",
      PORT: String(appPort),
      /*
       * 平文で呼んでいることは伝えない。前段の無い `http://<IP>:3000` と同じく、
       * server.js が受けた接続から `x-forwarded-proto: http` を入れる (#437)
       */
      DENPA_DB: `${root}/denpa.db`,
      RAW_DIR: stack.rawDir,
      ENCODED_DIR: stack.encodedDir,
      IMPORT_DIRS: stack.importDir,
      FFMPEG: "./tests/fake/ffmpeg.sh",
      DENPA_ASR: "./tests/fake/asr.sh",
      // 選局もスクランブルの復号もスキャンも、窓口はここ 1 つ
      TUNER_AGENT_URL: stack.tunerAgentUrl,
      /*
       * ディスクの残す量 (既定 20GB) を 0 にする。CI の作業機は空きが 10GB を切ることがあり、
       * EPGStation の引き継ぎが「空きが足りません」で録画の前に止まる (13-migrate)。
       * 残量の確認は e2e では試していない
       */
      DISK_LOW_THRESHOLD: "0",
      FAKE_FFMPEG_FAIL_FILE: stack.failFile,
      FAKE_FFMPEG_SLOW_FILE: stack.slowFile,
      FAKE_FFMPEG_ARGS_FILE: stack.liveArgsFile,
      FAKE_FFMPEG_LIVE_FAIL_FILE: stack.liveFailFile,
      FAKE_FFMPEG_NO_CAPTIONS_FILE: stack.liveNoCaptionsFile,
      FAKE_FFMPEG_TS_FILE: stack.liveTsFile,
      FAKE_FFMPEG_LIVE_FMP4_FILE: stack.liveFmp4File,
      FAKE_FFMPEG_STREAM_PACE_FILE: stack.streamPaceFile,
      // 偽の GPU。denpa にはデバイスとして、偽 ffmpeg には「ある」印として同じファイルを見せる
      HW_DEVICES: `${stack.hwDir}/renderD*`,
      RKMPP_DEVICE: `${stack.hwDir}/mpp_service`,
      NVIDIA_DIR: stack.hwDir,
      FAKE_FFMPEG_ENCODE_ARGS_FILE: stack.encodeArgsFile,
      FAKE_FFMPEG_ENCODE_SPANS_FILE: stack.encodeSpansFile,
      FAKE_FFMPEG_ENCODE_TOGETHER_FILE: stack.encodeTogetherFile,
      FAKE_FFMPEG_FAIL_ENCODER_FILE: stack.failEncoderFile,
      /*
       * 新しいバージョンの通知。GitHub の代わりに偽通知先が「最新のリリース」を返す
       * (既定は無し)。動いているバージョンは古めにして、置いたリリースが必ず新しく見えるように
       */
      DENPA_VERSION: "v1.0.0",
      DENPA_GITHUB_API: stack.webhookUrl,
      // ニコニコとの連携は偽の denpa-hub が中継する
      DENPA_HUB: stack.hubUrl,
      // 公式の実況の視聴ページ。偽の hub は 404 を返すので、匿名では受けられない (外へは繋がない)
      NICONICO_LIVE_URL: stack.hubUrl,
      DENPA_TEST_TIMING: JSON.stringify({
        ...TEST_TIMING,
        UPDATE_CHECK_INTERVAL: 1000,
      }),
      START_MARGIN: "0",
      END_MARGIN: "500",
      // 録画が終わるまで待たれるとテストが終わらない
      SHUTDOWN_WAIT: "0",
      // ローカルからの接続は信頼するネットワークとして素通しにする。
      // 認証の手段の無い構成 (全部断る) は 14-serve が別のインスタンスで確かめる
      TRUSTED_NETWORKS: "127.0.0.1",
    });
    started.push(app);

    await Promise.all([
      waitFor(`${stack.agentUrl}/denpa/tuners`, agent, "偽エージェント"),
      waitFor(`${stack.webhookUrl}/__control/state`, webhook, "偽通知先"),
      waitFor(
        `${stack.epgstationUrl}/__control/state`,
        epgstation,
        "偽 EPGStation",
      ),
      waitFor(
        `${stack.edcbControlUrl}/__control/state`,
        edcb,
        "偽 EpgTimerSrv",
      ),
      waitFor(`${stack.hubUrl}/__control/state`, hub, "偽 denpa-hub"),
    ]);
    await waitFor(`${stack.appUrl}/api/health`, app, "denpa");
    /*
     * 1 月 1〜7 日は録画の一覧の上に「denpa の 1 年」のチップが出て、一覧の位置を測るスペックの結果が日付で変わる。
     * 今年のぶんは閉じたことにしておく (チップそのものは 70-season がほかの年で見る)
     */
    await fetch(`${stack.appUrl}/api/season/greeting`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ year: jstDate(Date.now()).year }),
    });
  } catch (error) {
    await shutdown();
    throw error;
  }

  return { stack, shutdown };
}

export interface OidcStack {
  /** 偽 Entra。`/__control/groups` で誰を通すか差し替えられる */
  idpUrl: string;
  /** OIDC を有効にした denpa。普段の `stack.appUrl` とは別のインスタンス */
  appUrl: string;
  /** 何も聞かずに通すネットワーク (TRUSTED_NETWORKS に入れてある) */
  trustedNetwork: string;
  clientId: string;
  group: string;
}

/**
 * **OIDC を有効にした一式を、要るテストのときだけ立てる。**
 *
 * 普段の `stack` を OIDC にしてしまうと、全部のテストがログインを通らないと
 * 何もできなくなる。別のインスタンスに立てて、そこだけで試す。
 *
 * ポートはワーカーごとの範囲 (STRIDE=10) の中から取るので、並べて流しても衝突しない。
 */
export async function bootOidc(
  index: number,
  root: string,
): Promise<{ oidc: OidcStack; shutdown: () => Promise<void> }> {
  const appPort = APP_PORT + index * STRIDE + 5;
  const idpPort = WEBHOOK_PORT + index * STRIDE + 5;
  const oidc: OidcStack = {
    idpUrl: `http://127.0.0.1:${idpPort}`,
    appUrl: `http://127.0.0.1:${appPort}`,
    trustedNetwork: "10.10.0.0/16",
    clientId: "denpa-e2e",
    group: "admins",
  };

  const started: Started[] = [];
  const shutdown = async () => {
    await Promise.all(started.map(stop));
  };

  try {
    const idp = start(["bun", "tests/fake/idp.ts"], {
      FAKE_IDP_PORT: String(idpPort),
      FAKE_IDP_ISSUER: oidc.idpUrl,
      FAKE_IDP_GROUPS: oidc.group,
    });
    started.push(idp);
    await waitFor(
      `${oidc.idpUrl}/.well-known/openid-configuration`,
      idp,
      "偽 IdP",
    );

    const app = start(["bun", "./server.js"], {
      TZ: "Asia/Tokyo",
      HOST: "127.0.0.1",
      PORT: String(appPort),
      /*
       * Entra へ送る戻り先 (`redirect_uri`) は**来たリクエストから組み立てる**ので、
       * 本番と同じくリクエストごとのヘッダから決めさせる
       */
      /*
       * **名前は `x-forwarded-host` から読ませる。** 本番は既定の `host` だが、
       * Node の fetch は `Host` を禁止ヘッダとして**黙って落とす**ので、
       * テストからは名前を差し替えられない (Bun の fetch は通す)。
       * denpa 側が見るのは `event.url.hostname` で、どちらのヘッダから
       * 組み立てられたかは同じなので、試している経路は変わらない
       */
      HOST_HEADER: "x-forwarded-host",
      DENPA_DB: `${root}/oidc.db`,
      RAW_DIR: `${root}/oidc-recorded`,
      ENCODED_DIR: `${root}/oidc-library`,
      // 常駐処理は要らない。ログインの流れだけ見る
      DENPA_AUTOSTART: "0",
      SHUTDOWN_WAIT: "0",
      OIDC_ISSUER: oidc.idpUrl,
      OIDC_CLIENT_ID: oidc.clientId,
      OIDC_CLIENT_SECRET: "e2e-secret",
      OIDC_GROUP: oidc.group,
      // このネットワークから来たら何も聞かない (名前はテストが使う denpa.test のときだけ。auth.knownHost)
      TRUSTED_NETWORKS: oidc.trustedNetwork,
      ALLOWED_HOSTS: "denpa.test",
      // テストは 127.0.0.1 から前段のふりをして x-forwarded-for を付ける
      TRUSTED_PROXIES: "127.0.0.1",
    });
    started.push(app);
    // 死活確認は守られていないので、ログインを通さずに待てる
    await waitFor(`${oidc.appUrl}/api/health`, app, "denpa (OIDC)");
  } catch (error) {
    await shutdown();
    throw error;
  }

  return { oidc, shutdown };
}

/**
 * **認証の手段を何も設定していない denpa。** OIDC も TRUSTED_NETWORKS も無ければ
 * **全部のアクセスを断る**ことを確かめるためのインスタンス (`14-serve`・`31-device` が使う)。
 * 普段の `stack` はローカルを信頼するネットワークにしてあるので、これは別に立てる。
 */
export async function bootClosed(
  index: number,
  root: string,
  /** 認証の手段を足して試すとき (TRUSTED_NETWORKS など)。省けば何も設定しない = 全部断る */
  extra: Record<string, string> = {},
): Promise<{ appUrl: string; shutdown: () => Promise<void> }> {
  /*
   * 範囲の +3 (内側は +4)。**+7 にしていた頃は、ワーカー番号 1 で 4190 になり、毎回立ち上がりを
   * 待ちきれずに落ちていた。** 4190 (ManageSieve) は fetch の仕様の「bad port」で、Node の fetch は
   * 繋ぎにも行かずに断る (`fetch failed`、cause は `bad port`)。denpa は待ち受けているのに
   * 2 分待って落ち、別のワーカーでやり直すと通るので、揺れに見えていた (31-device・14-serve)。
   * 範囲にポートを足すときは、その番号が bad port に当たらないか確かめること
   */
  const port = APP_PORT + index * STRIDE + 3;
  const appUrl = `http://127.0.0.1:${port}`;
  const app = start(["bun", "./server.js"], {
    TZ: "Asia/Tokyo",
    HOST: "127.0.0.1",
    PORT: String(port),
    DENPA_DB: `${root}/closed.db`,
    RAW_DIR: `${root}/closed-recorded`,
    ENCODED_DIR: `${root}/closed-library`,
    // 常駐処理は要らない。断り方だけを見る
    DENPA_AUTOSTART: "0",
    SHUTDOWN_WAIT: "0",
    ...extra,
  });
  const shutdown = async () => stop(app);
  try {
    // 死活確認はログイン方法が無くても通る (守ると livenessProbe が落ちるため)
    await waitFor(`${appUrl}/api/health`, app, "denpa (閉)");
  } catch (error) {
    await shutdown();
    throw error;
  }
  return { appUrl, shutdown };
}

export interface Spare {
  appUrl: string;
  /** この denpa の録画の置き場 (古い denpa の置き場を写す先) */
  encodedDir: string;
  rawDir: string;
  /** 終了するのを待ってから (取り込むと自分で終了する)、同じ DB と置き場でもう一度起こす */
  restart: () => Promise<void>;
  shutdown: () => Promise<void>;
}

/**
 * **もう 1 台の、まだ使っていない denpa** (`56-transfer` が「新しい機械」として使う)。
 * DB も録画の置き場も別に持ち、チューナーは普段の偽エージェントを指す。常駐処理は回さない
 * (取り込んだ予約で録り始めないように)。範囲の +6 (bad port に当たらないことは確かめてある)
 */
export async function bootSpare(
  index: number,
  root: string,
  agentUrl: string,
  /** 常駐処理 (予約・録画・エンコード・通知の購読) を回すか。既定は回さない */
  autostart = false,
): Promise<Spare> {
  const port = APP_PORT + index * STRIDE + 6;
  const dir = `${root}/spare`;
  const spare = {
    appUrl: `http://127.0.0.1:${port}`,
    encodedDir: `${dir}/encoded`,
    rawDir: `${dir}/raw`,
  };
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(spare.encodedDir, { recursive: true });
  mkdirSync(spare.rawDir, { recursive: true });
  // ライブのエンコードした出口は、作り置きの fMP4 を流す (`fmp4-loop.ts`)。素通しの TS では最初の 1 バイトも返らない
  const liveFmp4File = `${dir}/live-fmp4`;
  writeFileSync(liveFmp4File, "");
  const launch = async (): Promise<Started> => {
    const app = start(["bun", "./server.js"], {
      TZ: "Asia/Tokyo",
      HOST: "127.0.0.1",
      PORT: String(port),
      DENPA_DB: `${dir}/data/denpa.db`,
      RAW_DIR: spare.rawDir,
      ENCODED_DIR: spare.encodedDir,
      FFMPEG: "./tests/fake/ffmpeg.sh",
      FAKE_FFMPEG_LIVE_FMP4_FILE: liveFmp4File,
      TUNER_AGENT_URL: agentUrl,
      DENPA_AUTOSTART: autostart ? "1" : "0",
      DENPA_VERSION: "v1.0.0",
      SHUTDOWN_WAIT: "0",
      DENPA_TEST_TIMING: JSON.stringify(TEST_TIMING),
      START_MARGIN: "0",
      END_MARGIN: "500",
      DISK_LOW_THRESHOLD: "0",
      TRUSTED_NETWORKS: "127.0.0.1",
    });
    try {
      await waitFor(`${spare.appUrl}/api/health`, app, "denpa (もう 1 台)");
    } catch (error) {
      await stop(app);
      throw error;
    }
    return app;
  };
  let app = await launch();
  return {
    ...spare,
    restart: async () => {
      const until = Date.now() + 15_000;
      while (app.proc.exitCode === null && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await stop(app);
      app = await launch();
    },
    shutdown: async () => stop(app),
  };
}

/** 2 台目の偽エージェント (`bootSecondAgent`) */
export interface SecondAgent {
  /** 平文のポート。テストが `/__control/...` を呼ぶ */
  agentUrl: string;
  /** 登録用の URL (TLS。`#pair=` 付き)。画面の「エージェントを追加」に貼る */
  pairUrl: string;
  shutdown: () => Promise<void>;
}

/**
 * **2 台目の偽エージェント** (`66-agents`)。別の鍵と証明書で立ち (プロセスごとに作る)、名前は `name` (`AGENT_NAME`)。
 * 範囲の +2 と +3 (1 台目の偽エージェントの平文と TLS の次)、`offset` が 4 なら +4 と +5。元の TS の置き場は `rawDir` (denpa と同じものを見せる)
 */
export async function bootSecondAgent(
  index: number,
  rawDir: string,
  name: string,
  /** 範囲の中でずらす数。+2 か +4 (平文がこれ、TLS が次) */
  offset: 2 | 4 = 2,
): Promise<SecondAgent> {
  const port = AGENT_PORT + index * STRIDE + offset;
  const agent = start(["bun", "tests/fake/agent.ts"], {
    FAKE_AGENT_PORT: String(port),
    FAKE_AGENT_TLS_PORT: String(port + 1),
    AGENT_NAME: name,
    DENPA_VERSION: "v1.0.0",
    FAKE_SLOTS: "30",
    RAW_DIR: rawDir,
  });
  const agentUrl = `http://127.0.0.1:${port}`;
  try {
    await waitFor(`${agentUrl}/denpa/tuners`, agent, "2 台目の偽エージェント");
  } catch (error) {
    await stop(agent);
    throw error;
  }
  return {
    agentUrl,
    pairUrl: fakeAgentUrl(port + 1),
    shutdown: () => stop(agent),
  };
}

/**
 * **ライブを MPEG-2 をデコードできない端末として開く。** E2E は 127.0.0.1 で開くので家の中で、「自動」は
 * MPEG-2 → H.264 → AV1 の順 (`#lib/live-choice.ts` の `autoOrder`)。ライブの試験の多くは「自動」のまま
 * `<video>` (MSE) の H.264 で観ることを前提にしている。そこでライブの画面 (`/live`) だけ
 * WebGL2 が無いことにして (`raw/support.ts` の `rawUnsupported`)、自動に H.264 を選ばせる。録画の観る画面と追っかけはそのまま。
 * MPEG-2 で観る試験は `test.use({ liveMpeg2: true })` で外す。自分で作る文脈 (`browser.newContext`) にも呼ぶ
 */
export async function liveWithoutMpeg2(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const get = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (
      this: HTMLCanvasElement,
      type: string,
      ...rest: unknown[]
    ) {
      if (type === "webgl2" && /\/live\/?$/.test(location.pathname))
        return null;
      return (get as (...args: unknown[]) => unknown).call(this, type, ...rest);
    } as typeof get;
  });
}

/** このワーカーの 1 式。フィクスチャを受け取らない道具 (`e2e/jikkyo.ts` など) が偽物を操るのに使う */
export let workerStack: Stack | null = null;

/**
 * `stack` はワーカーに 1 つ。`auto` にしてあるので、明示的に受け取らないテストでも
 * 立ち上がった状態で始まる (`baseURL` がこれに乗っているため)。
 */
export const test = base.extend<
  { anonymous: Anonymous; liveMpeg2: boolean },
  { stack: Stack }
>({
  /** ライブで MPEG-2 をデコードできる端末として開くか (`liveWithoutMpeg2`)。既定はできない */
  liveMpeg2: [false, { option: true }],
  stack: [
    async ({}, use, workerInfo) => {
      const { stack, shutdown } = await boot(workerInfo.workerIndex);
      workerStack = stack;
      await use(stack);
      await shutdown();
    },
    { scope: "worker", auto: true },
  ],
  // ライブは MPEG-2 をデコードできない端末として開き、自動で H.264 を観る (`liveWithoutMpeg2`)
  context: async ({ context, liveMpeg2 }, use) => {
    if (!liveMpeg2) await liveWithoutMpeg2(context);
    await use(context);
  },
  // page.goto('/') や request.post('/api/sync') の宛先。ワーカーごとに違う
  baseURL: async ({ stack }, use) => {
    await use(stack.appUrl);
  },
  /*
   * API を直接呼ぶとき用。
   *
   * SvelteKit はフォーム形式の POST を Origin ヘッダで見ていて、付いていないものは
   * 「別のサイトからの送信」として断る。素の APIRequestContext は Origin を付けない
   * ので、フォームアクション (`?/reserve` など) が全部 403 になっていた。
   *
   * ブラウザ側には手を入れない。ブラウザは自分で正しい Origin を付ける
   */
  request: async ({ playwright, stack, httpCredentials }, use) => {
    const context = await playwright.request.newContext({
      baseURL: stack.appUrl,
      extraHTTPHeaders: { Origin: stack.appUrl },
      ...(httpCredentials === undefined ? {} : { httpCredentials }),
    });
    await use(context);
    await context.dispose();
  },

  /*
   * **資格情報を持たない fetch。** 断られることを確かめるためのもの。
   *
   * **Playwright の APIRequestContext は使えない。** `newContext` に資格情報を
   * 渡していなくても認証を通ってしまう。実測で、素の fetch が 401 を返す同じエンドポイントに
   * 対して 200 が返った (`test.use({ httpCredentials: undefined })` でも同じ)。
   * 素の fetch なら確実に持たない。
   */
  anonymous: async ({ stack }, use) => {
    await use((path, init) =>
      fetch(`${stack.appUrl}${path}`, { redirect: "manual", ...init }),
    );
  },
});

export { expect } from "@playwright/test";

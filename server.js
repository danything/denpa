/**
 * 本番の入口。**adapter-bun の `Bun.serve` に WebSocket を足すためだけにある。**
 *
 * ライブ視聴は映像・音声・字幕・データ放送を 1 本の接続に多重化する作りなので
 * ([docs/stream.md](docs/stream.md#websocket-プロトコル))、`Request` → `Response` しか扱えない
 * SvelteKit の仕組みでは足りない。
 *
 * ## なぜ入口が要るのか
 *
 * 公式の `@sveltejs/adapter-bun` は `Bun.serve` を自分で呼ぶが、`websocket` を渡す手段が無い
 * (`serverOptions` は JSON にして埋め込まれるので関数を持てない)。`platform.server` で
 * Bun の Server には触れても、`websocket` 無しに立てた Server は upgrade できない。
 * SvelteKit の手続き (handler) も静的ファイルの表 (routes) も `build/server/adapter-index.js`
 * に取り込まれていて、外から import できる形では出てこない。
 *
 * そこで **`Bun.serve` を 1 回だけ包んでから `build/index.js` を読む。** adapter が渡す
 * 設定 (PORT・HOST・BODY_SIZE_LIMIT などの環境変数を読んだもの) はそのまま使い、
 * `websocket` を足して、`fetch` の前に WebSocket のハンドシェイクと接続元の決定を挟む。
 * Bun のバージョンの確認も環境変数の読み方も adapter のものがそのまま効く。
 * 頼っているのは「adapter の入口が `Bun.serve` を 1 回呼ぶ」ことだけで、呼ばれなければ起動を止める。
 *
 * **停止のシグナル (SIGTERM) は adapter のものを使わない。** adapter は受けたその場で listen を
 * 閉じるので、録画が終わるまで終了を待つ間、画面が開けなくなる。アプリ (`runtime.ts` の
 * `takeOverSignals`) が引き取る。adapter が合図を登録するのは `build/index.js` のいちばん最後なので、
 * 読み終えたあとでもう一度アプリに引き取らせる (下の `takeOver`)。アプリが引き取るまでに来た合図は
 * `hold-signals.ts` が取っておき、アプリが受け直す (PID 1 では、誰も受け取らない合図は捨てられる)。
 *
 * **`Host` はそのまま扱う。** SvelteKit の CSRF 判定は自分の origin と `Origin` を比べる。
 * denpa は名前をいくつも持てるので自分の origin を 1 つに固定できない (SvelteKit の `paths.origin`。
 * 組むときに決まる) ので、`Host` と `x-forwarded-proto` から毎回組み立てさせる
 * (名前は charts/denpa/values.yaml の httpRoute.hostnames。無ければ ingress.hosts)。
 * そのため名前を偽ると (DNS リバインディング) CSRF の判定は通ってしまう。信頼するネットワークから
 * ログインなしで通すのを、知っている名前のときだけにしてある (`auth.knownHost`)。
 */

// いちばん先に読む。起動の途中に来た停止のシグナルを捨てずに取っておく (中の説明)
import "./src/lib/server/hold-signals.ts";

import {
  networks,
  resolveClient,
  unreadable,
} from "./src/lib/server/address.ts";
import { compress } from "./src/lib/server/compress.ts";
import { freshWorker } from "./src/lib/server/fresh-worker.ts";

/*
 * **引数は受け取らない。** `--help` のつもりの実行でも、もう 1 つ起動して録画に触らないように、ここで終える (#4096)。
 * コンパイルした実行ファイルでも `argv` の 2 つ目まではパスなので、3 つ目からが引数
 */
const args = process.argv.slice(2);
if (args.length > 0) {
  console.log(
    "denpa に引数はありません。引数を付けずに実行すると、サーバが起動します。設定は環境変数でします (https://github.com/danything/denpa/blob/main/docs/config.md)",
  );
  process.exit(args.some((arg) => arg === "--help" || arg === "-h") ? 0 : 2);
}

/** `src/lib/server/ws.ts` が置く名前 */
const LIVE = "__denpaLive";
/** `src/lib/server/runtime.ts` が置く名前 */
const TAKE_OVER = "__denpaTakeOverSignals";

/*
 * **スキームは常に `x-forwarded-proto` から読む** (選べるオプションにしない)。
 * adapter は読めないと https と決め打つので、http で受ける構成 (前段の無い直結など)
 * で CSRF 判定が食い違って POST が全部 403 になる (前段が無ければ下で入れる)。偽装されても得るものが無い。
 * ブラウザ経由の CSRF ではこのヘッダを付けられないし、直に付けて来る相手が
 * 変えられるのは自分に返る origin の見た目だけ。`TRUSTED_PROXIES` の前段からだけ読む
 * ようにはしない。守れるものが無いのに、前段を設定し忘れた構成の POST を全部止めることになる。
 *
 * **接続元のアドレスはこの入口が決める** (TRUSTED_NETWORKS の判定材料。`src/lib/server/address.ts`)。
 * ここで決めたアドレスを `x-denpa-remote` に**上書きで**入れ (外から同名で付けて来ても消える)、
 * adapter には必ずそれを読ませる。
 *
 * - 直の相手が `TRUSTED_PROXIES` (前段の CIDR のカンマ区切り) の中なら、`X-Forwarded-For` を
 *   右から辿って前段でない最初のアドレスを接続元にする (nginx の `real_ip_recursive` と同じ)
 * - そうでなければ相手そのもの。`X-Forwarded-For` は誰でも付けられるので読まない
 *
 * 以前は `ADDRESS_HEADER=x-forwarded-for` を渡すと adapter-node が誰から来たヘッダでも
 * 信じていた。:3000 へ直に届く経路があると、ヘッダを付けるだけで信頼ネットワークを
 * 名乗れた。**`ADDRESS_HEADER` はもう読まない** (互換の経路は残さない。docs/auth.md の
 * 「前段の後ろに置くとき」)。設定してあれば起動時に 1 行だけ知らせる
 */
process.env.PROTOCOL_HEADER = "x-forwarded-proto";
const REMOTE_HEADER = "x-denpa-remote";
if (
  process.env.ADDRESS_HEADER &&
  process.env.ADDRESS_HEADER !== REMOTE_HEADER
) {
  console.warn(
    `ADDRESS_HEADER=${process.env.ADDRESS_HEADER} はもう読みません。前段 (リバースプロキシ) の後ろにいるなら ` +
      "TRUSTED_PROXIES に前段のアドレス (CIDR) を設定してください。設定するまで、前段越しの接続元は前段のアドレスになります",
  );
}
process.env.ADDRESS_HEADER = REMOTE_HEADER;
const proxies = networks(process.env.TRUSTED_PROXIES ?? "");
// 書き損じは当たらないだけなので、気づけるように知らせる
for (const entry of unreadable(proxies)) {
  console.warn(`TRUSTED_PROXIES の「${entry}」は読めないので無視します`);
}

const upgrading = (request) =>
  request.headers.get("upgrade")?.toLowerCase() === "websocket" &&
  request.headers.get("connection")?.toLowerCase().includes("upgrade") === true;

/** アプリが置いたもの。**毎回引き直す。** 読み込みが遅れることがある */
const live = () => globalThis[LIVE];

const websocket = {
  // **応答の無くなった接続を閉じるための ping/pong を効かせる** (2026-08-14 フリーズの主因)。
  //
  // ライブ視聴の後片付けは `onclose → leave() → ffmpeg kill` に頼っている
  // (`live.ts`)。ところが serve 直下の `idleTimeout: 0` (vite.config.ts) を WebSocket も
  // 継ぐと、Bun の自動 ping が止まり、**close を送らずに消えた端末**
  // (モバイルのスリープ・Wi-Fi 断・タブの強制終了・クラッシュ) の close が
  // TCP が諦めるまで (既定で十数分〜永久に) 来ない。その間そのセッションの
  // ffmpeg は残り続け、ライブを繰り返すうちに ffmpeg が積み上がって
  // ノードの 46 GB + swap を食い潰し、フリーズに至っていた。
  //
  // 映像はサーバから端末への一方向なので、この値は「端末からの pong が途切れて
  // よい上限」。ブラウザは ping に自動で pong を返すため、**繋がっている端末は
  // 映像が流れているだけで切れない**。返さなくなった端末だけを切断する。
  // serve 直下は 0 のままで、録画のファイルや SSE はこの値に掛からない。
  idleTimeout: 120,
  sendPings: true,
  // 圧縮を受け取れる端末と取り決めるだけ。縮めるのは、送るときに指定したものだけ (`src/lib/server/ws.ts` の `send`)
  perMessageDeflate: true,
  // 送れずに溜まった量がこれを超えると、bun は送るものを黙って捨てる。既定の 16 MB では、データ放送を開いたときに
  // まとめて送るモジュール (多いと約 31 MB) が、詰まった回線で欠ける。アプリ向けの API の上限 (`captions.ts` の `DATA_FEED_BACKLOG`) と同じ量にする。
  // 映像は、これより先に `ws.ts` の `BACKLOG_LIMIT` (4 MB) で捨てる
  backpressureLimit: 64 * 1024 * 1024,
  open(ws) {
    live()?.websocket.open(ws);
  },
  message(ws, message) {
    live()?.websocket.message(ws, message);
  },
  close(ws, code, reason) {
    live()?.websocket.close(ws, code, reason);
  },
};

/** adapter の `fetch` の前に挟む */
const front = (handler) => (request, server) => {
  const url = new URL(request.url);

  if (upgrading(request) && live()?.handles(url) === true) {
    /*
     * **断るのはハンドシェイクの前。** ここなら普通の HTTP として理由を返せる。
     * ハンドシェイクしたあとに切ると、ブラウザには「繋がらない」としか映らない
     */
    if (!live().accept(url))
      return new Response("ticket required", { status: 403 });
    const data = { url, connection: null };
    if (server.upgrade(request, { data })) return undefined;
    return new Response("upgrade failed", { status: 400 });
  }

  /*
   * **前段が無ければ、受けた接続のスキームを `x-forwarded-proto` に入れる。**
   * adapter はこのヘッダが無いと自分を https と決め打つ。`http://<IP>:3000` に
   * 直に繋ぐと、ブラウザの Origin (http) と食い違って POST が全部 CSRF の 403 になり、
   * ライブのチケット (POST) も取れず「繋がりませんでした」になっていた (#437)。
   * 前段が付けてきた値はそのまま使う
   */
  if (!request.headers.has("x-forwarded-proto")) {
    request.headers.set("x-forwarded-proto", url.protocol.slice(0, -1));
  }
  // 本当の接続元 (上の説明)
  request.headers.set(
    REMOTE_HEADER,
    resolveClient(
      server.requestIP(request)?.address ?? "",
      request.headers.get("x-forwarded-for"),
      proxies,
    ),
  );
  /*
   * **画面の HTML とデータ (JSON) は縮めて返す** (`src/lib/server/compress.ts`)。
   * 静的ファイルは組むときに縮めてある (`precompress`) が、SvelteKit が組む応答は素のまま出ていた
   */
  const response = handler(request, server);
  return response instanceof Promise
    ? response.then((res) => res && compress(request, res))
    : response && compress(request, response);
};

const serve = Bun.serve;
let served = false;
Bun.serve = (options) => {
  Bun.serve = serve;
  served = true;
  return serve({
    ...options,
    // サービスワーカーは毎回聞き直させる (`src/lib/server/fresh-worker.ts`)
    routes: freshWorker(options.routes),
    fetch: front(options.fetch),
    websocket,
  });
};
try {
  await import("./build/index.js");
} finally {
  Bun.serve = serve;
}
if (!served)
  throw new Error(
    "build/index.js が Bun.serve を呼びませんでした。adapter-bun の作りが変わっていないか確かめてください",
  );

/*
 * **停止のシグナルをアプリにもう一度引き取らせる。** adapter は読み込みのいちばん最後で
 * 自分の後始末を登録する。それが残ると SIGTERM で listen が閉じ、録画が終わるまで終了を待つ間に
 * 画面が開けなくなる (上の説明)。
 *
 * **adapter の作りが変わっても気付けるようにする。** ここは adapter の中の作りに頼っているので、
 * 外れると、録画を待つ間も画面が開ける作りが黙って壊れる。引き取る関数が無い・引き取ったあとも合図にリスナーが 2 つ以上ある、は
 * 起動を止める (E2E も本番と同じくこの入口で起こすので、CI で落ちる)。数が想定 (アプリの 2 件 +
 * adapter の 2 件) と違うだけなら知らせる。adapter があとから登録する作りに変わったときのために、
 * 少し置いてもう一度見て、ついていたら引き取り直して知らせる
 */
const SIGNALS = ["SIGTERM", "SIGINT"];
const takeOver = globalThis[TAKE_OVER];
if (typeof takeOver !== "function") {
  throw new Error(
    "アプリが停止のシグナルを引き取る関数を置いていません (src/lib/server/runtime.ts)",
  );
}
const taken = takeOver();
const extra = () =>
  SIGNALS.filter((signal) => process.listenerCount(signal) !== 1);
if (extra().length > 0) {
  throw new Error(
    `停止のシグナルを引き取れません (${extra().join("・")})。adapter-bun の作りが変わっていないか確かめてください`,
  );
}
if (taken !== 4) {
  console.warn(
    `[boot] 停止のシグナルの数が想定 (4 件) と違います (${taken} 件)。adapter-bun の作りが変わっていないか確かめてください`,
  );
}
setTimeout(() => {
  const late = extra();
  if (late.length === 0) return;
  takeOver();
  console.warn(
    `[boot] 起動のあとで停止のシグナルに後始末が足されていました (${late.join("・")})。引き取り直しました。adapter-bun の作りが変わっていないか確かめてください`,
  );
}, 1000).unref();

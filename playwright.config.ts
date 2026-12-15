import { cpus } from "node:os";

import { defineConfig } from "@playwright/test";

/**
 * ワーカーの数。上限 6 の実測と理由は docs/development.md「並べて流す」。
 *
 * **CI では 1 つ空ける。** ランナーは 4 コアで、ワーカーごとに denpa と偽エージェントと
 * ブラウザを 1 式ずつ立てるので、4 つ並べるとコアが 1 つも余らない。**チューナーが
 * 空くのを待つテスト** (番組表の取得・ロゴの取得・選局) が、30 秒待っても取れずに落ちる。
 *
 * 手元の 12 コアを `taskset` で 4 つに絞って測ったもの (shard 2、2 回ずつ)
 *
 *     4 ワーカー → 1.1 分 / 1.7 分   どちらも落ちた (16-scan・20-live)
 *     3 ワーカー → 1.1 分 / 54 秒    どちらも通った
 *
 * **速さは変わらない。** 詰まっていたぶんが減るだけ
 */
const WORKERS = process.env.CI ? 3 : Math.max(2, Math.min(6, cpus().length));

/**
 * 使うブラウザ。CI は Chromium だけで流す。手元で Firefox・WebKit でも試すときは `E2E_BROWSER=firefox` のように渡す
 * (先に `bunx playwright install --with-deps firefox webkit`)。`--browser` で替えると、下の Chromium だけの起動引数が
 * WebKit に渡って起動できない
 */
const BROWSER =
  process.env.E2E_BROWSER === "firefox" || process.env.E2E_BROWSER === "webkit"
    ? process.env.E2E_BROWSER
    : "chromium";

export default defineConfig({
  testDir: "tests/e2e",
  // 並ぶのはファイル単位。中は順番 (前のテストが作った予約や録画を次が当てにしている)
  fullyParallel: false,
  workers: WORKERS,
  timeout: 120_000,
  expect: { timeout: 30_000 },
  // ごく稀に落ちるのは中身ではなく混み具合。1 回だけ再試行する
  retries: 1,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  // 消してから、アプリを 1 度だけ組む。ワーカーはその出力を共有する
  globalSetup: "./tests/global-setup.ts",
  use: {
    // baseURL はワーカーごとに違うので tests/stack.ts で入れる
    // 「端末に合わせる」がダークになる前提でテストする
    colorScheme: "dark",
    /*
     * **動きを止めて流す** (`prefers-reduced-motion: reduce`)。画面の切り替え (View Transitions) の
     * 最中は写しが画面を覆って押せず、メニューは閉じる動きの間も見えている。止めておけば、
     * 押した次の瞬間に次の姿になっている (動かさない設定の端末と同じ。`app.css` の最後)
     */
    reducedMotion: "reduce",
    trace: "retain-on-failure",
    /*
     * **GPU プロセスを起こさない。** CI でも手元 (WSL) でも GPU は無く
     * (`drmGetDevices2() has not found any devices`)、それでも起こしに行った
     * GPU プロセスが `browser.newContext` の途中で SEGV (`SEGV_MAPERR 0000000001b0`、
     * 毎回同じアドレス) して、テストが「ブラウザが閉じられた」で落ちていた。
     * CI の直近 6 回のうち 4 回で、揺れの大半がこれ
     *
     * **ブラウザは UTF-8 のロケールで起こす。** Linux の Chromium は、落とすファイルの名前を
     * ロケールの文字コードで作る。ロケールが無い (`POSIX`。Debian の slim を土台にした
     * E2E のイメージがそう) と日本語の番組名を表せず、`<a download>` の名前を捨てて
     * 「download」にする (切り抜きのテストが落ちる)。CI のランナーは `C.UTF-8` なので通っていた
     */
    browserName: BROWSER,
    launchOptions: {
      args: BROWSER === "chromium" ? ["--disable-gpu"] : [],
      env: { ...process.env, LC_ALL: "C.UTF-8" },
    },
  },
});

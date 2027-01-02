# 開発する

**ホストに bun は入れません。全部コンテナの中で動かします。**
実チューナーも B-CAS カードも ffmpeg も要りません。

入口は [genkan](https://github.com/danything/genkan) (ホスト名でコンテナに振り分ける
リバースプロキシ)。ポートを公開しないので、他のプロジェクトとぶつかりません。先に 1 回だけ起こします。

```sh
curl -sf https://raw.githubusercontent.com/danything/genkan/main/init.sh | sh -s
```

```sh
docker compose up                           # 開発サーバ (http://denpa.localhost) + 偽エージェント (http://denpa-agent.localhost)
docker compose run --rm unit                # 単体テスト
docker compose run --rm e2e                 # E2E (Playwright)
docker compose run --rm unit bun run lint   # リント + フォーマット確認
docker compose run --rm unit bun run format # フォーマット適用
docker compose run --rm unit bun run check  # 型 (bun check。.svelte は @sveltejs/ts-content-mapper で)
```

リントは `bun lint` (設定は持たず Bun の既定の規則)、整形は `bun fmt` (`bunfig.toml` の `[fmt]` で外すものだけ)。
`package.json` に `lint`・`check` の script があると、`bun lint`・`bun check` はその script を呼ぶ。script の中の `bun lint`・`bun check` は検査そのものを動かす。
`package.json` に `fmt` という名前の script は置かない (`bun fmt` はその script を先に呼ぶ)。

依存を足したら `docker compose run --rm unit bun install` を一度回します
(`node_modules` は名前付きボリュームなので、イメージを作り直す必要はありません)。

ブラウザに配るデコーダ (`wasm/decoder.c`。Dockerfile の `mpeg2wasm` 段) はイメージの中で組むので、
変わったら `docker compose build e2e` で組み直します。古いままだと E2E は始める前に止まります (`tests/global-setup.ts`)。

手元だけの上書きは `compose.override.yml` に (Compose が自動で読む。コミットしない)。
`.env` は使いません。

## README の画像

`docs/images/` の画像は **偽の放送で撮ります。** 局も番組もロゴも映像も字幕も作り物です
(`tests/fake/docs.ts`)。本物の放送・ロゴ・本番の画面は画像に出しません。
E2E と同じ一式 (denpa + 偽エージェント) を立て、ルール・予約・録画を入れてから撮り、静止画は WebP、動く画像は AVIF にして置きます。

```sh
docker compose run --rm docs                                          # 全部撮り直して docs/images へ
docker compose run --rm docs bun scripts/capture-docs.ts watch live   # 名前を挙げるとそのぶんだけ
```

手元で回せなければ Actions の **Screenshots** (`.github/workflows/screenshots.yml`) を手で走らせると、
撮った画像が artifact に上がります。

撮るイメージ (Dockerfile の `docs` 段) には、本番と同じフォントが入っています。画面の BIZ UDPゴシック
(OFL で配られているもの) と、放送の文字の Denpa Font (denpa-font のリリースの woff2)。撮る条件 (1600×900・暗いテーマ・
ja-JP・Asia/Tokyo。動く画像も同じ広さで撮り、縮めずに 30 fps で組む) は `scripts/capture-docs.ts` の冒頭に
あります。見た目を変えたら撮り直してください (古い画像は README を見て入れた人を迷わせます)。

## README の謝辞

「謝辞」の節のうち `<!-- thanks:start -->` と `<!-- thanks:end -->` の間は、マージされた PR の作者と
Issue・Discussion を立てた人を GitHub の履歴から並べたもので、`scripts/thanks.ts` が書きます (手で直さない)。
Actions の **Thanks** (`.github/workflows/thanks.yml`) が週に 1 回回し、変わっていれば image marks と同じく
PR を出して自分でマージします。急ぐときは Actions から手で走らせるか、手元で
`GH_TOKEN=$(gh auth token) bun run thanks` (コンテナの中で) を回して PR にします。
特別協賛は印の外で、手で書きます。載せない人 (持ち主) は `EXCLUDE` にあります。

## 文書サイト

[danything.github.io/denpa](https://danything.github.io/denpa/) は、README と `docs/*.md` をそのまま DocFX で組み、
Pagefind で検索の索引を作ったものです。main に入ると Actions の **Pages** (`.github/workflows/pages.yml`) が組んで出します。
docs と README の中どうしのリンク (ファイルと見出し) が切れているときと、axe で WCAG 2.1 A/AA の serious・critical の違反が
見つかったとき (`site/a11y.mjs`。ライト・ダーク × デスクトップ・スマホで 5 ページ) は、PR の Pages の build が失敗します。
設定は `site/` にあります。左の一覧は `site/docs/toc.yml` で、docs を足したらここにも足します。
`site/template/public/main.js` は検索欄を置きます。
docfx のあとに `site/postbuild.sh` が、docs の外 (`../src` など) へのリンクを GitHub に向け、Amazon のリンクに
`rel="sponsored nofollow"` を書き込み、トップ (`/denpa/`) と前のサイトの URL (`/denpa/<名前>/`) に転送するページを作ります。
DocFX は外へのリンクの rel を画面で書き換えるので、main.js が `sponsored` を足し直します。
DocFX の modern のままで axe に引っかかる所は、`site/template/public/main.css` (足りない色だけ)、main.js
(テーマの切り替えの `role="button"` と、横にスクロールする表の `tabindex`)、`site/postbuild.sh` (コードの `tabindex`) で直しています。

手元ではコンテナの中で組みます。`site/_site` に書き出し、公開先と同じ `/denpa/` の下で配って `http://localhost:8000/denpa/` で開けます。

```sh
docker run --rm -v "$PWD:/w" -w /w mcr.microsoft.com/dotnet/sdk:11.0.101 \
  sh -c 'dotnet tool install -g docfx --version 2.82.0 && ~/.dotnet/tools/docfx site/docfx.json && site/postbuild.sh'
docker run --rm -p 8000:8000 -v "$PWD:/w" -w /w node:24-slim \
  sh -c 'npx -y pagefind@1.6.0 --site site/_site --root-selector article && mkdir -p /srv && cp -r site/_site /srv/denpa && npx -y http-server@14.1.1 /srv -p 8000'
```

## テストの方針

**E2E が主で、単体テストは純粋関数の境界条件だけ。** 偽エージェント・偽の通知先・偽の EPGStation・偽の EpgTimerSrv・
偽 ffmpeg を立てて、予約から録画・CM 検出・エンコード・保存先への配置・
視聴済み削除までを通します (`tests/fake/`)。偽エージェントの BS は 1 番組 5 秒 (地上波は 30 分) で、
録画完了まで待っても 30 秒です。

単体テスト (`bun run test:unit`) は `bun test --isolate` で、**ファイルごとに新しいグローバルで動かします。**
前のファイルで始めた処理や差し替えた `config` が、次のファイルに届きません。
そのぶん、DB や録画の置き場に触るテストは、それぞれのファイルで `config` を一時ディレクトリに向けます。

画面まわりの入口は [app.md](app.md#テスト)、置いてあるものの一覧は
[app.md](app.md#構成) にあります。

### 並べて流す

**ワーカーごとに denpa と偽エージェントと偽通知先と偽 EPGStation と偽 EpgTimerSrv を 1 式ずつ立てます** (`tests/stack.ts`)。
ポートも置き場も DB も別なので、同時に走るファイル同士は互いに見えません (12 コアで 2 分半 → 50 秒)。

- 定期処理 (番組表の取得・局の取り込み・片付けなど) は止め、テストがボタンや API で走らせる。間隔と番組表を読む待ち時間は、
  テストだけが使う `DENPA_TEST_TIMING` で差し替える (`src/lib/server/test-timing.ts`。使う人向けの設定ではないので config.md には載せない)
- ファイルの中は順番 (Playwright の既定)。前のテストが作った予約や録画を次が当てにしてよい
- ファイルをまたいでは当てにできない。実体のある録画が要るテストは `recordOne()` で自分のぶんを録る
- アプリは開発サーバではなく組んだもの (`bun run build` → `adapter-bun`) をワーカーの数だけ
  動かす。開発サーバを 4 つ立てるより軽く、本番と同じ出力を試せる
- API を直接呼ぶときは `Origin` を付ける。SvelteKit は Origin の無いフォーム形式の POST を
  別サイトからの送信として断る (3 からは Content-Type の無い POST/PUT/PATCH/DELETE も)。
  `tests/stack.ts` が付けている。`x-forwarded-proto` は付けない。前段の無い平文の接続には
  server.js が `http` を入れるので、本番の `http://<IP>:3000` と同じ経路を試せる

**1 台ではこれ以上縮みません。** 中身の合計は約 3 分で大半は偽の放送を待つ時間、
下限はいちばん長いファイル 1 本の時間です。

CI では 14 組に割って別のランナーに出し、3 ワーカーの 12 組と 1 ワーカーの 2 組 (下) で 38 ワーカーぶん並べます。
組の中身は `tests/e2e/shards.json` で、実測の所要時間 (CI の結果に出る 1 本ずつの秒数) で人が割っています。
3 ワーカーの組は、どれも 1 ワーカーの時間が 100 秒ほどになるように割ります (中身の合計を 36 ワーカーで割ると 100 秒ほどなので、組を増やさない限りこれより短くなりません)。
ジョブの時間は、これにチェックアウト・ビルド・ワーカーの立ち上がりと片付けの約 30 秒を足したものです。
TypeScript だけの PR では、Test denpa の最初のジョブの開始から最後のジョブの終わりまでが 2 分 20 秒ほどです (10 組だった頃は 4 分 30 秒ほど)。

**組の数は、同時に動くランナーの数で決まります。** GitHub のランナーは、無料のプランではアカウントの workflow を全部合わせて
同時に 20 台までです ([GitHub の上限](https://docs.github.com/en/actions/reference/limits))。TypeScript だけの PR では、
E2E のほかに test.yml の Linux のジョブが 8、claude-review が 1 あります。組を増やすと、その分だけ空きを待つジョブが増えます。
全部のジョブを足すと 2,000 ランナー秒ほどで、20 台で割った 100 秒ほどが全体の時間の下限です。
E2E の組は準備と片付けに 30 秒ほどかかるので、組を増やしても下限は下がりません。

- **1 本のスペックは 80 秒以下にします。** 組の時間の下限は、いちばん長いファイル 1 本の時間です。80 秒を超えたら、確かめる中身はそのままで、describe やテストの切れ目で
  ファイルを分けます。いまは 03-recording・15-scramble・16-scan・20-live・22-watch・23-watch-data・26-hwenc・28-live-raw・
  38-live-compat・39-watch-stream・39-watch-adapt・39-watch-resume・40-watch-compat・57-jikkyo・57-jikkyo-recorded・58-volume・75-offline-resume をそうして分けてあります
- 1 本の秒数は、同じ組で何が動いているかで揺れます (09-behaviour は 48〜83 秒)。割るときは、何回かの CI の結果から 10 回に 9 回はそれ以下になる値を使います。4 回に 3 回の値で割ったときは、短く見積もったファイルの後に長いファイルが始まった組が、見積もりより 2 割ほど延びました
- 分けた先のファイルは、ほかのファイルの後でも前でも、単独でも通るようにします。同じファイルの前のテストが録った録画を
  使い回していたもの (22-watch・23-watch-data) は、ファイルごとに 1 本録ります (`tests/e2e/watch.ts` の `sharedRecording`)。
  分けたファイルどうしで使う道具は、`tests/e2e/` の小さなモジュール (`jikkyo.ts`・`live.ts`・`watch.ts` など) に置きます
- 映像を長くデコードし続けるスペック (20-live・22-watch・互換モードのものなどと、そこから分けたもの。一覧は shards.json の注記) は 1 つの組に 2 本までにします。混むとどれも遅くなります (3 本が同時に始まった組では、どれも 20 秒ほど延びた)。本数の都合で、6 組は 3 本にしています
- 9 組と 10 組は、ライブの貯め方 (50-live-pacing・51-live-gaps) を 1 本ずつ 1 ワーカーで流します (test.yml)。同じ組でほかのワーカーが動くと
  届く間隔が乱れ、貯める量がその間隔を覆う高さ (`pacing.ts` の `cover`) へ上がって、「下限のまま」を見るテストが落ちるためです
  (軽いスペックと組ませても 5 回に 2 回落ちた)。デコードが重なると、途中から入ったときにコマも落とします。
  1 ワーカーなので、ほかのスペックを足すとそのぶん組が長くなります。どちらも 1 本で 60 秒ほどで、ほかの組より短いので分けていません
- 組の時間は、組の秒数の和を 3 で割った値と、長いファイルが始まる時刻にその長さを足した値の、大きいほうで決まります。
  割り直すときは、ファイル名の順に空いたワーカーへ配って両方を見積もります
- 実時間を待つテストは、確かめる性質が出る最短の尺で見ます。51-live-gaps は空きを 3 回 (縮めにかかる 20 秒より長い間隔で)、
  50-live-pacing は 20 秒、録画を待つテストはすぐ次の番組 (`reserveSoon` の `skip` を付けない) を録ります
- どの組にも入れていない新しいスペックは **5 組で流れます** (CI に注記が出る)。あとで所要時間を見て割り直してください
- shards.json にあるのにファイルが無い・2 つの組に入っている、は CI の「組分けの検算」が落とします
- 組を増やしたら、test.yml の `shard` の並びと検算の `range(1; 15)`、main の ruleset の必須チェックにも `e2e (n)` を足します

ワーカー数は**手元では CPU の数そのまま (下限 2・上限 6)、CI (`CI=1`。`docker compose run e2e` も
そう) では 3 で固定**です (4 つ並べるとチューナー待ちで落ちる。実測は `playwright.config.ts` の冒頭)。
混み具合でごく稀にブラウザ側が落ちるので、1 回だけやり直します (`retries: 1`)。

ブラウザは Chromium です。手元で Firefox・WebKit でも流すときは、イメージの中で `bunx playwright install --with-deps firefox webkit` を
済ませてから `E2E_BROWSER=firefox` (か `webkit`) を付けます (`playwright.config.ts`)。`--browser` で替えると、Chromium だけの起動引数が
WebKit に渡って起動できません。CDP で回線を絞るテストは Chromium だけで流します。

### 詰め替えを macOS の Safari で確かめる

**iPhone で詰め替えが止まるかは、Actions の WebKit remux check (`.github/workflows/webkit-remux.yml`) を手で走らせて見ます。**
Linux の WebKit は H.264 の fMP4 を再生できないので、iPhone の Safari と同じ VideoToolbox でデコードする macOS のランナーで回します。

- Linux のランナーで x264・x265 の作り物の録画を作り、本物の `copyArgs`・`cleanFrom` で詰め替える (`tests/webkit-remux/make.ts`)。
  変換するところは、変換の枠が埋まっていたときに返す詰め替え (`busy`) も作る
- macOS のランナーで、製品の `remux-player.ts` を、読み込むファイル (MSE を開いて足す `player/mse-sink.ts` など) ごと組んでページで動かし、
  手元の HTTP サーバから流す (`tests/webkit-remux/play.mjs`)。
  `MEDIA_ERR_DECODE` になったか、何コマデコードしたか、何秒進んだかと、止まった回の `buffered`・`readyState` などを表と JSON に残す
- **既定は本物の Safari** (safaridriver。`browser` が `safari`)。Playwright の WebKit (`webkit`) は、本物の Safari と Chrome では起きない止まり方
  (1 コマ映して進まない) をするので、結果は Safari で確かめる。Chrome (`chrome`) は比べるために使う
- `remux_ref` にコミットを入れると、そのコミットの `remux-player.ts` と `player/mse-sink.ts` で流す (直す前と比べるとき)。ほかのファイルは回すコミットのもの
- 録画を作るのに 2 分ほど (make)、流すのに 15〜35 分ほど (play) かかります。`from_run` に前の run の番号を入れると、録画を作り直さずにその run の fMP4 を使います (3 日で消えます)

## CI

**PR の CI は、触ったファイルに関係するジョブだけ中身を回します。** main への push では全部回します。
PR で飛ばしたものが main で赤くなったら、見て直します。

main は ruleset の必須チェックで守ってあります。`check`・`unit`・`agent`・`agent-conformance`・`agent-asicen-mock`・`install-linux`・`talos`・
`agent-windows`・`agent-windows-install`・`agent-macos`・`agent-macos-install`・`image-check`・`e2e (1)`〜`(14)`・`claude-review` です。確かめるには `gh api repos/danything/denpa/rules/branches/main`。

### 中身を回すジョブを決める

**関係ないジョブは、ジョブごと飛ばします。** ジョブの `if` で飛ばしたジョブは、必須チェックでも成功として数えられ、ランナーを使いません。

- 決めるのは `.github/ci-changes.sh` です。PR の触ったファイルを GitHub の API から読み、下の組ごとに回すかを出します

  | 組                       | ジョブ                                                                           | 回すとき                                                                                      |
  | ------------------------ | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
  | e2e                      | `e2e (1)`〜`(14)`                                                                | エージェント・通知領域のアプリ・文書・入れ方・配備のほかを触ったとき                          |
  | windows                  | `agent-windows`・`agent-windows-install`・`agent-asicen-windows`                 | `agent/`・`tray/Denpa.Tray*`・`install.ps1`・`scripts/build-wdi-simple.ps1`                   |
  | macos                    | `agent-macos`・`agent-macos-install`・`agent-macos-x64`・`tray-macos`            | `agent/`・`tray/mac/`・`install.sh`                                                           |
  | android                  | `agent-android`                                                                  | `agent/`・`android/`・Android で組む部品・Android の ffmpeg と native-smoke が使うもの        |
  | bundle                   | `server-windows-bundle`・`server-windows`・`server-macos-bundle`・`server-macos` | 配布物の組み方・ffmpeg・入れ方・`tests/native-*`・依存と、OS ごとに扱いが違うサーバのファイル |
  | image・agent-image・dist | `images / image (…)`・`images / dist (…)`                                        | イメージに入るもの・起動の確認に使うもの・配布用のイメージの組み方                            |

- test.yml・ci-changes.sh・`.github/actions/` (いくつもの workflow が使う composite action)・global.json を触ったときは全部回します。bundle を回すときは windows・macos・android も回します (配布物を確かめるジョブがそちらで組んだエージェントを使い、Android の APK にも同じ denpa 本体を入れる)
- 回したか飛ばしたかは `changes` ジョブの Summary に出ます。`changes` が落ちたときも、必須チェックのジョブは回します
- e2e だけはジョブを走らせ、`changes` を待たずにそれぞれのジョブの最初の段で決めて、中身の段を飛ばします。E2E がいちばん長いので、始まりを遅らせないためです
- `check`・`unit`・`agent`・`agent-conformance`・`agent-asicen-mock`・`install-linux`・`talos` はいつも回します。どれも ubuntu のランナーで 1 分ほどです。
  `changes` の後に始めるのは、ランナーの同時に動く数 (20 台) を超えたときに E2E が先にランナーを取るためです ([並べて流す](#並べて流す))。
  単体テストは `--parallel=2` で 2 つのプロセスに分けて流します (3 つ以上にすると、時間を測るテストが CPU の取り合いで落ちる)
- イメージ (`images`。docker-build-check.yml) は PR だけで組んで起動します。main では build-and-deploy.yml が同じ確認をしてから push します。
  必須チェックは `image-check` です。`images` のどれかが落ちたときだけ走って落ち、ほかでは飛ばされて成功として数えられます。
  `images` の中のジョブは PR ごとに変わり、動かなかった名前は「保留」のまま残るので、必須チェックに入れません
- E2E の失敗した回の trace は、再試行で通ったときも `playwright-report-<組>` に残ります (7 日)
- ジョブが読むファイルを足したら、ci-changes.sh の一覧にも足します。足さないと、そのファイルだけを触った PR でジョブの中身が回りません

### キャッシュ

**キャッシュの鍵は、中身を決めるものだけから作ります。** バージョン・csproj・組むスクリプトが変わったときだけ外れます。

- .NET の SDK と NuGet は別のキャッシュに置き、置くのは main だけです。PR が置いたキャッシュはその PR でしか使えず、
  PR ごとに置くと (SDK と NuGet で 840 MB) リポジトリの上限 (10 GB) を超え、ffmpeg や Playwright のキャッシュが古いものから消されるためです
- csproj を変えた PR は main の前の NuGet を戻し、足りないぶんだけを取ります (`restore-keys`)
- ffmpeg (Windows・Mac) の鍵は、Dockerfile の ffmpeg 段・`patches/`・組むスクリプト (Windows は MSYS2 のパッケージの一覧も) から作ります。そこを変えた PR と、それが main に入った直後の 1 回は組み直します (Windows で 15 分ほど)。
  Mac の ffmpeg は、キャッシュに当たれば Linux のランナーで取り出します (Mac のランナーは、始まるまで 5 分待たされることがある)
- Windows で別に置く Opus と SVT-AV1 の組み上がりは、MSYS2 の gcc のパッケージのバージョンも鍵に入れます。SVT-AV1 の静的ライブラリは LTO の中間表現で、
  組んだ gcc と ffmpeg を繋ぐ gcc がずれると壊れるためです (16.2.0-6 で組んだものを 16.2.0-7 で繋いだら、SVT-AV1 のスレッドが Segmentation fault で落ちた)
- wdi-simple の鍵は、組むスクリプトとランナーのイメージのバージョンです。イメージが上がるたびに組み直し、新しい MSVC で組めるかを見ます。置くのは main だけです
- ASICEN の子プロセス (偽の機材。agent-asicen-mock・agent-macos) の鍵は、`agent/asicen/` の中身とランナーのイメージのバージョンです。組み方も上流のバージョンも `agent/asicen/` にあり、cmake と g++ はイメージと apt から入ります

## DB の列を足す

テーブルの定義は **`src/lib/server/schema.ts` にしか無い** (drizzle)。行の型
(`Recording` など) もマイグレーションもそこから出る。.NET の EF Core と同じく、
書くのはオブジェクトだけ。

1. `schema.ts` の列を変える (足す・消す・型を変える)
2. `bun run db:generate` で、前回の snapshot との差分が `drizzle/` に SQL で出る。
   一緒にコミットする (CI が出し直して、増えていれば落とす)
3. 起動時に当たる (`db.ts` の `bootstrap`)。手で流すものは無い

読み書きは `orm()` (`db.ts`) から。`orm().select().from(recordings).where(eq(recordings.id, id)).get()`
のように書き、列の名前と型はそこで決まる。組み立てで書けないもの (相関サブクエリ・CASE)
は `sql` テンプレート (`sql<型>`) で列を名指しして挟む (例: `schema.ts` の `reservationState`)。
生の SQL の文字列に型を付けて返す関数は置かない。それはキャストで、型が嘘をつく元になる。

JSON で持つ列 (ジャンル・音声の構成・ルールの対象の局など) は `schema.ts` の
`json(名前, 読み取り関数)` で書く。読み書きのときに変換するので、使う側は `JSON.parse` を書かない。
読み取り関数は列ごとに書き、壊れた行は「持っていない」(空の並び・NULL) にする
(1 行のせいで一覧ごと出なくなるのを避ける)。

## 型の締め方

`tsconfig.json` は `strict` に加えて `exactOptionalPropertyTypes` (省けるのと undefined を
入れてよいのは別)、`noPropertyAccessFromIndexSignature` (index signature のものは `[]` で読む)、
`noUncheckedIndexedAccess` (添字で読んだものは undefined かもしれない) を入れてある。

`noUncheckedIndexedAccess` は次のように書き分ける。

- **バイト列の読み** (`data[i]`、`packages/arib/src/` の PSI/EIT/字幕と `src/lib/ts/` の TS・mkv のパーサ) は、長さを確かめた
  上で `data[i]!`。1 バイトごとに undefined を見てもパーサのコードが二倍の長さになるだけ。
  確認が無いところに `!` を足さない
- **配列の先頭・regex の group・`split()` の結果** は undefined を見る (`?? ''`、
  `const [a = NaN] = ...`、`if (x === undefined) return`)。`[0]!` にしてよいのは、直前で
  空でないことを確かめている (`tests/e2e/helpers.ts` の `atLeastOne` のような) 場合だけ
- **テスト** は `!` でよい。外れればテストが落ちる

外から来る JSON (チューナーエージェントの答え、OIDC の相手、取り込み元の DB) は
`res.json() as X` と書かず、`src/lib/shape.ts` の読み取り関数で形式を確かめてから型にする
(`tolerate(array(AGENT_CHANNEL), await res.json(), 'エージェントの PUT /denpa/channels')`。`tuner.ts`)。型は形式から
導く (`Infer<typeof AGENT_CHANNEL>`) ので、形式と型を別々に書かない。

読み方は 2 つ。`tolerate` は形式が違っても止めず、警告を 1 回出して来たものをそのまま使う
(エージェントの答え。バージョンがずれただけで録画が止まっては困る)。`read` は止める
(ID トークン。違う形式のまま進むと危ない)。迷ったら `tolerate`。自分のサーバから自分の画面へ
渡すもの (同じリポジトリの中) はキャストのままでよい。

**マイグレーションを持つ前の DB** (1.7.x まで。`CREATE TABLE IF NOT EXISTS` を起動のたびに
流していた) にも、最初のマイグレーション (baseline) が `IF NOT EXISTS` なのでそのまま当たる。1.7.x を一度も起動していない古い DB は列が足りないことがあり、起動時に
どの列かを言って止まる。その場合は 1.7.x を一度起動してから上げる。

## リリース

出す前に、この順で済ませます。

1. **矛盾と圧縮を点検して直す。** 前のリリースからの差分だけでなく、**毎回あらためて全体を**読みます。
   docs・CSS とそのコメント・コード (エージェントも) を通して、今のコードや [design.md](design.md) と食い違う説明を直し、
   使っていないもの・同じことを何か所にも書いたもの・回りくどい書き方を縮めます。範囲ごとに PR に分けて出します
2. **画面を変えたなら、docs の画像を撮り直す** ([上](#readme-の画像))。Actions の **Screenshots** を main で走らせ、
   artifact の `shots` を `docs/images/` に写して PR にします
3. **`packages/arib/` が変わっていれば、その `version` を上げる** ([下](#danythingarib-を出す))。リリースといっしょに npm へ出ます
4. main のイメージのビルドが通ったのを確かめて、次のコマンドでリリースを作る。
   `gh release create vX.Y.Z --target main --latest=false --generate-notes --title vX.Y.Z`。
   **`--latest=false` を忘れないでください。** 付けないと、配布物が付くまでの数分間、インストールと更新が 404 で止まります。
   配布物が全部付いたら、release.yml の `latest` が「最新」に切り替えます。切り替わらないときは、失敗したジョブを流し直します。
   イメージは組み直さず、そのコミットのものにバージョンを貼り足します ([下](#イメージ))。
   リリースの本文の末尾には、release.yml の `release-notes` が「Code signing policy」の節を足します (SignPath Foundation の条件。[install-windows.md](install-windows.md#コード署名))
5. **署名が本番の証明書なら、SignPath から届く承認のメールからすぐに承認する** ([下](#windows-のエージェントの署名))。
   承認するまで、Windows のエージェントの zip はリリースに付きません

### 紹介の動画

X に載せる短い画面録画は `scripts/capture-demo.ts` で撮ります。docs の画像と同じく偽の放送 (`tests/fake/docs.ts`) で撮り、
撮る前に DB の局名が偽の局だけであることを確かめて、違えば止まります。場面は名前で選びます (名前を挙げなければ全部)。

```sh
docker compose run --rm docs bun scripts/capture-demo.ts hide-service      # 局を非表示にする
docker compose run --rm docs bun scripts/capture-demo.ts jikkyo-comments   # 実況のコメントを流して書き込む
docker compose run --rm docs bun scripts/capture-demo.ts eew               # 緊急地震速報で NHK総合に切り替え、「元に戻す」で戻す
```

`jikkyo-comments` のコメントは偽の denpa-hub (`tests/fake/denpa-hub.ts`) から流し、本文はスクリプトの中で作った文です。
世帯は偽の hub でニコニコと連携してから撮ります。勢いは画面からの呼び出しに作り物の数を返すので、denpa のサーバは NX-Jikkyo に繋ぎません。

出力は `docs/images/.capture/demo/<場面>.mp4` で、コミットしません。1920×1080・30 fps・H.264・音声なしで、140 秒を超えると止まります。
カーソルはページに描いた矢印で、押すときはそこまで動かしてから同じ座標で押します。場面を足すときは `SCENES` に足します。

### Windows のエージェントの署名

**`denpa-agent.exe` と `denpa-tray.exe` は SignPath で署名します。** zip の組み方と署名は `.github/workflows/windows-agent.yml` にあり、release.yml がリリースのたびに呼びます。
SignPath に登録した artifact configuration (slug `windows-agent`) の中身は `.signpath/artifact-configurations/windows-agent.xml` です。
SignPath はこのファイルを読まないので、変えたら SignPath の画面の登録も同じ中身に書き換えます。

- 置き場は次のとおりです。トークンか variables が 1 つでも無いときは署名せず、署名の無い zip を付けます (リリースは止めない)

  | 名前                                   | 置き場                           | 値                                                      |
  | -------------------------------------- | -------------------------------- | ------------------------------------------------------- |
  | `SIGNPATH_API_TOKEN`                   | Environment `signpath` の secret | SignPath の CI 用のユーザーの API トークン              |
  | `SIGNPATH_ORGANIZATION_ID`             | repository variable              | SignPath の組織 ID                                      |
  | `SIGNPATH_PROJECT_SLUG`                | repository variable              | `denpa`                                                 |
  | `SIGNPATH_SIGNING_POLICY_SLUG`         | repository variable              | テストの段階は `test-signing`、本番は `release-signing` |
  | `SIGNPATH_ARTIFACT_CONFIGURATION_SLUG` | repository variable              | `windows-agent`                                         |

- Environment `signpath` は、Settings の Environments で main とタグ `v*` のジョブからしか使えないようにします (Deployment branches and tags)。ほかの枝から windows-agent.yml を流すとジョブが失敗します
- テストの段階 (ポリシーが `test-signing`) は、リリースでは署名せず、署名の無い zip を付けます。テスト用の証明書は自己署名で Windows が信頼しないのでリリースに付けず、付けないもののためにリリースを承認まで待たせないためです。
  署名を試すときは、Actions の「Windows agent」を main から手で流し (Run workflow)、SignPath で承認します。
  署名した exe は artifact `denpa-agent-windows-x64-test-signed` に残り、artifact `denpa-agent-windows-x64` の zip には署名の無い exe が入ります
- 本番に替えるのは、SignPath が本番の証明書のポリシー `release-signing` を組織に足してからです。
  `gh variable set SIGNPATH_SIGNING_POLICY_SLUG --body release-signing -R danything/denpa` で variable を書き換えると、次のリリースから署名した exe の zip が付きます。
  workflow は、署名が SignPath Foundation の有効な署名 (`Get-AuthenticodeSignature` が `Valid`) であることを確かめてから zip を組みます
- 本番の証明書では、リリースを作ってから承認するまで、`denpa-agent-<バージョン>-windows-x64.zip` はリリースに付きません。
  その間に install.ps1 で入れようとした人は、zip が見つからずに止まります。60 分のうちに承認しないとジョブが失敗します。
  失敗したジョブを流し直すと新しい署名のリクエストが出るので、もう一度承認します

### `@danything/arib` を出す

`packages/arib/` はふだん denpa のリリースといっしょに npm へ出ます。前のタグ `arib-v*` から `packages/arib/` が
変わっていれば、`.github/workflows/arib-publish.yml` が `packages/arib/package.json` の `version` で出して、
リリースのコミットにタグ `arib-v<バージョン>` を付けます。変わっていなければ何もしません (テスト `*.test.ts` だけの変更は数えません)。
上げる `version` は、互換が壊れるなら major、機能を足したなら minor、直しだけなら patch。
CM 検出 (`cm-decide`・`logo-detect` など) の調整も `packages/arib/` の変更なので、リリースの前に `version` を上げます。CM の区間が変わる調整は minor です (packages/arib/README.md の「バージョン」)。
上げ忘れるとリリースのときにこの workflow が止まります (勝手には上げない)。

リリースを待たずに出すときは、`version` を上げる PR をマージしてから、main のそのコミットにタグを押します
(`git tag arib-v1.0.1 <そのコミット> && git push origin arib-v1.0.1`)。
**main の先頭には付けないこと。** マージのあとに `chore: bump image marks [skip ci]` が積まれることが多く、`[skip ci]` のコミットに付けたタグでは Actions が動きません。
どちらもテストとビルドをしてから、Trusted Publishing (トークンは持たない) で **npm にステージまで置きます**。
公開されるのは、npmjs.com のパッケージの画面 (または `npm stage approve <id>`) で確定したときです (2FA が要る)。
乗っ取られた workflow から勝手に公開されないよう、npm 側ではこの workflow に `npm stage publish` だけを許しています。
ステージに置いた時点で `arib-v<バージョン>` のタグが付くので、確定せずに却下したら、次は `version` を上げて出し直します。
リポジトリの中では `exports` が TypeScript のまま (`src/*.ts`) を指していて、出すときだけ `packages/arib/scripts/manifest.ts` が
組んだ `dist/` に向け直します。

## イメージ

`Dockerfile` が denpa 本体、`agent/Dockerfile` がチューナー側です。
CI が両方をビルドして `deploy/` の印を書き戻します。**main は直接 push できない**
(ruleset の必須チェック。[CI](#ci)) ので、
書き戻しは bot が PR を出し、必須チェックの status を自分で付けてマージします
(手順と理由は `.github/bump-pr.sh`。release の Chart.yaml の書き戻しと README の謝辞の一覧も同じ)。
release は組み直さず、main で組んだイメージにバージョンを 1 層足します
(`.github/release.Dockerfile`。タグの決め方と理由は [architecture.md](architecture.md#イメージのタグ)、
出し方は `.github/image-tags.sh`)。

**イメージは amd64 と arm64 の 2 つ**で、同じタグに束ねてあります (理由と組み方は
[architecture.md](architecture.md#イメージのタグ))。Dockerfile は BuildKit の `TARGETARCH`
で .NET の RID を読み替え、
Intel と AMD の VA-API ドライバは amd64 だけに入れます
(Debian の arm64 には Intel のドライバが無く、AMD の GPU を載せた arm の機械はまず無い)。Dockerfile やそこへ入るもの (`agent/`・`patches/`・依存) を
触った PR では、`images` のジョブが両方の arch を本物のランナーで組みます
(push はしない。落ちれば必須チェックの `image-check` が落ちる。[CI](#ci))。手元で arm64 を組むなら
`docker buildx build --platform linux/arm64 -f agent/Dockerfile .` (amd64 の機械では
QEMU が要り、ffmpeg や AOT はかなり遅い)。

エージェントの API に当てる適合テストは `agent/conformance.test.ts` ([app.md](app.md) のテストの表)。

### イメージの土台は distroless

**本体もエージェントも土台は distroless** (本体は libssl の無い `gcr.io/distroless/base-nossl-debian13`、エージェントは `gcr.io/distroless/cc-debian13`) で、シェルも apt も
coreutils もありません。どちらも root で動きます。本体の ffmpeg が使うライブラリ
(libva・古い Intel の VA-API ドライバ i965 など) は、Dockerfile の `runtime-libs` 段で
Debian のパッケージを入れてから要るファイルだけを写しています (dlopen で読むドライバはディレクトリごと)。
Intel (iHD) と AMD (radeonsi) の VA-API ドライバは、`intel-media` 段と `mesa` 段でソースから組んだものを写します。
足りないものが無いかは `.github/image-smoke.sh` が ld.so に依存を解決させて確かめます。

本体は bun を置かず、`bun build --compile --trim` で 1 つにした実行ファイル (`/app/denpa`。Dockerfile の `compiled` 段) で動きます。
bun のコマンドは入っていないので、イメージの中で JS を回すときは bun を差し込みます (`.github/image-smoke.sh`)。
denpa が起動するのは ffmpeg / ffprobe / denpa-asr だけで、シェルを通しません (denpa-aio の入口は本体の実行ファイルに入っていて、Helm の prepull は `ffmpeg -version` で終わる)。実行ファイルは直に呼べます
(`kubectl exec deploy/denpa -- ffmpeg -hide_banner -hwaccels`、`kubectl exec deploy/tuner-agent -- denpa-agent --tune …`)。
コンテナの中を見たいときは、シェルのあるコンテナを横に付けます (手順は [install.md](install.md#うまくいかないとき)。エージェントは `--target=tuner-agent`)。

### 外から持ってくるものはバージョンで固定する

ffmpeg・SVT-AV1・Opus・x265・Intel Media Driver・gmmlib・Mesa・Rockchip MPP・Denpa Font は、どれも
`ARG` / `ENV` にバージョン (タグかコミット) を書いてから取ってきます。同じコミットからビルドすれば同じ中身になります。
音声を文字にする `denpa-asr` に組み込む Haas-ASR もコミットで固定します。リリースもタグも無いので Renovate では上げず、手で上げます。
ASICEN 系の機材の子プロセスに組み込む asicen-userland は `agent/asicen/build.sh` に (Linux のイメージ・Windows・Mac・Android のアプリで同じ)、Android 向けのエージェントに入れる OpenSSL は `.github/openssl-android.sh` に、NDK は `.github/workflows/android.yml` に、Android のアプリの AGP と依存は `android/gradle/libs.versions.toml` に、アプリに入れる bun は `.github/bun-android.sh` にバージョンを書いています。
アプリに入れる ffmpeg は Dockerfile の `ffmpeg` 段からバージョンと部品を読み、x264・dav1d・zimg のバージョンは `.github/ffmpeg-android.sh` に書いています (Mac の `ffmpeg-macos.sh` と同じ)。
`bun-android.sh` は Dockerfile の `oven/bun` からバージョンを読みます。APK の denpa 本体もコンテナと同じ bun で動かすためで、Renovate が Dockerfile を上げれば APK の bun も上がります。

**土台のイメージと GitHub Actions は digest で留めます。** Dockerfile の `FROM`・`COPY --from=` は
`名前:タグ@sha256:…`、ワークフローの `uses:` は `@<コミットの SHA> # vX.Y.Z` の形にします。
タグは同じ名前のまま中身が差し替わることがあるので、タグだけでは同じ中身になりません。

上げるのは Renovate 任せで、`# renovate:` の注釈と `renovate.json` の `customManagers` で
場所を教えてあります。タグのあるものはタグで、無いものはブランチの先頭のコミット (`git-refs`) で追います。
digest もタグと一緒に Renovate が上げ、タグだけで足した土台やアクションには digest を足す PR を出します (土台は `renovate.json` の `pinDigests`、アクションは共通の設定 5ym/repo-config の `helpers:pinGitHubActionDigests`)。
`renovate.json` の書き方は `docker compose run --rm unit bunx --package renovate renovate-config-validator` で確かめます。

## Android 向けのエージェント

**Android で動かすエージェントは、Linux と同じソースを `linux-bionic-arm64` の Native AOT で組みます。** CI のエミュレータのために `linux-bionic-x64` も組みます。
組み上がりは Android のアプリ (下の節) の APK に入れます。組むのは `.github/workflows/android.yml` で、test.yml が呼びます。

- .NET の SDK は ASP.NET Core の実行時パックを bionic 向けに出していません。csproj でその除外を外し、linux の実行時パックの IL を AOT で組ませています。
  SDK が対応していない使い方なので、SDK を上げたら Android の CI が通るかを見ます
- Android には OpenSSL が無いので、NDK で組んだ OpenSSL の静的ライブラリを実行ファイルに入れます (`StaticOpenSslLinking`)。
  組むのは `.github/openssl-android.sh` で、CI は組み上がりを actions/cache に置き、バージョン・組み方・NDK が変わるまで使い回します
- 出来上がりは `/system/bin/linker64` で動く PIE で、繋ぐのは libc・libm・libdl だけです。LOAD は 16 KB ページに揃えます。CI がこの 3 つを確かめます

手元で組むなら、NDK (バージョンは android.yml の `NDK_VERSION`) を置いたコンテナで、cmake と make を入れてから流します。

```sh
ANDROID_NDK_ROOT=/opt/ndk bash .github/openssl-android.sh arm64 /tmp/openssl-arm64
PATH=/opt/ndk/toolchains/llvm/prebuilt/linux-x86_64/bin:$PATH OPENSSL_ROOT_DIR=/tmp/openssl-arm64 \
  dotnet publish agent/Denpa.Agent/Denpa.Agent.csproj -c Release -r linux-bionic-arm64 -o out
```

## Android のアプリ

**Android で denpa を動かすアプリは `android/` の Gradle のプロジェクトです (パッケージは `io.github.danything.denpa`)。** 画面は持たず、常駐サービスがエージェントと denpa 本体 (bun) を子プロセスとして起動します。
使い方は [install-android.md](install-android.md)、エージェントとの取り決めは [agent.md](agent.md#android-でアプリから-usb-を受け取る) にあります。

- Kotlin で、Android の標準の API (`android.*`) だけで書きます。AndroidX も使わず、APK に入る依存は Kotlin の標準ライブラリだけです。
  Gradle・AGP・Kotlin・compileSdk・JDK・依存は、その時点の最新の安定バージョンにします。上げるのは Renovate です (JDK は `renovate.json` の注釈で追う)
- エージェントは `android/agent-libs/<ABI>/libdenpa_agent.so` に置くと APK に入ります (`DENPA_AGENT_LIBS` で別の置き場も渡せます)。
  入れるときに `nativeLibraryDir` へ展開させ (`useLegacyPackaging`)、そこから exec します。Android 10 からは、アプリのデータの置き場のファイルは実行できません
- asicen-userland は `android/asicen-userland/` に置くと APK に入ります (`DENPA_ASICEN` で別の置き場も渡せます)。`bash .github/asicen-android.sh android/asicen-userland <組んだもの> arm64 x86_64` が、
  `agent/asicen/build.sh --android <ABI> --firmware` で組んだもの (CI はエージェントと同じジョブで NDK で組む) から、`jniLibs/<ABI>/libdenpa_asicen.so` (子プロセスの実行ファイル)、ファームウェア、ライセンスの文書を並べます。
  置かなければ asicen-userland の無い APK になります
- bun は `android/bun/` に置くと APK に入ります (`DENPA_BUN` で別の置き場も渡せます)。`bash .github/bun-android.sh android/bun arm64 x86_64` が、
  公式の Android 向けのビルドを、同じリリースの SHASUMS256.txt の SHA-256 で確かめて取り、`jniLibs/<ABI>/libbun.so` とライセンスの文書を並べます。x86_64 は CI のエミュレータ用で、AVX2 を使わない baseline を入れます。
  bun は配布物のまま入れます (`keepDebugSymbols`)。jniLibs は APK の中では圧縮されるので、増えるのは arm64 で約 53 MB です。端末には展開した 113 MB が置かれます
- denpa 本体は `android/server/assets/server.zip` に置くと APK に入ります (`DENPA_SERVER` で別の置き場も渡せます)。中身は Dockerfile の `native-files` 段 (`app/`・`font/`・`mpeg2/`) を
  1 つの zip にしたものです。zip にするのは、AGP が assets の `_` で始まるディレクトリ (SvelteKit の `_app/`) を APK に入れないためです。
  常駐サービスはこれを `files/denpa/server/<versionCode>-<更新した時刻>/` に書き出し、`bun app/server.js` を部品として起動します (`Server.kt`)。
  環境変数は Mac の `denpa.sh` と同じ並びで、人が足すものは外部ストレージの `denpa.env` から読みます ([install-android.md](install-android.md#環境変数を足す-denpaenv))。
  出力は logcat の `denpa-server` に出ます。置かなければ、エージェントだけが動く APK になります
- ffmpeg は `android/ffmpeg/` に置くと APK に入ります (`DENPA_FFMPEG` で別の置き場も渡せます)。`.github/ffmpeg-android.sh` が NDK で組み、
  `jniLibs/<ABI>/libffmpeg.so`・`libffprobe.so` と libav* の共有ライブラリ、ライセンスの文書とソースの入手先を並べます ([encode.md](encode.md#android-でエンコードする))。
  CI は組み上がりを actions/cache に置き、Dockerfile の `ffmpeg` 段・`patches/`・組むスクリプト・NDK が変わるまで使い回します (依存は別のキャッシュ。Mac と同じ作り)。
  常駐サービスは、APK に入っていれば `FFMPEG`・`FFPROBE` にそのパスを入れてサーバに渡します。APK の中で増えるのは arm64 で約 7 MB、端末には展開した 14 MB が置かれます
- 挿したときにアプリを起こす機材の表 `res/xml/device_filter.xml` は手で書いています。エージェントが USB を直に持つ機材 (`WinUsbTargets.cs`) と asicen-userland の機材
  (`AsicenUserland.UsbIds`) と食い違わないことを、エージェントの単体テスト (`AndroidDeviceFilterTests.cs`) で確かめます。機種を足したら表にも足します
- debug の APK にだけ、エミュレータで確かめるための受け口 (`src/debug/` の `DebugReceiver`) が入ります。USB の機材の代わりにファイルの fd を送ること、
  通知の「終了」を押すこと、エージェントの異常終了の代わりに SIGKILL を送ること、アプリの置き場のスクリプトを denpa 本体と同じ起動の仕方の bun で流すことを
  `adb shell am broadcast` で代えます。DUMP の権限を持つもの (adb shell) からしか送れません

手元で組むなら、JDK と Android SDK を入れ、エージェント (上の節) を置いてから流します。

```sh
mkdir -p android/agent-libs/arm64-v8a && cp out/denpa-agent android/agent-libs/arm64-v8a/libdenpa_agent.so
bash .github/bun-android.sh android/bun arm64
# denpa 本体 (native-files 段) を zip にして置く。置かなければエージェントだけが動く
docker buildx build --target native-files --output type=local,dest=files .
mkdir -p android/server/assets && (cd files && zip -qr ../android/server/assets/server.zip app font mpeg2)
cd android && ./gradlew lintDebug testDebugUnitTest assembleDebug
```

ffmpeg は NDK (バージョンは android.yml の `NDK_VERSION`) を置いたコンテナで、nasm・meson・ninja・autoconf・automake・libtool・cmake を入れてから組みます (数分かかる)。

```sh
ANDROID_NDK_ROOT=/opt/ndk RUNNER_TEMP=/tmp bash .github/ffmpeg-android.sh android/ffmpeg arm64
```

CI は android.yml で両方の ABI を入れた debug の APK を組み (成果物の `denpa-android-debug`)、Android 10 (API 29。minSdk) と Android 15 (API 35) の
x86_64 のエミュレータに入れて確かめます (`.github/android-app-smoke.sh`)。

- アイコンで起動すると、常駐サービスが connectedDevice で始まり、通知が出て、本文が「チューナー 0 台」になること
- エージェントがアプリの子プロセス (SELinux の `untrusted_app`) で動き、`<dataDir>/u` に USB_BROKER のソケット (0600) を作り、アプリが繋いで `synced` を送ること
- denpa と同じ手順で組み、`/denpa/about` (`os` が `android`)・`/denpa/tuners`・`/denpa/card` が答えること
- アプリの `LocalSocket` からファイルの fd を付けた `attached` を送ると、エージェントが fd ごと受け取ること
- エージェントが APK の ASICEN の子プロセスを起動できること。ファームウェア待ちの ID (`1738:5211`) でファイルの fd を送ると、エージェントがその fd を子プロセスに継がせること
- denpa 本体がアプリの子プロセスの bun で動き、3000 番で `/api/health`・画面・フォント・デコーダを返すこと。エージェントが全部のインターフェースで待ち受け、
  denpa が 127.0.0.1 からアプリの作った合言葉でエージェントと組み、設定の「受信」の「チューナー」の一覧 (0 台) を読めること
- アプリの子プロセスの bun で `.github/android-bun-check.js` を流し (debug の受け口)、JIT が動くこと、`localhost` を引けること、
  `/proc` から読めること、bun が自分を子プロセスで起動できること、`TZ=Asia/Tokyo` のタイムゾーンを読めること、`bun:sqlite` で置き場に書けることを見る。外の名前を引けるかと HTTPS は、ランナーのネットワークに左右されるので結果を残すだけ
- bun が `FFMPEG`・`FFPROBE` の ffmpeg・ffprobe を起動できること。`tests/native-smoke.ts` を bun build で 1 つにまとめてアプリの置き場に置き、
  debug の受け口で流す (エンコード、4K の局の HLG を SDR に直すフィルタ、ffprobe で 10 種類のファイルを読む、MediaCodec の H.264 のエンコードと、MediaCodec のエンコーダを名前で選ぶこと、4 本目の出口)
- 同じ APK を入れ直す (更新) と常駐サービスが始まり直し、書き出した置き場が入れ替わって古いものが消え、DB が残ること
- エージェントが落ちたらアプリが起動し直すこと、通知の「終了」でエージェントも bun も常駐サービスも残らないこと、端末を起動し直すと常駐サービスが始まること

エミュレータの列は必須チェックではありません (起動や応答の時間がばらつき、コードと関係なく落ちることがあるため)。
USB の機材はエミュレータに挿せないので、usbfs の fd (許可・`USBDEVFS_CONNINFO_EX`・確保) は CI では見ません。

### リリースの APK と署名の鍵

リリース (release.yml) は android.yml を `tag` 付きで呼び、arm64 だけの release の APK (エージェント・asicen-userland・bun・ffmpeg・denpa 本体入り) を組んで、`denpa-<バージョン>-android-arm64.apk` と `.sha256` を添えます (出所の証明も付ける)。

- **リリースはいつも同じ鍵で署名します。** 鍵が違う APK は上書きで入れられないためです。denpa-tv とは別の鍵で、漏れたときに巻き込むアプリを 1 つにします
- 鍵は PKCS12 (RSA 4096 ビット、有効期限 36500 日。denpa-tv と同じ作り) で、リポジトリの Actions の secrets に `DENPA_ANDROID_KEYSTORE_BASE64` (keystore を base64 にしたもの)・
  `DENPA_ANDROID_KEYSTORE_PASSWORD`・`DENPA_ANDROID_KEY_ALIAS`・`DENPA_ANDROID_KEY_PASSWORD` として入れてあります。控えは管理者の手元にあります。
  Gradle には、CI が keystore のパスを `DENPA_ANDROID_KEYSTORE` で、ほかを同じ名前の環境変数で渡します
- android.yml は、署名した証明書の SHA-256 を、ワークフローに書いた値 (`CERT_SHA256`。install-android.md の「上げる」にも書いてある) と突き合わせます。
  secrets が無いときと値が違うときは、リリースの APK を出さずに止まります。突き合わせは .github/android-apk-cert.sh で、apksigner の出力の形が変わっても読めるように、
  `certificate SHA-256 digest:` の行を方式 (v2・v3) ごとにすべて比べます
- 鍵を渡さないとき (PR の CI・手元) は、release も debug の鍵で署名します。PR の CI は、R8 で縮めた release が組めることと、
  その証明書をランナーの debug の鍵と同じ手順で突き合わせられることもここで確かめます
- release は R8 で縮めます (`isMinifyEnabled`・`isShrinkResources`)。リフレクションで引くクラスが無く、マニフェストの部品は AGP の規則が残すので、規則は足していません。
  エミュレータで確かめるのは debug の APK だけなので、リフレクションを使うコードを足したら規則も足します
- エージェントに入っているもののライセンスの文書 (Siano と DiB0700 のファームウェアの許諾と OpenSSL の LICENSE) を、APK の `assets/licenses/` に入れます
  (`licenseAssets`。OpenSSL のものは CI が `android/agent-licenses/` に置く。`DENPA_AGENT_LICENSES` で替えられる)。
  asicen-userland のライセンスの文書とソースの入手先は `assets/licenses/asicen-userland/` に入ります ([licenses.md](licenses.md#android-のアプリ))

文書の一覧は [README](../README.md#もっと詳しく) に。画面・docs・コメントの言葉の決まりは [writing.md](writing.md)。

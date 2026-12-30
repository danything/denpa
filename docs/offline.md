# オフライン視聴 (PWA)

「録画を端末に保存して、電波の届かないところ (出先・機内) で観る。`/offline` で消したら、
次にオンラインへ戻ったときサーバ側の録画も自動で消える」の設計と実装の覚え書き。
**消す判断は端末で済ませ、戻ってからもう一度消す二度手間をなくす。**

下の「ダウンロード」は、端末に保存するためにブラウザが録画を受け取ることを指します (使い方は [watch.md](watch.md#端末に保存して観る-オフライン))。

実装の入口です。

- [src/lib/offline-db.ts](../src/lib/offline-db.ts) … IndexedDB (ページと SW の共有層)
- [src/lib/offline.svelte.ts](../src/lib/offline.svelte.ts) … 画面側 (保存・進捗・削除・outbox)
- [src/lib/offline-chunks.ts](../src/lib/offline-chunks.ts) … 動画を分けて預け、運び終えたぶんを塊に移す
- [src/lib/offline-receive.ts](../src/lib/offline-receive.ts) … ページで受け取る (途切れたら続きから)
- [src/service-worker/index.ts](../src/service-worker/index.ts) … Background Fetch の受け取りとオフラインの入口
- [src/routes/offline/+page.svelte](../src/routes/offline/+page.svelte) … 保存済み一覧 + 内蔵プレイヤー
- [src/routes/api/recordings/[id]/+server.ts](../src/routes/api/recordings/[id]/+server.ts) … `DELETE` (outbox の宛先)

## 全体像

```
[一覧・詳細] ──押す──▶ ダウンロード (Background Fetch)
     │                     backgroundFetch.fetch() でブラウザに預ける (タブを閉じても続く)
     │                     動画は端末がデコードできるコーデック (AV1 → H.265 → H.264 の順)
     │                     SW の backgroundfetchsuccess → IndexedDB に塊に分けて保存 (大きさが揃ったら保存済み)
     │
     ├─観る──▶ オンライン: /watch が blob を使う (字幕・チャプター・データ放送も)
     │          オフライン: /offline の内蔵プレイヤー (動画だけ)
     │
     └─/offline で消す──▶ IndexedDB から消す + 「サーバ側も消す」を予約 (outbox)
                     │
              online 復帰 ──▶ outbox を処理: DELETE /api/recordings/<id> → deleteRecordingFiles
```

**Service Worker は配信のキャッシュに使いません** (`/api/` は素通し、キャッシュするのは画面の HTML と JS だけ)。
足したのは Background Fetch の受け取りとオフラインの入口だけで、
`/offline` を install 時に控えて、ナビゲーションが繋がらないときの行き先にします
(ブラウザのダウンロード表示を押したときも `backgroundfetchclick` で `/offline` を開く)。
繋がらないときは**どの画面を開いても `/offline` へ移します** (その URL のまま `/offline` の HTML を返すと、
読み込んだ JS がその URL の画面として始まり、データを取得してエラーになる)。`/offline` は SSR を切った画面で、開くたびに
共通の枠のデータ (`/offline/__data.json`。ログイン情報など) を取得するので、これも一緒にキャッシュして
繋がらないときだけ返します。キャッシュしていなかった頃は、電波が無いと真っ白な画面になっていました。

ログインが切れている間に新しいバージョンが入ると、`/offline` とこのデータの代わりに 401 やログイン画面が返ります。それはキャッシュせず、
次に画面を開けたとき (ログインし直したあと) に取得し直します。それまでは 1 つ前のバージョンのキャッシュを使います
(判定は [shell-cache.ts](../src/lib/shell-cache.ts))。

キャッシュはバージョンごとに分け、**いまのものと 1 つ前のものを残します**。新しいサービスワーカーは待たずに効くので、
開いたままの画面はまだ前のバージョンの JS を使います。後から読み込む JS は新しいサーバにはもう無いので、残したキャッシュから返します。

「繋がらない」と見なすのは次の場合だけです (実装は [reach.ts](../src/lib/reach.ts))。

- 端末が繋がっていないと言うとき (`navigator.onLine` が false)。取得せずにすぐ移します。この状態は覚えず、
  繋がり直せばすぐ取得します
- 応答のヘッダが 10 秒届かないとき。ヘッダが届いたあとの本体は待たないので、遅い画面でも見切りません。
  見切ったあとの 5 秒だけは取得しません (開いた画面、`/offline`、`/offline/__data.json` と続けて取得するので、
  毎回 10 秒待たせないため)。応答が届いたときと、`online` イベントのときは、この記憶をすぐ捨てます

iPhone の Safari は機内モードで、取得したものが失敗せず返事待ちのまま止まることがあり、いつまでも
読み込み中になっていました。

`service-worker.js` だけは `Cache-Control: no-cache` を付けて返します (`src/lib/server/fresh-worker.ts`)。
adapter-bun は名前に指紋の無い静的ファイルに `Cache-Control` を付けないので、前段 (Cloudflare など) が
持ち続けると、組み直しても新しいサービスワーカーが端末に届きません。

## データモデル (IndexedDB)

DB 名は `denpa-offline` で、ストアは次の 4 つです (正は [offline-db.ts](../src/lib/offline-db.ts) の型)。

- `videos` (key: 録画 ID) … 保存した録画 1 本。`video: Blob` と付属のデータ
  (`captionText`: `captions.json` の JSON・`poster: Blob`・`chapters`/`databroadcast`: JSON) を 1 行にまとめ、
  名前・局名・開始時刻・尺・どれを保存したか (`source: 'encoded' | 'hevc' | 'alt'`)、
  試みの印 (`attempt`)、状態 (`state`) を持つ。
- `outbox` (key: 録画 ID) … オンライン復帰で処理する予約 (`{op: 'delete', name, queuedAt}`)。
- `resume` (key: 録画 ID) … オフライン中に進んだ視聴位置。復帰時にまとめて
  `POST /api/recordings/<id>/resume` で送る。送る前に、観ている画面から新しい位置が届いたら捨てる。
  観る画面を閉じるときの位置は、サーバに届いたか分からない。覚えた位置が残っていれば、閉じたときの位置に書き直す。
- `parts` (key: `[録画ID, 番号]`) … 動画の塊 (16 MiB ずつ。途切れたところの塊はそれより小さい)。
  受け取り終えた録画の `videos` の行は、`video` の代わりに塊の数 (`parts`) と形式 (`videoType`)、大きさ (`videoBytes`) を持つ。
  **読むときは `videos.get` / `all` が塊を 1 本の `video` につないで出す**ので、観る画面と `/offline` は
  塊を扱わなくてよい (つないでも中身は写さない。置き場の Blob はファイルを指しているだけ)。
  塊が欠けていたら `video` 無しとして扱い、録画を消すときは塊も消す。DB のバージョンは 2 (1 で保存したものはそのまま読める)。
  前に Background Fetch で保存したものは、`video` に 1 つの Blob で持っている。

**`ready` にするのは、受け取った大きさがサーバの答えた大きさに届いたときだけです。** v2.81.1 までは大きさを確かめていなかったので、
中身が空の動画が「保存済み」になり、`/offline` で「録画を読み込めませんでした」になることがありました。
動画の無い `ready` の行は、読むときに `failed` として扱います (`offline-db.ts` の `checked`)。

`state` は `'downloading' | 'ready' | 'failed'` の 3 つ。**失敗は消さずに残す。**
通知 (トースト) は一瞬なので、控えごと消すと無かったことに見える。残った行がそのまま
「保存を再試行」の入口になる。進み具合 (%) は IndexedDB に置かず、画面側のメモリだけで持つ (下記)。

一覧・視聴の UI はこの `videos` を参照して「保存済みか」を分岐する。

## 主要な流れ

### ダウンロードは Background Fetch API を使う

1. **HEAD で下見してから預ける** (`probeDownloads`。一度に訊く)。Background Fetch は
   404 が 1 つでも混ざると全体が失敗になる (`failureReason: bad-status`) ので、付属のデータは
   在るものだけに絞る。`downloadTotal` を超えても打ち切られるので、HEAD の実測合計 (+2%) を渡す。
   どちらも実機の Edge で起きた。
2. `backgroundFetch.fetch(id, urls, {title, downloadTotal})` でブラウザに預ける (タブを
   閉じても続く。`/api/…/file` もほかの API と同じくログインの控えで通る)。登録 ID は
   `rec-<録画ID>-<source>-<試みの印>`。同じ ID が生きている間は再登録できないので
   やり直しのたびに印を変え、前回の残骸は登録前に中止する。遅れて届く残骸の中止の通知が
   新しい控えを消さないよう、SW 側は印を照合する。
3. **進み具合は 2 秒おきに `get()` で読み直す** (`watchProgress`)。`progress` イベントだけだと、
   遅い回線でブラウザが止めて再開したあとの通知が届かず、割合が張り付く。
   - **動画は 16 MiB ずつ、`Range` で分けて預ける** (`offline-chunks.ts`)。丸ごと預けていた頃は、途中で失敗すると
     受け取ったぶんが全部無駄になった。録画の大きさが分からないときだけ丸ごと預ける。
     Android でアプリを終了すると Chrome の受け取りも止まり、次に開くと続きから進む。ただし、受け取りかけの
     リクエスト (同時に 2 つ) はほぼ初めからになる。64 MiB ずつだった頃は最大 128 MiB を受け取り直した。
     Chrome は番号を文字列として比べた順 (0・1・10・11…) に受け取るので、先頭から届くように並べ替えて預ける (`inFetchOrder`)
   - **預けた動画が 30 秒届き始めなければ、中止してページで受け取る** (`takeOver`)。Android の Chrome は、預けたものを
     受け取り始めずに 0% のまま止まることがある (Chrome 133 では、端末の起動直後に 1 分以上止まった。サーバにはリクエストが
     届いていない)。ほかの録画が進んでいる間、繋がっていない間、画面が裏にいる間は待つ。動画が届き始めたあとは、途中で止まっても切り替えない。
     通知から一時停止しただけかもしれず、ページからは見分けられない
   - **受け取る大きさの 3 倍の空きが要る。** ダウンロード中のファイル・ブラウザの置き場・IndexedDB の 3 か所に、写し終えるまで
     同じ動画が置かれる (Android の Chrome 133 で 600 MB の録画を保存すると、1.7 GB を使った)。分けて預けても減らない
   - **端末の実際の空きは、ページからは分からない。** `navigator.storage.estimate()` はブラウザが決めた上限までの残りで、
     Android の Chrome 133 は、端末の空きが 1 GB を切っても 6 GB 残っていると答えた。空きが足りないと、途中までしか
     書けていない動画が成功として届くこともある。なので、書き込みはトランザクションの確定まで待ち (`offline-db.ts` の `tx`)、
     大きさが揃うまで保存済みにしない。見積もりで 3 倍に足りないと分かるときは、1 倍で済むページで受け取る (`roomForBackground`)
4. 運び終えても途中で失敗しても (`backgroundfetchsuccess` / `backgroundfetchfail`)、SW が運び終えたぶんを塊に分けて
   IndexedDB へ移し、大きさが揃えば `state='ready'`。揃わなければ `downloading` のまま残し、残りをページで受け取る
   (`watchRunning`。denpa を開いていなければ、次に開いたとき)。自動では預け直さない。押していないのに預けると、Android の
   Chrome は「複数のファイルのダウンロード」の許可を求めて止まり、SW から預けると一時停止で始まる (どちらも Chrome 133 で確認)。
   ブラウザのダウンロード表示から取り消された (`backgroundfetchabort`) ときも、運び終えたぶんを移してから `state='failed'` で残す。「保存を再試行」は続きから始まる。
5. 対応していないブラウザ (Safari / Firefox) は、ページで受け取る。機能検出は `'backgroundFetch' in swReg`。
   付属のデータの仕分けは SW の受け取りと共有 (`storeResponse`)。
   Background Fetch のあるブラウザでも、ブラウザが始めないとき・空きが足りないとき・残りを受け取るとき (上の 3・4) はページで受け取る。
   端末の空きを使い切ると、Android の Chrome は保存済みの録画も含めてサイトのデータを丸ごと消す (`persist()` が許可されていても
   消えた)。残りをページで受け取るのは、必要な空きを増やさないためでもある。
   - **途切れたら続きから受け取る** (`offline-receive.ts`)。別のアプリに切り替える・画面を消すと、ブラウザは受け取りを止める。
     受け取った塊は残し、繋がったとき・画面に戻ったときに、`Range` で残りだけをリクエストする。
     途切れたら失敗にして塊も捨てていた頃は、終わるまで画面を開いておかないと、長い録画を保存できなかった
   - **開き直しても続きから受け取る。** 「保存中」なのにブラウザ側にダウンロードが無い行は、起動時に続きを始める (`watchRunning`)。
     サーバが新しいバージョンになって画面を読み込み直しても、同じように続く
   - 繋がらない間は諦めずに待ち、「接続を待っています」と出す。サーバが断り続けた (6 回やり直しても 1 バイトも進まない) ときと、
     端末の空き容量が足りないときは `state='failed'` で残す。塊も残すので、「保存を再試行」は続きから始まる。
     録画がもう無ければ (404) 塊は捨てる
   - 途中で再エンコードされて録画の大きさが変わったら、受け取ったぶんを捨てて初めから受け取る
   - 30 秒何も届かなければ接続を切ってリクエストし直す。裏に回っている間に切れた接続は、エラーにならずに止まったままのことがある
   - **1 つの録画の塊を書くのは 1 か所だけ** (`ownParts`。Web Locks)。SW が移している最中や、ほかのタブが受け取っている間は、終わるのを待つ
   - **始めたら返る** (`saveOffline` は受け取り終わりを待たない)。押したらすぐ「保存中」にし、
     下見は動画だけにする。付属のデータの下見はサーバが録画を読む (字幕は ffmpeg、チャプターは ffprobe) ので、
     1 つずつ訊いていた頃は始まるまで数秒待たせていた。付属のデータは動画と同時に取得し、無ければ飛ばす
   - 取り消し・削除は受け取りも止める
   - **動画は 16 MiB の塊ごとに `parts` へ書きながら受け取る** (`stream-parts.ts`)。全部をメモリに
     溜めてから 1 つの Blob にしていた頃は、900 MB の録画で iPhone の Safari のタブがだんだん重くなり、
     最後は落とされて読み込み直しになっていた。書いている間も次の塊を受け取る (書き込みは 1 つずつ)
   - **割合の分母は、返事に `Content-Length` が無ければ下見 (HEAD) の大きさ。** Cloudflare など
     間に入るものが外して送ることがあり、そのときは割合が出ず流れるだけの表示になっていた。
     割合は 1% 変わったときだけ書き換える (届くたびに一覧を描き直さない)

### 保存するのは端末がデコードできるコーデック

エンコード済みのファイル (主 `library_path`・H.265 `hevc_path`・H.264 `alt_path`) のうち、**AV1 → H.265 → H.264 の順で
この端末で観られる最初のもの**を保存する (観る画面と同じ順。`offline-db.ts` の `offlineSource`)。コーデックは置き場の名前で
見分ける (`… [H265].mkv`・`… [H264].mkv`。H.264 だけでエンコードした録画は主がもう H.264)。

- AV1 … `navigator.mediaCapabilities.decodingInfo()` (`video/mp4; codecs=av01.0.09M.08` を 1080p60 で問うた `supported`)。
  AV1 の Matroska は WebM としても読める。**Level は 4.1** (`09M`)。4.0 は 30 fps までで、Safari は Level と
  コマ数を突き合わせて「デコードできない」と答える
- H.265 … 同じく `hvc1.…` でデコードできて、**しかも `canPlayType` が Matroska の H.265 を読めると言うとき**。保存するのは
  Matroska のままで、WebM に H.265 は入れられないので、デコーダがあっても入れ物を読めない端末 (Safari など) がある
- 4K の局の録画の AV1 と H.265 (2160p・10bit・HLG) … デコードできるかは、上の 1080p の値の代わりに 4K の値 (3840x2160・59.94 コマ・HLG) で問う
  (`hevc-4k.ts` の `uhdDecodable`)。4K かは、保存する前に `playback` の `codecs` で見分ける。`playback` を取得できなければ 1080p の値で決める
- H.264 … 確かめない (どの端末もデコードできる前提)

どれも観られなければ、ダウンロード時に「再生できない形式です」と断る (保存できても観られないため)。

### 観る

- **オンラインの `/watch`** は、`videos` に `ready` があり、ファイルをそのまま読む方式を自動で選んだときは
  `URL.createObjectURL(blob)` を `src` にする (コーデックを選んだときや、サーバが流すものを選んだときはサーバから)。
  src を差し替えるだけなので操作
  (チャプター・CM 飛ばし・速度・字幕・データ放送) はそのままで、付属のデータも端末のものを読む (保存できていなかった字幕とデータ放送は、サーバから取得する)。
  互換モードでは保存した Matroska をそのまま canvas に描く (`mkv-source.ts`。[stream.md](stream.md#録画の観る画面も-canvas-に描く))。
  `<video>` が保存したものを読めなければ (iPhone の Safari の H.264 の Matroska)、サーバに繋がっていればストリームへ移り、
  繋がっていなければ互換モードと同じく canvas に描く ([library.md](library.md#ファイルを読めなかったら))。
- **オフラインの `/offline`** は素の `<video controls>` で、動画だけを流す
  (字幕・チャプター・データ放送は保存してあっても使わない)。位置は 5 秒ごとに `resume` ストアへ。
  終わりまで観た録画 (残り 30 秒以内) は、観る画面と同じく始めから再生する。
  **`<video>` が `error` を返したら canvas に描く** (観る画面の互換モードと同じエンジン。`canvas-player.ts`・`mkv-source.ts`)。
  保存したものは Matroska で、iPhone の Safari の `<video>` は Matroska を読めない (再生ボタンに斜線が出るだけだった)。
  読めるかを `canPlayType` で前もって調べても当てにならない (Chrome は再生できるのに読めないと答える) ので、渡して
  `error` イベントが起きたら移る。canvas のときは再生・一時停止・位置のつまみ・時刻を自前で出す。音のデコーダ
  (`/api/live/mpeg2/decoder.{mjs,wasm}`) は SW が install 時にキャッシュし、繋がらないときはキャッシュから返す (`/api/` で唯一キャッシュするもの)
- 使い終わったら `URL.revokeObjectURL` する。

### 削除とサーバ同期

- `/offline` で削除 → `videos` から除去し、`outbox` に `{op:'delete'}` を積む (オンラインならその場で流す)。
- `online` イベント (と起動時の `navigator.onLine`) で `outbox` を処理する。
  `DELETE /api/recordings/<id>` → サーバは [`deleteRecordingFiles`](../src/lib/server/files.ts) を呼ぶ。
  成功と 404 (もう無い) は済みとして消し、他の失敗は残して次の復帰で再試行。
  視聴位置 (`resume` ストア) も同じ合図で送る。

> [!WARNING]
> **「消したら自動でサーバも消す」は取り返しがつかない。** `/offline` の削除は 2 回押しで、
> 2 回目の文言を「端末とサーバから削除」にしてある。端末だけを消す操作 (一覧の詳細の
> 「端末から削除」「保存を中断」、失敗した行の「失敗した保存データを削除」) はサーバに触らない。

## 決めたこと

コーデック (AV1 → H.265 → H.264) とダウンロード方式 (Background Fetch) は上に書いたとおりです。

- **削除の API: `DELETE /api/recordings/[id]`。** 何度呼んでも同じ結果になる
  (答えは [api.md](api.md#録画を消す-delete-apirecordingsid))。
- **容量: 保存する前に確かめる** (30 分で約 300 MB)。`navigator.storage.estimate()` の空きが
  HEAD で測った合計の 1.2 倍に満たなければ断り、`navigator.storage.persist()` で
  ブラウザに勝手に消させない。

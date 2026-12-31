# よくある質問

立てるときと使い始めに、よく聞かれることです。詳しいことはそれぞれのリンク先にあります。

## 立てる

### どのチューナーが使えますか

PT3 (Linux DVB)、IT930x の機材 (PX-MLT5 系・PX-Q3・PX-W3 系など)、PX-S1UD、Sony CECH-ZD1 J、PIXELA PIX-DT295 と、ケーブル (ISDB-C) だけを受ける Xbox One Digital TV Tuner (実機で確かめていない。[tuner-xbox-one.md](tuner-xbox-one.md))、
PX-W3U3 などの ASICEN 系 (試験的。実機で確かめていない。[tuners.md](tuners.md#px-w3u3-など-asicen-userland試験的)) です。
PX-S1UD は Linux DVB では動きますが、DVB を使わずにエージェントが USB を直に持つ実装 (Mac・Windows はこれだけ) は、実機の報告が Mac の 1 件だけです ([tuner-px-s1ud.md](tuner-px-s1ud.md))。
ほかに、PT1 / PT2・PX-BCUD・Friio (白) など、実機では確かめていないものの Linux DVB で動くはずの機材があります
([tuner-pt3.md](tuner-pt3.md#実機で確かめていない機材))。使ってみたら、動いたかどうかを [Issue](https://github.com/danything/denpa/issues) で教えてください。
挿してあれば自動で見つけ、地上波か衛星かも見分けます。
一覧は [tuners.md](tuners.md#要るもの)。

### Mac や Windows でも動きますか

Mac (Apple Silicon と Intel、macOS 14 以降) と x64 の Windows で動きます。Intel の Mac は実機で確かめていません。どちらも denpa 本体とエージェントが OS の上で直接動きます (コンテナは使わない)。
使えるチューナーは IT930x の機材 (PX-MLT5 系・PX-Q3U4 など。エージェントが USB を直に持つ)・PX-S1UD・Sony CECH-ZD1 J・PIXELA PIX-DT295・Xbox One Digital TV Tuner (ケーブルだけ)・PX-W3U3 などの ASICEN 系 (試験的) です (DVB は Linux だけ)。
[install-mac.md](install-mac.md)・[install-windows.md](install-windows.md)。

### arm64 でも動きますか

Linux の arm64 で動きます。イメージは amd64 と arm64 を同じタグにまとめてあり、自分のアーキテクチャのものを取得します。
arm64 には VA-API のドライバを入れていないので、ふつうはソフトウェアでエンコードします。Rockchip (RK3588) なら MPP で、Raspberry Pi 4 などは V4L2 M2M でハードウェアエンコードします (V4L2 M2M は実機では確かめていません)。
[install.md](install.md#用意するもの)・[encode.md](encode.md#gpu-でエンコードする-va-api)・[Rockchip](encode.md#rockchip-rk3588-でエンコードする)・[V4L2 M2M](encode.md#v4l2-m2m-でエンコードする)。

### GPU が無くても使えますか

使えます。GPU が無ければソフトウェアでエンコードします。
AV1 は時間がかかるので、設定の「録画」で H.264 も選べます。観るときにその場で変換する本数は、サーバが測った値から決めます (GPU が無くても 2 本は変換できます。同じ「録画」に本数が出ます)。
[encode.md](encode.md)。

### Mirakurun・EPGStation・EDCB から乗り換えられますか

Mirakurun や EPGStation・EDCB の役目は denpa が受け持ちます。EPGStation (v2・v3) からは、ルール・手動予約・録画を API で移せます。
EDCB (EpgTimer) からは、ルール・手動予約・録画の履歴を EpgTimerSrv から TCP で移せます。繋がらないときは、EpgTimerSrv のアクセス制御と
Windows ファイアウォールを確かめます ([EDCB からの引き継ぎ](migrate.md#edcb-からの引き継ぎ))。
[switch.md](switch.md)・[migrate.md](migrate.md)。

### Mirakurun や px4_drv を残したまま使えますか

付属のエージェントは、px4_drv が使っている機材を開けません。Mirakurun と px4_drv を外さずに使うなら、エージェントの代わりに
Mirakurun へ中継するブリッジを置きます。別の人が作っているもので、Doa では動作を確かめていません
([switch.md](switch.md#いまの環境を残して-denpa-を足す))。

## チューナーとカード

### カードリーダーが「エラー」のままです

まず設定の「受信」の「チューナー」にある「カードリーダー」の表を見ます (中身はエージェントの `/denpa/card`)。
リーダーが 1 つも無ければ `/dev/bus/usb` がコンテナに見えていません。「カードリーダーはほかのソフトが使っています」と出たら、ホストの pcscd を止めます。
[tuners.md](tuners.md#直らないとき)。

### 「エラー」のまま録った録画はどうなりますか

録画は止めず、スクランブルされたまま録ります。エンコードの前に、エージェントがもう一度復号を試します。
掛かったままなのが先頭の数秒だけなら、復号できなくてもそのままエンコードします。
[tuners.md](tuners.md#b-cas-カードとスクランブルの復号)。

## 観る

### テレビで観たい

Android TV と Fire TV は、専用のアプリ [denpa-tv](https://github.com/danything/denpa-tv) で観られます。
テレビに出る QR をスマホで読めば繋がります。
[library.md](library.md#テレビのアプリ)。

### 家の外から観たい

ブラウザは OIDC でログインして入ります。テレビのアプリは QR でペアリングして入ります。
`TRUSTED_NETWORKS=0.0.0.0/0` はインターネットに向けて開くのと同じなので、家の外に出すなら OIDC にします。
アカウントは同じ世帯の人にだけ作り、世帯の外の人には観せません。
[auth.md](auth.md)・[使ってよい範囲](../README.md#使ってよい範囲)。

### VLC で観たい・録画をダウンロードしたい

外部のプレイヤーには対応しません。録画をファイルとして持ち出す機能もありません。
端末に保存して、denpa の中で観ることはできます。
[library.md](library.md#観るのはブラウザで)・[watch.md](watch.md#端末に保存して観る-オフライン)。

### 実況のコメントを流したい

⚙ (再生の設定) の「実況」で流せます。**既定はオフです。** 作り手が作った映像と音の上に、なるべく何も重ねないようにしているためです
(字幕とデータ放送は放送の一部として出します)。設定の「連携」の「実況」をオンにした世帯でだけ、⚙ に行が出ます。
局の一覧も同じ考えで、地上波・BS・CS のタブは盛り上がり (実況の勢い) ではなく、局の番号順に並べています。
実況をオンにしたときだけ、最後の「実況」タブで勢いの順に並べます。

コメントは、denpa のサーバが denpa-hub (Doa が動かすサーバ) とニコニコから受けて端末に渡します (端末は外へ繋ぎません)。hub とニコニコには、どの局をいつ観ているかが届きます。
録画で公式のニコニコ実況のコメントを表示できるのは、放送後の最初の 4:00 までです。そのあとは、NX-Jikkyo の利用者のコメントと denpa-hub にあるものだけが流れ、1 件も無い録画もあります。
同じ回を先か同時に流した別の局があれば、その局のコメントも一緒に流します。
ライブでは、映像の横に出るコメントの一覧の下 (全画面では映像の右端の「実況に書く」) から実況に書き込めます。ニコニコと連携している世帯では公式のニコニコ実況へ (世帯のアカウントで、いつも匿名)、ほかは denpa-hub へ送ります (hub が NX-Jikkyo にも書きます。アカウントは使わず匿名ですが、同じ人の書き込みは結び付けられます)。公式に書いたものは、ほかの家の録画でも流せるように denpa-hub にも送ります。書いたものは公開され、消せません。
[watch.md](watch.md#実況のコメント)・[watch.md](watch.md#実況に書き込む)・[architecture.md](architecture.md#実況のコメント-denpa-hub)。

### 契約していない局や Gガイドを一覧から消したい

設定の「受信」の「チャンネル」の表で、局名の後ろの「非表示」を押します。番組表・ライブ・検索・テレビのアプリに出なくなり、スキャンし直しても非表示のままです。
同じ表の「再表示」で戻せます。録画と手で入れた予約は消えず、その局を名指ししたルールも録り続けます (名指ししていないルールは、その局では録らなくなります)。
Gガイドの局は、番組表を取得するときに見分けて、はじめから非表示にしています。出したいときは「再表示」を押します。
[data.md](data.md#局を隠す)。

### 録画はどこに置かれますか

Linux ではコンテナの `/media` の下 (Compose ではボリューム) で、元の TS は `raw`、エンコードしたものは `encoded` に分けて置きます。
Mac は `~/Movies/denpa/library`、Windows は `~/Videos/denpa/library`、Android はアプリの置き場の `files/denpa/media/encoded` に出来上がった録画が並びます。
Windows・Mac・Android は、設定の「録画」の「保存先」で外付けのディスク (Windows は NAS も、Android は SD カード) に変えられます。
Docker・Helm で別のディスクに移すときは、コンテナの中の場所は変えずにマウントを付け替えます。
[config.md](config.md)・[library.md](library.md#置き場を別のディスクに移す)。

### コピー禁止の番組は録れますか

録りません。市販のレコーダーに揃えています。ライブではふだんどおり観られます。
[data.md](data.md#コピー禁止の番組は録らない)。

## 困ったとき

### 2.0 に上げたら、チューナーの画面やログアウトが見つかりません

設定の中に移りました。チューナーは設定の「受信」、ログアウトは設定の「その他」です。
[v2.md](v2.md)。

### うまくいかないとき

まず設定の「受信」 (チューナー・チャンネル) を見ます。エージェントとカードリーダーの状態、スキャンの結果、番組表の集まり具合が出ます。
イメージにはシェルが無いので、中を見るときはシェルのあるコンテナを横に付けます。
[install.md](install.md#うまくいかないとき)。

### バグを報告したい

設定の「その他」→「ログ」の「Issue にする」から開きます。サーバとエージェントのログ・この端末の再生の記録・チューナーの状態・バージョン・環境 (サーバの CPU と GPU、同時に動かす本数、スリープからの復帰、端末) を、カードの番号・IP アドレス・ホスト名・トークンなどを伏せて
Issue のフォームに入れます。開く前に中身を確かめて直せます。「何が起きたか」「再現手順」は GitHub で書きます。[screens.md](screens.md#バグの報告)。

### 画面が 403 で開きません

OIDC も `TRUSTED_NETWORKS` も無いと、全部断ります。OIDC が無いときは、`TRUSTED_NETWORKS` に当たらない接続元も断ります。
家の中のネットワークを `TRUSTED_NETWORKS` に書くか、OIDC を設定します。
前段 (リバースプロキシ) の後ろなら、`TRUSTED_PROXIES` も要ります。
`TRUSTED_NETWORKS` の中からでも、自分のドメインなどの名前で開くなら `ALLOWED_HOSTS` に書きます。断られた画面に、接続元か名前が出ます。
[install.md](install.md#誰を通すか)・[auth.md](auth.md#ログイン方法が無ければ全部断る)。

# @danything/arib

日本のデジタル放送 (ISDB-T / ISDB-S / ISDB-C、ARIB 規格) の MPEG-TS と、4K の放送の MMT/TLV を TypeScript で読んで扱うライブラリです。
録画サーバ [denpa](https://github.com/danything/denpa) の中で使っているものを切り出しました。

- PSI (`psi`): パケットの切り出し、セクションの組み立て、PAT / PMT / SDT / NIT。衛星は、ネットワークにある全部の TS を載せた NIT と、ほかの TS の SDT もそろえて読む。ケーブルは SDT だけで局をそろえる。PMT の ES の data_component_id を並べる `pmtDataComponentIds`、Gガイドの値 `G_GUIDE_COMPONENT_ID` (0x000A)、PAT の transport_stream_id を読む `patTransportStreamId` もここ
- 映像・音声の PES と ADTS を取り出す (`pes`)
- 番組表の EIT[p/f] と EIT[schedule] を、ジャンル・音声・拡張形式イベント・シリーズ記述子まで読む。放送の時刻 (TDT / TOT) もここ (`eit`)
- ARIB STD-B24 の 8 単位符号 (JIS X 0213 の 1 面・2 面まで) と ARIB 外字を文字列にする (`aribtext`、`aribtext-gaiji`)
- 字幕は STD-B24 の字幕文を、字の置き場所まで決めた JSON にする (`b24caption`、形式は `caption-text`)
- データ放送は DSM-CC のカルーセルからモジュールとファイルを組み立てる (`dsmcc`、`multipart`、`bml`、形式は `bml-protocol`)
- Hybridcast の AIT を読む (`ait`)
- 1 つの局だけを TS のまま抜き出す (`service-filter`)
- 4K の放送 (MMT/TLV。ARIB STD-B32・B60) の土台として、TLV パケットの切り出し (`tlv`)、IP とヘッダー圧縮した IP から UDP の中身を取り出す処理 (`tlv-ip`)、MMTP のヘッダーとスクランブルの印、信号メッセージの分割と集約 (`mmtp`)
- 4K の放送の表は、TLV-NIT・PLT・MPT・MH-SDT・MH-TOT (`mmt-si`)。局の一覧と、局ごとの CA_system_id (MPT のアクセス制御記述子) をそろえて読む `TlvServiceReader` もここ (TS の `psi` の `ServiceReader` に当たる)。番組表の MH-EIT は TS と同じ形式の番組にする (`mh-eit`)。1 つの局だけを TLV のまま抜き出す (`mmt-service-filter`)
- 4K の放送の映像 (HEVC)・音声 (AAC)・字幕 (TTML) のアクセスユニットを、MPT の記述子から付けた PTS・DTS (90 kHz) と一緒に取り出す (`mmt-media`)。音声は LATM を外した AAC のフレームと AudioSpecificConfig、映像は NAL ユニットの並び。字幕の TTML は、TS の字幕と同じ形式 (字の置き場所まで決めた JSON) にする (`ttml`)。スクランブルの復号は無い
- 録画の CM 検出。ffmpeg に足す出力の引数と出力の読み取り、局ロゴを覚えて当てる処理、CM の区間の決め方 (`cm-scan`・`logo-scan`・`logo-detect`・`logo-area`・`cm-decide`。下の「CM 検出」)
- 試験用の TS (PSI・EIT・字幕・カルーセル・映像と音声) を組み立てる (`synth`、`synth-caption`、`synth-av`)
- 試験用の TLV (TLV・IP・MMTP・MMT-SI と、MPU の中身・時刻の記述子・LATM) を組み立てる (`synth-mmt`)。本物の HEVC と AAC を時刻を進めて流し続ける (`synth-mmt-av`)
- ほかのモジュールが使う道具として、バイト列 (`bytes`)、ビット単位の読み取り (`bits`)、言語の名前 (`language`)、文字の表 (`b24-tables`)、字幕の外字の画像をなめらかにする処理 (`drcs-smooth`)

依存するパッケージはありません。

## 入れ方

```sh
npm install @danything/arib
```

ES モジュールだけです。`bml`・`b24caption` は `node:zlib`・`node:crypto`・`node:buffer` を、`cm-scan` は `node:fs`・`node:os`・`node:path` を使うので、
Node.js・Bun・Deno で動きます。ほかのモジュールはブラウザでも動きます。型は TypeScript 5.7 以降で読めます。

## 使い方

モジュールごとに読み込みます (`@danything/arib/<名前>`)。

```ts
import { EpgReader } from "@danything/arib/eit";

const epg = new EpgReader();
for await (const chunk of stream) {
  // 長さはそろっていなくてよい
  if (epg.feed(chunk)) {
    // 返るのは開始時刻と尺の決まった番組だけ
    for (const event of epg.takeChanged()) {
      console.log(event.serviceId, new Date(event.startAt!), event.name);
    }
  }
}
```

```ts
import { decodeAribText } from "@danything/arib/aribtext";

decodeAribText(bytes); // "🈟ニュース"
```

4K の放送は TLV のバイト列を渡します。番組は TS の `EpgReader` と同じ形式 (`EitEvent`) で返ります。

```ts
import { MmtEpgReader } from "@danything/arib/mh-eit";

const epg = new MmtEpgReader();
for await (const chunk of tlv) {
  if (epg.feed(chunk)) {
    for (const event of epg.takeChanged()) console.log(event.name); // "🈑報道１９３０"
  }
}
```

映像・音声・字幕は、1 局に絞った TLV のバイト列から取り出します。局 (MMT_package_id = service_id) を渡します。

```ts
import { MmtMediaReader } from "@danything/arib/mmt-media";
import { ttmlPages } from "@danything/arib/ttml";

const media = new MmtMediaReader(0xa1);
for await (const chunk of tlv) {
  for (const unit of media.feed(chunk)) {
    if (unit.kind === "assets") continue; // 選んだアセットが変わった (受け側を作り直す)
    if (unit.kind === "video") decodeHevc(unit.nals, unit.pts, unit.dts); // 時刻は 90 kHz
    if (unit.kind === "audio")
      decodeAac(unit.frame, unit.config.audioSpecificConfig);
    if (unit.kind === "caption")
      for (const { at, page } of ttmlPages(unit.document, unit.pts))
        draw(at, page);
  }
}
```

```ts
import { B24CaptionDecoder } from "@danything/arib/b24caption";

const captions = new B24CaptionDecoder();
// 字幕の PES の中身 (データ識別 0x80 から) を 1 つずつ渡す
const page = captions.decode(pesPayload);
if (page !== null) draw(page); // 形式は caption-text.ts の CaptionPage
```

## CM 検出

録画から CM の区間を決めます。日本の地上波・BS の CM (15 秒の倍数が並び、無音と場面の切れ目で区切られ、その間は局ロゴが消える) を前提にした決め方です。
決め方の詳しい説明と実機での結果は denpa の [docs/cm.md](https://github.com/danything/denpa/blob/main/docs/cm.md#検出のしかた) にあります。

**ffmpeg を起動するのは使う側です。** ライブラリは ffmpeg に足す出力の引数を作り、出力を読むだけです。

| モジュール    | 中身                                                                                                                          |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `cm-scan`     | 材料 (場面の切れ目・無音・ロゴの枠) を 1 回のデコードで取る出力の引数 (`scanOutputs`・`scanReader`) と、出力の読み取り        |
| `logo-scan`   | 局ロゴを覚えるための引数と読み取り (`learnReader`)、届いたコマに点を付ける段 (`tracker`)、枠を切り出すフィルタ (`cropFilter`) |
| `logo-detect` | 線の向きの足し合わせ・型・点・区間 (`readLogo`)、覚えた型の書き出しと読み戻し (`encodeModel`・`decodeModel`)                  |
| `logo-area`   | 隅の縁の強さからロゴのかたまりを選んで枠にする                                                                                |
| `cm-decide`   | ロゴの区間・無音・切れ目から CM の区間を決める (`decideCm`)。CM の割合 (`cmShare`・`MAX_CM_RATIO`)                            |

```ts
import { spawn } from "node:child_process";

import { decideCm } from "@danything/arib/cm-decide";
import { scanReader } from "@danything/arib/cm-scan";

const reader = scanReader({ video: true, audio: true });
const ffmpeg = spawn("ffmpeg", [
  "-hide_banner",
  "-v",
  "info",
  "-i",
  "rec.m2ts",
  ...reader.outputs,
]);
ffmpeg.stderr.setEncoding("utf8");
let rest = "";
ffmpeg.stderr.on("data", (text: string) => {
  const lines = (rest + text).split("\n");
  rest = lines.pop() ?? "";
  for (const line of lines) reader.line(line);
});
ffmpeg.on("close", (code) => {
  const found = reader.result(code ?? -1, "");
  const cm = decideCm({
    duration: found.duration,
    silences: found.silences,
    times: found.times,
    cuts: found.cuts,
  });
  console.log(cm); // [{ start: 312.4, end: 432.4 }, …] (秒)
});
```

ロゴを使うときは、`logo-scan` の `learnReader` で覚えた型 (`LogoModel`) から `tracker` を作り、その `scan` を `scanReader` の `logo` に渡します。
読み終えたら `tracker.read(fps)` の区間 (コマ番号) を `times` で秒にして、`decideCm` の `logo`・`logoScores`・`logoBlind` に渡します。

### 出力の契約

- `scanOutputs` が返すのは、ffmpeg の引数のうち入力 (`-i`) より後ろに足す出力だけです。映像の出力と音の出力の 2 つで、エンコードの出力のあとに足しても同じに動きます (`-map` は出力ごとなので、エンコードの `-map` は効かない)
- 映像の出力は `-an -sn -dn -fps_mode passthrough -vf "scdet=threshold=100,metadata=mode=print:key=lavfi.scd.score:file=<一時ファイル>[,<枠のフィルタ>,format=gray]"` と、
  ロゴがあれば `-f rawvideo pipe:1`、無ければ `-f null -`。コマを間引かず増やさないので、一時ファイルの 1 コマとロゴの枠の 1 コマは同じ順に並びます。映像の無い録画は `video: false` で読みます (映像の出力を足すと ffmpeg ごと落ちる)
- 音の出力は `-map <audioStream> -af "silencedetect=noise=<50/32768>:d=0.15,ametadata=mode=print:file=<一時ファイル>" -f null -`。`audioStream` を省けば `0:a:0` なので、録画は 1 つめの入力に置きます。主音声が 1 本目でない録画は `audioStream` で選びます
- `video` と `audio` が両方 `false` なら、`scanOutputs` は空の配列を返し、`scanReader` は一時フォルダを作る前に `RangeError` を投げます
- `scanReader` は読み取りごとに一時フォルダ (`dir`。省けば `os.tmpdir()`。その下の `denpa-scan-…`) を作り、`result` が読んで消します。ffmpeg が成功しても失敗しても起動できなくても `result` を呼びます。
  `result` が読むのは 1 回目だけで、2 回目からは 1 回目と同じ `Scan` を返します
- 一時ファイルのパスは、シェルを通さずに引数 1 つでフィルタの並びを渡す形にエスケープします (`filterPath`)。シェルを通すときのエスケープは使う側の仕事です
- 標準出力 (`pipe:1`) はロゴの枠だけに使います。ほかの出力や `-progress pipe:1` を向けないでください。標準出力の塊は `onStdout` に、標準エラーの行は `line` に渡します。
  `line` は `Duration:` を読むので、ログの段は `info` 以上にします
- 時刻 (`times`・`silences`) はフィルタの並びの中の時刻で、入力の前の `-ss` で捨てたぶんを引いた値です。コンテナの先頭からの秒に直すのは使う側です。`-copyts` を付けると物差しが変わります
- `logoFrames` は標準出力から届いたロゴの枠の数です。`times.length` と違えば読み落としがあります
- `warnings` は書き出しのうち読めなかったものです (時刻の無いコマ・コマの行の無い点・1 コマも読めない)。読み方の決まっていない行は飛ばすので、ffmpeg を上げて形が変わったときはここに出ます。ログに出してください
- `onFrame` に渡るコマ (`logo-detect` の `framer` が区切ったもの) は毎回同じ置き場で、呼び返しのあとに上書きされます。持っておくなら写します

### ロゴ

- コマは 8 ビットの白黒 (ffmpeg の `format=gray`) です。`score` は −1〜1 (型の位置で縁の向きが揃う割合から、ずらした所で揃う割合を引いたもの。ロゴが無ければ 0 の近く) で、`ON`・`OFF` はこの物差しの上の境目です
- 型はコマの大きさごとに持ちます。`mergeModel` は大きさの違う向きを受け取ると、`base` をそのまま返します
- 覚え直すかの判断 (当たらなければ覚え直す、前と重ならない所で覚えたなら持ち帰らない) は使う側が書きます。部品は `overlaps`・`mergeModel`・`Tracker.read` です
- 覚えた型の置き場と、書きかけを読ませない書き方 (隣に書いて差し替える) は使う側の仕事です
- 書き出しの形式 (`encodeModel`) は先頭 64 バイトのヘッダーと向きの和です。表は denpa の [docs/cm.md](https://github.com/danything/denpa/blob/main/docs/cm.md#覚えた型の形式) にあります。
  ヘッダーの数はリトルエンディアン、向きの和の float32 は端末のバイト順で書くので、リトルエンディアンの端末だけで読み書きします (ビッグエンディアンの端末では `encodeModel` が投げ、`decodeModel` が `null` を返す)
- `decodeModel` は、印が違う・切れている・コマや枠の大きさが 0・枠がコマからはみ出すものに `null` を返します。`encodeModel` は、枠の大きさが向きの和の大きさと違えば投げます (形式は枠の大きさを書かない)
- 形式を変えるときは印の数字を 1 桁で上げ (`denpa-logo2`)、新しいバージョンは前の形式も読みます。古いバージョンは新しい形式を読めません

### 対応する FFmpeg

- denpa のイメージの FFmpeg 9.1 で動かしています (docs/cm.md の実測は 9.0.2)。それより前のバージョンは確かめていません
- 使う機能が入ったバージョンは、`-fps_mode` が 5.1、`scdet` が 4.3、`metadata`・`ametadata` が 3.0 です (FFmpeg の Changelog と文書から)。これより前では動きません
- 要るフィルタは `scdet`・`metadata`・`silencedetect`・`ametadata`・`crop`・`scale`・`fps`・`split`・`vstack`・`format` です。どれも FFmpeg の標準のフィルタで、GPL の部品は要りません

## バージョン

[セマンティック バージョニング](https://semver.org/lang/ja/) に従います。互換のない変更 (モジュールや書き出している名前を消す・型や形式を変える) はメジャーバージョンを上げます。
3.0.0 はライセンスを MIT から MPL 2.0 に変えたのでメジャーを上げ、CM 検出も 3.0.0 で足しました。

CM 検出は次のように上げます。

| 変更                                                                                    | 上げるもの                                      |
| --------------------------------------------------------------------------------------- | ----------------------------------------------- |
| 公開の関数・型の形を変える・消す。`score` の範囲を変える                                | メジャー                                        |
| 決め方の点数・閾値を変える (同じ入力でも CM の区間が変わる)                             | マイナー。結果を固定したいときは exact で入れる |
| 覚えた型の書き出しの形式を変える (前の形式も読む。古いバージョンは新しい形式を読めない) | マイナー                                        |
| FFmpeg の出力の形式の変化に合わせて読み取りを直す・不具合を直す                         | パッチ                                          |

## ライセンス

[MPL 2.0](https://mozilla.org/MPL/2.0/) (Mozilla Public License 2.0)。各ファイルの先頭には告知を書かず、MPL 2.0 の Exhibit A が認める形で、
このディレクトリの [LICENSE](LICENSE) に置いています。このディレクトリの下のファイルは、どれも MPL 2.0 です。

2.7.1 までのバージョンは MIT で、そのバージョンは今も MIT のまま使えます。2.7.1 までに MIT で寄せられたコードも含むので、その著作権表示と許諾の表示を
[LICENSE](LICENSE) に残しています。MIT は別のライセンスで配り直すことを認めていて、条件は表示を残すことです。

字幕の表とデコードの方法は [libaribcaption](https://github.com/xqq/libaribcaption) (MIT)、
外字表の一部は [ariblib](https://github.com/youzaka/ariblib) (MIT)、
データ放送の通知の形式 (`bml-protocol`) は [web-bml](https://github.com/otya128/web-bml) (MIT)、
JIS X 0213 の表は [x0213.org](https://x0213.org/) の対応表 (自由に使ってよいと書かれたもの) から来ています。
著作権表示は [LICENSE](LICENSE) にあります。

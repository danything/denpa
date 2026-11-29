# denpa で作業する AI へ

文章 (docs・コメント・画面の文言・コミット・PR) は、次の決まりに従って書きます。

@docs/writing.md

## 作業の前に読むもの

触る所に合わせて、先に読んでください。`packages/arib/README.md` のほかは、どれも `docs/` にあります。

| 触る所                               | 読むもの                                                                                                                     |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| どこでも                             | [development.md](docs/development.md) (開発の進め方・テスト・リリース)、[architecture.md](docs/architecture.md) (構成と設計) |
| 画面 (components・routes・CSS)       | [design.md](docs/design.md) (見た目の決まり)、[screens.md](docs/screens.md) (画面)、[app.md](docs/app.md) (どこに何があるか) |
| 観る画面・プレイヤー                 | [player.md](docs/player.md)、[watch.md](docs/watch.md)                                                                       |
| ライブ・放送波の流し方               | [stream.md](docs/stream.md)、[stream-history.md](docs/stream-history.md) (なぜ今の形か)                                      |
| エージェント (agent/)                | [agent.md](docs/agent.md)、[tuners.md](docs/tuners.md) と各チューナーの `tuner-*.md`                                         |
| 録画・エンコード・置き場             | [encode.md](docs/encode.md)、[cm.md](docs/cm.md)、[logo.md](docs/logo.md)、[library.md](docs/library.md)                     |
| 放送を読む・CM 検出 (packages/arib/) | [packages/arib/README.md](packages/arib/README.md) (API・バージョン・ライセンス。MPL-2.0 で、denpa 本体と違う)               |
| サーバ・データ                       | [data.md](docs/data.md) (どこに何を持つか)、[config.md](docs/config.md) (環境変数)、[auth.md](docs/auth.md) (誰を通すか)     |
| 外から使う API                       | [api.md](docs/api.md)                                                                                                        |
| 引き継ぎ (EPGStation・EDCB)          | [migrate.md](docs/migrate.md)、[switch.md](docs/switch.md)                                                                   |
| 立てる手順                           | [install.md](docs/install.md) と `install-*.md`                                                                              |
| 借りているもの                       | [licenses.md](docs/licenses.md)                                                                                              |

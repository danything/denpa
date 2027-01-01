// denpa の様子と、それをメニューバーに出す文言。文言は Windows の通知領域のアプリ (tray/Denpa.Tray/Health.cs) とそろえる。

import Foundation

/// denpa の `GET /api/health` の答えのうち、メニューバーに出すもの。
/// 新しいバージョンがあるかは denpa が GitHub の releases/latest と見比べた結果 (src/lib/server/update.ts) をそのまま使い、ここでは比べない
public struct Health: Equatable, Sendable {
    public let version: String
    /// 新しいバージョン (`v2.31.0` の形)。無ければ nil
    public let latest: String?
    public let recording: Int
    public let encoding: Int

    public init(version: String, latest: String?, recording: Int, encoding: Int) {
        self.version = version
        self.latest = latest
        self.recording = recording
        self.encoding = encoding
    }

    /// 読む。`ok` が true でなければ nil (動いていないのと同じに扱う)。
    /// 足りない項目は無いものとして読む (古い denpa には `encoding` が無い)
    public static func parse(_ data: Data) -> Health? {
        guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let ok = root["ok"] as? NSNumber, CFGetTypeID(ok) == CFBooleanGetTypeID(), ok.boolValue
        else { return nil }
        let update = root["update"] as? [String: Any]
        return Health(
            version: root["version"] as? String ?? "?",
            latest: update?["version"] as? String,
            recording: count(root["recording"]),
            encoding: count(root["encoding"])
        )
    }

    private static func count(_ value: Any?) -> Int {
        guard let number = value as? NSNumber, CFGetTypeID(number) == CFNumberGetTypeID() else { return 0 }
        return number.intValue
    }
}

public enum Words {
    /// メニューの、denpa を起動する項目 (答えないときだけ)
    public static let startItem = "denpa を起動…"

    /// メニューの、denpa を止める項目
    public static let stopItem = "終了…"

    /// 止める前に確かめる文
    public static let askBeforeStop =
        "止めている間は、予約した録画も録れません。\n"
            + "録画中なら、録画が終わるまで待ってから止めます。エンコード中なら中断し、次に起動したときに最初からやり直します。\n\n"
            + "もう一度始めるときは、「アプリケーション」の「denpa」を開きます。Mac を再起動したときも始まります。\n\n"
            + "パスワードはターミナルで入力します。"

    /// メニューの、denpa を外す項目 (Mac だけ。Windows は設定の「インストールされているアプリ」から外す)
    public static let uninstallItem = "アンインストール…"

    /// 外す前に確かめる文
    public static let askBeforeUninstall =
        "録画中なら、録画が終わるまで待ってから外します。録画と設定は残ります。\nパスワードはターミナルで入力します。"

    /// メニューの先頭に出す 1 行 (選べない)。答えが無ければ、応答しないと出す
    public static func summary(_ health: Health?) -> String {
        guard let health else { return "denpa が応答しません" }
        var line = "denpa \(health.version)"
        if health.recording > 0 { line += "・録画中 \(health.recording) 本" }
        if health.encoding > 0 { line += "・エンコード中 \(health.encoding) 本" }
        return line
    }

    /// メニューの更新の項目
    public static func updateItem(_ latest: String) -> String {
        "\(latest) に更新…"
    }

    /// 更新を始める前に確かめる文。録画もエンコードもしていなければ nil (確かめずに始める)。
    /// 録画は止めない。install.sh が録画の終わりを待ってから入れ替える (mac_stop。本体は SIGTERM を受けると録画を待つ)。
    /// エンコードは待たずに止まり、起動し直したあとで最初からやり直しになる (encoder.ts の requeueOrphanedJobs) ので、そう言って選んでもらう
    public static func askBeforeUpdate(_ health: Health) -> String? {
        if health.recording == 0 && health.encoding == 0 { return nil }
        var text = ""
        if health.recording > 0 { text += "録画中です (\(health.recording) 本)。録画が終わるまで待ってから入れ替えます。\n" }
        if health.encoding > 0 { text += "エンコード中です (\(health.encoding) 本)。更新するとエンコードを中断し、更新のあとで最初からやり直します。\n" }
        return text + "\n更新しますか"
    }
}

public enum Installer {
    /// 更新に流すシェルスクリプト (Terminal で開く .command)。入れたときと同じ install.sh の 1 行 (docs/install-mac.md)。
    /// sudo のパスワードを聞き、録画を待つ間の表示と結果を Terminal に出す。ブラウザは開かない。
    /// 読み込まれたら自分を消す。失敗したら Enter を押すまで閉じない
    public static let command = script("""
        \(run) --no-open || {
          echo
          read -r -p '更新できませんでした。Enter で閉じます'
        }
        """)

    /// 外すのに流すシェルスクリプト。残したものの場所を読めるように、Enter を押すまで閉じない
    public static let uninstallCommand = script("""
        \(run) --uninstall || echo 'アンインストールできませんでした'
        echo
        read -r -p 'Enter で閉じます'
        """)

    /// 止めるのに流すシェルスクリプト
    public static let stopCommand = script("""
        \(run) --stop || {
          echo
          read -r -p '終了できませんでした。Enter で閉じます'
        }
        """)

    private static let run = "curl -fsSL https://raw.githubusercontent.com/danything/denpa/main/install.sh | sudo bash -s --"

    private static func script(_ body: String) -> String {
        """
        #!/bin/bash
        # denpa-tray が書いた (Terminal で開く)
        rm -f "$0"
        # install.sh を取得できなかったときも、失敗にする (sudo bash は空の入力を成功で終える)
        set -o pipefail
        \(body)

        """
    }
}

/// エージェントだけ入れたとき (install.sh --agent-only) の文言。denpa はこの Mac にいないので、エージェントが応答するかと、
/// 別の機械の denpa に登録するための URL を出す (docs/agent.md「登録用の URL を出す」)。Windows (tray/Denpa.Tray/Health.cs の AgentWords) とそろえる
public enum AgentWords {
    /// メニューの先頭に出す 1 行 (選べない)。組んだ denpa があるかは出さない (このアプリは組んだ相手の一覧を読めない)
    public static func summary(_ answering: Bool) -> String {
        answering ? "エージェントが応答しています" : "エージェントが応答しません"
    }

    /// メニューの、登録用の URL を出す項目
    public static let pairItem = "登録用の URL を表示…"

    public static let startItem = "エージェントを起動…"

    /// 止める前に確かめる文
    public static let askBeforeStop =
        "エージェントを止めます。止めている間は、この Mac のチューナーで視聴も録画もできません。\n"
            + "録画中なら、録画が終わるまで待ってから止めます。\n\n"
            + "もう一度始めるときは、「アプリケーション」の「denpa」を開きます。Mac を再起動したときも始まります。\n\n"
            + "パスワードはターミナルで入力します。"
}

/// 「終了…」で止めた denpa を起動する。メニューと denpa.app (denpa-open) が使う
public enum Starter {
    /// install.sh の AGENT_PLIST・SERVER_PLIST のラベル。本体はエージェントを使うので、エージェントが先
    public static let labels = ["io.github.danything.denpa-agent", "io.github.danything.denpa"]

    public static func plist(_ label: String) -> String { "/Library/LaunchDaemons/\(label).plist" }

    /// Terminal で開く .command。launchd に載っていないものだけを載せる (RunAtLoad で起きる)。install.sh は使わないので、
    /// インターネットに繋がっていなくてよい。本体を入れていれば、答えるのを待ってブラウザで開く
    public static let command = """
        #!/bin/bash
        # denpa を起動するために Terminal で開く
        rm -f "$0"
        fail() {
          echo "$1"
          read -r -p 'Enter で閉じます'
          exit 1
        }
        echo 'denpa を起動します。パスワードを聞かれたら、この Mac のパスワードを入れてください'
        for label in \(labels.joined(separator: " ")); do
          plist="\(plist("$label"))"
          [ -f "$plist" ] || continue
          launchctl print "system/$label" >/dev/null 2>&1 && continue
          sudo launchctl bootstrap system "$plist" || fail '起動できませんでした'
        done
        [ -f "\(plist(labels[1]))" ] || exit 0
        for _ in $(seq 60); do
          if curl -fs --max-time 5 -o /dev/null http://127.0.0.1:3000/api/health; then
            open http://localhost:3000
            exit 0
          fi
          sleep 2
        done
        fail 'denpa が応答しません。ログを見てください: /Library/Logs/denpa/denpa.log'

        """
}

public enum CommandFile {
    /// Terminal で開く .command を書き、その場所を返す。Terminal が開く種類のファイルなので、Terminal を操作する許可は要らない
    public static func write(_ name: String, _ text: String) throws -> URL {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(name)
        try text.write(to: file, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: file.path)
        return file
    }
}

public enum Pairing {
    /// エージェントのポート (install.sh の PORT と同じ)。応答を見るときに TLS で繋ぐ
    public static let port: UInt16 = 25252

    /// 登録用の URL と QR を出すシェルスクリプト (Terminal で開く .command)。`sudo denpa-agent --pair` を流す
    /// (合言葉の入ったファイルは root だけが読めるので)。`tunersFile` はエージェントの `TUNERS_FILE` (install.sh が渡す。
    /// 合言葉はその隣の tls/pair-token)。`--pair` は標準出力が端末のときだけ QR を描くので、出力はそのまま Terminal に出す。
    /// 読み込まれたら自分を消す。読み終えるまで閉じない
    public static func command(agent: String, tunersFile: String?) -> String {
        let environment = tunersFile.map { $0.isEmpty ? "" : "env TUNERS_FILE=\(quote($0)) " } ?? ""
        return """
            #!/bin/bash
            # denpa-tray が書いた (エージェントの登録用の URL を出すために Terminal で開く)
            rm -f "$0"
            sudo \(environment)\(quote(agent)) --pair
            echo
            echo 'denpa の設定の「受信」にある「エージェントを追加」に、この URL を貼るか QR を読ませてください。#pair= の後ろは合言葉なので、人に見せないでください'
            read -r -p 'Enter で閉じます'

            """
    }

    /// シェルの 1 語にする ('…' で囲み、中の ' は '\'' にする)
    static func quote(_ text: String) -> String {
        // Swift の "\'" は ' だけになるので、'\'' は生の文字列で書く
        "'" + text.replacingOccurrences(of: "'", with: #"'\''"#) + "'"
    }
}

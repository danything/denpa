// denpa.app の中身。アプリの一覧 (/Applications) から開くと、消えたメニューバーのアイコンを出し直し、
// denpa をブラウザで開いて、すぐ終わる。エージェントだけ入れた Mac (本体の LaunchDaemon が無い) では、アイコンだけを出し直す。
//
// アイコンは denpa-tray を直に起こさず、install.sh が載せた LaunchAgent から起こす (二重に出さない。install.sh が止められる)。
// ラベルと plist の場所は install.sh の TRAY_LABEL・TRAY_PLIST・SERVER_PLIST と同じ

import Foundation

@discardableResult
func run(_ tool: String, _ arguments: String...) -> Bool {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: tool)
    process.arguments = arguments
    do { try process.run() } catch { return false }
    process.waitUntilExit()
    return process.terminationStatus == 0
}

let domain = "gui/\(getuid())"
let label = "io.github.danything.denpa-tray"
// 載っていなければ (install.sh が起こせなかったとき) 載せる。載せれば RunAtLoad で起きる
if !run("/bin/launchctl", "kickstart", "\(domain)/\(label)") {
    run("/bin/launchctl", "bootstrap", domain, "/Library/LaunchAgents/\(label).plist")
}
if FileManager.default.fileExists(atPath: "/Library/LaunchDaemons/io.github.danything.denpa.plist") {
    run("/usr/bin/open", "http://localhost:3000")
}

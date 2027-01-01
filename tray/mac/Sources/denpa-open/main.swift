// denpa.app の中身。アプリの一覧 (/Applications) から開くと、消えたメニューバーのアイコンを出し直し、denpa をブラウザで開いて、すぐ終わる。
// 「終了…」で止めてあれば、起動するスクリプトを Terminal で開く (sudo が要る。本体が答えたら、そこからブラウザで開く)。
// エージェントだけ入れた Mac (本体の LaunchDaemon が無い) では、ブラウザは開かない。
//
// アイコンは denpa-tray を直に起こさず、install.sh が載せた LaunchAgent から起こす (二重に出さない。install.sh が止められる)。
// ラベルと plist の場所は install.sh の TRAY_LABEL・TRAY_PLIST と同じ

import DenpaTrayCore
import Foundation

@discardableResult
func run(_ tool: String, _ arguments: String...) -> Bool {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: tool)
    process.arguments = arguments
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    do { try process.run() } catch { return false }
    process.waitUntilExit()
    return process.terminationStatus == 0
}

let domain = "gui/\(getuid())"
let tray = "io.github.danything.denpa-tray"
// 載っていなければ (「終了…」のあとと、install.sh が起こせなかったとき) 載せる。載せれば RunAtLoad で起きる
if !run("/bin/launchctl", "kickstart", "\(domain)/\(tray)") {
    run("/bin/launchctl", "bootstrap", domain, "/Library/LaunchAgents/\(tray).plist")
}

let installed = Starter.labels.filter { FileManager.default.fileExists(atPath: Starter.plist($0)) }
if !installed.allSatisfy({ run("/bin/launchctl", "print", "system/\($0)") }) {
    if let file = try? CommandFile.write("denpa-start.command", Starter.command) { run("/usr/bin/open", file.path) }
} else if installed.contains(Starter.labels[1]) {
    run("/usr/bin/open", "http://localhost:3000")
}

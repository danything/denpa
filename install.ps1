# ---------------------------------------------------------------------------
# denpa を Windows (x64) に立てる。**管理者の PowerShell の 1 行で、ブラウザが開くところまで。**
#
#   irm https://raw.githubusercontent.com/danything/denpa/main/install.ps1 | iex
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/danything/denpa/main/install.ps1))) -Uninstall
#       引数を渡すときはこの書き方。-NoOpen (ブラウザを開かない) / -Uninstall (止めて外す。DB・設定・録画は残す) /
#       -Stop (止める。スタートメニューの「denpa」か PC の再起動でまた始まる) /
#       -AgentOnly (エージェントだけ。denpa 本体は別の機械で動かす。前に本体も入れていたら外し、DB と設定は残す。Remove-Server) /
#       -User <ユーザー> (本体のタスクをそのユーザーで動かす。パスワードを聞く。-User SYSTEM なら SYSTEM で動かす。Select-ServerUser)
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/danything/denpa/main/install.ps1))) -WinUsb
#       入れたあとで。挿さっているチューナーのドライバを WinUSB に替える (機材ごとに聞いてから。-Yes を足すと聞かずに替える。Invoke-WinUsb)
#
# **denpa 本体もエージェントも Windows の上でそのまま動かす** (コンテナは使わない)。本体は配布物の実行ファイル (bun build --compile) と ffmpeg で、
# エージェントは .NET の実行ファイル。どちらもタスク スケジューラの「起動したら起こす」タスクに載せるので、
# 誰もログインしていなくても録画でき、外から観られる。そのために管理者で流す。
# **エージェントは SYSTEM で、本体は初めて入れるときは流した人のユーザーで載せる** (パスワードを聞いて保存する。
# Enter だけなら SYSTEM。入力を受け付けない窓なら聞かずに SYSTEM。Select-ServerUser)。SYSTEM は NAS の共有に資格情報を持たない (Register-Server)。
# **上げ直しでは、タスクの実行ユーザーを書き戻さない。** -User か、前に決めたユーザーのまま残す (Register-Loop)。
# **Windows で使えるチューナーは IT930x の機材 (PX-MLT5・PX-Q3・PX-W3 系など) と Siano の機材 (PX-S1UD など) と Sony CECH-ZD1 J と PIXELA PIX-DT295 と Xbox One Digital TV Tuner (ケーブルだけ) と PX-W3U3 などの ASICEN 系 (試験的)**
# (DVB は無い)。**入れるときにはドライバを替えない。** WinUSB にするのは、人が -WinUsb を付けて流したときだけ
# (エージェントの zip に入っている libwdi の wdi-simple.exe で。Zadig でもよい。docs/install-windows.md)。
#
# もう一度流せば上げ直し。本体は**エージェントと同じリリースのバージョン**に揃える。
# 前のバージョン (本体を wslc のコンテナで動かしていた) からは、DB を写して移る (Move-FromWslc)。
#
# 置き場:
#   %ProgramFiles%\denpa\                 エージェントと通知領域のアイコン (bin\)・本体 (server\。実行ファイル・ffmpeg・フォント・デコーダ)・
#                                         エージェントを起こす denpa-agent.cmd・
#                                         Windows の設定から外すときの uninstall.ps1 (管理者しか書けない。SYSTEM で動かすものを、ほかの人に書き換えさせない)
#   %ProgramData%\denpa\                  DB (denpa.db) とその隣のもの (局ロゴ・鍵)・denpa.env (本体の環境変数。無いときだけ雛形を作る)・本体を起こす denpa.cmd。
#                                         SYSTEM と管理者 (本体のタスクをユーザーで動かすなら、そのユーザーも) だけが読み書きできる
#   ~/denpa (DENPA_HOME)                  エージェントの config/ (tls\pair-token は denpa とエージェントが組むときの合言葉。無いときだけ作る)・
#                                         ログ (denpa.log・denpa-agent.log)
#   ~/Videos/denpa/{recorded,library}     元の TS と出来上がった録画。出来上がった録画は設定の「録画」の「保存先」で別のドライブや NAS に変えられる
#
# 環境変数: DENPA_VERSION (v1.2.3 のように。既定は最新のリリース。CI はコミットを渡す)、DENPA_HOME、
# DENPA_AGENT_ZIP・DENPA_SERVER_ZIP (手元でビルドしたエージェント・本体の zip を絶対パスで。CI と開発用)
#
# Windows に最初から入っている PowerShell 5.1 で動くように書く (pwsh でも動く)。
# `irm | iex` は呼んだ人のセッションでそのまま走るので、exit は使わない (窓ごと閉じる)。
# ---------------------------------------------------------------------------
param([switch]$NoOpen, [switch]$Uninstall, [switch]$Stop, [switch]$AgentOnly, [switch]$WinUsb, [switch]$Yes, [string]$User)

# 入れ方の 1 行 (案内に出す)
$Installer = 'https://raw.githubusercontent.com/danything/denpa/main/install.ps1'
$WinUsbCommand = "& ([scriptblock]::Create((irm $Installer))) -WinUsb"

$Repo = 'danything/denpa'
$WebPort = 3000
$Url = "http://localhost:$WebPort"
$Prefix = Join-Path $env:ProgramFiles 'denpa'

# 前に入れたときの置き場。denpa-agent.cmd に書いた環境変数 $Name から末尾の $Tail を除いて返し、まだ入れていない・もう無いなら $Default。
# 入れた人と別の管理者で流すと (通知領域のアイコンの更新で UAC に別の管理者を入れたときなど)、$env:USERPROFILE は別の人のフォルダになる。
# そこへ置き直すと、設定と録画が見つからなくなり、エージェントの証明書も無いので録画中かを聞けない
function Get-InstalledDir([string]$Name, [string]$Tail, [string]$Default) {
    $cmd = "$Prefix\denpa-agent.cmd"
    if ([IO.File]::Exists($cmd) -and [IO.File]::ReadAllText($cmd) -match "(?m)^set `"$Name=(.+)$([regex]::Escape($Tail))`"\r?$") {
        $dir = $Matches[1].Replace('%%', '%')
        if ([IO.Directory]::Exists($dir)) { return $dir }
        Write-Host "==> 前の置き場 $dir が見つからないので、$Default を使います"
    }
    return $Default
}

$DenpaDir = if ($env:DENPA_HOME) { $env:DENPA_HOME } else { Get-InstalledDir 'TUNERS_FILE' '\config\tuners.json' (Join-Path $env:USERPROFILE 'denpa') }
$Data = Join-Path $env:ProgramData 'denpa'
# 前のバージョンの置き場 (ユーザーのフォルダの下。エージェントと wslc の本体を起こす denpa-start.ps1)。見つけたら移して消す
$OldPrefix = Join-Path $env:LOCALAPPDATA 'denpa-agent'
# 前のバージョンが px4d のソケットを置いていた場所 (Remove-Px4Runtime)
$Px4Runtime = 'C:\denpa-run'
$Media = Get-InstalledDir 'RAW_DIR' '\recorded' (Join-Path $env:USERPROFILE 'Videos\denpa')
$Log = Join-Path $DenpaDir 'denpa-agent.log'
$ServerLog = Join-Path $DenpaDir 'denpa.log'
$TaskName = 'denpa-agent'
$DenpaTask = 'denpa'
# 前のバージョンの本体が、次の録画の前にスリープから起こすために書いていたタスクとその XML。
# いまの本体はタスクを使わず、自分のプロセスの待機可能タイマーで起こす (src/lib/server/power.ts)。
# SYSTEM で動かすタスクは、ユーザーで動かす本体からは書き換えられないため。残っていると前の時刻で起こすので、入れるときと外すときに消す (Remove-WakeTask)
$WakeTask = 'denpa-wake'
$FirewallRule = 'denpa'
# 通知領域のアイコン (tray/Denpa.Tray)。エージェントと同じ zip に入っていて、サインインしたら HKLM の Run から起きる
$TrayExe = Join-Path $Prefix 'bin\denpa-tray.exe'
# libwdi の wdi-simple.exe (Zadig と同じ libwdi のコマンドラインのツール)。エージェントと同じ zip に入っていて、-WinUsb が使う
$WdiSimple = Join-Path $Prefix 'bin\libwdi\wdi-simple.exe'
$RunKey = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Run'
$RunName = 'denpa'
# スタートメニューの「denpa」(Register-Tray) と、Windows の設定の「インストールされているアプリ」に出す登録・そこから呼ばれるスクリプト (Register-App)
$StartMenu = Join-Path ([Environment]::GetFolderPath('CommonPrograms')) 'denpa.lnk'
$AppKey = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\denpa'
$UninstallScript = Join-Path $Prefix 'uninstall.ps1'
$Port = 25252
# 前のバージョンの wslc のコンテナとボリューム
$Container = 'denpa'
$Volume = 'denpa-data'
$Tar = Join-Path $env:SystemRoot 'System32\tar.exe'
$System = 'S-1-5-18'
$Administrators = 'S-1-5-32-544'
# 動く Windows の下限のビルド (Windows 10 1809 / Windows Server 2019。Invoke-Main)
$MinBuild = 17763

function Say([string]$Message) { Write-Host "==> $Message" -ForegroundColor Cyan }

# 取ってくる。PowerShell 5.1 の Invoke-WebRequest は遅い (進み具合の表示) ので、Windows 10 から入っている curl.exe で
# **時間の上限を付ける。** 繋がったまま止まる相手 (落ちかけのサイト) だと、付けなければいつまでも待つ。
# 時間切れも --retry が試し直す。上限は install.sh と同じ 10 分。
# $Missing は、サーバが 404 を返した (リリースにそのファイルが無い) ときの文
function Get-Url([string]$From, [string]$To, [string]$Missing) {
    $status = & curl.exe -fsSL --retry 3 --connect-timeout 20 --max-time 600 -w '%{http_code}' -o $To $From
    if ($LASTEXITCODE -ne 0 -and $status -eq '404' -and $Missing) { throw $Missing }
    if ($LASTEXITCODE -ne 0) { throw "ダウンロードできません: $From" }
}

function Assert-Hash([string]$Path, [string]$Expected) {
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash -ne $Expected.ToUpperInvariant()) {
        throw "$Path のハッシュが合いません (ダウンロード中に壊れた可能性があります。もう一度流してください)"
    }
}

# リリースのファイルと、同じリリースの .sha256 を取ってきて照らす
function Get-ReleaseFile([string]$Ref, [string]$Name, [string]$To, [string]$Missing) {
    Get-Url "https://github.com/$Repo/releases/download/$Ref/$Name" $To $Missing
    Get-Url "https://github.com/$Repo/releases/download/$Ref/$Name.sha256" "$To.sha256"
    Assert-Hash $To ((Get-Content -LiteralPath "$To.sha256" -Raw) -split '\s+')[0]
}

# 入れるバージョン。API を使わず、latest の転送先からタグを読む (install.sh と同じ)
function Get-Version {
    if ($env:DENPA_VERSION) { return $env:DENPA_VERSION }
    $tag = & curl.exe -fsLI --connect-timeout 20 --max-time 60 -o NUL -w '%{url_effective}' "https://github.com/$Repo/releases/latest"
    if ($LASTEXITCODE -ne 0) { throw '最新のリリースが分かりません' }
    return ($tag -split '/')[-1]
}

# ファイルは BOM 無しの UTF-8 で書く (PowerShell 5.1 の Set-Content は BOM を付ける)
function Write-Text([string]$Path, [string]$Text, [Text.Encoding]$Encoding = (New-Object Text.UTF8Encoding $false)) {
    [IO.File]::WriteAllText($Path, $Text, $Encoding)
}

function Test-Admin {
    $principal = New-Object Security.Principal.WindowsPrincipal ([Security.Principal.WindowsIdentity]::GetCurrent())
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# denpa とエージェントが組むときの合言葉 (32 バイトの乱数を base64url で。docs/agent.md)。
# **エージェント自身の置き場** (tuners.json の隣の tls\pair-token) に**一度だけ**作り、上げ直しても変えない。
# エージェントには環境変数で渡さず、そこから読ませる (手で denpa-agent --pair を流しても同じ URL が出るように)。
# denpa には TUNER_AGENT_URL の #pair= で同じものを渡す。エージェントが先に作っていればそれを使う
function Get-PairToken {
    $path = "$DenpaDir\config\tls\pair-token"
    if (Test-Path -LiteralPath $path) {
        $text = Get-Content -LiteralPath $path -Raw
        if ($text -and $text.Trim()) { return $text.Trim() }
    }
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $token = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $path) | Out-Null
    Write-Text $path $token
    return $token
}

# 動いているエージェントに $Exe の $Arg (--status・--stop) で聞く。API は組んだ denpa (クライアント証明書) にしか答えないので、
# エージェント自身の証明書で呼ぶコマンドに任せる。置き場とポートは .cmd と同じものを渡す。
# 標準出力を返す。終了コードは $LASTEXITCODE に、標準エラー (繋がらない・断られた理由) は $script:AgentCommandError に残る
function Invoke-AgentCommand([string]$Exe, [string]$Arg) {
    Use-Continue
    $saved = @($env:AGENT_PORT, $env:TUNERS_FILE)
    $env:AGENT_PORT = [string]$Port
    $env:TUNERS_FILE = "$DenpaDir\config\tuners.json"
    # エージェントは UTF-8 で出力する。PowerShell はコンソールの文字コードで読むので、読む間だけ UTF-8 にする。
    # コンソールが無いと書き換えられないことがある。そのときはそのまま読む
    $encoding = [Console]::OutputEncoding
    try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch { Write-Verbose "OutputEncoding: $_" }
    try {
        $lines = @(& $Exe $Arg 2>&1)
        $script:AgentCommandError = (@($lines | Where-Object { $_ -is [Management.Automation.ErrorRecord] } | ForEach-Object { $_.ToString() }) -join ' ').Trim()
        return ($lines | Where-Object { $_ -isnot [Management.Automation.ErrorRecord] } | Out-String)
    } finally {
        $env:AGENT_PORT = $saved[0]
        $env:TUNERS_FILE = $saved[1]
        try { [Console]::OutputEncoding = $encoding } catch { Write-Verbose "OutputEncoding: $_" }
    }
}

# エージェントのいまの様子 (/denpa/tuners の JSON。denpa-agent --status)。答えなければ $null
function Get-AgentStatus([string]$Exe) {
    if (-not (Test-Path -LiteralPath $Exe)) { return $null }
    $out = Invoke-AgentCommand $Exe '--status'
    if ($LASTEXITCODE -ne 0 -or -not $out -or -not $out.Trim()) { return $null }
    return $out.Trim()
}

# エージェントに止まるよう伝える (denpa-agent --stop)。エージェントは録画が終わるのを待ってから、機材を閉じて終了する。
# 受けたら $null、受けなければその理由を返す。前のバージョンのエージェントは --stop を受け付けない (404 を返す)
function Request-AgentStop([string]$Exe) {
    if (-not (Test-Path -LiteralPath $Exe)) { return "$Exe がありません" }
    Invoke-AgentCommand $Exe '--stop' | Out-Null
    if ($LASTEXITCODE -eq 0) { return $null }
    if ($script:AgentCommandError) { return $script:AgentCommandError }
    return "denpa-agent --stop の終了コード $LASTEXITCODE"
}

# 録画中か ($Exe の --status で聞く。答えなければ録画していないことにする)
function Test-Recording([string]$Exe) {
    $out = Get-AgentStatus $Exe
    if (-not $out) { return $false }
    try {
        $status = ConvertFrom-Json $out
        return [bool]($status.tuners | ForEach-Object { $_.users } | Where-Object { $_.use -match '^rec( |$)' })
    } catch {
        return $false
    }
}

# 置き場 ($Prefix と前のバージョンの置き場) から起きた $Names のプロセス (コマンドラインに置き場が入っているもの)。
# -Server を付けなければ、本体の .cmd (denpa.cmd) を動かしている cmd.exe・conhost.exe は入れない
function Get-DenpaProcess([string[]]$Names, [switch]$Server) {
    $shells = 'cmd.exe', 'conhost.exe'
    return @(Get-CimInstance Win32_Process | Where-Object {
            $_.Name -in $Names -and $_.CommandLine -and
            ($_.CommandLine.IndexOf("$Prefix\", [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
            $_.CommandLine.IndexOf("$OldPrefix\", [StringComparison]::OrdinalIgnoreCase) -ge 0) -and
            ($Server -or $_.Name -notin $shells -or $_.CommandLine.IndexOf('denpa-agent.cmd', [StringComparison]::OrdinalIgnoreCase) -ge 0)
        })
}

# .cmd ($Paths のどれか) を動かしている cmd.exe を落とす (.cmd が起こし直さないように)。落とすのは cmd.exe だけ
function Stop-Loop([string[]]$Paths) {
    foreach ($process in @(Get-CimInstance Win32_Process -Filter "Name = 'cmd.exe'")) {
        $line = [string]$process.CommandLine
        if (@($Paths | Where-Object { $line.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count -gt 0) {
            Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
        }
    }
}

# 止める。**録画中なら終わるまで待つ。**
# **エージェントには denpa-agent --stop で止まるよう伝え、自分で終了させる** (録画を待ち、PIX-DT295 などの機材に書いた設定を戻して閉じる)。
# 落とすと機材を閉じる処理が動かず、PIX-DT295 は前の実行が書いた設定が機材に残る。Windows には USB のポートの電源を入れ直す手が無く、
# 挿し直すまでカードを読めなかった。
# **エージェントのタスクは、伝えてエージェントが終了してから止める。** 先に止めると、CI の上げ直しで --stop が届かなかった
# (タスクを止めると、エージェントも一緒に終了するとみている)。.cmd は終了したエージェントを 5 秒後に起こし直す (Write-Loop) ので、
# 伝える前に .cmd の cmd.exe だけを落とす (エージェントは残る)。
# -Server なら、伝える前に本体のタスク・.cmd と本体 (bun・ffmpeg) を落とす (止まる途中のエージェントに、手元の denpa が録画を始めないように)。
# 伝えられない (前のバージョンのエージェントは --stop を受け付けず、404 を返す) か、録画が無くなってから 60 秒で終わらなければ、
# 置き場から起きたもの (前のバージョンの置き場のものも) を落とす。伝えられなかったときは、その理由を出す。
# 聞くのに使う denpa-agent は $Exe (上げ直すときは取ってきた新しいほう。古いものは --status・--stop を受け付けない)。
# -Server を付けなければエージェントだけ (-AgentOnly で本体を入れていないときと、-WinUsb のあと)。エンコードの途中なら、次に起きたときにやり直す。
# -KeepTray なら通知領域のアイコンは落とさない (ファイルを入れ替えない -WinUsb のあと。落とすと、次のサインインまで出ない)
function Stop-Denpa([string]$Exe, [switch]$Server, [switch]$KeepTray) {
    $tasks = @($TaskName)
    # 通知領域のアイコン (denpa-tray.exe) と ASICEN 系の機材の子プロセス (asicen\denpa-asicen.exe) もエージェントと同じ bin\ にあるので、入れ替える前に落とす。
    # siano-ts.exe と px4d.exe は前のバージョンのエージェントが起動していたもの (いまは置かない)
    $names = @('conhost.exe', 'cmd.exe', 'denpa-agent.exe', 'denpa-tray.exe', 'denpa-asicen.exe', 'siano-ts.exe', 'px4d.exe', 'px4ctl.exe')
    if ($KeepTray) { $names = @($names | Where-Object { $_ -ne 'denpa-tray.exe' }) }
    # bun.exe は前のバージョンの本体 (bun と server.js で動かしていた)
    $servers = @('denpa.exe', 'bun.exe', 'ffmpeg.exe', 'ffprobe.exe')
    if ($Server) {
        $tasks += $DenpaTask
        $names += $servers
    }
    $tasks = @($tasks | Where-Object { Get-ScheduledTask -TaskName $_ -ErrorAction SilentlyContinue })
    if ($tasks.Count -eq 0) { return }
    if (Test-Recording $Exe) {
        Say '録画中です。終わるまでここで待ちます (録画の途中で止めると、その録画は切れます)'
        while (Test-Recording $Exe) { Start-Sleep -Seconds 10 }
    }
    # 本体のタスクと denpa.cmd (置き場は $Prefix ではなく $Data) と本体を、エージェントに伝える前に止める
    if ($Server) {
        Stop-ScheduledTask -TaskName $DenpaTask -ErrorAction SilentlyContinue
        Stop-Loop @("$Data\denpa.cmd")
        Get-DenpaProcess $servers -Server | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    }
    $agentLoops = @("$Prefix\denpa-agent.cmd", "$OldPrefix\denpa-agent.cmd")
    Stop-Loop $agentLoops
    $agents = @(Get-DenpaProcess @('denpa-agent.exe') | ForEach-Object { $_.ProcessId })
    if ($agents.Count -gt 0) {
        $refused = Request-AgentStop $Exe
        if ($null -eq $refused) {
            Say 'エージェントに止まるよう伝えました。終了するのを待ちます'
            $until = (Get-Date).AddSeconds(60)
            $checked = [datetime]::MinValue
            $told = $false
            # 待つのは伝えたときにいたプロセスだけ。録画中かは 10 秒ごとに聞く
            while (@(Get-Process -Id $agents -ErrorAction SilentlyContinue).Count -gt 0) {
                if ((Get-Date) -ge $checked.AddSeconds(10)) {
                    $checked = Get-Date
                    if (Test-Recording $Exe) {
                        if (-not $told) { Say '録画中です。終わるまで待ちます'; $told = $true }
                        $until = (Get-Date).AddSeconds(60)
                    }
                }
                if ((Get-Date) -gt $until) {
                    Say 'エージェントが 60 秒たっても終了しないので、プロセスを終了させます'
                    break
                }
                Start-Sleep -Seconds 1
            }
        } else {
            Say "エージェントに止まるよう伝えられないので、プロセスを終了させます。理由: $refused"
        }
    } else {
        Say 'エージェントのプロセスが見当たらないので、止まるよう伝えずに進めます'
    }
    foreach ($task in $tasks) { Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue }
    for ($i = 0; $i -lt 30; $i++) {
        $left = @(Get-DenpaProcess $names -Server:$Server)
        if ($left.Count -eq 0) { return }
        $left | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Seconds 1
    }
    throw "denpa が止まりません ($Prefix の下のプロセスをタスク マネージャーで止めてから、もう一度流してください)"
}

# **stderr を捨てる外のコマンドの前に。** PowerShell 5.1 は、止める設定 (Stop) のまま 2>$null すると
# stderr の 1 行目で止まる。呼んだ関数の中だけ Continue にする (Set-Variable -Scope 1)
function Use-Continue { Set-Variable -Scope 1 -Name ErrorActionPreference -Value Continue }

function Test-Health {
    & curl.exe -fs --max-time 5 -o NUL "http://127.0.0.1:$WebPort/api/health"
    return $LASTEXITCODE -eq 0
}

# フォルダの持ち主と DACL を書く。Set-Acl は SACL まで書きにいって、2 回目から SeSecurityPrivilege が要ると断られるので、
# 持ち主と DACL だけを書く (PowerShell 5.1 は DirectoryInfo のメソッド、7 は拡張メソッド)。
# **フォルダがリンク (junction など) なら止める。** リンク先の持ち主と権限を書き換えてしまう。
# 許すのは $Sids (FullControl、下のフォルダとファイルにも継がせる) だけで、親からは継がない。
# 持ち主を SYSTEM にするのは .NET からはできない (SeRestorePrivilege が要る) ので、icacls に任せる
function Set-Owned([string]$Path, [string[]]$Sids, [string]$Owner) {
    if (-not (Test-Path -LiteralPath $Path)) { New-Item -ItemType Directory -Path $Path | Out-Null }
    if ((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "$Path がリンクになっています。中身を確かめて消してから、もう一度流してください"
    }
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($sid in $Sids) {
        $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule (New-Object Security.Principal.SecurityIdentifier $sid),
                'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
    }
    $info = Get-Item -LiteralPath $Path
    try {
        if ($info.PSObject.Methods['SetAccessControl']) { $info.SetAccessControl($acl) }
        else { [IO.FileSystemAclExtensions]::SetAccessControl($info, $acl) }
    } catch {
        throw "$Path の権限を整えられません ($($_.Exception.Message))"
    }
    & icacls.exe $Path /setowner "*$Owner" /q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "$Path の持ち主を変えられません (icacls /setowner)" }
}

# 本体の置き場 (%ProgramData%\denpa)。DB・鍵・denpa.env があるので、SYSTEM と管理者だけにする
# (既定の ProgramData は Users も読める)。**本体のタスクを別のユーザーで動かすなら、そのユーザー ($UserSid) も足す。**
# DB は実行ユーザーによらずここの 1 つで、足さないと、管理者でないユーザーの本体は denpa.cmd も DB も開けない
function Set-DataDir([string]$UserSid) {
    $sids = @($System, $Administrators)
    if ($UserSid) { $sids += $UserSid }
    Set-Owned $Data $sids $Administrators
}

# SYSTEM を指す名前か (タスクの UserId は 'SYSTEM'・'NT AUTHORITY\SYSTEM'・SID のどれでも返りうる)
function Test-SystemName([string]$Name) { return $Name -match '^([^\\]+\\)?SYSTEM$' -or $Name -eq $System }

# タスクを動かしているユーザー。SYSTEM か、タスクが無ければ空
function Get-TaskUser([string]$Name) {
    $task = Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
    if (-not $task) { return '' }
    $id = [string]$task.Principal.UserId
    if (-not $id -or (Test-SystemName $id)) { return '' }
    return $id
}

# ユーザーの SID。タスクの UserId が SID で返ったときは、そのまま返す (Test-SystemName と同じく、名前と SID のどちらも受ける)
function Get-UserSid([string]$Name) {
    if ($Name -match '^S-1-\d+(-\d+)+$') { return $Name }
    try {
        return (New-Object Security.Principal.NTAccount $Name).Translate([Security.Principal.SecurityIdentifier]).Value
    } catch {
        throw "ユーザー $Name が見つかりません (この PC のユーザーは「PC 名\名前」か「名前」で書きます)"
    }
}

# タスクのパスワードを聞く。タスクに保存し、誰もログインしていなくても、そのユーザーの資格情報で NAS に繋ぐ
# (パスワードを保存しないタスクはネットワークの共有に繋げない。S4U のタスクもネットワークの資格情報を持たない)
function Read-TaskPassword([string]$Prompt) { return Read-Host -Prompt $Prompt -AsSecureString }

# パスワードを聞ける窓か。サービスの中・入力がパイプ (CI・ほかのスクリプトから流す)・-NonInteractive では聞けない。
# irm | iex のパイプは irm から iex へで、入力はコンソールのままなので聞ける
function Test-Interactive {
    if (-not [Environment]::UserInteractive -or [Console]::IsInputRedirected) { return $false }
    return -not ([Environment]::GetCommandLineArgs() | Where-Object { $_ -match '^[-/]noni' })
}

# install.ps1 を流した人。**管理者として流すと、$env:USERNAME は昇格に使った管理者に替わることがある**ので、
# 同じセッションのエクスプローラーの持ち主 (サインインしている人) を取る。エクスプローラーが無ければ (SSH など) この窓のユーザー
function Get-LogonUser {
    $session = (Get-Process -Id $PID).SessionId
    $explorer = Get-CimInstance Win32_Process -Filter "Name = 'explorer.exe' AND SessionId = $session" -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($explorer) {
        $owner = Invoke-CimMethod -InputObject $explorer -MethodName GetOwner -ErrorAction SilentlyContinue
        if ($owner -and $owner.ReturnValue -eq 0 -and $owner.User) { return "$($owner.Domain)\$($owner.User)" }
    }
    return [Security.Principal.WindowsIdentity]::GetCurrent().Name
}

# 本体のタスクの実行ユーザーを決める。返すのは @{ Credential; AsSystem } (どちらも無ければ、いまのタスクのまま)。
# - -User があればそのユーザー (SYSTEM なら SYSTEM)。パスワードが入らなければ止める
# - **上げ直し (本体のタスクがある) なら聞かずにいまのまま。** SYSTEM で入れた人を、勝手にユーザーへ替えない
# - **初めて入れるなら、流した人 (Get-LogonUser) で載せる。** 録画を NAS やユーザーのフォルダに置け、NAS にはその人の資格情報で繋ぐ。
#   「ログオンしているかどうかにかかわらず実行」で載せるのでパスワードを聞く。Enter だけなら SYSTEM (パスワードを渡したくない人向け)
# - **入力を受け付けない窓 (Test-Interactive) なら聞かずに SYSTEM。** 無人で流す 1 行 (CI・配布の仕組み) を、
#   入力を待って止めないため。SYSTEM でもこの PC への録画はでき、あとで -User を付けて流せば替えられる
# 前のバージョン (wslc。denpa-start.ps1 が残っている) の本体のタスクはログオンのタスクで、外して載せ直すので初めてと同じに扱う。
# **パスワードはここでは確かめない。** 正しいかはタスクを登録するときに Windows が確かめ、違えば Register-Loop が止める
# (初めてなら止める前の本体は無く、流し直せばまた聞く)。ValidateCredentials は Microsoft アカウントにつないだユーザーなどで
# 正しいパスワードも断ることがあり、それで止めると入れられなくなるため
function Select-ServerUser([string]$User) {
    if ($User) {
        if (Test-SystemName $User) { return @{ AsSystem = $true } }
        Get-UserSid $User | Out-Null
        if (-not (Test-Interactive)) { throw "入力を受け付けない窓なので、$User のパスワードを聞けません。管理者の PowerShell の窓で流してください" }
        try { $password = Read-TaskPassword "$User の Windows のパスワード (タスクに保存します)" }
        catch { throw "この窓では $User のパスワードを聞けません。管理者の PowerShell の窓で流してください" }
        if (-not $password -or $password.Length -eq 0) { throw 'パスワードが入らなかったので、何も変えずに止めました' }
        return @{ Credential = New-Object Management.Automation.PSCredential ($User, $password) }
    }
    $old = Test-Path -LiteralPath (Join-Path $OldPrefix 'denpa-start.ps1')
    if ((Get-ScheduledTask -TaskName $DenpaTask -ErrorAction SilentlyContinue) -and -not $old) {
        if (-not (Get-TaskUser $DenpaTask)) { Say 'denpa 本体は SYSTEM で動かしたままにします (ユーザーで動かすときは -User <ユーザー> を付けて流す)' }
        return @{}
    }
    $me = Get-LogonUser
    if (-not $me -or (Test-SystemName $me)) { return @{ AsSystem = $true } }
    $later = "$me で動かすときは、管理者の PowerShell で -User $me を付けて流す"
    try { Get-UserSid $me | Out-Null } catch {
        Say "ユーザー $me が見つからないので、denpa 本体を SYSTEM で動かします ($later)"
        return @{ AsSystem = $true }
    }
    if (-not (Test-Interactive)) {
        Say "入力を受け付けない窓なので、パスワードを聞かずに denpa 本体を SYSTEM で動かします ($later)"
        return @{ AsSystem = $true }
    }
    Say "denpa 本体を $me で動かします。録画を NAS やユーザーのフォルダに置け、NAS には $me の資格情報で繋ぎます"
    Say 'SYSTEM で動かすならパスワードは要りませんが、NAS の共有には繋げません'
    # コンソールの無い窓では Read-Host が例外になる。入力を受け付けない窓と同じに扱う
    try { $password = Read-TaskPassword "$me の Windows のパスワード (PIN は使えません。タスクに保存します。Enter だけなら SYSTEM)" }
    catch { $password = $null }
    if (-not $password -or $password.Length -eq 0) {
        Say "パスワードが入らなかったので、denpa 本体を SYSTEM で動かします ($later)"
        return @{ AsSystem = $true }
    }
    return @{ Credential = New-Object Management.Automation.PSCredential ($me, $password) }
}

# $Path にユーザーの変更の権限を足す (ほかの権限はそのまま)。フォルダなら、中のフォルダとファイルにも継がせる
function Grant-Modify([string]$Path, [string]$Sid) {
    $grant = if (Test-Path -LiteralPath $Path -PathType Container) { "*${Sid}:(OI)(CI)M" } else { "*${Sid}:M" }
    & icacls.exe $Path /grant $grant /q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "$Path に権限を足せません (icacls /grant)" }
}

# 起こす .cmd を書く。**落ちたら 5 秒置いて起こし直す** (タスク スケジューラの「失敗したら再起動」は、終了コードでは効かない)。
# $Vars は .cmd が決める環境変数。$EnvFile があれば、**起こすたびに読み直し**、そのあとで $Vars を書く
# (ファイルに置き場や ffmpeg を書いても、こちらが勝つ。setlocal で毎回まっさらにするので、消した行も残らない)。
# ログはここで足していく。**パスに日本語が入りうる**ので、1 行目で cmd の文字コードを UTF-8 にしてから読ませる
# (そのままだとコンソールの文字コードで読み、それはユーザーの設定次第で決め打てない)
function Write-Loop([string]$Path, [Collections.Specialized.OrderedDictionary]$Vars, [string]$EnvFile, [string]$Dir, [string]$Command, [string]$LogFile) {
    $esc = { param([string]$Text) $Text.Replace('%', '%%') }
    $lines = @('@chcp 65001 >nul', '@echo off', 'rem Written by install.ps1 (denpa). Re-run the installer instead of editing this file.')
    if ($Dir) { $lines += "cd /d `"$(& $esc $Dir)`"" }
    $lines += ':loop', 'setlocal'
    if ($EnvFile) {
        $lines += "if exist `"$(& $esc $EnvFile)`" for /f `"usebackq eol=# tokens=1,* delims==`" %%a in (`"$(& $esc $EnvFile)`") do set `"%%a=%%b`""
    }
    foreach ($key in $Vars.Keys) { $lines += "set `"$key=$(& $esc ([string]$Vars[$key]))`"" }
    $lines += "$Command >> `"$(& $esc $LogFile)`" 2>&1", 'endlocal', 'ping -n 6 127.0.0.1 >nul', 'goto loop'
    Write-Text $Path (($lines -join "`r`n") + "`r`n")
}

# 起動したら起こすタスク (誰もログインしていなくても動く)。時間の上限は外す (既定は 3 日で止められる)。
# 優先度は普通にする (既定の 7 は「低い」で、CPU も I/O も後回しにされる)。
# **WinUSB の機材と PC/SC (カードリーダー) を、SYSTEM からもユーザーからも使えるかは、Windows の実機ではまだ確かめていない**
# (CI のランナーには機材が無い。docs/install-windows.md)。
# **実行ユーザー**: $Credential があればそのユーザーで、パスワードを保存して載せる (Select-ServerUser)。無ければ、
# **いまのタスクが SYSTEM 以外で動いていれば触らない** (人がタスク スケジューラで変えたユーザーを、上げ直しで SYSTEM に戻さない。
# 載せ直すにはそのユーザーのパスワードが要る。.cmd の場所は変わらないので、中身を書き直すだけで足りる)。
# エージェントのタスク (Register-Agent) も同じで、人が変えたユーザーのまま残す (-User が決めるのは本体のタスクだけ)。
# $AsSystem (-User SYSTEM) なら SYSTEM で載せ直す
function Register-Loop([string]$Name, [string]$Cmd, [string]$Description, [int]$Priority, [pscredential]$Credential, [switch]$AsSystem) {
    if (-not $Credential -and -not $AsSystem) {
        $kept = Get-TaskUser $Name
        if ($kept) {
            $back = if ($Name -eq $DenpaTask) { '-User SYSTEM を付けて流す' } else { 'タスク スケジューラで実行ユーザーを SYSTEM にする' }
            Say "タスク $Name は $kept で動かしたままにします (SYSTEM に戻すときは、$back)"
            return
        }
    }
    $action = New-ScheduledTaskAction -Execute "$env:WINDIR\System32\cmd.exe" -Argument "/d /c `"$Cmd`""
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -DontStopOnIdleEnd `
        -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
    $settings.Priority = $Priority
    if ($Credential) {
        try {
            Register-ScheduledTask -TaskName $Name -Action $action -Trigger $trigger -Settings $settings -RunLevel Highest `
                -User $Credential.UserName -Password $Credential.GetNetworkCredential().Password `
                -Description $Description -Force | Out-Null
        } catch {
            throw "タスク $Name を $($Credential.UserName) で登録できません ($($_.Exception.Message))。パスワードを確かめて、もう一度流してください (パスワードを入れずに SYSTEM で動かすなら -User SYSTEM を付ける)"
        }
        return
    }
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    Register-ScheduledTask -TaskName $Name -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
        -Description $Description -Force | Out-Null
}

# **前のバージョンは denpa 本体を wslc (WSL のコンテナ) で動かしていた。** コンテナを止め (録画中なら stop-timeout で
# 終わるまで待つ)、DB の入ったボリュームの中身を $Data へ写し、コンテナとログオン時のタスクと denpa-start.ps1 を外す。
# ボリュームは消さずに残す。denpa.env はこの PC のブラウザの送信元 (wslc が中継して 169.254.x.x に見えていた) を
# ループバックに書き換えて写す。移したあとはここに来ない (denpa-start.ps1 を消すので)。
# 途中で止まっても、流し直せば続きから (写した DB があれば写し直さない)
function Move-FromWslc {
    Use-Continue
    $start = Join-Path $OldPrefix 'denpa-start.ps1'
    if (-not (Test-Path -LiteralPath $start)) { return }
    $db = Join-Path $Data 'denpa.db'
    $ready = Get-Command wslc -ErrorAction SilentlyContinue
    if ($ready) {
        & wslc info *> $null
        $ready = $LASTEXITCODE -eq 0
    }
    if (-not $ready) {
        throw ("前のバージョンの DB が wslc のボリューム $Volume にあります。写すので、wslc を使えるようにしてから流し直してください " +
            '(PowerShell で wsl --update。写したあとは WSL は要りません)')
    }
    # ログオンしたときに、止めたコンテナをまた起こさないように
    Unregister-ScheduledTask -TaskName $DenpaTask -Confirm:$false -ErrorAction SilentlyContinue
    & wslc inspect $Container *> $null
    $exists = $LASTEXITCODE -eq 0
    if ($exists) {
        Say 'wslc の denpa を止めます (録画中なら終わるまで待ちます)'
        & wslc stop $Container
        if ($LASTEXITCODE -ne 0) { throw "wslc の denpa を止められません (wslc stop $Container)" }
    }
    if (-not (Test-Path -LiteralPath $db)) {
        Say "DB を wslc のボリューム $Volume から $Data へ写します"
        $work = Join-Path ([IO.Path]::GetTempPath()) "denpa-move-$([Guid]::NewGuid().ToString('N'))"
        New-Item -ItemType Directory -Force -Path $work | Out-Null
        try {
            & wslc run --rm -v "${Volume}:/d" -v "${work}:/o" alpine tar -C /d -cf /o/data.tar .
            if ($LASTEXITCODE -ne 0) { throw "wslc のボリューム $Volume を読めません" }
            Set-DataDir
            # denpa.db は一時フォルダに取り出し、最後に置き場へ移す。途中で止まって欠けた DB が残ると、流し直したときに写し終えたものとして使うため
            $stage = Join-Path $Data '.move'
            if (Test-Path -LiteralPath $stage) { Remove-Item -Recurse -Force -LiteralPath $stage -ErrorAction Stop }
            New-Item -ItemType Directory -Path $stage -ErrorAction Stop | Out-Null
            & $Tar -xf (Join-Path $work 'data.tar') -C $Data --exclude ./denpa.db
            if ($LASTEXITCODE -ne 0) { throw "$Data に書けません" }
            & $Tar -xf (Join-Path $work 'data.tar') -C $stage ./denpa.db
            if ($LASTEXITCODE -ne 0) { throw "denpa.db を取り出せません (wslc のボリューム $Volume に無いか、$Data に書けません)" }
            Move-Item -LiteralPath (Join-Path $stage 'denpa.db') -Destination $db -ErrorAction Stop
            Remove-Item -Recurse -Force -LiteralPath $stage -ErrorAction SilentlyContinue
        } finally {
            Remove-Item -Recurse -Force -LiteralPath $work -ErrorAction SilentlyContinue
        }
    }
    if ($exists) {
        & wslc rm $Container *> $null
        if ($LASTEXITCODE -ne 0) { throw "wslc の denpa を外せません (wslc rm $Container)" }
    }
    $oldEnv = Join-Path $DenpaDir 'denpa.env'
    $newEnv = Join-Path $Data 'denpa.env'
    if ((Test-Path -LiteralPath $oldEnv) -and -not (Test-Path -LiteralPath $newEnv)) {
        $text = [IO.File]::ReadAllText($oldEnv).Replace('169.254.0.0/16', '127.0.0.0/8,::1/128')
        Write-Text $newEnv $text
        Move-Item -Force -LiteralPath $oldEnv -Destination "$oldEnv.wslc"
        Say "denpa.env は $newEnv へ写しました (前のものは $oldEnv.wslc に退けてあります)"
    }
    Remove-Item -Force -LiteralPath $start
    Say "移しました。wslc のボリューム $Volume は残してあります (要らなければ wslc volume rm $Volume)"
}

# 挿さっている USB の機材を USB ID (vid:pid) で探す。複合デバイスの子 (MI_xx) は入らない
function Get-UsbPnp([string]$Usb) {
    $id = $Usb -split ':'
    try {
        return @(Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
                Where-Object { $_.InstanceId -match "^USB\\VID_$($id[0])&PID_$($id[1])\\" })
    } catch {
        return @()
    }
}

# エージェントが USB を直に持つ機材の USB ID と名前 (denpa-agent --usb-ids。機種の表はエージェントが持つ)。
# **wdi-simple.exe と同じバージョンのエージェントにだけ聞く。** それより前のエージェントは --usb-ids を読まずに
# サーバを起動して、終わらない
function Get-AgentUsbId {
    Use-Continue
    $exe = "$Prefix\bin\denpa-agent.exe"
    if (-not (Test-Path -LiteralPath $WdiSimple) -or -not (Test-Path -LiteralPath $exe)) { return @() }
    $json = & $exe --usb-ids 2>$null | Out-String
    if ($LASTEXITCODE -ne 0 -or -not $json.Trim()) { return @() }
    $list = ConvertFrom-Json $json
    return @($list | ForEach-Object { $_ })
}

# Windows でドライバが WinUSB でないと使えない機材の USB ID と名前。エージェントが USB を直に持つ機材 (Get-AgentUsbId。
# IT930x の機材と、PX-S1UD などの Siano の機材と、Xbox One Digital TV Tuner と、子プロセスが開く ASICEN 系の機材もここに入る)
function Get-WinUsbTarget {
    $targets = @()
    foreach ($entry in @(Get-AgentUsbId)) { $targets += [pscustomobject]@{ Usb = [string]$entry.usb; Name = [string]$entry.name } }
    return $targets
}

# $Targets のうち挿さっている機材と、いまのドライバ (Driver。入っていなければ空)
function Get-WinUsbDevice([object[]]$Targets) {
    foreach ($target in $Targets) {
        foreach ($pnp in @(Get-UsbPnp $target.Usb)) {
            [pscustomobject]@{ Usb = $target.Usb; Name = $target.Name; Driver = [string]$pnp.Service }
        }
    }
}

# エージェントが USB を直に持つ機材が挿さっていれば、ドライバが WinUSB かを見る。
# **ここでは替えない** (ほかのソフトで使っていた機材を、聞かずに使えなくしない)。替える 1 行を案内する (Invoke-WinUsb)
function Show-Tuner {
    $devices = @(Get-WinUsbDevice (Get-WinUsbTarget))
    foreach ($device in $devices) {
        if ($device.Driver -eq 'WinUSB') {
            Say "$($device.Name): WinUSB で使えます"
        } else {
            Say "$($device.Name): $(if ($device.Driver) { "ドライバが $($device.Driver) です" } else { 'ドライバが入っていません' })。WinUSB に替えると使えます"
        }
    }
    if (-not (Test-Path -LiteralPath $WdiSimple)) {
        Say 'チューナーのドライバは Zadig (https://zadig.akeo.ie) で WinUSB に替えます (docs/install-windows.md)'
        return
    }
    if ($devices.Count -eq 0) {
        Say 'WinUSB で使うチューナーは見当たりません'
    }
    Say 'チューナーを挿したあと、次の 1 行でドライバを WinUSB に替えられます (機材ごとに聞いてから替えます。docs/install-windows.md)'
    Say "  $WinUsbCommand"
}

# wdi-simple.exe で $Usb の機材のドライバを WinUSB に替え、終了コードを返す (0 が成功。ほかは libwdi のエラーの番号)。
# wdi-simple は INF と署名を $Work に作ってから入れる。INF に書く機材の名前は ASCII にする
function Invoke-WdiSimple([string]$Usb, [string]$Name, [string]$Work) {
    Use-Continue
    $id = $Usb -split ':'
    $label = if ($Name -match '^[\x20-\x7E]+$') { $Name } else { 'USB tuner' }
    & $WdiSimple --vid "0x$($id[0])" --pid "0x$($id[1])" --type 0 --name $label --dest $Work | ForEach-Object { Write-Host "    $_" }
    return $LASTEXITCODE
}

function Read-Answer([string]$Prompt) { return Read-Host $Prompt }

# ドライバを替えた機材をエージェントに見つけ直させる。録画中なら終わるまで待つ (Stop-Denpa)
function Restart-Agent {
    if (-not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) { return }
    Say 'エージェントを起動し直します'
    Stop-Denpa "$Prefix\bin\denpa-agent.exe" -KeepTray
    Start-ScheduledTask -TaskName $TaskName
}

# **挿さっているチューナーのドライバを WinUSB に替える** (-WinUsb)。対象は Get-WinUsbTarget の機材のうち、挿さっていて
# WinUSB になっていないものだけ。**機材ごとに、いまのドライバを見せて聞いてから替える** (TVTest などが使っているドライバを
# 置き換えるため)。-Yes を付けたときだけ聞かずに替える。同じ USB ID の機材が 2 台以上あれば、wdi-simple がまとめて替える。
# 替えるのは libwdi の wdi-simple.exe で、していることは Zadig と同じ (docs/install-windows.md)
function Invoke-WinUsb([switch]$Yes) {
    if (-not (Test-Path -LiteralPath "$Prefix\bin\denpa-agent.exe")) {
        throw "denpa が入っていません。入れてから、もう一度流してください (irm $Installer | iex)"
    }
    if (-not (Test-Path -LiteralPath $WdiSimple)) {
        throw ("入っている denpa に wdi-simple.exe がありません。新しいバージョンに上げてから (irm $Installer | iex)、もう一度流してください。" +
            '上げずに替えるときは Zadig (https://zadig.akeo.ie) を使います (docs/install-windows.md)')
    }
    $devices = @(Get-WinUsbDevice (Get-WinUsbTarget))
    if ($devices.Count -eq 0) {
        throw '対応しているチューナーが挿さっていません。挿してから、もう一度流してください (対応している機材は docs/install-windows.md)'
    }
    foreach ($device in $devices | Where-Object { $_.Driver -eq 'WinUSB' }) {
        Say "$($device.Name) ($($device.Usb)): WinUSB になっています"
    }
    $groups = @($devices | Where-Object { $_.Driver -ne 'WinUSB' } | Group-Object Usb)
    if ($groups.Count -eq 0) {
        Say 'ドライバを替える機材はありません'
        return
    }
    Say 'チューナーのドライバを WinUSB に替えます (libwdi の wdi-simple.exe。Zadig と同じ方法です)'
    Say '  - 替えた機材は、いまのドライバを使うソフト (TVTest など) からは使えなくなります'
    Say '  - libwdi がこの PC で自己署名の証明書を作り、Windows の証明書ストア (信頼されたルート証明機関と信頼された発行元) に入れます。秘密鍵は署名したあとで消します'
    Say '  - 元に戻すときは、デバイス マネージャーでその機材の「デバイスのアンインストール」を選び、ドライバーを削除するチェックボックスをオンにして外してから、機材を挿し直します'
    $work = Join-Path ([IO.Path]::GetTempPath()) "denpa-winusb-$([Guid]::NewGuid().ToString('N'))"
    $failed = @()
    $replaced = 0
    try {
        foreach ($group in $groups) {
            $device = $group.Group[0]
            $title = "$($device.Name) ($($device.Usb))"
            foreach ($one in $group.Group) {
                Say "${title}: $(if ($one.Driver) { "いまのドライバは $($one.Driver) です" } else { 'いまはドライバが入っていません' })"
            }
            if ($group.Count -gt 1) { Say "  同じ USB ID の機材が $($group.Count) 台挿さっています。まとめて替えます" }
            if (-not $Yes) {
                $answer = Read-Answer '    WinUSB に替えますか? [y/N]'
                if ($answer -notmatch '^\s*(y|yes)\s*$') {
                    Say "${title}: 替えませんでした"
                    continue
                }
            }
            $code = [int](Invoke-WdiSimple $device.Usb $device.Name (Join-Path $work $device.Usb.Replace(':', '-')))
            if ($code -eq 0) {
                $replaced++
                Say "${title}: WinUSB に替えました"
            } else {
                $failed += "$title (wdi-simple.exe の終了コード $code)"
                Say "${title}: 替えられませんでした (wdi-simple.exe の終了コード $code)"
            }
        }
    } finally {
        Remove-Item -Recurse -Force -LiteralPath $work -ErrorAction SilentlyContinue
    }
    if ($replaced -gt 0) { Restart-Agent }
    if ($failed.Count -gt 0) {
        throw ("ドライバを替えられなかった機材があります: $($failed -join '、')。機材を挿し直してから、もう一度流してください。" +
            'それでも替えられないときは Zadig (https://zadig.akeo.ie) で替えます (docs/install-windows.md)')
    }
}

# zip をまるごと $To (まだ無いフォルダ) に開く。Expand-Archive は 5.1 だとファイルの多い zip (本体は数千) で何分も掛かる
function Expand-Zip([string]$Path, [string]$To) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($Path, $To)
}

# 置くものを $Work\new に揃える。エージェント (bin) と、-AgentOnly でなければ本体 (server)。
# $Ref が空なら手元の zip (DENPA_AGENT_ZIP・DENPA_SERVER_ZIP)
function Get-Payload([string]$Ref, [string]$Work, [switch]$Server) {
    # --- エージェント本体 (GitHub のリリース。$Ref が空なら手元の zip) ---
    $agent = $env:DENPA_AGENT_ZIP
    if ($Ref) {
        $name = "denpa-agent-$($Ref -replace '^v', '')-windows-x64.zip"
        $agent = Join-Path $Work $name
        Say "denpa-agent $Ref"
        Get-ReleaseFile $Ref $name $agent "$Ref には Windows 用のエージェントがありません。Windows 用は v1.23.1 からなので、それより前のバージョンは Windows に入れられません"
    }
    Expand-Zip $agent "$Work\new\bin"

    # --- denpa 本体 (実行ファイル・ffmpeg・フォント・デコーダ)。エージェントと同じバージョン ---
    if ($Server) {
        $zip = $env:DENPA_SERVER_ZIP
        if (-not $zip) {
            $version = if ($Ref) { $Ref } else { Get-Version }
            # Register-Server が DENPA_VERSION に書く (取り直すと、その間に出たリリースと食い違う)
            $script:ServerVersion = $version
            $name = "denpa-$($version -replace '^v', '')-windows-x64.zip"
            $zip = Join-Path $Work $name
            Say "denpa $version"
            Get-ReleaseFile $version $name $zip "$version には Windows でそのまま動かす denpa 本体がありません。新しいバージョンを入れてください"
        }
        Expand-Zip $zip "$Work\new\server"
        # 前のバージョンの zip は bun.exe と app\server.js で動く (Register-Server)
        $run = if (Test-Path -LiteralPath "$Work\new\server\app\denpa.exe") { 'app\denpa.exe' } else { 'bun.exe', 'app\server.js' }
        foreach ($file in @($run) + 'ffmpeg\ffmpeg.exe') {
            if (-not (Test-Path -LiteralPath "$Work\new\server\$file")) { throw "denpa 本体の zip に $file が入っていません" }
        }
    }
    # ブラウザで落とした zip を手で渡されたときの「インターネットから来た」印を外す (SmartScreen に止められないように)
    Get-ChildItem -Recurse -File "$Work\new" | Unblock-File
}

# エージェントを起こす .cmd とタスク。環境変数はコンテナで既定にしている置き場を Windows の置き場に向け直すものだけ
# (合言葉は環境変数で渡さず、エージェントが tls\pair-token から読む。Get-PairToken)。Mac と違い AGENT_HOST は付けない。
# -AgentOnly と同じく全部のインターフェースで待ち受け、外から届かないようにするのはファイアウォール (docs/install-windows.md)
# **優先度は普通 (4) に。** 既定の 7 だと、本体のエンコードが CPU を使っている間にエージェントが USB を読みに行けず
# TS を落としうる (Mac の ProcessType Interactive と同じ理由)
function Register-Agent {
    $cmd = "$Prefix\denpa-agent.cmd"
    $vars = [ordered]@{
        AGENT_PORT = $Port; TUNERS_FILE = "$DenpaDir\config\tuners.json"; CHANNELS_FILE = "$DenpaDir\config\channels.json"
        RAW_DIR = "$Media\recorded"
    }
    Write-Loop $cmd $vars '' '' "`"$Prefix\bin\denpa-agent.exe`"" $Log
    Register-Loop $TaskName $cmd 'denpa のチューナーエージェント (install.ps1 が入れた)' 4
    Start-ScheduledTask -TaskName $TaskName

    Say 'エージェントを起動しました。応答を待ちます'
    for ($i = 0; $i -lt 15; $i++) {
        $tuners = Get-AgentStatus "$Prefix\bin\denpa-agent.exe"
        if ($tuners) {
            Write-Host $tuners
            return
        }
        Start-Sleep -Seconds 2
    }
    throw "エージェントが応答しません。ログを見てください: $Log"
}

# 前のバージョンの本体が書いていた起こすタスク ($WakeTask) とその XML を消す。無ければ何もしない
function Remove-WakeTask {
    Unregister-ScheduledTask -TaskName $WakeTask -Confirm:$false -ErrorAction SilentlyContinue
    $xml = Join-Path $Data 'wake-task.xml'
    if (Test-Path -LiteralPath $xml) { Remove-Item -Force -LiteralPath $xml }
}

# この PC に本体を入れてあるか。denpa.cmd は Register-Server が書き、Remove-Server が最後に消す
function Test-Server { return Test-Path -LiteralPath (Join-Path $Data 'denpa.cmd') }

# 本体のタスク・受信の規則・プログラムと、本体を起こす denpa.cmd を外す (-Uninstall と、本体を入れてあった PC の -AgentOnly)。
# DB と denpa.env は残す。denpa.cmd は最後に消す (途中で止まっても、流し直せば Test-Server が見つけて続きから外す)
function Remove-Server {
    Unregister-ScheduledTask -TaskName $DenpaTask -Confirm:$false -ErrorAction SilentlyContinue
    Remove-WakeTask
    Remove-NetFirewallRule -Name $FirewallRule -ErrorAction SilentlyContinue
    foreach ($path in (Join-Path $Prefix 'server'), (Join-Path $Data 'denpa.cmd')) {
        if (Test-Path -LiteralPath $path) { Remove-Item -Recurse -Force -LiteralPath $path }
    }
}

# denpa 本体を起こす .cmd とタスク。**置き場・ffmpeg・エージェントの宛先はここで決め、denpa.env より勝たせる**
# (denpa.env は手で直すところで、そこに書いても SYSTEM で動かすものは変えられない)。
# エージェントは同じ PC なので 127.0.0.1 で繋ぐ (denpa は組んだときの証明書そのもので確かめるので、名前は見ない)。
# ログはエージェントの隣 (~/denpa/denpa.log)。ポートは LAN のプライベートとドメインのネットワークにだけ開ける。
# **SYSTEM で動かすと、NAS の共有には繋げない** (SMB ではこの PC のコンピューターのアカウントとして繋ぎ、ユーザーの資格情報を持たない)。
# 本体をユーザーで動かすなら ($Credential。Select-ServerUser)、そのユーザーに置き場とログの権限を足す。-User を付けずに上げ直したら、
# いまのタスクのユーザーに足し直す (Set-DataDir は毎回 ACL を書き直すので)
function Register-Server([string]$Ref, [string]$Token, [pscredential]$Credential, [switch]$AsSystem) {
    # 実行ユーザーによらず消す。いまの本体はタスクを書かないので、SYSTEM とユーザーを行き来しても付け直す権限は無い
    Remove-WakeTask
    $runAs = if ($Credential) { $Credential.UserName } elseif ($AsSystem) { '' } else { Get-TaskUser $DenpaTask }
    $sid = if ($runAs) { Get-UserSid $runAs } else { '' }
    Set-DataDir $sid
    if ($sid) {
        if (-not (Test-Path -LiteralPath $ServerLog)) { New-Item -ItemType File -Path $ServerLog | Out-Null }
        # 置き場がリンク (前のバージョンの手順で NAS へ向けた mklink /D) なら触らない。リンク先の権限は NAS の側で決める。
        # 設定の「保存先」で選んだ場所 (library.json) の権限も触らない (docs/install-windows.md)
        foreach ($path in "$Media\recorded", "$Media\library", $ServerLog) {
            if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
            Grant-Modify $path $sid
        }
    }
    # 本体の環境変数。**手で書き足すのはここ** (上げ直しても触らない。最後も改行で終える)
    $envFile = Join-Path $Data 'denpa.env'
    if (-not (Test-Path -LiteralPath $envFile)) {
        Write-Text $envFile ((@(
                '# denpa 本体の環境変数 (docs/config.md)。install.ps1 は無いときだけ作り、あとは触らない。',
                '# 直したら、install.ps1 を流し直すか Windows を再起動する。置き場・ffmpeg・エージェントの宛先は install.ps1 が決めるので、書いても効かない',
                'TZ=Asia/Tokyo',
                '# 誰を通すか (docs/auth.md)。127.0.0.0/8 と ::1 はこの PC のブラウザ',
                'TRUSTED_NETWORKS=127.0.0.0/8,::1/128,192.168.0.0/16,10.0.0.0/8'
            ) -join "`n") + "`n")
    }
    $version = $Ref -replace '^v', ''
    $server = "$Prefix\server"
    $vars = [ordered]@{
        NODE_ENV = 'production'
        DENPA_VERSION = $(if ($version -match '^\d+\.\d+\.\d+$') { "v$version" } else { 'dev' })
        DENPA_DB = "$Data\denpa.db"
        RAW_DIR = "$Media\recorded"
        ENCODED_DIR = "$Media\library"
        FFMPEG = "$server\ffmpeg\ffmpeg.exe"
        FFPROBE = "$server\ffmpeg\ffprobe.exe"
        MPEG2_DIR = "$server\mpeg2"
        FONT_DIR = "$server\font"
        TUNER_AGENT_URL = "https://127.0.0.1:$Port#pair=$Token"
        PORT = $WebPort
    }
    # 合言葉 (TUNER_AGENT_URL の #pair=) が入るので、SYSTEM と管理者だけが読める $Data に置く (Program Files はだれでも読める)
    $cmd = "$Data\denpa.cmd"
    $run = if (Test-Path -LiteralPath "$server\app\denpa.exe") { "`"$server\app\denpa.exe`"" } else { "`"$server\bun.exe`" server.js" }
    Write-Loop $cmd $vars $envFile "$server\app" $run $ServerLog
    # 優先度は普通 (6)。エンコードの ffmpeg は denpa が自分でいちばん低くする (src/lib/server/stream.ts の lowerPriority)
    Register-Loop $DenpaTask $cmd 'denpa 本体 (install.ps1 が入れた)' 6 -Credential $Credential -AsSystem:$AsSystem

    Remove-NetFirewallRule -Name $FirewallRule -ErrorAction SilentlyContinue
    New-NetFirewallRule -Name $FirewallRule -DisplayName 'denpa' -Description 'denpa の画面 (install.ps1 が足した)' `
        -Direction Inbound -Protocol TCP -LocalPort $WebPort -Profile Domain, Private -Action Allow | Out-Null

    Start-ScheduledTask -TaskName $DenpaTask
    Say 'denpa の応答を待ちます'
    for ($i = 0; $i -lt 90; $i++) {
        if (Test-Health) {
            Say "起動しました: $Url (LAN のほかの機器からは http://$($env:COMPUTERNAME):$WebPort)"
            Say 'LAN のほかの機器から開けないときは、Windows の設定でこの PC のネットワークを「プライベート」にしてください'
            return
        }
        Start-Sleep -Seconds 2
    }
    throw "denpa が応答しません。ログを見てください: $ServerLog"
}

# 登録用の URL を出す。エージェントの --pair は、標準出力が端末なら URL の下に QR を描く (docs/agent.md「登録用の URL を出す」)。
# 出力を横取りしないよう Start-Process -NoNewWindow で起こす (& で呼ぶと関数の出力として受け取り、端末ではなくなる)。
# 起こせなければ、合言葉から URL を組んで出す
function Show-PairUrl([string]$Token) {
    $saved = $env:TUNERS_FILE
    try {
        $env:TUNERS_FILE = "$DenpaDir\config\tuners.json"
        $pair = Start-Process -FilePath "$Prefix\bin\denpa-agent.exe" -ArgumentList '--pair' -NoNewWindow -Wait -PassThru
        if ($pair.ExitCode -eq 0) { return }
    } catch {
        Say "denpa-agent --pair を起こせませんでした: $_"
    } finally {
        $env:TUNERS_FILE = $saved
    }
    Say "  https://$($env:COMPUTERNAME):$Port#pair=$Token"
}

# 通知領域のアイコン (denpa-tray.exe)。**サインインしたら起きる**ように HKLM の Run に載せる (誰がサインインしても出る)。
# 出すのは本体の様子と新しいバージョンで、更新はメニューから人が選んだときにこの install.ps1 を流す (docs/install-windows.md)。
# -AgentOnly では引数 --agent-only とエージェントの TUNERS_FILE を渡す。出すのはエージェントが応答するかと、
# 登録用の URL と QR (メニューから人が選んだときに管理者の PowerShell で denpa-agent --pair を流す)。
# いまサインインしている人にはここで起こす。管理者の窓から起こすと管理者で動いてしまうので、エクスプローラーに起こさせる
# (ブラウザを開くのと同じ)。エクスプローラーは引数を渡せないので、-AgentOnly では引数を書いたスタートメニューの「denpa」を開かせる (エージェントはもう動いている)。
# スタートメニューの「denpa」は --open を足して起こす (止めた denpa を起動し、ブラウザで開き、消えたアイコンを出し直す)。
# この窓のセッションにエクスプローラーがいなければ (CI など) 起こさず、次のサインインを待つ。
# zip に入っていなければ (手元で組んだ DENPA_AGENT_ZIP など) 載せない
function Register-Tray([switch]$AgentOnly) {
    if (-not (Test-Path -LiteralPath $TrayExe)) { return }
    $arguments = if ($AgentOnly) { "--agent-only `"$DenpaDir\config\tuners.json`"" } else { '' }
    New-ItemProperty -Path $RunKey -Name $RunName -Value ("`"$TrayExe`" $arguments".TrimEnd()) -PropertyType String -Force | Out-Null
    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($StartMenu)
    $shortcut.TargetPath = $TrayExe
    # 前のバージョンの denpa-tray.exe は --open を知らず、--agent-only は先頭でしか読まない
    $shortcut.Arguments = "$arguments --open".TrimStart()
    $shortcut.Save()
    $session = (Get-Process -Id $PID).SessionId
    if (Get-Process explorer -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $session }) {
        Start-Process "$env:WINDIR\explorer.exe" "`"$(if ($AgentOnly) { $StartMenu } else { $TrayExe })`""
    }
}

# Windows の設定の「インストールされているアプリ」に出す。そこの「アンインストール」は uninstall.ps1 を**昇格せずに**呼ぶので、
# uninstall.ps1 が自分で UAC を通し、外すときと同じ install.ps1 の 1 行を流す。窓は Enter を押すまで閉じない (残したものの場所を読めるように)。
# PowerShell 5.1 は BOM の無いファイルを ANSI で読むので、BOM を付けて書く。
# キーは作り直す (-Force は前の値を消す)。手元で組んだ zip ($Ref が空) ならバージョンは出さない
function Register-App([string]$Ref) {
    Write-Text $UninstallScript @"
# Windows の設定の「インストールされているアプリ」から denpa を外す (install.ps1 の Register-App が書く)
`$ErrorActionPreference = 'Stop'
`$principal = New-Object Security.Principal.WindowsPrincipal ([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not `$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    # UAC で断られたら何もしない
    try { Start-Process powershell.exe -Verb RunAs -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File "{0}"' -f `$PSCommandPath) } catch { }
    return
}
try {
    & ([scriptblock]::Create((Invoke-RestMethod $Installer))) -Uninstall
} catch {
    Write-Host `$_ -ForegroundColor Red
    Write-Host 'アンインストールできませんでした'
}
Read-Host 'Enter で閉じます'
"@ (New-Object Text.UTF8Encoding $true)
    New-Item -Path $AppKey -Force | Out-Null
    $values = @{
        DisplayName = 'denpa'
        Publisher = 'danything'
        DisplayIcon = $TrayExe
        InstallLocation = $Prefix
        URLInfoAbout = "https://github.com/$Repo"
        UninstallString = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$UninstallScript`""
    }
    if ($Ref) { $values.DisplayVersion = $Ref -replace '^v', '' }
    foreach ($name in $values.Keys) { New-ItemProperty -Path $AppKey -Name $name -Value $values[$name] -PropertyType String -Force | Out-Null }
    foreach ($name in 'NoModify', 'NoRepair') { New-ItemProperty -Path $AppKey -Name $name -Value 1 -PropertyType DWord -Force | Out-Null }
}

# 前のバージョンが作った px4d のソケットの置き場を消す。リンクならリンクだけを消す (中までたどって、リンク先を消さない)
function Remove-Px4Runtime {
    if (-not (Test-Path -LiteralPath $Px4Runtime)) { return }
    $runtime = Get-Item -LiteralPath $Px4Runtime -Force
    if ($runtime.Attributes -band [IO.FileAttributes]::ReparsePoint) { $runtime.Delete() }
    else { Remove-Item -Recurse -Force -LiteralPath $Px4Runtime }
}

function Install-Denpa([string]$Ref, [string]$Token, [switch]$AgentOnly, [pscredential]$Credential, [switch]$AsSystem) {
    $work = Join-Path ([IO.Path]::GetTempPath()) "denpa-install-$([Guid]::NewGuid().ToString('N'))"
    New-Item -ItemType Directory -Force -Path "$work\new" | Out-Null
    $parts = @('bin')
    if (-not $AgentOnly) { $parts += 'server' }
    try {
        Get-Payload $Ref $work -Server:(-not $AgentOnly)
        # 前のバージョン (wslc) の本体を止めて DB を写す。古いエージェントが動いている間に (コンテナの録画を待つ)
        if (-not $AgentOnly) { Move-FromWslc }

        # --- 入れ替える。**揃ってから止める** (取ってこられなかったら、動いているものに触らない) ---
        # -AgentOnly でも、前に本体を入れていたら止める (あとで Remove-Server が外す)
        Stop-Denpa "$work\new\bin\denpa-agent.exe" -Server:(-not $AgentOnly -or (Test-Server))
        foreach ($dir in $Prefix, "$DenpaDir\config", "$Media\recorded", "$Media\library") {
            New-Item -ItemType Directory -Force -Path $dir | Out-Null
        }
        foreach ($part in $parts) {
            if (Test-Path -LiteralPath "$Prefix\$part") { Remove-Item -Recurse -Force -LiteralPath "$Prefix\$part" }
            # 移さずに写す。同じドライブの中で移したファイルには元のフォルダ (一時フォルダ) の権限が残り、
            # 流した人が昇格せずに動かすプログラムからも、SYSTEM で動かすものを書き換えられるため。写せば Program Files の権限を継ぐ
            Copy-Item -Recurse -LiteralPath "$work\new\$part" -Destination "$Prefix\$part"
        }
        # 前のバージョンが置いていた siano-userland と px4-userland (いまは Siano と IT930x の機材をエージェントが USB で直に動かすので要らない)
        foreach ($part in 'siano-userland', 'px4-userland') {
            if (Test-Path -LiteralPath "$Prefix\$part") { Remove-Item -Recurse -Force -LiteralPath "$Prefix\$part" }
        }
        Remove-Px4Runtime
    } finally {
        Remove-Item -Recurse -Force -LiteralPath $work -ErrorAction SilentlyContinue
    }
    # 前のバージョンの置き場 (エージェントと denpa-start.ps1)。中身は止めて入れ替えたので消す。
    # -AgentOnly で wslc の本体がまだ残っているときは denpa-start.ps1 を残す (本体を入れるときに DB を写す目印。Move-FromWslc)
    if (Test-Path -LiteralPath $OldPrefix) {
        if ($AgentOnly -and (Test-Path -LiteralPath "$OldPrefix\denpa-start.ps1")) {
            foreach ($part in 'bin', 'px4-userland', 'siano-userland', 'denpa-agent.cmd') {
                if (Test-Path -LiteralPath "$OldPrefix\$part") { Remove-Item -Recurse -Force -LiteralPath "$OldPrefix\$part" }
            }
        } else {
            Remove-Item -Recurse -Force -LiteralPath $OldPrefix
        }
    }
    # 前のバージョンのエージェントのタスクは、流した人のユーザーで $OldPrefix の denpa-agent.cmd を指している。
    # 残すと Register-Loop が、人が実行ユーザーを変えたタスクとみなして載せ直さない
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task -and "$($task.Actions.Arguments)".IndexOf("$OldPrefix\", [StringComparison]::OrdinalIgnoreCase) -ge 0) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    }

    # この先で失敗しても、Windows の設定から外せるように先に載せる
    Register-App $Ref
    Register-Agent
    if ($AgentOnly) {
        if (Test-Server) {
            Remove-Server
            Say "この PC の denpa 本体は外しました。DB と denpa.env は $Data に残してあります"
        }
    } else {
        Register-Server $(if ($env:DENPA_SERVER_ZIP) { $Ref } else { $script:ServerVersion }) $Token -Credential $Credential -AsSystem:$AsSystem
    }
    Register-Tray -AgentOnly:$AgentOnly
}

function Invoke-Main([switch]$NoOpen, [switch]$Uninstall, [switch]$Stop, [switch]$AgentOnly, [switch]$WinUsb, [switch]$Yes, [string]$User) {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'

    # チューナーのドライバを WinUSB に替えるだけ (入れてあるものには触らない。Invoke-WinUsb)
    if ($WinUsb) {
        if (-not (Test-Admin)) {
            throw '管理者の PowerShell で流してください (スタートボタンを右クリックして「ターミナル (管理者)」)。ドライバを替えるには管理者の権限が必要です'
        }
        Invoke-WinUsb -Yes:$Yes
        return
    }

    if (-not (Test-Admin)) {
        throw '管理者の PowerShell で流してください (スタートボタンを右クリックして「ターミナル (管理者)」)。denpa とエージェントを、ログインしなくても動くタスクに載せるためです'
    }

    # **Windows 10 1809 / Windows Server 2019 (ビルド 17763) より前では動かない。** 本体の bun がそれより前の Windows を受けず、
    # ダウンロードと展開に使う curl.exe と tar.exe も 1803 / Server 2019 から。Server 2016 (14393) では curl.exe が無く、
    # 「最新のリリースが分かりません」で止まっていた。外すだけ (-Uninstall) なら使わないので止めない
    $build = [int](Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').CurrentBuildNumber
    if (-not $Uninstall -and $build -lt $MinBuild) {
        throw "この Windows (ビルド $build) では動きません。Windows 10 1809 / Windows Server 2019 (ビルド $MinBuild) 以降が必要です"
    }

    if ($Stop) {
        if (-not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) { throw 'denpa が入っていません' }
        Stop-Denpa "$Prefix\bin\denpa-agent.exe" -Server:(Test-Server)
        Say '止めました。始めるときは、スタートメニューの「denpa」を開いてください。PC を再起動したときも始まります'
        return
    }

    if ($Uninstall) {
        # **録画中なら終わるまで待つ** (Stop-Denpa。前のバージョンの wslc のコンテナは stop-timeout)
        if ((Test-Path -LiteralPath "$OldPrefix\denpa-start.ps1") -and (Get-Command wslc -ErrorAction SilentlyContinue)) {
            Use-Continue
            & wslc stop $Container *> $null
            & wslc rm $Container *> $null
            $ErrorActionPreference = 'Stop'
            Say "前のバージョンの DB は wslc のボリュームに残してあります (要らなければ wslc volume rm $Volume)"
        }
        $exe = "$Prefix\bin\denpa-agent.exe"
        if (-not (Test-Path -LiteralPath $exe)) { $exe = "$OldPrefix\bin\denpa-agent.exe" }
        Stop-Denpa $exe -Server
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
        Remove-Server
        Remove-ItemProperty -Path $RunKey -Name $RunName -ErrorAction SilentlyContinue
        # スタートメニューから起こされたアイコンが残っていると bin\ を消せない。Stop-Denpa は、タスクが無ければ (前に途中で失敗したとき) 落とさない
        if (Test-Path -LiteralPath $StartMenu) { Remove-Item -Force -LiteralPath $StartMenu }
        Get-DenpaProcess @('denpa-tray.exe') | ForEach-Object {
            Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
            Wait-Process -Id $_.ProcessId -Timeout 10 -ErrorAction SilentlyContinue
        }
        # 設定の登録は、途中で失敗してもやり直せるように最後に消す
        foreach ($entry in $Prefix, $OldPrefix, $AppKey) {
            if (Test-Path -LiteralPath $entry) { Remove-Item -Recurse -Force -LiteralPath $entry }
        }
        Remove-Px4Runtime
        Say '外しました。残してあるもの (要らなければ手で消してください):'
        Say "  DB と denpa.env $Data / エージェントの設定とログ $DenpaDir / 録画 $Media"
        return
    }

    if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { throw '対応しているのは x64 の Windows だけです (エージェントの配布物が x64 用だけです)' }

    # 本体のタスクの実行ユーザー (Select-ServerUser)。**止める前に**ユーザーを確かめてパスワードを聞く (間違えても、動いているものに触らない)
    if ($User -and $AgentOnly) { throw '-User は denpa 本体のタスクの実行ユーザーを決めます。-AgentOnly とは一緒に使えません' }
    $runAs = if ($AgentOnly) { @{} } else { Select-ServerUser $User }
    $credential = $runAs.Credential
    $asSystem = [bool]$runAs.AsSystem

    $ref = if ($env:DENPA_AGENT_ZIP) { '' } else { Get-Version }
    # エージェントを起こす前に置いておく (無ければエージェントが自分で作り、そちらと食い違わないように)
    $token = Get-PairToken
    Install-Denpa $ref $token -AgentOnly:$AgentOnly -Credential $credential -AsSystem:$asSystem
    Show-Tuner
    if ($AgentOnly) {
        Say 'エージェントだけ入れました。denpa の設定の「受信」にある「エージェントを追加」に、次の URL を貼るか QR を読ませてください (#pair= の後ろは合言葉。人に見せない)。'
        Say '後から出すときは、通知領域のアイコンの「登録用の URL を表示…」を選んでください'
        Show-PairUrl $token
        Say "(LAN から繋ぐなら、Windows ファイアウォールでポート $Port への受信を許してください)"
        return
    }
    # 外へ繋ぐことを、入れるときに見せる (README の「Code signing policy」の Privacy。SignPath Foundation の条件)
    Say 'denpa は起動したときと 1 時間ごとに、新しいバージョンを確かめるために GitHub に繋ぎます。GitHub に見えるのは、この PC の IP と denpa のバージョンです'
    Say 'ほかに外へ繋ぐものは https://github.com/danything/denpa#privacy にあります'
    # 管理者の窓から開くとブラウザまで管理者で動くので、エクスプローラーに開かせる (ログインしている人のブラウザで開く)
    if (-not $NoOpen) { Start-Process "$env:WINDIR\explorer.exe" $Url }
}

Invoke-Main -NoOpen:$NoOpen -Uninstall:$Uninstall -Stop:$Stop -AgentOnly:$AgentOnly -WinUsb:$WinUsb -Yes:$Yes -User $User

param([string]$Installer = (Join-Path $PSScriptRoot '../install.ps1'))

# install.ps1 の本体のタスクの実行ユーザー (Register-Server・Register-Loop・-User) を、偽のタスク スケジューラと偽の icacls で流す。
# 入れずに関数だけを取り出して動かすので、Linux の pwsh でも流せる (test.yml の install-linux)。
# 見ること: 初めて入れると流した人で載せる (Enter だけか、入力を受け付けない窓なら SYSTEM) / 上げ直しでは聞かずに、
# SYSTEM のタスクは SYSTEM のまま、人が変えた実行ユーザーのタスクは載せ直さず、
# そのユーザーに %ProgramData%\denpa と置き場とログの権限を足し直す / -User ならそのユーザーとパスワードで載せる /
# -User SYSTEM で SYSTEM に戻す / エージェントのタスクも、人が変えた実行ユーザーのまま残す /
# 前のバージョンの本体が書いていた起こすタスク (denpa-wake) と XML を、実行ユーザーをどちらへ替えても消す /
# 本体を入れてあった PC に -AgentOnly で流すと、本体を止めて外し、DB と denpa.env は残す (Install-Denpa・Remove-Server) /
# プログラムは一時フォルダから移さずに写す (Install-Denpa) /
# 前のバージョンの置き場を指すエージェントのタスクは、SYSTEM で載せ直す (Install-Denpa) /
# ダウンロードの失敗は、リリースにファイルが無いのか、回線か、ハッシュの違いかで文を分ける (Get-ReleaseFile) /
# 別の管理者で流しても、前に入れたときの置き場を使う (Get-InstalledDir)
$ErrorActionPreference = 'Stop'
$tokens = $null
$parseErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseInput(
    [IO.File]::ReadAllText((Resolve-Path $Installer)), [ref]$tokens, [ref]$parseErrors)
if ($parseErrors) { throw ($parseErrors | Out-String) }
foreach ($name in 'Say', 'Write-Text', 'Write-Loop', 'Set-DataDir', 'Test-SystemName', 'Get-InstalledDir', 'Get-TaskUser', 'Grant-Modify', 'Register-Loop', 'Remove-WakeTask', 'Register-Server', 'Select-ServerUser', 'Test-Server', 'Remove-Server', 'Install-Denpa', 'Get-Url', 'Assert-Hash', 'Get-ReleaseFile') {
    $definition = $ast.Find({ param($node)
            $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name
        }, $true)
    if (-not $definition) { throw "Missing function: $name" }
    . ([scriptblock]::Create($definition.Extent.Text))
}

$System = 'S-1-5-18'
$Administrators = 'S-1-5-32-544'
$TaskName = 'denpa-agent'
$DenpaTask = 'denpa'
$FirewallRule = 'denpa'
$WakeTask = 'denpa-wake'
$Port = 25252
$WebPort = 3000
$Url = 'http://localhost:3000'
$Prefix = 'C:\Program Files\denpa'
$Sids = @{ 'PC\alice' = 'S-1-5-21-1-1001'; 'PC\bob' = 'S-1-5-21-1-1002' }

# 偽のタスク スケジューラ。$tasks はタスクの名前 → 実行ユーザー、$arguments はタスクの名前 → 起動するコマンドの引数
function Get-ScheduledTask {
    [CmdletBinding()]
    param([string]$TaskName)
    if (-not $script:tasks.ContainsKey($TaskName)) { return $null }
    return [pscustomobject]@{
        Principal = [pscustomobject]@{ UserId = $script:tasks[$TaskName] }
        Actions   = [pscustomobject]@{ Arguments = $script:arguments[$TaskName] }
    }
}
function Register-ScheduledTask {
    [CmdletBinding()]
    param([string]$TaskName, $Action, $Trigger, $Principal, $Settings, [string]$Description, [switch]$Force,
        [string]$RunLevel, [string]$User, [string]$Password)
    $runAs = if ($User) { $User } else { $Principal.UserId }
    $script:registered += , @($TaskName, $runAs, $Password)
    $script:tasks[$TaskName] = $runAs
}
function New-ScheduledTaskAction { [CmdletBinding()] param([string]$Execute, [string]$Argument) return 'action' }
function New-ScheduledTaskTrigger { [CmdletBinding()] param([switch]$AtStartup) return 'trigger' }
function New-ScheduledTaskPrincipal {
    [CmdletBinding()]
    param([string]$UserId, [string]$LogonType, [string]$RunLevel)
    return [pscustomobject]@{ UserId = $UserId }
}
function New-ScheduledTaskSettingsSet {
    [CmdletBinding()]
    param([switch]$AllowStartIfOnBatteries, [switch]$DontStopIfGoingOnBatteries, [switch]$DontStopOnIdleEnd, $ExecutionTimeLimit, [string]$MultipleInstances)
    return [pscustomobject]@{ Priority = 7 }
}
function Start-ScheduledTask { [CmdletBinding()] param([string]$TaskName) }
function Unregister-ScheduledTask {
    [CmdletBinding()]
    param([string]$TaskName, [switch]$Confirm)
    $script:tasks.Remove($TaskName)
}
function Remove-NetFirewallRule { [CmdletBinding()] param([string]$Name) $script:closed += , $Name }
function New-NetFirewallRule { [CmdletBinding()] param($Name, $DisplayName, $Description, $Direction, $Protocol, $LocalPort, $Profile, $Action) }
function Test-Health { return $true }
# 権限を書く代わりに、誰に許したかを控える
function Set-Owned([string]$Path, [string[]]$Sids, [string]$Owner) {
    New-Item -ItemType Directory -Force -Path $Path | Out-Null
    $script:owned = $Sids
}
function Get-UserSid([string]$Name) {
    if (-not $Sids.ContainsKey($Name)) { throw "no user $Name" }
    return $Sids[$Name]
}
function icacls.exe {
    $script:grants += , @($args[0], $args[2])
    $global:LASTEXITCODE = 0
}

$root = Join-Path ([IO.Path]::GetTempPath()) "denpa-task-user-test-$([Guid]::NewGuid().ToString('N'))"
function Set-Case([hashtable]$Tasks) {
    $script:case = Join-Path $root ([Guid]::NewGuid().ToString('N'))
    $script:Data = Join-Path $case 'data'
    $script:Media = Join-Path $case 'media'
    $script:DenpaDir = Join-Path $case 'home'
    $script:ServerLog = Join-Path $DenpaDir 'denpa.log'
    New-Item -ItemType Directory -Force -Path "$Media\recorded", "$Media\library", $DenpaDir | Out-Null
    $script:tasks = $Tasks
    $script:arguments = @{}
    $script:registered = @()
    $script:grants = @()
    $script:owned = @()
}
$credential = New-Object Management.Automation.PSCredential ('PC\alice', (ConvertTo-SecureString 'secret' -AsPlainText -Force))

foreach ($name in 'SYSTEM', 'NT AUTHORITY\SYSTEM', 'S-1-5-18') {
    if (-not (Test-SystemName $name)) { throw "Test-SystemName: $name is SYSTEM" }
}
if (Test-SystemName 'PC\alice') { throw 'Test-SystemName: PC\alice is not SYSTEM' }
Write-Host 'PASS: SYSTEM names'

# 初めて入れて、ユーザーを決めなかった (SYSTEM): SYSTEM で載せ、置き場は SYSTEM と管理者だけ
Set-Case @{}
Register-Server 'v1.0.0' 'token'
if ($registered.Count -ne 1 -or $registered[0][1] -ne 'SYSTEM') { throw "fresh: wrong registration: $($registered | Out-String)" }
if (($owned -join ',') -ne "$System,$Administrators") { throw "fresh: wrong data ACL: $owned" }
if ($grants.Count -ne 0) { throw 'fresh: should not grant anyone' }
# install.ps1 は Windows の区切り (\) で書く。Linux の .NET はそれを名前の一部として「data\denpa.cmd」を作り、
# PowerShell のパスは \ を / に読み替えるので、.NET で確かめる
if (-not [IO.File]::Exists("$Data\denpa.cmd")) { throw 'fresh: denpa.cmd not written' }
Write-Host 'PASS: fresh install without a user runs as SYSTEM'

# 上げ直し、人がタスク スケジューラで alice に変えていた: 載せ直さず (SYSTEM に戻さない)、alice に権限を足し直す
Set-Case @{ denpa = 'PC\alice' }
Register-Server 'v1.0.1' 'token'
if ($registered.Count -ne 0) { throw "update: task re-registered: $($registered | Out-String)" }
if ($tasks['denpa'] -ne 'PC\alice') { throw "update: task user changed to $($tasks['denpa'])" }
if (($owned -join ',') -ne "$System,$Administrators,S-1-5-21-1-1001") { throw "update: wrong data ACL: $owned" }
$granted = ($grants | ForEach-Object { "$(($_[0] -split '[\\/]')[-1])=$($_[1])" }) -join ','
if ($granted -ne 'recorded=*S-1-5-21-1-1001:(OI)(CI)M,library=*S-1-5-21-1-1001:(OI)(CI)M,denpa.log=*S-1-5-21-1-1001:M') { throw "update: wrong grants: $granted" }
Write-Host 'PASS: update keeps the task user and grants it again'

# -User: そのユーザーとパスワードで載せる
Set-Case @{ denpa = 'SYSTEM' }
Register-Server 'v1.0.1' 'token' -Credential $credential
if ($registered.Count -ne 1 -or $registered[0][1] -ne 'PC\alice' -or $registered[0][2] -ne 'secret') { throw "-User: wrong registration: $($registered | Out-String)" }
if (($owned -join ',') -ne "$System,$Administrators,S-1-5-21-1-1001") { throw "-User: wrong data ACL: $owned" }
if ($grants.Count -ne 3) { throw "-User: wrong grants: $($grants | Out-String)" }
Write-Host 'PASS: -User registers the task with that user'

# -User SYSTEM: alice から SYSTEM に戻し、alice の権限は書き足さない
Set-Case @{ denpa = 'PC\alice' }
Register-Server 'v1.0.1' 'token' -AsSystem
if ($registered.Count -ne 1 -or $registered[0][1] -ne 'SYSTEM') { throw "-User SYSTEM: wrong registration: $($registered | Out-String)" }
if (($owned -join ',') -ne "$System,$Administrators") { throw "-User SYSTEM: wrong data ACL: $owned" }
if ($grants.Count -ne 0) { throw '-User SYSTEM: should not grant anyone' }
Write-Host 'PASS: -User SYSTEM goes back to SYSTEM'

# エージェントのタスク: 人が変えた実行ユーザーなら載せ直さない。SYSTEM なら載せ直す
Set-Case @{ 'denpa-agent' = 'PC\bob' }
Register-Loop 'denpa-agent' 'C:\denpa-agent.cmd' 'agent' 4
if ($registered.Count -ne 0) { throw 'agent: task re-registered' }
Set-Case @{ 'denpa-agent' = 'NT AUTHORITY\SYSTEM' }
Register-Loop 'denpa-agent' 'C:\denpa-agent.cmd' 'agent' 4
if ($registered.Count -ne 1 -or $registered[0][1] -ne 'SYSTEM') { throw "agent: wrong registration: $($registered | Out-String)" }
Write-Host 'PASS: agent task keeps its user'

# 前に入れたときの置き場: 入れてある denpa-agent.cmd から読む (% は %% で書いてある)。まだ入れていない・末尾が違う・もう無いときは既定の場所
Set-Case @{}
$Prefix = Join-Path $case 'prefix'
if ((Get-InstalledDir 'RAW_DIR' '\recorded' 'C:\default') -ne 'C:\default') { throw 'installed dir without an agent' }
$config, $video = (Join-Path $case '100%'), (Join-Path $case 'video')
New-Item -ItemType Directory -Force -Path $Prefix, $config, $video | Out-Null
Write-Loop "$Prefix\denpa-agent.cmd" ([ordered]@{ AGENT_PORT = '25252'; TUNERS_FILE = "$config\config\tuners.json"; RAW_DIR = "$video\recorded" }) '' '' 'agent' 'agent.log'
$dirs = (Get-InstalledDir 'TUNERS_FILE' '\config\tuners.json' 'C:\default'), (Get-InstalledDir 'RAW_DIR' '\recorded' 'C:\default'), (Get-InstalledDir 'RAW_DIR' '\other' 'C:\default')
if (($dirs -join '|') -ne "$config|$video|C:\default") { throw "installed dirs: $($dirs -join '|')" }
Remove-Item -LiteralPath $video
if ((Get-InstalledDir 'RAW_DIR' '\recorded' 'C:\default') -ne 'C:\default') { throw 'a missing installed dir must fall back' }
$Prefix = 'C:\Program Files\denpa'
Write-Host 'PASS: reinstalling keeps the directories of the first install'

# 前のバージョンの本体が SYSTEM で書いていた起こすタスク (denpa-wake) と XML: 初めて・上げ直し・SYSTEM からユーザー・ユーザーから SYSTEM の
# どれでも消す (いまの本体はタスクを書かず、自分のプロセスのタイマーで起こすので、実行ユーザーに合わせて付け直す権限は無い)
$cases = @(
    @{ Name = 'fresh'; Tasks = @{}; Credential = $null; AsSystem = $false; User = 'SYSTEM' },
    @{ Name = 'keep SYSTEM'; Tasks = @{ denpa = 'SYSTEM' }; Credential = $null; AsSystem = $false; User = 'SYSTEM' },
    @{ Name = 'keep user'; Tasks = @{ denpa = 'PC\alice' }; Credential = $null; AsSystem = $false; User = 'PC\alice' },
    @{ Name = 'SYSTEM to user'; Tasks = @{ denpa = 'SYSTEM' }; Credential = $credential; AsSystem = $false; User = 'PC\alice' },
    @{ Name = 'user to SYSTEM'; Tasks = @{ denpa = 'PC\alice' }; Credential = $null; AsSystem = $true; User = 'SYSTEM' }
)
foreach ($c in $cases) {
    $seed = $c.Tasks.Clone()
    $seed['denpa-wake'] = 'SYSTEM'
    Set-Case $seed
    New-Item -ItemType Directory -Force -Path $Data | Out-Null
    # Remove-WakeTask と同じく Join-Path で組む (Linux では \ が名前の一部になる)
    $xml = Join-Path $Data 'wake-task.xml'
    [IO.File]::WriteAllText($xml, 'old')
    Register-Server 'v1.0.1' 'token' -Credential $c.Credential -AsSystem:$c.AsSystem
    if ($tasks.ContainsKey('denpa-wake')) { throw "$($c.Name): denpa-wake left" }
    if ([IO.File]::Exists($xml)) { throw "$($c.Name): wake-task.xml left" }
    if ($tasks['denpa'] -ne $c.User) { throw "$($c.Name): task user is $($tasks['denpa'])" }
}
Write-Host 'PASS: the old wake task is removed whichever user runs the server'

# 実行ユーザーを決める (Select-ServerUser)。流した人・入力を受け付ける窓か・入れたパスワードは偽物で決める
$OldPrefix = Join-Path $root 'old'
function Get-LogonUser { return $script:logonUser }
function Test-Interactive { return $script:interactive }
function Read-TaskPassword([string]$Prompt) {
    $script:asked += , $Prompt
    if (-not $script:typed) { return New-Object Security.SecureString }
    return ConvertTo-SecureString $script:typed -AsPlainText -Force
}
function Say([string]$Message) { $script:said += , $Message }
function Set-Who([string]$LogonUser, [bool]$Interactive, [string]$Typed) {
    $script:logonUser = $LogonUser
    $script:interactive = $Interactive
    $script:typed = $Typed
    $script:asked = @()
    $script:said = @()
}

# 初めて入れる: 流した人で、入れたパスワードとともに載せ、その人に置き場の権限を足す
Set-Case @{}
Set-Who 'PC\alice' $true 'secret'
$runAs = Select-ServerUser ''
if ($asked.Count -ne 1 -or -not $runAs.Credential -or $runAs.Credential.UserName -ne 'PC\alice') { throw "default: wrong choice: $($runAs | Out-String)" }
Register-Server 'v1.0.0' 'token' -Credential $runAs.Credential -AsSystem:([bool]$runAs.AsSystem)
if ($registered.Count -ne 1 -or $registered[0][1] -ne 'PC\alice' -or $registered[0][2] -ne 'secret') { throw "default: wrong registration: $($registered | Out-String)" }
if (($owned -join ',') -ne "$System,$Administrators,S-1-5-21-1-1001") { throw "default: wrong data ACL: $owned" }
Write-Host 'PASS: fresh install runs as the user who ran it'

# 初めて入れる、Enter だけ: SYSTEM で載せ、あとで -User で替えられることを出す
Set-Case @{}
Set-Who 'PC\alice' $true ''
$runAs = Select-ServerUser ''
if (-not $runAs.AsSystem -or $runAs.Credential) { throw "empty password: wrong choice: $($runAs | Out-String)" }
if (-not ($said | Where-Object { $_ -like '*-User PC\alice *' })) { throw "empty password: no hint: $said" }
Register-Server 'v1.0.0' 'token' -AsSystem
if ($registered.Count -ne 1 -or $registered[0][1] -ne 'SYSTEM') { throw "empty password: wrong registration: $($registered | Out-String)" }
Write-Host 'PASS: an empty password falls back to SYSTEM'

# 初めて入れる、入力を受け付けない窓: 聞かずに SYSTEM。あとで -User で替えられることを出す
Set-Case @{}
Set-Who 'PC\alice' $false 'secret'
$runAs = Select-ServerUser ''
if ($asked.Count -ne 0) { throw 'non-interactive: asked for a password' }
if (-not $runAs.AsSystem) { throw "non-interactive: wrong choice: $($runAs | Out-String)" }
if (-not ($said | Where-Object { $_ -like '*-User PC\alice *' })) { throw "non-interactive: no hint: $said" }
Write-Host 'PASS: a non-interactive run installs as SYSTEM without asking'

# 流した人が見つからない (SID が引けない) か SYSTEM なら、聞かずに SYSTEM
Set-Case @{}
Set-Who 'PC\carol' $true 'secret'
$runAs = Select-ServerUser ''
if ($asked.Count -ne 0 -or -not $runAs.AsSystem) { throw "unknown user: wrong choice: $($runAs | Out-String)" }
Set-Who 'NT AUTHORITY\SYSTEM' $true 'secret'
$runAs = Select-ServerUser ''
if ($asked.Count -ne 0 -or -not $runAs.AsSystem) { throw "run as SYSTEM: wrong choice: $($runAs | Out-String)" }
Write-Host 'PASS: an unknown or SYSTEM user installs as SYSTEM'

# 上げ直し、SYSTEM で入れていた: 聞かずに SYSTEM のまま
Set-Case @{ denpa = 'NT AUTHORITY\SYSTEM' }
Set-Who 'PC\alice' $true 'secret'
$runAs = Select-ServerUser ''
if ($asked.Count -ne 0 -or $runAs.Credential -or $runAs.AsSystem) { throw "update SYSTEM: wrong choice: $($runAs | Out-String)" }
Register-Server 'v1.0.1' 'token'
if ($registered.Count -ne 1 -or $registered[0][1] -ne 'SYSTEM') { throw "update SYSTEM: wrong registration: $($registered | Out-String)" }
if ($grants.Count -ne 0) { throw 'update SYSTEM: should not grant anyone' }
Write-Host 'PASS: update keeps SYSTEM without asking'

# 上げ直し、ユーザーで入れていた: 聞かずにそのまま (載せ直さない)
Set-Case @{ denpa = 'PC\bob' }
Set-Who 'PC\alice' $true 'secret'
$runAs = Select-ServerUser ''
if ($asked.Count -ne 0 -or $runAs.Credential -or $runAs.AsSystem) { throw "update user: wrong choice: $($runAs | Out-String)" }
Register-Server 'v1.0.1' 'token'
if ($registered.Count -ne 0 -or $tasks['denpa'] -ne 'PC\bob') { throw "update user: task changed: $($registered | Out-String)" }
Write-Host 'PASS: update keeps the user without asking'

# 前のバージョン (wslc) の本体のタスクがあっても、初めてと同じに聞く
Set-Case @{ denpa = 'PC\alice' }
New-Item -ItemType Directory -Force -Path $OldPrefix | Out-Null
New-Item -ItemType File -Force -Path (Join-Path $OldPrefix 'denpa-start.ps1') | Out-Null
Set-Who 'PC\alice' $true 'secret'
$runAs = Select-ServerUser ''
if ($asked.Count -ne 1 -or $runAs.Credential.UserName -ne 'PC\alice') { throw "from wslc: wrong choice: $($runAs | Out-String)" }
Remove-Item -Recurse -Force -LiteralPath $OldPrefix
Write-Host 'PASS: moving from wslc asks like a fresh install'

# -User: 上げ直しでもそのユーザーのパスワードを聞く。-User SYSTEM は聞かない。入力を受け付けない窓では止める
Set-Case @{ denpa = 'NT AUTHORITY\SYSTEM' }
Set-Who 'PC\alice' $true 'secret'
$runAs = Select-ServerUser 'PC\bob'
if ($asked.Count -ne 1 -or $runAs.Credential.UserName -ne 'PC\bob') { throw "-User: wrong choice: $($runAs | Out-String)" }
$runAs = Select-ServerUser 'SYSTEM'
if ($asked.Count -ne 1 -or -not $runAs.AsSystem) { throw "-User SYSTEM: wrong choice: $($runAs | Out-String)" }
Set-Who 'PC\alice' $true ''
$failed = $false
try { Select-ServerUser 'PC\bob' | Out-Null } catch { $failed = $true }
if (-not $failed) { throw '-User: an empty password should stop' }
Set-Who 'PC\alice' $false 'secret'
$failed = $false
try { Select-ServerUser 'PC\bob' | Out-Null } catch { $failed = $true }
if (-not $failed -or $asked.Count -ne 0) { throw '-User: a non-interactive run should stop without asking' }
Write-Host 'PASS: -User asks for that user, and stops without a password'

# -AgentOnly: 取ってくる・止める・エージェントを載せるところは偽物にして、入れ替えの流れ (Install-Denpa) を流す
function Get-Payload([string]$Ref, [string]$Work, [switch]$Server) {
    $bin = Join-Path $Work 'new/bin'
    New-Item -ItemType Directory -Force -Path $bin | Out-Null
    [IO.File]::WriteAllText((Join-Path $bin 'denpa-agent.exe'), 'new')
}
# Windows では、移したファイルに一時フォルダの権限が残る。プログラムを移さずに写すことを、呼ばれたら止まる偽物で見る
function Move-Item { throw 'Install-Denpa: moved files out of the temporary folder (they keep its permissions)' }
function Stop-Denpa([string]$Exe, [switch]$Server) { $script:stopped += , [bool]$Server }
function Register-Agent { }
function Register-Tray([switch]$AgentOnly) { }
function Register-App([string]$Ref) { }
function Remove-Px4Runtime { }

# 本体を入れてあった: 本体も止め、タスク・受信の規則・プログラム・denpa.cmd を外す。DB と denpa.env は残す
Set-Case @{ denpa = 'PC\alice'; 'denpa-agent' = 'SYSTEM' }
$Prefix = Join-Path $case 'prefix'
$stopped = @()
$closed = @()
New-Item -ItemType Directory -Force -Path $Data, (Join-Path $Prefix 'server') | Out-Null
foreach ($file in 'denpa.cmd', 'denpa.db', 'denpa.env') { [IO.File]::WriteAllText((Join-Path $Data $file), $file) }
Install-Denpa 'v1.0.1' 'token' -AgentOnly
if (($stopped -join ',') -ne 'True') { throw "-AgentOnly: the server was not stopped: $stopped" }
if (($tasks.Keys -join ',') -ne 'denpa-agent') { throw "-AgentOnly: wrong tasks: $($tasks.Keys)" }
if ($closed -notcontains 'denpa') { throw '-AgentOnly: firewall rule left' }
foreach ($path in (Join-Path $Prefix 'server'), (Join-Path $Data 'denpa.cmd')) { if (Test-Path -LiteralPath $path) { throw "-AgentOnly: $path left" } }
foreach ($file in 'denpa.db', 'denpa.env') { if (-not (Test-Path -LiteralPath (Join-Path $Data $file))) { throw "-AgentOnly: $file removed" } }
if ([IO.File]::ReadAllText((Join-Path $Prefix 'bin/denpa-agent.exe')) -ne 'new') { throw '-AgentOnly: the agent was not copied' }
Write-Host 'PASS: -AgentOnly removes the installed server and keeps the DB'

# もう一度流す (本体は無い): エージェントだけを止める
$stopped = @()
$closed = @()
Install-Denpa 'v1.0.1' 'token' -AgentOnly
if (($stopped -join ',') -ne 'False' -or $closed.Count -ne 0) { throw "-AgentOnly again: touched the server: $stopped / $closed" }
Write-Host 'PASS: -AgentOnly without a server touches only the agent'

# 前のバージョンのエージェントのタスク: 流した人のユーザーで $OldPrefix の denpa-agent.cmd を指していれば、SYSTEM で載せ直す。
# いまの置き場を指すタスクは、人が変えた実行ユーザーのまま残す
function Register-Agent { Register-Loop $TaskName "$Prefix\denpa-agent.cmd" 'agent' 4 }
foreach ($c in @{ Dir = $OldPrefix; User = 'SYSTEM' }, @{ Dir = 'prefix'; User = 'PC\alice' }) {
    Set-Case @{ 'denpa-agent' = 'PC\alice' }
    $Prefix = Join-Path $case 'prefix'
    $arguments['denpa-agent'] = "--headless `"cmd.exe`" /d /c `"$($c.Dir)\denpa-agent.cmd`""
    Install-Denpa 'v1.0.1' 'token' -AgentOnly
    if ($tasks['denpa-agent'] -ne $c.User) { throw "agent task for $($c.Dir): user is $($tasks['denpa-agent'])" }
}
Write-Host 'PASS: the agent task of the previous layout is registered again as SYSTEM'

# ダウンロードの失敗の文。$codes は偽の curl.exe が順に返す HTTP の状態 (0 は繋がらない)
function curl.exe {
    $code, $script:codes = $script:codes
    if ($code -eq 200) { [IO.File]::WriteAllText($args[[array]::IndexOf($args, '-o') + 1], ('0' * 64)) }
    $global:LASTEXITCODE = if ($code -eq 200) { 0 } elseif ($code -eq 0) { 28 } else { 22 }
    '{0:d3}' -f $code
}
$Repo = 'danything/denpa'
$file = Join-Path $root 'download.zip'
foreach ($c in @{ Codes = @(404); Like = 'missing' }, @{ Codes = @(0); Like = 'ダウンロードできません*' }, @{ Codes = @(503); Like = 'ダウンロードできません*' },
    @{ Codes = @(200, 404); Like = 'ダウンロードできません*.sha256' }, @{ Codes = @(200, 200); Like = '*ハッシュが合いません*' }) {
    $codes = $c.Codes
    $message = ''
    try { Get-ReleaseFile 'v1.0.0' 'download.zip' $file 'missing' } catch { $message = $_.Exception.Message }
    if ($message -notlike $c.Like) { throw "download $($c.Codes): wrong message: $message" }
}
Write-Host 'PASS: a failed download says what went wrong'

Remove-Item -Recurse -Force -LiteralPath $root

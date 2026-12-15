#Requires -Version 5.1
<#
.SYNOPSIS
    重启智能服务集群运维平台自身（页面告警里的「重启本服务」按钮 → POST /api/board/restart → 本脚本）。

.DESCRIPTION
    分两跳跑，因为触发它的那个进程马上就要退出：
      - 第一跳（不带 -Watcher）：本进程是平台 spawn 的直接子进程，平台一 exit 就可能被连带结束
        （有的环境会连带收掉子进程）。所以它只做一件事——用 Start-Process 甩出第二跳，
        自己立刻退出。Start-Process 起来的是**新控制台进程**，不受父进程退出影响。
      - 第二跳（-Watcher，隐藏窗口）：真正干活——
          1. 等旧进程退出；等不到才 taskkill /F /PID —— 刻意**不加 /T**；
          2. 等 config\board.json 里的端口释放（新进程抢不过旧监听，会 EADDRINUSE 直接退出）；
          3. 新开一个可见的 PowerShell 窗口跑 start.ps1（与桌面快捷方式同一条链路）。

    为什么不加 /T：平台上「启动」过的模型网关 / Web 是旧进程的子进程，
    /T 会把它们连同显存里的模型一起带走。

    过程写进 logs\board-restart.log：新窗口一闪就退时，这是唯一能查的证据。

.PARAMETER OldPid
    即将退出的平台进程 PID（由 POST /api/board/restart 传入 process.pid）。

.PARAMETER Watcher
    内部用：标记"这是第二跳"，真正执行等待与新开窗口。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\restart-board.ps1 -OldPid 31960
#>
param(
    [Parameter(Mandatory = $true)][int] $OldPid,
    [switch] $Watcher
)

$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

# 第一跳：甩出第二跳就退出（这一步必须在平台退出之前完成）
if (-not $Watcher) {
    Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden -ArgumentList @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass',
        '-File', $PSCommandPath, '-OldPid', $OldPid, '-Watcher'
    )
    exit 0
}

# 本脚本在 scripts\ 下，工程根目录是它的上一级
$root = Split-Path -Parent $PSScriptRoot
$logFile = Join-Path $root 'logs\board-restart.log'

function Write-Log([string] $text) {
    try {
        $dir = Split-Path -Parent $logFile
        if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        Add-Content -LiteralPath $logFile -Value ('{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $text) -Encoding UTF8
    } catch { }
}

# 监听地址只认 config\board.json（端口固定 9000），和 start.ps1 / 启动器同一口径
$boardHost = '127.0.0.1'
$boardPort = 9000
$boardFile = Join-Path $root 'config\board.json'
if (Test-Path -LiteralPath $boardFile) {
    try {
        $board = Get-Content -LiteralPath $boardFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($board.host) { $boardHost = [string]$board.host }
        if ($board.port) { $boardPort = [int]$board.port }
    } catch { }
}
# 0.0.0.0 / :: 是监听地址，探测要连回环
$probeHost = $boardHost
if ($probeHost -eq '0.0.0.0' -or $probeHost -eq '::' -or $probeHost -eq '') { $probeHost = '127.0.0.1' }

function Test-PortOpen {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $wait = $client.BeginConnect($probeHost, $boardPort, $null, $null)
        if (-not $wait.AsyncWaitHandle.WaitOne(600, $false)) { return $false }
        $client.EndConnect($wait)
        return $true
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

Write-Log "收到重启请求：旧进程 $OldPid，端口 ${probeHost}:${boardPort}"

# 1. 等旧进程退出（正常情况下平台回完 202 就 exit）
$deadline = (Get-Date).AddSeconds(15)
while ((Get-Date) -lt $deadline) {
    if (-not (Get-Process -Id $OldPid -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 250
}
if (Get-Process -Id $OldPid -ErrorAction SilentlyContinue) {
    Write-Log "旧进程 $OldPid 15s 未退出，强制结束（不加 /T，避免连带杀掉被纳管服务）"
    & taskkill /F /PID $OldPid 2>&1 | Out-Null
    Start-Sleep -Seconds 1
}

# 2. 等端口释放：没释放就起新进程，新进程 listen 会失败、窗口一闪就退
$deadline = (Get-Date).AddSeconds(20)
while ((Get-Date) -lt $deadline) {
    if (-not (Test-PortOpen)) { break }
    Start-Sleep -Milliseconds 400
}
if (Test-PortOpen) {
    $owner = (& netstat -ano -p tcp 2>$null | Select-String -Pattern ":$boardPort\s" | Select-Object -First 1)
    Write-Log "端口 $boardPort 20s 后仍被占用，放弃拉起。请手动处理占用进程后再运行 start.ps1：$owner"
    exit 1
}

# 3. 新开可见窗口跑 start.ps1：和桌面快捷方式一个链路，起不来时能看到报错
Start-Process -FilePath 'powershell.exe' -WorkingDirectory $root -ArgumentList @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-NoExit',
    '-File', (Join-Path $root 'start.ps1')
)
Write-Log "旧进程 $OldPid 已退出，已新开窗口执行 start.ps1"

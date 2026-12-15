#Requires -Version 5.1
<#
.SYNOPSIS
    桌面快捷方式用的启动器：拉起 start.ps1，平台就绪后自动用浏览器打开看板。

.DESCRIPTION
    1. 已经在跑（/api/catalog 有响应）就不再重复启动，直接开浏览器；
    2. 没在跑就新开一个可见的 PowerShell 窗口执行 start.ps1（能看到日志，关窗口即停平台）；
    3. 轮询最长 150 秒等就绪，就绪后打开 http://<host>:<port>/。

    启动器自身也保持可见窗口，并把每一步写进 data\run\desktop-launcher.log：
    安全软件拦掉 Hidden PowerShell 或 WScript.Shell 时，双击不再表现为"什么都没发生"。
    监听地址同样只认真机 config\board.json（不入库；仓库里的是 config-simple\board.json 脱敏模板）。
#>

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

# 关掉本窗口的"快速编辑"：鼠标误点会让控制台进入文本选择态（标题变成"选择 …"），
# 此时输出被冻结、选中文字高亮重影，中文看起来像每个字都重复了一遍。
# 只改当前控制台句柄，不写注册表；日志仍照常落到 data\run\desktop-launcher.log。
try {
    if ($PSVersionTable.PSVersion.Major -lt 7 -and -not ('ConsoleQuickEditOff' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ConsoleQuickEditOff {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr GetStdHandle(int nStdHandle);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetConsoleMode(IntPtr h, out uint mode);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool SetConsoleMode(IntPtr h, uint mode);
}
'@ -ErrorAction Stop
    }
    $hIn = [ConsoleQuickEditOff]::GetStdHandle(-10)
    $mode = [uint32]0
    if ([ConsoleQuickEditOff]::GetConsoleMode($hIn, [ref]$mode)) {
        $withoutQuickEdit = [uint32]($mode -band [uint32]0xFFFFFFBF)
        $withExtendedFlags = [uint32]($withoutQuickEdit -bor [uint32]0x00000080)
        [ConsoleQuickEditOff]::SetConsoleMode($hIn, $withExtendedFlags) | Out-Null
    }
} catch { }

# 本脚本在 scripts\ 下，工程根目录是它的上一级
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

$logPath = Join-Path $root 'data\run\desktop-launcher.log'
function Write-LauncherLog {
    param([Parameter(Mandatory = $true)][string]$Message)
    $line = '[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    try { Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8 } catch { }
    # 首帧中文在 conhost 的 UTF-8 切换期会逐字重影；先打一行 ASCII 预热，
    # 再用 Console API 直写，绕开 PowerShell 宿主对首行中文的重复渲染。
    if (-not $script:ConsolePrimed) {
        [Console]::WriteLine('------------------------------------------------------------')
        Start-Sleep -Milliseconds 120
        $script:ConsolePrimed = $true
    }
    [Console]::WriteLine($line)
}
function Show-LauncherNotice {
    param([Parameter(Mandatory = $true)][string]$Message)
    Write-LauncherLog $Message
    # 弹窗只是兼容老习惯；COM 被安全软件拦住时绝不能把启动器带崩
    try {
        $wsh = New-Object -ComObject WScript.Shell
        $wsh.Popup($Message, 0, '智能服务集群运维平台', 48) | Out-Null
    } catch { }
}
trap {
    Show-LauncherNotice "启动器出错：$($_.Exception.Message)"
    exit 1
}
Write-LauncherLog '桌面启动器开始'

$boardHost = '127.0.0.1'
$boardPort = 9000
# 真机地址在 config\board.json（不入库）；仓库里的 config-simple\board.json 是脱敏模板。
$boardFile = Join-Path $root 'config\board.json'
if (-not (Test-Path -LiteralPath $boardFile)) {
    $boardFile = Join-Path $root 'config-simple\board.json'
}
if (Test-Path -LiteralPath $boardFile) {
    try {
        $board = Get-Content -LiteralPath $boardFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($board.host) { $boardHost = [string]$board.host }
        if ($board.port) { $boardPort = [int]$board.port }
    } catch { }
}

# 0.0.0.0 / :: 是监听地址，不能直接拿去当浏览器地址
$openHost = $boardHost
if ($openHost -eq '0.0.0.0' -or $openHost -eq '::') { $openHost = 'localhost' }
$url = "http://${openHost}:${boardPort}/"
$probe = "http://127.0.0.1:${boardPort}/api/catalog"

function Test-BoardReady {
    try {
        $res = Invoke-WebRequest -Uri $probe -UseBasicParsing -TimeoutSec 3
        return ($res.StatusCode -eq 200)
    } catch {
        return $false
    }
}

# 就绪探测只打 /api/catalog（毫秒级、不探活），它能 200 不代表页面渲染得出来：
# 改了 views\ 或 src\ 却没重启平台时，/api/catalog 照常 200，页面却是 500。
function Test-BoardPage {
    try {
        $res = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 25
        return ($res.StatusCode -eq 200)
    } catch {
        return $false
    }
}

# 端口被占 ≠ 平台就绪：可能是上一次启动还在预热（node 已起、还没 listen），也可能是
# 别的程序占了 9000。这两种情况下再拉一个 start.ps1，第二个 node 必然 EADDRINUSE 秒退，
# 用户看到的就是"双击闪退"。只有端口彻底空闲时才拉起，和 restart-board.ps1 的
# "等端口释放"口径保持一致。
function Test-PortOpen {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $wait = $client.BeginConnect('127.0.0.1', $boardPort, $null, $null)
        if (-not $wait.AsyncWaitHandle.WaitOne(600, $false)) { return $false }
        $client.EndConnect($wait)
        return $true
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
if (-not (Test-Path -LiteralPath $psExe)) { $psExe = 'powershell.exe' }

if (-not (Test-BoardReady) -and -not (Test-PortOpen)) {
    Write-LauncherLog '平台未运行，启动 start.ps1（窗口保持可见，关窗口即停平台）'
    Start-Process -FilePath $psExe -WorkingDirectory $root -ArgumentList @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-NoExit',
        '-File', (Join-Path $root 'start.ps1')
    )
    # 给 node 一点启动时间，避免首轮探测把端口还没监听当成失败后又重复拉起
    Start-Sleep -Seconds 1
} else {
    Write-LauncherLog '平台已在运行，不重复启动'
}

$ready = $false
for ($i = 0; $i -lt 150; $i++) {
    if (Test-BoardReady) { $ready = $true; break }
    Start-Sleep -Seconds 1
}

if ($ready) {
    Write-LauncherLog "平台就绪：$url"
    # 就绪 ≠ 页面可用：先自检首页，别把用户丢到一页 500 上
    if (Test-BoardPage) {
        try {
            Start-Process -FilePath $url
            Write-LauncherLog '已打开浏览器'
        } catch {
            Show-LauncherNotice "平台已就绪，但自动打开浏览器失败：$($_.Exception.Message)。请手动访问 $url"
        }
    } else {
        Show-LauncherNotice "平台已在 ${url} 监听，但首页打不开（多半是改过 views\ 或 src\ 后没重启平台）。详见 $logPath"
    }
} else {
    Show-LauncherNotice "等待 150 秒后 ${url} 仍未就绪。详见 $logPath"
}

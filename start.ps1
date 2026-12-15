#Requires -Version 5.1
<#
.SYNOPSIS
    启动智能服务集群运维平台（票据识别 / 模型网关 / 模型 / 数据服务）。

.DESCRIPTION
    看板只读各服务的健康接口，不会主动拉起它们；需要时可从页面点「预热/加载模型」。
    被监控的服务一个服务一个文件：data\services\<id>.json（文件名即服务 id）。

.EXAMPLE
    .\start.ps1
#>

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

# 与桌面启动器一致：关掉本窗口的"快速编辑"，避免鼠标误点冻结输出、中文高亮重影。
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

Set-Location -LiteralPath $PSScriptRoot

# 监听地址只认真机配置 config\board.json（整目录 gitignore），仓库里的 config-simple\board.json 只是脱敏模板。
# 端口固定 9000（书签 / 桌面快捷方式 / start-desktop.ps1 全指向它），不再接受环境变量覆盖。
# 文件缺失或写坏了就用内置默认值，不让平台起不来。
$boardFile = Join-Path $PSScriptRoot 'config\board.json'
if (-not (Test-Path -LiteralPath $boardFile)) {
    $boardFile = Join-Path $PSScriptRoot 'config-simple\board.json'
}
$boardHost = '127.0.0.1'
$boardPort = 9000
if (Test-Path -LiteralPath $boardFile) {
    try {
        $board = Get-Content -LiteralPath $boardFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($board.host) { $boardHost = [string]$board.host }
        if ($board.port) { $boardPort = [int]$board.port }
    } catch {
        Write-Host "board.json 解析失败，回落 ${boardHost}:${boardPort}（$_）" -ForegroundColor Yellow
    }
} else {
    Write-Host "未找到 board.json，回落 ${boardHost}:${boardPort}" -ForegroundColor Yellow
}

if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'node_modules'))) {
    Write-Host '首次运行，安装依赖（镜像加速）…' -ForegroundColor Yellow
    npm install --registry=https://registry.npmmirror.com --no-audit --no-fund
}

# 单实例预检：端口已被占时不要拉起 node。否则第二个进程 listen 直接 EADDRINUSE，
# 窗口一闪就退（用户只看到"闪退"），而且看板日志里只留一句 stack，没人看得懂。
# 端口固定 9000（不许换端口），被别的程序占了就明确报出来让人去腾退。
$portBusy = $false
try {
    $client = New-Object System.Net.Sockets.TcpClient
    $wait = $client.BeginConnect('127.0.0.1', $boardPort, $null, $null)
    $portBusy = $wait.AsyncWaitHandle.WaitOne(600, $false)
    $client.Close()
} catch { }
if ($portBusy) {
    try {
        $res = Invoke-WebRequest -Uri "http://127.0.0.1:${boardPort}/api/catalog" -UseBasicParsing -TimeoutSec 3
        if ($res.StatusCode -eq 200) {
            Write-Host "平台已在 ${boardHost}:$boardPort 运行，不重复启动。" -ForegroundColor Green
            exit 0
        }
    } catch { }
    Write-Host "端口 $boardPort 已被其他程序占用。端口固定 9000，请先腾退占用进程再启动。" -ForegroundColor Red
    exit 1
}

# 不再往子进程注入 BOARD_HOST/BOARD_PORT：server.js 只读 config\board.json，
# 环境变量能覆盖端口是"看板地址会突然变"的根源，这里刻意堵掉。
Write-Host "智能服务集群运维平台： http://${boardHost}:$boardPort （端口固定，源 config\board.json）" -ForegroundColor Green
& node server.js

#Requires -Version 5.1
<#
.SYNOPSIS
    「打包为应用」生成的一键运行入口：拉起包内模型引擎与能力路由，再启动面板与服务。

.DESCRIPTION
    1. 读 <安装目录>\runtime\engines.json（安装脚本写入）：worker / WSL 单元 / 端口；
    2. 未就绪的引擎先拉起并探活（Windows worker 直接起进程；WSL 单元走 systemctl）；
    3. 拉起 runtime\router.js，它监听 8765（或安装时顺延的端口），把消费者请求分发给引擎；
    4. 读 board\config\board.json 的面板端口，面板没在跑就新开窗口，就绪后打开浏览器；
    5. 调用 /api/control/all/start 让面板按依赖顺序拉起本包服务。

.EXAMPLE
    .\run.ps1
    .\run.ps1 -BoardOnly     # 只开面板（引擎与路由仍会拉起，业务服务不自动启动）
    .\run.ps1 -NoBrowser
#>
param(
    [switch]$BoardOnly,
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$root = $PSScriptRoot
$appName = '应用运维平台'
try {
    $manifest = Get-Content -LiteralPath (Join-Path $root 'app.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($manifest.appName) { $appName = [string]$manifest.appName }
} catch { }

trap {
    $wsh = New-Object -ComObject WScript.Shell
    $wsh.Popup("$appName 启动出错：$($_.Exception.Message)", 0, $appName, 16) | Out-Null
    exit 1
}

function Test-HttpReady {
    param([string]$Url, [int]$TimeoutSec = 2)
    if (-not $Url) { return $false }
    try {
        $res = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec $TimeoutSec
        return ($res.StatusCode -eq 200)
    } catch {
        return $false
    }
}

function Wait-HttpReady {
    param([string]$Url, [int]$TimeoutMs = 180000)
    $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
    while ((Get-Date) -lt $deadline) {
        if (Test-HttpReady $Url 3) { return $true }
        Start-Sleep -Seconds 2
    }
    return $false
}

# ---------------------------------------------------------------- 模型引擎
$runtimeDir = Join-Path $root 'runtime'
$logDir = Join-Path $runtimeDir 'logs'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null
$engines = @()
$routerPort = 0
$engineFile = Join-Path $runtimeDir 'engines.json'
if (Test-Path -LiteralPath $engineFile) {
    $engineDoc = Get-Content -LiteralPath $engineFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $engines = @($engineDoc.engines)
    if ($engineDoc.routerPort) { $routerPort = [int]$engineDoc.routerPort }
}

foreach ($eng in $engines) {
    if (-not $eng) { continue }
    $probeUrl = "http://127.0.0.1:$([int]$eng.port)$($eng.healthPath)"
    if (Test-HttpReady $probeUrl) {
        Write-Host "引擎已就绪：$($eng.label) :$($eng.port)" -ForegroundColor DarkGray
        continue
    }

    $safeKey = ([string]$eng.key) -replace '[^A-Za-z0-9._-]', '-'
    $stdout = Join-Path $logDir ("$safeKey.out.log")
    $stderr = Join-Path $logDir ("$safeKey.err.log")

    if ([string]$eng.kind -eq 'win-worker') {
        if (-not $eng.python -or -not (Test-Path -LiteralPath ([string]$eng.python))) {
            Write-Host "跳过引擎 $($eng.label)：没有可用的 Python（$($eng.status)）" -ForegroundColor DarkYellow
            continue
        }
        Write-Host "启动引擎：$($eng.label)（$($eng.module) :$($eng.port)）…" -ForegroundColor Yellow
        # 切片的模型路径由 runtime.env 注入；只在子进程里临时生效，退出后恢复
        $saved = @{}
        if ($eng.env) {
            foreach ($prop in $eng.env.PSObject.Properties) {
                $saved[$prop.Name] = [Environment]::GetEnvironmentVariable($prop.Name)
                [Environment]::SetEnvironmentVariable($prop.Name, [string]$prop.Value, 'Process')
            }
        }
        try {
            Start-Process -FilePath ([string]$eng.python) `
                -ArgumentList @('-m', [string]$eng.module, '--host', '127.0.0.1', '--port', [string]$eng.port) `
                -WorkingDirectory ([string]$eng.root) -WindowStyle Hidden `
                -RedirectStandardOutput $stdout -RedirectStandardError $stderr
        } finally {
            foreach ($key in $saved.Keys) {
                [Environment]::SetEnvironmentVariable($key, $saved[$key], 'Process')
            }
        }
    } else {
        if (-not $eng.distro -or -not $eng.unit) {
            Write-Host "跳过引擎 $($eng.label)：WSL 运行时未就绪（$($eng.status)）" -ForegroundColor DarkYellow
            continue
        }
        Write-Host "启动 WSL 单元：$($eng.label)（$($eng.unit)）…" -ForegroundColor Yellow
        & wsl.exe -d ([string]$eng.distro) -u root -- systemctl start ([string]$eng.unit) 2>$null | Out-Null
    }

    $timeout = [int]$eng.bootTimeoutMs
    if ($timeout -le 0) { $timeout = 180000 }
    if (Wait-HttpReady $probeUrl $timeout) {
        Write-Host "引擎就绪：$($eng.label) :$($eng.port)" -ForegroundColor Green
    } else {
        Write-Host "引擎未在 $([int]($timeout / 1000)) 秒内就绪，请看 runtime\logs\$safeKey.err.log" -ForegroundColor Red
    }
}

# ---------------------------------------------------------------- 能力路由
if ($routerPort -gt 0) {
    $routerUrl = "http://127.0.0.1:$routerPort/health"
    if (Test-HttpReady $routerUrl) {
        Write-Host "能力路由已就绪：127.0.0.1:$routerPort" -ForegroundColor DarkGray
    } else {
        $node = Get-Command node -ErrorAction SilentlyContinue
        if (-not $node) {
            Write-Host "找不到 node，无法启动能力路由；消费者将连不到模型（装 Node.js 18+ 后重试）" -ForegroundColor Red
        } else {
            Write-Host "启动能力路由：127.0.0.1:$routerPort…" -ForegroundColor Yellow
            Start-Process -FilePath $node.Source `
                -ArgumentList @((Join-Path $runtimeDir 'router.js')) `
                -WorkingDirectory $runtimeDir -WindowStyle Hidden `
                -RedirectStandardOutput (Join-Path $logDir 'router.out.log') `
                -RedirectStandardError (Join-Path $logDir 'router.err.log')
            if (-not (Wait-HttpReady $routerUrl 30000)) {
                Write-Host "能力路由未就绪，请看 runtime\logs\router.err.log" -ForegroundColor Red
            }
        }
    }
}

# ---------------------------------------------------------------- 面板
$boardDir = Join-Path $root 'board'
$boardFile = Join-Path $boardDir 'config\board.json'
if (-not (Test-Path -LiteralPath $boardFile)) {
    throw "找不到面板配置：$boardFile（请先运行 install.ps1）"
}

$boardPort = 9000
$boardHost = '127.0.0.1'
try {
    $board = Get-Content -LiteralPath $boardFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($board.port) { $boardPort = [int]$board.port }
    if ($board.host) { $boardHost = [string]$board.host }
} catch {
    Write-Host "board.json 解析失败，回落 127.0.0.1:9000（$_）" -ForegroundColor Yellow
}

$openHost = $boardHost
if ($openHost -eq '0.0.0.0' -or $openHost -eq '::') { $openHost = 'localhost' }
$url = "http://${openHost}:${boardPort}/"
$probe = "http://127.0.0.1:${boardPort}/api/catalog"

if (-not (Test-HttpReady $probe)) {
    Write-Host "启动面板（$url）…" -ForegroundColor Yellow
    Start-Process -FilePath 'powershell.exe' -WorkingDirectory $boardDir -ArgumentList @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-NoExit',
        '-File', (Join-Path $boardDir 'start.ps1')
    )
    Start-Sleep -Seconds 1
}

if (-not (Wait-HttpReady $probe 120000)) {
    throw "等待 120 秒后面板仍未就绪：$url`n请看面板控制台窗口里的报错。"
}

if (-not $NoBrowser) {
    Start-Process -FilePath $url
}

if ($BoardOnly) {
    Write-Host "面板已就绪：$url（-BoardOnly：未自动启动服务）" -ForegroundColor Green
    exit 0
}

Write-Host ""
Write-Host "按依赖顺序启动本包服务…（可能需要几十秒，可回面板看进度）" -ForegroundColor Yellow
try {
    $body = '{}'
    $result = Invoke-RestMethod -Uri "http://127.0.0.1:${boardPort}/api/control/all/start" `
        -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 900
    if ($result.ok) {
        Write-Host "服务已启动：$($result.message)" -ForegroundColor Green
    } else {
        Write-Host "部分服务未启动：$($result.message)" -ForegroundColor Yellow
        foreach ($item in @($result.results)) {
            if ($item -and -not $item.ok) {
                Write-Host "  - $($item.name)：$($item.message)" -ForegroundColor Yellow
            }
        }
    }
} catch {
    Write-Host "自动启动服务失败：$($_.Exception.Message)" -ForegroundColor Yellow
    Write-Host "可以回到面板上手动点「全部启动」。" -ForegroundColor Yellow
}

Write-Host ""
Write-Host "面板：$url" -ForegroundColor Cyan
Write-Host "关闭本窗口不会停止已启动的服务；停止服务请回面板操作。" -ForegroundColor DarkGray

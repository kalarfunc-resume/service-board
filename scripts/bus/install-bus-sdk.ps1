# 把事件总线客户端铺到各工程：一条命令让每个项目都有可直接调用的投递函数。
#
# 用法：
#   .\scripts\bus\install-bus-sdk.ps1 -All                 # 铺到 {{PROJECTS_ROOT}} 下所有工程（已存在且未 -Force 的跳过）
#   .\scripts\bus\install-bus-sdk.ps1 -All -Force          # 覆盖已有文件（升级客户端时用）
#   .\scripts\bus\install-bus-sdk.ps1 -Project ScanVault,CrawlService
#   .\scripts\bus\install-bus-sdk.ps1 -All -WhatIfOnly     # 只看会动哪些文件
#
# 落点（按工程自有语言探测，ServiceBoard 自己跳过——它用的是 src/eventbus 完整版）：
#   Node   → <工程>\src\eventbus.js        （没有 src 目录时放工程根）
#   Python → <工程>\eventbus.py
#   Go     → <工程>\internal\eventbus\eventbus.go
#
# 刻意不覆盖已存在的文件：三个已接入的服务（通知服务 / LanIM / DataService）各有自己的
# streams.js 消费实现，这里只管投递客户端，不该顺手把它们改掉。通知服务那一份就是
# {{PROJECTS_ROOT}}\NotifyService\src\streams.js（{{PORT}} 独立进程，group notify-service）。
param(
    [string[]]$Project = @(),
    [switch]$All,
    [switch]$Force,
    [switch]$WhatIfOnly,
    [string]$Root = ''
)

$ErrorActionPreference = 'Stop'

# 本机路径真源在 config/local.json（整目录 gitignore）；模板里不写绝对路径。
$localCfgPath = Join-Path $PSScriptRoot '..\..\config\local.json'
$localCfg = if (Test-Path -LiteralPath $localCfgPath) { Get-Content -LiteralPath $localCfgPath -Raw -Encoding UTF8 | ConvertFrom-Json } else { $null }
$localPaths = if ($localCfg -and $localCfg.paths) { $localCfg.paths } else { [pscustomobject]@{} }
if (-not $Root) { $Root = [string]$localPaths.projectsRoot }

# SDK 真源在事件总线工程（见 local.json 的 paths.busSdkRoot，对应看板卡片 Mq），不在看板工程内。
# 搬机器或另装一份时用 BUS_SDK_ROOT 指过去，不要在本工程下重建一份 sdk/。
$sdkRoot = if ($env:BUS_SDK_ROOT) { $env:BUS_SDK_ROOT } else { [string]$localPaths.busSdkRoot }
$sources = @{
    node   = Join-Path $sdkRoot 'node\eventbus.js'
    python = Join-Path $sdkRoot 'python\eventbus.py'
    go     = Join-Path $sdkRoot 'go\eventbus\eventbus.go'
}
foreach ($key in $sources.Keys) {
    if (-not (Test-Path -LiteralPath $sources[$key])) { throw "客户端源文件缺失：$($sources[$key])" }
}

# 工程根有时不是代码根（ScanVault 的 Node 端在 web/ 下，app/ 是 Android），
# 所以认不出根目录时再往下看一层常见子目录，最后才按「根目录有 .py」兜底。
function Resolve-Project([string]$dir) {
    if (Test-Path -LiteralPath (Join-Path $dir 'go.mod')) { return @{ lang = 'go'; base = $dir } }
    if (Test-Path -LiteralPath (Join-Path $dir 'package.json')) { return @{ lang = 'node'; base = $dir } }
    if ((Test-Path -LiteralPath (Join-Path $dir 'requirements.txt')) -or
        (Test-Path -LiteralPath (Join-Path $dir 'pyproject.toml'))) { return @{ lang = 'python'; base = $dir } }

    foreach ($sub in @('web', 'server', 'api')) {
        $cand = Join-Path $dir $sub
        if (-not (Test-Path -LiteralPath $cand)) { continue }
        if (Test-Path -LiteralPath (Join-Path $cand 'package.json')) { return @{ lang = 'node'; base = $cand } }
        # 零依赖 Node 服务没有 package.json（ScanVault/web 就是这种），认 server.js
        if (Test-Path -LiteralPath (Join-Path $cand 'server.js')) { return @{ lang = 'node'; base = $cand } }
        if (Test-Path -LiteralPath (Join-Path $cand 'go.mod')) { return @{ lang = 'go'; base = $cand } }
        if ((Test-Path -LiteralPath (Join-Path $cand 'requirements.txt')) -or
            (Test-Path -LiteralPath (Join-Path $cand 'pyproject.toml'))) { return @{ lang = 'python'; base = $cand } }
    }

    if (Test-Path -LiteralPath (Join-Path $dir 'server.js')) { return @{ lang = 'node'; base = $dir } }

    $pyFiles = Get-ChildItem -LiteralPath $dir -File -Filter '*.py' -ErrorAction SilentlyContinue
    if ($pyFiles) { return @{ lang = 'python'; base = $dir } }

    return @{ lang = 'unknown'; base = $dir }
}

function Get-TargetPath([string]$dir, [string]$lang) {
    switch ($lang) {
        'node' {
            $src = Join-Path $dir 'src'
            if (Test-Path -LiteralPath $src) { return (Join-Path $src 'eventbus.js') }
            return (Join-Path $dir 'eventbus.js')
        }
        'python' { return (Join-Path $dir 'eventbus.py') }
        'go' { return (Join-Path $dir 'internal\eventbus\eventbus.go') }
        default { return $null }
    }
}

if ($All) {
    $dirs = Get-ChildItem -LiteralPath $Root -Directory |
        Where-Object { $_.Name -ne 'ServiceBoard' } |
        ForEach-Object { $_.FullName }
} elseif ($Project.Count) {
    $dirs = foreach ($name in $Project) {
        $dir = Join-Path $Root $name
        if (-not (Test-Path -LiteralPath $dir)) { Write-Host "skip $name（目录不存在）"; continue }
        $dir
    }
} else {
    throw '需要 -All 或 -Project <名字,...>'
}

$copied = 0
$skipped = 0
$unknown = 0

foreach ($dir in $dirs) {
    $name = Split-Path -Leaf $dir
    $proj = Resolve-Project $dir
    $lang = $proj.lang
    if ($lang -eq 'unknown') {
        Write-Host ("skip {0}（认不出语言：没有 package.json / go.mod / requirements.txt / *.py）" -f $name)
        $unknown += 1
        continue
    }

    $target = Get-TargetPath $proj.base $lang
    if (Test-Path -LiteralPath $target) {
        if (-not $Force) {
            Write-Host ("skip {0}（已存在 {1}，要覆盖加 -Force）" -f $name, $target.Replace($dir + '\', ''))
            $skipped += 1
            continue
        }
    }

    if ($WhatIfOnly) {
        Write-Host ("would copy {0} -> {1}" -f $lang, $target)
        continue
    }

    $parent = Split-Path -Parent $target
    if (-not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    Copy-Item -LiteralPath $sources[$lang] -Destination $target -Force
    Write-Host ("ok {0,-14} {1}" -f $lang, $target.Replace($Root + '\', ''))
    $copied += 1
}

Write-Host ("完成：copied={0} skipped={1} unknown={2}" -f $copied, $skipped, $unknown)

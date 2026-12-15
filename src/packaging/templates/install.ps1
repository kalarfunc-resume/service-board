#Requires -Version 5.1
<#
.SYNOPSIS
    ServiceBoard「打包为应用」生成的一键安装脚本。

.DESCRIPTION
    把安装包复制到目标目录，按目标机器上空闲端口改写各服务的 .env，
    安装 npm / pip 依赖，生成阉割版运维面板的地址，并在桌面创建入口。

    端口策略：
      -BoardPort 显式指定面板端口；被占用则报错（不静默换，免得书签对不上）；
      省略则从 9000 起自动找空闲端口。
      -BasePort 指定服务端口分配起点；省略则优先沿用各服务原端口，冲突时向后顺延。
    所有分配结果写在 <安装目录>\port-map.json，便于排查。

    软依赖资源（OCR / ASR worker）：
      -OcrHome 指向已迁移的 PaddleOCR 目录（含 venv\Scripts\python.exe）；
      省略时依次读环境变量 PADDLEOCR_HOME、消费者 .env / .env.example；
      都没有且给了 -InstallResources，则在 <安装目录>\runtime\<id> 下建 venv 并装 requirements。
      资源端口与 Python 路径写在 <安装目录>\runtime\resources.json。

.EXAMPLE
    .\install.ps1
    .\install.ps1 -InstallDir "D:\Apps\Bill" -BoardPort 9000
    .\install.ps1 -BasePort 30000 -Force
    .\install.ps1 -OcrHome "D:\Tools\PaddleOCR"
#>
param(
    [string]$InstallDir = '',
    [int]$BoardPort = 0,
    [int]$BasePort = 0,
    [switch]$Force,
    [switch]$SkipDeps,
    [switch]$NoShortcut,
    [switch]$StartNow,
    # 软依赖资源（目前是 OCR）：指向已迁移的 PaddleOCR 目录（含 venv\Scripts\python.exe）
    [string]$OcrHome = '',
    # 没有现成 OCR 运行时的时候，允许安装脚本在 <安装目录>\runtime 下建 venv 并 pip install
    [switch]$InstallResources,
    # 模型引擎：跳过 Windows worker 的 venv / pip 安装（只落地文件，运行时手工补）
    [switch]$SkipEngines,
    # 包内 WSL 发行版名；省略则用 <appId>-runtime
    [string]$WslDistro = '',
    # 包内能力路由端口；省略优先 8765（消费者默认地址），被占用时顺延
    [int]$RouterPort = 0
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
# pip / Python 在中文 Windows 上默认按 cp936 读文件；统一 UTF-8，避免 requirements 里的中文注释报错
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'

trap {
    Write-Host ""
    Write-Host "安装失败：$($_.Exception.Message)" -ForegroundColor Red
    Write-Host "已完成的步骤不会被自动回滚；修正问题后可加 -Force 重试。" -ForegroundColor Yellow
    exit 1
}

$pkgRoot = $PSScriptRoot
$manifestPath = Join-Path $pkgRoot 'app.json'
if (-not (Test-Path -LiteralPath $manifestPath)) {
    throw "安装包不完整：找不到 app.json（当前目录 $pkgRoot）"
}
$app = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json

$appId = [string]$app.appId
$appName = [string]$app.appName
$version = [string]$app.version
if (-not $InstallDir) {
    $InstallDir = Join-Path $env:LOCALAPPDATA ("ServiceBoardApps\" + $appId)
}
$InstallDir = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')

Write-Host ""
Write-Host "=== $appName v$version · 一键安装 ===" -ForegroundColor Cyan
Write-Host "安装目录：$InstallDir"
Write-Host ""

# ---------------------------------------------------------------- 目录复制
if ($pkgRoot.TrimEnd('\') -ne $InstallDir) {
    if (Test-Path -LiteralPath $InstallDir) {
        if (-not $Force) {
            throw "安装目录已存在：$InstallDir`n如需覆盖请加 -Force（会先删除该目录）"
        }
        Write-Host "覆盖安装：删除旧目录…" -ForegroundColor Yellow
        Remove-Item -LiteralPath $InstallDir -Recurse -Force
    }
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    Write-Host "复制程序文件…" -ForegroundColor Yellow
    Copy-Item -Path (Join-Path $pkgRoot '*') -Destination $InstallDir -Recurse -Force
} else {
    Write-Host "已在安装目录内运行，跳过复制。" -ForegroundColor Yellow
}

$boardDir = Join-Path $InstallDir ([string]$app.board.dir)
if (-not (Test-Path -LiteralPath (Join-Path $boardDir 'server.js'))) {
    throw "安装包不完整：$boardDir\server.js 不存在"
}
$servicesRoot = Join-Path $InstallDir 'services'
New-Item -ItemType Directory -Path $servicesRoot -Force | Out-Null

# ---------------------------------------------------------------- 端口
$script:allocated = @{}

# 先取一次全机监听端口：Windows 允许"0.0.0.0 已监听"时再绑 127.0.0.1（实测能成功），
# 只靠 TcpListener 会把被占用的端口判成空闲，于是两个服务抢同一个端口。
$script:listeningPorts = @{}
try {
    Get-NetTCPConnection -State Listen -ErrorAction Stop | ForEach-Object {
        $script:listeningPorts[[int]$_.LocalPort] = $true
    }
} catch {
    # 老系统没有该 cmdlet：退回只做 bind 探测（会漏掉 0.0.0.0 的场景，但比不装好）
}

function Test-PortFree {
    param([int]$Port)
    if ($Port -lt 1 -or $Port -gt 65535) { return $false }
    if ($script:listeningPorts.ContainsKey($Port)) { return $false }
    $listener = $null
    try {
        $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $Port)
        $listener.Start()
        return $true
    } catch {
        return $false
    } finally {
        if ($listener) { try { $listener.Stop() } catch { } }
    }
}

function Try-TakePort {
    param([int]$Port, [string]$Label)
    if ($Port -lt 1 -or $Port -gt 65535) { return $false }
    if ($script:allocated.ContainsKey($Port)) { return $false }
    if (-not (Test-PortFree $Port)) { return $false }
    $script:allocated[$Port] = $Label
    return $true
}

function Find-BoardPort {
    param([int]$Preferred)
    $starts = @()
    if ($Preferred -gt 0) { $starts += $Preferred }
    $starts += 9000
    foreach ($start in ($starts | Select-Object -Unique)) {
        for ($i = 0; $i -lt 400; $i++) {
            $port = $start + $i
            if ($port -gt 65535) { break }
            if (Try-TakePort $port 'board') { return $port }
        }
    }
    throw '找不到空闲的面板端口（从 9000 起扫了 400 个）'
}

function Find-ServicePort {
    param([int]$Preferred, [string]$Label)
    $starts = @()
    if ($BasePort -gt 0) { $starts += $BasePort }
    if ($Preferred -gt 0) { $starts += $Preferred }
    $starts += 10000
    foreach ($start in ($starts | Select-Object -Unique)) {
        for ($i = 0; $i -lt 400; $i++) {
            $port = $start + $i
            if ($port -gt 65535) { break }
            if (Try-TakePort $port $Label) { return $port }
        }
    }
    throw "服务「$Label」找不到空闲端口（从 $($starts -join ', ') 起扫了 400 个）"
}

if ($BoardPort -gt 0) {
    if (-not (Try-TakePort $BoardPort 'board')) {
        throw "指定的面板端口 $BoardPort 已被占用；请换一个，或省略 -BoardPort 让安装脚本自动分配"
    }
} else {
    $BoardPort = Find-BoardPort ([int]$app.board.preferredPort)
}
Write-Host "面板端口：$BoardPort" -ForegroundColor Green

# ---------------------------------------------------------------- .env 与端口写入
function Set-EnvValue {
    param([string]$Path, [string]$Key, [string]$Value)
    $dir = Split-Path -Parent $Path
    if ($dir -and -not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    $lines = @()
    if (Test-Path -LiteralPath $Path) {
        $lines = @([IO.File]::ReadAllLines($Path))
        if ($lines.Count -gt 0) { $lines[0] = $lines[0].TrimStart([char]0xFEFF) }
    }
    $pattern = '^\s*' + [regex]::Escape($Key) + '\s*='
    $found = $false
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -match $pattern) {
            $lines[$i] = "$Key=$Value"
            $found = $true
        }
    }
    if (-not $found) { $lines += "$Key=$Value" }
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    [IO.File]::WriteAllLines($Path, [string[]]$lines, $utf8)
}

$portMap = @()
$fixedWarnings = @()

foreach ($svc in @($app.services)) {
    $svcDir = Join-Path $servicesRoot ([string]$svc.dir)
    if (-not (Test-Path -LiteralPath $svcDir)) {
        throw "安装包缺少服务目录：$svcDir"
    }

    foreach ($port in @($svc.ports)) {
        if (-not $port) { continue }
        $envRel = ([string]$port.envFile) -replace '/', '\'
        $envPath = Join-Path $svcDir $envRel
        if (-not (Test-Path -LiteralPath $envPath)) {
            $example = ''
            if ($svc.envExample) { $example = Join-Path $svcDir (([string]$svc.envExample) -replace '/', '\') }
            if ($example -and (Test-Path -LiteralPath $example)) {
                $envDir = Split-Path -Parent $envPath
                if ($envDir -and -not (Test-Path -LiteralPath $envDir)) {
                    New-Item -ItemType Directory -Path $envDir -Force | Out-Null
                }
                Copy-Item -LiteralPath $example -Destination $envPath -Force
                Write-Host "  生成 $($svc.id)\$envRel（来自 .env.example，密钥需手工补）" -ForegroundColor DarkYellow
            } else {
                $envDir = Split-Path -Parent $envPath
                if ($envDir -and -not (Test-Path -LiteralPath $envDir)) {
                    New-Item -ItemType Directory -Path $envDir -Force | Out-Null
                }
                [IO.File]::WriteAllText($envPath, '', (New-Object System.Text.UTF8Encoding($false)))
            }
        }

        $label = "$($svc.id).$($port.key)"
        $allocatedPort = Find-ServicePort ([int]$port.preferred) $label
        Set-EnvValue -Path $envPath -Key ([string]$port.key) -Value ([string]$allocatedPort)
        $portMap += [pscustomobject]@{
            service = [string]$svc.id
            name = [string]$svc.name
            key = [string]$port.key
            label = [string]$port.label
            envFile = "$($svc.dir)\$envRel"
            original = [int]$port.preferred
            port = [int]$allocatedPort
        }
    }

    foreach ($fixed in @($svc.fixedPorts)) {
        if (-not $fixed) { continue }
        $value = [int]$fixed.value
        if (Test-PortFree $value) {
            $script:allocated[$value] = "$($svc.id).fixed"
        } else {
            $fixedWarnings += "$($svc.name)（$($svc.id)）使用固定端口 $value，但目标机器上已被占用；脚本无法改写它，请先腾出该端口"
        }
    }
}


# ---------------------------------------------------------------- 模型引擎（worker / WSL 单元 / 权重）
# 网关不随包：worker 代码与权重在 resources\engines 下，WSL 运行时在 runtime\wsl\rootfs.tar 里。
# 装完由 runtime\router.js 在 127.0.0.1:8765（或顺延端口）对外提供同一套路径，消费者无需改代码。
$engineRuntime = @()
$engineFailures = @()
$enginePortMap = @()
$wslDistroName = ''
$wslReady = $false
$rootfsPath = Join-Path $InstallDir 'runtime\wsl\rootfs.tar'

function Resolve-PythonExe {
    param([string]$VenvDir)
    if ($VenvDir) {
        $venvPy = Join-Path $VenvDir 'Scripts\python.exe'
        if (Test-Path -LiteralPath $venvPy) { return $venvPy }
    }
    $cmd = Get-Command python -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return ''
}

if ($app.needsWsl -and -not $SkipEngines) {
    if (-not (Test-Path -LiteralPath $rootfsPath)) {
        $engineFailures += "安装包缺少 runtime\wsl\rootfs.tar，WSL 引擎无法启动"
    } else {
        if ($WslDistro) { $wslDistroName = $WslDistro } else { $wslDistroName = "$appId-runtime" }
        Write-Host ""
        Write-Host "导入 WSL 运行时：$wslDistroName（含 venv 与模型权重，首次约几分钟）" -ForegroundColor Yellow
        $existing = @()
        try {
            $existing = @(& wsl.exe -l -q 2>$null | ForEach-Object { ($_ -replace "`0", '').Trim() } | Where-Object { $_ })
        } catch { }
        if ($existing -contains $wslDistroName) {
            Write-Host "  已有同名发行版，先卸载：$wslDistroName" -ForegroundColor DarkYellow
            & wsl.exe --terminate $wslDistroName 2>$null | Out-Null
            & wsl.exe --unregister $wslDistroName 2>$null | Out-Null
        }
        $vhdDir = Join-Path $InstallDir 'runtime\wsl\vhd'
        New-Item -ItemType Directory -Path $vhdDir -Force | Out-Null
        & wsl.exe --import $wslDistroName $vhdDir $rootfsPath --version 2
        if ($LASTEXITCODE -ne 0) {
            $engineFailures += "wsl --import 失败（exit=$LASTEXITCODE）：确认已启用 WSL2 与虚拟机平台"
        } else {
            # systemd 是 systemd 单元（vLLM / ComfyUI）的前提；写完 terminate 一次让它生效
            & wsl.exe -d $wslDistroName -u root -- bash -lc "printf '[boot]\nsystemd=true\n' > /etc/wsl.conf"
            & wsl.exe --terminate $wslDistroName 2>$null | Out-Null
            $wslReady = $true
        }
    }
}

foreach ($eng in @($app.engines)) {
    if (-not $eng) { continue }
    $kind = [string]$eng.kind
    $label = [string]$eng.label
    $port = [int]$eng.preferredPort

    if ($kind -eq 'win-worker') {
        $engDir = Join-Path $InstallDir ([string]$eng.dir)
        if (-not (Test-Path -LiteralPath $engDir)) {
            $engineFailures += "$label：缺少目录 $($eng.dir)"
            continue
        }
        $port = Find-ServicePort ([int]$eng.preferredPort) ("engine:" + [string]$eng.sliceId)
        $venvDir = Join-Path $engDir 'venv'
        $python = Resolve-PythonExe $venvDir
        $status = ''

        if (-not $SkipEngines) {
            if (-not $python) {
                $status = '找不到 Python：装 Python 3.10+ 后重跑安装，或加 -SkipEngines 手工准备运行时'
            } else {
                if (-not (Test-Path -LiteralPath (Join-Path $venvDir 'Scripts\python.exe'))) {
                    Write-Host "  建运行时 venv：$venvDir" -ForegroundColor Yellow
                    try {
                        & $python -m venv $venvDir
                        if ($LASTEXITCODE -ne 0) { throw "python -m venv 失败（exit=$LASTEXITCODE）" }
                    } catch {
                        $engineFailures += "$label：$($_.Exception.Message)"
                    }
                }
                $venvPy = Join-Path $venvDir 'Scripts\python.exe'
                if (Test-Path -LiteralPath $venvPy) {
                    $python = $venvPy
                    if ($eng.requirements -and -not $SkipDeps) {
                        $req = Join-Path $engDir ([string]$eng.requirements)
                        if (Test-Path -LiteralPath $req) {
                            Write-Host "  安装 $label 的 Python 依赖（耗时较长）" -ForegroundColor Yellow
                            & $python -m pip install --no-cache-dir -r $req
                            if ($LASTEXITCODE -ne 0) {
                                $engineFailures += "$label：pip install -r $($eng.requirements) 失败"
                            }
                        }
                    }
                }
                if (-not $status) { $status = '运行时已就绪' }
            }
        } else {
            $status = '已跳过运行时安装（-SkipEngines）'
        }

        # runtime.env 里是源机器绝对路径：按 weightMap 改到包内 weights 目录
        $envMap = @{}
        if ($eng.env) {
            foreach ($prop in $eng.env.PSObject.Properties) { $envMap[$prop.Name] = [string]$prop.Value }
        }
        foreach ($map in @($eng.weightMap)) {
            if (-not $map) { continue }
            $from = [string]$map.from
            $to = Join-Path $InstallDir ([string]$map.to)
            foreach ($key in @($envMap.Keys)) {
                if ($from -and $envMap[$key].StartsWith($from, [StringComparison]::OrdinalIgnoreCase)) {
                    $envMap[$key] = $to + $envMap[$key].Substring($from.Length)
                }
            }
        }

        # IMAGE_ROOTS 是消费者运行数据目录的读图白名单，不随权重重写（打包时已排除）。
        # 这里按消费者服务在目标机上的实际落盘位置重指：共卷形态（OCR_PAYLOAD=path）
        # 下 worker 只有认了这些根目录才读得到新上传的图，否则每次识别 403。
        if (@($eng.capabilities) -contains 'ocr' -or [string]$eng.sliceId -match 'paddle') {
            # 目标机上消费者自己的 uploads 一定保留：此刻可能还没落盘，web 首次上传时自建
            $own = @()
            foreach ($cid in @($eng.consumers | ForEach-Object { if ($_.service) { [string]$_.service } else { [string]$_ } })) {
                foreach ($s in @($app.services)) {
                    if ([string]$s.id -ne $cid) { continue }
                    $own += (Join-Path (Join-Path $servicesRoot ([string]$s.dir)) 'data\runtime\uploads')
                }
            }
            # 包里带过来的白名单是打包机的绝对路径，换机后是读不到的死路径，剔除；
            # 同机重装/升级时原目录仍在，保留它才读得到历史票据（行为不变）
            $carried = @($envMap['PADDLEOCR_IMAGE_ROOTS'] | Where-Object { $_ -and (Test-Path -LiteralPath $_) })
            $roots = @($carried + $own | Where-Object { $_ } | Select-Object -Unique)
            if ($roots.Count -gt 0) { $envMap['PADDLEOCR_IMAGE_ROOTS'] = ($roots -join ';') }
            # 消费者的模型家目录 / 缓存指向包内副本：web 的本地「模型已下载」探测才不假阴
            foreach ($cid in @($eng.consumers | ForEach-Object { if ($_.service) { [string]$_.service } else { [string]$_ } })) {
                foreach ($s in @($app.services)) {
                    if ([string]$s.id -ne $cid) { continue }
                    $cEnv = Join-Path (Join-Path $servicesRoot ([string]$s.dir)) '.env'
                    if (Test-Path -LiteralPath $cEnv) {
                        Set-EnvValue -Path $cEnv -Key 'PADDLEOCR_HOME' -Value $engDir
                        Set-EnvValue -Path $cEnv -Key 'PADDLE_PDX_CACHE_HOME' -Value (Join-Path $engDir 'weights\cache')
                    }
                }
            }
        }

        $enginePortMap += [pscustomobject]@{
            engine = [string]$eng.key; kind = $kind; label = $label
            port = [int]$port; original = [int]$eng.preferredPort; status = $status
        }
        $engineRuntime += [ordered]@{
            key = [string]$eng.key
            kind = $kind
            label = $label
            models = @($eng.models)
            capabilities = @($eng.capabilities)
            module = [string]$eng.module
            root = $engDir
            python = $python
            port = [int]$port
            healthPath = [string]$eng.healthPath
            bootTimeoutMs = [int]$eng.bootTimeoutMs
            env = $envMap
            ready = [bool]($python -and (Test-Path -LiteralPath $python))
            status = $status
        }
        continue
    }

    # WSL 单元：端口由镜像里的 unit.json 决定，这里只负责把单元拉起来并记录
    $status = ''
    if (-not $wslReady) {
        $status = 'WSL 运行时未导入'
        $engineFailures += "$label：$status"
    } else {
        Write-Host "  启动单元 $($eng.unit)（$label）…" -ForegroundColor Yellow
        & wsl.exe -d $wslDistroName -u root -- systemctl daemon-reload 2>$null | Out-Null
        & wsl.exe -d $wslDistroName -u root -- systemctl start ([string]$eng.unit) 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) {
            $status = "systemctl start $($eng.unit) 失败（exit=$LASTEXITCODE）"
            $engineFailures += "$label：$status"
        } else {
            $status = 'unit 已启动'
        }
        if (-not (Test-PortFree -Port $port)) {
            $engineFailures += "$label：单元端口 $port 在目标机器上已被占用（单元里写死了端口，需要手工改 unit.json 后重导镜像）"
        }
    }
    $enginePortMap += [pscustomobject]@{
        engine = [string]$eng.key; kind = $kind; label = $label
        port = [int]$port; original = [int]$eng.preferredPort; status = $status
    }
    $engineRuntime += [ordered]@{
        key = [string]$eng.key
        kind = $kind
        label = $label
        models = @($eng.models)
        capabilities = @($eng.capabilities)
        unit = [string]$eng.unit
        distro = $wslDistroName
        port = [int]$port
        healthPath = [string]$eng.healthPath
        bootTimeoutMs = [int]$eng.bootTimeoutMs
        env = @{}
        ready = [bool]$wslReady
        status = $status
    }
}

# 能力路由：包内唯一对外地址。8765 空闲就用它，消费者 .env 里的默认值因此无需改动
$routerPort = 0
if ($app.engines -and @($app.engines).Count -gt 0) {
    $preferred = 8765
    if ($app.router -and $app.router.preferredPort) { $preferred = [int]$app.router.preferredPort }
    if ($RouterPort -gt 0) {
        if (-not (Try-TakePort $RouterPort 'router')) {
            throw "指定的路由端口 $RouterPort 已被占用；请换一个或省略 -RouterPort"
        }
        $routerPort = $RouterPort
    } elseif (Try-TakePort $preferred 'router') {
        $routerPort = $preferred
    } else {
        $routerPort = Find-ServicePort $preferred 'router'
        Write-Host "路由端口 $preferred 已被占用，改用 $routerPort；消费者显式写 8765 的地址会被改写" -ForegroundColor DarkYellow
    }

    $routes = [ordered]@{}
    if ($app.router -and $app.router.routes) {
        foreach ($prop in $app.router.routes.PSObject.Properties) {
            $engines = @()
            foreach ($item in @($prop.Value.engines)) {
                if (-not $item) { continue }
                $match = @($engineRuntime) | Where-Object { $_.key -eq [string]$item.key } | Select-Object -First 1
                if ($match) {
                    $engines += [ordered]@{ key = $match.key; port = [int]$match.port; models = @($match.models); python = [string]$match.python }
                }
            }
            if ($engines.Count -gt 0) {
                $routes[$prop.Name] = [ordered]@{ prefixes = @($prop.Value.prefixes); engines = $engines }
            }
        }
    }

    $runtimeDir = Join-Path $InstallDir 'runtime'
    New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null
    [IO.File]::WriteAllText(
        (Join-Path $runtimeDir 'router.json'),
        ([ordered]@{ port = [int]$routerPort; routes = $routes } | ConvertTo-Json -Depth 10),
        (New-Object System.Text.UTF8Encoding($false))
    )
    [IO.File]::WriteAllText(
        (Join-Path $runtimeDir 'engines.json'),
        ([ordered]@{
            routerPort = [int]$routerPort
            distro = $wslDistroName
            engines = $engineRuntime
            failures = $engineFailures
        } | ConvertTo-Json -Depth 10),
        (New-Object System.Text.UTF8Encoding($false))
    )

    # 路由端口不是 8765 时，把消费者 .env 里显式写死 8765 的模型地址改过来。
    # 只改模型语义的键：RENDER_BASE_URL / MCP_BASE_URL 这类不能被误伤。
    if ($routerPort -ne 8765) {
        foreach ($svc in @($app.services)) {
            $svcDir = Join-Path $servicesRoot ([string]$svc.dir)
            $envPath = Join-Path $svcDir '.env'
            if (-not (Test-Path -LiteralPath $envPath)) { continue }
            $lines = @([IO.File]::ReadAllLines($envPath))
            for ($i = 0; $i -lt $lines.Count; $i++) {
                if ($lines[$i] -notmatch '^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$') { continue }
                $key = $Matches[1].ToUpperInvariant()
                $value = $Matches[2].Trim()
                if ($key -notmatch '(GATEWAY_URL$|^LLM_BASE_URL$|^ASR_BASE_URL$|^OCR_|_EMBED_|_RERANK_)') { continue }
                if ($key -match 'HOST$') { $lines[$i] = "$key=127.0.0.1"; continue }
                if ($key -match 'PORT$') { $lines[$i] = "$key=$routerPort"; continue }
                if ($value -match '^https?://[^/]+(/.*)?$') {
                    $pathPart = ''
                    if ($Matches[1]) { $pathPart = $Matches[1] }
                    $lines[$i] = "$key=http://127.0.0.1:$routerPort$pathPart"
                } elseif (-not $value) {
                    $lines[$i] = "$key=http://127.0.0.1:$routerPort"
                }
            }
            [IO.File]::WriteAllLines($envPath, [string[]]$lines, (New-Object System.Text.UTF8Encoding($false)))
        }
    }
    Write-Host "能力路由端口：$routerPort（包内 worker / WSL 引擎由它统一对外）" -ForegroundColor Green
}

# ---------------------------------------------------------------- 面板路径
$metaPath = Join-Path $boardDir 'data\services\_meta.json'
if (Test-Path -LiteralPath $metaPath) {
    $meta = Get-Content -LiteralPath $metaPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $meta | Add-Member -NotePropertyName projectsRoot -NotePropertyValue $servicesRoot -Force
    $metaJson = $meta | ConvertTo-Json -Depth 10
    [IO.File]::WriteAllText($metaPath, $metaJson, (New-Object System.Text.UTF8Encoding($false)))
}

$boardConfigPath = Join-Path $boardDir 'config\board.json'
$boardConfig = Get-Content -LiteralPath $boardConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
$boardConfig | Add-Member -NotePropertyName port -NotePropertyValue $BoardPort -Force
$boardConfigJson = $boardConfig | ConvertTo-Json -Depth 10
[IO.File]::WriteAllText($boardConfigPath, $boardConfigJson, (New-Object System.Text.UTF8Encoding($false)))

# ---------------------------------------------------------------- 依赖安装
$depFailures = @()
function Invoke-DependencyStep {
    param([string]$File, [string[]]$Arguments, [string]$WorkDir, [string]$Label)
    Write-Host "  → $Label" -ForegroundColor Yellow
    Push-Location -LiteralPath $WorkDir
    try {
        & $File @Arguments
        if ($LASTEXITCODE -ne 0) { throw "$Label 失败（exit=$LASTEXITCODE）" }
    } catch {
        $script:depFailures += "$Label：$($_.Exception.Message)"
        Write-Host "    $($_.Exception.Message)" -ForegroundColor Red
    } finally {
        Pop-Location
    }
}

if (-not $SkipDeps) {
    if (-not (Test-Path -LiteralPath (Join-Path $boardDir 'node_modules\express'))) {
        $npm = Get-Command npm -ErrorAction SilentlyContinue
        if (-not $npm) {
            throw '面板依赖未随包提供，且找不到 npm。请先安装 Node.js 18+，或换用完整包重试'
        }
        Invoke-DependencyStep -File 'npm' -Arguments @('install', '--omit=dev', '--no-audit', '--no-fund') -WorkDir $boardDir -Label '安装面板依赖（express / ejs）'
    }

    foreach ($svc in @($app.services)) {
        $svcDir = Join-Path $servicesRoot ([string]$svc.dir)
        if ($svc.packageJson -and -not $svc.bundledNodeModules) {
            $nodeRoot = $svcDir
            if ($svc.nodeRoot) { $nodeRoot = Join-Path $svcDir ([string]$svc.nodeRoot) }
            $pkgPath = Join-Path $nodeRoot 'package.json'
            $depCount = 0
            if (Test-Path -LiteralPath $pkgPath) {
                try {
                    $pkg = Get-Content -LiteralPath $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json
                    if ($pkg.PSObject.Properties['dependencies']) {
                        $depCount = @($pkg.dependencies.PSObject.Properties).Count
                    }
                } catch { }
            }
            if ($depCount -gt 0) {
                $npm = Get-Command npm -ErrorAction SilentlyContinue
                if ($npm) {
                    Invoke-DependencyStep -File 'npm' -Arguments @('install', '--omit=dev', '--no-audit', '--no-fund') -WorkDir $nodeRoot -Label "安装 $($svc.name) 的 npm 依赖"
                } else {
                    $depFailures += "$($svc.name)：有 $depCount 个 npm 依赖，但目标机器没有 npm"
                }
            }
        }

        if ($svc.requirements) {
            $reqPath = Join-Path $svcDir ([string]$svc.requirements)
            if (Test-Path -LiteralPath $reqPath) {
                $pythonCmd = Get-Command python -ErrorAction SilentlyContinue
                $pipFile = 'python'
                if ($svc.venv) {
                    # 启动脚本写死了 .venv\Scripts\python.exe：venv 不随包，必须在目标机器按同名路径重建
                    $venvDir = Join-Path $svcDir ([string]$svc.venv)
                    $venvPy = Join-Path $venvDir 'Scripts\python.exe'
                    if (-not (Test-Path -LiteralPath $venvPy)) {
                        if ($pythonCmd) {
                            Write-Host "  → 重建虚拟环境 $($svc.venv)（$($svc.name)）" -ForegroundColor Yellow
                            & $pythonCmd.Source -m venv $venvDir
                            if ($LASTEXITCODE -ne 0) {
                                $depFailures += "$($svc.name)：python -m venv $($svc.venv) 失败（exit=$LASTEXITCODE）"
                            }
                        } else {
                            $depFailures += "$($svc.name)：启动脚本依赖 $($svc.venv)，但目标机器没有 python，无法重建"
                        }
                    }
                    if (Test-Path -LiteralPath $venvPy) { $pipFile = $venvPy }
                }
                if ($pythonCmd -or ($pipFile -ne 'python')) {
                    # --no-cache-dir：避免目标机器上旧 pip 缓存被占用/权限不足导致整包安装失败
                    Invoke-DependencyStep -File $pipFile -Arguments @('-m', 'pip', 'install', '--no-cache-dir', '-r', $reqPath) -WorkDir $svcDir -Label "安装 $($svc.name) 的 Python 依赖"
                } else {
                    $depFailures += "$($svc.name)：需要 Python 依赖，但目标机器没有 python"
                }
            }
        }

        if ($svc.goMod) {
            Write-Host "  ! $($svc.name) 是 Go 工程：安装脚本不自动 go build，请确认目录内已有可执行文件" -ForegroundColor DarkYellow
        }
    }
}

# ---------------------------------------------------------------- 端口记录
$portMapPath = Join-Path $InstallDir 'port-map.json'
$portMapDoc = [ordered]@{
    appId = $appId
    appName = $appName
    version = $version
    installedAt = (Get-Date).ToString('s')
    installDir = $InstallDir
    boardPort = [int]$BoardPort
    routerPort = [int]$routerPort
    wslDistro = $wslDistroName
    services = $portMap
    engines = $enginePortMap
    resources = $resourcePortMap
    fixedPortWarnings = $fixedWarnings
    dependencyFailures = $depFailures
    engineFailures = $engineFailures
    resourceFailures = $resourceFailures
}
[IO.File]::WriteAllText($portMapPath, ($portMapDoc | ConvertTo-Json -Depth 8), (New-Object System.Text.UTF8Encoding($false)))

# ---------------------------------------------------------------- 桌面快捷方式
$shortcutPath = ''
if (-not $NoShortcut) {
    $desktop = [Environment]::GetFolderPath('Desktop')
    if ($desktop -and (Test-Path -LiteralPath $desktop)) {
        $shortcutName = [string]$app.install.shortcutName
        if (-not $shortcutName) { $shortcutName = "$appName · 运维平台" }
        $shortcutPath = Join-Path $desktop ("$shortcutName.lnk")
        $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $runScript = Join-Path $InstallDir 'run.ps1'

        function New-AppShortcut {
            param([string]$Path)
            $ws = New-Object -ComObject WScript.Shell
            $sc = $ws.CreateShortcut($Path)
            $sc.TargetPath = $psExe
            $sc.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$runScript`""
            $sc.WorkingDirectory = $InstallDir
            $sc.Description = "$appName · 阉割版服务运维平台"
            $sc.IconLocation = "$psExe,0"
            $sc.Save()
        }

        try {
            New-AppShortcut -Path $shortcutPath
        } catch {
            Write-Host "桌面直接创建被拦截：$($_.Exception.Message)" -ForegroundColor Yellow
            try {
                $tmp = Join-Path ([IO.Path]::GetTempPath()) ('sb-app-' + [guid]::NewGuid().ToString('n') + '.lnk')
                New-AppShortcut -Path $tmp
                $node = Get-Command node -ErrorAction SilentlyContinue
                if (-not $node) { throw 'node 不在 PATH 里，无法复制快捷方式' }
                & node -e "require('fs').copyFileSync(process.argv[1], process.argv[2])" $tmp $shortcutPath
                Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
            } catch {
                $shortcutPath = ''
                Write-Host "未能创建桌面快捷方式：$($_.Exception.Message)（可手工运行 $runScript）" -ForegroundColor Yellow
            }
        }
    }
}

# ---------------------------------------------------------------- 汇总
Write-Host ""
Write-Host "=== 安装完成 ===" -ForegroundColor Green
Write-Host "面板地址：http://127.0.0.1:$BoardPort/"
Write-Host "安装目录：$InstallDir"
if ($shortcutPath) { Write-Host "桌面入口：$shortcutPath" }
Write-Host ""
Write-Host "服务端口："
if ($portMap.Count -eq 0) {
    Write-Host "  （本包没有需要分配端口的服务）"
} else {
    $portMap | Format-Table -AutoSize name, key, original, port | Out-Host
}
if ($resourcePortMap.Count -gt 0) {
    Write-Host "软依赖资源："
    $resourcePortMap | Format-Table -AutoSize label, port, ready, status | Out-Host
}
if ($resourceFailures.Count -gt 0) {
    Write-Host "资源运行时提醒（对应能力可能不可用）：" -ForegroundColor Yellow
    $resourceFailures | ForEach-Object { Write-Host "  - $_" -ForegroundColor Yellow }
}
if ($fixedWarnings.Count -gt 0) {
    Write-Host "固定端口提醒：" -ForegroundColor Yellow
    $fixedWarnings | ForEach-Object { Write-Host "  - $_" -ForegroundColor Yellow }
}
if ($depFailures.Count -gt 0) {
    Write-Host "依赖安装失败（服务可能起不来）：" -ForegroundColor Red
    $depFailures | ForEach-Object { Write-Host "  - $_" -ForegroundColor Red }
}
Write-Host ""
Write-Host "下一步：双击桌面入口，或运行 $InstallDir\run.ps1" -ForegroundColor Cyan
Write-Host "端口记录：$portMapPath" -ForegroundColor DarkGray

if ($StartNow) {
    & (Join-Path $InstallDir 'run.ps1')
}

<#
    Nginx 入口启停薄壳（data/services/nginx.json 的 control 指向这里）。

    平台只会用 `powershell -File <script> <args>` 执行控制动作，不直接跑 exe，
    所以「去哪儿找 nginx.exe」「先不先重算站点」「配置不通过怎么收场」都收在这一个文件里。

    用法：
      start-nginx.ps1 start    # 幂等：没在跑就拉起；已在跑就重算站点后 reload
      start-nginx.ps1 stop     # nginx -s quit 优雅退出（等现有连接处理完）
      start-nginx.ps1 reload   # 重算站点 + nginx -t + reload（没在跑则直接启动）
      start-nginx.ps1 status   # 打印监听与 PID；在跑退出 0，否则 1
      start-nginx.ps1 test     # 只重算站点并做 nginx -t，不碰进程

    站点不是手写的：scripts\control\gen-nginx-sites.js 按 data/services/*.json 里声明了
    webPath 的服务 + config/board.json 生成 conf\sites\services.conf。
    端口 80 与 data/services/nginx.json 的 port.value 必须一致。
#>
param(
    [Parameter(Position = 0)]
    [ValidateSet('start', 'stop', 'reload', 'status', 'test')]
    [string]$Action = 'start'
)

$ErrorActionPreference = 'Stop'

# 本机 nginx / node 路径真源在 config/local.json（整目录 gitignore），模板里不写绝对路径。
$localCfgPath = Join-Path $PSScriptRoot '..\..\config\local.json'
$localCfg = if (Test-Path -LiteralPath $localCfgPath) { Get-Content -LiteralPath $localCfgPath -Raw -Encoding UTF8 | ConvertFrom-Json } else { $null }
$localPaths = if ($localCfg -and $localCfg.paths) { $localCfg.paths } else { [pscustomobject]@{} }

$nginxRoot = [string]$localPaths.nginxRoot
$nginxExe = Join-Path $nginxRoot 'nginx.exe'
$confArg = 'conf/nginx.conf'
$pidFile = Join-Path $nginxRoot 'logs\nginx.pid'
$errorLog = Join-Path $nginxRoot 'logs\error.log'
$port = 80

# 脚本在 scripts\control\ 下，工程根要往上退两级
$boardRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$generator = Join-Path $boardRoot 'scripts\control\gen-nginx-sites.js'

function Fail {
    param([string]$Message)
    # 直写 stderr：平台对 start 的 stdio 是丢弃的，但对 stop 会抓 stderr 回页面
    [Console]::Error.WriteLine($Message)
    exit 1
}

function Find-Node {
    $onPath = Get-Command 'node.exe' -ErrorAction SilentlyContinue
    if ($onPath) { return $onPath.Source }
    $fallback = [string]$localPaths.nodeExe
    if (Test-Path $fallback) { return $fallback }
    return $null
}

function Get-NginxPid {
    if (-not (Test-Path $pidFile)) { return $null }
    $raw = Get-Content $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $raw) { return $null }
    $parsed = 0
    if ([int]::TryParse(([string]$raw).Trim(), [ref]$parsed)) { return $parsed }
    return $null
}

# 只认"nginx 进程 + pid 文件"，不能只看端口：80 被 IIS / HTTP.sys 顶着时端口照样在监听，
# 那时把 start 当成"已在运行"会静默返回成功，实际请求打到了别人身上。
function Test-NginxRunning {
    $nginxPid = Get-NginxPid
    if (-not $nginxPid) { return $false }
    $proc = Get-Process -Id $nginxPid -ErrorAction SilentlyContinue
    return [bool]($proc -and $proc.ProcessName -eq 'nginx')
}

function Test-EntryListening {
    $listener = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    return [bool]$listener
}

function Invoke-NginxCli {
    param([string[]]$NginxArgs)
    # nginx 把常规输出写到 stderr，$ErrorActionPreference='Stop' 会把它当异常；
    # 这里只看退出码，输出原样收起来供失败时打印。
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = & $nginxExe '-p' $nginxRoot '-c' $confArg @NginxArgs 2>&1
        return @{ code = $LASTEXITCODE; output = @($output) }
    } finally {
        $ErrorActionPreference = $previous
    }
}

function Update-Sites {
    if (-not (Test-Path $generator)) { Fail "找不到站点生成脚本：$generator" }
    $node = Find-Node
    if (-not $node) { Fail '找不到 node.exe：无法按 data/services 生成 nginx 站点配置' }

    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $node $generator
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previous
    }
    if ($code -ne 0) { Fail "站点配置生成失败（node exit=$code）" }
}

# 先重算再 nginx -t：配置错了就在这里停住，绝不让一个坏配置把正在跑的入口 reload 掉。
function Assert-Config {
    Update-Sites
    $result = Invoke-NginxCli -NginxArgs @('-t')
    if ($result.code -ne 0) {
        $result.output | ForEach-Object { Write-Host $_ }
        Fail "nginx 配置检查未通过（exit=$($result.code)），未改动正在运行的实例"
    }
}

function Start-Entry {
    if (Test-NginxRunning) {
        Assert-Config
        $result = Invoke-NginxCli -NginxArgs @('-s', 'reload')
        if ($result.code -ne 0) {
            $result.output | ForEach-Object { Write-Host $_ }
            Fail "nginx reload 失败（exit=$($result.code)）：旧配置仍在生效"
        }
        exit 0
    }

    # 端口被别的程序占着（IIS / HTTP.sys / 别的 web server）：不抢端口，如实报出来。
    $listener = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($listener) {
        $owner = Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue
        $ownerName = if ($owner) { $owner.ProcessName } else { '未知进程' }
        Fail "端口 $port 已被 $ownerName(PID $($listener.OwningProcess)) 占用：腾退占用方，不要改业务端口"
    }

    Assert-Config

    # 不用 -Wait：先拿到进程，等它就绪后自己 WaitForExit，壳进程与 nginx 同生共死——
    # 平台记的是壳进程的 PID，壳在，doStop 的"优先用平台拉起的进程"才指得准。
    $process = Start-Process -FilePath $nginxExe `
        -ArgumentList @('-p', $nginxRoot, '-c', $confArg) `
        -WorkingDirectory $nginxRoot -WindowStyle Hidden -PassThru

    for ($i = 0; $i -lt 25; $i++) {
        Start-Sleep -Milliseconds 200
        if (Test-EntryListening) {
            $process.WaitForExit()
            exit 0
        }
        if ($process.HasExited) { break }
    }

    if (Test-Path $errorLog) {
        Get-Content $errorLog -Tail 10 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host $_ }
    }
    Fail "nginx 未能在 5s 内监听 $port：看 $errorLog"
}

function Stop-Entry {
    if (-not (Test-NginxRunning)) { exit 0 }

    $result = Invoke-NginxCli -NginxArgs @('-s', 'quit')
    for ($i = 0; $i -lt 75; $i++) {
        Start-Sleep -Milliseconds 200
        if (-not (Test-NginxRunning) -and -not (Test-EntryListening)) { exit 0 }
    }

    $result.output | ForEach-Object { Write-Host $_ }
    Fail "nginx 未在 15s 内退出（exit=$($result.code)）：看 $errorLog"
}

switch ($Action) {
    'start'  { Start-Entry }
    'reload' { Start-Entry }
    'stop'   { Stop-Entry }
    'test'   { Assert-Config; exit 0 }
    'status' {
        $running = Test-NginxRunning
        $listening = Test-EntryListening
        $state = if ($running) { 'running' } else { 'stopped' }
        Write-Host "nginx: $state · 端口 ${port}: $(if ($listening) { 'listening' } else { 'free' })"
        if ($running) { Write-Host "PID: $(Get-NginxPid) · 根目录: $nginxRoot" }
        if ($running -and $listening) { exit 0 }
        exit 1
    }
}

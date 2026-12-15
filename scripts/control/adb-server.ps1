<#
    ADB server 启停薄壳（给看板的 adb 卡片用）。

    平台只会用 `powershell -File <script> <args>` 执行 control.start.script，
    不能直接指向 adb.exe，所以这里转一道；"去哪儿找 adb.exe"也收在这一个地方。

    用法：
      adb-server.ps1 start   # 幂等：已在监听就直接返回 0
      adb-server.ps1 stop    # adb kill-server，让 server 自己收尾

    端口 5037 与 data/services/adb.json 的 port.value 必须一致；
    设了 ANDROID_ADB_SERVER_PORT 的话两处都要改。
#>
param(
    [Parameter(Position = 0)]
    [ValidateSet('start', 'stop')]
    [string]$Action = 'start'
)

$ErrorActionPreference = 'Stop'
$port = 5037

# 本机 adb 路径真源在 config/local.json（整目录 gitignore），模板里不写绝对路径。
$localCfgPath = Join-Path $PSScriptRoot '..\..\config\local.json'
$localCfg = if (Test-Path -LiteralPath $localCfgPath) { Get-Content -LiteralPath $localCfgPath -Raw -Encoding UTF8 | ConvertFrom-Json } else { $null }
$localPaths = if ($localCfg -and $localCfg.paths) { $localCfg.paths } else { [pscustomobject]@{} }

function Find-Adb {
    $candidates = @()
    if ($env:ANDROID_SDK_ROOT) { $candidates += (Join-Path $env:ANDROID_SDK_ROOT 'platform-tools\adb.exe') }
    if ($env:ANDROID_HOME) { $candidates += (Join-Path $env:ANDROID_HOME 'platform-tools\adb.exe') }
    if ($localPaths.adbExe) { $candidates += [string]$localPaths.adbExe }
    $onPath = Get-Command 'adb.exe' -ErrorAction SilentlyContinue
    if ($onPath) { $candidates += $onPath.Source }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path $candidate)) { return $candidate }
    }
    return $null
}

$adb = Find-Adb
if (-not $adb) {
    # 退出码非 0 才会在卡片上显示"启动失败"；静默成功比报错更难查
    Write-Error '找不到 adb.exe：检查 ANDROID_SDK_ROOT / ANDROID_HOME，或 config/local.json 的 paths.adbExe'
    exit 1
}

<#
    adb 会把 "* daemon not running; starting now" 写到 stderr：
      1. 在 $ErrorActionPreference='Stop' 下，这会被当成 NativeCommandError 直接终止脚本，
         卡片显示"启动失败"，而 server 其实已经起来了；
      2. 也不能用 Start-Process -Wait——adb 会 fork 出常驻 server，-Wait 会一直等下去。
    所以只临时降级到 Continue，把两路输出吞掉，只认真实退出码。
#>
function Invoke-Adb {
    param([string[]]$AdbArgs)
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $adb @AdbArgs 2>&1 | Out-Null
        return $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previous
    }
}

<#
    无线（热点 / 同网段）设备重连。
    adb server 一换进程连接列表就空了：电脑重启、看板点「停止/启动」、手动 kill-server
    之后，USB 那台会在，无线那台必须重新 connect 才回得来，而它的 IP 由热点 DHCP 发，
    没法写死在代码里。地址收在同目录的 adb-wifi.txt（每行一个 IP:5555，# 开头是注释），
    启 server 时顺手连一遍；连不上的静默跳过——手机没开热点是常态，不该让 start 报错。
#>
function Reconnect-Wifi {
    $file = Join-Path $PSScriptRoot 'adb-wifi.txt'
    if (-not (Test-Path $file)) { return }
    foreach ($line in (Get-Content -Path $file -Encoding UTF8)) {
        $addr = "$line".Trim()
        if (-not $addr -or $addr.StartsWith('#')) { continue }
        Invoke-Adb @('connect', $addr) | Out-Null
    }
}

<#
    反向隧道：手机上填 127.0.0.1:<端口>，请求经 adbd 转发到本机同名端口。
    ScanVault 的 App 走这条（资产库 {{PORT}}）——Windows 防火墙默认拦入站，
    让手机直连局域网 IP 还得管理员放行，隧道不用。

    adb reverse 挂在 transport 上：server 换进程、设备重连都会清空，
    所以和 Reconnect-Wifi 一样，每次 start 都补一遍（幂等，重复执行无副作用）。
    端口和 data/services/ScanVault.json 的 port 保持一致；新增服务往 $reversePorts 里加。
#>
function Register-Reverse {
    # 反向隧道端口不能写进仓库（会暴露本机服务端口），从 config/local.json 读
    $reversePorts = @()
    if ($localPaths.reversePorts) { $reversePorts = @($localPaths.reversePorts) }
    $devices = @()
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $devices = & $adb devices 2>&1 |
            Where-Object { $_ -match '\sdevice$' } |
            ForEach-Object { ("$_" -split '\s+')[0] }
    } finally {
        $ErrorActionPreference = $previous
    }
    foreach ($serial in $devices) {
        foreach ($reversePort in $reversePorts) {
            Invoke-Adb @('-s', $serial, 'reverse', "tcp:$reversePort", "tcp:$reversePort") | Out-Null
        }
    }
}

if ($Action -eq 'stop') {
    Invoke-Adb @('kill-server') | Out-Null
    exit 0
}

# 幂等：server 已在监听就别再起一个。重复 start 会顶掉旧 server，
# 正在跑的 adb install / logcat 会一起断掉。
$listening = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if ($listening) {
    Reconnect-Wifi
    Register-Reverse
    exit 0
}

$code = Invoke-Adb @('start-server')
# server 是新起的，无线设备一定还没连上：补一遍；反向隧道同样要重建
Reconnect-Wifi
Register-Reverse
exit $code

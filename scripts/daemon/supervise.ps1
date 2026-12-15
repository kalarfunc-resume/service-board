<#
.SYNOPSIS
  单服务保活循环：探测端口，掉线就用服务卡自己的启动脚本拉起，崩溃后延迟重启。

.DESCRIPTION
  由 install-daemon.ps1 注册成「登录时运行」的计划任务，一个服务一个任务。
  设计要点：
   1. 看板服务卡（data/services/<id>.json）是唯一真源：端口从 port.file/key/fallback
      解析，启动命令用 control.start.script，工作目录用 workDir。这里不复制第二份配置。
   2. 探测只做 TCP connect，不发 HTTP /health —— 避免给刚修完「health 不写日志」的服务
      再制造探活日志；也避免依赖服务自己的探活语义。
   3. 尊重人工停止：data/daemon/paused/<id> 标记存在时完全不拉起（看板 stop 会写这个标记，
      start/restart 会清除）。否则守护会和「点停止」打架，变成按了停又自己起来。
   4. 单实例：任务设置 MultipleInstances=IgnoreNew；脚本内再加一把互斥锁兜底。
   5. 日志只记状态迁移（拉起 / 掉线 / 被暂停 / 异常），不记每次探活，省磁盘。

.PARAMETER Id
  服务卡 id（data/services/<id>.json）。

.PARAMETER BoardRoot
  ServiceBoard 工程根。默认从本脚本位置向上推两层。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\daemon\supervise.ps1 -Id AgentBPM
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Id,
  [string]$BoardRoot
)

$ErrorActionPreference = 'Stop'
# 不能在 param 默认值里读 $PSScriptRoot：CmdletBinding + powershell.exe -File 时它还是空串
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $scriptDir) { $scriptDir = $PSScriptRoot }
if ([string]::IsNullOrWhiteSpace($BoardRoot)) { $BoardRoot = Split-Path -Parent (Split-Path -Parent $scriptDir) }
$manifestPath = Join-Path $BoardRoot 'config\daemon.json'
if (-not (Test-Path -LiteralPath $manifestPath)) { $manifestPath = Join-Path $BoardRoot 'config-simple\daemon.json' }
$cardPath = Join-Path $BoardRoot "data\services\$Id.json"
$metaPath = Join-Path $BoardRoot 'data\services\_meta.json'
$pauseDir = Join-Path $BoardRoot "data\daemon\paused"
$logDir = Join-Path $BoardRoot 'logs\daemon'
$logPath = Join-Path $logDir "$Id.log"
# 每个服务一份日志便于单独看；再写一份汇总日志，供看板聚合日志页统一读取
$commonLogPath = Join-Path $logDir 'guard.log'

function Write-DaemonLog([string]$Text) {
  try {
    if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
    $line = '{0} {1} {2}' -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:sszzz'), $Id, $Text
    Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8
    Add-Content -LiteralPath $commonLogPath -Value $line -Encoding UTF8
  } catch {
    # 日志写失败不能影响保活
  }
}

function Get-ManifestValue($Manifest, [string]$Name, $Default) {
  $prop = $Manifest.PSObject.Properties[$Name]
  if ($null -eq $prop -or $null -eq $prop.Value -or [string]$prop.Value -eq '') { return $Default }
  return $prop.Value
}

function Prune-OldLogs([int]$Days) {
  try {
    if ($Days -le 0 -or -not (Test-Path -LiteralPath $logDir)) { return }
    $cutoff = (Get-Date).AddDays(-$Days)
    Get-ChildItem -LiteralPath $logDir -Filter '*.log' -File -ErrorAction SilentlyContinue |
      Where-Object { $_.LastWriteTime -lt $cutoff } |
      Remove-Item -Force -ErrorAction SilentlyContinue
  } catch {
    # 清理失败只影响磁盘占用，继续保活
  }
}

function Resolve-Under([string]$Base, [string]$Value) {
  if ([System.IO.Path]::IsPathRooted($Value)) { return $Value }
  return Join-Path $Base ($Value -replace '^\./', '')
}

function Resolve-Port($Card, [string]$ProjectsRoot) {
  $portSpec = $Card.port
  if ($null -eq $portSpec) { return $null }
  if ($portSpec -is [int] -or $portSpec -is [long]) { return [int]$portSpec }
  if ($portSpec -is [string]) {
    $n = 0
    if ([int]::TryParse($portSpec, [ref]$n)) { return $n }
    return $null
  }
  if ($null -ne $portSpec.value) { return [int]$portSpec.value }
  $fallback = if ($null -ne $portSpec.fallback) { [int]$portSpec.fallback } else { $null }
  if ($portSpec.file -and $portSpec.key) {
    $workRel = if ($Card.workDir) { [string]$Card.workDir } else { '' }
    $baseDir = if ($workRel) { Resolve-Under $ProjectsRoot $workRel } else { $ProjectsRoot }
    $envPath = Resolve-Under $baseDir ([string]$portSpec.file)
    if (Test-Path -LiteralPath $envPath) {
      $pattern = '^\s*' + [regex]::Escape([string]$portSpec.key) + '\s*=\s*"?([0-9]+)"?\s*(?:#.*)?$'
      foreach ($line in (Get-Content -LiteralPath $envPath)) {
        if ($line -match $pattern) {
          $n = 0
          if ([int]::TryParse($Matches[1], [ref]$n)) { return $n }
        }
      }
    }
  }
  return $fallback
}

function Test-PortOpen([string]$HostName, [int]$Port) {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $task = $client.ConnectAsync($HostName, $Port)
    if ($task.Wait(300)) { return $client.Connected }
    return $false
  } catch { return $false } finally { $client.Dispose() }
}

if (-not (Test-Path -LiteralPath $manifestPath)) { throw "缺少守护清单：$manifestPath" }
if (-not (Test-Path -LiteralPath $cardPath)) { throw "服务卡不存在：$cardPath" }
$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($manifest.services -notcontains $Id) { throw "$Id 不在守护清单里：$manifestPath" }
$meta = Get-Content -LiteralPath $metaPath -Raw -Encoding UTF8 | ConvertFrom-Json
$projectsRoot = [string]$meta.projectsRoot
$pollSeconds = [int](Get-ManifestValue $manifest 'pollSeconds' 10)
$restartDelaySeconds = [int](Get-ManifestValue $manifest 'restartDelaySeconds' 5)
$logDays = [int](Get-ManifestValue $manifest 'logDays' 7)
$pauseFile = Join-Path $pauseDir $Id
Prune-OldLogs $logDays

function Read-Spec {
  $card = Get-Content -LiteralPath $cardPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $startSpec = if ($card.control) { $card.control.start } else { $null }
  if (-not $startSpec -or -not $startSpec.script) { throw "$Id 没有 control.start.script，无法守护" }
  $workRel = if ($card.workDir) { [string]$card.workDir } else { '' }
  $workDir = if ($workRel) { Resolve-Under $projectsRoot $workRel } else { $projectsRoot }
  $startScript = Resolve-Under $workDir ([string]$startSpec.script)
  if (-not (Test-Path -LiteralPath $startScript)) { throw "启动脚本不存在：$startScript" }
  $port = Resolve-Port -Card $card -ProjectsRoot $projectsRoot
  if (-not $port) { throw "$Id 解析不到端口，无法探测" }
  $hostName = if ($card.host) { [string]$card.host } else { '127.0.0.1' }
  $scriptArgs = if ($startSpec.args) { @($startSpec.args) } else { @() }
  return [pscustomobject]@{
    WorkDir = $workDir
    Script = $startScript
    Args = $scriptArgs
    HostName = $hostName
    Port = $port
  }
}

$mutexName = 'ServiceBoard-Daemon-' + $Id
$createdNew = $false
$mutex = [System.Threading.Mutex]::new($true, $mutexName, [ref]$createdNew)
if (-not $createdNew) {
  Write-DaemonLog "已有守护实例在运行，本实例退出"
  $mutex.Dispose()
  exit 0
}

$spec = Read-Spec
Write-DaemonLog "守护启动 host=$($spec.HostName) port=$($spec.Port) script=$($spec.Script)"
try {
  while ($true) {
    if (Test-Path -LiteralPath $pauseFile) {
      Start-Sleep -Seconds $pollSeconds
      continue
    }
    # 每轮重读服务卡：看板「改端口」改的是服务自己的 .env，不重读会把新端口误判为离线
    try {
      $spec = Read-Spec
    } catch {
      Write-DaemonLog "读取服务卡失败：$($_.Exception.Message)"
      Start-Sleep -Seconds $pollSeconds
      continue
    }
    if (Test-PortOpen -HostName $spec.HostName -Port $spec.Port) {
      Start-Sleep -Seconds $pollSeconds
      continue
    }

    Write-DaemonLog "检测到服务离线，守护准备拉起：$($spec.Script)"
    $child = Start-Process -FilePath 'powershell' `
      -ArgumentList (@('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"{0}"' -f $spec.Script)) + @($spec.Args)) `
      -WorkingDirectory $spec.WorkDir -WindowStyle Hidden -PassThru
    Write-DaemonLog "守护已拉起服务 $Id，PID=$($child.Id)，脚本=$($spec.Script)"
    # 前台启动脚本：进程退出即视为掉线。看板点「停止」不写暂停标记，守护会继续拉起；
    # 只有「关闭守护」才写标记，那种情况才停在这里。
    $child.WaitForExit()
    if (Test-Path -LiteralPath $pauseFile) {
      Write-DaemonLog "服务退出且守护已关闭（存在暂停标记），不再拉起"
    } else {
      Write-DaemonLog "守护监测到服务退出 code=$($child.ExitCode)，${restartDelaySeconds}s 后重新拉起"
      Start-Sleep -Seconds $restartDelaySeconds
    }
  }
} finally {
  $mutex.Dispose()
}

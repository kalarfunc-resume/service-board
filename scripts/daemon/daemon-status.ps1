<#
.SYNOPSIS
  一眼看清守护任务的状态：是否注册、最后一次运行结果、是否被人工暂停、端口是否在线。

.DESCRIPTION
  只读脚本，不改任何东西。status 把「计划任务在不在」和「服务卡在线不在线」分开看，
  两者都可能出故障：任务没了=没有守护；任务在但服务掉=正在/等待拉起；有暂停标记=人工停过。

.PARAMETER BoardRoot
  ServiceBoard 工程根。默认从本脚本位置向上推两层。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\daemon\daemon-status.ps1
#>
[CmdletBinding()]
param([string]$BoardRoot)

$ErrorActionPreference = 'Stop'
# 不能在 param 默认值里读 $PSScriptRoot：CmdletBinding + powershell.exe -File 时它还是空串
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $scriptDir) { $scriptDir = $PSScriptRoot }
if ([string]::IsNullOrWhiteSpace($BoardRoot)) { $BoardRoot = Split-Path -Parent (Split-Path -Parent $scriptDir) }
$manifestPath = Join-Path $BoardRoot 'config\daemon.json'
if (-not (Test-Path -LiteralPath $manifestPath)) { $manifestPath = Join-Path $BoardRoot 'config-simple\daemon.json' }
$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$prefix = [string]$manifest.taskPrefix
if ([string]::IsNullOrWhiteSpace($prefix)) { $prefix = 'ServiceBoard-Daemon-' }
$meta = Get-Content -LiteralPath (Join-Path $BoardRoot 'data\services\_meta.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$projectsRoot = [string]$meta.projectsRoot
$pauseDir = Join-Path $BoardRoot 'data\daemon\paused'

function Resolve-Under([string]$Base, [string]$Value) {
  if ([System.IO.Path]::IsPathRooted($Value)) { return $Value }
  return Join-Path $Base ($Value -replace '^\./', '')
}

function Resolve-Port($Card) {
  $p = $Card.port
  if ($null -eq $p) { return $null }
  if ($p -is [int] -or $p -is [long]) { return [int]$p }
  if ($p -is [string]) {
    $n = 0
    if ([int]::TryParse($p, [ref]$n)) { return $n }
    return $null
  }
  if ($null -ne $p.value) { return [int]$p.value }
  $fallback = if ($null -ne $p.fallback) { [int]$p.fallback } else { $null }
  if ($p.file -and $p.key) {
    $workRel = if ($Card.workDir) { [string]$Card.workDir } else { '' }
    $baseDir = if ($workRel) { Resolve-Under $projectsRoot $workRel } else { $projectsRoot }
    $envPath = Resolve-Under $baseDir ([string]$p.file)
    if (Test-Path -LiteralPath $envPath) {
      $pattern = '^\s*' + [regex]::Escape([string]$p.key) + '\s*=\s*"?([0-9]+)"?\s*(?:#.*)?$'
      foreach ($line in (Get-Content -LiteralPath $envPath)) {
        if ($line -match $pattern) { return [int]$Matches[1] }
      }
    }
  }
  return $fallback
}

function Test-PortOpen([string]$HostName, [int]$Port) {
  $c = New-Object System.Net.Sockets.TcpClient
  try { $t = $c.ConnectAsync($HostName, $Port); if ($t.Wait(250)) { return $c.Connected }; return $false }
  catch { return $false } finally { $c.Dispose() }
}

$rows = @()
foreach ($id in $manifest.services) {
  $cardPath = Join-Path $BoardRoot "data\services\$id.json"
  if (-not (Test-Path -LiteralPath $cardPath)) {
    $rows += [pscustomobject]@{ Id = $id; Task = '缺卡'; State = '-'; Paused = '-'; Port = '-'; Online = '-' }
    continue
  }
  $card = Get-Content -LiteralPath $cardPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $name = $prefix + $id
  $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  $info = if ($task) { Get-ScheduledTaskInfo -TaskName $name -ErrorAction SilentlyContinue } else { $null }
  $port = Resolve-Port -Card $card
  $hostName = if ($card.host) { [string]$card.host } else { '127.0.0.1' }
  $rows += [pscustomobject]@{
    Id = $id
    Task = if ($task) { $task.State } else { '未注册' }
    State = if ($info) { $info.LastTaskResult } else { '-' }
    Paused = if (Test-Path -LiteralPath (Join-Path $pauseDir $id)) { '是' } else { '否' }
    Port = if ($port) { $port } else { '-' }
    Online = if ($port -and (Test-PortOpen -HostName $hostName -Port $port)) { '是' } else { '否' }
  }
}

$rows | Format-Table -AutoSize

<#
.SYNOPSIS
  卸载守护任务（只删本平台的 ServiceBoard-Daemon-* 任务，不碰服务进程）。

.DESCRIPTION
  卸载后服务进程照常跑，只是没有自动拉起。看板「关闭守护」还会写暂停标记防止残留任务误拉起；
  命令行直接卸载默认不动标记，若要一并清掉加 -ClearPaused。

.PARAMETER Id
  只卸载一个服务；不给则卸载清单里全部。

.PARAMETER All
  卸载所有 ServiceBoard-Daemon-* 任务（含已从清单删除的残留）。

.PARAMETER ClearPaused
  同时删除 data/daemon/paused/<id> 标记。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\daemon\uninstall-daemon.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\daemon\uninstall-daemon.ps1 -Id AgentBPM
#>
[CmdletBinding()]
param(
  [string]$BoardRoot,
  [string]$Id,
  [switch]$All,
  [switch]$ClearPaused
)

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

if ($Id) { $names = @($prefix + $Id) }
elseif ($All) {
  $names = @(Get-ScheduledTask -ErrorAction SilentlyContinue |
    Where-Object { $_.TaskName -like "$prefix*" } | ForEach-Object { $_.TaskName })
}
else { $names = @($manifest.services | ForEach-Object { $prefix + $_ }) }

foreach ($name in $names) {
  $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  if ($task) {
    # 先停掉正在跑的守护循环：只 Unregister 不会结束已启动的任务实例，
    # 它还能在用户点「停止」后把服务重新拉起来（端口被新 PID 占用）。
    try {
      if ($task.State -eq 'Running') {
        Stop-ScheduledTask -TaskName $name -ErrorAction Stop
        Write-Host "已停止守护实例：$name"
      }
    } catch {
      # 任务可能刚好退出，停不到就算了；暂停标记已经写好，不会再拉起
    }
    Unregister-ScheduledTask -TaskName $name -Confirm:$false
    Write-Host "已卸载：$name"
  } else {
    Write-Host "任务不存在（跳过）：$name"
  }
}

if ($ClearPaused) {
  $pauseDir = Join-Path $BoardRoot 'data\daemon\paused'
  if (Test-Path -LiteralPath $pauseDir) {
    $targets = if ($Id) { @($Id) } else { @($manifest.services) }
    foreach ($sid in $targets) {
      $marker = Join-Path $pauseDir $sid
      if (Test-Path -LiteralPath $marker) {
        Remove-Item -LiteralPath $marker -Force
        Write-Host "已清除暂停标记：$sid"
      }
    }
  }
}

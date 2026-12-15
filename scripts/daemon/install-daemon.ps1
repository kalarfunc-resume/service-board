<#
.SYNOPSIS
  把 config/daemon.json 里的服务注册成「登录时自启 + 崩溃重启」的 Windows 计划任务。

.DESCRIPTION
  每个服务一个任务：ServiceBoard-Daemon-<id>，动作是 powershell -File supervise.ps1 -Id <id>。
  用系统自带计划任务，不依赖 NSSM / WinSW 等第三方二进制，也不需要把服务改成 Windows Service。

  幂等：重复安装会覆盖同名任务（-Force），不会重复注册。
  清单里删掉的服务会被卸载（--prune），避免"清单改了、旧任务还在"。

.PARAMETER BoardRoot
  ServiceBoard 工程根。默认从本脚本位置向上推两层。

.PARAMETER Id
  只注册一个服务（看板卡片上的守护开关走这条）。不给则注册清单里全部。

.PARAMETER Prune
  同时卸载"名字像本平台的守护任务、但已不在清单里"的任务。

.PARAMETER StartNow
  注册后立即启动任务（不等下次登录）。

.PARAMETER WhatIfOnly
  只打印将要做的动作，不真正改系统。用于先看清楚会动哪些任务。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\daemon\install-daemon.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\daemon\install-daemon.ps1 -StartNow
#>
[CmdletBinding()]
param(
  [string]$BoardRoot,
  [string]$Id,
  [switch]$Prune,
  [switch]$StartNow,
  [switch]$WhatIfOnly
)

$ErrorActionPreference = 'Stop'
# [CmdletBinding()] 下不能把 $PSScriptRoot 写进 param 默认值：PowerShell 5.1 在绑定阶段拿到的是空串，
# 计划任务用 powershell.exe -File 启动时必然踩到。改到函数体内解析。
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $scriptDir) { $scriptDir = $PSScriptRoot }
if ([string]::IsNullOrWhiteSpace($BoardRoot)) { $BoardRoot = Split-Path -Parent (Split-Path -Parent $scriptDir) }
$manifestPath = Join-Path $BoardRoot 'config\daemon.json'
if (-not (Test-Path -LiteralPath $manifestPath)) { $manifestPath = Join-Path $BoardRoot 'config-simple\daemon.json' }
$watchdog = Join-Path $scriptDir 'supervise.ps1'
if (-not (Test-Path -LiteralPath $manifestPath)) { throw "缺少守护清单：$manifestPath" }
if (-not (Test-Path -LiteralPath $watchdog)) { throw "缺少守护脚本：$watchdog" }

$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$prefix = [string]$manifest.taskPrefix
if ([string]::IsNullOrWhiteSpace($prefix)) { $prefix = 'ServiceBoard-Daemon-' }
$services = @($manifest.services)
if ($services.Count -eq 0) { throw "守护清单为空：$manifestPath" }
if ($Id) {
  if ($services -notcontains $Id) { throw "$Id 不在守护清单里：$manifestPath" }
  $services = @($Id)
}

foreach ($id in $services) {
  $cardPath = Join-Path $BoardRoot "data\services\$id.json"
  if (-not (Test-Path -LiteralPath $cardPath)) { throw "清单里的服务卡不存在：$cardPath" }
}

$actionArgs = '-NoProfile -ExecutionPolicy Bypass -NonInteractive -File "{0}" -Id "{1}"'
# 绑定当前交互用户：用 Interactive 令牌，注册时不问密码，也不需要管理员权限
$principalUserId = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $principalUserId -LogonType Interactive -RunLevel Limited
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $principalUserId
$settings = New-ScheduledTaskSettingsSet `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -StartWhenAvailable `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries

foreach ($id in $services) {
  $taskName = $prefix + $id
  $action = New-ScheduledTaskAction -Execute 'powershell' `
    -Argument ($actionArgs -f $watchdog, $id)
  if ($WhatIfOnly) {
    Write-Host "[whatif] 注册任务 $taskName -> $watchdog -Id $id"
    continue
  }
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings `
    -Principal $principal -Description "ServiceBoard 守护：$id（崩溃自动拉起；看板 stop 会暂停守护）" -Force | Out-Null
  Write-Host "已注册：$taskName"
  if ($StartNow) {
    Start-ScheduledTask -TaskName $taskName
    Write-Host "已启动：$taskName"
  }
}

# 单服务安装不能顺带 prune：那会把"不在这一条里"的其余守护任务全卸掉
if ($Prune -and -not $Id) {
  $existing = Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -like "$prefix*" }
  foreach ($task in $existing) {
    $id = $task.TaskName.Substring($prefix.Length)
    if ($services -notcontains $id) {
      if ($WhatIfOnly) { Write-Host "[whatif] 卸载任务 $($task.TaskName)（已不在清单）" }
      else {
        Unregister-ScheduledTask -TaskName $task.TaskName -Confirm:$false
        Write-Host "已卸载：$($task.TaskName)"
      }
    }
  }
}

Write-Host "完成。共 $($services.Count) 个守护任务。"

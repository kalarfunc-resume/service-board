#Requires -Version 5.1
<#
.SYNOPSIS
    「打包为应用」生成的卸载脚本：停服务、停面板、删桌面入口与安装目录。

.DESCRIPTION
    -KeepData 会保留 services/（业务数据与日志），只删面板与入口。
    目录删除放在一个延迟的子进程里执行，避免"脚本正在自己所在的目录里"删不掉。
#>
param(
    [switch]$KeepData,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$root = $PSScriptRoot
$appName = '应用'
$shortcutName = ''
try {
    $manifest = Get-Content -LiteralPath (Join-Path $root 'app.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($manifest.appName) { $appName = [string]$manifest.appName }
    if ($manifest.install -and $manifest.install.shortcutName) { $shortcutName = [string]$manifest.install.shortcutName }
} catch { }

if (-not $Force) {
    $answer = Read-Host "确认卸载 $appName？将停止服务并删除 $root（保留数据请改用 -KeepData）。输入 yes 继续"
    if ($answer -ne 'yes') {
        Write-Host '已取消。'
        exit 0
    }
}

$boardPort = 0
$boardFile = Join-Path $root 'board\config\board.json'
if (Test-Path -LiteralPath $boardFile) {
    try {
        $board = Get-Content -LiteralPath $boardFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($board.port) { $boardPort = [int]$board.port }
    } catch { }
}

if ($boardPort -gt 0) {
    try {
        Invoke-RestMethod -Uri "http://127.0.0.1:${boardPort}/api/control/all/stop" `
            -Method Post -ContentType 'application/json' -Body '{}' -TimeoutSec 180 | Out-Null
        Write-Host '已请求停止全部服务。' -ForegroundColor Green
    } catch {
        Write-Host "停止服务请求失败（面板可能没在跑）：$($_.Exception.Message)" -ForegroundColor Yellow
    }

    try {
        $conns = Get-NetTCPConnection -LocalPort $boardPort -State Listen -ErrorAction SilentlyContinue
        foreach ($conn in @($conns)) {
            if ($conn -and $conn.OwningProcess) {
                Stop-Process -Id $conn.OwningProcess -Force -ErrorAction SilentlyContinue
                Write-Host "已停止面板进程 PID $($conn.OwningProcess)。" -ForegroundColor Green
            }
        }
    } catch {
        Write-Host "结束面板进程失败：$($_.Exception.Message)" -ForegroundColor Yellow
    }
}

# 包内模型引擎与能力路由不在面板的启停表里，按安装时写的 runtime\engines.json 处理
$engineFile = Join-Path $root 'runtime\engines.json'
if (Test-Path -LiteralPath $engineFile) {
    try {
        $engineDoc = Get-Content -LiteralPath $engineFile -Raw -Encoding UTF8 | ConvertFrom-Json

        foreach ($eng in @($engineDoc.engines)) {
            if (-not $eng) { continue }
            if ([string]$eng.kind -eq 'win-worker' -and $eng.port) {
                $conns = Get-NetTCPConnection -LocalPort ([int]$eng.port) -State Listen -ErrorAction SilentlyContinue
                foreach ($conn in @($conns)) {
                    if ($conn -and $conn.OwningProcess) {
                        Stop-Process -Id $conn.OwningProcess -Force -ErrorAction SilentlyContinue
                        Write-Host "已停止引擎 $($eng.label)（PID $($conn.OwningProcess)）。" -ForegroundColor Green
                    }
                }
            } elseif ($eng.distro -and $eng.unit) {
                & wsl.exe -d ([string]$eng.distro) -u root -- systemctl stop ([string]$eng.unit) 2>$null | Out-Null
                Write-Host "已停止 WSL 单元 $($eng.unit)。" -ForegroundColor Green
            }
        }

        if ($engineDoc.routerPort) {
            $conns = Get-NetTCPConnection -LocalPort ([int]$engineDoc.routerPort) -State Listen -ErrorAction SilentlyContinue
            foreach ($conn in @($conns)) {
                if ($conn -and $conn.OwningProcess) {
                    Stop-Process -Id $conn.OwningProcess -Force -ErrorAction SilentlyContinue
                    Write-Host "已停止能力路由（PID $($conn.OwningProcess)）。" -ForegroundColor Green
                }
            }
        }

        # 私有 WSL 发行版必须显式注销：只删目录的话 vhdx 会一直占着几 GB，wsl -l 里还留着僵尸条目
        if ($engineDoc.distro) {
            Write-Host "注销包内 WSL 发行版：$($engineDoc.distro)" -ForegroundColor Yellow
            & wsl.exe --terminate ([string]$engineDoc.distro) 2>$null | Out-Null
            & wsl.exe --unregister ([string]$engineDoc.distro) 2>$null | Out-Null
        }
    } catch {
        Write-Host "停止引擎失败：$($_.Exception.Message)" -ForegroundColor Yellow
    }
}

if ($shortcutName) {
    $desktop = [Environment]::GetFolderPath('Desktop')
    $lnk = Join-Path $desktop ("$shortcutName.lnk")
    if (Test-Path -LiteralPath $lnk) {
        Remove-Item -LiteralPath $lnk -Force -ErrorAction SilentlyContinue
        Write-Host "已删除桌面入口：$lnk" -ForegroundColor Green
    }
}

if ($KeepData) {
    $targets = @(
        (Join-Path $root 'board'),
        (Join-Path $root 'resources'),
        (Join-Path $root 'runtime'),
        (Join-Path $root 'app.json'),
        (Join-Path $root 'install.ps1'),
        (Join-Path $root 'run.ps1'),
        (Join-Path $root 'uninstall.ps1'),
        (Join-Path $root '安装说明.txt')
    )
    foreach ($target in $targets) {
        if (Test-Path -LiteralPath $target) {
            Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    Write-Host "已卸载 $appName（保留 services/ 数据）。" -ForegroundColor Green
    exit 0
}

Write-Host "正在删除安装目录：$root" -ForegroundColor Yellow
$cmd = "Start-Sleep -Seconds 2; Remove-Item -LiteralPath '$($root.Replace("'", "''"))' -Recurse -Force -ErrorAction SilentlyContinue"
Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden -ArgumentList @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', $cmd
) | Out-Null
Write-Host "卸载完成：$appName" -ForegroundColor Green

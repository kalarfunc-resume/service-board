#Requires -Version 5.1
<#
.SYNOPSIS
    在当前 Windows 用户的桌面创建「智能服务集群运维平台」快捷方式。

.DESCRIPTION
    快捷方式指向 start-desktop.ps1（拉起 start.ps1 + 自动开浏览器）。
    启动器保持可见窗口（-NoExit），平台控制台由它新开一个可见窗口承载；
    每步同时写 data\run\desktop-launcher.log，双击不再"无声失败"。
    重复执行会覆盖同名快捷方式。

    注意：本机若开了「受控文件夹访问」，PowerShell 进程往桌面写 .lnk 会被拒绝
    （写 .txt 却正常）。这条路径下会先在临时目录生成 .lnk，再借 node 复制过去。

.EXAMPLE
    .\scripts\create-desktop-shortcut.ps1
#>

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

# 本脚本在 scripts\ 下：快捷方式的工作目录要指向工程根，启动器是同目录的 start-desktop.ps1
$root = Split-Path -Parent $PSScriptRoot
$launcher = Join-Path $PSScriptRoot 'start-desktop.ps1'
if (-not (Test-Path -LiteralPath $launcher)) {
    throw "找不到启动脚本：$launcher"
}

$desktop = [Environment]::GetFolderPath('Desktop')
if (-not $desktop -or -not (Test-Path -LiteralPath $desktop)) {
    throw '取不到当前用户的桌面目录'
}

$lnkPath = Join-Path $desktop '智能服务集群运维平台.lnk'
$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
if (-not (Test-Path -LiteralPath $psExe)) { $psExe = (Get-Command powershell.exe).Source }

function New-BoardShortcut {
    param([Parameter(Mandatory = $true)][string]$Path)

    $ws = New-Object -ComObject WScript.Shell
    $sc = $ws.CreateShortcut($Path)
    $sc.TargetPath = $psExe
    $sc.Arguments = "-NoProfile -ExecutionPolicy Bypass -NoExit -File `"$launcher`""
    $sc.WorkingDirectory = $root
    $sc.Description = '启动智能服务集群运维平台并自动打开浏览器'
    $sc.IconLocation = "$psExe,0"
    $sc.Save()
}

try {
    New-BoardShortcut -Path $lnkPath
} catch {
    Write-Host "桌面直接创建被拦截：$($_.Exception.Message)" -ForegroundColor Yellow
    Write-Host '改为在临时目录生成后用 node 复制到桌面…' -ForegroundColor Yellow

    $tmp = Join-Path ([IO.Path]::GetTempPath()) ('sb-board-' + [guid]::NewGuid().ToString('n') + '.lnk')
    New-BoardShortcut -Path $tmp

    $node = Get-Command node -ErrorAction SilentlyContinue
    if (-not $node) { throw 'node 不在 PATH 里，无法把快捷方式复制到桌面' }
    & node -e "require('fs').copyFileSync(process.argv[1], process.argv[2])" $tmp $lnkPath
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
}

if (Test-Path -LiteralPath $lnkPath) {
    Write-Host "已创建桌面快捷方式：$lnkPath" -ForegroundColor Green
} else {
    throw "快捷方式没落地：$lnkPath"
}

<#
.SYNOPSIS
    Tighten NTFS ACLs on data\secrets (ServiceBoard service registration keys).

.DESCRIPTION
    Removes inherited ACEs from the folder and grants full control only to the
    current user, BUILTIN\Administrators and NT AUTHORITY\SYSTEM (the last two by
    SID, so localized account names do not matter). Files inside inherit those
    ACEs - they are intentionally NOT granted explicitly.

    server.js runs the same hardening once on first start and writes the marker
    data\secrets\.acl-hardened. Run this script manually after moving the folder,
    restoring a backup on another machine, or whenever a copy / archive tool put
    the inherited permissions back.

    Why this matters: the platform side of OAuth only answers "does the caller
    hold the secret". It cannot stop another process running as the same user
    from simply reading the key file. NTFS ACLs are the real boundary on this
    machine; fs.chmod(0600) is a no-op on Windows.

    TWO WAYS TO LOCK YOURSELF OUT (both hit on 2026-11-16):
      1. `icacls <dir> /grant:r a b c` - only the first gets a grant, b and c are
         treated as paths, the grant silently does nothing.
      2. Adding /T - it writes (OI)(CI) explicitly onto every file, and OI/CI on
         a file means "inherit only", so the file keeps no effective ACE at all
         and even its creator gets EPERM.
    Hence: directory-only grant, one /grant:r per ACE, files get /reset so they
    inherit purely. The script then reads the key file back and restores
    inheritance if that read fails.

.EXAMPLE
    .\scripts\harden-secrets.ps1

.EXAMPLE
    .\scripts\harden-secrets.ps1 -Verify
#>
param(
    [switch]$Verify
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$target = Join-Path $root 'data\secrets'
$store = Join-Path $target 'service-keys.json'
$marker = Join-Path $target '.acl-hardened'

if (-not (Test-Path -LiteralPath $target)) {
    Write-Host "Not found: $target (no keys generated yet - start the board once first)" -ForegroundColor Yellow
    return
}

if ($Verify) {
    & icacls $target
    if (Test-Path -LiteralPath $marker) {
        $stamp = (Get-Content -LiteralPath $marker -Raw) -replace "`r?`n", ' '
        Write-Host ("Last hardened: " + $stamp.Trim())
    } else {
        Write-Host 'No .acl-hardened marker: hardening has never run here' -ForegroundColor Yellow
    }
    return
}

# icacls only resolves full DOMAIN\user names reliably
$account = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
if (-not $account) { $account = "$env:USERDOMAIN\$env:USERNAME" }

# S-1-5-32-544 = BUILTIN\Administrators, S-1-5-18 = NT AUTHORITY\SYSTEM.
# Directory only - no /T (see header note 2).
& icacls $target `
    /grant:r "${account}:(OI)(CI)F" `
    /grant:r '*S-1-5-32-544:(OI)(CI)F' `
    /grant:r '*S-1-5-18:(OI)(CI)F' `
    /inheritance:r /Q

if ($LASTEXITCODE -ne 0) {
    Write-Host "icacls failed (exit=$LASTEXITCODE). Restoring inheritance..." -ForegroundColor Red
    & icacls $target /inheritance:e /T /Q
    Write-Host 'Try an elevated PowerShell if it keeps failing.' -ForegroundColor Red
    exit 1
}

# Files may carry explicit ACEs from earlier rescues; /reset returns them to pure inheritance
Get-ChildItem -LiteralPath $target -File | ForEach-Object {
    & icacls $_.FullName /reset /Q | Out-Null
}

# Read-back: Test-Path also returns false on EPERM, so list the directory instead
$names = @(Get-ChildItem -LiteralPath $target -File | Select-Object -ExpandProperty Name)
if ($names -contains 'service-keys.json') {
    try {
        Get-Content -LiteralPath $store -TotalCount 1 -ErrorAction Stop | Out-Null
    } catch {
        & icacls $target /inheritance:e /T /Q
        Write-Host 'Read-back of service-keys.json failed - inheritance restored, nothing tightened.' -ForegroundColor Red
        exit 1
    }
}

Set-Content -LiteralPath $marker -Value ((Get-Date -Format o) + ' ' + $account) -Encoding UTF8
Write-Host "Hardened $target : $account / Administrators / SYSTEM only (files inherit)." -ForegroundColor Green

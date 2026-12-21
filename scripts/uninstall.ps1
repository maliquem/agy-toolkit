#Requires -Version 7.0
<#
.SYNOPSIS
Cleanly uninstalls the `agy-toolkit` plugin from ~/.gemini/config/plugins/agy-toolkit.

Options / Opções:
  -Lang auto|en|pt   Output language (default: auto).
  -PurgeData         Also remove agy-toolkit config/activity logs (never touches external projects or user data).
  -Yes               Skip confirmation prompts.
#>
param(
    [ValidateSet('auto', 'pt', 'en')]
    [string]$Lang = 'auto',

    [switch]$PurgeData,

    [Alias('NaoInterativo')]
    [switch]$Yes
)

$ErrorActionPreference = 'Stop'
$ConfigDir = Join-Path $HOME '.gemini\config'
$TargetDir = Join-Path $ConfigDir 'plugins\agy-toolkit'
$DataDir = Join-Path $HOME '.gemini\antigravity\plugin_data\agy-toolkit'

$UiLang = if ($Lang -eq 'pt' -or $Lang -eq 'en') {
    $Lang
} else {
    try { if ((Get-UICulture).Name -match '^pt') { 'pt' } else { 'en' } } catch { 'en' }
}

$T = if ($UiLang -eq 'pt') {
    @{
        NotFound    = 'AGY Toolkit não está instalado em {0}.'
        Confirm     = 'Remover o plugin AGY Toolkit de {0}? [s/N]'
        Cancelled   = 'Desinstalação cancelada.'
        Stopping    = 'Encerrando processos node.exe do agy-toolkit...'
        Removed     = 'Plugin removido: {0}'
        Purged      = 'Dados/config do agy-toolkit removidos.'
        Done        = 'Desinstalação concluída. Reinicie o Antigravity para aplicar.'
    }
} else {
    @{
        NotFound    = 'AGY Toolkit is not installed at {0}.'
        Confirm     = 'Uninstall AGY Toolkit plugin from {0}? [y/N]'
        Cancelled   = 'Uninstall cancelled.'
        Stopping    = 'Stopping agy-toolkit node.exe processes...'
        Removed     = 'Removed plugin: {0}'
        Purged      = 'Removed agy-toolkit settings and activity logs.'
        Done        = 'Uninstall complete. Restart Antigravity to apply.'
    }
}

if (-not (Test-Path -LiteralPath $TargetDir)) {
    Write-Host "[uninstall] $($T.NotFound -f $TargetDir)" -ForegroundColor Yellow
    exit 0
}

if (-not $Yes -and [Environment]::UserInteractive) {
    $ans = (Read-Host ($T.Confirm -f $TargetDir)).Trim().ToLower()
    if ($ans -notin @('y', 'yes', 's', 'sim')) {
        Write-Host "[uninstall] $($T.Cancelled)"
        exit 0
    }
}

Write-Host "[uninstall] $($T.Stopping)"
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match '[\\/]\.gemini[\\/]config[\\/]plugins[\\/]agy-toolkit[\\/]' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 350

Remove-Item -LiteralPath $TargetDir -Recurse -Force
Write-Host "[uninstall] $($T.Removed -f $TargetDir)" -ForegroundColor Green

if ($PurgeData) {
    foreach ($f in @('agy-toolkit.json', 'model-router.json', 'media-slim.json', 'inbox-and-cache-guard.json')) {
        $p = Join-Path $ConfigDir $f
        if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }
    }
    if (Test-Path -LiteralPath $DataDir) {
        Remove-Item -LiteralPath $DataDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    Write-Host "[uninstall] $($T.Purged)" -ForegroundColor DarkGray
}

Write-Host "[uninstall] $($T.Done)" -ForegroundColor Green

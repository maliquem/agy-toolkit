#Requires -Version 7.0
<#
.SYNOPSIS
Instala ou atualiza o mega-plugin `agy-toolkit` em ~/.gemini/config/plugins/agy-toolkit
e sincroniza scripts auxiliares (preparo-medicao.ps1).

Opções:
  -RemoverLegados   Remove os 8 plugins separados antigos (evita duplicação de hooks/MCPs/skills).
  -AplicarConfigs   Aplica templates em ~/.gemini/config/agy-guard.json, hooks.json e %APPDATA%/rtk/config.toml.
#>
param(
    [switch]$RemoverLegados,
    [switch]$AplicarConfigs
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
$PluginsDir = Join-Path $HOME '.gemini\config\plugins'
$TargetDir = Join-Path $PluginsDir 'agy-toolkit'
$ClaudeScripts = Join-Path $HOME '.claude\scripts'
$Legados = @('abrir-windows', 'workflow', 'model-router', 'media-slim', 'inbox-and-cache-guard', 'dev-toolbox', 'recomp-lab', 'ripwire')

function Stop-PluginNodeProcesses([string[]]$names) {
    $re = '\\.gemini\\config\\plugins\\(' + ($names -join '|') + ')\\'
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match $re } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Milliseconds 350
}

Write-Host "[install] Sincronizando mega-plugin em $TargetDir ..."
Stop-PluginNodeProcesses (@('agy-toolkit') + $(if ($RemoverLegados) { $Legados } else { @() }))

New-Item -ItemType Directory -Force $TargetDir | Out-Null
foreach ($sub in @('rules', 'skills', 'modules')) {
    $subTarget = Join-Path $TargetDir $sub
    if (Test-Path -LiteralPath $subTarget) {
        try { Remove-Item -LiteralPath $subTarget -Recurse -Force -ErrorAction Stop } catch {}
    }
}

foreach ($item in @('plugin.json', 'hooks.json', 'mcp_config.json', 'rules', 'skills', 'modules')) {
    $src = Join-Path $RepoRoot $item
    if (Test-Path -LiteralPath $src) {
        Copy-Item -LiteralPath $src -Destination (Join-Path $TargetDir $item) -Recurse -Force
    }
}

# Sincroniza preparo-medicao.ps1
New-Item -ItemType Directory -Force $ClaudeScripts | Out-Null
Copy-Item -LiteralPath (Join-Path $RepoRoot 'scripts\preparo-medicao.ps1') -Destination (Join-Path $ClaudeScripts 'preparo-medicao.ps1') -Force
Write-Host "[install] preparo-medicao.ps1 sincronizado em $ClaudeScripts"

if ($RemoverLegados) {
    foreach ($old in $Legados) {
        $p = Join-Path $PluginsDir $old
        if (Test-Path -LiteralPath $p) {
            try {
                Remove-Item -LiteralPath $p -Recurse -Force -ErrorAction Stop
                Write-Host "[install] Removido plugin legado substituído: $old"
            } catch {
                Write-Warning "[install] Não foi possível remover $old agora (em uso): $($_.Exception.Message)"
            }
        }
    }
}

if ($AplicarConfigs) {
    Copy-Item -LiteralPath (Join-Path $RepoRoot 'config-templates\agy-guard.json') -Destination (Join-Path $HOME '.gemini\config\agy-guard.json') -Force
    Copy-Item -LiteralPath (Join-Path $RepoRoot 'config-templates\ai-memory-hooks.json') -Destination (Join-Path $HOME '.gemini\config\hooks.json') -Force
    $rtkDir = Join-Path $env:APPDATA 'rtk'
    New-Item -ItemType Directory -Force $rtkDir | Out-Null
    Copy-Item -LiteralPath (Join-Path $RepoRoot 'config-templates\rtk-config.toml') -Destination (Join-Path $rtkDir 'config.toml') -Force
    Write-Host "[install] Templates de config aplicados (agy-guard.json, hooks.json, rtk/config.toml)."
}

Write-Host "[install] Concluído! Reinicie o Antigravity (ou abra nova conversa) para carregar agy-toolkit."

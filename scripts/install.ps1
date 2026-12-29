#Requires -Version 7.0
<#
.SYNOPSIS
Installs or updates the unified `agy-toolkit` mega-plugin into ~/.gemini/config/plugins/agy-toolkit,
syncs helper scripts, and optionally installs all external dependencies on first install.

Options / Opções:
  -Lang auto|en|pt       UI & installer language (default: auto-detect saved config / Windows locale).
  -InstallDeps           Automatically install all missing dependencies (alias: -InstalarDependencias).
  -SkipDeps              Skip dependency installation prompt (alias: -PularDependencias).
  -InstallDepsOnly       Skip plugin copy and only check/install dependencies (alias: -ApenasDependencias).
  -RemoveLegacy          Remove the 8 legacy split plugins (alias: -RemoverLegados).
  -ApplyConfigs          Safely merge/apply config templates with backups (alias: -AplicarConfigs).
  -WithOrchestrator      Clone/register Agy-gemini-orchestrator for Carbon Loop (alias: -InstalarOrquestrador).
  -LegacyExternalTools   Also install legacy external ai-memory / rtk / Ponytail / ripwire tools (retired by native agy-engine + built-in checklists).
  -Yes                   Non-interactive mode (accept defaults without prompting; alias: -NaoInterativo).
#>
param(
    [ValidateSet('auto', 'pt', 'en')]
    [string]$Lang = 'auto',

    [Alias('RemoveLegacy')]
    [switch]$RemoverLegados,

    [Alias('ApplyConfigs')]
    [switch]$AplicarConfigs,

    [Alias('InstallDeps')]
    [switch]$InstalarDependencias,

    [Alias('SkipDeps')]
    [switch]$PularDependencias,

    [Alias('ApenasDependencias')]
    [switch]$InstallDepsOnly,

    [Alias('InstalarOrquestrador')]
    [switch]$WithOrchestrator,

    [switch]$LegacyExternalTools,

    [Alias('NaoInterativo', 'NonInteractive')]
    [switch]$Yes
)

$ErrorActionPreference = 'Stop'
if (-not $env:NODE_USE_SYSTEM_CA) { $env:NODE_USE_SYSTEM_CA = '1' }
$RepoRoot = Split-Path -Parent $PSScriptRoot
$ConfigDir = Join-Path $HOME '.gemini\config'
$PluginsDir = Join-Path $ConfigDir 'plugins'
$TargetDir = Join-Path $PluginsDir 'agy-toolkit'
$ClaudeScripts = Join-Path $HOME '.claude\scripts'
$ToolkitSettingsPath = Join-Path $ConfigDir 'agy-toolkit.json'
$Legados = @('abrir-windows', 'workflow', 'model-router', 'media-slim', 'inbox-and-cache-guard', 'dev-toolbox', 'recomp-lab', 'ripwire')

function Resolve-InstallerLanguage([string]$Requested) {
    if ($Requested -eq 'pt' -or $Requested -eq 'en') { return $Requested }
    if (Test-Path -LiteralPath $ToolkitSettingsPath) {
        try {
            $saved = Get-Content -LiteralPath $ToolkitSettingsPath -Raw | ConvertFrom-Json
            $l = [string]$saved.language
            if ($l -match '^pt') { return 'pt' }
            if ($l -match '^en') { return 'en' }
        } catch {}
    }
    try {
        if ((Get-UICulture).Name -match '^pt') { return 'pt' }
    } catch {}
    return 'en'
}

$UiLang = Resolve-InstallerLanguage $Lang

$Strings = @{
    pt = @{
        Syncing             = 'Sincronizando mega-plugin em {0} ...'
        PreparoSynced       = 'preparo-medicao.ps1 sincronizado em {0}'
        LegacyRemoved       = 'Removido plugin legado substituído: {0}'
        LegacyRemoveWarn    = 'Não foi possível remover {0} agora (em uso): {1}'
        BackupCreated       = 'Backup criado: {0}'
        ConfigsApplied      = 'Templates aplicados com segurança (agy-guard.json, hooks.json [merge], rtk/config.toml).'
        LangSaved           = 'Idioma salvo em {0}: {1}'
        DepsHeader          = 'Verificando dependências do AGY Toolkit:'
        DepsAllOk           = 'Todas as dependências já estão instaladas e prontas!'
        FirstInstallPrompt  = 'Primeira instalação detectada! Deseja instalar automaticamente todas as {0} dependência(s) faltante(s) agora? [S/n]'
        DepsOnlyPrompt      = 'Foram encontradas {0} dependência(s) faltante(s). Deseja instalá-las agora? [S/n]'
        YesHint             = 'Digite S (sim) ou N (não)'
        DepsSkipped         = 'Instalação de dependências pulada. Você pode rodar depois com: pwsh -NoProfile -File "{0}" -InstallDepsOnly'
        DepsMissingTip      = 'Dica: {0} dependência(s) faltando ({1}). Rode com -InstallDeps para instalar automaticamente.'
        InstallingDep       = 'Instalando {0} ...'
        DepInstalled        = '{0} instalado com sucesso.'
        DepFailed           = 'Falha ao instalar {0}: {1}'
        WingetMissing       = 'winget não encontrado — instale {0} manualmente.'
        ShaVerifyOk         = 'SHA-256 verificado para {0}.'
        ShaVerifyFail       = 'SHA-256 divergente para {0}! Download abortado por segurança.'
        ShaMissingWarn      = 'Checksum oficial não encontrado na release de {0}; continuando com download HTTPS oficial.'
        PathAdded           = 'Adicionado ao PATH do usuário: {0}'
        PipTrustFallback    = 'pip --use-feature=truststore não suportado ou falhou; tentando pip padrão ...'
        OrchCloning         = 'Clonando Agy-gemini-orchestrator em {0} ...'
        OrchRegistered      = 'Carbon Loop orchestratorDir registrado em {0}: {1}'
        OrchCloneFail       = 'Não foi possível clonar Agy-gemini-orchestrator: {0}'
        OrchGitMissing      = 'git não encontrado — pule ou clone Agy-gemini-orchestrator manualmente.'
        OrchCfgMalformed    = 'carbon-loop/config.json inválido; preservando arquivo sem sobrescrever.'
        Done                = 'Concluído! Reinicie o Antigravity (ou abra uma nova conversa) para carregar o AGY Toolkit.'
        FinalCheck          = 'Resumo final das dependências:'
    }
    en = @{
        Syncing             = 'Syncing mega-plugin to {0} ...'
        PreparoSynced       = 'preparo-medicao.ps1 synced to {0}'
        LegacyRemoved       = 'Removed replaced legacy plugin: {0}'
        LegacyRemoveWarn    = 'Could not remove {0} right now (in use): {1}'
        BackupCreated       = 'Backup created: {0}'
        ConfigsApplied      = 'Config templates safely applied (agy-guard.json, hooks.json [merged], rtk/config.toml).'
        LangSaved           = 'Language saved to {0}: {1}'
        DepsHeader          = 'Checking AGY Toolkit dependencies:'
        DepsAllOk           = 'All dependencies are already installed and ready!'
        FirstInstallPrompt  = 'First-time install detected! Would you like to automatically install all {0} missing dependency(ies) now? [Y/n]'
        DepsOnlyPrompt      = 'Found {0} missing dependency(ies). Install them now? [Y/n]'
        YesHint             = 'Enter Y (yes) or N (no)'
        DepsSkipped         = 'Dependency installation skipped. You can run it anytime with: pwsh -NoProfile -File "{0}" -InstallDepsOnly'
        DepsMissingTip      = 'Tip: {0} missing dependency(ies) ({1}). Run with -InstallDeps to install automatically.'
        InstallingDep       = 'Installing {0} ...'
        DepInstalled        = '{0} installed successfully.'
        DepFailed           = 'Failed to install {0}: {1}'
        WingetMissing       = 'winget not found — please install {0} manually.'
        ShaVerifyOk         = 'SHA-256 verified for {0}.'
        ShaVerifyFail       = 'SHA-256 mismatch for {0}! Aborting download for safety.'
        ShaMissingWarn      = 'No official checksum file found for {0}; continuing with official HTTPS release asset.'
        PathAdded           = 'Added to User PATH: {0}'
        PipTrustFallback    = 'pip --use-feature=truststore unsupported or failed; falling back to standard pip ...'
        OrchCloning         = 'Cloning Agy-gemini-orchestrator to {0} ...'
        OrchRegistered      = 'Registered Carbon Loop orchestratorDir in {0}: {1}'
        OrchCloneFail       = 'Could not clone Agy-gemini-orchestrator: {0}'
        OrchGitMissing      = 'git not found — skip or clone Agy-gemini-orchestrator manually.'
        OrchCfgMalformed    = 'carbon-loop/config.json is malformed; preserving file without overwriting.'
        Done                = 'Done! Restart Antigravity (or start a new conversation) to load AGY Toolkit.'
        FinalCheck          = 'Final dependency summary:'
    }
}

function T([string]$Key, [object[]]$FmtArgs = @()) {
    $tmpl = $Strings[$UiLang][$Key]
    if (-not $tmpl) { return $Key }
    if ($FmtArgs.Count -gt 0) { return ($tmpl -f $FmtArgs) }
    return $tmpl
}

function Stop-PluginNodeProcesses([string[]]$names) {
    $escaped = $names | ForEach-Object { [regex]::Escape($_) }
    $re = '[\\/]\.gemini[\\/]config[\\/]plugins[\\/](' + ($escaped -join '|') + ')[\\/]'
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match $re } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Milliseconds 350
}

function Add-ToUserPath([string]$Dir) {
    $norm = $Dir.TrimEnd('\')
    $curUser = [Environment]::GetEnvironmentVariable('Path', 'User')
    $parts = @()
    if ($curUser) { $parts = $curUser -split ';' | Where-Object { $_ } }
    if (-not ($parts | Where-Object { $_.TrimEnd('\') -ieq $norm })) {
        $next = (($parts + $norm) -join ';')
        [Environment]::SetEnvironmentVariable('Path', $next, 'User')
        Write-Host "[install] $(T 'PathAdded' @($norm))" -ForegroundColor Cyan
    }
    if (-not (($env:Path -split ';') | Where-Object { $_.TrimEnd('\') -ieq $norm })) {
        $env:Path = "$norm;$env:Path"
    }
}

function Backup-FileIfExists([string]$FilePath) {
    if (Test-Path -LiteralPath $FilePath) {
        $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
        $bak = "$FilePath.bak.$stamp"
        Copy-Item -LiteralPath $FilePath -Destination $bak -Force
        Write-Host "[install] $(T 'BackupCreated' @($bak))" -ForegroundColor DarkGray
    }
}

function Save-ToolkitLanguage([string]$LangCode) {
    if ($LangCode -ne 'pt' -and $LangCode -ne 'en') { return }
    $mapped = if ($LangCode -eq 'pt') { 'pt-BR' } else { 'en' }
    New-Item -ItemType Directory -Force $ConfigDir | Out-Null
    $obj = [ordered]@{}
    if (Test-Path -LiteralPath $ToolkitSettingsPath) {
        try {
            $parsed = Get-Content -LiteralPath $ToolkitSettingsPath -Raw | ConvertFrom-Json -AsHashtable
            if ($parsed -is [hashtable]) {
                foreach ($k in $parsed.Keys) { $obj[$k] = $parsed[$k] }
            }
        } catch {}
    }
    $obj['language'] = $mapped
    ($obj | ConvertTo-Json -Depth 10) + "`n" | Set-Content -LiteralPath $ToolkitSettingsPath -Encoding utf8NoBOM
    Write-Host "[install] $(T 'LangSaved' @($ToolkitSettingsPath, $mapped))"
}

function Merge-AiMemoryHooksTemplate {
    $hooksPath = Join-Path $ConfigDir 'hooks.json'
    $tmplPath = Join-Path $RepoRoot 'config-templates\ai-memory-hooks.json'
    if (-not (Test-Path -LiteralPath $tmplPath)) { return }

    $rawTmpl = (Get-Content -LiteralPath $tmplPath -Raw).Replace('${LOCALAPPDATA}', ($env:LOCALAPPDATA -replace '\\', '\\'))
    $tmplObj = $rawTmpl | ConvertFrom-Json -AsHashtable

    $existing = [ordered]@{}
    if (Test-Path -LiteralPath $hooksPath) {
        Backup-FileIfExists $hooksPath
        try {
            $parsed = Get-Content -LiteralPath $hooksPath -Raw | ConvertFrom-Json -AsHashtable
            if ($parsed -is [hashtable]) {
                foreach ($k in $parsed.Keys) { $existing[$k] = $parsed[$k] }
            }
        } catch {
            Write-Warning "[install] hooks.json could not be parsed; writing clean template after backup."
        }
    }
    if ($tmplObj.ContainsKey('ai-memory')) {
        $existing['ai-memory'] = $tmplObj['ai-memory']
    }
    New-Item -ItemType Directory -Force $ConfigDir | Out-Null
    ($existing | ConvertTo-Json -Depth 12) + "`n" | Set-Content -LiteralPath $hooksPath -Encoding utf8NoBOM
}

function Ensure-RtkConfig {
    $rtkDir = Join-Path $env:APPDATA 'rtk'
    $tomlPath = Join-Path $rtkDir 'config.toml'
    $tmplPath = Join-Path $RepoRoot 'config-templates\rtk-config.toml'
    New-Item -ItemType Directory -Force $rtkDir | Out-Null

    if (-not (Test-Path -LiteralPath $tomlPath)) {
        if (Test-Path -LiteralPath $tmplPath) {
            Copy-Item -LiteralPath $tmplPath -Destination $tomlPath -Force
        } else {
            "[hooks]`nexclude_commands = [`"ls`"]`n" | Set-Content -LiteralPath $tomlPath -Encoding utf8NoBOM
        }
        return
    }
    $text = Get-Content -LiteralPath $tomlPath -Raw
    if ($text -match 'exclude_commands\s*=\s*\[[^\]]*["'']ls["'']') { return }

    Backup-FileIfExists $tomlPath
    if ($text -match '(?m)^exclude_commands\s*=\s*\[([^\]]*)\]') {
        $inner = $Matches[1].Trim()
        $updated = if ($inner) { "exclude_commands = [$inner, `"ls`"]" } else { 'exclude_commands = ["ls"]' }
        $text = [regex]::Replace($text, '(?m)^exclude_commands\s*=\s*\[[^\]]*\]', $updated, 1)
    } elseif ($text -match '(?m)^\[hooks\]') {
        $text = [regex]::Replace($text, '(?m)^\[hooks\]\r?\n', "[hooks]`nexclude_commands = [`"ls`"]`n", 1)
    } else {
        $text = $text.TrimEnd() + "`n`n[hooks]`nexclude_commands = [`"ls`"]`n"
    }
    $text | Set-Content -LiteralPath $tomlPath -Encoding utf8NoBOM
}

function Refresh-ProcessPath {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user = [Environment]::GetEnvironmentVariable('Path', 'User')
    $merged = @($machine, $user, $env:Path) -join ';'
    $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    $clean = @()
    foreach ($p in ($merged -split ';')) {
        $t = $p.Trim()
        if ($t -and $seen.Add($t)) { $clean += $t }
    }
    $env:Path = $clean -join ';'
}

function Resolve-PythonExe {
    $cmd = Get-Command python -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and ($cmd.Source -notmatch '\\Microsoft\\WindowsApps\\python\.exe$')) {
        try {
            $null = & $cmd.Source --version 2>&1
            if ($LASTEXITCODE -eq 0) { return $cmd.Source }
        } catch {}
    }
    $candidates = @()
    foreach ($root in @(
        (Join-Path $env:LOCALAPPDATA 'Programs\Python'),
        (Join-Path $env:ProgramFiles 'Python*'),
        'C:\Python*'
    )) {
        # Resolve matching root dirs first; -Path with wildcards + -Recurse walks the entire parent drive.
        Get-Item -Path $root -ErrorAction SilentlyContinue |
            Where-Object { $_.PSIsContainer } |
            ForEach-Object {
                Get-ChildItem -LiteralPath $_.FullName -Filter 'python.exe' -Recurse -Depth 1 -ErrorAction SilentlyContinue
            } |
            Sort-Object FullName -Descending |
            ForEach-Object { $candidates += $_.FullName }
    }
    foreach ($py in ($candidates | Select-Object -Unique)) {
        if (Test-Path -LiteralPath $py) {
            try {
                $null = & $py --version 2>&1
                if ($LASTEXITCODE -eq 0) { return $py }
            } catch {}
        }
    }
    if (Get-Command py -ErrorAction SilentlyContinue) {
        try {
            $pyOut = @(& py -3 -c "import sys; print(sys.executable)" 2>$null)
            if ($LASTEXITCODE -eq 0 -and $pyOut.Count -gt 0) {
                $resolved = "$($pyOut[0])".Trim()
                if ($resolved -and (Test-Path -LiteralPath $resolved)) { return $resolved }
            }
        } catch {}
    }
    return ''
}

function Test-CommandExists([string]$Cmd, [string[]]$ArgsList = @('--version')) {
    try {
        $null = & $Cmd @ArgsList 2>&1
        return ($LASTEXITCODE -eq 0)
    } catch {
        return $false
    }
}

function Resolve-AgyEngineExe {
    param(
        [string]$UserHome = $HOME,
        [string]$LocalAppData = $env:LOCALAPPDATA
    )
    $candidates = @(
        (Join-Path $RepoRoot 'native\agy-engine\target\x86_64-pc-windows-gnullvm\release\agy-engine.exe'),
        (Join-Path $RepoRoot 'native\agy-engine\target\release\agy-engine.exe')
    )
    if ($LocalAppData) { $candidates += (Join-Path $LocalAppData 'Programs\agy-engine\agy-engine.exe') }
    if ($UserHome) { $candidates += (Join-Path $UserHome '.cargo\bin\agy-engine.exe') }
    $bestPath = ''
    $bestTime = $null
    foreach ($c in $candidates) {
        if (-not $c) { continue }
        try {
            $item = Get-Item -LiteralPath $c -ErrorAction SilentlyContinue
            if ($item -and -not $item.PSIsContainer -and ($null -eq $bestTime -or $item.LastWriteTimeUtc -gt $bestTime)) {
                $bestTime = $item.LastWriteTimeUtc
                $bestPath = $c
            }
        } catch {}
    }
    if ($bestPath) { return $bestPath }
    $cmd = Get-Command agy-engine -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { return $cmd.Source }
    return ''
}

function Copy-AgyEngineSafe([string]$SourceExe, [string]$DestExe) {
    if ($SourceExe -ieq $DestExe) { return $true }
    $destDir = Split-Path -Parent $DestExe
    New-Item -ItemType Directory -Force $destDir | Out-Null

    if (Test-Path -LiteralPath $DestExe) {
        try {
            $srcTime = (Get-Item -LiteralPath $SourceExe).LastWriteTimeUtc
            $dstTime = (Get-Item -LiteralPath $DestExe).LastWriteTimeUtc
            $srcLen = (Get-Item -LiteralPath $SourceExe).Length
            $dstLen = (Get-Item -LiteralPath $DestExe).Length
            if ($dstTime -ge $srcTime -and $dstLen -eq $srcLen) {
                return $true
            }
        } catch {}
    }

    # Best-effort cleanup of stale .old* backups left by previous lock-safe swaps
    Get-ChildItem -LiteralPath $destDir -Filter "$(Split-Path -Leaf $DestExe).old*" -ErrorAction SilentlyContinue |
        Remove-Item -Force -ErrorAction SilentlyContinue

    try {
        Copy-Item -LiteralPath $SourceExe -Destination $DestExe -Force -ErrorAction Stop
        return $true
    } catch {
        # Zero-downtime NTFS swap: rename locked binary aside without killing live MCP servers/workers
        try {
            $oldPath = "$DestExe.old.$PID"
            Remove-Item -LiteralPath $oldPath -Force -ErrorAction SilentlyContinue
            if (Test-Path -LiteralPath $DestExe) {
                Move-Item -LiteralPath $DestExe -Destination $oldPath -Force -ErrorAction Stop
            }
            Copy-Item -LiteralPath $SourceExe -Destination $DestExe -Force -ErrorAction Stop
            return $true
        } catch {
            Write-Warning "[install] Could not replace $DestExe (binary in use): $($_.Exception.Message)"
            return $false
        }
    }
}

function Install-AgyEngineNative {
    param(
        [string]$UserHome = $HOME,
        [string]$LocalAppData = $env:LOCALAPPDATA
    )
    $engineToml = Join-Path $RepoRoot 'native\agy-engine\Cargo.toml'
    $releaseCandidates = @(
        (Join-Path $RepoRoot 'native\agy-engine\target\x86_64-pc-windows-gnullvm\release\agy-engine.exe'),
        (Join-Path $RepoRoot 'native\agy-engine\target\release\agy-engine.exe')
    )
    $releaseExe = ''
    $bestReleaseTime = $null
    foreach ($rc in $releaseCandidates) {
        try {
            $item = Get-Item -LiteralPath $rc -ErrorAction SilentlyContinue
            if ($item -and -not $item.PSIsContainer -and ($null -eq $bestReleaseTime -or $item.LastWriteTimeUtc -gt $bestReleaseTime)) {
                $bestReleaseTime = $item.LastWriteTimeUtc
                $releaseExe = $rc
            }
        } catch {}
    }
    $destProgramsDir = Join-Path $LocalAppData 'Programs\agy-engine'
    $destProgramsExe = Join-Path $destProgramsDir 'agy-engine.exe'
    $cargoBinDir = if ($UserHome) { Join-Path $UserHome '.cargo\bin' } else { '' }
    $destCargoExe = if ($cargoBinDir) { Join-Path $cargoBinDir 'agy-engine.exe' } else { '' }

    if (-not $releaseExe -and (Test-Path -LiteralPath $engineToml)) {
        $cargoCmdObj = Get-Command cargo -ErrorAction SilentlyContinue
        $cargoCmd = if ($cargoCmdObj) { $cargoCmdObj.Source } else {
            $ch = if ($cargoBinDir) { Join-Path $cargoBinDir 'cargo.exe' } else { $null }
            if ($ch -and (Test-Path -LiteralPath $ch)) { $ch } else { $null }
        }
        if ($cargoCmd) {
            Write-Host "[install] $(T 'InstallingDep' @('agy-engine (native)'))" -ForegroundColor Cyan
            try {
                & $cargoCmd build --release --manifest-path $engineToml -j 2
                if ($LASTEXITCODE -ne 0) {
                    Write-Warning "[install] $(T 'DepFailed' @('agy-engine (native)', "cargo exit $LASTEXITCODE"))"
                } else {
                    foreach ($rc in $releaseCandidates) {
                        try {
                            $item = Get-Item -LiteralPath $rc -ErrorAction SilentlyContinue
                            if ($item -and -not $item.PSIsContainer -and ($null -eq $bestReleaseTime -or $item.LastWriteTimeUtc -gt $bestReleaseTime)) {
                                $bestReleaseTime = $item.LastWriteTimeUtc
                                $releaseExe = $rc
                            }
                        } catch {}
                    }
                }
            } catch {
                Write-Warning "[install] $(T 'DepFailed' @('agy-engine (native)', $_.Exception.Message))"
            }
        }
    }

    $srcExe = if ($releaseExe -and (Test-Path -LiteralPath $releaseExe)) { $releaseExe } else { Resolve-AgyEngineExe -UserHome $UserHome -LocalAppData $LocalAppData }
    if (-not $srcExe) { return $false }

    $okProg = Copy-AgyEngineSafe $srcExe $destProgramsExe
    if ($cargoBinDir -and (Test-Path -LiteralPath $cargoBinDir)) {
        $null = Copy-AgyEngineSafe $srcExe $destCargoExe
    }
    Add-ToUserPath $destProgramsDir
    if ($okProg) {
        Write-Host "[install] $(T 'DepInstalled' @('agy-engine (native)'))" -ForegroundColor Green
    }
    return $okProg
}

function Get-DependencyStatus {
    $localApp = $env:LOCALAPPDATA
    $agyEngineOk = [bool](Resolve-AgyEngineExe)
    $rgCheck = { (Test-CommandExists 'rg') -or (Test-Path -LiteralPath (Join-Path $localApp 'Microsoft\WinGet\Links\rg.exe')) }
    $rgOk = if ($LegacyExternalTools) { & $rgCheck } else { ($agyEngineOk -or (& $rgCheck)) }

    $fdCheck = { (Test-CommandExists 'fd') -or (Test-Path -LiteralPath (Join-Path $localApp 'Microsoft\WinGet\Links\fd.exe')) }
    $fdOk = if ($LegacyExternalTools) { & $fdCheck } else { ($agyEngineOk -or (& $fdCheck)) }

    $ffmpegCheck = {
        if (Test-CommandExists 'ffmpeg' @('-version')) { return $true }
        $wgPkgs = Join-Path $localApp 'Microsoft\WinGet\Packages'
        if (Test-Path -LiteralPath $wgPkgs) {
            $found = Get-ChildItem -LiteralPath $wgPkgs -Directory -Filter '*FFmpeg*' -ErrorAction SilentlyContinue |
                ForEach-Object { Get-ChildItem -LiteralPath $_.FullName -Recurse -Filter 'ffmpeg.exe' -ErrorAction SilentlyContinue } |
                Select-Object -First 1
            if ($found) { return $true }
        }
        return $false
    }
    $ffmpegOk = if ($LegacyExternalTools) { & $ffmpegCheck } else { ($agyEngineOk -or (& $ffmpegCheck)) }

    $pillowCheck = {
        $pyExe = Resolve-PythonExe
        if ($pyExe) {
            try {
                $null = & $pyExe -I -c "import PIL" 2>&1
                if ($LASTEXITCODE -eq 0) { return $true }
            } catch {}
        }
        return $false
    }
    $pillowOk = if ($LegacyExternalTools) { & $pillowCheck } else { ($agyEngineOk -or (& $pillowCheck)) }

    $externalRipwireOk = (Test-Path -LiteralPath (Join-Path $localApp 'Programs\ripwire\ripwire.exe')) -or
                         (Test-Path -LiteralPath (Join-Path $HOME '.cargo\bin\ripwire.exe')) -or
                         (Test-CommandExists 'ripwire')
    $ripwireOk = if ($LegacyExternalTools) { $externalRipwireOk } else { ($agyEngineOk -or $externalRipwireOk) }

    $agyVisionOk = (Test-Path -LiteralPath (Join-Path $localApp 'Programs\agy-vision\agy-vision.exe')) -or
                   (Test-Path -LiteralPath (Join-Path $HOME '.cargo\bin\agy-vision.exe')) -or
                   (Test-CommandExists 'agy-vision')

    $siblingProbeExe = Join-Path (Split-Path -Parent $RepoRoot) 'agy-probe\target\release\agy-probe.exe'
    $agyProbeOk = (Test-Path -LiteralPath (Join-Path $localApp 'Programs\agy-probe\agy-probe.exe')) -or
                  (Test-Path -LiteralPath (Join-Path $HOME '.cargo\bin\agy-probe.exe')) -or
                  (Test-Path -LiteralPath $siblingProbeExe) -or
                  (Test-CommandExists 'agy-probe')

    $aiMemHooksOk = $false
    $hooksPath = Join-Path $ConfigDir 'hooks.json'
    if (Test-Path -LiteralPath $hooksPath) {
        try {
            $hObj = Get-Content -LiteralPath $hooksPath -Raw | ConvertFrom-Json
            $ss = $hObj.'ai-memory'.SessionStart
            if ($ss -and ($ss | Where-Object { $_.type -eq 'command' })) { $aiMemHooksOk = $true }
        } catch {}
    }
    $aiMemOk = if ($LegacyExternalTools) { $aiMemHooksOk } else { ($agyEngineOk -or $aiMemHooksOk) }

    $rtkBinOk = (Test-Path (Join-Path $localApp 'Programs\rtk\rtk.exe')) -or (Test-CommandExists 'rtk')
    $rtkCfgOk = $false
    $rtkToml = Join-Path $env:APPDATA 'rtk\config.toml'
    if (Test-Path -LiteralPath $rtkToml) {
        $txt = Get-Content -LiteralPath $rtkToml -Raw
        if ($txt -match 'exclude_commands\s*=\s*\[[^\]]*["'']ls["'']') { $rtkCfgOk = $true }
    }
    $rtkOk = if ($LegacyExternalTools) { ($rtkBinOk -and $rtkCfgOk) } else { ($agyEngineOk -or ($rtkBinOk -and $rtkCfgOk)) }

    $builtinPonytailOk = (
        (Test-Path -LiteralPath (Join-Path $TargetDir 'skills\analise\references\ponytail-review.md')) -or
        (Test-Path -LiteralPath (Join-Path $RepoRoot 'skills\analise\references\ponytail-review.md'))
    ) -and (
        (Test-Path -LiteralPath (Join-Path $TargetDir 'skills\auditoria\references\ponytail-audit.md')) -or
        (Test-Path -LiteralPath (Join-Path $RepoRoot 'skills\auditoria\references\ponytail-audit.md'))
    )
    $ponytailDir = Join-Path $PluginsDir 'ponytail'
    $ponytailCfg = Join-Path $env:APPDATA 'ponytail\config.json'
    $externalPonytailOk = (Test-Path -LiteralPath (Join-Path $ponytailDir 'skills\ponytail-review\SKILL.md')) -and
                          (Test-Path -LiteralPath (Join-Path $ponytailDir 'skills\ponytail-audit\SKILL.md')) -and
                          (Test-Path -LiteralPath (Join-Path $ponytailDir 'rules\AGENTS.md')) -and
                          (Test-Path -LiteralPath $ponytailCfg)
    $ponytailOk = if ($LegacyExternalTools) { $externalPonytailOk } else { ($builtinPonytailOk -or $externalPonytailOk) }

    if ($LegacyExternalTools) {
        return @(
            [pscustomobject]@{ Id = 'agy-engine'; Label = 'agy-engine (native v1.0)';      Ok = $agyEngineOk }
            [pscustomobject]@{ Id = 'rg';         Label = 'ripgrep (rg)';                  Ok = $rgOk }
            [pscustomobject]@{ Id = 'fd';         Label = 'fd-find (fd)';                  Ok = $fdOk }
            [pscustomobject]@{ Id = 'ffmpeg';     Label = 'ffmpeg';                        Ok = $ffmpegOk }
            [pscustomobject]@{ Id = 'pillow';     Label = 'Python + Pillow';               Ok = $pillowOk }
            [pscustomobject]@{ Id = 'ripwire';    Label = 'ripwire';                       Ok = $ripwireOk }
            [pscustomobject]@{ Id = 'agy-vision'; Label = 'agy-vision (QA MCP)';           Ok = $agyVisionOk }
            [pscustomobject]@{ Id = 'agy-probe';  Label = 'agy-probe & desktop (7 tools)'; Ok = $agyProbeOk }
            [pscustomobject]@{ Id = 'ai-memory';  Label = 'ai-memory';                     Ok = $aiMemOk }
            [pscustomobject]@{ Id = 'rtk';        Label = 'rtk';                           Ok = $rtkOk }
            [pscustomobject]@{ Id = 'ponytail';   Label = 'Ponytail';                      Ok = $ponytailOk }
        )
    }

    return @(
        [pscustomobject]@{ Id = 'agy-engine'; Label = 'agy-engine (native v1.0)';      Ok = $agyEngineOk }
        [pscustomobject]@{ Id = 'rg';         Label = 'agy-search (text/regex)';       Ok = $rgOk }
        [pscustomobject]@{ Id = 'fd';         Label = 'agy-find (file index)';         Ok = $fdOk }
        [pscustomobject]@{ Id = 'ffmpeg';     Label = 'agy-media (img/WAV)';           Ok = $ffmpegOk }
        [pscustomobject]@{ Id = 'pillow';     Label = 'agy-lab (measure/smoke/img)';   Ok = $pillowOk }
        [pscustomobject]@{ Id = 'ripwire';    Label = 'agy-code (15 MCP tools)';       Ok = $ripwireOk }
        [pscustomobject]@{ Id = 'agy-vision'; Label = 'agy-vision (13 QA tools)';      Ok = $agyVisionOk }
        [pscustomobject]@{ Id = 'agy-probe';  Label = 'agy-probe & desktop (7 tools)'; Ok = $agyProbeOk }
        [pscustomobject]@{ Id = 'ai-memory';  Label = 'agy-memory & inbox (9 tools)';  Ok = $aiMemOk }
        [pscustomobject]@{ Id = 'rtk';        Label = 'agy-slim & agy-guard';          Ok = $rtkOk }
        [pscustomobject]@{ Id = 'ponytail';   Label = 'agy-review-gate & checklists';  Ok = $ponytailOk }
    )
}

function Show-DependencyTable($Deps) {
    foreach ($d in $Deps) {
        if ($d.Ok) {
            Write-Host ("  [OK]      {0}" -f $d.Label) -ForegroundColor Green
        } else {
            Write-Host ("  [MISSING] {0}" -f $d.Label) -ForegroundColor Yellow
        }
    }
}

function Install-WingetPackage([string]$PkgId, [string]$Label) {
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
        Write-Warning "[install] $(T 'WingetMissing' @($Label))"
        return $false
    }
    Write-Host "[install] $(T 'InstallingDep' @($Label))" -ForegroundColor Cyan
    & winget install -e --id $PkgId --accept-package-agreements --accept-source-agreements --silent
    if ($LASTEXITCODE -eq 0 -or $LASTEXITCODE -eq -1978335189) {
        Write-Host "[install] $(T 'DepInstalled' @($Label))" -ForegroundColor Green
        return $true
    }
    Write-Warning "[install] $(T 'DepFailed' @($Label, "winget exit $LASTEXITCODE"))"
    return $false
}

function Verify-DownloadSha256([string]$FilePath, [string]$AssetName, [object[]]$Assets, [string]$Label) {
    $sumAsset = $Assets | Where-Object {
        $_.name -eq "$AssetName.sha256" -or
        $_.name -eq "$AssetName.sha256sum" -or
        $_.name -match 'checksums|sha256sums|SHA256SUMS'
    } | Select-Object -First 1

    if (-not $sumAsset) {
        Write-Warning "[install] $(T 'ShaMissingWarn' @($Label))"
        return $true
    }
    $sumText = (Invoke-RestMethod -Uri $sumAsset.browser_download_url -Headers @{ 'User-Agent' = 'agy-toolkit-installer' }) -as [string]
    $expected = ''
    foreach ($line in ($sumText -split "`r?`n")) {
        $t = $line.Trim()
        if (-not $t) { continue }
        if ($t -match '^([0-9a-fA-F]{64})\s+\*?(.+)$') {
            if ($Matches[2].Trim().EndsWith($AssetName)) { $expected = $Matches[1].ToLower(); break }
        } elseif ($t -match '^([0-9a-fA-F]{64})$' -and $sumAsset.name -like "$AssetName*") {
            $expected = $Matches[1].ToLower(); break
        }
    }
    if (-not $expected) {
        Write-Warning "[install] $(T 'ShaMissingWarn' @($Label))"
        return $true
    }
    $actual = (Get-FileHash -LiteralPath $FilePath -Algorithm SHA256).Hash.ToLower()
    if ($actual -ne $expected) {
        Write-Error (T 'ShaVerifyFail' @($AssetName))
        return $false
    }
    Write-Host "[install] $(T 'ShaVerifyOk' @($AssetName))" -ForegroundColor DarkGreen
    return $true
}

function Install-GitHubZipBinary([string]$Repo, [string]$AssetRegex, [string]$ExeName, [string]$DestDir, [string]$Label) {
    Write-Host "[install] $(T 'InstallingDep' @($Label))" -ForegroundColor Cyan
    $tmpDir = Join-Path ([IO.Path]::GetTempPath()) ("agy-dl-$ExeName-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
    New-Item -ItemType Directory -Force $tmpDir | Out-Null
    try {
        $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers @{ 'User-Agent' = 'agy-toolkit-installer' }
        $asset = $rel.assets | Where-Object { $_.name -match $AssetRegex } | Select-Object -First 1
        if (-not $asset) { throw "Matching Windows release asset not found in $Repo." }

        $zipPath = Join-Path $tmpDir $asset.name
        Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $zipPath -Headers @{ 'User-Agent' = 'agy-toolkit-installer' }
        if (-not (Verify-DownloadSha256 $zipPath $asset.name $rel.assets $Label)) { return $false }

        $extDir = Join-Path $tmpDir 'extract'
        Expand-Archive -LiteralPath $zipPath -DestinationPath $extDir -Force
        $bin = Get-ChildItem -LiteralPath $extDir -Recurse -Filter $ExeName | Select-Object -First 1
        if (-not $bin) { throw "$ExeName not found inside $($asset.name)." }

        New-Item -ItemType Directory -Force $DestDir | Out-Null
        $destExe = Join-Path $DestDir $ExeName
        Copy-Item -LiteralPath $bin.FullName -Destination $destExe -Force
        Add-ToUserPath $DestDir
        Write-Host "[install] $(T 'DepInstalled' @($Label))" -ForegroundColor Green
        return $true
    } catch {
        Write-Warning "[install] $(T 'DepFailed' @($Label, $_.Exception.Message))"
        return $false
    } finally {
        Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Install-MissingDependencies($Deps) {
    $missingIds = @($Deps | Where-Object { -not $_.Ok } | ForEach-Object { $_.Id })
    if ($missingIds.Count -eq 0) { return }

    if ($missingIds -contains 'agy-engine') {
        $null = Install-AgyEngineNative
    }

    $engineReadyNow = [bool](Resolve-AgyEngineExe)

    if (($LegacyExternalTools -or (-not $engineReadyNow)) -and ($missingIds -contains 'rg'))     { $null = Install-WingetPackage 'BurntSushi.ripgrep.MSVC' 'ripgrep (rg)' }
    if (($LegacyExternalTools -or (-not $engineReadyNow)) -and ($missingIds -contains 'fd'))     { $null = Install-WingetPackage 'sharkdp.fd' 'fd-find (fd)' }
    if (($LegacyExternalTools -or (-not $engineReadyNow)) -and ($missingIds -contains 'ffmpeg')) { $null = Install-WingetPackage 'Gyan.FFmpeg' 'ffmpeg' }

    if (($LegacyExternalTools -or (-not $engineReadyNow)) -and ($missingIds -contains 'pillow')) {
        $pyExe = Resolve-PythonExe
        if (-not $pyExe) {
            $null = Install-WingetPackage 'Python.Python.3.12' 'Python 3.12'
            Refresh-ProcessPath
            $pyExe = Resolve-PythonExe
        }
        if (-not $pyExe) {
            Write-Warning "[install] $(T 'DepFailed' @('Python + Pillow', 'python.exe not found after install'))"
        } else {
            Write-Host "[install] $(T 'InstallingDep' @('Python + Pillow'))" -ForegroundColor Cyan
            try {
                & $pyExe -m pip install --upgrade --use-feature=truststore pillow
                if ($LASTEXITCODE -ne 0) {
                    Write-Host "[install] $(T 'PipTrustFallback')" -ForegroundColor DarkGray
                    & $pyExe -m pip install --upgrade pillow
                }
                if ($LASTEXITCODE -eq 0) {
                    Write-Host "[install] $(T 'DepInstalled' @('Python + Pillow'))" -ForegroundColor Green
                } else {
                    Write-Warning "[install] $(T 'DepFailed' @('Python + Pillow', "pip exit $LASTEXITCODE"))"
                }
            } catch {
                Write-Warning "[install] $(T 'DepFailed' @('Python + Pillow', $_.Exception.Message))"
            }
        }
    }

    if (($LegacyExternalTools -or (-not $engineReadyNow)) -and ($missingIds -contains 'ripwire')) {
        $null = Install-GitHubZipBinary 'redhat-et/ripwire' 'windows.*(x86_64|x64).*\.zip$' 'ripwire.exe' (Join-Path $env:LOCALAPPDATA 'Programs\ripwire') 'ripwire'
    }

    if ($missingIds -contains 'agy-vision') {
        $siblingCli = Join-Path (Split-Path -Parent $RepoRoot) 'agy-vision\crates\av-cli'
        $siblingToml = Join-Path $siblingCli 'Cargo.toml'
        $cargoCmdObj = Get-Command cargo -ErrorAction SilentlyContinue
        $cargoCmd = if ($cargoCmdObj) { $cargoCmdObj.Source } else { $null }
        if (-not $cargoCmd) {
            $cargoHome = Join-Path $HOME '.cargo\bin\cargo.exe'
            if (Test-Path -LiteralPath $cargoHome) { $cargoCmd = $cargoHome }
        }
        $installedAv = $false
        if ($cargoCmd) {
            Write-Host "[install] $(T 'InstallingDep' @('agy-vision (QA MCP)'))" -ForegroundColor Cyan
            try {
                if (Test-Path -LiteralPath $siblingToml) {
                    & $cargoCmd install --path $siblingCli -j 2 --locked
                    if ($LASTEXITCODE -ne 0) {
                        & $cargoCmd install --path $siblingCli -j 2 --locked --offline
                    }
                } else {
                    & $cargoCmd install --git https://github.com/maliquem/agy-vision.git av-cli -j 2 --locked
                }
                if ($LASTEXITCODE -eq 0) {
                    Write-Host "[install] $(T 'DepInstalled' @('agy-vision (QA MCP)'))" -ForegroundColor Green
                    $installedAv = $true
                } else {
                    Write-Warning "[install] $(T 'DepFailed' @('agy-vision (QA MCP)', "cargo exit $LASTEXITCODE"))"
                }
            } catch {
                Write-Warning "[install] $(T 'DepFailed' @('agy-vision (QA MCP)', $_.Exception.Message))"
            }
        }
        if (-not $installedAv) {
            $null = Install-GitHubZipBinary 'maliquem/agy-vision' 'windows.*(x86_64|amd64|x64).*\.zip$' 'agy-vision.exe' (Join-Path $env:LOCALAPPDATA 'Programs\agy-vision') 'agy-vision (QA MCP)'
        }
    }

    if ($missingIds -contains 'agy-probe') {
        $siblingProbeDir = Join-Path (Split-Path -Parent $RepoRoot) 'agy-probe'
        $siblingProbeToml = Join-Path $siblingProbeDir 'Cargo.toml'
        $cargoCmdObj = Get-Command cargo -ErrorAction SilentlyContinue
        $cargoCmd = if ($cargoCmdObj) { $cargoCmdObj.Source } else { $null }
        if (-not $cargoCmd) {
            $cargoHome = Join-Path $HOME '.cargo\bin\cargo.exe'
            if (Test-Path -LiteralPath $cargoHome) { $cargoCmd = $cargoHome }
        }
        $installedAp = $false
        if ($cargoCmd) {
            Write-Host "[install] $(T 'InstallingDep' @('agy-probe & desktop (7 tools)'))" -ForegroundColor Cyan
            try {
                if (Test-Path -LiteralPath $siblingProbeToml) {
                    & $cargoCmd install --path $siblingProbeDir -j 2 --locked
                    if ($LASTEXITCODE -ne 0) {
                        & $cargoCmd install --path $siblingProbeDir -j 2 --locked --offline
                    }
                } else {
                    & $cargoCmd install --git https://github.com/maliquem/agy-probe.git -j 2 --locked
                }
                if ($LASTEXITCODE -eq 0) {
                    Write-Host "[install] $(T 'DepInstalled' @('agy-probe & desktop (7 tools)'))" -ForegroundColor Green
                    $installedAp = $true
                } else {
                    Write-Warning "[install] $(T 'DepFailed' @('agy-probe & desktop (7 tools)', "cargo exit $LASTEXITCODE"))"
                }
            } catch {
                Write-Warning "[install] $(T 'DepFailed' @('agy-probe & desktop (7 tools)', $_.Exception.Message))"
            }
        }
        if (-not $installedAp) {
            $null = Install-GitHubZipBinary 'maliquem/agy-probe' 'windows.*(x86_64|amd64|x64).*\.zip$' 'agy-probe.exe' (Join-Path $env:LOCALAPPDATA 'Programs\agy-probe') 'agy-probe & desktop (7 tools)'
        }
    }

    if (($LegacyExternalTools -or (-not $engineReadyNow)) -and ($missingIds -contains 'ai-memory')) {
        $aiExe = Join-Path $env:LOCALAPPDATA 'Programs\ai-memory\ai-memory.exe'
        $aiCmd = if (Test-Path -LiteralPath $aiExe) { $aiExe } else {
            $aiCmdObj = Get-Command ai-memory -ErrorAction SilentlyContinue
            if ($aiCmdObj) { $aiCmdObj.Source } else { $null }
        }
        if (-not $aiCmd) {
            $null = Install-GitHubZipBinary 'akitaonrails/ai-memory' 'windows.*(x86_64|amd64|x64).*\.zip$' 'ai-memory.exe' (Join-Path $env:LOCALAPPDATA 'Programs\ai-memory') 'ai-memory'
            if (Test-Path -LiteralPath $aiExe) { $aiCmd = $aiExe }
        }
        if ($aiCmd) {
            try {
                & $aiCmd setup --agent antigravity-cli --yes --absolute-paths
                if ($LASTEXITCODE -ne 0) {
                    Write-Warning "[install] $(T 'DepFailed' @('ai-memory setup', "exit $LASTEXITCODE"))"
                }
            } catch {
                Write-Warning "[install] $(T 'DepFailed' @('ai-memory setup', $_.Exception.Message))"
            }
        } else {
            Merge-AiMemoryHooksTemplate
        }
    }

    if (($LegacyExternalTools -or (-not $engineReadyNow)) -and ($missingIds -contains 'rtk')) {
        $rtkExe = Join-Path $env:LOCALAPPDATA 'Programs\rtk\rtk.exe'
        $rtkCmd = if (Test-Path -LiteralPath $rtkExe) { $rtkExe } else {
            $rtkCmdObj = Get-Command rtk -ErrorAction SilentlyContinue
            if ($rtkCmdObj) { $rtkCmdObj.Source } else { $null }
        }
        if (-not $rtkCmd) {
            $null = Install-GitHubZipBinary 'rtk-ai/rtk' '(x86_64|amd64|x64).*windows.*\.zip$|windows.*(x86_64|amd64|x64).*\.zip$' 'rtk.exe' (Join-Path $env:LOCALAPPDATA 'Programs\rtk') 'rtk'
            if (Test-Path -LiteralPath $rtkExe) { $rtkCmd = $rtkExe }
        }
        if ($rtkCmd) {
            try {
                & $rtkCmd init -g --agent antigravity --auto-patch
                if ($LASTEXITCODE -ne 0) {
                    Write-Warning "[install] $(T 'DepFailed' @('rtk init', "exit $LASTEXITCODE"))"
                }
            } catch {
                Write-Warning "[install] $(T 'DepFailed' @('rtk init', $_.Exception.Message))"
            }
        }
        # Apply Windows PowerShell-safe exclude_commands = ["ls"] AFTER rtk init so init never overwrites it
        Ensure-RtkConfig
    }

    if ($LegacyExternalTools -and ($missingIds -contains 'ponytail')) {
        $ponytailDir = Join-Path $PluginsDir 'ponytail'
        if (-not (Test-Path -LiteralPath (Join-Path $ponytailDir 'skills\ponytail-review\SKILL.md'))) {
            if (Get-Command agy -ErrorAction SilentlyContinue) {
                Write-Host "[install] $(T 'InstallingDep' @('Ponytail'))" -ForegroundColor Cyan
                try {
                    & agy plugin install https://github.com/DietrichGebert/ponytail
                    if ($LASTEXITCODE -ne 0) {
                        Write-Warning "[install] $(T 'DepFailed' @('Ponytail', "agy exit $LASTEXITCODE"))"
                    }
                } catch {
                    Write-Warning "[install] $(T 'DepFailed' @('Ponytail', $_.Exception.Message))"
                }
            } else {
                Write-Warning "[install] $(T 'DepFailed' @('Ponytail', 'agy CLI not found'))"
            }
        }
        $cfgJs = Join-Path $ponytailDir 'hooks\ponytail-config.js'
        $instJs = Join-Path $ponytailDir 'hooks\ponytail-instructions.js'
        if ((Test-Path -LiteralPath $cfgJs) -and (Test-Path -LiteralPath $instJs) -and (Get-Command node -ErrorAction SilentlyContinue)) {
            try {
                $env:PONYTAIL_PLUGIN_DIR = $ponytailDir
                & node -e "const fs=require('fs'),path=require('path');const dir=process.env.PONYTAIL_PLUGIN_DIR;const cfg=require(path.join(dir,'hooks','ponytail-config.js'));const inst=require(path.join(dir,'hooks','ponytail-instructions.js'));cfg.writeDefaultMode('full');const rd=path.join(dir,'rules');fs.mkdirSync(rd,{recursive:true});fs.writeFileSync(path.join(rd,'AGENTS.md'),inst.getPonytailInstructions('full')+'\n','utf8');"
                if ($LASTEXITCODE -eq 0) {
                    Write-Host "[install] $(T 'DepInstalled' @('Ponytail (Full mode)'))" -ForegroundColor Green
                }
            } catch {
                Write-Warning "[install] $(T 'DepFailed' @('Ponytail Full mode', $_.Exception.Message))"
            } finally {
                Remove-Item Env:PONYTAIL_PLUGIN_DIR -ErrorAction SilentlyContinue
            }
        }
    }
}

function Register-CarbonOrchestrator {
    param(
        [string]$CarbonDir = (Join-Path $HOME '.gemini\antigravity\plugin_data\agy-toolkit\carbon-loop')
    )
    $carbonDir = $CarbonDir
    $carbonCfgPath = Join-Path $carbonDir 'config.json'

    $existing = [ordered]@{}
    if (Test-Path -LiteralPath $carbonCfgPath) {
        try {
            $parsed = Get-Content -LiteralPath $carbonCfgPath -Raw | ConvertFrom-Json -AsHashtable
            if ($parsed -is [hashtable]) {
                foreach ($k in $parsed.Keys) { $existing[$k] = $parsed[$k] }
            } else {
                Write-Warning "[install] $(T 'OrchCfgMalformed')"
                return
            }
        } catch {
            Write-Warning "[install] $(T 'OrchCfgMalformed')"
            return
        }
    }

    $existingDir = [string]$existing['orchestratorDir']
    if ($existingDir -and (Test-Path -LiteralPath (Join-Path $existingDir 'src\cli.mjs'))) {
        return
    }

    $siblingDir = Join-Path (Split-Path -Parent $RepoRoot) 'Agy-gemini-orchestrator'
    $programsDir = Join-Path $env:LOCALAPPDATA 'Programs\agy-gemini-orchestrator'
    $foundDir = ''
    foreach ($cand in @($siblingDir, $programsDir)) {
        if ($cand -and (Test-Path -LiteralPath (Join-Path $cand 'src\cli.mjs'))) {
            $foundDir = $cand
            break
        }
    }

    if (-not $foundDir -and $WithOrchestrator) {
        if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
            Write-Warning "[install] $(T 'OrchGitMissing')"
            return
        }
        Write-Host "[install] $(T 'OrchCloning' @($programsDir))" -ForegroundColor Cyan
        try {
            New-Item -ItemType Directory -Force (Split-Path -Parent $programsDir) | Out-Null
            & git clone https://github.com/maliquem/Agy-gemini-orchestrator.git $programsDir
            if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath (Join-Path $programsDir 'src\cli.mjs'))) {
                $foundDir = $programsDir
            } else {
                Write-Warning "[install] $(T 'OrchCloneFail' @("git exit $LASTEXITCODE"))"
            }
        } catch {
            Write-Warning "[install] $(T 'OrchCloneFail' @($_.Exception.Message))"
        }
    }

    if (-not $foundDir) { return }

    $existing['orchestratorDir'] = $foundDir
    New-Item -ItemType Directory -Force $carbonDir | Out-Null
    ($existing | ConvertTo-Json -Depth 10) + "`n" | Set-Content -LiteralPath $carbonCfgPath -Encoding utf8NoBOM
    Write-Host "[install] $(T 'OrchRegistered' @($carbonCfgPath, $foundDir))" -ForegroundColor Green
}

function Prompt-YesNo([string]$Question) {
    while ($true) {
        $ans = (Read-Host $Question).Trim().ToLower()
        if ($ans -eq '' -or $ans -eq 'y' -or $ans -eq 'yes' -or $ans -eq 's' -or $ans -eq 'sim') { return $true }
        if ($ans -eq 'n' -or $ans -eq 'no' -or $ans -eq 'nao' -or $ans -eq 'não') { return $false }
        Write-Host "  $(T 'YesHint')" -ForegroundColor DarkGray
    }
}

function Remove-SafePath([System.IO.FileSystemInfo]$Entry) {
    if ($Entry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        if ($Entry.PSIsContainer) { [System.IO.Directory]::Delete($Entry.FullName) }
        else { [System.IO.File]::Delete($Entry.FullName) }
        return
    }
    if ($Entry.PSIsContainer) {
        foreach ($child in @(Get-ChildItem -LiteralPath $Entry.FullName -Force -ErrorAction Stop)) {
            Remove-SafePath $child
        }
    }
    Remove-Item -LiteralPath $Entry.FullName -Force -ErrorAction Stop
}

function Sync-DirectoryContents([string]$SourceDir, [string]$DestDir) {
    if ([string]::IsNullOrWhiteSpace($SourceDir) -or [string]::IsNullOrWhiteSpace($DestDir)) {
        throw 'Sync-DirectoryContents requires non-empty paths.'
    }
    $srcFull = [System.IO.Path]::GetFullPath($SourceDir).TrimEnd('\', '/')
    $destFull = [System.IO.Path]::GetFullPath($DestDir).TrimEnd('\', '/')
    $destRoot = [System.IO.Path]::GetPathRoot($destFull).TrimEnd('\', '/')
    if ($destFull -ieq $destRoot) {
        throw "Refusing to sync into drive root: $DestDir"
    }
    if ($srcFull -ieq $destFull) {
        throw "Refusing self-sync on $DestDir"
    }

    if (Test-Path -LiteralPath $destFull) {
        $destItem = Get-Item -LiteralPath $destFull -Force
        if (($destItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -or -not $destItem.PSIsContainer) {
            Remove-SafePath $destItem
        }
    }
    New-Item -ItemType Directory -Force $destFull | Out-Null

    $srcChildren = @(Get-ChildItem -LiteralPath $srcFull -Force | Where-Object {
        -not ($_.Name -in @('__pycache__', '.pytest_cache') -or (-not $_.PSIsContainer -and $_.Name -like '*.pyc'))
    })
    $srcMap = @{}
    foreach ($c in $srcChildren) { $srcMap[$c.Name] = $c }

    foreach ($existing in @(Get-ChildItem -LiteralPath $destFull -Force -ErrorAction SilentlyContinue)) {
        $match = $srcMap[$existing.Name]
        if ($null -eq $match -or ($match.PSIsContainer -ne $existing.PSIsContainer)) {
            Remove-SafePath $existing
        }
    }

    foreach ($child in $srcChildren) {
        $destChild = Join-Path $destFull $child.Name
        if ($child.PSIsContainer) {
            Sync-DirectoryContents -SourceDir $child.FullName -DestDir $destChild
        } else {
            Copy-Item -LiteralPath $child.FullName -Destination $destChild -Force -ErrorAction Stop
        }
    }
}

# --- Main flow ---
$IsFirstInstall = -not (Test-Path -LiteralPath (Join-Path $TargetDir 'plugin.json'))

if (-not $InstallDepsOnly) {
    Write-Host "[install] $(T 'Syncing' @($TargetDir))"
    Stop-PluginNodeProcesses (@('agy-toolkit') + $(if ($RemoverLegados) { $Legados } else { @() }))

    New-Item -ItemType Directory -Force $TargetDir | Out-Null
    foreach ($item in @('plugin.json', 'package.json', 'hooks.json', 'mcp_config.json', 'README.md', 'README.pt-BR.md', 'rules', 'skills', 'modules', 'scripts', 'config-templates', 'assets')) {
        $src = Join-Path $RepoRoot $item
        $dest = Join-Path $TargetDir $item
        if (-not (Test-Path -LiteralPath $src)) { continue }
        if (Test-Path -LiteralPath $src -PathType Container) {
            Sync-DirectoryContents -SourceDir $src -DestDir $dest
        } else {
            Copy-Item -LiteralPath $src -Destination $dest -Force
        }
    }

    # Keep standalone ~/.gemini/config/skills/modernizacao (and ~/.claude/skills/modernizacao if present) synced from agy-toolkit
    $modSkillSrc = Join-Path $RepoRoot 'skills\modernizacao'
    if (Test-Path -LiteralPath $modSkillSrc) {
        foreach ($standaloneSkillDir in @(
            (Join-Path $ConfigDir 'skills\modernizacao'),
            (Join-Path $HOME '.claude\skills\modernizacao')
        )) {
            if (Test-Path -LiteralPath $standaloneSkillDir) {
                Sync-DirectoryContents -SourceDir $modSkillSrc -DestDir $standaloneSkillDir
            }
        }
    }

    # Sync preparo-medicao.ps1
    $preparoSrc = Join-Path $RepoRoot 'scripts\preparo-medicao.ps1'
    if (Test-Path -LiteralPath $preparoSrc) {
        New-Item -ItemType Directory -Force $ClaudeScripts | Out-Null
        Copy-Item -LiteralPath $preparoSrc -Destination (Join-Path $ClaudeScripts 'preparo-medicao.ps1') -Force
        Write-Host "[install] $(T 'PreparoSynced' @($ClaudeScripts))"
    }

    # Sync pc-leve.ps1 (low priority for agents and their jobs)
    New-Item -ItemType Directory -Force $ClaudeScripts | Out-Null
    Copy-Item -LiteralPath (Join-Path $RepoRoot 'scripts\pc-leve.ps1') -Destination (Join-Path $ClaudeScripts 'pc-leve.ps1') -Force

    if ($RemoverLegados) {
        foreach ($old in $Legados) {
            $p = Join-Path $PluginsDir $old
            if (Test-Path -LiteralPath $p) {
                try {
                    Remove-Item -LiteralPath $p -Recurse -Force -ErrorAction Stop
                    Write-Host "[install] $(T 'LegacyRemoved' @($old))"
                } catch {
                    Write-Warning "[install] $(T 'LegacyRemoveWarn' @($old, $_.Exception.Message))"
                }
            }
        }
    }

    # Sync newer native agy-engine.exe whenever a release build is present in the repo
    $repoReleaseCandidates = @(
        (Join-Path $RepoRoot 'native\agy-engine\target\x86_64-pc-windows-gnullvm\release\agy-engine.exe'),
        (Join-Path $RepoRoot 'native\agy-engine\target\release\agy-engine.exe')
    )
    if ($repoReleaseCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1) {
        $null = Install-AgyEngineNative
    }

    if ($AplicarConfigs) {
        $guardDest = Join-Path $ConfigDir 'agy-guard.json'
        $guardSrc = Join-Path $RepoRoot 'config-templates\agy-guard.json'
        if (Test-Path -LiteralPath $guardSrc) {
            Backup-FileIfExists $guardDest
            Copy-Item -LiteralPath $guardSrc -Destination $guardDest -Force
        }
        if ($LegacyExternalTools) {
            Merge-AiMemoryHooksTemplate
        }
        if ($LegacyExternalTools -or (Test-Path -LiteralPath (Join-Path $env:APPDATA 'rtk\config.toml'))) {
            Ensure-RtkConfig
        }
        Write-Host "[install] $(T 'ConfigsApplied')"
    }

    if ($Lang -eq 'pt' -or $Lang -eq 'en') {
        Save-ToolkitLanguage $Lang
    }
}

if (-not $InstallDepsOnly -or $WithOrchestrator) {
    Register-CarbonOrchestrator
}

# --- Dependency check & first-time install prompt ---
Write-Host ""
Write-Host "[install] $(T 'DepsHeader')" -ForegroundColor Cyan
$depStatus = Get-DependencyStatus
Show-DependencyTable $depStatus
$missing = @($depStatus | Where-Object { -not $_.Ok })

if ($missing.Count -eq 0) {
    Write-Host "[install] $(T 'DepsAllOk')" -ForegroundColor Green
} elseif (-not $PularDependencias) {
    $shouldInstall = $false
    $isInteractive = (-not $Yes) -and [Environment]::UserInteractive

    if ($InstalarDependencias) {
        $shouldInstall = $true
    } elseif ($InstallDepsOnly) {
        if ($Yes -or -not $isInteractive) {
            $shouldInstall = $true
        } else {
            $shouldInstall = Prompt-YesNo (T 'DepsOnlyPrompt' @($missing.Count))
        }
    } elseif ($IsFirstInstall) {
        if ($isInteractive) {
            $shouldInstall = Prompt-YesNo (T 'FirstInstallPrompt' @($missing.Count))
        } elseif ($Yes) {
            $shouldInstall = $true
        }
    } else {
        $missingNames = ($missing | ForEach-Object { $_.Label }) -join ', '
        Write-Host "[install] $(T 'DepsMissingTip' @($missing.Count, $missingNames))" -ForegroundColor Yellow
    }

    if ($shouldInstall) {
        Install-MissingDependencies $depStatus
        Write-Host ""
        Write-Host "[install] $(T 'FinalCheck')" -ForegroundColor Cyan
        Show-DependencyTable (Get-DependencyStatus)
    } elseif ($IsFirstInstall -or $InstallDepsOnly) {
        $installedScript = Join-Path $TargetDir 'scripts\install.ps1'
        $hintPath = if (Test-Path -LiteralPath $installedScript) { $installedScript } else { $PSCommandPath }
        Write-Host "[install] $(T 'DepsSkipped' @($hintPath))" -ForegroundColor DarkGray
    }
}

Write-Host ""
Write-Host "[install] $(T 'Done')" -ForegroundColor Green

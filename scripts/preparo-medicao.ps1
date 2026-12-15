<#
.SYNOPSIS
Preflight obrigatório antes de medições de performance (medir.py, Nsight, RenderDoc, WPA, jogo).
1) Confere se CPU e GPU estão livres de processos externos ao Antigravity por 30 segundos contínuos (relógio real).
2) Troca o esquema de energia do Windows para "Prisma Jogo" (salvando o anterior sem sobrescrever se já ativo).
3) Coloca a GPU em performance máxima quando houver privilégio Admin (nvidia-smi -lgc), sem falhar se não-Admin.
#>
param(
    [ValidateSet('executar', 'preparar', 'restaurar', 'checar', 'selftest')]
    [string]$Acao = 'executar',
    [int]$JanelaSegundos = 30,
    [int]$IntervaloSegundos = 5,
    [int]$MaxEsperaSegundos = 180,
    [int]$OcupadoLimiteSegundos = 90,
    [double]$MaxCpuPct = 15.0,
    [double]$MaxGpuPct = 10.0,
    [string]$PlanoNome = 'Prisma Jogo'
)

$ErrorActionPreference = 'Stop'

# Captura comando após '--' intacto para repassar ao wrapper
$rawArgs = @([Environment]::GetCommandLineArgs())
$cmdArgs = @()
for ($i = 0; $i -lt $rawArgs.Count; $i++) {
    if ($rawArgs[$i] -eq '--') {
        if ($i + 1 -lt $rawArgs.Count) { $cmdArgs = @($rawArgs[($i + 1)..($rawArgs.Count - 1)]) }
        break
    }
}
if ($Acao -eq 'executar' -and $cmdArgs.Count -eq 0) {
    $Acao = 'preparar'
}

$stateDir = if ($env:MEDIR_STATE_DIR) { $env:MEDIR_STATE_DIR } else { Join-Path $env:LOCALAPPDATA 'medir' }
$stateFile = Join-Path $stateDir 'preparo-estado.json'
$IGNORED_PROCS = @('antigravity', 'antigravity.exe', 'language_server', 'language_server.exe', 'agy', 'agy.exe', 'idle', 'system')

if (-not ('MedicaoSistema' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class MedicaoSistema {
    [DllImport("kernel32.dll")]
    public static extern bool GetSystemTimes(out long idle, out long kernel, out long user);
    public static bool IsAdmin() {
        using (var id = WindowsIdentity.GetCurrent()) {
            return (new WindowsPrincipal(id)).IsInRole(WindowsBuiltInRole.Administrator);
        }
    }
}
'@
}

function Is-AntigravityProcess([string]$name) {
    $low = "$name".ToLowerInvariant().Trim()
    return ($IGNORED_PROCS -contains $low) -or ($low -like 'antigravity*') -or ($low -like 'language_server*') -or ($low -like 'claude*')
}

function Get-CpuSample {
    $idle = 0L; $kernel = 0L; $user = 0L
    $null = [MedicaoSistema]::GetSystemTimes([ref]$idle, [ref]$kernel, [ref]$user)
    return @{ idle = $idle; total = ($kernel + $user) }
}

function Get-CpuPct($prev, $curr) {
    $dTotal = [double]($curr.total - $prev.total)
    $dIdle = [double]($curr.idle - $prev.idle)
    if ($dTotal -le 0) { return 0.0 }
    return [Math]::Max(0.0, [Math]::Min(100.0, 100.0 * (1.0 - $dIdle / $dTotal)))
}

function Get-ProcessCpuSnapshot {
    $map = @{}
    Get-Process -ErrorAction SilentlyContinue | ForEach-Object {
        try { $map[$_.Id] = @{ name = $_.ProcessName; sec = $_.TotalProcessorTime.TotalSeconds } } catch {}
    }
    return $map
}

function Get-ExternalCpuInfo($snapPrev, $snapCurr, [double]$elapsedSec) {
    if ($elapsedSec -le 0.1) { return @{ extPct = 0.0; agyPct = 0.0; top = @() } }
    $cores = [Math]::Max(1, [Environment]::ProcessorCount)
    $extSum = 0.0
    $agySum = 0.0
    $list = [Collections.Generic.List[object]]::new()
    foreach ($id in $snapCurr.Keys) {
        if ($id -eq $PID -or -not $snapPrev.ContainsKey($id)) { continue }
        $d = $snapCurr[$id].sec - $snapPrev[$id].sec
        if ($d -le 0) { continue }
        $pct = ($d / $elapsedSec / $cores) * 100.0
        $nm = $snapCurr[$id].name
        if (Is-AntigravityProcess $nm) {
            $agySum += $pct
        } else {
            $extSum += $pct
            if ($pct -ge 2.0) { $list.Add([pscustomobject]@{ name = $nm; pid = $id; pct = [Math]::Round($pct, 1) }) }
        }
    }
    $top = @($list | Sort-Object pct -Descending | Select-Object -First 3 | ForEach-Object { "CPU $($_.name)(pid=$($_.pid)): ~$($_.pct)%" })
    return @{ extPct = [Math]::Round($extSum, 1); agyPct = [Math]::Round($agySum, 1); top = $top }
}

function Get-GpuStatus {
    $smi = Get-Command nvidia-smi.exe -ErrorAction SilentlyContinue
    if (-not $smi) { return $null }
    try {
        $line = (& $smi.Source --query-gpu=name,utilization.gpu,utilization.memory,pstate,clocks.current.graphics,clocks.max.graphics,power.draw --format=csv,noheader,nounits 2>$null | Select-Object -First 1)
        if (-not $line) { return $null }
        $p = $line -split ',\s*'
        $totalGpu = [double]$p[1]

        # Separa uso de GPU de processos externos vs Antigravity via pmon
        $extGpuSm = 0.0
        $agyGpuSm = 0.0
        $hasPmon = $false
        $extOffenders = [Collections.Generic.List[string]]::new()
        try {
            $pmon = & $smi.Source pmon -c 1 2>$null
            foreach ($pl in $pmon) {
                if ($pl -match '^\s*\d+\s+(\d+)\s+\S+\s+(\d+|-)\s+(\d+|-)\s+\S+\s+\S+\s+\S+\s+\S+\s+(\S+)') {
                    $hasPmon = $true
                    $gpid = $Matches[1]; $sm = $Matches[2]; $mem = $Matches[3]; $pname = $Matches[4]
                    $smVal = if ($sm -ne '-') { [double]$sm } else { 0.0 }
                    if (Is-AntigravityProcess $pname) {
                        $agyGpuSm += $smVal
                    } else {
                        $extGpuSm += $smVal
                        if ($smVal -ge 5 -or ($mem -ne '-' -and [int]$mem -ge 5)) {
                            $extOffenders.Add("GPU ${pname}(pid=$gpid): sm=${sm}% mem=${mem}%")
                        }
                    }
                }
            }
        } catch {}

        # Se pmon identificou processos, avalia carga externa (descontando Antigravity da métrica global)
        $effectiveExtGpu = if ($hasPmon) { [Math]::Max($extGpuSm, [Math]::Max(0.0, $totalGpu - $agyGpuSm)) } else { $totalGpu }

        return [pscustomobject]@{
            name        = $p[0]
            gpuPct      = $totalGpu
            extGpuPct   = [Math]::Round($effectiveExtGpu, 1)
            agyGpuPct   = [Math]::Round($agyGpuSm, 1)
            memPct      = [double]$p[2]
            pstate      = $p[3]
            clkNow      = $p[4]
            clkMax      = $p[5]
            powerW      = $p[6]
            offenders   = @($extOffenders)
        }
    } catch {
        return $null
    }
}

function Wait-MachineIdle([int]$windowSec, [int]$intervalSec, [int]$maxWaitSec, [int]$busyLimitSec, [double]$maxCpu, [double]$maxGpu) {
    Write-Host "[preparo] Conferindo CPU externa (<$maxCpu%) e GPU externa (<$maxGpu%) livres por ${windowSec}s contínuos (relógio real)..."
    $start = Get-Date
    $cleanStartedAt = Get-Date
    $busyStartedAt = $null
    $prevCpu = Get-CpuSample
    $prevSnap = Get-ProcessCpuSnapshot
    $prevAt = Get-Date
    Start-Sleep -Seconds ([Math]::Min(2, [Math]::Max(1, $intervalSec)))

    while ($true) {
        $now = Get-Date
        $elapsed = ($now - $prevAt).TotalSeconds
        $currCpu = Get-CpuSample
        $currSnap = Get-ProcessCpuSnapshot
        $totalCpuPct = [Math]::Round((Get-CpuPct $prevCpu $currCpu), 1)
        $procInfo = Get-ExternalCpuInfo $prevSnap $currSnap $elapsed
        $extCpuPct = [Math]::Round([Math]::Max(0.0, [Math]::Min($totalCpuPct, $totalCpuPct - $procInfo.agyPct)), 1)
        $prevCpu = $currCpu
        $prevSnap = $currSnap
        $prevAt = $now

        $gpu = Get-GpuStatus
        $extGpuPct = if ($gpu) { $gpu.extGpuPct } else { 0.0 }
        $totalGpuPct = if ($gpu) { $gpu.gpuPct } else { 0.0 }

        $isBusy = ($extCpuPct -ge $maxCpu) -or ($extGpuPct -ge $maxGpu)
        if ($isBusy) {
            if (-not $busyStartedAt) { $busyStartedAt = $now }
            $offParts = @()
            if ($gpu -and $gpu.offenders.Count) { $offParts += $gpu.offenders }
            if ($procInfo.top.Count) { $offParts += $procInfo.top }
            $offenders = if ($offParts.Count) { $offParts -join ' | ' } else { 'processo externo não identificado' }
            Write-Host "[preparo] Ocupado (CPU_ext=${extCpuPct}%/tot=${totalCpuPct}% GPU_ext=${extGpuPct}%/tot=${totalGpuPct}%): $offenders"
            # Qualquer amostra ocupada zera a janela contínua (impede picos periódicos passarem)
            $cleanStartedAt = $now
            if (($now - $busyStartedAt).TotalSeconds -ge $busyLimitSec) {
                throw "Máquina ocupada por processos externos >= ${busyLimitSec}s (CPU_ext=${extCpuPct}% GPU_ext=${extGpuPct}% | $offenders). Feche os processos externos antes de medir."
            }
        } else {
            $busyStartedAt = $null
            $cleanElapsed = ($now - $cleanStartedAt).TotalSeconds
            if ($cleanElapsed -ge $windowSec) {
                Write-Host "[preparo] CPU_ext=${extCpuPct}% GPU_ext=${extGpuPct}% livres por $([Math]::Round($cleanElapsed, 1))s contínuos. OK para medir."
                return
            }
        }

        if (($now - $start).TotalSeconds -ge $maxWaitSec) {
            throw "Tempo máximo de espera (${maxWaitSec}s) atingido sem fechar janela contínua de ${windowSec}s livres (CPU_ext=${extCpuPct}% GPU_ext=${extGpuPct}%)."
        }
        Start-Sleep -Seconds $intervalSec
    }
}

function Get-ActivePowerScheme {
    $line = (& powercfg /getactivescheme 2>$null) -join ' '
    if ($line -match '([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})') {
        return $Matches[1]
    }
    return $null
}

function Find-PowerScheme([string]$nome) {
    $list = & powercfg /list 2>$null
    $escaped = [regex]::Escape($nome)
    foreach ($l in $list) {
        if ($l -match "([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\s*\(([^)]+)\)") {
            $guid = $Matches[1]; $label = $Matches[2]
            if ($label -match "^${escaped}s?$") { return @{ guid = $guid; name = $label } }
        }
    }
    foreach ($l in $list) {
        if ($l -match "([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\s*\(([^)]+)\)" -and $Matches[2] -match 'Prisma\s+Jogos?') {
            return @{ guid = $Matches[1]; name = $Matches[2] }
        }
    }
    return $null
}

function Apply-Environment([switch]$DryRun) {
    $prevGuid = Get-ActivePowerScheme
    $target = Find-PowerScheme $PlanoNome
    if (-not $target) {
        throw "Esquema de energia '$PlanoNome' não encontrado em 'powercfg /list'."
    }
    # Se já existe estado salvo e já estamos no plano alvo, preserva o plano original de antes da 1ª chamada
    if ($prevGuid -eq $target.guid -and (Test-Path -LiteralPath $stateFile)) {
        try {
            $saved = Get-Content -Raw -LiteralPath $stateFile | ConvertFrom-Json
            if ($saved -and $saved.prevPowerGuid) { $prevGuid = $saved.prevPowerGuid }
        } catch {}
    }

    if (-not $DryRun) {
        & powercfg /setactive $target.guid | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Falha ao ativar esquema de energia $($target.name) ($($target.guid))" }
    }
    Write-Host "[energia] Ativado: $($target.name) ($($target.guid)) [anterior: $prevGuid]"

    $gpuClockLocked = $false
    $gpu = Get-GpuStatus
    if ($gpu) {
        $isAdmin = [MedicaoSistema]::IsAdmin()
        if ($isAdmin -and -not $DryRun) {
            try {
                $null = & nvidia-smi -pm 1 2>$null
                $null = & nvidia-smi -lgc "$($gpu.clkMax),$($gpu.clkMax)" 2>$null
                if ($LASTEXITCODE -eq 0) { $gpuClockLocked = $true }
            } catch {}
        }
        if ($gpuClockLocked) {
            Write-Host "[gpu] $($gpu.name): clock travado em $($gpu.clkMax) MHz (Admin)."
        } else {
            Write-Host "[gpu] $($gpu.name): pstate=$($gpu.pstate) clk=$($gpu.clkNow)/$($gpu.clkMax)MHz pwr=$($gpu.powerW)W (sem Admin para -lgc; mantendo perfil padrão do driver)."
        }
    }

    New-Item -ItemType Directory -Force $stateDir | Out-Null
    $state = @{
        prevPowerGuid  = $prevGuid
        targetPower    = $target.guid
        gpuClockLocked = $gpuClockLocked
        timestamp      = (Get-Date).ToString('o')
    }
    if (-not $DryRun) {
        $state | ConvertTo-Json | Set-Content -LiteralPath $stateFile -Encoding utf8
    }
    return $state
}

function Restore-Environment($state = $null) {
    if (-not $state -and (Test-Path -LiteralPath $stateFile)) {
        try { $state = Get-Content -Raw -LiteralPath $stateFile | ConvertFrom-Json } catch {}
    }
    if ($state) {
        $restoredOk = $true
        if ($state.gpuClockLocked) {
            try {
                $null = & nvidia-smi -rgc 2>$null
                if ($LASTEXITCODE -ne 0) { $restoredOk = $false }
                else { Write-Host "[gpu] Clock destravado (nvidia-smi -rgc)." }
            } catch { $restoredOk = $false }
        }
        if ($state.prevPowerGuid) {
            try {
                & powercfg /setactive $state.prevPowerGuid | Out-Null
                if ($LASTEXITCODE -ne 0) { $restoredOk = $false }
                else { Write-Host "[energia] Restaurado esquema anterior: $($state.prevPowerGuid)" }
            } catch { $restoredOk = $false }
        }
        if ($restoredOk) {
            Remove-Item -LiteralPath $stateFile -Force -ErrorAction SilentlyContinue
        }
    }
}

switch ($Acao) {
    'selftest' {
        $prev = Get-ActivePowerScheme
        $pj = Find-PowerScheme $PlanoNome
        if (-not $prev) { throw 'selftest: powercfg /getactivescheme falhou' }
        if (-not $pj) { throw "selftest: '$PlanoNome' não encontrado" }
        $c1 = Get-CpuSample; Start-Sleep -Milliseconds 300; $c2 = Get-CpuSample
        $pct = Get-CpuPct $c1 $c2
        if ($pct -lt 0 -or $pct -gt 100) { throw "selftest: cpu% fora do intervalo: $pct" }
        $g = Get-GpuStatus
        $null = Apply-Environment -DryRun
        Write-Host "preparo-medicao: selftest ok (plano=$($pj.name) prev=$prev cpu=$([Math]::Round($pct,1))% gpu_ext=$(if($g){"$($g.extGpuPct)%"}else{'n/a'}))"
    }
    'checar' {
        Wait-MachineIdle $JanelaSegundos $IntervaloSegundos $MaxEsperaSegundos $OcupadoLimiteSegundos $MaxCpuPct $MaxGpuPct
    }
    'preparar' {
        Wait-MachineIdle $JanelaSegundos $IntervaloSegundos $MaxEsperaSegundos $OcupadoLimiteSegundos $MaxCpuPct $MaxGpuPct
        $null = Apply-Environment
    }
    'restaurar' {
        Restore-Environment
    }
    'executar' {
        Wait-MachineIdle $JanelaSegundos $IntervaloSegundos $MaxEsperaSegundos $OcupadoLimiteSegundos $MaxCpuPct $MaxGpuPct
        $st = Apply-Environment
        try {
            $exe = $cmdArgs[0]
            $rest = if ($cmdArgs.Count -gt 1) { @($cmdArgs[1..($cmdArgs.Count - 1)]) } else { @() }
            $global:LASTEXITCODE = 0
            & $exe @rest
            $code = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }
            exit $code
        } finally {
            Restore-Environment $st
        }
    }
}

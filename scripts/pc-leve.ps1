# PC leve: trabalhos do Claude e do Antigravity em prioridade baixa; o Windows atende primeiro quem usa o PC.
#   pc-leve.ps1             baixa os agentes e os trabalhos que ja estao rodando
#   pc-leve.ps1 -SoAgentes  baixa so os agentes (o que eles abrirem depois herda); roda sozinho a cada sessao
#   pc-leve.ps1 -Normal     desfaz
# Nao mexe em: medicao de desempenho, programa aberto pela pessoa (pai explorer.exe) e quem ja esta em Idle.
param([switch]$Normal, [switch]$SoAgentes)
$alvo = if ($Normal) { 'Normal' } else { 'BelowNormal' }

$agentes = Get-Process -Name claude, agy, language_server* -ErrorAction SilentlyContinue | Where-Object {
    # O app da janela (WindowsApps\...\app\Claude.exe) fica normal: e a tela que a pessoa usa.
    $_.Path -and $_.Path -notlike '*\app\Claude.exe' -and ($_.Name -ne 'claude' -or $_.Path -notlike '*\WindowsApps\*') -and
    ($_.Name -notlike 'language_server*' -or $_.Path -like '*antigravity*')
}
$ids = @($agentes | ForEach-Object { $_.Id })

if (-not $SoAgentes) {
    $todos = @(Get-CimInstance Win32_Process)
    $porId = @{}; foreach ($p in $todos) { $porId[[int]$p.ProcessId] = $p }
    # Medicao: o programa da fila com --sozinho ou tipo Medicao, ou medir.py/perfhelper, e tudo abaixo dele.
    $medindo = {
        param($p)
        for ($i = 0; $p -and $i -lt 32; $i++) {
            if ($p.CommandLine -match 'fila-exec\.mjs.*\s--sozinho\s|fila-exec\.mjs.*--tipo\s+"?Medi|medir\.py|preparo-medicao\.ps1|perfhelper(\.exe)?"?\s+(profile|compare|sweep|run)') { return $true }
            $p = $porId[[int]$p.ParentProcessId]
        }
        return $false
    }
    $nomes = 'python.exe', 'py.exe', 'ffmpeg.exe', 'cmake.exe', 'ninja.exe', 'cl.exe', 'link.exe', 'clang.exe', 'clang-cl.exe', 'cargo.exe', 'rustc.exe', 'bash.exe', 'sh.exe'
    foreach ($p in $todos) {
        if (-not ($p.Name -in $nomes -or $p.ExecutablePath -like 'C:\src\*' -or $p.CommandLine -like '*fila-exec*')) { continue }
        $pai = $porId[[int]$p.ParentProcessId]
        if ($pai -and $pai.Name -eq 'explorer.exe') { continue }
        if (& $medindo $p) { continue }
        $ids += [int]$p.ProcessId
    }
}

$n = 0
foreach ($id in ($ids | Select-Object -Unique)) {
    try {
        $q = Get-Process -Id $id -ErrorAction Stop
        if ($q.PriorityClass -ne $alvo -and $q.PriorityClass -ne 'Idle') { $q.PriorityClass = $alvo; $n++ }
    } catch {}   # terminou no meio ou e do sistema
}
"$n programas em prioridade $alvo"

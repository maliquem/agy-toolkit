# PC leve: trabalhos do Claude e do Antigravity em prioridade baixa; o Windows atende primeiro quem usa o PC.
#   pc-leve.ps1             baixa os agentes, o que eles abriram e os trabalhos soltos (compiladores, python, C:\src)
#   pc-leve.ps1 -SoAgentes  so os agentes e o que esta abaixo deles; roda sozinho a cada sessao
#   pc-leve.ps1 -Normal     desfaz
# Nao mexe em: medicao de desempenho, programa que a pessoa abriu pelo Windows e quem ja esta em Idle.
param([switch]$Normal, [switch]$SoAgentes)
$alvo = if ($Normal) { 'Normal' } else { 'BelowNormal' }

$todos = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine, CreationDate)
$porId = @{}; foreach ($p in $todos) { $porId[[int]$p.ProcessId] = $p }

# Medicao em andamento: a fila guarda na ficha o PID de quem mede.
$fila = if ($env:FILA_BUILD_DIR) { $env:FILA_BUILD_DIR } else { Join-Path $env:LOCALAPPDATA 'fila-build' }
$medindo = @{}
foreach ($f in Get-ChildItem (Join-Path $fila 'fichas') -Filter *.json -ErrorAction SilentlyContinue) {
    try {
        $j = Get-Content -LiteralPath $f.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($j.estado -eq 'rodando' -and ($j.sozinho -or "$($j.tipo)" -like 'Medi*') -and $j.childPid) { $medindo[[int]$j.childPid] = $true }
    } catch {}   # ficha sendo escrita ou apagada
}

function Test-Agente($p) {
    $c = "$($p.ExecutablePath)"
    # O app da janela (WindowsApps\...\app\Claude.exe) nao e agente: e a tela que a pessoa usa.
    ($p.Name -eq 'claude.exe' -and $c -and $c -notlike '*\app\Claude.exe' -and $c -notlike '*\WindowsApps\*') -or
    $p.Name -eq 'agy.exe' -or ($p.Name -like 'language_server*' -and $c -like '*antigravity*')
}

# Sobe a familia do processo: 'medicao', 'agente' (e ou veio de um), 'pessoa' (veio do Explorer) ou ''.
function Get-Origem($p) {
    $achou = ''
    for ($i = 0; $p -and $i -lt 32; $i++) {
        if ($medindo[[int]$p.ProcessId] -or $p.Name -eq 'perfhelper.exe' -or
            $p.CommandLine -match 'fila-exec\.mjs.*\s--sozinho\s|fila-exec\.mjs.*--tipo\s+"?Medi|medir\.py|preparo-medicao\.ps1') { return 'medicao' }
        if (-not $achou) {
            if (Test-Agente $p) { $achou = 'agente' } elseif ($p.Name -eq 'explorer.exe') { return 'pessoa' }
        }
        $pai = $porId[[int]$p.ParentProcessId]
        # PID reaproveitado: pai mais novo que o filho nao e pai.
        $p = if ($pai -and $pai.CreationDate -le $p.CreationDate) { $pai } else { $null }
    }
    $achou
}

$nomes = 'python.exe', 'py.exe', 'ffmpeg.exe', 'cmake.exe', 'ninja.exe', 'cl.exe', 'link.exe', 'clang.exe', 'clang-cl.exe', 'cargo.exe', 'rustc.exe', 'bash.exe', 'sh.exe'
$n = 0
foreach ($p in $todos) {
    if ($p.ProcessId -eq $PID) { continue }
    $origem = Get-Origem $p
    $quer = $alvo
    # Quem mede precisa de Normal, mesmo aberto por um agente que ja estava baixado.
    if ($p.Name -eq 'perfhelper.exe') { $quer = 'Normal' }
    elseif ($origem -in 'medicao', 'pessoa') { continue }
    elseif ($origem -ne 'agente' -and ($SoAgentes -or -not ($p.Name -in $nomes -or $p.ExecutablePath -like 'C:\src\*' -or $p.CommandLine -like '*fila-exec*'))) { continue }
    try {
        $q = Get-Process -Id $p.ProcessId -ErrorAction Stop
        if ($q.PriorityClass -and $q.PriorityClass -ne $quer -and $q.PriorityClass -ne 'Idle') { $q.PriorityClass = $quer; $n++ }
    } catch {}   # terminou no meio ou e do sistema
}
"$n programas mudaram de prioridade ($alvo)"

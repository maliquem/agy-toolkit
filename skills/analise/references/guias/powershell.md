# Guia de Revisão — PowerShell

Ler junto a `AVISOS.md` quando o diff/área incluir `.ps1`, `.psm1` ou `.psd1`.

## Compatibilidade Windows PowerShell 5.1 vs PowerShell 7 (`pwsh`)
- Conferir `#Requires -Version`: scripts sem `#Requires -Version 7.0` podem rodar em PowerShell 5.1, onde `&&`, `||`, `??`, `?:`, `-AsHashtable` e `utf8NoBOM` **não existem**.
- Em PowerShell 5.1, `-Encoding UTF8` grava BOM; quando arquivo sem BOM for exigido (JSON/TOML/UTF-8 interop), usar `[System.IO.File]::WriteAllText(..., [System.Text.UTF8Encoding]::new($false))` ou declarar `#Requires -Version 7.0`.

## Erros e comandos nativos
- `$ErrorActionPreference = 'Stop'` **não** interrompe execução quando um executável nativo (`git`, `winget`, `python`, `cargo`) retorna código != 0: sempre checar `$LASTEXITCODE`.
- Em `try/catch` envolvendo comando nativo, lembrar que `2>&1` gera `ErrorRecord` em PS 5.1 e pode disparar `catch` mesmo quando o programa apenas escreveu aviso no `stderr`.
- Funções que retornam valor: qualquer saída solta no pipeline (`Write-Output`, expressão não capturada, `New-Item` sem `| Out-Null`) polui o valor de retorno! Usar `Write-Host` para log ou `| Out-Null` / `$null = ...`.

## Caminhos, wildcards e segurança
- Usar `-LiteralPath` em vez de `-Path` sempre que o caminho puder conter `[ ]`, `*` ou `?` (comum em arquivos de jogos, backups e nomes de pasta).
- Evitar `Invoke-Expression` (`iex`) com qualquer entrada externa ou variável não controlada.
- Remoção recursiva: checar que o caminho alvo não está vazio/raiz e nunca usar `Remove-Item -Recurse` cego sobre junctions/symlinks sem cuidado (no Windows, usar `[IO.Directory]::Delete` para remover junction sem apagar o destino).
- Downloads de binários/releases: exigir HTTPS e verificar hash SHA-256 quando disponível; limpar diretório temporário em bloco `finally`.

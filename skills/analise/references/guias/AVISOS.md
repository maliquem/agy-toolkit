# AVISOS — Regras Transversais de Revisão

Usar em toda revisão (`/analise` e `/auditoria`) junto ao guia da(s) linguagem(ns) tocadas.
Se existir `~/.claude/pacotes/guias-revisao/AVISOS.md` na máquina, ler também como complemento local.

## Contratos e callers
- Alterou assinatura, retorno, código de saída, formato JSON ou efeito colateral: conferir todos os callers e testes no repo.
- Validar saída de `ripwire` (`quality_delta`, `affected`, `doc_drift`) quando anexada ao brief; tratar cada alerta como pista verificável no código real.
- Nunca assumir que código fora do diff continua compatível sem abrir os pontos de chamada.

## Erros, dados e estado
- Catch/fallback silencioso que mascara falha real (retorna vazio/zero/sucesso falso) é bug `Must`/`Should` salvo justificativa explícita.
- Escritas de estado/config/cache devem ser atômicas (temp + rename, com fallback seguro no Windows quando destino está bloqueado) para evitar JSON/arquivo truncado.
- Validar fronteiras externas: argumentos CLI, env vars, entrada de usuário, arquivos corrompidos/vazios/truncados, JSON inválido, UTF-8 com BOM.
- Checar limites numéricos: `0`, negativo, `NaN`, `Infinity`, vazio, `max`, off-by-one (`<` vs `<=`).

## Windows, caminhos e processos
- Caminhos Windows: case-insensitive, separador `\`, espaços, colchetes `[]`, prefixos de drive e path traversal (`..`); nunca comparar paths sem `path.resolve` + normalização de caixa.
- Subprocessos: sempre definir timeout quando puder travar, matar árvore completa (`/PID /T /F` no Windows) e evitar interpolação em shell (`cmd /c`, `sh -c`) com dados não confiáveis.
- Nunca apagar diretórios protegidos ou seguir junctions/symlinks recursivamente sem checagem.

## Concorrência e desempenho
- Identificar races check-then-act (TOCTOU) em arquivos, locks, caches e estruturas compartilhadas.
- Evitar crescimento ilimitado de logs, mapas, caches e filas sem rotação ou teto.
- Em código de tempo real (recomp, GPU/Vulkan, SPU2, frame loop): flagrar alocações, I/O ou locks por quadro/sample.

## UI e documentação
- Mudança de UI/HTML/CSS/layout/texto exige evidência de verificação visual por subagente (alinhamento, sobreposição, corte, 2 idiomas, estados reais).
- Mudança em CLI, MCP schema, flags ou paths exige checar docs/testes afetados (`doc_drift`).

## Disciplina de revisão
- Comentário `shortcut:` ou `ponytail:` só dispensa achado se declarar limite concreto e o uso atual ainda estiver abaixo dele.
- Zero achado sem prova no código; zero sugestão puramente cosmética.

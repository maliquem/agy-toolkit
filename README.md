# AGY Toolkit (`agy-toolkit`)

Mega-plugin unificado do Antigravity (Windows) reunindo **11 skills de workflow**, **5 servidores MCP** (`windows`, `router`, `tools`, `lab`, `code`), **5 hooks de ciclo de vida** (`model-router`, `media-slim`, `inbox-and-cache-guard`) e o pré-voo de medição de performance (`preparo-medicao.ps1`).

## Conteúdo

- **Skills (`skills/`):** `agent-desktop`, `analise`, `auditoria`, `compactar`, `desempenho`, `documento`, `inserir-iso`, `ocr`, `recomp`, `traducao`, `watcher`.
- **Módulos (`modules/`):**
  - `dashboard` (embutido em `agy-toolkit_router` via `abrir_monitor` + `modules/shared/activity.mjs`): painel visual nativo (MCP App no painel lateral e barra esquerda) mostrando ações ao vivo dos hooks/MCPs, economia do `media-slim`, saúde do ambiente, fila/energia, inbox do `ai-memory` e toggles rápidos.
  - `abrir-windows` (`agy-toolkit_windows`): botões no chat para abrir arquivos/HTML no app padrão ou Windows Explorer.
  - `model-router` (`agy-toolkit_router` + `PreToolUse`): roteamento dinâmico de modelo/esforço para subagentes, `swarm add`, `agy` CLI e sessões via `open_session`.
  - `media-slim` (`PreInvocation` + `PreToolUse`): compressão silenciosa em `.user_uploaded/` e cache reduzido não-destrutivo em `read_file` de imagens grandes.
  - `inbox-and-cache-guard` (`PreInvocation` + `PreToolUse` + `extract-micro-skills.mjs`): alerta automático de inbox pendente do `ai-memory` e guarda do TTL de 5 min do KV cache (`input + cache`).
  - `dev-toolbox` (`agy-toolkit_tools`): `fast_search` (`rg`), `fast_find` (`fd`), `img_inspect` (RGBA/diff em C), `img_contact_sheet`, `bin_inspect` (hexdump/`struct`/Shift-JIS/PS1-PS2) e `read_session_clean`.
  - `recomp-lab` (`agy-toolkit_lab`): `queue_status`, `build_and_test`, `game_smoke` e `perf_run` com cleanup de árvore de processo em timeout.
  - `ripwire` (`agy-toolkit_code`): servidor MCP enxuto (11 verbos C++/Rust sem o pacote de 17 skills).
- **Scripts (`scripts/`):** `preparo-medicao.ps1` e `install.ps1`.
- **Templates (`config-templates/`):** `agy-guard.json`, `rtk-config.toml` e `ai-memory-hooks.json`.

## Instalação / Atualização

```powershell
pwsh -NoProfile -File K:\src\agy-toolkit\scripts\install.ps1 -RemoverLegados
```

*(Adicione `-AplicarConfigs` em uma máquina nova para aplicar também `agy-guard.json`, `hooks.json` e `rtk/config.toml`.)*

## Testes

```powershell
pwsh -NoProfile -Command 'foreach ($t in Get-ChildItem K:\src\agy-toolkit\modules -Recurse -Filter "*.test.mjs") { node --no-warnings --test $t.FullName; if ($LASTEXITCODE) { exit $LASTEXITCODE } }'
pwsh -NoProfile -File K:\src\agy-toolkit\scripts\preparo-medicao.ps1 -Acao selftest
```

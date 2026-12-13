# Guia de Revisão — JavaScript / TypeScript / Node.js

Ler junto a `AVISOS.md` quando o diff/área incluir `.js`, `.mjs`, `.cjs`, `.ts`, `.tsx` ou `package.json`.

## Assincronia e erros
- Promises não aguardadas (`async` sem `await`, `.then` sem `.catch`, `forEach(async ...)`), que causam `UnhandledPromiseRejection` ou ordenação errada.
- `try { ... } catch {}` engolindo erro real (ex.: erro de permissão, JSON corrompido em escrita, falha de processo) — aceitar apenas quando documentado e seguro (ex.: arquivo opcional ausente `ENOENT`).
- `setTimeout`/`setInterval`/handles abertos mantendo processo Node preso (conferir `.unref()` ou `clearTimeout` em `finally`).

## Segurança, paths e subprocessos
- Nunca passar entrada externa para `exec`/`execSync`/shell (`shell: true`) — usar `execFile`/`spawn` com array de argumentos e `windowsHide: true` no Windows.
- Path traversal: ao resolver caminho relativo a uma raiz, validar `resolved.startsWith(root + path.sep)` com normalização case-insensitive no Windows (`toLowerCase()`).
- Injeção em HTML/UI (painéis MCP App, relatórios HTML): escapar dados dinâmicos (`escapeHtml`) antes de `innerHTML` ou template strings HTML; preferir `textContent`.
- Prototype pollution / chaves reservadas: usar `Object.hasOwn(obj, key)` ou `Map`/`Set` em vez de `obj[key]` direto para lookup de chave externa.

## Contratos, tipos e dados
- Hooks do Antigravity (protojson estrito): saída `stdout` só pode conter chaves válidas do contrato do evento (chave extra invalida o JSON inteiro e faz o hook falhar silenciosamente).
- MCP servers: validar argumentos obrigatórios, tipos, intervalos (`Number.isFinite`, `Number.isInteger`) e retornar erro estruturado sem derrubar o stdio server.
- Regex: evitar backtracking catastrófico (ReDoS), cuidar com flag `g`/`y` reutilizada em regex global (`lastIndex` persiste entre chamadas!).
- Escrita de JSON/estado: strip BOM ao ler (`\uFEFF`), escrita atômica (temp + rename) e proteção contra concorrência/rotação de logs.

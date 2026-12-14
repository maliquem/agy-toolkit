import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const QUEUE_CAPACITY = 4;
const CLAIM_LOCK_STALE_MS = 15_000;
const DEFAULT_POLL_MS = 200;

export function getFilaDir() {
  if (process.env.FILA_BUILD_DIR) return process.env.FILA_BUILD_DIR;
  const localApp =
    process.env.LOCALAPPDATA ||
    (process.platform === 'win32'
      ? path.join(os.homedir(), 'AppData', 'Local')
      : path.join(os.homedir(), '.local', 'state'));
  return path.join(localApp, 'fila-build');
}

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Reads a text file while stripping UTF-8 BOM or decoding UTF-16LE/BE BOM
 * (PowerShell 5.1 Out-File / Set-Content -Encoding utf8 frequently writes BOMs).
 */
export function readTextAutoBom(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le').replace(/^\uFEFF/, '');
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(2));
    swapped.swap16();
    return swapped.toString('utf16le').replace(/^\uFEFF/, '');
  }
  return buf.toString('utf8').replace(/^\uFEFF/, '');
}

function writeJsonAtomicSync(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 6)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.copyFileSync(tmp, filePath);
    fs.rmSync(tmp, { force: true });
  }
}

function normalizeFicha(raw, fallbackId = '') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const pidRaw = raw.pid ?? raw.Pid ?? raw.PID ?? raw.processId;
  const pid = Number(pidRaw);
  const estadoRaw = String(raw.estado ?? raw.Estado ?? raw.status ?? raw.state ?? 'espera').trim().toLowerCase();
  const isRunning = estadoRaw === 'rodando' || estadoRaw === 'running' || estadoRaw === 'executando' || estadoRaw === 'active';
  const pesoNum = Number(raw.peso ?? raw.Peso ?? raw.weight ?? 1);
  const peso = Number.isFinite(pesoNum) && pesoNum >= 1 ? Math.min(QUEUE_CAPACITY, Math.trunc(pesoNum)) : 1;
  return {
    id: String(raw.id ?? raw.Id ?? fallbackId),
    nome: String(raw.nome ?? raw.Nome ?? raw.name ?? 'job'),
    tipo: String(raw.tipo ?? raw.Tipo ?? raw.type ?? ''),
    peso,
    pid: Number.isInteger(pid) && pid > 0 ? pid : null,
    prioridade: Boolean(raw.prioridade ?? raw.Prioridade ?? raw.priority),
    cmd: String(raw.cmd ?? raw.Cmd ?? raw.command ?? '').slice(0, 120),
    inicio: raw.inicio ?? raw.Inicio ?? raw.startedAt ?? raw.criado ?? raw.Criado ?? null,
    criado: raw.criado ?? raw.Criado ?? raw.createdAt ?? raw.inicio ?? raw.Inicio ?? null,
    isRunning,
  };
}

export function readQueueSnapshot(args = {}) {
  const dir = getFilaDir();
  const fichasDir = path.join(dir, 'fichas');
  const histPath = path.join(dir, 'historico.jsonl');
  const paused = fs.existsSync(path.join(dir, 'pausa'));
  const rawLimit = args.recentHistory;
  const recentLimit = rawLimit === 0 ? 0 : Math.max(1, Math.min(20, Number(rawLimit) || 8));

  const running = [];
  const waiting = [];
  let usedPoints = 0;

  // Also count legacy lock/lock2 folders if present with live owner
  for (const legacy of ['lock', 'lock2']) {
    const ownerFile = path.join(dir, legacy, 'dono.txt');
    if (fs.existsSync(ownerFile)) {
      try {
        const parts = readTextAutoBom(ownerFile).trim().split('|');
        const pidNum = Number(String(parts[0] || '').trim());
        if (isPidAlive(pidNum)) {
          usedPoints += 2;
          running.push({
            id: legacy,
            nome: String(parts[1] || legacy).trim(),
            tipo: 'Lock',
            peso: 2,
            pid: pidNum,
            prioridade: false,
            cmd: parts.slice(2).join(' | ').trim().slice(0, 120),
            inicio: null,
          });
        }
      } catch {
        // ignore malformed legacy lock
      }
    }
  }

  if (fs.existsSync(fichasDir)) {
    for (const f of fs.readdirSync(fichasDir)) {
      if (!f.endsWith('.json')) continue;
      let parsed;
      try {
        parsed = JSON.parse(readTextAutoBom(path.join(fichasDir, f)));
      } catch {
        continue;
      }
      const item = normalizeFicha(parsed, f.replace(/\.json$/i, ''));
      if (!item || !isPidAlive(item.pid)) continue;
      const publicItem = {
        id: item.id,
        nome: item.nome,
        tipo: item.tipo,
        peso: item.peso,
        pid: item.pid,
        prioridade: item.prioridade,
        cmd: item.cmd,
        inicio: item.inicio,
      };
      if (item.isRunning) {
        usedPoints += item.peso;
        running.push(publicItem);
      } else {
        waiting.push({ ...publicItem, _criado: item.criado || '' });
      }
    }
  }

  running.sort((a, b) => String(a.inicio || '').localeCompare(String(b.inicio || '')));
  waiting.sort((a, b) => {
    if (Boolean(b.prioridade) !== Boolean(a.prioridade)) return b.prioridade ? 1 : -1;
    const cmp = String(a._criado || '').localeCompare(String(b._criado || ''));
    return cmp !== 0 ? cmp : String(a.id).localeCompare(String(b.id));
  });
  for (const w of waiting) delete w._criado;

  let recentHistory = [];
  if (recentLimit > 0 && fs.existsSync(histPath)) {
    try {
      const lines = readTextAutoBom(histPath).trim().split(/\r?\n/).filter(Boolean);
      recentHistory = lines
        .slice(-recentLimit)
        .map((l) => {
          try {
            const h = JSON.parse(l.replace(/^\uFEFF/, ''));
            return {
              nome: h.nome,
              tipo: h.tipo,
              codigo: h.codigo,
              duracaoS: h.segundos ?? h.duracaoS ?? h.duracao ?? null,
              fim: h.fim || null,
            };
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {
      // ignore malformed history
    }
  }

  return {
    queueDir: dir,
    paused,
    usedPoints,
    capacity: QUEUE_CAPACITY,
    runningCount: running.length,
    waitingCount: waiting.length,
    running,
    waiting,
    recentHistory,
  };
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tryAcquireClaimLock(lockDir) {
  const ownerFile = path.join(lockDir, 'owner.json');
  try {
    fs.mkdirSync(lockDir);
    writeJsonAtomicSync(ownerFile, { pid: process.pid, at: Date.now() });
    return true;
  } catch (err) {
    if (err?.code !== 'EEXIST') return false;
    // Check if existing lock is stale (dead owner PID or expired)
    try {
      let stale = false;
      if (fs.existsSync(ownerFile)) {
        const owner = JSON.parse(readTextAutoBom(ownerFile));
        const age = Date.now() - Number(owner?.at || 0);
        if (!isPidAlive(owner?.pid) || age > CLAIM_LOCK_STALE_MS) {
          stale = true;
        }
      } else {
        const st = fs.statSync(lockDir);
        if (Date.now() - st.mtimeMs > CLAIM_LOCK_STALE_MS) stale = true;
      }
      if (stale) {
        fs.rmSync(lockDir, { recursive: true, force: true });
      }
    } catch {
      // another process just released or created it
    }
    return false;
  }
}

function releaseClaimLock(lockDir) {
  try {
    fs.rmSync(lockDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

async function withClaimLock(lockDir, fn, waitMs = 5000) {
  const deadline = Date.now() + waitMs;
  while (true) {
    if (tryAcquireClaimLock(lockDir)) {
      try {
        return fn();
      } finally {
        releaseClaimLock(lockDir);
      }
    }
    if (Date.now() >= deadline) {
      throw new Error('Timeout acquiring build queue claim lock.');
    }
    await sleepMs(15 + Math.floor(Math.random() * 25));
  }
}

function listLiveFichasAndPruneDead(fichasDir, selfId) {
  const running = [];
  const waiting = [];
  if (!fs.existsSync(fichasDir)) return { running, waiting };

  for (const f of fs.readdirSync(fichasDir)) {
    if (!f.endsWith('.json')) continue;
    const full = path.join(fichasDir, f);
    let parsed;
    try {
      parsed = JSON.parse(readTextAutoBom(full));
    } catch {
      continue;
    }
    const item = normalizeFicha(parsed, f.replace(/\.json$/i, ''));
    if (!item) continue;

    if (!isPidAlive(item.pid)) {
      try {
        fs.rmSync(full, { force: true });
      } catch {
        // ignore
      }
      continue;
    }

    if (item.id === selfId) continue;
    if (item.isRunning) running.push(item);
    else waiting.push(item);
  }
  return { running, waiting };
}

function countLegacyLockPoints(dir) {
  let pts = 0;
  for (const legacy of ['lock', 'lock2']) {
    const ownerFile = path.join(dir, legacy, 'dono.txt');
    if (!fs.existsSync(ownerFile)) continue;
    try {
      const parts = readTextAutoBom(ownerFile).trim().split('|');
      const pidNum = Number(String(parts[0] || '').trim());
      if (isPidAlive(pidNum)) pts += 2;
    } catch {
      // ignore
    }
  }
  return pts;
}

function sortWaitingQueue(items) {
  return [...items].sort((a, b) => {
    if (Boolean(b.prioridade) !== Boolean(a.prioridade)) return b.prioridade ? 1 : -1;
    const cmp = String(a.criado || '').localeCompare(String(b.criado || ''));
    return cmp !== 0 ? cmp : String(a.id).localeCompare(String(b.id));
  });
}

export function inferJobWeightAndType(commandLine, opts = {}) {
  if (opts.sozinho) {
    return { peso: QUEUE_CAPACITY, tipo: opts.tipo ? String(opts.tipo) : 'Medição' };
  }
  const hasExplicitPeso = opts.peso !== undefined && opts.peso !== null && opts.peso !== '';
  let explicitPeso = null;
  if (hasExplicitPeso) {
    const n = Number(opts.peso);
    if (Number.isInteger(n) && n >= 1 && n <= QUEUE_CAPACITY) explicitPeso = n;
  }

  const detected = detectHeavyBuildCommand(String(commandLine || ''));
  const peso = explicitPeso ?? detected?.peso ?? 2;
  const tipo = opts.tipo ? String(opts.tipo) : detected?.tipo || 'Build';
  return { peso, tipo };
}

/**
 * Acquires a build queue slot in %LOCALAPPDATA%/fila-build (or FILA_BUILD_DIR).
 * Registers a live ficha immediately (estado='espera') so queue_status and the Monitor
 * see waiting jobs in real time, then promotes to 'rodando' once capacity is available.
 */
export async function acquireQueueSlot(opts = {}) {
  const dir = getFilaDir();
  const fichasDir = path.join(dir, 'fichas');
  const histPath = path.join(dir, 'historico.jsonl');
  const lockDir = path.join(dir, '.claim.lock');
  fs.mkdirSync(fichasDir, { recursive: true });

  const id = `${Date.now()}-${process.pid}-${crypto.randomUUID().slice(0, 6)}`;
  const fichaPath = path.join(fichasDir, `${id}.json`);
  const { peso, tipo } = inferJobWeightAndType(opts.cmd || '', opts);
  const nome = String(opts.nome || 'recomp-lab').slice(0, 80);
  const prioridade = Boolean(opts.prioridade);
  const cmd = String(opts.cmd || '').slice(0, 240);
  const criado = new Date().toISOString();
  const pollMs = Math.max(40, Number(opts.pollMs) || DEFAULT_POLL_MS);
  const waitTimeoutMs = Number(opts.waitTimeoutMs) > 0 ? Number(opts.waitTimeoutMs) : 0;

  const baseFicha = {
    id,
    nome,
    tipo,
    peso,
    estado: 'espera',
    pid: process.pid,
    prioridade,
    cmd,
    criado,
    inicio: null,
  };
  writeJsonAtomicSync(fichaPath, baseFicha);

  let startedAtMs = 0;
  let promoted = false;
  let released = false;
  let notifiedWaiting = false;

  const cleanupFichaOnly = () => {
    if (released) return;
    released = true;
    try {
      fs.rmSync(fichaPath, { force: true });
    } catch {
      // ignore
    }
  };

  const release = (exitCode = 0) => {
    if (released) return;
    released = true;
    try {
      fs.rmSync(fichaPath, { force: true });
    } catch {
      // ignore
    }
    if (promoted) {
      try {
        const segundos = Number(((Date.now() - startedAtMs) / 1000).toFixed(2));
        const entry = {
          id,
          nome,
          tipo,
          peso,
          codigo: Number.isFinite(Number(exitCode)) ? Number(exitCode) : 1,
          segundos,
          fim: new Date().toISOString(),
        };
        fs.appendFileSync(histPath, JSON.stringify(entry) + '\n', 'utf8');
      } catch {
        // ignore history append errors
      }
    }
  };

  const waitStart = Date.now();
  try {
    while (true) {
      if (opts.signal?.aborted) {
        throw new Error('Build queue wait aborted.');
      }

      const claimed = await withClaimLock(lockDir, () => {
        if (fs.existsSync(path.join(dir, 'pausa'))) return false;
        const { running, waiting } = listLiveFichasAndPruneDead(fichasDir, id);
        const usedPoints =
          countLegacyLockPoints(dir) + running.reduce((sum, item) => sum + item.peso, 0);

        const fits = peso >= QUEUE_CAPACITY ? usedPoints === 0 : usedPoints + peso <= QUEUE_CAPACITY;
        if (!fits) return false;

        // Enforce head-of-line order by priority then criado so heavy jobs never starve
        const orderedWaiting = sortWaitingQueue([...waiting, { id, prioridade, criado, peso }]);
        if (orderedWaiting[0]?.id !== id) return false;

        startedAtMs = Date.now();
        promoted = true;
        writeJsonAtomicSync(fichaPath, {
          ...baseFicha,
          estado: 'rodando',
          inicio: new Date(startedAtMs).toISOString(),
        });
        return true;
      });

      if (claimed) {
        return {
          id,
          fichaPath,
          nome,
          tipo,
          peso,
          waitedMs: Date.now() - waitStart,
          release,
          cleanupFichaOnly,
        };
      }

      if (!notifiedWaiting && typeof opts.onWaiting === 'function') {
        notifiedWaiting = true;
        opts.onWaiting({ id, nome, tipo, peso });
      }

      if (waitTimeoutMs > 0 && Date.now() - waitStart >= waitTimeoutMs) {
        throw new Error(`Timeout aguardando vaga na fila de build (${Math.round(waitTimeoutMs / 1000)}s).`);
      }

      await sleepMs(pollMs);
    }
  } catch (err) {
    cleanupFichaOnly();
    throw err;
  }
}

const SKIP_INSPECT_CMDS = new Set([
  'git',
  'rg',
  'fd',
  'grep',
  'egrep',
  'fgrep',
  'ag',
  'findstr',
  'select-string',
  'echo',
  'write-host',
  'write-output',
  'node',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'ls',
  'dir',
  'cat',
  'type',
  'get-content',
  'head',
  'tail',
  'sed',
  'awk',
  'curl',
  'wget',
  'gh',
]);

function splitCommandSegments(cmd) {
  const segments = [];
  let cur = '';
  let quote = '';
  let escaped = false;

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      cur += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = '';
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    const two = cmd.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function stripLeadingQuotes(token) {
  return String(token || '').replace(/^["']|["']$/g, '');
}

function unwrapSegment(segment) {
  let s = String(segment || '').trim();
  for (let depth = 0; depth < 4; depth++) {
    if (!s) return '';
    // Strip leading env assignments (FOO=bar cmd ...) or PowerShell call operator `& `
    s = s.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, '');
    if (s.startsWith('& ')) s = s.slice(2).trim();

    // Unwrap `rtk ...` or `time ...`
    if (/^(?:rtk|time|command)\s+/i.test(s)) {
      s = s.replace(/^(?:rtk|time|command)\s+/i, '').trim();
      continue;
    }

    // Unwrap `cmd /c ...` or `bash -c "..."` or `pwsh ... -Command "..."`
    const shellBodyMatch = s.match(
      /^(?:(?:cmd(?:\.exe)?)\s+(?:\/[dqsa]\s+)*\/c|(?:pwsh|powershell)(?:\.exe)?(?:\s+-\S+)*\s+-(?:Command|c)|(?:bash|sh|zsh)(?:\s+-\w+)*\s+-lc?)\s+([\s\S]+)$/i,
    );
    if (shellBodyMatch) {
      const inner = shellBodyMatch[1].trim();
      if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
        return inner.slice(1, -1).trim();
      }
      s = inner;
      continue;
    }
    break;
  }
  return s;
}

function inspectSingleSegment(rawSeg) {
  const seg = unwrapSegment(rawSeg);
  if (!seg) return null;

  // If unwrapping revealed multiple chained commands (e.g. pwsh -Command "a && b"), recurse
  if (seg !== rawSeg.trim() && /[;&|\n]/.test(seg)) {
    return detectHeavyBuildCommand(seg);
  }

  const firstTokenMatch = seg.match(/^("[^"]+"|'[^']+'|\S+)/);
  if (!firstTokenMatch) return null;
  const binRaw = stripLeadingQuotes(firstTokenMatch[1]);
  const binBase = path.basename(binRaw).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/i, '');
  const rest = seg.slice(firstTokenMatch[0].length).trim();

  if (!binBase || SKIP_INSPECT_CMDS.has(binBase)) return null;
  if (/^(?:--version|-v|--help|-h|-\?)$/i.test(rest)) return null;

  if (binBase === 'cmake') {
    if (/(?:^|\s)--build(?:\s|$)/i.test(rest)) {
      return { tipo: 'Build', peso: 2, tool: 'cmake' };
    }
    return null;
  }

  if (binBase === 'ctest') {
    if (/(?:^|\s)(?:--version|-V|--help|-h|-N|--show-only)(?:\s|$)/i.test(rest)) return null;
    return { tipo: 'Teste', peso: 2, tool: 'ctest' };
  }

  if (binBase === 'ninja' || binBase === 'ninja-build' || binBase === 'samu') {
    if (/(?:^|\s)(?:--version|-h|--help|-t)(?:\s|$)/i.test(rest)) return null;
    return { tipo: 'Build', peso: 2, tool: binBase };
  }

  if (binBase === 'msbuild' || binBase === 'devenv') {
    if (/(?:^|\s)(?:-version|--version|\/\?)(?:\s|$)/i.test(rest)) return null;
    return { tipo: 'Build', peso: 2, tool: binBase };
  }

  if (binBase === 'cargo') {
    const subMatch = rest.match(/^(?:\+\S+\s+)?([a-zA-Z0-9_-]+)/);
    const sub = subMatch ? subMatch[1].toLowerCase() : '';
    if (['build', 'b', 'check', 'c', 'clippy', 'bench', 'doc', 'run', 'r', 'install'].includes(sub)) {
      return { tipo: 'Build', peso: 2, tool: `cargo ${sub}` };
    }
    if (['test', 't', 'nextest'].includes(sub)) {
      return { tipo: 'Teste', peso: 2, tool: `cargo ${sub}` };
    }
    return null;
  }

  if (binBase === 'dotnet') {
    const subMatch = rest.match(/^([a-zA-Z0-9_-]+)/);
    const sub = subMatch ? subMatch[1].toLowerCase() : '';
    if (['build', 'publish', 'pack'].includes(sub)) {
      return { tipo: 'Build', peso: 2, tool: `dotnet ${sub}` };
    }
    if (sub === 'test') {
      return { tipo: 'Teste', peso: 2, tool: 'dotnet test' };
    }
    return null;
  }

  if (binBase === 'make' || binBase === 'gmake' || binBase === 'nmake' || binBase === 'mingw32-make') {
    if (/(?:^|\s)(?:--version|-v|-h|--help|-n|--dry-run|clean)(?:\s|$)/i.test(rest)) return null;
    return { tipo: 'Build', peso: 2, tool: binBase };
  }

  if (binBase === 'rustc' || binBase === 'cl' || binBase === 'clang++' || binBase === 'clang' || binBase === 'g++' || binBase === 'gcc') {
    if (!rest || /(?:^|\s)(?:--version|-v|-V|--help|-h|-E)(?:\s|$)/i.test(rest)) return null;
    return { tipo: 'Build', peso: 2, tool: binBase };
  }

  if (binBase === 'python' || binBase === 'python3' || binBase === 'py') {
    if (/\bmedir\.py\b/i.test(rest) && !/--help|-h\b/i.test(rest)) {
      return { tipo: 'Medição', peso: QUEUE_CAPACITY, tool: 'medir.py' };
    }
    if (/\bjogo\.py\b/i.test(rest) && !/\bfechar\b|--help|-h\b/i.test(rest)) {
      return { tipo: 'Jogo', peso: 1, tool: 'jogo.py' };
    }
    return null;
  }

  return null;
}

/**
 * Detects whether a raw shell command invokes an unqueued heavy build, test,
 * measurement, or game smoke run that must pass through the build queue.
 */
export function detectHeavyBuildCommand(commandLine, lastUserInput = '') {
  const cmd = String(commandLine || '').trim();
  if (!cmd) return null;

  if (/\[(?:no-queue|sem-fila)\]/i.test(cmd) || /\[(?:no-queue|sem-fila)\]/i.test(String(lastUserInput || ''))) {
    return null;
  }
  if (/\b(?:fila-build\.ps1|fila-exec\.mjs|preparo-medicao\.ps1)\b/i.test(cmd)) {
    return null;
  }

  const segments = splitCommandSegments(cmd);
  let best = null;
  for (const seg of segments) {
    const hit = inspectSingleSegment(seg);
    if (!hit) continue;
    if (!best || hit.peso > best.peso || (hit.peso === best.peso && hit.tipo === 'Build')) {
      best = hit;
    }
  }
  return best;
}

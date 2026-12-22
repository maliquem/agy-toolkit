import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadToolkitSettings } from '../../shared/settings.mjs';

export const QUEUE_CAPACITY = 4;
export const GPU_CAPACITY = 1;
export const DEFAULT_HEAVY_MIN_FREE_RAM_MB = 1536;
const CLAIM_LOCK_STALE_MS = 15_000;
const DEFAULT_POLL_MS = 200;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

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

function writeJsonAtomicSync(filePath, obj, { allowCopyFallback = true } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 6)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (err) {
      if (attempt < 3 && (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES')) {
        Atomics.wait(SLEEP_BUF, 0, 0, 12 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  try {
    if (allowCopyFallback) {
      fs.copyFileSync(tmp, filePath);
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function normalizeFicha(raw, fallbackId = '') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const pidRaw = raw.pid ?? raw.Pid ?? raw.PID ?? raw.processId;
  const pid = Number(pidRaw);
  const childPidRaw = raw.childPid ?? raw.ChildPid ?? raw.child_pid;
  const childPid = Number(childPidRaw);
  const estadoRaw = String(raw.estado ?? raw.Estado ?? raw.status ?? raw.state ?? 'espera').trim().toLowerCase();
  const isRunning = estadoRaw === 'rodando' || estadoRaw === 'running' || estadoRaw === 'executando' || estadoRaw === 'active';
  const pesoNum = Number(raw.peso ?? raw.Peso ?? raw.weight ?? 1);
  const peso = Number.isFinite(pesoNum) && pesoNum >= 1 ? Math.min(QUEUE_CAPACITY, Math.trunc(pesoNum)) : 1;
  const tipo = String(raw.tipo ?? raw.Tipo ?? raw.type ?? '');
  const gpu = Boolean(raw.gpu ?? raw.Gpu ?? raw.gpuExclusive ?? (tipo.trim().toLowerCase() === 'jogo'));
  const ramThrottled = Boolean(raw.ramThrottled);
  return {
    id: String(raw.id ?? raw.Id ?? fallbackId),
    nome: String(raw.nome ?? raw.Nome ?? raw.name ?? 'job'),
    tipo,
    peso,
    gpu,
    ramThrottled,
    pid: Number.isInteger(pid) && pid > 0 ? pid : null,
    childPid: Number.isInteger(childPid) && childPid > 0 ? childPid : null,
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
            gpu: false,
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
        gpu: Boolean(item.gpu),
        pid: item.childPid || item.pid,
        ownerPid: item.pid,
        prioridade: item.prioridade,
        cmd: item.cmd,
        inicio: item.inicio,
      };
      if (item.isRunning) {
        usedPoints += item.peso;
        running.push(publicItem);
      } else {
        waiting.push({ ...publicItem, criado: item.criado || '' });
      }
    }
  }

  running.sort((a, b) => compareTimestamps(a.inicio, b.inicio));
  const sortedWaiting = sortWaitingQueue(waiting).map(({ criado: _c, ...rest }) => rest);
  waiting.length = 0;
  waiting.push(...sortedWaiting);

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

  const gpuUsed = running.filter((r) => Boolean(r.gpu)).length;
  const freeRamMb = Math.round(os.freemem() / (1024 * 1024));
  const totalRamMb = Math.round(os.totalmem() / (1024 * 1024));

  return {
    queueDir: dir,
    paused,
    usedPoints,
    capacity: QUEUE_CAPACITY,
    gpuUsed,
    gpuCapacity: GPU_CAPACITY,
    freeRamMb,
    totalRamMb,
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
    // The queue folder itself is gone: waiting would never end.
    if (err?.code === 'ENOENT' && !fs.existsSync(path.dirname(lockDir))) throw err;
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
        // Reconfirm staleness right before atomic rename + add UUID to avoid contender collision
        let stillStale = false;
        try {
          if (fs.existsSync(ownerFile)) {
            const freshOwner = JSON.parse(readTextAutoBom(ownerFile));
            const freshAge = Date.now() - Number(freshOwner?.at || 0);
            stillStale = !isPidAlive(freshOwner?.pid) || freshAge > CLAIM_LOCK_STALE_MS;
          } else {
            const freshSt = fs.statSync(lockDir);
            stillStale = Date.now() - freshSt.mtimeMs > CLAIM_LOCK_STALE_MS;
          }
        } catch {
          stillStale = false;
        }
        if (stillStale) {
          const staleTmp = `${lockDir}.stale.${process.pid}.${Date.now()}.${crypto.randomUUID().slice(0, 6)}`;
          try {
            fs.renameSync(lockDir, staleTmp);
            fs.rmSync(staleTmp, { recursive: true, force: true });
          } catch {
            // Another contender already renamed or released lockDir
          }
        }
      }
    } catch {
      // another process just released or created it
    }
    return false;
  }
}

function releaseClaimLock(lockDir) {
  try {
    fs.rmSync(lockDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  } catch {
    // ignore
  }
}

// Returns null when the lock stays busy for waitMs: the caller keeps its place and tries again.
async function withClaimLock(lockDir, fn, waitMs = 1000) {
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
      return null;
    }
    await sleepMs(15 + Math.floor(Math.random() * 25));
  }
}

function listLiveFichasAndPruneDead(fichasDir, selfId) {
  const running = [];
  const waiting = [];
  let hasUnreadableRecent = false;
  if (!fs.existsSync(fichasDir)) return { running, waiting, hasUnreadableRecent };

  for (const f of fs.readdirSync(fichasDir)) {
    if (!f.endsWith('.json')) continue;
    const full = path.join(fichasDir, f);
    let parsed;
    try {
      parsed = JSON.parse(readTextAutoBom(full));
    } catch (err) {
      try {
        const st = fs.statSync(full);
        if (err?.code === 'EBUSY' || err?.code === 'EPERM' || Date.now() - st.mtimeMs < 5000) {
          hasUnreadableRecent = true;
        }
      } catch {
        // file removed concurrently
      }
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
  return { running, waiting, hasUnreadableRecent };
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

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const s = String(raw || '').trim();
  if (!s) return Number.MAX_SAFE_INTEGER;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : Number.MAX_SAFE_INTEGER;
}

function compareTextLex(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function compareTimestamps(a, b) {
  const ta = parseTimestampMs(a);
  const tb = parseTimestampMs(b);
  if (ta !== tb) return ta - tb;
  return compareTextLex(a, b);
}

function sortWaitingQueue(items) {
  return [...items].sort((a, b) => {
    if (Boolean(b.prioridade) !== Boolean(a.prioridade)) return b.prioridade ? 1 : -1;
    const cmp = compareTimestamps(a.criado, b.criado);
    return cmp !== 0 ? cmp : compareTextLex(a.id, b.id);
  });
}

export function inferJobWeightAndType(commandLine, opts = {}) {
  if (opts.sozinho) {
    return {
      peso: QUEUE_CAPACITY,
      tipo: opts.tipo ? String(opts.tipo) : 'Medição',
      gpu: opts.gpu !== undefined ? Boolean(opts.gpu) : true,
    };
  }
  const hasExplicitPeso = opts.peso !== undefined && opts.peso !== null && opts.peso !== '';
  let explicitPeso = null;
  if (hasExplicitPeso) {
    const n = Number(opts.peso);
    if (Number.isInteger(n) && n >= 1 && n <= QUEUE_CAPACITY) explicitPeso = n;
  }

  const detected = detectHeavyBuildCommand(String(commandLine || ''));
  const peso = explicitPeso ?? detected?.peso ?? QUEUE_CAPACITY;
  const tipo = opts.tipo ? String(opts.tipo) : detected?.tipo || 'Build';
  const gpu = opts.gpu !== undefined
    ? Boolean(opts.gpu)
    : Boolean(detected?.gpu || String(tipo).trim().toLowerCase() === 'jogo');
  return { peso, tipo, gpu };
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
  const { peso, tipo, gpu } = inferJobWeightAndType(opts.cmd || '', opts);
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
    gpu,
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
  let ramThrottled = false;
  let admittedFreeRamMb = 0;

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
          gpu,
          ramThrottled,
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

      const tryClaim = (dryRun) => {
        if (fs.existsSync(path.join(dir, 'pausa'))) return false;
        const { running, waiting, hasUnreadableRecent } = listLiveFichasAndPruneDead(fichasDir, id);
        if (hasUnreadableRecent) return false;
        const usedPoints =
          countLegacyLockPoints(dir) + running.reduce((sum, item) => sum + item.peso, 0);
        const gpuActive = running.some((item) => Boolean(item.gpu));

        const cpuFits = (opts.sozinho || peso >= QUEUE_CAPACITY)
          ? (usedPoints === 0 && !gpuActive)
          : (usedPoints + peso <= QUEUE_CAPACITY);
        const gpuFits = !gpu || !gpuActive;
        if (!cpuFits || !gpuFits) return false;

        // Enforce head-of-line order with safe non-GPU backfill behind GPU-blocked waiters
        const orderedWaiting = sortWaitingQueue([...waiting, { id, prioridade, criado, peso, gpu }]);
        const myIdx = orderedWaiting.findIndex((w) => w.id === id);
        if (myIdx > 0) {
          const ahead = orderedWaiting.slice(0, myIdx);
          if (gpu || peso > 2 || !gpuActive || ahead.some((w) => !w.gpu || w.peso >= QUEUE_CAPACITY)) {
            return false;
          }
          const runningGpuPts = running.filter((r) => Boolean(r.gpu)).reduce((s, r) => s + r.peso, 0);
          const usedPointsAfterGpu = (usedPoints - runningGpuPts) + peso;
          if (usedPointsAfterGpu + Math.max(...ahead.map((w) => w.peso)) > QUEUE_CAPACITY) {
            return false;
          }
        }

        // Deadlock-free Free-RAM guard
        let minFreeRamMb;
        if (opts.minFreeRamMb !== undefined) {
          minFreeRamMb = Number(opts.minFreeRamMb);
        } else if (process.env.FILA_MIN_FREE_RAM_MB !== undefined) {
          minFreeRamMb = Number(process.env.FILA_MIN_FREE_RAM_MB);
        } else {
          let tk = null;
          try {
            tk = loadToolkitSettings();
          } catch {
            tk = null;
          }
          if (tk && tk.ramGuardEnabled === false) {
            minFreeRamMb = 0;
          } else {
            minFreeRamMb = peso >= QUEUE_CAPACITY
              ? (tk?.minFreeRamMb || DEFAULT_HEAVY_MIN_FREE_RAM_MB)
              : 0;
          }
        }
        const freeRamBytes = typeof opts.freeRamBytesFn === 'function' ? opts.freeRamBytesFn() : os.freemem();
        const freeRamMb = Math.round(freeRamBytes / (1024 * 1024));
        const ramGuardGraceMs = opts.ramGuardGraceMs !== undefined
          ? Number(opts.ramGuardGraceMs)
          : (process.env.FILA_RAM_GUARD_GRACE_MS !== undefined ? Number(process.env.FILA_RAM_GUARD_GRACE_MS) : 4000);
        let slotRamThrottled = false;
        if (Number.isFinite(minFreeRamMb) && minFreeRamMb > 0 && freeRamMb < minFreeRamMb) {
          if (usedPoints > 0 || Date.now() - waitStart < ramGuardGraceMs) {
            return false;
          }
          slotRamThrottled = true;
        }

        if (dryRun) return true;

        ramThrottled = slotRamThrottled;
        admittedFreeRamMb = freeRamMb;
        startedAtMs = Date.now();
        promoted = true;
        writeJsonAtomicSync(fichaPath, {
          ...baseFicha,
          ramThrottled,
          estado: 'rodando',
          inicio: new Date(startedAtMs).toISOString(),
        });
        return true;
      };
      // Look without the lock first: only a request that can start now competes for it.
      const claimed = tryClaim(true) && (await withClaimLock(lockDir, () => tryClaim(false)));

      if (claimed) {
        const setChildPid = (childPid) => {
          if (released || !promoted) return;
          const cp = Number(childPid);
          if (!Number.isInteger(cp) || cp <= 0) return;
          try {
            writeJsonAtomicSync(
              fichaPath,
              {
                ...baseFicha,
                ramThrottled,
                childPid: cp,
                estado: 'rodando',
                inicio: new Date(startedAtMs).toISOString(),
              },
              { allowCopyFallback: false },
            );
          } catch {
            // non-fatal
          }
        };
        return {
          id,
          fichaPath,
          nome,
          tipo,
          peso,
          gpu,
          ramThrottled,
          freeRamMb: admittedFreeRamMb,
          recommendedJobs: ramThrottled ? 2 : null,
          waitedMs: Date.now() - waitStart,
          setChildPid,
          release,
          cleanupFichaOnly,
        };
      }

      if (!notifiedWaiting && typeof opts.onWaiting === 'function') {
        notifiedWaiting = true;
        opts.onWaiting({ id, nome, tipo, peso, gpu });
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
  'ls',
  'dir',
  'cat',
  'type',
  'get-content',
  'get-item',
  'get-childitem',
  'get-process',
  'get-ciminstance',
  'select-object',
  'where-object',
  'foreach-object',
  'format-list',
  'format-table',
  'set-location',
  'push-location',
  'pop-location',
  'cd',
  'test-path',
  'new-item',
  'copy-item',
  'remove-item',
  'head',
  'tail',
  'sed',
  'awk',
  'curl',
  'wget',
  'gh',
  'taskkill',
  'stop-process',
  'powercfg',
  'explorer',
  'winget',
  'perfhelper',
  'ripwire',
  'agy-vision',
  'agy-probe',
  'rtk',
  'ai-memory',
  'ffmpeg',
  'ffprobe',
]);

const PS_VALUE_FLAGS =
  '(?:-(?:ExecutionPolicy|ep|WindowStyle|WorkingDirectory|wd|ConfigurationName|OutputFormat|InputFormat|Version|SettingsFile)\\s+(?:"[^"]*"|\'[^\']*\'|\\S+)|-\\S+)';
const CMD_SHELL_BIN = '(?:"[^"]*\\\\cmd(?:\\.exe)?"|\'[^\']*\\\\cmd(?:\\.exe)?\'|(?:[A-Za-z]:\\\\[^\\s"]*\\\\)?cmd(?:\\.exe)?)';
const PS_SHELL_BIN =
  '(?:"[^"]*[\\\\/](?:pwsh|powershell)(?:\\.exe)?"|\'[^\']*[\\\\/](?:pwsh|powershell)(?:\\.exe)?\'|(?:[^\\s"\']*[\\\\/])?(?:pwsh|powershell)(?:\\.exe)?)';
const POSIX_SHELL_BIN = '(?:"[^"]*\\/(?:bash|sh|zsh)"|\'[^\']*\\/(?:bash|sh|zsh)\'|(?:[^\\s"\']*\\/)?(?:bash|sh|zsh))';

const SHELL_UNWRAP_RE = new RegExp(
  `^(?:${CMD_SHELL_BIN}\\s+(?:\\/[dqsa]\\s+)*\\/c|${PS_SHELL_BIN}(?:\\s+${PS_VALUE_FLAGS})*\\s+-(?:Command|c)|${POSIX_SHELL_BIN}(?:\\s+-\\w+)*\\s+-lc?)\\s+([\\s\\S]+)$`,
  'i',
);
const PS_FILE_RE = new RegExp(
  `^${PS_SHELL_BIN}(?:\\s+${PS_VALUE_FLAGS})*\\s+-File\\s+("[^"]+"|'[^']+'|\\S+)([\\s\\S]*)$`,
  'i',
);

function extractSimplePsVars(cmd) {
  const vars = new Map();
  const re = /\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')/g;
  let m;
  while ((m = re.exec(cmd)) !== null) {
    vars.set(m[1].toLowerCase(), (m[2] ?? m[3] ?? '').trim());
  }
  // Bash: NAME=value
  for (const b of cmd.matchAll(/(?:^|[\s;&])([A-Za-z_]\w*)=(?:"([^"$`\r\n]+)"|'([^'\r\n]+)'|([^\s;&|"'$`]+))/g)) {
    vars.set(b[1].toLowerCase(), b[2] ?? b[3] ?? b[4]);
  }
  return vars;
}

function splitTopLevelSegments(cmd) {
  const segments = [];
  let cur = '';
  let quote = '';
  let escaped = false;
  let braceDepth = 0;
  let parenDepth = 0;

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
    if (ch === '{') {
      braceDepth += 1;
      cur += ch;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) braceDepth -= 1;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth -= 1;
      cur += ch;
      continue;
    }
    if (braceDepth === 0 && parenDepth === 0) {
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
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function extractBalancedDelim(str, openIdx, openChar, closeChar) {
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\' && quote !== "'") { escaped = true; continue; }
    if (quote) { if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return { body: str.slice(openIdx + 1, i), endIdx: i };
    }
  }
  return null;
}

function extractQuotedPayload(str) {
  const q = str[0];
  if (q !== '"' && q !== "'") return null;
  let escaped = false;
  for (let i = 1; i < str.length; i++) {
    const ch = str[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\' && q !== "'") { escaped = true; continue; }
    if (ch === q) {
      return { body: str.slice(1, i), endIdx: i };
    }
  }
  return null;
}

function stripTrailingRedirections(str) {
  return String(str || '')
    .replace(/(?:\s+(?:\d*>&\d+|\d*>>?\s*(?:"[^"]*"|'[^']*'|\S+)))+\s*$/g, '')
    .trim();
}

function expandBlockSegment(seg, out = [], depth = 0) {
  const s = String(seg || '').trim();
  if (!s) return out;
  if (depth < 4) {
    let bodyOpenIdx = -1;
    const simpleHdr = s.match(/^(?:try|finally|catch(?:\s*\[[^\]]+\])?|else|do|&)\s*\{/i);
    if (simpleHdr) {
      bodyOpenIdx = simpleHdr[0].length - 1;
    } else {
      const condHdr = s.match(/^(?:if|elseif|while|for|foreach)\s*\(/i);
      if (condHdr) {
        const paren = extractBalancedDelim(s, condHdr[0].length - 1, '(', ')');
        if (paren) {
          const afterParen = s.slice(paren.endIdx + 1).match(/^\s*\{/);
          if (afterParen) bodyOpenIdx = paren.endIdx + afterParen[0].length;
        }
      }
    }
    if (bodyOpenIdx >= 0) {
      const brace = extractBalancedDelim(s, bodyOpenIdx, '{', '}');
      if (brace) {
        for (const inner of splitTopLevelSegments(brace.body)) {
          expandBlockSegment(inner, out, depth + 1);
        }
        const restBlock = s.slice(brace.endIdx + 1).trim();
        if (restBlock) expandBlockSegment(restBlock, out, depth + 1);
        return out;
      }
    }
  }
  out.push(s);
  return out;
}

function splitCommandSegments(cmd) {
  const out = [];
  for (const seg of splitTopLevelSegments(cmd)) {
    expandBlockSegment(seg, out);
  }
  return out;
}

function stripLeadingQuotes(token) {
  return String(token || '').replace(/^["']|["']$/g, '');
}

function unwrapSegment(segment) {
  let s = String(segment || '').trim();
  for (let depth = 0; depth < 4; depth++) {
    if (!s) return '';
    // Strip leading env assignments (FOO=bar cmd ...) or PowerShell call operator `&`
    s = s.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, '');
    if (/^&\s*(?=["'$A-Za-z])/.test(s)) s = s.replace(/^&\s*/, '').trim();

    // Unwrap `rtk ...`, `time ...`, `command ...`, or `uv run ...`
    if (/^(?:rtk|time|command|uv\s+run)\s+/i.test(s)) {
      s = s.replace(/^(?:rtk|time|command|uv\s+run)\s+/i, '').trim();
      continue;
    }

    // Unwrap `cmd /c ...`, `bash -c "..."`, `pwsh ... -Command "..."` (ignoring trailing redirections)
    const shellBodyMatch = s.match(SHELL_UNWRAP_RE);
    if (shellBodyMatch) {
      const inner = shellBodyMatch[1].trim();
      if (inner.startsWith('"') || inner.startsWith("'")) {
        const quoted = extractQuotedPayload(inner);
        if (quoted) {
          const tail = stripTrailingRedirections(inner.slice(quoted.endIdx + 1));
          if (!tail) return quoted.body.trim();
        }
      }
      if (inner.startsWith('{')) {
        const braced = extractBalancedDelim(inner, 0, '{', '}');
        if (braced) {
          const tail = stripTrailingRedirections(inner.slice(braced.endIdx + 1));
          if (!tail) {
            s = braced.body.trim();
            continue;
          }
        }
      }
      s = stripTrailingRedirections(inner);
      continue;
    }
    break;
  }
  return stripTrailingRedirections(s);
}

function hasHelpOrVersionFlag(rest) {
  const beforeDashDash = String(rest || '').split(/\s+--(?:\s|$)/)[0];
  return /(?:^|\s)(?:--help|-h|--version|\/\?)(?:\s|$)/.test(beforeDashDash);
}

function tokenizeSimpleArgs(rest) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(rest)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  return tokens;
}

function firstSubcommand(rest, valueFlags = new Set()) {
  const tokens = tokenizeSimpleArgs(rest);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--') break;
    if (valueFlags.has(t)) { i += 1; continue; }
    if (t.startsWith('-') || t.startsWith('+')) continue;
    return t.toLowerCase();
  }
  return '';
}

function classifyScriptFile(scriptRaw, rest) {
  const scriptBase = path.basename(String(scriptRaw || '')).toLowerCase();
  if (!/\.(?:ps1|cmd|bat)$/i.test(scriptBase)) return null;
  if (hasHelpOrVersionFlag(rest)) return null;
  if (/^(?:install|uninstall|fila-build)\.(?:ps1|cmd|bat)$/i.test(scriptBase)) return null;
  if (scriptBase === 'preparo-medicao.ps1') {
    const dd = String(rest || '').match(/(?:^|\s)--\s+([\s\S]+)$/);
    return dd ? detectHeavyBuildCommand(dd[1]) : null;
  }
  if (/(?:build|test|tests|bench|smoke|recomp|check|suite|gate|verify)/i.test(scriptBase)) {
    const tipo = /(?:test|tests|smoke|gate|suite|verify|check)/i.test(scriptBase) ? 'Teste' : 'Build';
    return { tipo, peso: QUEUE_CAPACITY, tool: scriptBase };
  }
  return null;
}

// `$exe = 'x.exe'` or `EXE=x.exe` alone runs nothing; the later use is resolved through psVars.
const LITERAL_ASSIGNMENT_RE = /^(?:\$[\w:]+\s*=\s*|(?:export\s+)?[A-Za-z_]\w*=)(?:"[^"$`]*"|'[^']*'|[^\s;&|"'$`(]+)$/;

function inspectSingleSegment(rawSeg, psVars = new Map()) {
  if (LITERAL_ASSIGNMENT_RE.test(String(rawSeg).trim())) return null;
  const seg = unwrapSegment(rawSeg);
  if (!seg) return null;

  // If unwrapping revealed chained commands or control-flow blocks, recurse
  if (seg !== rawSeg.trim() && (/[;&|\n]/.test(seg) || /^(?:try|if|while|for|foreach|&)\b/i.test(seg))) {
    return detectHeavyBuildCommand(seg);
  }

  // Handle `pwsh ... -File <script.ps1>` directly (including `preparo-medicao.ps1 -- ...`)
  const psFileMatch = seg.match(PS_FILE_RE);
  if (psFileMatch) {
    return classifyScriptFile(stripLeadingQuotes(psFileMatch[1]), String(psFileMatch[2] || '').trim());
  }

  const firstTokenMatch = seg.match(/^("[^"]+"|'[^']+'|[A-Za-z]:[\\/][^"\r\n]*?\.(?:exe|cmd|bat|ps1)(?=\s|$)|\S+)/i);
  if (!firstTokenMatch) return null;
  let binRaw = stripLeadingQuotes(firstTokenMatch[1]);
  const varName = binRaw.match(/^\$\{?(\w+)\}?$/)?.[1].toLowerCase();
  if (psVars.has(varName)) binRaw = psVars.get(varName);
  const binBase = path.basename(binRaw).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/i, '');
  const rest = seg.slice(firstTokenMatch[0].length).trim();

  if (!binBase || SKIP_INSPECT_CMDS.has(binBase)) return null;
  if (/^(?:fila-build|fila-exec)$/i.test(binBase)) return null;
  if (/^(?:--version|-v|-V|--help|-h|-\?)$/i.test(rest)) return null;

  if (/\.(?:ps1|cmd|bat)$/i.test(binRaw)) {
    return classifyScriptFile(binRaw, rest);
  }

  if (binBase === 'cmake') {
    if (!hasHelpOrVersionFlag(rest) && /(?:^|\s)--build(?:\s|$)/i.test(rest)) {
      return { tipo: 'Build', peso: QUEUE_CAPACITY, tool: 'cmake' };
    }
    return null;
  }

  if (binBase === 'ctest') {
    if (hasHelpOrVersionFlag(rest) || /(?:^|\s)(?:-N|--show-only)(?:\s|$)/i.test(rest)) return null;
    return { tipo: 'Teste', peso: QUEUE_CAPACITY, tool: 'ctest' };
  }

  if (binBase === 'ninja' || binBase === 'ninja-build' || binBase === 'samu') {
    if (hasHelpOrVersionFlag(rest) || /(?:^|\s)-t(?:\s|$)/i.test(rest)) return null;
    return { tipo: 'Build', peso: QUEUE_CAPACITY, tool: binBase };
  }

  if (binBase === 'msbuild' || binBase === 'devenv') {
    if (hasHelpOrVersionFlag(rest) || /(?:^|\s)-version(?:\s|$)/i.test(rest)) return null;
    return { tipo: 'Build', peso: QUEUE_CAPACITY, tool: binBase };
  }

  if (binBase === 'cargo') {
    if (hasHelpOrVersionFlag(rest)) return null;
    const sub = firstSubcommand(rest, new Set(['-C', '--manifest-path', '--target', '--target-dir', '--color', '--config', '-Z', '--explain']));
    if (sub === 'check' || sub === 'c') {
      return { tipo: 'Build', peso: 2, tool: `cargo ${sub}` };
    }
    if (['build', 'b', 'clippy', 'bench', 'doc', 'run', 'r', 'install'].includes(sub)) {
      return { tipo: 'Build', peso: QUEUE_CAPACITY, tool: `cargo ${sub}` };
    }
    if (['test', 't', 'nextest'].includes(sub)) {
      return { tipo: 'Teste', peso: QUEUE_CAPACITY, tool: `cargo ${sub}` };
    }
    return null;
  }

  if (binBase === 'dotnet') {
    if (hasHelpOrVersionFlag(rest)) return null;
    const sub = firstSubcommand(rest, new Set(['--fx-version', '--roll-forward', '--arch', '--os']));
    if (['build', 'publish', 'pack'].includes(sub)) {
      return { tipo: 'Build', peso: QUEUE_CAPACITY, tool: `dotnet ${sub}` };
    }
    if (sub === 'test') {
      return { tipo: 'Teste', peso: QUEUE_CAPACITY, tool: 'dotnet test' };
    }
    return null;
  }

  if (binBase === 'make' || binBase === 'gmake' || binBase === 'nmake' || binBase === 'mingw32-make') {
    if (hasHelpOrVersionFlag(rest) || /(?:^|\s)(?:-n|--dry-run|clean)(?:\s|$)/i.test(rest)) return null;
    return { tipo: 'Build', peso: QUEUE_CAPACITY, tool: binBase };
  }

  if (
    binBase === 'rustc' ||
    binBase === 'cl' ||
    binBase === 'clang++' ||
    binBase === 'clang' ||
    binBase === 'g++' ||
    binBase === 'gcc' ||
    binBase === 'lld-link' ||
    binBase === 'ld.lld'
  ) {
    if (!rest || hasHelpOrVersionFlag(rest) || /(?:^|\s)-E(?:\s|$)/.test(rest)) return null;
    return { tipo: 'Build', peso: QUEUE_CAPACITY, tool: binBase };
  }

  if (binBase === 'go') {
    if (hasHelpOrVersionFlag(rest)) return null;
    const sub = firstSubcommand(rest, new Set(['-C']));
    if (['build', 'install', 'vet'].includes(sub)) return { tipo: 'Build', peso: QUEUE_CAPACITY, tool: `go ${sub}` };
    if (sub === 'test') return { tipo: 'Teste', peso: QUEUE_CAPACITY, tool: 'go test' };
    return null;
  }

  if (binBase === 'zig') {
    if (hasHelpOrVersionFlag(rest)) return null;
    const sub = firstSubcommand(rest);
    if (['build', 'cc', 'c++', 'build-exe', 'build-lib'].includes(sub)) {
      return { tipo: 'Build', peso: QUEUE_CAPACITY, tool: `zig ${sub}` };
    }
    if (sub === 'test') return { tipo: 'Teste', peso: QUEUE_CAPACITY, tool: 'zig test' };
    return null;
  }

  if (binBase === 'meson') {
    if (hasHelpOrVersionFlag(rest)) return null;
    const sub = firstSubcommand(rest);
    if (sub === 'compile') return { tipo: 'Build', peso: QUEUE_CAPACITY, tool: 'meson compile' };
    if (sub === 'test') return { tipo: 'Teste', peso: QUEUE_CAPACITY, tool: 'meson test' };
    return null;
  }

  if (binBase === 'bazel' || binBase === 'buck2') {
    if (hasHelpOrVersionFlag(rest)) return null;
    const sub = firstSubcommand(rest, new Set(['--output_base', '--output_user_root']));
    if (sub === 'build' || sub === 'run') return { tipo: 'Build', peso: QUEUE_CAPACITY, tool: `${binBase} ${sub}` };
    if (sub === 'test') return { tipo: 'Teste', peso: QUEUE_CAPACITY, tool: `${binBase} test` };
    return null;
  }

  if (binBase === 'gradle' || binBase === 'gradlew' || binBase === 'mvn' || binBase === 'mvnw') {
    if (!rest || hasHelpOrVersionFlag(rest)) return null;
    const isTest = /\btest\b/i.test(rest);
    return { tipo: isTest ? 'Teste' : 'Build', peso: QUEUE_CAPACITY, tool: binBase };
  }

  if (binBase === 'xmake' || binBase === 'scons' || binBase === 'maturin') {
    if (hasHelpOrVersionFlag(rest)) return null;
    const isTest = /\btest\b/i.test(rest);
    return { tipo: isTest ? 'Teste' : 'Build', peso: QUEUE_CAPACITY, tool: binBase };
  }

  if (binBase === 'just') {
    if (hasHelpOrVersionFlag(rest)) return null;
    const sub = firstSubcommand(rest, new Set(['-f', '--justfile', '-d', '--working-directory']));
    if (/^(?:test|tests|check|bench|verify|ci)$/.test(sub)) {
      return { tipo: 'Teste', peso: QUEUE_CAPACITY, tool: `just ${sub}` };
    }
    if (/^(?:build|compile|release)$/.test(sub)) {
      return { tipo: 'Build', peso: QUEUE_CAPACITY, tool: `just ${sub}` };
    }
    return null;
  }

  if (['pytest', 'py.test', 'vitest', 'jest', 'mocha'].includes(binBase)) {
    if (hasHelpOrVersionFlag(rest)) return null;
    return { tipo: 'Teste', peso: 2, tool: binBase };
  }

  if (binBase === 'playwright' || binBase === 'cypress') {
    if (hasHelpOrVersionFlag(rest)) return null;
    return { tipo: 'Teste', peso: 2, tool: binBase, gpu: true };
  }

  if (binBase === 'tsc') {
    if (hasHelpOrVersionFlag(rest)) return null;
    return { tipo: 'Build', peso: 2, tool: 'tsc' };
  }

  if (binBase === 'node') {
    if (!rest || hasHelpOrVersionFlag(rest)) return null;
    if (/(?:^|\s)(?:-e|--eval|-p|--print|--check|-c)(?:\s|$)/i.test(rest)) return null;
    if (/\b(?:fila-exec\.mjs|pre-tool-use\.mjs|pre-invocation\.mjs|server\.mjs)\b/i.test(rest)) return null;
    const tokens = tokenizeSimpleArgs(rest);
    if (tokens.includes('--test')) {
      return { tipo: 'Teste', peso: 1, tool: 'node --test' };
    }
    const script = tokens.find((t) => !t.startsWith('-'));
    if (script && /(?:^|[\\/_.-])bench(?:[._-]|$)/i.test(script)) {
      return { tipo: 'Teste', peso: 2, tool: `node ${path.basename(script)}` };
    }
    if (script && /(?:^|[\\/_.-])(?:test|tests|spec|run-tests|suite|verify)(?:[._-]|$)/i.test(script)) {
      return { tipo: 'Teste', peso: 1, tool: `node ${path.basename(script)}` };
    }
    if (script && /(?:^|[\\/_.-])build(?:[._-]|$)/i.test(script)) {
      return { tipo: 'Build', peso: QUEUE_CAPACITY, tool: `node ${path.basename(script)}` };
    }
    return null;
  }

  if (binBase === 'npm' || binBase === 'pnpm' || binBase === 'yarn' || binBase === 'bun' || binBase === 'deno') {
    if (!rest || hasHelpOrVersionFlag(rest)) return null;
    const tokens = tokenizeSimpleArgs(rest).filter((t) => !t.startsWith('-'));
    const sub = (tokens[0] || '').toLowerCase();
    if (sub === 'test' || sub === 't' || sub === 'bench') {
      return { tipo: 'Teste', peso: sub === 'bench' ? QUEUE_CAPACITY : 2, tool: `${binBase} ${sub}` };
    }
    if (sub === 'build' || sub === 'typecheck' || sub === 'check') {
      return {
        tipo: sub === 'build' ? 'Build' : 'Teste',
        peso: sub === 'build' ? QUEUE_CAPACITY : 2,
        tool: `${binBase} ${sub}`,
      };
    }
    if (sub === 'run' && tokens[1]) {
      const script = tokens[1].toLowerCase();
      if (/(?:test|spec|e2e|smoke|check|typecheck|bench|verify)/i.test(script)) {
        if (/(?:e2e|smoke)/i.test(script)) {
          return { tipo: 'Teste', peso: 2, tool: `${binBase} run ${script}`, gpu: true };
        }
        return {
          tipo: 'Teste',
          peso: /bench/i.test(script) ? QUEUE_CAPACITY : 2,
          tool: `${binBase} run ${script}`,
        };
      }
      if (/(?:build|compile|bundle)/i.test(script)) {
        return { tipo: 'Build', peso: QUEUE_CAPACITY, tool: `${binBase} run ${script}` };
      }
    }
    return null;
  }

  if (binBase === 'npx' || binBase === 'pnpx' || binBase === 'bunx') {
    if (!rest || hasHelpOrVersionFlag(rest)) return null;
    const tokens = tokenizeSimpleArgs(rest).filter((t) => !t.startsWith('-'));
    const tool = (tokens[0] || '').toLowerCase().replace(/^@[^/]+\//, '');
    if (['vitest', 'jest', 'mocha'].includes(tool)) {
      return { tipo: 'Teste', peso: 2, tool: `${binBase} ${tool}` };
    }
    if (['playwright', 'cypress'].includes(tool)) {
      return { tipo: 'Teste', peso: 2, tool: `${binBase} ${tool}`, gpu: true };
    }
    if (tool === 'tsc') {
      return { tipo: 'Build', peso: 2, tool: `${binBase} tsc` };
    }
    if (['esbuild', 'webpack', 'rollup', 'turbo', 'nx'].includes(tool) || (tool === 'vite' && tokens[1] === 'build')) {
      return { tipo: 'Build', peso: QUEUE_CAPACITY, tool: `${binBase} ${tool}` };
    }
    return null;
  }

  if (binBase === 'python' || binBase === 'python3' || binBase === 'py') {
    if (!rest || hasHelpOrVersionFlag(rest)) return null;
    if (/\bmedir\.py\b/i.test(rest)) {
      return { tipo: 'Medição', peso: QUEUE_CAPACITY, tool: 'medir.py', gpu: true };
    }
    if (/\bjogo\.py\b/i.test(rest) && !/\bfechar\b/i.test(rest)) {
      return { tipo: 'Jogo', peso: 2, tool: 'jogo.py', gpu: true };
    }
    const tokens = tokenizeSimpleArgs(rest);
    if (tokens.includes('-c')) return null;
    const mIdx = tokens.indexOf('-m');
    if (mIdx >= 0 && tokens[mIdx + 1]) {
      const mod = tokens[mIdx + 1].toLowerCase();
      if (mod === 'unittest') return { tipo: 'Teste', peso: 1, tool: 'python -m unittest' };
      if (mod === 'pytest') return { tipo: 'Teste', peso: 2, tool: 'python -m pytest' };
      if (mod === 'build' || mod === 'compileall' || mod === 'maturin') {
        return { tipo: 'Build', peso: QUEUE_CAPACITY, tool: `python -m ${mod}` };
      }
      return null;
    }
    // Skip option values for -W/-X before inspecting script path
    let script = '';
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === '-W' || t === '-X') { i += 1; continue; }
      if (t.startsWith('-')) continue;
      script = t;
      break;
    }
    if (script && /\.py$/i.test(script)) {
      const tmpDirNorm = os.tmpdir().replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
      const scriptNorm = script.replace(/\//g, '\\').toLowerCase();
      const isTempOrScratch =
        /(?:\$env:temp\b|%temp%|\\appdata\\local\\temp\\|\\tmp\\|os\.tmpdir|\\\.gemini\\antigravity\\brain\\[^\\]+\\scratch\\)/i.test(scriptNorm) ||
        (tmpDirNorm && scriptNorm.startsWith(`${tmpDirNorm}\\`));
      if (isTempOrScratch) return null;
      const scriptBase = path.basename(script).toLowerCase();
      if (/(?:^|[_.-])(?:test|tests|gate|gates|suite|bench|smoke|recomp|verify)(?:s)?(?:[_.-]|$)/i.test(scriptBase)) {
        return { tipo: 'Teste', peso: QUEUE_CAPACITY, tool: scriptBase };
      }
    }
    return null;
  }

  // Direct compiled test/recomp/game executables (e.g. build/.../ps2x_tests.exe, target/debug/prisma.exe --test-...)
  const looksLikePath = /[\\/]/.test(binRaw) || /\.exe$/i.test(binRaw);
  if (looksLikePath && !hasHelpOrVersionFlag(rest)) {
    if (binBase === 'agy-vision' || binBase === 'agy-probe' || binBase === 'ripwire') return null;
    const inBuildOut = /(?:^|[\\/])(?:build[^\\/]*|out|target[\\/](?:debug|release))[\\/]/i.test(binRaw);
    const isHeavyExeName = /(?:^|[_-])(?:tests?|bench|smoke|recomp)(?:$|[_-])/i.test(binBase);
    const hasTestFlags = /--test-(?:page|shot|w|h|en)\b/i.test(rest);
    const hasQaDump = /--qa-dump\b/i.test(rest);
    if ((inBuildOut || isHeavyExeName || hasTestFlags || hasQaDump) && !/^(?:install|uninstall|setup)/i.test(binBase)) {
      const tipo = /(?:game|recomp)/i.test(binBase) && !hasTestFlags && !/tests?/i.test(binBase) ? 'Jogo' : 'Teste';
      if (tipo === 'Jogo' || hasTestFlags || hasQaDump) {
        return { tipo, peso: 2, tool: binBase, gpu: true };
      }
      return { tipo, peso: QUEUE_CAPACITY, tool: binBase };
    }
  }

  return null;
}

/**
 * Strips heredoc (bash `<<EOF ... EOF`) and PowerShell here-string (`@'...'@` / `@"..."@`)
 * bodies unless piped/redirected directly into a shell or Invoke-Expression, so string
 * literals inside inline scripts never trigger false-positive queue hijacks.
 */
export function stripHeredocsAndHereStrings(raw) {
  let text = String(raw || '');
  text = text.replace(
    /^(.*<<-?[ \t]*(['"]?)(\w+)\2.*)\r?\n(?:.*\r?\n)*?[ \t]*\3[ \t]*$/gm,
    (all, first) =>
      /(?:^|[\s;&|/])(?:bash|sh|zsh|pwsh|powershell)(?:\.exe)?\s[^|;&]*<</i.test(first) ||
      /\|\s*(?:bash|sh|zsh|pwsh|powershell)(?:\.exe)?\b/i.test(first)
        ? all
        : first,
  );
  text = text.replace(
    /(^[^\r\n]*?)(@'[\t ]*(?:\r?\n([\s\S]*?))?\r?\n'@|@"[\t ]*(?:\r?\n([\s\S]*?))?\r?\n"@)([^\r\n]*)/gm,
    (_all, before, _body, sqInner, dqInner, after) => {
      if (
        /\|\s*(?:bash|sh|zsh|pwsh|powershell)(?:\.exe)?\b/i.test(after) ||
        /(?:^|[\s;&|])(?:iex|Invoke-Expression)\b/i.test(`${before} ${after}`)
      ) {
        return `${before}""${after}\n${sqInner ?? dqInner ?? ''}`;
      }
      return `${before}""${after}`;
    },
  );
  return text;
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

  const scanCmd = stripHeredocsAndHereStrings(cmd);
  const psVars = extractSimplePsVars(scanCmd);
  const segments = splitCommandSegments(scanCmd);
  let best = null;
  let anyGpu = false;
  for (const seg of segments) {
    const hit = inspectSingleSegment(seg, psVars);
    if (!hit) continue;
    if (hit.gpu) anyGpu = true;
    if (!best || hit.peso > best.peso || (hit.peso === best.peso && hit.tipo === 'Build')) {
      best = hit;
    }
  }
  if (best && anyGpu && !best.gpu) {
    best = { ...best, gpu: true };
  }
  return best;
}

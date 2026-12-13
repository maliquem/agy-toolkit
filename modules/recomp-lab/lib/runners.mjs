import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

export function getScriptsDir() {
  return process.env.RECOMP_LAB_SCRIPTS_DIR || path.join(os.homedir(), '.claude', 'scripts');
}
export function getFilaScript() { return path.join(getScriptsDir(), 'fila-build.ps1'); }
export function getJogoScript() { return path.join(getScriptsDir(), 'jogo.py'); }
export function getImagemScript() { return path.join(getScriptsDir(), 'imagem.py'); }
export function getMedirScript() { return path.join(getScriptsDir(), 'medir.py'); }
export function getPreparoScript() { return path.join(getScriptsDir(), 'preparo-medicao.ps1'); }

const SCRIPTS_DIR = path.join(os.homedir(), '.claude', 'scripts');
export const FILA_SCRIPT = path.join(SCRIPTS_DIR, 'fila-build.ps1');
export const JOGO_SCRIPT = path.join(SCRIPTS_DIR, 'jogo.py');
export const IMAGEM_SCRIPT = path.join(SCRIPTS_DIR, 'imagem.py');
export const MEDIR_SCRIPT = path.join(SCRIPTS_DIR, 'medir.py');
export const PREPARO_SCRIPT = path.join(SCRIPTS_DIR, 'preparo-medicao.ps1');

function killProcessTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already exited
    }
  }
}

/**
 * Spawns a subprocess with guaranteed full process-tree termination on timeout
 * (preventing orphaned pwsh/build/game/medir children on Windows).
 */
export function runSpawnAsync(file, args, opts = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const timeoutMs = Number(opts.timeout) || 0;
    const maxBytes = 8 * 1024 * 1024;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const child = spawn(file, args, {
      cwd: opts.cwd,
      env: { ...process.env, PYTHONUTF8: '1', ...(opts.env || {}) },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killProcessTree(child.pid);
          }, timeoutMs)
        : null;

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < maxBytes) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < maxBytes) stderr += chunk.toString('utf8');
    });

    const finish = (exitCode, errMsg = '') => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const elapsedSec = Number(((Date.now() - started) / 1000).toFixed(2));
      const ok = !timedOut && !errMsg && exitCode === 0;
      resolve({
        ok,
        exitCode: timedOut ? 124 : exitCode,
        timedOut,
        elapsedSec,
        stdout,
        stderr,
        errorMessage: timedOut ? `Timeout após ${Math.round(timeoutMs / 1000)}s (árvore de processos encerrada).` : errMsg,
      });
    };

    child.on('error', (err) => finish(1, String(err.message || err)));
    child.on('close', (code) => finish(typeof code === 'number' ? code : 1));
  });
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function getFilaDir() {
  if (process.env.FILA_BUILD_DIR) return process.env.FILA_BUILD_DIR;
  const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localApp, 'fila-build');
}

export function queueStatus(args = {}) {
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
        const parts = fs.readFileSync(ownerFile, 'utf8').trim().split('|');
        if (isPidAlive(parts[0])) {
          usedPoints += 2;
          running.push({
            id: legacy,
            nome: parts[1] || legacy,
            tipo: 'Lock',
            peso: 2,
            pid: Number(parts[0]) || null,
            prioridade: false,
            cmd: parts.slice(2).join(' | ').slice(0, 120),
            inicio: null,
          });
        }
      } catch {
        // ignore
      }
    }
  }

  if (fs.existsSync(fichasDir)) {
    for (const f of fs.readdirSync(fichasDir)) {
      if (!f.endsWith('.json')) continue;
      let o;
      try {
        o = JSON.parse(fs.readFileSync(path.join(fichasDir, f), 'utf8'));
      } catch {
        continue;
      }
      if (!o || !isPidAlive(o.pid)) continue;
      const peso = Number(o.peso) || 1;
      const item = {
        id: o.id,
        nome: o.nome,
        tipo: o.tipo,
        peso,
        pid: Number(o.pid) || null,
        prioridade: Boolean(o.prioridade),
        cmd: String(o.cmd || '').slice(0, 120),
        inicio: o.inicio || o.criado || null,
      };
      if (o.estado === 'rodando') {
        usedPoints += peso;
        running.push(item);
      } else {
        waiting.push(item);
      }
    }
  }

  let recentHistory = [];
  if (recentLimit > 0 && fs.existsSync(histPath)) {
    try {
      const lines = fs.readFileSync(histPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      recentHistory = lines
        .slice(-recentLimit)
        .map((l) => {
          try {
            const h = JSON.parse(l);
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
    capacity: 4,
    runningCount: running.length,
    waitingCount: waiting.length,
    running,
    waiting,
    recentHistory,
  };
}

export function parseFilaResumo(rawText) {
  const lines = String(rawText || '').split(/\r?\n/);
  let logPath = '';
  let totalLines = 0;
  let reportedExit = null;
  const errors = [];
  const warnings = [];
  const headLines = [];
  const tail = [];
  let section = 'head';

  for (const l of lines) {
    const t = l.trimEnd();
    if (!t) continue;
    const hdr = t.match(/^fila-build:\s*c.{1,2}digo\s*(-?\d+),\s*(\d+)\s*linhas;\s*log inteiro:\s*(.+)$/i);
    if (hdr) {
      reportedExit = Number(hdr[1]);
      totalLines = Number(hdr[2]);
      logPath = hdr[3].trim();
      section = 'hdr';
      continue;
    }
    if (/^--\s*erros:/i.test(t)) { section = 'err'; continue; }
    if (/^--\s*avisos:/i.test(t)) { section = 'warn'; continue; }
    if (/^--\s*.{1,2}ltimas linhas:/i.test(t)) { section = 'tail'; continue; }

    if (section === 'err' && errors.length < 20) errors.push(t.slice(0, 260));
    else if (section === 'warn' && warnings.length < 10) warnings.push(t.slice(0, 220));
    else if (section === 'tail') tail.push(t.slice(0, 260));
    else if (section === 'head') headLines.push(t.slice(0, 260));
  }

  return {
    reportedExit,
    totalLines,
    logPath,
    errors,
    warnings,
    tail: (tail.length > 0 ? tail : headLines).slice(-25),
  };
}

function assertAbsDir(raw, field = 'cwd') {
  const p = String(raw || '').trim();
  if (!p || !path.isAbsolute(p)) throw new Error(`Informe um diretório absoluto em \`${field}\` (recebido: "${p}").`);
  const resolved = path.resolve(p);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Diretório não encontrado em \`${field}\`: ${resolved}`);
  }
  return resolved;
}

function parseFiniteNum(val, fallback, field, min, max) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n) || (min !== undefined && n < min) || (max !== undefined && n > max)) {
    throw new Error(`Valor inválido em \`${field}\`: ${val}`);
  }
  return n;
}

export function buildFilaCommandArgs({ name, ambiente = 'auto', peso, tipo, sozinho = false, resumo = true, command, args = [] }) {
  const cmd = String(command || '').trim();
  if (!cmd) throw new Error('O campo `command` (executável ou comando principal) é obrigatório.');
  const pwshArgs = ['-NoProfile', '-File', getFilaScript(), '-Nome', String(name || 'recomp-lab')];
  if (resumo) pwshArgs.push('-Resumo');
  if (ambiente) pwshArgs.push('-Ambiente', String(ambiente));
  if (tipo) pwshArgs.push('-Tipo', String(tipo));
  if (peso !== undefined && peso !== null && peso !== '') {
    const p = parseFiniteNum(peso, null, 'peso', 1, 4);
    if (!Number.isInteger(p)) throw new Error(`\`peso\` deve ser inteiro entre 1 e 4 (recebido: ${peso}).`);
    pwshArgs.push('-Peso', String(p));
  }
  if (sozinho) pwshArgs.push('-Sozinho');
  pwshArgs.push(cmd, ...(Array.isArray(args) ? args.map(String) : []));
  return pwshArgs;
}

const ZERO_ERROR_SUMMARY_RE = /\b(?:0\s+(?:errors?|failed|failures?|tests?\s+failed)|(?:errors?|failed|failures?)\s*[:=]\s*0)\b/i;

export function parseDirectBuildOutput(rawText) {
  const lines = String(rawText || '').split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
  const errors = [];
  const warnings = [];
  const seenErr = new Set();
  const seenWarn = new Set();
  for (const line of lines) {
    const clipped = line.slice(0, 260);
    if (/\b(?:error|fatal|failed|exception|assertionerror|panic)\b|^\s*not ok\b/i.test(line) && !ZERO_ERROR_SUMMARY_RE.test(line)) {
      if (!seenErr.has(clipped) && errors.length < 20) {
        seenErr.add(clipped);
        errors.push(clipped);
      }
    } else if (/\bwarn(?:ing)?\b/i.test(line) && !/\b0\s+warnings?\b/i.test(line)) {
      const wClip = line.slice(0, 220);
      if (!seenWarn.has(wClip) && warnings.length < 10) {
        seenWarn.add(wClip);
        warnings.push(wClip);
      }
    }
  }
  return { totalLines: lines.length, errors, warnings, tail: lines.slice(-25).map((l) => l.slice(0, 260)) };
}

async function runBuildDirect(cmd, cmdArgs, cwd, timeoutMs) {
  const run = await runSpawnAsync(cmd, cmdArgs, { cwd, timeout: timeoutMs });
  const combined = [run.stdout, run.stderr].filter(Boolean).join('\n');
  const logDir = path.join(os.tmpdir(), 'recomp-lab-logs');
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, `build-${crypto.randomUUID().slice(0, 8)}.log`);
  fs.writeFileSync(logPath, combined, 'utf8');
  const parsed = parseDirectBuildOutput(combined);
  const errors = [...parsed.errors];
  if (!run.ok && errors.length === 0) {
    if (run.errorMessage) errors.push(run.errorMessage);
    else if (parsed.tail.length) errors.push(...parsed.tail.slice(-5));
  }
  return {
    ok: run.ok,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    elapsedSec: run.elapsedSec,
    cwd,
    viaFila: false,
    totalLines: parsed.totalLines,
    logPath,
    errors,
    warnings: parsed.warnings,
    tail: parsed.tail.slice(-20),
  };
}

export async function buildAndTest(args = {}) {
  const cwd = assertAbsDir(args.cwd, 'cwd');
  const cmd = String(args.command || '').trim();
  if (!cmd) throw new Error('O campo `command` (executável ou comando principal) é obrigatório.');
  const cmdArgs = Array.isArray(args.args) ? args.args.map(String) : [];
  const timeoutMs = parseFiniteNum(args.timeoutSec, 600, 'timeoutSec', 5, 3600) * 1000;

  if (!fs.existsSync(getFilaScript())) {
    return runBuildDirect(cmd, cmdArgs, cwd, timeoutMs);
  }

  const pwshArgs = buildFilaCommandArgs({
    name: args.name || path.basename(cwd),
    ambiente: args.ambiente ?? 'auto',
    peso: args.peso,
    tipo: args.tipo,
    sozinho: Boolean(args.sozinho),
    resumo: true,
    command: cmd,
    args: cmdArgs,
  });

  const run = await runSpawnAsync('pwsh', pwshArgs, { cwd, timeout: timeoutMs });
  const combined = [run.stdout, run.stderr].filter(Boolean).join('\n');
  const parsed = parseFilaResumo(combined);
  const ok = run.ok && (parsed.reportedExit === null || parsed.reportedExit === 0);
  const errors = [...parsed.errors];
  if (!ok && errors.length === 0) {
    if (run.errorMessage) errors.push(run.errorMessage);
    else if (parsed.tail.length) errors.push(...parsed.tail.slice(-5));
  }

  return {
    ok,
    exitCode: run.timedOut ? 124 : parsed.reportedExit !== null ? parsed.reportedExit : run.exitCode,
    timedOut: run.timedOut,
    elapsedSec: run.elapsedSec,
    cwd,
    viaFila: true,
    totalLines: parsed.totalLines,
    logPath: parsed.logPath || null,
    errors,
    warnings: parsed.warnings,
    tail: parsed.tail.slice(-20),
  };
}

export function extractFotoPathFromSteps(steps, cwd) {
  if (!Array.isArray(steps)) return '';
  for (const raw of steps) {
    const s = String(raw || '').trim();
    if (!/^foto\b/i.test(s)) continue;
    // Strip leading `foto` and optional `--modo <val>`
    const stripped = s.replace(/^foto\s+/i, '').replace(/--modo(?:=|\s+)\S+\s*/gi, '').trim();
    const m = stripped.match(/^"([^"]+)"|^'([^']+)'|^(\S+)/);
    if (m) return path.resolve(cwd, m[1] || m[2] || m[3]);
  }
  return '';
}

export function buildGameSmokeArgs(args = {}, { checkExists = false } = {}) {
  const porta = parseFiniteNum(args.porta, 4377, 'porta', 1024, 65535);
  if (!Number.isInteger(porta)) throw new Error(`Porta inválida: ${args.porta}`);
  if (porta === 4370) {
    throw new Error('Porta 4370 é reservada ao jogo da usuária. Informe outra porta (ex: 4377).');
  }
  const exe = String(args.exe || '').trim();
  if (!exe || !path.isAbsolute(exe)) {
    throw new Error('Informe o caminho absoluto do executável em `exe`.');
  }
  if (checkExists && !fs.existsSync(exe)) {
    throw new Error(`Executável não encontrado: ${exe}`);
  }
  if (args.goldenPng) {
    const g = String(args.goldenPng).trim();
    if (!path.isAbsolute(g) || (checkExists && !fs.existsSync(g))) {
      throw new Error(`\`goldenPng\` deve ser caminho absoluto existente: "${g}"`);
    }
  }
  const steps = Array.isArray(args.steps) ? args.steps.map(String).filter(Boolean) : [];
  if (steps.length === 0) {
    throw new Error('Informe ao menos um passo em `steps` (ex: ["esperar 120", "foto out.png"]).');
  }

  const pyArgs = ['-I', getJogoScript(), '--porta', String(porta), 'roteiro', exe, ...steps];
  if (args.som) pyArgs.push('--som');
  if (args.renderer) pyArgs.push('--renderer', String(args.renderer));
  if (args.savesDir) pyArgs.push('--saves', assertAbsDir(args.savesDir, 'savesDir'));
  return { porta, exe, pyArgs };
}

export async function gameSmoke(args = {}) {
  const { porta, exe, pyArgs } = buildGameSmokeArgs(args, { checkExists: true });
  const cwd = args.cwd ? assertAbsDir(args.cwd, 'cwd') : path.dirname(exe);
  const diffTol = Math.trunc(parseFiniteNum(args.diffTol, 16, 'diffTol', 0, 255));
  const diffLimPct = parseFiniteNum(args.diffLimPct, 0.1, 'diffLimPct', 0, 100);
  const previewMax = Math.trunc(parseFiniteNum(args.previewMax, 1000, 'previewMax', 128, 2048));

  const pwshArgs = buildFilaCommandArgs({
    name: args.name || `smoke-${porta}`,
    ambiente: 'nenhum',
    tipo: 'Jogo',
    peso: 1,
    resumo: false,
    command: 'python',
    args: pyArgs,
  });

  const timeoutMs = parseFiniteNum(args.timeoutSec, 180, 'timeoutSec', 10, 600) * 1000;
  const run = await runSpawnAsync('pwsh', pwshArgs, { cwd, timeout: timeoutMs });

  // Clean up orphaned game instance if timed out or errored
  if (!run.ok) {
    await runSpawnAsync('python', ['-I', getJogoScript(), '--porta', String(porta), 'fechar'], { cwd, timeout: 10_000 });
  }

  const tail = [run.stdout, run.stderr].filter(Boolean).join('\n').trim().split(/\r?\n/).slice(-20);
  const capturePath = args.capturePng
    ? path.resolve(cwd, String(args.capturePng))
    : extractFotoPathFromSteps(args.steps, cwd);

  let goldenCompare = null;
  let previewPath = null;
  const captureExists = Boolean(capturePath && fs.existsSync(capturePath));

  if (captureExists) {
    const prevOut = path.join(os.tmpdir(), `recomp-smoke-${crypto.randomUUID().slice(0, 8)}.png`);
    const red = await runSpawnAsync('python', ['-I', getImagemScript(), 'reduzir', capturePath, prevOut, '--max', String(previewMax)], {
      cwd,
      timeout: 15_000,
    });
    if (red.ok && fs.existsSync(prevOut)) previewPath = prevOut;

    if (args.goldenPng) {
      const golden = path.resolve(String(args.goldenPng));
      const diffOut = path.join(os.tmpdir(), `recomp-diff-${crypto.randomUUID().slice(0, 8)}.png`);
      const cmp = await runSpawnAsync(
        'python',
        ['-I', getImagemScript(), 'comparar', capturePath, golden, '--tol', String(diffTol), '--limiar', String(diffLimPct), '--dif', diffOut],
        { cwd, timeout: 15_000 },
      );
      goldenCompare = {
        passed: cmp.ok,
        summary: [cmp.stdout, cmp.stderr].filter(Boolean).join(' ').trim(),
        diffImage: fs.existsSync(diffOut) ? diffOut : null,
      };
    }
  } else if (args.goldenPng) {
    goldenCompare = {
      passed: false,
      summary: `goldenPng informado, mas nenhuma captura foi encontrada em "${capturePath || '(sem passo foto)'}".`,
      diffImage: null,
    };
  }

  return {
    ok: run.ok && (goldenCompare === null || goldenCompare.passed),
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    errorMessage: run.errorMessage || null,
    elapsedSec: run.elapsedSec,
    porta,
    capturePath: captureExists ? capturePath : null,
    previewPath,
    goldenCompare,
    outputTail: tail,
  };
}

export function buildPerfInvocationArgs(args = {}, jsonPath) {
  const n = Math.trunc(parseFiniteNum(args.n, 10, 'n', 1, 200));
  const aquecer = Math.trunc(parseFiniteNum(args.aquecer, 1, 'aquecer', 0, 50));
  const medirArgs = ['-I', getMedirScript(), '-n', String(n), '--aquecer', String(aquecer), '--json', jsonPath];
  if (args.regex) medirArgs.push('--regex', String(args.regex));
  if (args.pegar) medirArgs.push('--pegar', String(args.pegar));
  if (args.maiorMelhor) medirArgs.push('--maior-melhor');
  if (args.cwd) medirArgs.push('--cwd', path.resolve(String(args.cwd)));

  if (args.cmdA && args.cmdB) {
    medirArgs.push('--a', String(args.cmdA), '--b', String(args.cmdB));
  } else if (Array.isArray(args.command) && args.command.length > 0) {
    medirArgs.push('--', ...args.command.map(String));
  } else {
    throw new Error('Informe `cmdA` + `cmdB` (comparação A/B) ou `command` (array de comando único).');
  }

  const filaArgs = [
    '-NoProfile',
    '-File',
    getFilaScript(),
    '-Nome',
    String(args.name || 'perf-run'),
    '-Sozinho',
    '-Tipo',
    'Medição',
    'python',
    ...medirArgs,
  ];

  if (args.skipPreflight === true) {
    return { exe: 'pwsh', argv: filaArgs, preflightUsed: false };
  }

  const janela = Math.trunc(parseFiniteNum(args.janelaSegundos, 300, 'janelaSegundos', 5, 3600));
  const preparoArgs = [
    '-NoProfile',
    '-File',
    getPreparoScript(),
    '-Acao',
    'executar',
    '-JanelaSegundos',
    String(janela),
    '--',
    'pwsh',
    ...filaArgs,
  ];
  return { exe: 'pwsh', argv: preparoArgs, preflightUsed: true };
}

export async function perfRun(args = {}) {
  const cwd = assertAbsDir(args.cwd, 'cwd');
  const outDir = path.join(os.tmpdir(), 'recomp-lab-perf');
  fs.mkdirSync(outDir, { recursive: true });
  const jsonPath = args.jsonPath
    ? path.resolve(String(args.jsonPath))
    : path.join(outDir, `medir-${crypto.randomUUID().slice(0, 8)}.json`);
  const logPath = jsonPath.replace(/\.json$/i, '.log');

  const { exe, argv, preflightUsed } = buildPerfInvocationArgs({ ...args, cwd }, jsonPath);
  const timeoutMs = parseFiniteNum(args.timeoutSec, 1800, 'timeoutSec', 15, 3600) * 1000;
  const run = await runSpawnAsync(exe, argv, { cwd, timeout: timeoutMs });

  // Guarantee Windows power plan / GPU clock restoration if preflighted process timed out or crashed
  if (preflightUsed && (!run.ok || run.timedOut)) {
    await runSpawnAsync('pwsh', ['-NoProfile', '-File', getPreparoScript(), '-Acao', 'restaurar'], { cwd, timeout: 15_000 });
  }

  let measured = null;
  if (fs.existsSync(jsonPath)) {
    try {
      measured = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    } catch {
      measured = null;
    }
  }

  const tail = [run.stdout, run.stderr].filter(Boolean).join('\n').trim().split(/\r?\n/).slice(-20);
  return {
    ok: run.ok && measured !== null,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    errorMessage: run.errorMessage || null,
    elapsedSec: run.elapsedSec,
    preflightUsed,
    jsonPath: measured ? jsonPath : null,
    logPath: fs.existsSync(logPath) ? logPath : null,
    A: measured?.A || null,
    B: measured?.B || null,
    comparacao: measured?.comparacao || null,
    outputTail: tail,
  };
}

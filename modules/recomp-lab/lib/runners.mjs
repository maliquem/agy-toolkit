import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { acquireQueueSlot, getFilaDir, inferJobWeightAndType, isPerfMeasurementJob, readQueueSnapshot } from './queue.mjs';
import { spawnWithJobPriority } from '../../shared/priority.mjs';
import { resolvePowerShellBin } from '../../shared/ps_resolve.mjs';
import { resolveAgyEngineBin, tryCallEngineSync } from '../../shared/agy-engine-client.mjs';

export { getFilaDir };

export function getScriptsDir() {
  return process.env.RECOMP_LAB_SCRIPTS_DIR || path.join(os.homedir(), '.claude', 'scripts');
}

const BUNDLED_DIR = path.join(import.meta.dirname, '..', 'scripts');

function hasUserScriptOverride(name) {
  const scriptsDir = path.resolve(getScriptsDir());
  const bundledDir = path.resolve(BUNDLED_DIR);
  const sameDir =
    process.platform === 'win32'
      ? scriptsDir.toLowerCase() === bundledDir.toLowerCase()
      : scriptsDir === bundledDir;
  if (sameDir) return false;
  return fs.existsSync(path.join(scriptsDir, name));
}

function resolveNativeLabEngine(scriptName) {
  if (hasUserScriptOverride(scriptName)) return '';
  return resolveAgyEngineBin();
}

// A script of the same name in the user's folder wins over the one shipped here.
function resolveScript(name, bundledDir = BUNDLED_DIR) {
  const own = path.join(getScriptsDir(), name);
  return fs.existsSync(own) ? own : path.join(bundledDir, name);
}
export function getFilaScript() { return path.join(getScriptsDir(), 'fila-build.ps1'); }
export function getJogoScript() { return resolveScript('jogo.py'); }
export function getImagemScript() { return resolveScript('imagem.py'); }
export function getMedirScript() { return resolveScript('medir.py'); }
export function getPreparoScript() {
  return resolveScript('preparo-medicao.ps1', path.join(import.meta.dirname, '..', '..', '..', 'scripts'));
}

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
 * Starts below normal priority unless `opts.perf`.
 */
export function runSpawnAsync(file, args, opts = {}) {
  if (opts.signal?.aborted) {
    return Promise.resolve({
      ok: false,
      exitCode: 130,
      timedOut: false,
      elapsedSec: 0,
      stdout: '',
      stderr: '',
      errorMessage: 'Execução cancelada (árvore de processos encerrada).',
    });
  }
  return new Promise((resolve) => {
    const started = Date.now();
    const timeoutMs = Number(opts.timeout) || 0;
    const maxBytes = 8 * 1024 * 1024;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const child = spawnWithJobPriority(() => spawn(file, args, {
      cwd: opts.cwd,
      env: { ...process.env, PYTHONUTF8: '1', ...(opts.env || {}) },
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    }), { perf: opts.perf });
    if (child.pid && typeof opts.onSpawn === 'function') {
      opts.onSpawn(child.pid);
    }

    let aborted = false;
    const onAbort = () => {
      aborted = true;
      killProcessTree(child.pid);
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }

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
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      const elapsedSec = Number(((Date.now() - started) / 1000).toFixed(2));
      const ok = !timedOut && !aborted && !errMsg && exitCode === 0;
      resolve({
        ok,
        exitCode: timedOut ? 124 : aborted ? 130 : exitCode,
        timedOut,
        elapsedSec,
        stdout,
        stderr,
        errorMessage: timedOut
          ? `Timeout após ${Math.round(timeoutMs / 1000)}s (árvore de processos encerrada).`
          : aborted
            ? 'Execução cancelada (árvore de processos encerrada).'
            : errMsg,
      });
    };

    child.on('error', (err) => finish(1, String(err.message || err)));
    child.on('close', (code) => finish(typeof code === 'number' ? code : 1));
  });
}

export function queueStatus(args = {}) {
  return readQueueSnapshot(args);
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

export function parseDirectBuildOutput(rawText, opts = {}) {
  const text = String(rawText || '');
  const eng = tryCallEngineSync('slim_output', {
    text,
    command: opts.command || undefined,
    exitCode: Number.isInteger(opts.exitCode) ? opts.exitCode : undefined,
    maxChars: 2400,
  });
  if (eng.used && eng.ok && eng.result) {
    const r = eng.result;
    return {
      totalLines: Number(r.rawLines || 0),
      errors: Array.isArray(r.errors) ? r.errors.slice(0, 20) : [],
      warnings: Array.isArray(r.warnings) ? r.warnings.slice(0, 10) : [],
      tail: Array.isArray(r.tail) ? r.tail.slice(-25) : [],
      slimSummary: typeof r.slimText === 'string' ? r.slimText : '',
      savedBytes: Number(r.savedBytes || 0),
      compressionRatio: Number(r.compressionRatio || 1),
    };
  }

  const lines = text.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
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

async function runBuildQueuedBuiltin(cmd, cmdArgs, cwd, timeoutMs, queueOpts = {}, runtimeOpts = {}) {
  const fullCmd = [cmd, ...cmdArgs].join(' ');
  const slot = await acquireQueueSlot({
    nome: queueOpts.name || path.basename(cwd) || 'recomp-lab',
    tipo: queueOpts.tipo,
    peso: queueOpts.peso,
    gpu: queueOpts.gpu,
    sozinho: Boolean(queueOpts.sozinho),
    cmd: fullCmd,
    waitTimeoutMs: timeoutMs,
    signal: runtimeOpts.signal,
  });

  const throttleEnv = slot.ramThrottled
    ? {
        CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS || '2',
        CMAKE_BUILD_PARALLEL_LEVEL: process.env.CMAKE_BUILD_PARALLEL_LEVEL || '2',
      }
    : undefined;

  let run;
  try {
    run = await runSpawnAsync(cmd, cmdArgs, {
      cwd,
      env: throttleEnv,
      perf: isPerfMeasurementJob({ sozinho: queueOpts.sozinho, tipo: queueOpts.tipo, cmd: fullCmd }),
      timeout: timeoutMs,
      signal: runtimeOpts.signal,
      onSpawn: (pid) => slot.setChildPid(pid),
    });
  } finally {
    slot.release(run ? run.exitCode : 1);
  }

  const combined = [run.stdout, run.stderr].filter(Boolean).join('\n');
  const logDir = path.join(os.tmpdir(), 'recomp-lab-logs');
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, `build-${crypto.randomUUID().slice(0, 8)}.log`);
  fs.writeFileSync(logPath, combined, 'utf8');
  const parsed = parseDirectBuildOutput(combined, { command: fullCmd, exitCode: run.exitCode });
  const errors = [...parsed.errors];
  if (!run.ok && errors.length === 0) {
    if (run.errorMessage) errors.push(run.errorMessage);
    else if (parsed.tail.length) errors.push(...parsed.tail.slice(-5));
  }
  const out = {
    ok: run.ok,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    elapsedSec: run.elapsedSec,
    waitedSec: Number((slot.waitedMs / 1000).toFixed(2)),
    cwd,
    viaFila: false,
    queueMode: 'builtin',
    ramThrottled: Boolean(slot.ramThrottled),
    totalLines: parsed.totalLines,
    logPath,
    errors,
    warnings: parsed.warnings,
    tail: parsed.tail.slice(-20),
  };
  if (parsed.slimSummary) out.slimSummary = parsed.slimSummary;
  return out;
}

export async function buildAndTest(args = {}, runtimeOpts = {}) {
  const cwd = assertAbsDir(args.cwd, 'cwd');
  const cmd = String(args.command || '').trim();
  if (!cmd) throw new Error('O campo `command` (executável ou comando principal) é obrigatório.');
  const cmdArgs = Array.isArray(args.args) ? args.args.map(String) : [];
  const timeoutMs = parseFiniteNum(args.timeoutSec, 600, 'timeoutSec', 5, 3600) * 1000;

  if (!fs.existsSync(getFilaScript())) {
    return runBuildQueuedBuiltin(cmd, cmdArgs, cwd, timeoutMs, {
      name: args.name || path.basename(cwd),
      peso: args.peso,
      tipo: args.tipo,
      gpu: args.gpu,
      sozinho: Boolean(args.sozinho),
    }, runtimeOpts);
  }

  const inferred = inferJobWeightAndType([cmd, ...cmdArgs].join(' '), {
    peso: args.peso,
    tipo: args.tipo,
    gpu: args.gpu,
    sozinho: Boolean(args.sozinho),
  });
  const pwshArgs = buildFilaCommandArgs({
    name: args.name || path.basename(cwd),
    ambiente: args.ambiente ?? 'auto',
    peso: args.sozinho ? undefined : inferred.peso,
    tipo: args.tipo ?? inferred.tipo,
    sozinho: Boolean(args.sozinho),
    resumo: true,
    command: cmd,
    args: cmdArgs,
  });

  const psBin = resolvePowerShellBin();
  if (!psBin) throw new Error('PowerShell executable not found (pwsh/powershell.exe).');
  const perf = isPerfMeasurementJob({ sozinho: args.sozinho, tipo: args.tipo, cmd: [cmd, ...cmdArgs].join(' ') });
  const run = await runSpawnAsync(psBin, pwshArgs, { cwd, timeout: timeoutMs, signal: runtimeOpts.signal, perf });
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
    queueMode: 'fila-build.ps1',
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
    const m = stripped.match(/^"([^"]+)"|^'([^']+)'|^(.+)$/);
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

  const savesAbs = args.savesDir ? assertAbsDir(args.savesDir, 'savesDir') : '';
  const pyArgs = ['-I', getJogoScript(), '--porta', String(porta), 'roteiro', exe, ...steps];
  if (args.som) pyArgs.push('--som');
  if (args.renderer) pyArgs.push('--renderer', String(args.renderer));
  if (savesAbs) pyArgs.push('--saves', savesAbs);

  const nativeBin = resolveNativeLabEngine('jogo.py');
  const nativeArgs = ['lab-smoke', '--porta', String(porta), 'roteiro', exe, ...steps];
  if (args.som) nativeArgs.push('--som');
  if (args.renderer) nativeArgs.push('--renderer', String(args.renderer));
  if (savesAbs) nativeArgs.push('--saves', savesAbs);

  return {
    porta,
    exe,
    pyArgs,
    runnerExe: nativeBin || 'python',
    runnerArgs: nativeBin ? nativeArgs : pyArgs,
    nativeEngine: Boolean(nativeBin),
  };
}

export async function gameSmoke(args = {}, runtimeOpts = {}) {
  const { porta, exe, runnerExe, runnerArgs, nativeEngine } = buildGameSmokeArgs(args, { checkExists: true });
  const cwd = args.cwd ? assertAbsDir(args.cwd, 'cwd') : path.dirname(exe);
  const diffTol = Math.trunc(parseFiniteNum(args.diffTol, 16, 'diffTol', 0, 255));
  const diffLimPct = parseFiniteNum(args.diffLimPct, 0.1, 'diffLimPct', 0, 100);
  const previewMax = Math.trunc(parseFiniteNum(args.previewMax, 1000, 'previewMax', 128, 2048));

  const timeoutMs = parseFiniteNum(args.timeoutSec, 180, 'timeoutSec', 10, 600) * 1000;
  let run;
  if (fs.existsSync(getFilaScript())) {
    const pwshArgs = buildFilaCommandArgs({
      name: args.name || `smoke-${porta}`,
      ambiente: 'nenhum',
      tipo: 'Jogo',
      peso: 2,
      resumo: false,
      command: runnerExe,
      args: runnerArgs,
    });
    const psBin = resolvePowerShellBin();
    if (!psBin) throw new Error('PowerShell executable not found (pwsh/powershell.exe).');
    run = await runSpawnAsync(psBin, pwshArgs, { cwd, timeout: timeoutMs, signal: runtimeOpts.signal });
  } else {
    const slot = await acquireQueueSlot({
      nome: args.name || `smoke-${porta}`,
      tipo: 'Jogo',
      peso: 2,
      gpu: true,
      cmd: `${runnerExe} ${runnerArgs.join(' ')}`,
      waitTimeoutMs: timeoutMs,
      signal: runtimeOpts.signal,
    });
    try {
      run = await runSpawnAsync(runnerExe, runnerArgs, {
        cwd,
        timeout: timeoutMs,
        signal: runtimeOpts.signal,
        onSpawn: (pid) => slot.setChildPid(pid),
      });
    } finally {
      slot.release(run ? run.exitCode : 1);
    }
  }

  // Only an interrupted run leaves a game behind; after a plain error the port may belong to another session's run.
  if (run.timedOut || run.exitCode === 130) {
    if (nativeEngine) {
      await runSpawnAsync(runnerExe, ['lab-smoke', '--porta', String(porta), 'fechar'], { cwd, timeout: 10_000 });
    } else {
      await runSpawnAsync('python', ['-I', getJogoScript(), '--porta', String(porta), 'fechar'], { cwd, timeout: 10_000 });
    }
  }

  const tail = [run.stdout, run.stderr].filter(Boolean).join('\n').trim().split(/\r?\n/).slice(-20);
  const capturePath = args.capturePng
    ? path.resolve(cwd, String(args.capturePng))
    : extractFotoPathFromSteps(args.steps, cwd);

  let goldenCompare = null;
  let previewPath = null;
  const captureExists = Boolean(capturePath && fs.existsSync(capturePath));
  const useNativeImage = Boolean(resolveNativeLabEngine('imagem.py'));

  if (captureExists) {
    const prevOut = path.join(os.tmpdir(), `recomp-smoke-${crypto.randomUUID().slice(0, 8)}.png`);
    let previewDone = false;
    if (useNativeImage) {
      const eng = tryCallEngineSync(
        'lab_image',
        { action: 'reduzir', entrada: capturePath, saida: prevOut, max: previewMax },
        15_000,
      );
      if (eng.used) {
        previewDone = true;
        if (eng.ok && fs.existsSync(prevOut)) previewPath = prevOut;
      }
    }
    if (!previewDone) {
      const red = await runSpawnAsync('python', ['-I', getImagemScript(), 'reduzir', capturePath, prevOut, '--max', String(previewMax)], {
        cwd,
        timeout: 15_000,
      });
      if (red.ok && fs.existsSync(prevOut)) previewPath = prevOut;
    }

    if (args.goldenPng) {
      const golden = path.resolve(String(args.goldenPng));
      const diffOut = path.join(os.tmpdir(), `recomp-diff-${crypto.randomUUID().slice(0, 8)}.png`);
      let cmpDone = false;
      if (useNativeImage) {
        const eng = tryCallEngineSync(
          'lab_image',
          { action: 'comparar', atual: capturePath, referencia: golden, tol: diffTol, limiar: diffLimPct, dif: diffOut },
          15_000,
        );
        if (eng.used) {
          cmpDone = true;
          if (eng.ok && eng.result) {
            goldenCompare = {
              passed: Boolean(eng.result.passed),
              summary: String(eng.result.summary || ''),
              diffImage: fs.existsSync(diffOut) ? diffOut : null,
            };
          } else {
            goldenCompare = {
              passed: false,
              summary: String(eng.error?.message || 'erro ao comparar imagens'),
              diffImage: null,
            };
          }
        }
      }
      if (!cmpDone) {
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
  const measureFlags = ['-n', String(n), '--aquecer', String(aquecer), '--json', jsonPath];
  if (args.regex) measureFlags.push('--regex', String(args.regex));
  if (args.pegar) measureFlags.push('--pegar', String(args.pegar));
  if (args.maiorMelhor) measureFlags.push('--maior-melhor');
  if (args.cwd) measureFlags.push('--cwd', path.resolve(String(args.cwd)));

  if (args.cmdA && args.cmdB) {
    measureFlags.push('--a', String(args.cmdA), '--b', String(args.cmdB));
  } else if (Array.isArray(args.command) && args.command.length > 0) {
    measureFlags.push('--', ...args.command.map(String));
  } else {
    throw new Error('Informe `cmdA` + `cmdB` (comparação A/B) ou `command` (array de comando único).');
  }

  const medirArgs = ['-I', getMedirScript(), ...measureFlags];
  const nativeBin = resolveNativeLabEngine('medir.py');
  const perfCmdExe = nativeBin || 'python';
  const perfCmdArgs = nativeBin ? ['lab-measure', ...measureFlags] : medirArgs;

  const filaArgs = [
    '-NoProfile',
    '-File',
    getFilaScript(),
    '-Nome',
    String(args.name || 'perf-run'),
    '-Sozinho',
    '-Tipo',
    'Medição',
    perfCmdExe,
    ...perfCmdArgs,
  ];

  const psBin = resolvePowerShellBin() || 'pwsh';
  if (args.skipPreflight === true) {
    return { exe: psBin, argv: filaArgs, preflightUsed: false, medirArgs, perfCmdExe, perfCmdArgs, nativeEngine: Boolean(nativeBin) };
  }

  const janela = Math.trunc(parseFiniteNum(args.janelaSegundos, 30, 'janelaSegundos', 5, 3600));
  const preparoArgs = [
    '-NoProfile',
    '-File',
    getPreparoScript(),
    '-Acao',
    'executar',
    '-JanelaSegundos',
    String(janela),
    '--',
    psBin,
    ...filaArgs,
  ];
  return { exe: psBin, argv: preparoArgs, preflightUsed: true, medirArgs, perfCmdExe, perfCmdArgs, nativeEngine: Boolean(nativeBin) };
}

export async function perfRun(args = {}, runtimeOpts = {}) {
  const cwd = assertAbsDir(args.cwd, 'cwd');
  const outDir = path.join(os.tmpdir(), 'recomp-lab-perf');
  fs.mkdirSync(outDir, { recursive: true });
  const jsonPath = args.jsonPath
    ? path.resolve(String(args.jsonPath))
    : path.join(outDir, `medir-${crypto.randomUUID().slice(0, 8)}.json`);
  const logPath = jsonPath.replace(/\.json$/i, '.log');

  const { exe, argv, preflightUsed, perfCmdExe, perfCmdArgs } = buildPerfInvocationArgs({ ...args, cwd }, jsonPath);
  const timeoutMs = parseFiniteNum(args.timeoutSec, 1800, 'timeoutSec', 15, 3600) * 1000;
  let run;
  if (fs.existsSync(getFilaScript())) {
    run = await runSpawnAsync(exe, argv, { cwd, timeout: timeoutMs, signal: runtimeOpts.signal, perf: true });
  } else {
    const slot = await acquireQueueSlot({
      nome: args.name || 'perf-run',
      tipo: 'Medição',
      sozinho: true,
      cmd: `${perfCmdExe} ${perfCmdArgs.join(' ')}`,
      waitTimeoutMs: timeoutMs,
      signal: runtimeOpts.signal,
    });
    try {
      if (preflightUsed) {
        const janela = Math.trunc(parseFiniteNum(args.janelaSegundos, 30, 'janelaSegundos', 5, 3600));
        run = await runSpawnAsync(
          exe,
          ['-NoProfile', '-File', getPreparoScript(), '-Acao', 'executar', '-JanelaSegundos', String(janela), '--', perfCmdExe, ...perfCmdArgs],
          { cwd, timeout: timeoutMs, signal: runtimeOpts.signal, perf: true, onSpawn: (pid) => slot.setChildPid(pid) },
        );
      } else {
        run = await runSpawnAsync(perfCmdExe, perfCmdArgs, {
          cwd,
          perf: true,
          timeout: timeoutMs,
          signal: runtimeOpts.signal,
          onSpawn: (pid) => slot.setChildPid(pid),
        });
      }
    } finally {
      slot.release(run ? run.exitCode : 1);
    }
  }

  // Guarantee Windows power plan / GPU clock restoration if preflighted process timed out or crashed
  if (preflightUsed && (!run.ok || run.timedOut)) {
    await runSpawnAsync(exe, ['-NoProfile', '-File', getPreparoScript(), '-Acao', 'restaurar'], { cwd, timeout: 15_000 });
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

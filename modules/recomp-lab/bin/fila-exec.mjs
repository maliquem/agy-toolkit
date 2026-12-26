import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { acquireQueueSlot, isPerfMeasurementJob } from '../lib/queue.mjs';
import { buildAcceleratorEnv } from '../lib/runners.mjs';
import { publishLsBridgeFromEnv } from '../../shared/ls_bridge.mjs';
import { spawnWithJobPriority } from '../../shared/priority.mjs';
import { resolvePowerShellBin } from '../../shared/ps_resolve.mjs';

function parseCliArgs(argv) {
  const opts = {
    nome: '',
    tipo: '',
    peso: undefined,
    sozinho: false,
    prioridade: false,
    gpu: false,
    cmdB64: '',
    directArgs: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      opts.directArgs = argv.slice(i + 1);
      break;
    }
    if (a === '--nome' && i + 1 < argv.length) { opts.nome = argv[++i]; continue; }
    if (a === '--tipo' && i + 1 < argv.length) { opts.tipo = argv[++i]; continue; }
    if (a === '--peso' && i + 1 < argv.length) { opts.peso = Number(argv[++i]); continue; }
    if (a === '--cmd-b64' && i + 1 < argv.length) { opts.cmdB64 = argv[++i]; continue; }
    if (a === '--sozinho') { opts.sozinho = true; continue; }
    if (a === '--prioridade') { opts.prioridade = true; continue; }
    if (a === '--gpu') { opts.gpu = true; continue; }
    opts.directArgs = argv.slice(i);
    break;
  }
  return opts;
}

function resolveShellInvocation(commandLine) {
  if (process.platform !== 'win32') {
    const sh = fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
    return { file: sh, args: ['-c', commandLine], windowsVerbatimArguments: false };
  }

  const isCmdSpecific = /^\s*(?:set\s+[A-Za-z_]|call\s+)/i.test(commandLine) || /%[A-Za-z_][A-Za-z0-9_]*%/.test(commandLine);
  if (isCmdSpecific) {
    return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${commandLine}"`], windowsVerbatimArguments: true };
  }

  const psBin = resolvePowerShellBin();
  if (psBin) {
    return { file: psBin, args: ['-NoProfile', '-Command', commandLine], windowsVerbatimArguments: false };
  }

  return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${commandLine}"`], windowsVerbatimArguments: true };
}

// npm, npx, tsc etc. are .cmd/.ps1 shims that spawn() cannot start on Windows: let PowerShell resolve them.
function resolveDirectInvocation([file, ...args]) {
  const direct = { file, args, windowsVerbatimArguments: false };
  if (process.platform !== 'win32' || /\.exe$/i.test(file)) return direct;
  // Windows would open a .sh in its associated app and return 0 at once.
  if (/\.sh$/i.test(file)) throw new Error(`Run it through bash: -- bash ${file}`);
  const dirs = /[\\/]/.test(file) ? [''] : (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  if (dirs.some((d) => fs.existsSync(path.join(d, `${file}.exe`)))) return direct;
  const psBin = resolvePowerShellBin();
  if (!psBin) return direct;
  // -File keeps `-Release` a parameter name; quoted after `&` it would become a plain value.
  if (/\.ps1$/i.test(file)) return { file: psBin, args: ['-NoProfile', '-File', file, ...args], windowsVerbatimArguments: false };
  // PowerShell also accepts typographic single quotes as string delimiters.
  const quoted = [file, ...args].map((a) => `'${a.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`).join(' ');
  // Without the catch, a missing command would leave $LASTEXITCODE empty and look like success.
  const script = `try { & ${quoted} } catch { [Console]::Error.WriteLine($_); exit 1 }; exit $LASTEXITCODE`;
  return { file: psBin, args: ['-NoProfile', '-Command', script], windowsVerbatimArguments: false };
}

function killTree(pid) {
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

async function main() {
  publishLsBridgeFromEnv();
  const opts = parseCliArgs(process.argv.slice(2));
  const shellCmd = opts.cmdB64 ? Buffer.from(opts.cmdB64, 'base64').toString('utf8') : '';
  const hasDirect = opts.directArgs.length > 0;
  if (!shellCmd && !hasDirect) {
    process.stderr.write('[fila-exec] Missing command (--cmd-b64 or -- <exe> <args>).\n');
    process.exit(2);
  }

  const displayCmd = shellCmd || opts.directArgs.join(' ');
  const cwdName = path.basename(process.cwd()) || 'build';

  const slot = await acquireQueueSlot({
    nome: opts.nome || cwdName,
    tipo: opts.tipo || undefined,
    peso: opts.peso,
    gpu: opts.gpu ? true : undefined,
    sozinho: opts.sozinho,
    prioridade: opts.prioridade,
    cmd: displayCmd,
    onWaiting: ({ nome, tipo, reason, metrics }) => {
      const mInfo = metrics
        ? ` [CPU ${metrics.cpuPct ?? '?'}% · GPU ${metrics.gpuPct ?? '?'}% · RAM ${metrics.ramPct ?? '?'}%]`
        : '';
      const why = reason === 'overloaded'
        ? `recursos >90%${mInfo}`
        : reason === 'paused'
          ? 'fila pausada'
          : reason === 'perf_active' || reason === 'perf_ahead'
            ? 'medição de performance em curso'
            : reason === 'perf_waiting_drain'
              ? 'aguardando tarefas terminarem para medir'
              : (tipo || 'fila');
      process.stderr.write(`[fila-build] Aguardando vaga na fila para "${nome}" (${why})...\n`);
    },
  });

  let child = null;
  let exitCode = 1;
  const onSig = () => {
    if (child?.pid) killTree(child.pid);
    slot.release(130);
    process.exit(130);
  };
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);
  if (process.platform !== 'win32') process.on('SIGHUP', onSig);

  try {
    const inv = shellCmd
      ? resolveShellInvocation(shellCmd)
      : resolveDirectInvocation(opts.directArgs);

    const accel = buildAcceleratorEnv({
      command: hasDirect ? opts.directArgs[0] : displayCmd.split(/\s+/)[0],
      ambiente: 'auto',
      baseEnv: process.env,
    });
    const throttleEnv = slot.ramThrottled
      ? {
          CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS || '2',
          CMAKE_BUILD_PARALLEL_LEVEL: process.env.CMAKE_BUILD_PARALLEL_LEVEL || '2',
        }
      : {};
    const childEnv =
      Object.keys(accel.env).length > 0 || slot.ramThrottled
        ? { ...process.env, ...accel.env, ...throttleEnv }
        : process.env;
    if (slot.ramThrottled) {
      process.stderr.write(
        `[fila-build] RAM livre baixa (${slot.freeRamMb} MB): limitando paralelismo para ${slot.recommendedJobs || 2} jobs.\n`,
      );
    }

    exitCode = await new Promise((resolve) => {
      child = spawnWithJobPriority(() => spawn(inv.file, inv.args, {
        cwd: process.cwd(),
        env: childEnv,
        stdio: 'inherit',
        windowsHide: true,
        detached: process.platform !== 'win32',
        windowsVerbatimArguments: Boolean(inv.windowsVerbatimArguments),
      }), { perf: isPerfMeasurementJob({ sozinho: opts.sozinho, tipo: opts.tipo, cmd: displayCmd }) });
      if (child.pid) slot.setChildPid(child.pid);
      child.on('error', (err) => {
        process.stderr.write(`[fila-exec] Erro ao iniciar comando: ${err.message}\n`);
        resolve(1);
      });
      child.on('close', (code) => resolve(typeof code === 'number' ? code : 1));
    });
  } finally {
    process.removeListener('SIGINT', onSig);
    process.removeListener('SIGTERM', onSig);
    if (process.platform !== 'win32') process.removeListener('SIGHUP', onSig);
    slot.release(exitCode);
  }

  process.exit(exitCode);
}

main().catch((err) => {
  process.stderr.write(`[fila-exec] ${err?.message || err}\n`);
  process.exit(1);
});

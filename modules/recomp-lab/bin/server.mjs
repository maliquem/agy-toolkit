import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { buildAndTest, gameSmoke, perfRun, queueStatus } from '../lib/runners.mjs';
import { isResourceOverloaded, resolveResourceThresholds, sampleSystemMetricsAsync } from '../lib/queue.mjs';
import { logActivity } from '../../shared/activity.mjs';
import { shutdownEngineClient } from '../../shared/agy-engine-client.mjs';
import { resolveLanguage } from '../../shared/settings.mjs';

// Clients give up on long calls (Antigravity: 3 min) and then cancel them, which kills the build.
// Answer before that with a jobId and let the job go on.
const REPLY_MS = Number(process.env.RECOMP_LAB_REPLY_MS) || 150_000;
const JOB_TTL_MS = Math.max(100, Number(process.env.RECOMP_LAB_JOB_TTL_MS) || 30 * 60 * 1000);
const MAX_FINISHED_JOBS = Math.max(1, Math.trunc(Number(process.env.RECOMP_LAB_MAX_FINISHED_JOBS) || 32));
const RUNNERS = { build_and_test: buildAndTest, game_smoke: gameSmoke, perf_run: perfRun };
const jobs = new Map();
const activeJobs = new Set();
const activeLinePromises = new Set();

function pruneFinishedJobs(now = Date.now()) {
  const finished = [];
  for (const [id, job] of jobs) {
    if (!job.finishedAt) continue;
    if (now - job.finishedAt > JOB_TTL_MS) {
      jobs.delete(id);
    } else {
      finished.push([id, job.finishedAt]);
    }
  }
  if (finished.length > MAX_FINISHED_JOBS) {
    finished.sort((a, b) => a[1] - b[1]);
    for (let i = 0; i < finished.length - MAX_FINISHED_JOBS; i++) {
      jobs.delete(finished[i][0]);
    }
  }
}

function summarizeLabActivity(name, args, data) {
  const isEn = resolveLanguage() === 'en';
  if (name === 'queue_status') {
    const run = Array.isArray(data?.running) ? data.running.length : 0;
    const wait = Array.isArray(data?.waiting) ? data.waiting.length : 0;
    const cpu = data?.cpuPct != null ? `${data.cpuPct}%` : '—';
    const gpu = data?.gpuPct != null ? `${data.gpuPct}%` : '—';
    const ram = data?.ramPct != null ? `${data.ramPct}%` : '—';
    const perfTag = data?.perfActive ? (isEn ? ' · perf solo' : ' · medição solo') : '';
    const pauseTag = data?.paused ? (isEn ? ' (paused)' : ' (pausada)') : '';
    return isEn
      ? `CPU ${cpu} · GPU ${gpu} · RAM ${ram} · ${run} running, ${wait} waiting${perfTag}${pauseTag}`
      : `CPU ${cpu} · GPU ${gpu} · RAM ${ram} · ${run} rodando, ${wait} aguardando${perfTag}${pauseTag}`;
  }
  if (name === 'build_and_test') {
    return `${args.command || 'build'} · ${data?.ok ? (isEn ? 'passed' : 'passou') : `exit ${data?.exitCode ?? '?'}`}`;
  }
  if (name === 'game_smoke') {
    return `${path.basename(String(args.exe || (isEn ? 'game' : 'jogo')))} · ${data?.ok ? 'OK' : (isEn ? 'failed' : 'falhou')}`;
  }
  if (name === 'perf_run') {
    return `${args.name || (isEn ? 'perf' : 'medição')} · ${data?.ok ? (isEn ? 'completed' : 'concluída') : (isEn ? 'failed' : 'falhou')}`;
  }
  return name;
}

const TOOLS = [
  {
    name: 'queue_status',
    description:
      'Instant read of the local build queue (%LOCALAPPDATA%/fila-build): CPU/GPU/RAM %, 90% gate status, running/waiting jobs, pause flag, and recent history without opening the panel. With `jobId`, waits for that job and returns its result.',
    inputSchema: {
      type: 'object',
      properties: {
        recentHistory: { type: 'integer', description: 'Number of recent history entries (default 8, max 20).' },
        jobId: { type: 'string', description: 'Id returned by build_and_test, game_smoke or perf_run when still running.' },
      },
    },
  },
  {
    name: 'build_and_test',
    description:
      'Runs a build or test through the shared build queue (runs concurrently while CPU/GPU/RAM <= 90%, pausing new admissions above 90%; exclusive only when `sozinho: true` or `tipo: "Medição"`), returning lean JSON with unique errors, warnings, tail lines, and full log path.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Absolute working directory / repository path.' },
        command: { type: 'string', description: 'Main executable (e.g., "cmake", "cargo", "ninja", "ctest", "python").' },
        args: { type: 'array', items: { type: 'string' }, description: 'Arguments passed to the command.' },
        name: { type: 'string', description: 'Session/task label in the queue.' },
        ambiente: {
          type: 'string',
          enum: ['auto', 'recomp', 'msvc', 'cargo', 'nenhum'],
          description: 'Automatic toolchain setup (default "auto").',
        },
        peso: { type: 'integer', description: 'Optional legacy weight hint (1-4); concurrency is governed by the 90% CPU/GPU/RAM gate unless `sozinho: true`.' },
        tipo: { type: 'string', description: 'Optional job type (Build, Teste, Jogo, Medição, Outro).' },
        gpu: { type: 'boolean', description: 'Optional hint that the job uses the GPU.' },
        sozinho: { type: 'boolean', description: 'If true (for performance measurements), reserves the queue exclusively (waits for 0 other jobs).' },
        incremental: { type: 'boolean', description: 'Optional: when true, queries agy-engine affected tests for dirty files and narrows node --test / cargo test invocations when safe; falls back to full suite otherwise (default false).' },
        async: { type: 'boolean', description: 'Optional: when true, starts/enqueues the job and returns { running: true, jobId, logPath, statusHint } immediately (<100 ms) for parallel verification via queue_status(jobId).' },
        timeoutSec: { type: 'integer', description: 'Timeout in seconds (default 600).' },
      },
      required: ['cwd', 'command'],
    },
  },
  {
    name: 'game_smoke',
    description:
      'Runs a step script on a hidden, muted psxrecomp (PS1, built with PSX_DEBUG_TOOLS=ON) or PS2Recomp game, through the queue; optionally diffs against a golden PNG, and returns a downscaled preview. PS1 uses a temporary save folder; PS2Recomp uses its real memory card, so do not save in-game there.',
    inputSchema: {
      type: 'object',
      properties: {
        exe: { type: 'string', description: 'Absolute path to the recomp executable.' },
        steps: {
          type: 'array',
          items: { type: 'string' },
          description: 'Steps in order: "esperar 120" (frames) or "esperar 2s"; "apertar start" or "apertar up+cross 6" (frames held; PS1 names: cross circle square triangle l1 r1 l2 r2 l3 r3 start select up down left right; PS2 also takes key:F); "foto screen.png" or "foto --modo hires screen.png".',
        },
        porta: { type: 'integer', description: 'Free TCP port other than 4370 (default 4377).' },
        cwd: { type: 'string', description: 'Optional working directory (defaults to exe folder).' },
        name: { type: 'string', description: 'Queue label.' },
        renderer: { type: 'string', description: 'PS1 only: software, opengl or vulkan.' },
        savesDir: { type: 'string', description: 'PS1 only: saves folder to copy into the isolated run (empty by default).' },
        som: { type: 'boolean', description: 'Enable audio (muted by default).' },
        capturePng: { type: 'string', description: 'Optional capture path (inferred from foto step if omitted).' },
        goldenPng: { type: 'string', description: 'Optional golden image for automatic diff via imagem.py.' },
        diffTol: { type: 'integer', description: 'Per-channel tolerance 0-255 (default 16).' },
        diffLimPct: { type: 'number', description: 'Diff percentage threshold (default 0.1).' },
        previewMax: { type: 'integer', description: 'Max preview edge length (default 1000).' },
        visualQa: { type: 'boolean', description: 'Automatically run agy-vision verify-visual on captured PNG screenshots (default true; fail-open if binary absent).' },
        visualQaProfile: { type: 'string', description: 'Optional agy-vision profile for auto verification (default "auto").' },
        timeoutSec: { type: 'integer', description: 'Timeout in seconds (default 180).' },
      },
      required: ['exe', 'steps'],
    },
  },
  {
    name: 'perf_run',
    description:
      'Runs performance measurement exclusively (`-Sozinho` / `Medição`) and chains preparo-medicao.ps1 (30s clean CPU/GPU window + power plan + max GPU) + medir.py, returning median, noise, and Mann-Whitney verdict in JSON.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Absolute working directory (required).' },
        name: { type: 'string', description: 'Measurement label in the queue.' },
        cmdA: { type: 'string', description: 'Baseline command A for alternating ABAB comparison.' },
        cmdB: { type: 'string', description: 'Candidate command B for alternating ABAB comparison.' },
        command: { type: 'array', items: { type: 'string' }, description: 'Alternative to cmdA/cmdB: single command array.' },
        regex: { type: 'string', description: 'Optional regex to extract numeric metric from output.' },
        pegar: { type: 'string', enum: ['ultimo', 'media', 'mediana'], description: 'Regex aggregator (default "ultimo").' },
        maiorMelhor: { type: 'boolean', description: 'If true (e.g., FPS), higher values are better.' },
        n: { type: 'integer', description: 'Number of measured runs (default 10).' },
        aquecer: { type: 'integer', description: 'Warmup runs discarded (default 1).' },
        janelaSegundos: { type: 'integer', description: 'Clean CPU/GPU window in seconds (default 30).' },
        jsonPath: { type: 'string', description: 'Optional path to save medir.py JSON output.' },
        skipPreflight: { type: 'boolean', description: 'For smoke/selftest only; false (default) enforces preparo-medicao.ps1.' },
        timeoutSec: { type: 'integer', description: 'Total timeout in seconds (default 1800).' },
      },
      required: ['cwd'],
    },
  },
];

async function runLogged(name, args, signalOrOpts) {
  const runtimeOpts = signalOrOpts && typeof signalOrOpts === 'object' && 'signal' in signalOrOpts
    ? signalOrOpts
    : { signal: signalOrOpts };
  const started = Date.now();
  const entry = { module: 'lab', action: name, title: `lab · ${name}` };
  try {
    const data = await RUNNERS[name](args, runtimeOpts);
    logActivity({
      ...entry,
      status: data?.ok === false ? 'error' : 'ok',
      detail: summarizeLabActivity(name, args, data),
      durationMs: Date.now() - started,
    });
    return data;
  } catch (err) {
    logActivity({ ...entry, status: 'error', detail: String(err?.message || err), durationMs: Date.now() - started });
    throw err;
  }
}

async function resultOrJobId(job, { immediate = false } = {}) {
  if (immediate) {
    jobs.set(job.id, job);
    pruneFinishedJobs();
    return {
      running: true,
      jobId: job.id,
      logPath: job.logPath || null,
      statusHint: 'Call queue_status(jobId)',
      tool: job.name,
      elapsedSec: 0,
      next: resolveLanguage() === 'en'
        ? `Started in background. Do not start it again: call queue_status with jobId "${job.id}".`
        : `Iniciado em background. Não inicie de novo: chame queue_status com jobId "${job.id}".`,
    };
  }
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, REPLY_MS, null);
  });
  try {
    const data = await Promise.race([job.promise, late]);
    if (data) return data;
  } finally {
    clearTimeout(timer);
  }
  jobs.set(job.id, job);
  pruneFinishedJobs();
  return {
    running: true,
    jobId: job.id,
    ...(job.logPath ? { logPath: job.logPath } : {}),
    statusHint: 'Call queue_status(jobId)',
    tool: job.name,
    elapsedSec: Math.round((Date.now() - job.started) / 1000),
    next: resolveLanguage() === 'en'
      ? `Still running or waiting in the queue. Do not start it again: call queue_status with jobId "${job.id}".`
      : `Ainda rodando ou esperando na fila. Não inicie de novo: chame queue_status com jobId "${job.id}".`,
  };
}

async function callTool(name, args, ctrl) {
  pruneFinishedJobs();
  if (Object.hasOwn(RUNNERS, name)) {
    const id = crypto.randomUUID().slice(0, 8);
    const preLogPath = name === 'build_and_test'
      ? path.join(os.tmpdir(), 'recomp-lab-logs', `build-${id}.log`)
      : null;
    const job = { id, name, ctrl, promise: null, started: Date.now(), finishedAt: 0, logPath: preLogPath };
    activeJobs.add(job);
    job.promise = runLogged(name, args, { signal: ctrl.signal, logPath: preLogPath }).finally(() => {
      job.finishedAt = Date.now();
      activeJobs.delete(job);
      pruneFinishedJobs();
    });
    job.promise.catch(() => {}); // a job may fail while no call is waiting for it; queue_status reports it later
    return resultOrJobId(job, { immediate: name === 'build_and_test' && Boolean(args?.async) });
  }
  if (name !== 'queue_status') throw new Error(`Unknown tool: ${name}`);
  if (args.jobId) {
    const job = jobs.get(String(args.jobId));
    if (!job) throw new Error(`Unknown jobId: ${args.jobId} (jobs end when the server restarts or expire after completion).`);
    // Stop in the app cancels this wait, not the original call: it must still stop the job.
    ctrl.signal.addEventListener('abort', () => job.ctrl.abort(), { once: true });
    return resultOrJobId(job);
  }
  const data = queueStatus(args);
  if (data.cpuPct === null || data.gpuPct === null) {
    const fresh = await sampleSystemMetricsAsync({ cacheTtlMs: 2000 }).catch(() => null);
    if (fresh) {
      data.cpuPct = fresh.cpuPct ?? data.cpuPct;
      data.gpuPct = fresh.gpuPct ?? data.gpuPct;
      data.ramPct = fresh.ramPct ?? data.ramPct;
      data.freeRamMb = fresh.freeRamMb ?? data.freeRamMb;
      data.totalRamMb = fresh.totalRamMb ?? data.totalRamMb;
      data.resourceOverloaded = isResourceOverloaded(
        { cpuPct: data.cpuPct, gpuPct: data.gpuPct, ramPct: data.ramPct },
        data.thresholds || resolveResourceThresholds(),
      );
    }
  }
  logActivity({ module: 'lab', action: name, status: 'ok', title: `lab · ${name}`, detail: summarizeLabActivity(name, args, data) });
  return data;
}

function writeResponse(id, result, error) {
  if (id === undefined || id === null) return;
  const msg = error
    ? { jsonrpc: '2.0', id, error: { code: -32000, message: String(error.message || error) } }
    : { jsonrpc: '2.0', id, result };
  process.stdout.write(JSON.stringify(msg) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const inflightControllers = new Map();
let stdinClosed = false;
let shuttingDown = false;
let exiting = false;

function flushStdoutAndExit(code = 0) {
  if (exiting) return;
  exiting = true;
  try {
    rl.close();
  } catch {
    // ignore
  }
  shutdownEngineClient();
  const finish = () => process.exit(code);
  if (process.stdout.destroyed || process.stdout.writableEnded) {
    finish();
    return;
  }
  const failsafe = setTimeout(finish, 2500);
  failsafe.unref();
  const endStream = () => {
    if (process.stdout.isTTY) {
      finish();
      return;
    }
    try {
      process.stdout.once('finish', finish);
      process.stdout.once('close', finish);
      process.stdout.end();
    } catch {
      finish();
    }
  };
  if (process.stdout.writableNeedDrain || process.stdout.writableLength > 0) {
    process.stdout.once('drain', endStream);
  } else {
    endStream();
  }
}

async function drainAndExit({ abortRequests = false, flushStdout = true, timeoutMs = 3500 } = {}) {
  if (shuttingDown) return;
  shuttingDown = true;

  for (const job of activeJobs) {
    try {
      job.ctrl.abort();
    } catch {
      // ignore
    }
  }
  for (const job of jobs.values()) {
    try {
      job.ctrl.abort();
    } catch {
      // ignore
    }
  }
  if (abortRequests) {
    for (const ctrl of inflightControllers.values()) {
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    }
    inflightControllers.clear();
  }

  const pending = [
    ...activeLinePromises,
    ...Array.from(activeJobs, (j) => j.promise).filter(Boolean),
  ];
  if (pending.length > 0) {
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    });
    await Promise.race([Promise.allSettled(pending), timeout]);
    clearTimeout(timer);
  }

  if (flushStdout) {
    flushStdoutAndExit(0);
  } else {
    shutdownEngineClient();
    process.exit(0);
  }
}

rl.on('close', () => {
  stdinClosed = true;
  void drainAndExit({ abortRequests: false, flushStdout: true, timeoutMs: 3500 });
});
process.stdin.on('end', () => {
  stdinClosed = true;
});
process.stdout.on('error', () => {
  void drainAndExit({ abortRequests: true, flushStdout: false, timeoutMs: 2500 });
});
process.on('SIGINT', () => {
  void drainAndExit({ abortRequests: true, flushStdout: false, timeoutMs: 3000 });
});
process.on('SIGTERM', () => {
  void drainAndExit({ abortRequests: true, flushStdout: false, timeoutMs: 3000 });
});
if (process.platform !== 'win32') {
  process.on('SIGHUP', () => {
    void drainAndExit({ abortRequests: true, flushStdout: false, timeoutMs: 3000 });
  });
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  const lineTask = (async () => {
    const { id, method, params } = req;
    try {
      if (method === 'initialize') {
        writeResponse(id, {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'recomp-lab', version: '2.1.0' },
        });
      } else if (method === 'notifications/initialized') {
        // no-op
      } else if (method === 'notifications/cancelled') {
        const targetId = params?.requestId;
        if (targetId !== undefined && inflightControllers.has(targetId)) {
          inflightControllers.get(targetId).abort();
        }
      } else if (method === 'ping') {
        writeResponse(id, {});
      } else if (method === 'tools/list') {
        writeResponse(id, { tools: TOOLS });
      } else if (method === 'tools/call') {
        const name = params?.name;
        const args = params?.arguments || {};
        const ctrl = new AbortController();
        if (id !== undefined && id !== null) inflightControllers.set(id, ctrl);
        let data;
        try {
          data = await callTool(name, args, ctrl);
        } finally {
          inflightControllers.delete(id);
        }

        writeResponse(id, {
          content: [{ type: 'text', text: JSON.stringify(data) }],
        });
      } else {
        writeResponse(id, null, new Error(`Unsupported method: ${method}`));
      }
    } catch (err) {
      writeResponse(id, null, err);
    }
  })().finally(() => {
    activeLinePromises.delete(lineTask);
    if (stdinClosed && !shuttingDown && activeLinePromises.size === 0 && activeJobs.size === 0) {
      flushStdoutAndExit(0);
    }
  });
  activeLinePromises.add(lineTask);
});

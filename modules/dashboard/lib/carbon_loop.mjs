import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { getToolkitDataDir, redactSecrets } from '../../shared/activity.mjs';
import { stripBom, writeJsonAtomic } from '../../shared/settings.mjs';

const execFileAsync = promisify(execFile);

const VALID_CONTROLS = new Set(['pause', 'resume', 'stop', 'clear', 'start_server', 'stop_server']);
const ACTIVE_STATUSES = new Set(['executing', 'awaiting_review', 'changes_requested', 'paused', 'planned']);
const TERMINAL_STATUSES = new Set(['approved', 'stopped', 'failed']);

let startInFlight = null;

export function getCarbonLoopDir() {
  if (process.env.AGY_ORCHESTRATOR_DATA_DIR) {
    return path.resolve(process.env.AGY_ORCHESTRATOR_DATA_DIR);
  }
  return path.join(getToolkitDataDir(), 'carbon-loop');
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(stripBom(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return fallback;
  }
}

function readStateStrictForWrite(statePath) {
  if (!fs.existsSync(statePath)) {
    return { version: 1, updatedAt: new Date().toISOString(), cycles: [] };
  }
  const parsed = JSON.parse(stripBom(fs.readFileSync(statePath, 'utf8')));
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.cycles)) {
    throw new Error('Corrupted Carbon Loop state.json (expected object with cycles array).');
  }
  return parsed;
}

function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function resolveOrchestratorDir(dir, serverInfo) {
  const cfg = readJsonSafe(path.join(dir, 'config.json'), {});
  const candidates = [
    process.env.AGY_ORCHESTRATOR_DIR,
    cfg?.orchestratorDir,
    serverInfo?.orchestratorDir,
    'C:\\src\\Agy-gemini-orchestrator',
  ].filter(Boolean);
  for (const c of candidates) {
    const resolved = path.resolve(String(c));
    if (fs.existsSync(path.join(resolved, 'src', 'cli.mjs'))) {
      return resolved;
    }
  }
  return null;
}

async function detectTailscalePublicUrl() {
  const candidates =
    process.platform === 'win32'
      ? ['tailscale', 'C:\\Program Files\\Tailscale\\tailscale.exe']
      : ['tailscale'];
  for (const bin of candidates) {
    try {
      if (bin.includes('\\') && !fs.existsSync(bin)) continue;
      const { stdout } = await execFileAsync(bin, ['status', '--json'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 2500,
      });
      const parsed = JSON.parse(stdout);
      const dns = String(parsed?.Self?.DNSName || '').replace(/\.+$/, '').trim();
      if (dns) return `https://${dns}`;
    } catch {
      // try next candidate
    }
  }
  return '';
}

async function resolvePublicUrl(dir, serverInfo) {
  const cfg = readJsonSafe(path.join(dir, 'config.json'), {});
  const explicit =
    process.env.AGY_ORCHESTRATOR_PUBLIC_URL ||
    cfg?.publicUrl ||
    serverInfo?.publicUrl ||
    '';
  if (explicit) return String(explicit).replace(/\/+$/, '');
  return detectTailscalePublicUrl();
}

async function probeOrchestratorHealth(host, port, timeoutMs = 450) {
  const p = Number(port);
  if (!Number.isInteger(p) || p <= 0 || p > 65535) return false;
  const h = host === 'localhost' || host === '127.0.0.1' ? host : '127.0.0.1';
  try {
    const res = await fetch(`http://${h}:${p}/healthz`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data?.ok && data?.service === 'agy-gemini-orchestrator');
  } catch {
    return false;
  }
}

async function waitForServerOnline(timeoutMs = 9000, earlyAbort = () => null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const abortReason = earlyAbort();
    if (abortReason) return { aborted: abortReason, snap: null };
    const snap = await getCarbonLoopSnapshot();
    if (snap.server.online) return { aborted: null, snap };
    await new Promise((r) => setTimeout(r, 150));
  }
  return { aborted: null, snap: await getCarbonLoopSnapshot() };
}

async function startCarbonServerImpl(dir) {
  const before = await getCarbonLoopSnapshot();
  if (before.server.online) {
    return { ok: true, control: 'start_server', alreadyOnline: true, serverOnline: true };
  }
  const serverInfo = readJsonSafe(path.join(dir, 'server.json'), null);
  const orchDir = resolveOrchestratorDir(dir, serverInfo);
  if (!orchDir) {
    throw new Error('Agy-gemini-orchestrator not found (configure orchestratorDir in carbon-loop/config.json).');
  }

  const cliPath = path.join(orchDir, 'src', 'cli.mjs');
  const publicUrl = await resolvePublicUrl(dir, serverInfo);
  const args = [cliPath, 'serve'];
  if (publicUrl) args.push('--public-url', publicUrl);

  fs.mkdirSync(dir, { recursive: true });
  const logPath = path.join(dir, 'server.log');
  const logFd = fs.openSync(logPath, 'w');
  let childExited = null;
  let child;
  try {
    child = spawn(process.execPath, args, {
      cwd: orchDir,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd],
      env: { ...process.env },
    });
    child.on('error', (err) => {
      childExited = `spawn error: ${err?.message || err}`;
    });
    child.on('exit', (code, sig) => {
      childExited = `exited (${sig || `code ${code}`})`;
    });
    child.unref();
  } finally {
    fs.closeSync(logFd);
  }

  const { aborted, snap: after } = await waitForServerOnline(9000, () => childExited);
  if (aborted || !after?.server?.online) {
    let tail = '';
    try {
      tail = fs.readFileSync(logPath, 'utf8').trim().slice(-300);
    } catch {
      // ignore
    }
    const reason = [aborted, tail].filter(Boolean).join(' — ');
    throw new Error(`Carbon server failed to start${reason ? `: ${reason}` : '.'}`);
  }
  return {
    ok: true,
    control: 'start_server',
    serverOnline: true,
    pid: after.server.pid,
    pairingCode: after.server.pairingCode,
    execBackend: after.server.execBackend,
  };
}

function startCarbonServer(dir) {
  if (!startInFlight) {
    startInFlight = startCarbonServerImpl(dir).finally(() => {
      startInFlight = null;
    });
  }
  return startInFlight;
}

async function stopCarbonServer(dir) {
  const snap = await getCarbonLoopSnapshot();
  const serverPath = path.join(dir, 'server.json');
  if (!snap.server.online || !snap.server.pid) {
    try {
      fs.rmSync(serverPath, { force: true });
    } catch {
      // ignore
    }
    return { ok: true, control: 'stop_server', alreadyOffline: true, serverOnline: false };
  }

  const pid = snap.server.pid;
  const verified = await probeOrchestratorHealth(snap.server.host, snap.server.port, 1500);
  if (!verified) {
    throw new Error(`Refusing to stop PID ${pid}: /healthz did not confirm agy-gemini-orchestrator.`);
  }

  if (process.platform === 'win32') {
    try {
      await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 4000,
      });
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (err) {
        if (err?.code !== 'ESRCH') throw err;
      }
    }
  } else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch (err) {
      if (err?.code !== 'ESRCH') throw err;
    }
    const deadline = Date.now() + 3800;
    while (Date.now() < deadline && isProcessAlive(pid)) {
      await new Promise((r) => setTimeout(r, 120));
    }
    if (isProcessAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
  }

  try {
    fs.rmSync(serverPath, { force: true });
  } catch {
    // ignore
  }
  return { ok: true, control: 'stop_server', stoppedPid: pid, serverOnline: false };
}

function sanitizeRound(r) {
  return {
    iteration: Number(r?.iteration) || 0,
    kind: String(r?.kind || 'implement'),
    model: String(r?.model || ''),
    status: String(r?.status || 'running'),
    startedAt: r?.startedAt || null,
    finishedAt: r?.finishedAt || null,
    durationMs: Number.isFinite(r?.durationMs) ? r.durationMs : null,
    liveSteps: Array.isArray(r?.liveSteps)
      ? r.liveSteps.slice(-8).map((s) => redactSecrets(String(s)).slice(0, 160))
      : [],
    response: redactSecrets(String(r?.response || '')).slice(0, 1600),
    diffStat: redactSecrets(String(r?.diffStat || '')).slice(0, 800),
    diffPreview: redactSecrets(String(r?.diffPreview || '')).slice(0, 3200),
    error: r?.error ? redactSecrets(String(r.error)).slice(0, 400) : null,
    review: r?.review
      ? {
          verdict: String(r.review.verdict || ''),
          summary: redactSecrets(String(r.review.summary || '')).slice(0, 800),
          feedback: redactSecrets(String(r.review.feedback || '')).slice(0, 1600),
          reviewedAt: r.review.reviewedAt || null,
        }
      : null,
  };
}

function sanitizeCycle(c) {
  const rounds = Array.isArray(c?.rounds) ? c.rounds.map(sanitizeRound) : [];
  return {
    id: String(c?.id || ''),
    title: redactSecrets(String(c?.title || 'Carbon Task')).slice(0, 120),
    repo: String(c?.repo || ''),
    repoName: String(c?.repoName || (c?.repo ? path.basename(c.repo) : '')),
    executorModel: String(c?.executorModel || ''),
    status: String(c?.status || 'planned'),
    iteration: Number(c?.iteration) || 0,
    maxIterations: Number(c?.maxIterations) || 3,
    conversationId: c?.conversationId ? String(c.conversationId) : null,
    plan: redactSecrets(String(c?.plan || '')).slice(0, 2400),
    acceptanceCriteria: Array.isArray(c?.acceptanceCriteria)
      ? c.acceptanceCriteria.slice(0, 10).map((x) => redactSecrets(String(x)).slice(0, 200))
      : [],
    carbonNotes: redactSecrets(String(c?.carbonNotes || '')).slice(0, 800),
    rounds,
    createdAt: c?.createdAt || null,
    updatedAt: c?.updatedAt || null,
  };
}

export async function getCarbonLoopSnapshot() {
  const dir = getCarbonLoopDir();
  const serverInfo = readJsonSafe(path.join(dir, 'server.json'), null);
  const state = readJsonSafe(path.join(dir, 'state.json'), null);

  const staleThresholdMs = 45_000;
  const updatedMs = Date.parse(serverInfo?.updatedAt || '');
  const freshHeartbeat = Number.isFinite(updatedMs) && Date.now() - updatedMs < staleThresholdMs;
  const pidNum = Number(serverInfo?.pid);
  const pidOk = Number.isInteger(pidNum) && pidNum > 0 ? isProcessAlive(pidNum) : false;
  const healthOk =
    Boolean(serverInfo && freshHeartbeat && pidOk) &&
    (await probeOrchestratorHealth(serverInfo?.host || '127.0.0.1', serverInfo?.port || 4877));
  const online = Boolean(serverInfo && freshHeartbeat && pidOk && healthOk);

  const localUrl = serverInfo?.port
    ? `http://${serverInfo.host || '127.0.0.1'}:${serverInfo.port}`
    : '';
  const mcpUrl = serverInfo?.publicUrl
    ? `${String(serverInfo.publicUrl).replace(/\/+$/, '')}/mcp`
    : localUrl
      ? `${localUrl}/mcp`
      : '';

  const cycles = Array.isArray(state?.cycles) ? state.cycles.slice(0, 12).map(sanitizeCycle) : [];
  const activeCycle = cycles.find((c) => ACTIVE_STATUSES.has(c.status)) || cycles[0] || null;
  const canStart = Boolean(resolveOrchestratorDir(dir, serverInfo));

  return {
    dataDir: dir,
    server: {
      online,
      canStart,
      execBackend: online ? String(serverInfo?.execBackend || '') : '',
      pid: online ? pidNum || null : null,
      host: serverInfo?.host || '127.0.0.1',
      port: serverInfo?.port || 4877,
      publicUrl: serverInfo?.publicUrl || '',
      mcpUrl,
      pairingCode: online ? String(serverInfo?.pairingCode || '') : '',
      allowedReposCount: Array.isArray(serverInfo?.allowedRepos) ? serverInfo.allowedRepos.length : 0,
      noAuth: Boolean(serverInfo?.noAuth),
    },
    activeCycle,
    cycles,
    activeCount: cycles.filter((c) => ACTIVE_STATUSES.has(c.status)).length,
  };
}

export async function controlCarbonLoop(control, cycleId = '') {
  const action = String(control || '').trim().toLowerCase();
  if (!VALID_CONTROLS.has(action)) {
    throw new Error(`Invalid Carbon Loop control: ${control}`);
  }

  const dir = getCarbonLoopDir();
  if (action === 'start_server') return startCarbonServer(dir);
  if (action === 'stop_server') return stopCarbonServer(dir);

  const targetId = String(cycleId || '').trim();
  if (action !== 'clear' && !targetId) {
    throw new Error('cycleId is required for pause/resume/stop.');
  }

  fs.mkdirSync(dir, { recursive: true });
  const statePath = path.join(dir, 'state.json');
  const controlsDir = path.join(dir, 'controls');
  const snap = await getCarbonLoopSnapshot();

  // When server is online, enqueue an atomic per-command file so the server applies it without TOCTOU races
  if (snap.server.online) {
    fs.mkdirSync(controlsDir, { recursive: true });
    const fname = `${Date.now()}-${process.pid}-${crypto.randomBytes(4).toString('hex')}.json`;
    writeJsonAtomic(path.join(controlsDir, fname), {
      cycleId: action === 'clear' ? '' : targetId,
      action,
      ts: new Date().toISOString(),
    });
    return { ok: true, control: action, cycleId: targetId || undefined, serverOnline: true, queued: true };
  }

  // Offline fallback: strict parse + atomic update of state.json without leaving stale queue commands
  const state = readStateStrictForWrite(statePath);
  if (action === 'clear') {
    const kept = state.cycles.filter((c) => !TERMINAL_STATUSES.has(c.status));
    writeJsonAtomic(statePath, {
      ...state,
      updatedAt: new Date().toISOString(),
      cycles: kept,
    });
    return { ok: true, control: 'clear', serverOnline: false, remaining: kept.length };
  }

  const c = state.cycles.find((x) => x.id === targetId);
  if (!c) {
    throw new Error(`Cycle not found: ${targetId}`);
  }
  if (action === 'pause') {
    if (!TERMINAL_STATUSES.has(c.status)) c.status = 'paused';
  } else if (action === 'stop') {
    c.status = 'stopped';
  } else if (action === 'resume' && c.status === 'paused') {
    const latest = Array.isArray(c.rounds) && c.rounds.length ? c.rounds[c.rounds.length - 1] : null;
    if (latest?.review?.verdict === 'changes_requested') {
      if ((Number(c.iteration) || 0) >= (Number(c.maxIterations) || 3)) {
        throw new Error(`Reached maxIterations (${c.maxIterations || 3}); start a new cycle to continue.`);
      }
      c.status = 'changes_requested';
    } else if (latest?.status === 'failed') {
      c.status = 'failed';
    } else {
      c.status = latest ? 'awaiting_review' : 'planned';
    }
  }
  c.updatedAt = new Date().toISOString();
  state.updatedAt = c.updatedAt;
  writeJsonAtomic(statePath, state);
  return { ok: true, control: action, cycleId: targetId, serverOnline: false, status: c.status };
}

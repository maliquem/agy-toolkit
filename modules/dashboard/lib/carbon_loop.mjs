import fs from 'node:fs';
import path from 'node:path';
import { getToolkitDataDir, redactSecrets } from '../../shared/activity.mjs';
import { writeJsonAtomic } from '../../shared/settings.mjs';

const VALID_CONTROLS = new Set(['pause', 'resume', 'stop', 'clear']);

export function getCarbonLoopDir() {
  if (process.env.AGY_ORCHESTRATOR_DATA_DIR) {
    return path.resolve(process.env.AGY_ORCHESTRATOR_DATA_DIR);
  }
  return path.join(getToolkitDataDir(), 'carbon-loop');
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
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

export function getCarbonLoopSnapshot() {
  const dir = getCarbonLoopDir();
  const serverInfo = readJsonSafe(path.join(dir, 'server.json'), null);
  const state = readJsonSafe(path.join(dir, 'state.json'), null);

  const staleThresholdMs = 45_000;
  const updatedMs = Date.parse(serverInfo?.updatedAt || '');
  const freshHeartbeat = Number.isFinite(updatedMs) && Date.now() - updatedMs < staleThresholdMs;
  const online = Boolean(serverInfo && (isProcessAlive(serverInfo.pid) || freshHeartbeat));

  const localUrl = serverInfo?.port
    ? `http://${serverInfo.host || '127.0.0.1'}:${serverInfo.port}`
    : '';
  const mcpUrl = serverInfo?.publicUrl
    ? `${String(serverInfo.publicUrl).replace(/\/+$/, '')}/mcp`
    : localUrl
      ? `${localUrl}/mcp`
      : '';

  const cycles = Array.isArray(state?.cycles) ? state.cycles.slice(0, 12).map(sanitizeCycle) : [];
  const activeCycle =
    cycles.find((c) => ['executing', 'awaiting_review', 'changes_requested', 'paused', 'planned'].includes(c.status)) ||
    cycles[0] ||
    null;

  return {
    dataDir: dir,
    server: {
      online,
      pid: online ? serverInfo?.pid || null : null,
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
    activeCount: cycles.filter((c) => ['executing', 'awaiting_review', 'changes_requested', 'paused'].includes(c.status)).length,
  };
}

export function controlCarbonLoop(control, cycleId = '') {
  const action = String(control || '').trim().toLowerCase();
  if (!VALID_CONTROLS.has(action)) {
    throw new Error(`Invalid Carbon Loop control: ${control}`);
  }

  const dir = getCarbonLoopDir();
  fs.mkdirSync(dir, { recursive: true });
  const statePath = path.join(dir, 'state.json');
  const controlPath = path.join(dir, 'control.json');

  if (action === 'clear') {
    const state = readJsonSafe(statePath, { version: 1, updatedAt: new Date().toISOString(), cycles: [] });
    const kept = Array.isArray(state.cycles)
      ? state.cycles.filter((c) => c.status === 'executing')
      : [];
    writeJsonAtomic(statePath, {
      version: 1,
      updatedAt: new Date().toISOString(),
      cycles: kept,
    });
    return { ok: true, control: 'clear', remaining: kept.length };
  }

  const targetId = String(cycleId || '').trim();
  if (!targetId) {
    throw new Error('cycleId is required for pause/resume/stop.');
  }

  const existingCtrl = readJsonSafe(controlPath, { updatedAt: '', commands: [] });
  const commands = Array.isArray(existingCtrl.commands) ? existingCtrl.commands.slice(-20) : [];
  commands.push({ cycleId: targetId, action, ts: new Date().toISOString() });
  writeJsonAtomic(controlPath, { updatedAt: new Date().toISOString(), commands });

  // If orchestrator server is offline, reflect pause/resume/stop directly in state.json
  const snap = getCarbonLoopSnapshot();
  if (!snap.server.online) {
    const state = readJsonSafe(statePath, null);
    if (state && Array.isArray(state.cycles)) {
      const c = state.cycles.find((x) => x.id === targetId);
      if (c) {
        if (action === 'pause') c.status = 'paused';
        else if (action === 'stop') c.status = 'stopped';
        else if (action === 'resume' && c.status === 'paused') {
          c.status = c.rounds?.length ? 'awaiting_review' : 'planned';
        }
        c.updatedAt = new Date().toISOString();
        state.updatedAt = c.updatedAt;
        writeJsonAtomic(statePath, state);
      }
    }
  }

  return { ok: true, control: action, cycleId: targetId, serverOnline: snap.server.online };
}

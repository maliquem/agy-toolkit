import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');
const WORKER_SCRIPT = path.join(__dirname, 'agy-engine-worker.mjs');

const HEADER_BYTES = 64;
const MAX_SAB_PAYLOAD = 4 * 1024 * 1024;
const STATE_IDLE = 0;
const STATE_REQ_PENDING = 1;
const STATE_RESP_OK = 2;
const STATE_RESP_ERR = 3;
const STATE_RESP_OVERFLOW_FILE = 4;

let cachedBin = null;
let activeWorker = null;
let activeBinPath = '';
let activeSab = null;
let activeHeader = null;
let activePayloadView = null;
let nextReqId = 1;

function isDisabledByEnv() {
  const v = String(process.env.AGY_ENGINE_DISABLE || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

/**
 * Discovers `agy-engine.exe` (or `agy-engine`), respecting `AGY_ENGINE_DISABLE=1`,
 * `AGY_ENGINE_BIN`, and picking the newest binary by `mtimeMs` among standard install
 * and plugin build locations.
 */
export function resolveAgyEngineBin({ bypassCache = false } = {}) {
  if (isDisabledByEnv()) return '';

  const envBin = String(process.env.AGY_ENGINE_BIN || '').trim();
  if (envBin) {
    try {
      if (fs.statSync(envBin).isFile()) return envBin;
    } catch {
      return '';
    }
    return '';
  }

  if (!bypassCache && cachedBin !== null) {
    if (!cachedBin || fs.existsSync(cachedBin)) return cachedBin;
  }

  const exeName = process.platform === 'win32' ? 'agy-engine.exe' : 'agy-engine';
  const candidates = [
    path.join(PLUGIN_ROOT, 'native', 'agy-engine', 'target', 'release', exeName),
    path.join(PLUGIN_ROOT, 'native', 'agy-engine', 'target', 'x86_64-pc-windows-gnullvm', 'release', exeName),
  ];

  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      path.join(localApp, 'Programs', 'agy-engine', exeName),
      path.join(os.homedir(), '.cargo', 'bin', exeName),
    );
  } else {
    candidates.push(
      path.join(os.homedir(), '.local', 'bin', exeName),
      path.join(os.homedir(), '.cargo', 'bin', exeName),
      `/usr/local/bin/${exeName}`,
    );
  }

  let bestCand = '';
  let bestMtimeMs = -1;
  for (const cand of candidates) {
    if (!cand) continue;
    try {
      const st = fs.statSync(cand);
      if (st.isFile() && st.mtimeMs > bestMtimeMs) {
        bestMtimeMs = st.mtimeMs;
        bestCand = cand;
      }
    } catch {
      // candidate absent
    }
  }

  cachedBin = bestCand;
  return bestCand;
}

export function isAgyEngineAvailable({ bypassCache = false } = {}) {
  return Boolean(resolveAgyEngineBin({ bypassCache }));
}

export function isEngineWorkerActive() {
  return Boolean(activeWorker && activeHeader);
}

export function shutdownEngineClient() {
  if (activeWorker) {
    const w = activeWorker;
    const childPid = activeHeader ? Atomics.load(activeHeader, 6) : 0;
    if (activeHeader) Atomics.store(activeHeader, 6, 0);
    activeWorker = null;
    activeBinPath = '';
    activeSab = null;
    activeHeader = null;
    activePayloadView = null;
    try {
      w.postMessage('shutdown');
    } catch {
      // ignore
    }
    try {
      w.terminate();
    } catch {
      // ignore
    }
    if (childPid > 0) {
      try {
        process.kill(childPid);
      } catch {
        // already exited cleanly
      }
    }
  }
}

let exitHookRegistered = false;

function registerExitHook() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once('beforeExit', () => {
    shutdownEngineClient();
  });
}

function ensureWorker(binPath) {
  if (activeWorker && activeBinPath === binPath && activeHeader) {
    return;
  }
  shutdownEngineClient();
  registerExitHook();

  const sab = new SharedArrayBuffer(HEADER_BYTES + MAX_SAB_PAYLOAD);
  const header = new Int32Array(sab, 0, 16);
  const payloadView = new Uint8Array(sab, HEADER_BYTES);

  const worker = new Worker(WORKER_SCRIPT, {
    workerData: { binPath, sab },
    execArgv: [],
  });
  // Unref immediately so short CLI hooks and `node --test` exit cleanly without hanging
  worker.unref();

  worker.on('exit', () => {
    if (activeWorker === worker) {
      activeWorker = null;
      activeBinPath = '';
      activeSab = null;
      activeHeader = null;
      activePayloadView = null;
    }
  });
  worker.on('error', () => {
    if (activeWorker === worker) {
      shutdownEngineClient();
    }
  });

  // Wait briefly for worker thread boot (typically < 15ms once per Node process)
  if (Atomics.load(header, 5) === 0) {
    Atomics.wait(header, 5, 0, 5_000);
  }
  if (Atomics.load(header, 5) !== 1) {
    try {
      worker.terminate();
    } catch {
      // ignore
    }
    const err = new Error('agy-engine worker failed to initialize within 5000ms.');
    err.isEngineTransportError = true;
    throw err;
  }

  activeWorker = worker;
  activeBinPath = binPath;
  activeSab = sab;
  activeHeader = header;
  activePayloadView = payloadView;
}

function dispatchOnce(binPath, op, params, timeoutMs) {
  ensureWorker(binPath);

  const reqId = nextReqId++;
  const reqStr = JSON.stringify({ id: reqId, op, params: params ?? {} });
  const reqBytes = Buffer.from(reqStr, 'utf8');

  if (reqBytes.length <= MAX_SAB_PAYLOAD) {
    activePayloadView.set(reqBytes, 0);
    Atomics.store(activeHeader, 3, reqBytes.length);
    Atomics.store(activeHeader, 4, 0);
  } else {
    const tmpReq = path.join(os.tmpdir(), `agy-engine-req-${process.pid}-${crypto.randomUUID().slice(0, 8)}.json`);
    fs.writeFileSync(tmpReq, reqBytes);
    const pBytes = Buffer.from(tmpReq, 'utf8');
    activePayloadView.set(pBytes, 0);
    Atomics.store(activeHeader, 3, pBytes.length);
    Atomics.store(activeHeader, 4, 1);
  }

  Atomics.store(activeHeader, 1, reqId);
  Atomics.store(activeHeader, 0, STATE_REQ_PENDING);
  activeWorker.postMessage({ reqId });

  const waitRes = Atomics.wait(activeHeader, 0, STATE_REQ_PENDING, timeoutMs);
  if (waitRes === 'timed-out') {
    shutdownEngineClient();
    const err = new Error(`agy-engine timeout (${timeoutMs}ms) em \`${op}\`.`);
    err.isEngineTransportError = true;
    throw err;
  }

  const state = Atomics.load(activeHeader, 0);
  const respLen = Atomics.load(activeHeader, 2);
  let rawBytes;

  if (state === STATE_RESP_OVERFLOW_FILE) {
    const tmpRespPath = Buffer.from(activePayloadView.subarray(0, respLen)).toString('utf8');
    try {
      rawBytes = fs.readFileSync(tmpRespPath);
    } finally {
      try {
        fs.rmSync(tmpRespPath, { force: true });
      } catch {
        // ignore
      }
    }
  } else {
    rawBytes = Buffer.from(activePayloadView.subarray(0, respLen));
  }

  Atomics.store(activeHeader, 0, STATE_IDLE);

  if (state === STATE_RESP_ERR) {
    const msg = rawBytes.toString('utf8') || 'agy-engine worker error';
    shutdownEngineClient();
    const err = new Error(msg);
    err.isEngineTransportError = true;
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(rawBytes.toString('utf8'));
  } catch (e) {
    shutdownEngineClient();
    const err = new Error(`agy-engine resposta JSON inválida: ${e.message}`);
    err.isEngineTransportError = true;
    throw err;
  }

  if (parsed.id !== reqId) {
    shutdownEngineClient();
    const err = new Error(`agy-engine dessincronizado (esperado id=${reqId}, recebido id=${parsed.id}).`);
    err.isEngineTransportError = true;
    throw err;
  }

  if (!parsed.ok) {
    const err = new Error(parsed.error || `agy-engine falhou em \`${op}\`.`);
    err.isEngineRpcError = true;
    throw err;
  }

  return parsed.result;
}

/**
 * Synchronous sub-millisecond RPC call to persistent `agy-engine.exe worker`.
 * Auto-restarts once on unexpected worker/child crash.
 */
export function callEngineSync(op, params = {}, timeoutMs = 15_000) {
  const binPath = resolveAgyEngineBin();
  if (!binPath) {
    const err = new Error('agy-engine binary not available');
    err.isEngineUnavailable = true;
    throw err;
  }

  try {
    return dispatchOnce(binPath, op, params, timeoutMs);
  } catch (err) {
    // Auto-restart once on unexpected child/transport crash (never retry on timeout or RPC domain error)
    if (err?.isEngineTransportError && !String(err.message || '').includes('timeout')) {
      return dispatchOnce(binPath, op, params, timeoutMs);
    }
    throw err;
  }
}

/**
 * Safe wrapper for modules with graceful legacy fallback:
 * - `{ used: false }` when agy-engine is disabled or binary missing
 * - `{ used: true, ok: true, result }` on success
 * - `{ used: true, ok: false, error }` on domain error from Rust (should be re-thrown, not masked)
 */
export function tryCallEngineSync(op, params = {}, timeoutMs = 15_000) {
  const binPath = resolveAgyEngineBin();
  if (!binPath) return { used: false };
  try {
    const result = callEngineSync(op, params, timeoutMs);
    return { used: true, ok: true, result };
  } catch (err) {
    if (err?.isEngineRpcError) {
      return { used: true, ok: false, error: err };
    }
    return { used: false, transportError: err };
  }
}

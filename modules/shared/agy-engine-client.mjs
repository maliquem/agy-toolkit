import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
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

const FNV_OFFSET_64 = 0xcbf29ce484222325n;
const FNV_PRIME_64 = 0x0100000001b3n;
const MASK_64 = 0xffffffffffffffffn;
const BIN_HASH_SAMPLE = 4096;
const PIPE_IDLE_CLOSE_MS = 15_000;
const DAEMON_DEFAULT_IDLE_SECS = 900;
const DAEMON_MAX_IDLE_SECS = 86_400;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

/**
 * Lightweight inline CJS Worker that owns persistent `net.createConnection(pipeName)` I/O
 * so the main thread enforces strict `Atomics.wait(..., timeoutMs)` without ever deadlocking
 * on a stalled daemon or blocking short CLI exits (`worker.unref()`).
 */
const PIPE_WORKER_SOURCE = `'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');

const HEADER_BYTES = 64;
const STATE_IDLE = 0;
const STATE_RESP_OK = 2;
const STATE_RESP_ERR = 3;
const STATE_RESP_OVERFLOW_FILE = 4;
const IDLE_CLOSE_MS = ${PIPE_IDLE_CLOSE_MS};

const { sab } = workerData;
const header = new Int32Array(sab, 0, 16);
const payloadView = new Uint8Array(sab, HEADER_BYTES);
const maxPayload = payloadView.byteLength;

let sock = null;
let curPipe = '';
let buf = Buffer.alloc(0);
let inFlight = false;
let idleTimer = null;

function clearIdle() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function armIdle() {
  clearIdle();
  idleTimer = setTimeout(() => {
    if (!inFlight) closeSock();
  }, IDLE_CLOSE_MS);
  idleTimer.unref();
}

function closeSock() {
  clearIdle();
  buf = Buffer.alloc(0);
  if (!sock) return;
  const s = sock;
  sock = null;
  curPipe = '';
  try { s.destroy(); } catch {}
}

function signal(state, data) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data || ''), 'utf8');
  if (bytes.length <= maxPayload) {
    payloadView.set(bytes, 0);
    Atomics.store(header, 2, bytes.length);
    Atomics.store(header, 0, state);
    Atomics.notify(header, 0, 1);
    return;
  }
  const tmpPath = path.join(os.tmpdir(), 'agy-engine-presp-' + process.pid + '-' + crypto.randomUUID().slice(0, 8) + '.json');
  try {
    fs.writeFileSync(tmpPath, bytes);
    const pb = Buffer.from(tmpPath, 'utf8');
    payloadView.set(pb, 0);
    Atomics.store(header, 2, pb.length);
    Atomics.store(header, 0, STATE_RESP_OVERFLOW_FILE);
    Atomics.notify(header, 0, 1);
  } catch (err) {
    const eb = Buffer.from(String(err && err.message || err), 'utf8').subarray(0, maxPayload);
    payloadView.set(eb, 0);
    Atomics.store(header, 2, eb.length);
    Atomics.store(header, 0, STATE_RESP_ERR);
    Atomics.notify(header, 0, 1);
  }
}

function failInFlight(code, msg) {
  if (!inFlight) return;
  inFlight = false;
  closeSock();
  signal(STATE_RESP_ERR, (code || 'ERR') + ':' + (msg || 'pipe error'));
}

function sendFrame(pipeName, frame) {
  clearIdle();
  inFlight = true;
  if (sock && !sock.destroyed && curPipe === pipeName) {
    sock.write(frame, (err) => {
      if (err) failInFlight(err.code || 'WRITE', err.message);
    });
    return;
  }
  closeSock();
  curPipe = pipeName;
  const s = net.createConnection(pipeName);
  sock = s;
  s.on('connect', () => {
    if (sock !== s || !inFlight) return;
    s.write(frame, (err) => {
      if (err) failInFlight(err.code || 'WRITE', err.message);
    });
  });
  s.on('data', (chunk) => {
    if (sock !== s) return;
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    const nl = buf.indexOf(0x0a);
    if (nl !== -1 && inFlight) {
      const line = buf.subarray(0, nl);
      buf = buf.subarray(nl + 1);
      inFlight = false;
      const clean = line.length > 0 && line[line.length - 1] === 0x0d ? line.subarray(0, line.length - 1) : line;
      armIdle();
      signal(STATE_RESP_OK, clean);
    }
  });
  s.on('error', (err) => {
    if (sock !== s) return;
    failInFlight(err.code || 'PIPE', err.message);
  });
  s.on('close', () => {
    if (sock === s) {
      sock = null;
      curPipe = '';
      buf = Buffer.alloc(0);
    }
    if (inFlight) failInFlight('EOF', 'agy-engine pipe closed');
  });
}

parentPort.on('message', (msg) => {
  if (msg === 'shutdown') {
    closeSock();
    process.exit(0);
  }
  if (msg === 'close_pipe') {
    closeSock();
    return;
  }
  try {
    const reqLen = Atomics.load(header, 3);
    const isOverflow = Atomics.load(header, 4) === 1;
    let reqBuf;
    if (isOverflow) {
      const tmpReqPath = Buffer.from(payloadView.subarray(0, reqLen)).toString('utf8');
      try { reqBuf = fs.readFileSync(tmpReqPath); } finally {
        try { fs.rmSync(tmpReqPath, { force: true }); } catch {}
      }
    } else {
      reqBuf = Buffer.from(payloadView.subarray(0, reqLen));
    }
    const frame = Buffer.allocUnsafe(reqBuf.length + 1);
    reqBuf.copy(frame, 0);
    frame[reqBuf.length] = 0x0a;
    sendFrame(msg.pipeName, frame);
  } catch (err) {
    failInFlight('DISPATCH', err && err.message || String(err));
  }
});

parentPort.on('close', () => closeSock());
Atomics.store(header, 0, STATE_IDLE);
Atomics.store(header, 5, 1);
Atomics.notify(header, 5, 1);
`;

let cachedBin = null;
const binHashCache = new Map();

// Persistent Named Pipe Worker transport (Windows fast path: sub-ms warm RPC + hard timeoutMs)
let activePipeWorker = null;
let activePipeSab = null;
let activePipeHeader = null;
let activePipePayloadView = null;
let activePipeBinPath = '';

// Worker-thread child-stdio transport fallback (non-Windows, AGY_ENGINE_NO_DAEMON=1, or restricted pipe env)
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

function isDaemonDisabledByEnv() {
  if (process.platform !== 'win32') return true;
  const v = String(process.env.AGY_ENGINE_NO_DAEMON || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, Math.max(1, ms));
}

export function resolveDaemonIdleSecs(rawVal = process.env.AGY_ENGINE_DAEMON_IDLE_SECS) {
  const n = Number(rawVal);
  if (!Number.isFinite(n) || n < 15) return DAEMON_DEFAULT_IDLE_SECS;
  return Math.min(DAEMON_MAX_IDLE_SECS, Math.trunc(n));
}

/**
 * Fast deterministic 12-hex-char fingerprint of an `agy-engine` binary:
 * FNV-1a 64-bit over `file_len_le_u64` + head 4 KB + tail 4 KB.
 * Matches Rust `protocol::compute_binary_short_hash()` byte-for-byte.
 */
export function computeBinaryShortHash(binPath) {
  if (!binPath) return '000000000000';
  try {
    const st = fs.statSync(binPath);
    const cacheKey = `${binPath}|${st.size}|${Math.trunc(st.mtimeMs)}`;
    const hit = binHashCache.get(cacheKey);
    if (hit) return hit;

    let hash = FNV_OFFSET_64;
    const mixBuf = (buf) => {
      for (let i = 0; i < buf.length; i++) {
        hash ^= BigInt(buf[i]);
        hash = (hash * FNV_PRIME_64) & MASK_64;
      }
    };

    const lenBuf = Buffer.allocUnsafe(8);
    lenBuf.writeBigUInt64LE(BigInt(st.size), 0);
    mixBuf(lenBuf);

    const fd = fs.openSync(binPath, 'r');
    try {
      const headLen = Math.min(st.size, BIN_HASH_SAMPLE);
      if (headLen > 0) {
        const head = Buffer.allocUnsafe(headLen);
        const n = fs.readSync(fd, head, 0, headLen, 0);
        if (n === headLen) mixBuf(head);
      }
      const tailOff = Math.max(0, st.size - BIN_HASH_SAMPLE);
      const tailLen = st.size - tailOff;
      if (tailLen > 0) {
        const tail = Buffer.allocUnsafe(tailLen);
        const n = fs.readSync(fd, tail, 0, tailLen, tailOff);
        if (n === tailLen) mixBuf(tail);
      }
    } finally {
      fs.closeSync(fd);
    }

    const shortHash = hash.toString(16).padStart(16, '0').slice(0, 12);
    if (binHashCache.size > 16) binHashCache.clear();
    binHashCache.set(cacheKey, shortHash);
    return shortHash;
  } catch {
    return '000000000000';
  }
}

export function getDefaultEnginePipeName(binPath = resolveAgyEngineBin()) {
  const override = String(process.env.AGY_ENGINE_PIPE || '').trim();
  if (override) return override;
  const rawUser = process.env.USERNAME || process.env.USER || 'user';
  const cleanUser = String(rawUser)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '_');
  const shortHash = computeBinaryShortHash(binPath);
  return `\\\\.\\pipe\\agy-engine-v2-${cleanUser}-${shortHash}`;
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
  return Boolean((activePipeWorker && activePipeHeader) || (activeWorker && activeHeader));
}

function closeActivePipe() {
  if (activePipeWorker) {
    const w = activePipeWorker;
    activePipeWorker = null;
    activePipeSab = null;
    activePipeHeader = null;
    activePipePayloadView = null;
    activePipeBinPath = '';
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
  }
}

export function shutdownEngineClient() {
  closeActivePipe();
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

// ---------- Windows Persistent Named Pipe Transport (timeout-enforced via Worker + SAB) ----------

function trySpawnDetachedDaemon(binPath, pipeName) {
  const lockKey = crypto.createHash('sha1').update(pipeName.toLowerCase()).digest('hex').slice(0, 12);
  const lockPath = path.join(os.tmpdir(), `agy-engine-daemon-${lockKey}.spawn.lock`);
  let lockFd = null;

  try {
    // Reclaim stale lock left by a crashed launcher (>10s old)
    try {
      const st = fs.statSync(lockPath);
      if (Date.now() - st.mtimeMs > 10_000) {
        fs.rmSync(lockPath, { force: true });
      }
    } catch {
      // absent
    }

    lockFd = fs.openSync(lockPath, 'wx');
    try {
      fs.writeSync(lockFd, `${process.pid}\n`);
    } finally {
      fs.closeSync(lockFd);
      lockFd = null;
    }
  } catch {
    if (lockFd !== null) {
      try {
        fs.closeSync(lockFd);
      } catch {
        // ignore
      }
      lockFd = null;
    }
    // Another process is actively spawning this daemon; caller will wait and connect.
    return () => {};
  }

  try {
    const idleSecs = String(resolveDaemonIdleSecs());
    const child = spawn(binPath, ['daemon', '--pipe', pipeName, '--idle-secs', idleSecs], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } catch {
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      // ignore
    }
    return () => {};
  }

  return () => {
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      // ignore
    }
  };
}

function ensurePipeWorker(binPath) {
  if (activePipeWorker && activePipeHeader && activePipeBinPath === binPath) {
    return;
  }
  closeActivePipe();
  registerExitHook();

  const sab = new SharedArrayBuffer(HEADER_BYTES + MAX_SAB_PAYLOAD);
  const header = new Int32Array(sab, 0, 16);
  const payloadView = new Uint8Array(sab, HEADER_BYTES);

  const worker = new Worker(PIPE_WORKER_SOURCE, {
    eval: true,
    workerData: { sab },
    execArgv: [],
  });
  worker.unref();

  worker.on('exit', () => {
    if (activePipeWorker === worker) {
      activePipeWorker = null;
      activePipeSab = null;
      activePipeHeader = null;
      activePipePayloadView = null;
      activePipeBinPath = '';
    }
  });
  worker.on('error', () => {
    if (activePipeWorker === worker) {
      closeActivePipe();
    }
  });

  if (Atomics.load(header, 5) === 0) {
    Atomics.wait(header, 5, 0, 5_000);
  }
  if (Atomics.load(header, 5) !== 1) {
    try {
      worker.terminate();
    } catch {
      // ignore
    }
    const err = new Error('agy-engine pipe worker failed to initialize within 5000ms.');
    err.isEngineTransportError = true;
    throw err;
  }

  activePipeWorker = worker;
  activePipeSab = sab;
  activePipeHeader = header;
  activePipePayloadView = payloadView;
  activePipeBinPath = binPath;
}

function sendPipeRoundtrip(binPath, pipeName, reqId, reqBytes, timeoutMs) {
  ensurePipeWorker(binPath);

  if (reqBytes.length <= MAX_SAB_PAYLOAD) {
    activePipePayloadView.set(reqBytes, 0);
    Atomics.store(activePipeHeader, 3, reqBytes.length);
    Atomics.store(activePipeHeader, 4, 0);
  } else {
    const tmpReq = path.join(os.tmpdir(), `agy-engine-preq-${process.pid}-${crypto.randomUUID().slice(0, 8)}.json`);
    fs.writeFileSync(tmpReq, reqBytes);
    const pBytes = Buffer.from(tmpReq, 'utf8');
    activePipePayloadView.set(pBytes, 0);
    Atomics.store(activePipeHeader, 3, pBytes.length);
    Atomics.store(activePipeHeader, 4, 1);
  }

  Atomics.store(activePipeHeader, 1, reqId);
  Atomics.store(activePipeHeader, 0, STATE_REQ_PENDING);
  activePipeWorker.postMessage({ pipeName });

  const waitRes = Atomics.wait(activePipeHeader, 0, STATE_REQ_PENDING, Math.max(1, timeoutMs));
  if (waitRes === 'timed-out') {
    closeActivePipe();
    const err = new Error(`agy-engine pipe timeout (${timeoutMs}ms).`);
    err.isEngineTransportError = true;
    err.isEngineTimeout = true;
    throw err;
  }

  const state = Atomics.load(activePipeHeader, 0);
  const respLen = Atomics.load(activePipeHeader, 2);
  let rawBytes;

  if (state === STATE_RESP_OVERFLOW_FILE) {
    const tmpRespPath = Buffer.from(activePipePayloadView.subarray(0, respLen)).toString('utf8');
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
    rawBytes = Buffer.from(activePipePayloadView.subarray(0, respLen));
  }

  Atomics.store(activePipeHeader, 0, STATE_IDLE);

  if (state === STATE_RESP_ERR) {
    const text = rawBytes.toString('utf8') || 'PIPE:pipe error';
    const colon = text.indexOf(':');
    const code = colon > 0 ? text.slice(0, colon) : 'PIPE';
    const msg = colon > 0 ? text.slice(colon + 1) : text;
    const err = new Error(msg);
    err.pipeCode = code;
    err.isEngineTransportError = true;
    throw err;
  }

  return rawBytes;
}

function dispatchViaPipeOnce(binPath, op, params, timeoutMs, { allowSpawn = true } = {}) {
  const pipeName = getDefaultEnginePipeName(binPath);
  const reqId = nextReqId++;
  const reqBytes = Buffer.from(JSON.stringify({ id: reqId, op, params: params ?? {} }), 'utf8');

  const deadline = Date.now() + Math.max(50, timeoutMs);
  const bootDeadline = Math.min(deadline, Date.now() + 2500);
  let spawned = false;
  let releaseSpawnLock = null;
  let rawBytes = null;

  try {
    while (true) {
      const remMs = deadline - Date.now();
      if (remMs <= 0) {
        const err = new Error(`agy-engine timeout (${timeoutMs}ms) em \`${op}\`.`);
        err.isEngineTransportError = true;
        err.isEngineTimeout = true;
        throw err;
      }
      try {
        rawBytes = sendPipeRoundtrip(binPath, pipeName, reqId, reqBytes, remMs);
        break;
      } catch (err) {
        if (err?.isEngineTimeout) {
          err.message = `agy-engine timeout (${timeoutMs}ms) em \`${op}\`.`;
          throw err;
        }
        const code = err?.pipeCode || '';
        if (code === 'ENOENT') {
          if (!allowSpawn) {
            return { ok: true, alreadyStopped: true };
          }
          if (!spawned) {
            spawned = true;
            releaseSpawnLock = trySpawnDetachedDaemon(binPath, pipeName);
          }
        }
        if (
          (code === 'ENOENT' || code === 'EBUSY' || code === 'EAGAIN' || code === 'EPERM') &&
          Date.now() < bootDeadline
        ) {
          sleepSync(code === 'ENOENT' ? 20 : 10);
          continue;
        }
        throw err;
      }
    }
  } finally {
    if (releaseSpawnLock) releaseSpawnLock();
  }

  let parsed;
  try {
    parsed = JSON.parse(rawBytes.toString('utf8'));
  } catch (e) {
    closeActivePipe();
    const err = new Error(`agy-engine resposta JSON inválida: ${e.message}`);
    err.isEngineTransportError = true;
    throw err;
  }

  if (parsed.id !== reqId) {
    closeActivePipe();
    const err = new Error(`agy-engine dessincronizado (esperado id=${reqId}, recebido id=${parsed.id}).`);
    err.isEngineTransportError = true;
    throw err;
  }

  if (!parsed.ok) {
    const err = new Error(parsed.error || `agy-engine falhou em \`${op}\`.`);
    err.isEngineRpcError = true;
    throw err;
  }

  if (op === 'shutdown') {
    closeActivePipe();
  }

  return parsed.result;
}

// ---------- Fallback Worker Thread Transport ----------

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
    err.isEngineTimeout = true;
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
 * Synchronous sub-millisecond RPC call to `agy-engine.exe`:
 * 1. On Windows (unless `AGY_ENGINE_NO_DAEMON=1`), connects via timeout-enforced Named Pipe
 *    Worker to the shared multi-threaded daemon (auto-spawning detached at BelowNormal when absent),
 *    sharing DirIndexCache, CodeIndexCache, MemoryStoreCache, and GuardState across all sessions.
 * 2. Falls back seamlessly to the persistent Worker thread transport on pipe failure or non-Windows.
 */
export function callEngineSync(op, params = {}, timeoutMs = 15_000) {
  const binPath = resolveAgyEngineBin();
  if (!binPath) {
    const err = new Error('agy-engine binary not available');
    err.isEngineUnavailable = true;
    throw err;
  }

  // `shutdown` must NEVER spawn a fresh daemon or worker if none is running.
  if (op === 'shutdown') {
    if (!isDaemonDisabledByEnv()) {
      try {
        return dispatchViaPipeOnce(binPath, op, params, timeoutMs, { allowSpawn: false });
      } catch (err) {
        if (err?.isEngineRpcError || err?.isEngineTimeout) throw err;
        return { ok: true, alreadyStopped: true };
      }
    }
    if (!activeWorker) {
      return { ok: true, alreadyStopped: true };
    }
    try {
      const res = dispatchOnce(binPath, op, params, timeoutMs);
      shutdownEngineClient();
      return res;
    } catch {
      shutdownEngineClient();
      return { ok: true, alreadyStopped: true };
    }
  }

  if (!isDaemonDisabledByEnv()) {
    try {
      return dispatchViaPipeOnce(binPath, op, params, timeoutMs, { allowSpawn: true });
    } catch (err) {
      if (err?.isEngineRpcError || err?.isEngineTimeout) throw err;
      // Retry pipe once (handles stale idle disconnect transparently)
      try {
        return dispatchViaPipeOnce(binPath, op, params, timeoutMs, { allowSpawn: true });
      } catch (err2) {
        if (err2?.isEngineRpcError || err2?.isEngineTimeout) throw err2;
        // Fall through cleanly to Worker thread transport
      }
    }
  }

  try {
    return dispatchOnce(binPath, op, params, timeoutMs);
  } catch (err) {
    // Auto-restart once on unexpected child/transport crash (never retry on timeout or RPC domain error)
    if (err?.isEngineTransportError && !err?.isEngineTimeout && !String(err.message || '').includes('timeout')) {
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

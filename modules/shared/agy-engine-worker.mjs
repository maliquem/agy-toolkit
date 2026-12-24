import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parentPort, workerData } from 'node:worker_threads';

const HEADER_BYTES = 64;
const STATE_IDLE = 0;
const STATE_REQ_PENDING = 1;
const STATE_RESP_OK = 2;
const STATE_RESP_ERR = 3;
const STATE_RESP_OVERFLOW_FILE = 4;

const { binPath, sab } = workerData;
const header = new Int32Array(sab, 0, 16);
const payloadView = new Uint8Array(sab, HEADER_BYTES);
const maxPayload = payloadView.byteLength;

let child = null;
let stdoutBuf = Buffer.alloc(0);
let stderrTail = '';
let inFlight = false;

function writeSignal(state, bufOrStr) {
  let bytes;
  if (Buffer.isBuffer(bufOrStr)) {
    bytes = bufOrStr;
  } else {
    bytes = Buffer.from(String(bufOrStr || ''), 'utf8');
  }

  if (bytes.length <= maxPayload) {
    payloadView.set(bytes, 0);
    Atomics.store(header, 2, bytes.length);
    Atomics.store(header, 0, state);
    Atomics.notify(header, 0, 1);
    return;
  }

  // Overflow response > 4 MB: spill via temp file and signal path in SAB
  const tmpPath = path.join(os.tmpdir(), `agy-engine-resp-${process.pid}-${crypto.randomUUID().slice(0, 8)}.json`);
  try {
    fs.writeFileSync(tmpPath, bytes);
    const pathBytes = Buffer.from(tmpPath, 'utf8');
    payloadView.set(pathBytes, 0);
    Atomics.store(header, 2, pathBytes.length);
    Atomics.store(header, 0, STATE_RESP_OVERFLOW_FILE);
    Atomics.notify(header, 0, 1);
  } catch (err) {
    const errBytes = Buffer.from(String(err?.message || err), 'utf8').subarray(0, maxPayload);
    payloadView.set(errBytes, 0);
    Atomics.store(header, 2, errBytes.length);
    Atomics.store(header, 0, STATE_RESP_ERR);
    Atomics.notify(header, 0, 1);
  }
}

function killChild() {
  Atomics.store(header, 6, 0);
  if (!child) return;
  const c = child;
  child = null;
  try {
    c.stdin?.end();
  } catch {
    // ignore
  }
  try {
    c.kill();
  } catch {
    // ignore
  }
}

function ensureChild() {
  if (child && child.exitCode === null && !child.killed && child.stdin && !child.stdin.destroyed) {
    return child;
  }
  killChild();
  stdoutBuf = Buffer.alloc(0);
  stderrTail = '';

  const c = spawn(binPath, ['worker'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  c.unref();
  Atomics.store(header, 6, c.pid || 0);

  c.stdin.on('error', (err) => {
    if (child === c) {
      child = null;
      Atomics.store(header, 6, 0);
    }
    if (inFlight) {
      inFlight = false;
      writeSignal(STATE_RESP_ERR, `stdin_error:${err?.message || err}`);
    }
  });

  c.stdout.on('data', (chunk) => {
    stdoutBuf = stdoutBuf.length === 0 ? chunk : Buffer.concat([stdoutBuf, chunk]);
    let nl = stdoutBuf.indexOf(0x0a);
    while (nl !== -1) {
      const line = stdoutBuf.subarray(0, nl);
      stdoutBuf = stdoutBuf.subarray(nl + 1);
      if (line.length > 0 && inFlight) {
        inFlight = false;
        const clean = line[line.length - 1] === 0x0d ? line.subarray(0, line.length - 1) : line;
        writeSignal(STATE_RESP_OK, clean);
      }
      nl = stdoutBuf.indexOf(0x0a);
    }
  });

  c.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-512);
  });

  c.on('error', (err) => {
    if (child === c) {
      child = null;
      Atomics.store(header, 6, 0);
    }
    if (inFlight) {
      inFlight = false;
      writeSignal(STATE_RESP_ERR, `spawn_error:${err?.message || err}`);
    }
  });

  c.on('exit', (code, signal) => {
    if (child === c) {
      child = null;
      Atomics.store(header, 6, 0);
    }
    if (inFlight) {
      inFlight = false;
      writeSignal(STATE_RESP_ERR, `worker_exit:${code ?? signal ?? '?'}:${stderrTail.trim()}`);
    }
  });

  child = c;
  return c;
}

parentPort.on('message', (msg) => {
  if (msg === 'shutdown') {
    killChild();
    process.exit(0);
  }

  try {
    const reqLen = Atomics.load(header, 3);
    const isOverflow = Atomics.load(header, 4) === 1;
    let reqBuf;
    if (isOverflow) {
      const tmpReqPath = Buffer.from(payloadView.subarray(0, reqLen)).toString('utf8');
      try {
        reqBuf = fs.readFileSync(tmpReqPath);
      } finally {
        try {
          fs.rmSync(tmpReqPath, { force: true });
        } catch {
          // ignore
        }
      }
    } else {
      reqBuf = Buffer.from(payloadView.subarray(0, reqLen));
    }

    const c = ensureChild();
    inFlight = true;
    const frame = Buffer.allocUnsafe(reqBuf.length + 1);
    reqBuf.copy(frame, 0);
    frame[reqBuf.length] = 0x0a;
    c.stdin.write(frame, (err) => {
      if (err && inFlight) {
        inFlight = false;
        killChild();
        writeSignal(STATE_RESP_ERR, `stdin_write_error:${err.message}`);
      }
    });
  } catch (err) {
    inFlight = false;
    writeSignal(STATE_RESP_ERR, `worker_dispatch_error:${err?.message || err}`);
  }
});

parentPort.on('close', () => {
  killChild();
});

process.on('uncaughtException', (err) => {
  killChild();
  if (inFlight) {
    inFlight = false;
    writeSignal(STATE_RESP_ERR, `worker_uncaught:${err?.message || err}`);
  }
});

// Signal worker startup complete (initialize STATE_IDLE strictly before ready flag)
Atomics.store(header, 0, STATE_IDLE);
Atomics.store(header, 5, 1);
Atomics.notify(header, 5, 1);

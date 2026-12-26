import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cachedPaths = new Map();

function pickNewestExisting(candidates) {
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
      // Candidate not found or unreadable
    }
  }
  return bestCand;
}

/**
 * Discovers a Cargo/Rust binary (e.g., agy-vision, agy-probe) across standard user/system
 * install locations, sibling release build output, and PATH without hardcoding usernames.
 * Always prefers installed / release binaries over unoptimized `target/debug` builds.
 */
export function resolveCargoToolBin(toolName, envVarName, { bypassCache = false, candidatesOverride = null } = {}) {
  const hasOverride = Array.isArray(candidatesOverride);
  if (!bypassCache && !hasOverride && cachedPaths.has(toolName)) return cachedPaths.get(toolName);

  const envBin = String(process.env[envVarName] || '').trim();
  if (envBin) {
    try {
      if (fs.statSync(envBin).isFile()) {
        if (!hasOverride) cachedPaths.set(toolName, envBin);
        return envBin;
      }
    } catch {
      // Ignore invalid override path
    }
  }

  const exeName = process.platform === 'win32' ? `${toolName}.exe` : toolName;
  const siblingBase = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    toolName,
    'target',
  );
  const siblingRelease = path.join(siblingBase, 'release', exeName);
  const siblingDebug = path.join(siblingBase, 'debug', exeName);

  if (hasOverride) {
    return pickNewestExisting(candidatesOverride);
  }

  const releaseCandidates = [];
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    releaseCandidates.push(
      path.join(localApp, 'Programs', toolName, exeName),
      path.join(os.homedir(), '.cargo', 'bin', exeName),
      path.join(localApp, 'Microsoft', 'WinGet', 'Links', exeName),
      siblingRelease,
    );
  } else {
    releaseCandidates.push(
      path.join(os.homedir(), '.local', 'bin', toolName),
      path.join(os.homedir(), '.cargo', 'bin', toolName),
      `/usr/local/bin/${toolName}`,
      siblingRelease,
    );
  }

  const bestRelease = pickNewestExisting(releaseCandidates);
  if (bestRelease) {
    cachedPaths.set(toolName, bestRelease);
    return bestRelease;
  }

  try {
    execFileSync(exeName, ['--version'], { stdio: 'ignore', timeout: 2500, windowsHide: true });
    cachedPaths.set(toolName, exeName);
    return exeName;
  } catch {
    // Not on PATH
  }

  // Last-resort fallback: sibling target/debug only when no release/installed binary exists
  const debugFallback = pickNewestExisting([siblingDebug]);
  if (debugFallback) {
    cachedPaths.set(toolName, debugFallback);
    return debugFallback;
  }

  cachedPaths.set(toolName, '');
  return '';
}

/**
 * Spawns a native stdio MCP child with guaranteed cleanup when parent stdin closes,
 * stdout hits EPIPE, or termination signals arrive — preventing zombie MCP process leaks.
 */
export function spawnManagedMcpChild(bin, args, label = path.basename(bin)) {
  const child = spawn(bin, args, {
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });

  let exited = false;
  let exitCode = 0;
  let exitSignal = null;
  let exiting = false;
  let lastOutputAt = Date.now();
  let watchdog = null;
  let postExitTimer = null;

  const stopTimers = () => {
    if (watchdog) {
      clearInterval(watchdog);
      watchdog = null;
    }
    if (postExitTimer) {
      clearInterval(postExitTimer);
      postExitTimer = null;
    }
  };

  const terminateChild = () => {
    stopTimers();
    if (exited || child.killed || child.exitCode !== null) return;
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    try {
      child.kill();
    } catch {
      // ignore
    }
  };

  const flushAndExit = () => {
    if (exiting) return;
    exiting = true;
    stopTimers();
    if (exitSignal) {
      try {
        process.kill(process.pid, exitSignal);
      } catch {
        process.exit(1);
      }
      return;
    }
    const finish = () => process.exit(exitCode);
    if (process.stdout.destroyed || process.stdout.writableEnded) {
      finish();
      return;
    }
    const failsafe = setTimeout(finish, 5000);
    failsafe.unref();
    const endStdout = () => {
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
      process.stdout.once('drain', endStdout);
    } else {
      endStdout();
    }
  };

  child.stdin.on('error', () => {
    // Child may exit before stdin finishes piping (e.g. --version)
  });

  child.stdout.on('data', (chunk) => {
    lastOutputAt = Date.now();
    if (process.stdout.destroyed || process.stdout.writableEnded) {
      terminateChild();
      return;
    }
    try {
      const ok = process.stdout.write(chunk);
      if (!ok) {
        child.stdout.pause();
        process.stdout.once('drain', () => {
          if (!child.stdout.destroyed) child.stdout.resume();
        });
      }
    } catch {
      terminateChild();
      process.exit(0);
    }
  });

  process.stdout.on('error', () => {
    terminateChild();
    process.exit(0);
  });

  const onParentStdinClosed = () => {
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    if (!watchdog && !exited) {
      // If child stops producing output for 15s after stdin EOF, reap it so no zombie lingers
      watchdog = setInterval(() => {
        if (exited) {
          stopTimers();
          return;
        }
        if (Date.now() - lastOutputAt > 15_000) {
          terminateChild();
          process.exit(0);
        }
      }, 2000);
      watchdog.unref();
    }
  };

  process.stdin.pipe(child.stdin);
  process.stdin.on('end', onParentStdinClosed);
  process.stdin.on('close', onParentStdinClosed);
  process.stdin.on('error', onParentStdinClosed);

  const onSignal = () => {
    terminateChild();
    process.exit(0);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  if (process.platform !== 'win32') process.on('SIGHUP', onSignal);
  process.on('exit', terminateChild);

  child.on('error', (err) => {
    exited = true;
    stopTimers();
    process.stderr.write(`[agy-toolkit] Failed to launch ${label} (${bin}): ${err?.message || err}\n`);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    exited = true;
    exitCode = typeof code === 'number' ? code : 0;
    exitSignal = signal || null;
    if (watchdog) {
      clearInterval(watchdog);
      watchdog = null;
    }
    // Wait for `close` so buffered child.stdout drains completely; safety timer guards inherited handles.
    if (!postExitTimer && !exiting) {
      postExitTimer = setInterval(() => {
        if (Date.now() - lastOutputAt > 5000) {
          flushAndExit();
        }
      }, 1000);
      postExitTimer.unref();
    }
  });

  child.on('close', (code, signal) => {
    exited = true;
    if (typeof code === 'number') exitCode = code;
    if (signal) exitSignal = signal;
    flushAndExit();
  });

  return child;
}

export function runCargoToolLauncher(toolName, envVarName) {
  const bin = resolveCargoToolBin(toolName, envVarName, { bypassCache: true });
  if (!bin) {
    process.stderr.write(
      `[agy-toolkit] ${toolName} binary not found. Install it by running: pwsh -NoProfile -File scripts/install.ps1 -InstallDeps\n`,
    );
    process.exit(1);
  }
  spawnManagedMcpChild(bin, process.argv.slice(2), toolName);
}

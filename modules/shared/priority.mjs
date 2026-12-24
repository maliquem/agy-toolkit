import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const { PRIORITY_NORMAL, PRIORITY_BELOW_NORMAL } = os.constants.priority;
const SCRIPT = path.resolve(import.meta.dirname, '../../scripts/pc-leve.ps1');

function trySet(pid, value) {
  try {
    os.setPriority(pid, value);
  } catch {
    // Not allowed or already gone: the job still runs, only without the adjustment.
  }
}

/**
 * Runs `spawnFn` so the job (and everything it opens) starts below normal priority and the person can keep using the PC.
 * Performance measurements start at normal priority, even when the agent itself was lowered.
 */
export function spawnWithJobPriority(spawnFn, { perf = false } = {}) {
  if (process.platform !== 'win32') {
    const child = spawnFn();
    // POSIX cannot raise the priority back without root, so only the child is touched.
    if (!perf && child?.pid) trySet(child.pid, PRIORITY_BELOW_NORMAL);
    return child;
  }
  // Windows children inherit the class at creation; setting it afterwards would miss a fast grandchild.
  const before = os.getPriority();
  trySet(0, perf ? PRIORITY_NORMAL : PRIORITY_BELOW_NORMAL);
  try {
    return spawnFn();
  } finally {
    trySet(0, before);
  }
}

/** Lowers the agent processes in the background, so commands they run outside the queue start low too. */
export function lowerAgentHosts() {
  if (process.platform !== 'win32') return;
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-SoAgentes'],
    { detached: true, stdio: 'ignore', windowsHide: true },
  );
  child.on('error', () => {});
  child.unref();
}

import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveAgyEngineBin } from './agy-engine-client.mjs';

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

/**
 * Lowers agent hosts and their descendants in the background so commands outside the queue start low too.
 * Uses native `agy-engine.exe set-priority --agents` (~5ms, 0 PowerShell/WMI) when available,
 * falling back cleanly to `scripts/pc-leve.ps1 -SoAgentes`.
 */
export function lowerAgentHosts(script = SCRIPT) {
  if (process.platform !== 'win32') return;
  if (script === SCRIPT) {
    const engineBin = resolveAgyEngineBin();
    if (engineBin) {
      try {
        const child = spawn(engineBin, ['set-priority', '--agents'], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.on('error', () => {});
        child.unref();
        return;
      } catch {
        // fall through to PowerShell fallback
      }
    }
  }
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-SoAgentes'];
  // A detached powershell.exe has no console and exits without running the script; a detached node can run it.
  const code = `require('node:child_process').spawnSync('powershell.exe', ${JSON.stringify(args)}, { stdio: 'ignore', windowsHide: true })`;
  const child = spawn(process.execPath, ['-e', code], { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
}

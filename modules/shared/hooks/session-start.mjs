import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { logActivity } from '../activity.mjs';
import { publishLsBridgeFromEnv } from '../ls_bridge.mjs';
import { lowerAgentHosts } from '../priority.mjs';
import { loadToolkitSettings } from '../settings.mjs';
import { tryCallEngineSync } from '../agy-engine-client.mjs';
import { getVisionAutoQaSessionLine } from '../../vision-autoqa/hooks/autoqa.mjs';

const MAX_STDIN_BYTES = 256 * 1024;
const DEFAULT_MAX_BYTES = 1500;
const OVERSIZED_RULE_BYTES = 16 * 1024;

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'target',
  'dist',
  'build',
  'build-dev',
  'build-pgogen',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  '.nuxt',
  '.cache',
  '.pytest_cache',
  'out',
  'coverage',
  '.turbo',
]);

function normalizeCandidatePath(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (/^file:\/\//i.test(s)) {
    try {
      s = decodeURIComponent(s.replace(/^file:\/\//i, ''));
      if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(s)) s = s.slice(1);
    } catch {
      return '';
    }
  }
  if (!path.isAbsolute(s)) return '';
  return path.resolve(s);
}

export function isUnsafeRootDir(dirPath) {
  const norm = path.resolve(dirPath);
  const parsed = path.parse(norm);
  if (norm === parsed.root) return true;

  const cmp = process.platform === 'win32' ? norm.toLowerCase() : norm;
  const home = path.resolve(os.homedir());
  const homeCmp = process.platform === 'win32' ? home.toLowerCase() : home;
  if (cmp === homeCmp) return true;

  const blocked = [
    path.join(home, 'Desktop'),
    path.join(home, 'Downloads'),
    path.join(home, 'Documents'),
    path.join(home, 'AppData'),
    path.join(home, '.gemini'),
    '/tmp',
    '/var',
    '/usr',
    '/etc',
    '/home',
    '/Users',
    'C:\\Windows',
    'C:\\Program Files',
    'C:\\Program Files (x86)',
    'C:\\Users',
  ];
  for (const b of blocked) {
    const bc = process.platform === 'win32' ? path.resolve(b).toLowerCase() : path.resolve(b);
    if (cmp === bc) return true;
  }
  return false;
}

export function resolveSessionWorkspaceDir(payload = {}, env = process.env) {
  const candidates = [];
  for (const key of ['workspacePaths', 'workspace_paths', 'workspaceRoots', 'workspace_roots']) {
    if (Array.isArray(payload[key])) {
      for (const p of payload[key]) candidates.push(p);
    }
  }
  if (payload.cwd) candidates.push(payload.cwd);
  if (env.AGY_WORKSPACE_DIR) candidates.push(env.AGY_WORKSPACE_DIR);

  for (const raw of candidates) {
    const dir = normalizeCandidatePath(raw);
    if (!dir || isUnsafeRootDir(dir)) continue;
    try {
      if (fs.statSync(dir).isDirectory()) return dir;
    } catch {
      // try next candidate
    }
  }
  return '';
}

function hasGitRoot(startDir) {
  let cur = startDir;
  for (let i = 0; i < 4; i++) {
    if (fs.existsSync(path.join(cur, '.git'))) return true;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

function readGitSummary(workspaceDir, timeoutMs = 800) {
  if (!hasGitRoot(workspaceDir)) return '';
  const gitOpts = {
    cwd: workspaceDir,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 256 * 1024,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  };
  try {
    let statusOut = '';
    let untrackedOmitted = false;
    try {
      statusOut = execFileSync('git', ['status', '--porcelain=v1', '-b'], gitOpts);
    } catch {
      // Fallback to tracked-only status if massive untracked trees overflow maxBuffer
      statusOut = execFileSync('git', ['status', '--porcelain=v1', '-b', '-uno'], gitOpts);
      untrackedOmitted = true;
    }
    const lines = statusOut.split(/\r?\n/).filter(Boolean);
    if (!lines.length) return '';
    const branchLine = lines[0].replace(/^##\s*/, '').trim();
    const dirty = lines.slice(1);
    let headCommit = '';
    try {
      headCommit = execFileSync('git', ['log', '-1', '--format=%h %s'], {
        ...gitOpts,
        timeout: Math.min(timeoutMs, 500),
        maxBuffer: 16 * 1024,
      })
        .trim()
        .slice(0, 64);
    } catch {
      // empty repo or timeout
    }

    const parts = [`branch=${branchLine}`];
    if (headCommit) parts.push(`head="${headCommit}"`);
    if (dirty.length === 0) {
      parts.push(untrackedOmitted ? 'tracked-clean' : 'clean');
    } else {
      const sample = dirty
        .slice(0, 5)
        .map((l) => l.trim().replace(/\s+/g, ' '))
        .join(', ');
      parts.push(`dirty=${dirty.length} [${sample}${dirty.length > 5 ? ', …' : ''}]`);
    }
    return `git: ${parts.join(' | ')}`;
  } catch {
    return '';
  }
}

function readManifestSummary(workspaceDir) {
  const hints = [];
  const pkgPath = path.join(workspaceDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, ''));
      const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? Object.keys(pkg.scripts) : [];
      if (scripts.length) {
        const list = scripts.slice(0, 10).join(', ');
        hints.push(`npm scripts: ${list}${scripts.length > 10 ? ` (+${scripts.length - 10})` : ''}`);
      } else if (pkg?.name) {
        hints.push(`package.json (${pkg.name})`);
      }
    } catch {
      // ignore invalid package.json
    }
  }
  for (const marker of ['Cargo.toml', 'CMakeLists.txt', 'pyproject.toml', 'go.mod', 'Makefile']) {
    if (fs.existsSync(path.join(workspaceDir, marker))) hints.push(marker);
  }
  return hints.length ? `project: ${hints.join(' | ')}` : '';
}

function readTwoLevelTree(workspaceDir, { maxRoot = 18, maxSub = 6, maxDirsExpanded = 10, scanTimeoutMs = 250 } = {}) {
  const deadline = Date.now() + scanTimeoutMs;
  let rootEntries;
  try {
    rootEntries = fs.readdirSync(workspaceDir, { withFileTypes: true });
  } catch {
    return '';
  }

  const dirs = [];
  const files = [];
  for (const e of rootEntries) {
    if (e.name.startsWith('.') && e.name !== '.agents' && e.name !== '.github') continue;
    if (e.isDirectory()) {
      if (!IGNORED_DIRS.has(e.name)) dirs.push(e.name);
    } else if (e.isFile()) {
      files.push(e.name);
    }
  }
  dirs.sort((a, b) => a.localeCompare(b));
  files.sort((a, b) => a.localeCompare(b));

  const items = [];
  let expanded = 0;
  for (const d of dirs) {
    if (items.length >= maxRoot) break;
    if (expanded < maxDirsExpanded && Date.now() < deadline) {
      expanded += 1;
      try {
        const sub = fs
          .readdirSync(path.join(workspaceDir, d), { withFileTypes: true })
          .filter((e) => !IGNORED_DIRS.has(e.name) && !(e.name.startsWith('.') && e.name !== '.github'))
          .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
        if (sub.length > 0) {
          const shown = sub.slice(0, maxSub).map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
          const extra = sub.length > maxSub ? `,+${sub.length - maxSub}` : '';
          items.push(`${d}/(${shown.join(',')}${extra})`);
          continue;
        }
      } catch {
        // ignore unreadable subdir
      }
    }
    items.push(`${d}/`);
  }

  for (const f of files) {
    if (items.length >= maxRoot) break;
    items.push(f);
  }

  const totalCount = dirs.length + files.length;
  const omitted = totalCount - items.length;
  if (!items.length) return '';
  return `tree: ${items.join(' ')}${omitted > 0 ? ` (+${omitted} more)` : ''}`;
}

export function detectOversizedRuleFiles(workspaceDir, limitBytes = OVERSIZED_RULE_BYTES) {
  const found = [];
  const checkFile = (absPath, relLabel) => {
    try {
      const st = fs.statSync(absPath);
      if (st.isFile() && st.size > limitBytes) {
        found.push({ path: relLabel, kb: Math.round(st.size / 1024) });
      }
    } catch {
      // ignore
    }
  };

  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    checkFile(path.join(workspaceDir, name), name);
  }
  const rulesDir = path.join(workspaceDir, '.agents', 'rules');
  try {
    if (fs.existsSync(rulesDir)) {
      for (const entry of fs.readdirSync(rulesDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.md')) {
          checkFile(path.join(rulesDir, entry.name), `.agents/rules/${entry.name}`);
        }
      }
    }
  } catch {
    // ignore
  }
  return found;
}

export function truncateUtf8(text, maxBytes = DEFAULT_MAX_BYTES) {
  const str = String(text || '');
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const suffix = '…';
  const target = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let out = '';
  let used = 0;
  for (const ch of str) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (used + b > target) break;
    out += ch;
    used += b;
  }
  return out + suffix;
}

function resolveMemoryDirFast() {
  const envDir = String(process.env.AGY_MEMORY_DIR || '').trim();
  if (envDir) return envDir;
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'agy-toolkit', 'memory');
  }
  return path.join(os.homedir(), '.local', 'share', 'agy-toolkit', 'memory');
}

/**
 * Pure-Node <1 ms reader for the `<4 KB` `checkpoints.json` sidecar maintained by `agy-engine`.
 * Returns `{ hit: true, line }` when sidecar exists (even if no recent topic for this repo),
 * or `{ hit: false }` when sidecar is absent so the caller can fall back to `agy-engine`.
 */
export function readCheckpointFactsFast(workspaceDir, gitBranch = '', dirtyCount = 0, memoryDir = resolveMemoryDirFast()) {
  const repo = path.basename(String(workspaceDir || '').replace(/[\\/]+$/, ''));
  if (!repo || !memoryDir) return { hit: false, line: '' };
  const cpPath = path.join(memoryDir, 'checkpoints.json');
  let sidecar;
  try {
    const raw = fs.readFileSync(cpPath, 'utf8').replace(/^\uFEFF/, '');
    sidecar = JSON.parse(raw);
    if (!sidecar || sidecar.version !== 1 || !sidecar.repos || typeof sidecar.repos !== 'object') {
      return { hit: false, line: '' };
    }
  } catch {
    return { hit: false, line: '' };
  }

  // Staleness check against episodic.agymem: a vaccine-created stub (episodicSize=0) or
  // externally modified episodic snapshot must fall through to agy-engine checkpoint_facts.
  try {
    const epStat = fs.statSync(path.join(memoryDir, 'episodic.agymem'), { bigint: true });
    if (epStat.isFile() && epStat.size > 0n) {
      const scSize = Number(sidecar.episodicSize || 0);
      const scMtimeNs = Number(sidecar.episodicMtimeNs || 0);
      if (
        scSize !== Number(epStat.size) ||
        scMtimeNs <= 0 ||
        Math.abs(Number(epStat.mtimeNs) - scMtimeNs) > 5_000_000
      ) {
        return { hit: false, line: '' };
      }
    }
  } catch {
    // episodic.agymem absent -> sidecar (e.g. vaccine-only store) is authoritative
  }

  const repoLow = repo.toLowerCase();
  const cutoff14d = Date.now() - 14 * 86_400_000;
  let bestTs = 0;
  let bestTopic = '';
  let vaccines = 0;

  const exact = sidecar.repos[repoLow];
  if (exact && typeof exact === 'object') {
    vaccines = Math.max(0, Number(exact.vaccines) || 0);
    if (typeof exact.lastTopic === 'string' && exact.lastTopic && Number(exact.lastTs) >= cutoff14d) {
      bestTs = Number(exact.lastTs);
      bestTopic = exact.lastTopic;
    }
  }
  if (!bestTopic) {
    for (const [k, entry] of Object.entries(sidecar.repos)) {
      if (!entry || typeof entry !== 'object') continue;
      if (k.includes(repoLow) || repoLow.includes(k)) {
        const ts = Number(entry.lastTs) || 0;
        if (typeof entry.lastTopic === 'string' && entry.lastTopic && ts >= cutoff14d && ts > bestTs) {
          bestTs = ts;
          bestTopic = entry.lastTopic;
        }
      }
    }
  }

  const parts = [];
  if (bestTopic) {
    const ageDays = Math.floor(Math.max(0, Date.now() - bestTs) / 86_400_000);
    const ageLbl = ageDays === 0 ? 'today' : `${ageDays}d ago`;
    const shortTopic = bestTopic.length > 96 ? `${bestTopic.slice(0, 95)}…` : bestTopic;
    parts.push(`last="${shortTopic}" (${ageLbl})`);
  }
  if (vaccines > 0) {
    parts.push(`vaccines=${vaccines}`);
  }
  if (parts.length === 0) {
    return { hit: true, line: '' };
  }
  const br = String(gitBranch || '').trim();
  if (br && Number(dirtyCount) > 0) {
    parts.push(`branch=${br}*${Number(dirtyCount)}`);
  }
  return { hit: true, line: truncateUtf8(`memory: ${parts.join(' | ')}`, 220) };
}

export function buildWorkspaceSnapshot(workspaceDir, options = {}) {
  const maxBytes = Math.max(200, Math.min(DEFAULT_MAX_BYTES, Number(options.maxBytes) || DEFAULT_MAX_BYTES));
  const gitTimeoutMs = Number(options.gitTimeoutMs) || 800;
  if (!workspaceDir || !fs.existsSync(workspaceDir)) return '';

  const settings = options.settings || loadToolkitSettings();
  const qualityLine = settings.goldQuality === false || settings.goldQualityMode === 'prototype'
    ? 'quality: Fast Prototype (Anti-MVP SOTA relaxed for rapid iteration)'
    : settings.goldQualityMode === 'balanced'
      ? 'quality: Balanced clean-code'
      : 'quality: Gold SOTA (Anti-MVP active)';

  const lines = [`[agy-toolkit snapshot] ${path.basename(workspaceDir)} (${workspaceDir})`];
  const gitLine = readGitSummary(workspaceDir, gitTimeoutMs);
  if (gitLine) lines.push(gitLine);
  lines.push(qualityLine);

  const manifestLine = readManifestSummary(workspaceDir);
  if (manifestLine) lines.push(manifestLine);

  const treeLine = readTwoLevelTree(workspaceDir, {
    scanTimeoutMs: Number(options.scanTimeoutMs) || 250,
  });
  if (treeLine) lines.push(treeLine);

  const oversized = detectOversizedRuleFiles(workspaceDir);
  if (oversized.length > 0) {
    const list = oversized.map((f) => `${f.path} (${f.kb} KB)`).join(', ');
    lines.push(`rule-size warn (>16 KB): ${list}`);
  }

  try {
    const visionLine = getVisionAutoQaSessionLine(workspaceDir, {
      ...(options.visionOptions || {}),
      settings,
      env: options.env || process.env,
    });
    if (visionLine) lines.push(visionLine);
  } catch {
    // Fail open: never block session snapshot on visual QA state read
  }

  if (options.memoryCheckpoint !== false && process.env.AGY_TOOLKIT_MEMORY_CHECKPOINT !== '0') {
    const branchMatch = gitLine.match(/branch=([^\s|]+)/);
    const dirtyMatch = gitLine.match(/dirty=(\d+)/);
    const branchVal = branchMatch ? branchMatch[1] : undefined;
    const dirtyVal = dirtyMatch ? Number(dirtyMatch[1]) : 0;
    const fastCp = readCheckpointFactsFast(workspaceDir, branchVal, dirtyVal, options.memoryDir);
    if (fastCp.hit) {
      if (fastCp.line) lines.push(fastCp.line);
    } else {
      const memRes = tryCallEngineSync(
        'memory_op',
        {
          tool: 'checkpoint_facts',
          arguments: {
            workspaceDir,
            gitBranch: branchVal,
            dirtyCount: dirtyVal,
            ...(options.memoryDir ? { memoryDir: options.memoryDir } : {}),
          },
        },
        300,
      );
      if (memRes.used && memRes.ok && memRes.result?.line) {
        lines.push(memRes.result.line);
      }
    }
  }

  return truncateUtf8(lines.join('\n'), maxBytes);
}

export function processSessionStart(payload = {}, options = {}) {
  const env = options.env || process.env;
  if (options.publishBridge !== false) {
    publishLsBridgeFromEnv(env);
  }
  if (env.AGY_TOOLKIT_SNAPSHOT === '0' || env.AGY_TOOLKIT_SNAPSHOT === 'false') {
    return {};
  }
  let settings;
  try {
    settings = loadToolkitSettings();
    if (settings.sessionSnapshot === false) return {};
  } catch {
    settings = undefined;
  }

  const started = Date.now();
  const workspaceDir = options.workspaceDir || resolveSessionWorkspaceDir(payload, env);
  if (!workspaceDir) return {};

  const snapshot = buildWorkspaceSnapshot(workspaceDir, { ...options, settings });
  if (!snapshot) return {};

  const durationMs = Date.now() - started;
  if (options.log !== false) {
    logActivity({
      module: 'toolkit',
      action: 'session_snapshot',
      status: 'ok',
      title: `Snapshot · ${path.basename(workspaceDir)}`,
      detail: `${Buffer.byteLength(snapshot, 'utf8')} B injetados no SessionStart`,
      durationMs,
    });
  }

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: snapshot,
        },
      },
    ],
  };
}

function readStdin(timeoutMs = 1500) {
  return new Promise((resolve) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off('data', onData);
      process.stdin.off('end', finish);
      process.stdin.off('close', finish);
      process.stdin.off('error', finish);
      process.stdin.on('error', () => {});
      process.stdin.pause();
      if (typeof process.stdin.unref === 'function') process.stdin.unref();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    const onData = (chunk) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      const remaining = MAX_STDIN_BYTES - totalBytes;
      if (remaining <= 0) {
        finish();
        return;
      }
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      chunks.push(slice);
      totalBytes += slice.length;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text.startsWith('{') && text.endsWith('}')) {
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) finish();
        } catch {
          // wait for remaining chunks
        }
      }
    };

    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    process.stdin.on('data', onData);
    process.stdin.on('end', finish);
    process.stdin.on('close', finish);
    process.stdin.on('error', finish);
  });
}

function writeAndExit(text) {
  let exited = false;
  const done = () => {
    if (exited) return;
    exited = true;
    process.exit(0);
  };
  const failsafe = setTimeout(done, 150);
  failsafe.unref();
  process.stdout.on('error', done);
  try {
    process.stdout.write(text, done);
  } catch {
    done();
  }
}

async function main() {
  try {
    lowerAgentHosts();
    const raw = (await readStdin()).trim();
    if (!raw) {
      writeAndExit('{}\n');
      return;
    }
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      writeAndExit('{}\n');
      return;
    }
    const result = processSessionStart(payload);
    writeAndExit(`${JSON.stringify(result)}\n`);
  } catch {
    writeAndExit('{}\n');
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  void main();
}

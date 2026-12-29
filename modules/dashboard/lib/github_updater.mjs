import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { logActivity, redactSecrets } from '../../shared/activity.mjs';
import { getConfigDir } from '../../shared/settings.mjs';
import { getCarbonLoopDir, resolveOrchestratorDir } from './carbon_loop.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..', '..');

const CACHE_TTL_MS = 45_000;
const GIT_LOCAL_TIMEOUT_MS = 4_000;
const GIT_REMOTE_TIMEOUT_MS = 15_000;

const SYNC_SUBDIRS = Object.freeze([
  'modules',
  'skills',
  'rules',
  'claude',
  'config-templates',
  'scripts',
  'assets',
]);

const SYNC_TOP_FILES = Object.freeze([
  'hooks.json',
  'mcp_config.json',
  'plugin.json',
  'package.json',
  'README.md',
  'README.pt-BR.md',
]);

const IGNORED_SYNC_NAMES = new Set(['.git', 'node_modules', '__pycache__', '.pytest_cache', 'target']);

let cachedStatus = null;
let cachedAt = 0;
let inFlightDefaultRefresh = null;
let cacheEpoch = 0;

export function resetGithubUpdaterCache() {
  cachedStatus = null;
  cachedAt = 0;
  inFlightDefaultRefresh = null;
  cacheEpoch += 1;
}

function normPathCmp(p) {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normRealCmp(p) {
  const resolved = path.resolve(String(p || ''));
  let real = resolved;
  try {
    if (fs.existsSync(resolved)) real = fs.realpathSync(resolved);
  } catch {
    real = resolved;
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function validateSyncPaths(srcDir, dstDir) {
  const srcCmp = normRealCmp(srcDir);
  const dstCmp = normRealCmp(dstDir);
  const dstResolvedCmp = normPathCmp(dstDir);
  const rootCmp = normPathCmp(path.parse(path.resolve(dstDir)).root);
  if (dstResolvedCmp === rootCmp || dstCmp === rootCmp) {
    throw new Error(`Refusing drive-root sync: ${dstDir}`);
  }
  if (
    srcCmp === dstCmp ||
    normPathCmp(srcDir) === dstResolvedCmp ||
    dstCmp.startsWith(srcCmp + path.sep) ||
    srcCmp.startsWith(dstCmp + path.sep)
  ) {
    throw new Error('Refusing self-sync or nested sync: sourceDir and destDir overlap.');
  }
}

function removeEntrySafe(entryPath, lstatEntry = null) {
  let st = lstatEntry;
  if (!st) {
    try {
      st = fs.lstatSync(entryPath);
    } catch {
      return;
    }
  }
  if (st.isSymbolicLink()) {
    // Unlink junction/symlink without recursing into target
    try {
      fs.unlinkSync(entryPath);
    } catch {
      fs.rmdirSync(entryPath);
    }
    return;
  }
  fs.rmSync(entryPath, { recursive: true, force: true });
}

function isGitRepoDir(dirPath) {
  if (!dirPath) return false;
  try {
    return fs.existsSync(path.join(dirPath, '.git'));
  } catch {
    return false;
  }
}

function resolveToolkitSourceDir() {
  const candidates = [
    process.env.AGY_TOOLKIT_SOURCE_DIR,
    'C:\\src\\agy-toolkit',
    path.join(os.homedir(), 'src', 'agy-toolkit'),
    PLUGIN_ROOT,
  ].filter(Boolean);
  for (const c of candidates) {
    const resolved = path.resolve(String(c));
    if (isGitRepoDir(resolved)) return resolved;
  }
  if (fs.existsSync(path.join(PLUGIN_ROOT, 'plugin.json'))) return PLUGIN_ROOT;
  return 'C:\\src\\agy-toolkit';
}

export function discoverEcosystemRepos() {
  const override = String(process.env.AGY_GITHUB_UPDATER_REPOS || '').trim();
  if (override) {
    if (override.startsWith('[')) {
      let parsed;
      try {
        parsed = JSON.parse(override);
      } catch {
        return [];
      }
      if (!Array.isArray(parsed)) return [];
      const out = [];
      const usedIds = new Set();
      for (const r of parsed) {
        if (!r || (typeof r !== 'string' && typeof r.path !== 'string')) continue;
        const p = path.resolve(typeof r === 'string' ? r : r.path);
        const name = (typeof r === 'object' && r.name) || path.basename(p);
        const baseId = (typeof r === 'object' && r.id) || name.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
        let id = baseId;
        let suffix = 2;
        while (usedIds.has(id)) id = `${baseId}-${suffix++}`;
        usedIds.add(id);
        out.push({ id, name, path: p, isToolkit: Boolean(r?.isToolkit) || baseId === 'agy-toolkit' });
      }
      return out;
    }
    const usedIds = new Set();
    return override
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((p) => {
        const resolved = path.resolve(p);
        const name = path.basename(resolved);
        const baseId = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
        let id = baseId;
        let suffix = 2;
        while (usedIds.has(id)) id = `${baseId}-${suffix++}`;
        usedIds.add(id);
        return { id, name, path: resolved, isToolkit: baseId === 'agy-toolkit' };
      });
  }

  const repos = [];
  const seenPaths = new Set();
  const seenIds = new Set();
  const addRepo = (baseId, name, repoPath, isToolkit = false) => {
    if (!repoPath) return;
    const resolved = path.resolve(repoPath);
    const key = normRealCmp(resolved);
    if (seenPaths.has(key) || !isGitRepoDir(resolved)) return;
    seenPaths.add(key);
    let id = baseId;
    let suffix = 2;
    while (seenIds.has(id)) id = `${baseId}-${suffix++}`;
    seenIds.add(id);
    repos.push({ id, name, path: resolved, isToolkit });
  };

  const toolkitSrc = resolveToolkitSourceDir();
  addRepo('agy-toolkit', 'agy-toolkit', toolkitSrc, true);

  const orchDir = resolveOrchestratorDir(getCarbonLoopDir(), null);
  if (orchDir) addRepo('agy-gemini-orchestrator', 'Agy-gemini-orchestrator', orchDir);

  const srcParent = path.dirname(toolkitSrc);
  const siblingCandidates = [
    ['agy-gemini-orchestrator', 'Agy-gemini-orchestrator'],
    ['agy-vision', 'agy-vision'],
    ['agy-probe', 'agy-probe'],
    ['performance-helper', 'PerformanceHelper'],
    ['game-translation', 'GameTranslation'],
  ];
  const baseDirs = [srcParent, 'C:\\src', path.join(os.homedir(), 'src')];
  for (const base of baseDirs) {
    if (!base) continue;
    for (const [id, name] of siblingCandidates) {
      addRepo(id, name, path.join(base, name));
    }
  }

  return repos;
}

async function runGit(runner, repoPath, args, timeoutMs = GIT_LOCAL_TIMEOUT_MS) {
  const res = await runner('git', args, {
    cwd: repoPath,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  return String(res?.stdout || '').trim();
}

async function inspectSingleRepo(repo, { fetchRemote = false, execGitFn = null } = {}) {
  const runner = execGitFn || execFileAsync;
  const base = {
    id: repo.id,
    name: repo.name,
    path: repo.path,
    isToolkit: Boolean(repo.isToolkit),
    branch: '',
    localSha: '',
    remoteSha: '',
    ahead: 0,
    behind: 0,
    dirtyCount: 0,
    hasUpstream: false,
    incomingCommits: [],
    status: 'unknown',
    error: null,
  };

  if (!execGitFn && !isGitRepoDir(repo.path)) {
    return { ...base, status: 'missing', error: 'Not a git repository' };
  }

  let fetchError = null;
  if (fetchRemote) {
    try {
      await runGit(runner, repo.path, ['fetch', '--quiet', '--prune'], GIT_REMOTE_TIMEOUT_MS);
    } catch (err) {
      fetchError = redactSecrets(err?.message || String(err)).slice(0, 180);
    }
  }

  try {
    let statusError = null;
    if (!execGitFn && !fetchRemote) {
      const statusOut = await runGit(runner, repo.path, ['status', '--porcelain=v2', '--branch']).catch((err) => {
        statusError = redactSecrets(err?.message || String(err)).slice(0, 180);
        return null;
      });
      if (statusOut === null) {
        base.dirtyCount = -1;
      } else {
        let dirtyCount = 0;
        let hasBranchAb = false;
        for (const rawLine of statusOut.split(/\r?\n/)) {
          if (!rawLine) continue;
          if (rawLine.startsWith('# ')) {
            if (rawLine.startsWith('# branch.oid ')) {
              const oid = rawLine.slice(13).trim();
              base.localSha = oid && oid !== '(initial)' ? oid.slice(0, 7) : '';
            } else if (rawLine.startsWith('# branch.head ')) {
              const head = rawLine.slice(14).trim();
              base.branch = head === '(detached)' ? 'HEAD' : head;
            } else if (rawLine.startsWith('# branch.upstream ')) {
              if (rawLine.slice(18).trim()) base.hasUpstream = true;
            } else if (rawLine.startsWith('# branch.ab ')) {
              const m = rawLine.slice(12).match(/\+(\d+)\s+-(\d+)/);
              if (m) {
                hasBranchAb = true;
                base.ahead = Math.max(0, Number.parseInt(m[1], 10) || 0);
                base.behind = Math.max(0, Number.parseInt(m[2], 10) || 0);
              }
            }
          } else {
            dirtyCount += 1;
          }
        }
        if (!hasBranchAb) {
          base.hasUpstream = false;
        }
        base.dirtyCount = dirtyCount;
      }

      if (base.hasUpstream) {
        if (base.ahead === 0 && base.behind === 0) {
          base.remoteSha = base.localSha;
        } else {
          const [remoteShaOut, logOut] = await Promise.all([
            runGit(runner, repo.path, ['rev-parse', '--short', '@{u}']).catch(() => ''),
            base.behind > 0
              ? runGit(runner, repo.path, ['log', 'HEAD..@{u}', '--oneline', '-n', '5']).catch(() => '')
              : Promise.resolve(''),
          ]);
          base.remoteSha = remoteShaOut;
          base.incomingCommits = logOut
            ? logOut.split(/\r?\n/).filter(Boolean).slice(0, 5).map((l) => redactSecrets(l).slice(0, 160))
            : [];
        }
      }
    } else {
      const [branchOut, shaOut, statusOut, upstreamOut] = await Promise.all([
        runGit(runner, repo.path, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => ''),
        runGit(runner, repo.path, ['rev-parse', '--short', 'HEAD']).catch(() => ''),
        runGit(runner, repo.path, ['status', '--porcelain']).catch((err) => {
          statusError = redactSecrets(err?.message || String(err)).slice(0, 180);
          return null;
        }),
        runGit(runner, repo.path, ['rev-parse', '--abbrev-ref', '@{u}']).catch(() => ''),
      ]);

      base.branch = branchOut;
      base.localSha = shaOut;
      base.dirtyCount = statusOut === null
        ? -1
        : statusOut.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
      base.hasUpstream = Boolean(upstreamOut);

      if (base.hasUpstream) {
        const [remoteShaOut, revListOut] = await Promise.all([
          runGit(runner, repo.path, ['rev-parse', '--short', '@{u}']).catch(() => ''),
          runGit(runner, repo.path, ['rev-list', '--left-right', '--count', 'HEAD...@{u}']).catch(() => '0\t0'),
        ]);
        base.remoteSha = remoteShaOut;
        const parts = revListOut.split(/\s+/).map((n) => Math.max(0, Number.parseInt(n, 10) || 0));
        base.ahead = parts[0] || 0;
        base.behind = parts[1] || 0;

        if (base.behind > 0) {
          const logOut = await runGit(runner, repo.path, ['log', 'HEAD..@{u}', '--oneline', '-n', '5']).catch(() => '');
          base.incomingCommits = logOut
            ? logOut.split(/\r?\n/).filter(Boolean).slice(0, 5).map((l) => redactSecrets(l).slice(0, 160))
            : [];
        }
      }
    }

    if (fetchError || statusError) {
      base.status = 'error';
      base.error = fetchError || statusError;
    } else if (!base.hasUpstream) {
      base.status = 'no_upstream';
    } else if (base.behind > 0 && base.ahead > 0) {
      base.status = 'diverged';
    } else if (base.behind > 0) {
      base.status = 'update_available';
    } else if (base.ahead > 0) {
      base.status = 'ahead';
    } else {
      base.status = 'up_to_date';
    }
    return base;
  } catch (err) {
    return {
      ...base,
      status: 'error',
      error: redactSecrets(err?.message || String(err)).slice(0, 180),
    };
  }
}

function buildGithubStatusResult(candidates, repos, fetchRemote, now) {
  return {
    checkedAt: new Date(now).toISOString(),
    fetchRemote: Boolean(fetchRemote),
    repos,
    updatesAvailableCount: repos.filter((r) => r.behind > 0).length,
    dirtyReposCount: repos.filter((r) => r.dirtyCount > 0).length,
    pluginDestDir: path.join(getConfigDir(), 'plugins', 'agy-toolkit'),
    toolkitSourceDir: resolveToolkitSourceDir(),
  };
}

function buildPlaceholderGithubStatus(candidates, now) {
  const placeholderRepos = candidates.map((repo) => ({
    id: repo.id,
    name: repo.name,
    path: repo.path,
    isToolkit: Boolean(repo.isToolkit),
    branch: '',
    localSha: '',
    remoteSha: '',
    ahead: 0,
    behind: 0,
    dirtyCount: 0,
    hasUpstream: false,
    incomingCommits: [],
    status: 'unknown',
    error: null,
  }));
  return {
    ...buildGithubStatusResult(candidates, placeholderRepos, false, now),
    pending: true,
  };
}

function startDefaultGithubRefresh({ force = false, candidates = null } = {}) {
  if (!force && inFlightDefaultRefresh) return inFlightDefaultRefresh;
  const epoch = force ? ++cacheEpoch : cacheEpoch;
  const repoCandidates = candidates || discoverEcosystemRepos();
  const p = (async () => {
    const now = Date.now();
    const repos = await Promise.all(
      repoCandidates.map((r) => inspectSingleRepo(r, { fetchRemote: false, execGitFn: null })),
    );
    const result = buildGithubStatusResult(repoCandidates, repos, false, now);
    if (epoch === cacheEpoch) {
      cachedStatus = result;
      cachedAt = now;
    }
    return result;
  })().finally(() => {
    if (inFlightDefaultRefresh === p) {
      inFlightDefaultRefresh = null;
    }
  });
  inFlightDefaultRefresh = p;
  return p;
}

export async function getGithubEcosystemStatus({
  fetchRemote = false,
  force = false,
  execGitFn = null,
  nonBlocking = false,
  coldWaitMs = 45,
  allowBackground = true,
} = {}) {
  const now = Date.now();
  if (!execGitFn && !fetchRemote && !force && cachedStatus) {
    if (now - cachedAt < CACHE_TTL_MS) {
      return cachedStatus;
    }
    if (nonBlocking) {
      if (allowBackground) {
        startDefaultGithubRefresh().catch(() => {});
      }
      return cachedStatus;
    }
  }

  if (!execGitFn && !fetchRemote) {
    if (nonBlocking && !force && !cachedStatus) {
      const candidates = discoverEcosystemRepos();
      if (!allowBackground) {
        if (!inFlightDefaultRefresh) {
          return buildPlaceholderGithubStatus(candidates, now);
        }
        let timer;
        try {
          return await Promise.race([
            inFlightDefaultRefresh,
            new Promise((resolve) => {
              timer = setTimeout(() => resolve(buildPlaceholderGithubStatus(candidates, now)), Math.max(0, coldWaitMs));
              timer.unref();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }

      const refreshPromise = startDefaultGithubRefresh({ candidates });
      refreshPromise.catch(() => {});
      let timer;
      try {
        return await Promise.race([
          refreshPromise,
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(buildPlaceholderGithubStatus(candidates, now)), Math.max(0, coldWaitMs));
            timer.unref();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return startDefaultGithubRefresh({ force });
  }

  const epoch = !execGitFn ? ++cacheEpoch : cacheEpoch;
  const candidates = discoverEcosystemRepos();
  const repos = await Promise.all(
    candidates.map((r) => inspectSingleRepo(r, { fetchRemote, execGitFn })),
  );
  const result = buildGithubStatusResult(candidates, repos, fetchRemote, now);

  if (!execGitFn && epoch === cacheEpoch) {
    cachedStatus = result;
    cachedAt = now;
  }
  return result;
}

function syncSubdirRecursive(srcDir, dstDir, stats) {
  let dstDirStat = null;
  try {
    dstDirStat = fs.lstatSync(dstDir);
  } catch {
    dstDirStat = null;
  }
  if (dstDirStat && (dstDirStat.isSymbolicLink() || !dstDirStat.isDirectory())) {
    removeEntrySafe(dstDir, dstDirStat);
  }
  fs.mkdirSync(dstDir, { recursive: true });
  const srcEntries = fs.readdirSync(srcDir, { withFileTypes: true });
  const wantedNames = new Set();

  for (const ent of srcEntries) {
    if (IGNORED_SYNC_NAMES.has(ent.name) || ent.isSymbolicLink() || (ent.isFile() && ent.name.toLowerCase().endsWith('.pyc'))) continue;
    wantedNames.add(ent.name);
    const srcPath = path.join(srcDir, ent.name);
    const dstPath = path.join(dstDir, ent.name);

    let dstStat = null;
    try {
      dstStat = fs.lstatSync(dstPath);
    } catch {
      dstStat = null;
    }

    if (dstStat && dstStat.isSymbolicLink()) {
      removeEntrySafe(dstPath, dstStat);
      dstStat = null;
    }

    if (ent.isDirectory()) {
      if (dstStat && !dstStat.isDirectory()) {
        removeEntrySafe(dstPath, dstStat);
      }
      syncSubdirRecursive(srcPath, dstPath, stats);
    } else if (ent.isFile()) {
      if (dstStat && dstStat.isDirectory()) {
        removeEntrySafe(dstPath, dstStat);
      }
      const srcBuf = fs.readFileSync(srcPath);
      let needsCopy = true;
      if (dstStat && dstStat.isFile() && dstStat.size === srcBuf.length) {
        try {
          const dstBuf = fs.readFileSync(dstPath);
          if (srcBuf.equals(dstBuf)) needsCopy = false;
        } catch {
          needsCopy = true;
        }
      }
      if (needsCopy) {
        fs.writeFileSync(dstPath, srcBuf);
        stats.copiedFiles += 1;
      } else {
        stats.unchangedFiles += 1;
      }
    }
  }

  for (const dstEnt of fs.readdirSync(dstDir, { withFileTypes: true })) {
    if (!wantedNames.has(dstEnt.name)) {
      removeEntrySafe(path.join(dstDir, dstEnt.name));
      stats.removedStale += 1;
    }
  }
}

export function syncToolkitToInstalledPlugin({ sourceDir, destDir, standaloneSkillDirs = null } = {}) {
  const src = path.resolve(sourceDir || resolveToolkitSourceDir());
  const dst = path.resolve(destDir || path.join(getConfigDir(), 'plugins', 'agy-toolkit'));

  validateSyncPaths(src, dst);
  if (!fs.existsSync(src)) {
    throw new Error(`Source directory not found: ${src}`);
  }
  let dstRootStat = null;
  try {
    dstRootStat = fs.lstatSync(dst);
  } catch {
    dstRootStat = null;
  }
  if (dstRootStat && (dstRootStat.isSymbolicLink() || !dstRootStat.isDirectory())) {
    removeEntrySafe(dst, dstRootStat);
  }

  fs.mkdirSync(dst, { recursive: true });
  const stats = { copiedFiles: 0, unchangedFiles: 0, removedStale: 0 };

  for (const sub of SYNC_SUBDIRS) {
    const srcSub = path.join(src, sub);
    const dstSub = path.join(dst, sub);
    if (fs.existsSync(srcSub) && fs.statSync(srcSub).isDirectory()) {
      syncSubdirRecursive(srcSub, dstSub, stats);
    }
  }

  const modSkillSrc = path.join(src, 'skills', 'modernizacao');
  const resolvedStandaloneDirs = Array.isArray(standaloneSkillDirs)
    ? standaloneSkillDirs
    : (destDir
        ? []
        : [
            path.join(getConfigDir(), 'skills', 'modernizacao'),
            path.join(os.homedir(), '.claude', 'skills', 'modernizacao'),
          ]);
  if (fs.existsSync(modSkillSrc) && fs.statSync(modSkillSrc).isDirectory()) {
    for (const rawStandaloneDir of resolvedStandaloneDirs) {
      if (!rawStandaloneDir) continue;
      const standaloneDir = path.resolve(rawStandaloneDir);
      if (fs.existsSync(standaloneDir)) {
        validateSyncPaths(modSkillSrc, standaloneDir);
        syncSubdirRecursive(modSkillSrc, standaloneDir, stats);
      }
    }
  }

  for (const file of SYNC_TOP_FILES) {
    const srcFile = path.join(src, file);
    const dstFile = path.join(dst, file);
    if (fs.existsSync(srcFile) && fs.statSync(srcFile).isFile()) {
      const srcBuf = fs.readFileSync(srcFile);
      let needsCopy = true;
      if (fs.existsSync(dstFile)) {
        try {
          if (srcBuf.equals(fs.readFileSync(dstFile))) needsCopy = false;
        } catch {
          needsCopy = true;
        }
      }
      if (needsCopy) {
        fs.writeFileSync(dstFile, srcBuf);
        stats.copiedFiles += 1;
      } else {
        stats.unchangedFiles += 1;
      }
    }
  }

  const res = {
    ok: true,
    sourceDir: src,
    destDir: dst,
    ...stats,
    syncedAt: new Date().toISOString(),
  };

  logActivity({
    module: 'toolkit',
    action: 'sync_plugin',
    status: 'ok',
    title: `Plugin sync · ${stats.copiedFiles} updated`,
    detail: `${src} -> ${dst} (removed ${stats.removedStale} stale)`,
  });

  return res;
}

export async function updateGithubRepos({
  target = 'all',
  syncPlugin = true,
  protectDirty = true,
  activeRepoPaths = [],
  pluginDestDir = '',
  execGitFn = null,
} = {}) {
  const cleanTarget = String(target || 'all').trim();

  if (cleanTarget === 'sync_plugin') {
    const syncResult = syncToolkitToInstalledPlugin({
      destDir: pluginDestDir || undefined,
    });
    return {
      ok: true,
      target: 'sync_plugin',
      results: [],
      syncResult,
    };
  }

  const statusBefore = await getGithubEcosystemStatus({ fetchRemote: true, force: true, execGitFn });
  const activeSet = new Set(
    (Array.isArray(activeRepoPaths) ? activeRepoPaths : [])
      .filter(Boolean)
      .map((p) => normPathCmp(p)),
  );

  const selectedRepos =
    cleanTarget === 'all'
      ? statusBefore.repos.filter((r) => r.behind > 0)
      : statusBefore.repos.filter(
          (r) =>
            r.id === cleanTarget ||
            r.name.toLowerCase() === cleanTarget.toLowerCase(),
        );

  if (cleanTarget !== 'all' && selectedRepos.length === 0) {
    throw new Error(`Repository not found: ${cleanTarget}`);
  }

  const runner = execGitFn || execFileAsync;
  const results = [];
  let toolkitUpdated = false;
  let toolkitRepoPath = '';

  for (const repo of selectedRepos) {
    if (activeSet.has(normRealCmp(repo.path)) || activeSet.has(normPathCmp(repo.path))) {
      results.push({
        id: repo.id,
        name: repo.name,
        updated: false,
        skippedReason: 'active_cycle',
        fromSha: repo.localSha,
        toSha: repo.localSha,
      });
      continue;
    }
    if (protectDirty && repo.dirtyCount < 0) {
      results.push({
        id: repo.id,
        name: repo.name,
        updated: false,
        skippedReason: 'dirty_check_failed',
        error: repo.error || 'Could not verify git worktree status.',
        fromSha: repo.localSha,
        toSha: repo.localSha,
      });
      continue;
    }
    if (protectDirty && repo.dirtyCount > 0) {
      results.push({
        id: repo.id,
        name: repo.name,
        updated: false,
        skippedReason: 'dirty_worktree',
        dirtyCount: repo.dirtyCount,
        fromSha: repo.localSha,
        toSha: repo.localSha,
      });
      continue;
    }
    if (repo.behind === 0) {
      results.push({
        id: repo.id,
        name: repo.name,
        updated: false,
        alreadyUpToDate: true,
        fromSha: repo.localSha,
        toSha: repo.localSha,
      });
      continue;
    }

    try {
      await runGit(runner, repo.path, ['pull', '--ff-only'], GIT_REMOTE_TIMEOUT_MS);
      const toSha = await runGit(runner, repo.path, ['rev-parse', '--short', 'HEAD']).catch(() => repo.remoteSha || repo.localSha);
      if (repo.isToolkit || repo.id === 'agy-toolkit') {
        toolkitUpdated = true;
        toolkitRepoPath = repo.path;
      }
      results.push({
        id: repo.id,
        name: repo.name,
        updated: true,
        fromSha: repo.localSha,
        toSha,
      });
    } catch (err) {
      results.push({
        id: repo.id,
        name: repo.name,
        updated: false,
        error: redactSecrets(err?.message || String(err)).slice(0, 180),
        fromSha: repo.localSha,
        toSha: repo.localSha,
      });
    }
  }

  let syncResult = null;
  const resolvedSource = toolkitRepoPath ? path.resolve(toolkitRepoPath) : resolveToolkitSourceDir();
  const resolvedDest = path.resolve(pluginDestDir || path.join(getConfigDir(), 'plugins', 'agy-toolkit'));
  let canSyncDest = true;
  try {
    validateSyncPaths(resolvedSource, resolvedDest);
  } catch {
    canSyncDest = false;
  }
  if (syncPlugin && toolkitUpdated && canSyncDest) {
    syncResult = syncToolkitToInstalledPlugin({
      sourceDir: resolvedSource,
      destDir: resolvedDest,
    });
  }

  if (!execGitFn) {
    resetGithubUpdaterCache();
  }

  const updatedCount = results.filter((r) => r.updated).length;
  const skippedCount = results.filter((r) => Boolean(r.skippedReason)).length;
  const errorCount = results.filter((r) => Boolean(r.error)).length;

  logActivity({
    module: 'toolkit',
    action: 'github_update',
    status: errorCount > 0 ? 'warn' : 'ok',
    title: `GitHub update · ${updatedCount} updated${skippedCount ? `, ${skippedCount} skipped` : ''}`,
    detail: results.map((r) => `${r.name}:${r.updated ? `${r.fromSha}->${r.toSha}` : (r.skippedReason || r.error || 'ok')}`).join(', ') || 'No updates pending',
  });

  return {
    ok: errorCount === 0,
    target: cleanTarget,
    results,
    syncResult,
  };
}

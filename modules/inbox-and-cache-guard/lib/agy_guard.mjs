import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeFilaCmdB64, readJsonSafe } from './cache_guard.mjs';
import { logActivity } from '../../shared/activity.mjs';
import { isEngineWorkerActive, tryCallEngineSync } from '../../shared/agy-engine-client.mjs';
import { readJsonObjSafe } from '../../shared/settings.mjs';
import { checkVisualCommitGate } from '../../vision-autoqa/hooks/autoqa.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TEMPLATE_CONFIG_PATH = path.resolve(__dirname, '..', '..', '..', 'config-templates', 'agy-guard.json');

export const DEFAULT_GUARD_CONFIG = Object.freeze({
  enabled: true,
  mode: 'balanced',
  contextWarnTokens: 90_000,
  contextWarnStepTokens: 40_000,
  sessionWarnUncachedTokens: 400_000,
  swapWarnUncachedTokens: 50_000,
  duplicateReadWindowTurns: 12,
  commandOverwrite: true,
  loopWarnThreshold: 3,
  hardLoopLimit: 4,
});

// Skip images (handled by media-slim) and paginated binary/document/media formats
// where replacing Path with a .txt stub would break host Document/Spreadsheet/Audio/Video readers.
const NON_TEXT_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.tif', '.tiff', '.heic', '.heif', '.ico', '.avif',
  '.pdf', '.docx', '.doc', '.pptx', '.ppt', '.odt', '.odp',
  '.xlsx', '.xls', '.ods',
  '.mp3', '.wav', '.m4a', '.aac', '.ogg', '.opus', '.flac',
  '.mp4', '.webm', '.mkv', '.mov', '.avi',
  '.zip', '.7z', '.tar', '.gz', '.exe', '.dll', '.bin', '.iso', '.wasm',
]);

const BYPASS_PROMPT_RE = /\[(?:no-guard|force-read)\]/i;
const MAX_STUB_FILES = 64;
const MAX_STATE_FILES = 32;
const MAX_FP_DEPTH = 6;
const MAX_FP_ENTRIES = 512;
const PRUNE_EVERY_N_TURNS = 16;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function isDisabledByEnv() {
  const v = String(process.env.AGY_GUARD_DISABLE || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

export function loadGuardConfig() {
  const templateDefaults = readJsonObjSafe(TEMPLATE_CONFIG_PATH) || {};
  const cfgDir = process.env.AGY_TOOLKIT_CONFIG_DIR || path.join(os.homedir(), '.gemini', 'config');
  const cfgPath = path.join(cfgDir, 'agy-guard.json');
  const userCfg = readJsonObjSafe(cfgPath) || {};
  return { ...DEFAULT_GUARD_CONFIG, ...templateDefaults, ...userCfg };
}

export function resolveSessionKey(payload = {}) {
  const convId = String(payload?.conversationId || '').trim();
  if (convId) return convId;
  const tp = String(payload?.transcriptPath || '').trim();
  if (tp) {
    return `tp_${crypto.createHash('sha1').update(tp.toLowerCase()).digest('hex').slice(0, 16)}`;
  }
  return '';
}

export function getGuardDataBaseDir() {
  return (
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'inbox-and-cache-guard')
  );
}

export function getGuardStatePath(sessionKey) {
  const safe = String(sessionKey || 'default').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64);
  return path.join(getGuardDataBaseDir(), `guard_state_${safe}.json`);
}

export function getGuardStubDir() {
  return path.join(os.tmpdir(), 'agy-guard-stubs');
}

export function isGuardBypassed(payload = {}, config = loadGuardConfig()) {
  if (isDisabledByEnv()) return true;
  if (!config || config.enabled === false) return true;
  const userInput = String(payload?.lastUserInput || '');
  if (BYPASS_PROMPT_RE.test(userInput)) return true;
  return false;
}

function normalizePathKey(p) {
  let resolved;
  try {
    resolved = fs.realpathSync(p);
  } catch {
    resolved = path.resolve(p);
  }
  const s = resolved.replace(/\\/g, '/');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function pruneDirByPrefix(dir, prefix, suffix, maxKeep) {
  try {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.startsWith(prefix) && e.name.endsWith(suffix))
      .map((e) => {
        const full = path.join(dir, e.name);
        try {
          return { full, mtimeMs: fs.statSync(full).mtimeMs };
        } catch {
          return { full, mtimeMs: 0 };
        }
      });
    if (entries.length <= maxKeep) return;
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (let i = maxKeep; i < entries.length; i++) {
      try {
        fs.rmSync(entries[i].full, { force: true });
      } catch {
        // ignore prune error
      }
    }
  } catch {
    // ignore
  }
}

function writeGuardStateAtomic(filePath, obj, { shouldPrune = false } = {}) {
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    let renamed = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(tmp, filePath);
        renamed = true;
        break;
      } catch (err) {
        if (err?.code !== 'EPERM' && err?.code !== 'EBUSY' && err?.code !== 'EACCES') break;
        Atomics.wait(SLEEP_BUF, 0, 0, 8 * (attempt + 1));
      }
    }
    if (!renamed) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
    }
    if (shouldPrune) {
      pruneDirByPrefix(dir, 'guard_state_', '.json', MAX_STATE_FILES);
    }
  } catch {
    // non-fatal
  }
}

function resolveGitContextJs(cwd) {
  let cur = cwd;
  for (let i = 0; i < 16; i++) {
    const dotGit = path.join(cur, '.git');
    try {
      const st = fs.statSync(dotGit);
      if (st.isDirectory()) {
        return { repoRoot: cur, gitDir: dotGit, commonDir: dotGit };
      }
      if (st.isFile()) {
        const raw = fs.readFileSync(dotGit, 'utf8');
        const m = raw.match(/^gitdir:\s*(.+)$/im);
        if (m) {
          const target = m[1].trim();
          const gitDir = path.isAbsolute(target) ? path.resolve(target) : path.resolve(cur, target);
          let commonDir = gitDir;
          try {
            const cdRaw = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8');
            const cdLine = cdRaw.split(/\r?\n/).find((l) => l.trim());
            if (cdLine) {
              const rel = cdLine.trim();
              commonDir = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(gitDir, rel);
            }
          } catch {
            // standard submodule or standalone gitdir without commondir
          }
          return { repoRoot: cur, gitDir, commonDir };
        }
      }
    } catch {
      // keep walking up
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function boundedWalkFingerprintJs(cwd) {
  let maxMtime = 0;
  let count = 0;
  let totalSize = 0;
  let hashMix = 2166136261 >>> 0;

  const mix = (v) => {
    hashMix ^= v >>> 0;
    hashMix = Math.imul(hashMix, 16777619) >>> 0;
  };

  const touchStat = (p) => {
    try {
      const st = fs.statSync(p);
      const mt = Math.floor(st.mtimeMs);
      if (mt > maxMtime) maxMtime = mt;
      count += 1;
      if (st.isFile()) {
        totalSize += st.size;
        mix((mt ^ st.size) >>> 0);
      }
      return st;
    } catch {
      return null;
    }
  };
  touchStat(cwd);

  const isSkip = (name) =>
    name === '.git' ||
    name === 'node_modules' ||
    name === 'target' ||
    name === '.venv' ||
    name === '__pycache__' ||
    name === 'dist' ||
    name === '_deps' ||
    name === 'vendor' ||
    name === 'third_party' ||
    name.startsWith('build') ||
    name.startsWith('guard_state_');

  const stack = [[cwd, 0]];
  while (stack.length > 0 && count < MAX_FP_ENTRIES) {
    const [dir, depth] = stack.pop();
    if (depth >= MAX_FP_DEPTH) continue;
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of ents) {
      if (count >= MAX_FP_ENTRIES) break;
      if (isSkip(ent.name) || ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      const st = touchStat(full);
      if (st?.isDirectory() && depth + 1 < MAX_FP_DEPTH) {
        stack.push([full, depth + 1]);
      }
    }
  }
  return { fp: `${maxMtime}:${count}:${totalSize}:${hashMix.toString(16)}`, maxMtime };
}

/**
 * Accurate Git + linked worktree (`commondir`) + unstaged working-tree fingerprint on
 * repeating commands, with a bounded walk fallback for non-Git directories or when
 * `git` CLI is unavailable.
 * Returns `{ fp, maxMtime }`.
 */
function workspaceFingerprintJs(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return { fp: 'missing', maxMtime: 0 };

  const gitCtx = resolveGitContextJs(cwd);
  if (gitCtx) {
    let maxMtime = 0;
    const parts = [];
    const touch = (label, p) => {
      try {
        const st = fs.statSync(p);
        const mt = Math.floor(st.mtimeMs);
        if (mt > maxMtime) maxMtime = mt;
        parts.push(`${label}:${mt}:${st.size}`);
      } catch {
        // absent
      }
    };
    touch('cwd', cwd);
    touch('idx', path.join(gitCtx.gitDir, 'index'));
    const headPath = path.join(gitCtx.gitDir, 'HEAD');
    touch('head', headPath);
    touch('merge', path.join(gitCtx.gitDir, 'MERGE_HEAD'));
    touch('packed', path.join(gitCtx.gitDir, 'packed-refs'));
    const hasCommon = gitCtx.commonDir !== gitCtx.gitDir;
    if (hasCommon) {
      touch('cpacked', path.join(gitCtx.commonDir, 'packed-refs'));
    }
    try {
      const headTxt = fs.readFileSync(headPath, 'utf8').trim();
      if (headTxt.startsWith('ref:')) {
        const refRel = headTxt.slice(4).trim();
        if (refRel && !refRel.includes('..')) {
          touch('ref', path.join(gitCtx.gitDir, refRel));
          if (hasCommon) {
            touch('cref', path.join(gitCtx.commonDir, refRel));
          }
        }
      }
    } catch {
      // ignore
    }

    try {
      const rawStatus = execFileSync(
        'git',
        ['--no-optional-locks', 'status', '--porcelain=v1', '-z'],
        {
          cwd: gitCtx.repoRoot,
          timeout: 1200,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      let wtCount = 0;
      let wtHash = 2166136261 >>> 0;
      const mixU32 = (v) => {
        wtHash ^= v >>> 0;
        wtHash = Math.imul(wtHash, 16777619) >>> 0;
      };
      const mixStr = (s) => {
        for (let i = 0; i < s.length; i++) {
          wtHash ^= s.charCodeAt(i);
          wtHash = Math.imul(wtHash, 16777619) >>> 0;
        }
      };
      const tokens = rawStatus.toString('utf8').split('\0');
      let skipNext = false;
      for (const tok of tokens) {
        if (!tok) continue;
        if (skipNext) {
          mixStr(tok);
          skipNext = false;
          continue;
        }
        if (wtCount >= MAX_FP_ENTRIES) {
          mixU32(tok.length);
          wtCount += 1;
          continue;
        }
        if (tok.length < 4) continue;
        const x = tok[0];
        const y = tok[1];
        if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
          skipNext = true;
        }
        mixStr(tok);
        const rel = tok.slice(3);
        const full = path.join(gitCtx.repoRoot, rel);
        try {
          const st = fs.statSync(full);
          const mt = Math.floor(st.mtimeMs);
          if (mt > maxMtime) maxMtime = mt;
          mixU32((mt ^ st.size) >>> 0);
        } catch {
          mixU32(0xdeadbeef);
        }
        wtCount += 1;
      }
      return {
        fp: `git|${maxMtime}|${parts.join('|')}|wt:${wtCount}:${wtHash.toString(16)}`,
        maxMtime,
      };
    } catch {
      const walk = boundedWalkFingerprintJs(cwd);
      if (walk.maxMtime > maxMtime) maxMtime = walk.maxMtime;
      return { fp: `git|${maxMtime}|${parts.join('|')}|walk:${walk.fp}`, maxMtime };
    }
  }

  return boundedWalkFingerprintJs(cwd);
}

function directGuardRead(params) {
  let st;
  try {
    st = fs.statSync(params.filePath);
    if (!st.isFile()) return { action: 'allow', count: 0, unchanged: false };
  } catch {
    return { action: 'allow', count: 0, unchanged: false };
  }

  const size = st.size;
  const mtimeMs = Math.floor(st.mtimeMs);
  const canon = normalizePathKey(params.filePath);
  const readKey = `${canon}|${params.startLine ?? 0}|${params.endLine ?? 0}|${params.byteOffset ?? 0}`;
  const windowTurns = Math.max(1, Number(params.duplicateReadWindowTurns) || 12);
  const hardLimit = Math.max(2, Number(params.hardLoopLimit) || 4);
  const allowOverwrite = params.commandOverwrite !== false;

  const sess = readJsonSafe(params.statePath) || { turnSeq: 0, reads: {} };
  sess.turnSeq = (Number(sess.turnSeq) || 0) + 1;
  sess.reads = sess.reads && typeof sess.reads === 'object' ? sess.reads : {};
  const curTurn = sess.turnSeq;

  for (const [k, v] of Object.entries(sess.reads)) {
    if (curTurn - (Number(v?.lastTurn) || 0) > windowTurns) {
      delete sess.reads[k];
    }
  }

  let unchanged = false;
  let newCount = 1;
  const prev = sess.reads[readKey];
  if (prev && prev.size === size && prev.mtimeMs === mtimeMs) {
    unchanged = true;
    newCount = (Number(prev.count) || 1) + 1;
    prev.count = newCount;
    prev.lastTurn = curTurn;
  } else {
    sess.reads[readKey] = { size, mtimeMs, count: 1, lastTurn: curTurn };
  }
  writeGuardStateAtomic(params.statePath, sess, { shouldPrune: curTurn % PRUNE_EVERY_N_TURNS === 0 });

  if (!unchanged || newCount <= 1) {
    return { action: 'allow', count: newCount, unchanged: false, fileSize: size };
  }

  if (newCount >= hardLimit && allowOverwrite) {
    const basename = path.basename(params.filePath);
    const rangeLabel =
      params.startLine && params.endLine
        ? `L${params.startLine}-L${params.endLine}`
        : params.startLine
          ? `L${params.startLine}+`
          : params.endLine
            ? `L1-L${params.endLine}`
            : 'arquivo inteiro';
    const stubBody = `[agy-guard] ${basename} (${rangeLabel}, ${size} B) está 100% inalterado desde as leituras anteriores nesta sessão. Use o conteúdo já lido no contexto ou informe outro intervalo StartLine/EndLine (use [force-read] no prompt se precisar forçar).\n`;
    const stubDir = params.stubDir || getGuardStubDir();
    try {
      fs.mkdirSync(stubDir, { recursive: true });
      const hash = crypto.createHash('sha1').update(`${params.sessionKey}|${readKey}`).digest('hex').slice(0, 16);
      const stubPath = path.join(stubDir, `stub_${hash}.txt`);
      fs.writeFileSync(stubPath, stubBody, 'utf8');
      pruneDirByPrefix(stubDir, 'stub_', '.txt', MAX_STUB_FILES);
      return {
        action: 'overwrite',
        count: newCount,
        unchanged: true,
        fileSize: size,
        stubPath,
        savedBytes: Math.max(0, size - Buffer.byteLength(stubBody, 'utf8')),
        reason: `[agy-guard] Arquivo inalterado desde leituras anteriores (#${newCount}x, 0 bytes mudaram); substituído por stub curto para economizar tokens (use [force-read] para forçar).`,
      };
    } catch {
      // fall through to warn
    }
  }

  return {
    action: 'warn',
    count: newCount,
    unchanged: true,
    fileSize: size,
    savedBytes: 0,
    reason: '[agy-guard] Arquivo inalterado desde leitura recente nesta sessão (0 bytes mudaram); reutilize o trecho já presente no contexto.',
  };
}

function directGuardCommand(params) {
  const normCmd = String(params.command || '').replace(/\s+/g, ' ').trim();
  if (!normCmd) return { action: 'allow', count: 0, unchanged: false };
  const warnThreshold = Math.max(2, Number(params.loopWarnThreshold) || 3);
  const sess = readJsonSafe(params.statePath) || { turnSeq: 0, reads: {} };
  sess.turnSeq = (Number(sess.turnSeq) || 0) + 1;
  const nowMs = Date.now();
  let unchanged = false;
  let streak = 1;

  if (sess.lastCommand !== normCmd) {
    // 0ms fast path: skip workspace fingerprinting completely on non-repeating commands
    sess.lastCommand = normCmd;
    sess.lastCommandAtMs = nowMs;
    sess.commandStreak = 1;
    if (warnThreshold <= 2) {
      sess.lastWorkspaceFp = workspaceFingerprintJs(params.cwd).fp;
    } else {
      sess.lastWorkspaceFp = '';
    }
    streak = 1;
  } else {
    const { fp, maxMtime } = workspaceFingerprintJs(params.cwd);
    if (!sess.lastWorkspaceFp) {
      const prevAt = Number(sess.lastCommandAtMs) || 0;
      if (prevAt > 0 && maxMtime > prevAt) {
        unchanged = false;
        streak = 1;
      } else {
        unchanged = true;
        streak = Math.max(1, Number(sess.commandStreak) || 1) + 1;
      }
      sess.lastWorkspaceFp = fp;
      sess.lastCommandAtMs = nowMs;
      sess.commandStreak = streak;
    } else if (sess.lastWorkspaceFp === fp) {
      unchanged = true;
      streak = (Number(sess.commandStreak) || 1) + 1;
      sess.lastCommandAtMs = nowMs;
      sess.commandStreak = streak;
    } else {
      unchanged = false;
      streak = 1;
      sess.lastWorkspaceFp = fp;
      sess.lastCommandAtMs = nowMs;
      sess.commandStreak = 1;
    }
  }
  writeGuardStateAtomic(params.statePath, sess, { shouldPrune: sess.turnSeq % PRUNE_EVERY_N_TURNS === 0 });

  if (streak >= warnThreshold) {
    return {
      action: 'warn',
      count: streak,
      unchanged: true,
      reason: `[agy-guard] Loop detectado (${streak}x consecutivas sem mudanças no workspace): \`${normCmd.slice(0, 80)}\` — ajuste a estratégia antes de repetir.`,
    };
  }
  return { action: 'allow', count: streak, unchanged };
}

/**
 * Uses warm persistent `agy-engine` worker IPC (<0.4ms) when already running in this process
 * (or explicitly requested via `useEngine: true`), and runs direct <0.4ms native-Node checks
 * in one-shot `PreToolUse` CLI hook processes to avoid spawning a Worker + OS process per read.
 */
function runGuardCheck(params, directFn, options = {}) {
  if (options.useEngine === true || (options.useEngine !== false && isEngineWorkerActive())) {
    const eng = tryCallEngineSync('guard_check', params);
    if (eng.used && eng.ok && eng.result) {
      return eng.result;
    }
  }
  return directFn(params);
}

/**
 * Native `agy-guard` duplicate-read deduplication for `read_file` / `view_file`.
 * Stateless payloads without `conversationId` or `transcriptPath` pass through silently.
 */
export function processAgyGuardRead(payload = {}, options = {}) {
  const allow = { decision: 'allow' };
  const config = options.config || loadGuardConfig();
  if (isGuardBypassed(payload, config)) return allow;

  const sessionKey = resolveSessionKey(payload);
  if (!sessionKey) return allow;

  const args = payload?.toolCall?.args || {};
  const pathKey = typeof args.Path === 'string' ? 'Path' : typeof args.AbsolutePath === 'string' ? 'AbsolutePath' : '';
  if (!pathKey) return allow;

  // Never intercept paginated binary/document/spreadsheet/audio/video reads
  if (args.DocumentOptions || args.SpreadsheetOptions || args.AudioOptions || args.VideoOptions) {
    return allow;
  }

  const rawPath = String(args[pathKey] || '').trim();
  if (!rawPath) return allow;

  const ext = path.extname(rawPath).toLowerCase();
  if (NON_TEXT_EXTS.has(ext)) return allow;

  const resolved = path.isAbsolute(rawPath)
    ? path.normalize(rawPath)
    : path.resolve(String(payload.cwd || process.cwd()), rawPath);

  const stubDir = path.resolve(options.stubDir || getGuardStubDir());
  const normResolved = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const normStubDir = process.platform === 'win32' ? stubDir.toLowerCase() : stubDir;
  if (normResolved.startsWith(normStubDir + path.sep) || normResolved === normStubDir) {
    return allow;
  }

  const rawStart = args.StartLine ?? args.startLine;
  const rawEnd = args.EndLine ?? args.endLine;
  const rawOffset = args.ByteOffset ?? args.byteOffset;
  const startLine = Number.isFinite(Number(rawStart)) && Number(rawStart) > 0 ? Math.trunc(Number(rawStart)) : undefined;
  const endLine = Number.isFinite(Number(rawEnd)) && Number(rawEnd) > 0 ? Math.trunc(Number(rawEnd)) : undefined;
  const byteOffset = Number.isFinite(Number(rawOffset)) && Number(rawOffset) > 0 ? Math.trunc(Number(rawOffset)) : undefined;

  const statePath = options.statePath || getGuardStatePath(sessionKey);
  const res = runGuardCheck(
    {
      kind: 'read',
      sessionKey,
      statePath,
      filePath: resolved,
      startLine,
      endLine,
      byteOffset,
      stubDir,
      duplicateReadWindowTurns: config.duplicateReadWindowTurns,
      commandOverwrite: config.commandOverwrite,
      hardLoopLimit: config.hardLoopLimit,
    },
    directGuardRead,
    options,
  );

  if (res.action === 'overwrite' && res.stubPath) {
    logActivity({
      module: 'cache-guard',
      action: 'agy_guard_dup_read_stub',
      status: 'ok',
      title: `agy-guard stub · ${path.basename(resolved)} (#${res.count}x)`,
      detail: `${res.fileSize ?? 0} B inalterado → stub curto`,
      savedBytes: Number(res.savedBytes || 0),
    });
    // Reset any StartLine/EndLine/ByteOffset so the host reads line 1 of the 1-line stub cleanly
    const overwrite = { [pathKey]: res.stubPath };
    if (args.StartLine !== undefined) overwrite.StartLine = 1;
    if (args.startLine !== undefined) overwrite.startLine = 1;
    if (args.EndLine !== undefined) overwrite.EndLine = 10;
    if (args.endLine !== undefined) overwrite.endLine = 10;
    if (args.ByteOffset !== undefined) overwrite.ByteOffset = 0;
    if (args.byteOffset !== undefined) overwrite.byteOffset = 0;
    return {
      decision: 'allow',
      reason: res.reason,
      overwrite,
    };
  }

  if (res.action === 'warn' && res.reason) {
    logActivity({
      module: 'cache-guard',
      action: 'agy_guard_dup_read_warn',
      status: 'warn',
      title: `agy-guard leitura repetida · ${path.basename(resolved)} (#${res.count}x)`,
      detail: '0 bytes mudaram desde leitura recente',
    });
    return {
      decision: 'allow',
      reason: res.reason,
    };
  }

  return allow;
}

/**
 * Native `agy-guard` semantic command-loop detector for `run_command`.
 * Stateless payloads without `conversationId` or `transcriptPath` pass through silently.
 */
export function processAgyGuardCommand(payload = {}, options = {}) {
  const allow = { decision: 'allow' };
  const rawCmd = String(payload?.toolCall?.args?.CommandLine || '').trim();
  if (!rawCmd) return allow;

  const decoded = decodeFilaCmdB64(rawCmd);
  const effectiveCmd = (decoded || rawCmd).replace(/\s+/g, ' ').trim();
  if (!effectiveCmd) return allow;

  // Visual Auto-QA commit/push gate runs per-workspace (does not require a sessionKey)
  try {
    const gateRes = checkVisualCommitGate(payload, effectiveCmd, options.visionOptions || {});
    if (gateRes && gateRes.decision && gateRes.decision !== 'allow') {
      return gateRes;
    }
  } catch {
    // Fail open on visual commit gate errors
  }

  const config = options.config || loadGuardConfig();
  if (isGuardBypassed(payload, config)) return allow;

  const sessionKey = resolveSessionKey(payload);
  if (!sessionKey) return allow;

  const cwd = path.resolve(String(payload.cwd || process.cwd()));
  const statePath = options.statePath || getGuardStatePath(sessionKey);

  const res = runGuardCheck(
    {
      kind: 'command',
      sessionKey,
      statePath,
      command: effectiveCmd,
      cwd,
      loopWarnThreshold: config.loopWarnThreshold,
    },
    directGuardCommand,
    options,
  );

  if (res.action === 'warn' && res.reason) {
    logActivity({
      module: 'cache-guard',
      action: 'agy_guard_cmd_loop_warn',
      status: 'warn',
      title: `agy-guard loop comando (#${res.count}x)`,
      detail: effectiveCmd.slice(0, 140),
    });
    return {
      decision: 'allow',
      reason: res.reason,
    };
  }

  return allow;
}

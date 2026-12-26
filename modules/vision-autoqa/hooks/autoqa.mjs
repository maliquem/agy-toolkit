import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { logActivity } from '../../shared/activity.mjs';
import { loadToolkitSettings } from '../../shared/settings.mjs';
import { isSubagentTranscript } from '../../inbox-and-cache-guard/lib/inbox.mjs';
import { classifyVisualFile, recommendedProfileForCategories } from '../lib/classifier.mjs';
import {
  isPathInsideWorkspace,
  loadWorkspaceState,
  markVisualDirty,
  recordVerificationAttempt,
  refreshDirtyFilesFingerprint,
  saveWorkspaceState,
} from '../lib/state.mjs';
import { spawnVerifyVisualBackground } from '../lib/runner.mjs';

export const EDIT_TOOL_NAMES = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'Edit',
  'Write',
  'MultiEdit',
]);

export const VISION_TOOL_NAMES = new Set([
  'av_verify_visual',
  'av_capture_html',
  'av_check_dump',
  'av_check_l10n',
  'av_run_scene',
  'av_run_batch',
  'av_diff_golden',
]);

const COMPACT_RE = /^\/compact(?:\s|$)/i;
const NO_GUARD_RE = /\[(?:no-guard|skip-visual-qa)\]/i;
const SUBAGENT_PATH_RE = /(?:^|[\\/])subagents?(?:[\\/]|[_-])/i;
const INLINE_SKIP_RE = /(?:^|[;&\s])(?:\$env:)?AGY_VISION_SKIP\s*=\s*['"]?1['"]?(?:\s|[;&]|$)/i;
const VISION_CLI_RE = /\bagy-vision(?:\.exe)?\b[^\n;|&]*\b(verify-visual|capture-html|check-dump|check-l10n|run-scene|run-batch|diff-golden)\b/i;

export function normalizeVisionToolName(rawName) {
  const s = String(rawName || '').trim();
  if (!s) return '';
  if (VISION_TOOL_NAMES.has(s)) return s;
  // Strip MCP server prefixes: mcp__agy-toolkit_vision__av_verify_visual, vision/av_verify_visual, etc.
  const parts = s.split(/(?:__|\/|:)/);
  const tail = parts[parts.length - 1] || '';
  if (VISION_TOOL_NAMES.has(tail)) return tail;
  for (const name of VISION_TOOL_NAMES) {
    if (s.endsWith(`_${name}`) || s.endsWith(`-${name}`)) return name;
  }
  return '';
}

export function isEditToolName(rawName) {
  return EDIT_TOOL_NAMES.has(String(rawName || '').trim());
}

export function isVisualQaEnabled(options = {}) {
  const env = options.env || process.env;
  if (env.AGY_VISION_AUTOQA === '0' || env.AGY_VISION_AUTOQA === 'false') return false;
  if (env.AGY_VISION_SKIP === '1' || env.AGY_VISION_SKIP === 'true') return false;
  const settings = options.settings || loadToolkitSettings();
  return settings.visualAutoQa !== false;
}

export function isCommitGateEnabled(options = {}) {
  if (!isVisualQaEnabled(options)) return false;
  const settings = options.settings || loadToolkitSettings();
  return settings.visualAutoQaGateCommit !== false;
}

function isUnsafeWorkspaceRoot(dirPath) {
  const norm = path.resolve(dirPath);
  const parsed = path.parse(norm);
  if (norm === parsed.root) return true;
  const home = path.resolve(os.homedir());
  const cmp = process.platform === 'win32' ? norm.toLowerCase() : norm;
  const homeCmp = process.platform === 'win32' ? home.toLowerCase() : home;
  return cmp === homeCmp;
}

function findProjectRootForFile(filePath) {
  let cur = path.dirname(path.resolve(filePath));
  for (let i = 0; i < 6; i++) {
    if (isUnsafeWorkspaceRoot(cur)) break;
    for (const marker of ['.git', 'package.json', 'Cargo.toml', 'CMakeLists.txt', 'pyproject.toml']) {
      if (fs.existsSync(path.join(cur, marker))) return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return '';
}

export function resolveWorkspaceDirForPayload(payload = {}, targetFilePath = '', options = {}) {
  if (options.workspaceDir) return path.resolve(String(options.workspaceDir));

  const candidates = [];
  for (const key of ['workspacePaths', 'workspace_paths', 'workspaceRoots', 'workspace_roots']) {
    if (Array.isArray(payload[key])) {
      for (const p of payload[key]) {
        if (typeof p === 'string' && p.trim()) candidates.push(p.trim());
      }
    }
  }
  if (typeof payload.cwd === 'string' && payload.cwd.trim()) candidates.push(payload.cwd.trim());

  const validDirs = [];
  for (const raw of candidates) {
    let clean = raw;
    if (/^file:\/\//i.test(clean)) {
      try {
        clean = decodeURIComponent(clean.replace(/^file:\/\//i, ''));
        if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(clean)) clean = clean.slice(1);
      } catch {
        continue;
      }
    }
    if (!path.isAbsolute(clean)) continue;
    const resolved = path.resolve(clean);
    if (isUnsafeWorkspaceRoot(resolved)) continue;
    validDirs.push(resolved);
  }

  // Prefer workspace root that actually contains targetFilePath when multiple roots exist
  if (targetFilePath) {
    const absTarget = path.isAbsolute(targetFilePath)
      ? path.resolve(targetFilePath)
      : (validDirs[0] ? path.resolve(validDirs[0], targetFilePath) : '');
    if (absTarget) {
      for (const dir of validDirs) {
        if (isPathInsideWorkspace(absTarget, dir)) return dir;
      }
      const detected = findProjectRootForFile(absTarget);
      if (detected) return detected;
    }
  }

  return validDirs[0] || '';
}

export function extractEditedFilePath(args = {}) {
  if (!args || typeof args !== 'object') return '';
  for (const key of ['Path', 'TargetFile', 'path', 'file_path', 'filePath', 'AbsolutePath', 'target_file']) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      return args[key].trim();
    }
  }
  return '';
}

export function extractVisionTargetPaths(args = {}, cwd = '') {
  if (!args || typeof args !== 'object') return [];
  const rawItems = [];
  if (Array.isArray(args.targets)) rawItems.push(...args.targets);
  if (Array.isArray(args.files)) rawItems.push(...args.files);
  if (Array.isArray(args.paths)) rawItems.push(...args.paths);
  for (const key of ['target', 'path', 'dump_dir', 'dumpDir', 'input', 'html_path', 'htmlPath', 'image', 'manifest']) {
    if (typeof args[key] === 'string' && args[key].trim()) rawItems.push(args[key].trim());
  }
  return rawItems
    .map((item) => String(item || '').trim())
    .filter(Boolean)
    .map((p) => (path.isAbsolute(p) ? path.resolve(p) : (cwd ? path.resolve(cwd, p) : p)));
}

function stripHeredocBodies(cmd) {
  const lines = String(cmd || '').split(/\r?\n/);
  const kept = [];
  let endTag = null;
  for (const line of lines) {
    if (endTag !== null) {
      if (line.trim() === endTag) endTag = null;
      continue;
    }
    const m = line.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_-]*)['"]?/);
    if (m) endTag = m[1];
    kept.push(line);
  }
  return kept.join('\n');
}

function tokenizeSimpleShellSegment(seg) {
  const tokens = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (quote) {
      if (ch === quote) {
        quote = '';
      } else if (ch === '\\' && quote === '"' && i + 1 < seg.length) {
        cur += seg[++i];
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function splitShellSegments(cmd) {
  const out = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = '';
      else if (ch === '\\' && quote === '"' && i + 1 < cmd.length) cur += cmd[++i];
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '|' || ch === '&') {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      if ((ch === '|' || ch === '&') && cmd[i + 1] === ch) i += 1;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/**
 * Detects real `git commit` / `git push` invocations (ignoring commit message text, heredocs,
 * `--help`, `--dry-run`, or quoted strings) and resolves optional `git -C <dir>` targets.
 */
export function extractGitCommitOrPush(commandLine, baseCwd = '') {
  const cleaned = stripHeredocBodies(commandLine);
  const skipByInlineEnv = INLINE_SKIP_RE.test(cleaned);
  const segments = splitShellSegments(cleaned);

  for (const seg of segments) {
    const tokens = tokenizeSimpleShellSegment(seg);
    if (tokens.length < 2) continue;

    // Skip leading env assignments like FOO=bar or $env:FOO='bar'
    let idx = 0;
    while (idx < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]) || /^\$env:/i.test(tokens[idx]))) {
      idx += 1;
    }
    if (idx >= tokens.length) continue;

    const exe = path.basename(tokens[idx]).toLowerCase();
    if (exe !== 'git' && exe !== 'git.exe') continue;
    idx += 1;

    let targetDir = '';
    while (idx < tokens.length && tokens[idx].startsWith('-')) {
      const flag = tokens[idx];
      if (flag === '-C' && idx + 1 < tokens.length) {
        const rawDir = tokens[idx + 1];
        targetDir = path.isAbsolute(rawDir) ? path.resolve(rawDir) : (baseCwd ? path.resolve(baseCwd, rawDir) : rawDir);
        idx += 2;
        continue;
      }
      if (flag.startsWith('-C') && flag.length > 2) {
        const rawDir = flag.slice(2);
        targetDir = path.isAbsolute(rawDir) ? path.resolve(rawDir) : (baseCwd ? path.resolve(baseCwd, rawDir) : rawDir);
        idx += 1;
        continue;
      }
      if (flag === '-c' || flag === '--git-dir' || flag === '--work-tree' || flag === '--namespace') {
        idx += 2;
        continue;
      }
      idx += 1;
    }

    const sub = String(tokens[idx] || '').toLowerCase();
    if (sub !== 'commit' && sub !== 'push') continue;

    const rest = tokens.slice(idx + 1);
    if (rest.some((t) => t === '--help' || t === '-h' || t === '--dry-run' || t === '-n')) {
      continue;
    }

    return {
      matched: true,
      action: sub,
      targetDir,
      skipByInlineEnv,
    };
  }

  return { matched: false, action: null, targetDir: '', skipByInlineEnv };
}

/**
 * Unified PreToolUse handler for visual edits (`edit_file`/`write_file`/etc.),
 * `agy-vision` MCP verification calls (`av_verify_visual`/etc.), and direct `agy-vision` CLI runs.
 * Always fails open and never blocks edits (<3ms hot-path).
 */
export function processVisionAutoQaPreToolUse(payload = {}, options = {}) {
  const allow = { decision: 'allow' };
  const toolName = String(payload?.toolCall?.name || '').trim();
  if (!toolName) return allow;
  if (!isVisualQaEnabled(options)) return allow;

  const args = payload?.toolCall?.args || {};

  // 1. Visual file edit/write -> fast classify & mark workspace dirty
  if (isEditToolName(toolName)) {
    const rawFile = extractEditedFilePath(args);
    if (!rawFile) return allow;

    const wsDir = resolveWorkspaceDirForPayload(payload, rawFile, options);
    if (!wsDir) return allow;

    const absFile = path.isAbsolute(rawFile) ? path.resolve(rawFile) : path.resolve(wsDir, rawFile);
    const cls = classifyVisualFile(absFile, { workspaceDir: wsDir });
    if (!cls.visual) return allow;

    const state = markVisualDirty(wsDir, absFile, cls, options);
    if (options.log !== false) {
      logActivity({
        module: 'vision-autoqa',
        action: 'mark_dirty',
        status: 'ok',
        title: `Visual QA dirty · ${path.basename(absFile)}`,
        detail: `${cls.category} (${state.dirtyFiles.length} pending)`,
      });
    }

    // Optional detached background verification for directly auditable artifacts when explicitly enabled
    const env = options.env || process.env;
    if (
      (options.backgroundVerify === true || env.AGY_VISION_AUTOQA_BG === '1') &&
      cls.directlyAuditable &&
      fs.existsSync(absFile)
    ) {
      spawnVerifyVisualBackground([absFile], {
        workspaceDir: wsDir,
        categories: state.categories,
        stateDir: options.stateDir,
        env,
      });
    }
    return allow;
  }

  // 2. agy-vision MCP tool invocation -> record verification attempt
  const visionTool = normalizeVisionToolName(toolName);
  if (visionTool) {
    const targets = extractVisionTargetPaths(args, payload.cwd || '');
    const wsDir = resolveWorkspaceDirForPayload(payload, targets[0] || '', options);
    if (!wsDir) return allow;
    recordVerificationAttempt(wsDir, { toolName: visionTool, targets }, options);
    if (options.log !== false) {
      logActivity({
        module: 'vision-autoqa',
        action: 'verify_start',
        status: 'ok',
        title: `Visual QA · ${visionTool}`,
        detail: targets.length > 0 ? path.basename(targets[0]) : path.basename(wsDir),
      });
    }
    return allow;
  }

  // 3. Direct CLI `agy-vision verify-visual` / `capture-html` / etc. via run_command
  if (toolName === 'run_command') {
    const cmdLine = String(args.CommandLine || '');
    const m = cmdLine.match(VISION_CLI_RE);
    if (m) {
      const wsDir = resolveWorkspaceDirForPayload(payload, '', options);
      if (wsDir) {
        recordVerificationAttempt(wsDir, { toolName: `cli:${m[1].toLowerCase()}`, targets: [] }, options);
      }
    }
  }

  return allow;
}

/**
 * Commit / push gate called from `agy_guard.mjs` on `run_command`.
 * Blocks `git commit` / `git push` when visual QA state is `dirty` or `failed`
 * unless disabled via settings (`visualAutoQa` / `visualAutoQaGateCommit`) or `AGY_VISION_SKIP=1`.
 */
export function checkVisualCommitGate(payload = {}, effectiveCmd = '', options = {}) {
  const allow = { decision: 'allow' };
  const cmd = String(effectiveCmd || payload?.toolCall?.args?.CommandLine || '').trim();
  if (!cmd) return allow;

  const gitHit = extractGitCommitOrPush(cmd, payload.cwd || '');
  if (!gitHit.matched || gitHit.skipByInlineEnv) return allow;

  if (!isCommitGateEnabled(options)) return allow;
  if (NO_GUARD_RE.test(String(payload?.lastUserInput || ''))) return allow;

  const wsDir = gitHit.targetDir || resolveWorkspaceDirForPayload(payload, '', options);
  if (!wsDir) return allow;

  const state = loadWorkspaceState(wsDir, { ...options, reconcile: true });
  if (state.status !== 'dirty' && state.status !== 'failed') {
    return allow;
  }

  const profile = recommendedProfileForCategories(state.categories);
  const cats = state.categories.length > 0 ? state.categories.join(',') : 'visual';
  const fileCount = state.dirtyFiles.length;
  const actionLabel = gitHit.action === 'push' ? 'Push' : 'Commit';

  let reason;
  if (state.status === 'failed') {
    const summaryPart = state.lastDefectSummary ? `: ${state.lastDefectSummary}` : '';
    reason = `[agy-vision auto-qa] ${actionLabel} blocked: visual QA failed (${state.lastDefectCount} defects, iter ${state.iteration}/${state.maxIterations}${summaryPart}). Inspect diag_summary.png via flash subagent, fix all defects, re-run av_verify_visual until 0 defects, then retry (or set AGY_VISION_SKIP=1).`;
  } else {
    reason = `[agy-vision auto-qa] ${actionLabel} blocked: ${fileCount || 1} unverified visual file(s) (${cats}). Run av_verify_visual (profile=${profile}) and fix any defects in the closed loop until clean before ${gitHit.action}ting (or set AGY_VISION_SKIP=1).`;
  }

  if (options.log !== false) {
    logActivity({
      module: 'vision-autoqa',
      action: 'commit_gate_block',
      status: 'warn',
      title: `Visual QA gate · ${gitHit.action} blocked`,
      detail: `${state.status} (${cats}, ${fileCount} files)`,
    });
  }

  return {
    decision: 'deny',
    reason,
  };
}

/**
 * Prompt-cache-safe PreInvocation handler:
 * - Zero injection when clean, passed, verifying, non-visual, subagent, or disabled.
 * - Injects ONE ultra-compact (~45-65 token) system message per unique `(status, changeFingerprint, iteration)`.
 */
export function processVisionAutoQaPreInvocation(payload = {}, options = {}) {
  if (!isVisualQaEnabled(options)) return {};
  if (COMPACT_RE.test(String(payload?.lastUserInput || '').trim())) return {};
  const tp = String(payload?.transcriptPath || '');
  if (tp && (SUBAGENT_PATH_RE.test(tp) || isSubagentTranscript(tp))) return {};

  const wsDir = resolveWorkspaceDirForPayload(payload, '', options);
  if (!wsDir) return {};

  const state = loadWorkspaceState(wsDir, { ...options, reconcile: true });
  if (state.status !== 'dirty' && state.status !== 'failed') {
    return {};
  }

  // Refresh fingerprint from disk so post-edit mtime/size is reflected accurately
  refreshDirtyFilesFingerprint(state);

  const injectKey = `${state.status}:${state.changeFingerprint}:${state.iteration}`;
  if (state.lastInjectedKey === injectKey) {
    return {};
  }

  state.lastInjectedKey = injectKey;
  saveWorkspaceState(wsDir, state, options);

  const cats = state.categories.length > 0 ? state.categories.join(',') : 'visual';
  const filesSample = state.dirtyFiles
    .slice(0, 3)
    .map((f) => path.basename(f.path))
    .join(', ');
  const extra = state.dirtyFiles.length > 3 ? ` +${state.dirtyFiles.length - 3}` : '';
  const profile = recommendedProfileForCategories(state.categories);

  let msg;
  if (state.status === 'failed') {
    const summaryPart = state.lastDefectSummary ? ` [${state.lastDefectSummary}]` : '';
    const diagPart = state.lastDiagSheet ? ` (${path.basename(state.lastDiagSheet)})` : '';
    const escalatePrefix =
      state.iteration >= state.maxIterations || state.lastVerdict === 'STAGNATED_ESCALATE'
        ? 'Visual QA stagnated/failed'
        : 'Visual QA failed';
    msg = `[agy-vision auto-qa] ${escalatePrefix} (${state.lastDefectCount} defects, iter ${state.iteration}/${state.maxIterations}${summaryPart}${diagPart}). Inspect diag_summary.png via flash subagent (never load raw PNGs in main), fix remaining defects, and re-run av_verify_visual.`;
  } else {
    msg = `[agy-vision auto-qa] Visual changes pending verification (${cats}: ${filesSample || 'visual files'}${extra}). Run av_verify_visual (profile=${profile}), inspect any diag_summary.png via flash subagent (never load raw PNGs in main), fix all defects, and repeat until 0 defects (max ${state.maxIterations}x).`;
  }

  if (options.log !== false) {
    logActivity({
      module: 'vision-autoqa',
      action: 'pre_invocation_remind',
      status: state.status === 'failed' ? 'warn' : 'ok',
      title: `Visual QA · ${state.status === 'failed' ? `iter ${state.iteration}/${state.maxIterations}` : `${state.dirtyFiles.length} file(s)`}`,
      detail: `${cats}: ${filesSample}${extra}`,
    });
  }

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: msg,
        },
      },
    ],
    terminationBehavior: '',
  };
}

/**
 * Compact 1-line SessionStart summary appended ONLY when visual QA is pending/failed.
 */
export function getVisionAutoQaSessionLine(workspaceDir, options = {}) {
  if (!workspaceDir || !isVisualQaEnabled(options)) return '';
  const state = loadWorkspaceState(workspaceDir, { ...options, reconcile: true });
  if (state.status === 'dirty') {
    const n = Math.max(1, state.dirtyFiles.length);
    return `vision-qa: pending (${n} ${n === 1 ? 'file' : 'files'}) | run av_verify_visual`;
  }
  if (state.status === 'failed') {
    return `vision-qa: failed (${state.lastDefectCount} defects, iter ${state.iteration}/${state.maxIterations}) | run av_verify_visual`;
  }
  return '';
}

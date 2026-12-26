import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveAgyVisionBin } from '../../shared/agy-vision-launcher.mjs';
import { spawnWithJobPriority } from '../../shared/priority.mjs';
import { isDirectlyAuditableArtifact, recommendedProfileForCategories } from './classifier.mjs';
import { recordVerificationResult, writeVerifySidecar } from './state.mjs';

const DEFAULT_TIMEOUT_MS = 8_000;

/**
 * Parses `agy-vision verify-visual --json` output into the normalized vision-autoqa verdict shape.
 */
export function parseVerifyVisualOutput(rawStdout) {
  const text = String(rawStdout || '').trim();
  if (!text) return null;

  // Handle possible leading log lines before the JSON object
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    const firstBrace = text.indexOf('{');
    const lastBrace = text.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        parsed = JSON.parse(text.slice(firstBrace, lastBrace + 1));
      } catch {
        return null;
      }
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  const findings = Array.isArray(parsed.findings)
    ? parsed.findings
    : Array.isArray(parsed.defects)
      ? parsed.defects
      : [];
  const failedFindings = findings.filter((f) => f && f.passed !== true);

  const defectCount = Math.max(
    0,
    Math.trunc(Number(parsed.defect_count ?? parsed.defectCount ?? failedFindings.length) || 0),
  );
  const rawVerdict = String(parsed.verdict || '').trim().toUpperCase();
  const passed =
    typeof parsed.passed === 'boolean'
      ? parsed.passed
      : rawVerdict === 'PASS' && defectCount === 0;
  const verdict = rawVerdict || (passed ? 'PASS' : 'FIX_AND_RETRY');

  let defectSummary = String(parsed.defect_summary ?? parsed.defectSummary ?? '').trim();
  if (!defectSummary && failedFindings.length > 0) {
    defectSummary = failedFindings
      .slice(0, 3)
      .map((f) => String(f.rule || f.rule_id || f.ruleId || f.id || 'DEFECT'))
      .join(', ');
  }
  if (defectSummary.length > 120) {
    defectSummary = `${defectSummary.slice(0, 119)}…`;
  }

  return {
    verdict,
    passed,
    defectCount,
    defectSummary,
    diagSheet:
      parsed.diag_summary ||
      parsed.diag_sheet_png ||
      parsed.diag_sheet ||
      parsed.diagSheet ||
      null,
    visualInspectorModel: parsed.visual_inspector_model || parsed.visualInspectorModel || null,
    fixModel: parsed.fix_model || parsed.fixModel || null,
    iteration: Math.max(0, Math.trunc(Number(parsed.iteration) || 0)),
    maxIterations: Math.max(1, Math.trunc(Number(parsed.max_iterations ?? parsed.maxIterations) || 4)),
    elapsedMs: Math.max(0, Number(parsed.elapsed_ms ?? parsed.elapsedMs ?? 0) || 0),
    cacheHit: Boolean(parsed.cache_hit ?? parsed.cacheHit ?? Number(parsed.cache_hits) > 0),
    estimatedTokensSaved: Math.max(
      0,
      Math.trunc(Number(parsed.estimated_tokens_saved ?? parsed.estimatedTokensSaved ?? 1800) || 0),
    ),
    raw: parsed,
  };
}

export function buildVerifyArgs(targets, options = {}) {
  const profile = String(
    options.profile || recommendedProfileForCategories(options.categories || []) || 'auto',
  );
  const args = ['verify-visual', ...targets, '--profile', profile, '--max-tokens-mode', 'compact'];
  if (options.outDir) args.push('--out-dir', String(options.outDir));
  if (options.loopId) args.push('--loop-id', String(options.loopId));
  if (options.projectId) args.push('--project', String(options.projectId));
  if (options.ledgerPath) {
    args.push('--ledger', String(options.ledgerPath));
  } else if (options.stateDir) {
    args.push('--ledger', path.join(String(options.stateDir), 'qa_ledger.redb'));
  }
  return { args, profile };
}

function resolveSpawnInvocation(bin, args) {
  const ext = path.extname(String(bin || '')).toLowerCase();
  if (ext === '.mjs' || ext === '.cjs' || ext === '.js') {
    return { cmd: process.execPath, spawnArgs: ['--no-warnings', bin, ...args] };
  }
  if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    return { cmd: process.env.ComSpec || 'cmd.exe', spawnArgs: ['/d', '/c', bin, ...args] };
  }
  return { cmd: bin, spawnArgs: args };
}

/**
 * Runs `agy-vision verify-visual` synchronously at BelowNormal priority with a strict timeout.
 * Fails open cleanly when the binary is absent, unsupported, or times out.
 */
export function runVerifyVisualSync(targets = [], options = {}) {
  const validTargets = (Array.isArray(targets) ? targets : [targets])
    .map((t) => String(t || '').trim())
    .filter((t) => t && fs.existsSync(t));

  if (validTargets.length === 0) {
    return { available: true, ok: false, skipped: true, reason: 'no_existing_targets' };
  }

  const bin = options.binPath || resolveAgyVisionBin({ bypassCache: Boolean(options.bypassCache) });
  if (!bin || !fs.existsSync(bin)) {
    return { available: false, ok: false, skipped: true, reason: 'agy_vision_missing' };
  }

  const { args, profile } = buildVerifyArgs(validTargets, options);
  const { cmd, spawnArgs } = resolveSpawnInvocation(bin, args);
  const timeout = Math.max(500, Math.min(30_000, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS));
  const started = Date.now();

  let res;
  try {
    res = spawnWithJobPriority(
      () =>
        spawnSync(cmd, spawnArgs, {
          cwd: options.workspaceDir || path.dirname(validTargets[0]),
          encoding: 'utf8',
          timeout,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            ...(options.stateDir ? { AGY_VISION_AUTOQA_DIR: options.stateDir } : {}),
            ...(options.env || {}),
          },
        }),
      { perf: false },
    );
  } catch (err) {
    return { available: true, ok: false, skipped: true, reason: `spawn_error: ${err?.message || err}` };
  }

  const elapsedMs = Date.now() - started;
  if (res.error?.code === 'ETIMEDOUT' || res.signal === 'SIGTERM') {
    return { available: true, ok: false, timedOut: true, elapsedMs, reason: 'timeout' };
  }

  const parsed = parseVerifyVisualOutput(res.stdout);
  if (!parsed) {
    const stderr = String(res.stderr || '').trim().slice(0, 160);
    return {
      available: true,
      supported: !/unrecognized subcommand|unknown subcommand/i.test(stderr),
      ok: false,
      exitCode: res.status,
      elapsedMs,
      reason: stderr || 'unparseable_output',
    };
  }

  const tsMs = Date.now();
  const record = {
    tsMs,
    tool: 'av_verify_visual',
    profile,
    workspaceDir: options.workspaceDir || '',
    targets: validTargets,
    ...parsed,
    elapsedMs: parsed.elapsedMs || elapsedMs,
  };

  if (options.writeSidecar === true) {
    writeVerifySidecar(record, { stateDir: options.stateDir });
  }
  if (options.workspaceDir && options.updateState !== false) {
    recordVerificationResult(options.workspaceDir, record, {
      stateDir: options.stateDir,
      now: tsMs,
    });
  }

  return {
    available: true,
    supported: true,
    ok: true,
    ...record,
  };
}

/**
 * Optionally launches a detached BelowNormal `agy-vision verify-visual` run for directly auditable
 * artifacts (`.html`, `.png`, etc.) without blocking hook execution.
 */
export function spawnVerifyVisualBackground(targets = [], options = {}) {
  const auditable = (Array.isArray(targets) ? targets : [targets])
    .map((t) => String(t || '').trim())
    .filter((t) => t && isDirectlyAuditableArtifact(t) && fs.existsSync(t));

  if (auditable.length === 0) {
    return { spawned: false, reason: 'no_auditable_targets' };
  }

  const bin = options.binPath || resolveAgyVisionBin({ bypassCache: Boolean(options.bypassCache) });
  if (!bin || !fs.existsSync(bin)) {
    return { spawned: false, reason: 'agy_vision_missing' };
  }

  const { args } = buildVerifyArgs(auditable, options);
  const { cmd, spawnArgs } = resolveSpawnInvocation(bin, args);
  try {
    const child = spawnWithJobPriority(
      () =>
        spawn(cmd, spawnArgs, {
          cwd: options.workspaceDir || path.dirname(auditable[0]),
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env: {
            ...process.env,
            ...(options.stateDir ? { AGY_VISION_AUTOQA_DIR: options.stateDir } : {}),
            ...(options.env || {}),
          },
        }),
      { perf: false },
    );
    child.on('error', () => {});
    child.unref();
    return { spawned: true, pid: child.pid || 0, targets: auditable };
  } catch (err) {
    return { spawned: false, reason: `spawn_error: ${err?.message || err}` };
  }
}

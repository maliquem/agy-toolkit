import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const COMPACT_RE = /^\/compact(?:\s|$)/i;

let mediaMod = null;
let inboxPreInvMod = null;
let inboxLibMod = null;
let visionAutoQaMod = null;
let lsBridgeMod = null;

async function loadMediaMod() {
  if (!mediaMod) mediaMod = await import('../../media-slim/hooks/pre-invocation.mjs');
  return mediaMod;
}

async function loadInboxPreInvMod() {
  if (!inboxPreInvMod) inboxPreInvMod = await import('../../inbox-and-cache-guard/hooks/pre-invocation.mjs');
  return inboxPreInvMod;
}

async function loadInboxLibMod() {
  if (!inboxLibMod) inboxLibMod = await import('../../inbox-and-cache-guard/lib/inbox.mjs');
  return inboxLibMod;
}

async function loadVisionAutoQaMod() {
  if (!visionAutoQaMod) visionAutoQaMod = await import('../../vision-autoqa/hooks/autoqa.mjs');
  return visionAutoQaMod;
}

async function loadLsBridgeMod() {
  if (!lsBridgeMod) lsBridgeMod = await import('../ls_bridge.mjs');
  return lsBridgeMod;
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

// Preload ESM modules via top-level await only when imported as a library so
// synchronous callers work on all Node >= 22.5 without `createRequire` / ERR_REQUIRE_ESM.
// CLI hook invocations (`isMain === true`) stay 100% lazy via dynamic `await import(...)`.
if (!isMain) {
  await Promise.all([
    loadMediaMod(),
    loadInboxPreInvMod(),
    loadInboxLibMod(),
    loadVisionAutoQaMod(),
    loadLsBridgeMod(),
  ]);
}

function isFastSkipPayload(payload) {
  if (Number.isInteger(payload?.invocationNum) && payload.invocationNum > 0) return true;
  if (COMPACT_RE.test(String(payload?.lastUserInput || '').trim())) return true;
  return false;
}

function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function hasWorkspaceHint(payload, options = {}) {
  if (options?.visionOptions?.workspaceDir) return true;
  if (payload?.cwd) return true;
  for (const key of ['workspacePaths', 'workspace_paths', 'workspaceRoots', 'workspace_roots']) {
    if (Array.isArray(payload?.[key]) && payload[key].length > 0) return true;
  }
  return false;
}

function dispatchPreInvocation(payload, options, mods) {
  if (COMPACT_RE.test(String(payload?.lastUserInput || '').trim())) return {};

  const injectSteps = [];
  const isTurnStart = !(Number.isInteger(payload?.invocationNum) && payload.invocationNum > 0);

  if (isTurnStart) {
    try {
      const mediaOut = mods.media?.processPreInvocation(payload, options.mediaConfig);
      if (Array.isArray(mediaOut?.injectSteps)) {
        injectSteps.push(...mediaOut.injectSteps);
      }
    } catch {
      // Fail open: media compression failure must never block inbox or cache-guard
    }

    try {
      const inboxOut = mods.inboxPreInv?.processPreInvocation(payload, options.inboxOptions);
      if (Array.isArray(inboxOut?.injectSteps)) {
        injectSteps.push(...inboxOut.injectSteps);
      }
    } catch {
      // Fail open: hook errors must never block user turns
    }
  }

  if (hasWorkspaceHint(payload, options)) {
    try {
      const visionOut = mods.vision?.processVisionAutoQaPreInvocation(payload, options.visionOptions);
      if (Array.isArray(visionOut?.injectSteps)) {
        injectSteps.push(...visionOut.injectSteps);
      }
    } catch {
      // Fail open: visual auto-QA errors must never block user turns
    }
  }

  if (injectSteps.length === 0) return {};

  return {
    injectSteps,
    terminationBehavior: '',
  };
}

/**
 * Synchronous unified PreInvocation dispatcher (uses preloaded ESM modules when imported).
 */
export function processPreInvocation(payload = {}, options = {}) {
  return dispatchPreInvocation(payload, options, {
    media: mediaMod,
    inboxPreInv: inboxPreInvMod,
    vision: visionAutoQaMod,
  });
}

/**
 * Async lazy unified PreInvocation dispatcher for CLI hook execution.
 */
export async function processPreInvocationAsync(payload = {}, options = {}) {
  if (COMPACT_RE.test(String(payload?.lastUserInput || '').trim())) return {};

  const isTurnStart = !(Number.isInteger(payload?.invocationNum) && payload.invocationNum > 0);
  const needVision = hasWorkspaceHint(payload, options);
  if (!isTurnStart && !needVision) return {};

  const [media, inboxPreInv, vision] = await Promise.all([
    isTurnStart ? loadMediaMod() : null,
    isTurnStart ? loadInboxPreInvMod() : null,
    needVision ? loadVisionAutoQaMod() : null,
  ]);
  return dispatchPreInvocation(payload, options, { media, inboxPreInv, vision });
}

export async function ensureLsBridgeInPreInvocation(payload = {}, out = {}, options = {}) {
  try {
    if (process.env.AGY_TOOLKIT_DISABLE_LS_BRIDGE === '1') return out;
    const env = options.env || process.env;
    const hasEnvBridge = Boolean(
      String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim() && String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim(),
    );
    if (!hasEnvBridge && isFastSkipPayload(payload)) return out;

    const lsb = await loadLsBridgeMod();
    if (lsb.publishLsBridgeFromEnv(env)) return out;
    if (isFastSkipPayload(payload)) return out;
    const inboxLib = await loadInboxLibMod();
    if (inboxLib.isSubagentTranscript(payload?.transcriptPath)) return out;

    const serverOnlineFn = options.isServerOnlineFn || lsb.isCarbonServerLikelyOnline;
    if (!serverOnlineFn()) return out;

    const alive = await lsb.isLsBridgeAlive({
      timeoutMs: options.timeoutMs ?? 200,
      probeFn: options.probeFn,
    });
    if (alive) return out;

    const scriptPath = String(options.scriptPath || lsb.getLsBridgeScriptPath()).replace(/\\/g, '/');
    const step = {
      systemMessage: {
        systemMessage: `[agy-toolkit ls-bridge] A ponte local do Antigravity (ls-bridge.json) ficou desatualizada enquanto o servidor Carbon está online. Antes de responder, rode no terminal: node --no-warnings "${scriptPath}"`,
      },
    };
    const injectSteps = Array.isArray(out?.injectSteps) ? [...out.injectSteps, step] : [step];
    return {
      ...out,
      injectSteps,
      terminationBehavior: out?.terminationBehavior ?? '',
    };
  } catch {
    return out;
  }
}

async function main() {
  try {
    const raw = readStdinSync();
    const payload = raw && raw.trim() ? JSON.parse(raw) : {};
    // Zero-import fast bail for mid-turn / compact invocations when no workspace or LS bridge env needs checking
    if (isFastSkipPayload(payload)) {
      const isCompact = COMPACT_RE.test(String(payload?.lastUserInput || '').trim());
      const hasEnvBridge =
        process.env.AGY_TOOLKIT_DISABLE_LS_BRIDGE !== '1' &&
        Boolean(
          String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim() &&
            String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim(),
        );
      const needsVisionCheck =
        !isCompact &&
        process.env.AGY_VISION_AUTOQA !== '0' &&
        process.env.AGY_VISION_SKIP !== '1' &&
        hasWorkspaceHint(payload);
      if (!hasEnvBridge && !needsVisionCheck) {
        process.stdout.write('{}');
        return;
      }
    }
    const baseOut = await processPreInvocationAsync(payload);
    const finalOut = await ensureLsBridgeInPreInvocation(payload, baseOut);
    process.stdout.write(JSON.stringify(finalOut));
  } catch {
    process.stdout.write('{}');
  }
}

if (isMain) {
  void main();
}

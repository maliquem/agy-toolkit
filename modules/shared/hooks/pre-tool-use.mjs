import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp']);
const EDIT_TOOL_SET = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'Edit',
  'Write',
  'MultiEdit',
]);
const VISION_TOOL_RE =
  /(?:^|__|\/|:|[_-])(?:av_verify_visual|av_capture_html|av_check_dump|av_check_l10n|av_run_scene|av_run_batch|av_diff_golden)$/;
const GIT_COMMIT_PUSH_RE = /\bgit(?:\.exe)?\b[^\n]*\b(?:commit|push)\b/i;
const VISION_CLI_CMD_RE =
  /\bagy-vision(?:\.exe)?\b[^\n]*\b(?:verify-visual|capture-html|check-dump|check-l10n|run-scene|run-batch|diff-golden)\b/i;
const ROUTER_CMD_RE = /\b(?:agy|CreateConversation|ConversationService)\b/i;

let mediaPreToolMod = null;
let routerPreToolMod = null;
let recompPreToolMod = null;
let cachePreToolMod = null;
let agyGuardMod = null;
let visionAutoQaMod = null;
let lsBridgeMod = null;
let activityMod = null;

async function loadMediaPreTool() {
  if (!mediaPreToolMod) mediaPreToolMod = await import('../../media-slim/hooks/pre-tool-use.mjs');
  return mediaPreToolMod;
}

async function loadRouterPreTool() {
  if (!routerPreToolMod) routerPreToolMod = await import('../../model-router/hooks/pre-tool-use.mjs');
  return routerPreToolMod;
}

async function loadRecompPreTool() {
  if (!recompPreToolMod) recompPreToolMod = await import('../../recomp-lab/hooks/pre-tool-use.mjs');
  return recompPreToolMod;
}

async function loadCachePreTool() {
  if (!cachePreToolMod) cachePreToolMod = await import('../../inbox-and-cache-guard/hooks/pre-tool-use.mjs');
  return cachePreToolMod;
}

async function loadAgyGuard() {
  if (!agyGuardMod) agyGuardMod = await import('../../inbox-and-cache-guard/lib/agy_guard.mjs');
  return agyGuardMod;
}

async function loadVisionAutoQa() {
  if (!visionAutoQaMod) visionAutoQaMod = await import('../../vision-autoqa/hooks/autoqa.mjs');
  return visionAutoQaMod;
}

async function loadLsBridge() {
  if (!lsBridgeMod) lsBridgeMod = await import('../ls_bridge.mjs');
  return lsBridgeMod;
}

async function loadActivity() {
  if (!activityMod) activityMod = await import('../activity.mjs');
  return activityMod;
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

// When imported as a library (e.g. unit tests calling sync `processPreToolUse`),
// preload ESM handlers via standard top-level await (compatible with all Node >= 22.5,
// zero `createRequire` / ERR_REQUIRE_ESM). CLI hook invocations (`isMain === true`)
// skip preloading and dynamically `await import(...)` only the active tool's handler.
if (!isMain) {
  await Promise.all([
    loadMediaPreTool(),
    loadRouterPreTool(),
    loadRecompPreTool(),
    loadCachePreTool(),
    loadAgyGuard(),
    loadVisionAutoQa(),
    loadLsBridge(),
    loadActivity(),
  ]);
}

function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function isGuardDisabledByEnv() {
  const envDis = String(process.env.AGY_GUARD_DISABLE || '').trim().toLowerCase();
  return envDis === '1' || envDis === 'true' || envDis === 'yes';
}

function dispatchPreToolUse(payload, options, mods) {
  const toolName = String(payload?.toolCall?.name || '');
  if (!toolName) return { decision: 'allow' };

  if (toolName === 'read_file' || toolName === 'view_file') {
    const args = payload?.toolCall?.args || {};
    const rawPath = String(args.Path || args.AbsolutePath || '').trim();
    const ext = rawPath ? path.extname(rawPath).toLowerCase() : '';

    let mediaOut = { decision: 'allow' };
    if (IMAGE_EXTS.has(ext)) {
      try {
        mediaOut = mods.media?.processPreToolUse(payload, options.mediaConfig) || { decision: 'allow' };
      } catch {
        mediaOut = { decision: 'allow' };
      }
      return mediaOut;
    }

    if (isGuardDisabledByEnv()) {
      return mediaOut;
    }
    if (!payload?.conversationId && !payload?.transcriptPath) {
      return mediaOut;
    }

    try {
      const guardOut = mods.agyGuard?.processAgyGuardRead(payload, options.guardOptions);
      if (guardOut && (guardOut.overwrite || guardOut.reason || guardOut.decision !== 'allow')) {
        return guardOut;
      }
    } catch {
      // fail open
    }
    return mediaOut;
  }

  if (toolName === 'invoke_subagent' || toolName === 'swarm') {
    try {
      return mods.router?.processPreToolUse(payload, options.routerConfig) || { decision: 'allow' };
    } catch {
      return { decision: 'allow' };
    }
  }

  if (EDIT_TOOL_SET.has(toolName) || VISION_TOOL_RE.test(toolName)) {
    try {
      return mods.vision?.processVisionAutoQaPreToolUse(payload, options.visionOptions) || { decision: 'allow' };
    } catch {
      return { decision: 'allow' };
    }
  }

  if (toolName === 'run_command') {
    let currentArgs = { ...(payload?.toolCall?.args || {}) };
    const mergedOverwrite = {};
    const reasons = [];
    let decision = 'allow';

    const runStep = (fn, stepOpts) => {
      if (typeof fn !== 'function') return;
      try {
        const res = fn(
          {
            ...payload,
            toolCall: {
              ...payload.toolCall,
              args: currentArgs,
            },
          },
          stepOpts,
        );
        if (!res || typeof res !== 'object') return;
        if (typeof res.decision === 'string' && res.decision !== 'allow') {
          decision = res.decision;
        }
        if (typeof res.reason === 'string' && res.reason.trim()) {
          reasons.push(res.reason.trim());
        }
        if (res.overwrite && typeof res.overwrite === 'object' && !Array.isArray(res.overwrite)) {
          Object.assign(mergedOverwrite, res.overwrite);
          currentArgs = { ...currentArgs, ...res.overwrite };
        }
      } catch {
        // Fail open per step so an isolated error never breaks command execution
      }
    };

    const rawCmd = String(currentArgs.CommandLine || '');
    if (ROUTER_CMD_RE.test(rawCmd)) {
      runStep(mods.router?.processPreToolUse, options.routerConfig);
    }
    runStep(mods.recomp?.processPreToolUse, options.recompOptions);
    runStep(mods.cache?.processPreToolUse, options.cacheOptions);

    if (VISION_CLI_CMD_RE.test(rawCmd)) {
      runStep(mods.vision?.processVisionAutoQaPreToolUse, options.visionOptions);
    }

    const isGitCommitOrPush = GIT_COMMIT_PUSH_RE.test(rawCmd);
    const hasSession = Boolean(payload?.conversationId || payload?.transcriptPath);
    if (isGitCommitOrPush || (!isGuardDisabledByEnv() && hasSession)) {
      const guardOpts = options.visionOptions
        ? { ...(options.guardOptions || {}), visionOptions: options.visionOptions }
        : options.guardOptions;
      runStep(mods.agyGuard?.processAgyGuardCommand, guardOpts);
    }

    const out = { decision };
    if (reasons.length > 0) out.reason = reasons.join(' | ');
    if (Object.keys(mergedOverwrite).length > 0) out.overwrite = mergedOverwrite;
    return out;
  }

  return { decision: 'allow' };
}

/**
 * Synchronous unified PreToolUse dispatcher (uses preloaded ESM modules when imported).
 */
export function processPreToolUse(payload = {}, options = {}) {
  return dispatchPreToolUse(payload, options, {
    media: mediaPreToolMod,
    router: routerPreToolMod,
    recomp: recompPreToolMod,
    cache: cachePreToolMod,
    agyGuard: agyGuardMod,
    vision: visionAutoQaMod,
  });
}

/**
 * Async lazy unified PreToolUse dispatcher: dynamically `await import(...)`s ONLY the
 * ESM handler(s) required for the active `toolName`, avoiding eager parsing of unrelated
 * modules on every CLI hook invocation.
 */
export async function processPreToolUseAsync(payload = {}, options = {}) {
  const toolName = String(payload?.toolCall?.name || '');
  if (!toolName) return { decision: 'allow' };

  const mods = {};
  if (toolName === 'read_file' || toolName === 'view_file') {
    const args = payload?.toolCall?.args || {};
    const rawPath = String(args.Path || args.AbsolutePath || '').trim();
    const ext = rawPath ? path.extname(rawPath).toLowerCase() : '';
    if (IMAGE_EXTS.has(ext)) {
      mods.media = await loadMediaPreTool();
    } else if (!isGuardDisabledByEnv() && (payload?.conversationId || payload?.transcriptPath)) {
      mods.agyGuard = await loadAgyGuard();
    } else {
      return { decision: 'allow' };
    }
  } else if (toolName === 'invoke_subagent' || toolName === 'swarm') {
    mods.router = await loadRouterPreTool();
  } else if (EDIT_TOOL_SET.has(toolName) || VISION_TOOL_RE.test(toolName)) {
    mods.vision = await loadVisionAutoQa();
  } else if (toolName === 'run_command') {
    const rawCmd = String(payload?.toolCall?.args?.CommandLine || '');
    const needRouter = ROUTER_CMD_RE.test(rawCmd);
    const needVision = VISION_CLI_CMD_RE.test(rawCmd);
    const needGuard =
      GIT_COMMIT_PUSH_RE.test(rawCmd) ||
      (!isGuardDisabledByEnv() && Boolean(payload?.conversationId || payload?.transcriptPath));
    const [recomp, cache, router, vision, agyGuard] = await Promise.all([
      loadRecompPreTool(),
      loadCachePreTool(),
      needRouter ? loadRouterPreTool() : null,
      needVision ? loadVisionAutoQa() : null,
      needGuard ? loadAgyGuard() : null,
    ]);
    mods.recomp = recomp;
    mods.cache = cache;
    mods.router = router;
    mods.vision = vision;
    mods.agyGuard = agyGuard;
  } else {
    return { decision: 'allow' };
  }

  return dispatchPreToolUse(payload, options, mods);
}

export async function ensureLsBridgeInPreToolUse(payload = {}, out = { decision: 'allow' }, options = {}) {
  try {
    if (process.env.AGY_TOOLKIT_DISABLE_LS_BRIDGE === '1') return out;
    const toolName = String(payload?.toolCall?.name || '');
    const env = options.env || process.env;
    const hasEnvBridge = Boolean(
      String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim() && String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim(),
    );
    if (!hasEnvBridge && toolName !== 'run_command') return out;

    const lsb = await loadLsBridge();
    if (lsb.publishLsBridgeFromEnv(env)) return out;
    if (toolName !== 'run_command') return out;
    if (out?.decision && out.decision !== 'allow') return out;

    const effectiveCmd = String(out?.overwrite?.CommandLine ?? payload?.toolCall?.args?.CommandLine ?? '');
    if (!lsb.canPrependBridgeRefresh(effectiveCmd)) return out;

    const setupCheck = options.hasSetupFn || lsb.hasCarbonLoopSetup;
    if (!setupCheck()) return out;

    const alive = await lsb.isLsBridgeAlive({
      timeoutMs: options.timeoutMs ?? 200,
      probeFn: options.probeFn,
    });
    if (alive) return out;

    const wrapped = lsb.wrapCommandWithLsBridgeRefresh(effectiveCmd, options.scriptPath);
    if (wrapped === effectiveCmd) return out;

    if (options.log !== false) {
      const act = await loadActivity();
      act.logActivity({
        module: 'toolkit',
        action: 'ls_bridge_refresh',
        status: 'ok',
        title: 'Ponte LS · auto-refresh',
        detail: 'ls-bridge.json ausente/desatualizado; atualizado no run_command',
      });
    }
    return {
      ...out,
      overwrite: {
        ...(out.overwrite || {}),
        CommandLine: wrapped,
      },
    };
  } catch {
    return out;
  }
}

async function main() {
  try {
    const raw = readStdinSync();
    const payload = raw && raw.trim() ? JSON.parse(raw) : {};
    const baseOut = await processPreToolUseAsync(payload);
    const finalOut = await ensureLsBridgeInPreToolUse(payload, baseOut);
    process.stdout.write(JSON.stringify(finalOut));
  } catch {
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
  }
}

if (isMain) {
  void main();
}

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { processPreToolUse as processMediaSlimPreToolUse } from '../../media-slim/hooks/pre-tool-use.mjs';
import { processPreToolUse as processModelRouterPreToolUse } from '../../model-router/hooks/pre-tool-use.mjs';
import { processPreToolUse as processRecompLabPreToolUse } from '../../recomp-lab/hooks/pre-tool-use.mjs';
import { processPreToolUse as processCacheGuardPreToolUse } from '../../inbox-and-cache-guard/hooks/pre-tool-use.mjs';
import {
  processAgyGuardCommand,
  processAgyGuardRead,
} from '../../inbox-and-cache-guard/lib/agy_guard.mjs';
import {
  canPrependBridgeRefresh,
  hasCarbonLoopSetup,
  isLsBridgeAlive,
  publishLsBridgeFromEnv,
  wrapCommandWithLsBridgeRefresh,
} from '../ls_bridge.mjs';
import { logActivity } from '../activity.mjs';

function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Unified PreToolUse dispatcher: handles image preview caching (`read_file`/`view_file`),
 * subagent/swarm routing (`invoke_subagent`/`swarm`), and chained shell routing + queue wrapping +
 * KV cache cliff warnings (`run_command`) in a single Node cold start.
 */
export function processPreToolUse(payload = {}, options = {}) {
  const toolName = String(payload?.toolCall?.name || '');
  if (!toolName) return { decision: 'allow' };

  if (toolName === 'read_file' || toolName === 'view_file') {
    let mediaOut = { decision: 'allow' };
    try {
      mediaOut = processMediaSlimPreToolUse(payload, options.mediaConfig) || { decision: 'allow' };
    } catch {
      mediaOut = { decision: 'allow' };
    }
    if (mediaOut.overwrite && Object.keys(mediaOut.overwrite).length > 0) {
      return mediaOut;
    }
    try {
      const guardOut = processAgyGuardRead(payload, options.guardOptions);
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
      return processModelRouterPreToolUse(payload, options.routerConfig);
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

    runStep(processModelRouterPreToolUse, options.routerConfig);
    runStep(processRecompLabPreToolUse, options.recompOptions);
    runStep(processCacheGuardPreToolUse, options.cacheOptions);
    runStep(processAgyGuardCommand, options.guardOptions);

    const out = { decision };
    if (reasons.length > 0) out.reason = reasons.join(' | ');
    if (Object.keys(mergedOverwrite).length > 0) out.overwrite = mergedOverwrite;
    return out;
  }

  return { decision: 'allow' };
}

export async function ensureLsBridgeInPreToolUse(payload = {}, out = { decision: 'allow' }, options = {}) {
  try {
    if (process.env.AGY_TOOLKIT_DISABLE_LS_BRIDGE === '1') return out;
    if (publishLsBridgeFromEnv(options.env || process.env)) return out;
    if (String(payload?.toolCall?.name || '') !== 'run_command') return out;
    if (out?.decision && out.decision !== 'allow') return out;

    const effectiveCmd = String(out?.overwrite?.CommandLine ?? payload?.toolCall?.args?.CommandLine ?? '');
    if (!canPrependBridgeRefresh(effectiveCmd)) return out;

    const setupCheck = options.hasSetupFn || hasCarbonLoopSetup;
    if (!setupCheck()) return out;

    const alive = await isLsBridgeAlive({
      timeoutMs: options.timeoutMs ?? 200,
      probeFn: options.probeFn,
    });
    if (alive) return out;

    const wrapped = wrapCommandWithLsBridgeRefresh(effectiveCmd, options.scriptPath);
    if (wrapped === effectiveCmd) return out;

    if (options.log !== false) {
      logActivity({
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
    const baseOut = processPreToolUse(payload);
    const finalOut = await ensureLsBridgeInPreToolUse(payload, baseOut);
    process.stdout.write(JSON.stringify(finalOut));
  } catch {
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  void main();
}

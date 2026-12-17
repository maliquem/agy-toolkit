import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { processPreInvocation as processMediaSlimPreInvocation } from '../../media-slim/hooks/pre-invocation.mjs';
import { processPreInvocation as processInboxCachePreInvocation } from '../../inbox-and-cache-guard/hooks/pre-invocation.mjs';
import { isSubagentTranscript } from '../../inbox-and-cache-guard/lib/inbox.mjs';
import {
  getLsBridgeScriptPath,
  isCarbonServerLikelyOnline,
  isLsBridgeAlive,
  publishLsBridgeFromEnv,
} from '../ls_bridge.mjs';

const COMPACT_RE = /^\/compact(?:\s|$)/i;

function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Unified PreInvocation dispatcher: runs media-slim upload compression and
 * inbox + KV cache cliff checks in a single Node process while failing open per step.
 */
export function processPreInvocation(payload = {}, options = {}) {
  const injectSteps = [];

  try {
    const mediaOut = processMediaSlimPreInvocation(payload, options.mediaConfig);
    if (Array.isArray(mediaOut?.injectSteps)) {
      injectSteps.push(...mediaOut.injectSteps);
    }
  } catch {
    // Fail open: media compression failure must never block inbox or cache-guard
  }

  try {
    const inboxOut = processInboxCachePreInvocation(payload, options.inboxOptions);
    if (Array.isArray(inboxOut?.injectSteps)) {
      injectSteps.push(...inboxOut.injectSteps);
    }
  } catch {
    // Fail open: hook errors must never block user turns
  }

  if (injectSteps.length === 0) return {};

  return {
    injectSteps,
    terminationBehavior: '',
  };
}

export async function ensureLsBridgeInPreInvocation(payload = {}, out = {}, options = {}) {
  try {
    if (process.env.AGY_TOOLKIT_DISABLE_LS_BRIDGE === '1') return out;
    if (publishLsBridgeFromEnv(options.env || process.env)) return out;
    // Only inject at the start of an interactive user turn to keep Prompt Cache stable.
    if (Number.isInteger(payload?.invocationNum) && payload.invocationNum > 0) return out;
    if (COMPACT_RE.test(String(payload?.lastUserInput || '').trim())) return out;
    if (isSubagentTranscript(payload?.transcriptPath)) return out;

    const serverOnlineFn = options.isServerOnlineFn || isCarbonServerLikelyOnline;
    if (!serverOnlineFn()) return out;

    const alive = await isLsBridgeAlive({
      timeoutMs: options.timeoutMs ?? 200,
      probeFn: options.probeFn,
    });
    if (alive) return out;

    const scriptPath = String(options.scriptPath || getLsBridgeScriptPath()).replace(/\\/g, '/');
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
    const baseOut = processPreInvocation(payload);
    const finalOut = await ensureLsBridgeInPreInvocation(payload, baseOut);
    process.stdout.write(JSON.stringify(finalOut));
  } catch {
    process.stdout.write('{}');
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  void main();
}

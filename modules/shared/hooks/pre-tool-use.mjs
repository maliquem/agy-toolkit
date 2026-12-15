import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { processPreToolUse as processMediaSlimPreToolUse } from '../../media-slim/hooks/pre-tool-use.mjs';
import { processPreToolUse as processModelRouterPreToolUse } from '../../model-router/hooks/pre-tool-use.mjs';
import { processPreToolUse as processRecompLabPreToolUse } from '../../recomp-lab/hooks/pre-tool-use.mjs';
import { processPreToolUse as processCacheGuardPreToolUse } from '../../inbox-and-cache-guard/hooks/pre-tool-use.mjs';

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
    try {
      return processMediaSlimPreToolUse(payload, options.mediaConfig);
    } catch {
      return { decision: 'allow' };
    }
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

    const out = { decision };
    if (reasons.length > 0) out.reason = reasons.join(' | ');
    if (Object.keys(mergedOverwrite).length > 0) out.overwrite = mergedOverwrite;
    return out;
  }

  return { decision: 'allow' };
}

function main() {
  try {
    const raw = readStdinSync();
    const payload = raw && raw.trim() ? JSON.parse(raw) : {};
    process.stdout.write(JSON.stringify(processPreToolUse(payload)));
  } catch {
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  main();
}

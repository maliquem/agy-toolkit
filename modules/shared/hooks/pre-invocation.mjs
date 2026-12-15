import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { processPreInvocation as processMediaSlimPreInvocation } from '../../media-slim/hooks/pre-invocation.mjs';
import { processPreInvocation as processInboxCachePreInvocation } from '../../inbox-and-cache-guard/hooks/pre-invocation.mjs';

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

function main() {
  try {
    const raw = readStdinSync();
    const payload = raw && raw.trim() ? JSON.parse(raw) : {};
    process.stdout.write(JSON.stringify(processPreInvocation(payload)));
  } catch {
    process.stdout.write('{}');
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  main();
}

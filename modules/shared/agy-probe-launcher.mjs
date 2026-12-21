import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCargoToolBin, runCargoToolLauncher } from './cargo-tool-launcher.mjs';

/**
 * Discovers the agy-probe binary across standard user/system install locations,
 * optional sibling checkout build output, and PATH without hardcoding usernames.
 */
export function resolveAgyProbeBin(opts = {}) {
  return resolveCargoToolBin('agy-probe', 'AGY_PROBE_BIN', opts);
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  runCargoToolLauncher('agy-probe', 'AGY_PROBE_BIN');
}

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCargoToolBin, runCargoToolLauncher } from './cargo-tool-launcher.mjs';

/**
 * Discovers the agy-vision binary across standard user/system install locations,
 * optional sibling checkout build output, and PATH without hardcoding usernames.
 */
export function resolveAgyVisionBin(opts = {}) {
  return resolveCargoToolBin('agy-vision', 'AGY_VISION_BIN', opts);
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  runCargoToolLauncher('agy-vision', 'AGY_VISION_BIN');
}

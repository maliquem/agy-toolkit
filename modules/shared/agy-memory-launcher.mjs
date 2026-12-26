import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAgyEngineBin } from './agy-engine-client.mjs';
import { spawnManagedMcpChild } from './cargo-tool-launcher.mjs';

export function resolveAgyMemoryBin({ bypassCache = false } = {}) {
  return resolveAgyEngineBin({ bypassCache });
}

function main() {
  const bin = resolveAgyMemoryBin({ bypassCache: true });
  if (!bin || !fs.existsSync(bin)) {
    process.stderr.write(
      '[agy-toolkit] agy-engine binary not found for agy-memory. Build/install via: pwsh -NoProfile -File scripts/install.ps1 -InstallDeps\n',
    );
    process.exit(1);
  }

  const rawArgs = process.argv.slice(2);
  spawnManagedMcpChild(bin, ['mcp-memory', ...rawArgs], 'agy-memory');
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  main();
}

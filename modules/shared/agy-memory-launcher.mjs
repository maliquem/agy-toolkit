import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveAgyEngineBin } from './agy-engine-client.mjs';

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
  const child = spawn(bin, ['mcp-memory', ...rawArgs], {
    stdio: 'inherit',
    windowsHide: true,
  });

  child.on('error', (err) => {
    process.stderr.write(
      `[agy-toolkit] Failed to launch agy-memory (${bin}): ${err?.message || err}\n`,
    );
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(typeof code === 'number' ? code : 0);
  });
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  main();
}

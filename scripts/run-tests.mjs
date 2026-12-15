import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function collectTests(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectTests(full, out);
    else if (entry.isFile() && entry.name.endsWith('.test.mjs')) out.push(full);
  }
  return out;
}

const files = ['modules', 'claude'].flatMap((d) => collectTests(path.join(ROOT, d))).sort();
if (files.length === 0) {
  console.error('No *.test.mjs files found under modules/ or claude/');
  process.exit(1);
}

let failed = 0;
for (const file of files) {
  const rel = path.relative(ROOT, file);
  console.log(`\n=== ${rel} ===`);
  const res = spawnSync(process.execPath, ['--no-warnings', '--test', file], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  if (res.status !== 0) failed += 1;
}

if (failed > 0) {
  console.error(`\n${failed} test suite(s) failed.`);
  process.exit(1);
}
console.log(`\nAll ${files.length} test suites passed.`);

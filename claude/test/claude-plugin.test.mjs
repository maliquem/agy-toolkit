import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { processPreToolUse } from '../hooks/queue-build.mjs';
import { SKILLS, buildSkill } from '../../scripts/build-claude-skills.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const json = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const hook = (tool_name, command, extra = {}) =>
  processPreToolUse({ tool_name, cwd: ROOT, tool_input: { command, ...extra } })?.hookSpecificOutput;

test('claude skills are in sync with skills/', () => {
  for (const name of Object.keys(SKILLS)) {
    const built = fs.readFileSync(path.join(ROOT, 'claude/skills', name, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(built, buildSkill(name), `${name}: run node scripts/build-claude-skills.mjs`);
  }
});

test('marketplace points to existing files and matches the package version', () => {
  const plugin = json('.claude-plugin/marketplace.json').plugins[0];
  assert.equal(plugin.version, json('package.json').version);
  for (const s of plugin.skills) assert.ok(fs.existsSync(path.join(ROOT, s, 'SKILL.md')), s);
  assert.ok(fs.existsSync(path.join(ROOT, plugin.mcpServers)));
  // With strict:false, Claude silently ignores a hooks file path: it must be the inline event map.
  const { command } = plugin.hooks.PreToolUse[0].hooks[0];
  assert.ok(fs.existsSync(path.join(ROOT, command.match(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)/)[1])));
});

test('hook ignores light commands, [sem-fila] and other tools', () => {
  assert.equal(hook('Bash', 'git status'), undefined);
  assert.equal(hook('Bash', 'cargo build # [sem-fila]'), undefined);
  assert.equal(hook('Read', 'cargo build'), undefined);
});

test('hook never decides permission, keeps the input, and does not wrap twice', () => {
  const out = hook('Bash', 'cargo build -j 2', { description: 'd' });
  assert.equal(out.permissionDecision, undefined);
  assert.equal(out.updatedInput.description, 'd');
  assert.equal(out.updatedInput.timeout, 600_000);
  assert.match(out.updatedInput.command, /cargo build -j 2/);
  assert.equal(hook('Bash', out.updatedInput.command), undefined);
  assert.equal(hook('Bash', 'cargo build', { run_in_background: true }).updatedInput.timeout, undefined);
});

test('wrapped command keeps quoting, shell and exit code', { skip: process.platform !== 'win32' }, (t) => {
  const fila = fs.mkdtempSync(path.join(os.tmpdir(), 'fila-claude-'));
  t.after(() => fs.rmSync(fila, { recursive: true, force: true }));
  const env = { ...process.env, FILA_BUILD_DIR: fila };
  const bash = [process.env.CLAUDE_CODE_GIT_BASH_PATH, 'C:\\Program Files\\Git\\bin\\bash.exe'].find((p) => p && fs.existsSync(p));
  const heavy = 'node --test nada.mjs';
  if (bash) {
    const r = spawnSync(bash, ['-c', hook('Bash', `X='a b'; echo "$X it's /c/z"; ${heavy} >/dev/null 2>&1; exit 7`).updatedInput.command], { env, encoding: 'utf8' });
    assert.equal(r.stdout.trim(), "a b it's /c/z");
    assert.equal(r.status, 7);
  }
  const ps = hook('PowerShell', `Write-Output 'it''s "ok"'; ${heavy} *> $null; exit 5`).updatedInput.command;
  const r = spawnSync('pwsh', ['-NoProfile', '-Command', `${ps}; exit $LASTEXITCODE`], { env, encoding: 'utf8' });
  assert.equal(r.stdout.trim(), 'it\'s "ok"');
  assert.equal(r.status, 5);
});

test('tools server lists only AGY_TOOLKIT_TOOLS when set', () => {
  const only = json('claude/mcp.json').mcpServers.tools.env.AGY_TOOLKIT_TOOLS;
  const list = (extra) => {
    const r = spawnSync(process.execPath, ['--no-warnings', path.join(ROOT, 'modules/dev-toolbox/bin/server.mjs')], {
      input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n', encoding: 'utf8', env: { ...process.env, ...extra },
    });
    return JSON.parse(r.stdout).result.tools.map((t) => t.name);
  };
  assert.deepEqual(list({ AGY_TOOLKIT_TOOLS: only }), only.split(','));
  assert.ok(list({ AGY_TOOLKIT_TOOLS: '' }).includes('fast_search'));
});

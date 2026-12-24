import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { processPreToolUse } from '../hooks/queue-build.mjs';
import { lowerAgentHosts } from '../../modules/shared/priority.mjs';
import { SKILLS, buildSkill } from '../../scripts/build-claude-skills.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const json = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const hook = (tool_name, command) => processPreToolUse({ tool_name, cwd: ROOT, tool_input: { command } })?.hookSpecificOutput;

test('claude skills are in sync with skills/', () => {
  for (const name of Object.keys(SKILLS)) {
    const built = fs.readFileSync(path.join(ROOT, 'claude/skills', name, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(built, buildSkill(name), `${name}: run node scripts/build-claude-skills.mjs`);
  }
});

test('marketplace points to existing files and pins no version', () => {
  const plugin = json('.claude-plugin/marketplace.json').plugins[0];
  // No version here: Claude reads it from the root plugin.json, so there is a single number to bump.
  assert.equal(plugin.version, undefined);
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

test('hook blocks heavy commands outside the queue and accepts the prefix it suggests', () => {
  const out = hook('Bash', 'rm -rf dist && cargo build -j 2');
  assert.equal(out.permissionDecision, 'deny');
  assert.equal(out.updatedInput, undefined);
  const prefix = out.permissionDecisionReason.match(/node "[^"]+fila-exec\.mjs" .*? --(?= )/)[0];
  assert.ok(fs.existsSync(prefix.match(/"([^"]+)"/)[1]));
  assert.equal(hook('Bash', `rm -rf dist && ${prefix} cargo build -j 2`), undefined);
  // Only the unqueued part is blocked, so a queue never runs inside another one.
  assert.ok(hook('Bash', `${prefix} cargo build && cargo test`));
});

test('heredoc text is not a command, but a shell reading it is', () => {
  assert.equal(hook('Bash', "cat > b.sh <<'EOF'\n#!/bin/bash\ncargo build\nEOF\necho ok"), undefined);
  assert.equal(hook('Bash', "git commit -F - <<'EOF'\nfix: x\n\ncargo test passa\nEOF"), undefined);
  assert.ok(hook('Bash', "bash <<'EOF'\ncargo build\nEOF"));
  assert.ok(hook('Bash', "cat > a.txt <<'EOF'\noi\nEOF\ncargo build"));
});

test('queue prefix runs exe and .cmd tools, keeping arguments and exit code', { skip: process.platform !== 'win32' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fila-claude-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'ferramenta.cmd'), '@node "%~dp0eco.mjs" %*\r\n');
  fs.writeFileSync(path.join(dir, 'eco.mjs'), 'console.log(JSON.stringify(process.argv.slice(2))); process.exit(7);');
  const env = { ...process.env, FILA_BUILD_DIR: path.join(dir, 'fila'), FILA_TEST_METRICS: JSON.stringify({ cpuPct: 20, gpuPct: 10, ramPct: 40 }) };
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path');
  env[pathKey] = `${dir};${env[pathKey]}`;
  const args = ['a b', "it's", 'it\u2019s', '--x=1'];
  const run = (...cmd) => spawnSync(process.execPath, [path.join(ROOT, 'modules/recomp-lab/bin/fila-exec.mjs'), '--nome', 't', '--peso', '4', '--', ...cmd], { env, encoding: 'utf8' });
  assert.equal(run('comando-que-nao-existe').status, 1);
  assert.equal(run(path.join(dir, 'build.sh')).status, 1);
  fs.writeFileSync(path.join(dir, 'p.ps1'), 'param([string]$Config, [switch]$Release) "$Config $Release"; exit 3');
  const ps1 = run(path.join(dir, 'p.ps1'), '-Config', 'a b', '-Release');
  assert.equal(ps1.stdout.trim(), 'a b True', ps1.stderr);
  assert.equal(ps1.status, 3);
  for (const cmd of [['node', path.join(dir, 'eco.mjs')], ['ferramenta']]) {
    const r = run(...cmd, ...args);
    assert.deepEqual(JSON.parse(r.stdout), args, r.stderr);
    assert.equal(r.status, 7);
  }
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

test('claude/mcp.json registers vision server via portable agy-vision-launcher', () => {
  const vision = json('claude/mcp.json').mcpServers?.vision;
  assert.ok(vision, 'expected mcpServers.vision in claude/mcp.json');
  assert.equal(vision.command, 'node');
  assert.deepEqual(vision.args, [
    '${CLAUDE_PLUGIN_ROOT}/modules/shared/agy-vision-launcher.mjs',
    'mcp',
    '--profile',
    'full',
  ]);
  const marketplace = json('.claude-plugin/marketplace.json').plugins[0];
  assert.match(marketplace.description, /\bvision\b/);
});

test('session start puts the low-priority rule in the context', () => {
  const { command } = json('.claude-plugin/marketplace.json').plugins[0].hooks.SessionStart[0].hooks[0];
  const file = path.join(ROOT, command.match(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)/)[1]);
  const r = spawnSync(process.execPath, ['--no-warnings', file], { input: '{}', encoding: 'utf8' });
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.hookEventName, 'SessionStart');
  assert.match(out.additionalContext, /BelowNormal/);
});

test('session start really runs the priority script after the hook is gone', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prio '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const script = path.join(dir, 'marker.ps1');
  const marker = path.join(dir, 'ran.txt');
  fs.writeFileSync(script, 'param([switch]$SoAgentes)\nSet-Content -LiteralPath (Join-Path $PSScriptRoot "ran.txt") -Value "$SoAgentes"');
  lowerAgentHosts(script);
  for (let i = 0; i < 300 && !fs.existsSync(marker); i++) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fs.readFileSync(marker, 'utf8').trim(), 'True');
});

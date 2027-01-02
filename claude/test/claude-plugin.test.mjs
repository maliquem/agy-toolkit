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

test('frontend-design skill files exist and audit_ui_slop.py enforces anti-slop rules', (t) => {
  const skillDir = path.join(ROOT, 'skills/frontend-design');
  for (const rel of ['SKILL.md', 'references/craft-and-anti-slop.md', 'references/native-and-web-patterns.md', 'scripts/audit_ui_slop.py']) {
    assert.ok(fs.existsSync(path.join(skillDir, rel)), `missing ${rel}`);
  }
  const skillText = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
  assert.match(skillText, /^---\r?\nname:\s*frontend-design\r?\n/);

  const py = ['python', 'python3'].find((cmd) => spawnSync(cmd, ['--version'], { encoding: 'utf8' }).status === 0);
  if (!py) {
    t.skip('python not available');
    return;
  }

  const script = path.join(skillDir, 'scripts/audit_ui_slop.py');
  const docRun = spawnSync(py, [script, path.join(skillDir, 'SKILL.md')], { encoding: 'utf8' });
  assert.equal(docRun.status, 0, docRun.stderr);
  assert.equal(spawnSync(py, [script, path.join(skillDir, 'nonexistent-file.html')], { encoding: 'utf8' }).status, 1);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-slop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cleanTsx = path.join(dir, 'Clean.tsx');
  fs.writeFileSync(
    cleanTsx,
    'class Modal { confirm(msg: string) { return msg.length > 0; } }\n' +
      'export function Panel({ fps }: { fps: number }) {\n' +
      '  const ok = fps > 0;\n' +
      '  const f = (x: number): number[] => [x];\n' +
      '  const onClick = () => (x: number) => f(x).length < 1;\n' +
      '  return <button className="tabular-nums" onClick={onClick}>{ok ? fps : 0} confirm (ready) alert (info)</button>;\n' +
      '}\n',
  );
  const cleanRun = spawnSync(py, [script, cleanTsx], { encoding: 'utf8' });
  assert.equal(cleanRun.status, 0, cleanRun.stdout + cleanRun.stderr);
  assert.match(cleanRun.stdout, /0 error\(s\), 0 warning\(s\)/);

  const cleanHtml = path.join(dir, 'clean.html');
  fs.writeFileSync(
    cleanHtml,
    '<style>/* border-left: 4px solid red */ .hero { background: linear-gradient(180deg, #6366f1, #111); color: blue; }</style>\n' +
      '<p>Please confirm (yes/no) or send alert (high)</p>\n' +
      '<script>// alert("commented out")\nfunction confirm(msg) { return msg; }</script>\n',
  );
  const cleanHtmlRun = spawnSync(py, [script, cleanHtml], { encoding: 'utf8' });
  assert.equal(cleanHtmlRun.status, 0, cleanHtmlRun.stdout + cleanHtmlRun.stderr);
  assert.match(cleanHtmlRun.stdout, /0 error\(s\), 0 warning\(s\)/);

  const sloppyTsx = path.join(dir, 'Sloppy.tsx');
  fs.writeFileSync(
    sloppyTsx,
    'export function Bad() {\n' +
      '  return <div className="to-blue-500 from-indigo-500 border-l-[4px] uppercase font-mono text-[10px]">\n' +
      '    <p>Draft => Review => Ship</p>\n' +
      '    <button onClick={() => globalThis.confirm("go?")}>Go</button>\n' +
      '  </div>;\n' +
      '}\n',
  );
  const sloppyTsxRun = spawnSync(py, [script, sloppyTsx], { encoding: 'utf8' });
  assert.equal(sloppyTsxRun.status, 1, sloppyTsxRun.stdout);
  for (const rule of ['AI_PURPLE_BLUE_GRADIENT', 'LEFT_BORDER_ACCENT_CARD', 'ALL_CAPS_MONO_EYEBROW', 'ASCII_ARROW_CHAIN', 'BLOCKING_DIALOG']) {
    assert.match(sloppyTsxRun.stdout, new RegExp(`\\b${rule}\\b`), `expected ${rule} in:\n${sloppyTsxRun.stdout}`);
  }

  const warnOnlyHtml = path.join(dir, 'warn.html');
  fs.writeFileSync(warnOnlyHtml, '<div class="fps">0</div>\n');
  assert.equal(spawnSync(py, [script, warnOnlyHtml], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync(py, [script, '--strict', warnOnlyHtml], { encoding: 'utf8' }).status, 1);

  const sloppyCss = path.join(dir, 'sloppy.css');
  fs.writeFileSync(
    sloppyCss,
    '.hero { background: linear-gradient(90deg, #6366f1, #3b82f6); border-left: 4px solid #fff; }\n' +
      '.eyebrow { text-transform: uppercase; font-family: monospace; letter-spacing: 0.2em; }\n',
  );
  const sloppyCssRun = spawnSync(py, [script, sloppyCss], { encoding: 'utf8' });
  assert.equal(sloppyCssRun.status, 1, sloppyCssRun.stdout);
  for (const rule of ['AI_PURPLE_BLUE_GRADIENT', 'LEFT_BORDER_ACCENT_CARD', 'ALL_CAPS_MONO_EYEBROW']) {
    assert.match(sloppyCssRun.stdout, new RegExp(`\\b${rule}\\b`), `expected ${rule} in:\n${sloppyCssRun.stdout}`);
  }

  const sloppyHtml = path.join(dir, 'sloppy.html');
  fs.writeFileSync(
    sloppyHtml,
    '<img src="https://images.unsplash.com/photo-1">\n' +
      '<p>Draft -> Review -> Ship</p>\n' +
      '<div class="fps">0</div>\n' +
      '<button onclick="alert(\'hi\')">Click</button>\n',
  );
  const sloppyRun = spawnSync(py, [script, sloppyHtml], { encoding: 'utf8' });
  assert.equal(sloppyRun.status, 1, sloppyRun.stdout);
  for (const rule of ['BLOCKING_DIALOG', 'PLACEHOLDER_IMAGE_SERVICE', 'ASCII_ARROW_CHAIN', 'MISSING_TABULAR_NUMS']) {
    assert.match(sloppyRun.stdout, new RegExp(`\\b${rule}\\b`), `expected ${rule} in:\n${sloppyRun.stdout}`);
  }
});

test('modernizacao skill and canonical specs are centralized and linked cleanly', () => {
  const modDir = path.join(ROOT, 'skills/modernizacao');
  for (const rel of [
    'SKILL.md',
    'references/EXIGENCIAS.md',
    'references/ENTREGA_DOS_JOGOS.md',
    'assets/exigencias.tsv',
    'scripts/arte.py',
    'references/extracao.md',
    'scripts/outpaint_multicamera.py',
    'references/outpaint-multicamera.md',
  ]) {
    assert.ok(fs.existsSync(path.join(modDir, rel)), `missing modernizacao/${rel}`);
  }
  const modSkillMd = fs.readFileSync(path.join(modDir, 'SKILL.md'), 'utf8');
  assert.match(modSkillMd, /references\/outpaint-multicamera\.md/);
  assert.match(modSkillMd, /scripts\/outpaint_multicamera\.py/);
  const exMd = fs.readFileSync(path.join(modDir, 'references/EXIGENCIAS.md'), 'utf8');
  for (const id of ['A4', 'A5', 'A19', 'A21', 'B5', 'D13', 'T1', 'T3']) {
    assert.match(exMd, new RegExp(`\\*\\*${id}\\b`), `missing ${id} in canonical EXIGENCIAS.md`);
  }
  assert.match(exMd, /Split-Rate/i);
  assert.match(json('plugin.json').description, /\b14 workflow skills\b/);
  const market = json('.claude-plugin/marketplace.json').plugins[0];
  assert.ok(market.skills.includes('./skills/modernizacao'), 'marketplace.json should include ./skills/modernizacao');
  assert.match(market.description, /\b12 skills\b/);
  const recompRecursos = fs.readFileSync(path.join(ROOT, 'skills/recomp/references/recursos.md'), 'utf8');
  assert.match(recompRecursos, /\.\.\/modernizacao\/scripts\/arte\.py/);
  assert.match(recompRecursos, /\.\.\/modernizacao\/references\/extracao\.md/);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildWorkspaceSnapshot,
  detectOversizedRuleFiles,
  isUnsafeRootDir,
  processSessionStart,
  resolveSessionWorkspaceDir,
  truncateUtf8,
} from '../hooks/session-start.mjs';
import {
  getCarbonLoopDataDir,
  getLsBridgePath,
  publishLsBridgeFromEnv,
  readLsBridge,
} from '../ls_bridge.mjs';
import { resolveAgyVisionBin } from '../agy-vision-launcher.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const HOOK_SCRIPT = path.resolve(__dirname, '..', 'hooks', 'session-start.mjs');

test('1. buildWorkspaceSnapshot emits git, scripts, 2-level tree, rule warn, and caps at <=1500 UTF-8 bytes', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ss-'));
  try {
    fs.mkdirSync(path.join(tmp, 'src', 'core'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'node_modules', 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(tmp, '.agents', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node --test', build: 'esbuild' } }), 'utf8');
    fs.writeFileSync(path.join(tmp, 'src', 'index.mjs'), 'export const x = 1;\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'node_modules', 'pkg', 'index.js'), '', 'utf8');
    fs.writeFileSync(path.join(tmp, '.agents', 'rules', 'huge.md'), 'A'.repeat(18 * 1024), 'utf8');

    execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmp, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmp, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['add', 'package.json'], { cwd: tmp, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init demo'], { cwd: tmp, stdio: 'ignore', windowsHide: true });

    const oversized = detectOversizedRuleFiles(tmp);
    assert.equal(oversized.length, 1);
    assert.equal(oversized[0].path, '.agents/rules/huge.md');

    const snap = buildWorkspaceSnapshot(tmp);
    assert.ok(Buffer.byteLength(snap, 'utf8') <= 1500, `expected <=1500B, got ${Buffer.byteLength(snap, 'utf8')}`);
    assert.ok(snap.includes('[agy-toolkit snapshot]'));
    assert.ok(snap.includes('git: branch='));
    assert.ok(snap.includes('init demo'));
    assert.ok(snap.includes('npm scripts: test, build'));
    const treeLine = snap.split('\n').find((l) => l.startsWith('tree:')) || '';
    assert.ok(treeLine.includes('src/('));
    assert.ok(!treeLine.includes('node_modules'));
    assert.ok(snap.includes('rule-size warn (>16 KB): .agents/rules/huge.md'));

    // Multi-byte UTF-8 truncation never exceeds cap or splits surrogate pairs
    const multi = '🚀ação '.repeat(400);
    const trunc = truncateUtf8(multi, 200);
    assert.ok(Buffer.byteLength(trunc, 'utf8') <= 200);
    assert.ok(trunc.endsWith('…'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('2. resolveSessionWorkspaceDir skips home/OS roots and respects AGY_TOOLKIT_SNAPSHOT=0', () => {
  assert.equal(isUnsafeRootDir(os.homedir()), true);
  assert.equal(isUnsafeRootDir(path.parse(os.homedir()).root), true);
  assert.equal(resolveSessionWorkspaceDir({ cwd: os.homedir() }, {}), '');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ss-env-'));
  try {
    fs.writeFileSync(path.join(tmp, 'README.md'), '# hi\n', 'utf8');
    assert.equal(resolveSessionWorkspaceDir({ workspacePaths: [tmp] }, {}), tmp);
    assert.deepEqual(processSessionStart({ cwd: tmp }, { env: { AGY_TOOLKIT_SNAPSHOT: '0' }, log: false }), {});
    const res = processSessionStart({ cwd: tmp }, { env: {}, log: false });
    assert.equal(res.injectSteps.length, 1);
    assert.ok(res.injectSteps[0].systemMessage.systemMessage.includes('README.md'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. CLI entrypoint fails open on bad stdin and emits valid JSON on real workspace', () => {
  const bad = spawnSync(process.execPath, ['--no-warnings', HOOK_SCRIPT], {
    input: 'not-json',
    encoding: 'utf8',
    env: { ...process.env, AGY_TOOLKIT_DISABLE_ACTIVITY: '1' },
  });
  assert.equal(bad.status, 0);
  assert.deepEqual(JSON.parse(bad.stdout.trim()), {});

  const ok = spawnSync(process.execPath, ['--no-warnings', HOOK_SCRIPT], {
    input: JSON.stringify({ workspacePaths: [REPO_ROOT] }),
    encoding: 'utf8',
    env: { ...process.env, AGY_TOOLKIT_DISABLE_ACTIVITY: '1' },
  });
  assert.equal(ok.status, 0);
  const parsed = JSON.parse(ok.stdout.trim());
  const msg = parsed.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.ok(msg.includes('[agy-toolkit snapshot]'));
  assert.ok(Buffer.byteLength(msg, 'utf8') <= 1500);
});

test('4. hooks.json registers SessionStart and mcp_config.json enables selective eager tools', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8'));
  const ss = hooks['agy-toolkit']?.SessionStart;
  assert.ok(Array.isArray(ss) && ss.length === 1);
  assert.ok(ss[0].command.includes('session-start.mjs'));

  const mcp = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'mcp_config.json'), 'utf8'));
  assert.equal(mcp.mcpServers.tools.tools.fast_search.eager, true);
  assert.equal(mcp.mcpServers.tools.tools.fast_find.eager, true);
  assert.equal(mcp.mcpServers.tools.tools.data_query.eager, true);
  assert.equal(mcp.mcpServers.lab.tools.build_and_test.eager, true);
  // Keep less frequent servers lazy to avoid fixed prompt bloat
  assert.equal(mcp.mcpServers.windows.tools, undefined);
  assert.equal(mcp.mcpServers.code.tools, undefined);
  assert.equal(mcp.mcpServers.vision.command, 'node');
  assert.deepEqual(mcp.mcpServers.vision.args, [
    '${PLUGIN_ROOT}/modules/shared/agy-vision-launcher.mjs',
    'mcp',
    '--profile',
    'full',
  ]);
  assert.equal(mcp.mcpServers.vision.tools, undefined);
});

test('5. ls_bridge.mjs publishes atomically, skips fresh duplicates, and integrates with processSessionStart before early returns', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lsb-'));
  const prevDir = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  process.env.AGY_ORCHESTRATOR_DATA_DIR = tmp;
  try {
    assert.equal(getCarbonLoopDataDir(), path.resolve(tmp));
    assert.equal(getLsBridgePath(), path.join(path.resolve(tmp), 'ls-bridge.json'));
    assert.equal(readLsBridge(), null);

    // Missing env -> no write
    assert.equal(publishLsBridgeFromEnv({}), false);
    assert.equal(readLsBridge(), null);

    // Valid env -> publishes atomically
    const env1 = {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:51234',
      ANTIGRAVITY_CSRF_TOKEN: 'tok-alpha-123',
      ANTIGRAVITY_PROJECT_ID: 'proj-demo',
    };
    assert.equal(publishLsBridgeFromEnv(env1), true);
    const first = readLsBridge();
    assert.ok(first);
    assert.equal(first.lsAddress, '127.0.0.1:51234');
    assert.equal(first.csrfToken, 'tok-alpha-123');
    assert.equal(first.projectId, 'proj-demo');
    assert.equal(first.pid, process.pid);

    // Same values within 30s -> skipped
    assert.equal(publishLsBridgeFromEnv(env1), false);
    assert.equal(readLsBridge().updatedAt, first.updatedAt);

    // Changed token -> rewritten
    assert.equal(
      publishLsBridgeFromEnv({
        ...env1,
        ANTIGRAVITY_CSRF_TOKEN: 'tok-beta-456',
      }),
      true,
    );
    assert.equal(readLsBridge().csrfToken, 'tok-beta-456');

    // processSessionStart publishes even when AGY_TOOLKIT_SNAPSHOT=0 (before early returns)
    const res = processSessionStart(
      {},
      {
        env: {
          AGY_TOOLKIT_SNAPSHOT: '0',
          ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:59999',
          ANTIGRAVITY_CSRF_TOKEN: 'tok-hook-789',
        },
        log: false,
      },
    );
    assert.deepEqual(res, {});
    const fromHook = readLsBridge();
    assert.equal(fromHook.lsAddress, '127.0.0.1:59999');
    assert.equal(fromHook.csrfToken, 'tok-hook-789');

    // publishBridge: false suppresses bridge updates
    processSessionStart(
      {},
      {
        publishBridge: false,
        env: {
          AGY_TOOLKIT_SNAPSHOT: '0',
          ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:50000',
          ANTIGRAVITY_CSRF_TOKEN: 'tok-ignored',
        },
        log: false,
      },
    );
    assert.equal(readLsBridge().csrfToken, 'tok-hook-789');
  } finally {
    if (prevDir === undefined) delete process.env.AGY_ORCHESTRATOR_DATA_DIR;
    else process.env.AGY_ORCHESTRATOR_DATA_DIR = prevDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('6. agy-vision-launcher resolves AGY_VISION_BIN override and installed agy-vision binary', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vis-'));
  const prevEnv = process.env.AGY_VISION_BIN;
  try {
    const fakeBin = path.join(tmp, 'agy-vision-override.exe');
    fs.writeFileSync(fakeBin, '', 'utf8');
    process.env.AGY_VISION_BIN = fakeBin;
    assert.equal(resolveAgyVisionBin({ bypassCache: true }), fakeBin);

    delete process.env.AGY_VISION_BIN;
    const resolved = resolveAgyVisionBin({ bypassCache: true });
    assert.equal(typeof resolved, 'string');
    if (resolved) {
      const launcher = path.join(REPO_ROOT, 'modules', 'shared', 'agy-vision-launcher.mjs');
      const ver = spawnSync(process.execPath, [launcher, '--version'], { encoding: 'utf8', timeout: 8000 });
      assert.equal(ver.status, 0, ver.stderr);
      assert.match(ver.stdout, /agy-vision/i);
    }
  } finally {
    if (prevEnv === undefined) delete process.env.AGY_VISION_BIN;
    else process.env.AGY_VISION_BIN = prevEnv;
    resolveAgyVisionBin({ bypassCache: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

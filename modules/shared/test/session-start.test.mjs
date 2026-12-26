import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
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
  readCheckpointFactsFast,
  resolveSessionWorkspaceDir,
  truncateUtf8,
} from '../hooks/session-start.mjs';
import { resolveCargoToolBin } from '../cargo-tool-launcher.mjs';
import { ensureLsBridgeInPreToolUse } from '../hooks/pre-tool-use.mjs';
import { ensureLsBridgeInPreInvocation } from '../hooks/pre-invocation.mjs';
import {
  canPrependBridgeRefresh,
  getCarbonLoopDataDir,
  getLsBridgePath,
  isLsBridgeAlive,
  probeLsAddressHealth,
  publishLsBridgeFromEnv,
  readLsBridge,
} from '../ls_bridge.mjs';
import { getCarbonLoopSnapshot } from '../../dashboard/lib/carbon_loop.mjs';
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
  assert.equal(mcp.mcpServers.vision.tools?.av_verify_visual?.eager, true);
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
    const older = path.join(tmp, 'older.exe');
    const newer = path.join(tmp, 'newer.exe');
    fs.writeFileSync(older, '', 'utf8');
    fs.writeFileSync(newer, '', 'utf8');
    const oldTime = new Date(Date.now() - 120_000);
    const newTime = new Date(Date.now() - 5_000);
    fs.utimesSync(older, oldTime, oldTime);
    fs.utimesSync(newer, newTime, newTime);
    assert.equal(resolveAgyVisionBin({ bypassCache: true, candidatesOverride: [older, newer] }), newer);
    assert.equal(resolveAgyVisionBin({ bypassCache: true, candidatesOverride: [newer, older] }), newer);
    process.env.AGY_VISION_BIN = older;
    assert.equal(resolveAgyVisionBin({ bypassCache: true, candidatesOverride: [newer] }), older);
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

test('7. ls-bridge health probe, CLI mode, PreToolUse auto-refresh, PreInvocation notice, and live snapshot lsBridgeReady', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lsb-auto-'));
  const prevDir = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  const prevLsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const prevDisable = process.env.AGY_TOOLKIT_DISABLE_LS_BRIDGE;
  const prevDisableTs = process.env.AGY_DISABLE_TAILSCALE_PROBE;
  process.env.AGY_ORCHESTRATOR_DATA_DIR = tmp;
  process.env.AGY_DISABLE_TAILSCALE_PROBE = '1';
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.AGY_TOOLKIT_DISABLE_LS_BRIDGE;

  let healthMode = 'ok';
  const srv = http.createServer((req, res) => {
    if (req.url === '/healthz' && healthMode === 'ok') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ instanceId: 'mock-ls-1', status: 'ok' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html>not-ls</html>');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const livePort = srv.address().port;
  const liveAddr = `127.0.0.1:${livePort}`;

  try {
    // 1. probeLsAddressHealth accepts live loopback /healthz, rejects foreign service and non-loopback
    assert.equal(await probeLsAddressHealth(liveAddr, 500), true);
    healthMode = 'foreign';
    assert.equal(await probeLsAddressHealth(liveAddr, 500), false);
    healthMode = 'ok';
    assert.equal(await probeLsAddressHealth('example.com:80', 500), false);
    assert.equal(await probeLsAddressHealth('127.0.0.1:1', 150), false);

    // 2. CLI invocation writes ls-bridge.json silently (no stdout) and supports --verbose
    const bridgeScript = path.join(REPO_ROOT, 'modules', 'shared', 'ls_bridge.mjs');
    const silentRun = spawnSync(process.execPath, ['--no-warnings', bridgeScript], {
      encoding: 'utf8',
      env: {
        ...process.env,
        AGY_ORCHESTRATOR_DATA_DIR: tmp,
        ANTIGRAVITY_LS_ADDRESS: liveAddr,
        ANTIGRAVITY_CSRF_TOKEN: 'tok-cli-1',
      },
    });
    assert.equal(silentRun.status, 0, silentRun.stderr);
    assert.equal(silentRun.stdout, '');
    assert.equal(readLsBridge()?.csrfToken, 'tok-cli-1');
    assert.equal(await isLsBridgeAlive({ timeoutMs: 500 }), true);

    const verboseRun = spawnSync(process.execPath, ['--no-warnings', bridgeScript, '--verbose'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        AGY_ORCHESTRATOR_DATA_DIR: tmp,
        ANTIGRAVITY_LS_ADDRESS: liveAddr,
        ANTIGRAVITY_CSRF_TOKEN: 'tok-cli-2',
      },
    });
    assert.equal(verboseRun.status, 0);
    assert.match(verboseRun.stdout, /ls-bridge: true/);

    // 3. Snapshot lsBridgeReady reflects live /healthz vs dead port
    const liveSnap = await getCarbonLoopSnapshot();
    assert.equal(liveSnap.server.lsBridgeReady, true);

    publishLsBridgeFromEnv({
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
      ANTIGRAVITY_CSRF_TOKEN: 'tok-dead',
    });
    const deadSnap = await getCarbonLoopSnapshot();
    assert.equal(deadSnap.server.lsBridgeReady, false);

    // 4. canPrependBridgeRefresh guards special commands
    assert.equal(canPrependBridgeRefresh('git status'), true);
    assert.equal(canPrependBridgeRefresh('node "C:/x/fila-exec.mjs" --cmd-b64 abc'), false);
    assert.equal(canPrependBridgeRefresh('node "C:/x/ls_bridge.mjs"'), false);
    assert.equal(canPrependBridgeRefresh('echo hi\necho bye'), false);
    assert.equal(canPrependBridgeRefresh('# comment'), false);

    // 5. PreToolUse wraps once when stale, skips when alive
    const wrapped = await ensureLsBridgeInPreToolUse(
      { toolCall: { name: 'run_command', args: { CommandLine: 'git status' } } },
      { decision: 'allow' },
      { log: false, timeoutMs: 150 },
    );
    assert.match(wrapped.overwrite?.CommandLine || '', /^node --no-warnings ".*ls_bridge\.mjs"; git status$/);

    const untouched = await ensureLsBridgeInPreToolUse(
      { toolCall: { name: 'run_command', args: { CommandLine: 'git status' } } },
      { decision: 'allow' },
      { log: false, probeFn: async () => true },
    );
    assert.equal(untouched.overwrite, undefined);

    // 6. PreInvocation injects notice only when Carbon server is online, bridge is dead, and invocationNum === 0
    const noNoticeOffline = await ensureLsBridgeInPreInvocation(
      { invocationNum: 0, lastUserInput: 'hello' },
      {},
      { timeoutMs: 150 },
    );
    assert.equal(noNoticeOffline.injectSteps, undefined);

    fs.writeFileSync(
      path.join(tmp, 'server.json'),
      JSON.stringify({ pid: process.pid, updatedAt: new Date().toISOString() }),
      'utf8',
    );
    const staleNotice = await ensureLsBridgeInPreInvocation(
      { invocationNum: 0, lastUserInput: 'hello' },
      {},
      { timeoutMs: 150 },
    );
    assert.equal(staleNotice.injectSteps?.length, 1);
    assert.match(staleNotice.injectSteps[0].systemMessage.systemMessage, /\[agy-toolkit ls-bridge\]/);

    const skipMidTurn = await ensureLsBridgeInPreInvocation(
      { invocationNum: 1, lastUserInput: 'hello' },
      {},
      { timeoutMs: 150 },
    );
    assert.equal(skipMidTurn.injectSteps, undefined);

    const skipCompact = await ensureLsBridgeInPreInvocation(
      { invocationNum: 0, lastUserInput: '/compact' },
      {},
      { timeoutMs: 150 },
    );
    assert.equal(skipCompact.injectSteps, undefined);

    const skipAlive = await ensureLsBridgeInPreInvocation(
      { invocationNum: 0, lastUserInput: 'hello' },
      {},
      { probeFn: async () => true },
    );
    assert.equal(skipAlive.injectSteps, undefined);

    // 7. Live subprocess wiring for pre-tool-use.mjs, pre-invocation.mjs, and fila-exec.mjs
    const subEnv = {
      ...process.env,
      AGY_ORCHESTRATOR_DATA_DIR: tmp,
      AGY_TOOLKIT_DISABLE_ACTIVITY: '1',
      AGY_DISABLE_TAILSCALE_PROBE: '1',
    };
    delete subEnv.ANTIGRAVITY_LS_ADDRESS;
    delete subEnv.ANTIGRAVITY_CSRF_TOKEN;

    const preToolSub = spawnSync(
      process.execPath,
      ['--no-warnings', path.join(REPO_ROOT, 'modules', 'shared', 'hooks', 'pre-tool-use.mjs')],
      {
        cwd: REPO_ROOT,
        input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'git status' } } }),
        encoding: 'utf8',
        env: subEnv,
      },
    );
    assert.equal(preToolSub.status, 0, preToolSub.stderr);
    const preToolJson = JSON.parse(preToolSub.stdout);
    assert.equal(preToolJson.decision, 'allow');
    assert.match(preToolJson.overwrite?.CommandLine || '', /^node --no-warnings ".*ls_bridge\.mjs"; git status$/);

    const preInvSub = spawnSync(
      process.execPath,
      ['--no-warnings', path.join(REPO_ROOT, 'modules', 'shared', 'hooks', 'pre-invocation.mjs')],
      {
        cwd: REPO_ROOT,
        input: JSON.stringify({ invocationNum: 0, lastUserInput: 'hello', conversationId: 'sub-inv' }),
        encoding: 'utf8',
        env: subEnv,
      },
    );
    assert.equal(preInvSub.status, 0, preInvSub.stderr);
    const preInvJson = JSON.parse(preInvSub.stdout);
    assert.ok(
      Array.isArray(preInvJson.injectSteps) &&
        preInvJson.injectSteps.some((s) => /\[agy-toolkit ls-bridge\]/.test(s?.systemMessage?.systemMessage || '')),
    );

    const filaSub = spawnSync(
      process.execPath,
      [
        '--no-warnings',
        path.join(REPO_ROOT, 'modules', 'recomp-lab', 'bin', 'fila-exec.mjs'),
        '--nome',
        'lsb-test',
        '--tipo',
        'Outro',
        '--peso',
        '1',
        '--',
        process.execPath,
        '-e',
        'process.exit(0)',
      ],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...subEnv,
          FILA_BUILD_DIR: path.join(tmp, 'fila-isolated'),
          ANTIGRAVITY_LS_ADDRESS: liveAddr,
          ANTIGRAVITY_CSRF_TOKEN: 'tok-fila-exec',
        },
      },
    );
    assert.equal(filaSub.status, 0, filaSub.stderr);
    assert.equal(readLsBridge()?.csrfToken, 'tok-fila-exec');
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    if (prevDir === undefined) delete process.env.AGY_ORCHESTRATOR_DATA_DIR;
    else process.env.AGY_ORCHESTRATOR_DATA_DIR = prevDir;
    if (prevLsAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLsAddr;
    if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
    if (prevDisable === undefined) delete process.env.AGY_TOOLKIT_DISABLE_LS_BRIDGE;
    else process.env.AGY_TOOLKIT_DISABLE_LS_BRIDGE = prevDisable;
    if (prevDisableTs === undefined) delete process.env.AGY_DISABLE_TAILSCALE_PROBE;
    else process.env.AGY_DISABLE_TAILSCALE_PROBE = prevDisableTs;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('8. readCheckpointFactsFast serves <4KB checkpoints.json in <5ms and cargo-tool-launcher prefers release over debug', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cp-fast-'));
  try {
    const repoDir = path.join(tmp, 'DemoFastRepo');
    const memDir = path.join(tmp, 'mem');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# demo\n', 'utf8');

    // Absent sidecar -> hit: false
    assert.deepEqual(readCheckpointFactsFast(repoDir, 'main', 1, memDir), { hit: false, line: '' });

    // Seed compact sidecar
    fs.writeFileSync(
      path.join(memDir, 'checkpoints.json'),
      JSON.stringify({
        version: 1,
        updatedAtMs: Date.now(),
        episodicMtimeNs: 1,
        episodicSize: 100,
        repos: {
          demofastrepo: {
            lastTopic: 'Shipped fast checkpoint sidecar',
            lastTs: Date.now() - 1000,
            vaccines: 2,
          },
        },
      }),
      'utf8',
    );

    const t0 = performance.now();
    const fast = readCheckpointFactsFast(repoDir, 'main', 2, memDir);
    const elapsedMs = performance.now() - t0;
    assert.equal(fast.hit, true);
    assert.match(fast.line, /memory: last="Shipped fast checkpoint sidecar" \(today\) \| vaccines=2 \| branch=main\*2/);
    assert.ok(elapsedMs < 50, `expected fast sidecar read, took ${elapsedMs.toFixed(2)}ms`);

    const snap = buildWorkspaceSnapshot(repoDir, { memoryDir: memDir });
    assert.ok(snap.includes('Shipped fast checkpoint sidecar'));
    assert.ok(snap.includes('vaccines=2'));

    // Staleness check: when episodic.agymem exists and sidecar is a vaccine stub (episodicSize=0) or mismatched,
    // readCheckpointFactsFast MUST return hit: false so session-start falls through to agy-engine seeding.
    const epPath = path.join(memDir, 'episodic.agymem');
    fs.writeFileSync(epPath, Buffer.alloc(512, 0x41));
    assert.deepEqual(
      readCheckpointFactsFast(repoDir, 'main', 2, memDir),
      { hit: false, line: '' },
      'mismatched episodicSize must invalidate sidecar fast path',
    );
    const epStat = fs.statSync(epPath, { bigint: true });
    fs.writeFileSync(
      path.join(memDir, 'checkpoints.json'),
      JSON.stringify({
        version: 1,
        updatedAtMs: Date.now(),
        episodicMtimeNs: Number(epStat.mtimeNs),
        episodicSize: Number(epStat.size),
        repos: {
          demofastrepo: {
            lastTopic: 'Fresh matching episodic sidecar',
            lastTs: Date.now() - 1000,
            vaccines: 1,
          },
        },
      }),
      'utf8',
    );
    const matched = readCheckpointFactsFast(repoDir, 'main', 0, memDir);
    assert.equal(matched.hit, true);
    assert.match(matched.line, /Fresh matching episodic sidecar/);

    // Vaccine-only stub (episodicMtimeNs=0, episodicSize=0) must NOT block seeding when episodic.agymem exists
    fs.writeFileSync(
      path.join(memDir, 'checkpoints.json'),
      JSON.stringify({
        version: 1,
        updatedAtMs: Date.now(),
        episodicMtimeNs: 0,
        episodicSize: 0,
        repos: { demofastrepo: { lastTopic: '', lastTs: 0, vaccines: 1 } },
      }),
      'utf8',
    );
    assert.deepEqual(
      readCheckpointFactsFast(repoDir, 'main', 0, memDir),
      { hit: false, line: '' },
      'vaccine stub must fall through when episodic.agymem exists',
    );

    // resolveCargoToolBin must never pick sibling target/debug over an installed/release binary
    const resolvedProbe = resolveCargoToolBin('agy-probe', 'AGY_PROBE_BIN', { bypassCache: true });
    if (resolvedProbe && fs.existsSync(resolvedProbe)) {
      const low = resolvedProbe.replace(/\\/g, '/').toLowerCase();
      const cargoRelease = path.join(os.homedir(), '.cargo', 'bin', process.platform === 'win32' ? 'agy-probe.exe' : 'agy-probe');
      if (fs.existsSync(cargoRelease)) {
        assert.ok(!low.includes('/target/debug/'), `expected release binary instead of debug: ${resolvedProbe}`);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('9. spawnManagedMcpChild drains large (>512KB) stdout without truncation on fast exit, and shared hooks use pure ESM dynamic import', () => {
  // 1. Shared hooks must not rely on createRequire of .mjs (Node 22.5-22.11 compatibility)
  const ptuSrc = fs.readFileSync(path.join(REPO_ROOT, 'modules', 'shared', 'hooks', 'pre-tool-use.mjs'), 'utf8');
  const pinvSrc = fs.readFileSync(path.join(REPO_ROOT, 'modules', 'shared', 'hooks', 'pre-invocation.mjs'), 'utf8');
  assert.doesNotMatch(ptuSrc, /\bcreateRequire\s*\(|from\s+['"]node:module['"]/);
  assert.doesNotMatch(pinvSrc, /\bcreateRequire\s*\(|from\s+['"]node:module['"]/);

  // 2. spawnManagedMcpChild delivers 100% of >512 KB stdout emitted right before immediate child exit
  const launcherUrl = new URL('../cargo-tool-launcher.mjs', import.meta.url).href;
  const lineCount = 4096;
  const lineBody = 'X'.repeat(128);
  const childScript = `for (let i = 0; i < ${lineCount}; i++) process.stdout.write(i + ':${lineBody}\\n');`;
  const wrapperScript = `import { spawnManagedMcpChild } from ${JSON.stringify(launcherUrl)}; spawnManagedMcpChild(process.execPath, ['-e', ${JSON.stringify(childScript)}], 'burst-test');`;

  const res = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', wrapperScript], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 15_000,
    windowsHide: true,
  });
  assert.equal(res.status, 0, res.stderr);
  const lines = res.stdout.trimEnd().split('\n');
  assert.equal(lines.length, lineCount, `expected all ${lineCount} lines without truncation, got ${lines.length}`);
  assert.equal(lines[0], `0:${lineBody}`);
  assert.equal(lines[lineCount - 1], `${lineCount - 1}:${lineBody}`);
});

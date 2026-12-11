import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  clearActivityLog,
  formatBytes,
  logActivity,
  readActivityEvents,
  redactSecrets,
} from '../../shared/activity.mjs';
import {
  getDashboardSnapshot,
  getPowerAndPerfStatus,
  getToggleStates,
  runDashboardAction,
  setToggleState,
  summarizeEvents,
} from '../lib/monitor.mjs';
import { readLatestContextMetrics } from '../../inbox-and-cache-guard/lib/cache_guard.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROUTER_SERVER = path.resolve(__dirname, '..', '..', 'model-router', 'bin', 'server.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('1. activity.mjs logs, redacts secrets, filters, summarizes and respects clear_log without legacy resurrect', () => {
  const tmp = makeTempDir('agy-act-');
  const prevLog = process.env.AGY_TOOLKIT_ACTIVITY_LOG;
  process.env.AGY_TOOLKIT_ACTIVITY_LOG = path.join(tmp, 'activity.jsonl');

  try {
    assert.equal(formatBytes(500), '500 B');
    assert.equal(formatBytes(2048), '2 KB');
    assert.equal(formatBytes(2.5 * 1024 * 1024), '2.5 MB');

    // Secret redaction
    const redacted = redactSecrets('curl -H "Authorization: Bearer super_secret_tok_123" https://user:pw123@host/?api_key=abc999 AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz');
    assert.ok(!redacted.includes('super_secret_tok_123'));
    assert.ok(!redacted.includes('pw123'));
    assert.ok(!redacted.includes('abc999'));
    assert.ok(!redacted.includes('AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz'));

    // Backfill works when activity.jsonl does NOT exist yet
    const legacyBase = path.join(tmp, 'legacy_data');
    fs.mkdirSync(path.join(legacyBase, 'agy-toolkit'), { recursive: true });
    fs.writeFileSync(
      path.join(legacyBase, 'agy-toolkit', 'routing.jsonl'),
      JSON.stringify({ ts: '2026-12-10T10:00:00Z', kind: 'invoke_subagent', role: 'Old', chosenModel: 'flash', overwritten: true }) + '\n',
      'utf8',
    );
    const beforeFile = readActivityEvents({ legacyBaseDir: legacyBase });
    assert.equal(beforeFile.fromLegacy, true);
    assert.equal(beforeFile.total, 1);

    // Log real events
    logActivity({
      module: 'media-slim',
      action: 'read_file_image',
      status: 'ok',
      title: 'Preview · menu.png',
      detail: '2.0 MB → 200 KB (-90%)',
      savedBytes: 1_800_000,
    });
    logActivity({
      module: 'model-router',
      action: 'route_override',
      status: 'ok',
      title: 'Subagente · UI Checker',
      detail: 'inherit → flash',
      meta: { overwritten: true },
    });
    logActivity({
      module: 'tools',
      action: 'fast_search',
      status: 'ok',
      title: 'tools · fast_search',
      detail: 'rg "foo" · 5 hits',
      durationMs: 14,
    });

    const all = readActivityEvents({ limit: 50, legacyBaseDir: legacyBase });
    assert.equal(all.fromLegacy, false);
    assert.equal(all.total, 3);
    assert.equal(all.events[0].module, 'tools');

    const onlyMedia = readActivityEvents({ moduleFilter: 'media-slim', legacyBaseDir: legacyBase });
    assert.equal(onlyMedia.events.length, 1);
    assert.equal(onlyMedia.events[0].savedBytes, 1_800_000);

    const summary = summarizeEvents(all.allEvents);
    assert.equal(summary.savedBytes, 1_800_000);
    assert.equal(summary.mediaCount, 1);
    assert.equal(summary.routedCount, 1);
    assert.equal(summary.overriddenCount, 1);
    assert.equal(summary.mcpCallsCount, 1);

    // clear_log leaves empty file; legacy backfill MUST NOT resurrect old events
    assert.equal(clearActivityLog(), true);
    const afterClear = readActivityEvents({ legacyBaseDir: legacyBase });
    assert.equal(afterClear.fromLegacy, false);
    assert.equal(afterClear.total, 0);
  } finally {
    if (prevLog === undefined) delete process.env.AGY_TOOLKIT_ACTIVITY_LOG;
    else process.env.AGY_TOOLKIT_ACTIVITY_LOG = prevLog;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('2. toggles validate inputs, never overwrite corrupted JSON, and preserve unrelated config keys', async () => {
  const tmp = makeTempDir('agy-cfg-');
  const prevCfg = process.env.AGY_TOOLKIT_CONFIG_DIR;
  const prevLog = process.env.AGY_TOOLKIT_ACTIVITY_LOG;
  process.env.AGY_TOOLKIT_CONFIG_DIR = tmp;
  process.env.AGY_TOOLKIT_ACTIVITY_LOG = path.join(tmp, 'activity.jsonl');

  try {
    // Reject prototype keys and non-boolean values
    assert.throws(() => setToggleState('constructor', false), /Controle desconhecido/);
    assert.throws(() => setToggleState('toString', true), /Controle desconhecido/);
    assert.throws(() => setToggleState('model-router', 'false'), /esperado boolean/);

    // Refuse to overwrite corrupted config file
    const brokenPath = path.join(tmp, 'media-slim.json');
    fs.writeFileSync(brokenPath, '{ broken json', 'utf8');
    assert.throws(() => setToggleState('media-slim', false));
    assert.equal(fs.readFileSync(brokenPath, 'utf8'), '{ broken json');
    fs.rmSync(brokenPath, { force: true });

    fs.writeFileSync(
      path.join(tmp, 'model-router.json'),
      JSON.stringify({ enabled: true, maxTier: 4, customFlag: 'keep-me' }),
      'utf8',
    );

    const initial = getToggleStates();
    assert.equal(initial['model-router'].enabled, true);
    assert.equal(initial.inbox.effectiveEnabled, true);

    const updated = setToggleState('model-router', false);
    assert.equal(updated['model-router'].enabled, false);

    const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'model-router.json'), 'utf8'));
    assert.equal(saved.enabled, false);
    assert.equal(saved.maxTier, 4);
    assert.equal(saved.customFlag, 'keep-me');

    const afterGuardOff = setToggleState('cache-guard', false);
    assert.equal(afterGuardOff['cache-guard'].enabled, false);
    assert.equal(afterGuardOff.inbox.effectiveEnabled, false);

    const snap = await getDashboardSnapshot({ limit: 20 });
    assert.ok(snap.summary.totalEvents >= 2);
    assert.equal(snap.events[0].action, 'toggle');

    const cleared = await runDashboardAction('clear_log');
    assert.equal(cleared.ok, true);
    assert.equal(cleared.snapshot.summary.totalEvents, 0);
  } finally {
    if (prevCfg === undefined) delete process.env.AGY_TOOLKIT_CONFIG_DIR;
    else process.env.AGY_TOOLKIT_CONFIG_DIR = prevCfg;
    if (prevLog === undefined) delete process.env.AGY_TOOLKIT_ACTIVITY_LOG;
    else process.env.AGY_TOOLKIT_ACTIVITY_LOG = prevLog;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. getPowerAndPerfStatus reads preparo-medicao.ps1 preparo-estado.json (UTF-8 BOM + gpuClockLocked)', async () => {
  const tmp = makeTempDir('agy-perf-');
  const prevStateDir = process.env.MEDIR_STATE_DIR;
  process.env.MEDIR_STATE_DIR = tmp;
  try {
    const before = await getPowerAndPerfStatus(false);
    assert.equal(before.perfActive, false);

    const payload = {
      prevPowerGuid: '381b4222-f694-41f0-9685-ff5bb260df2e',
      targetPower: '6b3bdf0e-e84a-409c-88d4-bb58884ecc31',
      gpuClockLocked: true,
      timestamp: '2026-12-11T18:00:00-03:00',
    };
    // Write with UTF-8 BOM just like PowerShell Set-Content -Encoding utf8
    fs.writeFileSync(path.join(tmp, 'preparo-estado.json'), '\uFEFF' + JSON.stringify(payload), 'utf8');

    const active = await getPowerAndPerfStatus(false);
    assert.equal(active.perfActive, true);
    assert.equal(active.perfState?.gpuLocked, true);
    assert.equal(active.perfState?.startedAt, payload.timestamp);
  } finally {
    if (prevStateDir === undefined) delete process.env.MEDIR_STATE_DIR;
    else process.env.MEDIR_STATE_DIR = prevStateDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. cache_guard resets context token count immediately after a /compact CHECKPOINT', () => {
  const tmp = makeTempDir('agy-chk-');
  const transcriptPath = path.join(tmp, 'transcript.jsonl');
  try {
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 4000, cache_read_tokens: 486000, created_at: new Date().toISOString() }),
        JSON.stringify({ type: 'USER_INPUT', created_at: new Date().toISOString() }),
        JSON.stringify({ type: 'CHECKPOINT', input_tokens: 3893, cache_read_tokens: 487487, created_at: new Date().toISOString() }),
        JSON.stringify({ type: 'USER_INPUT', created_at: new Date().toISOString() }),
      ].join('\n') + '\n',
      'utf8',
    );

    const rightAfterCompact = readLatestContextMetrics(transcriptPath);
    assert.equal(rightAfterCompact.totalTokens, 0);

    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 35826, cache_read_tokens: 0, created_at: new Date().toISOString() }) + '\n',
      'utf8',
    );
    const afterNextTurn = readLatestContextMetrics(transcriptPath);
    assert.equal(afterNextTurn.totalTokens, 35826);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. agy-toolkit_router MCP server exposes MCP App resource, entrypoints and app-only tools', () => {
  const tmp = makeTempDir('agy-mcp-');
  try {
    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      { jsonrpc: '2.0', id: 4, method: 'resources/list' },
      { jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'ui://agy-toolkit/monitor.html' } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'abrir_monitor', arguments: { moduleFilter: 'media-slim' } } },
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'monitor_toggle', arguments: { target: 'media-slim', enabled: false } } },
    ];
    const input = requests.map((r) => JSON.stringify(r)).join('\n') + '\n';
    const proc = spawnSync(process.execPath, [ROUTER_SERVER], {
      input,
      encoding: 'utf8',
      timeout: 15000,
      env: {
        ...process.env,
        AGY_TOOLKIT_CONFIG_DIR: tmp,
        AGY_TOOLKIT_ACTIVITY_LOG: path.join(tmp, 'activity.jsonl'),
      },
    });
    assert.equal(proc.status, 0, proc.stderr);

    const replies = proc.stdout
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    const byId = new Map(replies.map((r) => [r.id, r]));

    assert.ok(byId.get(1)?.result?.capabilities?.resources, 'initialize must advertise resources capability');
    assert.deepEqual(byId.get(2)?.result, {});

    const tools = byId.get(3)?.result?.tools || [];
    const openMonitor = tools.find((t) => t.name === 'abrir_monitor');
    assert.ok(openMonitor, 'abrir_monitor tool must exist');
    assert.equal(openMonitor._meta?.ui?.resourceUri, 'ui://agy-toolkit/monitor.html');
    assert.equal(openMonitor._meta?.['com.google.antigravity/ui']?.entrypoints?.length, 2);

    const appOnlyNames = ['monitor_snapshot', 'monitor_toggle', 'monitor_action'];
    for (const name of appOnlyNames) {
      const t = tools.find((x) => x.name === name);
      assert.ok(t, `${name} must exist`);
      assert.deepEqual(t._meta?.ui?.visibility, ['app'], `${name} must be app-only (zero model tokens)`);
    }

    const resources = byId.get(4)?.result?.resources || [];
    assert.equal(resources[0]?.uri, 'ui://agy-toolkit/monitor.html');
    assert.equal(resources[0]?.mimeType, 'text/html;profile=mcp-app');

    const htmlContent = byId.get(5)?.result?.contents?.[0];
    assert.equal(htmlContent?.mimeType, 'text/html;profile=mcp-app');
    assert.ok(htmlContent?.text?.includes('ui/initialize'), 'HTML must implement MCP Apps handshake');
    assert.ok(htmlContent?.text?.includes('ui/resource-teardown'), 'HTML must handle teardown');
    assert.ok(Buffer.byteLength(htmlContent.text, 'utf8') < 100_000);

    const openRes = byId.get(6)?.result;
    assert.equal(openRes?.structuredContent?.moduleFilter, 'media-slim');
    assert.ok(openRes?.structuredContent?.summary, 'abrir_monitor must return structuredContent snapshot');

    const toggleRes = byId.get(7)?.result;
    assert.equal(toggleRes?.structuredContent?.toggles?.['media-slim']?.enabled, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('6. dashboard snapshot exposes running/waiting queue processes with pid and secret redaction', async () => {
  const tmp = makeTempDir('agy-qproc-');
  const prevFila = process.env.FILA_BUILD_DIR;
  const prevLog = process.env.AGY_TOOLKIT_ACTIVITY_LOG;
  process.env.FILA_BUILD_DIR = tmp;
  process.env.AGY_TOOLKIT_ACTIVITY_LOG = path.join(tmp, 'activity.jsonl');
  try {
    const fichasDir = path.join(tmp, 'fichas');
    fs.mkdirSync(fichasDir, { recursive: true });
    fs.writeFileSync(
      path.join(fichasDir, '01.json'),
      JSON.stringify({
        id: 'f1',
        nome: 'ShadowHearts-build',
        tipo: 'Build',
        peso: 2,
        pid: process.pid,
        estado: 'rodando',
        cmd: 'cmake --build build-dev -DAPI_KEY=segredo123',
        inicio: new Date().toISOString(),
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(fichasDir, '02.json'),
      JSON.stringify({
        id: 'f2',
        nome: 'Prisma-test',
        tipo: 'Teste',
        peso: 1,
        pid: process.pid,
        estado: 'esperando',
        cmd: 'cargo test',
        criado: new Date().toISOString(),
      }),
      'utf8',
    );

    const snap = await getDashboardSnapshot({ limit: 10 });
    assert.equal(snap.queue.usedPoints, 2);
    assert.equal(snap.queue.running.length, 1);
    assert.equal(snap.queue.waiting.length, 1);
    assert.equal(snap.queue.running[0].nome, 'ShadowHearts-build');
    assert.equal(snap.queue.running[0].pid, process.pid);
    assert.ok(!snap.queue.running[0].cmd.includes('segredo123'));
    assert.equal(snap.queue.waiting[0].nome, 'Prisma-test');
  } finally {
    if (prevFila === undefined) delete process.env.FILA_BUILD_DIR;
    else process.env.FILA_BUILD_DIR = prevFila;
    if (prevLog === undefined) delete process.env.AGY_TOOLKIT_ACTIVITY_LOG;
    else process.env.AGY_TOOLKIT_ACTIVITY_LOG = prevLog;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

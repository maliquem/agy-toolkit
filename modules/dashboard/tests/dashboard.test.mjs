import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  clearActivityLog,
  formatBytes,
  logActivity,
  readActivityEvents,
  redactSecrets,
} from '../../shared/activity.mjs';
import {
  buildDiagnosticsText,
  getDashboardSnapshot,
  getPowerAndPerfStatus,
  getQuickSettings,
  getSystemHealth,
  getToggleStates,
  launchDepsInstaller,
  runDashboardAction,
  setQuickSetting,
  setToggleState,
  summarizeEvents,
} from '../lib/monitor.mjs';
import { loadToolkitSettings, resolveLanguage, saveToolkitSettings, withJsonFileLock } from '../../shared/settings.mjs';
import { resolveRipwireBin } from '../../shared/ripwire-launcher.mjs';
import { resolveAgyEngineBin } from '../../shared/agy-engine-client.mjs';
import { resolveAgyVisionBin } from '../../shared/agy-vision-launcher.mjs';
import { resolveAgyProbeBin } from '../../shared/agy-probe-launcher.mjs';
import { resolvePythonBin } from '../../shared/python.mjs';
import { VALID_MODEL_IDS } from '../../model-router/lib/catalog.mjs';
import {
  controlCarbonLoop,
  enableTailscaleFunnel,
  getCarbonLoopSnapshot,
  inspectTailscaleStatus,
  isFunnelActiveForPort,
  loadCarbonLoopConfig,
  resetCarbonLoopHealthCache,
  resolvePublicUrl,
  saveCarbonLoopConfig,
} from '../lib/carbon_loop.mjs';
import {
  getGithubEcosystemStatus,
  resetGithubUpdaterCache,
  syncToolkitToInstalledPlugin,
  updateGithubRepos,
} from '../lib/github_updater.mjs';
import { buildWorkspaceSnapshot, processSessionStart } from '../../shared/hooks/session-start.mjs';
import { acquireQueueSlot } from '../../recomp-lab/lib/queue.mjs';
import { extractOpenBackgroundTasks, getRuntimeActivity } from '../lib/runtime.mjs';
import { getTranscriptMetrics, parseTranscriptText } from '../lib/transcript_metrics.mjs';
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

    // Secret redaction (including AWS/GITHUB/--token without clobbering --max-tokens)
    const redacted = redactSecrets(
      'curl -H "Authorization: Bearer super_secret_tok_123" https://user:pw123@host/?api_key=abc999 AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz AWS_SECRET_ACCESS_KEY=aws999 GITHUB_TOKEN=gh999 --token=tok999 --max-tokens=512',
    );
    assert.ok(!redacted.includes('super_secret_tok_123'));
    assert.ok(!redacted.includes('pw123'));
    assert.ok(!redacted.includes('abc999'));
    assert.ok(!redacted.includes('AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz'));
    assert.ok(!redacted.includes('aws999'));
    assert.ok(!redacted.includes('gh999'));
    assert.ok(!redacted.includes('tok999'));
    assert.ok(redacted.includes('--max-tokens=512'));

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
      { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'monitor_action', arguments: { action: 'carbon_loop_control', control: 'clear' } } },
    ];
    const input = requests.map((r) => JSON.stringify(r)).join('\n') + '\n';
    const proc = spawnSync(process.execPath, [ROUTER_SERVER], {
      input,
      encoding: 'utf8',
      timeout: 15000,
      env: {
        ...process.env,
        AGY_TOOLKIT_CONFIG_DIR: tmp,
        AGY_TOOLKIT_DATA_DIR: tmp,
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
    assert.ok(Buffer.byteLength(htmlContent.text, 'utf8') < 155_000);

    const openRes = byId.get(6)?.result;
    assert.equal(openRes?.structuredContent?.moduleFilter, 'media-slim');
    assert.ok(openRes?.structuredContent?.summary, 'abrir_monitor must return structuredContent snapshot');

    const toggleRes = byId.get(7)?.result;
    assert.equal(toggleRes?.structuredContent?.toggles?.['media-slim']?.enabled, false);

    const clActionRes = byId.get(8)?.result;
    assert.equal(clActionRes?.structuredContent?.ok, true);
    assert.equal(clActionRes?.structuredContent?.control, 'clear');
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
        tipo: 'Medição',
        peso: 4,
        sozinho: true,
        pid: process.pid,
        estado: 'esperando',
        cmd: 'cargo test',
        criado: new Date().toISOString(),
      }),
      'utf8',
    );

    const prevTestMetrics = process.env.FILA_TEST_METRICS;
    const prevMaxCpu = process.env.FILA_MAX_CPU_PCT;
    process.env.FILA_TEST_METRICS = JSON.stringify({ cpuPct: 85, gpuPct: 10, ramPct: 40 });
    process.env.FILA_MAX_CPU_PCT = '80';
    try {
      const snap = await getDashboardSnapshot({ limit: 10 });
      assert.equal(snap.queue.usedPoints, 2);
      assert.equal(snap.queue.gpuUsed, 0);
      assert.equal(snap.queue.gpuCapacity, 1);
      assert.equal(snap.queue.resourceOverloaded, true);
      assert.ok(Number.isFinite(snap.queue.freeRamMb) && snap.queue.freeRamMb > 0);
      assert.ok(Number.isFinite(snap.queue.totalRamMb) && snap.queue.totalRamMb > 0);
      assert.equal(snap.queue.running.length, 1);
      assert.equal(snap.queue.waiting.length, 1);
      assert.equal(snap.queue.running[0].nome, 'ShadowHearts-build');
      assert.equal(snap.queue.running[0].sozinho, false);
      assert.equal(snap.queue.running[0].pid, process.pid);
      assert.ok(!snap.queue.running[0].cmd.includes('segredo123'));
      assert.equal(snap.queue.waiting[0].nome, 'Prisma-test');
      assert.equal(snap.queue.waiting[0].sozinho, true);
    } finally {
      if (prevTestMetrics === undefined) delete process.env.FILA_TEST_METRICS;
      else process.env.FILA_TEST_METRICS = prevTestMetrics;
      if (prevMaxCpu === undefined) delete process.env.FILA_MAX_CPU_PCT;
      else process.env.FILA_MAX_CPU_PCT = prevMaxCpu;
    }
  } finally {
    if (prevFila === undefined) delete process.env.FILA_BUILD_DIR;
    else process.env.FILA_BUILD_DIR = prevFila;
    if (prevLog === undefined) delete process.env.AGY_TOOLKIT_ACTIVITY_LOG;
    else process.env.AGY_TOOLKIT_ACTIVITY_LOG = prevLog;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('7. runtime.mjs detects active subagents and non-queued background tasks from local SQLite + transcripts', () => {
  const tmp = makeTempDir('agy-rt-');
  const dbPath = path.join(tmp, 'conversation_summaries.db');
  const brainDir = path.join(tmp, 'brain');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT '',
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL DEFAULT '[]',
        status text NOT NULL DEFAULT '',
        agent_name text NOT NULL DEFAULT '',
        parent_conversation_id text NOT NULL DEFAULT '',
        not_fully_idle numeric NOT NULL DEFAULT 0,
        killed numeric NOT NULL DEFAULT 0
      );
    `);

    const ins = db.prepare(
      `INSERT INTO conversation_summaries
       (conversation_id, title, step_count, last_modified_time, workspace_uris, status, agent_name, parent_conversation_id, not_fully_idle, killed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    ins.run('parent-1', 'Estudo de Framepacing', 50, '2026-12-11 19:26:04+00:00', '["file:///k:/src/Prisma"]', 'CASCADE_RUN_STATUS_RUNNING', '', '', 1, 0);
    ins.run('sub-active', '', 12, '2026-12-11 19:26:01+00:00', '["file:///k:/src/Prisma"]', 'CASCADE_RUN_STATUS_RUNNING', 'research', 'parent-1', 1, 0);
    ins.run('sub-killed-file', '', 8, '2026-12-11 19:25:00+00:00', '[]', 'CASCADE_RUN_STATUS_RUNNING', 'self', 'parent-1', 1, 0);
    ins.run('sub-idle', '', 20, '2026-12-11 19:10:00+00:00', '[]', 'CASCADE_RUN_STATUS_IDLE', 'self', 'parent-1', 0, 0);
    db.close();

    // Subagent descriptors
    const subDir = path.join(brainDir, 'parent-1', '.system_generated', 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(
      path.join(subDir, 'sub-active.json'),
      JSON.stringify({ conversationId: 'sub-active', subagentDescriptor: { typeName: 'research', role: 'Vulkan Auditor' }, state: 'SUBAGENT_STATE_ALIVE' }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(subDir, 'sub-killed-file.json'),
      JSON.stringify({ conversationId: 'sub-killed-file', subagentDescriptor: { typeName: 'self', role: 'Dead Sub' }, state: 'SUBAGENT_STATE_KILLED' }),
      'utf8',
    );

    // Subagent transcript with model
    const subLogDir = path.join(brainDir, 'sub-active', '.system_generated', 'logs');
    fs.mkdirSync(subLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(subLogDir, 'transcript.jsonl'),
      JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', created_at: '2026-12-11T19:26:01Z' }) + '\n',
      'utf8',
    );

    // Parent transcript covering all real Antigravity task lifecycles & edge cases
    const parentLogDir = path.join(brainDir, 'parent-1', '.system_generated', 'logs');
    fs.mkdirSync(parentLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(parentLogDir, 'transcript.jsonl'),
      [
        // 1. Pre-restart task -> cleared by shorter restart variant
        JSON.stringify({ type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-11T19:00:00Z', content: 'Created At: 2026-12-11T16:00:00-03:00\nTool is running as a background task with task id: parent-1/task-old\nTask Description: old cmd' }),
        JSON.stringify({ type: 'SYSTEM_MESSAGE', content: 'All your background tasks have been stopped due to server restart.' }),
        // 2. Quoted text in GENERIC/DONE output (fast_search / node) -> MUST NOT open fake task
        JSON.stringify({ type: 'GENERIC', status: 'DONE', created_at: '2026-12-11T19:10:00Z', content: 'Created At: 2026-12-11T16:10:00-03:00\nCompleted At: 2026-12-11T16:10:01-03:00\nmatches: ["Tool is running as a background task with task id: parent-1/task-fake"]' }),
        // 3. Path traversal taskId -> MUST be rejected
        JSON.stringify({ type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-11T19:11:00Z', content: 'Created At: 2026-12-11T16:11:00-03:00\nTool is running as a background task with task id: ../secret\nTask Description: bad' }),
        // 4. Finished task (normal) + US-spelled canceled + inverted cancelled + manage_task DONE
        JSON.stringify({ type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-11T19:12:00Z', content: 'Created At: 2026-12-11T16:12:00-03:00\nTool is running as a background task with task id: parent-1/task-done\nTask Description: done cmd' }),
        JSON.stringify({ type: 'SYSTEM_MESSAGE', content: 'Task id "parent-1/task-done" finished with result:\nCommand exited with code 0.' }),
        JSON.stringify({ type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-11T19:13:00Z', content: 'Created At: 2026-12-11T16:13:00-03:00\nTool is running as a background task with task id: parent-1/task-can1\nTask Description: can1' }),
        JSON.stringify({ type: 'GENERIC', status: 'DONE', content: 'Task "parent-1/task-can1" cancelled.' }),
        JSON.stringify({ type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-11T19:14:00Z', content: 'Created At: 2026-12-11T16:14:00-03:00\nTool is running as a background task with task id: parent-1/task-can2\nTask Description: can2' }),
        JSON.stringify({ type: 'SYSTEM_MESSAGE', content: 'Task id "parent-1/task-can2" was canceled with result:' }),
        JSON.stringify({ type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-11T19:15:00Z', content: 'Created At: 2026-12-11T16:15:00-03:00\nTool is running as a background task with task id: parent-1/task-stat\nTask Description: stat' }),
        JSON.stringify({ type: 'GENERIC', status: 'DONE', content: 'Task: parent-1/task-stat\nStatus: DONE' }),
        // 5. One-shot Timer closes on wakeup; Cron stays open after firing (even if mentioning fila-build)
        JSON.stringify({ type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-11T19:16:00Z', content: 'Created At: 2026-12-11T16:16:00-03:00\nTool is running as a background task with task id: parent-1/task-timer\nTask Description: Timer: 30s check' }),
        JSON.stringify({ type: 'SYSTEM_MESSAGE', content: '[Message] sender=parent-1/task-timer content=check now' }),
        JSON.stringify({ type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-11T19:17:00Z', content: 'Created At: 2026-12-11T16:17:00-03:00\nTool is running as a background task with task id: parent-1/task-cron\nTask Description: Cron: */5 * * * * vigiar fila-build.ps1' }),
        JSON.stringify({ type: 'SYSTEM_MESSAGE', content: '[Message] sender=parent-1/task-cron content=tick' }),
        // 6. Multiline command calling fila-build.ps1 on line 2 -> excluded from non-queued list
        JSON.stringify({ type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-11T19:25:00Z', content: 'Created At: 2026-12-11T16:25:00-03:00\nTool is running as a background task with task id: parent-1/task-queue\nTask Description: pwsh -Command "\n  fila-build.ps1 cargo test\n"\nTask logs are available at: x.log' }),
        // 7. Recovered long task started before tail via "still running" notice
        JSON.stringify({ type: 'SYSTEM_MESSAGE', created_at: '2026-12-11T19:25:15Z', content: '[Message] sender=parent-1/task-long content=Background command is still running after 60s: python trace.py' }),
        // 8. Normal open non-queued task with secret
        JSON.stringify({ type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-11T19:25:30Z', content: 'Created At: 2026-12-11T16:25:30-03:00\nTool is running as a background task with task id: parent-1/task-live\nTask Description: python capture.py --api_key=secreto999\nTask logs are available at: live.log' }),
      ].join('\n') + '\n',
      'utf8',
    );

    const openRaw = extractOpenBackgroundTasks(fs.readFileSync(path.join(parentLogDir, 'transcript.jsonl'), 'utf8'), 'parent-1');
    assert.deepEqual(
      openRaw.map((t) => t.taskId).sort(),
      ['task-cron', 'task-live', 'task-long', 'task-queue'],
    );

    const rt = getRuntimeActivity({ dbPath, brainDir, queueItems: [{ cmd: 'cargo build' }] });
    assert.equal(rt.subagents.available, true);
    assert.equal(rt.subagents.count, 1);
    assert.equal(rt.subagents.items[0].role, 'Vulkan Auditor');
    assert.equal(rt.subagents.items[0].model, 'Neon High');
    assert.equal(rt.subagents.items[0].parentTitle, 'Estudo de Framepacing');
    assert.equal(rt.subagents.items[0].running, true);

    assert.equal(rt.backgroundTasks.available, true);
    assert.equal(rt.backgroundTasks.count, 3); // task-queue excluded, task-cron/task-long/task-live kept!
    const liveTask = rt.backgroundTasks.items.find((t) => t.taskId === 'task-live');
    const cronTask = rt.backgroundTasks.items.find((t) => t.taskId === 'task-cron');
    const longTask = rt.backgroundTasks.items.find((t) => t.taskId === 'task-long');
    assert.ok(liveTask && cronTask && longTask);
    assert.equal(cronTask.kind, 'schedule');
    assert.equal(liveTask.sessionTitle, 'Estudo de Framepacing');
    assert.ok(!liveTask.description.includes('secreto999'));

    // Short queued commands (5-11 chars like ctest / cargo build) and perf_profile must be recognized as queued
    const shortQ = extractOpenBackgroundTasks(
      [
        JSON.stringify({ type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-11T19:25:00Z', content: 'Created At: 2026-12-11T16:25:00-03:00\nTool is running as a background task with task id: parent-1/task-short\nTask Description: cargo build' }),
        JSON.stringify({ type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-11T19:25:01Z', content: 'Created At: 2026-12-11T16:25:01-03:00\nTool is running as a background task with task id: parent-1/task-ctest\nTask Description: ctest' }),
        JSON.stringify({ type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-11T19:25:02Z', content: 'Created At: 2026-12-11T16:25:02-03:00\nTool is running as a background task with task id: parent-1/task-perf\nTask Description: perf_profile scene=b0-town' }),
      ].join('\n'),
      'parent-1',
    );
    assert.equal(shortQ.length, 3);
    fs.writeFileSync(
      path.join(parentLogDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-11T19:25:00Z', content: 'Created At: 2026-12-11T16:25:00-03:00\nTool is running as a background task with task id: parent-1/task-short\nTask Description: cargo build' }),
        JSON.stringify({ type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-11T19:25:01Z', content: 'Created At: 2026-12-11T16:25:01-03:00\nTool is running as a background task with task id: parent-1/task-ctest\nTask Description: ctest' }),
        JSON.stringify({ type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-11T19:25:02Z', content: 'Created At: 2026-12-11T16:25:02-03:00\nTool is running as a background task with task id: parent-1/task-perf\nTask Description: perf_profile scene=b0-town' }),
      ].join('\n') + '\n',
      'utf8',
    );
    const rtShort = getRuntimeActivity({ dbPath, brainDir, queueItems: [{ cmd: 'cargo build' }, { cmd: 'ctest' }] });
    assert.equal(rtShort.backgroundTasks.count, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('8. i18n settings, quick settings, Python+Pillow health, onboarding dismiss, and redacted diagnostics work end-to-end', async () => {
  const tmp = makeTempDir('agy-set-');
  const prevCfg = process.env.AGY_TOOLKIT_CONFIG_DIR;
  const prevLog = process.env.AGY_TOOLKIT_ACTIVITY_LOG;
  process.env.AGY_TOOLKIT_CONFIG_DIR = tmp;
  process.env.AGY_TOOLKIT_ACTIVITY_LOG = path.join(tmp, 'activity.jsonl');

  try {
    // Language setting & persistence
    saveToolkitSettings({ language: 'en' });
    assert.equal(loadToolkitSettings().language, 'en');
    assert.equal(resolveLanguage(), 'en');

    const langRes = await runDashboardAction('set_language', { language: 'pt-BR' });
    assert.equal(langRes.ok, true);
    assert.equal(langRes.snapshot.language, 'pt-BR');
    assert.equal(langRes.snapshot.languageSetting, 'pt-BR');

    // Quick settings validate bounds and preserve unrelated keys
    fs.writeFileSync(path.join(tmp, 'media-slim.json'), JSON.stringify({ enabled: true, keepMe: 42 }), 'utf8');
    setQuickSetting('maxImageEdge', 1024);
    const savedMedia = JSON.parse(fs.readFileSync(path.join(tmp, 'media-slim.json'), 'utf8'));
    assert.equal(savedMedia.maxImageEdge, 1024);
    assert.equal(savedMedia.keepMe, 42);

    setQuickSetting('cacheWarnTokens', 160000);
    const savedCache = JSON.parse(fs.readFileSync(path.join(tmp, 'inbox-and-cache-guard.json'), 'utf8'));
    assert.equal(savedCache.cacheWarnTokens, 160000);
    assert.equal(savedCache.longCmdMinTokens, 160000);

    // Legacy unversioned maxTier=3 -> 4 (Neon XHigh), maxTier=4 -> 5 (Carbon High), maxTier=5 -> 4, maxTier=6 -> 5
    fs.writeFileSync(path.join(tmp, 'model-router.json'), JSON.stringify({ enabled: true, maxTier: 3 }), 'utf8');
    assert.equal(getQuickSettings().maxTier, 4);
    fs.writeFileSync(path.join(tmp, 'model-router.json'), JSON.stringify({ enabled: true, maxTier: 4 }), 'utf8');
    assert.equal(getQuickSettings().maxTier, 5);
    fs.writeFileSync(path.join(tmp, 'model-router.json'), JSON.stringify({ enabled: true, maxTier: 5 }), 'utf8');
    assert.equal(getQuickSettings().maxTier, 4);
    fs.writeFileSync(path.join(tmp, 'model-router.json'), JSON.stringify({ enabled: true, maxTier: 6 }), 'utf8');
    assert.equal(getQuickSettings().maxTier, 5);

    setQuickSetting('maxTier', 2);
    assert.equal(getQuickSettings().maxTier, 2);
    setQuickSetting('maxTier', 3);
    assert.equal(getQuickSettings().maxTier, 3);
    setQuickSetting('maxTier', 4);
    assert.equal(getQuickSettings().maxTier, 4);
    setQuickSetting('maxTier', 5);
    assert.equal(getQuickSettings().maxTier, 5);
    const savedRouter = JSON.parse(fs.readFileSync(path.join(tmp, 'model-router.json'), 'utf8'));
    assert.equal(savedRouter.tierScaleVersion, 2);
    assert.equal(savedRouter.maxTier, 5);

    assert.throws(() => setQuickSetting('maxTier', 6), /Invalid value/);
    assert.throws(() => setQuickSetting('maxTier', 99), /Invalid value/);
    assert.throws(() => setQuickSetting('unknownKey', 1), /Unknown setting/);

    // Onboarding dismiss persists
    const dis = await runDashboardAction('dismiss_onboarding', { dismissed: true });
    assert.equal(dis.snapshot.onboarding.dismissed, true);

    // Health checks include all 9 native AGY labels (9 checks total)
    const health = await getSystemHealth(true);
    assert.equal(health.length, 9);
    const expectedLabels = [
      'agy-search',
      'agy-find',
      'agy-code',
      'agy-vision',
      'agy-probe & desktop',
      'agy-media',
      'agy-lab',
      'agy-memory & inbox',
      'agy-slim & guard',
    ];
    for (const lbl of expectedLabels) {
      assert.ok(health.some((h) => h.label === lbl), `health must include native label ${lbl}`);
    }
    assert.ok(health.some((h) => h.id === 'pillow'), 'health must keep id pillow');
    assert.ok(health.some((h) => h.id === 'agy-vision'), 'health must check agy-vision');
    assert.ok(health.some((h) => h.id === 'agy-probe'), 'health must check agy-probe');
    assert.ok(health.every((h) => typeof h.detailCode === 'string' && h.detailCode.length > 0));

    if (resolveAgyEngineBin({ bypassCache: true })) {
      const codeHealth = health.find((h) => h.id === 'ripwire');
      assert.equal(codeHealth?.ok, true);
      assert.match(codeHealth?.detail || '', /^agy-code \(15 tools\)/);
    }
    if (resolveAgyVisionBin({ bypassCache: true })) {
      const visionHealth = health.find((h) => h.id === 'agy-vision');
      assert.equal(visionHealth?.ok, true);
      assert.equal(visionHealth?.detail, 'agy-vision (13 tools)');
    }
    if (resolveAgyProbeBin({ bypassCache: true })) {
      const probeHealth = health.find((h) => h.id === 'agy-probe');
      assert.equal(probeHealth?.ok, true);
      assert.equal(probeHealth?.detail, 'agy-probe + agy-desktop (7 tools)');
    }

    // Diagnostics report redacts secrets and uses native labels
    logActivity({
      module: 'tools',
      action: 'test',
      status: 'error',
      title: 'Failed with api_key=SUPER_SECRET_XYZ',
      detail: 'Bearer tok_secret_987654321',
    });
    const diagRes = await runDashboardAction('diagnostics');
    assert.equal(diagRes.ok, true);
    assert.equal(diagRes.snapshot.toggles.inbox.label, 'Inbox agy-memory');
    assert.match(diagRes.text, /AGY Toolkit Diagnostics/);
    assert.match(diagRes.text, /agy-lab/);
    assert.ok(!diagRes.text.includes('SUPER_SECRET_XYZ'));
    assert.ok(!diagRes.text.includes('tok_secret_987654321'));
    const monitorHtml = fs.readFileSync(path.resolve(__dirname, '..', 'ui', 'monitor.html'), 'utf8');
    const monitorJs = fs.readFileSync(path.resolve(__dirname, '..', 'lib', 'monitor.mjs'), 'utf8');
    for (const expected of ['agy-code (15 tools)', 'agy-vision (13 tools)', 'agy-probe (7 tools)']) {
      assert.equal(monitorHtml.includes(expected), true, `monitor.html must contain tool count label: ${expected}`);
    }
    for (const legacyCount of ['(14 tools)', '(10 tools)', '(5 tools)']) {
      assert.equal(monitorHtml.includes(legacyCount), false, `monitor.html must not contain legacy tool count: ${legacyCount}`);
      assert.equal(monitorJs.includes(legacyCount), false, `monitor.mjs must not contain legacy tool count: ${legacyCount}`);
    }
    for (const legacy of ['ripgrep (rg)', 'fd-find (fd)', 'Python + Pillow', 'rtk config', 'ai-memory Inbox', 'Inbox ai-memory']) {
      assert.equal(monitorHtml.includes(legacy), false, `monitor.html must not contain legacy label: ${legacy}`);
      assert.equal(diagRes.text.includes(legacy), false, `diagRes.text must not contain legacy label: ${legacy}`);
    }
    const diagText = buildDiagnosticsText(diagRes.snapshot);
    assert.ok(diagText.includes('Quick Settings:'));
    assert.match(diagText, /Queue: mode=resource_90/);
  } finally {
    if (prevCfg === undefined) delete process.env.AGY_TOOLKIT_CONFIG_DIR;
    else process.env.AGY_TOOLKIT_CONFIG_DIR = prevCfg;
    if (prevLog === undefined) delete process.env.AGY_TOOLKIT_ACTIVITY_LOG;
    else process.env.AGY_TOOLKIT_ACTIVITY_LOG = prevLog;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('9. portable ripwire-launcher and bilingual abrir-windows MCP aliases work cleanly', () => {
  const ripwireBin = resolveRipwireBin({ bypassCache: true });
  if (ripwireBin) {
    const launcher = path.resolve(__dirname, '..', '..', 'shared', 'ripwire-launcher.mjs');
    const ver = spawnSync(process.execPath, [launcher, '--version'], { encoding: 'utf8', timeout: 8000 });
    assert.equal(ver.status, 0, ver.stderr);
    assert.match(ver.stdout, /ripwire/i);
  }

  const tmp = makeTempDir('agy-win-');
  try {
    const sampleFile = path.join(tmp, 'report.html');
    fs.writeFileSync(sampleFile, '<h1>Hi</h1>', 'utf8');
    fs.writeFileSync(path.join(tmp, 'agy-toolkit.json'), JSON.stringify({ language: 'en' }), 'utf8');

    const winServer = path.resolve(__dirname, '..', '..', 'abrir-windows', 'bin', 'server.mjs');
    const input =
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) +
      '\n' +
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'mostrar_atalhos', arguments: { items: [{ path: sampleFile, label: 'Report EN' }] } },
      }) +
      '\n';
    const proc = spawnSync(process.execPath, [winServer], {
      input,
      encoding: 'utf8',
      timeout: 10000,
      env: { ...process.env, AGY_TOOLKIT_CONFIG_DIR: tmp, AGY_TOOLKIT_DISABLE_ACTIVITY: '1' },
    });
    assert.equal(proc.status, 0, proc.stderr);
    const msgs = proc.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const res = msgs[1].result;
    assert.equal(res.structuredContent.lang, 'en');
    assert.equal(res.structuredContent.itens.length, 1);
    assert.equal(res.structuredContent.itens[0].rotulo, 'Report EN');
    assert.equal(res.structuredContent.itens[0].existe, true);
    assert.match(res.content[0].text, /Shortcuts ready/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('10. launchDepsInstaller returns launched=false with copyable command when pwsh is unavailable', () => {
  const prev = process.env.AGY_PWSH_BIN;
  process.env.AGY_PWSH_BIN = '';
  try {
    const res = launchDepsInstaller('en');
    assert.equal(res.launched, false);
    assert.match(res.command, /install\.ps1.*-InstallDepsOnly -Lang en/);
  } finally {
    if (prev === undefined) delete process.env.AGY_PWSH_BIN;
    else process.env.AGY_PWSH_BIN = prev;
  }
});

test('11. install.ps1 Resolve-PythonExe skips WindowsApps stub, falls back to py -3, and avoids slow drive scan', () => {
  const pwshVer = spawnSync('pwsh', ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (pwshVer.status !== 0) return;

  const tmp = makeTempDir('agy-py-res-');
  try {
    const installPs1 = path.resolve(__dirname, '..', '..', '..', 'scripts', 'install.ps1');
    const stubDir = path.join(tmp, 'Microsoft', 'WindowsApps');
    const localPyDir = path.join(tmp, 'local', 'Programs', 'Python', 'Python399');
    const pyShimDir = path.join(tmp, 'pyshim');
    fs.mkdirSync(stubDir, { recursive: true });
    fs.mkdirSync(localPyDir, { recursive: true });
    fs.mkdirSync(pyShimDir, { recursive: true });

    // node.exe exits 0 on --version, letting us test real binary resolution without external Python
    const stubPy = path.join(stubDir, 'python.exe');
    const localPy = path.join(localPyDir, 'python.exe');
    const pyTarget = path.join(tmp, 'py-target.exe');
    fs.copyFileSync(process.execPath, stubPy);
    fs.copyFileSync(process.execPath, localPy);
    fs.writeFileSync(pyTarget, '', 'utf8');
    fs.writeFileSync(path.join(pyShimDir, 'py.cmd'), `@echo off\r\necho ${pyTarget}\r\n`, 'utf8');

    const psScript = `
      $tokens = $null; $errors = $null
      $ast = [System.Management.Automation.Language.Parser]::ParseFile('${installPs1.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors)
      if ($errors.Count -gt 0) { throw "Parse error in install.ps1" }
      $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Resolve-PythonExe' }, $true)
      Invoke-Expression $fn.Extent.Text

      # Case 1: WindowsApps stub on PATH must be skipped; resolves LOCALAPPDATA\\Programs\\Python quickly
      $env:PATH = '${stubDir.replace(/'/g, "''")}'
      $env:LOCALAPPDATA = '${path.join(tmp, 'local').replace(/'/g, "''")}'
      $env:ProgramFiles = '${path.join(tmp, 'pf').replace(/'/g, "''")}'
      $r1 = Resolve-PythonExe

      # Case 2: No PATH python and no folder match -> falls back to py -3 preserving $LASTEXITCODE
      $env:LOCALAPPDATA = '${path.join(tmp, 'empty').replace(/'/g, "''")}'
      $env:PATH = '${stubDir.replace(/'/g, "''")};${pyShimDir.replace(/'/g, "''")};${process.env.SystemRoot}\\System32'
      function Get-Item {
        param([string[]]$Path, [switch]$Force)
        if ($Path -like 'C:\\Python*') { return @() }
        Microsoft.PowerShell.Management\\Get-Item @PSBoundParameters
      }
      $r2 = Resolve-PythonExe
      Write-Output "R1=$r1"
      Write-Output "R2=$r2"
    `;
    const proc = spawnSync('pwsh', ['-NoProfile', '-Command', psScript], {
      encoding: 'utf8',
      timeout: 8000,
    });
    assert.equal(proc.status, 0, proc.stderr);
    assert.ok(proc.stdout.includes(`R1=${localPy}`), proc.stdout);
    assert.ok(proc.stdout.includes(`R2=${pyTarget}`), proc.stdout);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('12. carbon_loop snapshot, atomic online controls, offline pause/resume/stop/clear, dead PID, and corrupt JSON guard', async () => {
  const tmp = makeTempDir('agy-cl-');
  const prevData = process.env.AGY_TOOLKIT_DATA_DIR;
  const prevLog = process.env.AGY_TOOLKIT_ACTIVITY_LOG;
  process.env.AGY_TOOLKIT_DATA_DIR = tmp;
  process.env.AGY_TOOLKIT_ACTIVITY_LOG = path.join(tmp, 'activity.jsonl');

  try {
    const clDir = path.join(tmp, 'carbon-loop');
    fs.mkdirSync(clDir, { recursive: true });
    const serverPath = path.join(clDir, 'server.json');
    const statePath = path.join(clDir, 'state.json');

    // 1. Online server (live PID + fresh heartbeat + real /healthz response)
    const mockHealthSrv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'agy-gemini-orchestrator' }));
    });
    await new Promise((r) => mockHealthSrv.listen(0, '127.0.0.1', r));
    const mockPort = mockHealthSrv.address().port;

    fs.writeFileSync(
      serverPath,
      JSON.stringify({
        pid: process.pid,
        host: '127.0.0.1',
        port: mockPort,
        publicUrl: 'https://pc.ts.net',
        pairingCode: 'TEST-1234',
        allowedRepos: ['C:\\src\\demo'],
        updatedAt: new Date().toISOString(),
      }),
      'utf8',
    );
    fs.writeFileSync(
      statePath,
      '\uFEFF' +
        JSON.stringify({
          version: 1,
          updatedAt: new Date().toISOString(),
          cycles: [
            {
              id: 'cyc_active',
              title: 'Fix parser',
              repo: 'C:\\src\\demo',
              repoName: 'demo',
              executorModel: 'gemini-4-neon-high',
              verificationProfile: 'recomp_gfx',
              promptProfile: 'goal_guardrailed',
              status: 'changes_requested',
              iteration: 1,
              maxIterations: 3,
              plan: 'Update parser with token sk-secret1234567890abcdef redacted',
              acceptanceCriteria: ['tests pass'],
              rounds: [{
                iteration: 1,
                status: 'completed',
                analise: {
                  ran: true,
                  status: 'fixed',
                  passed: false,
                  verdict: 'fixed_pre_review',
                  report: 'Fixed issue with secret sk-secret1234567890abcdef redacted',
                  fixApplied: true,
                  fixSummary: 'Patched and verified tests',
                  durationMs: 12345,
                },
                verification: {
                  profile: 'recomp_gfx',
                  promptProfile: 'goal_guardrailed',
                  enforced: true,
                  passed: false,
                  filesTouched: true,
                  testsRan: true,
                  testsAfterLastEdit: true,
                  agyVisionRan: true,
                  multimodalVisualInspected: false,
                  visualSubagentId: 'sub-vis-1',
                  autoGateTriggered: true,
                  immutableViolations: ['src/abi.h token=sk-secret1234567890abcdef', ...Array.from({ length: 18 }, (_, i) => `v-${i}`)],
                  missingEvidence: ['multimodal Visual QA Inspector missing api_key=abc999', ...Array.from({ length: 12 }, (_, i) => `m-${i}`)],
                  summary: 'Evidence gap with Bearer tok_secret_987654321 ' + 'x'.repeat(700),
                },
                review: { verdict: 'changes_requested', summary: 'Fix edge case' },
              }],
            },
            {
              id: 'cyc_done',
              title: 'Old approved',
              repo: 'C:\\src\\demo',
              repoName: 'demo',
              executorModel: 'gemini-helium-high',
              status: 'approved',
              iteration: 1,
              maxIterations: 3,
              plan: 'Done',
              rounds: [{ iteration: 1, status: 'completed' }],
            },
          ],
        }),
      'utf8',
    );

    const snap = await getDashboardSnapshot({ limit: 10 });
    assert.equal(snap.carbonLoop.server.online, true);
    assert.equal(snap.carbonLoop.server.pairingCode, 'TEST-1234');
    assert.equal(snap.carbonLoop.activeCycle.id, 'cyc_active');
    assert.equal(snap.carbonLoop.activeCount, 1);
    assert.ok(!snap.carbonLoop.activeCycle.plan.includes('sk-secret1234567890abcdef'));
    assert.equal(snap.carbonLoop.activeCycle.rounds[0].analise.ran, true);
    assert.equal(snap.carbonLoop.activeCycle.rounds[0].analise.fixApplied, true);
    assert.equal(snap.carbonLoop.activeCycle.rounds[0].analise.durationMs, 12345);
    assert.ok(!snap.carbonLoop.activeCycle.rounds[0].analise.report.includes('sk-secret1234567890abcdef'));
    assert.equal(snap.carbonLoop.activeCycle.verificationProfile, 'recomp_gfx');
    assert.equal(snap.carbonLoop.activeCycle.promptProfile, 'goal_guardrailed');
    assert.equal(snap.carbonLoop.cycles[1].verificationProfile, '');
    assert.equal(snap.carbonLoop.cycles[1].promptProfile, '');
    assert.equal(snap.carbonLoop.cycles[1].rounds[0].verification, null);
    const ver = snap.carbonLoop.activeCycle.rounds[0].verification;
    assert.equal(ver.profile, 'recomp_gfx');
    assert.equal(ver.promptProfile, 'goal_guardrailed');
    assert.equal(ver.enforced, true);
    assert.equal(ver.passed, false);
    assert.equal(ver.filesTouched, true);
    assert.equal(ver.testsRan, true);
    assert.equal(ver.testsAfterLastEdit, true);
    assert.equal(ver.agyVisionRan, true);
    assert.equal(ver.multimodalVisualInspected, false);
    assert.equal(ver.visualSubagentId, 'sub-vis-1');
    assert.equal(ver.autoGateTriggered, true);
    assert.equal(ver.immutableViolations.length, 15);
    assert.ok(!ver.immutableViolations[0].includes('sk-secret1234567890abcdef'));
    assert.equal(ver.missingEvidence.length, 10);
    assert.ok(!ver.missingEvidence[0].includes('abc999'));
    assert.ok(ver.summary.length <= 600);
    assert.ok(!ver.summary.includes('tok_secret_987654321'));

    // Online pause & clear write atomic per-command files in controls/ without racing state.json
    const paused = await runDashboardAction('carbon_loop_control', { control: 'pause', cycleId: 'cyc_active' });
    assert.equal(paused.ok, true);
    assert.equal(paused.queued, true);
    const clearedOnline = await runDashboardAction('carbon_loop_control', { control: 'clear' });
    assert.equal(clearedOnline.queued, true);
    const ctrlFiles = fs.readdirSync(path.join(clDir, 'controls')).filter((f) => f.endsWith('.json'));
    assert.equal(ctrlFiles.length, 2);

    // Validation: missing cycleId rejected
    await assert.rejects(() => runDashboardAction('carbon_loop_control', { control: 'pause' }), /cycleId is required/);

    // 2. Dead port (even with live PID + fresh heartbeat) MUST report online=false via /healthz probe
    await new Promise((r) => mockHealthSrv.close(r));
    const snapClosedPort = await getDashboardSnapshot({ limit: 10 });
    assert.equal(snapClosedPort.carbonLoop.server.online, false);

    // 2b. Dead PID with fresh heartbeat MUST also report online=false
    fs.writeFileSync(
      serverPath,
      JSON.stringify({ pid: 9999999, host: '127.0.0.1', port: mockPort, updatedAt: new Date().toISOString() }),
      'utf8',
    );
    const snapDead = await getDashboardSnapshot({ limit: 10 });
    assert.equal(snapDead.carbonLoop.server.online, false);

    // 3. Offline pause -> resume preserves changes_requested; clear removes ONLY terminal cycles
    const offPause = await runDashboardAction('carbon_loop_control', { control: 'pause', cycleId: 'cyc_active' });
    assert.equal(offPause.status, 'paused');
    const offResume = await runDashboardAction('carbon_loop_control', { control: 'resume', cycleId: 'cyc_active' });
    assert.equal(offResume.status, 'changes_requested');
    const offClear = await runDashboardAction('carbon_loop_control', { control: 'clear' });
    assert.equal(offClear.snapshot.carbonLoop.cycles.length, 1);
    assert.equal(offClear.snapshot.carbonLoop.cycles[0].id, 'cyc_active');
    const offStop = await runDashboardAction('carbon_loop_control', { control: 'stop', cycleId: 'cyc_active' });
    assert.equal(offStop.status, 'stopped');

    // 4. Corrupted state.json throws and is NOT overwritten
    fs.writeFileSync(statePath, '{ broken json', 'utf8');
    await assert.rejects(() => runDashboardAction('carbon_loop_control', { control: 'clear' }));
    assert.equal(fs.readFileSync(statePath, 'utf8'), '{ broken json');

    // 5. start_server and stop_server spawn and cleanly stop verified orchestrator process (including host=0.0.0.0)
    const fakeOrchDir = path.join(tmp, 'fake-orch');
    fs.mkdirSync(path.join(fakeOrchDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeOrchDir, 'src', 'cli.mjs'),
      `import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
if (process.env.FAKE_ORCH_FAIL === '1') {
  console.error('boom: simulated EADDRINUSE');
  process.exit(1);
}
const dir = path.join(process.env.AGY_TOOLKIT_DATA_DIR, 'carbon-loop');
const srv = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, service: process.env.FAKE_ORCH_SVC || 'agy-gemini-orchestrator' }));
});
srv.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({
    pid: process.pid, host: '0.0.0.0', port: srv.address().port,
    pairingCode: 'BTN1-2345', execBackend: 'conversation', updatedAt: new Date().toISOString()
  }));
});
process.on('SIGTERM', () => srv.close(() => process.exit(0)));
`,
      'utf8',
    );
    fs.rmSync(serverPath, { force: true });
    fs.writeFileSync(path.join(clDir, 'config.json'), JSON.stringify({ orchestratorDir: fakeOrchDir, publicUrl: 'https://demo.ts.net' }), 'utf8');
    const prevOrchDir = process.env.AGY_ORCHESTRATOR_DIR;
    process.env.AGY_ORCHESTRATOR_DIR = fakeOrchDir;
    try {
      // 5a. Foreign /healthz service MUST report online=false
      const foreignSrv = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, service: 'unrelated-app' }));
      });
      await new Promise((r) => foreignSrv.listen(0, '127.0.0.1', r));
      fs.writeFileSync(
        serverPath,
        JSON.stringify({ pid: process.pid, host: '127.0.0.1', port: foreignSrv.address().port, updatedAt: new Date().toISOString() }),
        'utf8',
      );
      const foreignSnap = await getDashboardSnapshot({ limit: 10 });
      assert.equal(foreignSnap.carbonLoop.server.online, false);
      await new Promise((r) => foreignSrv.close(r));
      fs.rmSync(serverPath, { force: true });

      // 5b. Immediate child crash surfaces server.log tail fast
      process.env.FAKE_ORCH_FAIL = '1';
      await assert.rejects(
        () => runDashboardAction('carbon_loop_control', { control: 'start_server' }),
        /simulated EADDRINUSE/,
      );
      delete process.env.FAKE_ORCH_FAIL;

      // 5c. start_server + stop_server with host=0.0.0.0 works cleanly
      const started = await runDashboardAction('carbon_loop_control', { control: 'start_server' });
      assert.equal(started.ok, true);
      assert.equal(started.serverOnline, true);
      assert.equal(started.pairingCode, 'BTN1-2345');
      assert.equal(started.snapshot.carbonLoop.server.online, true);

      const stopped = await runDashboardAction('carbon_loop_control', { control: 'stop_server' });
      assert.equal(stopped.ok, true);
      assert.equal(stopped.serverOnline, false);
      assert.equal(stopped.snapshot.carbonLoop.server.online, false);
    } finally {
      delete process.env.FAKE_ORCH_FAIL;
      if (prevOrchDir === undefined) delete process.env.AGY_ORCHESTRATOR_DIR;
      else process.env.AGY_ORCHESTRATOR_DIR = prevOrchDir;
    }
  } finally {
    if (prevData === undefined) delete process.env.AGY_TOOLKIT_DATA_DIR;
    else process.env.AGY_TOOLKIT_DATA_DIR = prevData;
    if (prevLog === undefined) delete process.env.AGY_TOOLKIT_ACTIVITY_LOG;
    else process.env.AGY_TOOLKIT_ACTIVITY_LOG = prevLog;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('13. transcript_metrics computes cache hit, turns/10ops, stalls >60s, tool bytes, and integrates into dashboard snapshot & diagnostics', async () => {
  const tmp = makeTempDir('agy-metrics-');
  const prevBrain = process.env.AGY_BRAIN_DIR;
  const prevLog = process.env.AGY_TOOLKIT_ACTIVITY_LOG;
  process.env.AGY_BRAIN_DIR = tmp;
  process.env.AGY_TOOLKIT_ACTIVITY_LOG = path.join(tmp, 'activity.jsonl');

  try {
    const sid = '11111111-2222-3333-4444-555555555555';
    const logDir = path.join(tmp, sid, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const lines = [
      // Turn 1 (cold start, 2 actions)
      { type: 'USER_INPUT', created_at: '2026-12-16T10:00:00Z', content: 'do work' },
      { type: 'PLANNER_RESPONSE', created_at: '2026-12-16T10:00:05Z', input_tokens: 20000, cache_read_tokens: 0, tool_calls: [{ name: 'read_file' }, { name: 'fast_search' }, { name: 'update_focus' }] },
      { type: 'GENERIC', created_at: '2026-12-16T10:00:06Z', content: 'A'.repeat(2000) },
      { type: 'GENERIC', created_at: '2026-12-16T10:00:07Z', content: 'B'.repeat(4000) },
      // Turn 2 (fast, 90% cache hit, 2 actions)
      { type: 'PLANNER_RESPONSE', created_at: '2026-12-16T10:00:20Z', input_tokens: 2000, cache_read_tokens: 18000, tool_calls: [{ name: 'edit_file' }, { name: 'run_command' }] },
      { type: 'GENERIC', created_at: '2026-12-16T10:00:22Z', content: 'C'.repeat(3000) },
      // Turn 3 (stall >60s: 75s after previous step, 1 action)
      { type: 'PLANNER_RESPONSE', created_at: '2026-12-16T10:01:37Z', input_tokens: 2000, cache_read_tokens: 18000, tool_calls: [{ name: 'read_file' }] },
      // New user prompt 5 minutes later -> MUST NOT count as a stall!
      { type: 'USER_INPUT', created_at: '2026-12-16T10:06:37Z', content: 'next task' },
      { type: 'PLANNER_RESPONSE', created_at: '2026-12-16T10:06:42Z', input_tokens: 2000, cache_read_tokens: 18000, tool_calls: [] },
      // Async SYSTEM_MESSAGE wakeup 3 minutes after assistant replied -> MUST NOT count as a stall!
      { type: 'SYSTEM_MESSAGE', created_at: '2026-12-16T10:09:42Z', content: 'subagent done' },
      { type: 'PLANNER_RESPONSE', created_at: '2026-12-16T10:09:46Z', input_tokens: 2000, cache_read_tokens: 18000, tool_calls: [] },
    ];
    const text = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
    fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), text, 'utf8');

    const single = parseTranscriptText(text, sid, '2026-12-16T10:09:46Z');
    assert.equal(single.turns, 5);
    assert.equal(single.actions, 5); // update_focus excluded
    assert.equal(single.cacheHitPct, 90);
    assert.equal(single.continuousTurns, 2);
    assert.equal(single.stallsOver60s, 1);
    assert.equal(single.toolReturnBytes, 9000);

    const agg = getTranscriptMetrics({ brainDir: tmp, force: true });
    assert.equal(agg.available, true);
    assert.equal(agg.sessionsAnalyzed, 1);
    assert.equal(agg.cacheHitPct, 90);
    assert.equal(agg.turnsPer10Actions, 10);
    assert.equal(agg.stallsOver60s, 1);
    assert.equal(agg.stallPct, 50);
    assert.equal(agg.avgToolReturnBytes, 3000);
    assert.equal(agg.recentSessions.length, 1);

    const snap = await getDashboardSnapshot({ limit: 10, forceHealth: true });
    assert.equal(snap.metrics.sessionsAnalyzed, 1);
    assert.equal(snap.metrics.cacheHitPct, 90);
    const diag = buildDiagnosticsText(snap);
    assert.ok(diag.includes('Session Metrics (1 recent): cacheHit=90%'));
  } finally {
    if (prevBrain === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrain;
    if (prevLog === undefined) delete process.env.AGY_TOOLKIT_ACTIVITY_LOG;
    else process.env.AGY_TOOLKIT_ACTIVITY_LOG = prevLog;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('14. saveCarbonLoopConfig, Tailscale Funnel false-positive filter, diagnostics Carbon Loop line, and resolvePythonBin', async () => {
  const tmp = makeTempDir('agy-cl-zcfg-');
  const prevOrchData = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  const prevLog = process.env.AGY_TOOLKIT_ACTIVITY_LOG;
  const prevPubEnv = process.env.AGY_ORCHESTRATOR_PUBLIC_URL;
  process.env.AGY_ORCHESTRATOR_DATA_DIR = tmp;
  process.env.AGY_TOOLKIT_ACTIVITY_LOG = path.join(tmp, 'activity.jsonl');
  delete process.env.AGY_ORCHESTRATOR_PUBLIC_URL;

  try {
    // 1. saveCarbonLoopConfig preserves unrelated keys and validates fields
    const cfgPath = path.join(tmp, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ allowedRepos: ['C:\\src\\demo'], customKeep: true }), 'utf8');

    const saved = saveCarbonLoopConfig({
      publicUrl: 'https://demo-box.tailnet.ts.net/',
      defaultExecutor: 'helium-high',
      maxIterations: 5,
      autoStartServer: true,
      autoAnalise: false,
      autoEvidenceGate: false,
    });
    assert.equal(saved.publicUrl, 'https://demo-box.tailnet.ts.net');
    assert.equal(saved.defaultExecutor, 'helium-high');
    assert.equal(saved.maxIterations, 5);
    assert.equal(saved.autoStartServer, true);
    assert.equal(saved.autoAnalise, false);
    assert.equal(saved.autoEvidenceGate, false);

    const disk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.deepEqual(disk.allowedRepos, ['C:\\src\\demo']);
    assert.equal(disk.customKeep, true);

    assert.throws(() => saveCarbonLoopConfig({ publicUrl: 'ftp://bad.host' }), /Invalid publicUrl/);
    assert.throws(() => saveCarbonLoopConfig({ defaultExecutor: 'unknown-model' }), /Invalid defaultExecutor/);
    assert.throws(() => saveCarbonLoopConfig({ maxIterations: 99 }), /maxIterations/);
    assert.throws(() => saveCarbonLoopConfig({ autoAnalise: 'yes' }), /autoAnalise/);
    assert.throws(() => saveCarbonLoopConfig({ autoEvidenceGate: 'yes' }), /autoEvidenceGate must be a boolean/);

    // Action dispatch via monitor.mjs normalizes Pareto & legacy executors (auto, hydrogen-high, neon-medium -> hydrogen-high, neon -> neon-xhigh, helium-low/hydrogen-low -> helium-medium)
    const actRes = await runDashboardAction('save_carbon_config', {
      carbonConfig: { publicUrl: '', defaultExecutor: 'neon-medium', autoAnalise: true, autoEvidenceGate: true },
    });
    assert.equal(actRes.ok, true);
    assert.equal(actRes.restarted, false);
    assert.equal(actRes.restartDeferred, false);
    assert.equal(actRes.config.defaultExecutor, 'hydrogen-high');
    assert.equal(actRes.config.publicUrl, '');
    assert.equal(actRes.config.autoAnalise, true);
    assert.equal(actRes.config.autoEvidenceGate, true);
    assert.equal(loadCarbonLoopConfig().defaultExecutor, 'hydrogen-high');
    assert.equal(saveCarbonLoopConfig({ defaultExecutor: 'auto' }).defaultExecutor, 'auto');
    assert.equal(saveCarbonLoopConfig({ defaultExecutor: 'neon-xhigh' }).defaultExecutor, 'neon-xhigh');
    assert.equal(saveCarbonLoopConfig({ defaultExecutor: 'neon' }).defaultExecutor, 'neon-xhigh');
    assert.equal(saveCarbonLoopConfig({ defaultExecutor: 'neon-high' }).defaultExecutor, 'neon-high');
    assert.equal(saveCarbonLoopConfig({ defaultExecutor: 'helium-low' }).defaultExecutor, 'helium-medium');
    assert.equal(saveCarbonLoopConfig({ defaultExecutor: 'helium-mid' }).defaultExecutor, 'helium-medium');
    assert.equal(saveCarbonLoopConfig({ defaultExecutor: 'gemini-helium-high' }).defaultExecutor, 'helium-high');
    assert.equal(saveCarbonLoopConfig({ defaultExecutor: 'helium-xhigh' }).defaultExecutor, 'helium-xhigh');
    assert.equal(saveCarbonLoopConfig({ defaultExecutor: 'gemini-helium-xhigh' }).defaultExecutor, 'helium-xhigh');
    assert.equal(saveCarbonLoopConfig({ defaultExecutor: 'hydrogen-high' }).defaultExecutor, 'hydrogen-high');
    assert.equal(saveCarbonLoopConfig({ defaultExecutor: 'hydrogen-medium' }).defaultExecutor, 'helium-medium');
    assert.equal(saveCarbonLoopConfig({ defaultExecutor: 'hydrogen-mid' }).defaultExecutor, 'helium-medium');
    assert.equal(saveCarbonLoopConfig({ defaultExecutor: 'hydrogen-low' }).defaultExecutor, 'helium-medium');
    assert.equal(saveCarbonLoopConfig({ defaultExecutor: 'gemini-4-hydrogen-high' }).defaultExecutor, 'hydrogen-high');
    assert.equal(saveCarbonLoopConfig({ defaultExecutor: 'carbon-high' }).defaultExecutor, 'carbon-high');
    assert.equal(loadCarbonLoopConfig().defaultExecutor, 'carbon-high');
    assert.equal(saveCarbonLoopConfig({ defaultExecutor: 'gemini-4-carbon-high' }).defaultExecutor, 'carbon-high');

    // Online server with an executing cycle defers automatic restart on publicUrl change
    const execHealthSrv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'agy-gemini-orchestrator' }));
    });
    await new Promise((r) => execHealthSrv.listen(0, '127.0.0.1', r));
    try {
      fs.writeFileSync(
        path.join(tmp, 'server.json'),
        JSON.stringify({
          pid: process.pid,
          host: '127.0.0.1',
          port: execHealthSrv.address().port,
          updatedAt: new Date().toISOString(),
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmp, 'state.json'),
        JSON.stringify({
          version: 1,
          updatedAt: new Date().toISOString(),
          cycles: [{ id: 'cyc_exec', title: 'Busy', repo: 'C:\\src\\demo', status: 'executing', iteration: 1, maxIterations: 3, rounds: [] }],
        }),
        'utf8',
      );
      const deferredRes = await runDashboardAction('save_carbon_config', {
        carbonConfig: { publicUrl: 'https://deferred.tailnet.ts.net' },
        restartIfOnline: true,
      });
      assert.equal(deferredRes.ok, true);
      assert.equal(deferredRes.restarted, false);
      assert.equal(deferredRes.restartDeferred, true);
      assert.equal(deferredRes.config.publicUrl, 'https://deferred.tailnet.ts.net');
    } finally {
      await new Promise((r) => execHealthSrv.close(r));
      fs.rmSync(path.join(tmp, 'server.json'), { force: true });
      fs.rmSync(path.join(tmp, 'state.json'), { force: true });
    }

    // Legacy config.json on disk normalizes executor (neon-mid -> hydrogen-high, omitted -> auto) and defaults autoAnalise=true, autoEvidenceGate=true
    fs.writeFileSync(cfgPath, JSON.stringify({ defaultExecutor: 'neon-mid' }), 'utf8');
    const legacyLoaded = loadCarbonLoopConfig();
    assert.equal(legacyLoaded.defaultExecutor, 'hydrogen-high');
    assert.equal(legacyLoaded.autoAnalise, true);
    assert.equal(legacyLoaded.autoEvidenceGate, true);

    fs.writeFileSync(cfgPath, JSON.stringify({ defaultExecutor: 'hydrogen-medium' }), 'utf8');
    assert.equal(loadCarbonLoopConfig().defaultExecutor, 'helium-medium');
    fs.writeFileSync(cfgPath, JSON.stringify({ defaultExecutor: 'hydrogen-high' }), 'utf8');
    assert.equal(loadCarbonLoopConfig().defaultExecutor, 'hydrogen-high');
    fs.writeFileSync(cfgPath, JSON.stringify({}), 'utf8');
    assert.equal(loadCarbonLoopConfig().defaultExecutor, 'auto');

    // 2. Tailscale Funnel false-positive filter
    assert.equal(isFunnelActiveForPort('No serve config\n', 4877), false);
    assert.equal(
      isFunnelActiveForPort(
        'https://pc.tailnet.ts.net (tailnet only)\n|-- / proxy http://127.0.0.1:4877\n',
        4877,
      ),
      false,
    );
    assert.equal(
      isFunnelActiveForPort(
        'https://pc.tailnet.ts.net (funnel on)\n|-- / proxy http://127.0.0.1:8080\n',
        4877,
      ),
      false,
    );
    assert.equal(
      isFunnelActiveForPort(
        'https://pc.tailnet.ts.net (funnel on)\n|-- / proxy http://127.0.0.1:4877\n',
        4877,
      ),
      true,
    );

    const mockTsOff = async (_bin, args) => {
      if (args[0] === 'status') return { stdout: JSON.stringify({ Self: { DNSName: 'pc.tailnet.ts.net.' } }) };
      return { stdout: 'No serve config\n' };
    };
    const tsOff = await inspectTailscaleStatus(4877, { execFn: mockTsOff });
    assert.equal(tsOff.installed, true);
    assert.equal(tsOff.dnsName, 'https://pc.tailnet.ts.net');
    assert.equal(tsOff.funnelActive, false);
    assert.equal(await resolvePublicUrl(tmp, {}, { tailscaleStatus: tsOff }), '');

    const mockTsOn = async (_bin, args) => {
      if (args[0] === 'status') return { stdout: JSON.stringify({ Self: { DNSName: 'pc.tailnet.ts.net.' } }) };
      return { stdout: 'https://pc.tailnet.ts.net (funnel on)\n|-- / proxy http://127.0.0.1:4877\n' };
    };
    const tsOn = await inspectTailscaleStatus(4877, { execFn: mockTsOn });
    assert.equal(tsOn.funnelActive, true);
    assert.equal(await resolvePublicUrl(tmp, {}, { tailscaleStatus: tsOn }), 'https://pc.tailnet.ts.net');

    // 3. buildDiagnosticsText includes Carbon Loop line with secret redaction
    const diag = buildDiagnosticsText({
      language: 'en',
      languageSetting: 'en',
      settings: { cacheWarnTokens: 120000, maxImageEdge: 1280, maxTier: 5 },
      queue: { usedPoints: 0, maxPoints: 4, paused: false, running: [], waiting: [] },
      power: { activePlan: 'Balanced', perfActive: false },
      carbonLoop: {
        server: {
          online: true,
          execBackend: 'conversation',
          lsBridgeReady: true,
          allowedReposCount: 3,
          publicUrl: 'https://user:secretpw@demo.ts.net',
        },
      },
      metrics: { sessionsAnalyzed: 0 },
      toggles: {},
      health: [],
      events: [],
    });
    assert.match(diag, /Carbon Loop: online \(backend=conversation, lsBridgeReady=true, allowedRepos=3, publicUrl=https:\/\/user:\[REDACTED\]@demo\.ts\.net\)/);
    assert.ok(!diag.includes('secretpw'));

    // 4. resolvePythonBin skips WindowsApps stub on Windows
    if (process.platform === 'win32') {
      const stubDir = path.join(tmp, 'Microsoft', 'WindowsApps');
      const realDir = path.join(tmp, 'local', 'Programs', 'Python', 'Python399');
      fs.mkdirSync(stubDir, { recursive: true });
      fs.mkdirSync(realDir, { recursive: true });
      fs.copyFileSync(process.execPath, path.join(stubDir, 'python.exe'));
      fs.copyFileSync(process.execPath, path.join(realDir, 'python.exe'));
      const found = resolvePythonBin({
        bypassCache: true,
        env: {
          PATH: stubDir,
          LOCALAPPDATA: path.join(tmp, 'local'),
          ProgramFiles: path.join(tmp, 'empty-pf'),
        },
      });
      assert.equal(found, path.join(realDir, 'python.exe'));
    }

    // 5. VALID_MODEL_IDS includes orchestrator models
    assert.ok(VALID_MODEL_IDS.has('gemini-pro-orchestrator-neon'));
    assert.ok(VALID_MODEL_IDS.has('gemini-pro-orchestrator-argon'));
    assert.ok(VALID_MODEL_IDS.has('gemini-pro-orchestrator'));
  } finally {
    if (prevOrchData === undefined) delete process.env.AGY_ORCHESTRATOR_DATA_DIR;
    else process.env.AGY_ORCHESTRATOR_DATA_DIR = prevOrchData;
    if (prevLog === undefined) delete process.env.AGY_TOOLKIT_ACTIVITY_LOG;
    else process.env.AGY_TOOLKIT_ACTIVITY_LOG = prevLog;
    if (prevPubEnv === undefined) delete process.env.AGY_ORCHESTRATOR_PUBLIC_URL;
    else process.env.AGY_ORCHESTRATOR_PUBLIC_URL = prevPubEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('15. model-router open_session falls back to ls-bridge.json and retries once on 401; install.ps1 AST validates -WithOrchestrator', async () => {
  const tmp = makeTempDir('agy-os-br-');
  const seenTokens = [];
  const mockLs = http.createServer((req, res) => {
    const tok = req.headers['x-antigravity-csrf-token'];
    seenTokens.push(tok);
    if (tok !== 'good-bridge-tok') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ conversation: { id: 'conv-bridge-ok' } }));
  });
  await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
  const lsPort = mockLs.address().port;

  try {
    const bridgeDir = path.join(tmp, 'carbon-loop');
    fs.mkdirSync(bridgeDir, { recursive: true });
    fs.writeFileSync(
      path.join(bridgeDir, 'ls-bridge.json'),
      JSON.stringify({
        lsAddress: `127.0.0.1:${lsPort}`,
        csrfToken: 'good-bridge-tok',
        projectId: 'proj-bridge',
        pid: process.pid,
        updatedAt: new Date().toISOString(),
      }),
      'utf8',
    );

    const runCallAsync = (extraEnv) =>
      new Promise((resolve, reject) => {
        const reqs = [
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
          { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'open_session', arguments: { prompt: 'List files in repo' } } },
        ];
        const env = {
          ...process.env,
          AGY_TOOLKIT_CONFIG_DIR: tmp,
          AGY_TOOLKIT_DATA_DIR: tmp,
          AGY_ORCHESTRATOR_DATA_DIR: bridgeDir,
          AGY_TOOLKIT_ACTIVITY_LOG: path.join(tmp, 'activity.jsonl'),
          ...extraEnv,
        };
        if (extraEnv.ANTIGRAVITY_LS_ADDRESS === undefined) delete env.ANTIGRAVITY_LS_ADDRESS;
        if (extraEnv.ANTIGRAVITY_CSRF_TOKEN === undefined) delete env.ANTIGRAVITY_CSRF_TOKEN;
        const proc = spawn(process.execPath, [ROUTER_SERVER], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env,
        });
        let out = '';
        let err = '';
        const timer = setTimeout(() => {
          proc.kill();
          reject(new Error(`Timeout in runCallAsync: ${err}`));
        }, 10000);
        proc.stdout.on('data', (d) => { out += d.toString('utf8'); });
        proc.stderr.on('data', (d) => { err += d.toString('utf8'); });
        proc.on('close', (code) => {
          clearTimeout(timer);
          if (code !== 0) {
            reject(new Error(`Exit ${code}: ${err}`));
            return;
          }
          const msgs = out.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
          resolve(msgs.find((m) => m.id === 2));
        });
        proc.stdin.end(reqs.map((r) => JSON.stringify(r)).join('\n') + '\n');
      });

    // Case A: Missing env vars -> reads directly from ls-bridge.json
    const resMissingEnv = await runCallAsync({ ANTIGRAVITY_LS_ADDRESS: undefined, ANTIGRAVITY_CSRF_TOKEN: undefined });
    const parsedA = JSON.parse(resMissingEnv.result.content[0].text);
    assert.equal(parsedA.conversationId, 'conv-bridge-ok');

    // Case B: Stale token in running server env -> 401 triggers 1 retry from updated ls-bridge.json
    seenTokens.length = 0;
    const child = spawn(process.execPath, [ROUTER_SERVER], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        AGY_TOOLKIT_CONFIG_DIR: tmp,
        AGY_TOOLKIT_DATA_DIR: tmp,
        AGY_ORCHESTRATOR_DATA_DIR: bridgeDir,
        AGY_TOOLKIT_ACTIVITY_LOG: path.join(tmp, 'activity.jsonl'),
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
        ANTIGRAVITY_CSRF_TOKEN: 'stale-env-tok',
      },
    });
    try {
      const waitReply = (wantedId) =>
        new Promise((resolve, reject) => {
          let buf = '';
          const timer = setTimeout(() => reject(new Error(`Timeout waiting for id=${wantedId}`)), 8000);
          const onData = (chunk) => {
            buf += chunk.toString('utf8');
            for (const line of buf.split(/\r?\n/)) {
              if (!line.trim()) continue;
              try {
                const msg = JSON.parse(line);
                if (msg.id === wantedId) {
                  clearTimeout(timer);
                  child.stdout.off('data', onData);
                  resolve(msg);
                  return;
                }
              } catch {
                // wait for full line
              }
            }
          };
          child.stdout.on('data', onData);
        });

      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n',
      );
      await waitReply(1);

      // Simulate a newer session updating ls-bridge.json after server started
      fs.writeFileSync(
        path.join(bridgeDir, 'ls-bridge.json'),
        JSON.stringify({
          lsAddress: `127.0.0.1:${lsPort}`,
          csrfToken: 'good-bridge-tok',
          projectId: 'proj-bridge',
          pid: process.pid,
          updatedAt: new Date().toISOString(),
        }),
        'utf8',
      );

      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'open_session', arguments: { prompt: 'List files in repo' } },
        }) + '\n',
      );
      const reply2 = await waitReply(2);
      const parsedB = JSON.parse(reply2.result.content[0].text);
      assert.equal(parsedB.conversationId, 'conv-bridge-ok');
      assert.deepEqual(seenTokens, ['stale-env-tok', 'good-bridge-tok']);
    } finally {
      child.stdin.end();
      child.kill();
    }

    // Verify tools/list includes save_carbon_config & enable_funnel
    const listProc = spawnSync(process.execPath, [ROUTER_SERVER], {
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n',
      encoding: 'utf8',
      timeout: 10000,
      env: { ...process.env, AGY_ORCHESTRATOR_DATA_DIR: bridgeDir, AGY_TOOLKIT_CONFIG_DIR: tmp },
    });
    assert.equal(listProc.status, 0, listProc.stderr);
    const tools = JSON.parse(listProc.stdout.trim()).result.tools;
    const monitorAction = tools.find((t) => t.name === 'monitor_action');
    assert.ok(monitorAction.inputSchema.properties.action.enum.includes('save_carbon_config'));
    assert.ok(monitorAction.inputSchema.properties.control.enum.includes('enable_funnel'));

    // Verify install.ps1 parses cleanly with pwsh and exposes -WithOrchestrator
    const pwshVer = spawnSync('pwsh', ['--version'], { encoding: 'utf8', timeout: 5000 });
    if (pwshVer.status === 0) {
      const installPs1 = path.resolve(__dirname, '..', '..', '..', 'scripts', 'install.ps1');
      const psCheck = `
        $tokens = $null; $errors = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile('${installPs1.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors)
        if ($errors.Count -gt 0) { throw "Parse errors: $($errors | Out-String)" }
        $p = $ast.ParamBlock.Parameters | Where-Object { $_.Name.VariablePath.UserPath -eq 'WithOrchestrator' }
        if (-not $p) { throw 'WithOrchestrator param missing' }
        $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Register-CarbonOrchestrator' }, $true)
        if (-not $fn) { throw 'Register-CarbonOrchestrator missing' }
        Write-Output 'AST_OK'
      `;
      const astProc = spawnSync('pwsh', ['-NoProfile', '-Command', psCheck], { encoding: 'utf8', timeout: 8000 });
      assert.equal(astProc.status, 0, astProc.stderr);
      assert.ok(astProc.stdout.includes('AST_OK'));
    }
  } finally {
    await new Promise((r) => mockLs.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('16. Regression: enableTailscaleFunnel, resolvePublicUrl empty override, ls-bridge priority on start, restartIfOnline, numeric Python sort, and install.ps1 non-object config guard', async () => {
  const tmp = makeTempDir('agy-reg-r2-');
  const prevData = process.env.AGY_TOOLKIT_DATA_DIR;
  const prevOrchData = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  const prevOrchDir = process.env.AGY_ORCHESTRATOR_DIR;
  const prevLog = process.env.AGY_TOOLKIT_ACTIVITY_LOG;
  const prevPubEnv = process.env.AGY_ORCHESTRATOR_PUBLIC_URL;
  const prevLsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevLsTok = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const prevDisableTs = process.env.AGY_DISABLE_TAILSCALE_PROBE;

  const clDir = path.join(tmp, 'carbon-loop');
  fs.mkdirSync(clDir, { recursive: true });
  process.env.AGY_TOOLKIT_DATA_DIR = tmp;
  process.env.AGY_ORCHESTRATOR_DATA_DIR = clDir;
  process.env.AGY_TOOLKIT_ACTIVITY_LOG = path.join(tmp, 'activity.jsonl');
  process.env.AGY_DISABLE_TAILSCALE_PROBE = '1';
  delete process.env.AGY_ORCHESTRATOR_PUBLIC_URL;

  try {
    // 1. resolvePublicUrl respects explicit empty publicUrl="" instead of falling back to stale serverInfo.publicUrl
    fs.writeFileSync(path.join(clDir, 'config.json'), JSON.stringify({ publicUrl: '' }), 'utf8');
    const resolvedCleared = await resolvePublicUrl(
      clDir,
      { publicUrl: 'https://stale-crashed.ts.net', port: 4877 },
      { tailscaleStatus: { installed: true, dnsName: 'https://pc.ts.net', funnelActive: false } },
    );
    assert.equal(resolvedCleared, '');

    // 2. enableTailscaleFunnel rejects and does NOT persist publicUrl when Funnel stays inactive
    const mockFunnelStillOff = async (_bin, args) => {
      if (args[0] === 'status') return { stdout: JSON.stringify({ Self: { DNSName: 'pc.tailnet.ts.net.' } }) };
      if (args[0] === 'funnel' && args[1] === '--bg') return { stdout: '' };
      return { stdout: 'No serve config\n' };
    };
    await assert.rejects(
      () => enableTailscaleFunnel(clDir, 4877, { execFn: mockFunnelStillOff, restartIfOnline: false }),
      /did not activate/,
    );
    assert.equal(loadCarbonLoopConfig(clDir).publicUrl, '');

    // 2b. enableTailscaleFunnel persists publicUrl when Funnel activates cleanly
    let funnelOn = false;
    const mockFunnelTurnsOn = async (_bin, args) => {
      if (args[0] === 'status') return { stdout: JSON.stringify({ Self: { DNSName: 'pc.tailnet.ts.net.' } }) };
      if (args[0] === 'funnel' && args[1] === '--bg') {
        funnelOn = true;
        return { stdout: '' };
      }
      return {
        stdout: funnelOn
          ? 'https://pc.tailnet.ts.net (funnel on)\n|-- / proxy http://127.0.0.1:4877\n'
          : 'No serve config\n',
      };
    };
    const fnRes = await enableTailscaleFunnel(clDir, 4877, { execFn: mockFunnelTurnsOn, restartIfOnline: false });
    assert.equal(fnRes.ok, true);
    assert.equal(fnRes.funnelActive, true);
    assert.equal(fnRes.publicUrl, 'https://pc.tailnet.ts.net');
    assert.equal(loadCarbonLoopConfig(clDir).publicUrl, 'https://pc.tailnet.ts.net');

    // 3. start_server prefers fresh ls-bridge.json over stale process.env and save_carbon_config restarts online server when publicUrl changes
    const fakeOrchDir = path.join(tmp, 'fake-orch-r2');
    fs.mkdirSync(path.join(fakeOrchDir, 'src'), { recursive: true });
    const envDumpPath = path.join(tmp, 'child-env.json');
    fs.writeFileSync(
      path.join(fakeOrchDir, 'src', 'cli.mjs'),
      `import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
const dir = process.env.AGY_ORCHESTRATOR_DATA_DIR;
const pubIdx = process.argv.indexOf('--public-url');
const publicUrl = pubIdx >= 0 ? process.argv[pubIdx + 1] : '';
fs.writeFileSync(${JSON.stringify(envDumpPath)}, JSON.stringify({
  pid: process.pid,
  lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS || '',
  csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN || '',
  nodeUseSystemCa: process.env.NODE_USE_SYSTEM_CA || '',
  publicUrl,
}));
const srv = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, service: 'agy-gemini-orchestrator' }));
});
srv.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({
    pid: process.pid, host: '127.0.0.1', port: srv.address().port,
    publicUrl, pairingCode: 'R2OK-9999', execBackend: 'conversation', updatedAt: new Date().toISOString()
  }));
});
process.on('SIGTERM', () => srv.close(() => process.exit(0)));
`,
      'utf8',
    );
    process.env.AGY_ORCHESTRATOR_DIR = fakeOrchDir;
    process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:11111';
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'stale-parent-token';
    fs.writeFileSync(
      path.join(clDir, 'ls-bridge.json'),
      JSON.stringify({
        lsAddress: '127.0.0.1:22222',
        csrfToken: 'fresh-session-token',
        projectId: 'proj-fresh',
        pid: 99999,
        updatedAt: new Date().toISOString(),
      }),
      'utf8',
    );

    const started = await runDashboardAction('carbon_loop_control', { control: 'start_server' });
    assert.equal(started.ok, true);
    const firstPid = started.pid;
    const childEnv1 = JSON.parse(fs.readFileSync(envDumpPath, 'utf8'));
    assert.equal(childEnv1.lsAddress, '127.0.0.1:22222');
    assert.equal(childEnv1.csrfToken, 'fresh-session-token');
    assert.equal(childEnv1.nodeUseSystemCa, '1');
    const bridgeAfterStart = JSON.parse(fs.readFileSync(path.join(clDir, 'ls-bridge.json'), 'utf8'));
    assert.equal(bridgeAfterStart.csrfToken, 'fresh-session-token');

    // save_carbon_config with restartIfOnline=true restarts server cleanly when publicUrl changes
    const savedRestart = await runDashboardAction('save_carbon_config', {
      carbonConfig: { publicUrl: 'https://updated-host.ts.net', defaultExecutor: 'helium-high' },
      restartIfOnline: true,
    });
    assert.equal(savedRestart.ok, true);
    assert.equal(savedRestart.restarted, true);
    assert.equal(savedRestart.snapshot.carbonLoop.server.online, true);
    assert.notEqual(savedRestart.snapshot.carbonLoop.server.pid, firstPid);
    const childEnv2 = JSON.parse(fs.readFileSync(envDumpPath, 'utf8'));
    assert.equal(childEnv2.publicUrl, 'https://updated-host.ts.net');

    await runDashboardAction('carbon_loop_control', { control: 'stop_server' });

    // 4. resolvePythonBin sorts Python312 ahead of Python39 numerically on Windows
    if (process.platform === 'win32') {
      const pyRoot = path.join(tmp, 'py-num', 'Programs', 'Python');
      const py39 = path.join(pyRoot, 'Python39');
      const py312 = path.join(pyRoot, 'Python312');
      fs.mkdirSync(py39, { recursive: true });
      fs.mkdirSync(py312, { recursive: true });
      fs.copyFileSync(process.execPath, path.join(py39, 'python.exe'));
      fs.copyFileSync(process.execPath, path.join(py312, 'python.exe'));
      const found = resolvePythonBin({
        bypassCache: true,
        env: {
          PATH: '',
          LOCALAPPDATA: path.join(tmp, 'py-num'),
          ProgramFiles: path.join(tmp, 'empty-pf'),
        },
      });
      assert.equal(found, path.join(py312, 'python.exe'));
    }

    // 5. install.ps1 Register-CarbonOrchestrator refuses to overwrite empty or non-object ("[]") config.json
    const pwshVer = spawnSync('pwsh', ['--version'], { encoding: 'utf8', timeout: 5000 });
    if (pwshVer.status === 0) {
      const installPs1 = path.resolve(__dirname, '..', '..', '..', 'scripts', 'install.ps1');
      const fakeHome = path.join(tmp, 'fake-home');
      const fakeCarbonDir = path.join(fakeHome, '.gemini', 'antigravity', 'plugin_data', 'agy-toolkit', 'carbon-loop');
      const fakeProgramsOrch = path.join(tmp, 'fake-local', 'Programs', 'agy-gemini-orchestrator', 'src');
      fs.mkdirSync(fakeCarbonDir, { recursive: true });
      fs.mkdirSync(fakeProgramsOrch, { recursive: true });
      fs.writeFileSync(path.join(fakeProgramsOrch, 'cli.mjs'), '// stub', 'utf8');

      const cfgPath = path.join(fakeCarbonDir, 'config.json');
      for (const badContent of ['[]', '']) {
        fs.writeFileSync(cfgPath, badContent, 'utf8');
        const psGuard = `
          $tokens = $null; $errors = $null
          $ast = [System.Management.Automation.Language.Parser]::ParseFile('${installPs1.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors)
          $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Register-CarbonOrchestrator' }, $true)
          function T([string]$Key, [object[]]$Fmt = @()) { return $Key }
          $RepoRoot = '${path.join(tmp, 'repo').replace(/'/g, "''")}'
          $WithOrchestrator = $false
          $env:LOCALAPPDATA = '${path.join(tmp, 'fake-local').replace(/'/g, "''")}'
          Invoke-Expression $fn.Extent.Text
          Register-CarbonOrchestrator -CarbonDir '${fakeCarbonDir.replace(/'/g, "''")}' 3>&1 | Out-String
        `;
        const proc = spawnSync('pwsh', ['-NoProfile', '-Command', psGuard], { encoding: 'utf8', timeout: 8000 });
        assert.equal(proc.status, 0, proc.stderr);
        assert.match(proc.stdout, /OrchCfgMalformed/);
        assert.equal(fs.readFileSync(cfgPath, 'utf8'), badContent);
      }
    }
  } finally {
    if (prevData === undefined) delete process.env.AGY_TOOLKIT_DATA_DIR;
    else process.env.AGY_TOOLKIT_DATA_DIR = prevData;
    if (prevOrchData === undefined) delete process.env.AGY_ORCHESTRATOR_DATA_DIR;
    else process.env.AGY_ORCHESTRATOR_DATA_DIR = prevOrchData;
    if (prevOrchDir === undefined) delete process.env.AGY_ORCHESTRATOR_DIR;
    else process.env.AGY_ORCHESTRATOR_DIR = prevOrchDir;
    if (prevLog === undefined) delete process.env.AGY_TOOLKIT_ACTIVITY_LOG;
    else process.env.AGY_TOOLKIT_ACTIVITY_LOG = prevLog;
    if (prevPubEnv === undefined) delete process.env.AGY_ORCHESTRATOR_PUBLIC_URL;
    else process.env.AGY_ORCHESTRATOR_PUBLIC_URL = prevPubEnv;
    if (prevLsAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLsAddr;
    if (prevLsTok === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevLsTok;
    if (prevDisableTs === undefined) delete process.env.AGY_DISABLE_TAILSCALE_PROBE;
    else process.env.AGY_DISABLE_TAILSCALE_PROBE = prevDisableTs;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('17. install.ps1 Sync-DirectoryContents removes nested/stale files without nesting and Stop-PluginNodeProcesses matches forward slashes', () => {
  const pwshVer = spawnSync('pwsh', ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (pwshVer.status !== 0) return;

  const tmp = makeTempDir('agy-sync-');
  try {
    const installPs1 = path.resolve(__dirname, '..', '..', '..', 'scripts', 'install.ps1');
    const srcMods = path.join(tmp, 'src', 'modules');
    const destMods = path.join(tmp, 'dest', 'modules');

    fs.mkdirSync(path.join(srcMods, 'dashboard', 'ui'), { recursive: true });
    fs.writeFileSync(path.join(srcMods, 'dashboard', 'ui', 'monitor.html'), '<h1>new</h1>', 'utf8');

    // Simulate broken previous layout: nested modules/modules + obsolete file + file-vs-dir conflict
    fs.mkdirSync(path.join(destMods, 'modules', 'dashboard', 'ui'), { recursive: true });
    fs.writeFileSync(path.join(destMods, 'modules', 'dashboard', 'ui', 'monitor.html'), 'old-nested', 'utf8');
    fs.writeFileSync(path.join(destMods, 'obsolete.txt'), 'stale', 'utf8');
    fs.writeFileSync(path.join(destMods, 'dashboard'), 'file-blocking-dir', 'utf8');

    const ps = `
      $tokens = $null; $errors = $null
      $ast = [System.Management.Automation.Language.Parser]::ParseFile('${installPs1.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors)
      foreach ($name in @('Remove-SafePath', 'Sync-DirectoryContents', 'Stop-PluginNodeProcesses')) {
        $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)
        if ($null -eq $fn) { throw "Missing function $name" }
        Invoke-Expression $fn.Extent.Text
      }
      Sync-DirectoryContents -SourceDir '${srcMods.replace(/'/g, "''")}' -DestDir '${destMods.replace(/'/g, "''")}'
      $selfFailed = $false
      try { Sync-DirectoryContents -SourceDir '${srcMods.replace(/'/g, "''")}' -DestDir '${srcMods.replace(/'/g, "''")}' } catch { $selfFailed = $true }
      $fwdMatch = ('node C:/Users/x/.gemini/config/plugins/agy-toolkit/modules/model-router/bin/server.mjs') -match '[\\/]\\.gemini[\\/]config[\\/]plugins[\\/](agy-toolkit)[\\/]'
      Write-Output "SELF_FAILED=$selfFailed;FWD_MATCH=$fwdMatch"
    `;
    const proc = spawnSync('pwsh', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 8000 });
    assert.equal(proc.status, 0, proc.stderr);
    assert.match(proc.stdout, /SELF_FAILED=True;FWD_MATCH=True/);
    assert.equal(fs.readFileSync(path.join(destMods, 'dashboard', 'ui', 'monitor.html'), 'utf8'), '<h1>new</h1>');
    assert.equal(fs.existsSync(path.join(destMods, 'modules')), false);
    assert.equal(fs.existsSync(path.join(destMods, 'obsolete.txt')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('18. Phase 4: inspectTailscaleStatus runs status/funnel concurrently & install.ps1 parses cleanly under Windows PowerShell 5.1', async () => {
  let inFlight = 0;
  let maxConcurrent = 0;
  const mockConcurrent = async (_bin, args) => {
    inFlight += 1;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    await new Promise((r) => setTimeout(r, 40));
    inFlight -= 1;
    if (args[0] === 'status') return { stdout: JSON.stringify({ Self: { DNSName: 'pc.tailnet.ts.net.' } }) };
    return { stdout: 'https://pc.tailnet.ts.net (funnel on)\n|-- / proxy http://127.0.0.1:4877\n' };
  };
  const ts = await inspectTailscaleStatus(4877, { execFn: mockConcurrent });
  assert.equal(ts.funnelActive, true);
  assert.equal(maxConcurrent, 2, 'status --json and funnel status must execute concurrently');

  if (process.platform === 'win32') {
    for (const rel of ['scripts/install.ps1', 'scripts/uninstall.ps1']) {
      const full = path.resolve(__dirname, '..', '..', '..', rel);
      const parseCmd = `$t=$null;$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${full.replace(/'/g, "''")}',[ref]$t,[ref]$e);if($e.Count -gt 0){$e|ForEach-Object{$_.ToString()};exit 1};'OK'`;
      const ps51 = spawnSync('powershell.exe', ['-NoProfile', '-Command', parseCmd], { encoding: 'utf8', timeout: 8000 });
      assert.equal(ps51.status, 0, `${rel} PS5.1 parse error: ${ps51.stdout} ${ps51.stderr}`);
      assert.match(ps51.stdout, /OK/);
    }
  }
});

test('19. AGY Toolkit 2.0: 12 toggles, goldQualityMode, autoCleanPolicy, cleanedHistory, apply_preset & reset_quota_fallback', async () => {
  const tmp = makeTempDir('agy-v2-');
  const prevCfg = process.env.AGY_TOOLKIT_CONFIG_DIR;
  const prevData = process.env.AGY_TOOLKIT_DATA_DIR;
  const prevOrchData = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  const prevLog = process.env.AGY_TOOLKIT_ACTIVITY_LOG;
  const prevDisableTs = process.env.AGY_DISABLE_TAILSCALE_PROBE;

  const clDir = path.join(tmp, 'carbon-loop');
  fs.mkdirSync(clDir, { recursive: true });
  process.env.AGY_TOOLKIT_CONFIG_DIR = tmp;
  process.env.AGY_TOOLKIT_DATA_DIR = tmp;
  process.env.AGY_ORCHESTRATOR_DATA_DIR = clDir;
  process.env.AGY_TOOLKIT_ACTIVITY_LOG = path.join(tmp, 'activity.jsonl');
  process.env.AGY_DISABLE_TAILSCALE_PROBE = '1';

  try {
    // 1. All 12 toggles exist and default to true
    const initToggles = getToggleStates();
    const expectedIds = [
      'gold-quality',
      'model-router',
      'auto-analise',
      'evidence-gate',
      'visual-qa',
      'auto-clean-carbon',
      'clean-ide-sessions',
      'repo-brain',
      'ram-guard',
      'media-slim',
      'cache-guard',
      'inbox',
    ];
    for (const id of expectedIds) {
      assert.equal(initToggles[id]?.enabled, true, `toggle ${id} must default to true`);
    }

    // 2. gold-quality syncs both agy-toolkit.json and carbon-loop/config.json
    setToggleState('gold-quality', false);
    assert.equal(loadToolkitSettings().goldQuality, false);
    assert.equal(loadToolkitSettings().goldQualityMode, 'prototype');
    assert.equal(loadCarbonLoopConfig(clDir).goldQuality, false);
    assert.equal(loadCarbonLoopConfig(clDir).goldQualityMode, 'prototype');

    // Portuguese aliases normalize properly
    setQuickSetting('goldQualityMode', 'equilibrado');
    assert.equal(getQuickSettings().goldQualityMode, 'balanced');
    assert.equal(loadToolkitSettings().goldQuality, true);
    assert.equal(loadCarbonLoopConfig(clDir).goldQualityMode, 'balanced');

    setQuickSetting('goldQualityMode', 'ouro');
    assert.equal(getQuickSettings().goldQualityMode, 'gold');
    assert.throws(() => setQuickSetting('goldQualityMode', 'bronze'), /Invalid value for goldQualityMode/);

    // Partial patches stay paired & save_carbon_config syncs goldQualityMode to agy-toolkit.json
    saveToolkitSettings({ goldQuality: false });
    assert.equal(loadToolkitSettings().goldQualityMode, 'prototype');
    saveToolkitSettings({ goldQuality: true });
    assert.equal(loadToolkitSettings().goldQualityMode, 'gold');
    await runDashboardAction('save_carbon_config', { carbonConfig: { goldQualityMode: 'balanced' } });
    assert.equal(loadToolkitSettings().goldQualityMode, 'balanced');
    assert.equal(loadCarbonLoopConfig(clDir).goldQualityMode, 'balanced');

    // 3. repo-brain toggles both enableRepoBrain & enablePreFlightPack
    setToggleState('repo-brain', false);
    assert.equal(loadCarbonLoopConfig(clDir).enableRepoBrain, false);
    assert.equal(loadCarbonLoopConfig(clDir).enablePreFlightPack, false);
    assert.equal(getToggleStates()['repo-brain'].enabled, false);

    // 4. autoCleanPolicy syncs autoCleanCompleted
    setQuickSetting('autoCleanPolicy', 'manual');
    assert.equal(getQuickSettings().autoCleanPolicy, 'manual');
    assert.equal(loadCarbonLoopConfig(clDir).autoCleanCompleted, false);
    assert.equal(getToggleStates()['auto-clean-carbon'].enabled, false);

    setToggleState('auto-clean-carbon', true);
    assert.equal(getQuickSettings().autoCleanPolicy, 'immediate');
    assert.throws(() => setQuickSetting('autoCleanPolicy', 'never'), /Invalid autoCleanPolicy/);

    // 5. minFreeRamMb and allowCarbonOnExplicitRequest validation
    setQuickSetting('minFreeRamMb', 2048);
    assert.equal(getQuickSettings().minFreeRamMb, 2048);
    assert.throws(() => setQuickSetting('minFreeRamMb', 128), /Invalid value for minFreeRamMb/);
    setQuickSetting('allowCarbonOnExplicitRequest', false);
    assert.equal(getQuickSettings().allowCarbonOnExplicitRequest, false);

    // 6. apply_preset atomically sets all flags
    const protoRes = await runDashboardAction('apply_preset', { preset: 'prototipo' });
    assert.equal(protoRes.ok, true);
    assert.equal(protoRes.toggles['gold-quality'].enabled, false);
    assert.equal(protoRes.toggles['auto-analise'].enabled, false);
    assert.equal(protoRes.toggles['evidence-gate'].enabled, false);
    assert.equal(protoRes.toggles['visual-qa'].enabled, false);
    assert.equal(protoRes.toggles['ram-guard'].enabled, false);
    assert.equal(protoRes.settings.goldQualityMode, 'prototype');
    assert.equal(protoRes.settings.maxTier, 3);

    const recompRes = await runDashboardAction('apply_preset', { preset: 'recomp_qa' });
    assert.equal(recompRes.toggles['gold-quality'].enabled, true);
    assert.equal(recompRes.toggles['visual-qa'].enabled, true);
    assert.equal(recompRes.settings.autoCleanPolicy, 'keep3');
    assert.equal(recompRes.settings.minFreeRamMb, 2048);
    assert.equal(recompRes.settings.maxTier, 4);

    await assert.rejects(() => runDashboardAction('apply_preset', { preset: 'unknown' }), /Unknown preset/);
    await assert.rejects(() => runDashboardAction('apply_preset', { preset: 'constructor' }), /Unknown preset/);

    // Pre-validation prevents partial preset mutation if carbon-loop/config.json is corrupt
    const tkBeforeCorrupt = fs.readFileSync(path.join(tmp, 'agy-toolkit.json'), 'utf8');
    const clCfgPath = path.join(clDir, 'config.json');
    const clBeforeCorrupt = fs.readFileSync(clCfgPath, 'utf8');
    fs.writeFileSync(clCfgPath, '{bad json', 'utf8');
    await assert.rejects(() => runDashboardAction('apply_preset', { preset: 'prototipo' }));
    assert.equal(fs.readFileSync(path.join(tmp, 'agy-toolkit.json'), 'utf8'), tkBeforeCorrupt);
    fs.writeFileSync(clCfgPath, clBeforeCorrupt, 'utf8');

    // 7. reset_quota_fallback clears claudeQuotaExhausted
    fs.writeFileSync(path.join(tmp, 'model-router.json'), JSON.stringify({ enabled: true, claudeQuotaExhausted: true }), 'utf8');
    assert.equal(getQuickSettings().claudeQuotaExhausted, true);
    const resetRes = await runDashboardAction('reset_quota_fallback');
    assert.equal(resetRes.claudeQuotaExhausted, false);
    assert.equal(resetRes.settings.claudeQuotaExhausted, false);

    // 8. Offline clear records removed terminal cycles into cleanedHistory and increments cleanedTotal (with secret redaction)
    fs.writeFileSync(
      path.join(clDir, 'state.json'),
      JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        cleanedTotal: 2,
        cleanedHistory: [],
        cycles: [
          {
            id: 'cyc_done_1',
            title: 'Task sk-secret1234567890abcdef',
            repo: 'C:\\src\\demo',
            repoName: 'demo',
            executorModel: 'gemini-4-neon-high',
            status: 'approved',
            iteration: 1,
            maxIterations: 3,
            rounds: [{ iteration: 1, review: { summary: 'Bearer tok_secret_987654321 ok' } }],
            updatedAt: new Date().toISOString(),
          },
          {
            id: 'cyc_keep_1',
            title: 'Active task',
            repo: 'C:\\src\\demo',
            repoName: 'demo',
            status: 'paused',
            iteration: 1,
            maxIterations: 3,
            rounds: [],
          },
        ],
      }),
      'utf8',
    );
    const clr = await controlCarbonLoop('clear');
    assert.equal(clr.removed, 1);
    assert.equal(clr.remaining, 1);
    assert.equal(clr.cleanedTotal, 3);
    const clSnap = await getCarbonLoopSnapshot();
    assert.equal(clSnap.cleanedTotal, 3);
    assert.equal(clSnap.cleanedHistory.length, 1);
    assert.ok(!clSnap.cleanedHistory[0].title.includes('sk-secret1234567890abcdef'));
    assert.ok(!clSnap.cleanedHistory[0].summary.includes('tok_secret_987654321'));

    // 9. MCP server tools/list exposes all 12 toggles & new actions
    const listProc = spawnSync(process.execPath, [ROUTER_SERVER], {
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n',
      encoding: 'utf8',
      timeout: 10000,
      env: { ...process.env, AGY_TOOLKIT_CONFIG_DIR: tmp, AGY_ORCHESTRATOR_DATA_DIR: clDir },
    });
    assert.equal(listProc.status, 0, listProc.stderr);
    const tools = JSON.parse(listProc.stdout.trim()).result.tools;
    const toggleTool = tools.find((t) => t.name === 'monitor_toggle');
    assert.equal(toggleTool.inputSchema.properties.target.enum.length, 12);
    const actionTool = tools.find((t) => t.name === 'monitor_action');
    for (const act of ['apply_preset', 'reset_quota_fallback', 'github_check', 'github_update', 'sync_plugin']) {
      assert.ok(actionTool.inputSchema.properties.action.enum.includes(act), `missing action ${act}`);
    }
  } finally {
    if (prevCfg === undefined) delete process.env.AGY_TOOLKIT_CONFIG_DIR;
    else process.env.AGY_TOOLKIT_CONFIG_DIR = prevCfg;
    if (prevData === undefined) delete process.env.AGY_TOOLKIT_DATA_DIR;
    else process.env.AGY_TOOLKIT_DATA_DIR = prevData;
    if (prevOrchData === undefined) delete process.env.AGY_ORCHESTRATOR_DATA_DIR;
    else process.env.AGY_ORCHESTRATOR_DATA_DIR = prevOrchData;
    if (prevLog === undefined) delete process.env.AGY_TOOLKIT_ACTIVITY_LOG;
    else process.env.AGY_TOOLKIT_ACTIVITY_LOG = prevLog;
    if (prevDisableTs === undefined) delete process.env.AGY_DISABLE_TAILSCALE_PROBE;
    else process.env.AGY_DISABLE_TAILSCALE_PROBE = prevDisableTs;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('20. github_updater.mjs: mocked git fetch/pull, dirty worktree block, active cycle block & plugin sync', async () => {
  const tmp = makeTempDir('agy-gh-');
  const prevRepos = process.env.AGY_GITHUB_UPDATER_REPOS;
  const prevCfg = process.env.AGY_TOOLKIT_CONFIG_DIR;
  const prevLog = process.env.AGY_TOOLKIT_ACTIVITY_LOG;

  try {
    resetGithubUpdaterCache();
    const repoClean = path.join(tmp, 'agy-toolkit');
    const repoDirty = path.join(tmp, 'Agy-gemini-orchestrator');
    const repoBusy = path.join(tmp, 'agy-vision');
    for (const r of [repoClean, repoDirty, repoBusy]) fs.mkdirSync(r, { recursive: true });
    fs.mkdirSync(path.join(repoClean, 'modules', 'shared'), { recursive: true });
    fs.writeFileSync(path.join(repoClean, 'plugin.json'), '{"name":"agy-toolkit"}', 'utf8');
    fs.writeFileSync(path.join(repoClean, 'modules', 'shared', 'x.mjs'), 'export const x = 1;\n', 'utf8');

    const destPlugin = path.join(tmp, 'installed', 'agy-toolkit');
    fs.mkdirSync(path.join(destPlugin, 'modules', 'old'), { recursive: true });
    fs.writeFileSync(path.join(destPlugin, 'modules', 'old', 'stale.mjs'), 'stale', 'utf8');

    process.env.AGY_TOOLKIT_CONFIG_DIR = tmp;
    process.env.AGY_TOOLKIT_ACTIVITY_LOG = path.join(tmp, 'activity.jsonl');
    process.env.AGY_GITHUB_UPDATER_REPOS = JSON.stringify([
      { id: 'agy-toolkit', name: 'agy-toolkit', path: repoClean, isToolkit: true },
      { id: 'agy-gemini-orchestrator', name: 'Agy-gemini-orchestrator', path: repoDirty },
      { id: 'agy-vision', name: 'agy-vision', path: repoBusy },
    ]);

    const pulled = new Set();
    const mockGit = async (_bin, args, opts) => {
      const cwd = opts.cwd;
      const cmd = args.join(' ');
      if (cmd.startsWith('fetch')) return { stdout: '' };
      if (cmd === 'rev-parse --abbrev-ref HEAD') return { stdout: 'main\n' };
      if (cmd === 'rev-parse --short HEAD') return { stdout: pulled.has(cwd) ? 'new9999\n' : 'old1111\n' };
      if (cmd === 'rev-parse --abbrev-ref @{u}') return { stdout: 'origin/main\n' };
      if (cmd === 'rev-parse --short @{u}') return { stdout: 'new9999\n' };
      if (cmd === 'status --porcelain') return { stdout: cwd === repoDirty ? ' M src/cli.mjs\n' : '' };
      if (cmd === 'rev-list --left-right --count HEAD...@{u}') return { stdout: pulled.has(cwd) ? '0\t0\n' : '0\t2\n' };
      if (cmd.startsWith('log HEAD..@{u}')) return { stdout: 'new9999 feat: update with Bearer sk-secret1234567890abcdef\n' };
      if (cmd === 'pull --ff-only') {
        pulled.add(cwd);
        return { stdout: 'Updating old1111..new9999\n' };
      }
      return { stdout: '' };
    };

    const st = await getGithubEcosystemStatus({ fetchRemote: true, force: true, execGitFn: mockGit });
    assert.equal(st.repos.length, 3);
    assert.equal(st.updatesAvailableCount, 3);
    assert.equal(st.dirtyReposCount, 1);
    assert.ok(!st.repos[0].incomingCommits[0].includes('sk-secret1234567890abcdef'));

    const upd = await updateGithubRepos({
      target: 'all',
      syncPlugin: true,
      protectDirty: true,
      activeRepoPaths: [repoBusy],
      pluginDestDir: destPlugin,
      execGitFn: mockGit,
    });
    assert.equal(upd.ok, true);
    const byId = Object.fromEntries(upd.results.map((r) => [r.id, r]));
    assert.equal(byId['agy-toolkit'].updated, true);
    assert.equal(byId['agy-toolkit'].fromSha, 'old1111');
    assert.equal(byId['agy-toolkit'].toSha, 'new9999');
    assert.equal(byId['agy-gemini-orchestrator'].updated, false);
    assert.equal(byId['agy-gemini-orchestrator'].skippedReason, 'dirty_worktree');
    assert.equal(byId['agy-vision'].updated, false);
    assert.equal(byId['agy-vision'].skippedReason, 'active_cycle');

    // Sync plugin works, skips *.pyc/__pycache__, syncs standalone modernizacao copies, and refuses self-sync or nested sync
    fs.mkdirSync(path.join(repoClean, 'skills', 'modernizacao', '__pycache__'), { recursive: true });
    fs.writeFileSync(path.join(repoClean, 'skills', 'modernizacao', 'SKILL.md'), '# mod\n', 'utf8');
    fs.writeFileSync(path.join(repoClean, 'skills', 'modernizacao', 'loose.pyc'), 'pyc', 'utf8');
    fs.writeFileSync(path.join(repoClean, 'skills', 'modernizacao', '__pycache__', 'x.pyc'), 'pyc', 'utf8');
    const standaloneMod = path.join(tmp, 'standalone-modernizacao');
    fs.mkdirSync(path.join(standaloneMod, '__pycache__'), { recursive: true });
    fs.writeFileSync(path.join(standaloneMod, '__pycache__', 'stale.pyc'), 'old', 'utf8');
    fs.writeFileSync(path.join(standaloneMod, 'stale.pyc'), 'old', 'utf8');
    const syncRes = syncToolkitToInstalledPlugin({
      sourceDir: repoClean,
      destDir: destPlugin,
      standaloneSkillDirs: [standaloneMod, path.join(tmp, 'nonexistent-standalone')],
    });
    assert.equal(syncRes.ok, true);
    assert.equal(fs.existsSync(path.join(destPlugin, 'modules', 'shared', 'x.mjs')), true);
    assert.equal(fs.existsSync(path.join(destPlugin, 'modules', 'old', 'stale.mjs')), false);
    assert.equal(fs.existsSync(path.join(destPlugin, 'skills', 'modernizacao', 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(destPlugin, 'skills', 'modernizacao', 'loose.pyc')), false);
    assert.equal(fs.existsSync(path.join(standaloneMod, 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(standaloneMod, '__pycache__')), false);
    assert.equal(fs.existsSync(path.join(standaloneMod, 'stale.pyc')), false);
    assert.equal(fs.existsSync(path.join(tmp, 'nonexistent-standalone')), false);
    assert.throws(() => syncToolkitToInstalledPlugin({ sourceDir: repoClean, destDir: repoClean }), /self-sync/i);
    assert.throws(() => syncToolkitToInstalledPlugin({ sourceDir: repoClean, destDir: path.join(repoClean, 'nested') }), /self-sync|overlap/i);

    // syncPlugin=false skips plugin sync even when agy-toolkit pulls
    const destNoSync = path.join(tmp, 'no-sync-dest');
    pulled.delete(repoClean);
    const noSyncRes = await updateGithubRepos({
      target: 'agy-toolkit',
      syncPlugin: false,
      pluginDestDir: destNoSync,
      execGitFn: mockGit,
    });
    assert.equal(noSyncRes.syncResult, null);
    assert.equal(fs.existsSync(destNoSync), false);

    // Failing `git status --porcelain` blocks pull safely (protectDirty) & failing pull sets ok=false
    pulled.delete(repoClean);
    const failGit = async (_bin, args, opts) => {
      const cmd = args.join(' ');
      if (cmd === 'status --porcelain' && opts.cwd === repoDirty) throw new Error('status lock');
      if (cmd === 'pull --ff-only' && opts.cwd === repoClean) throw new Error('ff-only failed');
      return mockGit(_bin, args, opts);
    };
    const failUpd = await updateGithubRepos({
      target: 'all',
      syncPlugin: false,
      protectDirty: true,
      execGitFn: failGit,
    });
    assert.equal(failUpd.ok, false);
    const failById = Object.fromEntries(failUpd.results.map((r) => [r.id, r]));
    assert.equal(failById['agy-gemini-orchestrator'].skippedReason, 'dirty_check_failed');
    assert.match(failById['agy-toolkit'].error, /ff-only failed/);

    const dashFailUpd = await runDashboardAction('github_update', {
      target: 'agy-toolkit',
      syncPlugin: false,
      execGitFn: failGit,
    });
    assert.equal(dashFailUpd.ok, false);

    // Malformed AGY_GITHUB_UPDATER_REPOS JSON degrades to empty list without crashing
    process.env.AGY_GITHUB_UPDATER_REPOS = '[malformed json';
    const badEnvStatus = await getGithubEcosystemStatus({ fetchRemote: false, force: true, execGitFn: mockGit });
    assert.deepEqual(badEnvStatus.repos, []);
  } finally {
    resetGithubUpdaterCache();
    if (prevRepos === undefined) delete process.env.AGY_GITHUB_UPDATER_REPOS;
    else process.env.AGY_GITHUB_UPDATER_REPOS = prevRepos;
    if (prevCfg === undefined) delete process.env.AGY_TOOLKIT_CONFIG_DIR;
    else process.env.AGY_TOOLKIT_CONFIG_DIR = prevCfg;
    if (prevLog === undefined) delete process.env.AGY_TOOLKIT_ACTIVITY_LOG;
    else process.env.AGY_TOOLKIT_ACTIVITY_LOG = prevLog;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('21. session-start.mjs emits quality line and queue.mjs respects ramGuardEnabled & minFreeRamMb settings', async () => {
  const tmp = makeTempDir('agy-ss-q-');
  const prevCfg = process.env.AGY_TOOLKIT_CONFIG_DIR;
  const prevFila = process.env.FILA_BUILD_DIR;
  const prevMinRam = process.env.FILA_MIN_FREE_RAM_MB;
  process.env.AGY_TOOLKIT_CONFIG_DIR = tmp;
  process.env.FILA_BUILD_DIR = path.join(tmp, 'fila');
  delete process.env.FILA_MIN_FREE_RAM_MB;

  try {
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'README.md'), '# demo\n', 'utf8');

    saveToolkitSettings({ goldQuality: true, goldQualityMode: 'gold' });
    assert.match(buildWorkspaceSnapshot(ws), /quality: Gold SOTA \(Anti-MVP active\)/);

    saveToolkitSettings({ goldQuality: true, goldQualityMode: 'balanced' });
    assert.match(buildWorkspaceSnapshot(ws), /quality: Balanced clean-code/);

    saveToolkitSettings({ goldQuality: false });
    assert.match(buildWorkspaceSnapshot(ws), /quality: Fast Prototype/);
    assert.match(buildWorkspaceSnapshot(ws, { settings: { goldQualityMode: 'gold' } }), /quality: Gold SOTA/);

    // sessionSnapshot=false suppresses injection
    saveToolkitSettings({ sessionSnapshot: false });
    assert.deepEqual(processSessionStart({ cwd: ws }, { env: {}, publishBridge: false, log: false }), {});
    saveToolkitSettings({ sessionSnapshot: true });

    // queue.mjs reads ramGuardEnabled=false -> skips RAM throttling even on heavy peso=4 (while RAM <= 90%)
    saveToolkitSettings({ ramGuardEnabled: false, minFreeRamMb: 4096 });
    const slotNoGuard = await acquireQueueSlot({
      peso: 4,
      cmd: 'cargo build',
      pollMs: 40,
      admitStaggerMs: 0,
      metricsFn: () => ({ cpuPct: 20, gpuPct: 10, ramPct: 75, freeRamMb: 256, totalRamMb: 1024 }),
    });
    assert.equal(slotNoGuard.ramThrottled, false);
    slotNoGuard.release(0);

    // queue.mjs reads minFreeRamMb=2048 when ramGuardEnabled=true (while RAM <= 90%)
    saveToolkitSettings({ ramGuardEnabled: true, minFreeRamMb: 2048 });
    const slotGuarded = await acquireQueueSlot({
      peso: 4,
      cmd: 'cargo build',
      pollMs: 40,
      admitStaggerMs: 0,
      metricsFn: () => ({ cpuPct: 20, gpuPct: 10, ramPct: 56, freeRamMb: 1800, totalRamMb: 4096 }),
    });
    assert.equal(slotGuarded.ramThrottled, true);
    slotGuarded.release(0);
  } finally {
    if (prevCfg === undefined) delete process.env.AGY_TOOLKIT_CONFIG_DIR;
    else process.env.AGY_TOOLKIT_CONFIG_DIR = prevCfg;
    if (prevFila === undefined) delete process.env.FILA_BUILD_DIR;
    else process.env.FILA_BUILD_DIR = prevFila;
    if (prevMinRam === undefined) delete process.env.FILA_MIN_FREE_RAM_MB;
    else process.env.FILA_MIN_FREE_RAM_MB = prevMinRam;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('22. monitor.html & app.html embed NB3 icons, stay under 155 KB budget, and have zero external CDN links', () => {
  const iconsDir = path.resolve(__dirname, '..', 'ui', 'icons');
  assert.equal(fs.existsSync(path.join(iconsDir, 'nb3_low_profile_icons.zip')), false);
  for (const k of ['core', 'gold', 'carbon', 'github', 'router', 'vision']) {
    const icoPath = path.join(iconsDir, `icon_${k}.jpg`);
    assert.equal(fs.existsSync(icoPath), true, `missing icon_${k}.jpg`);
    assert.ok(fs.statSync(icoPath).size > 500);
  }

  const monitorPath = path.resolve(__dirname, '..', 'ui', 'monitor.html');
  const monitorHtml = fs.readFileSync(monitorPath, 'utf8');
  const monitorBytes = Buffer.byteLength(monitorHtml, 'utf8');
  assert.ok(monitorBytes < 155_000, `monitor.html too large: ${monitorBytes}`);
  assert.ok(monitorHtml.includes('const NB3_ICONS ='));
  for (const k of ['core', 'gold', 'carbon', 'github', 'router', 'vision']) {
    assert.ok(monitorHtml.includes(`"${k}":"data:image/jpeg;base64,`) || monitorHtml.includes(`"${k}": "data:image/jpeg;base64,`));
  }
  assert.equal(/<(?:script|link|img)\b[^>]+(?:src|href)\s*=\s*["']https?:\/\//i.test(monitorHtml), false);
  assert.ok(monitorHtml.includes('data-theme-lock'));

  const appPath = path.resolve(__dirname, '..', '..', 'abrir-windows', 'ui', 'app.html');
  const appHtml = fs.readFileSync(appPath, 'utf8');
  assert.ok(appHtml.includes('NB3_CORE_ICON'));
  assert.ok(appHtml.includes('timeoutMs = 20000'));
  assert.ok(appHtml.includes('res?.isError'));
  assert.ok(appHtml.includes('themeLockedByUser'));
  assert.ok(appHtml.includes('data-theme-lock'));
  assert.equal(/<(?:script|link|img)\b[^>]+(?:src|href)\s*=\s*["']https?:\/\//i.test(appHtml), false);
});

test('23. carbon_loop health grace resists single transient timeout, drops immediately on ECONNREFUSED or 2nd timeout, and exposes latencyMs', async () => {
  const tmp = makeTempDir('agy-cl-stab-');
  const prevDir = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  const prevTs = process.env.AGY_DISABLE_TAILSCALE_PROBE;
  const prevLsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevLsTok = process.env.ANTIGRAVITY_CSRF_TOKEN;
  process.env.AGY_ORCHESTRATOR_DATA_DIR = tmp;
  process.env.AGY_DISABLE_TAILSCALE_PROBE = '1';
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  resetCarbonLoopHealthCache();

  let mode = 'fast';
  const srv = http.createServer((req, res) => {
    if (req.url === '/healthz') {
      if (mode === 'hang') {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, service: 'agy-gemini-orchestrator' }));
          }
        }, 600);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'agy-gemini-orchestrator' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    fs.writeFileSync(
      path.join(tmp, 'server.json'),
      JSON.stringify({
        pid: process.pid,
        host: '127.0.0.1',
        port,
        updatedAt: new Date().toISOString(),
        execBackend: 'conversation',
        pairingCode: 'TEST-1234',
        allowedRepos: ['c:\\src\\agy-toolkit'],
      }),
      'utf8',
    );

    // 1. Healthy baseline
    const s1 = await getCarbonLoopSnapshot({ probeTimeoutMs: 200 });
    assert.equal(s1.server.online, true);
    assert.equal(s1.server.healthState, 'online');
    assert.ok(Number.isFinite(s1.server.latencyMs));

    // 2. Single transient timeout while PID & heartbeat remain healthy -> stays online as 'slow' (no flap!)
    mode = 'hang';
    const s2 = await getCarbonLoopSnapshot({ probeTimeoutMs: 120 });
    assert.equal(s2.server.online, true);
    assert.equal(s2.server.healthState, 'slow');

    // 3. Second consecutive timeout -> transitions to offline
    const s3 = await getCarbonLoopSnapshot({ probeTimeoutMs: 120 });
    assert.equal(s3.server.online, false);
    assert.equal(s3.server.healthState, 'offline');

    // 4. Recovery when /healthz responds normally again
    mode = 'fast';
    const s4 = await getCarbonLoopSnapshot({ probeTimeoutMs: 200 });
    assert.equal(s4.server.online, true);
    assert.equal(s4.server.healthState, 'online');

    // 5. Real server stop (ECONNREFUSED) -> immediately offline (no false grace!)
    await new Promise((r) => srv.close(r));
    const s5 = await getCarbonLoopSnapshot({ probeTimeoutMs: 200 });
    assert.equal(s5.server.online, false);
    assert.equal(s5.server.healthState, 'offline');

    // 6. LS bridge grace: resists single timeout, drops immediately on ECONNREFUSED
    let lsMode = 'fast';
    const lsSrv = http.createServer((req, res) => {
      if (req.url === '/healthz') {
        if (lsMode === 'hang') {
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ status: 'ok' }));
            }
          }, 500);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      await new Promise((r) => lsSrv.listen(0, '127.0.0.1', r));
      const lsPort = lsSrv.address().port;
      fs.writeFileSync(
        path.join(tmp, 'ls-bridge.json'),
        JSON.stringify({ lsAddress: `127.0.0.1:${lsPort}`, csrfToken: 'tok-test', updatedAt: new Date().toISOString() }),
        'utf8',
      );
      const b1 = await getCarbonLoopSnapshot({ lsProbeTimeoutMs: 200 });
      assert.equal(b1.server.lsBridgeReady, true);
      lsMode = 'hang';
      const b2 = await getCarbonLoopSnapshot({ lsProbeTimeoutMs: 100 });
      assert.equal(b2.server.lsBridgeReady, true);
      await new Promise((r) => lsSrv.close(r));
      const b3 = await getCarbonLoopSnapshot({ lsProbeTimeoutMs: 200 });
      assert.equal(b3.server.lsBridgeReady, false);
    } finally {
      try { lsSrv.close(); } catch {}
    }

    // 7. activity.jsonl stat cache invalidates on rewrite & clear
    const prevLog = process.env.AGY_TOOLKIT_ACTIVITY_LOG;
    const logPath = path.join(tmp, 'cache-activity.jsonl');
    process.env.AGY_TOOLKIT_ACTIVITY_LOG = logPath;
    try {
      fs.writeFileSync(logPath, JSON.stringify({ ts: '2026-12-24T00:00:00Z', module: 'tools', action: 'a', title: 'first' }) + '\n');
      assert.equal(readActivityEvents().events[0].title, 'first');
      // Same-length rewrite with bumped mtime must invalidate cache cleanly
      fs.writeFileSync(logPath, JSON.stringify({ ts: '2026-12-24T00:00:01Z', module: 'tools', action: 'b', title: 'secnd' }) + '\n');
      const bumped = new Date(Date.now() + 2000);
      fs.utimesSync(logPath, bumped, bumped);
      assert.equal(readActivityEvents().events[0].title, 'secnd');
      clearActivityLog();
      assert.equal(readActivityEvents().total, 0);
    } finally {
      if (prevLog === undefined) delete process.env.AGY_TOOLKIT_ACTIVITY_LOG;
      else process.env.AGY_TOOLKIT_ACTIVITY_LOG = prevLog;
    }
  } finally {
    resetCarbonLoopHealthCache();
    try { srv.close(); } catch {}
    if (prevDir === undefined) delete process.env.AGY_ORCHESTRATOR_DATA_DIR;
    else process.env.AGY_ORCHESTRATOR_DATA_DIR = prevDir;
    if (prevTs === undefined) delete process.env.AGY_DISABLE_TAILSCALE_PROBE;
    else process.env.AGY_DISABLE_TAILSCALE_PROBE = prevTs;
    if (prevLsAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLsAddr;
    if (prevLsTok === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevLsTok;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('24. Stage 1 cold-open optimizations: porcelain v2 git status, stale-while-revalidate, non-blocking probes, transcript budget & monitor.html 90ms guard', async () => {
  const tmp = makeTempDir('agy-cold-opt-');
  const prevRepos = process.env.AGY_GITHUB_UPDATER_REPOS;
  const prevCfg = process.env.AGY_TOOLKIT_CONFIG_DIR;
  const prevBrain = process.env.AGY_BRAIN_DIR;
  const prevDisableTs = process.env.AGY_DISABLE_TAILSCALE_PROBE;

  try {
    process.env.AGY_TOOLKIT_CONFIG_DIR = tmp;
    process.env.AGY_DISABLE_TAILSCALE_PROBE = '1';
    resetGithubUpdaterCache();

    // 1. Real temp git repo inspected via single `git status --porcelain=v2 --branch`
    const repoDir = path.join(tmp, 'demo-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const gitInit = spawnSync('git', ['init'], { cwd: repoDir, encoding: 'utf8' });
    if (gitInit.status === 0) {
      spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, encoding: 'utf8' });
      spawnSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, encoding: 'utf8' });
      fs.writeFileSync(path.join(repoDir, 'a.txt'), 'hello\n', 'utf8');
      spawnSync('git', ['add', 'a.txt'], { cwd: repoDir, encoding: 'utf8' });
      spawnSync('git', ['commit', '-m', 'init'], { cwd: repoDir, encoding: 'utf8' });
      fs.writeFileSync(path.join(repoDir, 'dirty.txt'), 'untracked\n', 'utf8');

      process.env.AGY_GITHUB_UPDATER_REPOS = JSON.stringify([
        { id: 'demo-repo', name: 'demo-repo', path: repoDir },
      ]);

      // Non-blocking cold with 0ms wait and allowBackground=false returns discovered-repos placeholder
      const placeholder = await getGithubEcosystemStatus({
        nonBlocking: true,
        coldWaitMs: 0,
        allowBackground: false,
      });
      assert.equal(placeholder.pending, true);
      assert.equal(placeholder.repos.length, 1);
      assert.equal(placeholder.repos[0].id, 'demo-repo');
      assert.equal(placeholder.repos[0].status, 'unknown');

      // Full local inspect uses porcelain=v2 and finds branch + dirtyCount=1 + localSha
      const full = await getGithubEcosystemStatus({ force: true });
      assert.equal(full.repos.length, 1);
      assert.ok(full.repos[0].branch.length > 0);
      assert.ok(full.repos[0].localSha.length >= 7);
      assert.equal(full.repos[0].dirtyCount, 1);
      assert.equal(full.repos[0].status, 'no_upstream');

      // Warm cache hit when nonBlocking=true returns cached immediately
      const cached = await getGithubEcosystemStatus({ nonBlocking: true, allowBackground: false });
      assert.equal(cached.repos[0].localSha, full.repos[0].localSha);

      // Gone upstream (# branch.upstream present without # branch.ab) reports no_upstream
      const bareDir = path.join(tmp, 'remote.git');
      spawnSync('git', ['init', '--bare', bareDir], { encoding: 'utf8' });
      spawnSync('git', ['remote', 'add', 'origin', bareDir], { cwd: repoDir, encoding: 'utf8' });
      spawnSync('git', ['push', '-u', 'origin', 'HEAD'], { cwd: repoDir, encoding: 'utf8' });
      spawnSync('git', ['update-ref', '-d', `refs/remotes/origin/${full.repos[0].branch}`], {
        cwd: repoDir,
        encoding: 'utf8',
      });
      const gone = await getGithubEcosystemStatus({ force: true });
      assert.equal(gone.repos[0].hasUpstream, false);
      assert.equal(gone.repos[0].status, 'no_upstream');

      // force=true bypasses any in-flight non-blocking default refresh and sees new dirty files
      resetGithubUpdaterCache();
      const nbCold = await getGithubEcosystemStatus({ nonBlocking: true, coldWaitMs: 0, allowBackground: true });
      assert.equal(nbCold.pending, true);
      fs.writeFileSync(path.join(repoDir, 'dirty2.txt'), 'new\n', 'utf8');
      const forcedFresh = await getGithubEcosystemStatus({ force: true });
      assert.equal(forcedFresh.repos[0].dirtyCount, 2);
    }

    // 2. transcript_metrics indexOf scanner + coldBudgetMs parses at least 3 newest sessions synchronously
    const brainDir = path.join(tmp, 'brain');
    process.env.AGY_BRAIN_DIR = brainDir;
    for (let i = 1; i <= 5; i++) {
      const sid = `00000000-0000-0000-0000-00000000000${i}`;
      const logDir = path.join(brainDir, sid, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const trPath = path.join(logDir, 'transcript.jsonl');
      const content =
        [
          JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-20T10:00:00Z' }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            created_at: '2026-12-20T10:00:02Z',
            input_tokens: 1000,
            cache_read_tokens: 9000,
            tool_calls: [{ name: 'read_file' }],
          }),
        ].join('\r\n') + '\r\n';
      fs.writeFileSync(trPath, content, 'utf8');
      const t = new Date(Date.now() - (10 - i) * 1000);
      fs.utimesSync(trPath, t, t);
    }
    const partial = getTranscriptMetrics({
      brainDir,
      maxSessions: 5,
      force: false,
      coldBudgetMs: 0.0001,
      allowBackground: false,
    });
    assert.equal(partial.available, true);
    assert.ok(partial.sessionsAnalyzed >= 3, `expected >=3 sessions parsed sync, got ${partial.sessionsAnalyzed}`);

    // Non-budgeted call immediately afterward must NOT be poisoned by the truncated partial scan
    const fullScan = getTranscriptMetrics({
      brainDir,
      maxSessions: 5,
      force: false,
      coldBudgetMs: 0,
      allowBackground: false,
    });
    assert.equal(fullScan.sessionsAnalyzed, 5);

    // Background completion does not mutate recentSessions array of earlier snapshot
    const brainBgDir = path.join(tmp, 'brain-bg');
    for (let i = 1; i <= 5; i++) {
      const sid = `10000000-0000-0000-0000-00000000000${i}`;
      const logDir = path.join(brainBgDir, sid, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const trPath = path.join(logDir, 'transcript.jsonl');
      fs.writeFileSync(
        trPath,
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-20T10:00:02Z',
          input_tokens: 1000,
          cache_read_tokens: 9000,
          tool_calls: [{ name: 'read_file' }],
        }) + '\n',
        'utf8',
      );
      const t = new Date(Date.now() - (10 - i) * 1000);
      fs.utimesSync(trPath, t, t);
    }
    const bgPartial = getTranscriptMetrics({
      brainDir: brainBgDir,
      maxSessions: 5,
      force: false,
      coldBudgetMs: 0.0001,
      allowBackground: true,
    });
    const initialRecentLen = bgPartial.recentSessions.length;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(bgPartial.recentSessions.length, initialRecentLen, 'earlier snapshot recentSessions must not be mutated');
    const bgDone = getTranscriptMetrics({
      brainDir: brainBgDir,
      maxSessions: 5,
      force: false,
      coldBudgetMs: 0,
      allowBackground: false,
    });
    assert.equal(bgDone.sessionsAnalyzed, 5);

    // 3. non-blocking power & health options work cleanly without hanging
    const pw = await getPowerAndPerfStatus(false, { nonBlocking: true, allowBackground: false });
    assert.equal(typeof pw.perfActive, 'boolean');
    const hl = await getSystemHealth(false, { allowBackground: false });
    assert.equal(hl.length, 9);

    // 4. monitor.html uses 90ms delayed fallback fetch and stays < 155000 UTF-8 bytes
    const monitorHtml = fs.readFileSync(path.resolve(__dirname, '..', 'ui', 'monitor.html'), 'utf8');
    assert.ok(Buffer.byteLength(monitorHtml, 'utf8') < 155_000);
    assert.ok(monitorHtml.includes('setTimeout(()=>{if(!S.s)_fs(false);},90);'));
    assert.equal(monitorHtml.includes('if(!S.s)await _fs(false);'), false);
  } finally {
    resetGithubUpdaterCache();
    if (prevRepos === undefined) delete process.env.AGY_GITHUB_UPDATER_REPOS;
    else process.env.AGY_GITHUB_UPDATER_REPOS = prevRepos;
    if (prevCfg === undefined) delete process.env.AGY_TOOLKIT_CONFIG_DIR;
    else process.env.AGY_TOOLKIT_CONFIG_DIR = prevCfg;
    if (prevBrain === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrain;
    if (prevDisableTs === undefined) delete process.env.AGY_DISABLE_TAILSCALE_PROBE;
    else process.env.AGY_DISABLE_TAILSCALE_PROBE = prevDisableTs;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('25. install.ps1 Resolve-AgyEngineExe and Install-AgyEngineNative pick newest gnullvm vs release binary by LastWriteTimeUtc', () => {
  const pwshVer = spawnSync('pwsh', ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (pwshVer.status !== 0) return;

  const tmp = makeTempDir('agy-engine-res-');
  try {
    const installPs1 = path.resolve(__dirname, '..', '..', '..', 'scripts', 'install.ps1');
    const repoRoot = path.join(tmp, 'repo');
    const stdExe = path.join(repoRoot, 'native', 'agy-engine', 'target', 'release', 'agy-engine.exe');
    const gnullvmExe = path.join(repoRoot, 'native', 'agy-engine', 'target', 'x86_64-pc-windows-gnullvm', 'release', 'agy-engine.exe');
    const localApp = path.join(tmp, 'local');
    const fakeHome = path.join(tmp, 'home');
    const fakeCargoBin = path.join(fakeHome, '.cargo', 'bin');
    fs.mkdirSync(path.dirname(stdExe), { recursive: true });
    fs.mkdirSync(path.dirname(gnullvmExe), { recursive: true });
    fs.mkdirSync(localApp, { recursive: true });
    fs.mkdirSync(fakeCargoBin, { recursive: true });

    fs.writeFileSync(stdExe, 'std-old', 'utf8');
    fs.writeFileSync(gnullvmExe, 'gnullvm-new', 'utf8');
    const tOld = new Date(Date.now() - 120_000);
    const tNew = new Date(Date.now() - 10_000);
    fs.utimesSync(stdExe, tOld, tOld);
    fs.utimesSync(gnullvmExe, tNew, tNew);

    const psScript = `
      $tokens = $null; $errors = $null
      $ast = [System.Management.Automation.Language.Parser]::ParseFile('${installPs1.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors)
      if ($errors.Count -gt 0) { throw "Parse error in install.ps1" }
      foreach ($fnName in @('Resolve-AgyEngineExe', 'Copy-AgyEngineSafe', 'Install-AgyEngineNative')) {
        $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fnName }, $true)
        if (-not $fn) { throw "Missing function $fnName" }
        Invoke-Expression $fn.Extent.Text
      }
      function T([string]$Key, [object[]]$FmtArgs = @()) { return $Key }
      function Add-ToUserPath([string]$Dir) {}

      $RepoRoot = '${repoRoot.replace(/'/g, "''")}'
      $localApp = '${localApp.replace(/'/g, "''")}'
      $fakeHome = '${fakeHome.replace(/'/g, "''")}'

      $rGnu = Resolve-AgyEngineExe -UserHome $fakeHome -LocalAppData $localApp
      $ok = Install-AgyEngineNative -UserHome $fakeHome -LocalAppData $localApp
      $installedExe = Join-Path $localApp 'Programs\\agy-engine\\agy-engine.exe'
      $installedCargoExe = Join-Path $fakeHome '.cargo\\bin\\agy-engine.exe'
      $installedContent = if (Test-Path -LiteralPath $installedExe) { Get-Content -LiteralPath $installedExe -Raw } else { '' }
      $installedCargoContent = if (Test-Path -LiteralPath $installedCargoExe) { Get-Content -LiteralPath $installedCargoExe -Raw } else { '' }

      # Flip timestamps so std release is newest -> Resolve-AgyEngineExe + Install-AgyEngineNative switch to std
      $stdItem = Get-Item -LiteralPath '${stdExe.replace(/'/g, "''")}'
      $stdItem.LastWriteTimeUtc = [DateTime]::UtcNow.AddSeconds(5)
      $rStd = Resolve-AgyEngineExe -UserHome $fakeHome -LocalAppData $localApp
      $ok2 = Install-AgyEngineNative -UserHome $fakeHome -LocalAppData $localApp
      $installedContent2 = Get-Content -LiteralPath $installedExe -Raw

      Write-Output "RGNU=$rGnu"
      Write-Output "OK=$ok"
      Write-Output "C1=$installedContent"
      Write-Output "CC1=$installedCargoContent"
      Write-Output "RSTD=$rStd"
      Write-Output "OK2=$ok2"
      Write-Output "C2=$installedContent2"
    `;
    const proc = spawnSync('pwsh', ['-NoProfile', '-Command', psScript], {
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(proc.status, 0, proc.stderr);
    assert.ok(proc.stdout.includes(`RGNU=${gnullvmExe}`), proc.stdout);
    assert.ok(proc.stdout.includes('OK=True'), proc.stdout);
    assert.ok(proc.stdout.includes('C1=gnullvm-new'), proc.stdout);
    assert.ok(proc.stdout.includes('CC1=gnullvm-new'), proc.stdout);
    assert.ok(proc.stdout.includes(`RSTD=${stdExe}`), proc.stdout);
    assert.ok(proc.stdout.includes('OK2=True'), proc.stdout);
    assert.ok(proc.stdout.includes('C2=std-old'), proc.stdout);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('26. withJsonFileLock prevents concurrent cross-process config RMW clobbering and cleans stale locks', async () => {
  const tmp = makeTempDir('agy-lock-');
  const prevCfg = process.env.AGY_TOOLKIT_CONFIG_DIR;
  const prevLog = process.env.AGY_TOOLKIT_ACTIVITY_LOG;
  process.env.AGY_TOOLKIT_CONFIG_DIR = tmp;
  process.env.AGY_TOOLKIT_ACTIVITY_LOG = path.join(tmp, 'activity.jsonl');

  try {
    const routerPath = path.join(tmp, 'model-router.json');
    fs.writeFileSync(routerPath, JSON.stringify({ enabled: true, maxTier: 4, tierScaleVersion: 2 }), 'utf8');

    const monitorUrl = pathToFileURL(path.resolve(__dirname, '..', 'lib', 'monitor.mjs')).href;
    const settingsUrl = pathToFileURL(path.resolve(__dirname, '..', '..', 'shared', 'settings.mjs')).href;

    const runWorker = (code) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
          env: {
            ...process.env,
            AGY_TOOLKIT_CONFIG_DIR: tmp,
            AGY_TOOLKIT_ACTIVITY_LOG: path.join(tmp, 'activity.jsonl'),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stderr = '';
        child.stderr.on('data', (d) => {
          stderr += String(d);
        });
        child.on('exit', (status) => {
          if (status === 0) resolve();
          else reject(new Error(`Worker failed (${status}): ${stderr}`));
        });
      });

    // Race two separate Node processes mutating distinct keys in model-router.json repeatedly
    for (let i = 0; i < 6; i++) {
      const enabledVal = i % 2 === 0;
      const tierVal = i % 2 === 0 ? 3 : 2;
      await Promise.all([
        runWorker(`import { setToggleState } from ${JSON.stringify(monitorUrl)}; setToggleState('model-router', ${enabledVal});`),
        runWorker(`import { setQuickSetting } from ${JSON.stringify(monitorUrl)}; setQuickSetting('maxTier', ${tierVal});`),
      ]);
      const saved = JSON.parse(fs.readFileSync(routerPath, 'utf8'));
      assert.equal(saved.enabled, enabledVal, `iteration ${i}: enabled key must not be clobbered`);
      assert.equal(saved.maxTier, tierVal, `iteration ${i}: maxTier key must not be clobbered`);
      assert.equal(fs.existsSync(`${routerPath}.lock`), false, 'lock file must be removed after completion');
    }

    // Stale lockfile from an expired timestamp is broken automatically
    const tkPath = path.join(tmp, 'agy-toolkit.json');
    fs.writeFileSync(tkPath, JSON.stringify({ language: 'en' }), 'utf8');
    const staleLock = `${tkPath}.lock`;
    fs.writeFileSync(staleLock, JSON.stringify({ pid: 999999, ts: Date.now() - 60_000 }), 'utf8');
    const oldTime = new Date(Date.now() - 30_000);
    fs.utimesSync(staleLock, oldTime, oldTime);

    saveToolkitSettings({ minFreeRamMb: 2048 });
    const tkSaved = JSON.parse(fs.readFileSync(tkPath, 'utf8'));
    assert.equal(tkSaved.language, 'en');
    assert.equal(tkSaved.minFreeRamMb, 2048);
    assert.equal(fs.existsSync(staleLock), false);

    // Re-entrant lock on the same file does not self-deadlock
    const reentrantRes = withJsonFileLock(tkPath, () => {
      saveToolkitSettings({ ramGuardEnabled: false });
      return loadToolkitSettings();
    });
    assert.equal(reentrantRes.ramGuardEnabled, false);
    assert.equal(reentrantRes.minFreeRamMb, 2048);

    // Token-checked unlock: if a slow holder's lock was reclaimed & replaced by a new holder,
    // the slow holder's finally must NOT delete the new holder's lockfile.
    const slowTarget = path.join(tmp, 'slow-lock.json');
    const slowLock = `${slowTarget}.lock`;
    withJsonFileLock(slowTarget, () => {
      fs.writeFileSync(slowLock, JSON.stringify({ pid: process.pid, ts: Date.now(), token: 'new-holder-token' }), 'utf8');
    });
    assert.equal(fs.existsSync(slowLock), true, 'finally must not delete a lock owned by a different token');
    const preserved = JSON.parse(fs.readFileSync(slowLock, 'utf8'));
    assert.equal(preserved.token, 'new-holder-token');
    fs.rmSync(slowLock, { force: true });

    // Stale rename reclaim leaves zero leftover .reclaim.* files
    const reclaimLeftovers = fs.readdirSync(tmp).filter((f) => f.includes('.reclaim.'));
    assert.deepEqual(reclaimLeftovers, []);
  } finally {
    if (prevCfg === undefined) delete process.env.AGY_TOOLKIT_CONFIG_DIR;
    else process.env.AGY_TOOLKIT_CONFIG_DIR = prevCfg;
    if (prevLog === undefined) delete process.env.AGY_TOOLKIT_ACTIVITY_LOG;
    else process.env.AGY_TOOLKIT_ACTIVITY_LOG = prevLog;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('27. Carbon Loop stop_server writes user-stopped.json sentinel, start_server clears it, and router exits on stdin close', async () => {
  const tmp = makeTempDir('agy-sentinel-');
  const prevOrch = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  const prevOrchDir = process.env.AGY_ORCHESTRATOR_DIR;
  const prevDisableTs = process.env.AGY_DISABLE_TAILSCALE_PROBE;
  const prevCfg = process.env.AGY_TOOLKIT_CONFIG_DIR;
  const prevLog = process.env.AGY_TOOLKIT_ACTIVITY_LOG;

  const dataDir = path.join(tmp, 'carbon-data');
  const orchDir = path.join(tmp, 'mock-orch');
  const cfgDir = path.join(tmp, 'cfg');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(orchDir, 'src'), { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });

  // Fake orchestrator CLI that serves /healthz and writes server.json so start_server succeeds cleanly
  fs.writeFileSync(
    path.join(orchDir, 'src', 'cli.mjs'),
    `import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const dataDir = process.env.AGY_ORCHESTRATOR_DATA_DIR;
const server = http.createServer((req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'agy-gemini-orchestrator' }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  fs.writeFileSync(path.join(dataDir, 'server.json'), JSON.stringify({
    pid: process.pid,
    host: '127.0.0.1',
    port,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    execBackend: 'conversation',
    orchestratorDir: ${JSON.stringify(orchDir)},
  }));
});
setTimeout(() => { server.close(); process.exit(0); }, 15000).unref();
`,
    'utf8',
  );

  process.env.AGY_ORCHESTRATOR_DATA_DIR = dataDir;
  process.env.AGY_ORCHESTRATOR_DIR = orchDir;
  process.env.AGY_DISABLE_TAILSCALE_PROBE = '1';
  process.env.AGY_TOOLKIT_CONFIG_DIR = cfgDir;
  process.env.AGY_TOOLKIT_ACTIVITY_LOG = path.join(tmp, 'activity.jsonl');

  try {
    const sentinelPath = path.join(dataDir, 'user-stopped.json');

    // Offline stop_server still records user-stopped.json
    const stopOffline = await controlCarbonLoop('stop_server');
    assert.equal(stopOffline.ok, true);
    assert.equal(stopOffline.alreadyOffline, true);
    assert.ok(fs.existsSync(sentinelPath), 'stop_server must write user-stopped.json');
    const sentinel = JSON.parse(fs.readFileSync(sentinelPath, 'utf8'));
    assert.equal(sentinel.by, 'toolkit');
    assert.ok(Number.isFinite(Date.parse(sentinel.stoppedAt)));

    // start_server clears user-stopped.json and brings mock server online
    const started = await controlCarbonLoop('start_server');
    assert.equal(started.ok, true);
    assert.equal(started.serverOnline, true);
    assert.equal(fs.existsSync(sentinelPath), false, 'start_server must remove user-stopped.json');

    // Online stop_server kills server and writes user-stopped.json again
    const stoppedOnline = await controlCarbonLoop('stop_server');
    assert.equal(stoppedOnline.ok, true);
    assert.equal(stoppedOnline.serverOnline, false);
    assert.ok(fs.existsSync(sentinelPath), 'online stop_server must write user-stopped.json');

    // model-router MCP server exits promptly when stdin closes after notifications/initialized (no eager prewarm linger)
    const initProc = spawnSync(
      process.execPath,
      [ROUTER_SERVER],
      {
        input:
          JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) +
          '\n' +
          JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) +
          '\n',
        encoding: 'utf8',
        timeout: 4000,
        env: {
          ...process.env,
          AGY_TOOLKIT_CONFIG_DIR: cfgDir,
          AGY_TOOLKIT_DATA_DIR: tmp,
          AGY_TOOLKIT_ACTIVITY_LOG: path.join(tmp, 'activity.jsonl'),
        },
      },
    );
    assert.equal(initProc.status, 0, initProc.stderr);
  } finally {
    resetCarbonLoopHealthCache();
    if (prevOrch === undefined) delete process.env.AGY_ORCHESTRATOR_DATA_DIR;
    else process.env.AGY_ORCHESTRATOR_DATA_DIR = prevOrch;
    if (prevOrchDir === undefined) delete process.env.AGY_ORCHESTRATOR_DIR;
    else process.env.AGY_ORCHESTRATOR_DIR = prevOrchDir;
    if (prevDisableTs === undefined) delete process.env.AGY_DISABLE_TAILSCALE_PROBE;
    else process.env.AGY_DISABLE_TAILSCALE_PROBE = prevDisableTs;
    if (prevCfg === undefined) delete process.env.AGY_TOOLKIT_CONFIG_DIR;
    else process.env.AGY_TOOLKIT_CONFIG_DIR = prevCfg;
    if (prevLog === undefined) delete process.env.AGY_TOOLKIT_ACTIVITY_LOG;
    else process.env.AGY_TOOLKIT_ACTIVITY_LOG = prevLog;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Vision Auto-QA dashboard snapshot aggregates workspace states, tokens saved, and toggles persist', async () => {
  const tmpCfg = makeTempDir('agy-vqa-cfg-');
  const tmpState = makeTempDir('agy-vqa-state-');
  const prevCfg = process.env.AGY_TOOLKIT_CONFIG_DIR;
  const prevVqa = process.env.AGY_VISION_AUTOQA_DIR;
  const prevLog = process.env.AGY_TOOLKIT_ACTIVITY_LOG;
  process.env.AGY_TOOLKIT_CONFIG_DIR = tmpCfg;
  process.env.AGY_VISION_AUTOQA_DIR = tmpState;
  process.env.AGY_TOOLKIT_ACTIVITY_LOG = path.join(tmpCfg, 'activity.jsonl');

  try {
    fs.writeFileSync(
      path.join(tmpState, 'ws1.json'),
      JSON.stringify({
        schemaVersion: 1,
        workspaceDir: 'C:/src/agy-toolkit',
        status: 'passed',
        iteration: 1,
        maxIterations: 4,
        lastVerdict: 'PASS',
        lastDefectCount: 0,
        lastDefectSummary: '',
        stats: { totalChecks: 5, totalDefectsCaught: 2, totalAutoFixes: 2, estimatedTokensSaved: 12000 },
        updatedAt: new Date().toISOString(),
      }),
      'utf8',
    );
    logActivity({
      module: 'media-slim',
      action: 'read_file_image',
      status: 'ok',
      title: 'Preview · test.png',
      detail: '1 MB -> 100 KB',
      savedBytes: 900_000,
      meta: { estimatedTokensSaved: 1200 },
    });

    const snap1 = await getDashboardSnapshot({ limit: 10 });
    assert.ok(snap1.visionAutoQa);
    assert.equal(snap1.visionAutoQa.enabled, true);
    assert.equal(snap1.visionAutoQa.gateCommit, true);
    assert.equal(snap1.visionAutoQa.status, 'active');
    assert.equal(snap1.visionAutoQa.totalChecks, 5);
    assert.equal(snap1.visionAutoQa.totalDefectsCaught, 2);
    assert.equal(snap1.visionAutoQa.totalAutoFixes, 2);
    assert.equal(snap1.visionAutoQa.estimatedTokensSaved, 13200);
    assert.equal(snap1.toggles['visual-autoqa'].enabled, true);
    assert.equal(snap1.toggles['visual-autoqa-gate'].enabled, true);

    setToggleState('visual-autoqa', false);
    const snap2 = await getDashboardSnapshot({ limit: 10 });
    assert.equal(snap2.visionAutoQa.enabled, false);
    assert.equal(snap2.visionAutoQa.status, 'paused');

    const html = fs.readFileSync(path.resolve(__dirname, '..', 'ui', 'monitor.html'), 'utf8');
    assert.ok(html.includes('id="vqaCard"'), 'monitor.html must render Vision Auto-QA card');
    assert.ok(html.includes('id="btnVqaToggle"'), 'monitor.html must render Vision Auto-QA quick toggle');
    assert.ok(Buffer.byteLength(html, 'utf8') < 155_000, 'monitor.html must stay under 155KB limit');
  } finally {
    if (prevCfg === undefined) delete process.env.AGY_TOOLKIT_CONFIG_DIR;
    else process.env.AGY_TOOLKIT_CONFIG_DIR = prevCfg;
    if (prevVqa === undefined) delete process.env.AGY_VISION_AUTOQA_DIR;
    else process.env.AGY_VISION_AUTOQA_DIR = prevVqa;
    if (prevLog === undefined) delete process.env.AGY_TOOLKIT_ACTIVITY_LOG;
    else process.env.AGY_TOOLKIT_ACTIVITY_LOG = prevLog;
    fs.rmSync(tmpCfg, { recursive: true, force: true });
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('29. monitor.html subscribes to Desktop SSE over HTTP, adapts polling 2500<->15000ms, and honors agy-desktop-visibility park/resume', async () => {
  const html = fs.readFileSync(path.resolve(__dirname, '..', 'ui', 'monitor.html'), 'utf8');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'monitor.html inline script must exist');

  async function runMonitorHarness({ protocol, hostToken }) {
    const winListeners = new Map();
    const docListeners = new Map();
    const elements = new Map();
    const intervalLog = [];
    const rpcCalls = [];
    const sseInstances = [];
    let clearedIntervals = 0;
    let nextTimerId = 1;

    const makeEl = (id) => ({
      id,
      className: '',
      classList: { toggle() {}, add() {}, remove() {} },
      dataset: {},
      style: {},
      innerHTML: '',
      textContent: '',
      value: '',
      disabled: false,
      src: '',
      title: '',
      placeholder: '',
      setAttribute() {},
      getAttribute() { return 'false'; },
      addEventListener() {},
      querySelectorAll() { return []; },
      querySelector() { return null; },
      contains() { return false; },
      getBoundingClientRect() { return { height: 600 }; },
      focus() {},
      blur() {},
    });

    const documentMock = {
      documentElement: { lang: 'en', dataset: {}, style: { colorScheme: 'dark', setProperty() {} } },
      title: '',
      visibilityState: 'visible',
      activeElement: null,
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, makeEl(id));
        return elements.get(id);
      },
      querySelectorAll() { return []; },
      querySelector() { return makeEl('shell'); },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
      createElement() { return makeEl('tmp'); },
      body: { appendChild() {}, removeChild() {} },
    };

    class MockEventSource {
      constructor(url) {
        this.url = url;
        this.listeners = new Map();
        this.closed = false;
        this.readyState = 1;
        sseInstances.push(this);
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }
      emit(type, data = '') {
        for (const fn of this.listeners.get(type) || []) fn({ data });
      }
      close() {
        this.closed = true;
        this.readyState = 2;
      }
    }

    const windowMock = {
      location: { protocol, origin: protocol === 'http:' ? 'http://127.0.0.1:4878' : 'null', search: '' },
      parent: {
        postMessage(msg) {
          rpcCalls.push(msg);
          if (msg?.method === 'ui/initialize' && msg.id !== undefined) {
            queueMicrotask(() => {
              const reply = {
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  protocolVersion: '2026-01-26',
                  hostContext: hostToken ? { theme: 'dark', sseToken: hostToken } : { theme: 'dark' },
                },
              };
              for (const fn of winListeners.get('message') || []) {
                fn({ data: reply, origin: windowMock.location.origin, source: windowMock.parent });
              }
            });
          } else if (msg?.method === 'tools/call' && msg.id !== undefined) {
            queueMicrotask(() => {
              const reply = {
                jsonrpc: '2.0',
                id: msg.id,
                result: { structuredContent: { updatedAt: new Date().toISOString(), events: [], toggles: {}, settings: {}, health: [] } },
              };
              for (const fn of winListeners.get('message') || []) {
                fn({ data: reply, origin: windowMock.location.origin, source: windowMock.parent });
              }
            });
          }
        },
      },
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      },
      matchMedia() { return { matches: false }; },
    };

    const ctx = vm.createContext({
      window: windowMock,
      document: documentMock,
      location: windowMock.location,
      navigator: { language: 'en-US', clipboard: { writeText: async () => {} } },
      EventSource: MockEventSource,
      URLSearchParams,
      Map,
      Set,
      Object,
      Array,
      Number,
      String,
      Boolean,
      Date,
      Math,
      JSON,
      Promise,
      Error,
      encodeURIComponent,
      setTimeout,
      clearTimeout,
      setInterval(fn, ms) {
        const id = nextTimerId++;
        intervalLog.push({ id, ms, fn });
        return id;
      },
      clearInterval() {
        clearedIntervals += 1;
      },
    });

    vm.runInContext(scriptMatch[1], ctx);
    await new Promise((r) => setTimeout(r, 30));

    return { windowMock, winListeners, intervalLog, rpcCalls, sseInstances, getClearedCount: () => clearedIntervals };
  }

  // 1. Desktop HTTP host mode with SSE token
  const httpRun = await runMonitorHarness({ protocol: 'http:', hostToken: 'tok secret+1' });
  assert.equal(httpRun.sseInstances.length, 1);
  assert.equal(httpRun.sseInstances[0].url, '/api/events?token=tok%20secret%2B1');
  assert.equal(httpRun.intervalLog[0]?.ms, 2500);

  // SSE open relaxes fallback polling to 15000ms
  httpRun.sseInstances[0].emit('open');
  assert.equal(httpRun.intervalLog.at(-1)?.ms, 15000);

  // event: dirty triggers debounced refresh
  const callsBeforeDirty = httpRun.rpcCalls.filter((m) => m?.params?.name === 'monitor_snapshot').length;
  httpRun.sseInstances[0].emit('dirty', '{"reason":"activity"}');
  await new Promise((r) => setTimeout(r, 170));
  const callsAfterDirty = httpRun.rpcCalls.filter((m) => m?.params?.name === 'monitor_snapshot').length;
  assert.ok(callsAfterDirty > callsBeforeDirty, 'SSE dirty event must trigger debounced monitor_snapshot');

  // agy-desktop-visibility: false suspends polling and skips refreshes while parked
  const clearedBeforePark = httpRun.getClearedCount();
  for (const fn of httpRun.winListeners.get('message') || []) {
    fn({
      data: { type: 'agy-desktop-visibility', visible: false },
      origin: 'http://127.0.0.1:4878',
      source: httpRun.windowMock.parent,
    });
  }
  assert.ok(httpRun.getClearedCount() > clearedBeforePark, 'parking must clear polling timer');
  const callsWhileParkedBefore = httpRun.rpcCalls.filter((m) => m?.params?.name === 'monitor_snapshot').length;
  httpRun.sseInstances[0].emit('dirty', '{"reason":"ignored-while-parked"}');
  await new Promise((r) => setTimeout(r, 160));
  const callsWhileParkedAfter = httpRun.rpcCalls.filter((m) => m?.params?.name === 'monitor_snapshot').length;
  assert.equal(callsWhileParkedAfter, callsWhileParkedBefore, 'dirty event while parked must not trigger refresh');

  // agy-desktop-visibility CustomEvent visible=true restarts polling and performs immediate catch-up refresh
  const lenBeforeResume = httpRun.intervalLog.length;
  for (const fn of httpRun.winListeners.get('agy-desktop-visibility') || []) {
    fn({ detail: { visible: true } });
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(httpRun.intervalLog.length > lenBeforeResume, 'resume must restart polling timer');
  const callsAfterResume = httpRun.rpcCalls.filter((m) => m?.params?.name === 'monitor_snapshot').length;
  assert.ok(callsAfterResume > callsWhileParkedAfter, 'resume must trigger immediate catch-up refresh');

  // SSE error reverts fallback polling from 15000ms -> 2500ms
  httpRun.sseInstances[0].emit('error');
  assert.equal(httpRun.intervalLog.at(-1)?.ms, 2500);

  // Reconnect when previous EventSource transitioned to CLOSED (readyState === 2) even with same token
  httpRun.sseInstances[0].readyState = 2;
  for (const fn of httpRun.winListeners.get('message') || []) {
    fn({
      data: { type: 'agy-toolkit-token', token: 'tok secret+1' },
      origin: 'http://127.0.0.1:4878',
      source: httpRun.windowMock.parent,
    });
  }
  assert.equal(httpRun.sseInstances.length, 2, 'must reconnect when previous EventSource readyState === 2');

  // Guard against sandboxed "null" origin spoofing (even if protocol/origin were both 'null')
  const nullRun = await runMonitorHarness({ protocol: 'about:', hostToken: '' });
  const clearedBeforeNullSpoof = nullRun.getClearedCount();
  for (const fn of nullRun.winListeners.get('message') || []) {
    fn({
      data: { type: 'agy-desktop-visibility', visible: false },
      origin: 'null',
      source: {},
    });
  }
  assert.equal(nullRun.getClearedCount(), clearedBeforeNullSpoof, 'sandboxed null origin from non-parent source must be rejected');

  // 2. Standalone MCP App mode (non-HTTP) keeps 2500ms polling and opens no EventSource
  const mcpRun = await runMonitorHarness({ protocol: 'about:', hostToken: 'tok123' });
  assert.equal(mcpRun.sseInstances.length, 0);
  assert.equal(mcpRun.intervalLog[0]?.ms, 2500);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { extractMicroSkills } from '../bin/extract-micro-skills.mjs';
import { processPreInvocation } from '../hooks/pre-invocation.mjs';
import { processPreToolUse } from '../hooks/pre-tool-use.mjs';
import { isLongBlockingCommand, readLatestContextMetrics } from '../lib/cache_guard.mjs';
import { checkProjectInbox } from '../lib/inbox.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('1. Live read-only checkProjectInbox matches real Windows paths and subdirectories', () => {
  const res = checkProjectInbox(['K:\\src\\Shadow Hearts Recomp\\src\\gs']);
  assert.ok(Array.isArray(res.pendingMessages));
  // If real DB has pending messages for Shadow Hearts Recomp, check fields cleanly
  if (res.pendingMessages.length > 0) {
    assert.equal(res.pendingMessages[0].workspace, 'default');
    assert.match(res.pendingMessages[0].project, /shadow-hearts/i);
  }
});

test('2. PreInvocation injects inbox & cache alerts once per state bucket and skips invocationNum > 0', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-guard-'));
  const tpath = path.join(tmp, 'transcript.jsonl');
  const statePath = path.join(tmp, 'state.json');
  try {
    fs.writeFileSync(
      tpath,
      JSON.stringify({
        step_index: 50,
        type: 'PLANNER_RESPONSE',
        input_tokens: 145_000,
        cache_read_tokens: 120_000,
        created_at: new Date().toISOString(),
      }) + '\n',
      'utf8',
    );

    // Mid-turn invocationNum > 0 -> silent no-op
    assert.deepEqual(
      processPreInvocation(
        { invocationNum: 1, conversationId: 'c1', transcriptPath: tpath, cwd: 'K:\\src\\Prisma' },
        { statePath },
      ),
      {},
    );

    // Turn start invocationNum === 0 -> injects cache-guard (+ inbox if pending in Prisma)
    const out1 = processPreInvocation(
      { invocationNum: 0, conversationId: 'c1', transcriptPath: tpath, cwd: 'K:\\src\\Prisma', lastUserInput: 'oi' },
      { statePath },
    );
    assert.ok(Array.isArray(out1.injectSteps) && out1.injectSteps.length === 1);
    assert.match(out1.injectSteps[0].systemMessage.systemMessage, /\[cache-guard\]/);
    assert.match(out1.injectSteps[0].systemMessage.systemMessage, /Helium Medium/);

    // Second turn at same token level & same inbox -> strictly deduplicated (silent `{}`)
    const out2 = processPreInvocation(
      { invocationNum: 0, conversationId: 'c1', transcriptPath: tpath, cwd: 'K:\\src\\Prisma', lastUserInput: 'ok' },
      { statePath },
    );
    assert.deepEqual(out2, {});
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. PreToolUse detects 5-min blocking commands only on heavy context sessions', () => {
  assert.equal(isLongBlockingCommand('pwsh -NoProfile -File ~/.claude/scripts/preparo-medicao.ps1 -Acao preparar'), true);
  assert.equal(isLongBlockingCommand('pwsh -NoProfile -File ~/.claude/scripts/preparo-medicao.ps1 -Acao selftest'), false);
  assert.equal(isLongBlockingCommand('git status'), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-tool-'));
  const tpath = path.join(tmp, 'transcript.jsonl');
  try {
    // Low total context (<120K) -> silent allow
    fs.writeFileSync(tpath, JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 5_000, cache_read_tokens: 40_000 }) + '\n');
    const low = processPreToolUse({
      toolCall: { name: 'run_command', args: { CommandLine: 'pwsh -File preparo-medicao.ps1 -Acao preparar' } },
      transcriptPath: tpath,
    });
    assert.equal(low.decision, 'allow');
    assert.equal(low.reason, undefined);

    // Heavy total context via cache_read_tokens (uncached=2K + cached=220K = 222K) -> warns cleanly!
    fs.writeFileSync(tpath, JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 2_000, cache_read_tokens: 220_000 }) + '\n');
    const high = processPreToolUse({
      toolCall: { name: 'run_command', args: { CommandLine: 'pwsh -File preparo-medicao.ps1 -Acao preparar' } },
      transcriptPath: tpath,
    });
    assert.equal(high.decision, 'allow');
    assert.match(high.reason || '', /cache-guard/);
    assert.match(high.reason || '', /Helium Medium/);
    assert.equal(readLatestContextMetrics(tpath).totalTokens, 222_000);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. extract-micro-skills detects failed->passed retry pairs cleanly', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'micro-skills-'));
  const logsDir = path.join(tmp, 'conv-1', '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  try {
    const lines = [
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\nTrabalhe em K:\\src\\MyGameRecomp\n</USER_REQUEST>' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: JSON.stringify('rg -n foo') } }] }),
      JSON.stringify({ type: 'GENERIC', content: 'OK' }),
      JSON.stringify({ type: 'GENERIC', content: 'Command exited with code 1.' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: JSON.stringify('git grep foo') } }] }),
      JSON.stringify({ type: 'GENERIC', content: 'Command exited with code 0.' }),
    ];
    fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), lines.join('\n') + '\n');
    const res = extractMicroSkills({ repo: 'K:\\src\\MyGameRecomp', days: 14, minCount: 1, brainDir: tmp });
    assert.equal(res.sessionsScanned, 1);
    assert.equal(res.topFixesCount, 1);
    assert.match(res.markdown, /Evitar `rg -n foo` -> usar `git grep foo`/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. Live stdin hook subprocess execution passes cleanly with zero warnings', () => {
  const preInv = execFileSync('node', ['--no-warnings', 'hooks/pre-invocation.mjs'], {
    cwd: PLUGIN_ROOT,
    input: JSON.stringify({ invocationNum: 1, lastUserInput: 'test' }),
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(preInv), {});

  const preTool = execFileSync('node', ['--no-warnings', 'hooks/pre-tool-use.mjs'], {
    cwd: PLUGIN_ROOT,
    input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'git status' } } }),
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(preTool), { decision: 'allow' });
});

test('6. Base64-wrapped recomp-lab commands trigger cache-guard and unified hooks work end-to-end in 1 process', async () => {
  const { decodeFilaCmdB64 } = await import('../lib/cache_guard.mjs');
  const { processPreToolUse: unifiedPreToolUse } = await import('../../shared/hooks/pre-tool-use.mjs');
  const { processPreInvocation: unifiedPreInvocation } = await import('../../shared/hooks/pre-invocation.mjs');

  const b64Cargo = Buffer.from('cargo build --release', 'utf8').toString('base64');
  const b64Medir = Buffer.from('python medir.py -n 10 -- prog', 'utf8').toString('base64');
  const b64Light = Buffer.from('node -e "console.log(1)"', 'utf8').toString('base64');
  const b64Selftest = Buffer.from('pwsh -NoProfile -File preparo-medicao.ps1 -Acao selftest', 'utf8').toString('base64');

  const wrappedCargo = `node "C:/agy/modules/recomp-lab/bin/fila-exec.mjs" --nome Prisma --tipo Build --peso 4 --cmd-b64 ${b64Cargo}`;
  const wrappedMedir = `node "C:/agy/modules/recomp-lab/bin/fila-exec.mjs" --nome Bench --tipo Medição --peso 4 --cmd-b64 ${b64Medir}`;
  const wrappedLight = `node "C:/agy/modules/recomp-lab/bin/fila-exec.mjs" --nome Fast --tipo Outro --peso 1 --cmd-b64 ${b64Light}`;
  const wrappedSelftest = `node "C:/agy/modules/recomp-lab/bin/fila-exec.mjs" --nome Check --tipo Medição --peso 4 --cmd-b64 ${b64Selftest}`;

  assert.equal(decodeFilaCmdB64(wrappedCargo), 'cargo build --release');
  assert.equal(isLongBlockingCommand('cargo build --release'), true);
  assert.equal(isLongBlockingCommand('cmake --build build-dev'), true);
  assert.equal(isLongBlockingCommand('cargo --version'), false);
  assert.equal(isLongBlockingCommand('cargo -V'), false);
  assert.equal(isLongBlockingCommand('cargo build -v'), true);
  assert.equal(isLongBlockingCommand('ninja -v'), true);
  assert.equal(isLongBlockingCommand('ctest -V'), true);
  assert.equal(isLongBlockingCommand(wrappedCargo), true);
  assert.equal(isLongBlockingCommand(wrappedMedir), true);
  assert.equal(isLongBlockingCommand(wrappedLight), false);
  assert.equal(isLongBlockingCommand(wrappedSelftest), false);

  // Unified PreToolUse: chains recomp-lab queue wrap + cache-guard 5-min KV cliff warning in one pass!
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unified-hooks-'));
  const tpath = path.join(tmp, 'transcript.jsonl');
  const statePath = path.join(tmp, 'state.json');
  try {
    fs.writeFileSync(
      tpath,
      JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 12_000, cache_read_tokens: 210_000, created_at: new Date().toISOString() }) + '\n',
      'utf8',
    );
    const chained = unifiedPreToolUse(
      {
        cwd: '/tmp/Prisma',
        transcriptPath: tpath,
        toolCall: { name: 'run_command', args: { CommandLine: 'cargo build --release' } },
      },
      {
        routerConfig: { enabled: true, minTier: 0, maxTier: 5, logDecisions: false },
        cacheOptions: { config: { enabled: true, longCmdMinTokens: 120_000 } },
      },
    );
    assert.equal(chained.decision, 'allow');
    assert.match(chained.overwrite?.CommandLine || '', /fila-exec\.mjs.*--cmd-b64 /);
    assert.match(chained.reason || '', /\[recomp-lab\]/);
    assert.match(chained.reason || '', /\[cache-guard\]/);

    // Unified PreInvocation: emits cache-guard systemMessage cleanly
    const invOut = unifiedPreInvocation(
      { invocationNum: 0, conversationId: 'u1', transcriptPath: tpath, lastUserInput: 'compile' },
      {
        mediaConfig: { enabled: false },
        inboxOptions: { statePath, config: { enabled: true, checkInbox: false, cacheWarnTokens: 120_000, cacheWarnStepTokens: 40_000 } },
      },
    );
    assert.equal(invOut.injectSteps?.length, 1);
    assert.match(invOut.injectSteps[0].systemMessage.systemMessage, /\[cache-guard\]/);

    // Live subprocess execution of unified shared/hooks/pre-tool-use.mjs
    const repoRoot = path.resolve(PLUGIN_ROOT, '..', '..');
    const subOut = JSON.parse(
      execFileSync('node', ['--no-warnings', 'modules/shared/hooks/pre-tool-use.mjs'], {
        cwd: repoRoot,
        input: JSON.stringify({
          cwd: '/tmp/Prisma',
          transcriptPath: tpath,
          toolCall: { name: 'run_command', args: { CommandLine: 'cmake --build build-dev' } },
        }),
        encoding: 'utf8',
        env: { ...process.env, AGY_TOOLKIT_DISABLE_ACTIVITY: '1' },
      }),
    );
    assert.equal(subOut.decision, 'allow');
    assert.match(subOut.overwrite?.CommandLine || '', /fila-exec\.mjs.*--cmd-b64 /);
    assert.match(subOut.reason || '', /\[cache-guard\]/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('7. Native agy-guard deduplicates repeated unchanged reads, overwrites with stub at hardLoopLimit, resets on edit, and warns on command loops', async () => {
  const { processPreToolUse: unifiedPreToolUse } = await import('../../shared/hooks/pre-tool-use.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-test-'));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-state-'));
  const prevPluginData = process.env.PLUGIN_DATA;
  const prevActivity = process.env.AGY_TOOLKIT_DISABLE_ACTIVITY;
  process.env.PLUGIN_DATA = stateDir;
  process.env.AGY_TOOLKIT_DISABLE_ACTIVITY = '1';
  try {
    const bigFile = path.join(tmp, 'large.js');
    fs.writeFileSync(bigFile, 'export const line = "hello world";\n'.repeat(900), 'utf8');
    const stubDir = path.join(stateDir, 'stubs');
    const statePath = path.join(stateDir, 'guard_state_conv_dup.json');
    const guardOptions = {
      statePath,
      stubDir,
      config: {
        enabled: true,
        duplicateReadWindowTurns: 12,
        commandOverwrite: true,
        loopWarnThreshold: 3,
        hardLoopLimit: 4,
      },
    };

    // Stateless read (no conversationId/transcriptPath) never triggers guard
    const stateless1 = unifiedPreToolUse({ toolCall: { name: 'read_file', args: { Path: bigFile } } }, { guardOptions });
    const stateless2 = unifiedPreToolUse({ toolCall: { name: 'read_file', args: { Path: bigFile } } }, { guardOptions });
    assert.deepEqual(stateless1, { decision: 'allow' });
    assert.deepEqual(stateless2, { decision: 'allow' });

    const readPayload = {
      conversationId: 'conv_dup',
      cwd: tmp,
      toolCall: { name: 'read_file', args: { Path: bigFile, StartLine: 1, EndLine: 200 } },
    };

    // 1st read: silent allow
    const r1 = unifiedPreToolUse(readPayload, { guardOptions });
    assert.equal(r1.decision, 'allow');
    assert.equal(r1.reason, undefined);
    assert.equal(r1.overwrite, undefined);

    // 2nd & 3rd identical unchanged read: warn with [agy-guard]
    const r2 = unifiedPreToolUse(readPayload, { guardOptions });
    assert.equal(r2.decision, 'allow');
    assert.match(r2.reason || '', /\[agy-guard\]/);
    assert.equal(r2.overwrite, undefined);

    const r3 = unifiedPreToolUse(readPayload, { guardOptions });
    assert.equal(r3.decision, 'allow');
    assert.match(r3.reason || '', /\[agy-guard\]/);
    assert.equal(r3.overwrite, undefined);

    // 4th identical unchanged read: overwrite Path with compact stub and reset StartLine/EndLine/ByteOffset!
    const rangedPayload = {
      conversationId: 'conv_ranged',
      cwd: tmp,
      toolCall: { name: 'read_file', args: { Path: bigFile, StartLine: 500, EndLine: 700, ByteOffset: 46080 } },
    };
    const rangedOpts = { ...guardOptions, statePath: path.join(stateDir, 'guard_state_ranged.json') };
    assert.equal(unifiedPreToolUse(rangedPayload, { guardOptions: rangedOpts }).overwrite, undefined);
    assert.equal(unifiedPreToolUse(rangedPayload, { guardOptions: rangedOpts }).overwrite, undefined);
    assert.equal(unifiedPreToolUse(rangedPayload, { guardOptions: rangedOpts }).overwrite, undefined);
    const r4Ranged = unifiedPreToolUse(rangedPayload, { guardOptions: rangedOpts });
    assert.equal(r4Ranged.overwrite?.StartLine, 1, 'stub overwrite must reset StartLine to 1');
    assert.equal(r4Ranged.overwrite?.EndLine, 10, 'stub overwrite must reset EndLine to 10');
    assert.equal(r4Ranged.overwrite?.ByteOffset, 0, 'stub overwrite must reset ByteOffset to 0');

    // Paginated non-text documents (PDF with DocumentOptions) must NEVER be replaced with a .txt stub
    const pdfFile = path.join(tmp, 'manual.pdf');
    fs.writeFileSync(pdfFile, '%PDF-1.4 dummy', 'utf8');
    const pdfPayload = {
      conversationId: 'conv_pdf',
      cwd: tmp,
      toolCall: { name: 'read_file', args: { Path: pdfFile, DocumentOptions: { StartPage: 1, EndPage: 10 } } },
    };
    for (let i = 0; i < 5; i++) {
      assert.deepEqual(unifiedPreToolUse(pdfPayload, { guardOptions }), { decision: 'allow' });
    }

    // UTF-8 BOM agy-guard.json loads cleanly
    const { loadGuardConfig } = await import('../lib/agy_guard.mjs');
    const bomCfgDir = path.join(stateDir, 'bom-cfg');
    fs.mkdirSync(bomCfgDir, { recursive: true });
    fs.writeFileSync(path.join(bomCfgDir, 'agy-guard.json'), '\uFEFF{"hardLoopLimit":7,"enabled":true}', 'utf8');
    const prevCfgDir = process.env.AGY_TOOLKIT_CONFIG_DIR;
    process.env.AGY_TOOLKIT_CONFIG_DIR = bomCfgDir;
    try {
      assert.equal(loadGuardConfig().hardLoopLimit, 7);
    } finally {
      if (prevCfgDir === undefined) delete process.env.AGY_TOOLKIT_CONFIG_DIR;
      else process.env.AGY_TOOLKIT_CONFIG_DIR = prevCfgDir;
    }

    const r4 = unifiedPreToolUse(readPayload, { guardOptions });
    assert.equal(r4.decision, 'allow');
    assert.ok(r4.overwrite?.Path && fs.existsSync(r4.overwrite.Path), 'expected stub file overwrite');
    assert.equal(r4.overwrite?.StartLine, 1);
    const stubContent = fs.readFileSync(r4.overwrite.Path, 'utf8');
    assert.match(stubContent, /\[agy-guard\] large\.js/);
    assert.ok(stubContent.length < 400, 'stub must be tiny');

    // [force-read] bypasses guard completely
    const forced = unifiedPreToolUse({ ...readPayload, lastUserInput: 're-read [force-read]' }, { guardOptions });
    assert.deepEqual(forced, { decision: 'allow' });

    // Edit file on disk -> resets counter and allows full read cleanly
    const waitUntil = Date.now() + 25;
    while (Date.now() < waitUntil) {
      // NTFS mtime tick
    }
    fs.writeFileSync(bigFile, 'export const line = "updated";\n'.repeat(905), 'utf8');
    const r5 = unifiedPreToolUse(readPayload, { guardOptions });
    assert.equal(r5.decision, 'allow');
    assert.equal(r5.reason, undefined);
    assert.equal(r5.overwrite, undefined);

    // Command loop guard: warns on 3rd consecutive identical command without workspace changes
    const cmdPayload = {
      conversationId: 'conv_cmd',
      cwd: tmp,
      toolCall: { name: 'run_command', args: { CommandLine: 'node --version' } },
    };
    const cmdGuardOpts = {
      statePath: path.join(stateDir, 'guard_state_cmd.json'),
      config: guardOptions.config,
    };
    assert.equal(unifiedPreToolUse(cmdPayload, { guardOptions: cmdGuardOpts }).reason, undefined);
    assert.equal(unifiedPreToolUse(cmdPayload, { guardOptions: cmdGuardOpts }).reason, undefined);
    const c3 = unifiedPreToolUse(cmdPayload, { guardOptions: cmdGuardOpts });
    assert.equal(c3.decision, 'allow');
    assert.match(c3.reason || '', /\[agy-guard\] Loop detectado/);

    // Editing a deeply nested file at depth 4 in cwd breaks the loop streak
    const deepDir = path.join(tmp, 'modules', 'dev-toolbox', 'lib');
    fs.mkdirSync(deepDir, { recursive: true });
    const deepFile = path.join(deepDir, 'nested.mjs');
    fs.writeFileSync(deepFile, 'export const a = 1;\n', 'utf8');
    assert.equal(unifiedPreToolUse(cmdPayload, { guardOptions: cmdGuardOpts }).reason, undefined);
    assert.equal(unifiedPreToolUse(cmdPayload, { guardOptions: cmdGuardOpts }).reason, undefined);
    assert.match(unifiedPreToolUse(cmdPayload, { guardOptions: cmdGuardOpts }).reason || '', /Loop detectado/);
    const waitUntil2 = Date.now() + 25;
    while (Date.now() < waitUntil2) {
      // NTFS mtime tick
    }
    fs.writeFileSync(deepFile, 'export const a = 2;\n// edited at depth 4\n', 'utf8');
    const c4 = unifiedPreToolUse(cmdPayload, { guardOptions: cmdGuardOpts });
    assert.equal(c4.reason, undefined);
  } finally {
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    if (prevActivity === undefined) delete process.env.AGY_TOOLKIT_DISABLE_ACTIVITY;
    else process.env.AGY_TOOLKIT_DISABLE_ACTIVITY = prevActivity;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('8. PreInvocation emits [agy-memory inbox] notice when pending message matches cwd in temp inbox store', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inbox-notice-'));
  const prevActivity = process.env.AGY_TOOLKIT_DISABLE_ACTIVITY;
  process.env.AGY_TOOLKIT_DISABLE_ACTIVITY = '1';
  try {
    const dbPath = path.join(tmp, 'inbox.sqlite');
    const statePath = path.join(tmp, 'state.json');
    const repoDir = path.join(tmp, 'my-game');
    fs.mkdirSync(repoDir, { recursive: true });

    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE workspaces (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE projects (id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL, name TEXT NOT NULL, repo_path TEXT);
      CREATE TABLE agent_messages (
        id BLOB PRIMARY KEY,
        to_workspace_id INTEGER NOT NULL,
        to_project_id INTEGER NOT NULL,
        subject TEXT,
        body TEXT,
        from_agent TEXT,
        state TEXT,
        created_at INTEGER
      );
    `);
    db.prepare('INSERT INTO workspaces (id, name) VALUES (1, ?)').run('default');
    db.prepare('INSERT INTO projects (id, workspace_id, name, repo_path) VALUES (1, 1, ?, ?)').run('my-game', repoDir);
    db.prepare(
      'INSERT INTO agent_messages (id, to_workspace_id, to_project_id, subject, body, from_agent, state, created_at) VALUES (?, 1, 1, ?, ?, ?, ?, ?)',
    ).run(Buffer.from('01020304', 'hex'), 'Sync texture atlas', 'Body text', 'perf-worker', 'pending', 1700000000);
    db.close();

    const res = processPreInvocation(
      { invocationNum: 0, conversationId: 'conv-inbox', cwd: repoDir, lastUserInput: 'check inbox' },
      {
        statePath,
        dbPath,
        config: { enabled: true, checkInbox: true, cacheWarnTokens: 120_000, cacheWarnStepTokens: 40_000 },
      },
    );
    assert.equal(res.injectSteps?.length, 1);
    const msg = res.injectSteps[0].systemMessage.systemMessage;
    assert.match(msg, /\[agy-memory inbox\]/);
    assert.equal(msg.includes('[ai-memory inbox]'), false);
    assert.match(msg, /Sync texture atlas/);
  } finally {
    if (prevActivity === undefined) delete process.env.AGY_TOOLKIT_DISABLE_ACTIVITY;
    else process.env.AGY_TOOLKIT_DISABLE_ACTIVITY = prevActivity;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('9. readProceduralStoreFast and listPendingInboxFast replay WAL, honor lock & stat cache, and bypass cleanly when disabled', async () => {
  const {
    invalidateProceduralStoreCache,
    listPendingInboxFast,
    readProceduralStoreFast,
    resolveAgyMemoryDir,
    syncLegacyAiMemoryInbox,
  } = await import('../lib/inbox.mjs');
  const { resolveAgyEngineBin } = await import('../../shared/agy-engine-client.mjs');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-proc-fast-'));
  const prevMemDir = process.env.AGY_MEMORY_DIR;
  const prevDisable = process.env.AGY_ENGINE_DISABLE;
  delete process.env.AGY_ENGINE_DISABLE;
  resolveAgyEngineBin({ bypassCache: true });

  try {
    process.env.AGY_MEMORY_DIR = tmp;
    assert.equal(resolveAgyMemoryDir(), tmp);
    assert.equal(resolveAgyMemoryDir('C:\\custom\\mem'), 'C:\\custom\\mem');

    const repoA = 'k:/src/recomp-a';
    const repoB = 'k:/src/recomp-b';
    fs.writeFileSync(
      path.join(tmp, 'procedural.json'),
      '\uFEFF' +
        JSON.stringify({
          version: 1,
          messages: [
            {
              id: 'm1',
              workspace: 'default',
              project: 'recomp-a',
              repoPath: repoA,
              fromAgent: 'worker-1',
              kind: 'handoff',
              subject: 'Initial pending',
              body: 'Body 1',
              state: 'pending',
              createdAt: 1000,
            },
            {
              id: 'm2',
              workspace: 'default',
              project: 'recomp-a',
              repoPath: repoA,
              fromAgent: 'worker-2',
              kind: 'info',
              subject: 'Will be read by WAL',
              body: 'Body 2',
              state: 'pending',
              createdAt: 2000,
            },
          ],
          vaccines: [],
          legacyImports: {},
        }),
      'utf8',
    );

    const walEntries = [
      {
        op: 'add_message',
        message: {
          id: 'm3',
          workspace: 'default',
          project: 'recomp-b',
          repoPath: repoB,
          fromAgent: 'worker-3',
          kind: 'alert',
          subject: 'WAL added pending',
          body: 'Body 3',
          state: 'pending',
          createdAt: 3000,
        },
      },
      { op: 'mark_read', ids: ['m2'], read_at: 3500 },
      {
        op: 'set_legacy_watermark',
        key: 'c:/fake/memory.sqlite',
        watermark: { mtimeMs: 12345, sizeBytes: 4096, importedCount: 1, importedAtMs: 3600 },
      },
    ];
    fs.writeFileSync(
      path.join(tmp, 'procedural.wal.jsonl'),
      walEntries.map((e) => JSON.stringify(e)).join('\n') + '\nnot-valid-json\n',
      'utf8',
    );

    invalidateProceduralStoreCache(tmp);
    const store1 = readProceduralStoreFast(tmp);
    assert.ok(store1);
    assert.equal(store1.messages.length, 3);
    assert.equal(store1.messages.find((m) => m.id === 'm2')?.state, 'read');
    assert.equal(store1.legacyImports['c:/fake/memory.sqlite']?.mtimeMs, 12345);

    // Cache hit returns identical object reference when unchanged
    const store2 = readProceduralStoreFast(tmp);
    assert.equal(store2, store1);

    const allFast = listPendingInboxFast({ state: 'pending', limit: 15, memoryDir: tmp });
    assert.ok(allFast);
    assert.equal(allFast.available, true);
    assert.equal(allFast.count, 2);
    assert.deepEqual(
      allFast.items.map((x) => x.id),
      ['m3', 'm1'],
    );

    const filteredFast = listPendingInboxFast({
      candidatePaths: ['K:\\src\\recomp-a\\src\\gs'],
      state: 'pending',
      limit: 15,
      memoryDir: tmp,
    });
    assert.equal(filteredFast.count, 1);
    assert.deepEqual(filteredFast.projects, ['default/recomp-a']);
    assert.equal(filteredFast.pendingMessages[0].id, 'm1');

    // Appending mark_read to WAL invalidates stat cache cleanly
    const waitUntil = Date.now() + 25;
    while (Date.now() < waitUntil) {
      // NTFS mtime tick
    }
    fs.appendFileSync(
      path.join(tmp, 'procedural.wal.jsonl'),
      JSON.stringify({ op: 'mark_read', ids: ['m3'], read_at: 4000 }) + '\n',
      'utf8',
    );
    const afterWal = listPendingInboxFast({ state: 'pending', limit: 15, memoryDir: tmp });
    assert.equal(afterWal.count, 1);
    assert.equal(afterWal.items[0].id, 'm1');

    // Active lock (<30s old) causes fast reader & listPendingInboxFast to return null
    const lockPath = path.join(tmp, 'procedural.lock');
    fs.writeFileSync(lockPath, '1234', 'utf8');
    assert.equal(readProceduralStoreFast(tmp), null);
    assert.equal(listPendingInboxFast({ memoryDir: tmp }), null);

    // Stale lock (>=30s old) is ignored cleanly
    const staleDate = new Date(Date.now() - 35_000);
    fs.utimesSync(lockPath, staleDate, staleDate);
    assert.ok(readProceduralStoreFast(tmp));
    fs.rmSync(lockPath, { force: true });

    // AGY_ENGINE_DISABLE=1 returns null from listPendingInboxFast and { ran: false } from syncLegacyAiMemoryInbox
    process.env.AGY_ENGINE_DISABLE = '1';
    resolveAgyEngineBin({ bypassCache: true });
    assert.equal(listPendingInboxFast({ memoryDir: tmp }), null);
    const fakeSqlite = path.join(tmp, 'fake.sqlite');
    fs.writeFileSync(fakeSqlite, 'nonempty', 'utf8');
    assert.deepEqual(syncLegacyAiMemoryInbox(fakeSqlite, { memoryDir: tmp }), {
      ran: false,
      imported: 0,
      skipped: 0,
    });
  } finally {
    invalidateProceduralStoreCache(tmp);
    if (prevMemDir === undefined) delete process.env.AGY_MEMORY_DIR;
    else process.env.AGY_MEMORY_DIR = prevMemDir;
    if (prevDisable === undefined) delete process.env.AGY_ENGINE_DISABLE;
    else process.env.AGY_ENGINE_DISABLE = prevDisable;
    resolveAgyEngineBin({ bypassCache: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('10. agy-guard uses O(1) Git fingerprint, skips fingerprinting on non-repeating commands, and resets streak on Git index change', async () => {
  const { processPreToolUse: unifiedPreToolUse } = await import('../../shared/hooks/pre-tool-use.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-git-'));
  const statePath = path.join(tmp, 'guard_state_git.json');
  const prevActivity = process.env.AGY_TOOLKIT_DISABLE_ACTIVITY;
  process.env.AGY_TOOLKIT_DISABLE_ACTIVITY = '1';
  try {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'a.txt'), 'v1\n', 'utf8');
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['add', 'a.txt'], { cwd: repo, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore', windowsHide: true });

    const guardOptions = {
      statePath,
      config: { enabled: true, duplicateReadWindowTurns: 12, commandOverwrite: true, loopWarnThreshold: 3, hardLoopLimit: 4 },
    };
    const mk = (cmd) => ({
      conversationId: 'conv_git_fp',
      cwd: repo,
      toolCall: { name: 'run_command', args: { CommandLine: cmd } },
    });

    // Non-repeating commands stay 0ms fast-path (lastWorkspaceFp left empty)
    assert.equal(unifiedPreToolUse(mk('echo step-1'), { guardOptions }).reason, undefined);
    let st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(st.lastWorkspaceFp, '');
    assert.equal(st.commandStreak, 1);

    // 2nd & 3rd identical command triggers O(1) git fingerprint and warns on 3rd
    assert.equal(unifiedPreToolUse(mk('echo step-1'), { guardOptions }).reason, undefined);
    st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.ok(st.lastWorkspaceFp.startsWith('git|'), `expected O(1) git fingerprint, got: ${st.lastWorkspaceFp}`);
    assert.match(unifiedPreToolUse(mk('echo step-1'), { guardOptions }).reason || '', /Loop detectado/);

    // Staging a file updates .git/index -> immediately resets streak cleanly
    const waitUntil = Date.now() + 25;
    while (Date.now() < waitUntil) {
      // NTFS mtime tick
    }
    fs.writeFileSync(path.join(repo, 'a.txt'), 'v2 updated content\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: repo, stdio: 'ignore', windowsHide: true });
    assert.equal(unifiedPreToolUse(mk('echo step-1'), { guardOptions }).reason, undefined);

    // Unstaged edit to tracked file in nested subdir MUST reset streak without staging (no false-positive 3x warn)
    const nestedDir = path.join(repo, 'src', 'nested');
    fs.mkdirSync(nestedDir, { recursive: true });
    const nestedFile = path.join(nestedDir, 'mod.mjs');
    fs.writeFileSync(nestedFile, 'export const v = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['commit', '-m', 'add nested'], { cwd: repo, stdio: 'ignore', windowsHide: true });

    assert.equal(unifiedPreToolUse(mk('echo check-nested'), { guardOptions }).reason, undefined);
    assert.equal(unifiedPreToolUse(mk('echo check-nested'), { guardOptions }).reason, undefined);
    const wait2 = Date.now() + 25;
    while (Date.now() < wait2) {}
    fs.writeFileSync(nestedFile, 'export const v = 2; // unstaged edit\n', 'utf8');
    assert.equal(
      unifiedPreToolUse(mk('echo check-nested'), { guardOptions }).reason,
      undefined,
      'unstaged edit in nested subdir must reset command loop streak',
    );

    // Linked Git worktree resolves commondir refs and detects unstaged edits cleanly
    const wtDir = path.join(tmp, 'wt-branch');
    execFileSync('git', ['worktree', 'add', '-b', 'wt-test', wtDir], { cwd: repo, stdio: 'ignore', windowsHide: true });
    const mkWt = (cmd) => ({
      conversationId: 'conv_git_wt',
      cwd: wtDir,
      toolCall: { name: 'run_command', args: { CommandLine: cmd } },
    });
    const wtStatePath = path.join(tmp, 'guard_state_wt.json');
    const wtGuardOpts = { ...guardOptions, statePath: wtStatePath };
    assert.equal(unifiedPreToolUse(mkWt('echo check-wt'), { guardOptions: wtGuardOpts }).reason, undefined);
    assert.equal(unifiedPreToolUse(mkWt('echo check-wt'), { guardOptions: wtGuardOpts }).reason, undefined);
    const wtSt = JSON.parse(fs.readFileSync(wtStatePath, 'utf8'));
    assert.match(wtSt.lastWorkspaceFp, /\|cref:|\|cpacked:/, 'worktree fingerprint must track commondir refs');
    const wait3 = Date.now() + 25;
    while (Date.now() < wait3) {}
    fs.writeFileSync(path.join(wtDir, 'src', 'nested', 'mod.mjs'), 'export const v = 3;\n', 'utf8');
    assert.equal(
      unifiedPreToolUse(mkWt('echo check-wt'), { guardOptions: wtGuardOpts }).reason,
      undefined,
      'unstaged edit in linked worktree must reset streak',
    );
  } finally {
    if (prevActivity === undefined) delete process.env.AGY_TOOLKIT_DISABLE_ACTIVITY;
    else process.env.AGY_TOOLKIT_DISABLE_ACTIVITY = prevActivity;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

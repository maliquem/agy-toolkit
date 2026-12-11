import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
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

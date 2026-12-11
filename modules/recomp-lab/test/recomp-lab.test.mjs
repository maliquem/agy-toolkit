import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  buildAndTest,
  buildGameSmokeArgs,
  buildPerfInvocationArgs,
  extractFotoPathFromSteps,
  parseFilaResumo,
  perfRun,
  queueStatus,
  runSpawnAsync,
} from '../lib/runners.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.AGY_TOOLKIT_DISABLE_ACTIVITY = '1';

test('1. queue_status reads mock queue directory (running, waiting, paused, history)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-q-'));
  const prevDir = process.env.FILA_BUILD_DIR;
  process.env.FILA_BUILD_DIR = tmp;
  try {
    fs.mkdirSync(path.join(tmp, 'fichas'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'pausa'), '');
    fs.writeFileSync(
      path.join(tmp, 'fichas', 'job1.json'),
      JSON.stringify({ id: 'job1', nome: 'bof4', tipo: 'Build', peso: 2, estado: 'rodando', pid: process.pid, cmd: 'cmake --build' }),
    );
    fs.writeFileSync(
      path.join(tmp, 'fichas', 'job2.json'),
      JSON.stringify({ id: 'job2', nome: 'sh', tipo: 'Teste', peso: 1, estado: 'espera', pid: process.pid, cmd: 'ctest' }),
    );
    fs.writeFileSync(
      path.join(tmp, 'historico.jsonl'),
      JSON.stringify({ nome: 'prisma', tipo: 'Build', codigo: 0, duracaoS: 12.4 }) + '\n',
    );

    const st = queueStatus({ recentHistory: 5 });
    assert.equal(st.paused, true);
    assert.equal(st.usedPoints, 2);
    assert.equal(st.runningCount, 1);
    assert.equal(st.waitingCount, 1);
    assert.equal(st.recentHistory.length, 1);
    assert.equal(st.recentHistory[0].nome, 'prisma');
  } finally {
    if (prevDir === undefined) delete process.env.FILA_BUILD_DIR;
    else process.env.FILA_BUILD_DIR = prevDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('2. parseFilaResumo extracts exit code, logPath, errors, warnings, and tail cleanly', () => {
  const sample = [
    'fila-build: código 1, 420 linhas; log inteiro: C:\\Temp\\job.log',
    '-- erros: 2 linha(s), até 20 únicas:',
    'src/gs.cpp(42): error C2065: foo undeclared',
    '-- avisos: 1 linha(s), até 10 únicas:',
    'src/gs.cpp(10): warning C4100: unused',
    '-- últimas linhas:',
    'ninja: build stopped: subcommand failed.',
  ].join('\n');
  const p = parseFilaResumo(sample);
  assert.equal(p.reportedExit, 1);
  assert.equal(p.totalLines, 420);
  assert.equal(p.logPath, 'C:\\Temp\\job.log');
  assert.equal(p.errors.length, 1);
  assert.equal(p.warnings.length, 1);
  assert.equal(p.tail[0], 'ninja: build stopped: subcommand failed.');
});

test('3. game_smoke refuses port 4370, handles foto --modo, and runSpawnAsync kills tree on timeout', async () => {
  assert.throws(() => buildGameSmokeArgs({ exe: 'K:\\src\\game.exe', porta: 4370, steps: ['esperar 10'] }), /4370/);
  const ok = buildGameSmokeArgs({
    exe: 'K:\\src\\game.exe',
    porta: 4379,
    renderer: 'vulkan',
    steps: ['esperar 60', 'foto --modo hires tela.png'],
  });
  assert.equal(ok.porta, 4379);
  assert.ok(ok.pyArgs.includes('roteiro'));
  assert.equal(
    extractFotoPathFromSteps(['esperar 60', 'foto --modo hires tela.png'], 'K:\\src'),
    path.resolve('K:\\src', 'tela.png'),
  );

  // Verify timeout kills process tree and sets timedOut=true
  const tRes = await runSpawnAsync('node', ['-e', 'setTimeout(() => {}, 30000)'], { timeout: 600 });
  assert.equal(tRes.ok, false);
  assert.equal(tRes.timedOut, true);
  assert.equal(tRes.exitCode, 124);
});

test('4. build_and_test and perf_run execute live via isolated fila-build.ps1 + medir.py', async () => {
  const tmpFila = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-live-'));
  const prevDir = process.env.FILA_BUILD_DIR;
  process.env.FILA_BUILD_DIR = tmpFila;
  try {
    // Verify preflight wrapper is default when skipPreflight is omitted
    const wrapped = buildPerfInvocationArgs({ cmdA: 'echo 1', cmdB: 'echo 2' }, path.join(tmpFila, 'm.json'));
    assert.equal(wrapped.preflightUsed, true);
    assert.ok(wrapped.argv.some((a) => a.includes('preparo-medicao.ps1')));

    // Live build_and_test through real fila-build.ps1
    const buildRes = await buildAndTest({
      cwd: PLUGIN_ROOT,
      name: 'lab-selftest',
      ambiente: 'nenhum',
      command: 'node',
      args: ['-e', 'console.log("ok-from-fila")'],
      timeoutSec: 60,
    });
    assert.equal(buildRes.ok, true);
    assert.equal(buildRes.exitCode, 0);
    assert.ok(buildRes.logPath && fs.existsSync(buildRes.logPath));

    // Live perf_run through real fila-build.ps1 -Sozinho + medir.py (skipPreflight=true for fast unit test)
    const pyCmd = 'python -I -c "print(\'fps 60.0\')"';
    const perfRes = await perfRun({
      cwd: PLUGIN_ROOT,
      name: 'lab-perf-test',
      cmdA: pyCmd,
      cmdB: pyCmd,
      regex: 'fps (\\d+\\.\\d+)',
      n: 2,
      aquecer: 0,
      maiorMelhor: true,
      skipPreflight: true,
      timeoutSec: 60,
    });
    assert.equal(perfRes.ok, true);
    assert.equal(perfRes.A.mediana, 60);
    assert.equal(perfRes.B.mediana, 60);
    assert.equal(perfRes.comparacao.veredito, 'dentro do ruído');
  } finally {
    if (prevDir === undefined) delete process.env.FILA_BUILD_DIR;
    else process.env.FILA_BUILD_DIR = prevDir;
    fs.rmSync(tmpFila, { recursive: true, force: true });
  }
});

test('5. MCP stdio handshake, tools/list, and queue_status call succeed', () => {
  const input =
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    }) +
    '\n' +
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) +
    '\n' +
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'queue_status', arguments: {} } }) +
    '\n';

  const outRaw = execFileSync('node', ['bin/server.mjs'], {
    cwd: PLUGIN_ROOT,
    input,
    encoding: 'utf8',
  });
  const msgs = outRaw
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.equal(msgs[0].result.serverInfo.name, 'recomp-lab');
  assert.equal(msgs[1].result.tools.length, 4);
  const q = JSON.parse(msgs[2].result.content[0].text);
  assert.equal(q.capacity, 4);
});

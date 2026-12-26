import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import net from 'node:net';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  buildAndTest,
  buildGameSmokeArgs,
  buildPerfInvocationArgs,
  extractFotoPathFromSteps,
  gameSmoke,
  getMedirScript,
  parseDirectBuildOutput,
  parseFilaResumo,
  perfRun,
  queueStatus,
  resolveIncrementalCommand,
  runSpawnAsync,
} from '../lib/runners.mjs';
import { acquireQueueSlot, detectHeavyBuildCommand, stripHeredocsAndHereStrings } from '../lib/queue.mjs';
import { isWindowsAppsPwshStub, resolvePowerShellBin, resolvePwshBin } from '../../shared/ps_resolve.mjs';
import { resolveAgyProbeBin } from '../../shared/agy-probe-launcher.mjs';
import { processPreToolUse } from '../hooks/pre-tool-use.mjs';
import { spawn } from 'node:child_process';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.AGY_TOOLKIT_DISABLE_ACTIVITY = '1';
process.env.FILA_TEST_METRICS = JSON.stringify({ cpuPct: 20, gpuPct: 10, ramPct: 40 });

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
  const prevScripts = process.env.RECOMP_LAB_SCRIPTS_DIR;
  process.env.FILA_BUILD_DIR = tmpFila;
  try {
    // The queue script is a stub; medir.py is the real one shipped in scripts/
    const stubDir = path.join(tmpFila, 'stub-scripts');
    fs.mkdirSync(stubDir, { recursive: true });
    fs.writeFileSync(
      path.join(stubDir, 'fila-build.ps1'),
      [
        '$resumo = $false; $i = 0',
        'while ($i -lt $args.Count) {',
        '  $a = [string]$args[$i]',
        '  if ($a -in @("-Nome", "-Ambiente", "-Tipo", "-Peso")) { $i += 2; continue }',
        '  if ($a -eq "-Resumo") { $resumo = $true; $i += 1; continue }',
        '  if ($a -eq "-Sozinho") { $i += 1; continue }',
        '  break',
        '}',
        '$exe = [string]$args[$i]',
        '$cmdArgs = if ($i + 1 -lt $args.Count) { @($args[($i + 1)..($args.Count - 1)]) } else { @() }',
        '$out = & $exe @cmdArgs 2>&1; $code = $LASTEXITCODE',
        '$logPath = Join-Path $env:FILA_BUILD_DIR "stub.log"',
        '($out | Out-String) | Set-Content -LiteralPath $logPath -Encoding utf8',
        'if ($resumo) {',
        '  Write-Output "fila-build: código $code, 1 linhas; log inteiro: $logPath"',
        '  Write-Output "-- últimas linhas:"',
        '  $out | ForEach-Object { Write-Output $_ }',
        '} else { $out | ForEach-Object { Write-Output $_ } }',
        'exit $code',
      ].join('\n'),
      'utf8',
    );
    process.env.RECOMP_LAB_SCRIPTS_DIR = stubDir;

    // Verify preflight wrapper is default when skipPreflight is omitted
    const wrapped = buildPerfInvocationArgs({ cmdA: 'echo 1', cmdB: 'echo 2' }, path.join(tmpFila, 'm.json'));
    assert.equal(wrapped.preflightUsed, true);
    assert.ok(wrapped.argv.some((a) => a.includes('preparo-medicao.ps1')));
    assert.equal(wrapped.argv[wrapped.argv.indexOf('-JanelaSegundos') + 1], '30');

    // Live build_and_test through fila-build.ps1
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

    // Live perf_run through fila-build.ps1 -Sozinho + medir.py (skipPreflight=true for fast unit test)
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
    if (prevScripts === undefined) delete process.env.RECOMP_LAB_SCRIPTS_DIR;
    else process.env.RECOMP_LAB_SCRIPTS_DIR = prevScripts;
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

test('6. build_and_test uses built-in queue with summarized log when fila-build.ps1 is absent', async () => {
  const emptyScripts = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-nofila-'));
  const tmpFila = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-qdir-'));
  const prevScripts = process.env.RECOMP_LAB_SCRIPTS_DIR;
  const prevFila = process.env.FILA_BUILD_DIR;
  process.env.RECOMP_LAB_SCRIPTS_DIR = emptyScripts;
  process.env.FILA_BUILD_DIR = tmpFila;
  let okLog = '';
  let failLog = '';
  try {
    const okRes = await buildAndTest({
      cwd: PLUGIN_ROOT,
      command: 'node',
      args: ['-e', 'console.log("direct-ok"); console.warn("warning: mild notice");'],
      timeoutSec: 30,
    });
    okLog = okRes.logPath || '';
    assert.equal(okRes.ok, true);
    assert.equal(okRes.viaFila, false);
    assert.equal(okRes.queueMode, 'builtin');
    assert.equal(okRes.exitCode, 0);
    assert.equal(okRes.warnings.length, 1);
    assert.ok(okLog && fs.existsSync(okLog));

    const failRes = await buildAndTest({
      cwd: PLUGIN_ROOT,
      command: 'node',
      args: ['-e', 'console.error("fatal error: boom"); process.exit(2);'],
      timeoutSec: 30,
    });
    failLog = failRes.logPath || '';
    assert.equal(failRes.ok, false);
    assert.equal(failRes.viaFila, false);
    assert.equal(failRes.queueMode, 'builtin');
    assert.equal(failRes.exitCode, 2);
    assert.ok(failRes.errors.some((e) => e.includes('fatal error: boom')));

    const st = queueStatus({ recentHistory: 5 });
    assert.equal(st.usedPoints, 0);
    assert.equal(st.recentHistory.length, 2);
  } finally {
    if (prevScripts === undefined) delete process.env.RECOMP_LAB_SCRIPTS_DIR;
    else process.env.RECOMP_LAB_SCRIPTS_DIR = prevScripts;
    if (prevFila === undefined) delete process.env.FILA_BUILD_DIR;
    else process.env.FILA_BUILD_DIR = prevFila;
    fs.rmSync(emptyScripts, { recursive: true, force: true });
    fs.rmSync(tmpFila, { recursive: true, force: true });
    if (okLog) fs.rmSync(okLog, { force: true });
    if (failLog) fs.rmSync(failLog, { force: true });
  }
});

test('7. parseDirectBuildOutput ignores zero-error/zero-failed summary lines while keeping real errors', () => {
  const cleanSummary = [
    'test result: ok. 42 passed; 0 failed; 0 ignored; 0 errors; 0 warnings',
    '100% tests passed, 0 tests failed out of 18',
    'Build succeeded: errors: 0, failed: 0',
  ].join('\n');
  const parsedClean = parseDirectBuildOutput(cleanSummary);
  assert.equal(parsedClean.errors.length, 0);
  assert.equal(parsedClean.warnings.length, 0);

  const realFail = 'src/main.cpp(12): error C2065: undeclared\nwarning C4100: unused param';
  const parsedFail = parseDirectBuildOutput(realFail);
  assert.equal(parsedFail.errors.length, 1);
  assert.equal(parsedFail.warnings.length, 1);
});

test('8. queueStatus reads PowerShell UTF-8 BOM, UTF-16LE BOM, PascalCase fichas, and BOM dono.txt', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-bom-'));
  const prevDir = process.env.FILA_BUILD_DIR;
  process.env.FILA_BUILD_DIR = tmp;
  try {
    fs.mkdirSync(path.join(tmp, 'fichas'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'lock'), { recursive: true });

    // UTF-8 BOM + PascalCase PowerShell object
    fs.writeFileSync(
      path.join(tmp, 'fichas', 'ps51-utf8.json'),
      '\uFEFF' + JSON.stringify({ Id: 'ps1', Nome: 'ShadowHearts', Tipo: 'Build', Peso: 2, Estado: 'Rodando', Pid: process.pid, Cmd: 'cmake --build' }),
      'utf8',
    );
    // UTF-16LE BOM waiting ficha
    const utf16Json = JSON.stringify({ id: 'ps2', nome: 'BoF4', tipo: 'Teste', peso: 1, estado: 'espera', pid: process.pid, cmd: 'ctest' });
    fs.writeFileSync(
      path.join(tmp, 'fichas', 'ps51-utf16.json'),
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16Json, 'utf16le')]),
    );
    // UTF-8 BOM dono.txt
    fs.writeFileSync(path.join(tmp, 'lock', 'dono.txt'), `\uFEFF${process.pid}|LegacyBuild|ninja`, 'utf8');
    // UTF-8 BOM historico.jsonl
    fs.writeFileSync(
      path.join(tmp, 'historico.jsonl'),
      '\uFEFF' + JSON.stringify({ nome: 'old-build', tipo: 'Build', codigo: 0, segundos: 9.5 }) + '\n',
      'utf8',
    );

    const st = queueStatus({ recentHistory: 5 });
    assert.equal(st.runningCount, 2); // 1 ficha (2pt) + 1 legacy lock (2pt)
    assert.equal(st.usedPoints, 4);
    assert.equal(st.waitingCount, 1);
    assert.equal(st.running.find((r) => r.id === 'ps1')?.nome, 'ShadowHearts');
    assert.equal(st.waiting[0].nome, 'BoF4');
    assert.equal(st.recentHistory.length, 1);
    assert.equal(st.recentHistory[0].nome, 'old-build');
  } finally {
    if (prevDir === undefined) delete process.env.FILA_BUILD_DIR;
    else process.env.FILA_BUILD_DIR = prevDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('9. built-in queue serializes concurrent sozinho builds, enforces 4-pt cap, prunes dead PIDs, and respects pausa', async () => {
  const emptyScripts = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-nofila2-'));
  const tmpFila = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-ser-'));
  const prevScripts = process.env.RECOMP_LAB_SCRIPTS_DIR;
  const prevFila = process.env.FILA_BUILD_DIR;
  process.env.RECOMP_LAB_SCRIPTS_DIR = emptyScripts;
  process.env.FILA_BUILD_DIR = tmpFila;

  const eventsFile = path.join(tmpFila, 'events.jsonl');
  try {
    // Seed a dead-PID stale ficha that MUST be auto-pruned rather than wedging the queue
    fs.mkdirSync(path.join(tmpFila, 'fichas'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpFila, 'fichas', 'stale-dead.json'),
      JSON.stringify({ id: 'stale-dead', nome: 'ghost', tipo: 'Build', peso: 4, estado: 'rodando', pid: 999999, cmd: 'cmake' }),
    );

    // Two concurrent sozinho (4 pt) builds must NEVER overlap
    const script =
      'const fs=require("fs");' +
      'const [file,tag]=process.argv.slice(1);' +
      'fs.appendFileSync(file, JSON.stringify({tag, ev:"start", ts:Date.now()})+"\\n");' +
      'setTimeout(()=>{fs.appendFileSync(file, JSON.stringify({tag, ev:"end", ts:Date.now()})+"\\n");}, 160);';

    const p1 = buildAndTest({ cwd: PLUGIN_ROOT, name: 'job-A', sozinho: true, command: 'node', args: ['-e', script, eventsFile, 'A'], timeoutSec: 30 });
    await new Promise((r) => setTimeout(r, 40));
    const p2 = buildAndTest({ cwd: PLUGIN_ROOT, name: 'job-B', sozinho: true, command: 'node', args: ['-e', script, eventsFile, 'B'], timeoutSec: 30 });

    // While running, queueStatus must show 1 running (4 pts) and 1 waiting (not empty!)
    await new Promise((r) => setTimeout(r, 40));
    const mid = queueStatus();
    assert.equal(mid.usedPoints, 4);
    assert.equal(mid.runningCount, 1);
    assert.equal(mid.waitingCount, 1);

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);

    const evs = fs.readFileSync(eventsFile, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const aEnd = evs.find((e) => e.tag === 'A' && e.ev === 'end').ts;
    const bStart = evs.find((e) => e.tag === 'B' && e.ev === 'start').ts;
    assert.ok(bStart >= aEnd, `Expected job B (${bStart}) to start after job A ended (${aEnd})`);
    assert.ok(!fs.existsSync(path.join(tmpFila, 'fichas', 'stale-dead.json')), 'dead-PID ficha must be pruned');

    // Respect pausa flag
    fs.writeFileSync(path.join(tmpFila, 'pausa'), '');
    let resumed = false;
    const pausedPromise = acquireQueueSlot({ nome: 'paused-job', peso: 1, pollMs: 50 }).then((slot) => {
      resumed = true;
      slot.release(0);
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(resumed, false, 'job must wait while pausa file exists');
    fs.rmSync(path.join(tmpFila, 'pausa'), { force: true });
    await pausedPromise;
    assert.equal(resumed, true);
  } finally {
    if (prevScripts === undefined) delete process.env.RECOMP_LAB_SCRIPTS_DIR;
    else process.env.RECOMP_LAB_SCRIPTS_DIR = prevScripts;
    if (prevFila === undefined) delete process.env.FILA_BUILD_DIR;
    else process.env.FILA_BUILD_DIR = prevFila;
    fs.rmSync(emptyScripts, { recursive: true, force: true });
    fs.rmSync(tmpFila, { recursive: true, force: true });
  }
});

test('10. PreToolUse hook detects heavy unqueued builds, skips safe commands, and fila-exec runs end-to-end', () => {
  // Heavy commands detected (4/4 exclusive weight for builds & tests)
  assert.deepEqual(detectHeavyBuildCommand('cmake --build build-dev --config Release'), { tipo: 'Build', peso: 4, tool: 'cmake' });
  assert.deepEqual(detectHeavyBuildCommand('cargo test --workspace'), { tipo: 'Teste', peso: 4, tool: 'cargo test' });
  assert.equal(detectHeavyBuildCommand('rtk cargo +nightly clippy --all-targets')?.tipo, 'Build');
  assert.equal(detectHeavyBuildCommand('pwsh -NoProfile -Command "ninja -C out"')?.tipo, 'Build');
  assert.equal(detectHeavyBuildCommand('pwsh -NoProfile -ExecutionPolicy Bypass -Command "try { cargo test } finally { Pop-Location }"')?.tipo, 'Teste');
  assert.equal(detectHeavyBuildCommand('try { cargo test; Write-Host ok } finally { Pop-Location }')?.tipo, 'Teste');
  assert.equal(detectHeavyBuildCommand('if (Test-Path (Join-Path $a $b)) { cmake --build out; exit 1 }')?.tipo, 'Build');
  assert.equal(detectHeavyBuildCommand('cmd /c "cargo test" 2>&1')?.tipo, 'Teste');
  assert.equal(detectHeavyBuildCommand('"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "cmake --build out" > build.log')?.tipo, 'Build');
  assert.equal(detectHeavyBuildCommand('pwsh -File ~/.claude/scripts/preparo-medicao.ps1 -Acao executar -- python medir.py')?.tipo, 'Medição');
  assert.equal(detectHeavyBuildCommand('git commit -m "fix fila-exec.mjs" && cargo build')?.tipo, 'Build');
  assert.equal(detectHeavyBuildCommand('go test -v ./... && pytest -v && cargo test -v && ninja -v && cmake --build out -v')?.tipo, 'Build');
  assert.equal(detectHeavyBuildCommand('cargo -q test --workspace')?.tipo, 'Teste');
  assert.equal(detectHeavyBuildCommand('go -C subdir test -v ./...')?.tipo, 'Teste');
  assert.equal(detectHeavyBuildCommand('./scripts/build.ps1')?.tipo, 'Build');
  assert.equal(detectHeavyBuildCommand('.\\scripts\\verify.cmd')?.tipo, 'Teste');
  assert.equal(detectHeavyBuildCommand('pwsh -NoProfile -File scripts/run-tests.ps1')?.tipo, 'Teste');
  assert.equal(detectHeavyBuildCommand('node --test modules/recomp-lab/test/recomp-lab.test.mjs')?.tipo, 'Teste');
  assert.equal(detectHeavyBuildCommand('node scripts/run-tests.mjs')?.tipo, 'Teste');
  assert.equal(detectHeavyBuildCommand('npm test')?.tipo, 'Teste');
  assert.equal(detectHeavyBuildCommand('npm run build')?.tipo, 'Build');
  assert.equal(detectHeavyBuildCommand('npx vitest run')?.tipo, 'Teste');
  assert.equal(detectHeavyBuildCommand('pytest -v -q')?.tipo, 'Teste');
  assert.equal(detectHeavyBuildCommand('python -m pytest tests/')?.tipo, 'Teste');
  assert.equal(detectHeavyBuildCommand('python scratch/run_phase2_gates.py')?.tipo, 'Teste');
  assert.equal(detectHeavyBuildCommand('go test ./...')?.tipo, 'Teste');
  assert.equal(detectHeavyBuildCommand('zig build')?.tipo, 'Build');
  assert.equal(detectHeavyBuildCommand('c:\\src\\Busin Project Recomp\\build\\ps2x_tests_build\\ps2xTest\\ps2x_tests.exe')?.tipo, 'Teste');
  assert.equal(
    detectHeavyBuildCommand("$exe = 'C:\\src\\Prisma\\target\\debug\\prisma.exe'; & $exe '--test-page=downloads' '--test-shot=x.png'")?.tipo,
    'Teste',
  );

  assert.equal(detectHeavyBuildCommand('EXE=./target/debug/prisma.exe; "$EXE" --test-page=x')?.tipo, 'Teste');

  // Safe / already-queued / opted-out commands skipped
  assert.equal(detectHeavyBuildCommand("$exe = 'C:\\src\\Prisma\\target\\debug\\prisma.exe'; Test-Path $exe"), null);
  assert.equal(detectHeavyBuildCommand("$exe = 'C:\\x\\target\\debug\\a.exe'; node \"C:/x/fila-exec.mjs\" --peso 4 -- $exe --test-page=x"), null);
  assert.equal(detectHeavyBuildCommand('EXE=./target/debug/a.exe; node "C:/x/fila-exec.mjs" --peso 4 -- "$EXE" --test-page=x'), null);
  assert.equal(detectHeavyBuildCommand('git commit -m "fix cmake --build bug"'), null);
  assert.equal(detectHeavyBuildCommand('rg -n "cargo test" modules/'), null);
  assert.equal(detectHeavyBuildCommand('cmake --version'), null);
  assert.equal(detectHeavyBuildCommand('cargo test --help'), null);
  assert.equal(detectHeavyBuildCommand('python -V'), null);
  assert.equal(detectHeavyBuildCommand('gcc -v'), null);
  assert.equal(detectHeavyBuildCommand('node -e "console.log(1)"'), null);
  assert.equal(detectHeavyBuildCommand('python -c "print(1)"'), null);
  assert.equal(detectHeavyBuildCommand('Get-Item build/Busin0Recomp.exe'), null);
  assert.equal(detectHeavyBuildCommand('pwsh -NoProfile -File scripts/install.ps1 -Yes'), null);
  assert.equal(detectHeavyBuildCommand('pwsh -NoProfile -File ~/.claude/scripts/preparo-medicao.ps1 -Acao restaurar'), null);
  assert.equal(detectHeavyBuildCommand('pwsh -File ~/.claude/scripts/fila-build.ps1 cmake --build out'), null);
  assert.equal(detectHeavyBuildCommand('cmake --build out', 'rodar direto [no-queue]'), null);

  // Hook rewrites heavy run_command into fila-exec.mjs with 4/4 exclusive weight
  const hookOut = processPreToolUse({
    cwd: '/tmp/my-recomp',
    toolCall: { name: 'run_command', args: { CommandLine: 'cmake --build build-dev --target game' } },
  });
  assert.equal(hookOut.decision, 'allow');
  assert.match(hookOut.overwrite?.CommandLine || '', /fila-exec\.mjs.*--nome my-recomp.*--tipo Build.*--peso 4.*--cmd-b64 /);

  // Live stdin hook subprocess execution passes cleanly
  const hookStdinOut = JSON.parse(
    execFileSync('node', ['--no-warnings', path.join(PLUGIN_ROOT, 'hooks', 'pre-tool-use.mjs')], {
      cwd: PLUGIN_ROOT,
      input: JSON.stringify({
        cwd: '/tmp/my-recomp',
        toolCall: { name: 'run_command', args: { CommandLine: 'cargo build --release' } },
      }),
      encoding: 'utf8',
    }),
  );
  assert.equal(hookStdinOut.decision, 'allow');
  assert.match(hookStdinOut.overwrite?.CommandLine || '', /fila-exec\.mjs.*--cmd-b64 /);

  // Live fila-exec.mjs execution updates history & passes stdout + exit code
  const tmpFila = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-exec-'));
  try {
    const b64 = Buffer.from('node -e "console.log(\'exec-ok\')"', 'utf8').toString('base64');
    const out = execFileSync(
      process.execPath,
      [path.join(PLUGIN_ROOT, 'bin', 'fila-exec.mjs'), '--nome', 'hook-job', '--tipo', 'Build', '--peso', '4', '--cmd-b64', b64],
      {
        cwd: PLUGIN_ROOT,
        encoding: 'utf8',
        env: { ...process.env, FILA_BUILD_DIR: tmpFila },
      },
    );
    assert.match(out, /exec-ok/);

    const prevDir = process.env.FILA_BUILD_DIR;
    process.env.FILA_BUILD_DIR = tmpFila;
    try {
      const st = queueStatus({ recentHistory: 5 });
      assert.equal(st.usedPoints, 0);
      assert.equal(st.recentHistory.length, 1);
      assert.equal(st.recentHistory[0].nome, 'hook-job');
      assert.equal(st.recentHistory[0].codigo, 0);
    } finally {
      if (prevDir === undefined) delete process.env.FILA_BUILD_DIR;
      else process.env.FILA_BUILD_DIR = prevDir;
    }
  } finally {
    fs.rmSync(tmpFila, { recursive: true, force: true });
  }
});

test('11. normal Build/Teste jobs run concurrently under <=90% load, perf waits & serializes exclusively, and stale claim locks recover', async () => {
  const emptyScripts = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-nofila3-'));
  const tmpFila = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-4pt-'));
  const prevScripts = process.env.RECOMP_LAB_SCRIPTS_DIR;
  const prevFila = process.env.FILA_BUILD_DIR;
  const prevMetrics = process.env.FILA_TEST_METRICS;
  const prevStagger = process.env.FILA_ADMIT_STAGGER_MS;
  process.env.RECOMP_LAB_SCRIPTS_DIR = emptyScripts;
  process.env.FILA_BUILD_DIR = tmpFila;
  process.env.FILA_TEST_METRICS = JSON.stringify({ cpuPct: 20, gpuPct: 15, ramPct: 40 });
  process.env.FILA_ADMIT_STAGGER_MS = '0';

  try {
    // Seed a stale .claim.lock owned by a dead PID -> must recover cleanly
    const staleLockDir = path.join(tmpFila, '.claim.lock');
    fs.mkdirSync(staleLockDir, { recursive: true });
    fs.writeFileSync(path.join(staleLockDir, 'owner.json'), JSON.stringify({ pid: 999999, at: Date.now() - 30_000 }));

    // Seed mixed-offset waiting fichas (+00:00 like perfhelper vs Z like queue.mjs)
    const fichasDir = path.join(tmpFila, 'fichas');
    fs.mkdirSync(fichasDir, { recursive: true });
    fs.writeFileSync(
      path.join(fichasDir, 'z-later.json'),
      JSON.stringify({ id: 'z-later', nome: 'later', tipo: 'Teste', peso: 4, estado: 'espera', pid: process.pid, criado: '2026-12-15T01:00:00.200Z' }),
    );
    fs.writeFileSync(
      path.join(fichasDir, 'a-earlier.json'),
      JSON.stringify({ id: 'a-earlier', nome: 'earlier', tipo: 'Medição', peso: 4, estado: 'espera', pid: process.pid, criado: '2026-12-15T01:00:00.100000+00:00' }),
    );
    const snap = queueStatus();
    assert.equal(snap.waiting[0].id, 'a-earlier');
    assert.equal(snap.waiting[1].id, 'z-later');
    fs.rmSync(path.join(fichasDir, 'z-later.json'));
    fs.rmSync(path.join(fichasDir, 'a-earlier.json'));

    // Two concurrent normal Build/Teste jobs MUST overlap when CPU/GPU/RAM <= 90%
    const eventsFile = path.join(tmpFila, 'events2.jsonl');
    const script =
      'const fs=require("fs");' +
      'const [file,tag]=process.argv.slice(1);' +
      'fs.appendFileSync(file, JSON.stringify({tag, ev:"start", ts:Date.now()})+"\\n");' +
      'setTimeout(()=>{fs.appendFileSync(file, JSON.stringify({tag, ev:"end", ts:Date.now()})+"\\n");}, 450);';

    const p1 = buildAndTest({ cwd: PLUGIN_ROOT, name: 'build-1', tipo: 'Build', command: 'node', args: ['-e', script, eventsFile, 'B1'], timeoutSec: 30 });
    const p2 = buildAndTest({ cwd: PLUGIN_ROOT, name: 'test-2', tipo: 'Teste', command: 'node', args: ['-e', script, eventsFile, 'T2'], timeoutSec: 30 });

    let mid = queueStatus();
    const midDeadline = Date.now() + 1000;
    while (Date.now() < midDeadline && mid.runningCount < 2) {
      await new Promise((r) => setTimeout(r, 25));
      mid = queueStatus();
    }
    assert.equal(mid.runningCount, 2);
    assert.equal(mid.waitingCount, 0);
    assert.ok(mid.running.some((r) => r.pid !== process.pid), 'Monitor should see spawned childPid while running');

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);

    const evs = fs.readFileSync(eventsFile, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const b1Start = evs.find((e) => e.tag === 'B1' && e.ev === 'start').ts;
    const b1End = evs.find((e) => e.tag === 'B1' && e.ev === 'end').ts;
    const t2Start = evs.find((e) => e.tag === 'T2' && e.ev === 'start').ts;
    const t2End = evs.find((e) => e.tag === 'T2' && e.ev === 'end').ts;
    assert.ok(t2Start < b1End && b1Start < t2End, 'Expected B1 and T2 to overlap concurrently');

    // Performance measurement (Medição) waits for running jobs, and subsequent normal jobs wait behind Medição
    const order = [];
    const holder = await acquireQueueSlot({ nome: 'holder-build', tipo: 'Build', peso: 4, pollMs: 25, admitStaggerMs: 0 });
    const perfWaiter = acquireQueueSlot({ nome: 'perf-medicao', tipo: 'Medição', pollMs: 25 }).then((s) => {
      order.push('perf');
      return s;
    });
    await new Promise((r) => setTimeout(r, 50));
    const normalAfterPerf = acquireQueueSlot({ nome: 'after-perf', tipo: 'Teste', peso: 2, pollMs: 25, admitStaggerMs: 0 }).then((s) => {
      order.push('normal');
      s.release(0);
    });
    await new Promise((r) => setTimeout(r, 70));
    assert.deepEqual(order, [], 'perf must wait for holder, and normal job must wait behind perf');
    holder.release(0);
    const perfSlot = await perfWaiter;
    assert.deepEqual(order, ['perf'], 'normal job must remain blocked while perf is running');
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(order, ['perf']);
    perfSlot.release(0);
    await normalAfterPerf;
    assert.deepEqual(order, ['perf', 'normal']);

    // Pre-aborted signal returns cancelled without spawning
    const preCtrl = new AbortController();
    preCtrl.abort();
    const preRun = await runSpawnAsync('node', ['-e', 'process.exit(0)'], { signal: preCtrl.signal });
    assert.equal(preRun.ok, false);
    assert.equal(preRun.exitCode, 130);
  } finally {
    if (prevScripts === undefined) delete process.env.RECOMP_LAB_SCRIPTS_DIR;
    else process.env.RECOMP_LAB_SCRIPTS_DIR = prevScripts;
    if (prevFila === undefined) delete process.env.FILA_BUILD_DIR;
    else process.env.FILA_BUILD_DIR = prevFila;
    if (prevMetrics === undefined) delete process.env.FILA_TEST_METRICS;
    else process.env.FILA_TEST_METRICS = prevMetrics;
    if (prevStagger === undefined) delete process.env.FILA_ADMIT_STAGGER_MS;
    else process.env.FILA_ADMIT_STAGGER_MS = prevStagger;
    fs.rmSync(emptyScripts, { recursive: true, force: true });
    fs.rmSync(tmpFila, { recursive: true, force: true });
  }
});

test('12. MCP notifications/cancelled terminates running build_and_test and releases queue slot immediately', async () => {
  const emptyScripts = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-nofila4-'));
  const tmpFila = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-cancel-'));
  const child = spawn(process.execPath, ['bin/server.mjs'], {
    cwd: PLUGIN_ROOT,
    env: {
      ...process.env,
      FILA_BUILD_DIR: tmpFila,
      RECOMP_LAB_SCRIPTS_DIR: emptyScripts,
      AGY_TOOLKIT_DISABLE_ACTIVITY: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {

    const lines = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const parts = buf.split(/\r?\n/);
      buf = parts.pop() || '';
      for (const p of parts) if (p.trim()) lines.push(JSON.parse(p));
    });

    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      }) + '\n',
    );
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'build_and_test',
          arguments: { cwd: PLUGIN_ROOT, name: 'cancel-me', command: 'node', args: ['-e', 'setTimeout(()=>{}, 30000)'], timeoutSec: 30 },
        },
      }) + '\n',
    );

    // Wait until running ficha appears
    const deadline = Date.now() + 4000;
    let runningSeen = false;
    while (Date.now() < deadline) {
      const fDir = path.join(tmpFila, 'fichas');
      if (fs.existsSync(fDir) && fs.readdirSync(fDir).some((f) => f.endsWith('.json'))) {
        runningSeen = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(runningSeen, true, 'expected running ficha to be created');

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } }) + '\n');

    const resDeadline = Date.now() + 4000;
    while (Date.now() < resDeadline && !lines.some((m) => m.id === 2)) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const callRes = lines.find((m) => m.id === 2);
    assert.ok(callRes, 'expected cancelled response for id=2');
    const parsed = JSON.parse(callRes.result.content[0].text);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.exitCode, 130);
    assert.equal(fs.readdirSync(path.join(tmpFila, 'fichas')).filter((f) => f.endsWith('.json')).length, 0);

    // Also test cancelling while waiting in queue (espera) before spawning
    fs.writeFileSync(path.join(tmpFila, 'pausa'), '');
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'build_and_test',
          arguments: { cwd: PLUGIN_ROOT, name: 'cancel-waiting', command: 'node', args: ['-e', 'process.exit(0)'], timeoutSec: 30 },
        },
      }) + '\n',
    );
    const waitDead = Date.now() + 3000;
    let waitSeen = false;
    while (Date.now() < waitDead) {
      if (fs.readdirSync(path.join(tmpFila, 'fichas')).some((f) => f.endsWith('.json'))) {
        waitSeen = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(waitSeen, true);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3 } }) + '\n');
    const waitResDead = Date.now() + 3000;
    while (Date.now() < waitResDead && !lines.some((m) => m.id === 3)) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const waitCallRes = lines.find((m) => m.id === 3);
    assert.ok(waitCallRes?.error, 'expected aborted error response when cancelled while waiting');
    assert.equal(fs.readdirSync(path.join(tmpFila, 'fichas')).filter((f) => f.endsWith('.json')).length, 0);
    fs.rmSync(path.join(tmpFila, 'pausa'), { force: true });

    child.stdin.end();
    await new Promise((r) => child.once('close', r));
  } finally {
    child.kill();
    fs.rmSync(emptyScripts, { recursive: true, force: true });
    fs.rmSync(tmpFila, { recursive: true, force: true });
  }
});

test('13. long build_and_test answers with a jobId, keeps running, and queue_status returns its result', async () => {
  const emptyScripts = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-nofila5-'));
  const tmpFila = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-job-'));
  const child = spawn(process.execPath, ['bin/server.mjs'], {
    cwd: PLUGIN_ROOT,
    env: { ...process.env, FILA_BUILD_DIR: tmpFila, RECOMP_LAB_SCRIPTS_DIR: emptyScripts, RECOMP_LAB_REPLY_MS: '300' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  try {
    const waiting = new Map();
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const parts = buf.split(/\r?\n/);
      buf = parts.pop() || '';
      for (const p of parts.filter(Boolean)) {
        const msg = JSON.parse(p);
        waiting.get(msg.id)?.(msg.error ? { error: msg.error.message } : JSON.parse(msg.result.content[0].text));
      }
    });
    let id = 0;
    const call = (name, args) => new Promise((resolve) => {
      waiting.set(++id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    });
    const build = (js) => call('build_and_test', { cwd: PLUGIN_ROOT, command: 'node', args: ['-e', js], timeoutSec: 30 });

    const first = await build('setTimeout(() => { console.log("done-late"); process.exit(3); }, 1500)');
    assert.equal(first.running, true);
    assert.ok(first.next.includes(first.jobId));
    let done = first;
    for (let i = 0; i < 60 && done.running; i++) done = await call('queue_status', { jobId: first.jobId });
    assert.equal(done.exitCode, 3);
    assert.ok(done.tail.includes('done-late'));
    assert.equal((await call('queue_status', { jobId: first.jobId })).exitCode, 3, 'result can be read again');
    assert.match((await call('queue_status', { jobId: 'nope' })).error, /Unknown jobId/);

    // Cancelling the wait stops the build, as cancelling the original call does.
    const stopped = await build('setTimeout(() => {}, 25000)');
    const wait = call('queue_status', { jobId: stopped.jobId });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } }) + '\n');
    let cancelled = await wait;
    for (let i = 0; i < 20 && cancelled.running; i++) cancelled = await call('queue_status', { jobId: stopped.jobId });
    assert.equal(cancelled.exitCode, 130);

    // Closing the client must not leave a detached build behind.
    const orphan = await build('setTimeout(() => {}, 25000)');
    assert.equal(orphan.running, true);
    const closed = new Promise((r) => child.once('close', r));
    const t0 = Date.now();
    child.stdin.end();
    await closed;
    assert.ok(Date.now() - t0 < 10_000, 'server exits without waiting for the build');
    assert.equal(fs.readdirSync(path.join(tmpFila, 'fichas')).filter((f) => f.endsWith('.json')).length, 0);
  } finally {
    child.kill();
    fs.rmSync(emptyScripts, { recursive: true, force: true });
    fs.rmSync(tmpFila, { recursive: true, force: true });
  }
});

// Stands in for a psxrecomp game: same TCP commands, 1 frame per millisecond, "photos" are copies of a PNG.
const FAKE_PS1 = `
const net = require('net'), fs = require('fs');
const arg = (n) => process.argv[process.argv.indexOf(n) + 1];
const log = (x) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(x) + '\\n');
const t0 = Date.now();
let seq = 0;
log({ saves: fs.readdirSync(arg('--memcard-dir')), hidden: process.argv.includes('--hidden-window'), audio: process.env.SDL_AUDIODRIVER });
net.createServer((s) => s.on('error', () => {}).on('data', (d) => {
  const r = JSON.parse(d);
  const out = { id: r.id, ok: true };
  if (r.cmd === 'frame') out.frame = Date.now() - t0;
  else if (r.cmd === 'present_shot_seq') out.seq = seq;
  else log(r);
  if (r.cmd === 'present_shot') { fs.copyFileSync(process.env.FAKE_PNG, r.path); seq++; }
  if (r.cmd === 'screenshot_hires') fs.copyFileSync(process.env.FAKE_PNG, r.path);
  if (r.cmd === 'present_shot' && process.argv.includes('vulkan')) { out.ok = false; out.error = 'present_shot unavailable'; }
  if (r.cmd === 'screenshot_file') { out.ok = false; out.error = 'display disabled'; }
  s.write(JSON.stringify(out) + '\\n', () => r.cmd === 'quit' && process.exit(0));
})).listen(Number(arg('--debug-port')), '127.0.0.1');
`;

// Stands in for PS2Recomp: reads the button file and answers the photo request file with a PPM.
const FAKE_PS2 = `
const fs = require('fs');
const { PS2X_INPUT_SIM: sim, PS2X_PRESENT_DUMP_REQ: req } = process.env;
console.error('[input] simulation from ' + sim);
let last = '';
setInterval(() => {
  const now = fs.readFileSync(sim, 'utf8');
  if (now !== last) fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ buttons: last = now }) + '\\n');
  if (!fs.existsSync(req)) return;
  fs.writeFileSync(fs.readFileSync(req, 'utf8') + '.present.ppm', Buffer.concat([Buffer.from('P6\\n2 1\\n255\\n'), Buffer.alloc(6, 200)]));
  fs.rmSync(req);
}, 10);
`;

test('14. game_smoke drives PS1 and PS2 games with the bundled jogo.py and imagem.py', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-jogo-'));
  const keep = ['RECOMP_LAB_SCRIPTS_DIR', 'FILA_BUILD_DIR', 'FAKE_LOG', 'FAKE_PNG'].map((k) => [k, process.env[k]]);
  const log = path.join(tmp, 'log.jsonl');
  const game = (name, source, marker = '') => {
    fs.writeFileSync(path.join(tmp, `${name}.cjs`), source);
    const exe = path.join(tmp, `${name}.cmd`);
    fs.writeFileSync(exe, `@rem ${marker}\r\n@"${process.execPath}" "%~dp0${name}.cjs" %*\r\n`);
    return exe;
  };
  const takeLog = () => {
    const lines = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    fs.rmSync(log);
    return lines;
  };
  Object.assign(process.env, {
    RECOMP_LAB_SCRIPTS_DIR: path.join(tmp, 'vazia'),
    FILA_BUILD_DIR: path.join(tmp, 'fila'),
    FAKE_LOG: log,
    FAKE_PNG: path.join(tmp, 'tela.png'),
  });
  try {
    const py = "import sys; from PIL import Image; Image.new('RGB', (40, 20), (9, 9, 9)).save(sys.argv[1]); Image.new('RGB', (40, 20), (90, 9, 9)).save(sys.argv[2])";
    execFileSync('python', ['-I', '-c', py, process.env.FAKE_PNG, path.join(tmp, 'outra.png')]);
    const saves = path.join(tmp, 'saves');
    fs.mkdirSync(saves);
    fs.writeFileSync(path.join(saves, 'card1.mcd'), 'x');
    const free = await new Promise((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    });
    const ps1 = { exe: game('ps1', FAKE_PS1), porta: free, savesDir: saves, timeoutSec: 60 };

    const ok = await gameSmoke({ ...ps1, steps: ['esperar 50', 'apertar up+cross 3', 'foto fotos ação/a 1.png'], goldenPng: process.env.FAKE_PNG });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.goldenCompare.passed, true);
    assert.ok(ok.previewPath && fs.existsSync(path.join(tmp, 'fotos ação', 'a 1.png')));
    const [start, press, , quit] = takeLog();
    assert.deepEqual(start, { saves: ['card1.mcd'], hidden: true, audio: 'dummy' });
    assert.deepEqual([press.cmd, press.buttons, press.frames], ['press', 0xffff & ~(1 << 4) & ~(1 << 14), 3]);
    assert.equal(quit.cmd, 'quit');

    const different = await gameSmoke({ ...ps1, steps: ['foto b.png'], goldenPng: path.join(tmp, 'outra.png') });
    assert.equal(different.ok, false);
    assert.match(different.goldenCompare.summary, /^FALHOU: 100\.0% diferente/);

    // A refused command and a bad step fail with the reason; a bad step never opens the game
    const refused = await gameSmoke({ ...ps1, steps: ['foto --modo vram c.png'] });
    assert.match(refused.outputTail.join('\n'), /recusou screenshot_file: display disabled/);
    takeLog();
    const vulkan = await gameSmoke({ ...ps1, renderer: 'vulkan', steps: ['foto v.png'] });
    assert.equal(vulkan.ok, true, JSON.stringify(vulkan));
    assert.match(vulkan.outputTail.join('\n'), /^aviso: .*hires/m);
    takeLog();
    const bad = await gameSmoke({ ...ps1, steps: ['apertar stat'] });
    assert.match(bad.outputTail.join('\n'), /botão desconhecido/);
    assert.equal(fs.existsSync(log), false);

    // A port in use belongs to somebody else's game: refuse and leave it alone
    const other = net.createServer((s) => s.destroy()).listen(free, '127.0.0.1');
    await once(other, 'listening');
    const busy = await gameSmoke({ ...ps1, steps: ['esperar 1'] });
    assert.match(busy.outputTail.join('\n'), /já está em uso/);
    assert.equal(other.listening, true);
    await new Promise((resolve) => other.close(resolve));

    // Stopped halfway: the game closes with it
    const late = await gameSmoke({ ...ps1, timeoutSec: 10, steps: ['esperar 100000'] });
    assert.equal(late.timedOut, true);
    await assert.rejects(once(net.connect(free, '127.0.0.1'), 'connect'), /ECONNREFUSED/);
    takeLog();

    const ps2 = await gameSmoke({ exe: game('ps2', FAKE_PS2, 'PS2X_INPUT_SIM'), porta: free, steps: ['apertar cross+key:F', 'foto p.png'], timeoutSec: 60 });
    assert.equal(ps2.ok, true, JSON.stringify(ps2));
    assert.deepEqual(takeLog(), [{ buttons: 'pad:a key:F' }, { buttons: '' }]);
    assert.equal(fs.readFileSync(path.join(tmp, 'p.png')).subarray(1, 4).toString(), 'PNG');
  } finally {
    for (const [k, v] of keep) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('15. bundled medir.py tells a real difference from noise and stops on a failing command', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-medir-'));
  const prev = process.env.RECOMP_LAB_SCRIPTS_DIR;
  process.env.RECOMP_LAB_SCRIPTS_DIR = tmp;
  const json = path.join(tmp, 'm.json');
  const run = (...args) => {
    const r = spawnSync('python', ['-I', getMedirScript(), '--json', json, ...args], { encoding: 'utf8' });
    return { ...r, data: r.status === 0 ? JSON.parse(fs.readFileSync(json, 'utf8')) : null };
  };
  try {
    // Each side counts its own runs in a file: values drift a little, the warmup one is an outlier
    fs.writeFileSync(path.join(tmp, 'v.cjs'), 'const fs=require("fs");const [f,base]=process.argv.slice(2);fs.appendFileSync(f,"x");const n=fs.readFileSync(f).length;console.log("fps "+(n===1?9999:Number(base)+n%3));');
    const side = (name, base) => `node v.cjs ${name} ${base}`;
    const fps = ['-n', '8', '--aquecer', '1', '--cwd', tmp, '--regex', 'fps (\\d+)', '--maior-melhor'];
    const better = run(...fps, '--a', side('a1', 50), '--b', side('b1', 80)).data;
    assert.equal(better.comparacao.veredito, 'B melhor');
    assert.equal(better.A.n, 8);
    assert.ok(better.A.max < 60, 'warmup run is discarded');
    assert.equal(run(...fps, '--a', side('a2', 80), '--b', side('b2', 50)).data.comparacao.veredito, 'B pior');
    assert.equal(run(...fps, '--a', side('a3', 50), '--b', side('b3', 50)).data.comparacao.veredito, 'dentro do ruído');
    assert.ok(run('-n', '2', '--', 'node', '-e', '0').data.A.mediana > 0);
    assert.match(run(...fps.with(7, 'fps'), '--a', side('a4', 1), '--b', side('b4', 1)).stderr, /não é número/);
    const failed = run('-n', '1', '--', 'node', '-e', 'process.exit(3)');
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /código 3/);
  } finally {
    if (prev === undefined) delete process.env.RECOMP_LAB_SCRIPTS_DIR;
    else process.env.RECOMP_LAB_SCRIPTS_DIR = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('16. recomp-lab prunes finished background jobs by max cap and TTL without evicting active jobs', async () => {
  const emptyScripts = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-nofila6-'));
  const tmpFila = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-prune-'));
  const child = spawn(process.execPath, ['bin/server.mjs'], {
    cwd: PLUGIN_ROOT,
    env: {
      ...process.env,
      FILA_BUILD_DIR: tmpFila,
      RECOMP_LAB_SCRIPTS_DIR: emptyScripts,
      RECOMP_LAB_REPLY_MS: '120',
      RECOMP_LAB_MAX_FINISHED_JOBS: '2',
      RECOMP_LAB_JOB_TTL_MS: '600',
      FILA_ADMIT_STAGGER_MS: '0',
      FILA_TEST_METRICS: JSON.stringify({ cpuPct: 20, gpuPct: 10, ramPct: 40 }),
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  try {
    const waiting = new Map();
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const parts = buf.split(/\r?\n/);
      buf = parts.pop() || '';
      for (const p of parts.filter(Boolean)) {
        const msg = JSON.parse(p);
        waiting.get(msg.id)?.(msg.error ? { error: msg.error.message } : JSON.parse(msg.result.content[0].text));
      }
    });
    let id = 0;
    const call = (name, args) =>
      new Promise((resolve) => {
        waiting.set(++id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
      });
    const startSlow = (ms, tag, peso = 1) =>
      call('build_and_test', {
        cwd: PLUGIN_ROOT,
        peso,
        command: 'node',
        args: ['-e', `setTimeout(() => { console.log("${tag}"); process.exit(0); }, ${ms})`],
        timeoutSec: 30,
      });

    // Start an active long-running job (1 pt) that must NEVER be evicted while running
    const active = await startSlow(1400, 'still-alive', 1);
    assert.equal(active.running, true);

    // Finish 3 short background jobs (exceeding MAX_FINISHED_JOBS=2) -> j1 must be evicted, j2 & j3 retained
    const j1 = await startSlow(220, 'job-1', 1);
    let r1 = j1;
    while (r1.running) r1 = await call('queue_status', { jobId: j1.jobId });
    assert.equal(r1.ok, true);

    const j2 = await startSlow(220, 'job-2', 1);
    let r2 = j2;
    while (r2.running) r2 = await call('queue_status', { jobId: j2.jobId });
    assert.equal(r2.ok, true);

    const j3 = await startSlow(220, 'job-3', 1);
    let r3 = j3;
    while (r3.running) r3 = await call('queue_status', { jobId: j3.jobId });
    assert.equal(r3.ok, true);

    assert.match((await call('queue_status', { jobId: j1.jobId })).error || '', /Unknown jobId/, 'oldest finished job beyond cap must be evicted');
    assert.equal((await call('queue_status', { jobId: j2.jobId })).ok, true, '2nd recent finished job stays readable');
    assert.equal((await call('queue_status', { jobId: j3.jobId })).ok, true, 'newest finished job stays readable');

    // Active job started earlier must still be tracked and finish cleanly (and stay retained as most recently finished)
    let rActive = active;
    while (rActive.running) rActive = await call('queue_status', { jobId: active.jobId });
    assert.equal(rActive.ok, true);
    assert.ok(rActive.tail.includes('still-alive'));
    assert.equal((await call('queue_status', { jobId: active.jobId })).ok, true, 'most recently finished job stays readable even if inserted first');
    assert.match((await call('queue_status', { jobId: j2.jobId })).error || '', /Unknown jobId/, 'earliest-finished job j2 must be evicted before later-finished active job');

    // Wait past RECOMP_LAB_JOB_TTL_MS (600ms) -> finished jobs expire by TTL
    await new Promise((r) => setTimeout(r, 700));
    assert.match((await call('queue_status', { jobId: j3.jobId })).error || '', /Unknown jobId/, 'TTL-expired finished job must be pruned');

    child.stdin.end();
    await new Promise((r) => child.once('close', r));
  } finally {
    child.kill();
    fs.rmSync(emptyScripts, { recursive: true, force: true });
    fs.rmSync(tmpFila, { recursive: true, force: true });
  }
});

test('17. Phase 4: MSIX-safe pwsh resolver, cmd.exe verbatim quotes, heredoc/here-string strip, [no-queue] explanation, TEMP/scratch py & agy-vision/ripwire exemptions', () => {
  // 1. WindowsApps pwsh stub detection & AGY_PWSH_BIN fallback to powershell.exe
  assert.equal(isWindowsAppsPwshStub('C:\\Users\\x\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe'), true);
  assert.equal(isWindowsAppsPwshStub('C:\\Program Files\\PowerShell\\7\\pwsh.exe'), false);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-p4-'));
  try {
    const fakeStub = path.join(tmp, 'pwsh.exe');
    fs.writeFileSync(fakeStub, ''); // 0-byte stub
    assert.equal(resolvePwshBin({ bypassCache: true, env: { ...process.env, AGY_PWSH_BIN: fakeStub } }), '');
    assert.equal(resolvePwshBin({ bypassCache: true, env: { ...process.env, AGY_PWSH_BIN: '' } }), '');
    if (process.platform === 'win32') {
      assert.equal(resolvePowerShellBin({ bypassCache: true, env: { ...process.env, AGY_PWSH_BIN: '' } }), 'powershell.exe');
      assert.equal(resolvePowerShellBin({ bypassCache: true, env: { ...process.env, AGY_PWSH_BIN: fakeStub } }), 'powershell.exe');

      // cmd.exe verbatim quoting via fila-exec.mjs preserves double/single quotes
      const b64 = Buffer.from('set AGY_Q=1 && node -e "console.log(\'exec-ok\', process.env.AGY_Q)"', 'utf8').toString('base64');
      const out = execFileSync(
        process.execPath,
        [path.join(PLUGIN_ROOT, 'bin', 'fila-exec.mjs'), '--nome', 'cmd-quote', '--tipo', 'Outro', '--peso', '1', '--cmd-b64', b64],
        { cwd: PLUGIN_ROOT, encoding: 'utf8', env: { ...process.env, FILA_BUILD_DIR: path.join(tmp, 'fila') } },
      );
      assert.match(out, /exec-ok 1/);
    }

    // 2. Heredoc & PowerShell here-string stripping
    assert.equal(detectHeavyBuildCommand("$s = @'\ncmake --build out\ncargo test\n'@\nWrite-Host $s"), null);
    assert.equal(detectHeavyBuildCommand("cat > a.sh <<'EOF'\ncargo build\nEOF\necho done"), null);
    assert.ok(detectHeavyBuildCommand("@'\ncargo test\n'@ | pwsh -NoProfile -Command -")?.tipo === 'Teste');
    assert.ok(detectHeavyBuildCommand("bash <<'EOF'\ncargo build\nEOF")?.tipo === 'Build');
    assert.match(stripHeredocsAndHereStrings("@\"\ncargo build\n\"@\nWrite-Host ok"), /Write-Host ok/);

    // 3. [no-queue] / [sem-fila] in run_command explanation/intent
    const noQueueExp = processPreToolUse({
      cwd: PLUGIN_ROOT,
      toolCall: { name: 'run_command', args: { CommandLine: 'cargo test', explanation: 'Quick repro [no-queue]' } },
    });
    assert.equal(noQueueExp.overwrite, undefined);
    const noQueueIntent = processPreToolUse({
      cwd: PLUGIN_ROOT,
      toolCall: { name: 'run_command', args: { CommandLine: 'cmake --build out', intent: 'Rodar direto [sem-fila]' } },
    });
    assert.equal(noQueueIntent.overwrite, undefined);

    // 4. Temp & brain\*\scratch\ Python scripts exempted, repo scratch/ & scratch\ gates preserved
    assert.equal(detectHeavyBuildCommand('python $env:TEMP\\diag\\bench.py'), null);
    assert.equal(detectHeavyBuildCommand('python %TEMP%\\test_quick.py'), null);
    assert.equal(detectHeavyBuildCommand('python /tmp/verify_tmp.py'), null);
    assert.equal(detectHeavyBuildCommand(`python "${path.join(os.tmpdir(), 'bench.py')}"`), null);
    assert.equal(detectHeavyBuildCommand('python C:\\Users\\x\\.gemini\\antigravity\\brain\\u\\scratch\\bench.py'), null);
    assert.equal(detectHeavyBuildCommand('python C:/Users/x/.gemini/antigravity/brain/u/scratch/bench.py'), null);
    assert.equal(detectHeavyBuildCommand('python C:/Users/x/AppData/Local/Temp/bench.py'), null);
    assert.equal(detectHeavyBuildCommand('python scratch/run_phase2_gates.py')?.tipo, 'Teste');
    assert.equal(detectHeavyBuildCommand('python C:\\repo\\scratch\\run_phase2_gates.py')?.tipo, 'Teste');

    // 5. agy-vision, agy-probe & ripwire executables exempted from heavy queue hijack
    assert.equal(detectHeavyBuildCommand('target\\release\\agy-vision.exe check --dump x'), null);
    assert.equal(detectHeavyBuildCommand('target\\release\\agy-probe.exe mcp'), null);
    assert.equal(detectHeavyBuildCommand('agy-probe mcp'), null);
    assert.equal(detectHeavyBuildCommand('C:\\src\\ripwire\\target\\release\\ripwire.exe find foo'), null);
    assert.equal(detectHeavyBuildCommand('target/debug/agy-vision'), null);
    assert.equal(detectHeavyBuildCommand('target/debug/agy-probe'), null);
    assert.equal(detectHeavyBuildCommand('target/debug/ripwire'), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('18. fila-build v2: smart tiered weights, GPU exclusive channel + safe backfill, free-RAM guard, and agy-probe MCP wiring', async () => {
  // 1. Smart tiered weights & gpu flag omission for non-GPU commands
  const cmakeHit = detectHeavyBuildCommand('cmake --build out --config Release');
  assert.deepEqual(cmakeHit, { tipo: 'Build', peso: 4, tool: 'cmake' });
  assert.equal(Object.hasOwn(cmakeHit, 'gpu'), false);

  const cargoTestHit = detectHeavyBuildCommand('cargo test --workspace');
  assert.deepEqual(cargoTestHit, { tipo: 'Teste', peso: 4, tool: 'cargo test' });
  assert.equal(Object.hasOwn(cargoTestHit, 'gpu'), false);

  assert.deepEqual(detectHeavyBuildCommand('node --test modules/foo/foo.test.mjs'), { tipo: 'Teste', peso: 1, tool: 'node --test' });
  assert.deepEqual(detectHeavyBuildCommand('node scripts/run-tests.mjs'), { tipo: 'Teste', peso: 1, tool: 'node run-tests.mjs' });
  assert.deepEqual(detectHeavyBuildCommand('node scripts/bench.mjs'), { tipo: 'Teste', peso: 2, tool: 'node bench.mjs' });
  assert.deepEqual(detectHeavyBuildCommand('python -m unittest discover'), { tipo: 'Teste', peso: 1, tool: 'python -m unittest' });
  assert.deepEqual(detectHeavyBuildCommand('cargo check --workspace'), { tipo: 'Build', peso: 2, tool: 'cargo check' });
  assert.deepEqual(detectHeavyBuildCommand('pytest -q'), { tipo: 'Teste', peso: 2, tool: 'pytest' });
  assert.deepEqual(detectHeavyBuildCommand('python -m pytest tests/'), { tipo: 'Teste', peso: 2, tool: 'python -m pytest' });
  assert.deepEqual(detectHeavyBuildCommand('vitest run'), { tipo: 'Teste', peso: 2, tool: 'vitest' });
  assert.deepEqual(detectHeavyBuildCommand('tsc --noEmit'), { tipo: 'Build', peso: 2, tool: 'tsc' });
  assert.deepEqual(detectHeavyBuildCommand('npm test'), { tipo: 'Teste', peso: 2, tool: 'npm test' });
  assert.deepEqual(detectHeavyBuildCommand('playwright test'), { tipo: 'Teste', peso: 2, tool: 'playwright', gpu: true });
  assert.deepEqual(detectHeavyBuildCommand('python jogo.py --porta 4377 roteiro game.exe esperar 10'), { tipo: 'Jogo', peso: 2, tool: 'jogo.py', gpu: true });
  assert.deepEqual(detectHeavyBuildCommand('target\\release\\bof4_recomp.exe --qa-dump'), { tipo: 'Jogo', peso: 2, tool: 'bof4_recomp', gpu: true });
  assert.deepEqual(detectHeavyBuildCommand('python scripts/medir.py -n 5 -- echo 1'), { tipo: 'Medição', peso: 4, tool: 'medir.py', gpu: true });
  assert.deepEqual(detectHeavyBuildCommand('cargo check && python jogo.py --porta 4377 roteiro g.exe esperar 1'), { tipo: 'Build', peso: 2, tool: 'cargo check', gpu: true });

  const gpuHook = processPreToolUse({
    cwd: '/tmp/bof4',
    toolCall: { name: 'run_command', args: { CommandLine: 'python jogo.py --porta 4377 roteiro game.exe esperar 10' } },
  });
  assert.match(gpuHook.overwrite?.CommandLine || '', /--tipo Jogo --peso 2 --gpu --cmd-b64 /);

  // 2. Resource-gated concurrency: normal jobs (including GPU) run together when CPU/GPU/RAM <= 90%,
  //    stop admitting whenever ANY of CPU/GPU/RAM > 90%, and exempt performance measurements (Medição)
  const emptyScripts = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-v2-nofila-'));
  const tmpFila = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-v2-fila-'));
  const tmpProbe = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-v2-probe-'));
  const prevScripts = process.env.RECOMP_LAB_SCRIPTS_DIR;
  const prevFila = process.env.FILA_BUILD_DIR;
  const prevProbeEnv = process.env.AGY_PROBE_BIN;
  process.env.RECOMP_LAB_SCRIPTS_DIR = emptyScripts;
  process.env.FILA_BUILD_DIR = tmpFila;

  try {
    let mockMetrics = { cpuPct: 30, gpuPct: 25, ramPct: 50, freeRamMb: 16384, totalRamMb: 32768 };
    const gpu1 = await acquireQueueSlot({ nome: 'gpu-1', tipo: 'Jogo', peso: 2, gpu: true, pollMs: 25, admitStaggerMs: 0, metricsFn: () => mockMetrics });
    const gpu2 = await acquireQueueSlot({ nome: 'gpu-2', tipo: 'Jogo', peso: 2, gpu: true, pollMs: 25, admitStaggerMs: 0, metricsFn: () => mockMetrics });
    const build1 = await acquireQueueSlot({ nome: 'build-1', tipo: 'Build', peso: 4, pollMs: 25, admitStaggerMs: 0, metricsFn: () => mockMetrics });
    const snap1 = queueStatus();
    assert.equal(snap1.mode, 'resource_90');
    assert.equal(snap1.runningCount, 3, 'all normal jobs run concurrently while CPU/GPU/RAM <= 90%');
    assert.equal(snap1.gpuUsed, 2);
    assert.ok(Number.isFinite(snap1.freeRamMb) && snap1.freeRamMb > 0);
    assert.ok(Number.isFinite(snap1.totalRamMb) && snap1.totalRamMb > 0);
    gpu1.release(0);
    gpu2.release(0);
    build1.release(0);

    // Stop admitting normal jobs whenever CPU > 90%, GPU > 90%, or RAM > 90%; resume as soon as all drop <= 90%
    for (const [label, highMetrics] of [
      ['CPU', { cpuPct: 91.5, gpuPct: 10, ramPct: 40, freeRamMb: 16384, totalRamMb: 32768 }],
      ['GPU', { cpuPct: 15, gpuPct: 94.0, ramPct: 40, freeRamMb: 16384, totalRamMb: 32768 }],
      ['RAM', { cpuPct: 15, gpuPct: 10, ramPct: 92.3, freeRamMb: 2500, totalRamMb: 32768 }],
    ]) {
      mockMetrics = highMetrics;
      let admitted = false;
      const blockedPromise = acquireQueueSlot({
        nome: `blocked-${label}`,
        tipo: 'Build',
        peso: 4,
        pollMs: 25,
        admitStaggerMs: 0,
        metricsFn: () => mockMetrics,
      }).then((s) => {
        admitted = true;
        return s;
      });
      await new Promise((r) => setTimeout(r, 90));
      assert.equal(admitted, false, `must stop admitting normal job when ${label} > 90%`);

      // Performance measurement is the sole exception to the >90% queue gate (when running is empty and ahead is empty or in perf-only path)
      const perfBypass = await acquireQueueSlot({
        nome: `perf-during-${label}`,
        tipo: 'Medição',
        pollMs: 25,
        metricsFn: () => mockMetrics,
      });
      assert.equal(perfBypass.sozinho, true);
      perfBypass.release(0);

      mockMetrics = { cpuPct: 40, gpuPct: 35, ramPct: 55, freeRamMb: 14700, totalRamMb: 32768 };
      const unblocked = await blockedPromise;
      assert.equal(admitted, true, `must admit normal job once ${label} drops <= 90%`);
      unblocked.release(0);
    }

    // Admission stagger prevents simultaneous burst of waiting jobs and prunes stale corrupt fichas
    const fichasDir = path.join(tmpFila, 'fichas');
    const corruptPath = path.join(fichasDir, 'corrupt-old.json');
    fs.writeFileSync(corruptPath, '\u0000\u0000\u0000bad', 'utf8');
    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(corruptPath, oldTime, oldTime);

    const s1 = await acquireQueueSlot({ nome: 'stagger-1', tipo: 'Build', pollMs: 25, admitStaggerMs: 140, metricsFn: () => mockMetrics });
    let s2Admitted = false;
    const s2Promise = acquireQueueSlot({ nome: 'stagger-2', tipo: 'Build', pollMs: 25, admitStaggerMs: 140, metricsFn: () => mockMetrics }).then((s) => {
      s2Admitted = true;
      return s;
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(s2Admitted, false, 'second job waits briefly for admission stagger');
    const s2 = await s2Promise;
    assert.equal(s2Admitted, true);
    assert.equal(fs.existsSync(corruptPath), false, 'stale corrupt ficha must be pruned');
    s1.release(0);
    s2.release(0);

    // 3. Optional minFreeRamMb parallelism throttle when RAM <= 90% (build_and_test injects CARGO_BUILD_JOBS=2 & CMAKE_BUILD_PARALLEL_LEVEL=2)
    const prevMinRam = process.env.FILA_MIN_FREE_RAM_MB;
    const prevCargoJobs = process.env.CARGO_BUILD_JOBS;
    const prevCmakePar = process.env.CMAKE_BUILD_PARALLEL_LEVEL;
    const prevTestMetrics = process.env.FILA_TEST_METRICS;
    delete process.env.CARGO_BUILD_JOBS;
    delete process.env.CMAKE_BUILD_PARALLEL_LEVEL;
    process.env.FILA_TEST_METRICS = JSON.stringify({ cpuPct: 20, gpuPct: 10, ramPct: 50, freeRamMb: 4096, totalRamMb: 32768 });
    process.env.FILA_MIN_FREE_RAM_MB = '8192';
    try {
      const throttledRes = await buildAndTest({
        cwd: PLUGIN_ROOT,
        command: 'node',
        args: ['-e', 'console.log(JSON.stringify({cargo:process.env.CARGO_BUILD_JOBS,cmake:process.env.CMAKE_BUILD_PARALLEL_LEVEL}))'],
        timeoutSec: 20,
      });
      assert.equal(throttledRes.ok, true);
      assert.equal(throttledRes.ramThrottled, true);
      assert.ok(throttledRes.tail.some((l) => l.includes('"cargo":"2"') && l.includes('"cmake":"2"')));

      process.env.FILA_MIN_FREE_RAM_MB = '0';
      const normalRes = await buildAndTest({
        cwd: PLUGIN_ROOT,
        command: 'node',
        args: ['-e', 'console.log("ok")'],
        timeoutSec: 20,
      });
      assert.equal(normalRes.ramThrottled, false);
    } finally {
      if (prevMinRam === undefined) delete process.env.FILA_MIN_FREE_RAM_MB;
      else process.env.FILA_MIN_FREE_RAM_MB = prevMinRam;
      if (prevCargoJobs === undefined) delete process.env.CARGO_BUILD_JOBS;
      else process.env.CARGO_BUILD_JOBS = prevCargoJobs;
      if (prevCmakePar === undefined) delete process.env.CMAKE_BUILD_PARALLEL_LEVEL;
      else process.env.CMAKE_BUILD_PARALLEL_LEVEL = prevCmakePar;
      if (prevTestMetrics === undefined) delete process.env.FILA_TEST_METRICS;
      else process.env.FILA_TEST_METRICS = prevTestMetrics;
    }

    // 4. resolveAgyProbeBin picks newest candidate & MCP configs register "probe"
    delete process.env.AGY_PROBE_BIN;
    const oldBin = path.join(tmpProbe, 'old', 'agy-probe.exe');
    const newBin = path.join(tmpProbe, 'new', 'agy-probe.exe');
    fs.mkdirSync(path.dirname(oldBin), { recursive: true });
    fs.mkdirSync(path.dirname(newBin), { recursive: true });
    fs.writeFileSync(oldBin, 'old');
    fs.writeFileSync(newBin, 'new');
    const tOld = new Date(Date.now() - 60_000);
    const tNew = new Date(Date.now() - 5_000);
    fs.utimesSync(oldBin, tOld, tOld);
    fs.utimesSync(newBin, tNew, tNew);
    assert.equal(resolveAgyProbeBin({ bypassCache: true, candidatesOverride: [oldBin, newBin] }), newBin);

    const repoRoot = path.resolve(PLUGIN_ROOT, '..', '..');
    const rootMcp = JSON.parse(fs.readFileSync(path.join(repoRoot, 'mcp_config.json'), 'utf8'));
    assert.equal(rootMcp.mcpServers?.probe?.command, 'node');
    assert.deepEqual(rootMcp.mcpServers?.probe?.args, ['${PLUGIN_ROOT}/modules/shared/agy-probe-launcher.mjs', 'mcp']);

    const claudeMcp = JSON.parse(fs.readFileSync(path.join(repoRoot, 'claude', 'mcp.json'), 'utf8'));
    assert.equal(claudeMcp.mcpServers?.probe?.command, 'node');
    assert.deepEqual(claudeMcp.mcpServers?.probe?.args, ['${CLAUDE_PLUGIN_ROOT}/modules/shared/agy-probe-launcher.mjs', 'mcp']);
    assert.ok(claudeMcp.mcpServers?.vision, 'claude/mcp.json must preserve vision server');

    // 5. Real sampleSystemMetricsAsync (without FILA_TEST_METRICS) returns valid CPU/RAM telemetry,
    //    forceFresh performs a fresh sample, GPU stdout parser handles [N/A]/empty lines, 90.0 vs 90.1 boundary,
    //    isPerfMeasurementJob ignores cargo build --bin perfhelper, and hooks emit --sozinho for Medição.
    const savedTestMetrics = process.env.FILA_TEST_METRICS;
    delete process.env.FILA_TEST_METRICS;
    try {
      const { isPerfMeasurementJob, parseGpuUtilizationStdout, sampleSystemMetricsAsync } = await import('../lib/queue.mjs');
      assert.equal(parseGpuUtilizationStdout('[N/A]\r\n'), null);
      assert.equal(parseGpuUtilizationStdout('\r\n'), null);
      assert.equal(parseGpuUtilizationStdout('25\r\n40\r\n'), 40);

      assert.equal(isPerfMeasurementJob({ tipo: 'Build', cmd: 'cargo build --release --bin perfhelper' }), false);
      assert.equal(isPerfMeasurementJob({ tipo: 'Teste', cmd: 'cargo test -p perfhelper' }), false);
      assert.equal(isPerfMeasurementJob({ cmd: 'perfhelper profile --repo x' }), true);
      assert.equal(isPerfMeasurementJob({ tipo: 'Medição', cmd: 'node x.mjs' }), true);

      const perfHook = processPreToolUse({
        cwd: '/tmp/bof4',
        toolCall: { name: 'run_command', args: { CommandLine: 'python scripts/medir.py -n 5 -- echo 1' } },
      });
      assert.match(perfHook.overwrite?.CommandLine || '', /--tipo Medição.*--sozinho/);

      const exact90 = await acquireQueueSlot({
        nome: 'exact-90',
        tipo: 'Build',
        pollMs: 25,
        admitStaggerMs: 0,
        metricsFn: () => ({ cpuPct: 90.0, gpuPct: 90.0, ramPct: 90.0, freeRamMb: 4096, totalRamMb: 32768 }),
      });
      exact90.release(0);

      let over90Blocked = true;
      let waitingReasons = [];
      let m90 = { cpuPct: 90.1, gpuPct: 10, ramPct: 40, freeRamMb: 16384, totalRamMb: 32768 };
      const over90P = acquireQueueSlot({
        nome: 'over-90',
        tipo: 'Build',
        pollMs: 25,
        admitStaggerMs: 0,
        metricsFn: () => m90,
        onWaiting: ({ reason }) => waitingReasons.push(reason),
      }).then((s) => {
        over90Blocked = false;
        return s;
      });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(over90Blocked, true);
      assert.ok(waitingReasons.includes('overloaded'));
      m90 = { cpuPct: 20, gpuPct: 10, ramPct: 40, freeRamMb: 16384, totalRamMb: 32768 };
      const over90Slot = await over90P;
      assert.equal(over90Blocked, false);
      over90Slot.release(0);

      const liveMetrics = await sampleSystemMetricsAsync({ queueDir: tmpFila, forceFresh: true });
      assert.ok(Number.isFinite(liveMetrics.cpuPct) && liveMetrics.cpuPct >= 0 && liveMetrics.cpuPct <= 100);
      assert.ok(Number.isFinite(liveMetrics.ramPct) && liveMetrics.ramPct > 0 && liveMetrics.ramPct <= 100);
      assert.ok(liveMetrics.gpuPct === null || (Number.isFinite(liveMetrics.gpuPct) && liveMetrics.gpuPct >= 0 && liveMetrics.gpuPct <= 100));

      const t0 = Date.now();
      const fresh2 = await sampleSystemMetricsAsync({ queueDir: tmpFila, forceFresh: true });
      assert.ok(Date.now() - t0 >= 200, 'forceFresh must measure a fresh CPU window instead of reusing stale totals');
      assert.ok(Number.isFinite(fresh2.cpuPct));
    } finally {
      if (savedTestMetrics === undefined) delete process.env.FILA_TEST_METRICS;
      else process.env.FILA_TEST_METRICS = savedTestMetrics;
    }
  } finally {
    if (prevScripts === undefined) delete process.env.RECOMP_LAB_SCRIPTS_DIR;
    else process.env.RECOMP_LAB_SCRIPTS_DIR = prevScripts;
    if (prevFila === undefined) delete process.env.FILA_BUILD_DIR;
    else process.env.FILA_BUILD_DIR = prevFila;
    if (prevProbeEnv === undefined) delete process.env.AGY_PROBE_BIN;
    else process.env.AGY_PROBE_BIN = prevProbeEnv;
    fs.rmSync(emptyScripts, { recursive: true, force: true });
    fs.rmSync(tmpFila, { recursive: true, force: true });
    fs.rmSync(tmpProbe, { recursive: true, force: true });
  }
});

test('19. a busy claim lock keeps requests waiting in order, honors waitTimeoutMs, and an ownerless lock is recovered', async () => {
  const tmpFila = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-claim-'));
  const keep = ['FILA_BUILD_DIR', 'FILA_TEST_METRICS'].map((k) => [k, process.env[k]]);
  process.env.FILA_BUILD_DIR = tmpFila;
  process.env.FILA_TEST_METRICS = JSON.stringify({ cpuPct: 20, gpuPct: 15, ramPct: 40 });
  const lockDir = path.join(tmpFila, '.claim.lock');
  const holdLock = () => {
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, at: Date.now() }));
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const base = { tipo: 'Teste', peso: 1, pollMs: 40, minFreeRamMb: 0, admitStaggerMs: 0 };

  try {
    holdLock();
    const order = [];
    const errors = [];
    const start = (nome) => acquireQueueSlot({ ...base, nome }).then(
      (s) => { order.push(nome); s.release(0); },
      (err) => errors.push(`${nome}: ${err.message}`),
    );
    const first = start('first');
    await sleep(20);
    const second = start('second');

    const t0 = Date.now();
    await assert.rejects(acquireQueueSlot({ ...base, nome: 'limit', prioridade: true, waitTimeoutMs: 300 }), /Timeout aguardando vaga/);
    assert.ok(Date.now() - t0 < 4000, 'waitTimeoutMs must hold while the lock is busy');

    await sleep(5600);
    assert.deepEqual(errors, []);
    assert.equal(queueStatus().waitingCount, 2, 'both requests must still be in the queue');
    fs.rmSync(lockDir, { recursive: true, force: true });
    await Promise.all([first, second]);
    assert.deepEqual(errors, []);
    assert.deepEqual(order, ['first', 'second']);

    // Owner died between creating the lock and signing it
    fs.mkdirSync(lockDir);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockDir, old, old);
    (await acquireQueueSlot({ ...base, nome: 'recover', waitTimeoutMs: 5000 })).release(0);

    // A deleted queue folder is an error, not an endless wait
    holdLock();
    const orphan = assert.rejects(acquireQueueSlot({ ...base, nome: 'orphan', waitTimeoutMs: 5000 }), /ENOENT/);
    await sleep(100);
    fs.rmSync(tmpFila, { recursive: true, force: true });
    await orphan;
  } finally {
    for (const [k, v] of keep) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpFila, { recursive: true, force: true });
  }
});

test('20. jobs start below normal priority; measurements start at normal even from a lowered agent', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-prio-'));
  const saved = { RECOMP_LAB_SCRIPTS_DIR: process.env.RECOMP_LAB_SCRIPTS_DIR, FILA_BUILD_DIR: process.env.FILA_BUILD_DIR };
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env.RECOMP_LAB_SCRIPTS_DIR = dir;
  process.env.FILA_BUILD_DIR = path.join(dir, 'fila');
  const { PRIORITY_NORMAL, PRIORITY_BELOW_NORMAL } = os.constants.priority;

  // The job opens a grandchild, which is what compilers and games do.
  const neto = path.join(dir, 'neto.mjs');
  fs.writeFileSync(neto, 'import os from "node:os"; console.log("prio=" + os.getPriority());');
  const job = path.join(dir, 'job.mjs');
  fs.writeFileSync(job, `import { spawnSync } from 'node:child_process'; spawnSync(process.execPath, [${JSON.stringify(neto)}], { stdio: 'inherit' });`);
  const read = (text) => Number(String(text).match(/prio=(-?\d+)/)?.[1]);

  const before = os.getPriority();
  const viaMcp = await buildAndTest({ cwd: dir, command: process.execPath, args: [job], timeoutSec: 60 });
  assert.equal(read(viaMcp.tail.join('\n')), PRIORITY_BELOW_NORMAL);
  assert.equal(os.getPriority(), before, 'the server keeps its own priority');

  const fila = path.join(PLUGIN_ROOT, 'bin/fila-exec.mjs');
  const viaCli = (...flags) => read(spawnSync(process.execPath, [fila, '--nome', 'prio', ...flags, '--', process.execPath, job], { encoding: 'utf8' }).stdout);
  assert.equal(viaCli('--tipo', 'Build'), PRIORITY_BELOW_NORMAL);
  if (process.platform !== 'win32') return; // raising the priority back needs root there

  const lowered = path.join(dir, 'agente.mjs');
  fs.writeFileSync(lowered, `import os from 'node:os'; import { spawnSync } from 'node:child_process';
os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
spawnSync(process.execPath, process.argv.slice(2), { stdio: 'inherit' });`);
  const solo = spawnSync(process.execPath, [lowered, fila, '--nome', 'prio', '--tipo', 'Medição', '--sozinho', '--', process.execPath, job], { encoding: 'utf8' });
  assert.equal(read(solo.stdout), PRIORITY_NORMAL, solo.stderr);
});

test('21. runVisualQaForCaptures attaches compact visualQa summary, respects visualQa=false, and fails open when binary absent', async () => {
  const { extractAllFotoPathsFromSteps, runVisualQaForCaptures } = await import('../lib/runners.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-vqa-'));
  try {
    const png1 = path.join(tmp, 'a.png');
    const png2 = path.join(tmp, 'b.png');
    fs.writeFileSync(png1, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(png2, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    assert.deepEqual(
      extractAllFotoPathsFromSteps(['esperar 10', 'foto a.png', 'foto --modo hires b.png', 'foto a.png'], tmp),
      [png1, png2],
    );

    // Opt-out returns null
    assert.equal(await runVisualQaForCaptures([png1], { visualQa: false }), null);

    // Missing binary fails open cleanly (null)
    assert.equal(await runVisualQaForCaptures([png1], { binOverride: '' }), null);

    // Mock agy-vision CLI returning compact JSON with defects
    const mockJs = path.join(tmp, 'mock-av.cjs');
    fs.writeFileSync(
      mockJs,
      `const fs = require('fs'), path = require('path');
const outIdx = process.argv.indexOf('--out-dir');
const outDir = outIdx >= 0 ? process.argv[outIdx + 1] : '';
const diag = outDir ? path.join(outDir, 'diag_summary.png') : null;
if (diag) fs.writeFileSync(diag, 'fake');
console.log(JSON.stringify({
  verdict: 'FIX_AND_RETRY',
  passed: false,
  defect_count: 2,
  top_defects: [
    { rule_id: 'UI_TEXT_CLIPPING_EDGE', severity: 'error', fix_hint: 'Increase container width' },
    { rule_id: 'TEX_ALPHA_FRINGE_HALO', severity: 'warning', fix_hint: 'Premultiply RGB alpha' }
  ],
  diag_sheet: diag,
  visual_inspector_model: 'flash'
}));`,
      'utf8',
    );

    const res = await runVisualQaForCaptures([png1, png2], {
      binOverride: [process.execPath, mockJs],
      outDir: path.join(tmp, 'out'),
    });
    assert.ok(res);
    assert.equal(res.passed, false);
    assert.equal(res.defectCount, 2);
    assert.equal(res.verdict, 'FIX_AND_RETRY');
    assert.equal(res.topDefects.length, 2);
    assert.equal(res.topDefects[0].rule, 'UI_TEXT_CLIPPING_EDGE');
    assert.ok(res.diagSheet && res.diagSheet.endsWith('diag_summary.png'));
    assert.equal(res.recommendedModel, 'flash');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('22. buildAcceleratorEnv detects/injects sccache/ccache/lld-link safely and lightweight jobs use 200ms stagger', async () => {
  const { buildAcceleratorEnv, detectBuildAccelerators } = await import('../lib/runners.mjs');
  const { DEFAULT_LIGHT_ADMIT_STAGGER_MS } = await import('../lib/queue.mjs');

  assert.equal(DEFAULT_LIGHT_ADMIT_STAGGER_MS, 200);

  // Full accelerator injection when present & not overridden
  const full = buildAcceleratorEnv({
    command: 'cargo',
    ambiente: 'auto',
    baseEnv: {},
    accelerators: { sccache: 'C:/bin/sccache.exe', ccache: 'C:/bin/ccache.exe', lldLink: 'C:/bin/lld-link.exe' },
  });
  assert.equal(full.env.RUSTC_WRAPPER, 'C:/bin/sccache.exe');
  assert.equal(full.env.CMAKE_C_COMPILER_LAUNCHER, 'C:/bin/sccache.exe');
  assert.equal(full.env.CMAKE_CXX_COMPILER_LAUNCHER, 'C:/bin/sccache.exe');
  if (process.platform === 'win32') {
    assert.equal(full.env.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER, 'C:/bin/lld-link.exe');
  }

  // Fallback to ccache for CMake when sccache absent
  const ccacheOnly = buildAcceleratorEnv({
    command: 'cmake',
    ambiente: 'recomp',
    baseEnv: {},
    accelerators: { sccache: '', ccache: 'C:/bin/ccache.exe', lldLink: '' },
  });
  assert.equal(ccacheOnly.env.RUSTC_WRAPPER, undefined);
  assert.equal(ccacheOnly.env.CMAKE_C_COMPILER_LAUNCHER, 'C:/bin/ccache.exe');
  assert.equal(ccacheOnly.env.CMAKE_CXX_COMPILER_LAUNCHER, 'C:/bin/ccache.exe');

  // Never overwrites explicit user env vars & respects ambiente="nenhum"
  const preserved = buildAcceleratorEnv({
    command: 'cargo',
    ambiente: 'auto',
    baseEnv: { RUSTC_WRAPPER: 'custom-wrapper', CMAKE_C_COMPILER_LAUNCHER: 'my-cc' },
    accelerators: { sccache: 'C:/bin/sccache.exe', ccache: '', lldLink: '' },
  });
  assert.equal(preserved.env.RUSTC_WRAPPER, undefined);
  assert.equal(preserved.env.CMAKE_C_COMPILER_LAUNCHER, undefined);
  assert.equal(preserved.env.CMAKE_CXX_COMPILER_LAUNCHER, 'C:/bin/sccache.exe');

  const disabled = buildAcceleratorEnv({
    command: 'cargo',
    ambiente: 'nenhum',
    baseEnv: {},
    accelerators: { sccache: 'C:/bin/sccache.exe', ccache: 'C:/bin/ccache.exe', lldLink: 'C:/bin/lld-link.exe' },
  });
  assert.deepEqual(disabled, { env: {}, active: [] });

  // Graceful no-op when nothing installed
  const empty = buildAcceleratorEnv({
    command: 'cargo',
    ambiente: 'auto',
    baseEnv: {},
    accelerators: { sccache: '', ccache: '', lldLink: '' },
  });
  assert.deepEqual(empty, { env: {}, active: [] });

  // Host detection returns structured object without throwing
  const detected = detectBuildAccelerators({ bypassCache: true });
  assert.equal(typeof detected.sccache, 'string');
  assert.equal(typeof detected.ccache, 'string');
  assert.equal(typeof detected.lldLink, 'string');
});

test('23. recomp-lab MCP server drains aborted build_and_test slot.release() on stdin EOF leaving zero orphan fichas', async () => {
  const emptyScripts = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-eof-s-'));
  const tmpFila = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-eof-f-'));
  const child = spawn(process.execPath, ['bin/server.mjs'], {
    cwd: PLUGIN_ROOT,
    env: {
      ...process.env,
      RECOMP_LAB_SCRIPTS_DIR: emptyScripts,
      FILA_BUILD_DIR: tmpFila,
      AGY_TOOLKIT_DISABLE_ACTIVITY: '1',
      RECOMP_LAB_ADMIT_STAGGER_MS: '0',
      RECOMP_LAB_LIGHT_ADMIT_STAGGER_MS: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  try {
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'build_and_test',
          arguments: {
            cwd: PLUGIN_ROOT,
            command: process.execPath,
            args: ['-e', 'setTimeout(() => {}, 20000)'],
            name: 'eof-drain-test',
            ambiente: 'nenhum',
            timeoutSec: 30,
          },
        },
      }) + '\n',
    );

    // Wait until the queue slot ficha appears on disk
    const fichasDir = path.join(tmpFila, 'fichas');
    const deadline = Date.now() + 8000;
    let sawFicha = false;
    while (Date.now() < deadline) {
      if (fs.existsSync(fichasDir)) {
        const files = fs.readdirSync(fichasDir).filter((n) => n.endsWith('.json'));
        if (files.length > 0) {
          sawFicha = true;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(sawFicha, true, 'expected running build_and_test to create a queue ficha');

    // Close stdin abruptly (MCP client disconnect) and wait for server exit
    const exitCode = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('server did not exit within 6s after stdin EOF')), 6000);
      child.once('close', (code) => {
        clearTimeout(t);
        resolve(code);
      });
      child.stdin.end();
    });
    assert.equal(exitCode, 0);

    // Zero orphan fichas must remain after server exits
    const leftover = fs.existsSync(fichasDir)
      ? fs.readdirSync(fichasDir).filter((n) => n.endsWith('.json'))
      : [];
    assert.deepEqual(leftover, [], `expected slot.release() to clean all fichas before exit, found: ${leftover}`);
  } finally {
    try {
      child.kill();
    } catch {
      // ignore
    }
    fs.rmSync(emptyScripts, { recursive: true, force: true });
    fs.rmSync(tmpFila, { recursive: true, force: true });
  }
});

test('Phase 2/3: resolveIncrementalCommand narrows node --test & cargo test safely and falls back cleanly', async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-inc-'));
  const emptyScripts = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-inc-scripts-'));
  const tmpFila = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-inc-fila-'));
  const prevScripts = process.env.RECOMP_LAB_SCRIPTS_DIR;
  const prevFila = process.env.FILA_BUILD_DIR;
  process.env.RECOMP_LAB_SCRIPTS_DIR = emptyScripts;
  process.env.FILA_BUILD_DIR = tmpFila;

  try {
    fs.mkdirSync(path.join(tmpRepo, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmpRepo, 'crates', 'av-cli', 'tests'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'crates', 'av-cli', 'Cargo.toml'), '[package]\nname = "custom-av-pkg"\nversion = "0.1.0"\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpRepo, 'tests', 'alpha.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('alpha ok', () => assert.equal(1, 1));\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpRepo, 'tests', 'unrelated_failing.test.mjs'),
      "import test from 'node:test';\ntest('boom', () => { throw new Error('should not run when narrowed'); });\n",
      'utf8',
    );
    fs.writeFileSync(path.join(tmpRepo, 'tests', 'integ_a.rs'), '#[test] fn ok() {}\n', 'utf8');
    fs.writeFileSync(path.join(tmpRepo, 'crates', 'av-cli', 'tests', 'ledger_it.rs'), '#[test] fn ok() {}\n', 'utf8');
    fs.writeFileSync(path.join(tmpRepo, 'src', 'lib.rs'), 'pub fn x() {}\n', 'utf8');

    // 1. node --test narrowed to recommendedTests while preserving flags
    const n1 = resolveIncrementalCommand({
      cwd: tmpRepo,
      command: 'node',
      args: ['--test', '--test-reporter=spec'],
      incremental: true,
      changedFiles: ['src/lib.js'],
      engineCaller: () => ({ used: true, ok: true, result: { recommendedTests: ['tests/alpha.test.mjs'] } }),
    });
    assert.equal(n1.narrowed, true);
    assert.deepEqual(n1.args, ['--test', '--test-reporter=spec', 'tests/alpha.test.mjs']);

    // 2. node --test with out-of-scope target falls back cleanly
    const nOutOfScope = resolveIncrementalCommand({
      cwd: tmpRepo,
      command: 'node',
      args: ['--test', 'other_dir'],
      incremental: true,
      changedFiles: ['src/lib.js'],
      engineCaller: () => ({ used: true, ok: true, result: { recommendedTests: ['tests/alpha.test.mjs'] } }),
    });
    assert.equal(nOutOfScope.narrowed, false);
    assert.equal(nOutOfScope.reason, 'no_matching_tests');

    // 3. cargo test parses Cargo.toml package name (directory av-cli != package custom-av-pkg)
    const cCrate = resolveIncrementalCommand({
      cwd: tmpRepo,
      command: 'cargo',
      args: ['test', '--', '--nocapture'],
      incremental: true,
      changedFiles: ['crates/av-cli/src/main.rs'],
      engineCaller: () => ({
        used: true,
        ok: true,
        result: { recommendedTests: ['crates/av-cli/tests/ledger_it.rs'] },
      }),
    });
    assert.equal(cCrate.narrowed, true);
    assert.deepEqual(cCrate.args, ['test', '-p', 'custom-av-pkg', '--test', 'ledger_it', '--', '--nocapture']);

    // 3b. cargo test --workspace falls back safely instead of mixing --workspace and -p
    const cWorkspace = resolveIncrementalCommand({
      cwd: tmpRepo,
      command: 'cargo',
      args: ['test', '--workspace'],
      incremental: true,
      changedFiles: ['crates/av-cli/src/main.rs'],
      engineCaller: () => ({ used: true, ok: true, result: { recommendedTests: ['crates/av-cli/tests/ledger_it.rs'] } }),
    });
    assert.equal(cWorkspace.narrowed, false);
    assert.equal(cWorkspace.reason, 'command_not_narrowable');

    // 3c. cargo test NEVER mixes root tests/*.rs with crates/<pkg>/tests/*.rs in one broken command
    const cMixed = resolveIncrementalCommand({
      cwd: tmpRepo,
      command: 'cargo',
      args: ['test'],
      incremental: true,
      changedFiles: ['src/lib.rs', 'crates/av-cli/src/main.rs'],
      engineCaller: () => ({
        used: true,
        ok: true,
        result: { recommendedTests: ['tests/integ_a.rs', 'crates/av-cli/tests/ledger_it.rs'] },
      }),
    });
    assert.equal(cMixed.narrowed, false);
    assert.equal(cMixed.reason, 'no_safe_cargo_targets');

    // 4. cargo test falls back when only non-crate src file returned (to avoid missing unit tests)
    const cFallback = resolveIncrementalCommand({
      cwd: tmpRepo,
      command: 'cargo',
      args: ['test'],
      incremental: true,
      changedFiles: ['src/lib.rs'],
      engineCaller: () => ({ used: true, ok: true, result: { recommendedTests: ['src/lib.rs'] } }),
    });
    assert.equal(cFallback.narrowed, false);
    assert.equal(cFallback.reason, 'no_safe_cargo_targets');

    // 5. Non-narrowable command falls back cleanly
    const cm = resolveIncrementalCommand({
      cwd: tmpRepo,
      command: 'cmake',
      args: ['--build', 'build'],
      incremental: true,
      changedFiles: ['src/lib.rs'],
    });
    assert.equal(cm.narrowed, false);
    assert.equal(cm.reason, 'command_not_narrowable');

    // 6. Real buildAndTest execution with incremental: true runs ONLY alpha.test.mjs (skipping unrelated_failing.test.mjs)
    const resInc = await buildAndTest(
      {
        cwd: tmpRepo,
        command: process.execPath,
        args: ['--test', 'tests'],
        ambiente: 'nenhum',
        incremental: true,
      },
      {
        changedFiles: ['src/lib.js'],
        engineCaller: () => ({ used: true, ok: true, result: { recommendedTests: ['tests/alpha.test.mjs'] } }),
      },
    );
    assert.equal(resInc.ok, true);
    assert.equal(resInc.incremental?.narrowed, true);
    assert.deepEqual(resInc.incremental?.matchedTests, ['tests/alpha.test.mjs']);
  } finally {
    if (prevScripts === undefined) delete process.env.RECOMP_LAB_SCRIPTS_DIR;
    else process.env.RECOMP_LAB_SCRIPTS_DIR = prevScripts;
    if (prevFila === undefined) delete process.env.FILA_BUILD_DIR;
    else process.env.FILA_BUILD_DIR = prevFila;
    fs.rmSync(tmpRepo, { recursive: true, force: true });
    fs.rmSync(emptyScripts, { recursive: true, force: true });
    fs.rmSync(tmpFila, { recursive: true, force: true });
  }
});

test('Phase 2/3: build_and_test async:true returns immediately with jobId & logPath, and queue_status(jobId) retrieves slimmed result', async () => {
  const emptyScripts = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-async-scripts-'));
  const tmpFila = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-async-fila-'));
  const serverPath = path.join(PLUGIN_ROOT, 'bin', 'server.mjs');

  const child = spawn(process.execPath, [serverPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      RECOMP_LAB_SCRIPTS_DIR: emptyScripts,
      FILA_BUILD_DIR: tmpFila,
      RECOMP_LAB_REPLY_MS: '15000',
    },
    windowsHide: true,
  });

  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  const rpc = (id, method, params) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout id=${id}`)), 10000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    const initRes = await rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
    assert.ok(initRes.result?.serverInfo);

    // Schema exposes incremental and async properties
    const toolsList = await rpc(2, 'tools/list', {});
    const btTool = (toolsList.result?.tools || []).find((t) => t.name === 'build_and_test');
    assert.ok(btTool?.inputSchema?.properties?.incremental, 'build_and_test must expose incremental');
    assert.ok(btTool?.inputSchema?.properties?.async, 'build_and_test must expose async');

    // Call build_and_test with async:true on a 450ms command and measure latency
    const t0 = Date.now();
    const asyncCall = await rpc(3, 'tools/call', {
      name: 'build_and_test',
      arguments: {
        cwd: PLUGIN_ROOT,
        command: process.execPath,
        args: ['-e', 'setTimeout(() => { console.log("ok line 1"); console.log("warning: synthetic warn"); }, 450)'],
        ambiente: 'nenhum',
        async: true,
      },
    });
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 250, `async:true must return immediately (<250ms), took ${elapsedMs}ms`);
    const scStart = JSON.parse(asyncCall.result?.content?.[0]?.text || 'null');
    assert.equal(scStart?.running, true);
    assert.ok(scStart?.jobId);
    assert.ok(scStart?.logPath);
    assert.equal(scStart?.statusHint, 'Call queue_status(jobId)');

    // Wait via queue_status(jobId) for final result
    const doneCall = await rpc(4, 'tools/call', {
      name: 'queue_status',
      arguments: { jobId: scStart.jobId },
    });
    const scDone = JSON.parse(doneCall.result?.content?.[0]?.text || 'null');
    assert.equal(scDone?.ok, true);
    assert.equal(scDone?.logPath, scStart.logPath);
    assert.equal(fs.existsSync(scDone.logPath), true);
    assert.ok(scDone.warnings.some((w) => w.includes('synthetic warn')));

    // Verify slim_output compression preserves 100% of unique errors & warnings across repetitive noise
    const noisyLines = [
      ...Array.from({ length: 120 }, (_, i) => `[${i}/120] Building CXX object foo_${i}.cpp.obj`),
      'src/bar.cpp(42): error C2065: undeclared identifier',
      'src/bar.cpp(42): error C2065: undeclared identifier',
      'src/baz.cpp(19): warning C4996: deprecated symbol',
      ...Array.from({ length: 100 }, (_, i) => `Linking module_${i}...`),
    ].join('\n');
    const slimParsed = parseDirectBuildOutput(noisyLines, { command: 'cmake --build build', exitCode: 2 });
    assert.ok(slimParsed.errors.some((e) => e.includes('C2065')), 'must retain unique error C2065');
    assert.ok(slimParsed.warnings.some((w) => w.includes('C4996')), 'must retain unique warning C4996');
  } finally {
    try {
      child.stdin.end();
      await new Promise((r) => setTimeout(r, 150));
      child.kill();
    } catch {
      // ignore
    }
    fs.rmSync(emptyScripts, { recursive: true, force: true });
    fs.rmSync(tmpFila, { recursive: true, force: true });
  }
});

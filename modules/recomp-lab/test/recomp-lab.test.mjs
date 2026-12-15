import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  FILA_SCRIPT,
  MEDIR_SCRIPT,
  buildAndTest,
  buildGameSmokeArgs,
  buildPerfInvocationArgs,
  extractFotoPathFromSteps,
  gameSmoke,
  parseDirectBuildOutput,
  parseFilaResumo,
  perfRun,
  queueStatus,
  runSpawnAsync,
} from '../lib/runners.mjs';
import { acquireQueueSlot, detectHeavyBuildCommand } from '../lib/queue.mjs';
import { processPreToolUse } from '../hooks/pre-tool-use.mjs';
import { spawn } from 'node:child_process';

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

test('4. build_and_test and perf_run execute live via isolated fila-build.ps1 + medir.py (with clean-PC fallback stubs)', async () => {
  const tmpFila = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-live-'));
  const prevDir = process.env.FILA_BUILD_DIR;
  const prevScripts = process.env.RECOMP_LAB_SCRIPTS_DIR;
  process.env.FILA_BUILD_DIR = tmpFila;
  try {
    // Use real ~/.claude/scripts if installed; otherwise spin up isolated stubs so tests pass on clean PCs too
    const hasRealScripts = fs.existsSync(FILA_SCRIPT) && fs.existsSync(MEDIR_SCRIPT);
    if (!hasRealScripts) {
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
      fs.writeFileSync(
        path.join(stubDir, 'medir.py'),
        [
          'import json, sys',
          'args = sys.argv[1:]',
          'jpath = args[args.index("--json") + 1]',
          'with open(jpath, "w", encoding="utf-8") as f:',
          '    json.dump({"A": {"mediana": 60}, "B": {"mediana": 60}, "comparacao": {"veredito": "dentro do ruído"}}, f)',
        ].join('\n'),
        'utf8',
      );
      process.env.RECOMP_LAB_SCRIPTS_DIR = stubDir;
    }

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

test('11. default Build/Teste jobs serialize exclusively (4/4), preserve cross-format FIFO, and recover stale claim locks', async () => {
  const emptyScripts = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-nofila3-'));
  const tmpFila = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-4pt-'));
  const prevScripts = process.env.RECOMP_LAB_SCRIPTS_DIR;
  const prevFila = process.env.FILA_BUILD_DIR;
  process.env.RECOMP_LAB_SCRIPTS_DIR = emptyScripts;
  process.env.FILA_BUILD_DIR = tmpFila;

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

    // Two concurrent default jobs (no peso passed) must NOT overlap (4/4 exclusive)
    const eventsFile = path.join(tmpFila, 'events2.jsonl');
    const script =
      'const fs=require("fs");' +
      'const [file,tag]=process.argv.slice(1);' +
      'fs.appendFileSync(file, JSON.stringify({tag, ev:"start", ts:Date.now()})+"\\n");' +
      'setTimeout(()=>{fs.appendFileSync(file, JSON.stringify({tag, ev:"end", ts:Date.now()})+"\\n");}, 150);';

    const p1 = buildAndTest({ cwd: PLUGIN_ROOT, name: 'build-1', tipo: 'Build', command: 'node', args: ['-e', script, eventsFile, 'B1'], timeoutSec: 30 });
    await new Promise((r) => setTimeout(r, 40));
    const p2 = buildAndTest({ cwd: PLUGIN_ROOT, name: 'test-2', tipo: 'Teste', command: 'node', args: ['-e', script, eventsFile, 'T2'], timeoutSec: 30 });

    await new Promise((r) => setTimeout(r, 40));
    const mid = queueStatus();
    assert.equal(mid.usedPoints, 4);
    assert.equal(mid.runningCount, 1);
    assert.equal(mid.waitingCount, 1);
    assert.notEqual(mid.running[0].pid, process.pid, 'Monitor should see spawned childPid while running');

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);

    const evs = fs.readFileSync(eventsFile, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const b1End = evs.find((e) => e.tag === 'B1' && e.ev === 'end').ts;
    const t2Start = evs.find((e) => e.tag === 'T2' && e.ev === 'start').ts;
    assert.ok(t2Start >= b1End, `Expected T2 (${t2Start}) to wait until B1 ended (${b1End})`);

    // Head-of-line order: a 2pt job arriving after a 4pt waiter must NOT jump ahead while a 2pt job runs
    const order = [];
    const holder = await acquireQueueSlot({ nome: 'holder-2', peso: 2, pollMs: 30 });
    const waiter4 = acquireQueueSlot({ nome: 'waiter-4', peso: 4, pollMs: 30 }).then((s) => {
      order.push('waiter-4');
      s.release(0);
    });
    await new Promise((r) => setTimeout(r, 45));
    const waiter2 = acquireQueueSlot({ nome: 'waiter-2', peso: 2, pollMs: 30 }).then((s) => {
      order.push('waiter-2');
      s.release(0);
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(order, [], 'waiter-2 must not jump ahead of earlier waiter-4');
    holder.release(0);
    await Promise.all([waiter4, waiter2]);
    assert.deepEqual(order, ['waiter-4', 'waiter-2']);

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
    fs.rmSync(emptyScripts, { recursive: true, force: true });
    fs.rmSync(tmpFila, { recursive: true, force: true });
  }
});

test('12. MCP notifications/cancelled terminates running build_and_test and releases queue slot immediately', async () => {
  const emptyScripts = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-nofila4-'));
  const tmpFila = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-cancel-'));
  try {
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

test('14. perf_run and game_smoke name the missing helper script before doing anything', async () => {
  const emptyScripts = fs.mkdtempSync(path.join(os.tmpdir(), 'recomp-lab-noscripts-'));
  const prevScripts = process.env.RECOMP_LAB_SCRIPTS_DIR;
  process.env.RECOMP_LAB_SCRIPTS_DIR = emptyScripts;
  try {
    await assert.rejects(perfRun({ cwd: PLUGIN_ROOT, cmdA: 'a', cmdB: 'b' }), /medir\.py.*perfhelper/);
    await assert.rejects(gameSmoke({ exe: process.execPath, steps: ['esperar 1'] }), /jogo\.py/);
  } finally {
    if (prevScripts === undefined) delete process.env.RECOMP_LAB_SCRIPTS_DIR;
    else process.env.RECOMP_LAB_SCRIPTS_DIR = prevScripts;
    fs.rmSync(emptyScripts, { recursive: true, force: true });
  }
});

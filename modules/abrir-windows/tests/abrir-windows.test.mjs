import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cleanPsError, normalizePath, runPowerShellOpen } from '../bin/server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_PATH = path.resolve(__dirname, '..', 'bin', 'server.mjs');
const UI_PATH = path.resolve(__dirname, '..', 'ui', 'app.html');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('normalizePath handles quotes, backticks, line fragments, literal %, and file URIs', () => {
  assert.equal(normalizePath(''), '');
  assert.equal(normalizePath('"C:\\src\\agy-toolkit\\package.json"'), path.resolve('C:\\src\\agy-toolkit\\package.json'));
  assert.equal(normalizePath('`C:\\src\\agy-toolkit\\package.json`'), path.resolve('C:\\src\\agy-toolkit\\package.json'));
  assert.equal(normalizePath('C:\\src\\agy-toolkit\\package.json#L10-L20'), path.resolve('C:\\src\\agy-toolkit\\package.json'));
  assert.equal(normalizePath('file:///C:/src/agy-toolkit/package.json#L5'), path.resolve('C:\\src\\agy-toolkit\\package.json'));
  assert.equal(normalizePath('file://C:/src/agy-toolkit/package.json'), path.resolve('C:\\src\\agy-toolkit\\package.json'));
  assert.equal(normalizePath('FILE://C:/src/agy-toolkit/package.json'), path.resolve('C:\\src\\agy-toolkit\\package.json'));
  assert.equal(normalizePath('file:///C:/dir/50%_off.html'), path.resolve('C:\\dir\\50%_off.html'));
});

test('cleanPsError strips CLIXML and runPowerShellOpen surfaces non-zero PowerShell errors cleanly', async () => {
  assert.equal(
    cleanPsError('#< CLIXML\n<Objs><S N="Message">Access denied_x000D_</S></Objs>'),
    'Access denied',
  );
  assert.equal(
    cleanPsError('#< CLIXML\n<Objs><S N="Message">Can&apos;t open &lt;A &amp; B&gt; &quot;file&quot;</S></Objs>'),
    'Can\'t open <A & B> "file"',
  );
  const badScript = Buffer.from("[Console]::Error.WriteLine('Boom test'); exit 1", 'utf16le').toString('base64');
  await assert.rejects(() => runPowerShellOpen('C:\\dummy', 'padrao', false, badScript), /Boom test/);
});

test('abrir-windows MCP server handles mostrar_atalhos, resources/read, null lines, and logs error on missing abrir_externo target', () => {
  const tmp = makeTempDir('agy-abrir-win-');
  try {
    const sampleFile = path.join(tmp, 'sample, [1].html');
    const missingFile = path.join(tmp, 'does_not_exist.html');
    const activityLog = path.join(tmp, 'activity.jsonl');
    fs.writeFileSync(sampleFile, '<h1>ok</h1>', 'utf8');
    fs.writeFileSync(path.join(tmp, 'agy-toolkit.json'), JSON.stringify({ language: 'pt-BR' }), 'utf8');

    const input = [
      'null',
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'mostrar_atalhos', arguments: { caminho: `"${sampleFile}"#L1-L2` } },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'resources/read',
        params: { uri: 'ui://abrir-windows/app.html' },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'abrir_externo', arguments: { caminho: missingFile, modo: 'explorer' } },
      }),
    ].join('\n') + '\n';

    const proc = spawnSync(process.execPath, [SERVER_PATH], {
      input,
      encoding: 'utf8',
      timeout: 10000,
      env: {
        ...process.env,
        AGY_TOOLKIT_CONFIG_DIR: tmp,
        AGY_TOOLKIT_DATA_DIR: tmp,
        AGY_TOOLKIT_ACTIVITY_LOG: activityLog,
      },
    });
    assert.equal(proc.status, 0, proc.stderr);

    const msgs = proc.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(msgs.length, 4);
    const byId = new Map(msgs.map((m) => [m.id, m]));

    const card = byId.get(2)?.result;
    assert.equal(card.structuredContent.itens[0].existe, true);
    assert.equal(card.structuredContent.itens[0].caminho, sampleFile);

    const html = byId.get(3)?.result?.contents?.[0]?.text;
    assert.equal(html, fs.readFileSync(UI_PATH, 'utf8'));
    assert.match(html, /timeoutMs\s*=\s*20000/);
    assert.match(html, /res\?\.isError/);

    assert.equal(byId.get(4)?.error?.code, -32000);
    assert.match(byId.get(4)?.error?.message || '', /Path not found/);

    const events = fs.readFileSync(activityLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const errEv = events.find((e) => e.action === 'abrir_externo' && e.status === 'error');
    assert.ok(errEv, 'expected error event in activity log');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

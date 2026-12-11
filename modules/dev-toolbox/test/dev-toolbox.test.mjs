import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { binInspect } from '../lib/binary.mjs';
import { imgContactSheet, imgInspect } from '../lib/images.mjs';
import { fastFind, fastSearch } from '../lib/search.mjs';
import { readSessionClean } from '../lib/session.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.AGY_TOOLKIT_DISABLE_ACTIVITY = '1';

test('1. fast_search and fast_find work natively with rg and fd', () => {
  const s = fastSearch({ pattern: 'unpackStruct', path: PLUGIN_ROOT, glob: '*.mjs' });
  assert.ok(s.totalReturned >= 2, `expected >=2 matches, got ${s.totalReturned}`);
  assert.ok(s.matches.some((m) => m.includes('binary.mjs')));

  const f = fastFind({ path: PLUGIN_ROOT, ext: 'mjs', type: 'file' });
  assert.ok(f.totalReturned >= 4);
  assert.ok(f.files.some((x) => x.includes('server.mjs')));

  // Pattern starting with '-' must NOT be interpreted as fd flag
  const dashFind = fastFind({ path: PLUGIN_ROOT, pattern: '--exec=calc' });
  assert.equal(dashFind.totalReturned, 0);
});

test('2. img_inspect checks RGBA alpha, bbox, golden diff, and img_contact_sheet creates labeled grid', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-toolbox-img-'));
  try {
    const p1 = path.join(tmp, 'a.png');
    const p2 = path.join(tmp, 'b.png');
    const diffOut = path.join(tmp, 'diff.png');
    const sheetOut = path.join(tmp, 'sheet.png');

    // Create two 64x64 RGBA test images with PIL from pylib
    execFileSync(
      'python',
      [
        '-I',
        '-c',
        `import sys, os; sys.path.insert(0, os.path.expanduser('~/.claude/scripts/pylib')); from PIL import Image; ` +
          `im1 = Image.new('RGBA', (64, 64), (0, 0, 0, 0)); ` +
          `im1.paste((255, 0, 0, 255), (16, 16, 48, 48)); im1.save(r'${p1}'); ` +
          `im2 = im1.copy(); im2.paste((0, 255, 0, 255), (20, 20, 40, 40)); im2.save(r'${p2}')`,
      ],
      { encoding: 'utf8' },
    );

    const insp = imgInspect({ paths: [p1, p2], compareTo: p2, tol: 10, diffOut });
    assert.equal(insp.count, 2);
    assert.equal(insp.images[0].hasAlpha, true);
    assert.equal(insp.images[0].compare.mode, 'RGBA');
    assert.equal(insp.images[0].transparentPct, 75);
    assert.deepEqual(insp.images[0].nonTransparentBbox, [16, 16, 48, 48]);
    assert.ok(insp.images[0].compare.diffPct > 5);
    assert.ok(fs.existsSync(diffOut));

    // Regression: alpha-only difference (same RGB, different A) MUST be detected!
    const pAlpha = path.join(tmp, 'alpha_broken.png');
    execFileSync('python', [
      '-I',
      '-c',
      `import sys, os; sys.path.insert(0, os.path.expanduser('~/.claude/scripts/pylib')); from PIL import Image; ` +
        `im = Image.open(r'${p1}').convert('RGBA'); r,g,b,_ = im.split(); Image.merge('RGBA',(r,g,b,Image.new('L',im.size,255))).save(r'${pAlpha}')`,
    ]);
    const alphaCmp = imgInspect({ path: p1, compareTo: pAlpha, tol: 10 });
    assert.ok(alphaCmp.images[0].compare.diffPct >= 70, `expected alpha diff >=70%, got ${alphaCmp.images[0].compare.diffPct}`);

    const sheet = imgContactSheet({ paths: [p1, p2, path.join(tmp, 'missing.png')], outputPath: sheetOut, cols: 2, tileMax: 128 });
    assert.equal(sheet.count, 2);
    assert.equal(sheet.missing.length, 1);
    assert.equal(sheet.grid, '2x1');
    assert.ok(fs.existsSync(sheetOut));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. bin_inspect detects TIM2 magic, unpacks struct, finds hex, and decodes Shift-JIS strings', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-toolbox-bin-'));
  try {
    const binPath = path.join(tmp, 'sample.tm2');
    const buf = Buffer.alloc(64);
    buf.write('TIM2', 0, 'ascii');
    buf.writeUInt16LE(4, 4);
    buf.writeUInt16LE(1, 6);
    buf.writeUInt32LE(0x12345678, 8);
    // Shift-JIS "あい" + "テスト" at offset 0x20
    Buffer.from([0x82, 0xa0, 0x82, 0xa2, 0x83, 0x65, 0x83, 0x58, 0x83, 0x67, 0x00]).copy(buf, 0x20);
    fs.writeFileSync(binPath, buf);

    const res = binInspect({
      path: binPath,
      offset: '0x0',
      length: 64,
      struct: '=4x2HI',
      findHex: '0x78 0x56 0x34 0x12',
      strings: 'shift-jis',
      minLen: 4,
    });
    assert.equal(res.magic, 'PS2 TIM2 Texture');
    assert.deepEqual(res.struct.values, [4, 1, 0x12345678]);
    assert.deepEqual(res.hexHits, ['0x8']);
    assert.equal(res.hexScanTruncated, false);
    assert.ok(res.strings.some((s) => s.text.includes('あいテスト')));
    assert.throws(() => binInspect({ path: binPath, findHex: '54 ZZ' }), /inválido/);
    assert.throws(() => binInspect({ path: binPath, length: 5, struct: '<IHB' }), /insuficiente/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. read_session_clean streams transcript, searches full text + filesEdited, and strips checkpoint header', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-toolbox-sess-'));
  const convId = '11111111-2222-3333-4444-555555555555';
  const logsDir = path.join(tmp, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  try {
    const tpath = path.join(logsDir, 'transcript.jsonl');
    const longReply = 'Inicio da resposta ' + 'texto '.repeat(70) + 'TOKEN_FINAL_UNICO corrigido.';
    const lines = [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\nCorrigir bug no SPU2\n</USER_REQUEST>' }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        tool_calls: [{ name: 'edit_file', args: { Path: '"K:\\src\\spu2.cpp"' } }],
      }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', response: longReply }),
    ];
    fs.writeFileSync(tpath, lines.join('\n') + '\n', 'utf8');

    const sum = await readSessionClean({ conversationId: convId, appDataDir: tmp, mode: 'summary' });
    assert.equal(sum.userTurns, 1);
    assert.deepEqual(sum.filesEdited, ['K:\\src\\spu2.cpp']);
    assert.equal(sum.latestExchanges[0].user, 'Corrigir bug no SPU2');

    // Regression: search finds token past char 320 AND edited file name
    const hitTail = await readSessionClean({ conversationId: convId, appDataDir: tmp, mode: 'search', query: 'token_final_unico' });
    assert.ok(hitTail.hits.some((h) => h.text.includes('TOKEN_FINAL_UNICO')));
    const hitFile = await readSessionClean({ conversationId: convId, appDataDir: tmp, mode: 'search', query: 'spu2.cpp' });
    assert.deepEqual(hitFile.matchedFilesEdited, ['K:\\src\\spu2.cpp']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. MCP stdio server handshake, tools/list, and live tool call pass', () => {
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
    JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'fast_find', arguments: { path: PLUGIN_ROOT, ext: 'py' } },
    }) +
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
  assert.equal(msgs[0].result.serverInfo.name, 'dev-toolbox');
  assert.equal(msgs[1].result.tools.length, 6);
  const findRes = JSON.parse(msgs[2].result.content[0].text);
  assert.ok(findRes.files.some((f) => f.includes('img_helper.py')));
});

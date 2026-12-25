import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { binInspect } from '../lib/binary.mjs';
import { dataQuery, parseDelimited } from '../lib/data.mjs';
import { imgContactSheet, imgInspect } from '../lib/images.mjs';
import { quickOutline, readSlices } from '../lib/outline.mjs';
import { fastFind, fastSearch, validateReadOnlyGitArgs } from '../lib/search.mjs';
import { readSessionClean } from '../lib/session.mjs';
import { writeSpill } from '../lib/spill.mjs';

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

    // Region: numbers, diff and the saved crop all use only that part
    const crop = path.join(tmp, 'recorte ação.ppm');
    const reg = imgInspect({ path: p1, compareTo: p2, region: [16, 16, 32, 32], colors: 2, saveTo: crop, maxEdge: 16 }).images[0];
    assert.deepEqual([reg.width, reg.height, reg.fullSize], [32, 32, [64, 64]]);
    assert.deepEqual(reg.colors.top, [{ rgba: '#ff0000ff', pct: 100 }]);
    assert.equal(reg.compare.diffPixels, 400);
    assert.deepEqual(reg.saved, { path: crop, width: 16, height: 16 });
    assert.equal(fs.readFileSync(crop).subarray(0, 2).toString(), 'P6');
    assert.throws(() => imgInspect({ path: p1, region: [60, 60, 10, 10] }), /fora da imagem/);
    assert.throws(() => imgInspect({ path: p1, saveTo: p1 }), /própria imagem/);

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
    const multi = binInspect({ path: binPath, findText: ['テスト', 'TIM2'], encoding: 'shift-jis', findHex: 'FF FF' });
    assert.deepEqual(multi.hits, { 'FF FF': [], テスト: ['0x24'], TIM2: ['0x0'] });
    const table = binInspect({ path: binPath, offset: 4, struct: '<2H', count: 2 });
    assert.deepEqual(table.struct.records, [[4, 1], [0x5678, 0x1234]]);
    const tail = binInspect({ path: binPath, offset: 56, struct: 'u16le', stride: 4, count: 9 });
    assert.deepEqual([tail.struct.records.length, tail.struct.endOfFile], [2, true]);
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
  assert.equal(msgs[1].result.tools.length, 11);
  const fastSearchTool = msgs[1].result.tools.find((t) => t.name === 'fast_search');
  const fastFindTool = msgs[1].result.tools.find((t) => t.name === 'fast_find');
  assert.match(fastSearchTool?.description || '', /agy-search/);
  assert.match(fastFindTool?.description || '', /agy-find/);
  assert.ok(msgs[1].result.tools.some((t) => t.name === 'quick_outline'));
  assert.ok(msgs[1].result.tools.some((t) => t.name === 'read_slices'));
  assert.ok(msgs[1].result.tools.some((t) => t.name === 'slim_output'));
  assert.ok(msgs[1].result.tools.some((t) => t.name === 'review_diff'));
  assert.ok(!msgs[2].result.content[0].text.includes('\n  '), 'MCP JSON output must be compact');
  const findRes = JSON.parse(msgs[2].result.content[0].text);
  assert.ok(findRes.files.some((f) => f.includes('img_helper.py')));
});

test('6. data_query describes, filters, groups and reads JSON, JSONL, CSV and TSV', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-toolbox-data-'));
  const file = (name, text) => {
    const p = path.join(tmp, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
    return p;
  };
  try {
    const atlas = file('atlas.json', `\uFEFF${JSON.stringify({
      version: 2,
      textures: { ui_a: { w: 512, size: { h: 64 } }, bg: { w: 128, size: { h: 32 } }, UI_b: { w: 64, size: { h: 16 }, tag: 'x' } },
    })}`);
    const shape = dataQuery({ path: atlas });
    assert.equal(shape.shape[0].data.keys.textures.size, 3);

    const q = dataQuery({ path: atlas, at: 'textures.*', where: ['$key ~ ^ui_', 'w >= 64'], select: ['$key', 'size.h', 'tag'], sort: '-w' });
    assert.deepEqual(q, { total: 3, matched: 2, columns: ['$key', 'size.h', 'tag'], rows: [['ui_a', 64, null], ['UI_b', 16, 'x']] });
    assert.deepEqual(dataQuery({ path: atlas, at: 'textures.*', where: 'tag = null', select: '$key' }).rows, [['ui_a'], ['bg']]);
    assert.equal(dataQuery({ path: atlas, at: 'nada' }).matched, 0);

    // TSV ids keep their zeros; numbers in text still compare as numbers, and 9 sorts before 10
    const tsv = file('t.tsv', 'id\tms\tnote\r\n007\t10\t"a ""b""\tc"\r\n8\t9\t\r\n');
    assert.deepEqual(dataQuery({ path: tsv, where: 'id = 007' }).rows, [['007', '10', 'a "b"\tc']]);
    assert.equal(dataQuery({ path: tsv, where: 'id = 7', limit: 5 }).matched, 0);
    assert.deepEqual(dataQuery({ path: tsv, sort: 'ms', select: 'ms' }).rows, [['9'], ['10']]);
    assert.deepEqual(parseDelimited('a;b\n1;"x\ny"', ';'), [{ a: '1', b: 'x\ny' }]);

    file('runs/1/log.jsonl', '{"ok":true,"ms":10}\n{"ok":false,"ms":30}\n');
    file('runs/2/log.jsonl', '{"ok":true,"ms":20}\n');
    const glob = path.join(tmp, 'runs', '*', 'log.jsonl');
    const g = dataQuery({ path: glob, groupBy: 'ok', stats: 'ms' });
    assert.deepEqual(g.columns, ['ok', 'count', 'ms.sum', 'ms.avg', 'ms.min', 'ms.max']);
    assert.deepEqual(g.rows, [[true, 2, 30, 15, 10, 20], [false, 1, 30, 30, 30, 30]]);
    assert.deepEqual(dataQuery({ path: glob, where: 'ms > 10', select: 'ms' }).rows, [[path.join('1', 'log.jsonl'), 30], [path.join('2', 'log.jsonl'), 20]]);
    file('runs/3/log.jsonl', '{"ok":tru');
    assert.equal(dataQuery({ path: glob, limit: 9 }).errorCount, 1, 'one broken file does not hide the others');

    const big = file('big.json', JSON.stringify(Array.from({ length: 5000 }, (_, i) => ({ i, text: 'x'.repeat(500) }))));
    const page = dataQuery({ path: big, limit: 200 });
    assert.ok(page.truncated && page.matched === 5000 && JSON.stringify(page).length < 14_000);
    const wide = dataQuery({ path: file('wide.json', JSON.stringify(Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`f${i}`, { i }])))), limit: 5 });
    assert.deepEqual([wide.columns.length, wide.moreColumns], [40, 4960]);
    assert.ok(JSON.stringify(wide).length < 14_000);
    const utf16 = path.join(tmp, 'ps5.json');
    fs.writeFileSync(utf16, '\uFEFF[{"nome":"ação"}]', 'utf16le');
    assert.deepEqual(dataQuery({ path: utf16, select: 'nome' }).rows, [['ação']]);
    const huge = path.join(tmp, 'huge.json');
    fs.closeSync(fs.openSync(huge, 'w'));
    fs.truncateSync(huge, 257 * 1024 * 1024);
    assert.throws(() => dataQuery({ paths: [big, huge] }), /limite é 256 MB/);
    assert.throws(() => dataQuery({ path: big, where: 'i > abc' }), /compara números/);
    assert.throws(() => dataQuery({ path: 'relativo.json' }), /absoluto/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('7. fast_search batch mode runs regex/text/glob/git queries, blocks mutating git, and writes spills on overflow', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-batch-'));
  const spillDir = path.join(tmp, 'cache');
  const prevCache = process.env.AGY_TOOLKIT_CACHE_DIR;
  process.env.AGY_TOOLKIT_CACHE_DIR = spillDir;

  try {
    // Read-only git validation (including pager block + legitimate rev-parse/branch/tag filters)
    assert.deepEqual(validateReadOnlyGitArgs('status --short'), ['status', '--short']);
    assert.deepEqual(validateReadOnlyGitArgs('log -n 5 --oneline'), ['log', '-n', '5', '--oneline']);
    assert.deepEqual(validateReadOnlyGitArgs('rev-parse --git-dir'), ['rev-parse', '--git-dir']);
    assert.deepEqual(validateReadOnlyGitArgs('branch --no-merged main'), ['branch', '--no-merged', 'main']);
    assert.deepEqual(validateReadOnlyGitArgs('branch --contains=HEAD main'), ['branch', '--contains=HEAD', 'main']);
    assert.deepEqual(validateReadOnlyGitArgs('tag --no-merged v1'), ['tag', '--no-merged', 'v1']);
    assert.throws(() => validateReadOnlyGitArgs('grep -O calc foo'), /bloqueada/);
    assert.throws(() => validateReadOnlyGitArgs('grep --open-files-in-pager=calc foo'), /bloqueada/);
    assert.throws(() => validateReadOnlyGitArgs('commit -m hack'), /somente leitura/);
    assert.throws(() => validateReadOnlyGitArgs('branch -D main'), /Flag não permitida/);
    assert.throws(() => validateReadOnlyGitArgs('branch new-branch'), /Criação de branch/);
    assert.throws(() => validateReadOnlyGitArgs('tag -d v1'), /Flag não permitida/);
    assert.throws(() => validateReadOnlyGitArgs('remote add evil https://x'), /não permitido/);
    assert.throws(() => validateReadOnlyGitArgs('-c core.pager=calc status'), /Flags globais/);
    assert.throws(() => validateReadOnlyGitArgs('diff --output=out.txt'), /bloqueada/);

    // Batch search combining regex, text, glob, relative path+cwd, and read-only git in 1 call
    const repoRoot = path.resolve(PLUGIN_ROOT, '..', '..');
    const relBatch = fastSearch({
      cwd: repoRoot,
      path: 'modules/dev-toolbox',
      queries: [{ type: 'text', pattern: 'unpackStruct', path: 'lib' }],
    });
    assert.ok(relBatch.results[0].matches.some((m) => m.includes('binary.mjs')));

    const batch = fastSearch({
      cwd: repoRoot,
      queries: [
        { type: 'text', pattern: 'unpackStruct', path: 'modules/dev-toolbox/lib' },
        { type: 'glob', pattern: '*.mjs', path: 'modules/dev-toolbox/lib' },
        { type: 'git', pattern: 'rev-parse --abbrev-ref HEAD' },
        { type: 'git', pattern: 'push origin main' }, // blocked cleanly per-query
      ],
    });
    assert.equal(batch.batch, true);
    assert.equal(batch.queriesCount, 4);
    assert.ok(batch.results[0].matches.some((m) => m.includes('binary.mjs')));
    assert.ok(batch.results[1].files.some((f) => f.includes('outline.mjs')));
    assert.ok(batch.results[2].matches.length >= 1);
    assert.match(batch.results[3].error, /somente leitura/);

    // Spill-on-overflow + FIFO rotation
    const bigFile = path.join(tmp, 'many.txt');
    fs.writeFileSync(bigFile, Array.from({ length: 120 }, (_, i) => `MATCH_TOKEN line ${i} ${'x'.repeat(80)}`).join('\n'), 'utf8');
    const overflow = fastSearch({ pattern: 'MATCH_TOKEN', path: bigFile, maxMatches: 5, maxPerFile: 50 });
    assert.equal(overflow.truncated, true);
    assert.ok(overflow.spillPath && fs.existsSync(overflow.spillPath));
    assert.ok(fs.readFileSync(overflow.spillPath, 'utf8').includes('line 49'));

    const rotDir = path.join(tmp, 'rot');
    for (let i = 0; i < 6; i++) {
      writeSpill('rot', `payload ${i}`, { dir: rotDir, maxFiles: 3 });
    }
    assert.equal(fs.readdirSync(rotDir).length, 3);
  } finally {
    if (prevCache === undefined) delete process.env.AGY_TOOLKIT_CACHE_DIR;
    else process.env.AGY_TOOLKIT_CACHE_DIR = prevCache;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('8. quick_outline extracts symbol ranges across languages, supports skeleton mode, and works via MCP stdio', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-outline-'));
  const prevCache = process.env.AGY_TOOLKIT_CACHE_DIR;
  process.env.AGY_TOOLKIT_CACHE_DIR = path.join(tmp, 'cache');

  try {
    fs.writeFileSync(
      path.join(tmp, 'app.ts'),
      [
        '\uFEFFexport interface Config { port: number; }',
        'export class Server {',
        '  async start(',
        '    port: number,',
        '    host: string,',
        '    tls: boolean,',
        '  ) {',
        '    const re = /^file:\\/\\//i;',
        '    return re.test(host) ? port : 0;',
        '  }',
        '}',
        'export function helper(a: string) {',
        '  return a.trim();',
        '}',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmp, 'tool.py'),
      [
        'class Parser:',
        '    def parse(self, raw):',
        '        return raw.strip()',
        '',
        'async def run():',
        '    return True',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmp, 'doc.md'),
      '# Title\nIntro\n## Setup\nSteps\n## Usage\nDone\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmp, 'cfg.json'),
      '{\n  "alpha": {\n    "x": 1\n  },\n  "beta": 2\n}\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmp, 'script.ps1'),
      '# function Fake-Commented {\n<#\nfunction Fake-Block {\n}\n#>\nfunction Invoke-Demo {\n  $x = "a `"quoted`" {brace}"\n  Write-Output $x\n}\n',
      'utf8',
    );

    const out = quickOutline({
      cwd: tmp,
      paths: ['app.ts', 'tool.py', 'doc.md', 'cfg.json', 'script.ps1'],
    });
    assert.equal(out.filesCount, 5);
    assert.equal(out.truncated, false);
    assert.ok(out.files[0].symbols.some((s) => s.includes('L1 [type] export interface Config')));
    assert.ok(out.files[0].symbols.some((s) => s.includes('L2-11 [class] export class Server')));
    assert.ok(out.files[0].symbols.some((s) => s.includes('L3-10 [method] async start(')));
    assert.ok(out.files[0].symbols.some((s) => s.includes('L12-14 [fn] export function helper')));
    assert.ok(out.files[1].symbols.some((s) => s.includes('L1-3 [class] class Parser')));
    assert.ok(out.files[1].symbols.some((s) => s.includes('L5-6 [def] async def run')));
    assert.ok(out.files[2].symbols.some((s) => s.includes('L3-4 [h2] ## Setup')));
    assert.ok(out.files[3].symbols.some((s) => s.includes('L2-4 [key] "alpha"')));
    assert.ok(out.files[4].symbols.some((s) => s.includes('L6-9 [function] function Invoke-Demo')));
    assert.ok(!out.files[4].symbols.some((s) => s.includes('Fake-')));

    const skel = quickOutline({ cwd: tmp, path: 'app.ts', mode: 'skeleton' });
    assert.equal(skel.mode, 'skeleton');
    assert.ok(skel.files[0].symbols.some((s) => s.startsWith('L12-14: export function helper')));

    // MCP stdio tools/list & tools/call verification
    const serverPath = path.join(PLUGIN_ROOT, 'bin', 'server.mjs');
    const reqs = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'quick_outline', arguments: { cwd: tmp, path: 'tool.py' } } }),
    ].join('\n') + '\n';
    const raw = execFileSync(process.execPath, ['--no-warnings', serverPath], {
      input: reqs,
      encoding: 'utf8',
      env: { ...process.env, AGY_TOOLKIT_DISABLE_ACTIVITY: '1', AGY_TOOLKIT_TOOLS: '' },
    });
    const resps = raw.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.ok(resps[0].result.tools.some((t) => t.name === 'quick_outline'));
    const callData = JSON.parse(resps[1].result.content[0].text);
    assert.equal(callData.filesCount, 1);
    assert.ok(callData.files[0].symbols.length >= 3);
  } finally {
    if (prevCache === undefined) delete process.env.AGY_TOOLKIT_CACHE_DIR;
    else process.env.AGY_TOOLKIT_CACHE_DIR = prevCache;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('9. read_slices reads multi-file ranges, clamps 250 lines, enforces UTF-8 maxBytes, handles BOM/CJK/errors, and works via MCP stdio', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-slices-'));
  try {
    const fileA = path.join(tmp, 'a.txt');
    const fileB = path.join(tmp, 'b.txt');
    fs.writeFileSync(fileA, '\uFEFF' + Array.from({ length: 300 }, (_, i) => `line-${i + 1}`).join('\n'), 'utf8');
    fs.writeFileSync(fileB, 'alpha\n日本語テストação\ngamma', 'utf8');

    const res = readSlices({
      cwd: tmp,
      slices: [
        { path: 'a.txt', startLine: 1, endLine: 400, label: 'clamped' },
        { path: 'b.txt', startLine: 2, endLine: 3 },
        { path: 'missing.txt', startLine: 1, endLine: 5 },
      ],
    });
    assert.equal(res.truncated, false);
    assert.equal(res.slices.length, 3);
    assert.equal(res.slices[0].label, 'clamped');
    assert.equal(res.slices[0].startLine, 1);
    assert.equal(res.slices[0].endLine, 250);
    assert.equal(res.slices[0].totalLines, 300);
    assert.ok(res.slices[0].content.startsWith('L1: line-1\n'));
    assert.ok(res.slices[0].content.endsWith('L250: line-250'));
    assert.equal(res.slices[1].content, 'L2: 日本語テストação\nL3: gamma');
    assert.ok(res.slices[2].error);

    // Budget truncation respects maxBytes (UTF-8 multi-byte safe)
    const capped = readSlices({
      cwd: tmp,
      maxBytes: 128,
      slices: [
        { path: 'b.txt', startLine: 1, endLine: 3 },
        { path: 'a.txt', startLine: 1, endLine: 50 },
      ],
    });
    assert.equal(capped.truncated, true);
    assert.ok(capped.totalBytes <= 128);

    // Boundary validation
    assert.throws(() => readSlices({ slices: [] }), /1 a 24/);
    assert.throws(() => readSlices({ slices: Array.from({ length: 25 }, () => ({ path: fileB })) }), /24/);

    // Out-of-range startLine returns empty content gracefully; inverted range reports error; oversized first line returns endLine=startLine-1
    const emptyRange = readSlices({ cwd: tmp, slices: [{ path: 'b.txt', startLine: 99, endLine: 120 }] });
    assert.equal(emptyRange.slices[0].content, '');
    assert.equal(emptyRange.slices[0].totalLines, 3);
    const inverted = readSlices({ cwd: tmp, slices: [{ path: 'b.txt', startLine: 3, endLine: 1 }] });
    assert.match(inverted.slices[0].error || '', /endLine/);
    const bigLine = path.join(tmp, 'big.txt');
    fs.writeFileSync(bigLine, 'x'.repeat(200) + '\nshort', 'utf8');
    const firstOver = readSlices({ cwd: tmp, maxBytes: 128, slices: [{ path: 'big.txt', startLine: 1, endLine: 2 }, { path: 'missing-after-cap.txt', startLine: 1, endLine: 1 }] });
    assert.equal(firstOver.truncated, true);
    assert.equal(firstOver.slices.length, 1);
    assert.equal(firstOver.slices[0].content, '');
    assert.equal(firstOver.slices[0].endLine, 0);

    // MCP stdio compact output for read_slices
    const serverPath = path.join(PLUGIN_ROOT, 'bin', 'server.mjs');
    const raw = execFileSync(process.execPath, ['--no-warnings', serverPath], {
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_slices', arguments: { cwd: tmp, slices: [{ path: 'b.txt', startLine: 1, endLine: 2 }] } } }) + '\n',
      encoding: 'utf8',
      env: { ...process.env, AGY_TOOLKIT_DISABLE_ACTIVITY: '1', AGY_TOOLKIT_TOOLS: '' },
    });
    const text = JSON.parse(raw.trim()).result.content[0].text;
    assert.ok(!text.includes('\n  '), 'read_slices MCP JSON must be compact');
    assert.equal(JSON.parse(text).slices[0].content, 'L1: alpha\nL2: 日本語テストação');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('10. slim_output distills multi-TU C++/Rust/TAP logs with spill support and review_diff audits git diffs', async () => {
  const { slimOutput } = await import('../lib/slim.mjs');
  const { reviewDiff } = await import('../lib/review.mjs');

  const cppLines = [];
  for (let i = 1; i <= 40; i++) {
    cppLines.push(`[${i}/40] Building CXX object obj/u${i}.cpp.obj`);
    cppLines.push(`In file included from src/u${i}.cpp:3:`);
    cppLines.push(`include/math.hpp(42,10): error C2065: 'bad_sym': undeclared identifier`);
  }
  const slimRes = slimOutput({
    text: cppLines.join('\n'),
    command: 'cmake --build build-dev',
    exitCode: 1,
    maxChars: 1000.7,
  });
  assert.equal(slimRes.errors.length, 1);
  assert.match(slimRes.errors[0], /\(x40 TUs\)/);
  assert.ok(slimRes.compressionRatio >= 10, `expected >=10x ratio, got ${slimRes.compressionRatio}`);
  assert.ok(slimRes.spillPath && fs.existsSync(slimRes.spillPath), 'expected spillPath when raw exceeds maxChars');
  fs.rmSync(slimRes.spillPath, { force: true });

  const rev = reviewDiff({ cwd: path.resolve(PLUGIN_ROOT, '..', '..') });
  assert.ok(['worktree', 'commit', 'range', 'clean'].includes(rev.mode));
  assert.ok(Array.isArray(rev.hazards));
  assert.ok(Array.isArray(rev.affectedCallers));
  assert.ok(Array.isArray(rev.untestedFiles));
  assert.ok(JSON.stringify(rev).length < 6200, 'review_diff JSON must stay compact (<6KB)');
  assert.throws(() => reviewDiff({ cwd: path.resolve(PLUGIN_ROOT, '..', '..'), baseRef: '--output=evil.txt' }), /baseRef/);
});

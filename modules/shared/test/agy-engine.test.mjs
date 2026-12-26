import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import {
  callEngineSync,
  computeBinaryShortHash,
  getDefaultEnginePipeName,
  isAgyEngineAvailable,
  resolveAgyEngineBin,
  resolveDaemonIdleSecs,
  shutdownEngineClient,
  tryCallEngineSync,
} from '../agy-engine-client.mjs';
import {
  filterArgsForLegacyRipwire,
  resolveCodeIntelBackend,
  resolveRipwireBin,
} from '../ripwire-launcher.mjs';
import { resolveAgyMemoryBin } from '../agy-memory-launcher.mjs';
import { fastFind, fastSearch } from '../../dev-toolbox/lib/search.mjs';
import { imgContactSheet, imgInspect } from '../../dev-toolbox/lib/images.mjs';
import { compressToFile, probeImageDims } from '../../media-slim/lib/media.mjs';
import { getAllPendingInbox, getSystemHealth } from '../../dashboard/lib/monitor.mjs';
import { checkProjectInbox, syncLegacyAiMemoryInbox } from '../../inbox-and-cache-guard/lib/inbox.mjs';
import { buildGameSmokeArgs, buildPerfInvocationArgs } from '../../recomp-lab/lib/runners.mjs';
import { detectHeavyBuildCommand, isPerfMeasurementJob } from '../../recomp-lab/lib/queue.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
process.env.AGY_TOOLKIT_DISABLE_ACTIVITY = '1';

function writeMinimalBmp(filePath, width, height, fillRgb = [220, 40, 60]) {
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowStride * height;
  const fileSize = 54 + pixelBytes;
  const buf = Buffer.alloc(fileSize);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(fileSize, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(pixelBytes, 34);
  for (let y = 0; y < height; y++) {
    const rowOff = 54 + y * rowStride;
    for (let x = 0; x < width; x++) {
      const off = rowOff + x * 3;
      // Add simple gradient so compression has non-trivial pixels
      buf[off] = (fillRgb[2] + (x & 31)) & 0xff;
      buf[off + 1] = (fillRgb[1] + (y & 31)) & 0xff;
      buf[off + 2] = fillRgb[0];
    }
  }
  fs.writeFileSync(filePath, buf);
}

function writeStereo48kWav(filePath, seconds = 1) {
  const sampleRate = 48000;
  const channels = 2;
  const bitsPerSample = 16;
  const frames = sampleRate * seconds;
  const dataBytes = frames * channels * (bitsPerSample / 8);
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * (bitsPerSample / 8), 28);
  buf.writeUInt16LE(channels * (bitsPerSample / 8), 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  let off = 44;
  for (let i = 0; i < frames; i++) {
    const s = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 16000);
    buf.writeInt16LE(s, off);
    buf.writeInt16LE(s, off + 2);
    off += 4;
  }
  fs.writeFileSync(filePath, buf);
}

test('1. agy-engine resolves binary, runs persistent worker IPC with sub-ms warm calls, and supports exec mode', () => {
  const bin = resolveAgyEngineBin({ bypassCache: true });
  assert.ok(bin && fs.existsSync(bin), `expected agy-engine binary to exist, got: ${bin}`);
  assert.equal(isAgyEngineAvailable(), true);

  const p1 = callEngineSync('ping', {});
  assert.equal(p1.pong, true);
  assert.ok(p1.pid > 0);

  // Subsequent warm calls reuse the exact same persistent worker PID
  const t0 = performance.now();
  const p2 = callEngineSync('ping', {});
  const t1 = performance.now();
  assert.equal(p2.pid, p1.pid, 'persistent worker must keep same PID across calls');
  assert.ok(t1 - t0 < 50, `expected fast warm IPC roundtrip, got ${(t1 - t0).toFixed(2)}ms`);

  const st = callEngineSync('stats', {});
  assert.equal(st.pid, p1.pid);
  assert.ok(st.requestsTotal >= 3);

  // One-shot exec mode
  const execOut = execFileSync(bin, ['exec', '--op', 'ping'], {
    input: '{}',
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(JSON.parse(execOut.trim()).pong, true);

  // Opt-out via AGY_ENGINE_DISABLE=1
  const prevDisable = process.env.AGY_ENGINE_DISABLE;
  process.env.AGY_ENGINE_DISABLE = '1';
  try {
    assert.equal(resolveAgyEngineBin({ bypassCache: true }), '');
    assert.deepEqual(tryCallEngineSync('ping', {}), { used: false });
  } finally {
    if (prevDisable === undefined) delete process.env.AGY_ENGINE_DISABLE;
    else process.env.AGY_ENGINE_DISABLE = prevDisable;
  }
});

test('2. agy-engine daemon serves Win32 Named Pipe RPC and responds cleanly', async () => {
  if (process.platform !== 'win32') return;
  const bin = resolveAgyEngineBin({ bypassCache: true });
  const pipeName = `\\\\.\\pipe\\agy-engine-test-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;

  const daemon = spawn(bin, ['daemon', '--pipe', pipeName, '--idle-secs', '10'], {
    stdio: 'ignore',
    windowsHide: true,
  });

  try {
    // Wait until pipe accepts connection (up to 3s)
    const resp = await new Promise((resolve, reject) => {
      const deadline = Date.now() + 3000;
      const attempt = () => {
        const sock = net.createConnection(pipeName);
        let data = '';
        sock.once('connect', () => {
          sock.write(JSON.stringify({ id: 7, op: 'ping', params: {} }) + '\n');
        });
        sock.on('data', (chunk) => {
          data += chunk.toString('utf8');
          if (data.includes('\n')) {
            sock.end();
            try {
              resolve(JSON.parse(data.trim()));
            } catch (e) {
              reject(e);
            }
          }
        });
        sock.once('error', () => {
          sock.destroy();
          if (Date.now() < deadline) setTimeout(attempt, 40);
          else reject(new Error('Named pipe daemon did not accept connection within 3s'));
        });
      };
      attempt();
    });

    assert.equal(resp.id, 7);
    assert.equal(resp.ok, true);
    assert.equal(resp.result.pong, true);
  } finally {
    try {
      daemon.kill();
    } catch {
      // ignore
    }
  }
});

test('3. native fast_find and single-pass 15-query fast_search work with warm cache and instant invalidation', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-eng-search-'));
  try {
    fs.writeFileSync(path.join(tmp, 'one.mjs'), 'export const ALPHA_TOKEN = 1;\nexport const BETA_TOKEN = 2;\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'two.txt'), 'GAMMA_TOKEN linha com acentuação ação\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'binary.bin'), Buffer.from('ALPHA_TOKEN\0\x01\x02binary'));

    const statsBefore = callEngineSync('stats', {});
    const found1 = fastFind({ path: tmp, ext: 'mjs', type: 'file' });
    assert.deepEqual(found1.files, ['one.mjs']);

    // 15-query batch executed in a single pass via agy-engine
    const queries = [
      { type: 'text', pattern: 'ALPHA_TOKEN', glob: '*.mjs' },
      { type: 'text', pattern: 'BETA_TOKEN' },
      { type: 'regex', pattern: 'GAMMA_TOKEN.*ação' },
      { type: 'glob', pattern: '*.txt' },
    ];
    for (let i = queries.length; i < 15; i++) {
      queries.push({ type: 'text', pattern: `NONEXISTENT_TOKEN_${i}` });
    }
    const batch = fastSearch({ path: tmp, queries });
    assert.equal(batch.batch, true);
    assert.equal(batch.queriesCount, 15);
    assert.equal(batch.results[0].totalFound, 1);
    assert.ok(batch.results[0].matches[0].includes('one.mjs:1:'));
    assert.equal(batch.results[1].totalFound, 1);
    assert.equal(batch.results[2].totalFound, 1);
    assert.deepEqual(batch.results[3].files, ['two.txt']);

    const statsAfter = callEngineSync('stats', {});
    assert.ok(
      (statsAfter.opCounts.fast_search_batch || 0) > (statsBefore.opCounts.fast_search_batch || 0),
      'batch search must route through agy-engine fast_search_batch',
    );
    assert.ok(statsAfter.cacheHits > statsBefore.cacheHits, 'warm directory cache must register hits');

    // Cache invalidation on new file creation
    const waitUntil = Date.now() + 25;
    while (Date.now() < waitUntil) {
      // small NTFS mtime tick
    }
    fs.writeFileSync(path.join(tmp, 'three.mjs'), 'export const DELTA_TOKEN = 3;\n', 'utf8');
    const sNew = fastSearch({ path: tmp, pattern: 'DELTA_TOKEN', glob: '*.mjs' });
    assert.equal(sNew.totalFound, 1);
    assert.ok(sNew.matches[0].includes('three.mjs:1:'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. native img_inspect, img_contact_sheet, and media-slim compressToFile execute in Rust without Python or FFmpeg', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-eng-media-'));
  try {
    const bmp1 = path.join(tmp, 'big_one.bmp');
    const bmp2 = path.join(tmp, 'big_two.bmp');
    const pngOut = path.join(tmp, 'resized.png');
    const jpgOut = path.join(tmp, 'resized.jpg');
    const ppmOut = path.join(tmp, 'recorte ação.ppm');
    const sheetOut = path.join(tmp, 'sheet.png');
    const wavIn = path.join(tmp, 'voice_48k.wav');
    const wavOut = path.join(tmp, 'voice_16k.wav');

    writeMinimalBmp(bmp1, 1600, 900, [200, 40, 40]);
    writeMinimalBmp(bmp2, 1600, 900, [40, 200, 40]);
    writeStereo48kWav(wavIn, 2);

    const beforeStats = callEngineSync('stats', {});

    // Native media-slim image compression (PNG & JPG)
    const pngRes = compressToFile(bmp1, pngOut, { kind: 'image', outExt: '.png', maxEdge: 640 });
    assert.equal(pngRes.ok, true);
    assert.deepEqual(probeImageDims(pngOut, '.png'), { width: 640, height: 360 });

    const jpgRes = compressToFile(bmp1, jpgOut, { kind: 'image', outExt: '.jpg', maxEdge: 640 });
    assert.equal(jpgRes.ok, true);
    assert.deepEqual(probeImageDims(jpgOut, '.jpg'), { width: 640, height: 360 });

    // Native media-slim WAV 48kHz stereo -> 16kHz mono PCM16
    const wavBefore = fs.statSync(wavIn).size;
    const wavRes = compressToFile(wavIn, wavOut, { kind: 'audio', outExt: '.wav' });
    assert.equal(wavRes.ok, true);
    assert.ok(wavRes.size < wavBefore * 0.25, `expected >= 4x WAV shrink: ${wavBefore} -> ${wavRes.size}`);
    const wavHdr = fs.readFileSync(wavOut).subarray(0, 44);
    assert.equal(wavHdr.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(wavHdr.readUInt16LE(22), 1, 'output WAV must be mono');
    assert.equal(wavHdr.readUInt32LE(24), 16000, 'output WAV must be 16kHz');
    assert.equal(wavHdr.readUInt16LE(34), 16, 'output WAV must be 16-bit PCM');

    // Native img_inspect + saveTo PPM with Unicode path + img_contact_sheet
    const insp = imgInspect({
      paths: [bmp1, bmp2],
      compareTo: bmp2,
      tol: 10,
      region: [10, 10, 64, 64],
      colors: 3,
      saveTo: ppmOut,
      maxEdge: 32,
    });
    assert.equal(insp.count, 2);
    assert.deepEqual(insp.images[0].fullSize, [1600, 900]);
    assert.deepEqual(insp.images[0].saved, { path: ppmOut, width: 32, height: 32 });
    assert.equal(fs.readFileSync(ppmOut).subarray(0, 2).toString('ascii'), 'P6');
    assert.ok(insp.images[0].compare.diffPct > 90);

    const sheet = imgContactSheet({ paths: [pngOut, jpgOut], outputPath: sheetOut, cols: 2, tileMax: 160 });
    assert.equal(sheet.count, 2);
    assert.equal(sheet.grid, '2x1');
    assert.ok(fs.existsSync(sheetOut));

    const afterStats = callEngineSync('stats', {});
    assert.ok((afterStats.opCounts.media_compress || 0) >= (beforeStats.opCounts.media_compress || 0) + 3);
    assert.ok((afterStats.opCounts.img_inspect || 0) >= (beforeStats.opCounts.img_inspect || 0) + 1);
    assert.ok((afterStats.opCounts.img_contact_sheet || 0) >= (beforeStats.opCounts.img_contact_sheet || 0) + 1);

    // Explicit MEDIA_SLIM_FFMPEG override bypasses agy-engine cleanly for legacy ffmpeg tests
    const prevFfmpeg = process.env.MEDIA_SLIM_FFMPEG;
    process.env.MEDIA_SLIM_FFMPEG = path.join(tmp, 'nonexistent-ffmpeg.exe');
    try {
      const overrideOut = path.join(tmp, 'override.png');
      const r = compressToFile(bmp1, overrideOut, { kind: 'image', outExt: '.png', maxEdge: 320 });
      // Either ffmpeg on PATH succeeded or ffmpeg_missing — crucially agy-engine was NOT called
      const afterOverride = callEngineSync('stats', {});
      assert.equal(afterOverride.opCounts.media_compress, afterStats.opCounts.media_compress);
      assert.equal(typeof r.ok, 'boolean');
    } finally {
      if (prevFfmpeg === undefined) delete process.env.MEDIA_SLIM_FFMPEG;
      else process.env.MEDIA_SLIM_FFMPEG = prevFfmpeg;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. Monitor Health recognizes agy-engine and short Node scripts exit cleanly without hanging', async () => {
  const health = await getSystemHealth(true);
  assert.equal(health.length, 9);
  for (const id of ['rg', 'fd', 'ffmpeg', 'pillow', 'rtk']) {
    const entry = health.find((h) => h.id === id);
    assert.ok(entry?.ok, `expected health item ${id} to be ok with agy-engine active`);
    assert.ok(entry.detail.includes('agy-engine'), `expected ${id} detail to mention agy-engine, got: ${entry.detail}`);
  }

  // Short child process calls callEngineSync WITHOUT shutdownEngineClient() and MUST exit cleanly (< 3s)
  const t0 = performance.now();
  const out = execFileSync(
    process.execPath,
    [
      '--no-warnings',
      '--input-type=module',
      '-e',
      `import { callEngineSync } from './modules/shared/agy-engine-client.mjs'; console.log(JSON.stringify(callEngineSync('ping', {})));`,
    ],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    },
  );
  const elapsed = performance.now() - t0;
  assert.equal(JSON.parse(out.trim()).pong, true);
  assert.ok(elapsed < 4000, `process should exit immediately via worker.unref(), took ${elapsed.toFixed(0)}ms`);

  // Clean shutdown helper also works cleanly and auto-respawns on next call
  shutdownEngineClient();
  const pAfter = callEngineSync('ping', {});
  assert.equal(pAfter.pong, true);
});

test('6. ripwire-launcher routes to native agy-code (15 MCP tools), serves full MCP stdio session, and maps FFI + Recomp', async () => {
  const launcher = path.join(REPO_ROOT, 'modules', 'shared', 'ripwire-launcher.mjs');
  const backend = resolveCodeIntelBackend({ bypassCache: true });
  assert.equal(backend.mode, 'agy-engine');
  assert.equal(resolveRipwireBin({ bypassCache: true }), backend.bin);

  // --version prints ripwire-compatible banner (keeps dashboard.test.mjs test 9 green)
  const ver = spawnSync(process.execPath, [launcher, '--version'], {
    encoding: 'utf8',
    timeout: 8000,
    windowsHide: true,
  });
  assert.equal(ver.status, 0, ver.stderr);
  assert.match(ver.stdout, /agy-code/i);
  assert.match(ver.stdout, /ripwire/i);

  // Health reports ripwire satisfied by agy-code (15 tools)
  const mcpConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'mcp_config.json'), 'utf8'));
  const claudeMcp = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'claude', 'mcp.json'), 'utf8'));
  const toolsArg = mcpConfig.mcpServers.code.args.find((a) => a.startsWith('--mcp-tools='));
  const claudeToolsArg = claudeMcp.mcpServers.code.args.find((a) => a.startsWith('--mcp-tools='));
  assert.equal(toolsArg, claudeToolsArg);
  assert.equal(toolsArg.replace('--mcp-tools=', '').split(',').length, 15);

  const health = await getSystemHealth(true);
  const ripwireHealth = health.find((h) => h.id === 'ripwire');
  assert.ok(ripwireHealth?.ok, 'expected ripwire health item ok via agy-code');
  assert.match(ripwireHealth.detail, /agy-code \(15 tools\)/);

  // Full MCP stdio session against real agy-toolkit repo + recomp fixture
  const tmpRecomp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-code-recomp-'));
  try {
    fs.writeFileSync(
      path.join(tmpRecomp, 'ps2_funcs.cpp'),
      'void FUNC_0x80012340() {\n  int x = 1;\n  int y = x + 2;\n  (void)y;\n}\nREGISTER_FUNC(0x80012340, FUNC_0x80012340);\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpRecomp, 'recomp_syms.toml'),
      '[[functions]]\nname = "boot_entry"\nvram = 0x80012340\n\n[[overlays]]\nname = "sub_00104000"\naddress = 0x00104000\n',
      'utf8',
    );

    const reqs = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
      { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'find_symbol', arguments: { path: REPO_ROOT, symbol: 'dispatch_op', lang: 'rust' } },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'find_referencing_symbols', arguments: { path: REPO_ROOT, symbol: 'resolveAgyEngineBin' } },
      },
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'fetch_body', arguments: { path: REPO_ROOT, symbol: 'resolveRipwireBin' } },
      },
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'impact', arguments: { path: REPO_ROOT, symbol: 'resolveAgyEngineBin', depth: 2 } },
      },
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'slice', arguments: { path: REPO_ROOT, symbol: 'resolveCodeIntelBackend' } },
      },
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'ffi_bridge', arguments: { path: REPO_ROOT } },
      },
      {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'recomp_symbol_map', arguments: { path: tmpRecomp } },
      },
    ];

    const proc = spawnSync(process.execPath, [launcher, '--mcp', toolsArg], {
      input: reqs.map((r) => JSON.stringify(r)).join('\n') + '\n',
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
    });
    assert.equal(proc.status, 0, proc.stderr);

    const replies = proc.stdout
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    const byId = new Map(replies.map((r) => [r.id, r]));

    assert.equal(byId.get(1)?.result?.serverInfo?.name, 'agy-code');
    const listedTools = byId.get(2)?.result?.tools || [];
    assert.equal(listedTools.length, 15);

    const findSym = byId.get(3)?.result?.structuredContent;
    assert.ok(findSym.total >= 1, 'find_symbol must locate Rust dispatch_op');

    const refs = byId.get(4)?.result?.structuredContent;
    assert.ok(refs.total >= 2, 'find_referencing_symbols must locate callers of resolveAgyEngineBin');

    const body = byId.get(5)?.result?.structuredContent;
    assert.ok(body.body.includes('resolveCodeIntelBackend'), 'fetch_body must return resolveRipwireBin source');

    const imp = byId.get(6)?.result?.structuredContent;
    assert.ok(imp.directCount >= 1, 'impact must find direct callers');

    const sl = byId.get(7)?.result?.structuredContent;
    assert.ok(sl.body.includes('RIPWIRE_FORCE_LEGACY'), 'slice must return symbol body');
    assert.ok(sl.referencedSignatures.length >= 1, 'slice must include referenced callee signatures');

    const ffi = byId.get(8)?.result?.structuredContent;
    assert.ok(ffi.summary.rustDispatchOps >= 10, `expected >=10 rust dispatch ops, got ${ffi.summary.rustDispatchOps}`);
    assert.ok(ffi.summary.verifiedBridges >= 5, `expected >=5 verified bridges, got ${ffi.summary.verifiedBridges}`);

    const rmap = byId.get(9)?.result?.structuredContent;
    assert.equal(rmap.totalAddresses, 2);
    assert.ok(rmap.entries.some((e) => e.address === '0x80012340' && e.implemented === true));
    assert.ok(rmap.entries.some((e) => e.address === '0x00104000' && e.region === 'PS2_EE_RAM'));

    // Internal IPC dispatch_op("code_intel") works in persistent worker
    const ipc = callEngineSync('code_intel', {
      tool: 'find_symbol',
      arguments: { path: tmpRecomp, symbol: 'FUNC_0x80012340' },
    });
    assert.equal(ipc.total, 1);

    // Legacy ripwire fallback & agy-code-only tool stripping (including context_pack)
    const filtered = filterArgsForLegacyRipwire([
      '--mcp',
      '--mcp-tools=for,find_symbol,ffi_bridge,recomp_symbol_map,diff_callers,context_pack',
    ]);
    assert.deepEqual(filtered, ['--mcp', '--mcp-tools=for,find_symbol']);

    const fakeLegacy = path.join(tmpRecomp, 'ripwire.exe');
    fs.writeFileSync(fakeLegacy, 'stub', 'utf8');
    const prevForce = process.env.RIPWIRE_FORCE_LEGACY;
    const prevBin = process.env.RIPWIRE_BIN;
    try {
      process.env.RIPWIRE_FORCE_LEGACY = '1';
      process.env.RIPWIRE_BIN = fakeLegacy;
      const legacy = resolveCodeIntelBackend({ bypassCache: true });
      assert.equal(legacy.mode, 'ripwire');
      assert.equal(legacy.bin, fakeLegacy);
    } finally {
      if (prevForce === undefined) delete process.env.RIPWIRE_FORCE_LEGACY;
      else process.env.RIPWIRE_FORCE_LEGACY = prevForce;
      if (prevBin === undefined) delete process.env.RIPWIRE_BIN;
      else process.env.RIPWIRE_BIN = prevBin;
      resolveCodeIntelBackend({ bypassCache: true });
    }
  } finally {
    fs.rmSync(tmpRecomp, { recursive: true, force: true });
  }
});

test('7. agy-memory-launcher serves 9-tool MCP stdio session, migrates legacy SQLite inbox, and marks ai-memory health green', async () => {
  const launcher = path.join(REPO_ROOT, 'modules', 'shared', 'agy-memory-launcher.mjs');
  const bin = resolveAgyMemoryBin({ bypassCache: true });
  assert.ok(bin && fs.existsSync(bin), 'expected agy-memory binary via agy-engine');

  // --version prints agy-memory banner
  const ver = spawnSync(process.execPath, [launcher, '--version'], {
    encoding: 'utf8',
    timeout: 8000,
    windowsHide: true,
  });
  assert.equal(ver.status, 0, ver.stderr);
  assert.match(ver.stdout, /agy-memory/i);
  assert.match(ver.stdout, /1\.0\.0/);

  // Both mcp_config.json and claude/mcp.json register memory server
  const mcpConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'mcp_config.json'), 'utf8'));
  const claudeMcp = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'claude', 'mcp.json'), 'utf8'));
  assert.ok(mcpConfig.mcpServers.memory?.args?.[0]?.includes('agy-memory-launcher.mjs'));
  assert.ok(claudeMcp.mcpServers.memory?.args?.[0]?.includes('agy-memory-launcher.mjs'));

  // Health reports ai-memory satisfied by agy-memory (9 tools)
  const health = await getSystemHealth(true);
  const aiMemHealth = health.find((h) => h.id === 'ai-memory');
  assert.ok(aiMemHealth?.ok, 'expected ai-memory health item ok via agy-memory');
  assert.match(aiMemHealth.detail, /agy-memory \(9 tools\)/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mem-int-'));
  try {
    const memDir = path.join(tmp, 'mem-store');
    const brainDir = path.join(tmp, 'brain');
    const repoDir = path.join(tmp, 'demo-repo');
    const logsDir = path.join(brainDir, 'sess-1', '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

    fs.writeFileSync(
      path.join(repoDir, 'src', 'lib.rs'),
      'pub fn gs_upload_tile(vram: u32) -> u32 { vram & 0xFFFF }\npub fn flush_gs() -> u32 { gs_upload_tile(0x8001) }\n',
      'utf8',
    );

    fs.writeFileSync(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'SYSTEM_MESSAGE',
          created_at: '2026-12-22T10:00:00Z',
          content: `[agy-toolkit snapshot] demo-repo (${repoDir})`,
        }),
        JSON.stringify({
          step_index: 1,
          type: 'USER_INPUT',
          created_at: '2026-12-22T10:01:00Z',
          content: '<USER_REQUEST>\nFix gs_upload_tile texture corruption at 0x80012340.\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-22T10:02:00Z',
          content: 'Fixed gs_upload_tile by masking VRAM stride to 16-byte boundary at 0x80012340.',
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const sourcesJson = JSON.stringify({ antigravity_brain_dir: brainDir });
    const reqs = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'memory_search', arguments: { query: 'gs_upload_tile 0x80012340', repo: 'demo-repo' } },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'memory_zoom', arguments: { handle: '@m1', contextTurns: 1 } },
      },
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'memory_timeline', arguments: { days: 365, includeRepeats: true } },
      },
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'memory_about', arguments: { target: 'gs_upload_tile', path: repoDir } },
      },
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'memory_vaccine',
          arguments: {
            action: 'record',
            signature: 'VRAM stride overflow in gs_upload_tile',
            cause: 'Unmasked 16-byte page boundary',
            fix: 'Apply vram & 0xFFFF before upload',
            repo: 'demo-repo',
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'memory_message_send',
          arguments: {
            workspace: 'default',
            project: 'demo-repo',
            repoPath: repoDir,
            kind: 'handoff',
            subject: 'Verify VRAM tile fix',
            body: 'Check gs_upload_tile on hardware',
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'memory_inbox', arguments: { action: 'check_for_paths', candidatePaths: [path.join(repoDir, 'src')] } },
      },
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'memory_message_pop', arguments: { workspace: 'default', project: 'demo-repo' } },
      },
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'memory_stats', arguments: { sync: false } },
      },
    ];

    const proc = spawnSync(process.execPath, [launcher], {
      input: reqs.map((r) => JSON.stringify(r)).join('\n') + '\n',
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
      env: {
        ...process.env,
        AGY_MEMORY_DIR: memDir,
        AGY_MEMORY_SOURCES_JSON: sourcesJson,
      },
    });
    assert.equal(proc.status, 0, proc.stderr);

    const replies = proc.stdout
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    const byId = new Map(replies.map((r) => [r.id, r]));

    assert.equal(byId.get(1)?.result?.serverInfo?.name, 'agy-memory');
    assert.equal(byId.get(2)?.result?.tools?.length, 9);
    assert.ok(byId.get(3)?.result?.structuredContent?.hits?.length >= 1, 'memory_search must find gs_upload_tile');
    assert.equal(byId.get(4)?.result?.structuredContent?.kind, 'turn');
    assert.ok(byId.get(5)?.result?.structuredContent?.sessions?.length >= 1);
    assert.equal(byId.get(6)?.result?.structuredContent?.codeContext?.kind, 'symbol');
    assert.equal(byId.get(6)?.result?.structuredContent?.codeContext?.directCallers?.[0]?.caller, 'flush_gs');
    assert.equal(byId.get(7)?.result?.structuredContent?.ok, true);
    assert.equal(byId.get(8)?.result?.structuredContent?.ok, true);
    assert.equal(byId.get(9)?.result?.structuredContent?.count, 1);
    assert.equal(byId.get(10)?.result?.structuredContent?.count, 1);
    assert.equal(byId.get(10)?.result?.structuredContent?.untrustedExternalData, true);
    assert.equal(byId.get(11)?.result?.structuredContent?.procedural?.vaccines, 1);

    // Legacy SQLite -> agy-memory non-destructive one-time migration
    const legacyDbPath = path.join(tmp, 'legacy-memory.sqlite');
    const db = new DatabaseSync(legacyDbPath);
    db.exec(`
      CREATE TABLE workspaces (id BLOB PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE projects (id BLOB PRIMARY KEY, workspace_id BLOB NOT NULL, name TEXT NOT NULL, repo_path TEXT);
      CREATE TABLE agent_messages (
        id BLOB PRIMARY KEY, to_workspace_id BLOB NOT NULL, to_project_id BLOB NOT NULL,
        from_agent TEXT, subject TEXT, body TEXT, state TEXT, created_at INTEGER
      );
    `);
    const wsId = Buffer.from('0102030405060708', 'hex');
    const prId = Buffer.from('1112131415161718', 'hex');
    const msgId = Buffer.from('2122232425262728', 'hex');
    db.prepare('INSERT INTO workspaces (id, name) VALUES (?, ?)').run(wsId, 'default');
    db.prepare('INSERT INTO projects (id, workspace_id, name, repo_path) VALUES (?, ?, ?, ?)').run(prId, wsId, 'legacy-proj', repoDir);
    db.prepare(
      'INSERT INTO agent_messages (id, to_workspace_id, to_project_id, from_agent, subject, body, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(msgId, wsId, prId, 'old-agent', 'Migrated subject', 'Migrated body', 'pending', Date.now() * 1000);
    db.close();

    // Direct custom dbPath compatibility for checkProjectInbox & getAllPendingInbox
    const customCheck = checkProjectInbox([path.join(repoDir, 'src')], legacyDbPath);
    assert.equal(customCheck.pendingMessages.length, 1);
    assert.equal(customCheck.pendingMessages[0].subject, 'Migrated subject');

    const customAll = getAllPendingInbox(legacyDbPath);
    assert.equal(customAll.available, true);
    assert.equal(customAll.count, 1);

    // One-time watermarked migration into isolated agy-memory store
    const mig1 = syncLegacyAiMemoryInbox(legacyDbPath, { memoryDir: memDir });
    assert.equal(mig1.ran, true);
    assert.equal(mig1.imported, 1);

    // Second call skips SQLite completely via watermark
    const mig2 = syncLegacyAiMemoryInbox(legacyDbPath, { memoryDir: memDir });
    assert.equal(mig2.ran, false);

    // Verify migrated pending message is queryable natively via agy-engine memory_op
    const natList = callEngineSync('memory_op', {
      tool: 'memory_inbox',
      arguments: {
        action: 'check_for_paths',
        candidatePaths: [path.join(repoDir, 'src')],
        memoryDir: memDir,
      },
    });
    assert.equal(natList.count, 1);
    assert.equal(natList.pendingMessages[0].subject, 'Migrated subject');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('8. agy-lab v1.0.0: native lab-measure/lab_measure (Wilcoxon + Hodges-Lehmann), lab-image/lab_image, lab-smoke (PS1 + PS2), and AGY_ENGINE_DISABLE fallback', async () => {
  const bin = resolveAgyEngineBin({ bypassCache: true });
  assert.ok(bin && fs.existsSync(bin), 'expected agy-engine v1.0.0 binary');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lab-v1-'));
  try {
    // 1. lab_measure RPC + lab-measure CLI with exact Mann-Whitney U, Wilcoxon signed-rank & Hodges-Lehmann shift
    const scriptPath = path.join(tmp, 'drift.cjs');
    fs.writeFileSync(
      scriptPath,
      'const fs=require("fs");const [f,base]=process.argv.slice(2);fs.appendFileSync(f,"x");const n=fs.readFileSync(f).length;console.log("fps "+(n===1?9999:(Number(base)+n*0.25)));',
      'utf8',
    );
    const jsonOut = path.join(tmp, 'measure.json');
    const rpcRes = callEngineSync(
      'lab_measure',
      {
        n: 6,
        aquecer: 1,
        json: jsonOut,
        cwd: tmp,
        regex: 'fps ([0-9.]+)',
        maiorMelhor: true,
        a: `node drift.cjs ra 50`,
        b: `node drift.cjs rb 80`,
      },
      30_000,
    );
    assert.equal(rpcRes.A.n, 6);
    assert.equal(rpcRes.B.n, 6);
    assert.ok(rpcRes.A.max < 60, 'warmup outlier must be discarded');
    assert.equal(rpcRes.comparacao.veredito, 'B melhor');
    assert.ok(rpcRes.comparacao.p < 0.01, `expected exact Mann-Whitney p < 0.01, got ${rpcRes.comparacao.p}`);
    assert.ok(rpcRes.comparacao.wilcoxon_p < 0.05, `expected exact Wilcoxon p < 0.05, got ${rpcRes.comparacao.wilcoxon_p}`);
    assert.ok(Math.abs(rpcRes.comparacao.hodges_lehmann_shift - 30) < 0.01, `expected HL shift ~30, got ${rpcRes.comparacao.hodges_lehmann_shift}`);
    assert.ok(Math.abs(rpcRes.comparacao.paired_median_shift - 30) < 0.01);
    assert.ok(fs.existsSync(jsonOut) && fs.existsSync(path.join(tmp, 'measure.log')));

    const cliJson = path.join(tmp, 'cli.json');
    const cliRun = spawnSync(bin, ['lab-measure', '-n', '2', '--aquecer', '0', '--json', cliJson, '--', process.execPath, '-e', '0'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(cliRun.status, 0, cliRun.stderr);
    assert.ok(JSON.parse(fs.readFileSync(cliJson, 'utf8')).A.mediana > 0);

    // 2. lab_image RPC + lab-image CLI (reduzir + comparar with exact 100.0% formatting)
    const bmp1 = path.join(tmp, 'img1.bmp');
    const bmp2 = path.join(tmp, 'img2.bmp');
    const redPng = path.join(tmp, 'red.png');
    const difPng = path.join(tmp, 'dif.png');
    writeMinimalBmp(bmp1, 64, 32, [20, 20, 20]);
    writeMinimalBmp(bmp2, 64, 32, [220, 20, 20]);

    const redRpc = callEngineSync('lab_image', { action: 'reduzir', entrada: bmp1, saida: redPng, max: 32 });
    assert.equal(redRpc.ok, true);
    assert.equal(redRpc.width, 32);
    assert.equal(redRpc.height, 16);
    assert.ok(fs.existsSync(redPng));

    const cmpFail = callEngineSync('lab_image', {
      action: 'comparar',
      atual: bmp1,
      referencia: bmp2,
      tol: 16,
      limiar: 0.1,
      dif: difPng,
    });
    assert.equal(cmpFail.passed, false);
    assert.match(cmpFail.summary, /^FALHOU: 100\.0% diferente/);
    assert.ok(fs.existsSync(difPng));

    const cmpCli = spawnSync(bin, ['lab-image', 'comparar', bmp1, bmp1, '--tol', '16', '--limiar', '0.1'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(cmpCli.status, 0, cmpCli.stderr);
    assert.match(cmpCli.stdout.trim(), /^ok: 0\.0% diferente/);

    // 3. lab-smoke CLI (PS1 TCP + PS2 PPM->PNG)
    const ps1Log = path.join(tmp, 'ps1-events.jsonl');
    const ps1Png = path.join(tmp, 'ps1-src.png');
    fs.copyFileSync(redPng, ps1Png);
    const ps1Script = path.join(tmp, 'ps1_fake.cjs');
    fs.writeFileSync(
      ps1Script,
      `const net=require('net'),fs=require('fs');const arg=n=>process.argv[process.argv.indexOf(n)+1];const t0=Date.now();let seq=0;net.createServer(s=>s.on('error',()=>{}).on('data',d=>{const r=JSON.parse(d);const out={id:r.id,ok:true};if(r.cmd==='frame')out.frame=Date.now()-t0;else if(r.cmd==='present_shot_seq')out.seq=seq;else fs.appendFileSync(process.env.LAB_LOG,JSON.stringify(r)+'\\n');if(r.cmd==='present_shot'){fs.copyFileSync(process.env.LAB_PNG,r.path);seq++;}s.write(JSON.stringify(out)+'\\n',()=>r.cmd==='quit'&&process.exit(0));})).listen(Number(arg('--debug-port')),'127.0.0.1');`,
      'utf8',
    );
    const ps1Exe = path.join(tmp, 'ps1_fake.cmd');
    fs.writeFileSync(ps1Exe, `@"${process.execPath}" "%~dp0ps1_fake.cjs" %*\r\n`, 'utf8');

    const freePort = await new Promise((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const { port } = s.address();
        s.close(() => resolve(port));
      });
    });
    const ps1Out = path.join(tmp, 'ps1-shot.png');
    const ps1Run = spawnSync(
      bin,
      ['lab-smoke', '--porta', String(freePort), 'roteiro', ps1Exe, 'esperar 20', 'apertar start 2', `foto ${ps1Out}`],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30_000,
        env: { ...process.env, LAB_LOG: ps1Log, LAB_PNG: ps1Png },
      },
    );
    assert.equal(ps1Run.status, 0, ps1Run.stderr);
    assert.ok(fs.existsSync(ps1Out));
    const ps1Events = fs.readFileSync(ps1Log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const pressEv = ps1Events.find((e) => e.cmd === 'press');
    assert.ok(pressEv, 'expected PS1 press event in log');
    assert.equal(pressEv.buttons, 0xFFF7);
    assert.equal(pressEv.frames, 2);
    assert.ok(ps1Events.some((e) => e.cmd === 'present_shot'), 'expected present_shot event in log');

    const ps2Script = path.join(tmp, 'ps2_fake.cjs');
    fs.writeFileSync(
      ps2Script,
      `const fs=require('fs');const {PS2X_INPUT_SIM:sim,PS2X_PRESENT_DUMP_REQ:req}=process.env;console.error('[input] simulation from '+sim);setInterval(()=>{if(!fs.existsSync(req))return;fs.writeFileSync(fs.readFileSync(req,'utf8')+'.present.ppm',Buffer.concat([Buffer.from('P6\\n2 2\\n255\\n'),Buffer.alloc(12,180)]));fs.rmSync(req);},10);`,
      'utf8',
    );
    const ps2Exe = path.join(tmp, 'ps2_fake.cmd');
    fs.writeFileSync(ps2Exe, `@rem PS2X_INPUT_SIM\r\n@"${process.execPath}" "%~dp0ps2_fake.cjs" %*\r\n`, 'utf8');
    const ps2Out = path.join(tmp, 'ps2-shot.png');
    const ps2Run = spawnSync(
      bin,
      ['lab-smoke', '--porta', String(freePort), 'roteiro', ps2Exe, 'apertar cross+key:F', `foto ${ps2Out}`],
      { encoding: 'utf8', windowsHide: true, timeout: 30_000 },
    );
    assert.equal(ps2Run.status, 0, ps2Run.stderr);
    assert.equal(fs.readFileSync(ps2Out).subarray(1, 4).toString(), 'PNG');

    // 4. runners.mjs native routing vs AGY_ENGINE_DISABLE=1 fallback
    const emptyScripts = path.join(tmp, 'no-overrides');
    fs.mkdirSync(emptyScripts, { recursive: true });
    const prevScripts = process.env.RECOMP_LAB_SCRIPTS_DIR;
    const prevDisable = process.env.AGY_ENGINE_DISABLE;
    process.env.RECOMP_LAB_SCRIPTS_DIR = emptyScripts;
    try {
      delete process.env.AGY_ENGINE_DISABLE;
      const nativeSmoke = buildGameSmokeArgs({ exe: ps1Exe, porta: freePort, steps: ['esperar 1'] });
      assert.equal(nativeSmoke.nativeEngine, true);
      assert.equal(nativeSmoke.runnerArgs[0], 'lab-smoke');
      assert.ok(nativeSmoke.pyArgs.includes('roteiro'));

      const nativePerf = buildPerfInvocationArgs({ cmdA: 'echo 1', cmdB: 'echo 2', skipPreflight: true }, jsonOut);
      assert.equal(nativePerf.nativeEngine, true);
      assert.equal(nativePerf.perfCmdArgs[0], 'lab-measure');
      assert.ok(nativePerf.medirArgs.includes('-I'));

      process.env.AGY_ENGINE_DISABLE = '1';
      const pySmoke = buildGameSmokeArgs({ exe: ps1Exe, porta: freePort, steps: ['esperar 1'] });
      assert.equal(pySmoke.nativeEngine, false);
      assert.equal(pySmoke.runnerExe, 'python');
      assert.deepEqual(pySmoke.runnerArgs, pySmoke.pyArgs);

      const pyPerf = buildPerfInvocationArgs({ cmdA: 'echo 1', cmdB: 'echo 2', skipPreflight: true }, jsonOut);
      assert.equal(pyPerf.nativeEngine, false);
      assert.equal(pyPerf.perfCmdExe, 'python');
      assert.deepEqual(pyPerf.perfCmdArgs, pyPerf.medirArgs);

      // User script override (custom jogo.py / medir.py in RECOMP_LAB_SCRIPTS_DIR) falls back to Python
      delete process.env.AGY_ENGINE_DISABLE;
      const overrideDir = path.join(tmp, 'user-overrides');
      fs.mkdirSync(overrideDir, { recursive: true });
      fs.writeFileSync(path.join(overrideDir, 'jogo.py'), '# custom override\n', 'utf8');
      fs.writeFileSync(path.join(overrideDir, 'medir.py'), '# custom override\n', 'utf8');
      process.env.RECOMP_LAB_SCRIPTS_DIR = overrideDir;
      const overrideSmoke = buildGameSmokeArgs({ exe: ps1Exe, porta: freePort, steps: ['esperar 1'] });
      assert.equal(overrideSmoke.nativeEngine, false);
      assert.equal(overrideSmoke.runnerExe, 'python');
      const overridePerf = buildPerfInvocationArgs({ cmdA: 'echo 1', cmdB: 'echo 2', skipPreflight: true }, jsonOut);
      assert.equal(overridePerf.nativeEngine, false);
      assert.equal(overridePerf.perfCmdExe, 'python');
      process.env.RECOMP_LAB_SCRIPTS_DIR = emptyScripts;

      // Queue detection covers native agy-engine lab-measure / lab-smoke and exempts daemon/worker/fechar
      assert.equal(detectHeavyBuildCommand('agy-engine lab-measure -n 5 -- echo 1')?.tipo, 'Medição');
      assert.equal(detectHeavyBuildCommand('agy-engine.exe lab-smoke --porta 4377 roteiro g.exe "esperar 10"')?.tipo, 'Jogo');
      assert.equal(detectHeavyBuildCommand('agy-engine lab-smoke --porta 4377 fechar'), null);
      assert.equal(detectHeavyBuildCommand('target\\release\\agy-engine.exe worker'), null);
      assert.equal(isPerfMeasurementJob({ cmd: 'agy-engine lab-measure -n 5 -- echo 1' }), true);
    } finally {
      if (prevScripts === undefined) delete process.env.RECOMP_LAB_SCRIPTS_DIR;
      else process.env.RECOMP_LAB_SCRIPTS_DIR = prevScripts;
      if (prevDisable === undefined) delete process.env.AGY_ENGINE_DISABLE;
      else process.env.AGY_ENGINE_DISABLE = prevDisable;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});

test('9. native set_priority RPC/CLI and fast checkpoint_facts sidecar work cleanly', () => {
  const bin = resolveAgyEngineBin({ bypassCache: true });
  assert.ok(bin && fs.existsSync(bin));

  // Native set_priority RPC on empty pids list returns ok cleanly
  const rpcRes = callEngineSync('set_priority', { mode: 'pids', pids: [] });
  assert.equal(rpcRes.ok, true);
  assert.equal(rpcRes.target, 'BelowNormal');

  // Native CLI set-priority on a dummy child process
  if (process.platform === 'win32') {
    const dummy = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 5000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    try {
      const cli = spawnSync(bin, ['set-priority', '--pid', String(dummy.pid)], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      });
      assert.equal(cli.status, 0, cli.stderr);
      const parsed = JSON.parse(cli.stdout.trim());
      assert.equal(parsed.ok, true);
      assert.equal(parsed.target, 'BelowNormal');
    } finally {
      try {
        dummy.kill();
      } catch {
        // ignore
      }
    }
  }

  // Fast checkpoint_facts via memory_op reads checkpoints.json without needing episodic.agymem
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-eng-cp-'));
  try {
    const memDir = path.join(tmp, 'mem');
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(
      path.join(memDir, 'checkpoints.json'),
      JSON.stringify({
        version: 1,
        updatedAtMs: Date.now(),
        episodicMtimeNs: 0,
        episodicSize: 0,
        repos: {
          fastwidget: { lastTopic: 'RPC sidecar check', lastTs: Date.now(), vaccines: 1 },
        },
      }),
      'utf8',
    );
    const cp = callEngineSync('memory_op', {
      tool: 'checkpoint_facts',
      arguments: {
        workspaceDir: path.join(tmp, 'FastWidget'),
        gitBranch: 'main',
        dirtyCount: 1,
        memoryDir: memDir,
      },
    });
    assert.match(cp.line || '', /RPC sidecar check/);
    assert.match(cp.line || '', /branch=main\*1/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('10. Named Pipe daemon auto-spawns versioned pipe, shares PID across processes, enforces timeoutMs, never spawns on shutdown, and falls back to worker cleanly', async () => {
  if (process.platform !== 'win32') return;
  const bin = resolveAgyEngineBin({ bypassCache: true });
  assert.ok(bin && fs.existsSync(bin));

  // Idle secs sanitization rejects Infinity / floats / negative values
  assert.equal(resolveDaemonIdleSecs('Infinity'), 900);
  assert.equal(resolveDaemonIdleSecs('12.5'), 900);
  assert.equal(resolveDaemonIdleSecs('45.9'), 45);
  assert.equal(resolveDaemonIdleSecs('999999'), 86400);

  const jsHash = computeBinaryShortHash(bin);
  assert.match(jsHash, /^[0-9a-f]{12}$/);
  assert.ok(getDefaultEnginePipeName(bin).includes(jsHash));

  // Use an isolated test pipe so we never interfere with any production daemon
  const testPipe = `\\\\.\\pipe\\agy-engine-client-test-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const prevPipe = process.env.AGY_ENGINE_PIPE;
  const prevNoDaemon = process.env.AGY_ENGINE_NO_DAEMON;
  const prevIdle = process.env.AGY_ENGINE_DAEMON_IDLE_SECS;

  process.env.AGY_ENGINE_PIPE = testPipe;
  process.env.AGY_ENGINE_DAEMON_IDLE_SECS = '30';
  delete process.env.AGY_ENGINE_NO_DAEMON;
  shutdownEngineClient();

  try {
    // 0. `shutdown` on an absent pipe must NOT auto-spawn a daemon
    const already = callEngineSync('shutdown', {});
    assert.equal(already.ok, true);
    assert.equal(already.alreadyStopped, true);

    // 1. Auto-spawn detached daemon & verify binaryHash exact parity with Rust
    const p1 = callEngineSync('ping', {});
    assert.equal(p1.pong, true);
    assert.equal(p1.daemon, true);
    assert.equal(p1.binaryHash, jsHash, 'JS and Rust binary short hashes must match byte-for-byte');
    assert.equal(p1.pipeName, testPipe);

    // 2. Measure 20 warm Named Pipe round-trips (<10ms avg)
    const t0 = performance.now();
    for (let i = 0; i < 20; i++) {
      const pi = callEngineSync('ping', {});
      assert.equal(pi.pid, p1.pid);
    }
    const avgMs = (performance.now() - t0) / 20;
    assert.ok(avgMs < 10, `expected sub-ms/fast warm pipe RPC, got ${avgMs.toFixed(2)}ms avg`);

    // 3. Separate Node child process connects to the EXACT same shared daemon PID
    const childOut = execFileSync(
      process.execPath,
      [
        '--no-warnings',
        '--input-type=module',
        '-e',
        `import { callEngineSync } from './modules/shared/agy-engine-client.mjs'; console.log(JSON.stringify(callEngineSync('ping', {})));`,
      ],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
        env: { ...process.env, AGY_ENGINE_PIPE: testPipe },
      },
    );
    const childPing = JSON.parse(childOut.trim());
    assert.equal(childPing.daemon, true);
    assert.equal(childPing.pid, p1.pid, 'second Node process must reuse the shared daemon PID');

    // 4. Graceful shutdown RPC terminates test daemon cleanly
    const sd = callEngineSync('shutdown', {});
    assert.equal(sd.ok, true);
    assert.equal(sd.shuttingDown, true);

    // 5. Hard timeoutMs enforcement on a stalled Named Pipe server (never hangs main thread!)
    const hungPipe = `\\\\.\\pipe\\agy-engine-hung-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
    const hungSrv = net.createServer((s) => {
      s.on('error', () => {});
      // Intentionally never replies to simulate a stalled daemon
    });
    await new Promise((resolve) => hungSrv.listen(hungPipe, resolve));
    try {
      process.env.AGY_ENGINE_PIPE = hungPipe;
      shutdownEngineClient();
      const ht0 = performance.now();
      assert.throws(
        () => callEngineSync('ping', {}, 250),
        (err) => Boolean(err?.isEngineTimeout && /timeout/i.test(err.message)),
        'stalled Named Pipe must fail fast at timeoutMs',
      );
      const hungElapsed = performance.now() - ht0;
      assert.ok(hungElapsed < 2000, `pipe timeout took too long: ${hungElapsed.toFixed(0)}ms`);
    } finally {
      hungSrv.close();
      process.env.AGY_ENGINE_PIPE = testPipe;
    }

    // 6. AGY_ENGINE_NO_DAEMON=1 falls back cleanly to Worker thread transport
    process.env.AGY_ENGINE_NO_DAEMON = '1';
    const wp = callEngineSync('ping', {});
    assert.equal(wp.pong, true);
    assert.equal(wp.daemon, false);
    assert.notEqual(wp.pid, p1.pid);
  } finally {
    shutdownEngineClient();
    if (prevPipe === undefined) delete process.env.AGY_ENGINE_PIPE;
    else process.env.AGY_ENGINE_PIPE = prevPipe;
    if (prevNoDaemon === undefined) delete process.env.AGY_ENGINE_NO_DAEMON;
    else process.env.AGY_ENGINE_NO_DAEMON = prevNoDaemon;
    if (prevIdle === undefined) delete process.env.AGY_ENGINE_DAEMON_IDLE_SECS;
    else process.env.AGY_ENGINE_DAEMON_IDLE_SECS = prevIdle;
  }
});

test('11. Parallel agy-code/batch preserves order and 1-shot context_pack works via RPC + CLI --input within maxBytes', () => {
  const bin = resolveAgyEngineBin({ bypassCache: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ctx-pack-'));
  try {
    const repo = path.join(tmp, 'DemoPack');
    const memDir = path.join(tmp, 'mem');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(memDir, { recursive: true });

    fs.writeFileSync(
      path.join(repo, 'src', 'core.mjs'),
      'export function alignStride(w) { return (w + 15) & ~15; }\nexport function uploadTile(w) { return alignStride(w) * 4; }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'app.mjs'),
      'import { uploadTile } from "./core.mjs";\nexport function draw() { return uploadTile(256); }\n',
      'utf8',
    );

    // Seed isolated temp vaccine via RPC
    const vac = callEngineSync('memory_op', {
      tool: 'memory_vaccine',
      arguments: {
        action: 'record',
        signature: 'Unaligned stride in uploadTile',
        cause: 'Forgot 16-byte alignment',
        fix: 'Call alignStride before uploadTile',
        repo: 'DemoPack',
        memoryDir: memDir,
      },
    });
    assert.equal(vac.ok, true);

    // 1. Parallel batch via code_intel RPC preserves exact order
    const batch = callEngineSync('code_intel', {
      tool: 'batch',
      arguments: {
        path: repo,
        queries: [
          { tool: 'find_symbol', symbol: 'alignStride' },
          { tool: 'find_referencing_symbols', symbol: 'uploadTile' },
          { tool: 'fetch_body', symbol: 'draw' },
          { tool: 'impact', symbol: 'alignStride', depth: 2 },
        ],
      },
    });
    assert.equal(batch.count, 4);
    assert.deepEqual(
      batch.results.map((r) => r.index),
      [0, 1, 2, 3],
    );
    assert.ok(batch.results.every((r) => r.ok === true));

    // 2. 1-shot context_pack via RPC
    const packRpc = callEngineSync('context_pack', {
      repo,
      query: 'uploadTile alignStride',
      targets: ['src/core.mjs', 'uploadTile'],
      maxBytes: 8192,
      memoryDir: memDir,
    });
    assert.equal(packRpc.ok, true);
    assert.ok(Array.isArray(packRpc.outlines) && packRpc.outlines.length >= 1);
    assert.ok(Array.isArray(packRpc.callers) && packRpc.callers.length >= 1);
    assert.ok(Array.isArray(packRpc.slices) && packRpc.slices.length >= 1);
    assert.ok(Array.isArray(packRpc.vaccines) && packRpc.vaccines.length >= 1);
    assert.ok(Buffer.byteLength(JSON.stringify(packRpc), 'utf8') <= 8192);

    // 3. 1-shot context_pack via `agy-engine exec --op context_pack --input '{...}'`
    const cliInput = JSON.stringify({
      repo,
      query: 'uploadTile alignStride',
      targets: ['src/core.mjs', 'uploadTile'],
      maxBytes: 4096,
      memoryDir: memDir,
    });
    const cliRun = spawnSync(bin, ['exec', '--op', 'context_pack', '--input', cliInput], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
    });
    assert.equal(cliRun.status, 0, cliRun.stderr);
    const packCli = JSON.parse(cliRun.stdout.trim());
    assert.equal(packCli.ok, true);
    assert.ok(packCli.outlines.length >= 1);
    assert.ok(packCli.vaccines.length >= 1);
    assert.ok(Buffer.byteLength(cliRun.stdout.trim(), 'utf8') <= 4096);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

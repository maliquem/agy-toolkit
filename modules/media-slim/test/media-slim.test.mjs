import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { probeImageDims, resolveFfmpegBin } from '../lib/media.mjs';
import { processPreInvocation } from '../hooks/pre-invocation.mjs';
import { processPreToolUse } from '../hooks/pre-tool-use.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.AGY_TOOLKIT_DISABLE_ACTIVITY = '1';
const FFMPEG = resolveFfmpegBin();

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('1. ffmpeg is resolved cleanly on this machine', () => {
  assert.ok(FFMPEG, 'ffmpeg binary must be available');
});

test('2. PreToolUse skips non-images, small images, full-res tags, and ocr_1x/gold paths', () => {
  const tmp = makeTempDir('media-slim-skip-');
  const cacheDir = path.join(tmp, 'cache');
  process.env.MEDIA_SLIM_CACHE_DIR = cacheDir;
  try {
    // Non-image fast path
    const cpp = processPreToolUse({ toolCall: { name: 'read_file', args: { Path: 'K:\\src\\gs_vulkan_backend.cpp' } } });
    assert.equal(cpp.decision, 'allow');
    assert.equal(cpp.overwrite, undefined);

    // Small 256x256 PNG
    const smallPng = path.join(tmp, 'icon.png');
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=256x256', '-frames:v', '1', smallPng]);
    const smallRes = processPreToolUse({ toolCall: { name: 'read_file', args: { Path: smallPng } } });
    assert.equal(smallRes.overwrite, undefined);

    // Large PNG inside ocr/ or dourada/ directory -> skipped
    const ocrDir = path.join(tmp, 'dourada');
    fs.mkdirSync(ocrDir, { recursive: true });
    const ocrPng = path.join(ocrDir, 'tex.png');
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=2560x1440', '-frames:v', '1', ocrPng]);
    const ocrRes = processPreToolUse({ toolCall: { name: 'read_file', args: { Path: ocrPng } } });
    assert.equal(ocrRes.overwrite, undefined);

    // Large PNG with [full-res] in user prompt -> skipped
    const fullRes = processPreToolUse({
      toolCall: { name: 'read_file', args: { Path: path.join(tmp, 'normal.png') } },
      lastUserInput: 'Olhe os detalhes pixel a pixel [full-res]',
    });
    assert.equal(fullRes.overwrite, undefined);
  } finally {
    delete process.env.MEDIA_SLIM_CACHE_DIR;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. PreToolUse shrinks 2560x1440 RGBA PNG into cache, preserves original & alpha, hits cache on 2nd call', () => {
  const tmp = makeTempDir('media-slim-read-');
  const cacheDir = path.join(tmp, 'cache');
  process.env.MEDIA_SLIM_CACHE_DIR = cacheDir;
  process.env.PLUGIN_DATA = path.join(tmp, 'data');
  try {
    const bigPng = path.join(tmp, 'frame_6x.png');
    // Generate 2560x1440 RGBA PNG with alpha channel
    execFileSync(FFMPEG, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=2560x1440,format=rgba,geq=r=r(X\\,Y):g=g(X\\,Y):b=b(X\\,Y):a=128',
      '-frames:v',
      '1',
      bigPng,
    ]);
    const origBuf = fs.readFileSync(bigPng);
    const origDims = probeImageDims(bigPng, '.png');
    assert.deepEqual(origDims, { width: 2560, height: 1440 });

    const out1 = processPreToolUse({ toolCall: { name: 'read_file', args: { Path: bigPng } } });
    assert.equal(out1.decision, 'allow');
    assert.ok(out1.overwrite?.Path, 'expected cached Path overwrite');
    assert.notEqual(out1.overwrite.Path, bigPng);
    assert.ok(fs.existsSync(out1.overwrite.Path));

    // Check resized dims <= 1280 and smaller size
    const newDims = probeImageDims(out1.overwrite.Path, '.png');
    assert.deepEqual(newDims, { width: 1280, height: 720 });
    assert.ok(fs.statSync(out1.overwrite.Path).size < origBuf.length);

    // Original must be 100% untouched byte-for-byte
    assert.equal(Buffer.compare(origBuf, fs.readFileSync(bigPng)), 0);

    // 2nd call must hit exact same cached preview
    const out2 = processPreToolUse({ toolCall: { name: 'read_file', args: { Path: bigPng } } });
    assert.equal(out2.overwrite?.Path, out1.overwrite.Path);
  } finally {
    delete process.env.MEDIA_SLIM_CACHE_DIR;
    delete process.env.PLUGIN_DATA;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. PreInvocation compresses fresh .user_uploaded JPG and WAV in-place silently and is idempotent', () => {
  const tmp = makeTempDir('media-slim-upload-');
  const uploadDir = path.join(tmp, '.user_uploaded');
  fs.mkdirSync(uploadDir, { recursive: true });
  process.env.PLUGIN_DATA = path.join(tmp, 'data');
  try {
    const jpgPath = path.join(uploadDir, 'screen_2560.jpg');
    execFileSync(FFMPEG, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=2560x1440',
      '-frames:v',
      '1',
      '-q:v',
      '1',
      jpgPath,
    ]);
    const wavPath = path.join(uploadDir, 'voice.wav');
    execFileSync(FFMPEG, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=4',
      '-ac',
      '2',
      '-c:a',
      'pcm_s16le',
      wavPath,
    ]);

    const jpgBefore = fs.statSync(jpgPath).size;
    const wavBefore = fs.statSync(wavPath).size;
    assert.ok(wavBefore > 512 * 1024, `expected wav > 512KB, got ${wavBefore}`);

    // Skip when invocationNum > 0
    const midTurn = processPreInvocation({
      invocationNum: 2,
      conversationId: 'conv-1',
      artifactDirectoryPath: tmp,
      lastUserInput: 'Veja a tela e o audio',
    });
    assert.deepEqual(midTurn, {});
    assert.equal(fs.statSync(jpgPath).size, jpgBefore);

    // Run at invocationNum === 0
    const res1 = processPreInvocation({
      invocationNum: 0,
      conversationId: 'conv-1',
      artifactDirectoryPath: tmp,
      lastUserInput: 'Veja a tela e o audio',
    });
    assert.deepEqual(res1, {});

    const jpgAfter = fs.statSync(jpgPath).size;
    const wavAfter = fs.statSync(wavPath).size;
    const jpgDims = probeImageDims(jpgPath, '.jpg');
    assert.deepEqual(jpgDims, { width: 1280, height: 720 });
    assert.ok(jpgAfter < jpgBefore * 0.5, `expected jpg shrink: ${jpgBefore} -> ${jpgAfter}`);
    assert.ok(wavAfter < wavBefore * 0.3, `expected wav shrink: ${wavBefore} -> ${wavAfter}`);

    // 2nd run is a strict idempotent no-op
    const mtimeAfter1 = fs.statSync(jpgPath).mtimeMs;
    const res2 = processPreInvocation({
      invocationNum: 0,
      conversationId: 'conv-1',
      artifactDirectoryPath: tmp,
      lastUserInput: 'Outra pergunta',
    });
    assert.deepEqual(res2, {});
    assert.equal(fs.statSync(jpgPath).mtimeMs, mtimeAfter1);
  } finally {
    delete process.env.PLUGIN_DATA;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. Live stdin subprocess execution works for both hook entrypoints', () => {
  const preInvOut = execFileSync('node', ['hooks/pre-invocation.mjs'], {
    cwd: PLUGIN_ROOT,
    input: JSON.stringify({ invocationNum: 1, lastUserInput: 'hello' }),
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(preInvOut), {});

  const preToolOut = execFileSync('node', ['hooks/pre-tool-use.mjs'], {
    cwd: PLUGIN_ROOT,
    input: JSON.stringify({ toolCall: { name: 'read_file', args: { Path: 'C:\\repo\\main.cpp' } } }),
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(preToolOut), { decision: 'allow' });
});

test('6. Regression: [full-res] on Turn 1 pins uploads so Turn 2 never compresses them in-place', () => {
  const tmp = makeTempDir('media-slim-pin-');
  const uploadDir = path.join(tmp, '.user_uploaded');
  fs.mkdirSync(uploadDir, { recursive: true });
  process.env.PLUGIN_DATA = path.join(tmp, 'data');
  try {
    const jpgPath = path.join(uploadDir, 'keep_full.jpg');
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=2560x1440', '-frames:v', '1', '-q:v', '1', jpgPath]);
    const origSize = fs.statSync(jpgPath).size;

    processPreInvocation({ invocationNum: 0, conversationId: 'pin-conv', artifactDirectoryPath: tmp, lastUserInput: 'Confira [full-res]' });
    assert.equal(fs.statSync(jpgPath).size, origSize);

    // Turn 2 without [full-res] must STILL leave pinned file untouched
    processPreInvocation({ invocationNum: 0, conversationId: 'pin-conv', artifactDirectoryPath: tmp, lastUserInput: 'E agora?' });
    assert.equal(fs.statSync(jpgPath).size, origSize);
    assert.deepEqual(probeImageDims(jpgPath, '.jpg'), { width: 2560, height: 1440 });
  } finally {
    delete process.env.PLUGIN_DATA;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('7. appendSavingsLog rotates atomically keeping last keepLines entries, recovers stale lock, and leaves no temp files', async () => {
  const { appendSavingsLog } = await import('../lib/media.mjs');
  const tmp = makeTempDir('media-slim-rot-');
  process.env.PLUGIN_DATA = tmp;
  try {
    const logPath = path.join(tmp, 'savings.jsonl');
    const lockPath = `${logPath}.rot.lock`;

    // Seed stale lock (>10s old) to ensure stale lock recovery works
    fs.writeFileSync(lockPath, '', 'utf8');
    const oldDate = new Date(Date.now() - 25_000);
    fs.utimesSync(lockPath, oldDate, oldDate);

    // Seed 8 entries exceeding small custom maxBytes threshold
    for (let i = 1; i <= 8; i++) {
      appendSavingsLog({ kind: 'read_file_image', file: `img_${i}.png`, beforeBytes: 1000 * i, afterBytes: 200 * i, savedPct: 80 }, { maxBytes: 10_000, keepLines: 3 });
    }
    // Trigger rotation on 9th write with maxBytes=200 and keepLines=3 (keeps 6, 7, 8 + appends 9 -> 4 lines total)
    appendSavingsLog({ kind: 'read_file_image', file: 'img_9.png', beforeBytes: 9000, afterBytes: 1800, savedPct: 80 }, { maxBytes: 200, keepLines: 3 });

    const lines = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.deepEqual(
      lines.map((x) => x.file),
      ['img_6.png', 'img_7.png', 'img_8.png', 'img_9.png'],
    );
    const leftovers = fs.readdirSync(tmp).filter((n) => n !== 'savings.jsonl');
    assert.deepEqual(leftovers, [], 'atomic rotation must not leave .tmp or .rot.lock files behind');
  } finally {
    delete process.env.PLUGIN_DATA;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('9. Regression: PreToolUse never replaces a PNG with a larger re-encoded file even when shrankDims is true', () => {
  const tmp = makeTempDir('media-slim-png-nogrow-');
  const cacheDir = path.join(tmp, 'cache');
  process.env.MEDIA_SLIM_CACHE_DIR = cacheDir;
  process.env.PLUGIN_DATA = path.join(tmp, 'data');
  try {
    // Solid-color 1600x900 PNG compresses to ~2-4 KB originally; Lanczos3 resizing to 1280x720
    // produces equal or larger PNG bytes when re-encoded, so media-slim MUST keep the original.
    const flatPng = path.join(tmp, 'ui_flat_1600x900.png');
    execFileSync(FFMPEG, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=0x1e2230:s=1600x900',
      '-frames:v',
      '1',
      '-compression_level',
      '9',
      flatPng,
    ]);
    const origSize = fs.statSync(flatPng).size;
    assert.deepEqual(probeImageDims(flatPng, '.png'), { width: 1600, height: 900 });

    const out = processPreToolUse(
      { toolCall: { name: 'read_file', args: { Path: flatPng } } },
      {
        enabled: true,
        optimizeReadFileImages: true,
        maxImageEdge: 1280,
        minReadImageBytes: 1,
        maxMediaBytes: 50 * 1024 * 1024,
        ffmpegTimeoutMs: 10_000,
        logSavings: false,
      },
    );
    assert.equal(out.decision, 'allow');
    if (out.overwrite?.Path) {
      const newSize = fs.statSync(out.overwrite.Path).size;
      assert.ok(newSize < origSize, `resized PNG (${newSize}B) must be strictly smaller than original (${origSize}B)`);
    } else {
      // Kept original and wrote .skip marker so subsequent calls skip re-encoding AND skip hashing/ledger I/O
      const skipFiles = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).filter((n) => n.endsWith('.skip')) : [];
      assert.equal(skipFiles.length, 1);
      const ledgerPath = path.join(cacheDir, 'recent-reads.json');
      assert.equal(fs.existsSync(ledgerPath), false, 'skipped PNG must not hash or touch recent-reads.json');
      const out2 = processPreToolUse(
        { toolCall: { name: 'read_file', args: { Path: flatPng } } },
        {
          enabled: true,
          optimizeReadFileImages: true,
          maxImageEdge: 1280,
          minReadImageBytes: 1,
          maxMediaBytes: 50 * 1024 * 1024,
          ffmpegTimeoutMs: 10_000,
          logSavings: false,
        },
      );
      assert.equal(out2.overwrite, undefined);
      assert.equal(fs.existsSync(ledgerPath), false, '.skip fast-path must return before hashing/recording');
    }
  } finally {
    delete process.env.MEDIA_SLIM_CACHE_DIR;
    delete process.env.PLUGIN_DATA;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('8. Main-session large PNG read adds av_verify_visual hint, duplicate read avoids re-encode, subagent omits hint', () => {
  const tmp = makeTempDir('media-slim-dup-');
  const cacheDir = path.join(tmp, 'cache');
  process.env.MEDIA_SLIM_CACHE_DIR = cacheDir;
  process.env.PLUGIN_DATA = path.join(tmp, 'data');
  try {
    const bigPng = path.join(tmp, 'ui_capture.png');
    execFileSync(FFMPEG, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=1920x1080',
      '-frames:v',
      '1',
      bigPng,
    ]);

    // 1st main-session read -> compresses + includes av_verify_visual / flash subagent hint
    const r1 = processPreToolUse({ toolCall: { name: 'read_file', args: { Path: bigPng } } });
    assert.ok(r1.overwrite?.Path);
    assert.match(r1.reason || '', /av_verify_visual/);
    assert.match(r1.reason || '', /flash/);

    // 2nd main-session read -> duplicate detection hits cache without re-encoding
    const r2 = processPreToolUse({ toolCall: { name: 'read_file', args: { Path: bigPng } } });
    assert.equal(r2.overwrite?.Path, r1.overwrite.Path);
    assert.match(r2.reason || '', /duplicada|2×/i);

    // Subagent read -> compresses/caches cleanly WITHOUT nagging to delegate further
    const subRes = processPreToolUse({
      toolCall: { name: 'read_file', args: { Path: bigPng } },
      isSubagent: true,
    });
    assert.equal(subRes.overwrite?.Path, r1.overwrite.Path);
    assert.doesNotMatch(subRes.reason || '', /av_verify_visual/);
  } finally {
    delete process.env.MEDIA_SLIM_CACHE_DIR;
    delete process.env.PLUGIN_DATA;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tryCallEngineSync } from '../../shared/agy-engine-client.mjs';

export const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp']);
export const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.mkv']);
export const AUDIO_EXTS = new Set(['.wav', '.mp3', '.m4a', '.ogg', '.flac']);

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  optimizeUploads: true,
  optimizeReadFileImages: true,
  maxImageEdge: 1280,
  minUploadImageBytes: 180 * 1024,
  minReadImageBytes: 250 * 1024,
  minVideoBytes: Math.round(1.5 * 1024 * 1024),
  minAudioBytes: 512 * 1024,
  maxMediaBytes: 512 * 1024 * 1024,
  uploadFreshWindowMs: 15 * 60 * 1000,
  maxFilesPerTurn: 4,
  ffmpegTimeoutMs: 12_000,
  logSavings: true,
});

export const FULL_RES_PROMPT_RE = /\[(full-res|no-slim|original-img)\]/i;
export const FULL_RES_PATH_RE = /(?:^|[\\/._-])(ocr(?:_1x|_raw)?|full[-_]?res|1x_nativo|gold(?:en)?|ouro|dourad[oa]|gs-dumps-ref)(?:$|[\\/._-])/i;

const SAVINGS_ROTATE_LOCK_STALE_MS = 10_000;

export function loadConfig() {
  const cfgDir = process.env.AGY_TOOLKIT_CONFIG_DIR || path.join(os.homedir(), '.gemini', 'config');
  const cfgPath = path.join(cfgDir, 'media-slim.json');
  try {
    if (!fs.existsSync(cfgPath)) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return { ...DEFAULT_CONFIG, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function getPluginDataDir() {
  return process.env.PLUGIN_DATA || path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'media-slim');
}

export function getImageCacheDir() {
  return process.env.MEDIA_SLIM_CACHE_DIR || path.join(os.tmpdir(), 'agy-media-slim-cache');
}

export function classifyMediaExt(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return { kind: 'image', ext };
  if (VIDEO_EXTS.has(ext)) return { kind: 'video', ext };
  if (AUDIO_EXTS.has(ext)) return { kind: 'audio', ext };
  return null;
}

/**
 * Pure-Node header reader for PNG, JPEG, WebP, and BMP dimensions (reads <= 64 KB, < 1ms).
 */
export function probeImageDims(filePath, ext) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(65536);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    const slice = buf.subarray(0, bytesRead);
    if (slice.length < 26) return null;

    if (ext === '.png') {
      if (slice[0] === 0x89 && slice[1] === 0x50 && slice[2] === 0x4e && slice[3] === 0x47) {
        return { width: slice.readUInt32BE(16), height: slice.readUInt32BE(20) };
      }
      return null;
    }

    if (ext === '.bmp') {
      if (slice[0] === 0x42 && slice[1] === 0x4d) {
        return { width: Math.abs(slice.readInt32LE(18)), height: Math.abs(slice.readInt32LE(22)) };
      }
      return null;
    }

    if (ext === '.webp') {
      if (
        slice.subarray(0, 4).toString('ascii') === 'RIFF' &&
        slice.subarray(8, 12).toString('ascii') === 'WEBP' &&
        slice.length >= 30
      ) {
        const chunk = slice.subarray(12, 16).toString('ascii');
        if (chunk === 'VP8X') {
          return {
            width: 1 + (slice[24] | (slice[25] << 8) | (slice[26] << 16)),
            height: 1 + (slice[27] | (slice[28] << 8) | (slice[29] << 16)),
          };
        }
        if (chunk === 'VP8 ') {
          return { width: slice.readUInt16LE(26) & 0x3fff, height: slice.readUInt16LE(28) & 0x3fff };
        }
        if (chunk === 'VP8L') {
          const bits = slice.readUInt32LE(21);
          return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
        }
      }
      return null;
    }

    if (ext === '.jpg' || ext === '.jpeg') {
      if (slice[0] === 0xff && slice[1] === 0xd8 && slice[2] === 0xff) {
        let off = 2;
        while (off + 4 < slice.length) {
          if (slice[off] !== 0xff) {
            off += 1;
            continue;
          }
          // Skip 0xFF fill bytes before marker
          while (off < slice.length && slice[off] === 0xff) off += 1;
          if (off >= slice.length) break;
          const marker = slice[off];
          off += 1;
          if (marker === 0xd9 || marker === 0xda) break;
          // Standalone markers with no length field (RST0..RST7, TEM)
          if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
          if (off + 2 > slice.length) break;
          const segLen = slice.readUInt16BE(off);
          if (segLen < 2 || off + segLen > slice.length) break;
          if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb)) {
            if (off + 7 <= slice.length) {
              return { width: slice.readUInt16BE(off + 5), height: slice.readUInt16BE(off + 3) };
            }
            break;
          }
          off += segLen;
        }
      }
      return null;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

let cachedFfmpegPath = null;

export function resolveFfmpegBin({ bypassCache = false } = {}) {
  if (!bypassCache && cachedFfmpegPath !== null) return cachedFfmpegPath;
  if (process.env.MEDIA_SLIM_FFMPEG && fs.existsSync(process.env.MEDIA_SLIM_FFMPEG)) {
    cachedFfmpegPath = process.env.MEDIA_SLIM_FFMPEG;
    return cachedFfmpegPath;
  }
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 2500, windowsHide: true });
    cachedFfmpegPath = 'ffmpeg';
    return cachedFfmpegPath;
  } catch {
    // Fallback: locate WinGet Gyan.FFmpeg binary if PATH wasn't refreshed
  }
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const pkgRoot = path.join(localApp, 'Microsoft', 'WinGet', 'Packages');
    try {
      for (const dir of fs.readdirSync(pkgRoot)) {
        if (!/ffmpeg/i.test(dir)) continue;
        const base = path.join(pkgRoot, dir);
        for (const sub of fs.readdirSync(base)) {
          const cand = path.join(base, sub, 'bin', 'ffmpeg.exe');
          if (fs.existsSync(cand)) {
            cachedFfmpegPath = cand;
            return cachedFfmpegPath;
          }
        }
      }
    } catch {
      // ignore
    }
  }
  cachedFfmpegPath = '';
  return '';
}

function buildFfmpegArgs(inputPath, outputPath, kind, outExt, maxEdge) {
  const base = ['-hide_banner', '-loglevel', 'error', '-y', '-i', inputPath];
  if (kind === 'image') {
    const vf = `scale='min(${maxEdge},iw)':'min(${maxEdge},ih)':force_original_aspect_ratio=decrease:flags=lanczos`;
    if (outExt === '.png') {
      return [...base, '-vf', vf, '-frames:v', '1', '-compression_level', '6', outputPath];
    }
    if (outExt === '.jpg' || outExt === '.jpeg') {
      return [...base, '-vf', vf, '-frames:v', '1', '-q:v', '4', outputPath];
    }
    if (outExt === '.webp') {
      return [...base, '-vf', vf, '-frames:v', '1', '-c:v', 'libwebp', '-quality', '82', outputPath];
    }
    return [...base, '-vf', vf, '-frames:v', '1', outputPath];
  }

  if (kind === 'video') {
    // Preserve frame smoothness for gameplay/hitch captures; shrink resolution & bitrate cleanly.
    const vf = `scale='min(${maxEdge},iw)':'min(${maxEdge},ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2`;
    if (outExt === '.webm') {
      return [...base, '-vf', vf, '-c:v', 'libvpx-vp9', '-crf', '32', '-b:v', '0', '-c:a', 'libopus', '-ac', '1', '-b:a', '48k', outputPath];
    }
    return [
      ...base,
      '-vf',
      vf,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '28',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-b:a',
      '48k',
      '-movflags',
      '+faststart',
      outputPath,
    ];
  }

  if (kind === 'audio') {
    if (outExt === '.wav') return [...base, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', outputPath];
    if (outExt === '.mp3') return [...base, '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '48k', outputPath];
    if (outExt === '.m4a') return [...base, '-ac', '1', '-ar', '16000', '-c:a', 'aac', '-b:a', '48k', outputPath];
    if (outExt === '.ogg') return [...base, '-ac', '1', '-ar', '16000', '-c:a', 'libvorbis', '-q:a', '2', outputPath];
    if (outExt === '.flac') return [...base, '-ac', '1', '-ar', '16000', '-c:a', 'flac', outputPath];
  }
  return null;
}

export function compressToFile(inputPath, outputPath, { kind, outExt, maxEdge = 1280, timeoutMs = 12_000 }) {
  const normExt = String(outExt || '').toLowerCase();
  const explicitFfmpegOverride = Boolean(String(process.env.MEDIA_SLIM_FFMPEG || '').trim());
  // Pure-Rust image-webp encodes lossless VP8L only; prefer ffmpeg lossy libwebp when available to avoid inflating lossy WebPs
  const preferFfmpegForLossyWebp = kind === 'image' && normExt === '.webp' && Boolean(resolveFfmpegBin());
  const engineSupported =
    !explicitFfmpegOverride &&
    !preferFfmpegForLossyWebp &&
    ((kind === 'image' && IMAGE_EXTS.has(normExt)) || (kind === 'audio' && normExt === '.wav'));

  if (engineSupported) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    const eng = tryCallEngineSync(
      'media_compress',
      { inputPath, outputPath, kind, outExt: normExt, maxEdge },
      timeoutMs,
    );
    if (eng.used && eng.ok && eng.result?.ok && eng.result.size > 0) {
      return { ok: true, size: eng.result.size };
    }
    try {
      fs.rmSync(outputPath, { force: true });
    } catch {
      // ignore cleanup before fallback
    }
  }

  const ffmpeg = resolveFfmpegBin();
  if (!ffmpeg) return { ok: false, reason: 'ffmpeg_missing' };
  const args = buildFfmpegArgs(inputPath, outputPath, kind, normExt, maxEdge);
  if (!args) return { ok: false, reason: 'unsupported_ext' };

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  try {
    execFileSync(ffmpeg, args, { stdio: 'ignore', timeout: timeoutMs });
    const st = fs.statSync(outputPath);
    if (!st.isFile() || st.size <= 0) {
      try {
        fs.rmSync(outputPath, { force: true });
      } catch {
        // ignore
      }
      return { ok: false, reason: 'empty_output' };
    }
    return { ok: true, size: st.size };
  } catch (err) {
    try {
      fs.rmSync(outputPath, { force: true });
    } catch {
      // ignore
    }
    return { ok: false, reason: err?.code || 'ffmpeg_error' };
  }
}

export function replaceFileAtomic(tmpPath, targetPath) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return true;
    } catch (err) {
      if (attempt === 4 || (err?.code !== 'EPERM' && err?.code !== 'EBUSY' && err?.code !== 'EACCES')) {
        break;
      }
      const until = Date.now() + 15 * (attempt + 1);
      while (Date.now() < until) {
        // bounded Windows rename backoff
      }
    }
  }
  try {
    fs.rmSync(tmpPath, { force: true });
  } catch {
    // ignore
  }
  return false;
}

export function isSubagentPayload(payload = {}) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.isSubagent === true || payload.subagent === true) return true;
  if (typeof payload.parentConversationId === 'string' && payload.parentConversationId.trim()) return true;
  if (typeof payload.transcriptPath === 'string' && /[\\/]subagents[\\/]/i.test(payload.transcriptPath)) return true;
  if (typeof payload.agentName === 'string' && /^(?:research|self|browser|image-generator|subagent)/i.test(payload.agentName.trim())) return true;
  return false;
}

export function estimateImageTokensSaved(beforeBytes, afterBytes) {
  const diff = Math.max(0, Number(beforeBytes || 0) - Number(afterBytes || 0));
  if (diff <= 0) return 0;
  // Conservative multimodal token estimate (~1 token per 750 bytes of raw PNG/JPG payload delta)
  return Math.max(10, Math.round(diff / 750));
}

export function computeImageContentHash(filePath, st) {
  const size = st?.size ?? 0;
  const maxHashBytes = 16 * 1024 * 1024;
  try {
    if (size > 0 && size <= maxHashBytes) {
      return crypto.createHash('sha1').update(fs.readFileSync(filePath)).digest('hex').slice(0, 24);
    }
    const fd = fs.openSync(filePath, 'r');
    try {
      const head = Buffer.allocUnsafe(65536);
      const n = fs.readSync(fd, head, 0, head.length, 0);
      return crypto
        .createHash('sha1')
        .update(head.subarray(0, n))
        .update(`|${size}|${Math.trunc(st?.mtimeMs || 0)}`)
        .digest('hex')
        .slice(0, 24);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return crypto
      .createHash('sha1')
      .update(`${filePath}|${size}|${Math.trunc(st?.mtimeMs || 0)}`)
      .digest('hex')
      .slice(0, 24);
  }
}

export function makeImageMetaKey(filePath, st) {
  const canonical = process.platform === 'win32' ? path.resolve(filePath).toLowerCase() : path.resolve(filePath);
  return crypto
    .createHash('sha1')
    .update(`${canonical}|${st?.size ?? 0}|${Math.trunc(st?.mtimeMs || 0)}`)
    .digest('hex')
    .slice(0, 24);
}

export function recordRecentImageRead(
  contentHash,
  filePath,
  { windowMs = 10 * 60 * 1000, now = Date.now(), metaKey = '' } = {},
) {
  const ledgerPath = path.join(getImageCacheDir(), 'recent-reads.json');
  let entries = {};
  try {
    if (fs.existsSync(ledgerPath)) {
      const parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
      if (parsed && typeof parsed === 'object') entries = parsed;
    }
  } catch {
    entries = {};
  }
  const cutoff = now - windowMs;
  for (const [k, v] of Object.entries(entries)) {
    if (!v || Number(v.lastReadAt || 0) < cutoff) delete entries[k];
  }

  let resolvedKey = contentHash || '';
  if (!resolvedKey && metaKey) {
    // O(1) metadata-key match avoids re-reading multi-MB image bytes on cache hits
    if (entries[metaKey]) {
      resolvedKey = metaKey;
    } else {
      for (const [k, v] of Object.entries(entries)) {
        if (v && v.metaKey === metaKey) {
          resolvedKey = k;
          break;
        }
      }
      if (!resolvedKey) resolvedKey = metaKey;
    }
  }
  if (!resolvedKey) {
    resolvedKey = makeImageMetaKey(filePath, null);
  }

  const prev = entries[resolvedKey];
  const isDuplicate = Boolean(prev && Number(prev.lastReadAt || 0) >= cutoff);
  const next = {
    count: isDuplicate ? Number(prev.count || 1) + 1 : 1,
    firstReadAt: isDuplicate ? Number(prev.firstReadAt || now) : now,
    lastReadAt: now,
    file: path.basename(String(filePath || '')),
    ...(metaKey ? { metaKey } : prev?.metaKey ? { metaKey: prev.metaKey } : {}),
  };
  entries[resolvedKey] = next;
  try {
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    const tmp = `${ledgerPath}.${process.pid}.${now}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(entries), 'utf8');
    replaceFileAtomic(tmp, ledgerPath);
  } catch {
    // best-effort duplicate tracking
  }
  return { isDuplicate, ...next };
}

export function makeCachePath(filePath, st, maxEdge, outExt) {
  const canonical = process.platform === 'win32' ? path.resolve(filePath).toLowerCase() : path.resolve(filePath);
  const hash = crypto
    .createHash('sha1')
    .update(`${canonical}|${st.size}|${Math.trunc(st.mtimeMs)}|${maxEdge}`)
    .digest('hex')
    .slice(0, 20);
  return path.join(getImageCacheDir(), `${hash}${outExt}`);
}

export function pruneImageCache(cacheDir) {
  try {
    const names = fs.readdirSync(cacheDir);
    if (names.length <= 250) return;
    const cutoff = Date.now() - 7 * 86400 * 1000;
    for (const n of names) {
      const full = path.join(cacheDir, n);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && st.mtimeMs < cutoff) fs.rmSync(full, { force: true });
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

function acquireSavingsRotateLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') return false;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > SAVINGS_ROTATE_LOCK_STALE_MS) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      return false;
    }
  }
  return false;
}

export function appendSavingsLog(entry, { maxBytes = 256 * 1024, keepLines = 200 } = {}) {
  try {
    const logPath = path.join(getPluginDataDir(), 'savings.jsonl');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    try {
      const st = fs.statSync(logPath);
      if (st.size > maxBytes) {
        const lockPath = `${logPath}.rot.lock`;
        if (acquireSavingsRotateLock(lockPath)) {
          try {
            const freshSt = fs.statSync(logPath);
            if (freshSt.size > maxBytes) {
              const lines = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
              const tmp = `${logPath}.${process.pid}.${Date.now()}.tmp`;
              fs.writeFileSync(tmp, lines.slice(-keepLines).join('\n') + '\n', 'utf8');
              replaceFileAtomic(tmp, logPath);
            }
          } finally {
            try {
              fs.rmSync(lockPath, { force: true });
            } catch {
              // ignore
            }
          }
        }
      }
    } catch {
      // ignore if file does not exist yet
    }
    fs.appendFileSync(logPath, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', 'utf8');
  } catch {
    // best-effort telemetry only
  }
}

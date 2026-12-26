import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FULL_RES_PATH_RE,
  FULL_RES_PROMPT_RE,
  IMAGE_EXTS,
  appendSavingsLog,
  compressToFile,
  computeImageContentHash,
  estimateImageTokensSaved,
  getImageCacheDir,
  isSubagentPayload,
  loadConfig,
  makeCachePath,
  makeImageMetaKey,
  probeImageDims,
  pruneImageCache,
  recordRecentImageRead,
  replaceFileAtomic,
} from '../lib/media.mjs';
import { formatBytes, logActivity } from '../../shared/activity.mjs';

function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

export function processPreToolUse(payload = {}, config = loadConfig()) {
  const allow = { decision: 'allow' };
  if (!config.enabled || !config.optimizeReadFileImages) return allow;

  const args = payload?.toolCall?.args || {};
  const pathKey = typeof args.Path === 'string' ? 'Path' : typeof args.AbsolutePath === 'string' ? 'AbsolutePath' : '';
  if (!pathKey) return allow;

  const rawPath = String(args[pathKey] || '').trim();
  if (!rawPath) return allow;

  // Fast-path (<1ms): exit immediately on all non-image files (code, markdown, json, logs)
  const ext = path.extname(rawPath).toLowerCase();
  if (!IMAGE_EXTS.has(ext)) return allow;

  const lastUserInput = String(payload.lastUserInput || '');
  if (FULL_RES_PROMPT_RE.test(lastUserInput)) return allow;

  const resolved = path.isAbsolute(rawPath)
    ? path.normalize(rawPath)
    : path.resolve(String(payload.cwd || process.cwd()), rawPath);

  const cacheDir = path.resolve(getImageCacheDir());
  const normResolved = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const normCacheDir = process.platform === 'win32' ? cacheDir.toLowerCase() : cacheDir;

  // Skip already-cached previews and pixel-exact OCR/golden directories
  if (normResolved.startsWith(normCacheDir) || FULL_RES_PATH_RE.test(resolved)) {
    return allow;
  }

  let st;
  try {
    st = fs.statSync(resolved);
  } catch {
    return allow;
  }
  if (!st.isFile() || st.size <= 0 || st.size > config.maxMediaBytes) return allow;

  const dims = probeImageDims(resolved, ext);
  const maxDim = dims ? Math.max(dims.width, dims.height) : 0;

  // Leave already-compact images untouched (no unnecessary resize on sprites/icons)
  if (maxDim > 0 && maxDim <= config.maxImageEdge && st.size < config.minReadImageBytes) {
    return allow;
  }
  if (maxDim === 0 && st.size < config.minReadImageBytes) {
    return allow;
  }

  // Keep PNG/JPG/WebP format intact (preserving alpha on PNG/WebP); convert BMP preview to PNG
  const outExt = ext === '.bmp' ? '.png' : ext;
  // Already-bounded lossless PNGs do not benefit from ffmpeg re-encode unless downsizing pixels
  if (maxDim > 0 && maxDim <= config.maxImageEdge && outExt === '.png') {
    return allow;
  }

  const cachePath = makeCachePath(resolved, st, config.maxImageEdge, outExt);
  const skipMarkerPath = `${cachePath}.skip`;
  if (fs.existsSync(skipMarkerPath)) return allow;

  const isMainSession = !isSubagentPayload(payload);
  const isLargeVisualRead =
    isMainSession &&
    (ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp') &&
    (maxDim > config.maxImageEdge || st.size >= config.minReadImageBytes);
  const kvHint = isLargeVisualRead
    ? ' — Dica: prefira av_verify_visual ou subagente flash para evitar inflar o KV-cache.'
    : '';
  const metaKey = makeImageMetaKey(resolved, st);

  if (fs.existsSync(cachePath)) {
    const readTracker = recordRecentImageRead(null, resolved, { metaKey });
    let cachedSize = 0;
    try {
      cachedSize = fs.statSync(cachePath).size;
    } catch {
      // ignore
    }
    const savedBytes = cachedSize > 0 ? Math.max(0, st.size - cachedSize) : 0;
    const estTokens = estimateImageTokensSaved(st.size, cachedSize || st.size);
    if (config.logSavings) {
      logActivity({
        module: 'media-slim',
        action: readTracker.isDuplicate ? 'preview_duplicate_hit' : 'preview_cache_hit',
        status: 'ok',
        title: `${readTracker.isDuplicate ? 'Duplicado em cache' : 'Cache preview'} · ${path.basename(resolved)}`,
        detail: cachedSize > 0
          ? `${formatBytes(st.size)} → ${formatBytes(cachedSize)} (${readTracker.isDuplicate ? `${readTracker.count}× leitura, ` : ''}reuso instantâneo)`
          : 'Reuso instantâneo de preview',
        savedBytes,
        meta: {
          duplicate: readTracker.isDuplicate,
          readCount: readTracker.count,
          estimatedTokensSaved: estTokens,
        },
      });
    }
    const dupTag = readTracker.isDuplicate ? ` [${readTracker.count}× leitura duplicada evitou re-encode]` : '';
    return {
      decision: 'allow',
      reason: `media-slim serviu preview em cache (${config.maxImageEdge}px máx) preservando original intacto${dupTag}${kvHint}`,
      overwrite: { [pathKey]: cachePath },
    };
  }

  const tmpPath = `${cachePath}.${process.pid}.tmp${outExt}`;
  const res = compressToFile(resolved, tmpPath, {
    kind: 'image',
    outExt,
    maxEdge: config.maxImageEdge,
    timeoutMs: config.ffmpegTimeoutMs,
  });

  if (!res.ok) return allow;

  // Never replace an image (especially PNG) with a larger re-encoded file, even when shrankDims is true.
  // Only redirect when output is strictly smaller than input AND either shrank dimensions or cut >=12% bytes.
  const shrankDims = maxDim > config.maxImageEdge;
  const shrankBytes = res.size < st.size * 0.88;
  const grewOrEqual = res.size >= st.size;
  if (grewOrEqual || (!shrankDims && !shrankBytes)) {
    try {
      fs.rmSync(tmpPath, { force: true });
      fs.mkdirSync(path.dirname(skipMarkerPath), { recursive: true });
      fs.writeFileSync(skipMarkerPath, '', 'utf8');
    } catch {
      // ignore
    }
    return allow;
  }

  if (!replaceFileAtomic(tmpPath, cachePath)) {
    return allow;
  }

  const contentHash = computeImageContentHash(resolved, st);
  recordRecentImageRead(contentHash, resolved, { metaKey });

  pruneImageCache(cacheDir);

  const savedBytes = Math.max(0, st.size - res.size);
  const estTokens = estimateImageTokensSaved(st.size, res.size);
  if (config.logSavings) {
    const savedPct = Math.round((savedBytes / st.size) * 100);
    appendSavingsLog({
      kind: 'read_file_image',
      file: path.basename(resolved),
      dims: dims ? `${dims.width}x${dims.height}` : 'unknown',
      beforeBytes: st.size,
      afterBytes: res.size,
      savedPct,
      estimatedTokensSaved: estTokens,
    });
    logActivity({
      module: 'media-slim',
      action: 'read_file_image',
      status: 'ok',
      title: `Preview · ${path.basename(resolved)}`,
      detail: `${dims ? `${dims.width}×${dims.height} · ` : ''}${formatBytes(st.size)} → ${formatBytes(res.size)} (-${savedPct}%)`,
      savedBytes,
      meta: { estimatedTokensSaved: estTokens },
    });
  }

  return {
    decision: 'allow',
    reason: `media-slim reduziu preview de ${path.basename(resolved)} (${Math.round(st.size / 1024)}KB -> ${Math.round(res.size / 1024)}KB, original intacto)${kvHint}`,
    overwrite: { [pathKey]: cachePath },
  };
}

function main() {
  try {
    const raw = readStdinSync();
    const payload = raw && raw.trim() ? JSON.parse(raw) : {};
    process.stdout.write(JSON.stringify(processPreToolUse(payload)));
  } catch {
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  main();
}

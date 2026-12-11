import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FULL_RES_PROMPT_RE,
  appendSavingsLog,
  classifyMediaExt,
  compressToFile,
  getPluginDataDir,
  loadConfig,
  probeImageDims,
  replaceFileAtomic,
} from '../lib/media.mjs';
import { formatBytes, logActivity } from '../../shared/activity.mjs';

const COMPACT_RE = /^\/compact(?:\s|$)/i;

function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonSafe(filePath, obj) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    replaceFileAtomic(tmp, filePath);
  } catch {
    // non-fatal
  }
}

function resolveUploadDir(payload) {
  const artDir = String(payload?.artifactDirectoryPath || '').trim();
  if (artDir) return path.join(path.resolve(artDir), '.user_uploaded');
  const convId = String(payload?.conversationId || '').trim();
  if (!convId) return '';
  return path.join(os.homedir(), '.gemini', 'antigravity', 'brain', convId, '.user_uploaded');
}

export function processPreInvocation(payload = {}, config = loadConfig()) {
  if (!config.enabled || !config.optimizeUploads) return {};

  // Fast-path: user uploads only arrive at turn start (invocationNum === 0)
  if (Number.isInteger(payload.invocationNum) && payload.invocationNum > 0) return {};

  const lastUserInput = String(payload.lastUserInput || '').trim();
  if (COMPACT_RE.test(lastUserInput)) return {};

  const uploadDir = resolveUploadDir(payload);
  if (!uploadDir) return {};

  let dirStat;
  try {
    dirStat = fs.statSync(uploadDir);
  } catch {
    return {};
  }
  if (!dirStat.isDirectory()) return {};

  const nowMs = Date.now();
  if (config.uploadFreshWindowMs > 0 && nowMs - dirStat.mtimeMs > config.uploadFreshWindowMs) {
    return {};
  }

  const convId = String(payload.conversationId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64);
  const statePath = path.join(getPluginDataDir(), 'upload_state', `${convId}.json`);
  const prevState = readJsonSafe(statePath) || {};
  const processed = prevState.files && typeof prevState.files === 'object' ? { ...prevState.files } : {};

  let names;
  try {
    names = fs.readdirSync(uploadDir);
  } catch {
    return {};
  }

  let stateDirty = false;
  const fullResRequested = FULL_RES_PROMPT_RE.test(lastUserInput);

  const candidates = [];
  for (const name of names) {
    if (!name || name.includes('.slim.')) continue;
    const cls = classifyMediaExt(name);
    if (!cls) continue;
    const fullPath = path.join(uploadDir, name);
    let st;
    try {
      st = fs.statSync(fullPath);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size <= 0 || st.size > config.maxMediaBytes) continue;
    if (config.uploadFreshWindowMs > 0 && nowMs - st.mtimeMs > config.uploadFreshWindowMs) continue;

    const prev = processed[name];
    if (prev && prev.size === st.size && Math.abs(prev.mtimeMs - st.mtimeMs) < 5) continue;

    // Pin uploads attached with [full-res] so subsequent turns never compress them in-place
    if (fullResRequested) {
      processed[name] = { size: st.size, mtimeMs: st.mtimeMs, status: 'pinned_full_res' };
      stateDirty = true;
      continue;
    }

    if (cls.kind === 'image') {
      const dims = probeImageDims(fullPath, cls.ext);
      const maxDim = dims ? Math.max(dims.width, dims.height) : 0;
      if (maxDim <= config.maxImageEdge && st.size < config.minUploadImageBytes) {
        processed[name] = { size: st.size, mtimeMs: st.mtimeMs, status: 'skipped_small' };
        stateDirty = true;
        continue;
      }
    } else if (cls.kind === 'video' && st.size < config.minVideoBytes) {
      processed[name] = { size: st.size, mtimeMs: st.mtimeMs, status: 'skipped_small' };
      stateDirty = true;
      continue;
    } else if (cls.kind === 'audio' && st.size < config.minAudioBytes) {
      processed[name] = { size: st.size, mtimeMs: st.mtimeMs, status: 'skipped_small' };
      stateDirty = true;
      continue;
    }

    candidates.push({ name, fullPath, st, cls });
  }

  if (candidates.length === 0) {
    if (stateDirty) writeJsonSafe(statePath, { files: processed, updatedAtMs: nowMs });
    return {};
  }

  candidates.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
  const batch = candidates.slice(0, config.maxFilesPerTurn);
  const deadline = Date.now() + 20_000;

  for (const item of batch) {
    const remaining = deadline - Date.now();
    if (remaining < 3000) break;

    const tmpPath = path.join(
      uploadDir,
      `${path.basename(item.name, item.cls.ext)}.slim.${process.pid}${item.cls.ext}`,
    );
    const res = compressToFile(item.fullPath, tmpPath, {
      kind: item.cls.kind,
      outExt: item.cls.ext,
      maxEdge: config.maxImageEdge,
      timeoutMs: Math.min(config.ffmpegTimeoutMs, remaining - 500),
    });

    if (res.ok && res.size < item.st.size * 0.92) {
      if (replaceFileAtomic(tmpPath, item.fullPath)) {
        let newSt;
        try {
          newSt = fs.statSync(item.fullPath);
        } catch {
          newSt = { size: res.size, mtimeMs: Date.now() };
        }
        processed[item.name] = { size: newSt.size, mtimeMs: newSt.mtimeMs, status: 'compressed' };
        if (config.logSavings) {
          const savedPct = Math.round(((item.st.size - newSt.size) / item.st.size) * 100);
          appendSavingsLog({
            kind: `upload_${item.cls.kind}`,
            file: item.name,
            beforeBytes: item.st.size,
            afterBytes: newSt.size,
            savedPct,
          });
          logActivity({
            module: 'media-slim',
            action: `upload_${item.cls.kind}`,
            status: 'ok',
            title: `Upload ${item.cls.kind} · ${item.name}`,
            detail: `${formatBytes(item.st.size)} → ${formatBytes(newSt.size)} (-${savedPct}%)`,
            savedBytes: Math.max(0, item.st.size - newSt.size),
          });
        }
        continue;
      }
    } else {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
    }
    processed[item.name] = { size: item.st.size, mtimeMs: item.st.mtimeMs, status: 'kept_original' };
  }

  writeJsonSafe(statePath, { files: processed, updatedAtMs: Date.now() });
  return {};
}

function main() {
  try {
    const raw = readStdinSync();
    const payload = raw && raw.trim() ? JSON.parse(raw) : {};
    process.stdout.write(JSON.stringify(processPreInvocation(payload)));
  } catch {
    process.stdout.write('{}');
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  main();
}

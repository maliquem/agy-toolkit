import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_SPILL_BYTES = 2 * 1024 * 1024;
const MAX_SPILL_FILES = 20;

export function getSpillsDir() {
  const base =
    process.env.AGY_TOOLKIT_CACHE_DIR ||
    path.join(os.homedir(), '.gemini', 'cache', 'agy-toolkit');
  return path.join(base, 'spills');
}

function isSpillDisabled() {
  const v = String(process.env.AGY_TOOLKIT_SPILL || '').trim().toLowerCase();
  return v === '0' || v === 'false' || v === 'off';
}

function rotateSpills(dir, maxFiles = MAX_SPILL_FILES) {
  try {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.txt'))
      .map((e) => {
        const full = path.join(dir, e.name);
        try {
          return { full, mtimeMs: fs.statSync(full).mtimeMs };
        } catch {
          return { full, mtimeMs: 0 };
        }
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (let i = maxFiles; i < entries.length; i++) {
      try {
        fs.rmSync(entries[i].full, { force: true });
      } catch {
        // ignore rotation error
      }
    }
  } catch {
    // ignore
  }
}

/**
 * Persists full untruncated tool output when inline output hits the byte cap,
 * rotating old spill files FIFO (max 20 files, 2 MiB each). Fails open.
 */
export function writeSpill(prefix, content, options = {}) {
  if (isSpillDisabled()) return null;
  const text = String(content || '');
  if (!text) return null;

  try {
    const dir = options.dir || getSpillsDir();
    fs.mkdirSync(dir, { recursive: true });

    let buf = Buffer.from(text, 'utf8');
    if (buf.length > MAX_SPILL_BYTES) {
      const notice = Buffer.from('\n... [spill capped at 2 MiB]\n', 'utf8');
      let cut = MAX_SPILL_BYTES - notice.length;
      // Back up past any UTF-8 continuation bytes so we never split a multi-byte char
      while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut -= 1;
      buf = Buffer.concat([buf.subarray(0, cut), notice]);
    }

    const safePrefix = String(prefix || 'output').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'output';
    const stamp = Date.now().toString(36);
    const rand = crypto.randomBytes(3).toString('hex');
    const filePath = path.join(dir, `${safePrefix}-${stamp}-${rand}.txt`);
    fs.writeFileSync(filePath, buf);
    rotateSpills(dir, Number(options.maxFiles) || MAX_SPILL_FILES);
    return { spillPath: filePath, bytes: buf.length };
  } catch {
    return null;
  }
}

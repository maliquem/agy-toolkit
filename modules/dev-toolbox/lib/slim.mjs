import { writeSpill } from './spill.mjs';
import { tryCallEngineSync } from '../../shared/agy-engine-client.mjs';

const DEFAULT_MAX_CHARS = 12_000;
const ZERO_ERROR_RE =
  /\b(?:0\s+(?:errors?|failed|failures?|tests?\s+failed)|(?:errors?|failed|failures?)\s*[:=]\s*0)\b|^\s*#\s*fail\s+0\b/i;

function stripAnsiJs(str) {
  // eslint-disable-next-line no-control-regex
  return String(str || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

function slimOutputFallback(text, maxChars) {
  const rawBytes = Buffer.byteLength(text, 'utf8');
  const lines = stripAnsiJs(text)
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  const errors = [];
  const warnings = [];
  const seenErr = new Set();
  const seenWarn = new Set();
  const kept = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(?:Compiling|Downloading|Downloaded|Fresh|Checking|Blocking waiting for file lock|\[\d+\/\d+\]\s+(?:Building|Linking))\b/.test(trimmed)) {
      continue;
    }
    const clipped = trimmed.slice(0, 260);
    if (/\b(?:error|fatal|failed|exception|assertionerror|panic|panicked)\b|^\s*not ok\b/i.test(trimmed) && !ZERO_ERROR_RE.test(trimmed)) {
      if (!seenErr.has(clipped) && errors.length < 50) {
        seenErr.add(clipped);
        errors.push(clipped);
      }
      kept.push(clipped);
    } else if (/\bwarn(?:ing)?\b/i.test(trimmed) && !/\b0\s+warnings?\b/i.test(trimmed)) {
      const w = trimmed.slice(0, 220);
      if (!seenWarn.has(w) && warnings.length < 25) {
        seenWarn.add(w);
        warnings.push(w);
      }
      kept.push(w);
    } else {
      kept.push(clipped);
    }
  }

  let slimText = kept.join('\n');
  if (slimText.length > maxChars) {
    slimText = `${slimText.slice(0, Math.max(0, maxChars - 36))}\n... [slim_text capped at maxChars]`;
  }
  const slimBytes = Buffer.byteLength(slimText, 'utf8');
  return {
    slimText,
    errors,
    warnings,
    tail: kept.slice(-25),
    rawLines: lines.length,
    slimLines: slimText ? slimText.split('\n').filter(Boolean).length : 0,
    rawBytes,
    slimBytes,
    savedBytes: Math.max(0, rawBytes - slimBytes),
    compressionRatio: rawBytes === 0 || slimBytes === 0 ? 1 : Number((rawBytes / slimBytes).toFixed(2)),
  };
}

/**
 * Structurally distills Cargo/rustc, Clang/MSVC/CMake/Ninja/CTest, Node TAP, Git,
 * and PowerShell outputs via native `agy-engine` (`slim_output`), attaching a spill
 * file path when raw input or distilled output exceeds budget.
 */
export function slimOutput(args = {}) {
  const rawText = String(args.text ?? '');
  const maxChars = Math.trunc(Math.min(Math.max(Number(args.maxChars) || DEFAULT_MAX_CHARS, 500), 65_536));
  const command = args.command !== undefined && args.command !== null ? String(args.command) : undefined;
  const exitCode = Number.isInteger(args.exitCode) ? args.exitCode : undefined;

  const eng = tryCallEngineSync('slim_output', {
    text: rawText,
    command,
    exitCode,
    maxChars,
  });

  let result;
  if (eng.used && eng.ok && eng.result) {
    result = { ...eng.result };
  } else if (eng.used && !eng.ok && !/Opera[çc][ãa]o inv[áa]lida/i.test(String(eng.error?.message || ''))) {
    throw eng.error;
  } else {
    result = slimOutputFallback(rawText, maxChars);
  }

  const rawExceeded = result.rawBytes > maxChars;
  const slimCapped = typeof result.slimText === 'string' && result.slimText.includes('[slim_text capped at maxChars]');
  if (rawExceeded || slimCapped) {
    const spill = writeSpill('slim-raw', rawText);
    if (spill?.spillPath) {
      result.spillPath = spill.spillPath;
    }
  }
  return result;
}

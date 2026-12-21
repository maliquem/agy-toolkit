import fs from 'node:fs';
import path from 'node:path';
import { writeSpill } from './spill.mjs';

const MAX_FILES = 25;
const MAX_FILE_BYTES = 1024 * 1024;
const DEFAULT_MAX_CHARS = 8000;
const HARD_MAX_CHARS = 8600;

const JS_TS_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx']);
const C_LIKE_EXTS = new Set([
  '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh',
  '.cs', '.java', '.kt', '.kts', '.go', '.rs', '.swift', '.dart', '.php',
]);
const HTML_LIKE_EXTS = new Set(['.html', '.htm', '.vue', '.svelte']);
const CSS_EXTS = new Set(['.css', '.scss', '.less']);
const YAML_TOML_EXTS = new Set(['.yml', '.yaml', '.toml']);

function resolveTargetPath(rawPath, cwd) {
  const s = String(rawPath || '').trim();
  if (!s) throw new Error('Caminho de arquivo vazio em `quick_outline`.');
  if (path.isAbsolute(s)) return path.resolve(s);
  if (cwd && path.isAbsolute(cwd)) return path.resolve(cwd, s);
  throw new Error(`Informe caminho absoluto ou passe \`cwd\` (recebido: "${s}").`);
}

/**
 * Strips comments and string literals on a single line while preserving character count
 * and updating multi-line block comment state.
 */
function stripCodeStringsAndComments(line, state) {
  let out = '';
  let i = 0;
  const n = line.length;
  while (i < n) {
    if (state.inBlockComment) {
      const end = line.indexOf('*/', i);
      if (end === -1) return out;
      state.inBlockComment = false;
      i = end + 2;
      continue;
    }
    const ch = line[i];
    const next = line[i + 1];
    if (ch === '/' && next === '/') break;
    if (ch === '/' && next === '*') {
      state.inBlockComment = true;
      i += 2;
      continue;
    }
    // Skip simple JS/TS regex literals so `/^file:\/\//` or `/['"`]/` don't break comment/string scanning
    if (ch === '/' && next && next !== '/' && next !== '*') {
      const prevNonSpace = out.trimEnd().slice(-1);
      const canStartRegex = !prevNonSpace || '=(:,[!&|?{};'.includes(prevNonSpace) || /(?:^|\b)(?:return|case|throw|in|of)$/.test(out.trimEnd());
      if (canStartRegex) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < n) {
          if (line[j] === '\\') {
            j += 2;
            continue;
          }
          if (line[j] === '[') inClass = true;
          else if (line[j] === ']') inClass = false;
          else if (line[j] === '/' && !inClass) {
            closed = true;
            j += 1;
            break;
          }
          j += 1;
        }
        if (closed) {
          i = j;
          continue;
        }
      }
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < n) {
        if (line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Scans forward from `startIdx` (0-based) to find the matching closing brace line (1-based).
 */
function findMatchingBraceEnd(lines, startIdx, maxScan = 1500) {
  let depth = 0;
  let sawOpen = false;
  const state = { inBlockComment: false };
  const limit = Math.min(lines.length, startIdx + maxScan);

  for (let i = startIdx; i < limit; i++) {
    const clean = stripCodeStringsAndComments(lines[i], state);
    for (let j = 0; j < clean.length; j++) {
      if (clean[j] === '{') {
        depth += 1;
        sawOpen = true;
      } else if (clean[j] === '}') {
        depth -= 1;
        if (sawOpen && depth <= 0) return i + 1;
      }
    }
    // Single-line statement without braces (allow up to 10 lines for multi-line signatures)
    if (!sawOpen) {
      if (clean.includes(';') || i >= startIdx + 10) return startIdx + 1;
    }
  }
  return sawOpen ? Math.min(lines.length, limit) : startIdx + 1;
}

function cleanSignature(line, maxLen = 96) {
  const s = line.trim().replace(/\{\s*$/, '').replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function outlineJsTs(lines, lineOffset = 0) {
  const symbols = [];
  const state = { inBlockComment: false };
  let braceDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const clean = stripCodeStringsAndComments(raw, state);
    const trimmed = clean.trim();
    const depthBefore = braceDepth;

    let openDelta = 0;
    for (const ch of clean) {
      if (ch === '{') openDelta += 1;
      else if (ch === '}') openDelta -= 1;
    }

    if (trimmed && depthBefore <= 2) {
      let kind = '';
      if (/^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*[A-Za-z_$][\w$]*/.test(trimmed)) {
        kind = 'fn';
      } else if (/^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+[A-Za-z_$][\w$]*/.test(trimmed)) {
        kind = 'class';
      } else if (/^(?:export\s+)?(?:interface|type|enum)\s+[A-Za-z_$][\w$]*/.test(trimmed)) {
        kind = 'type';
      } else if (
        depthBefore === 0 &&
        /^(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.test(trimmed)
      ) {
        kind = 'fn';
      } else if (
        depthBefore === 0 &&
        /^(?:test|describe|it)\s*\(\s*['"`]/.test(trimmed)
      ) {
        kind = 'test';
      } else if (
        depthBefore === 0 &&
        /^(?:app|router|server)\.(?:get|post|put|patch|delete|use)\s*\(/.test(trimmed)
      ) {
        kind = 'route';
      } else if (
        depthBefore === 1 &&
        !/^(?:if|for|while|switch|catch|return|else)\b/.test(trimmed) &&
        (/^(?:(?:public|private|protected|static|async|get|set)\s+)*[A-Za-z_$][\w$]*\s*\([^)]*\)\s*(?::\s*[^={]+)?\{/.test(trimmed) ||
          (/^(?:(?:public|private|protected|static|async|get|set)\s+)*[A-Za-z_$][\w$]*\s*\([^;]*$/.test(trimmed) &&
            findMatchingBraceEnd(lines, i) > i + 1))
      ) {
        kind = 'method';
      }

      if (kind) {
        const start = i + 1 + lineOffset;
        const end = findMatchingBraceEnd(lines, i) + lineOffset;
        symbols.push({ start, end, kind, sig: cleanSignature(raw) });
      }
    }

    braceDepth = Math.max(0, braceDepth + openDelta);
  }
  return symbols;
}

function outlinePython(lines) {
  const symbols = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const m = raw.match(/^([ \t]*)(class|async\s+def|def)\s+([A-Za-z_][\w$]*)/);
    if (!m) continue;
    const indent = m[1].replace(/\t/g, '    ').length;
    if (indent > 8) continue;
    let end = i + 1;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (!l.trim() || /^\s*#/.test(l)) continue;
      const curIndent = l.match(/^([ \t]*)/)[1].replace(/\t/g, '    ').length;
      if (curIndent <= indent) break;
      end = j + 1;
    }
    const kind = m[2] === 'class' ? 'class' : indent > 0 ? 'method' : 'def';
    symbols.push({ start: i + 1, end, kind, sig: cleanSignature(raw) });
  }
  return symbols;
}

function outlineCLike(lines, ext) {
  const symbols = [];
  const state = { inBlockComment: false };
  let braceDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const clean = stripCodeStringsAndComments(raw, state);
    const trimmed = clean.trim();
    const depthBefore = braceDepth;

    let delta = 0;
    for (const ch of clean) {
      if (ch === '{') delta += 1;
      else if (ch === '}') delta -= 1;
    }

    if (trimmed && depthBefore <= 1) {
      let kind = '';
      if (ext === '.rs') {
        if (/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+[A-Za-z_]\w*/.test(trimmed)) kind = 'fn';
        else if (/^(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|mod)\s+[A-Za-z_]\w*/.test(trimmed)) kind = 'type';
        else if (/^(?:unsafe\s+)?impl\b/.test(trimmed)) kind = 'impl';
      } else if (ext === '.go') {
        if (/^func\s+/.test(trimmed)) kind = 'fn';
        else if (/^type\s+[A-Za-z_]\w*\s+(?:struct|interface)\b/.test(trimmed)) kind = 'type';
      } else {
        if (/^(?:(?:public|private|protected|internal|static|final|abstract|sealed|export)\s+)*(?:class|struct|interface|enum|namespace)\s+[A-Za-z_]\w*/.test(trimmed)) {
          kind = 'type';
        } else if (
          /^(?:(?:public|private|protected|internal|static|virtual|override|inline|constexpr|async|extern)\s+)*[A-Za-z_~][\w:<>*&\s]+\s+[A-Za-z_~][\w:]*\s*\([^;]*$/.test(trimmed) &&
          !/^(?:if|for|while|switch|catch|return|else|sizeof|typedef|#)\b/.test(trimmed) &&
          (trimmed.includes('{') || (lines[i + 1] && /^\s*\{/.test(lines[i + 1])))
        ) {
          kind = depthBefore === 1 ? 'method' : 'fn';
        }
      }
      if (kind) {
        const end = findMatchingBraceEnd(lines, i);
        symbols.push({ start: i + 1, end, kind, sig: cleanSignature(raw) });
      }
    }
    braceDepth = Math.max(0, braceDepth + delta);
  }
  return symbols;
}

function stripPsStringsAndComments(line, state) {
  let out = '';
  let i = 0;
  const n = line.length;
  while (i < n) {
    if (state.inBlockComment) {
      const end = line.indexOf('#>', i);
      if (end === -1) return out;
      state.inBlockComment = false;
      i = end + 2;
      continue;
    }
    const ch = line[i];
    const next = line[i + 1];
    if (ch === '<' && next === '#') {
      state.inBlockComment = true;
      i += 2;
      continue;
    }
    if (ch === '#') break;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < n) {
        if (quote === '"' && line[i] === '`') {
          i += 2;
          continue;
        }
        if (quote === "'" && line[i] === "'" && line[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (line[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function findMatchingPsBraceEnd(lines, startIdx, maxScan = 1500) {
  let depth = 0;
  let sawOpen = false;
  const state = { inBlockComment: false };
  const limit = Math.min(lines.length, startIdx + maxScan);
  for (let i = startIdx; i < limit; i++) {
    const clean = stripPsStringsAndComments(lines[i], state);
    for (const ch of clean) {
      if (ch === '{') {
        depth += 1;
        sawOpen = true;
      } else if (ch === '}') {
        depth -= 1;
        if (sawOpen && depth <= 0) return i + 1;
      }
    }
    if (!sawOpen && i >= startIdx + 10) return startIdx + 1;
  }
  return sawOpen ? Math.min(lines.length, limit) : startIdx + 1;
}

function outlinePowerShell(lines) {
  const symbols = [];
  const state = { inBlockComment: false };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const clean = stripPsStringsAndComments(raw, state);
    const m = clean.match(/^\s*(function|filter|class|enum)\s+([A-Za-z_][\w-]*)/i);
    if (!m) continue;
    const end = findMatchingPsBraceEnd(lines, i);
    symbols.push({ start: i + 1, end, kind: m[1].toLowerCase(), sig: cleanSignature(raw) });
  }
  return symbols;
}

function outlineShell(lines) {
  const symbols = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (/^\s*(?:function\s+[A-Za-z_][\w-]*|[A-Za-z_][\w-]*\s*\(\s*\)\s*\{)/.test(raw)) {
      const end = findMatchingBraceEnd(lines, i);
      symbols.push({ start: i + 1, end, kind: 'fn', sig: cleanSignature(raw) });
    }
  }
  return symbols;
}

function outlineMarkdown(lines) {
  const headings = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*(?:```|~~~)/.test(l)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = l.match(/^(#{1,4})\s+(.+)$/);
    if (m) {
      headings.push({ line: i + 1, level: m[1].length, text: cleanSignature(l) });
    }
  }
  return headings.map((h, idx) => {
    let end = lines.length;
    for (let j = idx + 1; j < headings.length; j++) {
      if (headings[j].level <= h.level) {
        end = headings[j].line - 1;
        break;
      }
    }
    return { start: h.line, end: Math.max(h.line, end), kind: `h${h.level}`, sig: h.text };
  });
}

function outlineHtmlLike(lines) {
  const symbols = [];
  const tagRe = /^\s*<(template|script|style)\b[^>]*>/i;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(tagRe);
    if (!m) continue;
    const tag = m[1].toLowerCase();
    const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
    let end = i + 1;
    for (let j = i; j < lines.length; j++) {
      if (closeRe.test(lines[j])) {
        end = j + 1;
        break;
      }
    }
    symbols.push({ start: i + 1, end, kind: tag, sig: cleanSignature(lines[i]) });
    if (tag === 'script' && end > i + 2) {
      const inner = outlineJsTs(lines.slice(i + 1, end - 1), i + 1);
      for (const s of inner) symbols.push(s);
    }
    i = Math.max(i, end - 1);
  }
  return symbols;
}

function outlineCss(lines) {
  const symbols = [];
  const state = { inBlockComment: false };
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const clean = stripCodeStringsAndComments(lines[i], state);
    const trimmed = clean.trim();
    const depthBefore = depth;
    let delta = 0;
    for (const ch of clean) {
      if (ch === '{') delta += 1;
      else if (ch === '}') delta -= 1;
    }
    if (depthBefore === 0 && trimmed && trimmed.includes('{')) {
      const kind = trimmed.startsWith('@') ? 'at-rule' : 'rule';
      const end = findMatchingBraceEnd(lines, i);
      symbols.push({ start: i + 1, end, kind, sig: cleanSignature(lines[i]) });
    }
    depth = Math.max(0, depth + delta);
  }
  return symbols;
}

function outlineJson(lines) {
  const symbols = [];
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (depth === 1) {
      const m = trimmed.match(/^"([^"]+)"\s*:\s*(.*)$/);
      if (m) {
        const valStart = m[2].trim();
        let end = i + 1;
        if (valStart.startsWith('{') || valStart.startsWith('[')) {
          const openCh = valStart[0];
          const closeCh = openCh === '{' ? '}' : ']';
          let d = 0;
          for (let j = i; j < Math.min(lines.length, i + 1000); j++) {
            const l = stripCodeStringsAndComments(lines[j], { inBlockComment: false });
            for (const c of l) {
              if (c === openCh) d += 1;
              else if (c === closeCh) d -= 1;
            }
            if (d <= 0) {
              end = j + 1;
              break;
            }
          }
        }
        symbols.push({ start: i + 1, end, kind: 'key', sig: `"${m[1]}"` });
      }
    }
    const clean = stripCodeStringsAndComments(raw, { inBlockComment: false });
    for (const ch of clean) {
      if (ch === '{' || ch === '[') depth += 1;
      else if (ch === '}' || ch === ']') depth = Math.max(0, depth - 1);
    }
  }
  return symbols;
}

function outlineYamlToml(lines, ext) {
  const symbols = [];
  if (ext === '.toml') {
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^\s*(\[\[?[^\]#]+\]\]?)/);
      if (m) symbols.push({ start: i + 1, end: i + 1, kind: 'section', sig: m[1].trim() });
    }
    for (let k = 0; k < symbols.length; k++) {
      symbols[k].end = k + 1 < symbols.length ? symbols[k + 1].start - 1 : lines.length;
    }
    return symbols;
  }
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([A-Za-z0-9_.-]+)\s*:/);
    if (m) symbols.push({ start: i + 1, end: i + 1, kind: 'key', sig: m[1] });
  }
  for (let k = 0; k < symbols.length; k++) {
    symbols[k].end = k + 1 < symbols.length ? symbols[k + 1].start - 1 : lines.length;
  }
  return symbols;
}

export function extractFileOutline(filePath, content) {
  const ext = path.extname(filePath).toLowerCase();
  const lines = String(content || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  let symbols = [];

  if (JS_TS_EXTS.has(ext)) symbols = outlineJsTs(lines);
  else if (ext === '.py' || ext === '.pyw') symbols = outlinePython(lines);
  else if (C_LIKE_EXTS.has(ext)) symbols = outlineCLike(lines, ext);
  else if (ext === '.ps1' || ext === '.psm1' || ext === '.psd1') symbols = outlinePowerShell(lines);
  else if (ext === '.sh' || ext === '.bash' || ext === '.zsh') symbols = outlineShell(lines);
  else if (ext === '.md' || ext === '.mdx') symbols = outlineMarkdown(lines);
  else if (HTML_LIKE_EXTS.has(ext)) symbols = outlineHtmlLike(lines);
  else if (CSS_EXTS.has(ext)) symbols = outlineCss(lines);
  else if (ext === '.json') symbols = outlineJson(lines);
  else if (YAML_TOML_EXTS.has(ext)) symbols = outlineYamlToml(lines, ext);
  else symbols = outlineJsTs(lines);

  return { totalLines: lines.length, symbols };
}

function formatSymbolLine(sym, mode) {
  const range = sym.end && sym.end !== sym.start ? `L${sym.start}-${sym.end}` : `L${sym.start}`;
  if (mode === 'skeleton') return `${range}: ${sym.sig}`;
  return `${range} [${sym.kind}] ${sym.sig}`;
}

export function quickOutline(args = {}) {
  const cwd = args.cwd ? path.resolve(String(args.cwd)) : '';
  const rawPaths = [];
  if (Array.isArray(args.paths)) rawPaths.push(...args.paths);
  if (args.path) rawPaths.push(args.path);
  if (rawPaths.length === 0) {
    throw new Error('Informe `path` ou `paths` em `quick_outline`.');
  }
  if (rawPaths.length > MAX_FILES) {
    throw new Error(`Máximo de ${MAX_FILES} arquivos por chamada em \`quick_outline\`.`);
  }

  const mode = String(args.mode || 'outline').toLowerCase() === 'skeleton' ? 'skeleton' : 'outline';
  const maxChars = Math.max(500, Math.min(HARD_MAX_CHARS, Number(args.maxChars) || DEFAULT_MAX_CHARS));

  const parsed = rawPaths.map((raw) => {
    const abs = resolveTargetPath(raw, cwd);
    const label = cwd && abs.toLowerCase().startsWith(cwd.toLowerCase() + path.sep)
      ? path.relative(cwd, abs).replace(/\\/g, '/')
      : abs;
    try {
      const st = fs.statSync(abs);
      if (!st.isFile()) return { path: label, error: 'Not a file', totalLines: 0, lines: [] };
      if (st.size > MAX_FILE_BYTES) {
        return { path: label, error: `File too large (${Math.round(st.size / 1024)} KB > 1024 KB)`, totalLines: 0, lines: [] };
      }
      const content = fs.readFileSync(abs, 'utf8');
      const { totalLines, symbols } = extractFileOutline(abs, content);
      return {
        path: label,
        totalLines,
        totalSymbols: symbols.length,
        lines: symbols.map((s) => formatSymbolLine(s, mode)),
      };
    } catch (err) {
      return { path: label, error: String(err?.message || err), totalLines: 0, lines: [] };
    }
  });

  // Breadth-first water-filling across files so every file gets symbols within the UTF-8 budget
  const filesOut = parsed.map((f) => ({
    path: f.path,
    totalLines: f.totalLines,
    ...(f.error ? { error: f.error } : { totalSymbols: f.totalSymbols, symbols: [] }),
  }));

  let usedBytes = Buffer.byteLength(JSON.stringify({ mode, files: filesOut, truncated: false }), 'utf8') + 120;
  let truncated = false;
  let idx = 0;
  let anyAdded = true;

  while (anyAdded && !truncated) {
    anyAdded = false;
    for (let fi = 0; fi < parsed.length; fi++) {
      const src = parsed[fi];
      if (src.error || idx >= src.lines.length) continue;
      const line = src.lines[idx];
      const cost = Buffer.byteLength(JSON.stringify(line), 'utf8') + 2;
      if (usedBytes + cost > maxChars) {
        truncated = true;
        break;
      }
      filesOut[fi].symbols.push(line);
      usedBytes += cost;
      anyAdded = true;
    }
    idx += 1;
  }

  for (let fi = 0; fi < parsed.length; fi++) {
    if (!parsed[fi].error && filesOut[fi].symbols.length < parsed[fi].lines.length) {
      truncated = true;
    }
  }

  const result = {
    mode,
    filesCount: filesOut.length,
    truncated,
    files: filesOut,
  };

  if (truncated) {
    const fullDump = parsed
      .map((f) => `=== ${f.path} (${f.totalLines} lines) ===\n${f.error ? `ERROR: ${f.error}` : f.lines.join('\n')}`)
      .join('\n\n');
    const spill = writeSpill('outline', fullDump);
    if (spill) result.spillPath = spill.spillPath;
  }

  return result;
}

const MAX_SLICES = 24;
const MAX_SLICE_LINES = 250;
const MAX_SLICE_FILE_BYTES = 4 * 1024 * 1024;

export function readSlices(args = {}) {
  const cwd = args.cwd ? path.resolve(String(args.cwd)) : '';
  const rawSlices = args.slices;
  if (!Array.isArray(rawSlices) || rawSlices.length === 0) {
    throw new Error('Informe `slices` (array com 1 a 24 itens) em `read_slices`.');
  }
  if (rawSlices.length > MAX_SLICES) {
    throw new Error(`Máximo de ${MAX_SLICES} slices por chamada em \`read_slices\`.`);
  }

  const rawMax = Number(args.maxBytes);
  const maxBytes = Math.max(128, Math.min(131072, Number.isFinite(rawMax) && rawMax > 0 ? Math.trunc(rawMax) : 32768));

  const fileCache = new Map();
  const loadLines = (abs) => {
    if (fileCache.has(abs)) return fileCache.get(abs);
    let entry;
    try {
      const st = fs.statSync(abs);
      if (!st.isFile()) {
        entry = { error: 'Not a file', totalLines: 0, lines: [] };
      } else if (st.size > MAX_SLICE_FILE_BYTES) {
        entry = { error: `File too large (${Math.round(st.size / 1024)} KB > 4096 KB)`, totalLines: 0, lines: [] };
      } else {
        const raw = fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '');
        const lines = raw === '' ? [] : raw.split(/\r?\n/);
        entry = { error: null, totalLines: lines.length, lines };
      }
    } catch (err) {
      entry = { error: String(err?.message || err), totalLines: 0, lines: [] };
    }
    fileCache.set(abs, entry);
    return entry;
  };

  const outSlices = [];
  let totalBytes = 0;
  let truncated = false;

  for (const item of rawSlices) {
    if (truncated) break;
    if (!item || typeof item !== 'object') {
      throw new Error('Cada item em `slices` deve ser um objeto `{ path, startLine?, endLine?, label? }`.');
    }
    const abs = resolveTargetPath(item.path, cwd);
    const displayPath = cwd && abs.toLowerCase().startsWith(cwd.toLowerCase() + path.sep)
      ? path.relative(cwd, abs).replace(/\\/g, '/')
      : abs;
    const loaded = loadLines(abs);
    const rawStart = Number(item.startLine);
    const startLine = Number.isFinite(rawStart) && rawStart >= 1 ? Math.trunc(rawStart) : 1;
    const hasEnd = item.endLine !== undefined && item.endLine !== null;
    const rawEnd = Number(item.endLine);
    const labelProp = item.label ? { label: String(item.label) } : {};

    if (hasEnd && Number.isFinite(rawEnd) && Math.trunc(rawEnd) < startLine) {
      outSlices.push({
        path: displayPath,
        ...labelProp,
        startLine,
        endLine: Math.trunc(rawEnd),
        totalLines: loaded.totalLines,
        content: '',
        error: 'endLine must be >= startLine',
      });
      continue;
    }

    const requestedEnd = hasEnd && Number.isFinite(rawEnd) ? Math.trunc(rawEnd) : startLine + MAX_SLICE_LINES - 1;

    if (loaded.error) {
      outSlices.push({ path: displayPath, ...labelProp, startLine, endLine: startLine, totalLines: 0, content: '', error: loaded.error });
      continue;
    }

    const totalLines = loaded.totalLines;
    if (totalLines === 0 || startLine > totalLines) {
      outSlices.push({ path: displayPath, ...labelProp, startLine, endLine: Math.min(startLine, totalLines), totalLines, content: '' });
      continue;
    }

    const clampedEnd = Math.min(totalLines, requestedEnd, startLine + MAX_SLICE_LINES - 1);
    const picked = [];
    let actualEnd = startLine - 1;

    for (let ln = startLine; ln <= clampedEnd; ln++) {
      const formatted = `L${ln}: ${loaded.lines[ln - 1]}`;
      const addBytes = Buffer.byteLength(picked.length ? `\n${formatted}` : formatted, 'utf8');
      if (totalBytes + addBytes > maxBytes) {
        truncated = true;
        break;
      }
      picked.push(formatted);
      totalBytes += addBytes;
      actualEnd = ln;
    }

    outSlices.push({
      path: displayPath,
      ...labelProp,
      startLine,
      endLine: actualEnd >= startLine ? actualEnd : Math.max(0, startLine - 1),
      totalLines,
      content: picked.join('\n'),
    });
  }

  return { slices: outSlices, totalBytes, truncated };
}

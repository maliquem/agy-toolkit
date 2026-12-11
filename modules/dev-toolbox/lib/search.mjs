import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const binCache = new Map();

export function resolveNativeBin(name, { bypassCache = false } = {}) {
  if (!bypassCache && binCache.has(name)) return binCache.get(name);
  try {
    execFileSync(name, ['--version'], { stdio: 'ignore', timeout: 2500, windowsHide: true });
    binCache.set(name, name);
    return name;
  } catch {
    // Fallback to WinGet Links / Packages on Windows
  }
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const wingetLink = path.join(localApp, 'Microsoft', 'WinGet', 'Links', `${name}.exe`);
    if (fs.existsSync(wingetLink)) {
      binCache.set(name, wingetLink);
      return wingetLink;
    }
    const pkgRoot = path.join(localApp, 'Microsoft', 'WinGet', 'Packages');
    const pkgHint = name === 'rg' ? /ripgrep/i : new RegExp(name, 'i');
    try {
      for (const dir of fs.readdirSync(pkgRoot)) {
        if (!pkgHint.test(dir)) continue;
        const base = path.join(pkgRoot, dir);
        const direct = path.join(base, `${name}.exe`);
        if (fs.existsSync(direct)) {
          binCache.set(name, direct);
          return direct;
        }
        for (const sub of fs.readdirSync(base)) {
          const cand = path.join(base, sub, `${name}.exe`);
          if (fs.existsSync(cand)) {
            binCache.set(name, cand);
            return cand;
          }
        }
      }
    } catch {
      // ignore
    }
  }
  binCache.set(name, '');
  return '';
}

function assertDirOrFile(rawPath) {
  const p = String(rawPath || '').trim();
  if (!p || !path.isAbsolute(p)) {
    throw new Error(`Informe um caminho absoluto em \`path\` (recebido: "${p}").`);
  }
  const resolved = path.resolve(p);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Caminho não encontrado: ${resolved}`);
  }
  return resolved;
}

function stripRoot(item, normRoot) {
  if (normRoot && item.toLowerCase().startsWith(normRoot.toLowerCase())) {
    return item.slice(normRoot.length).replace(/^[\\/]+/, '');
  }
  return item;
}

export function fastSearch(args = {}) {
  const rg = resolveNativeBin('rg');
  if (!rg) throw new Error('Binário `rg` (ripgrep) não encontrado no PATH nem no WinGet.');

  const pattern = String(args.pattern || '');
  if (!pattern) throw new Error('O campo `pattern` é obrigatório.');
  const targetPath = assertDirOrFile(args.path);

  const maxMatches = Math.max(1, Math.min(150, Number(args.maxMatches) || 60));
  const maxPerFile = Math.max(1, Math.min(50, Number(args.maxPerFile) || 15));
  const filesOnly = Boolean(args.filesOnly);

  const rgArgs = [
    '--no-heading',
    '--color=never',
    '--max-filesize=4M',
    '--max-columns=300',
    '--max-columns-preview',
    '--glob=!.git/**',
    '--glob=!node_modules/**',
    '--glob=!target/**',
    '--glob=!.venv/**',
    '--glob=!__pycache__/**',
  ];

  if (filesOnly) {
    rgArgs.push('--files-with-matches');
  } else {
    rgArgs.push('--line-number', `--max-count=${maxPerFile}`);
  }
  if (args.fixedStrings) rgArgs.push('--fixed-strings');
  if (args.caseSensitive === false) rgArgs.push('--ignore-case');
  else if (args.caseSensitive === true) rgArgs.push('--case-sensitive');
  else rgArgs.push('--smart-case');

  if (args.glob) {
    const globs = Array.isArray(args.glob) ? args.glob : [args.glob];
    for (const g of globs) {
      if (String(g).trim()) rgArgs.push('--glob', String(g).trim());
    }
  }

  rgArgs.push('--', pattern, targetPath);

  let stdout = '';
  try {
    stdout = execFileSync(rg, rgArgs, {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      timeout: 15_000,
    });
  } catch (err) {
    if (err && err.status === 1) {
      return { matches: [], totalReturned: 0, truncated: false, root: targetPath };
    }
    throw new Error(`rg falhou (exit ${err?.status ?? '?'}): ${String(err?.stderr || err?.message || '').trim()}`);
  }

  const lines = stdout.split(/\r?\n/).filter(Boolean);
  const isDir = fs.statSync(targetPath).isDirectory();
  const normRoot = isDir ? targetPath.replace(/[\\/]+$/, '') : '';
  const out = [];
  // Keep serialized UTF-8 JSON strictly < 8 KB including overhead and backslash escaping
  let byteBudget = 250 + Buffer.byteLength(JSON.stringify(targetPath), 'utf8');
  let truncated = false;

  for (const rawLine of lines) {
    let relLine = stripRoot(rawLine, normRoot);
    if (relLine.length > 240) relLine = relLine.slice(0, 237) + '...';
    const itemBytes = Buffer.byteLength(JSON.stringify(relLine), 'utf8') + 2;
    if (out.length >= maxMatches || byteBudget + itemBytes > 7800) {
      truncated = true;
      break;
    }
    out.push(relLine);
    byteBudget += itemBytes;
  }

  return {
    root: targetPath,
    totalFound: lines.length,
    totalReturned: out.length,
    truncated: truncated || lines.length > out.length,
    matches: out,
  };
}

export function fastFind(args = {}) {
  const fd = resolveNativeBin('fd');
  if (!fd) throw new Error('Binário `fd` não encontrado no PATH nem no WinGet.');

  const targetPath = assertDirOrFile(args.path);
  const maxResults = Math.max(1, Math.min(200, Number(args.maxResults) || 80));

  const fdArgs = [
    '--color=never',
    `--max-results=${maxResults + 1}`,
    '--exclude',
    '.git',
    '--exclude',
    'node_modules',
    '--exclude',
    'target',
    '--exclude',
    '.venv',
    '--exclude',
    '__pycache__',
  ];

  if (args.type === 'file' || args.type === 'f') fdArgs.push('-t', 'f');
  else if (args.type === 'dir' || args.type === 'd') fdArgs.push('-t', 'd');

  if (args.ext) {
    const exts = Array.isArray(args.ext) ? args.ext : [args.ext];
    for (const e of exts) {
      const clean = String(e).replace(/^\./, '').trim();
      if (clean) fdArgs.push('-e', clean);
    }
  }
  if (Number.isInteger(args.maxDepth) && args.maxDepth > 0) {
    fdArgs.push('-d', String(args.maxDepth));
  }
  if (args.glob) fdArgs.push('--glob');

  // Always separate positional pattern from CLI options so patterns starting with '-' cannot inject flags
  fdArgs.push('--', String(args.pattern || '.'), targetPath);

  let stdout = '';
  try {
    stdout = execFileSync(fd, fdArgs, {
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      timeout: 15_000,
    });
  } catch (err) {
    if (err && err.status === 1) {
      return { root: targetPath, totalReturned: 0, truncated: false, files: [] };
    }
    throw new Error(`fd falhou: ${String(err?.stderr || err?.message || '').trim()}`);
  }

  const rawFiles = stdout.split(/\r?\n/).filter(Boolean);
  const truncated = rawFiles.length > maxResults;
  const normRoot = targetPath.replace(/[\\/]+$/, '');
  const files = rawFiles.slice(0, maxResults).map((f) => stripRoot(f, normRoot));

  return {
    root: targetPath,
    totalReturned: files.length,
    truncated,
    files,
  };
}

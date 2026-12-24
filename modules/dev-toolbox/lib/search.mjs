import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { writeSpill } from './spill.mjs';
import { isAgyEngineAvailable, tryCallEngineSync } from '../../shared/agy-engine-client.mjs';

const binCache = new Map();
const MAX_BATCH_QUERIES = 15;
const INLINE_BUDGET_BYTES = 7800;

const ALLOWED_GIT_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'branch',
  'rev-parse',
  'ls-files',
  'ls-tree',
  'blame',
  'shortlog',
  'describe',
  'tag',
  'remote',
  'grep',
  'rev-list',
  'cat-file',
]);

const BLOCKED_GIT_FLAGS = [
  '--output',
  '--ext-diff',
  '--textconv',
  '--upload-pack',
  '--receive-pack',
  '--exec',
  '--exec-path',
  '--config-env',
  '--open-files-in-pager',
];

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

function assertDirOrFile(rawPath, fallbackBase = '') {
  const p = String(rawPath || '').trim();
  let resolved;
  if (!p) {
    if (!fallbackBase) throw new Error(`Informe um caminho absoluto em \`path\` (recebido: "${p}").`);
    resolved = path.resolve(fallbackBase);
  } else if (path.isAbsolute(p)) {
    resolved = path.resolve(p);
  } else if (fallbackBase && path.isAbsolute(fallbackBase)) {
    resolved = path.resolve(fallbackBase, p);
  } else {
    throw new Error(`Informe um caminho absoluto em \`path\` (recebido: "${p}").`);
  }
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

function splitArgv(input) {
  const args = [];
  let cur = '';
  let quote = '';
  const str = String(input || '').trim();
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < str.length) {
        cur += str[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = '';
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        args.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (quote) throw new Error('Aspas não fechadas na query git.');
  if (cur) args.push(cur);
  return args;
}

export function validateReadOnlyGitArgs(rawCommand) {
  const argv = splitArgv(rawCommand);
  if (argv.length === 0) throw new Error('Query git vazia.');
  if (argv[0] === 'git') argv.shift();
  if (argv.length === 0) throw new Error('Subcomando git ausente.');

  const sub = argv[0];
  if (sub.startsWith('-')) {
    throw new Error(`Flags globais antes do subcomando git não são permitidas ("${sub}").`);
  }
  if (!ALLOWED_GIT_SUBCOMMANDS.has(sub)) {
    throw new Error(`Subcomando git não permitido em modo somente leitura: "${sub}".`);
  }

  const rest = argv.slice(1);
  for (const tok of rest) {
    const low = tok.toLowerCase();
    if (
      low === '-c' ||
      low === '-o' ||
      (sub === 'grep' && tok.startsWith('-O')) ||
      BLOCKED_GIT_FLAGS.some((f) => low === f || low.startsWith(`${f}=`)) ||
      (sub !== 'rev-parse' && (low === '--git-dir' || low.startsWith('--git-dir=') || low === '--work-tree' || low.startsWith('--work-tree=')))
    ) {
      throw new Error(`Flag git bloqueada em modo somente leitura: "${tok}".`);
    }
  }

  if (sub === 'branch') {
    const allowedBranchFlags = new Set([
      '-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose',
      '--list', '-l', '--show-current', '--merged', '--no-merged', '--contains', '--no-contains',
      '--sort', '--format', '--abbrev',
    ]);
    const hasBranchFilterFlag = rest.some((t) => {
      const k = t.split('=')[0];
      return ['--list', '-l', '--contains', '--no-contains', '--merged', '--no-merged'].includes(k);
    });
    for (const tok of rest) {
      if (tok.startsWith('-')) {
        const key = tok.split('=')[0];
        if (!allowedBranchFlags.has(key)) {
          throw new Error(`Flag não permitida em \`git branch\`: "${tok}".`);
        }
      } else if (!hasBranchFilterFlag) {
        throw new Error(`Criação de branch não permitida em modo somente leitura ("${tok}").`);
      }
    }
  } else if (sub === 'tag') {
    const hasListFlag = rest.some((t) => {
      const k = t.split('=')[0];
      return ['-l', '--list', '--contains', '--no-contains', '--points-at', '--merged', '--no-merged'].includes(k);
    });
    for (const tok of rest) {
      if (tok.startsWith('-')) {
        const key = tok.split('=')[0];
        if (!['-l', '--list', '-n', '--sort', '--contains', '--no-contains', '--points-at', '--merged', '--no-merged', '--format'].includes(key) && !/^-n\d+$/.test(key)) {
          throw new Error(`Flag não permitida em \`git tag\`: "${tok}".`);
        }
      } else if (!hasListFlag) {
        throw new Error(`Criação de tag não permitida em modo somente leitura ("${tok}").`);
      }
    }
  } else if (sub === 'remote') {
    const allowedRemote = new Set(['-v', '--verbose', 'show', 'get-url']);
    if (rest.length > 0 && !allowedRemote.has(rest[0])) {
      throw new Error(`Subcomando \`git remote ${rest[0]}\` não permitido em modo somente leitura.`);
    }
  }

  return argv;
}

function runReadOnlyGit(pattern, targetPath, { maxMatches = 60, byteLimit = INLINE_BUDGET_BYTES } = {}) {
  const argv = validateReadOnlyGitArgs(pattern);
  const cwd = fs.statSync(targetPath).isDirectory() ? targetPath : path.dirname(targetPath);

  let stdout = '';
  try {
    // Always disable external pager/diff/textconv drivers even if configured in repo .git/config
    const safeGitArgs = ['--no-pager', '-c', 'diff.external=', '-c', 'core.fsmonitor=false', ...argv];
    if (argv[0] === 'diff' || argv[0] === 'show' || argv[0] === 'log') {
      safeGitArgs.splice(6, 0, '--no-ext-diff', '--no-textconv');
    }
    stdout = execFileSync('git', safeGitArgs, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      timeout: 10_000,
      windowsHide: true,
    });
  } catch (err) {
    if (err && err.status === 1 && argv[0] === 'grep') {
      return { root: cwd, totalFound: 0, totalReturned: 0, truncated: false, matches: [], rawLines: [] };
    }
    throw new Error(`git falhou (exit ${err?.status ?? '?'}): ${String(err?.stderr || err?.message || '').trim()}`);
  }

  const lines = stdout.split(/\r?\n/).filter((l) => l.length > 0);
  const out = [];
  let used = 220;
  let truncated = false;
  for (const rawLine of lines) {
    const clipped = rawLine.length > 240 ? rawLine.slice(0, 237) + '...' : rawLine;
    const cost = Buffer.byteLength(JSON.stringify(clipped), 'utf8') + 2;
    if (out.length >= maxMatches || used + cost > byteLimit) {
      truncated = true;
      break;
    }
    out.push(clipped);
    used += cost;
  }

  return {
    root: cwd,
    totalFound: lines.length,
    totalReturned: out.length,
    truncated: truncated || lines.length > out.length,
    matches: out,
    rawLines: lines,
  };
}

function runSingleRgSearch(args, { byteLimit = INLINE_BUDGET_BYTES, fallbackBase = '', includeRootBudget = true } = {}) {
  const pattern = String(args.pattern || '');
  if (!pattern) throw new Error('O campo `pattern` é obrigatório.');
  const targetPath = assertDirOrFile(args.path, fallbackBase);

  const maxMatches = Math.max(1, Math.min(150, Number(args.maxMatches) || 60));
  const maxPerFile = Math.max(1, Math.min(50, Number(args.maxPerFile) || 15));
  const filesOnly = Boolean(args.filesOnly);

  const eng = tryCallEngineSync('fast_search', {
    path: targetPath,
    pattern,
    maxMatches,
    maxPerFile,
    filesOnly,
    fixedStrings: Boolean(args.fixedStrings || args.type === 'text'),
    caseSensitive: typeof args.caseSensitive === 'boolean' ? args.caseSensitive : undefined,
    glob: args.glob,
    byteLimit,
    includeRootBudget,
  });
  if (eng.used) {
    if (!eng.ok) throw eng.error;
    const r = eng.result;
    return {
      root: r.root ?? targetPath,
      totalFound: r.totalFound ?? 0,
      totalReturned: r.totalReturned ?? 0,
      truncated: Boolean(r.truncated),
      matches: Array.isArray(r.matches) ? r.matches : [],
      rawLines: Array.isArray(r.rawLines) ? r.rawLines : Array.isArray(r.matches) ? r.matches : [],
    };
  }

  const rg = resolveNativeBin('rg');
  if (!rg) throw new Error('Binário `rg` (ripgrep) não encontrado no PATH nem no WinGet.');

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
  if (args.fixedStrings || args.type === 'text') rgArgs.push('--fixed-strings');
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
      windowsHide: true,
    });
  } catch (err) {
    if (err && err.status === 1) {
      return { root: targetPath, totalFound: 0, totalReturned: 0, truncated: false, matches: [], rawLines: [] };
    }
    throw new Error(`rg falhou (exit ${err?.status ?? '?'}): ${String(err?.stderr || err?.message || '').trim()}`);
  }

  const lines = stdout.split(/\r?\n/).filter(Boolean);
  const isDir = fs.statSync(targetPath).isDirectory();
  const normRoot = isDir ? targetPath.replace(/[\\/]+$/, '') : '';
  const out = [];
  let byteBudget = includeRootBudget ? 250 + Buffer.byteLength(JSON.stringify(targetPath), 'utf8') : 120;
  let truncated = false;

  for (const rawLine of lines) {
    let relLine = stripRoot(rawLine, normRoot);
    if (relLine.length > 240) relLine = relLine.slice(0, 237) + '...';
    const itemBytes = Buffer.byteLength(JSON.stringify(relLine), 'utf8') + 2;
    if (out.length >= maxMatches || byteBudget + itemBytes > byteLimit) {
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
    rawLines: lines.map((l) => stripRoot(l, normRoot)),
  };
}

function runBatchSearch(args) {
  const queries = args.queries;
  if (!Array.isArray(queries) || queries.length === 0) {
    throw new Error('`queries` deve conter ao menos 1 consulta.');
  }
  if (queries.length > MAX_BATCH_QUERIES) {
    throw new Error(`Máximo de ${MAX_BATCH_QUERIES} consultas por chamada em lote.`);
  }

  const basePath = args.path || args.cwd ? assertDirOrFile(args.path, args.cwd) : '';
  const perQueryBudget = Math.max(480, Math.floor((INLINE_BUDGET_BYTES - 400) / queries.length));

  const results = new Array(queries.length);
  const spillSections = new Array(queries.length).fill('');
  let totalReturned = 0;
  let anyTruncated = false;

  // Fast single-pass Rust batch path: group all non-git queries in 1 IPC call
  let engineBatchMap = null;
  if (isAgyEngineAvailable()) {
    const engineSpecs = [];
    for (let i = 0; i < queries.length; i++) {
      const q = queries[i] && typeof queries[i] === 'object' ? queries[i] : {};
      const qType = String(q.type || 'regex').toLowerCase();
      if (qType === 'git') continue;
      try {
        const target = assertDirOrFile(q.path, basePath);
        engineSpecs.push({
          index: i,
          type: qType,
          path: target,
          pattern: String(q.pattern || ''),
          maxMatches: q.maxMatches ? Number(q.maxMatches) : undefined,
          maxPerFile: q.maxPerFile ? Number(q.maxPerFile) : undefined,
          filesOnly: Boolean(q.filesOnly),
          fixedStrings: Boolean(q.fixedStrings || qType === 'text'),
          caseSensitive: typeof q.caseSensitive === 'boolean' ? q.caseSensitive : undefined,
          glob: q.glob,
          byteLimit: perQueryBudget,
          ext: q.ext,
          entryType: q.entryType,
          maxDepth: Number.isInteger(q.maxDepth) ? q.maxDepth : undefined,
          useGlob: typeof q.useGlob === 'boolean' ? q.useGlob : undefined,
          maxResults: q.maxResults ? Number(q.maxResults) : undefined,
        });
      } catch (err) {
        const shortPat = String(q.pattern || '').slice(0, 140);
        results[i] = {
          index: i,
          type: qType,
          pattern: shortPat,
          error: String(err?.message || err).slice(0, 220),
        };
      }
    }
    if (engineSpecs.length > 0) {
      const batchEng = tryCallEngineSync('fast_search_batch', { queries: engineSpecs });
      if (batchEng.used && batchEng.ok && Array.isArray(batchEng.result?.results)) {
        engineBatchMap = new Map();
        for (const item of batchEng.result.results) {
          engineBatchMap.set(item.index, item);
        }
      }
    }
  }

  for (let i = 0; i < queries.length; i++) {
    if (results[i]) continue;
    const q = queries[i] && typeof queries[i] === 'object' ? queries[i] : {};
    const qType = String(q.type || 'regex').toLowerCase();
    const shortPat = String(q.pattern || '').slice(0, 140);
    const label = q.name || `${qType}:${shortPat.slice(0, 40)}`;
    try {
      if (engineBatchMap && engineBatchMap.has(i)) {
        const item = engineBatchMap.get(i);
        if (item.error) {
          results[i] = {
            index: i,
            type: qType,
            pattern: shortPat,
            error: String(item.error).slice(0, 220),
          };
        } else if (item.type === 'glob') {
          const files = Array.isArray(item.files) ? item.files : [];
          const trunc = Boolean(item.truncated);
          if (trunc) anyTruncated = true;
          totalReturned += files.length;
          results[i] = { index: i, type: 'glob', pattern: shortPat, totalReturned: files.length, truncated: trunc, files };
          spillSections[i] = `=== [${i}] ${label} ===\n${(item.rawLines || files).join('\n')}`;
        } else {
          const matches = Array.isArray(item.matches) ? item.matches : [];
          const trunc = Boolean(item.truncated);
          if (trunc) anyTruncated = true;
          totalReturned += matches.length;
          results[i] = {
            index: i,
            type: item.type === 'text' ? 'text' : 'regex',
            pattern: shortPat,
            totalFound: item.totalFound ?? matches.length,
            totalReturned: matches.length,
            truncated: trunc,
            matches,
          };
          spillSections[i] = `=== [${i}] ${label} ===\n${(item.rawLines || matches).join('\n')}`;
        }
        continue;
      }

      if (qType === 'glob' || qType === 'find') {
        const target = assertDirOrFile(q.path, basePath);
        const pat = String(q.pattern || '.');
        const useGlob = typeof q.useGlob === 'boolean' ? q.useGlob : /[*?[\]{}]/.test(pat);
        const maxInline = Math.min(Number(q.maxMatches || q.maxResults) || 30, 80);
        const res = fastFind({
          path: target,
          pattern: pat,
          ext: q.ext,
          type: q.entryType,
          maxDepth: q.maxDepth,
          glob: useGlob,
          maxResults: maxInline,
          _skipSpill: true,
          _returnRaw: true,
        });
        const items = [];
        let used = 120;
        let trunc = Boolean(res.truncated);
        for (const f of res.files) {
          const cost = Buffer.byteLength(JSON.stringify(f), 'utf8') + 2;
          if (used + cost > perQueryBudget) {
            trunc = true;
            break;
          }
          items.push(f);
          used += cost;
        }
        if (trunc) anyTruncated = true;
        totalReturned += items.length;
        results[i] = { index: i, type: 'glob', pattern: shortPat, totalReturned: items.length, truncated: trunc, files: items };
        spillSections[i] = `=== [${i}] ${label} ===\n${(res.rawFiles || res.files).join('\n')}`;
      } else if (qType === 'git') {
        const target = assertDirOrFile(q.path, basePath);
        const res = runReadOnlyGit(q.pattern, target, {
          maxMatches: Math.min(Number(q.maxMatches) || 40, 100),
          byteLimit: perQueryBudget,
        });
        if (res.truncated) anyTruncated = true;
        totalReturned += res.totalReturned;
        results[i] = {
          index: i,
          type: 'git',
          pattern: shortPat,
          totalFound: res.totalFound,
          totalReturned: res.totalReturned,
          truncated: res.truncated,
          matches: res.matches,
        };
        spillSections[i] = `=== [${i}] ${label} ===\n${res.rawLines.join('\n')}`;
      } else {
        const res = runSingleRgSearch(
          { ...q, fixedStrings: q.fixedStrings || qType === 'text' },
          { byteLimit: perQueryBudget, fallbackBase: basePath, includeRootBudget: false },
        );
        if (res.truncated) anyTruncated = true;
        totalReturned += res.totalReturned;
        results[i] = {
          index: i,
          type: qType === 'text' ? 'text' : 'regex',
          pattern: shortPat,
          totalFound: res.totalFound,
          totalReturned: res.totalReturned,
          truncated: res.truncated,
          matches: res.matches,
        };
        spillSections[i] = `=== [${i}] ${label} ===\n${res.rawLines.join('\n')}`;
      }
    } catch (err) {
      results[i] = {
        index: i,
        type: qType,
        pattern: shortPat,
        error: String(err?.message || err).slice(0, 220),
      };
    }
  }

  const payload = {
    batch: true,
    queriesCount: queries.length,
    totalReturned,
    truncated: anyTruncated,
    results,
  };

  // Final safety cap on serialized payload bytes (handles long patterns/errors across many queries)
  while (Buffer.byteLength(JSON.stringify(payload), 'utf8') > INLINE_BUDGET_BYTES + 400) {
    let trimmedOne = false;
    for (let i = payload.results.length - 1; i >= 0; i--) {
      const r = payload.results[i];
      const list = Array.isArray(r.matches) ? r.matches : Array.isArray(r.files) ? r.files : null;
      if (list && list.length > 0) {
        list.pop();
        r.totalReturned = list.length;
        r.truncated = true;
        payload.totalReturned = Math.max(0, payload.totalReturned - 1);
        payload.truncated = true;
        anyTruncated = true;
        trimmedOne = true;
        break;
      }
    }
    if (!trimmedOne) break;
  }

  if (anyTruncated) {
    const spill = writeSpill('batch-search', spillSections.filter(Boolean).join('\n\n'));
    if (spill) payload.spillPath = spill.spillPath;
  }

  return payload;
}

export function fastSearch(args = {}) {
  if (Array.isArray(args.queries)) {
    return runBatchSearch(args);
  }
  const { rawLines, ...res } = runSingleRgSearch(args, { byteLimit: INLINE_BUDGET_BYTES });
  if (res.truncated && rawLines.length > 0) {
    const spill = writeSpill('search', rawLines.join('\n'));
    if (spill) res.spillPath = spill.spillPath;
  }
  return res;
}

export function fastFind(args = {}) {
  const targetPath = assertDirOrFile(args.path);
  const maxResults = Math.max(1, Math.min(200, Number(args.maxResults) || 80));

  const eng = tryCallEngineSync('fast_find', {
    path: targetPath,
    pattern: String(args.pattern || '.'),
    glob: Boolean(args.glob),
    ext: args.ext,
    type: args.type,
    maxDepth: Number.isInteger(args.maxDepth) && args.maxDepth > 0 ? args.maxDepth : undefined,
    maxResults,
    _returnRaw: Boolean(args._returnRaw),
  });
  if (eng.used) {
    if (!eng.ok) throw eng.error;
    const r = eng.result;
    const files = Array.isArray(r.files) ? r.files : [];
    const relRaw = Array.isArray(r.rawFiles) ? r.rawFiles : files;
    const out = {
      root: r.root ?? targetPath,
      totalReturned: files.length,
      truncated: Boolean(r.truncated),
      files,
    };
    if (args._returnRaw) out.rawFiles = relRaw;
    if (out.truncated && !args._skipSpill) {
      const spill = writeSpill('find', relRaw.join('\n'));
      if (spill) out.spillPath = spill.spillPath;
    }
    return out;
  }

  const fd = resolveNativeBin('fd');
  if (!fd) throw new Error('Binário `fd` não encontrado no PATH nem no WinGet.');

  const scanCap = args._returnRaw ? Math.max(maxResults + 1, 500) : maxResults + 1;

  const fdArgs = [
    '--color=never',
    `--max-results=${scanCap}`,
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
      windowsHide: true,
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
  const relRaw = rawFiles.map((f) => stripRoot(f, normRoot));
  const files = relRaw.slice(0, maxResults);

  const out = {
    root: targetPath,
    totalReturned: files.length,
    truncated,
    files,
  };
  if (args._returnRaw) out.rawFiles = relRaw;
  if (truncated && !args._skipSpill) {
    const spill = writeSpill('find', relRaw.join('\n'));
    if (spill) out.spillPath = spill.spillPath;
  }
  return out;
}

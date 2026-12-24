import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tryCallEngineSync } from '../../shared/agy-engine-client.mjs';

function validateBaseRef(raw) {
  const s = String(raw || '').trim();
  if (!s) return undefined;
  if (s.startsWith('-') || s.includes('..') || /[\s\x00-\x1f]/.test(s)) {
    throw new Error(`baseRef inválido (não pode começar com '-', conter '..' ou espaços): ${s}`);
  }
  return s;
}

function fallbackReviewDiff(cwd, baseRef) {
  const started = performance.now();
  const git = (gitArgs, allowFail = false) => {
    try {
      return execFileSync('git', ['-c', 'core.quotepath=false', ...gitArgs], {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      });
    } catch (err) {
      if (allowFail) return null;
      throw new Error(`git ${gitArgs[0]} falhou em ${cwd}: ${err?.message || err}`);
    }
  };
  let mode = 'clean';
  let diff = '';
  if (baseRef) {
    mode = 'range';
    diff = git(['diff', '--unified=2', `${baseRef}..HEAD`, '--']);
  } else {
    const status = git(['status', '--porcelain=v1']).trim();
    if (status) {
      mode = 'worktree';
      diff = git(['diff', '--unified=2', 'HEAD', '--'], true) ?? git(['diff', '--unified=2', '--cached', '--'], true) ?? '';
    } else {
      const commitDiff = git(['diff', '--unified=2', 'HEAD~1..HEAD', '--'], true);
      if (commitDiff !== null) {
        mode = 'commit';
        diff = commitDiff;
      } else {
        const showOut = git(['show', '--format=', '--unified=2', 'HEAD', '--'], true);
        if (showOut && showOut.trim()) {
          mode = 'commit';
          diff = showOut;
        }
      }
    }
  }
  const files = new Set();
  let linesAdded = 0;
  let linesRemoved = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) files.add(line.slice(6).trim());
    else if (line.startsWith('+') && !line.startsWith('+++')) linesAdded += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) linesRemoved += 1;
  }
  return {
    mode,
    filesChanged: [...files],
    linesAdded,
    linesRemoved,
    hazards: [],
    changedSymbols: [],
    affectedCallers: [],
    untestedFiles: [],
    elapsedMs: Number((performance.now() - started).toFixed(2)),
    fallback: true,
  };
}

/**
 * Deterministic pre-`/analise` diff hazard, affected-caller, and untested-file scanner
 * backed by native `agy-engine` (`review_diff`).
 */
export function reviewDiff(args = {}) {
  const rawCwd = String(args.cwd || '').trim();
  if (!rawCwd) {
    throw new Error('O parâmetro `cwd` (diretório raiz do repositório Git) é obrigatório.');
  }
  const cwd = path.resolve(rawCwd);
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new Error(`Diretório não encontrado: ${cwd}`);
  }

  const baseRef = args.baseRef !== undefined && args.baseRef !== null ? validateBaseRef(args.baseRef) : undefined;
  const maxFindings = Number.isFinite(Number(args.maxFindings))
    ? Math.trunc(Math.min(Math.max(Number(args.maxFindings), 1), 60))
    : undefined;

  const eng = tryCallEngineSync('review_diff', {
    cwd,
    baseRef,
    maxFindings,
  });

  if (eng.used && eng.ok && eng.result) {
    return eng.result;
  }
  if (eng.used && !eng.ok && !/Opera[çc][ãa]o inv[áa]lida/i.test(String(eng.error?.message || ''))) {
    throw eng.error;
  }
  return fallbackReviewDiff(cwd, baseRef);
}

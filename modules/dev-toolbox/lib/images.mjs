import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolvePythonBin } from '../../shared/python.mjs';
import { tryCallEngineSync } from '../../shared/agy-engine-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IMG_HELPER = path.resolve(__dirname, '..', 'bin', 'img_helper.py');

function assertAbsolutePath(raw, fieldName) {
  const s = String(raw || '').trim();
  if (!s || !path.isAbsolute(s)) {
    throw new Error(`Caminho em \`${fieldName}\` deve ser absoluto (recebido: "${s}").`);
  }
  return path.resolve(s);
}

function runImgHelper(payload, timeoutMs = 20_000) {
  const pyBin = resolvePythonBin();
  if (!pyBin) {
    throw new Error('Python não encontrado (instale Python 3 + Pillow via scripts/install.ps1 -InstallDepsOnly).');
  }
  let stdout;
  try {
    stdout = execFileSync(pyBin, ['-I', IMG_HELPER], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      timeout: timeoutMs,
      stdio: 'pipe',
      windowsHide: true,
    });
  } catch (err) {
    // The last line of a Python traceback is the message; the rest is noise for the caller.
    throw new Error(err.stderr?.trim().split(/\r?\n/).pop() || err.message);
  }
  return JSON.parse(stdout);
}

export function imgInspect(args = {}) {
  const rawPaths = Array.isArray(args.paths) ? args.paths : args.path ? [args.path] : [];
  if (rawPaths.length === 0) {
    throw new Error('Informe `paths` (lista de caminhos absolutos) ou `path`.');
  }
  const paths = rawPaths.map((p) => assertAbsolutePath(p, 'paths'));
  const tolNum = Number(args.tol);
  const { region } = args;
  if (region !== undefined && !(Array.isArray(region) && region.length === 4 && region.every(Number.isInteger))) {
    throw new Error('`region` deve ser [x, y, largura, altura] em pixels inteiros.');
  }
  const payload = {
    paths,
    compareTo: args.compareTo ? assertAbsolutePath(args.compareTo, 'compareTo') : null,
    tol: Number.isFinite(tolNum) && tolNum >= 0 && tolNum <= 255 ? Math.trunc(tolNum) : 16,
    diffOut: args.diffOut ? assertAbsolutePath(args.diffOut, 'diffOut') : null,
    region: region ?? null,
    colors: Math.max(0, Math.min(32, Math.trunc(Number(args.colors) || 0))),
    saveTo: args.saveTo ? assertAbsolutePath(args.saveTo, 'saveTo') : null,
    maxEdge: Math.max(0, Math.trunc(Number(args.maxEdge) || 0)),
  };
  const eng = tryCallEngineSync('img_inspect', payload, 20_000);
  if (eng.used) {
    if (!eng.ok) throw eng.error;
    return eng.result;
  }
  return runImgHelper({ op: 'inspect', ...payload });
}

export function imgContactSheet(args = {}) {
  const rawPaths = Array.isArray(args.paths) ? args.paths : [];
  if (rawPaths.length === 0) {
    throw new Error('Informe `paths` com 1 a 16 caminhos absolutos de imagem.');
  }
  const paths = rawPaths.map((p) => assertAbsolutePath(p, 'paths'));
  const outputPath = args.outputPath
    ? assertAbsolutePath(args.outputPath, 'outputPath')
    : path.join(os.tmpdir(), `agy-contact-sheet-${crypto.randomUUID().slice(0, 8)}.png`);

  const payload = {
    paths,
    outputPath,
    cols: args.cols,
    tileMax: args.tileMax,
    maxWidth: args.maxWidth,
    labels: args.labels !== false,
    checkerboard: args.checkerboard !== false,
  };
  const eng = tryCallEngineSync('img_contact_sheet', payload, 20_000);
  if (eng.used) {
    if (!eng.ok) throw eng.error;
    return eng.result;
  }
  return runImgHelper({ op: 'contact_sheet', ...payload });
}

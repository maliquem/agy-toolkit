import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { logActivity } from '../../shared/activity.mjs';
import { resolveLanguage } from '../../shared/settings.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UI_HTML_PATH = path.resolve(__dirname, '..', 'ui', 'app.html');
const APP_URI = 'ui://abrir-windows/app.html';

function normalizePath(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('file:///')) {
    try {
      s = fileURLToPath(s);
    } catch {
      s = decodeURIComponent(s.replace(/^file:\/\/\//, ''));
    }
  }
  // Remove #L10-L20 fragment if copied from markdown link
  s = s.replace(/#L\d+(?:-L?\d+)?$/i, '');
  return path.resolve(s);
}

function inspectItem(rawPath, rotulo) {
  const fullPath = normalizePath(rawPath);
  if (!fullPath) return null;
  let existe = false;
  let ehPasta = false;
  try {
    const st = fs.statSync(fullPath);
    existe = true;
    ehPasta = st.isDirectory();
  } catch {
    existe = false;
  }
  const ext = ehPasta ? '' : path.extname(fullPath).toLowerCase();
  return {
    caminho: fullPath,
    rotulo: rotulo || path.basename(fullPath) || fullPath,
    existe,
    ehPasta,
    ext,
  };
}

function openInWindows(targetPath, rawModo = 'padrao') {
  const fullPath = normalizePath(targetPath);
  if (!fullPath || !fs.existsSync(fullPath)) {
    throw new Error(`Path not found: ${fullPath || targetPath}`);
  }
  const isDir = fs.statSync(fullPath).isDirectory();
  const modoNorm = String(rawModo || 'padrao').toLowerCase() === 'explorer' ? 'explorer' : 'padrao';

  if (modoNorm === 'explorer' || isDir) {
    // windowsVerbatimArguments avoids Node quoting `/select,C:\a b\f` into `"/select,C:\a b\f"` (which makes Explorer open Documents)
    const arg = isDir ? `"${fullPath}"` : `/select,"${fullPath}"`;
    const child = spawn('explorer.exe', [arg], {
      detached: true,
      stdio: 'ignore',
      windowsVerbatimArguments: true,
    });
    child.on('error', () => {});
    child.unref();
    return { ok: true, modo: 'explorer', caminho: fullPath };
  }

  // Pass path via env var + -FilePath (Start-Process has no -LiteralPath) to avoid shell injection
  execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:AGY_OPEN_TARGET'],
    {
      windowsHide: true,
      timeout: 8000,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, AGY_OPEN_TARGET: fullPath },
    },
  );
  return { ok: true, modo: 'padrao', caminho: fullPath };
}

const TOOLS = [
  {
    name: 'mostrar_atalhos',
    title: 'Windows File & Folder Shortcuts',
    description:
      'Displays a compact inline chat card with clickable buttons (Open in Default App / Browser, Open in Explorer, Copy Path) for local files, HTML reports, or folders. Accepts Portuguese (`caminho`/`rotulo`/`itens`) or English (`path`/`label`/`items`) parameters.',
    inputSchema: {
      type: 'object',
      properties: {
        caminho: { type: 'string', description: 'Single local path (shortcut for 1 item).' },
        rotulo: { type: 'string', description: 'Optional label for single item.' },
        path: { type: 'string', description: 'English alias for `caminho`.' },
        label: { type: 'string', description: 'English alias for `rotulo`.' },
        itens: {
          type: 'array',
          description: 'List of files/folders to display in the card.',
          items: {
            type: 'object',
            properties: {
              caminho: { type: 'string' },
              rotulo: { type: 'string' },
              path: { type: 'string' },
              label: { type: 'string' },
            },
          },
        },
        items: {
          type: 'array',
          description: 'English alias for `itens`.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              label: { type: 'string' },
              caminho: { type: 'string' },
              rotulo: { type: 'string' },
            },
          },
        },
      },
    },
    _meta: {
      ui: { resourceUri: APP_URI },
    },
  },
  {
    name: 'abrir_externo',
    title: 'Open file or folder in Windows',
    description:
      'Immediately opens a local file in its default Windows application (e.g., HTML in browser) or selects/opens it in Windows Explorer.',
    inputSchema: {
      type: 'object',
      properties: {
        caminho: { type: 'string', description: 'Absolute path to file or folder.' },
        path: { type: 'string', description: 'English alias for `caminho`.' },
        modo: {
          type: 'string',
          enum: ['padrao', 'default', 'explorer'],
          description: 'padrao/default = default Windows app; explorer = open/select in Windows Explorer.',
        },
        mode: {
          type: 'string',
          enum: ['default', 'padrao', 'explorer'],
          description: 'English alias for `modo`.',
        },
      },
    },
  },
];

function handleToolCall(name, args = {}) {
  const lang = resolveLanguage();

  if (name === 'mostrar_atalhos') {
    const rawList = [];
    const listArg = Array.isArray(args.itens) ? args.itens : Array.isArray(args.items) ? args.items : [];
    for (const it of listArg) {
      const p = it?.caminho || it?.path;
      const lbl = it?.rotulo || it?.label;
      if (p) rawList.push({ caminho: p, rotulo: lbl });
    }
    const singlePath = args.caminho || args.path;
    if (singlePath) {
      rawList.push({ caminho: singlePath, rotulo: args.rotulo || args.label });
    }
    const itens = rawList.map((r) => inspectItem(r.caminho, r.rotulo)).filter(Boolean);
    if (!itens.length) {
      throw new Error('Provide at least one path in `caminho`/`path` or `itens`/`items`.');
    }
    const missingTxt = lang === 'en' ? ' (not found)' : ' (não encontrado)';
    const summary = itens
      .map((i) => `- ${i.rotulo}: ${i.caminho}${i.existe ? '' : missingTxt}`)
      .join('\n');
    logActivity({
      module: 'windows',
      action: 'mostrar_atalhos',
      status: 'ok',
      title: lang === 'en' ? `Shortcuts · ${itens.length} item(s)` : `Atalhos · ${itens.length} item(ns)`,
      detail: itens.slice(0, 3).map((i) => i.rotulo).join(', '),
    });
    return {
      content: [{ type: 'text', text: `${lang === 'en' ? 'Shortcuts ready' : 'Atalhos prontos'}:\n${summary}` }],
      structuredContent: { itens, lang },
    };
  }

  if (name === 'abrir_externo') {
    const target = args.caminho || args.path;
    const mode = args.modo || args.mode || 'padrao';
    const res = openInWindows(target, mode);
    logActivity({
      module: 'windows',
      action: 'abrir_externo',
      status: 'ok',
      title: lang === 'en' ? `Open (${res.modo === 'explorer' ? 'explorer' : 'default'})` : `Abrir (${res.modo})`,
      detail: path.basename(res.caminho) || res.caminho,
    });
    return {
      content: [{ type: 'text', text: `${lang === 'en' ? 'Opened' : 'Aberto'} (${res.modo}): ${res.caminho}` }],
      structuredContent: res,
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function handleRequest(req) {
  const { id, method, params } = req;
  try {
    if (method === 'initialize') {
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2025-03-26',
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'abrir-windows', version: '1.3.0' },
        },
      });
    }
    if (method === 'notifications/initialized') return;
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    if (method === 'tools/call') {
      return send({ jsonrpc: '2.0', id, result: handleToolCall(params?.name, params?.arguments || {}) });
    }
    if (method === 'resources/list') {
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          resources: [
            {
              uri: APP_URI,
              name: 'Open in Windows',
              description: 'Compact card with clickable buttons to open files in the default app or Windows Explorer',
              mimeType: 'text/html;profile=mcp-app',
            },
          ],
        },
      });
    }
    if (method === 'resources/read') {
      if (params?.uri !== APP_URI) throw new Error(`Resource not found: ${params?.uri}`);
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri: APP_URI,
              mimeType: 'text/html;profile=mcp-app',
              text: fs.readFileSync(UI_HTML_PATH, 'utf8'),
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        },
      });
    }
    if (id !== undefined) {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method: ${method}` } });
    }
  } catch (err) {
    if (id !== undefined) {
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: err?.message || String(err) } });
    }
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const t = line.trim();
  if (!t) return;
  try {
    handleRequest(JSON.parse(t));
  } catch {
    // ignore malformed line
  }
});

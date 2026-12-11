import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { logActivity } from '../../shared/activity.mjs';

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

function openInWindows(targetPath, modo = 'padrao') {
  const fullPath = normalizePath(targetPath);
  if (!fullPath || !fs.existsSync(fullPath)) {
    throw new Error(`Caminho não encontrado: ${fullPath || targetPath}`);
  }
  const isDir = fs.statSync(fullPath).isDirectory();

  if (modo === 'explorer' || isDir) {
    // windowsVerbatimArguments evita que o Node transforme `/select,C:\a b\f` em `"/select,C:\a b\f"` (que faz o Explorer abrir Documentos)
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

  // Pass path via env var + -FilePath (Start-Process não tem -LiteralPath) para evitar injeção de shell
  execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:AGY_OPEN_TARGET'],
    {
      windowsHide: true,
      timeout: 8000,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, AGY_OPEN_TARGET: fullPath },
    }
  );
  return { ok: true, modo: 'padrao', caminho: fullPath };
}

const TOOLS = [
  {
    name: 'mostrar_atalhos',
    title: 'Atalhos para abrir no Windows',
    description:
      'Mostra um card compacto inline no chat com botões clicáveis (Abrir no App Padrão, Abrir no Explorer e Copiar caminho) para arquivos, HTMLs ou pastas locais.',
    inputSchema: {
      type: 'object',
      properties: {
        caminho: { type: 'string', description: 'Caminho único (atalho quando há só 1 item)' },
        rotulo: { type: 'string', description: 'Rótulo opcional para caminho único' },
        itens: {
          type: 'array',
          description: 'Lista de arquivos/pastas para exibir no card',
          items: {
            type: 'object',
            required: ['caminho'],
            properties: {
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
    title: 'Abrir arquivo ou pasta no Windows',
    description:
      'Abre imediatamente um caminho local no app padrão do Windows (ex.: HTML no navegador) ou seleciona no Windows Explorer.',
    inputSchema: {
      type: 'object',
      required: ['caminho'],
      properties: {
        caminho: { type: 'string', description: 'Caminho absoluto do arquivo ou pasta' },
        modo: {
          type: 'string',
          enum: ['padrao', 'explorer'],
          description: 'padrao = app padrão do Windows; explorer = abrir/selecionar no Windows Explorer',
        },
      },
    },
  },
];

function handleToolCall(name, args = {}) {
  if (name === 'mostrar_atalhos') {
    const rawList = [];
    if (Array.isArray(args.itens)) {
      for (const it of args.itens) {
        if (it?.caminho) rawList.push({ caminho: it.caminho, rotulo: it.rotulo });
      }
    }
    if (args.caminho) {
      rawList.push({ caminho: args.caminho, rotulo: args.rotulo });
    }
    const itens = rawList.map((r) => inspectItem(r.caminho, r.rotulo)).filter(Boolean);
    if (!itens.length) {
      throw new Error('Informe ao menos um caminho em `caminho` ou `itens`.');
    }
    const summary = itens
      .map((i) => `- ${i.rotulo}: ${i.caminho}${i.existe ? '' : ' (não encontrado)'}`)
      .join('\n');
    logActivity({
      module: 'windows',
      action: 'mostrar_atalhos',
      status: 'ok',
      title: `Atalhos · ${itens.length} item(ns)`,
      detail: itens.slice(0, 3).map((i) => i.rotulo).join(', '),
    });
    return {
      content: [{ type: 'text', text: `Atalhos prontos:\n${summary}` }],
      structuredContent: { itens },
    };
  }

  if (name === 'abrir_externo') {
    const res = openInWindows(args.caminho, args.modo || 'padrao');
    logActivity({
      module: 'windows',
      action: 'abrir_externo',
      status: 'ok',
      title: `Abrir (${res.modo})`,
      detail: path.basename(res.caminho) || res.caminho,
    });
    return {
      content: [{ type: 'text', text: `Aberto (${res.modo}): ${res.caminho}` }],
      structuredContent: res,
    };
  }

  throw new Error(`Tool desconhecida: ${name}`);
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
          serverInfo: { name: 'abrir-windows', version: '1.0.0' },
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
              name: 'Abrir no Windows',
              description: 'Card compacto com botões para abrir arquivos no app padrão ou Explorer',
              mimeType: 'text/html;profile=mcp-app',
            },
          ],
        },
      });
    }
    if (method === 'resources/read') {
      if (params?.uri !== APP_URI) throw new Error(`Resource não encontrado: ${params?.uri}`);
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
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Método não suportado: ${method}` } });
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

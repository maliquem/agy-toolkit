import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { logActivity } from '../../shared/activity.mjs';
import { resolveLanguage } from '../../shared/settings.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UI_HTML_PATH = path.resolve(__dirname, '..', 'ui', 'app.html');
const APP_URI = 'ui://abrir-windows/app.html';
const OPEN_TIMEOUT_MS = 15000;

const stripOuterQuotes = (v) =>
  (v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")) || (v.startsWith('`') && v.endsWith('`'))
    ? v.slice(1, -1).trim()
    : v;

export function normalizePath(raw) {
  let s = stripOuterQuotes(String(raw || '').trim());
  if (!s) return '';
  // Remove #L10-L20 fragment before file:// conversion or path.resolve, then unwrap quotes around the path
  s = stripOuterQuotes(s.replace(/#L\d+(?:-L?\d+)?$/i, '').trim());
  if (!s) return '';
  if (/^file:\/\//i.test(s)) {
    const fixedUrl = s.replace(/^file:\/\/([A-Za-z]:[\\/])/i, 'file:///$1');
    try {
      s = fileURLToPath(fixedUrl);
    } catch {
      const stripped = fixedUrl.replace(/^file:\/\/(?:localhost)?\//i, '');
      try {
        s = decodeURIComponent(stripped);
      } catch {
        s = stripped;
      }
    }
  }
  return path.resolve(s);
}

const PS_OPEN_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$target = $env:AGY_OPEN_TARGET
$mode = $env:AGY_OPEN_MODE
$isDir = $env:AGY_OPEN_ISDIR -eq '1'

try {
Add-Type -TypeDefinition @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class AgyWinOpen {
  [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int dwProcessId);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr ILCreateFromPathW(string pszPath);
  [DllImport("shell32.dll")] public static extern IntPtr ILFindLastID(IntPtr pidl);
  [DllImport("shell32.dll")] public static extern void ILFree(IntPtr pidl);
  [DllImport("shell32.dll")] public static extern int SHOpenFolderAndSelectItems(IntPtr pidlFolder, uint cidl, IntPtr[] apidl, uint dwFlags);

  public static void ForceForeground(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero) return;
    AllowSetForegroundWindow(-1);
    if (IsIconic(hwnd)) ShowWindow(hwnd, 9);
    IntPtr fg = GetForegroundWindow();
    if (fg != IntPtr.Zero && fg != hwnd) {
      uint pid;
      uint fgTid = GetWindowThreadProcessId(fg, out pid);
      uint curTid = GetCurrentThreadId();
      bool attached = false;
      try {
        if (fgTid != 0 && fgTid != curTid) attached = AttachThreadInput(curTid, fgTid, true);
        BringWindowToTop(hwnd);
        SetForegroundWindow(hwnd);
      } finally {
        if (attached) AttachThreadInput(curTid, fgTid, false);
      }
    } else {
      BringWindowToTop(hwnd);
      SetForegroundWindow(hwnd);
    }
  }

  public static Process ShellOpen(string path) {
    AllowSetForegroundWindow(-1);
    var psi = new ProcessStartInfo {
      FileName = path,
      UseShellExecute = true,
      WindowStyle = ProcessWindowStyle.Normal
    };
    return Process.Start(psi);
  }
}
"@

function Find-ExplorerHwnd([string]$folderPath) {
  $want = $folderPath.TrimEnd('\\')
  try {
    $shell = New-Object -ComObject Shell.Application
    foreach ($w in @($shell.Windows())) {
      $url = [string]$w.LocationURL
      if (-not $url -or -not $url.StartsWith('file:', [StringComparison]::OrdinalIgnoreCase)) { continue }
      try {
        $local = ([Uri]$url).LocalPath.TrimEnd('\\')
        if ([string]::Equals($local, $want, [StringComparison]::OrdinalIgnoreCase)) {
          return [IntPtr][int64]$w.HWND
        }
      } catch {}
    }
  } catch {}
  return [IntPtr]::Zero
}

[void][AgyWinOpen]::AllowSetForegroundWindow(-1)

if ($mode -eq 'explorer') {
  $folder = if ($isDir) { $target } else { Split-Path -LiteralPath $target -Parent }
  if ($isDir) {
    [void][AgyWinOpen]::ShellOpen($target)
  } else {
    $pidlDir = [AgyWinOpen]::ILCreateFromPathW($folder)
    $pidlFull = [AgyWinOpen]::ILCreateFromPathW($target)
    try {
      if ($pidlDir -ne [IntPtr]::Zero -and $pidlFull -ne [IntPtr]::Zero) {
        $child = [AgyWinOpen]::ILFindLastID($pidlFull)
        $hr = [AgyWinOpen]::SHOpenFolderAndSelectItems($pidlDir, 1, @($child), 0)
        if ($hr -ne 0) {
          throw [System.Runtime.InteropServices.Marshal]::GetExceptionForHR($hr)
        }
      } else {
        Start-Process -FilePath 'explorer.exe' -ArgumentList ('/select,"' + $target + '"') -WindowStyle Normal
      }
    } finally {
      if ($pidlFull -ne [IntPtr]::Zero) { [AgyWinOpen]::ILFree($pidlFull) }
      if ($pidlDir -ne [IntPtr]::Zero) { [AgyWinOpen]::ILFree($pidlDir) }
    }
  }
  for ($i = 0; $i -lt 8; $i++) {
    $hwnd = Find-ExplorerHwnd $folder
    if ($hwnd -ne [IntPtr]::Zero) {
      [AgyWinOpen]::ForceForeground($hwnd)
      break
    }
    Start-Sleep -Milliseconds 60
  }
  exit 0
}

$fgBefore = [AgyWinOpen]::GetForegroundWindow()
$proc = [AgyWinOpen]::ShellOpen($target)
if ($null -ne $proc) {
  $procName = $null
  try { $procName = $proc.ProcessName } catch {}
  for ($i = 0; $i -lt 10; $i++) {
    try {
      $proc.Refresh()
      if ($proc.MainWindowHandle -ne [IntPtr]::Zero) {
        [AgyWinOpen]::ForceForeground($proc.MainWindowHandle)
        break
      }
      if ($proc.HasExited) { break }
    } catch { break }
    Start-Sleep -Milliseconds 60
  }
  # Existing-instance handoff (e.g. Chrome/Edge): spawned process exits immediately while existing window stays behind IDE
  if ($procName -and [AgyWinOpen]::GetForegroundWindow() -eq $fgBefore) {
    $existing = Get-Process -Name $procName -ErrorAction SilentlyContinue |
      Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } |
      Select-Object -First 1
    if ($null -ne $existing) {
      [AgyWinOpen]::ForceForeground($existing.MainWindowHandle)
    }
  }
}
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`;

const PS_OPEN_ENCODED = Buffer.from(PS_OPEN_SCRIPT, 'utf16le').toString('base64');

export function cleanPsError(raw) {
  let s = String(raw || '').replace(/^#< CLIXML\s*/i, '');
  if (/<Objs\b/i.test(s)) {
    const decodeXml = (t) =>
      t
        .replace(/&apos;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
    const msgs = [...s.matchAll(/<S N="Message">([\s\S]*?)<\/S>|<ToString>([\s\S]*?)<\/ToString>/g)]
      .map((m) => decodeXml((m[1] || m[2] || '').replace(/_x000[AD]_/g, ' ')))
      .filter(Boolean);
    s = msgs.length ? msgs.join(' ') : s.replace(/<[^>]+>/g, ' ');
  }
  return s.replace(/\s+/g, ' ').trim();
}

export function runPowerShellOpen(fullPath, modoNorm, isDir, encodedScript = PS_OPEN_ENCODED) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedScript],
      {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: {
          ...process.env,
          AGY_OPEN_TARGET: fullPath,
          AGY_OPEN_MODE: modoNorm,
          AGY_OPEN_ISDIR: isDir ? '1' : '0',
        },
      },
    );

    let settled = false;
    let stderr = '';
    let drainTimer = null;
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });

    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (drainTimer) clearTimeout(drainTimer);
      // Destroy stderr so GUI children inheriting pipe handles cannot hang us
      try { child.stderr?.destroy(); } catch {}
      if (err) reject(err);
      else resolve();
    };

    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(new Error(`Timed out after ${OPEN_TIMEOUT_MS}ms opening ${path.basename(fullPath) || fullPath}`));
    }, OPEN_TIMEOUT_MS);

    child.on('error', (err) => finish(err));
    child.on('exit', (code) => {
      if (code === 0) return finish();
      const emitErr = () => {
        const msg = cleanPsError(stderr);
        finish(new Error(msg || `PowerShell exited with code ${code}`));
      };
      // Brief drain window so stderr flushes without waiting forever on inherited GUI handles
      if (!child.stderr || child.stderr.readableEnded) return emitErr();
      child.stderr.once('end', emitErr);
      drainTimer = setTimeout(emitErr, 60);
    });
  });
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

export async function openInWindows(targetPath, rawModo = 'padrao') {
  const fullPath = normalizePath(targetPath);
  if (!fullPath || !fs.existsSync(fullPath)) {
    throw new Error(`Path not found: ${fullPath || targetPath}`);
  }
  const isDir = fs.statSync(fullPath).isDirectory();
  const modoNorm = String(rawModo || 'padrao').toLowerCase() === 'explorer' || isDir ? 'explorer' : 'padrao';
  await runPowerShellOpen(fullPath, modoNorm, isDir);
  return { ok: true, modo: modoNorm, caminho: fullPath };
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

async function handleToolCall(name, args = {}) {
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
    try {
      const res = await openInWindows(target, mode);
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
    } catch (err) {
      logActivity({
        module: 'windows',
        action: 'abrir_externo',
        status: 'error',
        title: lang === 'en' ? 'Open failed' : 'Falha ao abrir',
        detail: `${path.basename(String(target || '')) || target}: ${err?.message || err}`,
      });
      throw err;
    }
  }

  throw new Error(`Unknown tool: ${name}`);
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleRequest(req) {
  let id;
  try {
    if (!req || typeof req !== 'object') return;
    id = req.id;
    const { method, params } = req;
    if (method === 'initialize') {
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2025-03-26',
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'abrir-windows', version: '2.1.0' },
        },
      });
    }
    if (method === 'notifications/initialized') return;
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    if (method === 'tools/call') {
      return send({ jsonrpc: '2.0', id, result: await handleToolCall(params?.name, params?.arguments || {}) });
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

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let stdinClosed = false;
  let inFlightCount = 0;
  let exiting = false;

  const flushStdoutAndExit = (code = 0) => {
    if (exiting) return;
    exiting = true;
    try {
      rl.close();
    } catch {
      // ignore
    }
    const finish = () => process.exit(code);
    if (process.stdout.destroyed || process.stdout.writableEnded) {
      finish();
      return;
    }
    const failsafe = setTimeout(finish, 2500);
    failsafe.unref();
    const endStream = () => {
      if (process.stdout.isTTY) {
        finish();
        return;
      }
      try {
        process.stdout.once('finish', finish);
        process.stdout.once('close', finish);
        process.stdout.end();
      } catch {
        finish();
      }
    };
    if (process.stdout.writableNeedDrain || process.stdout.writableLength > 0) {
      process.stdout.once('drain', endStream);
    } else {
      endStream();
    }
  };

  const maybeExit = () => {
    if (stdinClosed && inFlightCount <= 0) {
      flushStdoutAndExit(0);
    }
  };
  const onClosed = () => {
    stdinClosed = true;
    maybeExit();
  };
  const forceExit = () => {
    if (exiting) return;
    exiting = true;
    process.exit(0);
  };

  rl.on('close', onClosed);
  process.stdin.on('end', onClosed);
  process.stdin.on('close', onClosed);
  process.stdout.on('error', forceExit);
  process.on('SIGINT', forceExit);
  process.on('SIGTERM', forceExit);
  if (process.platform !== 'win32') process.on('SIGHUP', forceExit);

  rl.on('line', (line) => {
    const t = line.trim();
    if (!t) return;
    let parsed;
    try {
      parsed = JSON.parse(t);
    } catch {
      return;
    }
    inFlightCount += 1;
    Promise.resolve(handleRequest(parsed))
      .catch(() => {})
      .finally(() => {
        inFlightCount -= 1;
        maybeExit();
      });
  });
}

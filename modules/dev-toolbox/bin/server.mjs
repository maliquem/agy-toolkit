import path from 'node:path';
import readline from 'node:readline';
import { binInspect } from '../lib/binary.mjs';
import { dataQuery } from '../lib/data.mjs';
import { imgContactSheet, imgInspect } from '../lib/images.mjs';
import { quickOutline, readSlices } from '../lib/outline.mjs';
import { reviewDiff } from '../lib/review.mjs';
import { fastFind, fastSearch } from '../lib/search.mjs';
import { readSessionClean } from '../lib/session.mjs';
import { slimOutput } from '../lib/slim.mjs';
import { logActivity } from '../../shared/activity.mjs';
import { shutdownEngineClient } from '../../shared/agy-engine-client.mjs';
import { resolveLanguage } from '../../shared/settings.mjs';

function summarizeToolActivity(name, args, data) {
  const isEn = resolveLanguage() === 'en';
  if (name === 'fast_search') {
    const hits = data?.totalReturned ?? data?.matches?.length ?? data?.files?.length ?? 0;
    if (Array.isArray(args.queries)) {
      return `batch (${args.queries.length}) · ${hits} ${isEn ? 'match(es)' : 'resultado(s)'}${data?.truncated ? ' (spill)' : ''}`;
    }
    return `agy-search "${String(args.pattern || '').slice(0, 40)}" · ${hits} ${isEn ? 'match(es)' : 'resultado(s)'}${data?.truncated ? ' (cap)' : ''}`;
  }
  if (name === 'quick_outline') {
    const n = data?.filesCount ?? (Array.isArray(args.paths) ? args.paths.length : 1);
    return `${n} ${isEn ? 'file(s)' : 'arquivo(s)'} (${data?.mode || 'outline'})${data?.truncated ? ' (spill)' : ''}`;
  }
  if (name === 'read_slices') {
    const n = Array.isArray(data?.slices) ? data.slices.length : 0;
    return `${n} slice(s) · ${data?.totalBytes ?? 0} B${data?.truncated ? ' (cap)' : ''}`;
  }
  if (name === 'fast_find') {
    const count = data?.totalReturned ?? data?.files?.length ?? 0;
    return `agy-find ${isEn ? 'in' : 'em'} ${path.basename(String(args.path || '')) || args.path} · ${count} ${isEn ? 'item(s)' : 'item(ns)'}`;
  }
  if (name === 'img_inspect') {
    const n = Array.isArray(data?.images) ? data.images.length : 1;
    const pct = data?.images?.[0]?.compare?.diffPct;
    const diff = typeof pct === 'number' ? ` · diff ${pct}%` : '';
    return `${n} ${isEn ? 'image(s)' : 'imagem(ns)'}${diff}`;
  }
  if (name === 'img_contact_sheet') {
    return `${isEn ? 'Grid' : 'Grade'} ${data?.count ?? 0} img(s) → ${path.basename(String(data?.outputPath || (isEn ? 'grid' : 'grade')))}`;
  }
  if (name === 'data_query') {
    return `${path.basename(String([args.path, args.paths].flat().find(Boolean) || ''))} · ${data?.matched ?? 0} ${isEn ? 'row(s)' : 'linha(s)'}`;
  }
  if (name === 'bin_inspect') {
    return `${data?.magic || (isEn ? 'binary' : 'binário')} · ${path.basename(String(args.path || ''))}`;
  }
  if (name === 'read_session_clean') {
    return `${isEn ? 'Session' : 'Sessão'} ${String(args.conversationId || '').replace(/^conversation:\/\//, '').slice(0, 8)} (${args.mode || 'summary'})`;
  }
  if (name === 'slim_output') {
    const ratio = data?.compressionRatio ? `${data.compressionRatio}x` : '1x';
    const errs = Array.isArray(data?.errors) ? data.errors.length : 0;
    return `${data?.rawLines ?? 0} → ${data?.slimLines ?? 0} ${isEn ? 'lines' : 'linhas'} (${ratio} · ${errs} err)`;
  }
  if (name === 'review_diff') {
    const h = Array.isArray(data?.hazards) ? data.hazards.length : 0;
    const f = Array.isArray(data?.filesChanged) ? data.filesChanged.length : 0;
    return `${data?.mode || 'diff'} · ${f} ${isEn ? 'file(s)' : 'arquivo(s)'} · ${h} hazard(s)`;
  }
  return name;
}

const TOOLS = [
  {
    name: 'fast_search',
    description:
      'Fast text/regex search powered by native agy-search (agy-engine, with rg/fd fallback), bounded output (<8KB), and spill-on-overflow. Also supports batch mode via `queries[]` (up to 15 mixed regex, text, glob, and read-only git queries in 1 call).',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regex or literal text to search for (single-query mode).' },
        path: { type: 'string', description: 'Absolute path to a folder or file (or default root for `queries`).' },
        cwd: { type: 'string', description: 'Optional default workspace root for relative paths in `queries`.' },
        queries: {
          type: 'array',
          description: 'Batch mode (1–15 queries): mixed `regex`, `text`, `glob`, and read-only `git` queries in 1 call.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Optional label for this query in spill output.' },
              type: { type: 'string', enum: ['regex', 'text', 'glob', 'git'], description: 'Query kind (default regex).' },
              pattern: { type: 'string', description: 'Search pattern, glob, or read-only git args (e.g., "status --short").' },
              path: { type: 'string', description: 'Optional path override (absolute or relative to root `path`/`cwd`).' },
              glob: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'File glob filter for regex/text queries.' },
              useGlob: { type: 'boolean', description: 'For type="glob": force glob matching instead of regex (auto-detected by default).' },
              entryType: { type: 'string', enum: ['file', 'dir'], description: 'For type="glob": filter files or directories.' },
              fixedStrings: { type: 'boolean' },
              caseSensitive: { type: 'boolean' },
              filesOnly: { type: 'boolean' },
              maxMatches: { type: 'integer' },
              maxResults: { type: 'integer', description: 'Alias for maxMatches on type="glob".' },
              maxPerFile: { type: 'integer' },
              ext: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
              maxDepth: { type: 'integer' },
            },
            required: ['pattern'],
          },
        },
        glob: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Optional glob filter (e.g., "*.cpp" or ["*.rs", "!target/**"]).',
        },
        fixedStrings: { type: 'boolean', description: 'If true, perform literal search without regex.' },
        caseSensitive: { type: 'boolean', description: 'Optional; defaults to smart-case.' },
        filesOnly: { type: 'boolean', description: 'If true, return only matching file paths.' },
        maxMatches: { type: 'integer', description: 'Total returned lines cap (default 60, max 150).' },
        maxPerFile: { type: 'integer', description: 'Max matches per file (default 15).' },
      },
    },
  },
  {
    name: 'quick_outline',
    description:
      'Zero-dependency multi-language symbol/section outline (JS/TS, Python, C/C++/Rust/Go/Java/C#, PowerShell, Shell, HTML/Vue/Svelte, CSS, Markdown, JSON/YAML/TOML) returning [start-end] line ranges for 1–25 files under <8.6KB with spill-on-overflow.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Single file path (absolute or relative to `cwd`).' },
        paths: { type: 'array', items: { type: 'string' }, description: 'List of 1–25 file paths.' },
        cwd: { type: 'string', description: 'Optional base directory for relative paths.' },
        mode: { type: 'string', enum: ['outline', 'skeleton'], description: 'outline (default, with kinds) or skeleton (compact signatures).' },
        maxChars: { type: 'integer', description: 'UTF-8 budget cap (500..8600, default 8000).' },
      },
    },
  },
  {
    name: 'read_slices',
    description:
      'Reads up to 24 targeted line-range slices across 1 or many files in a single call (each slice clamped to 250 lines, UTF-8 byte cap default 32KB), prefixing lines with L<num>: .',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Optional base directory for relative slice paths.' },
        slices: {
          type: 'array',
          description: 'List of 1–24 slice descriptors.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'File path (absolute or relative to `cwd`).' },
              startLine: { type: 'integer', description: '1-based start line (default 1).' },
              endLine: { type: 'integer', description: '1-based inclusive end line (clamped to startLine+249).' },
              label: { type: 'string', description: 'Optional short label echoed in output.' },
            },
            required: ['path'],
          },
        },
        maxBytes: { type: 'integer', description: 'Total UTF-8 content budget (128..131072, default 32768).' },
      },
      required: ['slices'],
    },
  },
  {
    name: 'fast_find',
    description: 'Quickly lists files/folders using native agy-find (agy-engine, with fd fallback; replaces Get-ChildItem/ls in shell).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute root path.' },
        pattern: { type: 'string', description: 'Optional regex/glob pattern (default ".").' },
        ext: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Extension(s) without dot (e.g., "cpp", ["png", "webp"]).',
        },
        type: { type: 'string', enum: ['file', 'dir'], description: 'Filter only files or directories.' },
        maxDepth: { type: 'integer', description: 'Optional maximum traversal depth.' },
        glob: { type: 'boolean', description: 'Treat pattern as glob instead of regex.' },
        maxResults: { type: 'integer', description: 'Max results returned (default 80, max 200).' },
      },
      required: ['path'],
    },
  },
  {
    name: 'img_inspect',
    description:
      'Inspects up to 24 images in 1 call: size, RGBA transparency (% and bbox), colors, numeric diff against a golden reference, all optionally inside a region; also crops, resizes and converts with saveTo.',
    inputSchema: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: 'List of absolute image paths.' },
        path: { type: 'string', description: 'Shortcut for a single image.' },
        compareTo: { type: 'string', description: 'Optional golden reference image (compared against the 1st image).' },
        tol: { type: 'integer', description: 'Per-channel diff tolerance 0-255 (default 16).' },
        diffOut: { type: 'string', description: 'Optional output path to save a red diff highlight image.' },
        region: {
          type: 'array',
          items: { type: 'integer' },
          description: 'Optional [x, y, width, height]: every number, the diff and saveTo use only this part.',
        },
        colors: { type: 'integer', description: 'Return the mean color and the N most frequent colors with % (max 32).' },
        saveTo: {
          type: 'string',
          description: 'Save the 1st image (or its region) here, converting by extension: crop, resize or PPM/WebP/BMP to PNG.',
        },
        maxEdge: { type: 'integer', description: 'With saveTo: shrink so the longest edge fits this many pixels.' },
      },
    },
  },
  {
    name: 'img_contact_sheet',
    description:
      'Builds a labeled contact sheet grid (<=1280px with dark checkerboard background) from 1 to 16 images for visual QA in a single read.',
    inputSchema: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: 'List of absolute image paths (1 to 16).' },
        outputPath: { type: 'string', description: 'Optional output path (.png/.webp/.jpg).' },
        cols: { type: 'integer', description: 'Optional column count.' },
        tileMax: { type: 'integer', description: 'Max tile height (default <=320).' },
        maxWidth: { type: 'integer', description: 'Max final grid width (default 1280).' },
        labels: { type: 'boolean', description: 'Show #N filename label below each tile (default true).' },
        checkerboard: { type: 'boolean', description: 'Use dark checkerboard background for alpha (default true).' },
      },
      required: ['paths'],
    },
  },
  {
    name: 'data_query',
    description:
      'Reads JSON, JSONL, CSV and TSV without inline Python, over one file or a glob. With only `path`: structure (keys, types, sizes, first item). With where/select/groupBy/sort: bounded rows (<12KB) as columns + rows.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute file path; accepts * and ** (e.g., "C:/proj/runs/*/trace.json").' },
        paths: { type: 'array', items: { type: 'string' }, description: 'Several files or globs; rows gain a $file column.' },
        at: {
          type: 'string',
          description: 'Where the list is: "items", "a.b[0]", or "textures.*" to open an object as rows with its key in $key.',
        },
        where: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Conditions, all must hold: "w >= 256", "name ~ ^ui_" (regex, ignores case), "!~", "tag = null", "id != 7".',
        },
        select: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Fields to return (nested: "size.w"). Plain values are in $value.',
        },
        groupBy: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Count rows per value of these fields, most frequent first.',
        },
        stats: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'With groupBy: numeric fields to get sum, avg, min and max of.',
        },
        sort: { type: 'string', description: 'Field to sort by; "-field" for descending.' },
        limit: { type: 'integer', description: 'Max rows returned (default 20, max 200).' },
      },
    },
  },
  {
    name: 'bin_inspect',
    description:
      'Binary inspection without inline Python: detects headers (ELF/TIM/TIM2/ISO9660/BIN2352/PNG/RIFF), hexdumps, unpacks structs (<4I2H / u32le,f32le) and tables of records, searches several hex or text patterns at once (Shift-JIS too), and extracts ASCII/UTF-8/Shift-JIS strings.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to binary file.' },
        offset: {
          oneOf: [{ type: 'integer' }, { type: 'string' }],
          description: 'Start offset in decimal or hex ("0x8000"). Default 0.',
        },
        length: { type: 'integer', description: 'Bytes to read for hexdump/struct (default 256, max 2048).' },
        struct: { type: 'string', description: 'Struct format (e.g., "<4I2H" or "u32le,u16le,f32le").' },
        count: { type: 'integer', description: 'With struct: read a table of N consecutive records (max 200).' },
        stride: { type: 'integer', description: 'With count: bytes from one record to the next (default: the struct size).' },
        findHex: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Hex byte sequence(s) to locate (e.g., "54 49 4D 32").',
        },
        findText: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Text(s) to locate, encoded with `encoding`.',
        },
        encoding: { type: 'string', enum: ['utf8', 'shift-jis', 'utf16le'], description: 'Encoding of findText (default utf8).' },
        strings: {
          oneOf: [{ type: 'boolean' }, { type: 'string', enum: ['ascii', 'utf8', 'shift-jis'] }],
          description: 'Extract strings starting at offset ("ascii", "utf8", or "shift-jis").',
        },
        minLen: { type: 'integer', description: 'Minimum string length (default 4).' },
        scanBytes: { type: 'integer', description: 'Scan window for findHex/findText/strings.' },
        maxHits: { type: 'integer', description: 'Maximum hits returned (default 25).' },
        hexdump: { type: 'boolean', description: 'Force showing or hiding the hexdump.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'read_session_clean',
    description:
      'Reads another Antigravity conversation transcript.jsonl by UUID while stripping thinking/noise (~80% fewer tokens).',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Conversation UUID (accepts conversation:// prefix).' },
        mode: {
          type: 'string',
          enum: ['summary', 'qa', 'recent', 'search'],
          description: 'summary (default), qa (user/assistant exchanges), recent (latest steps), search (term lookup).',
        },
        query: { type: 'string', description: 'Search term (required when mode="search").' },
        limit: { type: 'integer', description: 'Max items returned (default 20, max 60).' },
      },
      required: ['conversationId'],
    },
  },
  {
    name: 'slim_output',
    description:
      'Native structural distiller (`agy-slim`) for Cargo/rustc, Clang/MSVC/CMake/Ninja/CTest, Node TAP, Git, and PowerShell outputs: deduplicates repeated multi-TU header/compiler errors with (xN) counts and strips progress noise while preserving 100% of unique errors and failing tests (with spillPath when raw exceeds budget).',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Raw command/build/test stdout+stderr text to distill.' },
        command: { type: 'string', description: 'Optional command string hint (e.g., "cargo test", "cmake --build").' },
        exitCode: { type: 'integer', description: 'Optional process exit code.' },
        maxChars: { type: 'integer', description: 'Max UTF-8 chars for slimText (500..65536, default 12000).' },
      },
      required: ['text'],
    },
  },
  {
    name: 'review_diff',
    description:
      'Native deterministic pre-`/analise` diff auditor (`agy-review-gate`): scans worktree/range/commit diffs for concrete hazards (Rust/C++/JS/TS/Python/PowerShell), finds external callers of changed exported symbols via warm directory cache, and flags modified source files missing test coverage (<6KB JSON).',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Absolute path to Git repository root.' },
        baseRef: { type: 'string', description: 'Optional base git ref (e.g., "main", "HEAD~3") to diff `<baseRef>..HEAD`.' },
        maxFindings: { type: 'integer', description: 'Maximum hazard findings returned (1..60, default 30).' },
      },
      required: ['cwd'],
    },
  },
];

// Hosts with native search (Claude) list only the tools they lack.
const ONLY = (process.env.AGY_TOOLKIT_TOOLS || '').split(',').map((s) => s.trim()).filter(Boolean);

function writeResponse(id, result, error) {
  if (id === undefined || id === null) return;
  const msg = error
    ? { jsonrpc: '2.0', id, error: { code: -32000, message: String(error.message || error) } }
    : { jsonrpc: '2.0', id, result };
  process.stdout.write(JSON.stringify(msg) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let stdinClosed = false;
let inFlightCount = 0;
let exiting = false;

function flushStdoutAndExit(code = 0) {
  if (exiting) return;
  exiting = true;
  try {
    rl.close();
  } catch {
    // ignore
  }
  shutdownEngineClient();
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
}

function maybeExitWhenIdle() {
  if (!stdinClosed || inFlightCount > 0) return;
  flushStdoutAndExit(0);
}

function forceShutdown() {
  if (exiting) return;
  exiting = true;
  shutdownEngineClient();
  process.exit(0);
}

rl.on('close', () => {
  stdinClosed = true;
  maybeExitWhenIdle();
});
process.stdin.on('end', () => {
  stdinClosed = true;
  maybeExitWhenIdle();
});
process.stdin.on('close', () => {
  stdinClosed = true;
  maybeExitWhenIdle();
});
process.stdout.on('error', forceShutdown);
process.on('SIGINT', forceShutdown);
process.on('SIGTERM', forceShutdown);
if (process.platform !== 'win32') process.on('SIGHUP', forceShutdown);

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  inFlightCount += 1;
  const { id, method, params } = req;
  try {
    if (method === 'initialize') {
      writeResponse(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'dev-toolbox', version: '2.1.0' },
      });
    } else if (method === 'notifications/initialized') {
      // no-op
    } else if (method === 'ping') {
      writeResponse(id, {});
    } else if (method === 'tools/list') {
      writeResponse(id, { tools: ONLY.length ? TOOLS.filter((t) => ONLY.includes(t.name)) : TOOLS });
    } else if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments || {};
      const started = Date.now();
      let data;
      try {
        if (name === 'fast_search') data = fastSearch(args);
        else if (name === 'fast_find') data = fastFind(args);
        else if (name === 'quick_outline') data = quickOutline(args);
        else if (name === 'read_slices') data = readSlices(args);
        else if (name === 'img_inspect') data = imgInspect(args);
        else if (name === 'img_contact_sheet') data = imgContactSheet(args);
        else if (name === 'data_query') data = dataQuery(args);
        else if (name === 'bin_inspect') data = binInspect(args);
        else if (name === 'read_session_clean') data = await readSessionClean(args);
        else if (name === 'slim_output') data = slimOutput(args);
        else if (name === 'review_diff') data = reviewDiff(args);
        else throw new Error(`Unknown tool: ${name}`);
      } catch (err) {
        logActivity({
          module: 'tools',
          action: name || 'call',
          status: 'error',
          title: `tools · ${name || 'erro'}`,
          detail: String(err?.message || err),
          durationMs: Date.now() - started,
        });
        throw err;
      }

      logActivity({
        module: 'tools',
        action: name,
        status: 'ok',
        title: `tools · ${name}`,
        detail: summarizeToolActivity(name, args, data),
        durationMs: Date.now() - started,
      });

      const text = JSON.stringify(data);
      writeResponse(id, {
        content: [{ type: 'text', text }],
      });
    } else {
      writeResponse(id, null, new Error(`Unsupported method: ${method}`));
    }
  } catch (err) {
    writeResponse(id, null, err);
  } finally {
    inFlightCount -= 1;
    maybeExitWhenIdle();
  }
});

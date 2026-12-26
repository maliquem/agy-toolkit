import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  TIERS,
  TRANSLATION_BIBLE,
  TRANSLATION_GENERAL,
  TRANSLATION_KEY_SCENE,
  TRANSLATION_OPUS,
  TRANSLATION_SONNET,
  VALID_MODEL_IDS,
  appendRoutingLog,
  getLogFilePath,
  loadRouterConfig,
} from '../lib/catalog.mjs';
import { classifyTask } from '../lib/classifier.mjs';
import { logActivity } from '../../shared/activity.mjs';
import { shutdownEngineClient } from '../../shared/agy-engine-client.mjs';
import { publishLsBridgeFromEnv, readLsBridge } from '../../shared/ls_bridge.mjs';
import { resolveLanguage } from '../../shared/settings.mjs';
import {
  getDashboardSnapshot,
  runDashboardAction,
  setToggleState,
} from '../../dashboard/lib/monitor.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MONITOR_URI = 'ui://agy-toolkit/monitor.html';
const MONITOR_HTML_PATH = path.resolve(__dirname, '..', '..', 'dashboard', 'ui', 'monitor.html');

const TOOLS = [
  {
    name: 'route_prompt',
    description:
      'Analyzes a prompt and returns the optimal model and effort tier (for standalone sessions, subagents, or swarm), explaining the signals behind the choice.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Prompt or task text to classify.' },
        role: { type: 'string', description: 'Optional role (e.g., Vulkan Debugger, UI Checker, Codebase Researcher).' },
        typeName: { type: 'string', description: 'Optional type (research, browser, self, session).' },
        workspace: { type: 'string', description: 'Optional workspace mode (inherit, share, branch).' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'open_session',
    description:
      'Opens a new Antigravity conversation via ConversationService/CreateConversation while automatically choosing the optimal model and effort from the prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Initial prompt sent to the new session.' },
        title: { type: 'string', description: 'Optional visible title in the conversation list.' },
        projectId: { type: 'string', description: 'Project ID (uses ANTIGRAVITY_PROJECT_ID if omitted).' },
        environmentId: { type: 'string', description: 'Optional runtime environment inside the project.' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional tags attached to the conversation.',
        },
        overrideModel: {
          type: 'string',
          description: 'Optional explicit model from `agy models`. Only enforced when lockModel=true.',
        },
        lockModel: {
          type: 'boolean',
          description: 'If true, forces overrideModel instead of dynamic routing.',
        },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'routing_stats',
    description: 'Lists recent history and counts by model/effort of decisions made by model-router.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Number of recent entries to return (default 15).' },
      },
    },
  },
  {
    name: 'abrir_monitor',
    title: 'AGY Toolkit',
    description:
      'Opens the AGY Toolkit live monitor (EN / PT-BR): hook & MCP activity feed, media savings, environment health, dependency setup, quick settings, and toggles.',
    inputSchema: {
      type: 'object',
      properties: {
        moduleFilter: {
          type: 'string',
          description: 'Optional initial filter (all, media-slim, model-router, cache-guard, inbox, carbon-loop, tools, lab, windows).',
        },
      },
    },
    _meta: {
      ui: { resourceUri: MONITOR_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'AGY Toolkit' },
          { type: 'global', title: 'AGY Toolkit' },
        ],
      },
    },
  },
  {
    name: 'monitor_snapshot',
    title: 'AGY Toolkit monitor snapshot',
    description: 'Returns the latest AGY Toolkit dashboard state (UI-only).',
    inputSchema: {
      type: 'object',
      properties: {
        moduleFilter: { type: 'string' },
        limit: { type: 'integer' },
        forceHealth: { type: 'boolean' },
      },
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'monitor_toggle',
    title: 'Toggle AGY Toolkit module',
    description: 'Enables or pauses an AGY Toolkit control from the UI.',
    inputSchema: {
      type: 'object',
      required: ['target', 'enabled'],
      properties: {
        target: {
          type: 'string',
          enum: [
            'gold-quality',
            'model-router',
            'auto-analise',
            'evidence-gate',
            'visual-qa',
            'auto-clean-carbon',
            'clean-ide-sessions',
            'repo-brain',
            'ram-guard',
            'media-slim',
            'cache-guard',
            'inbox',
          ],
        },
        enabled: { type: 'boolean' },
        moduleFilter: { type: 'string' },
      },
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'monitor_action',
    title: 'AGY Toolkit dashboard action',
    description: 'Executes a quick UI action (clear feed, refresh health, open folders, change language/settings, install missing deps, or build diagnostics).',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'clear_log',
            'refresh_health',
            'open_config_dir',
            'open_data_dir',
            'set_language',
            'set_setting',
            'install_deps',
            'dismiss_onboarding',
            'diagnostics',
            'carbon_loop_control',
            'save_carbon_config',
            'apply_preset',
            'reset_quota_fallback',
            'github_check',
            'github_update',
            'sync_plugin',
          ],
        },
        moduleFilter: { type: 'string' },
        language: { type: 'string' },
        cycleId: { type: 'string' },
        control: { type: 'string', enum: ['pause', 'resume', 'stop', 'clear', 'start_server', 'stop_server', 'enable_funnel'] },
        key: { type: 'string' },
        value: {},
        preset: { type: 'string', enum: ['campanha10x', 'recomp_qa', 'prototipo'] },
        target: { type: 'string' },
        syncPlugin: { type: 'boolean' },
        protectDirty: { type: 'boolean' },
        carbonConfig: { type: 'object' },
        restartIfOnline: { type: 'boolean' },
        dismissed: { type: 'boolean' },
      },
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
];

async function callCreateConversation(lsAddress, csrfToken, body) {
  const res = await fetch(`http://${lsAddress}/product.v1.ConversationService/CreateConversation`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrfToken,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { res, text };
}

async function handleOpenSession(args) {
  const prompt = String(args?.prompt || '').trim();
  if (!prompt) {
    throw new Error('The `prompt` field is required.');
  }

  const cfg = loadRouterConfig();
  let chosenModelId = '';
  let routing = null;

  if (args?.lockModel && args?.overrideModel) {
    const requested = String(args.overrideModel).trim();
    if (!VALID_MODEL_IDS.has(requested)) {
      throw new Error(`Invalid model in overrideModel: ${requested}`);
    }
    chosenModelId = requested;
    routing = {
      modelId: requested,
      locked: true,
      reasons: ['Model manually locked via lockModel=true'],
    };
  } else {
    routing = classifyTask({
      prompt,
      role: args?.title || '',
      kind: 'session_mcp',
      config: cfg,
    });
    chosenModelId = routing.modelId || 'gemini-helium-medium';
  }

  const initialBridge =
    !process.env.ANTIGRAVITY_LS_ADDRESS || !process.env.ANTIGRAVITY_CSRF_TOKEN ? readLsBridge() : null;
  let lsAddress = String(process.env.ANTIGRAVITY_LS_ADDRESS || initialBridge?.lsAddress || '').trim();
  let csrfToken = String(process.env.ANTIGRAVITY_CSRF_TOKEN || initialBridge?.csrfToken || '').trim();
  if (!lsAddress || !csrfToken) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text:
            `ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN are not present in this MCP server environment.\n` +
            `Selected model for prompt: ${chosenModelId} (${routing.reasons?.join('; ') || ''}).\n` +
            `Use \`run_command\` with \`agy --model ${chosenModelId} -p "..."\` or \`ConversationService/CreateConversation\` (the PreToolUse hook also routes the model automatically).`,
        },
      ],
    };
  }

  const body = {
    model: chosenModelId,
    prompt: [{ text: prompt }],
  };
  if (args?.title) body.title = String(args.title);
  const projectId = args?.projectId || process.env.ANTIGRAVITY_PROJECT_ID || initialBridge?.projectId || '';
  if (projectId && projectId !== 'outside-of-project') {
    body.projectId = projectId;
  }
  if (args?.environmentId && body.projectId) {
    body.environmentId = String(args.environmentId);
  }
  if (Array.isArray(args?.tags) && args.tags.length > 0) {
    body.tags = args.tags.map(String);
  }

  let res;
  let text;
  let firstErr = null;
  try {
    ({ res, text } = await callCreateConversation(lsAddress, csrfToken, body));
  } catch (err) {
    firstErr = err;
  }

  if (firstErr || res.status === 401 || res.status === 403) {
    const fresh = readLsBridge();
    if (fresh && (fresh.lsAddress !== lsAddress || fresh.csrfToken !== csrfToken)) {
      lsAddress = fresh.lsAddress;
      csrfToken = fresh.csrfToken;
      if (!body.projectId && fresh.projectId && fresh.projectId !== 'outside-of-project') {
        body.projectId = fresh.projectId;
        if (args?.environmentId) body.environmentId = String(args.environmentId);
      }
      ({ res, text } = await callCreateConversation(lsAddress, csrfToken, body));
      firstErr = null;
    } else if (firstErr) {
      throw firstErr;
    }
  }

  if (!res.ok) {
    throw new Error(`CreateConversation HTTP ${res.status}: ${text}`);
  }

  let parsed = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }

  if (cfg.logDecisions) {
    appendRoutingLog({
      kind: 'open_session_mcp',
      title: args?.title || '',
      chosenModel: chosenModelId,
      conversationId: parsed?.conversation?.id || '',
      reasons: routing.reasons || [],
    });
    const lang = resolveLanguage();
    logActivity({
      module: 'model-router',
      action: 'open_session',
      status: 'ok',
      title: lang === 'en' ? `New session · ${args?.title || 'untitled'}` : `Nova sessão · ${args?.title || 'sem título'}`,
      detail: `→ ${chosenModelId}${routing.reasons?.[0] ? ` (${routing.reasons[0]})` : ''}`,
      meta: { kind: 'open_session_mcp', chosenModel: chosenModelId },
    });
  }

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          conversationId: parsed?.conversation?.id || null,
          modelSelected: chosenModelId,
          tier: routing.label || null,
          reasons: routing.reasons || [],
          conversation: parsed?.conversation || parsed,
        }),
      },
    ],
  };
}

function handleRoutingStats(limit = 15) {
  const logPath = getLogFilePath();
  const lang = resolveLanguage();
  if (!fs.existsSync(logPath)) {
    return {
      total: 0,
      byModel: {},
      byKind: {},
      recent: [],
      tiersReference: TIERS.map((t) => ({
        modelId: t.modelId,
        subagent: t.subagentModel,
        purpose: lang === 'en' ? t.purposeEn || t.purpose : t.purpose,
      })),
      translationReference: [TRANSLATION_GENERAL, TRANSLATION_KEY_SCENE, TRANSLATION_BIBLE, TRANSLATION_SONNET, TRANSLATION_OPUS].map((t) => ({
        modelId: t.modelId,
        subagent: t.subagentModel,
        purpose: lang === 'en' ? t.purposeEn : t.purpose,
      })),
    };
  }
  const lines = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
  const entries = lines
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  const byModel = {};
  const byKind = {};
  for (const e of entries) {
    byModel[e.chosenModel] = (byModel[e.chosenModel] || 0) + 1;
    byKind[e.kind] = (byKind[e.kind] || 0) + 1;
  }

  const maxItems = Math.max(1, Math.min(50, Number(limit) || 15));
  return {
    total: entries.length,
    byModel,
    byKind,
    recent: entries.slice(-maxItems),
  };
}

function writeResponse(id, result, error) {
  if (id === undefined || id === null) return;
  const msg = error
    ? { jsonrpc: '2.0', id, error: { code: -32000, message: String(error.message || error) } }
    : { jsonrpc: '2.0', id, result };
  process.stdout.write(JSON.stringify(msg) + '\n');
}

publishLsBridgeFromEnv();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let stdinClosed = false;
let pendingRequests = 0;
let shuttingDown = false;
let cachedMonitorHtml = null;

function readMonitorHtmlCached(htmlPath) {
  const st = fs.statSync(htmlPath);
  if (
    cachedMonitorHtml &&
    cachedMonitorHtml.path === htmlPath &&
    cachedMonitorHtml.mtimeMs === st.mtimeMs &&
    cachedMonitorHtml.size === st.size
  ) {
    return cachedMonitorHtml.text;
  }
  const text = fs.readFileSync(htmlPath, 'utf8');
  cachedMonitorHtml = { path: htmlPath, mtimeMs: st.mtimeMs, size: st.size, text };
  return text;
}

function gracefulExit(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    rl.close();
  } catch {
    // ignore
  }
  shutdownEngineClient();
  const done = () => process.exit(code);
  if (process.stdout.destroyed || process.stdout.writableFinished) {
    done();
    return;
  }
  try {
    process.stdout.once('finish', done);
    process.stdout.once('close', done);
    process.stdout.end();
  } catch {
    if (process.stdout.writableNeedDrain) {
      process.stdout.once('drain', done);
    } else {
      setImmediate(done);
    }
  }
}

function maybeExitOnStdinClose() {
  if (!stdinClosed || pendingRequests > 0) return;
  gracefulExit(0);
}

function markStdinClosed() {
  stdinClosed = true;
  maybeExitOnStdinClose();
}

process.stdout.on('error', (err) => {
  if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED') {
    shutdownEngineClient();
    process.exit(0);
  }
});

rl.on('close', markStdinClosed);
process.stdin.on('end', markStdinClosed);
process.stdin.on('close', markStdinClosed);
process.on('SIGINT', () => gracefulExit(0));
process.on('SIGTERM', () => gracefulExit(0));

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  pendingRequests += 1;
  const { id, method, params } = req;
  try {
    if (method === 'initialize') {
      publishLsBridgeFromEnv();
      writeResponse(id, {
        protocolVersion: params?.protocolVersion || '2025-03-26',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'model-router', version: '2.1.0' },
      });
    } else if (method === 'notifications/initialized') {
      // Do not eagerly prewarm dashboard snapshot on session startup; warm lazily on abrir_monitor / monitor_* calls.
    } else if (method === 'ping') {
      writeResponse(id, {});
    } else if (method === 'tools/list') {
      writeResponse(id, { tools: TOOLS });
    } else if (method === 'resources/list') {
      writeResponse(id, {
        resources: [
          {
            uri: MONITOR_URI,
            name: 'AGY Toolkit Monitor',
            description: 'Live activity, media savings, health checks, quick settings, and toggles for agy-toolkit',
            mimeType: 'text/html;profile=mcp-app',
          },
        ],
      });
    } else if (method === 'resources/read') {
      if (params?.uri !== MONITOR_URI) {
        throw new Error(`Resource not found: ${params?.uri}`);
      }
      const htmlPath = process.env.AGY_MONITOR_HTML || MONITOR_HTML_PATH;
      writeResponse(id, {
        contents: [
          {
            uri: MONITOR_URI,
            mimeType: 'text/html;profile=mcp-app',
            text: readMonitorHtmlCached(htmlPath),
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      });
    } else if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments || {};
      if (name === 'route_prompt') {
        const cfg = loadRouterConfig();
        const res = classifyTask({
          prompt: args.prompt || '',
          role: args.role || '',
          typeName: args.typeName || '',
          workspace: args.workspace || 'inherit',
          kind: 'dry_run',
          config: cfg,
        });
        if (cfg.logDecisions) {
          const lang = resolveLanguage();
          logActivity({
            module: 'model-router',
            action: 'route_prompt',
            status: 'ok',
            title: `${lang === 'en' ? 'Dry run' : 'Simulação'} · ${args.role || 'prompt'}`,
            detail: `→ ${res.modelId || res.subagentModel || 'inherit'} (${res.label || 'default'})`,
          });
        }
        writeResponse(id, {
          content: [{ type: 'text', text: JSON.stringify(res) }],
        });
      } else if (name === 'open_session') {
        const res = await handleOpenSession(args);
        writeResponse(id, res);
      } else if (name === 'routing_stats') {
        const res = handleRoutingStats(args.limit);
        writeResponse(id, {
          content: [{ type: 'text', text: JSON.stringify(res) }],
        });
      } else if (name === 'abrir_monitor') {
        const snap = await getDashboardSnapshot({
          moduleFilter: args.moduleFilter || 'all',
          limit: 120,
          forceHealth: false,
          allowBackground: !stdinClosed,
        });
        const s = snap.summary;
        const q = snap.queue || {};
        const qRun = Array.isArray(q.running) ? q.running.length : 0;
        const qWait = Array.isArray(q.waiting) ? q.waiting.length : 0;
        const resParts = [
          q.cpuPct != null ? `CPU ${Math.round(q.cpuPct)}%` : null,
          q.gpuPct != null ? `GPU ${Math.round(q.gpuPct)}%` : null,
          q.ramPct != null ? `RAM ${Math.round(q.ramPct)}%` : null,
        ].filter(Boolean).join(' · ');
        const qLabel = resParts ? `${qRun}r/${qWait}w (${resParts})` : `${qRun}r/${qWait}w`;
        const summaryText =
          snap.language === 'en'
            ? `AGY Toolkit Monitor: ${s.totalEvents} event(s), ${s.savedLabel} media saved, ${s.routedCount} routing(s), ${s.alertsCount} alert(s), queue ${qLabel}.`
            : `AGY Toolkit Monitor: ${s.totalEvents} evento(s), ${s.savedLabel} economizados em mídia, ${s.routedCount} roteamento(s), ${s.alertsCount} alerta(s), fila ${qLabel}.`;
        writeResponse(id, {
          content: [{ type: 'text', text: summaryText }],
          structuredContent: snap,
        });
      } else if (name === 'monitor_snapshot') {
        const snap = await getDashboardSnapshot({
          moduleFilter: args.moduleFilter || 'all',
          limit: args.limit || 120,
          forceHealth: Boolean(args.forceHealth),
          allowBackground: !stdinClosed,
        });
        writeResponse(id, {
          content: [{ type: 'text', text: `Snapshot updated (${snap.summary.totalEvents} events).` }],
          structuredContent: snap,
        });
      } else if (name === 'monitor_toggle') {
        const toggles = setToggleState(args.target, args.enabled);
        const snap = await getDashboardSnapshot({
          moduleFilter: args.moduleFilter || 'all',
          limit: 120,
          forceHealth: false,
          togglesOverride: toggles,
          allowBackground: !stdinClosed,
        });
        writeResponse(id, {
          content: [{ type: 'text', text: `Control ${args.target} updated.` }],
          structuredContent: { toggles, snapshot: snap },
        });
      } else if (name === 'monitor_action') {
        const result = await runDashboardAction(args.action, {
          moduleFilter: args.moduleFilter || 'all',
          language: args.language,
          key: args.key,
          value: args.value,
          preset: args.preset,
          target: args.target,
          syncPlugin: args.syncPlugin,
          protectDirty: args.protectDirty,
          carbonConfig: args.carbonConfig,
          restartIfOnline: args.restartIfOnline,
          dismissed: args.dismissed,
          cycleId: args.cycleId,
          control: args.control,
          allowBackground: !stdinClosed,
        });
        writeResponse(id, {
          content: [{ type: 'text', text: `Action ${args.action} completed.` }],
          structuredContent: result,
        });
      } else {
        writeResponse(id, null, new Error(`Unknown tool: ${name}`));
      }
    } else {
      writeResponse(id, null, new Error(`Unsupported method: ${method}`));
    }
  } catch (err) {
    writeResponse(id, null, err);
  } finally {
    pendingRequests = Math.max(0, pendingRequests - 1);
    maybeExitOnStdinClose();
  }
});

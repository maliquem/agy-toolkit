import fs from 'node:fs';
import readline from 'node:readline';
import {
  TIERS,
  VALID_MODEL_IDS,
  appendRoutingLog,
  getLogFilePath,
  loadRouterConfig,
} from '../lib/catalog.mjs';
import { classifyTask } from '../lib/classifier.mjs';

const TOOLS = [
  {
    name: 'route_prompt',
    description:
      'Analisa um prompt e retorna qual modelo e esforço ideais usar (para sessões standalone, subagentes ou swarm), explicando os sinais que definiram a escolha.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Texto do prompt ou tarefa a classificar.' },
        role: { type: 'string', description: 'Papel opcional (ex: Vulkan Debugger, UI Checker, Codebase Researcher).' },
        typeName: { type: 'string', description: 'Tipo opcional (research, browser, self, session).' },
        workspace: { type: 'string', description: 'Modo opcional de workspace (inherit, share, branch).' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'open_session',
    description:
      'Abre uma nova conversa/sessão no Antigravity via ConversationService/CreateConversation já escolhendo automaticamente o modelo e esforço ótimos a partir do prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Prompt inicial enviado para a nova sessão.' },
        title: { type: 'string', description: 'Título opcional visível na lista de conversas.' },
        projectId: { type: 'string', description: 'ID do projeto (usa ANTIGRAVITY_PROJECT_ID se omitido).' },
        environmentId: { type: 'string', description: 'Ambiente de execução opcional dentro do projeto.' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Tags opcionais associadas à conversa.',
        },
        overrideModel: {
          type: 'string',
          description: 'Modelo explícito opcional de `agy models`. Só trava quando lockModel=true.',
        },
        lockModel: {
          type: 'boolean',
          description: 'Se true, força overrideModel em vez de usar o roteamento dinâmico.',
        },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'routing_stats',
    description: 'Lista o histórico recente e contagem por modelo/esforço das decisões tomadas pelo model-router.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Quantidade de registros recentes a retornar (padrão 15).' },
      },
    },
  },
];

async function handleOpenSession(args) {
  const prompt = String(args?.prompt || '').trim();
  if (!prompt) {
    throw new Error('O campo `prompt` é obrigatório.');
  }

  const cfg = loadRouterConfig();
  let chosenModelId = '';
  let routing = null;

  if (args?.lockModel && args?.overrideModel) {
    const requested = String(args.overrideModel).trim();
    if (!VALID_MODEL_IDS.has(requested)) {
      throw new Error(`Modelo inválido em overrideModel: ${requested}`);
    }
    chosenModelId = requested;
    routing = {
      modelId: requested,
      locked: true,
      reasons: ['Modelo travado manualmente por lockModel=true'],
    };
  } else {
    routing = classifyTask({
      prompt,
      role: args?.title || '',
      kind: 'session_mcp',
      config: cfg,
    });
    chosenModelId = routing.modelId || 'gemini-4-hydrogen-medium';
  }

  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || '';
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  if (!lsAddress || !csrfToken) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text:
            `Variáveis ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN não estão no ambiente deste servidor MCP.\n` +
            `Modelo calculado para o prompt: ${chosenModelId} (${routing.reasons?.join('; ') || ''}).\n` +
            `Use \`run_command\` com \`agy --model ${chosenModelId} -p "..."\` ou \`ConversationService/CreateConversation\` (o hook PreToolUse também ajusta o modelo automaticamente).`,
        },
      ],
    };
  }

  const body = {
    model: chosenModelId,
    prompt: [{ text: prompt }],
  };
  if (args?.title) body.title = String(args.title);
  const projectId = args?.projectId || process.env.ANTIGRAVITY_PROJECT_ID || '';
  if (projectId && projectId !== 'outside-of-project') {
    body.projectId = projectId;
  }
  if (args?.environmentId && body.projectId) {
    body.environmentId = String(args.environmentId);
  }
  if (Array.isArray(args?.tags) && args.tags.length > 0) {
    body.tags = args.tags.map(String);
  }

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
  }

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(
          {
            conversationId: parsed?.conversation?.id || null,
            modelSelected: chosenModelId,
            tier: routing.label || null,
            reasons: routing.reasons || [],
            conversation: parsed?.conversation || parsed,
          },
          null,
          2,
        ),
      },
    ],
  };
}

function handleRoutingStats(limit = 15) {
  const logPath = getLogFilePath();
  if (!fs.existsSync(logPath)) {
    return {
      total: 0,
      byModel: {},
      byKind: {},
      recent: [],
      tiersReference: TIERS.map((t) => ({ modelId: t.modelId, subagent: t.subagentModel, purpose: t.purpose })),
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

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  const { id, method, params } = req;
  try {
    if (method === 'initialize') {
      writeResponse(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'model-router', version: '1.0.0' },
      });
    } else if (method === 'notifications/initialized') {
      // No response required for notifications
    } else if (method === 'tools/list') {
      writeResponse(id, { tools: TOOLS });
    } else if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments || {};
      if (name === 'route_prompt') {
        const res = classifyTask({
          prompt: args.prompt || '',
          role: args.role || '',
          typeName: args.typeName || '',
          workspace: args.workspace || 'inherit',
          kind: 'dry_run',
        });
        writeResponse(id, {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
        });
      } else if (name === 'open_session') {
        const res = await handleOpenSession(args);
        writeResponse(id, res);
      } else if (name === 'routing_stats') {
        const res = handleRoutingStats(args.limit);
        writeResponse(id, {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
        });
      } else {
        writeResponse(id, null, new Error(`Tool desconhecida: ${name}`));
      }
    } else {
      writeResponse(id, null, new Error(`Método não suportado: ${method}`));
    }
  } catch (err) {
    writeResponse(id, null, err);
  }
});

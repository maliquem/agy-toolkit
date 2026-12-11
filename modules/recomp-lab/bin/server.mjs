import path from 'node:path';
import readline from 'node:readline';
import { buildAndTest, gameSmoke, perfRun, queueStatus } from '../lib/runners.mjs';
import { logActivity } from '../../shared/activity.mjs';

function summarizeLabActivity(name, args, data) {
  if (name === 'queue_status') {
    const used = data?.usedPoints ?? 0;
    const max = data?.capacity ?? 4;
    const run = Array.isArray(data?.running) ? data.running.length : 0;
    const wait = Array.isArray(data?.waiting) ? data.waiting.length : 0;
    return `${used}/${max} pts · ${run} rodando, ${wait} aguardando${data?.paused ? ' (pausada)' : ''}`;
  }
  if (name === 'build_and_test') {
    return `${args.command || 'build'} · ${data?.ok ? 'passou' : `exit ${data?.exitCode ?? '?'}`}`;
  }
  if (name === 'game_smoke') {
    return `${path.basename(String(args.exe || 'jogo'))} · ${data?.ok ? 'OK' : 'falhou'}`;
  }
  if (name === 'perf_run') {
    return `${args.name || 'medição'} · ${data?.ok ? 'concluída' : 'falhou'}`;
  }
  return name;
}

const TOOLS = [
  {
    name: 'queue_status',
    description:
      'Consulta instantânea da fila de build (%LOCALAPPDATA%/fila-build): pontos em uso, itens rodando/esperando, pausa e histórico recente sem abrir o painel.',
    inputSchema: {
      type: 'object',
      properties: {
        recentHistory: { type: 'integer', description: 'Quantidade de execuções recentes do histórico (padrão 8, máx 20).' },
      },
    },
  },
  {
    name: 'build_and_test',
    description:
      'Executa build ou teste pela fila-build.ps1 com -Resumo (sem erros de escape PowerShell) retornando JSON enxuto com erros únicos, avisos, últimas linhas e caminho do log completo.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Caminho absoluto do repositório/pasta de trabalho.' },
        command: { type: 'string', description: 'Executável principal (ex: "cmake", "cargo", "ninja", "ctest", "python").' },
        args: { type: 'array', items: { type: 'string' }, description: 'Lista de argumentos passados ao comando.' },
        name: { type: 'string', description: 'Rótulo da sessão/tarefa na fila.' },
        ambiente: {
          type: 'string',
          enum: ['auto', 'recomp', 'msvc', 'cargo', 'nenhum'],
          description: 'Preparação automática de toolchain (padrão "auto").',
        },
        peso: { type: 'integer', description: 'Peso na fila de 1 a 4 (opcional; deduzido automaticamente).' },
        tipo: { type: 'string', description: 'Tipo opcional (Build, Teste, Jogo, Outro).' },
        sozinho: { type: 'boolean', description: 'Se true, reserva a máquina inteira (4 pts).' },
        timeoutSec: { type: 'integer', description: 'Timeout em segundos (padrão 600).' },
      },
      required: ['cwd', 'command'],
    },
  },
  {
    name: 'game_smoke',
    description:
      'Roda roteiro de jogo PS1 oculto via fila-build.ps1 + jogo.py (bloqueando a porta 4370 da usuária), opcionalmente compara contra imagem dourada via imagem.py e devolve preview reduzido.',
    inputSchema: {
      type: 'object',
      properties: {
        exe: { type: 'string', description: 'Caminho absoluto do executável do recomp.' },
        steps: {
          type: 'array',
          items: { type: 'string' },
          description: 'Passos do jogo.py roteiro (ex: ["esperar 120", "apertar start", "foto tela.png"]).',
        },
        porta: { type: 'integer', description: 'Porta TCP livre diferente de 4370 (padrão 4377).' },
        cwd: { type: 'string', description: 'Diretório de execução opcional (padrão pasta do exe).' },
        name: { type: 'string', description: 'Rótulo na fila.' },
        renderer: { type: 'string', description: 'Renderer opcional passado ao --renderer.' },
        savesDir: { type: 'string', description: 'Pasta opcional de saves copiados para a execução isolada.' },
        som: { type: 'boolean', description: 'Ativar áudio (padrão mudo).' },
        capturePng: { type: 'string', description: 'Caminho opcional da captura gerada (se omitido, inferido do passo foto).' },
        goldenPng: { type: 'string', description: 'Imagem dourada opcional para diff automático via imagem.py.' },
        diffTol: { type: 'integer', description: 'Tolerância por canal 0-255 (padrão 16).' },
        diffLimPct: { type: 'number', description: 'Limite % de pixels diferentes (padrão 0.1).' },
        previewMax: { type: 'integer', description: 'Lado máximo do preview gerado (padrão 1000).' },
        timeoutSec: { type: 'integer', description: 'Timeout em segundos (padrão 180).' },
      },
      required: ['exe', 'steps'],
    },
  },
  {
    name: 'perf_run',
    description:
      'Executa medição de performance encadeando preparo-medicao.ps1 (5m CPU/GPU livres + Prisma Jogo + GPU max) + fila-build.ps1 -Sozinho + medir.py, retornando mediana, ruído e veredito Mann-Whitney em JSON.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Diretório absoluto de trabalho (obrigatório).' },
        name: { type: 'string', description: 'Rótulo da medição na fila.' },
        cmdA: { type: 'string', description: 'Comando baseline A para comparação alternada ABAB.' },
        cmdB: { type: 'string', description: 'Comando candidato B para comparação alternada ABAB.' },
        command: { type: 'array', items: { type: 'string' }, description: 'Alternativa a cmdA/cmdB: comando único como array.' },
        regex: { type: 'string', description: 'Regex opcional para extrair métrica numérica da saída.' },
        pegar: { type: 'string', enum: ['ultimo', 'media', 'mediana'], description: 'Agregador da regex (padrão "ultimo").' },
        maiorMelhor: { type: 'boolean', description: 'Se true (ex: FPS), maior valor é melhor.' },
        n: { type: 'integer', description: 'Número de execuções medidas (padrão 10).' },
        aquecer: { type: 'integer', description: 'Execuções de aquecimento descartadas (padrão 1).' },
        janelaSegundos: { type: 'integer', description: 'Janela limpa CPU/GPU em segundos (padrão 300 = 5m).' },
        jsonPath: { type: 'string', description: 'Caminho opcional para salvar o JSON do medir.py.' },
        skipPreflight: { type: 'boolean', description: 'Apenas para smoke/selftest; false (padrão) exige preparo-medicao.ps1.' },
        timeoutSec: { type: 'integer', description: 'Timeout total em segundos (padrão 1800).' },
      },
      required: ['cwd'],
    },
  },
];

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
        serverInfo: { name: 'recomp-lab', version: '1.0.0' },
      });
    } else if (method === 'notifications/initialized') {
      // no-op
    } else if (method === 'ping') {
      writeResponse(id, {});
    } else if (method === 'tools/list') {
      writeResponse(id, { tools: TOOLS });
    } else if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments || {};
      const started = Date.now();
      let data;
      try {
        if (name === 'queue_status') data = queueStatus(args);
        else if (name === 'build_and_test') data = await buildAndTest(args);
        else if (name === 'game_smoke') data = await gameSmoke(args);
        else if (name === 'perf_run') data = await perfRun(args);
        else throw new Error(`Tool desconhecida: ${name}`);
      } catch (err) {
        logActivity({
          module: 'lab',
          action: name || 'call',
          status: 'error',
          title: `lab · ${name || 'erro'}`,
          detail: String(err?.message || err),
          durationMs: Date.now() - started,
        });
        throw err;
      }

      logActivity({
        module: 'lab',
        action: name,
        status: data?.ok === false ? 'error' : 'ok',
        title: `lab · ${name}`,
        detail: summarizeLabActivity(name, args, data),
        durationMs: Date.now() - started,
      });

      writeResponse(id, {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      });
    } else {
      writeResponse(id, null, new Error(`Método não suportado: ${method}`));
    }
  } catch (err) {
    writeResponse(id, null, err);
  }
});

import path from 'node:path';
import readline from 'node:readline';
import { binInspect } from '../lib/binary.mjs';
import { imgContactSheet, imgInspect } from '../lib/images.mjs';
import { fastFind, fastSearch } from '../lib/search.mjs';
import { readSessionClean } from '../lib/session.mjs';
import { logActivity } from '../../shared/activity.mjs';

function summarizeToolActivity(name, args, data) {
  if (name === 'fast_search') {
    const hits = data?.totalReturned ?? data?.matches?.length ?? data?.files?.length ?? 0;
    return `rg "${String(args.pattern || '').slice(0, 40)}" · ${hits} resultado(s)${data?.truncated ? ' (cap)' : ''}`;
  }
  if (name === 'fast_find') {
    const count = data?.totalReturned ?? data?.files?.length ?? 0;
    return `fd em ${path.basename(String(args.path || '')) || args.path} · ${count} item(ns)`;
  }
  if (name === 'img_inspect') {
    const n = Array.isArray(data?.images) ? data.images.length : 1;
    const pct = data?.images?.[0]?.compare?.diffPct;
    const diff = typeof pct === 'number' ? ` · diff ${pct}%` : '';
    return `${n} imagem(ns)${diff}`;
  }
  if (name === 'img_contact_sheet') {
    return `Grade ${data?.count ?? 0} img(s) → ${path.basename(String(data?.outputPath || 'grade'))}`;
  }
  if (name === 'bin_inspect') {
    return `${data?.magic || 'binário'} · ${path.basename(String(args.path || ''))}`;
  }
  if (name === 'read_session_clean') {
    return `Sessão ${String(args.conversationId || '').replace(/^conversation:\/\//, '').slice(0, 8)} (${args.mode || 'summary'})`;
  }
  return name;
}

const TOOLS = [
  {
    name: 'fast_search',
    description:
      'Busca texto/regex rápida usando ripgrep (rg) nativo com saída limitada (<8KB) para nunca truncar em output.txt.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regex ou texto literal a buscar.' },
        path: { type: 'string', description: 'Caminho absoluto da pasta ou arquivo.' },
        glob: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Filtro glob opcional (ex: "*.cpp" ou ["*.rs", "!target/**"]).',
        },
        fixedStrings: { type: 'boolean', description: 'Se true, busca literal sem regex.' },
        caseSensitive: { type: 'boolean', description: 'Opcional; padrão smart-case.' },
        filesOnly: { type: 'boolean', description: 'Se true, retorna apenas caminhos dos arquivos com match.' },
        maxMatches: { type: 'integer', description: 'Limite total de linhas retornadas (padrão 60, máx 150).' },
        maxPerFile: { type: 'integer', description: 'Máximo de matches por arquivo (padrão 15).' },
      },
      required: ['pattern', 'path'],
    },
  },
  {
    name: 'fast_find',
    description: 'Lista arquivos/pastas rapidamente usando fd nativo (substitui Get-ChildItem/ls no shell).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Caminho absoluto raiz.' },
        pattern: { type: 'string', description: 'Padrão regex/glob opcional (padrão ".").' },
        ext: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Extensão(ões) sem ponto (ex: "cpp", ["png", "webp"]).',
        },
        type: { type: 'string', enum: ['file', 'dir'], description: 'Filtrar apenas arquivos ou pastas.' },
        maxDepth: { type: 'integer', description: 'Profundidade máxima opcional.' },
        glob: { type: 'boolean', description: 'Tratar pattern como glob em vez de regex.' },
        maxResults: { type: 'integer', description: 'Limite de resultados (padrão 80, máx 200).' },
      },
      required: ['path'],
    },
  },
  {
    name: 'img_inspect',
    description:
      'Inspeciona metadados, transparência RGBA (alfa min/max, % transparente/semitransparente, bbox) e diff numérico contra referência para até 24 imagens em 1 chamada.',
    inputSchema: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: 'Lista de caminhos absolutos das imagens.' },
        path: { type: 'string', description: 'Atalho para 1 imagem.' },
        compareTo: { type: 'string', description: 'Imagem dourada de referência opcional (comparada contra a 1ª imagem).' },
        tol: { type: 'integer', description: 'Tolerância por canal 0-255 no diff (padrão 16).' },
        diffOut: { type: 'string', description: 'Caminho opcional para salvar imagem de diferenças em vermelho.' },
      },
    },
  },
  {
    name: 'img_contact_sheet',
    description:
      'Monta uma grade rotulada (contact sheet <=1280px com fundo xadrez) de 1 a 16 imagens para QA visual em 1 única leitura.',
    inputSchema: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: 'Lista de caminhos absolutos (1 a 16 imagens).' },
        outputPath: { type: 'string', description: 'Caminho de saída opcional (.png/.webp/.jpg).' },
        cols: { type: 'integer', description: 'Número de colunas opcional.' },
        tileMax: { type: 'integer', description: 'Altura máxima por célula (padrão <=320).' },
        maxWidth: { type: 'integer', description: 'Largura máxima da grade final (padrão 1280).' },
        labels: { type: 'boolean', description: 'Exibir rótulo #N nome abaixo de cada imagem (padrão true).' },
        checkerboard: { type: 'boolean', description: 'Usar fundo xadrez escuro para transparência (padrão true).' },
      },
      required: ['paths'],
    },
  },
  {
    name: 'bin_inspect',
    description:
      'Inspeção binária sem Python inline: detecta cabeçalho (ELF/TIM/TIM2/ISO9660/BIN2352/PNG/RIFF), faz hexdump, unpack struct (<4I2H / u32le,f32le), busca padrão hex e extrai strings ASCII/UTF-8/Shift-JIS.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Caminho absoluto do arquivo binário.' },
        offset: {
          oneOf: [{ type: 'integer' }, { type: 'string' }],
          description: 'Offset inicial em decimal ou hex ("0x8000"). Padrão 0.',
        },
        length: { type: 'integer', description: 'Bytes a ler para hexdump/struct (padrão 256, máx 2048).' },
        struct: { type: 'string', description: 'Formato struct (ex: "<4I2H" ou "u32le,u16le,f32le").' },
        findHex: { type: 'string', description: 'Sequência hex a localizar (ex: "54 49 4D 32").' },
        strings: {
          oneOf: [{ type: 'boolean' }, { type: 'string', enum: ['ascii', 'utf8', 'shift-jis'] }],
          description: 'Extrair strings a partir do offset ("ascii", "utf8" ou "shift-jis").',
        },
        minLen: { type: 'integer', description: 'Tamanho mínimo de string (padrão 4).' },
        scanBytes: { type: 'integer', description: 'Janela de varredura para findHex/strings.' },
        maxHits: { type: 'integer', description: 'Limite de ocorrências retornadas (padrão 25).' },
        hexdump: { type: 'boolean', description: 'Forçar exibição/ocultação do hexdump.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'read_session_clean',
    description:
      'Lê o transcript.jsonl de outra conversa do Antigravity pelo UUID removendo thinking e ruído (~80% menos tokens).',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'UUID da conversa (aceita prefixo conversation://).' },
        mode: {
          type: 'string',
          enum: ['summary', 'qa', 'recent', 'search'],
          description: 'summary (padrão), qa (perguntas/respostas), recent (últimos passos), search (busca termo).',
        },
        query: { type: 'string', description: 'Termo de busca (obrigatório quando mode="search").' },
        limit: { type: 'integer', description: 'Limite de itens retornados (padrão 20, máx 60).' },
      },
      required: ['conversationId'],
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
        serverInfo: { name: 'dev-toolbox', version: '1.0.0' },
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
        if (name === 'fast_search') data = fastSearch(args);
        else if (name === 'fast_find') data = fastFind(args);
        else if (name === 'img_inspect') data = imgInspect(args);
        else if (name === 'img_contact_sheet') data = imgContactSheet(args);
        else if (name === 'bin_inspect') data = binInspect(args);
        else if (name === 'read_session_clean') data = await readSessionClean(args);
        else throw new Error(`Tool desconhecida: ${name}`);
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

      const text = name === 'fast_search' ? JSON.stringify(data) : JSON.stringify(data, null, 2);
      writeResponse(id, {
        content: [{ type: 'text', text }],
      });
    } else {
      writeResponse(id, null, new Error(`Método não suportado: ${method}`));
    }
  } catch (err) {
    writeResponse(id, null, err);
  }
});

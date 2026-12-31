import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Ordered engineering capability tiers calibrated against Antigravity `agy models`
 * and empirical AGY-EVAL-2026 + CJK-BENCH-12 Pareto benchmarks (5 automatic tiers + opt-in Carbon).
 */
export const TIERS = [
  {
    index: 0,
    modelId: 'gemini-helium-medium',
    family: 'helium',
    effort: 'medium',
    subagentModel: 'flash',
    label: 'Helium Medium',
    purpose:
      'Leituras, buscas, listagens, resumos de log, ajustes triviais (1-2 arquivos), QA visual de screenshots, browser e QA determinístico agy-vision',
    purposeEn:
      'Lookups, listings, log summaries, trivial edits (1-2 files), visual UI screenshot QA, browser automation, and deterministic agy-vision QA',
  },
  {
    index: 1,
    modelId: 'gemini-4-hydrogen-high',
    family: 'hydrogen',
    effort: 'high',
    subagentModel: 'Gemini Hydrogen (High)',
    label: 'Hydrogen High',
    purpose:
      'Executor principal de engenharia: features multi-arquivo (3-8 arquivos), algoritmos/parsers, correções de bugs, testes unitários/integração, pipelines VWF/ETE, ferramentas CLI/MCP, refactors médios, helpers simples de checksum/persistência (crc32/compaction/fsync) e /analise em Tier 0/micro-edições',
    purposeEn:
      'Primary engineering workhorse: multi-file features (3-8 files), algorithms/parsers, bug fixes, unit/integration tests, VWF/ETE code pipelines, CLI/MCP tools, medium refactors, standalone checksum/persistence helpers (crc32/compaction/fsync), and Tier 0/micro-edit /analise',
  },
  {
    index: 2,
    modelId: 'gemini-helium-xhigh',
    family: 'helium',
    effort: 'xhigh',
    subagentModel: 'Gemini Helium (XHigh)',
    label: 'Helium XHigh',
    purpose:
      'Varredura ampla em repo grande (type=research de bugs sutis/edge-cases), arquitetura/redesign, inserção binária/texto em ISO (inserir-iso) e /watcher',
    purposeEn:
      'Large-repo/cross-module sweeps (read-only research for subtle bugs/edge-cases), architecture/redesign, binary/text ISO reinsertion (inserir-iso), and /watcher',
  },
  {
    index: 3,
    modelId: 'gemini-4-neon-high',
    family: 'neon',
    effort: 'high',
    subagentModel: 'Gemini Neon (High)',
    label: 'Neon High',
    purpose:
      'Otimização de desempenho (/desempenho, hot-path, algoritmos difíceis), features de alto rigor visual/interpolação/DSP/gráficos, storage transacional (MVCC/WAL/snapshot isolation), causa raiz/bugs sutis em código, /analise assimétrico padrão (workers Hydrogen High/Helium XHigh/Neon High e pai Carbon), /auditoria 1ª marcha (repos/módulos gerais) e 1º retry',
    purposeEn:
      'Performance optimization (/desempenho, hot-path, hard algorithms), high-craft visual/interpolation/DSP/graphics features, transactional storage (MVCC/WAL/snapshot isolation), code-fixing root-cause/subtle-bug tasks, standard asymmetric /analise (Hydrogen High/Helium XHigh/Neon High workers and Carbon parent), 1st-gear /auditoria (general repos/modules), and 1st retry',
  },
  {
    index: 4,
    modelId: 'gemini-4-neon-xhigh',
    family: 'neon',
    effort: 'xhigh',
    subagentModel: 'Gemini Neon (XHigh)',
    label: 'Neon XHigh',
    purpose:
      'Teto cirúrgico de alta precisão: recomp/Vulkan/GS/SPU2, concorrência extrema/deadlocks/race conditions/UB, segurança/criptografia, /auditoria 2ª marcha (sistemas críticos/recomp/GPU/DSP/segurança/pré-release máximo), /analise crítico ou sob pai Neon XHigh e 2º retry (após falha em Helium XHigh ou Neon High)',
    purposeEn:
      'Surgical high-precision ceiling: recomp/Vulkan/GS/SPU2, hard concurrency/deadlocks/race conditions/UB, security/cryptography, 2nd-gear /auditoria (critical systems/recomp/GPU/DSP/security/max pre-release), critical or Neon XHigh-parent /analise, and 2nd retry (after Helium XHigh or Neon High failure)',
  },
  {
    index: 5,
    modelId: 'gemini-4-carbon-high',
    family: 'carbon',
    effort: 'high',
    subagentModel: 'Gemini Carbon (High)',
    label: 'Carbon High',
    purpose:
      'Opt-in estrito via [use-carbon] / pedido literal, Bíblia/Glossário de localização ou 3ª tentativa após falha explícita em Neon (XHigh)',
    purposeEn:
      'Strict opt-in via [use-carbon] / explicit literal request, Localization Bible/Glossary, or 3rd attempt after explicit Neon (XHigh) failure',
  },
];

export const TRANSLATION_GENERAL = {
  modelId: 'gemini-helium-high',
  family: 'helium',
  effort: 'high',
  subagentModel: 'Gemini Helium (High)',
  label: 'Helium High (Translation)',
  purpose:
    'Tradução literária geral em volume (~88% do jogo: Passos 1-3, gametrans cenas comuns, NPCs, sidequests, UI e vwf_shorten_overflows)',
  purposeEn:
    'High-volume general literary translation (~88% of game: Steps 1-3, gametrans general scenes, NPCs, sidequests, UI, and vwf_shorten_overflows)',
};

export const TRANSLATION_KEY_SCENE = {
  modelId: 'gemini-4-neon-high',
  family: 'neon',
  effort: 'high',
  subagentModel: 'Gemini Neon (High)',
  label: 'Neon High (Key Translation)',
  purpose:
    'Cenas-chave, abertura/clímax, revisão global cross-scene de vozes e desempate cego Passo 4',
  purposeEn:
    'Key scenes, opening/climax, global cross-scene voice review, and Step 4 blind tie-breaker',
};

export const TRANSLATION_BIBLE = {
  modelId: 'gemini-4-carbon-high',
  family: 'carbon',
  effort: 'high',
  subagentModel: 'Gemini Carbon (High)',
  label: 'Carbon High (Translation Master)',
  purpose:
    'Modelo mais avançado disponível (no Gemini: Carbon): Bíblia de Localização, Glossário Vivo, poesia, piadas e trocadilhos (1x voto mestre Passo 4)',
  purposeEn:
    'Most advanced available model (on Gemini: Carbon): Localization Bible, Living Glossary, poetry, jokes, and puns/wordplay (1x Step 4 master vote)',
};

export const TRANSLATION_SONNET = {
  modelId: 'claude-sonnet-5-5-high',
  family: 'sonnet',
  effort: 'high',
  subagentModel: 'pro',
  label: 'Claude Sonnet High (Translation Opt-In)',
  purpose: 'Opt-in explícito Claude para tradução literária em lote (Passos 1-3)',
  purposeEn: 'Explicit Claude opt-in for batch literary translation (Steps 1-3)',
};

export const TRANSLATION_OPUS = {
  modelId: 'claude-opus-5-5-high',
  family: 'opus',
  effort: 'high',
  subagentModel: 'pro',
  label: 'Claude Opus High (Translation Master Opt-In)',
  purpose: 'Opt-in explícito Claude Opus para Bíblia, Glossário e cenas-chave',
  purposeEn: 'Explicit Claude Opus opt-in for Localization Bible, Glossary, and key scenes',
};

export function isClaudeModelName(modelName) {
  const s = String(modelName || '').toLowerCase();
  return s.includes('opus') || s.includes('sonnet') || s.includes('claude');
}

export function isCarbonOrOrchestratorModelName(modelName) {
  const s = String(modelName || '').toLowerCase();
  return s.includes('carbon') || s.includes('orchestrator');
}

/**
 * Resolves a parent session model identifier or label into normalized metadata
 * so /analise subagents apply asymmetric cross-model routing (while preserving
 * safe literary translation inherit in active Claude sessions and preventing Carbon burn).
 */
export function resolveParentModelMeta(parentModel) {
  const raw = String(parentModel || '').trim();
  if (!raw) return null;
  const norm = raw
    .toLowerCase()
    .replace(/[()[\]]/g, ' ')
    .replace(/\bx[\s_-]+high\b/g, 'xhigh')
    .replace(/[_\s-]+/g, ' ')
    .trim();
  if (!norm || norm === 'inherit' || norm === 'auto') return null;

  if (norm === 'pro') {
    return {
      modelId: 'gemini-4-neon-xhigh',
      family: 'neon',
      effort: 'xhigh',
      label: 'Neon XHigh',
      tierIndex: 4,
      isClaude: false,
      isCarbonOrOrchestrator: false,
    };
  }
  if (norm === 'flash') {
    return {
      modelId: 'gemini-helium-medium',
      family: 'helium',
      effort: 'medium',
      label: 'Helium Medium',
      tierIndex: 0,
      isClaude: false,
      isCarbonOrOrchestrator: false,
    };
  }
  if (norm === 'flash lite') {
    return {
      modelId: 'gemini-helium-low',
      family: 'helium',
      effort: 'low',
      label: 'Helium Low',
      tierIndex: null,
      isClaude: false,
      isCarbonOrOrchestrator: false,
    };
  }

  const has = (re) => re.test(norm);

  if (has(/\borchestrator\b/)) {
    const isNeonOrch = has(/\bneon\b/);
    const isArgonOrch = has(/\bargon\b/);
    return {
      modelId: isNeonOrch
        ? 'gemini-pro-orchestrator-neon'
        : isArgonOrch
          ? 'gemini-pro-orchestrator-argon'
          : 'gemini-pro-orchestrator',
      family: isNeonOrch ? 'neon' : isArgonOrch ? 'argon' : 'carbon',
      effort: 'high',
      label: isNeonOrch ? 'Orchestrator (Neon)' : isArgonOrch ? 'Orchestrator (Argon)' : 'Orchestrator (Carbon)',
      tierIndex: null,
      isClaude: false,
      isCarbonOrOrchestrator: true,
    };
  }

  if (has(/\bopus\b/)) {
    const effort = has(/\blow\b/) ? 'low' : has(/\b(?:medium|mid)\b/) ? 'medium' : 'high';
    const cap = effort[0].toUpperCase() + effort.slice(1);
    return {
      modelId: `claude-opus-5-5-${effort}`,
      family: 'opus',
      effort,
      label: `Claude Opus ${cap}`,
      tierIndex: null,
      isClaude: true,
      isCarbonOrOrchestrator: false,
    };
  }
  if (has(/\bsonnet\b/)) {
    const effort = has(/\blow\b/) ? 'low' : has(/\b(?:medium|mid)\b/) ? 'medium' : 'high';
    const cap = effort[0].toUpperCase() + effort.slice(1);
    return {
      modelId: `claude-sonnet-5-5-${effort}`,
      family: 'sonnet',
      effort,
      label: `Claude Sonnet ${cap}`,
      tierIndex: null,
      isClaude: true,
      isCarbonOrOrchestrator: false,
    };
  }
  if (has(/\bclaude\b/)) {
    return {
      modelId: 'claude-sonnet-5-5-high',
      family: 'sonnet',
      effort: 'high',
      label: 'Claude',
      tierIndex: null,
      isClaude: true,
      isCarbonOrOrchestrator: false,
    };
  }

  if (has(/\bcarbon\b/)) {
    const effort = has(/\blow\b/) ? 'low' : has(/\b(?:medium|mid)\b/) ? 'medium' : 'high';
    const cap = effort[0].toUpperCase() + effort.slice(1);
    return {
      modelId: `gemini-4-carbon-${effort}`,
      family: 'carbon',
      effort,
      label: `Carbon ${cap}`,
      tierIndex: effort === 'high' ? 5 : null,
      isClaude: false,
      isCarbonOrOrchestrator: true,
    };
  }

  if (has(/\bneon\b/)) {
    const effort = has(/\blow\b/) ? 'low' : has(/\b(?:medium|mid)\b/) ? 'medium' : has(/\bxhigh\b/) ? 'xhigh' : 'high';
    const cap = effort === 'xhigh' ? 'XHigh' : effort[0].toUpperCase() + effort.slice(1);
    return {
      modelId: `gemini-4-neon-${effort}`,
      family: 'neon',
      effort,
      label: `Neon ${cap}`,
      tierIndex: effort === 'high' ? 3 : effort === 'xhigh' ? 4 : null,
      isClaude: false,
      isCarbonOrOrchestrator: false,
    };
  }

  if (has(/\bhydrogen\b/)) {
    const effort = has(/\blow\b/) ? 'low' : has(/\b(?:medium|mid)\b/) ? 'medium' : has(/\bxhigh\b/) ? 'xhigh' : 'high';
    const cap = effort === 'xhigh' ? 'XHigh' : effort[0].toUpperCase() + effort.slice(1);
    return {
      modelId: `gemini-4-hydrogen-${effort}`,
      family: 'hydrogen',
      effort,
      label: `Hydrogen ${cap}`,
      tierIndex: effort === 'high' ? 1 : null,
      isClaude: false,
      isCarbonOrOrchestrator: false,
    };
  }

  if (has(/\bhelium\b/)) {
    const effort = has(/\blow\b/) ? 'low' : has(/\b(?:medium|mid)\b/) ? 'medium' : has(/\bxhigh\b/) ? 'xhigh' : 'high';
    const cap = effort === 'xhigh' ? 'XHigh' : effort[0].toUpperCase() + effort.slice(1);
    return {
      modelId: `gemini-helium-${effort}`,
      family: 'helium',
      effort,
      label: `Helium ${cap}`,
      tierIndex: effort === 'medium' ? 0 : effort === 'xhigh' ? 2 : null,
      isClaude: false,
      isCarbonOrOrchestrator: false,
    };
  }

  return null;
}

export const VALID_MODEL_IDS = new Set([
  ...TIERS.map((t) => t.modelId),
  'gemini-helium-low',
  'gemini-helium-high',
  'gemini-4-hydrogen-low',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-high',
  'gemini-4-hydrogen-xhigh',
  'gemini-4-neon-low',
  'gemini-4-neon-medium',
  'gemini-4-neon-high',
  'gemini-4-neon-xhigh',
  'gemini-4-carbon-low',
  'gemini-4-carbon-medium',
  'claude-opus-5-5-low',
  'claude-opus-5-5-medium',
  'claude-opus-5-5-high',
  'claude-sonnet-5-5-low',
  'claude-sonnet-5-5-medium',
  'claude-sonnet-5-5-high',
  'gemini-pro-orchestrator-neon',
  'gemini-pro-orchestrator-argon',
  'gemini-pro-orchestrator',
  'flash_lite',
  'flash',
  'pro',
]);

export const DEFAULT_USER_CONFIG = {
  enabled: true,
  tierScaleVersion: 2,
  minTier: 0,
  maxTier: 4, // Pareto cap at Neon XHigh; Carbon High (index 5) remains gated for opt-in / Bible / 3rd retry
  allowCarbonOnExplicitRequest: true,
  allowCarbonForBible: true,
  preferClaudeForTranslation: false,
  allowClaudeForTranslation: true,
  claudeQuotaExhausted: false,
  logDecisions: true,
};

/**
 * Normalizes a persisted tier index onto the 0..5 Pareto scale (`tierScaleVersion: 2`):
 * - v2 (`scaleVersion === 2`): 0..5 directly (role='min' clamps > 5 to 4; role='max' clamps > 5 to 5)
 * - legacy v1 (`scaleVersion !== 2`): 0->0, 1->1, 2->2, 3->4 (old Neon XHigh cap),
 *   4->(min ? 4 : 5), 5->4 (very old v0 Neon), 6->(min ? 4 : 5) (very old v0 Carbon)
 */
export function normalizeRouterTier(value, fallback, { role = 'max', scaleVersion = 1 } = {}) {
  if (typeof value !== 'number' && typeof value !== 'string') return fallback;
  if (typeof value === 'string' && !value.trim()) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 6) return fallback;
  if (scaleVersion === 2) {
    if (role === 'min') return n > 5 ? 4 : n;
    return n > 5 ? 5 : n;
  }
  if (n <= 2) return n;
  if (n === 3 || n === 5) return 4;
  return role === 'min' ? 4 : 5;
}

export function getUserConfigPath() {
  const cfgDir = process.env.AGY_TOOLKIT_CONFIG_DIR || path.join(os.homedir(), '.gemini', 'config');
  return path.join(cfgDir, 'model-router.json');
}

export function loadRouterConfig() {
  const cfgPath = getUserConfigPath();
  try {
    if (!fs.existsSync(cfgPath)) return { ...DEFAULT_USER_CONFIG };
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_USER_CONFIG };
    const scaleVersion = raw.tierScaleVersion === 2 ? 2 : 1;
    const merged = { ...DEFAULT_USER_CONFIG, ...raw, tierScaleVersion: 2 };
    merged.minTier = normalizeRouterTier(raw.minTier, DEFAULT_USER_CONFIG.minTier, { role: 'min', scaleVersion });
    merged.maxTier = normalizeRouterTier(raw.maxTier, DEFAULT_USER_CONFIG.maxTier, { role: 'max', scaleVersion });
    if (merged.minTier > merged.maxTier) merged.minTier = merged.maxTier;
    merged.allowCarbonForBible = merged.allowCarbonForBible !== false;
    merged.preferClaudeForTranslation = Boolean(merged.preferClaudeForTranslation);
    merged.allowClaudeForTranslation = merged.allowClaudeForTranslation !== false;
    merged.claudeQuotaExhausted = Boolean(merged.claudeQuotaExhausted);
    return merged;
  } catch {
    return { ...DEFAULT_USER_CONFIG };
  }
}

export function getLogFilePath() {
  const dataDir = process.env.PLUGIN_DATA || path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'model-router');
  return path.join(dataDir, 'routing.jsonl');
}

export function appendRoutingLog(entry) {
  try {
    const logPath = getLogFilePath();
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    try {
      const st = fs.statSync(logPath);
      if (st.size > 512 * 1024) {
        const lines = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/);
        const tmp = `${logPath}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmp, lines.slice(-200).join('\n') + '\n', 'utf8');
        try {
          fs.renameSync(tmp, logPath);
        } catch {
          fs.rmSync(tmp, { force: true });
        }
      }
    } catch {
      // ignore stat/rotation errors when file does not exist
    }
    fs.appendFileSync(logPath, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', 'utf8');
  } catch {
    // Logging is best-effort and must never fail a hook or MCP call.
  }
}

/**
 * Maps a requested/parent model name onto the exact `invoke_subagent` `Model` enum
 * so High/XHigh tiers are never silently collapsed into Medium by generic aliases.
 */
export function inferSubagentTierFromModelName(modelName) {
  const raw = String(modelName || '').trim();
  if (!raw) return '';
  if (raw.toLowerCase() === 'pro') return 'pro';
  if (raw.toLowerCase() === 'flash') return 'flash';
  if (raw.toLowerCase() === 'flash_lite' || raw.toLowerCase() === 'flash-lite') return 'flash_lite';

  const meta = resolveParentModelMeta(raw);
  if (meta) {
    if (meta.isCarbonOrOrchestrator && raw.toLowerCase().includes('orchestrator')) {
      return meta.family === 'neon' ? 'Orchestrator (Neon)' : 'Orchestrator (Carbon)';
    }
    const cap = meta.effort === 'xhigh' ? 'XHigh' : meta.effort[0].toUpperCase() + meta.effort.slice(1);
    if (meta.family === 'helium') {
      if (meta.effort === 'low') return 'flash_lite';
      if (meta.effort === 'medium') return 'flash';
      return `Gemini Helium (${cap})`;
    }
    if (meta.family === 'hydrogen') {
      if (meta.effort === 'low') return 'Gemini Hydrogen (Low)';
      return `Gemini Hydrogen (${cap})`;
    }
    if (meta.family === 'neon') {
      return `Gemini Neon (${cap})`;
    }
    if (meta.family === 'carbon') {
      return `Gemini Carbon (${cap})`;
    }
    return 'pro';
  }
  return '';
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Ordered capability tiers calibrated against Antigravity `agy models`
 * and local A/B cost/quality Pareto benchmarks (3 core combinations + opt-in Carbon).
 */
export const TIERS = [
  {
    index: 0,
    modelId: 'gemini-helium-medium',
    family: 'helium',
    effort: 'medium',
    subagentModel: 'flash',
    label: 'Helium Medium',
    purpose: 'Leituras, buscas, listagens, resumos de log, ajustes triviais, QA visual de screenshots, browser e tarefas focadas (1-2 arquivos)',
    purposeEn: 'Lookups, listings, log summaries, trivial edits, visual UI screenshot QA, browser automation, and focused tasks (1-2 files)',
  },
  {
    index: 1,
    modelId: 'gemini-helium-high',
    family: 'helium',
    effort: 'high',
    subagentModel: 'flash',
    label: 'Helium High',
    purpose: 'Features multi-arquivo (3-8 arquivos), algoritmos/parsers, testes unitários/integração, pipelines VWF/ETE, ferramentas CLI/MCP e refactors médios',
    purposeEn: 'Multi-file features (3-8 files), non-trivial algorithms/parsers, unit/integration tests, VWF/ETE pipelines, CLI/MCP tools, and medium refactors',
  },
  {
    index: 2,
    modelId: 'gemini-4-neon-high',
    family: 'neon',
    effort: 'high',
    subagentModel: 'pro',
    label: 'Neon High',
    purpose: 'Sistemas críticos (recomp/Vulkan/GS/SPU2/concorrência/WAL/MVCC/ISO), segurança/arquitetura, causa raiz difícil, fallback de tradução Claude e revisões/estudos profundos (/analise, /watcher, /auditoria, /desempenho)',
    purposeEn: 'Critical systems (recomp/Vulkan/GS/SPU2/concurrency/WAL/MVCC/ISO), security/architecture, hard root-cause debugging, Claude translation fallback, and deep reviews/studies (/analise, /watcher, /auditoria, /desempenho)',
  },
  {
    index: 3,
    modelId: 'gemini-4-carbon-high',
    family: 'carbon',
    effort: 'high',
    subagentModel: 'pro',
    label: 'Carbon High',
    purpose: 'Opt-in estrito via [use-carbon] / pedido literal ou 3ª tentativa após falha explícita em Neon',
    purposeEn: 'Strict opt-in via [use-carbon] / explicit literal request or 3rd attempt after explicit Neon failure',
  },
];

export const TRANSLATION_SONNET = {
  modelId: 'claude-sonnet-5-5-high',
  family: 'sonnet',
  effort: 'high',
  subagentModel: 'pro',
  label: 'Claude Sonnet High (Translation)',
  purpose: 'Tradução literária em lote (Passos 1-3, gametrans, diálogos/cenas e revisão editorial/vozes)',
  purposeEn: 'Batch literary translation (Steps 1-3, gametrans scenes/dialogues, and editorial/voice review)',
};

export const TRANSLATION_OPUS = {
  modelId: 'claude-opus-5-5-high',
  family: 'opus',
  effort: 'high',
  subagentModel: 'pro',
  label: 'Claude Opus High (Translation Master)',
  purpose: 'Bíblia de Localização, Glossário da série/jogo, cenas-chave (abertura/clímax/poemas/trocadilhos) e desempate Passo 4',
  purposeEn: 'Localization Bible, series/game Glossary, key scenes (opening/climax/poetry/puns), and Step 4 tie-breaker',
};

export function isClaudeModelName(modelName) {
  const s = String(modelName || '').toLowerCase();
  return s.includes('opus') || s.includes('sonnet') || s.includes('claude');
}

export const VALID_MODEL_IDS = new Set([
  ...TIERS.map((t) => t.modelId),
  'gemini-helium-low',
  'gemini-helium-xhigh',
  'gemini-4-hydrogen-low',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-high',
  'gemini-4-hydrogen-xhigh',
  'gemini-4-neon-low',
  'gemini-4-neon-medium',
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
  minTier: 0,
  maxTier: 2, // Pareto cap at Neon High; Carbon High (index 3) remains strictly opt-in
  allowCarbonOnExplicitRequest: true,
  allowClaudeForTranslation: true,
  claudeQuotaExhausted: false,
  logDecisions: true,
};

/**
 * Normalizes a persisted tier index, migrating legacy 0..6 configs into the 0..3 Pareto scale:
 * - maxTier: 4 or 5 -> 2 (Neon High), 6 -> 3 (Carbon High)
 * - minTier: > 3 -> 2 (Neon High)
 */
export function normalizeRouterTier(value, fallback, { role = 'max' } = {}) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 6) return fallback;
  if (role === 'min') {
    return n > 3 ? 2 : n;
  }
  if (n === 4 || n === 5) return 2;
  if (n === 6) return 3;
  return n;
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
    const merged = { ...DEFAULT_USER_CONFIG, ...raw };
    merged.minTier = normalizeRouterTier(merged.minTier, DEFAULT_USER_CONFIG.minTier, { role: 'min' });
    merged.maxTier = normalizeRouterTier(merged.maxTier, DEFAULT_USER_CONFIG.maxTier, { role: 'max' });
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
    // Cap log file around ~512 KB using atomic temp rename to prevent parallel truncation races.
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
 * Normalizes a parent/requested model name (display, alias, or internal ID)
 * to our rough subagent tier (`flash_lite`, `flash`, `pro`) for no-op checks.
 */
export function inferSubagentTierFromModelName(modelName) {
  const s = String(modelName || '').toLowerCase();
  if (!s || s === 'inherit' || s === 'auto') return '';
  if (
    s.includes('flash_lite') ||
    s.includes('flash-lite') ||
    s.includes('helium-low') ||
    s.includes('helium_low') ||
    s.includes('hydrogen-low') ||
    s.includes('hydrogen_low')
  ) {
    return 'flash_lite';
  }
  if (s === 'flash' || s.includes('helium') || s.includes('hydrogen')) {
    return 'flash';
  }
  if (s === 'pro' || s.includes('neon') || s.includes('carbon') || s.includes('opus') || s.includes('sonnet') || s.includes('orchestrator')) {
    return 'pro';
  }
  return '';
}

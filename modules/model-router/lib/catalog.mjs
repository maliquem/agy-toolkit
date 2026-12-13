import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Ordered capability tiers calibrated against Antigravity `agy models`
 * and local A/B cost/quality benchmarks.
 */
export const TIERS = [
  {
    index: 0,
    modelId: 'gemini-4-hydrogen-low',
    family: 'hydrogen',
    effort: 'low',
    subagentModel: 'flash_lite',
    label: 'Hydrogen Low',
    purpose: 'Consultas mecânicas, listagens, status, resumo de logs e checagens triviais',
    purposeEn: 'Mechanical lookups, listings, status checks, log summaries, and trivial edits',
  },
  {
    index: 1,
    modelId: 'gemini-4-hydrogen-medium',
    family: 'hydrogen',
    effort: 'medium',
    subagentModel: 'flash',
    label: 'Hydrogen Medium',
    purpose: 'Tarefas focadas (1-3 arquivos), testes unitários, verificação visual de UI, browser e batch scripts',
    purposeEn: 'Focused tasks (1-3 files), unit tests, visual UI checks, browser automation, and batch scripts',
  },
  {
    index: 2,
    modelId: 'gemini-4-hydrogen-high',
    family: 'hydrogen',
    effort: 'high',
    subagentModel: 'flash',
    label: 'Hydrogen High',
    purpose: 'Features multi-arquivo (3-8 arquivos), algoritmos/estruturas não triviais, refactors médios e pipeline VWF/ETE',
    purposeEn: 'Multi-file features (3-8 files), non-trivial algorithms/parsers, medium refactors, and VWF/ETE pipelines',
  },
  {
    index: 3,
    modelId: 'gemini-4-neon-medium',
    family: 'neon',
    effort: 'medium',
    subagentModel: 'pro',
    label: 'Neon Medium',
    purpose: 'Design entre módulos, revisão watcher em diffs médios, Bíblia/Glossário e coordenação assíncrona',
    purposeEn: 'Cross-module design, watcher verification on medium diffs, localization bible/glossary, and async coordination',
  },
  {
    index: 4,
    modelId: 'gemini-4-neon-high',
    family: 'neon',
    effort: 'high',
    subagentModel: 'pro',
    label: 'Neon High',
    purpose: 'Arquitetura crítica, concorrência/WAL/MVCC/recovery, recomp/Vulkan/GS/SPU2/ISO-ECC, análise e segurança',
    purposeEn: 'Critical architecture, concurrency/WAL/MVCC/recovery, recomp/Vulkan/GS/SPU2/ISO-ECC, deep review, and security',
  },
  {
    index: 5,
    modelId: 'gemini-4-neon-xhigh',
    family: 'neon',
    effort: 'xhigh',
    subagentModel: 'pro',
    label: 'Neon XHigh',
    purpose: 'Bugs extremos multi-restrição (dynarec/JIT UB, deadlock sutil, auditoria completa de repositório)',
    purposeEn: 'Extreme multi-constraint bugs (dynarec/JIT UB, subtle deadlocks, full repository audits)',
  },
  {
    index: 6,
    modelId: 'gemini-4-carbon-high',
    family: 'carbon',
    effort: 'high',
    subagentModel: 'pro',
    label: 'Carbon High',
    purpose: 'Escalonamento raro após falha em Neon XHigh ou pedido explícito de prosa literária máxima / arbitragem',
    purposeEn: 'Rare escalation after Neon XHigh failure or explicit request for maximum literary prose / arbitration',
  },
];

export const VALID_MODEL_IDS = new Set([
  ...TIERS.map((t) => t.modelId),
  'gemini-4-hydrogen-xhigh',
  'gemini-4-neon-low',
  'gemini-4-carbon-low',
  'gemini-4-carbon-medium',
  'claude-opus-5-5-low',
  'claude-opus-5-5-medium',
  'claude-opus-5-5-high',
  'claude-sonnet-5-5-low',
  'claude-sonnet-5-5-medium',
  'claude-sonnet-5-5-high',
  'flash_lite',
  'flash',
  'pro',
]);

export const DEFAULT_USER_CONFIG = {
  enabled: true,
  minTier: 0,
  maxTier: 5, // Keep Carbon opt-in unless explicitly escalated/requested
  allowCarbonOnExplicitRequest: true,
  logDecisions: true,
};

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
    if (!Number.isInteger(merged.minTier) || merged.minTier < 0 || merged.minTier > 6) {
      merged.minTier = DEFAULT_USER_CONFIG.minTier;
    }
    if (!Number.isInteger(merged.maxTier) || merged.maxTier < 0 || merged.maxTier > 6) {
      merged.maxTier = DEFAULT_USER_CONFIG.maxTier;
    }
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
  if (s.includes('flash_lite') || s.includes('flash-lite') || s.includes('hydrogen-low') || s.includes('hydrogen_low')) {
    return 'flash_lite';
  }
  if (s === 'flash' || s.includes('hydrogen')) {
    return 'flash';
  }
  if (s === 'pro' || s.includes('neon') || s.includes('carbon') || s.includes('opus') || s.includes('sonnet') || s.includes('orchestrator')) {
    return 'pro';
  }
  return '';
}

import { TIERS, inferSubagentTierFromModelName, loadRouterConfig } from './catalog.mjs';

export function normalizeText(raw) {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

/**
 * Removes large fenced code blocks or raw log dumps before measuring prose
 * length and structural density, while keeping short headers visible.
 */
export function stripLargeCodeOrLogs(raw) {
  return String(raw || '').replace(/```[\s\S]*?```/g, (block) => {
    return block.length > 350 ? '\n[pasted_block]\n' : block;
  });
}

function hasAny(text, patterns) {
  return patterns.some((re) => re.test(text));
}

function countMatches(text, re) {
  const m = text.match(re);
  return m ? m.length : 0;
}

const OPT_OUT_PROMPT_RE = /\[(keep-model|no-route|manual-model)\]/i;
const CARBON_OVERRIDE_RE = /\[(use-carbon|force-carbon)\]|usar?\s+carbon|prosa\s+maxima\s+carbon/i;

// Signals that the user in the parent chat explicitly ordered a fixed-model A/B comparison.
const BENCHMARK_USER_RE =
  /\b(teste\s*a\/?b|comparar?\s+modelos?|rod[ae]r?\s+com\s+(?:o\s+)?(?:modelo\s+)?(?:neon|hydrogen|carbon|flash|pro)|tabela\s+(?:completa\s+)?das\s+\d+\s+sessoes|setar\s+o\s+modelo)\b/;

export function shouldSkipRouting({ prompt, typeName, lastUserInput }) {
  const t = String(typeName || '').toLowerCase();
  if (t === 'image-generator') {
    return { skip: true, reason: 'Subagente image-generator gerencia seu próprio backend' };
  }
  if (OPT_OUT_PROMPT_RE.test(String(prompt || ''))) {
    return { skip: true, reason: 'Marcador explícito [keep-model]/[no-route] no prompt' };
  }
  const normUser = normalizeText(lastUserInput);
  if (normUser && BENCHMARK_USER_RE.test(normUser)) {
    return { skip: true, reason: 'Conversa pai em modo benchmark/modelo explícito da usuária' };
  }
  return { skip: false, reason: '' };
}

/**
 * Classifies task complexity and selects the optimal model+effort tier.
 */
export function classifyTask(input = {}) {
  const cfg = input.config || loadRouterConfig();
  const rawPrompt = String(input.prompt || '');
  const rawRole = String(input.role || '');
  const typeName = String(input.typeName || '').toLowerCase();
  const workspace = String(input.workspace || '').toLowerCase();
  const requestedModel = String(input.requestedModel || '');
  const parentModel = String(input.parentModel || '');
  const kind = String(input.kind || 'session');

  const skipCheck = shouldSkipRouting({
    prompt: rawPrompt,
    typeName,
    lastUserInput: input.lastUserInput,
  });
  if (!cfg.enabled || skipCheck.skip) {
    return {
      skipped: true,
      skipReason: !cfg.enabled ? 'model-router desativado na configuração' : skipCheck.reason,
      tierIndex: null,
      modelId: requestedModel || null,
      subagentModel: inferSubagentTierFromModelName(requestedModel) || null,
      effort: null,
      score: 0,
      reasons: [skipCheck.reason || 'disabled'],
    };
  }

  // Dedicated rule for built-in browser subagent: respects <subagents> instruction
  // ("pass Model 'flash' by default ... never switch models on your own").
  if (typeName === 'browser') {
    const reqNorm = requestedModel.toLowerCase();
    const chosenTier = reqNorm === 'flash_lite' ? TIERS[0] : TIERS[1];
    return {
      skipped: false,
      tierIndex: chosenTier.index,
      modelId: chosenTier.modelId,
      effort: chosenTier.effort,
      subagentModel: chosenTier.subagentModel,
      label: chosenTier.label,
      score: 2,
      reasons: ['Subagente browser segue padrão flash/flash_lite sem escalar para pro'],
    };
  }

  const strippedPrompt = stripLargeCodeOrLogs(rawPrompt);
  const normPrompt = normalizeText(strippedPrompt);
  const normRole = normalizeText(rawRole);
  const combined = `${normRole}\n${normPrompt}`.trim();

  let score = 2; // Baseline ~ Hydrogen Medium
  let floorTier = 0;
  let ceilingTier = 6;
  let hardCeilingTier = 6;
  const reasons = [];

  // 1. Subagent Type & Workspace Context
  const deepAuditOrRootCause = hasAny(combined, [
    /(?:\/analise\b|\b(?:auditoria|ponytail-audit|ponytail-review|pre-?merge\s+review|review\s+(?:do|the)\s+diff|analise\s+(?:de\s+codigo|do\s+diff|profunda|completa|ponytail)|security\s+audit|deadlock|race\s+condition|data\s+race|memory\s+corruption|use-?after-?free|root\s+cause|causa\s+raiz|heisenbug)\b)/,
  ]);
  if (typeName === 'research') {
    score -= 1;
    reasons.push('type=research (somente leitura)');
    if (!deepAuditOrRootCause) {
      hardCeilingTier = Math.min(hardCeilingTier, 2); // Keep routine read-only research on flash/flash_lite
    }
  }
  if (workspace === 'share' || workspace === 'branch') {
    score += 1;
    floorTier = Math.max(floorTier, 1);
    reasons.push(`workspace=${workspace} (escrita isolada/implementação)`);
  }

  // 2. Trivial / Read-only / Mechanical Signals
  const readOnlyLookup = hasAny(combined, [
    /\b(listar|list\s+files|status|resumir|resuma|summarize|summary|grep|ripgrep|buscar|search|encontrar|locate|find\s+where|contar|count|check\s+if|verificar\s+se|checar\s+(?:se|porta)|tail|log\s+output|log\s+de\s+build|build\s+log|ler\s+(?:as\s+)?linhas|extract\s+snippet|extrair\s+trecho|git\s+(?:status|log|branch)|changelog|versao|version)\b/,
  ]);
  const sanitizedForWriteIntent = combined.replace(
    /\b(?:(?:log|erro|falha|saida|output|status|resumo)\s+(?:de\s+|do\s+)?build|build\s+(?:log|output|error|status|failure))\b/g,
    ' ',
  );
  const writeIntent = hasAny(sanitizedForWriteIntent, [
    /\b(?:(?:implement|corrig|refator|otimiz|optimiz|arquitet|architect|revis|audit|migr|integr|reescrev|redesenh)\w*|criar|crie|create|build|construir|fix|debug|review|rewrite|escrever\s+(?:codigo|testes|script)|edit|editar|patch)\b/,
  ]);

  if (readOnlyLookup && !writeIntent) {
    score -= 3;
    ceilingTier = Math.min(ceilingTier, 1); // Never waste Neon/Carbon on pure inspection/log summaries
    hardCeilingTier = Math.min(hardCeilingTier, 1);
    reasons.push('tarefa somente leitura / inspeção / resumo');
  }

  const trivialFix = hasAny(combined, [
    /\b(typo|erro\s+de\s+digitacao|renomear\s+(?:variavel|arquivo|simbolo)|rename\s+(?:variable|file)|formatar|indentacao|comentario|one-?line|uma\s+linha)\b/,
  ]);
  if (trivialFix && !hasAny(combined, [/\b(multi|todos\s+os\s+arquivos|across\s+the)\b/])) {
    score -= 2;
    ceilingTier = Math.min(ceilingTier, 1);
    reasons.push('ajuste mecânico trivial');
  }

  // 3. UI / Image / Screenshot Visual Inspection (Hydrogen Medium/High — never pro)
  const uiVisualCheck = hasAny(combined, [
    /\b(fotografar|screenshot|print\s+da\s+tela|agent-desktop|janela\s+escondida|hidden\s+window|alinhamento|overlapping|sobreposicao|texto\s+cortado|estado\s+vazio|hover\/foco|inspetor\s+(?:visual|telas|de\s+telas|cenas|\d+)|qa\s+visual|visual\s+(?:qa|verifier|check|audit|inspect)|auditor\s+visual|verificador\s+visual|verificacao\s+visual|conferencia\s+visual|telas\s+2d|raw\s+vs\s+composto)\b/,
  ]);
  const codeRewriteIntent = hasAny(combined, [
    /\b(?:(?:implement|refator|reescrev|redesenh)\w*|rewrite|corrig\w*\s+(?:codigo|shader|vulkan|deadlock)|patch\s+c\+\+)\b/,
  ]);
  if (uiVisualCheck && !codeRewriteIntent) {
    floorTier = Math.max(floorTier, 1);
    ceilingTier = Math.min(ceilingTier, 2);
    hardCeilingTier = Math.min(hardCeilingTier, 2);
    reasons.push('verificação/inspeção visual (teto flash)');
  }

  // 4. Standard Feature / Testing / Refactoring Signals
  if (hasAny(combined, [/\b(unit\s+test|teste\s+unitario|integration\s+test|teste\s+de\s+integracao|playwright|smoke\s+test|e2e)\b/])) {
    score += 1;
    floorTier = Math.max(floorTier, 1);
    reasons.push('criação/execução de testes');
  }

  if (hasAny(combined, [/\b(algoritmo|algorithm|parser|tokenizer|binary\s+search|index|cache|pipeline|state\s+machine|webhook|plugin|mcp\s+server|cli\s+tool|ocr|ete\s+textur|outpaint|colab)\b/])) {
    score += 2;
    floorTier = Math.max(floorTier, 2); // Hydrogen High+
    reasons.push('lógica/pipeline não trivial');
  }

  if (hasAny(combined, [/\b(multi-?arquivo|multi-?file|varios\s+arquivos|across\s+modules|refatoracao|refactor|api\s+design|cross-?module|entre\s+modulos)\b/])) {
    score += 2;
    floorTier = Math.max(floorTier, 2);
    reasons.push('escopo multi-arquivo/módulos');
  }

  // 5. High-Criticality Domains -> Floor Neon Medium / Neon High
  const extremeSystems = hasAny(combined, [
    /\b(psxrecomp|ps2recomp|recomp(?:ilacao|iler)?|dynarec|jit|llvm|mips|r3000a?|r5900|vu0|vu1|spu2|vulkan|spir-?v|glsl|hlsl|wgsl|shader|dma\s+channel|interrupt|vram|bin\/cue|lba|edc\/?ecc|ecc\/edc|endianness|unsafe\s+rust|assembly|inline\s+asm)\b/,
    /\b(deadlock|race\s+condition|data\s+race|lock-?free|atomicity|atomic\s+commit|mvcc|wal\b|write-?ahead|crash\s+recovery|crc32|snapshot\s+isolation|compaction|distributed\s+lock|memory\s+corruption|use-?after-?free|segfault|undefined\s+behavior|heisenbug)\b/,
  ]);
  if (extremeSystems) {
    score += 5;
    floorTier = Math.max(floorTier, 4); // Neon High
    reasons.push('domínio crítico (recomp/GPU/concorrência/persistência/segfault)');
  }

  const securityOrArch = hasAny(combined, [
    /\b(security\s+audit|vulnerabilidade|oauth|jwt\b|csrf|xss|sql\s*injection|sqli|privilege\s+escalation|sandbox\s+escape|crypto|criptografia|hmac)\b/,
    /\b(arquitetura|architecture|redesign|redesenh\w*|migrar\s+sistema|system\s+migration|rewrite\s+from\s+scratch|protocol\s+design)\b/,
  ]);
  if (securityOrArch) {
    score += 3;
    floorTier = Math.max(floorTier, 3); // At least Neon Medium (higher with more signals)
    reasons.push('arquitetura ou segurança/criptografia');
  }

  const isoReinsert = hasAny(combined, [/\b(inserir-iso|ponteiro\s+(?:de\s+)?texto|patch\s+(?:xdelta|ppf)|repack\s+iso)\b/]);
  if (isoReinsert && !uiVisualCheck) {
    score += 3;
    floorTier = Math.max(floorTier, 3);
    reasons.push('inserção binária/texto em ISO/recomp');
  } else if (hasAny(combined, [/\b(vwf|clut)\b/]) && !uiVisualCheck) {
    score += 1;
    floorTier = Math.max(floorTier, 2);
    reasons.push('formatação/quantização VWF/CLUT');
  }

  // 6. Workflow Skills & Review Calibration
  if (hasAny(combined, [/\b(auditoria|ponytail-audit|full\s+repo\s+audit|todo\s+o\s+repositorio|whole\s+(?:repo|codebase))\b/])) {
    score += 6;
    floorTier = Math.max(floorTier, 5); // Neon XHigh
    reasons.push('auditoria completa de repositório');
  } else if (hasAny(combined, [/(?:\/analise\b|\b(?:ponytail-review|pre-?merge\s+review|review\s+(?:do|the)\s+diff|analise\s+(?:de\s+codigo|do\s+diff|profunda|completa|ponytail))\b)/])) {
    score += 4;
    floorTier = Math.max(floorTier, 4); // Neon High
    reasons.push('revisão profunda (analise/ponytail-review)');
  } else if (hasAny(combined, [/\b(watcher)\b/])) {
    score += 2;
    floorTier = Math.max(floorTier, 3); // Neon Medium (maps to pro for subagents)
    reasons.push('verificação objetiva watcher');
  }

  if (hasAny(combined, [/\b(desempenho|cpu\/gpu|frametime|profiling|bottleneck|hitches)\b/])) {
    score += 3;
    floorTier = Math.max(floorTier, 4); // Neon High
    reasons.push('estudo/otimização de desempenho');
  }

  // Localization / Editorial Prose
  const proseWork = hasAny(combined, [
    /\b(biblia\s+de\s+localizacao|glossario|revisao\s+de\s+traducao|alto\s+valor\s+de\s+prosa|narrativa|localizacao\s+literaria|consenso\s+de\s+traducao|traduzir\s+dialogos)\b/,
  ]);
  if (proseWork) {
    score += 3;
    floorTier = Math.max(floorTier, 3); // Neon Medium+
    reasons.push('prosa narrativa / localização / glossário');
  }

  // 7. Debugging Root-Cause & Retry Escalation
  if (hasAny(combined, [/\b(root\s+cause|causa\s+raiz|intermitente|intermittent|sem\s+pista|misterio|sutil|subtle\s+bug|edge\s+cases?)\b/])) {
    score += 2;
    floorTier = Math.max(floorTier, 3);
    reasons.push('depuração de causa raiz / edge cases');
  }

  const retryEscalation = hasAny(combined, [
    /\b(falhou\s+novamente|segunda\s+tentativa|retry|continua\s+(?:falhando|quebrado)|nao\s+funcionou|neon\s+falhou|escalar)\b/,
  ]);
  if (retryEscalation) {
    score += 2;
    floorTier = Math.max(floorTier, 4);
    reasons.push('escalonamento após falha anterior');
  }

  // 8. Constraint & Acceptance Criteria Density
  const reqBullets = countMatches(normPrompt, /^\s*(?:\d+\.|[-*]\s+\[[ x]\])/gm);
  const wordCount = strippedPrompt.trim() ? strippedPrompt.trim().split(/\s+/).length : 0;
  if (reqBullets >= 5 || wordCount >= 180) {
    score += 2;
    floorTier = Math.max(floorTier, 2);
    reasons.push(`alta densidade de requisitos (${reqBullets} itens, ${wordCount} palavras)`);
  } else if (reqBullets >= 2 || wordCount >= 65) {
    score += 1;
    reasons.push(`escopo detalhado (${wordCount} palavras)`);
  }

  // 9. Explicit Carbon Override/Escalation Gate
  let maxAllowed = cfg.maxTier ?? 5;
  if (cfg.allowCarbonOnExplicitRequest && CARBON_OVERRIDE_RE.test(normPrompt)) {
    maxAllowed = 6;
    floorTier = 6;
    reasons.push('pedido explícito de Carbon');
  } else if (retryEscalation && hasAny(combined, [/\b(neon\s+(?:x?high\s+)?falhou|tentativa\s+3)\b/])) {
    maxAllowed = 6;
    floorTier = Math.max(floorTier, 6);
    reasons.push('escalonamento para Carbon após falha em Neon');
  }

  // Map aggregate score -> tier index cleanly
  let rawTier;
  if (score <= 0) rawTier = 0; // Hydrogen Low
  else if (score <= 2) rawTier = 1; // Hydrogen Medium
  else if (score <= 6) rawTier = 2; // Hydrogen High
  else if (score <= 8) rawTier = 3; // Neon Medium
  else if (score <= 11) rawTier = 4; // Neon High
  else rawTier = 5; // Neon XHigh (unless Carbon gate explicitly opened above)

  const minAllowed = Math.max(0, Math.min(6, cfg.minTier ?? 0));
  ceilingTier = Math.min(ceilingTier, hardCeilingTier, maxAllowed);
  const effectiveFloor = Math.min(floorTier, hardCeilingTier, maxAllowed);
  const clampedTier = Math.max(minAllowed, effectiveFloor, Math.min(ceilingTier, rawTier));
  const chosen = TIERS[clampedTier] || TIERS[1];

  // Determine whether a caller override differs from what would actually run.
  let effectiveRequestedSubagent = '';
  if (kind === 'subagent') {
    const reqLower = requestedModel.toLowerCase();
    if (!reqLower || reqLower === 'inherit') {
      effectiveRequestedSubagent = inferSubagentTierFromModelName(parentModel);
    } else {
      effectiveRequestedSubagent = inferSubagentTierFromModelName(reqLower) || reqLower;
    }
  }

  return {
    skipped: false,
    tierIndex: chosen.index,
    modelId: chosen.modelId,
    family: chosen.family,
    effort: chosen.effort,
    subagentModel: chosen.subagentModel,
    label: chosen.label,
    score,
    floorTier,
    ceilingTier,
    effectiveRequestedSubagent,
    reasons: reasons.length ? reasons : ['escopo padrão equilibrado'],
  };
}

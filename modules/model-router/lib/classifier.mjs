import { TIERS, inferSubagentTierFromModelName, loadRouterConfig } from './catalog.mjs';
import { resolveLanguage } from '../../shared/settings.mjs';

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
const CARBON_OVERRIDE_RE =
  /\[(use-carbon|force-carbon)\]|(?:usar?|use|force)\s+carbon|(?:prosa\s+maxima|maximum\s+(?:literary\s+)?prose)\s+carbon/i;

// Signals that the user in the parent chat explicitly ordered a fixed-model A/B comparison.
const BENCHMARK_USER_RE =
  /\b(teste\s*a\/?b|a\/?b\s+test|comparar?\s+modelos?|compare\s+models?|model\s+(?:comparison|benchmark)|benchmark\s+models?|rod[ae]r?\s+com\s+(?:o\s+)?(?:modelo\s+)?(?:neon|hydrogen|carbon|flash|pro)|run\s+with\s+(?:the\s+)?(?:model\s+)?(?:neon|hydrogen|carbon|flash|pro)|tabela\s+(?:completa\s+)?das\s+\d+\s+sessoes|setar\s+o\s+modelo|set\s+the\s+model)\b/;

function msg(lang, pt, en) {
  return lang === 'en' ? en : pt;
}

export function shouldSkipRouting({ prompt, typeName, lastUserInput, lang = resolveLanguage() }) {
  const t = String(typeName || '').toLowerCase();
  if (t === 'image-generator') {
    return {
      skip: true,
      reason: msg(lang, 'Subagente image-generator gerencia seu próprio backend', 'image-generator manages its own backend'),
    };
  }
  if (OPT_OUT_PROMPT_RE.test(String(prompt || ''))) {
    return {
      skip: true,
      reason: msg(lang, 'Marcador explícito [keep-model]/[no-route] no prompt', 'Explicit [keep-model]/[no-route] tag in prompt'),
    };
  }
  const normUser = normalizeText(lastUserInput);
  if (normUser && BENCHMARK_USER_RE.test(normUser)) {
    return {
      skip: true,
      reason: msg(
        lang,
        'Conversa pai em modo benchmark/modelo explícito da usuária',
        'Parent session in explicit model / A/B benchmark mode',
      ),
    };
  }
  return { skip: false, reason: '' };
}

/**
 * Classifies task complexity and selects the optimal model+effort tier.
 */
export function classifyTask(input = {}) {
  const cfg = input.config || loadRouterConfig();
  const lang = input.lang || resolveLanguage();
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
    lang,
  });
  if (!cfg.enabled || skipCheck.skip) {
    return {
      skipped: true,
      skipReason: !cfg.enabled
        ? msg(lang, 'model-router desativado na configuração', 'model-router disabled in config')
        : skipCheck.reason,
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
      reasons: [
        msg(
          lang,
          'Subagente browser segue padrão flash/flash_lite sem escalar para pro',
          'Browser subagent follows flash/flash_lite default without escalating to pro',
        ),
      ],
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

  // Pre-compute cross-cutting signals used by research / read-only / visual caps
  const workflowReviewOrPerf = hasAny(combined, [
    /(?:\/(?:analise|auditoria|watcher|desempenho)\b|\b(?:auditoria|ponytail-audit|ponytail-review|pre-?merge\s+review|post-?commit\s+review|clean\s+code\s+reviewer|revisao\s+(?:pos-?commit|pre-?merge|do\s+diff)|code\s+review\s+(?:of\s+)?(?:the\s+)?diff|review\s+(?:do|the)\s+diff|deep\s+(?:code\s+)?(?:review|audit)|analise\s+(?:de\s+codigo|do\s+diff|profunda|completa|ponytail)|watcher|objective\s+(?:task\s+)?watcher|politica\s+do\s+watcher|desempenho|estudo\s+de\s+desempenho|conta\s+do\s+atraso|ficha\s+de\s+ataque|performance\s+(?:study|profiling|optimization|analysis))\b)/,
  ]);
  const deepAuditOrRootCause =
    workflowReviewOrPerf ||
    hasAny(combined, [
      /\b(?:frametime|frame\s*pacing|profiling|bottleneck|hitches|security\s+audit|deadlock|race\s+condition|data\s+race|memory\s+corruption|use-?after-?free|undefined\s+behavior|segfault|root\s+cause|causa\s+raiz|heisenbug)\b/,
    ]);

  const readOnlyLookup = hasAny(combined, [
    /\b(listar|list\s+(?:all\s+)?files|show\s+(?:status|logs?|files?)|status|resumir|resuma|summarize|summary|grep|ripgrep|buscar|search|encontrar|locate|find\s+where|contar|count|check\s+if|verificar\s+se|checar\s+(?:se|porta)|tail|log\s+output|log\s+de\s+build|build\s+log|inspect\s+logs?|ler\s+(?:as\s+)?linhas|read\s+(?:the\s+)?lines|extract\s+snippet|extrair\s+trecho|git\s+(?:status|log|branch)|changelog|versao|version)\b/,
  ]);
  const sanitizedForWriteIntent = combined.replace(
    /\b(?:(?:log|erro|falha|saida|output|status|resumo)\s+(?:de\s+|do\s+)?build|build\s+(?:log|output|error|status|failure))\b/g,
    ' ',
  );
  const writeIntent = hasAny(sanitizedForWriteIntent, [
    /\b(?:(?:implement|corrig|refator|otimiz|optimiz|arquitet|architect|revis|audit|migr|integr|reescrev|redesenh)\w*|criar|crie|create|build|construir|fix|debug|review|rewrite|escrever\s+(?:codigo|testes|script)|write\s+(?:code|tests?|script)|edit|editar|patch)\b/,
  ]);

  const uiVisualCheck = hasAny(combined, [
    /\b(fotografar|take\s+screenshots?|screenshots?|print\s+da\s+tela|agent-desktop|janela\s+escondida|hidden\s+window|alinhamento|check\s+alignment|overlapping|sobreposicao|texto\s+cortado|clipped\s+text|cut-?off\s+text|estado\s+vazio|empty\s+state|hover\/foco|hover\/focus|inspetor\s+(?:visual|telas|de\s+telas|cenas|\d+)|qa\s+visual|visual\s+(?:qa|verifier|check|audit|inspect(?:ion)?|verification|review)|auditor\s+visual|verificador\s+visual|verificacao\s+visual|conferencia\s+visual|telas\s+2d|2d\s+screens?|raw\s+vs\s+composto)\b/,
  ]);
  const codeRewriteIntent = hasAny(combined, [
    /\b(?:(?:implement|refator|reescrev|redesenh)\w*|rewrite|corrig\w*\s+(?:codigo|shader|vulkan|deadlock)|fix\s+(?:code|shader|vulkan|deadlock)|patch\s+c\+\+)\b/,
  ]);

  const extremeSystems = hasAny(combined, [
    /\b(psxrecomp|ps2recomp|recomp(?:ilacao|iler)?|dynarec|jit|llvm|mips|r3000a?|r5900|vu0|vu1|spu2|vulkan|spir-?v|glsl|hlsl|wgsl|shader|dma\s+channel|interrupt|vram|bin\/cue|lba|edc\/?ecc|ecc\/edc|endianness|unsafe\s+rust|assembly|inline\s+asm)\b/,
    /\b(deadlock|race\s+condition|data\s+race|lock-?free|atomicity|atomic\s+commit|mvcc|wal\b|write-?ahead|crash\s+recovery|crc32|snapshot\s+isolation|compaction|distributed\s+lock|memory\s+corruption|use-?after-?free|segfault|undefined\s+behavior|heisenbug)\b/,
  ]);

  const explicitFlashRequest =
    /^(?:flash|flash_lite|flash-lite)$/i.test(requestedModel.trim()) || /hydrogen/i.test(requestedModel);

  // 1. Subagent Type & Workspace Context
  if (typeName === 'research') {
    score -= 1;
    reasons.push(msg(lang, 'type=research (somente leitura)', 'type=research (read-only)'));
    const criticalSystemsResearch = extremeSystems && !readOnlyLookup && !uiVisualCheck && !explicitFlashRequest;
    if (!deepAuditOrRootCause && !criticalSystemsResearch) {
      hardCeilingTier = Math.min(hardCeilingTier, 2); // Keep routine read-only research on flash/flash_lite
    }
  }
  if (workspace === 'share' || workspace === 'branch') {
    score += 1;
    floorTier = Math.max(floorTier, 1);
    reasons.push(
      msg(
        lang,
        `workspace=${workspace} (escrita isolada/implementação)`,
        `workspace=${workspace} (isolated implementation)`,
      ),
    );
  }

  // 2. Trivial / Read-only / Mechanical Signals
  if (readOnlyLookup && !writeIntent && !deepAuditOrRootCause) {
    score -= 3;
    ceilingTier = Math.min(ceilingTier, 1); // Never waste Neon/Carbon on pure inspection/log summaries
    hardCeilingTier = Math.min(hardCeilingTier, 1);
    reasons.push(msg(lang, 'tarefa somente leitura / inspeção / resumo', 'read-only / lookup / summary task'));
  }

  const trivialFix = hasAny(combined, [
    /\b(typo|spelling|erro\s+de\s+digitacao|renomear\s+(?:variavel|arquivo|simbolo)|rename\s+(?:variable|file|symbol)|formatar|formatting|indentacao|indentation|whitespace|comentario|comment\s+only|one-?line|uma\s+linha)\b/,
  ]);
  if (trivialFix && !hasAny(combined, [/\b(multi|todos\s+os\s+arquivos|across\s+the)\b/])) {
    score -= 2;
    ceilingTier = Math.min(ceilingTier, 1);
    reasons.push(msg(lang, 'ajuste mecânico trivial', 'trivial mechanical fix'));
  }

  // 3. UI / Image / Screenshot Visual Inspection (Hydrogen Medium/High — never pro)
  // Review/watcher briefs that merely mention checking visual QA evidence must NOT be capped at flash.
  if (uiVisualCheck && !codeRewriteIntent && !workflowReviewOrPerf) {
    floorTier = Math.max(floorTier, 1);
    ceilingTier = Math.min(ceilingTier, 2);
    hardCeilingTier = Math.min(hardCeilingTier, 2);
    reasons.push(msg(lang, 'verificação/inspeção visual (teto flash)', 'visual inspection / UI QA (flash cap)'));
  }

  // 4. Standard Feature / Testing / Refactoring Signals
  if (hasAny(combined, [/\b(unit\s+tests?|teste\s+unitario|integration\s+tests?|teste\s+de\s+integracao|playwright|smoke\s+test|e2e)\b/])) {
    score += 1;
    floorTier = Math.max(floorTier, 1);
    reasons.push(msg(lang, 'criação/execução de testes', 'test authoring / execution'));
  }

  if (hasAny(combined, [/\b(algoritmo|algorithm|parser|tokenizer|binary\s+search|index|cache|pipeline|state\s+machine|webhook|plugin|mcp\s+server|cli\s+tool|ocr|ete\s+textur|outpaint|colab)\b/])) {
    score += 2;
    floorTier = Math.max(floorTier, 2); // Hydrogen High+
    reasons.push(msg(lang, 'lógica/pipeline não trivial', 'non-trivial logic / pipeline'));
  }

  if (hasAny(combined, [/\b(multi-?arquivo|multi-?file|varios\s+arquivos|multiple\s+files|across\s+modules|refatoracao|refactor|api\s+design|cross-?module|entre\s+modulos)\b/])) {
    score += 2;
    floorTier = Math.max(floorTier, 2);
    reasons.push(msg(lang, 'escopo multi-arquivo/módulos', 'multi-file / cross-module scope'));
  }

  // 5. High-Criticality Domains -> Floor Neon Medium / Neon High
  if (extremeSystems) {
    score += 5;
    floorTier = Math.max(floorTier, 4); // Neon High
    reasons.push(
      msg(
        lang,
        'domínio crítico (recomp/GPU/concorrência/persistência/segfault)',
        'critical systems domain (recomp/GPU/concurrency/storage/UB)',
      ),
    );
  }

  const securityOrArch = hasAny(combined, [
    /\b(security\s+audit|vulnerabilidade|vulnerability|oauth|jwt\b|csrf|xss|sql\s*injection|sqli|privilege\s+escalation|sandbox\s+escape|crypto|criptografia|cryptography|hmac)\b/,
    /\b(arquitetura|architecture|redesign|redesenh\w*|migrar\s+sistema|system\s+migration|rewrite\s+from\s+scratch|protocol\s+design)\b/,
  ]);
  if (securityOrArch) {
    score += 3;
    floorTier = Math.max(floorTier, 3); // At least Neon Medium (higher with more signals)
    reasons.push(msg(lang, 'arquitetura ou segurança/criptografia', 'architecture or security/cryptography'));
  }

  const isoReinsert = hasAny(combined, [
    /\b(inserir-iso|ponteiro\s+(?:de\s+)?texto|text\s+pointers?|pointer\s+table|patch\s+(?:xdelta|ppf)|repack\s+iso|iso\s+reinsertion|reinsert\s+(?:text|translation))\b/,
  ]);
  if (isoReinsert && !uiVisualCheck) {
    score += 3;
    floorTier = Math.max(floorTier, 3);
    reasons.push(msg(lang, 'inserção binária/texto em ISO/recomp', 'binary/text reinsertion in ISO/recomp'));
  } else if (hasAny(combined, [/\b(vwf|clut)\b/]) && !uiVisualCheck) {
    score += 1;
    floorTier = Math.max(floorTier, 2);
    reasons.push(msg(lang, 'formatação/quantização VWF/CLUT', 'VWF/CLUT layout or quantization'));
  }

  // 6. Workflow Skills & Review Calibration
  if (hasAny(combined, [/\b(auditoria|ponytail-audit|full\s+repo(?:sitory)?\s+audit|todo\s+o\s+repositorio|whole\s+(?:repo|codebase)|entire\s+codebase\s+audit)\b/])) {
    score += 6;
    floorTier = Math.max(floorTier, 5); // Neon XHigh
    reasons.push(msg(lang, 'auditoria completa de repositório', 'full repository audit'));
  } else if (hasAny(combined, [/(?:\/analise\b|\b(?:ponytail-review|pre-?merge\s+review|post-?commit\s+review|clean\s+code\s+reviewer|revisao\s+(?:pos-?commit|pre-?merge|do\s+diff)|code\s+review\s+(?:of\s+)?(?:the\s+)?diff|review\s+(?:do|the)\s+diff|deep\s+(?:code\s+)?review|analise\s+(?:de\s+codigo|do\s+diff|profunda|completa|ponytail))\b)/])) {
    score += 4;
    floorTier = Math.max(floorTier, 4); // Neon High
    reasons.push(msg(lang, 'revisão profunda (analise/ponytail-review)', 'deep pre-merge review'));
  } else if (hasAny(combined, [/(?:\/watcher\b|\b(?:watcher|objective\s+(?:task\s+)?watcher)\b)/])) {
    score += 2;
    floorTier = Math.max(floorTier, 3); // Neon Medium (maps to pro for subagents)
    reasons.push(msg(lang, 'verificação objetiva watcher', 'objective watcher verification'));
  }

  if (hasAny(combined, [/(?:\/desempenho\b|\b(?:desempenho|estudo\s+de\s+desempenho|conta\s+do\s+atraso|ficha\s+de\s+ataque|performance\s+(?:study|profiling|optimization|analysis)|cpu\/gpu|frametime|frame\s*pacing|profiling|bottleneck|hitches)\b)/])) {
    score += 3;
    floorTier = Math.max(floorTier, 4); // Neon High
    reasons.push(msg(lang, 'estudo/otimização de desempenho', 'performance study / optimization'));
  }

  // Localization / Editorial Prose
  const proseWork = hasAny(combined, [
    /\b(biblia\s+de\s+localizacao|localization\s+bible|glossario|glossary|revisao\s+de\s+traducao|translation\s+review|alto\s+valor\s+de\s+prosa|high\s+prose|narrativa|narrative\s+prose|localizacao\s+literaria|literary\s+localization|editorial\s+review|consenso\s+de\s+traducao|traduzir\s+dialogos|translate\s+dialog(?:ue)?s?)\b/,
  ]);
  if (proseWork) {
    score += 3;
    floorTier = Math.max(floorTier, 3); // Neon Medium+
    reasons.push(msg(lang, 'prosa narrativa / localização / glossário', 'narrative prose / localization / glossary'));
  }

  // 7. Debugging Root-Cause & Retry Escalation
  if (hasAny(combined, [/\b(root\s+cause|causa\s+raiz|intermitente|intermittent|sem\s+pista|misterio|sutil|subtle\s+bug|edge\s+cases?)\b/])) {
    score += 2;
    floorTier = Math.max(floorTier, 3);
    reasons.push(msg(lang, 'depuração de causa raiz / edge cases', 'root-cause / edge-case debugging'));
  }

  const retryEscalation = hasAny(combined, [
    /\b(falhou\s+novamente|failed\s+again|segunda\s+tentativa|second\s+attempt|retry|continua\s+(?:falhando|quebrado)|still\s+(?:failing|broken)|nao\s+funcionou|didn'?t\s+work|did\s+not\s+work|neon\s+falhou|neon\s+failed|escalar|escalat(?:e|ion))\b/,
  ]);
  if (retryEscalation) {
    score += 2;
    floorTier = Math.max(floorTier, 4);
    reasons.push(msg(lang, 'escalonamento após falha anterior', 'escalation after previous failure'));
  }

  // 8. Constraint & Acceptance Criteria Density
  const reqBullets = countMatches(normPrompt, /^\s*(?:\d+\.|[-*]\s+\[[ x]\])/gm);
  const wordCount = strippedPrompt.trim() ? strippedPrompt.trim().split(/\s+/).length : 0;
  if (reqBullets >= 5 || wordCount >= 180) {
    score += 2;
    floorTier = Math.max(floorTier, 2);
    reasons.push(
      msg(
        lang,
        `alta densidade de requisitos (${reqBullets} itens, ${wordCount} palavras)`,
        `high requirement density (${reqBullets} items, ${wordCount} words)`,
      ),
    );
  } else if (reqBullets >= 2 || wordCount >= 65) {
    score += 1;
    reasons.push(msg(lang, `escopo detalhado (${wordCount} palavras)`, `detailed scope (${wordCount} words)`));
  }

  // 9. Explicit Carbon Override/Escalation Gate
  let maxAllowed = cfg.maxTier ?? 5;
  if (cfg.allowCarbonOnExplicitRequest && CARBON_OVERRIDE_RE.test(normPrompt)) {
    maxAllowed = 6;
    floorTier = 6;
    reasons.push(msg(lang, 'pedido explícito de Carbon', 'explicit Carbon request'));
  } else if (
    retryEscalation &&
    hasAny(combined, [/\b(neon\s+(?:x?high\s+)?(?:falhou|failed)|tentativa\s+3|attempt\s+3|third\s+attempt)\b/])
  ) {
    maxAllowed = 6;
    floorTier = Math.max(floorTier, 6);
    reasons.push(msg(lang, 'escalonamento para Carbon após falha em Neon', 'escalated to Carbon after Neon failure'));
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
    reasons: reasons.length ? reasons : [msg(lang, 'escopo padrão equilibrado', 'balanced default scope')],
  };
}

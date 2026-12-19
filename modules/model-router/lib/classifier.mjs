import {
  TIERS,
  TRANSLATION_BIBLE,
  TRANSLATION_GENERAL,
  TRANSLATION_KEY_SCENE,
  TRANSLATION_OPUS,
  TRANSLATION_SONNET,
  inferSubagentTierFromModelName,
  isCarbonOrOrchestratorModelName,
  isClaudeModelName,
  loadRouterConfig,
  normalizeRouterTier,
  resolveParentModelMeta,
} from './catalog.mjs';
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
const CLAUDE_OPT_IN_RE = /\[(use-claude|force-claude)\]/i;
const CARBON_OVERRIDE_RE =
  /\[(use-carbon|force-carbon)\]|(?:usar?|use|force)\s+carbon|(?:prosa\s+maxima|maximum\s+(?:literary\s+)?prose)\s+carbon/i;

// Signals that the user in the parent chat explicitly ordered a fixed-model A/B comparison.
const BENCHMARK_USER_RE =
  /\b(teste\s*a\/?b|a\/?b\s+test|comparar?\s+modelos?|compare\s+models?|model\s+(?:comparison|benchmark)|benchmark\s+(?:de\s+)?modelos?|benchmark\s+models?)\b/;

function msg(lang, pt, en) {
  return lang === 'en' ? en : pt;
}

function inferEffectiveRequestedSubagent(kind, requestedModel, parentModel) {
  if (kind !== 'subagent') return '';
  const reqLower = String(requestedModel || '').toLowerCase();
  if (!reqLower || reqLower === 'inherit') {
    return inferSubagentTierFromModelName(parentModel);
  }
  return inferSubagentTierFromModelName(reqLower) || reqLower;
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
 * Classifies task complexity and selects the optimal model+effort tier:
 * - Engineering Pareto 4: Helium Medium -> Hydrogen High -> Helium XHigh -> Neon XHigh (+ gated Carbon High)
 * - Literary Translation 3: Helium High (general ~88%) -> Neon High (key scenes/poetry/puns/cross-scene/Step 4) -> Carbon High (Bible/Glossary)
 * - Deterministic agy-vision QA -> Helium Medium (flash)
 * - Carbon / Orchestrator parent guard: /analise never inherits Carbon (routes to Helium XHigh, or Neon XHigh on critical systems)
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
      isTranslation: false,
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

  // Dedicated rule for built-in browser subagent: always uses TIERS[0] (Helium Medium / flash).
  if (typeName === 'browser') {
    const chosenTier = TIERS[0];
    return {
      skipped: false,
      isTranslation: false,
      tierIndex: chosenTier.index,
      modelId: chosenTier.modelId,
      family: chosenTier.family,
      effort: chosenTier.effort,
      subagentModel: chosenTier.subagentModel,
      label: chosenTier.label,
      score: 0,
      reasons: [
        msg(
          lang,
          'Subagente browser segue padrão flash (Helium Medium) sem escalar para pro',
          'Browser subagent follows flash (Helium Medium) default without escalating to pro',
        ),
      ],
    };
  }

  const strippedPrompt = stripLargeCodeOrLogs(rawPrompt);
  const normPrompt = normalizeText(strippedPrompt);
  const normRole = normalizeText(rawRole);
  const combined = `${normRole}\n${normPrompt}`.trim();
  const claudeFallbackTag = /\[(no-claude|claude-quota-fallback)\]/i.test(rawPrompt);
  const claudeBlocked = cfg.allowClaudeForTranslation === false || Boolean(cfg.claudeQuotaExhausted) || claudeFallbackTag;

  const extremeSystems = hasAny(combined, [
    /\b(psxrecomp|ps2recomp|recomp(?:ilacao|iler)?|dynarec|jit|llvm|mips|r3000a?|r5900|vu0|vu1|spu2|vulkan|spir-?v|glsl|hlsl|wgsl|shader|dma\s+channel|interrupt|vram|bin\/cue|lba|edc\/?ecc|ecc\/edc|endianness|unsafe\s+rust|assembly|inline\s+asm)\b/,
    /\b(deadlocks?|race\s+conditions?|data\s+races?|lock-?free|atomicity|atomic\s+commit|mvcc|wal\b|write-?ahead|crash\s+recovery|crc32|snapshot\s+isolation|compaction|distributed\s+lock|memory\s+corruption|use-?after-?free|segfaults?|undefined\s+behavior|heisenbugs?)\b/,
  ]);
  const securityCrypto = hasAny(combined, [
    /\b(security\s+audit|vulnerabilidade|vulnerability|oauth|jwt\b|csrf|xss|sql\s*injection|sqli|privilege\s+escalation|sandbox\s+escape|crypto|criptografia|cryptography|hmac)\b/,
  ]);

  const isAnaliseReview = hasAny(combined, [
    /(?:(?<![/\w.\\-])\/analise(?![/\w.-])|\b(?:ponytail-review|pre-?merge\s+review|post-?commit\s+review|post-?session\s+review|worktree\s+review|clean\s+code\s+reviewer|revisao\s+(?:pos-?sessao|pos-?commit|pre-?merge)|analise\s+ponytail)\b)/,
  ]);

  if (isAnaliseReview && (kind === 'subagent' || kind === 'swarm')) {
    const parentMeta = resolveParentModelMeta(parentModel);
    const effectiveRequestedSubagent = inferEffectiveRequestedSubagent(kind, requestedModel, parentModel);

    // 1. Carbon / Orchestrator parent guard: NEVER inherit Carbon (4.0x) into /analise diff reviewers!
    if (parentMeta?.isCarbonOrOrchestrator || isCarbonOrOrchestratorModelName(parentModel)) {
      const criticalAnalise = extremeSystems || securityCrypto;
      const target = criticalAnalise ? TIERS[3] : TIERS[2]; // Neon XHigh for critical systems, else Helium XHigh
      return {
        skipped: false,
        isTranslation: false,
        tierIndex: target.index,
        modelId: target.modelId,
        family: target.family,
        effort: target.effort,
        subagentModel: target.subagentModel,
        label: target.label,
        score: criticalAnalise ? 10 : 8,
        floorTier: target.index,
        ceilingTier: target.index,
        effectiveRequestedSubagent,
        reasons: [
          criticalAnalise
            ? msg(
                lang,
                '/analise crítico sob Orquestrador/Carbon → Neon XHigh (evita herdar cota Carbon)',
                'Critical /analise under Orchestrator/Carbon → Neon XHigh (prevents inheriting Carbon quota)',
              )
            : msg(
                lang,
                '/analise padrão sob Orquestrador/Carbon → Helium XHigh (evita herdar cota Carbon)',
                'Standard /analise under Orchestrator/Carbon → Helium XHigh (prevents inheriting Carbon quota)',
              ),
        ],
      };
    }

    // 2. Claude parent with exhausted/disabled quota -> fall back to Helium XHigh / Neon XHigh
    if (parentMeta?.isClaude && claudeBlocked) {
      const fallback = extremeSystems || securityCrypto ? TIERS[3] : TIERS[2];
      return {
        skipped: false,
        isTranslation: false,
        tierIndex: fallback.index,
        modelId: fallback.modelId,
        family: fallback.family,
        effort: fallback.effort,
        subagentModel: fallback.subagentModel,
        label: fallback.label,
        score: 9,
        floorTier: fallback.index,
        ceilingTier: fallback.index,
        effectiveRequestedSubagent,
        reasons: [
          msg(
            lang,
            `/analise em sessão Claude com cota esgotada → fallback ${fallback.label}`,
            `/analise inside Claude session with exhausted quota → ${fallback.label} fallback`,
          ),
        ],
      };
    }

    // 3. Worker / Executor parent (Hydrogen High, Helium High/XHigh, Neon High/XHigh, or active Claude): inherit exact worker tier
    if (kind === 'subagent') {
      return {
        skipped: false,
        isTranslation: false,
        tierIndex: parentMeta?.tierIndex ?? null,
        modelId: parentMeta ? parentMeta.modelId : 'gemini-helium-xhigh',
        family: parentMeta ? parentMeta.family : 'helium',
        effort: parentMeta ? parentMeta.effort : 'xhigh',
        subagentModel: 'inherit',
        label: parentMeta ? `${parentMeta.label} (inherit)` : 'Same as Master (inherit)',
        score: 0,
        effectiveRequestedSubagent,
        reasons: [
          msg(
            lang,
            '/analise herda o mesmo modelo e esforço da sessão executora (Model="inherit")',
            '/analise inherits the exact model and effort of the worker session (Model="inherit")',
          ),
        ],
      };
    }

    if (parentMeta) {
      return {
        skipped: false,
        isTranslation: false,
        tierIndex: parentMeta.tierIndex ?? null,
        modelId: parentMeta.modelId,
        family: parentMeta.family,
        effort: parentMeta.effort,
        subagentModel: 'inherit',
        label: `${parentMeta.label} (inherit)`,
        score: 0,
        effectiveRequestedSubagent,
        reasons: [
          msg(
            lang,
            '/analise no swarm acompanha o mesmo modelo e esforço da sessão executora',
            '/analise swarm worker matches the worker session model and effort',
          ),
        ],
      };
    }
  }

  let score = 0; // Baseline -> Helium Medium (TIERS[0])
  let floorTier = 0;
  let ceilingTier = 4;
  let hardCeilingTier = 4;
  const reasons = [];

  const workflowReviewOrPerf =
    isAnaliseReview ||
    hasAny(combined, [
      /(?:\/(?:auditoria|watcher|desempenho)\b|\b(?:auditoria|ponytail-audit|full\s+repo(?:sitory)?\s+audit|watcher|objective\s+(?:task\s+)?watcher|politica\s+do\s+watcher|desempenho|estudo\s+de\s+desempenho|conta\s+do\s+atraso|ficha\s+de\s+ataque|performance\s+(?:study|profiling|optimization|analysis))\b)/,
    ]);
  const archOrRedesign = hasAny(combined, [
    /\b(arquitetura|architecture|redesign|redesenh\w*|migrar\s+sistema|system\s+migration|rewrite\s+from\s+scratch|protocol\s+design)\b/,
  ]);
  const deepAuditOrRootCause =
    workflowReviewOrPerf ||
    securityCrypto ||
    hasAny(combined, [
      /\b(?:frametime|frame\s*pacing|profiling|bottleneck|hitches|security\s+audit|deadlocks?|race\s+conditions?|data\s+races?|memory\s+corruption|use-?after-?free|undefined\s+behavior|segfaults?|root\s+cause|causa\s+raiz|heisenbugs?)\b/,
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

  const codeRewriteIntent = hasAny(combined, [
    /\b(?:(?:implement|refator|reescrev|redesenh)\w*|rewrite|corrig\w*\s+(?:codigo|shader|vulkan|deadlock|crate|rust|c\+\+)|fix\s+(?:code|shader|vulkan|deadlock|crate|rust|c\+\+)|patch\s+c\+\+)\b/,
  ]);
  const codeBuildOrRefactorIntent = hasAny(combined, [
    /\b(?:(?:implement|refator|redesenh)\w*|corrig\w*\s+(?:codigo|shader|vulkan|deadlock)|fix\s+(?:code|shader|vulkan|deadlock)|patch\s+c\+\+)\b/,
    /\b(?:reescrev\w*|rewrite)\s+(?:o\s+|a\s+|os\s+|as\s+|the\s+|this\s+)?(?:codigo|code|script|funcao|function|metodo|method|classe|class|modulo|module|hook|parser|codec|pipeline|shader|engine|sistema|system|arquitetura|architecture|teste|tests?)\b/,
  ]);
  const hasCodeFileSignal = hasAny(combined, [
    /\b[\w-]+\.(?:cpp|cc|cxx|c|h|hpp|hh|rs|py|mjs|cjs|js|ts|tsx|jsx|ps1|sh|bat|cmake|glsl|hlsl|wgsl|spv|asm)\b/,
    /\b(?:saf_codec|msg_codec|dat_codec|l10n_hook|font_hook|vwf_hook)\b/,
  ]);
  const agyVisionCodeEdit =
    codeRewriteIntent ||
    codeBuildOrRefactorIntent ||
    hasCodeFileSignal ||
    hasAny(combined, [
      /\b(?:cargo|rustc|cmake|ninja|pytest|node\s+--test|npm\s+test|unit\s+tests?|testes?\s+unitarios?|corrig\w*\s+(?:o\s+|os\s+)?bugs?|fix\s+(?:the\s+)?bugs?)\b/,
    ]);
  const agyVisionQa =
    !agyVisionCodeEdit &&
    hasAny(combined, [
      /\b(?:av_check_dump|av_check_l10n|av_plan_l10n|av_ocr_status|av_run_scene|av_run_batch|av_suite_status|av_diff_golden|av_promote_golden|av_build_gallery|insert_qa_vision)\b/,
      /(?:--qa-dump|\b(?:qa|dumps?|l10n|golden|cenas?|scenes?)\b[\s\S]{0,40}\bagy-vision\b|\bagy-vision\b[\s\S]{0,40}\b(?:qa|dumps?|l10n|golden|ocr))\b/,
    ]);

  const uiVisualCheck =
    agyVisionQa ||
    hasAny(combined, [
      /\b(fotografar|take\s+screenshots?|screenshots?|print\s+da\s+tela|agent-desktop|janela\s+escondida|hidden\s+window|alinhamento|check\s+alignment|overlapping|sobreposicao|texto\s+cortado|clipped\s+text|cut-?off\s+text|estado\s+vazio|empty\s+state|hover\/foco|hover\/focus|inspetor\s+(?:visual|telas|de\s+telas|cenas|\d+)|qa\s+visual|visual\s+(?:qa|verifier|check|audit|inspect(?:ion)?|verification|review)|auditor\s+visual|verificador\s+visual|verificacao\s+visual|conferencia\s+visual|telas\s+2d|2d\s+screens?|raw\s+vs\s+composto)\b/,
    ]);

  const isoReinsert = hasAny(combined, [
    /\b(inserir-iso|ponteiro\s+(?:de\s+)?texto|text\s+pointers?|pointer\s+table|patch\s+(?:xdelta|ppf)|repack\s+iso|iso\s+reinsertion|reinsert\s+(?:text|translation))\b/,
  ]);

  const explicitFlashRequest =
    /^(?:flash|flash_lite|flash-lite)$/i.test(requestedModel.trim()) ||
    (/(?:helium|hydrogen)/i.test(requestedModel) && /\b(?:low|medium|mid)\b/i.test(requestedModel));

  // 1. Subagent Type & Workspace Context
  if (typeName === 'research') {
    score -= 1;
    reasons.push(msg(lang, 'type=research (somente leitura)', 'type=research (read-only)'));
    const criticalSystemsResearch =
      (extremeSystems || ((archOrRedesign || isoReinsert) && !uiVisualCheck)) &&
      !readOnlyLookup &&
      !uiVisualCheck &&
      !explicitFlashRequest;
    if (!deepAuditOrRootCause && !criticalSystemsResearch) {
      hardCeilingTier = Math.min(hardCeilingTier, 0); // Keep routine read-only research on Helium Medium (flash)
    }
  }
  if (workspace === 'share' || workspace === 'branch') {
    score += 1;
    reasons.push(
      msg(
        lang,
        `workspace=${workspace} (escrita isolada/implementação)`,
        `workspace=${workspace} (isolated implementation)`,
      ),
    );
  }

  // 2. Trivial / Read-only / Mechanical Signals -> Helium Medium (TIERS[0])
  if (readOnlyLookup && !writeIntent && !deepAuditOrRootCause) {
    score -= 3;
    ceilingTier = Math.min(ceilingTier, 0);
    hardCeilingTier = Math.min(hardCeilingTier, 0);
    reasons.push(msg(lang, 'tarefa somente leitura / inspeção / resumo', 'read-only / lookup / summary task'));
  }

  const trivialFix = hasAny(combined, [
    /\b(typo|spelling|erro\s+de\s+digitacao|renomear\s+(?:variavel|arquivo|simbolo)|rename\s+(?:variable|file|symbol)|formatar|formatting|indentacao|indentation|whitespace|comentario|comment\s+only|one-?line|uma\s+linha)\b/,
  ]);
  if (trivialFix && !hasAny(combined, [/\b(multi|todos\s+os\s+arquivos|across\s+the)\b/])) {
    score -= 2;
    ceilingTier = Math.min(ceilingTier, 0);
    reasons.push(msg(lang, 'ajuste mecânico trivial', 'trivial mechanical fix'));
  }

  // 3. UI / Image / Screenshot Visual Inspection & Deterministic agy-vision QA -> Helium Medium (TIERS[0], flash)
  if (uiVisualCheck && !codeRewriteIntent && !workflowReviewOrPerf) {
    score -= 2;
    ceilingTier = Math.min(ceilingTier, 0);
    hardCeilingTier = Math.min(hardCeilingTier, 0);
    reasons.push(
      agyVisionQa
        ? msg(lang, 'QA determinístico agy-vision (Helium Medium / flash)', 'deterministic agy-vision QA (Helium Medium / flash)')
        : msg(lang, 'verificação/inspeção visual (teto flash / Helium Medium)', 'visual inspection / UI QA (flash / Helium Medium cap)'),
    );
  }

  // 4. Standard Feature / Testing / Refactoring Signals -> Hydrogen High (TIERS[1])
  if (
    hasAny(combined, [
      /\b(unit\s+tests?|teste\s+unitario|testes\s+unitarios|integration\s+tests?|teste\s+de\s+integracao|playwright|smoke\s+test|e2e|cargo\s+test|ctest|pytest|node\s+--test|npm\s+test|vitest|jest)\b/,
    ])
  ) {
    score += 1;
    floorTier = Math.max(floorTier, 1);
    reasons.push(msg(lang, 'criação/execução de testes', 'test authoring / execution'));
  }

  const distinctCodeFiles = new Set(
    combined.match(/\b[\w-]+\.(?:cpp|cc|cxx|c|h|hpp|hh|rs|py|mjs|cjs|js|ts|tsx|jsx|ps1|cmake|glsl|hlsl|wgsl)\b/g) || [],
  ).size;
  if (distinctCodeFiles >= 2 && writeIntent && !trivialFix && !uiVisualCheck) {
    score += 1;
    floorTier = Math.max(floorTier, 1);
    reasons.push(msg(lang, `implementação em ${distinctCodeFiles} arquivos de código`, `implementation across ${distinctCodeFiles} code files`));
  }

  if (hasAny(combined, [/\b(algoritmo|algorithm|parser|tokenizer|binary\s+search|busca\s+binaria|index|indice|cache|pipeline|state\s+machine|webhook|plugin|mcp\s+server|cli\s+tool|ocr|ete\s+textur|texturas\s+ete|outpaint|colab)\b/])) {
    score += 2;
    floorTier = Math.max(floorTier, 1); // Hydrogen High
    reasons.push(msg(lang, 'lógica/pipeline não trivial', 'non-trivial logic / pipeline'));
  }

  if (hasAny(combined, [/\b(multi-?arquivo|multi-?file|varios\s+arquivos|multiple\s+files|across\s+modules|refator\w*|refactor|api\s+design|cross-?module|entre\s+modulos)\b/])) {
    score += 2;
    floorTier = Math.max(floorTier, 1); // Hydrogen High
    reasons.push(msg(lang, 'escopo multi-arquivo/módulos', 'multi-file / cross-module scope'));
  }

  // 5. High-Criticality Domains -> Floor Neon XHigh (TIERS[3]) unless capped by agy-vision / UI visual QA
  if (extremeSystems && !(agyVisionQa && !codeRewriteIntent)) {
    score += 6;
    floorTier = Math.max(floorTier, 3); // Neon XHigh
    reasons.push(
      msg(
        lang,
        'domínio crítico (recomp/GPU/concorrência/persistência/segfault) → Neon XHigh',
        'critical systems domain (recomp/GPU/concurrency/storage/UB) → Neon XHigh',
      ),
    );
  }

  // Literary Translation vs. Engineering / Tooling / QA / Lookup gate
  const visualQaExclusion =
    agyVisionQa ||
    hasAny(combined, [
      /\b(fotografar|take\s+screenshots?|screenshots?|print\s+da\s+tela|agent-desktop|janela\s+escondida|hidden\s+window|inspetor\s+(?:visual|telas|de\s+telas|cenas|\d+)|qa\s+visual|visual\s+(?:qa|verifier|check|audit|inspect(?:ion)?|verification|review)|auditor\s+visual|verificador\s+visual|verificacao\s+visual|conferencia\s+visual|telas\s+2d|2d\s+screens?|raw\s+vs\s+composto|capturas?\s+(?:de\s+tela|6x)|hover\/foco|hover\/focus|estado\s+vazio|empty\s+state)\b/,
    ]);
  const hasTranslationErrorContext = hasAny(combined, [
    /\b(?:erros?|falhas?)\s+(?:de\s+|na\s+|nas\s+|no\s+|nos\s+|em\s+)?(?:traducao|traducoes|traduzid\w*|localizacao|adaptacao|concordancia|ortografia|gramatica|pontuacao|sentido|continuidade|genero|registro|tom|prosa|estilo|dialogos?|falas?|cenas?|glossario|biblia)\b/,
    /\b(?:translation|localization|adaptation|grammar|spelling|punctuation|continuity|prose|dialogue|glossary|tone|meaning)\s+errors?\b/,
    /\berrors?\s+in\b[\s\S]{0,60}\b(?:translat\w*|localiz\w*|dialog(?:ue)?s?|scenes?|lines?|prose|glossary|biblia)\b/,
  ]);
  const hasSoftwareEngineeringSignal =
    hasAny(combined, [
      /\b(?:cmake|cargo|ctest|ninja|gcc|clang|msvc|rustc|pytest|unittest|jest|vitest|playwright|node\s+--test|npm\s+test|pip\s+install|x86|x64|arm64|hook\s+(?:de\s+)?fonte|font\s+hook|pointer\s+patch|patch\s+(?:vwf|x86|binario)|codec|parser|tokenizer|ast\b|refactor|refator\w*|stack\s*trace|compil(?:ar|e|acao)|debug(?:ar|ging)?|depurar|depuracao|unit\s+tests?|testes?\s+unitarios?|integration\s+tests?|teste\s+de\s+integracao|mcp\s+server|cli\s+tool|api\s+endpoint|sql\b|database|schema|migration|docker|kubernetes)\b/,
      /\b(?:implement(?:ar|e)?|corrig(?:ir|a)\s+(?:os?\s+)?(?:bugs?|crash(?:es)?|deadlocks?|hooks?|codecs?|parsers?|scripts?|codigo)|fix\s+(?:the\s+)?(?:bugs?|crash(?:es)?|deadlocks?|hooks?|codecs?|parsers?|scripts?|code)|escrever\s+(?:codigo|script|testes?)|write\s+(?:code|script|tests?)|programar|codar)\b/,
      /\b(?:ocr|ete\s+textur|texturas?\s+ete|outpaint(?:ing)?|colab|sdxl|flux|nf4|upscale|4x\s+hd|despill|atst|uv\s+iou|atlas\s+pack(?:ing)?|quantiz(?:acao|ation)|clut)\b/,
    ]) ||
    (hasAny(combined, [/\b(?:corrig(?:ir|a)\s+(?:os?\s+)?(?:erros?|falhas?)|fix\s+(?:the\s+)?errors?)\b/]) &&
      !hasTranslationErrorContext);
  const mechanicalGametransTool = hasAny(combined, [
    /\b(?:fmv_align|fmv_init|fmv_apply_edits|fmv_review_html|backup_sync|backup_restore|export_translation_pack|project_init|project_scan|project_status|series_init|disc_pack|insert_init|insert_prepare|insert_apply|insert_font_plan|insert_rules|cost_estimate|vitality_report|providers_config|gold_samples_manage|tex_extract|tex_classify|tex_disassemble|tex_assemble|tex_recreate|tex_colab_pack|tex_ocr_run|tex_review_html|tex_review_import_tsv|tex_upscale_plan|tex_upscale_run_wave|tex_upscale_ingest|batch_run)\b/,
  ]);
  const hasVwfShorten = /\bvwf_shorten_overflows\b/.test(combined);
  const hasBatchTranslationSignal =
    hasVwfShorten ||
    hasAny(combined, [
      /\b(?:analise\s+de\s+fidelidade|fidelity\s+analysis|rascunho\s+literario|literary\s+draft|localizador\s+literario)\b/,
      /\b(?:revisao\s+(?:de\s+traducao|editorial|literaria|de\s+vozes)|(?:translation|editorial|literary)\s+review|consenso\s+de\s+traducao)\b/,
      /\b(?:scene_submit_step)\b/,
      /\b(?:traduzir\s+(?:(?:o|os|a|as|todos?\s+os|todas?\s+as)\s+)?(?:dialogos?|cenas?|linhas?|textos?(?:\s+graficos?)?|script|roteiro|narrativa|falas?|menus?)|translate\s+(?:(?:the|all|these|those)\s+)?(?:dialog(?:ue)?s?|scenes?|lines?|texts?|script|narrative|cutscenes?))\b/,
      /\b(?:traducao\s+(?:literaria|(?:de|dos|das)\s+(?:dialogos?|cenas?|textos?|falas?|capitulos?)|grafica|do\s+jogo)|literary\s+(?:translation|localization)|localizacao\s+literaria)\b/,
      /\b(?:coerencia\s+de\s+voz|voice\s+consistency|alto\s+valor\s+de\s+prosa|high\s+prose(?:\s+quality)?|narrative\s+prose|tom\s+narrativo)\b/,
      /\b(?:reescrev\w*|rewrite)\s+(?:(?:o|os|a|as|the)\s+)?(?:dialogos?|falas?|linhas?\s+traduzidas?|cenas?\s+traduzidas?|textos?\s+traduzidos?|traducao|traducoes|translat\w*|dialog(?:ue)?s?|translated\s+(?:lines?|scenes?|texts?))\b/,
      /\b(?:corrig\w*|fix)\s+(?:os?\s+|the\s+)?(?:erros?|falhas?|errors?)\s+(?:de|na|nas|no|nos|em|in)\s+(?:the\s+)?(?:traducao|traducoes|translat\w*|localizacao|localiz\w*|literary\s+translation)\b/,
      /\b(?:zh|ja|jp|ko|kr|cjk|en|pt|pt-br|es|fr|de|it)\s*(?:->|→|=>)\s*(?:en|pt|pt-br|es|fr|de|it)\b/,
      /\bcjk\s*(?:->|→|=>)/,
    ]);
  const hasExplicitGlossaryAuthoring = hasAny(combined, [
    /\b(?:biblia\s+de\s+localizacao|localization\s+bible|biblia_serie|biblia\.md|biblia\s+da\s+serie|series\s+bible|bible_sync)\b/,
    /\b(?:glossary_upsert|glossary_promote_to_series|glossario_serie)\b/,
  ]);
  const hasGlossaryTerm = /\b(?:glossario|glossary)\b/.test(combined);
  const hasCrossSceneVoiceReview = hasAny(combined, [
    /\b(?:cross-?scene|passada\s+global|global\s+voice\s+pass|revisao\s+cross-?scene)\b/,
  ]);
  const hasLiteraryDomainContext =
    hasBatchTranslationSignal ||
    hasExplicitGlossaryAuthoring ||
    hasGlossaryTerm ||
    hasCrossSceneVoiceReview ||
    hasAny(combined, [
      /\b(?:traduz\w*|translat\w*|localiz\w*|literari[ao]s?|literary|editorial|prosa|prose|versoes\s+literarias|scene_submit_step|scene_next)\b/,
    ]);
  const step123InPrompt = /\b(?:passo|step)\s*[123]\b/.test(combined);
  const isStep123 =
    hasAny(combined, [
      /\b(?:passo|step)\s*[123]\s*(?:[:\-–(]|\b)\s*(?:analise\s+de\s+fidelidade|fidelidade|fidelity|rascunho\s+literario|literary\s+draft|localizador\s+literario|revisao\s+editorial|editorial|traduz|traducao|translat|localiz|cena|scene|dialog)/,
      /(?:fidelidade|fidelity|localizador\s+literario|literary\s+draft|revisao\s+editorial|editorial\s+review|gametrans|scene_submit_step|scene_next|traduzir|traducao|localizacao|translat|localization)[\s\S]{0,80}\b(?:passo|step)\s*[123]\b/,
    ]) ||
    (step123InPrompt && hasBatchTranslationSignal);
  const hasStep4OrTieBreaker =
    hasAny(combined, [/\bdesempate\s+cego\b/]) ||
    (hasAny(combined, [/\b(?:passo|step)\s*4\b/, /\btie-?breaker\b/]) && hasLiteraryDomainContext);
  const hasKeySceneOrTieBreaker =
    hasStep4OrTieBreaker ||
    (hasCrossSceneVoiceReview && hasLiteraryDomainContext) ||
    hasAny(combined, [/\babertura\s+literaria\b/]) ||
    (hasAny(combined, [
      /\b(?:cenas?-chave|cena-chave|key\s+scenes?|poemas?|poesia|poetry|trocadilhos?|puns?|wordplay|shuangguan|kakekotoba|duilian|climax|opening\s+cutscene)\b/,
    ]) &&
      hasLiteraryDomainContext);
  const hasExplicitTranslationAction =
    hasBatchTranslationSignal ||
    isStep123 ||
    hasKeySceneOrTieBreaker ||
    hasAny(combined, [/\b(?:traduzir|translate|glossary_upsert|glossary_promote_to_series|bible_sync|scene_submit_step|vwf_shorten_overflows)\b/]);
  const hardTranslationExclusion =
    extremeSystems ||
    securityCrypto ||
    archOrRedesign ||
    isoReinsert ||
    workflowReviewOrPerf ||
    deepAuditOrRootCause ||
    codeBuildOrRefactorIntent ||
    mechanicalGametransTool ||
    hasCodeFileSignal ||
    hasSoftwareEngineeringSignal ||
    visualQaExclusion ||
    (readOnlyLookup && !writeIntent && !hasExplicitTranslationAction) ||
    (typeName === 'research' && readOnlyLookup && !hasExplicitTranslationAction);
  const hasExplicitOpusRequest = /\bopus\b/.test(combined) || /opus/i.test(requestedModel);
  const hasExplicitSonnetRequest = /\bsonnet\b/.test(combined) || /sonnet/i.test(requestedModel);
  const hasExplicitClaudeOptIn =
    CLAUDE_OPT_IN_RE.test(rawPrompt) ||
    hasExplicitOpusRequest ||
    hasExplicitSonnetRequest ||
    isClaudeModelName(parentModel) ||
    Boolean(cfg.preferClaudeForTranslation);

  const isLiteraryTranslation =
    !hardTranslationExclusion &&
    (hasBatchTranslationSignal ||
      hasExplicitGlossaryAuthoring ||
      hasGlossaryTerm ||
      hasKeySceneOrTieBreaker ||
      isStep123);

  if (isLiteraryTranslation) {
    const effectiveRequestedSubagent = inferEffectiveRequestedSubagent(kind, requestedModel, parentModel);
    const isBibleOrGlossary =
      /\b(?:glossary_upsert|glossary_promote_to_series|bible_sync)\b/.test(combined) ||
      (!step123InPrompt && !hasKeySceneOrTieBreaker && (hasExplicitGlossaryAuthoring || hasGlossaryTerm));

    // 1. Explicit Carbon override
    if (cfg.allowCarbonOnExplicitRequest && CARBON_OVERRIDE_RE.test(normPrompt)) {
      return {
        skipped: false,
        isTranslation: true,
        tierIndex: 4,
        modelId: TRANSLATION_BIBLE.modelId,
        family: TRANSLATION_BIBLE.family,
        effort: TRANSLATION_BIBLE.effort,
        subagentModel: TRANSLATION_BIBLE.subagentModel,
        label: TRANSLATION_BIBLE.label,
        score: 10,
        floorTier: 4,
        ceilingTier: 4,
        effectiveRequestedSubagent,
        reasons: [
          msg(lang, 'tradução literária com pedido explícito de Carbon', 'literary translation with explicit Carbon request'),
        ],
      };
    }

    // 2. Explicit Claude opt-in (when Claude is allowed & has quota)
    if (hasExplicitClaudeOptIn && !claudeBlocked) {
      const isMasterClaude = (isBibleOrGlossary || hasKeySceneOrTieBreaker || hasExplicitOpusRequest) && !hasExplicitSonnetRequest;
      const chosen = isMasterClaude ? TRANSLATION_OPUS : TRANSLATION_SONNET;
      return {
        skipped: false,
        isTranslation: true,
        tierIndex: null,
        modelId: chosen.modelId,
        family: chosen.family,
        effort: chosen.effort,
        subagentModel: isClaudeModelName(parentModel) ? 'inherit' : 'pro',
        label: chosen.label,
        score: isMasterClaude ? 10 : 8,
        floorTier: null,
        ceilingTier: null,
        effectiveRequestedSubagent,
        reasons: [
          isMasterClaude
            ? msg(
                lang,
                'tradução literária mestre com opt-in Claude → Claude Opus',
                'master literary translation with Claude opt-in → Claude Opus',
              )
            : msg(
                lang,
                'tradução literária em lote com opt-in Claude → Claude Sonnet',
                'batch literary translation with Claude opt-in → Claude Sonnet',
              ),
        ],
      };
    }

    // 3. Default Benchmarked Gemini Translation Ladder (CJK-BENCH-12 Pareto):
    //    - Bible & Glossary (1x bootstrap) -> Carbon High (or Neon High if Carbon Bible disabled)
    //    - Key Scenes, Poetry, Puns, Cross-Scene Voice Review, Step 4 Tie-Breaker (~10%) -> Neon High
    //    - General Translation (Steps 1-3, gametrans batch, NPCs, UI, VWF shorten, ~88%) -> Helium High
    if (isBibleOrGlossary) {
      const useCarbonBible = cfg.allowCarbonForBible !== false && cfg.allowCarbonOnExplicitRequest !== false;
      const chosen = useCarbonBible ? TRANSLATION_BIBLE : TRANSLATION_KEY_SCENE;
      return {
        skipped: false,
        isTranslation: true,
        tierIndex: useCarbonBible ? 4 : null,
        modelId: chosen.modelId,
        family: chosen.family,
        effort: chosen.effort,
        subagentModel: chosen.subagentModel,
        label: chosen.label,
        score: useCarbonBible ? 10 : 9,
        floorTier: useCarbonBible ? 4 : null,
        ceilingTier: useCarbonBible ? 4 : null,
        effectiveRequestedSubagent,
        reasons: [
          useCarbonBible
            ? msg(
                lang,
                'Bíblia de Localização / Glossário Vivo → Carbon High',
                'Localization Bible / Living Glossary → Carbon High',
              )
            : msg(
                lang,
                'Bíblia de Localização / Glossário (sem Carbon) → Neon High',
                'Localization Bible / Glossary (Carbon disabled) → Neon High',
              ),
        ],
      };
    }

    if (hasKeySceneOrTieBreaker) {
      return {
        skipped: false,
        isTranslation: true,
        tierIndex: null,
        modelId: TRANSLATION_KEY_SCENE.modelId,
        family: TRANSLATION_KEY_SCENE.family,
        effort: TRANSLATION_KEY_SCENE.effort,
        subagentModel: TRANSLATION_KEY_SCENE.subagentModel,
        label: TRANSLATION_KEY_SCENE.label,
        score: 9,
        floorTier: null,
        ceilingTier: null,
        effectiveRequestedSubagent,
        reasons: [
          msg(
            lang,
            'cenas-chave / poemas / trocadilhos / revisão cross-scene / Passo 4 → Neon High',
            'key scenes / poetry / wordplay / cross-scene review / Step 4 → Neon High',
          ),
        ],
      };
    }

    return {
      skipped: false,
      isTranslation: true,
      tierIndex: null,
      modelId: TRANSLATION_GENERAL.modelId,
      family: TRANSLATION_GENERAL.family,
      effort: TRANSLATION_GENERAL.effort,
      subagentModel: TRANSLATION_GENERAL.subagentModel,
      label: TRANSLATION_GENERAL.label,
      score: 6,
      floorTier: null,
      ceilingTier: null,
      effectiveRequestedSubagent,
      reasons: [
        msg(
          lang,
          'tradução literária geral em volume (Passos 1-3 / gametrans / VWF) → Helium High',
          'general literary translation in volume (Steps 1-3 / gametrans / VWF) → Helium High',
        ),
      ],
    };
  }

  if (securityCrypto) {
    score += 5;
    floorTier = Math.max(floorTier, 3); // Neon XHigh
    reasons.push(msg(lang, 'segurança ou criptografia → Neon XHigh', 'security or cryptography → Neon XHigh'));
  } else if (archOrRedesign) {
    score += 3;
    floorTier = Math.max(floorTier, 2); // Helium XHigh
    reasons.push(msg(lang, 'arquitetura ou redesign → Helium XHigh', 'architecture or redesign → Helium XHigh'));
  }

  if (isoReinsert && !uiVisualCheck) {
    score += 3;
    floorTier = Math.max(floorTier, 2); // Helium XHigh
    reasons.push(msg(lang, 'inserção binária/texto em ISO/recomp → Helium XHigh', 'binary/text reinsertion in ISO/recomp → Helium XHigh'));
  } else if (hasAny(combined, [/\b(vwf|clut)\b/]) && !uiVisualCheck) {
    score += 1;
    floorTier = Math.max(floorTier, 1); // Hydrogen High
    reasons.push(msg(lang, 'código/quantização VWF/CLUT → Hydrogen High', 'VWF/CLUT code or quantization → Hydrogen High'));
  }

  // 6. Workflow Skills & Review Calibration -> /auditoria on Neon XHigh (TIERS[3]), /watcher & /desempenho on Helium XHigh (TIERS[2])
  if (hasAny(combined, [/\b(auditoria|ponytail-audit|full\s+repo(?:sitory)?\s+audit|todo\s+o\s+repositorio|whole\s+(?:repo|codebase)|entire\s+codebase\s+audit)\b/])) {
    score += 6;
    floorTier = Math.max(floorTier, 3); // Neon XHigh
    reasons.push(msg(lang, 'auditoria completa de repositório → Neon XHigh', 'full repository audit → Neon XHigh'));
  } else if (isAnaliseReview) {
    score += 5;
    floorTier = Math.max(floorTier, extremeSystems || securityCrypto ? 3 : 2);
    reasons.push(msg(lang, 'revisão profunda (analise/ponytail-review)', 'deep pre-merge review'));
  } else if (hasAny(combined, [/(?:\/watcher\b|\b(?:watcher|objective\s+(?:task\s+)?watcher)\b)/])) {
    score += 3;
    floorTier = Math.max(floorTier, 2); // Helium XHigh
    reasons.push(msg(lang, 'verificação objetiva watcher → Helium XHigh', 'objective watcher verification → Helium XHigh'));
  }

  if (hasAny(combined, [/(?:\/desempenho\b|\b(?:desempenho|estudo\s+de\s+desempenho|conta\s+do\s+atraso|ficha\s+de\s+ataque|performance\s+(?:study|profiling|optimization|analysis)|cpu\/gpu|frametime|frame\s*pacing|profiling|bottleneck|hitches)\b)/])) {
    score += 4;
    floorTier = Math.max(floorTier, 2); // Helium XHigh
    reasons.push(msg(lang, 'estudo/otimização de desempenho → Helium XHigh', 'performance study / optimization → Helium XHigh'));
  }

  // 7. Debugging Root-Cause & Retry Escalation -> Helium XHigh (TIERS[2]), escalating to Neon XHigh (TIERS[3]) after Helium XHigh failure
  if (hasAny(combined, [/\b(root\s+cause|causa\s+raiz|intermitente|intermittent|sem\s+pista|misterio|sutil|subtle\s+bug|edge\s+cases?)\b/])) {
    score += 3;
    floorTier = Math.max(floorTier, 2); // Helium XHigh
    reasons.push(msg(lang, 'depuração de causa raiz / edge cases → Helium XHigh', 'root-cause / edge-case debugging → Helium XHigh'));
  }

  const heliumXHighFailed =
    /\b(?:helium[\s_-]*(?:x[\s_-]*high\b|\(x[\s_-]*high\))\s+(?:falhou|failed)|(?:falh\w*|fail(?:ed|ure|ing|s)?)[\s\S]{0,40}helium[\s_-]*(?:x[\s_-]*high\b|\(x[\s_-]*high\)))/.test(
      combined,
    );
  const retryEscalation =
    heliumXHighFailed ||
    hasAny(combined, [
      /\b(falhou\s+novamente|failed\s+again|segunda\s+tentativa|second\s+attempt|retry|continua\s+(?:falhando|quebrado)|still\s+(?:failing|broken)|nao\s+funcionou|didn'?t\s+work|did\s+not\s+work|neon\s+falhou|neon\s+failed|escalar|escalat(?:e|ion))\b/,
    ]);
  if (retryEscalation) {
    if (heliumXHighFailed) {
      score += 5;
      floorTier = Math.max(floorTier, 3); // Neon XHigh
      reasons.push(msg(lang, 'escalonamento para Neon XHigh após falha em Helium XHigh', 'escalated to Neon XHigh after Helium XHigh failure'));
    } else {
      score += 3;
      floorTier = Math.max(floorTier, 2); // Helium XHigh
      reasons.push(msg(lang, '1º retry / escalonamento após falha anterior → Helium XHigh', '1st retry / escalation after previous failure → Helium XHigh'));
    }
  }

  // 8. Constraint & Acceptance Criteria Density
  const reqBullets = countMatches(normPrompt, /^\s*(?:\d+\.|[-*]\s+\[[ x]\])/gm);
  const wordCount = strippedPrompt.trim() ? strippedPrompt.trim().split(/\s+/).length : 0;
  if (reqBullets >= 5 || wordCount >= 180) {
    score += 1;
    floorTier = Math.max(floorTier, 1); // Hydrogen High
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

  // 9. Explicit Carbon Override/Escalation Gate (TIERS[4] — strictly opt-in)
  let maxAllowed = normalizeRouterTier(cfg.maxTier, 3, { role: 'max' });
  if (cfg.allowCarbonOnExplicitRequest && CARBON_OVERRIDE_RE.test(normPrompt)) {
    maxAllowed = 4;
    floorTier = 4;
    reasons.push(msg(lang, 'pedido explícito de Carbon', 'explicit Carbon request'));
  } else if (
    retryEscalation &&
    hasAny(combined, [/\b(neon\s+(?:x?high\s+)?(?:falhou|failed)|tentativa\s+3|attempt\s+3|third\s+attempt)\b/])
  ) {
    maxAllowed = 4;
    floorTier = Math.max(floorTier, 4);
    reasons.push(msg(lang, 'escalonamento para Carbon após falha em Neon', 'escalated to Carbon after Neon failure'));
  }

  // Map aggregate score -> Pareto tier index cleanly
  let rawTier;
  if (score <= 1) rawTier = 0; // Helium Medium
  else if (score <= 7) rawTier = 1; // Hydrogen High
  else if (score <= 9) rawTier = 2; // Helium XHigh
  else rawTier = 3; // Neon XHigh (Carbon at index 4 is strictly gated above)

  const minAllowed = Math.min(normalizeRouterTier(cfg.minTier, 0, { role: 'min' }), maxAllowed);
  ceilingTier = Math.min(ceilingTier, hardCeilingTier, maxAllowed);
  const effectiveFloor = Math.min(floorTier, hardCeilingTier, maxAllowed);
  const clampedTier = Math.max(minAllowed, effectiveFloor, Math.min(ceilingTier, rawTier));
  const chosen = TIERS[clampedTier] || TIERS[0];

  const effectiveRequestedSubagent = inferEffectiveRequestedSubagent(kind, requestedModel, parentModel);

  return {
    skipped: false,
    isTranslation: false,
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

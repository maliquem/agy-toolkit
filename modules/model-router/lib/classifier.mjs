import {
  DEFAULT_USER_CONFIG,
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

const EXTREME_LOW_LEVEL_PATTERNS = [
  /\b(psxrecomp|ps2recomp|recomp(?:ilacao|iler)?|dynarec|jit|llvm|mips|r3000a?|r5900|vu0|vu1|spu2|vulkan|spir-?v|glsl|hlsl|wgsl|dma\s+channel|interrupt|vram|bin\/cue|lba|edc\/?ecc|ecc\/edc|endianness|unsafe\s+rust|assembly|inline\s+asm)\b/,
  /\b(deadlocks?|race\s+conditions?|data\s+races?|lock-?free|distributed\s+lock|memory\s+corruption|use-?after-?free|segfaults?|undefined\s+behavior)\b/,
];
const POST_PROC_SHADER_RE =
  /\b(?:post-?process(?:ing)?\s+shaders?|pos-?processamento\s+(?:de\s+)?shaders?|crt\s+shaders?|bloom\s+shaders?|super-?resolution\s+shaders?|shaders?\s+(?:de\s+)?(?:pos-?processamento|crt|bloom|super-?resolucao))\b/;
const SECURITY_CRYPTO_PATTERNS = [
  /\b(security\s+audit|vulnerabilidade|vulnerability|oauth|jwt\b|csrf|xss|sql\s*injection|sqli|privilege\s+escalation|sandbox\s+escape|crypto|criptografia|cryptography|hmac)\b/,
];
const AUDITORIA_CRITICAL_PATTERNS = [
  /\b(?:unsafe\s+(?:code|block|c\+\+|rust|pointer|ffi)|(?:codigo|blocos?|ponteiros?)\s+unsafe|raw\s+pointers?|memory\s+(?:safety|leak\s+in\s+(?:c\+\+|rust))|(?:vazamento|seguranca|corrupcao)\s+de\s+memoria|concorrencia|concurrency|multi-?thread(?:ed|ing)?|(?:camada|modulo|renderizador|pipeline|driver|backend)\s+(?:de\s+)?gpu|gpu\s+(?:module|rendering|pipeline|renderer|backend|driver|compute)|shaders?)\b/,
  /\b(?:pre-?release\s+(?:max(?:imum|ima)?|full|deep|critical)\s+audit|max(?:imum)?\s+pre-?release\s+audit|auditoria\s+(?:(?:de\s+)?pre-?release\s+maxima|maxima(?:\s+de)?\s+pre-?release|critica|nivel\s+maximo|2a\s+marcha|segunda\s+marcha)|2nd\s+gear\s+audit|release[- ]blocker\s+audit)\b/,
  /\[(?:audit-max|max-audit)\]/i,
];
const AUDITORIA_TRIGGER_PATTERNS = [
  /\/auditoria\b/,
  /\b(?:auditoria|ponytail-audit|full\s+repo(?:sitory)?\s+audit|todo\s+o\s+repositorio|whole\s+(?:repo|codebase)|entire\s+codebase\s+audit)\b/,
  ...AUDITORIA_CRITICAL_PATTERNS.slice(1),
];
const ANALISE_STAT_BLOCK_RE =
  /(?:resumo\s+de\s+arquivos|file\s+summary)\s*\(--stat\)\s*:\s*([\s\S]*?)(?=\n\s*(?:pre-?check\s+ripwire|ripwire\s+pre-?check|pedido\s+original|original\s+(?:user\s+)?request|instrucoes|instructions)\s*:|$)/i;
const ANALISE_CODE_FILE_RE =
  /(?:[\w.-]+[\\/])*[\w.-]+\.(?:cpp|cc|cxx|c|h|hpp|hh|rs|py|mjs|cjs|js|ts|tsx|jsx|ps1|sh|bat|cmake|glsl|hlsl|wgsl|spv|asm|go|java|kt|cs)\b/g;
const ANALISE_DOC_CSS_FILE_RE =
  /(?:[\w.-]+[\\/])*[\w.-]+\.(?:md|mdx|txt|rst|css|scss|sass|less)\b/g;
const ANALISE_OTHER_FILE_RE =
  /(?:[\w.-]+[\\/])*[\w.-]+\.(?:json|jsonl|toml|ya?ml|xml|sql|html?|svg|wasm|ini|cfg|conf)\b/g;
const NON_FILE_RUNTIME_JS_RE =
  /^(?:node|next|nuxt|vue|react|angular|express|three|d3|chart|electron)\.js$/i;

function extractUniqueAnalisePaths(text, re, { ignoreRuntimeJs = false } = {}) {
  const normalized = (text.match(re) || [])
    .map((p) => p.replace(/\\/g, '/'))
    .filter((p) => !(ignoreRuntimeJs && !p.includes('/') && NON_FILE_RUNTIME_JS_RE.test(p)));
  const qualifiedBasenames = new Set(
    normalized.filter((p) => p.includes('/')).map((p) => p.split('/').pop().toLowerCase()),
  );
  const unique = new Set(
    normalized.filter((p) => p.includes('/') || !qualifiedBasenames.has(p.toLowerCase())),
  );
  return unique.size;
}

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
 * - Engineering Pareto 5: Helium Medium -> Hydrogen High -> Helium XHigh -> Neon High -> Neon XHigh (+ gated Carbon High)
 * - Literary Translation 3: Helium High (general ~88%) -> Neon High (key scenes/cross-scene/Step 4) -> Carbon High (most advanced: Bible/Glossary/poetry/jokes/puns)
 * - Deterministic agy-vision QA -> Helium Medium (flash)
 * - Asymmetric cross-model /analise: Tier 0/micro-edits/docs/pure CSS -> Hydrogen High; Hydrogen High/Helium XHigh/Neon High/Carbon parent -> Neon High; Neon XHigh parent or critical domains -> Neon XHigh (active Claude may inherit for literary translation)
 * - 2-gear /auditoria: general repos -> Neon High; critical systems/recomp/GPU/Vulkan/concurrency/real-time audio DSP/security/max pre-release -> Neon XHigh
 * - High-craft visual/interpolation/DSP/graphics feature floor -> Neon High (Neon XHigh with extremeSystems)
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
  const rawCombined = `${normRole}\n${normPrompt}`.trim();
  const isAnaliseReview = hasAny(rawCombined, [
    /(?:(?<![/\w.\\-])\/analise(?![/\w.-])|\b(?:ponytail-review|pre-?merge\s+review|post-?commit\s+review|post-?session\s+review|worktree\s+review|clean\s+code\s+reviewer|revisao\s+(?:pos-?sessao|pos-?commit|pre-?merge)|analise\s+ponytail)\b)/,
  ]);
  // Strip static /analise instructions boilerplate & patch path line so template wording
  // ("algoritmo/arquitetura", "hot-path", "AVISOS.md", "SKILL.md") never pollutes scope detection.
  const combined = isAnaliseReview
    ? rawCombined
        .replace(/\r?\n\s*(?:instrucoes|instructions)\s*:[\s\S]*$/i, '')
        .replace(/^\s*(?:diff\s+(?:salvo\s+em|saved\s+at))\s*:[^\n]*$/gim, '')
    : rawCombined;
  const claudeFallbackTag = /\[(no-claude|claude-quota-fallback)\]/i.test(rawPrompt);
  const claudeBlocked = cfg.allowClaudeForTranslation === false || Boolean(cfg.claudeQuotaExhausted) || claudeFallbackTag;

  const hasLowLevelSystems = (text) => hasAny(text, EXTREME_LOW_LEVEL_PATTERNS);
  const strippedPostProcShaders = combined.replace(new RegExp(POST_PROC_SHADER_RE.source, 'g'), ' ');
  const extremeSystems =
    hasLowLevelSystems(combined) || /\bshaders?\b/.test(strippedPostProcShaders);
  const transactionalStorage = hasAny(combined, [
    /\b(mvcc|wal\b|write-?ahead|snapshot\s+isolation|crash\s+recovery|atomic\s+commit|atomicity)\b/,
  ]);
  const securityCrypto = hasAny(combined, SECURITY_CRYPTO_PATTERNS);
  const realtimeAudioDsp = hasAny(combined, [
    /\b(?:real-?time\s+(?:audio|dsp)|(?:audio|dsp)\s+em\s+tempo\s+real|audio\s+dsp|dsp\s+(?:de\s+)?audio|dsp\s+(?:pipeline|engine|buffer|filter|mixer|resampl\w*|chain|effect)|audio\s+resampl(?:er|ing)|resampl(?:er|ing)\s+(?:de\s+)?audio|sinc\s+resampl\w*|polyphase\s+(?:filter|resampl\w*)|biquad\s+filter|iir\s+filter|fir\s+filter|audio\s+callback|lock-?free\s+audio|wasapi|asio|xaudio2)\b/,
  ]);
  const highCraftDomain =
    realtimeAudioDsp ||
    POST_PROC_SHADER_RE.test(combined) ||
    hasAny(combined, [
      /\b(?:frame\s+interpolat\w*|interpolacao\s+de\s+(?:quadros|frames)|optical\s+flow|fluxo\s+op?tico|motion\s+(?:compensat\w*|estimat\w*|vectors?)|compensacao\s+de\s+movimento|estimativa\s+de\s+movimento|block\s+matching|phase\s+correlation|mcfi)\b/,
      /\b(?:post-?process(?:ing)?\s+(?:shaders?|pass(?:es)?|pipeline|effects?|filters?)|pos-?processamento\s+(?:de\s+)?(?:shaders?|grafico|visual|de\s+video)|tone\s*mapping|aces\s+filmic|anti-?aliasing|fxaa|smaa|taa\b|msaa|deinterlac(?:e|ing)|desentrelacamento|crt\s+(?:shaders?|filter|royale)|bloom\s+(?:pass|shaders?|filter)|ssao|hdr\s+compositing)\b/,
      /\b(?:video\s+(?:scal(?:er|ing)|upscal(?:er|ing))|upscal(?:er|ing)\s+(?:de\s+)?video|lanczos(?:\s*(?:\d|resampl\w*|scal\w*|filter))?|bicubic\s+(?:scal\w*|interpolat\w*|filter)|fsr\s*[123]?|nis\s+upscal\w*|xbrz|anime4k|super-?resolution\s+(?:shaders?|filter|pass|pipeline)|image\s+scal(?:er|ing)\s+(?:algorithm|kernel|filter)|audio\s+mixer|reverb\s+(?:dsp|engine|algorithm)|parametric\s+eq)\b/,
    ]);

  const statBlockMatch = isAnaliseReview ? combined.match(ANALISE_STAT_BLOCK_RE) : null;
  const statBlockText = statBlockMatch ? statBlockMatch[1] : '';
  const statHasFiles =
    Boolean(statBlockText) &&
    (extractUniqueAnalisePaths(statBlockText, ANALISE_CODE_FILE_RE) +
      extractUniqueAnalisePaths(statBlockText, ANALISE_DOC_CSS_FILE_RE) +
      extractUniqueAnalisePaths(statBlockText, ANALISE_OTHER_FILE_RE) >
      0);
  const analisePathSource = statHasFiles ? statBlockText : combined;

  const analiseCodeFiles = extractUniqueAnalisePaths(analisePathSource, ANALISE_CODE_FILE_RE, {
    ignoreRuntimeJs: !statHasFiles,
  });
  const analiseDocOrCssFiles = extractUniqueAnalisePaths(analisePathSource, ANALISE_DOC_CSS_FILE_RE);
  const analiseOtherNonDocFiles = extractUniqueAnalisePaths(analisePathSource, ANALISE_OTHER_FILE_RE);
  const criticalAnalise =
    hasLowLevelSystems(combined) ||
    securityCrypto ||
    /\bshaders?\b/.test(strippedPostProcShaders);
  const hasMultiFileOrNonTrivialCode =
    analiseCodeFiles >= 2 ||
    hasAny(combined, [
      /\b(?:multi-?file|multi-?arquivo|multiple\s+files|varios\s+arquivos|cross-?module|entre\s+modulos|refator\w*|refactor|architecture|arquitetura|parser|algorithm|algoritmo|pipeline|database|migration|mcp\s+server)\b/,
    ]);
  const isDocsOrPureCssOnly =
    analiseCodeFiles === 0 &&
    analiseOtherNonDocFiles === 0 &&
    !hasMultiFileOrNonTrivialCode &&
    (analiseDocOrCssFiles >= 1 ||
      hasAny(combined, [
        /\b(?:docs?[- ]only|only\s+docs?|somente\s+docs?|apenas\s+docs?|documentacao\s+apenas|readme(?:\.md)?\s+(?:only|typo|wording|update|edit)|changelog(?:\.md)?\s+(?:only|update|edit))\b/,
        /\b(?:pure\s+css|css\s+puro|only\s+css|somente\s+css|apenas\s+css|stylesheet\s+only)\b/,
      ]));
  const isMicroEditAnalise =
    !hasMultiFileOrNonTrivialCode &&
    hasAny(combined, [
      /\b(?:micro-?edit|micro-?edicao|micro-?edicoes|trivial\s+(?:edit|fix|change|diff)|typo|spelling|erro\s+de\s+digitacao|one-?line|uma\s+linha|single\s+simple\s+file|1\s+(?:arquivo\s+simples|simple\s+file))\b/,
    ]);
  const isLowTierAnalise = !criticalAnalise && (isDocsOrPureCssOnly || isMicroEditAnalise);

  if (isAnaliseReview && (kind === 'subagent' || kind === 'swarm')) {
    const parentMeta = resolveParentModelMeta(parentModel);
    const effectiveRequestedSubagent = inferEffectiveRequestedSubagent(kind, requestedModel, parentModel);
    const scaleVersionAnalise = cfg.tierScaleVersion === 2 ? 2 : 1;
    const maxAllowedAnalise = normalizeRouterTier(cfg.maxTier, DEFAULT_USER_CONFIG.maxTier, { role: 'max', scaleVersion: scaleVersionAnalise });
    const minAllowedAnalise = Math.min(
      normalizeRouterTier(cfg.minTier, DEFAULT_USER_CONFIG.minTier, { role: 'min', scaleVersion: scaleVersionAnalise }),
      maxAllowedAnalise,
    );
    const makeAnaliseResult = (rawTarget, reason) => {
      const target = TIERS[Math.max(minAllowedAnalise, Math.min(maxAllowedAnalise, rawTarget.index))] || rawTarget;
      return {
        skipped: false,
        isTranslation: false,
        tierIndex: target.index,
        modelId: target.modelId,
        family: target.family,
        effort: target.effort,
        subagentModel: target.subagentModel,
        label: target.label,
        score: target.index >= 4 ? 11 : target.index === 3 ? 9 : 5,
        floorTier: target.index,
        ceilingTier: target.index,
        effectiveRequestedSubagent,
        reasons: [reason],
      };
    };

    const isParentCarbonOrOrch = Boolean(parentMeta?.isCarbonOrOrchestrator || isCarbonOrOrchestratorModelName(parentModel));
    const isParentTier4 =
      parentMeta?.tierIndex === 4 || (parentMeta?.family === 'neon' && parentMeta.effort === 'xhigh');
    const isParentTier2Or3 =
      parentMeta?.tierIndex === 2 ||
      parentMeta?.tierIndex === 3 ||
      (parentMeta?.family === 'neon' && parentMeta.effort === 'high') ||
      (parentMeta?.family === 'helium' && parentMeta.effort === 'xhigh');
    const isParentTier0 =
      parentMeta?.tierIndex === 0 ||
      (parentMeta?.family === 'helium' && (parentMeta.effort === 'low' || parentMeta.effort === 'medium'));
    const isLiteraryAnalise =
      analiseCodeFiles === 0 &&
      hasAny(combined, [
        /\b(?:traducao|traducoes|localizacao\s+literaria|literari[ao]s?|literary\s+(?:translation|localization|prose)|translation\s+review|editorial\s+review|revisao\s+(?:de\s+traducao|editorial|literaria)|revisar-traducao|dialogos?|dialog(?:ue)?s?|prosa|prose|glossario|glossary|biblia\s+de\s+localizacao|localization\s+bible|gametrans|cenas?-chave|key\s+scenes?|voice_blind_audit|triage_legacy|align_legacy|blind\s+(?:spoken\s+)?table-?read|monotonic\s+blind\s+a\/b\s+judge|l10n_shards)\b/,
      ]);

    // 1. Critical domain (extremeSystems || securityCrypto) OR Tier 4 (Neon XHigh) parent -> Neon XHigh
    if (criticalAnalise || isParentTier4) {
      const reason = isParentCarbonOrOrch
        ? msg(
            lang,
            '/analise crítico sob Orquestrador/Carbon → Neon XHigh (evita herdar cota Carbon)',
            'Critical /analise under Orchestrator/Carbon → Neon XHigh (prevents inheriting Carbon quota)',
          )
        : criticalAnalise
          ? msg(
              lang,
              '/analise em domínio crítico (recomp/GPU/concorrência/segurança) → Neon XHigh',
              'Critical-domain /analise (recomp/GPU/concurrency/security) → Neon XHigh',
            )
          : msg(
              lang,
              '/analise assimétrico sob pai Neon XHigh → Neon XHigh',
              'Asymmetric /analise under Neon XHigh parent → Neon XHigh',
            );
      return makeAnaliseResult(TIERS[4], reason);
    }

    // 2. Carbon / Orchestrator parent guard (non-critical): NEVER inherit Carbon (4.0x) -> Neon High
    if (isParentCarbonOrOrch) {
      return makeAnaliseResult(
        TIERS[3],
        msg(
          lang,
          '/analise padrão sob Orquestrador/Carbon → Neon High (evita herdar cota Carbon)',
          'Standard /analise under Orchestrator/Carbon → Neon High (prevents inheriting Carbon quota)',
        ),
      );
    }

    // 3. Claude parent: active Claude may inherit safely for literary translation /analise;
    //    exhausted/disabled Claude or code /analise uses asymmetric Gemini routing.
    if (parentMeta?.isClaude) {
      if (!claudeBlocked && isLiteraryAnalise) {
        return {
          skipped: false,
          isTranslation: false,
          tierIndex: null,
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
              '/analise de tradução literária em sessão Claude ativa mantém herança segura (Model="inherit")',
              'Literary translation /analise inside active Claude session safely inherits (Model="inherit")',
            ),
          ],
        };
      }
      if (claudeBlocked) {
        return makeAnaliseResult(
          TIERS[3],
          msg(
            lang,
            `/analise em sessão Claude com cota esgotada → fallback ${TIERS[3].label}`,
            `/analise inside Claude session with exhausted quota → ${TIERS[3].label} fallback`,
          ),
        );
      }
      if (isLowTierAnalise) {
        return makeAnaliseResult(
          TIERS[1],
          msg(
            lang,
            '/analise assimétrico de micro-edição/docs/CSS → piso Hydrogen High',
            'Asymmetric /analise for micro-edit/docs/pure CSS → Hydrogen High floor',
          ),
        );
      }
      return makeAnaliseResult(
        TIERS[3],
        msg(
          lang,
          '/analise assimétrico cross-model de código sob sessão Claude → Neon High',
          'Asymmetric cross-model code /analise under Claude session → Neon High',
        ),
      );
    }

    // 4. Tier 0 parent (Helium Medium/Low) -> upgrade cross-model to Hydrogen High floor
    if (isParentTier0) {
      return makeAnaliseResult(
        TIERS[1],
        msg(
          lang,
          '/analise assimétrico sob pai Tier 0 (Helium Medium) → piso Hydrogen High',
          'Asymmetric /analise under Tier 0 (Helium Medium) parent → Hydrogen High floor',
        ),
      );
    }

    // 5. Tier 2 (Helium XHigh) or Tier 3 (Neon High) parent -> Neon High
    if (isParentTier2Or3) {
      return makeAnaliseResult(
        TIERS[3],
        msg(
          lang,
          `/analise assimétrico cross-model sob pai ${parentMeta.label} → Neon High`,
          `Asymmetric cross-model /analise under ${parentMeta.label} parent → Neon High`,
        ),
      );
    }

    // 6. Trivial / micro-edit / 1 simple file / docs-only / pure CSS -> Hydrogen High floor
    if (isLowTierAnalise) {
      return makeAnaliseResult(
        TIERS[1],
        msg(
          lang,
          '/analise assimétrico de micro-edição/docs/CSS puro → piso Hydrogen High',
          'Asymmetric /analise for micro-edit/docs/pure CSS → Hydrogen High floor',
        ),
      );
    }

    // 7. Standard / multi-file Hydrogen High (Tier 1) or unspecified parent -> Neon High
    return makeAnaliseResult(
      TIERS[3],
      msg(
        lang,
        parentMeta
          ? `/analise assimétrico cross-model sob pai ${parentMeta.label} → Neon High`
          : '/analise assimétrico cross-model padrão → Neon High',
        parentMeta
          ? `Asymmetric cross-model /analise under ${parentMeta.label} parent → Neon High`
          : 'Standard asymmetric cross-model /analise → Neon High',
      ),
    );
  }

  let score = 0; // Baseline -> Helium Medium (TIERS[0])
  let tier1Boost = 0;
  let floorTier = 0;
  let ceilingTier = 5;
  let hardCeilingTier = 5;
  const reasons = [];

  const hasCodeFileSignal = hasAny(combined, [
    /\b[\w-]+\.(?:cpp|cc|cxx|c|h|hpp|hh|rs|py|mjs|cjs|js|ts|tsx|jsx|ps1|sh|bat|cmake|glsl|hlsl|wgsl|spv|asm)\b/,
    /\b(?:saf_codec|msg_codec|dat_codec|l10n_hook|font_hook|vwf_hook)\b/,
  ]);
  const hasCodeOrModuleAuditContext =
    hasCodeFileSignal ||
    securityCrypto ||
    hasAny(combined, [
      /\b(?:codigo|code|modulo|module|repositorio|repository|bugs?|seguranca|security|codebase|classifier|router)\b/,
    ]);
  const isTranslationRevisionDomain = hasAny(combined, [
    /\/revisar-traducao\b/,
    /\b(?:revisar-traducao|triage_legacy|align_legacy|voice_blind_audit|l10n_shards(?:[\\/]+shard_\d+)?|polished_locked_ids|diagnostico_v2|oral_flow_verdict|blind\s+(?:spoken\s+)?table-?read|monotonic\s+blind\s+a\/b\s+judge|juiz\s+cego\s+a\/b|leitura\s+(?:oral|em\s+voz\s+alta)\s+cega)\b/,
    /\bauditoria\s+(?:cega\s+)?(?:d[eao]s?\s+|n[ao]s?\s+|em\s+)?(?:traduc(?:ao|oes)|localizacao|voz(?:es)?|editorial|literaria|dialogos?|falas?|roteiro)\b/,
    /\bauditoria\s*(?:,|e)\s*(?:revisao|polimento|elevacao)\s+(?:d[eao]s?\s+)?(?:traduc(?:ao|oes)|localizacao|dialogos?|falas?|roteiro)\b/,
  ]);
  const isAuditoria =
    !isAnaliseReview &&
    hasAny(combined, AUDITORIA_TRIGGER_PATTERNS) &&
    !(
      isTranslationRevisionDomain &&
      !hasCodeOrModuleAuditContext &&
      !hasAny(combined, [
        /\/auditoria\b/,
        /\b(?:ponytail-audit|full\s+repo(?:sitory)?\s+audit|todo\s+o\s+repositorio|whole\s+(?:repo|codebase)|entire\s+codebase\s+audit)\b/,
        ...AUDITORIA_CRITICAL_PATTERNS.slice(1),
      ])
    );
  const perfOrHardAlgo = hasAny(combined, [
    /(?:\/desempenho\b|\b(?:desempenho|estudo\s+de\s+desempenho|conta\s+do\s+atraso|ficha\s+de\s+ataque|performance\s+(?:study|profiling|optimization|analysis)|cpu\/gpu|frametime|frame\s*pacing|profiling|bottleneck|hitches|branch-and-bound|dynamic\s+programming|hot-?path|simd|lock-?contention\s+profiling|algorithmic\s+speedup)\b)/,
  ]);
  const workflowReviewOrPerf =
    isAnaliseReview ||
    isAuditoria ||
    perfOrHardAlgo ||
    hasAny(combined, [
      /(?:\/watcher\b|\b(?:watcher|objective\s+(?:task\s+)?watcher|politica\s+do\s+watcher)\b)/,
    ]);
  const archOrRedesign = hasAny(combined, [
    /\b(arquitetura|architecture|redesign|redesenh\w*|migrar\s+sistema|system\s+migration|rewrite\s+from\s+scratch|protocol\s+design)\b/,
  ]);
  const edgeCaseSweep = hasAny(combined, [/\bedge[- ]cases?\b/]);
  const deepAuditOrRootCauseNonEdge =
    workflowReviewOrPerf ||
    securityCrypto ||
    hasAny(combined, [
      /\b(?:security\s+audit|deadlocks?|race\s+conditions?|data\s+races?|memory\s+corruption|use-?after-?free|undefined\s+behavior|segfaults?|root\s+cause|causa\s+raiz|heisenbugs?|subtle\s+bugs?|intermittent|intermitente)\b/,
    ]);
  const deepAuditOrRootCause = deepAuditOrRootCauseNonEdge || edgeCaseSweep;

  const readOnlyLookup = hasAny(combined, [
    /\b(listar|list\s+(?:all\s+)?files|show\s+(?:status|logs?|files?)|status|resumir|resuma|summarize|summary|grep|ripgrep|buscar|search|encontrar|locate|find\s+where|contar|count|check\s+if|verificar\s+se|checar\s+(?:se|porta)|tail|log\s+output|log\s+de\s+build|build\s+log|inspect\s+logs?|ler\s+(?:as\s+)?linhas|read\s+(?:the\s+)?lines|extract\s+snippet|extrair\s+trecho|git\s+(?:status|log|branch)|changelog|versao|version)\b/,
  ]);
  const sanitizedForWriteIntent = combined.replace(
    /\b(?:(?:log|erro|falha|saida|output|status|resumo)\s+(?:de\s+|do\s+)?build|build\s+(?:log|output|error|status|failure))\b/g,
    ' ',
  );
  const writeIntent = hasAny(sanitizedForWriteIntent, [
    /\b(?:(?:implement|corrig|refator|otimiz|optimiz|arquitet|architect|revis|audit|migr|integr|reescrev|redesenh)\w*|criar|crie|create|add|update|build|construir|fix|debug|review|rewrite|escrever\s+(?:codigo|testes|script)|write\s+(?:code|tests?|script)|edit|editar|patch)\b/,
  ]);

  const codeRewriteIntent = hasAny(combined, [
    /\b(?:(?:implement|refator|reescrev|redesenh)\w*|rewrite|corrig\w*\s+(?:codigo|shader|vulkan|deadlock|crate|rust|c\+\+)|fix\s+(?:code|shader|vulkan|deadlock|crate|rust|c\+\+)|patch\s+c\+\+)\b/,
  ]);
  const codeBuildOrRefactorIntent = hasAny(combined, [
    /\b(?:(?:implement|refator|redesenh)\w*|corrig\w*\s+(?:codigo|shader|vulkan|deadlock)|fix\s+(?:code|shader|vulkan|deadlock)|patch\s+c\+\+)\b/,
    /\b(?:reescrev\w*|rewrite)\s+(?:o\s+|a\s+|os\s+|as\s+|the\s+|this\s+)?(?:codigo|code|script|funcao|function|metodo|method|classe|class|modulo|module|hook|parser|codec|pipeline|shader|engine|sistema|system|arquitetura|architecture|teste|tests?)\b/,
  ]);
  const agyVisionCodeEdit =
    codeRewriteIntent ||
    codeBuildOrRefactorIntent ||
    hasCodeFileSignal ||
    hasAny(combined, [
      /\b(?:cargo|rustc|cmake|ninja|pytest|node\s+--test|npm\s+test|unit\s+tests?|testes?\s+unitarios?|corrig\w*\s+(?:o\s+|os\s+)?bugs?|fix\s+(?:the\s+)?bugs?)\b/,
      /\b(?:build|wire|upgrade|integrat(?:e|ing)|integrar|construir|adicionar|add|create|criar|crie|scaffold|export|otimiz\w*|optimiz\w*|editar|edit|update|atualiz\w*|modify|modific\w*)\b/,
    ]);
  const hasVisualRuleTexOrVis = hasAny(combined, [
    /\b(?:tex_(?:missing_or_checkerboard|alpha_fringe_halo|stride_pitch_shear|seam_tiling_discontinuity|banding_or_blur_mismatch|[a-z0-9_]+)|vis_[a-z0-9_]+)\b/,
  ]);
  const hasVisualRuleUiOrFont = hasAny(combined, [
    /\b(?:ui_(?:font_baseline_drift|spacing_kerning_anomaly|text_clipping_edge|low_contrast_legibility|element_alignment_overlap|dom_overflow|dom_clipped_text|dom_broken_image|dom_overlap|dom_font_fallback|[a-z0-9_]+)|font_[a-z0-9_]+)\b/,
  ]);
  const visualDefectFixIntent =
    (hasVisualRuleTexOrVis || hasVisualRuleUiOrFont) &&
    (writeIntent || hasAny(combined, [/\b(?:fix|corrig\w*|corrij\w*|patch|resolv\w*|ajust\w*|repair|remediat\w*)\b/]));

  const agyVisionQa =
    !agyVisionCodeEdit &&
    !visualDefectFixIntent &&
    hasAny(combined, [
      /\b(?:av_verify_visual|verify[-_]visual|av_check_dump|av_check_l10n|av_plan_l10n|av_ocr_status|av_run_scene|av_run_batch|av_suite_status|av_diff_golden|av_promote_golden|av_build_gallery|insert_qa_vision|diag_summary\.png)\b/,
      /\b(?:visual\s+qa\s+inspector|contact\s+sheet|folha\s+de\s+contato|visual\s+verification|verificacao\s+visual)\b/,
      /(?:--qa-dump|\b(?:qa|dumps?|l10n|golden|cenas?|scenes?)\b[\s\S]{0,40}\bagy-vision\b|\bagy-vision\b[\s\S]{0,40}\b(?:qa|dumps?|l10n|golden|ocr|verify|check|inspect))\b/,
    ]);

  const uiVisualCheck =
    agyVisionQa ||
    (!visualDefectFixIntent &&
      hasAny(combined, [
        /\b(fotografar|take\s+screenshots?|screenshots?|print\s+da\s+tela|agent-desktop|janela\s+escondida|hidden\s+window|alinhamento|check\s+alignment|overlapping|sobreposicao|texto\s+cortado|clipped\s+text|cut-?off\s+text|estado\s+vazio|empty\s+state|hover\/foco|hover\/focus|inspetor\s+(?:visual|telas|de\s+telas|cenas|\d+)|qa\s+visual|visual\s+(?:qa|verifier|check|audit|inspect(?:ion)?|verification|review)|auditor\s+visual|verificador\s+visual|verificacao\s+visual|conferencia\s+visual|telas\s+2d|2d\s+screens?|raw\s+vs\s+composto|diag_summary\.png|contact\s+sheet)\b/,
      ]));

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
      (extremeSystems || transactionalStorage || ((archOrRedesign || isoReinsert) && !uiVisualCheck)) &&
      !readOnlyLookup &&
      !uiVisualCheck &&
      !explicitFlashRequest;
    if (!deepAuditOrRootCause && !criticalSystemsResearch) {
      hardCeilingTier = Math.min(hardCeilingTier, 0); // Keep routine read-only research on Helium Medium (flash)
    }
  }
  if (workspace === 'share' || workspace === 'branch') {
    tier1Boost += 1;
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

  // 3.5. Vision-Aware Defect-Fix Routing (TEX_*/VIS_* -> Neon High / Neon XHigh for recomp/Vulkan; UI_*/FONT_* -> Hydrogen High)
  if (visualDefectFixIntent && hasVisualRuleTexOrVis) {
    if (extremeSystems) {
      score += 7;
      floorTier = Math.max(floorTier, 4); // Neon XHigh
      reasons.push(
        msg(
          lang,
          'correção de defeito TEX_*/VIS_* em domínio recomp/Vulkan/GPU → Neon XHigh',
          'TEX_*/VIS_* defect fix in recomp/Vulkan/GPU domain → Neon XHigh',
        ),
      );
    } else {
      score += 5;
      floorTier = Math.max(floorTier, 3); // Neon High
      reasons.push(
        msg(
          lang,
          'correção de defeito de textura/visual (TEX_*/VIS_*) → Neon High',
          'texture/visual defect fix (TEX_*/VIS_*) → Neon High',
        ),
      );
    }
  } else if (visualDefectFixIntent && hasVisualRuleUiOrFont && !extremeSystems) {
    tier1Boost += 2;
    floorTier = Math.max(floorTier, 1); // Hydrogen High
    reasons.push(
      msg(
        lang,
        'correção de defeito UI_*/FONT_* (layout/CSS/tipografia) → Hydrogen High',
        'UI_*/FONT_* defect fix (layout/CSS/typography) → Hydrogen High',
      ),
    );
  }

  // 4. Standard Feature / Testing / Refactoring Signals -> Hydrogen High (TIERS[1])
  if (
    hasAny(combined, [
      /\b(unit\s+tests?|teste\s+unitario|testes\s+unitarios|integration\s+tests?|teste\s+de\s+integracao|playwright|smoke\s+test|e2e|cargo\s+test|ctest|pytest|node\s+--test|npm\s+test|vitest|jest)\b/,
    ])
  ) {
    tier1Boost += 1;
    floorTier = Math.max(floorTier, 1);
    reasons.push(msg(lang, 'criação/execução de testes', 'test authoring / execution'));
  }

  const distinctCodeFiles = new Set(
    combined.match(/\b[\w-]+\.(?:cpp|cc|cxx|c|h|hpp|hh|rs|py|mjs|cjs|js|ts|tsx|jsx|ps1|cmake|glsl|hlsl|wgsl)\b/g) || [],
  ).size;
  if (distinctCodeFiles >= 2 && writeIntent && !trivialFix && !uiVisualCheck) {
    tier1Boost += 1;
    floorTier = Math.max(floorTier, 1);
    reasons.push(msg(lang, `implementação em ${distinctCodeFiles} arquivos de código`, `implementation across ${distinctCodeFiles} code files`));
  }

  if (hasAny(combined, [/\b(algoritmo|algorithm|parser|tokenizer|binary\s+search|busca\s+binaria|index|indice|cache|pipeline|state\s+machine|webhook|plugin|mcp\s+servers?|cli\s+tool|ocr|ete\s+textur|texturas\s+ete|outpaint|colab|crc32|compaction|atomic\s+write|fsync|checksum)\b/])) {
    tier1Boost += 2;
    floorTier = Math.max(floorTier, 1); // Hydrogen High
    reasons.push(msg(lang, 'lógica/pipeline não trivial', 'non-trivial logic / pipeline'));
  }

  if (hasAny(combined, [/\b(multi-?arquivo|multi-?file|varios\s+arquivos|multiple\s+files|across\s+modules|refator\w*|refactor|api\s+design|cross-?module|entre\s+modulos)\b/])) {
    tier1Boost += 2;
    floorTier = Math.max(floorTier, 1); // Hydrogen High
    reasons.push(msg(lang, 'escopo multi-arquivo/módulos', 'multi-file / cross-module scope'));
  }

  // 5. High-Criticality Domains -> Neon XHigh (TIERS[4]), Transactional Storage & High-Craft Visual/DSP Features -> Neon High (TIERS[3])
  const mechanicalGametransToolEarly = hasAny(combined, [
    /\b(?:fmv_align|fmv_init|fmv_apply_edits|fmv_review_html|backup_sync|backup_restore|export_translation_pack|project_init|project_scan|project_status|series_init|disc_pack|insert_init|insert_prepare|insert_apply|insert_font_plan|insert_rules|cost_estimate|vitality_report|providers_config|gold_samples_manage|tex_extract|tex_classify|tex_disassemble|tex_assemble|tex_recreate|tex_colab_pack|tex_ocr_run|tex_review_html|tex_review_import_tsv|tex_upscale_plan|tex_upscale_run_wave|tex_upscale_ingest|batch_run)\b/,
  ]);
  const highCraftFeature =
    highCraftDomain &&
    !trivialFix &&
    !(uiVisualCheck && !codeRewriteIntent) &&
    !mechanicalGametransToolEarly &&
    !(readOnlyLookup && !writeIntent) &&
    !(typeName === 'research' && !writeIntent);

  if (extremeSystems && !(agyVisionQa && !codeRewriteIntent)) {
    score += 7;
    floorTier = Math.max(floorTier, 4); // Neon XHigh
    reasons.push(
      msg(
        lang,
        'domínio crítico (recomp/GPU/concorrência/memória) → Neon XHigh',
        'critical systems domain (recomp/GPU/concurrency/UB) → Neon XHigh',
      ),
    );
  } else if (transactionalStorage && !(agyVisionQa && !codeRewriteIntent)) {
    score += 5;
    floorTier = Math.max(floorTier, 3); // Neon High
    reasons.push(
      msg(
        lang,
        'storage transacional (MVCC/WAL/snapshot isolation) → Neon High',
        'transactional storage (MVCC/WAL/snapshot isolation) → Neon High',
      ),
    );
  } else if (highCraftFeature && !(agyVisionQa && !codeRewriteIntent)) {
    score += 5;
    floorTier = Math.max(floorTier, 3); // Neon High
    reasons.push(
      msg(
        lang,
        'feature de alto rigor visual/interpolação/DSP/gráficos → piso Neon High',
        'high-craft visual/interpolation/DSP/graphics feature → Neon High floor',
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
      /\b(?:cmake|cargo|ctest|ninja|gcc|clang|msvc|rustc|pytest|unittest|jest|vitest|playwright|node\s+--test|npm\s+test|pip\s+install|x86|x64|arm64|hook\s+(?:de\s+)?fonte|font\s+hook|pointer\s+patch|patch\s+(?:vwf|x86|binario)|codec|parser|tokenizer|ast\b|refactor|refator\w*|stack\s*trace|compil(?:ar|e|acao)|debug(?:ar|ging)?|depurar|depuracao|unit\s+tests?|testes?\s+unitarios?|integration\s+tests?|teste\s+de\s+integracao|mcp\s+servers?|cli\s+tool|api\s+endpoint|sql\b|database|schema|migration|docker|kubernetes)\b/,
      /\b(?:implement(?:ar|e)?|corrig(?:ir|a)\s+(?:os?\s+)?(?:bugs?|crash(?:es)?|deadlocks?|hooks?|codecs?|parsers?|scripts?|codigo)|fix\s+(?:the\s+)?(?:bugs?|crash(?:es)?|deadlocks?|hooks?|codecs?|parsers?|scripts?|code)|escrever\s+(?:codigo|script|testes?)|write\s+(?:code|script|tests?)|programar|codar)\b/,
      /\b(?:ocr|ete\s+textur|texturas?\s+ete|outpaint(?:ing)?|colab|sdxl|flux|nf4|upscale|4x\s+hd|despill|atst|uv\s+iou|atlas\s+pack(?:ing)?|quantiz(?:acao|ation)|clut)\b/,
    ]) ||
    (hasAny(combined, [/\b(?:corrig(?:ir|a)\s+(?:os?\s+)?(?:erros?|falhas?)|fix\s+(?:the\s+)?errors?)\b/]) &&
      !hasTranslationErrorContext);
  const mechanicalGametransTool = mechanicalGametransToolEarly;
  const hasVwfShorten = /\bvwf_shorten_overflows\b/.test(combined);
  const hasBatchTranslationSignal =
    hasVwfShorten ||
    hasAny(combined, [
      /\/revisar-traducao\b/,
      /\b(?:revisar-traducao|triage_legacy|align_legacy|voice_blind_audit|l10n_shards(?:[\\/]+shard_\d+)?|polished_locked_ids|oral_flow_verdict|diagnostico_v2|polish_existing)\b/,
      /\b(?:stage\s*3[ab]|etapa\s*3[ab]|blind\s+(?:spoken\s+)?table-?read|leitura\s+(?:oral|em\s+voz\s+alta)\s+cega|monotonic\s+blind\s+a\/b\s+judge|juiz\s+cego\s+a\/b)\b/,
      /\b(?:anti-?voice-?bleed|voice[- ]bleed|voice_similarity_alerts|voice\s+contrast|contraste\s+de\s+vozes)\b/,
      /\bauditoria\s+(?:cega\s+)?(?:d[eao]s?\s+|n[ao]s?\s+|em\s+)?(?:traduc(?:ao|oes)|localizacao|voz(?:es)?|editorial|literaria|dialogos?|falas?|roteiro)\b/,
      /\b(?:revisao\s*(?:,|e)\s*)?auditoria\s*(?:,|e)\s*(?:revisao|polimento|elevacao)\s+(?:d[eao]s?\s+)?(?:traduc(?:ao|oes)|localizacao|dialogos?|falas?|roteiro)\b/,
      /\b(?:polimento|elevacao)\s+(?:d[eao]s?\s+)?(?:traduc(?:ao|oes)|localizacao)\b/,
      /\b(?:analise\s+de\s+fidelidade|fidelity\s+analysis|rascunho\s+literario|literary\s+draft|localizador\s+literario)\b/,
      /\b(?:revisao\s+(?:de\s+traducao|editorial|literaria|de\s+vozes|de\s+traducao\s+legada)|(?:translation|editorial|literary)\s+(?:translation\s+)?(?:review|revision|polish)|legacy\s+translation\s+(?:review|revision|polish)|consenso\s+de\s+traducao)\b/,
      /\b(?:revisar|polir|elevar|polish|revise|audit(?:ar)?)\s+(?:(?:o|os|a|as|the|this|legacy|translated)\s+){0,3}(?:traducao|traducoes|translat\w*|dialogos?|dialog(?:ue)?s?|falas?|roteiro|l10n_shards(?:[\\/]+shard_\d+)?|(?:translated|localiz\w*|traduzid\w*|l10n|dialogue)\s+(?:lines?|scenes?|shards?|scripts?|texts?|textos?|cenas?|linhas?)|game\s+(?:dialogue|script\s+(?:lines?|scenes?|texts?)|lines?|scenes?|texts?)|cenas?\s+(?:r[123]|traduzidas?|do\s+jogo))\b/,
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
    /\b(?:biblia_serie|glossary_upsert|glossary_promote_to_series|glossario_serie|bible_sync)\b/,
    /\b(?:create|build|author|write|draft|update|edit|expand|add|sync|promote|establish|lock|bootstrap|complete|fill|gerar|gere|criar|crie|construir|construa|montar|monte|atualizar|atualize|editar|edite|expandir|expanda|adicionar|adicione|sincronizar|sincronize|promover|promova|travar|trave|definir|defina|completar|preencher)\s+(?:100%\s+(?:of|dos|das)\s+|the\s+|a\s+|o\s+|an\s+|all\s+|todos?\s+|todas?\s+|os\s+|as\s+|dos\s+|das\s+|new\s+|living\s+|localization\s+|series\s+|recurring\s+|recorrentes\s+|novo\s+|vivo\s+|sua\s+|our\s+){0,4}(?:glossary|glossario(?:\.md)?|bible|biblia(?:\.md)?|biblia\s+de\s+localizacao|biblia\s+da\s+serie|localization\s+bible|series\s+bible|voice\s*profiles?)\b/,
  ]);
  const hasGlossaryTerm = /\b(?:glossario(?:\.md)?|glossary|biblia(?:\.md)?|localization\s+bible|series\s+bible|biblia\s+de\s+localizacao|biblia\s+da\s+serie)\b/.test(combined);
  const isPhase0DiagnosticOnly =
    typeName === 'research' &&
    hasAny(combined, [/\b(?:diagnostico_v2|0-?token|somente\s+leitura|read-?only)\b/]) &&
    !hasAny(combined, [
      /\b(?:voice_blind_audit|anti-?voice-?bleed|voice[- ]bleed|differentiate|diferenciar|polish|polir|rewrit|reescrev)\b/,
    ]);
  const hasCrossSceneVoiceReview = hasAny(combined, [
    /\b(?:cross-?scene|passada\s+global|global\s+voice\s+pass|revisao\s+cross-?scene|voice_blind_audit|anti-?voice-?bleed|voice[- ]bleed|voice\s+contrast|contraste\s+de\s+vozes)\b/,
    /\bauditoria\s+(?:cega\s+)?(?:d[eao]s?\s+|n[ao]s?\s+|em\s+)?voz(?:es)?\b/,
  ]) || (!isPhase0DiagnosticOnly && /\bvoice_similarity_alerts\b/.test(combined));
  const hasLiteraryDomainContext =
    hasBatchTranslationSignal ||
    hasExplicitGlossaryAuthoring ||
    hasGlossaryTerm ||
    hasCrossSceneVoiceReview ||
    hasAny(combined, [
      /\b(?:traduz\w*|traduc\w*|tradui\w*|translat\w*|localiz\w*|literari[ao]s?|literary|editorial|prosa|prose|versoes\s+literarias|scene_submit_step|scene_next)\b/,
    ]);
  const step123InPrompt = /\b(?:(?:passo|step)\s*[123]|(?:stage|etapa)\s*3[ab]?)\b/.test(combined);
  const isStep123 =
    hasAny(combined, [
      /\b(?:passo|step)\s*[123]\s*(?:[:\-–(]|\b)\s*(?:analise\s+de\s+fidelidade|fidelidade|fidelity|rascunho\s+literario|literary\s+draft|localizador\s+literario|revisao\s+editorial|editorial|traduz|traducao|translat|localiz|cena|scene|dialog)/,
      /(?:fidelidade|fidelity|localizador\s+literario|literary\s+draft|revisao\s+editorial|editorial\s+review|gametrans|scene_submit_step|scene_next|traduzir|traducao|localizacao|translat|localization)[\s\S]{0,80}\b(?:passo|step)\s*[123]\b/,
      /\b(?:stage|etapa)\s*3[ab]\b/,
    ]) ||
    (step123InPrompt && hasBatchTranslationSignal);
  const hasStep4OrTieBreaker =
    hasAny(combined, [/\bdesempate\s+cego\b/]) ||
    (hasAny(combined, [/\b(?:passo|step)\s*4\b/, /\btie-?breaker\b/]) && hasLiteraryDomainContext);
  const isStep1Only =
    /\b(?:passo|step)\s*1\b/.test(combined) && !/\b(?:passo|step)\s*[234]\b/.test(combined);
  const hasPoetryJokeOrPun =
    !isStep1Only &&
    hasAny(combined, [
      /\b(?:poemas?|poemes?|poesia|poesie|poetry|poetic[ao]?s?|poetically|poeticamente|poetique|versos?|verses?|rimas?|rhymes?|rhyming|piadas?|jokes?|joking|chistes?|blagues?|trocadilhos?|puns?|punny|punning|word-?\s?play|double-?\s?entendres?|jogos?\s+de\s+palavras|juegos?\s+de\s+palabras|jeux?\s+de\s+mots?|jeu\s+de\s+mots?|duplos?\s+sentidos?|calembours?|shuangguan|kakekotoba|dajare|duilian|tanka|haiku|waka|kanshi|pansori|sijo|gikun|sonetos?|sonnets?|couplets?|limericks?|baladas?|ballads?|trovas?|homofon\w*|homophon\w*|comedia|comedy|comedic|gags?)\b/,
      /(?<!\b(?:bom|mau|mal|sem|estado\s+de|mudanca\s+de|good|bad|ill|out\s+of)\s+)\bhumor(?:istic[ao]s?)?\b/,
      /(?:駄洒落|だじゃれ|ダジャレ|掛詞|掛け詞|双関|双关|雙關|対聯|对联|對聯|俳句|短歌|和歌|川柳|落語)/,
    ]) &&
    hasLiteraryDomainContext;
  const hasKeySceneOrTieBreaker =
    hasStep4OrTieBreaker ||
    (hasCrossSceneVoiceReview && hasLiteraryDomainContext) ||
    hasAny(combined, [
      /\babertura\s+literaria\b/,
      /\b(?:stage\s*3[ab]|etapa\s*3[ab]|blind\s+(?:spoken\s+)?table-?read|leitura\s+(?:oral|em\s+voz\s+alta)\s+cega|monotonic\s+blind\s+a\/b\s+judge|juiz\s+cego\s+a\/b|oral_flow_verdict)\b/,
    ]) ||
    (hasAny(combined, [
      /\b(?:cenas?-chave|cena-chave|key\s+scenes?|personagens?-chave|key[- ]characters?|climax|opening\s+cutscene|a\/b\s+judge)\b/,
      /\b(?:legacy\s+vs\.?\s+candidate|legado\s+vs\.?\s+(?:candidato|novo|polido))\b/,
    ]) &&
      hasLiteraryDomainContext);
  const hasExplicitTranslationAction =
    hasBatchTranslationSignal ||
    isStep123 ||
    hasPoetryJokeOrPun ||
    hasKeySceneOrTieBreaker ||
    hasAny(combined, [/\b(?:traduzir|traducir|traduire|translate|glossary_upsert|glossary_promote_to_series|bible_sync|scene_submit_step|vwf_shorten_overflows)\b/]);
  const hardTranslationExclusion =
    extremeSystems ||
    transactionalStorage ||
    highCraftFeature ||
    securityCrypto ||
    archOrRedesign ||
    isoReinsert ||
    workflowReviewOrPerf ||
    deepAuditOrRootCauseNonEdge ||
    (edgeCaseSweep && !hasBatchTranslationSignal && !hasKeySceneOrTieBreaker) ||
    codeBuildOrRefactorIntent ||
    mechanicalGametransTool ||
    isPhase0DiagnosticOnly ||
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
      hasPoetryJokeOrPun ||
      hasKeySceneOrTieBreaker ||
      isStep123);

  if (isLiteraryTranslation) {
    const effectiveRequestedSubagent = inferEffectiveRequestedSubagent(kind, requestedModel, parentModel);
    const isGlossaryReferenceOnly =
      !hasExplicitGlossaryAuthoring &&
      hasGlossaryTerm &&
      hasAny(combined, [
        /\b(?:follow(?:ing)?|us(?:e|ing)|per|with|respect(?:ing)?|against|according\s+to|check(?:ing)?|consult(?:ing)?|match(?:ing)?|adher(?:e|ing)\s+to|confront(?:ing)?|preserv(?:e|ing)|honor(?:ing)?)\s+(?:the\s+|our\s+|this\s+|existing\s+|locked\s+|travado\s+|series\s+|project\s+|localization\s+){0,3}(?:(?:bible|biblia(?:\.md)?)\s+(?:and|e)\s+(?:the\s+|o\s+|locked\s+|travado\s+){0,2})?(?:glossary|glossario(?:\.md)?|bible|biblia(?:\.md)?)\b/,
        /\b(?:segu(?:ir|indo|a)|us(?:ar|ando|e)|utiliz(?:ar|ando|e)|conforme|respeit(?:ar|ando|e)|consult(?:ar|ando|e)|mant(?:er|endo|enha)|verific(?:ar|ando|e)|confer(?:ir|indo|a)|chec(?:ar|ando|e)|preserv(?:ar|ando|e)|honr(?:ar|ando|e)|com\s+base\s+n[ao]|de\s+acordo\s+com|confront(?:ar|ando|o|e)?\s+(?:com|contra))\s+(?:o\s+|a\s+|nosso\s+|este\s+|existente\s+|atual\s+|travad[oa]\s+){0,3}(?:(?:biblia(?:\.md)?|bible)\s+(?:e|and)\s+(?:o\s+|a\s+|locked\s+|travado\s+){0,2})?(?:glossario(?:\.md)?|glossary|biblia(?:\.md)?|bible)\b/,
        /\b(?:(?:glossary|glossario(?:\.md)?)\s+(?:drift|drifts|fix|fixes|check|checks|alignment|enforcement|compliance)|(?:desvios?|correcoes?|alinhamento|conferencia|aderencia)(?:\s+\w+){0,2}\s+(?:de|do|no|ao|contra(?:\s+o)?)\s+(?:locked\s+|travado\s+)?(?:(?:voice\s*profiles?|biblia(?:\.md)?|bible)\s+(?:e|and)\s+(?:o\s+|a\s+|ao\s+|the\s+|locked\s+|travado\s+){0,2})?(?:glossario(?:\.md)?|glossary|biblia(?:\.md)?|bible)|alinhar\s+(?:ao|com\s+o)\s+(?:locked\s+|travado\s+)?(?:glossario(?:\.md)?|glossary))\b/,
      ]);
    const isBibleOrGlossary =
      /\b(?:glossary_upsert|glossary_promote_to_series|bible_sync)\b/.test(combined) ||
      (!step123InPrompt && !hasKeySceneOrTieBreaker && (hasExplicitGlossaryAuthoring || (!hasPoetryJokeOrPun && hasGlossaryTerm && !isGlossaryReferenceOnly)));

    // 1. Explicit Carbon override
    if (cfg.allowCarbonOnExplicitRequest && CARBON_OVERRIDE_RE.test(normPrompt)) {
      return {
        skipped: false,
        isTranslation: true,
        tierIndex: 5,
        modelId: TRANSLATION_BIBLE.modelId,
        family: TRANSLATION_BIBLE.family,
        effort: TRANSLATION_BIBLE.effort,
        subagentModel: TRANSLATION_BIBLE.subagentModel,
        label: TRANSLATION_BIBLE.label,
        score: 10,
        floorTier: 5,
        ceilingTier: 5,
        effectiveRequestedSubagent,
        reasons: [
          msg(lang, 'tradução literária com pedido explícito de Carbon', 'literary translation with explicit Carbon request'),
        ],
      };
    }

    // 2. Explicit Claude opt-in (when Claude is allowed & has quota)
    if (hasExplicitClaudeOptIn && !claudeBlocked) {
      const isMasterClaude = (isBibleOrGlossary || hasPoetryJokeOrPun || hasKeySceneOrTieBreaker || hasExplicitOpusRequest) && !hasExplicitSonnetRequest;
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
    //    - Poetry, Jokes, Puns -> Carbon High (most advanced model; Neon High if Carbon disabled)
    //    - Key Scenes, Cross-Scene Voice Review, Step 4 Tie-Breaker (~10%) -> Neon High
    //    - General Translation (Steps 1-3, gametrans batch, NPCs, UI, VWF shorten, ~88%) -> Helium High
    if (isBibleOrGlossary) {
      const useCarbonBible = cfg.allowCarbonForBible !== false && cfg.allowCarbonOnExplicitRequest !== false;
      const chosen = useCarbonBible ? TRANSLATION_BIBLE : TRANSLATION_KEY_SCENE;
      return {
        skipped: false,
        isTranslation: true,
        tierIndex: useCarbonBible ? 5 : null,
        modelId: chosen.modelId,
        family: chosen.family,
        effort: chosen.effort,
        subagentModel: chosen.subagentModel,
        label: chosen.label,
        score: useCarbonBible ? 10 : 9,
        floorTier: useCarbonBible ? 5 : null,
        ceilingTier: useCarbonBible ? 5 : null,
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

    if (hasPoetryJokeOrPun) {
      const useCarbonMaster = cfg.allowCarbonOnExplicitRequest !== false;
      const chosen = useCarbonMaster ? TRANSLATION_BIBLE : TRANSLATION_KEY_SCENE;
      return {
        skipped: false,
        isTranslation: true,
        tierIndex: useCarbonMaster ? 5 : null,
        modelId: chosen.modelId,
        family: chosen.family,
        effort: chosen.effort,
        subagentModel: chosen.subagentModel,
        label: chosen.label,
        score: useCarbonMaster ? 10 : 9,
        floorTier: useCarbonMaster ? 5 : null,
        ceilingTier: useCarbonMaster ? 5 : null,
        effectiveRequestedSubagent,
        reasons: [
          useCarbonMaster
            ? msg(
                lang,
                'poesia / piada / trocadilho → modelo mais avançado (Carbon High)',
                'poetry / joke / pun → most advanced model (Carbon High)',
              )
            : msg(
                lang,
                'poesia / piada / trocadilho (Carbon desabilitado) → Neon High',
                'poetry / joke / pun (Carbon disabled) → Neon High',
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
            'cenas-chave / revisão cross-scene / Passo 4 → Neon High',
            'key scenes / cross-scene review / Step 4 → Neon High',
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
    score += 7;
    floorTier = Math.max(floorTier, 4); // Neon XHigh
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
    tier1Boost += 1;
    floorTier = Math.max(floorTier, 1); // Hydrogen High
    reasons.push(msg(lang, 'código/quantização VWF/CLUT → Hydrogen High', 'VWF/CLUT code or quantization → Hydrogen High'));
  }

  // 6. Workflow Skills & Review Calibration -> 2-gear /auditoria (Neon High general, Neon XHigh critical), /desempenho on Neon High (TIERS[3]), /watcher on Helium XHigh (TIERS[2])
  const criticalAuditDomain =
    extremeSystems ||
    securityCrypto ||
    realtimeAudioDsp ||
    hasAny(combined, AUDITORIA_CRITICAL_PATTERNS);
  if (isAuditoria) {
    if (criticalAuditDomain) {
      score += 7;
      floorTier = Math.max(floorTier, 4); // Neon XHigh (2nd gear)
      reasons.push(
        msg(
          lang,
          'auditoria crítica (2ª marcha: recomp/GPU/concorrência/DSP/segurança/pré-release) → Neon XHigh',
          'critical repository audit (2nd gear: recomp/GPU/concurrency/DSP/security/max pre-release) → Neon XHigh',
        ),
      );
    } else {
      score += 5;
      floorTier = Math.max(floorTier, 3); // Neon High (1st gear)
      reasons.push(
        msg(
          lang,
          'auditoria geral de repositório/módulo (1ª marcha) → Neon High',
          'general repository/module audit (1st gear) → Neon High',
        ),
      );
    }
  } else if (isAnaliseReview) {
    if (criticalAnalise) {
      score += 7;
      floorTier = Math.max(floorTier, 4);
      reasons.push(msg(lang, 'revisão crítica (/analise/ponytail-review) → Neon XHigh', 'critical /analise review → Neon XHigh'));
    } else if (isLowTierAnalise) {
      tier1Boost += 2;
      floorTier = Math.max(floorTier, 1);
      reasons.push(msg(lang, 'revisão /analise de micro-edição/docs/CSS → Hydrogen High', 'micro-edit/docs/pure CSS /analise review → Hydrogen High'));
    } else {
      score += 5;
      floorTier = Math.max(floorTier, 3);
      reasons.push(msg(lang, 'revisão profunda (/analise/ponytail-review) → Neon High', 'deep /analise review → Neon High'));
    }
  } else if (hasAny(combined, [/(?:\/watcher\b|\b(?:watcher|objective\s+(?:task\s+)?watcher)\b)/])) {
    score += 3;
    floorTier = Math.max(floorTier, 2); // Helium XHigh
    reasons.push(msg(lang, 'verificação objetiva watcher → Helium XHigh', 'objective watcher verification → Helium XHigh'));
  }

  if (perfOrHardAlgo) {
    score += 5;
    floorTier = Math.max(floorTier, 3); // Neon High
    reasons.push(msg(lang, 'estudo/otimização de desempenho ou algoritmo difícil → Neon High', 'performance optimization / hard algorithm → Neon High'));
  }

  // 7. Debugging Root-Cause & Retry Escalation
  const activeCodeFixIntent =
    codeRewriteIntent ||
    hasAny(sanitizedForWriteIntent, [
      /\b(?:(?:implement|corrig|refator|otimiz|optimiz|reescrev|redesenh)\w*|fix|patch|edit|editar|escrever\s+(?:codigo|testes|script)|write\s+(?:code|tests?|script))\b/,
    ]);
  const rootCauseSubtleBug = hasAny(combined, [
    /\b(root\s+cause|causa\s+raiz|intermitente|intermittent|sem\s+pista|misterio|sutil|subtle\s+bugs?|heisenbugs?)\b/,
  ]);
  if (rootCauseSubtleBug || edgeCaseSweep) {
    if (typeName === 'research' && !activeCodeFixIntent) {
      score += 3;
      floorTier = Math.max(floorTier, 2); // Helium XHigh for read-only parallel sweeps
      reasons.push(
        msg(
          lang,
          'varredura somente leitura de bugs sutis/edge cases → Helium XHigh',
          'read-only subtle-bug / edge-case sweep → Helium XHigh',
        ),
      );
    } else if (rootCauseSubtleBug) {
      score += 5;
      floorTier = Math.max(floorTier, 3); // Neon High for active root-cause/heisenbug fixes
      reasons.push(
        msg(
          lang,
          'depuração de causa raiz / heisenbug / bug sutil → Neon High',
          'root-cause / heisenbug / subtle-bug debugging → Neon High',
        ),
      );
    } else {
      score += 3;
      floorTier = Math.max(floorTier, 2);
      reasons.push(msg(lang, 'análise de edge cases → Helium XHigh', 'edge-case analysis → Helium XHigh'));
    }
  }

  const neonXHighFailed =
    /\b(?:neon[\s_-]*(?:x[\s_-]*high\b|\(x[\s_-]*high\))[\s\S]{0,40}(?:falh\w*|fail(?:ed|ure|ing|s)?)|(?:falh\w*|fail(?:ed|ure|ing|s)?)[\s\S]{0,40}neon[\s_-]*(?:x[\s_-]*high\b|\(x[\s_-]*high\)))/.test(
      combined,
    );
  const neonHighFailed =
    /\b(?:neon[\s_-]*(?:high\b|\(high\))[\s\S]{0,40}(?:falh\w*|fail(?:ed|ure|ing|s)?)|(?:falh\w*|fail(?:ed|ure|ing|s)?)[\s\S]{0,40}neon[\s_-]*(?:high\b|\(high\))(?![\s_-]*x))/.test(
      combined,
    );
  const heliumXHighFailed =
    /\b(?:helium[\s_-]*(?:x[\s_-]*high\b|\(x[\s_-]*high\))[\s\S]{0,40}(?:falh\w*|fail(?:ed|ure|ing|s)?)|(?:falh\w*|fail(?:ed|ure|ing|s)?)[\s\S]{0,40}helium[\s_-]*(?:x[\s_-]*high\b|\(x[\s_-]*high\)))/.test(
      combined,
    );
  const bareNeonFailed =
    !neonHighFailed &&
    /\b(?:neon\s+(?:falh\w*|fail(?:ed|ure|ing|s)?)|(?:falh\w*|fail(?:ed|ure|ing|s)?)\s+(?:no\s+|com\s+|in\s+|on\s+|using\s+)?neon\b)/.test(
      combined,
    );
  const carbonRetryEscalation =
    neonXHighFailed ||
    bareNeonFailed ||
    hasAny(combined, [/\b(tentativa\s+3|3a\s+tentativa|attempt\s+3|third\s+attempt)\b/]);
  const retryEscalation =
    carbonRetryEscalation ||
    neonHighFailed ||
    heliumXHighFailed ||
    hasAny(combined, [
      /\b(falhou\s+novamente|failed\s+again|segunda\s+tentativa|second\s+attempt|retry|continua\s+(?:falhando|quebrado)|still\s+(?:failing|broken)|nao\s+funcionou|didn'?t\s+work|did\s+not\s+work|escalar|escalat(?:e|ion))\b/,
    ]);
  if (retryEscalation) {
    if (neonHighFailed || heliumXHighFailed) {
      score += 7;
      floorTier = Math.max(floorTier, 4); // Neon XHigh
      reasons.push(
        msg(
          lang,
          '2º retry / escalonamento para Neon XHigh após falha em Helium XHigh ou Neon High',
          '2nd retry / escalated to Neon XHigh after Helium XHigh or Neon High failure',
        ),
      );
    } else if (!carbonRetryEscalation) {
      score += 5;
      floorTier = Math.max(floorTier, 3); // Neon High
      reasons.push(
        msg(
          lang,
          '1º retry / escalonamento após falha anterior → Neon High',
          '1st retry / escalation after previous failure → Neon High',
        ),
      );
    }
  }

  // 8. Constraint & Acceptance Criteria Density
  const reqBullets = countMatches(normPrompt, /^\s*(?:\d+\.|[-*]\s+\[[ x]\])/gm);
  const wordCount = strippedPrompt.trim() ? strippedPrompt.trim().split(/\s+/).length : 0;
  if (reqBullets >= 5 || wordCount >= 180) {
    tier1Boost += 1;
    floorTier = Math.max(floorTier, 1); // Hydrogen High
    reasons.push(
      msg(
        lang,
        `alta densidade de requisitos (${reqBullets} itens, ${wordCount} palavras)`,
        `high requirement density (${reqBullets} items, ${wordCount} words)`,
      ),
    );
  } else if (reqBullets >= 2 || wordCount >= 65) {
    tier1Boost += 1;
    reasons.push(msg(lang, `escopo detalhado (${wordCount} palavras)`, `detailed scope (${wordCount} words)`));
  }
  score += Math.min(tier1Boost, 5);

  // 9. Explicit Carbon Override/Escalation Gate (TIERS[5] — strictly opt-in)
  const scaleVersion = cfg.tierScaleVersion === 2 ? 2 : 1;
  let maxAllowed = normalizeRouterTier(cfg.maxTier, DEFAULT_USER_CONFIG.maxTier, { role: 'max', scaleVersion });
  if (cfg.allowCarbonOnExplicitRequest && CARBON_OVERRIDE_RE.test(normPrompt)) {
    maxAllowed = 5;
    floorTier = 5;
    reasons.push(msg(lang, 'pedido explícito de Carbon', 'explicit Carbon request'));
  } else if (carbonRetryEscalation) {
    maxAllowed = 5;
    floorTier = Math.max(floorTier, 5);
    reasons.push(msg(lang, 'escalonamento para Carbon após falha em Neon (XHigh) / 3ª tentativa', 'escalated to Carbon after Neon (XHigh) failure / 3rd attempt'));
  }

  // Map aggregate score -> Pareto tier index without allowing stacked Tier 1 modifiers to spill above floorTier
  let rawTier;
  if (score <= 1) rawTier = 0; // Helium Medium
  else if (score <= 6) rawTier = 1; // Hydrogen High
  else if (score <= 8) rawTier = 2; // Helium XHigh
  else if (score <= 10) rawTier = 3; // Neon High
  else rawTier = 4; // Neon XHigh (Carbon at index 5 is strictly gated above)
  rawTier = Math.min(rawTier, Math.max(1, floorTier));

  const minAllowed = Math.min(normalizeRouterTier(cfg.minTier, DEFAULT_USER_CONFIG.minTier, { role: 'min', scaleVersion }), maxAllowed);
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

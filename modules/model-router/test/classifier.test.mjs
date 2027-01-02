import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_USER_CONFIG,
  inferSubagentTierFromModelName,
  isClaudeModelName,
  loadRouterConfig,
  normalizeRouterTier,
  resolveParentModelMeta,
  TIERS,
  VALID_MODEL_IDS,
} from '../lib/catalog.mjs';
import { classifyTask } from '../lib/classifier.mjs';
import { rewriteAgyCliCommand, rewriteCreateConversationCommand } from '../lib/rewriter.mjs';
import { processPreToolUse } from '../hooks/pre-tool-use.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.AGY_TOOLKIT_DISABLE_ACTIVITY = '1';
const cfgNoLog = { enabled: true, minTier: 0, maxTier: 4, tierScaleVersion: 2, allowCarbonOnExplicitRequest: true, logDecisions: false };

test('1. Trivial read-only & huge pasted log stay on Helium Medium (flash)', () => {
  const bigLog = '```\n' + 'INFO step ok\n'.repeat(120) + '```';
  const res = classifyTask({
    prompt: `Resuma os erros encontrados nesse log e liste os arquivos citados:\n${bigLog}`,
    typeName: 'research',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(res.modelId, 'gemini-helium-medium');
  assert.equal(res.subagentModel, 'flash');
});

test('2. UI visual screenshot verification maps to Helium Medium (flash)', () => {
  const res = classifyTask({
    prompt: 'Fotografar a tela principal nos estados vazia e cheia em janela escondida para conferir alinhamento e texto cortado.',
    role: 'UI Visual Checker',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(res.modelId, 'gemini-helium-medium');
  assert.equal(res.subagentModel, 'flash');
});

test('3. Non-trivial parser/algorithm/ETE pipeline scales to Hydrogen High', () => {
  const res = classifyTask({
    prompt: 'Implemente o parser de binário VWF com índice de busca binária e pipeline de validação de texturas ETE em 4 arquivos.',
    workspace: 'share',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(res.modelId, 'gemini-4-hydrogen-high');
  assert.equal(res.subagentModel, 'Gemini Hydrogen (High)');
});

test('4. Localization Bible/Glossary lands on Carbon High, while watcher stays on Helium XHigh', () => {
  const resBible = classifyTask({
    prompt: 'Crie a Bíblia de Localização e Glossário garantindo tom narrativo e alto valor de prosa para os diálogos do capítulo 1.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(resBible.modelId, 'gemini-4-carbon-high');
  assert.equal(resBible.isTranslation, true);
  assert.equal(resBible.subagentModel, 'Gemini Carbon (High)');

  const resWatcher = classifyTask({
    prompt: 'Rode o watcher sobre o diff atual e verifique requisitos objetivos.',
    role: 'Objective Watcher',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(resWatcher.modelId, 'gemini-helium-xhigh');
  assert.equal(resWatcher.isTranslation, false);
  assert.equal(resWatcher.subagentModel, 'Gemini Helium (XHigh)');
});

test('5. Critical recomp/Vulkan/security require Neon XHigh; MVCC/WAL routes to Neon High; standalone crc32/compaction stays Hydrogen High', () => {
  const recomp = classifyTask({
    prompt: 'Investigue e corrija o deadlock no DMA do SPU2 e sincronização de shaders Vulkan no ps2recomp.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(recomp.modelId, 'gemini-4-neon-xhigh');
  assert.equal(recomp.subagentModel, 'Gemini Neon (XHigh)');

  const mvcc = classifyTask({
    prompt: 'Implemente engine transacional MVCC com WAL CRC32, crash recovery e snapshot isolation.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(mvcc.modelId, 'gemini-4-neon-high');
  assert.equal(mvcc.subagentModel, 'Gemini Neon (High)');

  const crcHelper = classifyTask({
    prompt: 'Implemente helper single-file de checksum crc32, compaction e atomic write com fsync.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(crcHelper.modelId, 'gemini-4-hydrogen-high');
  assert.equal(crcHelper.subagentModel, 'Gemini Hydrogen (High)');

  const mvccDeadlock = classifyTask({
    prompt: 'Corrija o deadlock e race condition no engine transacional MVCC/WAL.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(mvccDeadlock.modelId, 'gemini-4-neon-xhigh');
  assert.equal(mvccDeadlock.subagentModel, 'Gemini Neon (XHigh)');
});

test('6. Full repository audit scales to Neon XHigh (Pareto surgical ceiling)', () => {
  const res = classifyTask({
    prompt: 'Execute auditoria completa com ponytail-audit em todo o repositório buscando race condition e falhas de segurança.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(res.modelId, 'gemini-4-neon-xhigh');
  assert.equal(res.subagentModel, 'Gemini Neon (XHigh)');
});

test('7. Carbon is gated unless explicitly requested or third-retry escalated', () => {
  const normal = classifyTask({
    prompt: 'Refatore o sistema de filas e testes unitários.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.notEqual(normal.modelId, 'gemini-4-carbon-high');

  const explicit = classifyTask({
    prompt: 'Revisão literária final dos diálogos principais [use-carbon].',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(explicit.modelId, 'gemini-4-carbon-high');
});

test('8. Respects opt-out tags, A/B benchmark prompts, image-generator and browser default', () => {
  assert.equal(classifyTask({ prompt: 'Recomp [keep-model]', requestedModel: 'flash', config: cfgNoLog }).skipped, true);
  assert.equal(
    classifyTask({
      prompt: 'Implemente fila MVCC',
      lastUserInput: 'Faça um teste A/B com Neon Medium e Helium High',
      config: cfgNoLog,
    }).skipped,
    true,
  );
  assert.equal(classifyTask({ prompt: 'Gere capa', typeName: 'image-generator', config: cfgNoLog }).skipped, true);

  const browserRes = classifyTask({
    prompt: 'Analise a pagina de configuracao oauth complexa no site',
    typeName: 'browser',
    requestedModel: 'flash_lite',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(browserRes.modelId, 'gemini-helium-medium');
  assert.equal(browserRes.subagentModel, 'flash');
});

test('9. PreToolUse overwrites mismatched invoke_subagent Model (including legacy flash_lite -> flash/pro)', () => {
  const downgrade = processPreToolUse(
    {
      toolCall: {
        name: 'invoke_subagent',
        args: {
          TypeName: 'research',
          Role: 'Repo Lister',
          Prompt: 'Listar arquivos da pasta src e contar linhas.',
          Model: 'inherit',
        },
      },
      modelName: 'gemini-4-carbon-high',
    },
    cfgNoLog,
  );
  assert.equal(downgrade.decision, 'allow');
  assert.equal(downgrade.overwrite?.Model, 'flash');

  const upgradeFromLite = processPreToolUse(
    {
      toolCall: {
        name: 'invoke_subagent',
        args: {
          TypeName: 'research',
          Role: 'Repo Lister',
          Prompt: 'Listar arquivos da pasta src e contar linhas.',
          Model: 'flash_lite',
        },
      },
      modelName: 'gemini-4-neon-high',
    },
    cfgNoLog,
  );
  assert.equal(upgradeFromLite.decision, 'allow');
  assert.equal(upgradeFromLite.overwrite?.Model, 'flash');

  const upgrade = processPreToolUse(
    {
      toolCall: {
        name: 'invoke_subagent',
        args: {
          TypeName: 'self',
          Role: 'Concurrency Fixer',
          Prompt: 'Corrigir race condition e deadlock no WAL CRC32 do psxrecomp.',
          Model: 'flash_lite',
        },
      },
      modelName: 'gemini-helium-medium',
    },
    cfgNoLog,
  );
  assert.equal(upgrade.overwrite?.Model, 'Gemini Neon (XHigh)');
});

test('10. Rewrites agy CLI and CreateConversation HTTP commands cleanly', () => {
  const cli = rewriteAgyCliCommand('agy --model gemini-4-carbon-high -p "Listar os arquivos da pasta docs"', {
    config: cfgNoLog,
  });
  assert.equal(cli.changed, true);
  assert.match(cli.commandLine, /--model gemini-helium-medium/);
  assert.doesNotMatch(cli.commandLine, /carbon/);

  const nonSession = rewriteAgyCliCommand('agy plugin list', { config: cfgNoLog });
  assert.equal(nonSession.changed, false);

  const http = rewriteCreateConversationCommand(
    `curl -sS http://localhost:60301/product.v1.ConversationService/CreateConversation -d '{"title":"SPU2","model":"flash_lite","prompt":[{"text":"Corrigir deadlock no SPU2 e pipeline Vulkan"}]}'`,
    { config: cfgNoLog },
  );
  assert.equal(http.changed, true);
  assert.match(http.commandLine, /"model":"gemini-4-neon-xhigh"/);
});

test('11. Swarm PreToolUse sets model per worker brief', () => {
  const out = processPreToolUse(
    {
      toolCall: {
        name: 'swarm',
        args: {
          action: 'add',
          name: 'vulkan-fix',
          workspace: 'share',
          brief: 'Corrigir sincronização de barreira Vulkan e shaders SPIR-V no GS.',
        },
      },
    },
    cfgNoLog,
  );
  assert.equal(out.decision, 'allow');
  assert.equal(out.overwrite?.model, 'gemini-4-neon-xhigh');
});

test('12. Live stdin hook execution and MCP server stdio handshake pass', () => {
  const hookInput = JSON.stringify({
    toolCall: {
      name: 'invoke_subagent',
      args: {
        TypeName: 'research',
        Role: 'Log Reader',
        Prompt: 'Resuma esse log de build.',
        Model: 'inherit',
      },
    },
    modelName: 'gemini-4-neon-high',
  });
  const hookOutRaw = execFileSync('node', ['hooks/pre-tool-use.mjs'], {
    cwd: PLUGIN_ROOT,
    input: hookInput,
    encoding: 'utf8',
    env: { ...process.env, PLUGIN_DATA: path.join(os.tmpdir(), 'model-router-test-data') },
  });
  const hookOut = JSON.parse(hookOutRaw);
  assert.equal(hookOut.decision, 'allow');
  assert.equal(hookOut.overwrite?.Model, 'flash');

  const mcpOutRaw = execFileSync('node', ['bin/server.mjs'], {
    cwd: PLUGIN_ROOT,
    input:
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      }) +
      '\n' +
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) +
      '\n' +
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'route_prompt', arguments: { prompt: 'Corrigir deadlock SPU2 no ps2recomp' } },
      }) +
      '\n',
    encoding: 'utf8',
  });
  const lines = mcpOutRaw.trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(lines[0].result.serverInfo.name, 'model-router');
  assert.equal(lines[1].result.tools.length, 7);
  const modelVisible = lines[1].result.tools.filter((t) => !t._meta?.ui?.visibility?.every((v) => v === 'app'));
  assert.equal(modelVisible.length, 4);
  const routeResult = JSON.parse(lines[2].result.content[0].text);
  assert.equal(routeResult.modelId, 'gemini-4-neon-xhigh');
});

test('13. Visual inspectors & routine research subagents never over-promote to pro', () => {
  const inspetor1 = classifyTask({
    role: 'Inspetor Visual Cenas Piloto VP',
    typeName: 'self',
    requestedModel: 'flash_lite',
    prompt: 'Inspecione as imagens de arquitetura de cenário e confira alinhamento e bordas sem artefatos nas cenas piloto.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(inspetor1.subagentModel, 'flash');

  const inspetor2 = classifyTask({
    role: 'Inspetor Telas 2D VP',
    typeName: 'self',
    requestedModel: 'flash_lite',
    prompt: 'Confira as telas 2D renderizadas no ps2recomp em VRAM e verifique se há corte ou sobreposição.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(inspetor2.subagentModel, 'flash');

  const waveVerifier = classifyTask({
    role: 'Wave 3 6x Visual Verifier',
    typeName: 'research',
    requestedModel: 'flash',
    prompt: 'Verifique visualmente as capturas 6x das texturas CLUT no ps2recomp comparando original e resultado.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(waveVerifier.subagentModel, 'flash');

  // Critical /analise ponytail-review escalates cross-model to Neon XHigh regardless of lower parent
  const analiseReview = classifyTask({
    role: 'Pre-Merge Code Reviewer',
    typeName: 'research',
    requestedModel: 'flash',
    parentModel: 'gemini-4-neon-high',
    prompt: 'Execute analise do diff com ponytail-review no ps2recomp buscando deadlock e race condition.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(analiseReview.subagentModel, 'Gemini Neon (XHigh)');
  assert.equal(analiseReview.modelId, 'gemini-4-neon-xhigh');
});

test('14. Regression: Portuguese write verbs, bare "analise" in research, and safe CLI/HTTP rewrites', () => {
  // "buscar ... e corrigir" must NOT be capped as read-only!
  const fixCrit = classifyTask({
    prompt: 'Buscar o deadlock no WAL e corrigir o race condition no SPU2.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(fixCrit.subagentModel, 'Gemini Neon (XHigh)');

  // Routine research saying "Analise esse log" must NOT promote to pro!
  const routineRes = classifyTask({
    typeName: 'research',
    prompt: 'Analise este arquivo de log e resuma os avisos.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.notEqual(routineRes.subagentModel, 'pro');

  // rewriteAgyCliCommand must NOT strip --model from inside quoted prompt nor touch chained commands
  const cliPromptFlag = rewriteAgyCliCommand(
    'agy -p "Testar flag --model flash no CLI" && echo "--model keep"',
    { config: cfgNoLog },
  );
  assert.equal(cliPromptFlag.changed, true);
  assert.match(cliPromptFlag.commandLine, /Testar flag --model flash no CLI/);
  assert.match(cliPromptFlag.commandLine, /&& echo "--model keep"/);

  // rewriteCreateConversationCommand must NOT break on piped jq '{id}'
  const pipedHttp = rewriteCreateConversationCommand(
    `curl -sS http://localhost:60301/product.v1.ConversationService/CreateConversation -d '{"title":"SPU2","model":"flash_lite","prompt":[{"text":"Corrigir deadlock no SPU2 e Vulkan"}]}' | jq '{id}'`,
    { config: cfgNoLog },
  );
  assert.equal(pipedHttp.changed, true);
  assert.match(pipedHttp.commandLine, /\| jq '\{id\}'$/);
});

test('15. Full English prompt parity across tiers, visual QA cap, A/B benchmark opt-out, and Carbon escalation', () => {
  // Read-only English log summary -> Helium Medium (flash)
  const enRead = classifyTask({
    prompt: 'Summarize the build log warnings and list all files in src.',
    typeName: 'research',
    kind: 'subagent',
    lang: 'en',
    config: cfgNoLog,
  });
  assert.equal(enRead.modelId, 'gemini-helium-medium');
  assert.equal(enRead.subagentModel, 'flash');

  // Visual screenshot QA in English -> capped at flash (Helium Medium/High)
  const enVisual = classifyTask({
    prompt: 'Take screenshots of the settings page in empty state and check alignment, clipped text, and hover/focus.',
    role: 'UI Visual Reviewer',
    kind: 'subagent',
    lang: 'en',
    config: cfgNoLog,
  });
  assert.equal(enVisual.subagentModel, 'flash');

  // Localization bible & narrative prose in English -> Carbon High (Translation Master)
  const enProse = classifyTask({
    prompt: 'Create a localization bible and glossary with high prose quality to translate dialogues for chapter 1.',
    kind: 'session',
    lang: 'en',
    config: cfgNoLog,
  });
  assert.equal(enProse.modelId, 'gemini-4-carbon-high');
  assert.equal(enProse.isTranslation, true);
  assert.equal(enProse.subagentModel, 'Gemini Carbon (High)');

  // Deep pre-merge code review in English with race conditions -> Neon XHigh
  const enReview = classifyTask({
    prompt: 'Run a deep code review of the diff looking for subtle edge cases and race conditions.',
    typeName: 'research',
    kind: 'subagent',
    lang: 'en',
    config: cfgNoLog,
  });
  assert.equal(enReview.subagentModel, 'Gemini Neon (XHigh)');

  // English A/B benchmark opt-out
  const enBench = classifyTask({
    prompt: 'Implement transactional WAL',
    lastUserInput: 'Run an A/B test to compare models Neon High and Helium High',
    lang: 'en',
    config: cfgNoLog,
  });
  assert.equal(enBench.skipped, true);

  // Explicit English Carbon request and third-attempt escalation
  const enCarbonExplicit = classifyTask({
    prompt: 'Final editorial review of opening cutscene dialogues, use carbon for maximum literary prose.',
    kind: 'session',
    lang: 'en',
    config: cfgNoLog,
  });
  assert.equal(enCarbonExplicit.modelId, 'gemini-4-carbon-high');

  const enCarbonRetry = classifyTask({
    prompt: 'The fix failed again on attempt 3 and neon failed to resolve the deadlock, escalate it.',
    kind: 'session',
    lang: 'en',
    config: cfgNoLog,
  });
  assert.equal(enCarbonRetry.modelId, 'gemini-4-carbon-high');
});

test('16. /analise post-commit review, /auditoria briefs, and bundled review guides stay intact', () => {
  const analiseBrief = classifyTask({
    role: 'Clean Code Reviewer',
    typeName: 'research',
    requestedModel: 'inherit',
    prompt: '/analise — pre-merge review / post-commit review (ponytail-review). Diff salvo em scratch/analise-diff.patch.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(analiseBrief.subagentModel, 'Gemini Neon (High)');
  assert.equal(analiseBrief.modelId, 'gemini-4-neon-high');
  assert.equal(analiseBrief.isTranslation, false);

  const auditBrief = classifyTask({
    role: 'Repo Auditor core',
    typeName: 'research',
    requestedModel: 'inherit',
    prompt: 'Auditoria de repositório (ponytail-audit). Área: modules/.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(auditBrief.subagentModel, 'Gemini Neon (High)');
  assert.equal(auditBrief.modelId, 'gemini-4-neon-high');

  const repoRoot = path.resolve(PLUGIN_ROOT, '..', '..');
  for (const rel of [
    'skills/analise/SKILL.md',
    'skills/analise/references/ponytail-review.md',
    'skills/analise/references/guias/AVISOS.md',
    'skills/analise/references/guias/rust.md',
    'skills/analise/references/guias/c.md',
    'skills/analise/references/guias/cpp.md',
    'skills/analise/references/guias/js-ts.md',
    'skills/analise/references/guias/python.md',
    'skills/analise/references/guias/powershell.md',
    'skills/auditoria/SKILL.md',
    'skills/auditoria/references/ponytail-audit.md',
  ]) {
    const full = path.join(repoRoot, rel);
    assert.ok(fs.existsSync(full), `missing bundled review dependency: ${rel}`);
    assert.ok(fs.statSync(full).size > 200, `empty bundled review dependency: ${rel}`);
  }
});


test('17. Regression: /watcher -> Helium XHigh; /desempenho -> Neon High (Vulkan -> Neon XHigh); full /analise uses asymmetric cross-model routing', () => {
  // Full verbatim /watcher brief (TypeName="research", Model="inherit", includes git status, build log, and UI check clause)
  const watcherFull = classifyTask({
    role: 'Objective Task Watcher',
    typeName: 'research',
    requestedModel: 'inherit',
    parentModel: 'gemini-4-neon-high',
    prompt: [
      'Repositório: K:\\src\\Prisma',
      'Evidências declaradas: git status --short limpo, log de build: out.log',
      'Política do Watcher (só leitura — não editar arquivos nem rodar builds):',
      '1. Verifique os arquivos alterados e as saídas reais de teste/build antes de contestar qualquer item.',
      '2. Conteste SOMENTE lacunas objetivas comprovadas, incluindo alteração de UI/layout/texto sem evidência de conferência visual por subagente (alinhamento de UI/textos, sobreposição e corte).',
    ].join('\n'),
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(watcherFull.subagentModel, 'Gemini Helium (XHigh)');
  assert.equal(watcherFull.modelId, 'gemini-helium-xhigh');

  const watcherHookOut = processPreToolUse(
    {
      toolCall: {
        name: 'invoke_subagent',
        args: {
          TypeName: 'research',
          Model: 'inherit',
          Role: 'Objective Task Watcher',
          Prompt: 'Política do Watcher (só leitura): Verifique os arquivos alterados e conferência visual (alinhamento e sobreposição).',
        },
      },
      modelName: 'gemini-4-neon-high',
    },
    cfgNoLog,
  );
  assert.equal(watcherHookOut.overwrite?.Model, 'Gemini Helium (XHigh)', 'watcher inheriting from pro parent should route to Helium XHigh');

  const watcherNoOp = processPreToolUse(
    {
      toolCall: {
        name: 'invoke_subagent',
        args: {
          TypeName: 'research',
          Model: 'Gemini Helium (XHigh)',
          Role: 'Objective Task Watcher',
          Prompt: 'Política do Watcher (só leitura): Verifique os arquivos alterados.',
        },
      },
      modelName: 'gemini-helium-xhigh',
    },
    cfgNoLog,
  );
  assert.equal(watcherNoOp.overwrite, undefined, 'watcher already requesting Gemini Helium (XHigh) must not trigger redundant overwrite');

  // Full /analise brief mentioning visual QA check clause upgrades Helium XHigh parent cross-model to Neon High (never clamped to flash)
  const analiseFull = classifyTask({
    role: 'Clean Code Reviewer',
    typeName: 'research',
    requestedModel: 'pro',
    parentModel: 'gemini-helium-xhigh',
    prompt: '/analise — pre-merge review (ponytail-review). Duas partes: "Fez o que ela pediu" (se UI tocada=sim, conferir evidência de verificação visual) e "Qualidade".',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(analiseFull.subagentModel, 'Gemini Neon (High)');
  assert.equal(analiseFull.modelId, 'gemini-4-neon-high');

  // /desempenho study research subagent routes to Neon High (not clamped to flash); Vulkan GPU study stays on Neon XHigh
  const perfStudy = classifyTask({
    role: 'Performance Researcher',
    typeName: 'research',
    requestedModel: 'pro',
    prompt: 'Estudo de desempenho (/desempenho): meça onde o tempo vai por passe e feche a conta do atraso contra a referência.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(perfStudy.subagentModel, 'Gemini Neon (High)');
  assert.equal(perfStudy.modelId, 'gemini-4-neon-high');

  const perfVulkanStudy = classifyTask({
    role: 'Vulkan Performance Researcher',
    typeName: 'research',
    requestedModel: 'pro',
    prompt: 'Estudo de desempenho (/desempenho): meça onde o tempo vai por passe no GS Vulkan e feche a conta do atraso contra a referência.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(perfVulkanStudy.subagentModel, 'Gemini Neon (XHigh)');
  assert.equal(perfVulkanStudy.modelId, 'gemini-4-neon-xhigh');

  // Helium XHigh explicit request on critical research must NOT be downgraded to flash
  const xhighResearch = classifyTask({
    role: 'Architecture Researcher',
    typeName: 'research',
    requestedModel: 'Gemini Helium (XHigh)',
    prompt: 'Mapeie a arquitetura e redesign do subsistema de filas e protocolo.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(xhighResearch.subagentModel, 'Gemini Helium (XHigh)');
  assert.equal(xhighResearch.modelId, 'gemini-helium-xhigh');

  // Deep systems research without explicit flash cap stays on Neon XHigh, while explicit Model="flash" lookup respects flash
  const deepSys = classifyTask({
    role: 'SPU2 DMA Analyzer',
    typeName: 'research',
    requestedModel: 'inherit',
    parentModel: 'gemini-4-neon-xhigh',
    prompt: 'Analise a sincronização de DMA do SPU2 e interrupções R5900 no ps2recomp.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(deepSys.subagentModel, 'Gemini Neon (XHigh)');

  const explicitFlashSys = classifyTask({
    role: 'Quick Symbol Finder',
    typeName: 'research',
    requestedModel: 'flash',
    prompt: 'Explique onde a struct do SPU2 está declarada no ps2recomp.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(explicitFlashSys.subagentModel, 'flash');
});

test('18. Pareto TIERS (6 entries: Helium Mid, Hydrogen High, Helium XHigh, Neon High, Neon XHigh, Carbon High), legacy v1->v2 migration, and VALID_MODEL_IDS', () => {
  assert.equal(TIERS.length, 6);
  assert.deepEqual(
    TIERS.map((t) => t.modelId),
    [
      'gemini-helium-medium',
      'gemini-4-hydrogen-high',
      'gemini-helium-xhigh',
      'gemini-4-neon-high',
      'gemini-4-neon-xhigh',
      'gemini-4-carbon-high',
    ],
  );

  // Helium, Hydrogen & Neon variants remain valid for lockModel=true manual overrides
  for (const id of [
    'gemini-helium-low',
    'gemini-helium-high',
    'gemini-helium-xhigh',
    'gemini-4-hydrogen-low',
    'gemini-4-hydrogen-medium',
    'gemini-4-hydrogen-high',
    'gemini-4-hydrogen-xhigh',
    'gemini-4-neon-medium',
    'gemini-4-neon-high',
    'gemini-4-neon-xhigh',
  ]) {
    assert.ok(VALID_MODEL_IDS.has(id), `expected VALID_MODEL_IDS to retain ${id}`);
  }

  // Exact invoke_subagent enum mapping without collapsing High/XHigh into Medium
  assert.equal(inferSubagentTierFromModelName('gemini-helium-low'), 'flash_lite');
  assert.equal(inferSubagentTierFromModelName('gemini-helium-medium'), 'flash');
  assert.equal(inferSubagentTierFromModelName('gemini-helium-high'), 'Gemini Helium (High)');
  assert.equal(inferSubagentTierFromModelName('gemini-helium-xhigh'), 'Gemini Helium (XHigh)');
  assert.equal(inferSubagentTierFromModelName('Gemini Helium (XHigh)'), 'Gemini Helium (XHigh)');
  assert.equal(inferSubagentTierFromModelName('gemini-4-hydrogen-low'), 'Gemini Hydrogen (Low)');
  assert.equal(inferSubagentTierFromModelName('gemini-4-hydrogen-medium'), 'Gemini Hydrogen (Medium)');
  assert.equal(inferSubagentTierFromModelName('gemini-4-hydrogen-high'), 'Gemini Hydrogen (High)');
  assert.equal(inferSubagentTierFromModelName('gemini-4-neon-high'), 'Gemini Neon (High)');
  assert.equal(inferSubagentTierFromModelName('gemini-4-neon-xhigh'), 'Gemini Neon (XHigh)');
  assert.equal(inferSubagentTierFromModelName('gemini-4-carbon-high'), 'Gemini Carbon (High)');

  const legacyFlashRes = classifyTask({
    role: 'Quick Symbol Finder',
    typeName: 'research',
    requestedModel: 'gemini-4-hydrogen-medium',
    prompt: 'Explique onde a struct do SPU2 está declarada no ps2recomp.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(legacyFlashRes.subagentModel, 'flash');
  assert.equal(legacyFlashRes.modelId, 'gemini-helium-medium');

  const legacyReadRes = classifyTask({
    role: 'Repo Lister',
    typeName: 'research',
    requestedModel: 'gemini-4-hydrogen-medium',
    prompt: 'Listar arquivos da pasta src e resumir o log.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(legacyReadRes.subagentModel, 'flash');
  assert.equal(legacyReadRes.modelId, 'gemini-helium-medium');

  // Legacy v1 (scaleVersion=1) -> v2 (0..5 Pareto scale) and explicit v2 normalization
  assert.equal(normalizeRouterTier(2, 4, { role: 'max', scaleVersion: 1 }), 2);
  assert.equal(normalizeRouterTier(3, 4, { role: 'max', scaleVersion: 1 }), 4);
  assert.equal(normalizeRouterTier(4, 4, { role: 'max', scaleVersion: 1 }), 5);
  assert.equal(normalizeRouterTier(5, 4, { role: 'max', scaleVersion: 1 }), 4);
  assert.equal(normalizeRouterTier(6, 4, { role: 'max', scaleVersion: 1 }), 5);
  assert.equal(normalizeRouterTier(3, 0, { role: 'min', scaleVersion: 1 }), 4);
  assert.equal(normalizeRouterTier(4, 0, { role: 'min', scaleVersion: 1 }), 4);
  assert.equal(normalizeRouterTier(5, 0, { role: 'min', scaleVersion: 1 }), 4);
  assert.equal(normalizeRouterTier(6, 0, { role: 'min', scaleVersion: 1 }), 4);

  assert.equal(normalizeRouterTier(3, 4, { role: 'max', scaleVersion: 2 }), 3);
  assert.equal(normalizeRouterTier(4, 4, { role: 'max', scaleVersion: 2 }), 4);
  assert.equal(normalizeRouterTier(5, 4, { role: 'max', scaleVersion: 2 }), 5);
  assert.equal(normalizeRouterTier(6, 4, { role: 'max', scaleVersion: 2 }), 5);
  assert.equal(normalizeRouterTier(6, 0, { role: 'min', scaleVersion: 2 }), 4);
  assert.equal(normalizeRouterTier(null, 4, { role: 'max', scaleVersion: 2 }), 4);
  assert.equal(normalizeRouterTier('', 4, { role: 'max', scaleVersion: 2 }), 4);
  assert.equal(normalizeRouterTier('   ', 4, { role: 'max', scaleVersion: 2 }), 4);
  assert.equal(normalizeRouterTier(false, 4, { role: 'max', scaleVersion: 2 }), 4);
  assert.equal(normalizeRouterTier(true, 4, { role: 'max', scaleVersion: 2 }), 4);
  assert.equal(normalizeRouterTier([], 4, { role: 'max', scaleVersion: 2 }), 4);

  // loadRouterConfig migrates legacy model-router.json cleanly onto tierScaleVersion=2
  const tmpCfg = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mr-legacy-'));
  const prevCfgDir = process.env.AGY_TOOLKIT_CONFIG_DIR;
  process.env.AGY_TOOLKIT_CONFIG_DIR = tmpCfg;
  try {
    fs.writeFileSync(path.join(tmpCfg, 'model-router.json'), JSON.stringify({ enabled: true, minTier: 4, maxTier: 5 }), 'utf8');
    const cClamp = loadRouterConfig();
    assert.equal(cClamp.tierScaleVersion, 2);
    assert.equal(cClamp.minTier, 4);
    assert.equal(cClamp.maxTier, 4);

    fs.writeFileSync(path.join(tmpCfg, 'model-router.json'), JSON.stringify({ enabled: true, minTier: 0, maxTier: 3 }), 'utf8');
    const cLegacyV1 = loadRouterConfig();
    assert.equal(cLegacyV1.tierScaleVersion, 2);
    assert.equal(cLegacyV1.minTier, 0);
    assert.equal(cLegacyV1.maxTier, 4);

    fs.writeFileSync(path.join(tmpCfg, 'model-router.json'), JSON.stringify({ enabled: true, minTier: 5, maxTier: 5 }), 'utf8');
    const c1 = loadRouterConfig();
    assert.equal(c1.minTier, 4);
    assert.equal(c1.maxTier, 4);
    assert.equal(c1.allowClaudeForTranslation, true);
    assert.equal(c1.claudeQuotaExhausted, false);

    fs.writeFileSync(path.join(tmpCfg, 'model-router.json'), JSON.stringify({ enabled: true, minTier: 0, maxTier: 6 }), 'utf8');
    const c2 = loadRouterConfig();
    assert.equal(c2.minTier, 0);
    assert.equal(c2.maxTier, 5);

    fs.writeFileSync(
      path.join(tmpCfg, 'model-router.json'),
      JSON.stringify({ enabled: true, tierScaleVersion: 2, minTier: 0, maxTier: 3 }),
      'utf8',
    );
    const cV2 = loadRouterConfig();
    assert.equal(cV2.tierScaleVersion, 2);
    assert.equal(cV2.maxTier, 3);

    fs.writeFileSync(
      path.join(tmpCfg, 'model-router.json'),
      JSON.stringify({ enabled: true, allowClaudeForTranslation: false, claudeQuotaExhausted: true }),
      'utf8',
    );
    const c3 = loadRouterConfig();
    assert.equal(c3.tierScaleVersion, 2);
    assert.equal(c3.maxTier, 4);
    assert.equal(c3.allowClaudeForTranslation, false);
    assert.equal(c3.claudeQuotaExhausted, true);
  } finally {
    if (prevCfgDir === undefined) delete process.env.AGY_TOOLKIT_CONFIG_DIR;
    else process.env.AGY_TOOLKIT_CONFIG_DIR = prevCfgDir;
    fs.rmSync(tmpCfg, { recursive: true, force: true });
  }
});

test('19. Literary translation master & key tasks route to Carbon High (Bible/Glossary/poetry/jokes/puns), Neon High (key scenes/Step 4/cross-scene), and Claude Opus on opt-in', () => {
  assert.equal(DEFAULT_USER_CONFIG.allowClaudeForTranslation, true);
  assert.equal(DEFAULT_USER_CONFIG.preferClaudeForTranslation, false);
  assert.equal(DEFAULT_USER_CONFIG.claudeQuotaExhausted, false);
  assert.equal(isClaudeModelName('claude-opus-5-5-high'), true);
  assert.equal(isClaudeModelName('claude-sonnet-5-5-high'), true);
  assert.equal(isClaudeModelName('gemini-4-neon-high'), false);

  const glossaryLock = classifyTask({
    prompt: 'Execute glossary_upsert e glossary_promote_to_series para travar os termos da série em glossario_serie.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(glossaryLock.modelId, 'gemini-4-carbon-high');
  assert.equal(glossaryLock.subagentModel, 'Gemini Carbon (High)');
  assert.equal(glossaryLock.isTranslation, true);

  const poetryAndPuns = classifyTask({
    prompt: 'Traduzir as cenas-chave do clímax, poemas e trocadilhos da abertura literária.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(poetryAndPuns.modelId, 'gemini-4-carbon-high');
  assert.equal(poetryAndPuns.subagentModel, 'Gemini Carbon (High)');
  assert.equal(poetryAndPuns.isTranslation, true);

  const jokesAndPuns = classifyTask({
    prompt: 'Passo 2: traduzir a piada e o trocadilho da cena sc_14 (JP -> PT-BR).',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(jokesAndPuns.modelId, 'gemini-4-carbon-high');
  assert.equal(jokesAndPuns.subagentModel, 'Gemini Carbon (High)');
  assert.equal(jokesAndPuns.isTranslation, true);

  const keyScenes = classifyTask({
    prompt: 'Traduzir as cenas-chave do clímax da abertura literária.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(keyScenes.modelId, 'gemini-4-neon-high');
  assert.equal(keyScenes.subagentModel, 'Gemini Neon (High)');
  assert.equal(keyScenes.isTranslation, true);

  const harmlessWords = classifyTask({
    prompt: 'Traduzir o diálogo sobre punishment, punctuation, universe e primary magic na cena sc_15 (EN -> PT-BR).',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(harmlessWords.modelId, 'gemini-helium-high');
  assert.equal(harmlessWords.isTranslation, true);

  // Step 1-only rubric mentioning poems/puns must stay on Helium High
  const step1Rubric = classifyTask({
    prompt: 'Passo 1: análise de fidelidade da cena sc_16 garantindo que poemas e trocadilhos não se percam (JP -> PT-BR).',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(step1Rubric.modelId, 'gemini-helium-high');
  assert.equal(step1Rubric.isTranslation, true);

  // Bible/Glossary authoring mentioning poetry/puns still respects allowCarbonForBible=false
  const bibleWithPoemsNoCarbon = classifyTask({
    prompt: 'Atualizar a Bíblia de Localização com regras para poemas e trocadilhos.',
    kind: 'session',
    config: { ...cfgNoLog, allowCarbonForBible: false },
  });
  assert.equal(bibleWithPoemsNoCarbon.modelId, 'gemini-4-neon-high');
  assert.equal(bibleWithPoemsNoCarbon.isTranslation, true);

  // ES/FR/CJK joke/pun/poetry terms route to Carbon High
  const esFrPun = classifyTask({
    prompt: 'Traducir un chiste con juego de palabras y blague con calembour en la escena sc_17.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(esFrPun.modelId, 'gemini-4-carbon-high');
  assert.equal(esFrPun.isTranslation, true);

  const step4TieBreaker = classifyTask({
    prompt: 'Passo 4: desempate cego entre as versões literárias da cena sc_099.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(step4TieBreaker.modelId, 'gemini-4-neon-high');
  assert.equal(step4TieBreaker.isTranslation, true);

  const crossScene = classifyTask({
    prompt: 'Revisão cross-scene de coerência de voz dos personagens principais na localização.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(crossScene.modelId, 'gemini-4-neon-high');
  assert.equal(crossScene.isTranslation, true);

  const explicitOpusTranslation = classifyTask({
    prompt: 'Traduzir os diálogos da cena sc_12 (ZH -> EN) com Opus.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(explicitOpusTranslation.modelId, 'claude-opus-5-5-high');
  assert.equal(explicitOpusTranslation.isTranslation, true);
});

test('20. Batch translation (Steps 1-3, gametrans, ZH->EN, JP->PT-BR, VWF budget, vwf_shorten_overflows) routes to Helium High (or Sonnet on [use-claude])', () => {
  const step1 = classifyTask({
    prompt: 'Passo 1: análise de fidelidade dos diálogos da cena sc_01 (ZH -> EN).',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(step1.modelId, 'gemini-helium-high');
  assert.equal(step1.subagentModel, 'Gemini Helium (High)');
  assert.equal(step1.isTranslation, true);

  const step2MixedConstraints = classifyTask({
    prompt: 'Passo 2 (localizador literário): traduzir cenas sc_010..sc_020 (ZH -> EN) respeitando Glossário e orçamento VWF <= 184 px, salvando em sc_010.json e biblia.md via scene_submit_step.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(step2MixedConstraints.modelId, 'gemini-helium-high');
  assert.equal(step2MixedConstraints.isTranslation, true);

  const step3Editorial = classifyTask({
    prompt: 'Passo 3: revisão editorial e coerência de voz das linhas traduzidas (JP -> PT-BR) no gametrans.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(step3Editorial.modelId, 'gemini-helium-high');
  assert.equal(step3Editorial.isTranslation, true);

  const vwfShorten = classifyTask({
    prompt: 'Execute vwf_shorten_overflows nas falas que estouraram 184px mantendo registro.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(vwfShorten.modelId, 'gemini-helium-high');
  assert.equal(vwfShorten.isTranslation, true);

  const claudeOptIn = classifyTask({
    prompt: 'Passo 2: traduzir cenas sc_01..sc_05 (JP -> PT-BR) [use-claude].',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(claudeOptIn.modelId, 'claude-sonnet-5-5-high');
  assert.equal(claudeOptIn.isTranslation, true);
});

test('21. Non-translation code/codec/review/QA tasks NEVER use Opus or Sonnet and overwrite explicit Claude flags', () => {
  const codecHook = classifyTask({
    prompt: 'Implemente msg_codec.py e patch VWF x86 em l10n_hook.cpp para suportar textos de tradução.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(codecHook.isTranslation, false);
  assert.equal(isClaudeModelName(codecHook.modelId), false);
  assert.equal(codecHook.modelId, 'gemini-4-hydrogen-high');

  const analiseL10n = classifyTask({
    prompt: '/analise — post-commit review (ponytail-review) das mudanças de localização e hooks.',
    typeName: 'research',
    kind: 'subagent',
    parentModel: 'gemini-4-neon-high',
    config: cfgNoLog,
  });
  assert.equal(analiseL10n.isTranslation, false);
  assert.equal(analiseL10n.subagentModel, 'Gemini Neon (High)');
  assert.equal(analiseL10n.modelId, 'gemini-4-neon-high');

  const visualQaL10n = classifyTask({
    prompt: 'QA visual: fotografar telas traduzidas em janela escondida para conferir alinhamento e texto cortado.',
    role: 'UI Visual Checker',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(visualQaL10n.isTranslation, false);
  assert.equal(visualQaL10n.modelId, 'gemini-helium-medium');

  const lookupTranslationFiles = classifyTask({
    prompt: 'Listar os arquivos da pasta traducao e resumir o log de build.',
    typeName: 'research',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(lookupTranslationFiles.isTranslation, false);
  assert.equal(lookupTranslationFiles.modelId, 'gemini-helium-medium');

  // agy CLI passing --model claude-opus-5-5-high on a code task MUST be overwritten to Gemini
  const cliBlocked = rewriteAgyCliCommand('agy --model claude-opus-5-5-high -p "Corrigir deadlock SPU2"', {
    config: cfgNoLog,
  });
  assert.equal(cliBlocked.changed, true);
  assert.match(cliBlocked.commandLine, /--model gemini-4-neon-xhigh/);
  assert.doesNotMatch(cliBlocked.commandLine, /claude-opus/);

  // CreateConversation HTTP passing claude-sonnet on a code task MUST be overwritten to Gemini
  const httpBlocked = rewriteCreateConversationCommand(
    `curl -sS http://localhost:60301/product.v1.ConversationService/CreateConversation -d '{"title":"Codec","model":"claude-sonnet-5-5-high","prompt":[{"text":"Implemente saf_codec.py com testes unitários"}]}'`,
    { config: cfgNoLog },
  );
  assert.equal(httpBlocked.changed, true);
  assert.match(httpBlocked.commandLine, /"model":"gemini-4-hydrogen-high"/);

  // swarm add passing claude-sonnet-5-5-high on a code task MUST be overwritten to Gemini
  const swarmBlocked = processPreToolUse(
    {
      toolCall: {
        name: 'swarm',
        args: {
          action: 'add',
          name: 'codec-dev',
          model: 'claude-sonnet-5-5-high',
          brief: 'Implemente dat_codec.py e testes unitários de ponteiros VWF.',
        },
      },
    },
    cfgNoLog,
  );
  assert.equal(swarmBlocked.overwrite?.model, 'gemini-4-hydrogen-high');

  // Casual user mention of "setar o modelo" must not allow code tasks to stay on Opus
  const casualBypass = rewriteAgyCliCommand('agy --model claude-opus-5-5-high -p "Refatorar parser em parser.mjs"', {
    lastUserInput: 'Veja onde setar o modelo no script',
    config: cfgNoLog,
  });
  assert.equal(casualBypass.changed, true);
  assert.match(casualBypass.commandLine, /--model gemini-4-hydrogen-high/);
});

test('22. invoke_subagent with Claude parent preserves/forces inherit for translation and forces flash/pro outside translation', () => {
  // Translation subagent inside Claude Sonnet parent keeps Model='inherit' (no downgrade to 'pro')
  const keepInherit = processPreToolUse(
    {
      toolCall: {
        name: 'invoke_subagent',
        args: {
          TypeName: 'self',
          Role: 'Scene Translator',
          Prompt: 'Passo 2: traduzir os diálogos da cena sc_04 (ZH -> EN) no gametrans.',
          Model: 'inherit',
        },
      },
      modelName: 'claude-sonnet-5-5-high',
    },
    cfgNoLog,
  );
  assert.equal(keepInherit.decision, 'allow');
  assert.equal(keepInherit.overwrite, undefined);

  // Translation subagent mistakenly requested as 'pro' inside Claude Opus parent is forced back to 'inherit'
  const forceInherit = processPreToolUse(
    {
      toolCall: {
        name: 'invoke_subagent',
        args: {
          TypeName: 'self',
          Role: 'Editorial Reviewer',
          Prompt: 'Passo 3: revisão editorial das cenas do capítulo 2 (JP -> PT-BR).',
          Model: 'pro',
        },
      },
      modelName: 'claude-opus-5-5-high',
    },
    cfgNoLog,
  );
  assert.equal(forceInherit.decision, 'allow');
  assert.equal(forceInherit.overwrite?.Model, 'inherit');

  // Non-translation read-only subagent with Model='inherit' inside Claude parent MUST be overwritten to 'flash'
  const nonTransFlash = processPreToolUse(
    {
      toolCall: {
        name: 'invoke_subagent',
        args: {
          TypeName: 'research',
          Role: 'Repo Lister',
          Prompt: 'Listar arquivos da pasta scenes e resumir o log.',
          Model: 'inherit',
        },
      },
      modelName: 'claude-opus-5-5-high',
    },
    cfgNoLog,
  );
  assert.equal(nonTransFlash.overwrite?.Model, 'flash');

  // Non-translation critical code subagent with Model='inherit' inside Claude parent MUST be overwritten to Neon XHigh (not left on inherit!)
  const nonTransPro = processPreToolUse(
    {
      toolCall: {
        name: 'invoke_subagent',
        args: {
          TypeName: 'self',
          Role: 'SPU2 Fixer',
          Prompt: 'Corrigir deadlock SPU2 e barreira Vulkan no ps2recomp.',
          Model: 'inherit',
        },
      },
      modelName: 'claude-opus-5-5-high',
    },
    cfgNoLog,
  );
  assert.equal(nonTransPro.overwrite?.Model, 'Gemini Neon (XHigh)');
});

test('23. Claude quota fallback via config or prompt tags falls back cleanly to Gemini Pareto translation ladder', () => {
  const exhaustedCfg = { ...cfgNoLog, preferClaudeForTranslation: true, claudeQuotaExhausted: true };
  const fbConfig = classifyTask({
    prompt: 'Crie a Bíblia de Localização e Glossário do capítulo 1.',
    kind: 'session',
    config: exhaustedCfg,
  });
  assert.equal(fbConfig.modelId, 'gemini-4-carbon-high');
  assert.equal(fbConfig.isTranslation, true);

  const disabledCfg = { ...cfgNoLog, preferClaudeForTranslation: true, allowClaudeForTranslation: false };
  const fbDisabled = classifyTask({
    prompt: 'Passo 2: traduzir diálogos da cena sc_02 (ZH -> EN).',
    kind: 'session',
    config: disabledCfg,
  });
  assert.equal(fbDisabled.modelId, 'gemini-helium-high');
  assert.equal(fbDisabled.isTranslation, true);

  const fbTag = classifyTask({
    prompt: 'Passo 2: traduzir cenas-chave e poemas da cena sc_03 (ZH -> EN) [use-claude] [claude-quota-fallback].',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(fbTag.modelId, 'gemini-4-carbon-high');
  assert.equal(fbTag.isTranslation, true);

  // Inside a Claude parent, quota fallback on a general translation subagent switches Model='inherit' -> 'Gemini Helium (High)'
  const fbSubagent = processPreToolUse(
    {
      toolCall: {
        name: 'invoke_subagent',
        args: {
          TypeName: 'self',
          Role: 'Scene Translator',
          Prompt: 'Traduzir diálogos da cena sc_04 (ZH -> EN) [no-claude].',
          Model: 'inherit',
        },
      },
      modelName: 'claude-opus-5-5-high',
    },
    cfgNoLog,
  );
  assert.equal(fbSubagent.overwrite?.Model, 'Gemini Helium (High)');
});

test('24. Regression: positive translation rewrites and strict gating for Passo 4/tie-breaker/opening cutscene/gametrans tools/fidelity/rewrite', () => {
  // Positive rewrites: wrong model -> Helium High / Neon High / Carbon High in literary translation
  const cliGeneral = rewriteAgyCliCommand(
    'agy --model gemini-helium-medium -p "Passo 2: traduzir os diálogos da cena sc_10 (ZH -> EN) via scene_submit_step"',
    { config: cfgNoLog },
  );
  assert.equal(cliGeneral.changed, true);
  assert.match(cliGeneral.commandLine, /--model gemini-helium-high/);

  const cliBible = rewriteAgyCliCommand(
    'agy -p "Crie a Bíblia de Localização e Glossário garantindo tom narrativo para o capítulo 1."',
    { config: cfgNoLog },
  );
  assert.equal(cliBible.changed, true);
  assert.match(cliBible.commandLine, /--model gemini-4-carbon-high/);

  const httpGeneral = rewriteCreateConversationCommand(
    `curl -sS http://localhost:60301/product.v1.ConversationService/CreateConversation -d '{"title":"Passo 2","model":"gemini-4-neon-high","prompt":[{"text":"Passo 2: traduzir cenas sc_01..sc_05 (JP -> PT-BR)"}]}'`,
    { config: cfgNoLog },
  );
  assert.equal(httpGeneral.changed, true);
  assert.match(httpGeneral.commandLine, /"model":"gemini-helium-high"/);

  const swarmTieBreak = processPreToolUse(
    {
      toolCall: {
        name: 'swarm',
        args: {
          action: 'add',
          name: 'tie-breaker',
          model: 'gemini-helium-high',
          brief: 'Passo 4: desempate cego entre as versões literárias da cena sc_099.',
        },
      },
    },
    cfgNoLog,
  );
  assert.equal(swarmTieBreak.overwrite?.model, 'gemini-4-neon-high');

  // Achado 1: non-translation Passo 4 / Step 4 / tie-breaker / opening cutscene MUST NOT leak to translation
  for (const [label, input] of [
    ['Passo 4 non-translation', { prompt: 'Passo 4: verificar se os arquivos foram atualizados e rodar smoke test.', kind: 'session' }],
    ['Step 4 tie-breaker research', { prompt: 'Step 4: check the tie-breaker rule in port selection.', typeName: 'research', kind: 'subagent' }],
    ['opening cutscene research', { prompt: 'Investigate opening cutscene audio stutter in research.', typeName: 'research', kind: 'subagent' }],
    ['opening cutscene non-translation', { prompt: 'Verificar se a opening cutscene está sincronizada.', kind: 'session' }],
  ]) {
    const res = classifyTask({ ...input, config: cfgNoLog });
    assert.equal(res.isTranslation, false, `${label} leaked to translation`);
    assert.equal(isClaudeModelName(res.modelId), false, `${label} leaked to Claude (${res.modelId})`);
  }

  // Achado 2: literary translation using reescreva/rewrite or corrigir erro/fix error stays on Helium High / Neon High
  const reescrevaProse = classifyTask({
    prompt: 'Reescreva os diálogos da cena sc_05 com alto valor de prosa e tom narrativo.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(reescrevaProse.modelId, 'gemini-helium-high');
  assert.equal(reescrevaProse.isTranslation, true);

  const rewriteOpening = classifyTask({
    prompt: 'Rewrite the translated dialogues of the opening cutscene for better literary prose.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(rewriteOpening.modelId, 'gemini-4-neon-high');
  assert.equal(rewriteOpening.isTranslation, true);

  const corrigirErroTrad = classifyTask({
    prompt: 'Corrigir erro de tradução nas falas da cena sc_08 mantendo coerência de voz.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(corrigirErroTrad.modelId, 'gemini-helium-high');
  assert.equal(corrigirErroTrad.isTranslation, true);

  const fixErrorTrad = classifyTask({
    prompt: 'Fix error in the literary translation of scene sc_08.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(fixErrorTrad.modelId, 'gemini-helium-high');
  assert.equal(fixErrorTrad.isTranslation, true);

  // Achado 3: fidelity analysis with resumir/versão/verificar se (without Passo 1-3) stays on Helium High
  const fidelityNoStep = classifyTask({
    prompt: 'Análise de fidelidade das falas da cena sc_05 (ZH -> EN): verificar se há omissões, resumir desvios e comparar com a versão anterior.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(fidelityNoStep.modelId, 'gemini-helium-high');
  assert.equal(fidelityNoStep.isTranslation, true);

  const fidelityResearchNoStep = classifyTask({
    prompt: 'Fidelity analysis of scene sc_05: check if tone shifted and summarize the translated version.',
    typeName: 'research',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(fidelityResearchNoStep.modelId, 'gemini-helium-high');
  assert.equal(fidelityResearchNoStep.isTranslation, true);

  // Achado 4: mechanical gametrans commands never route to Claude
  for (const prompt of [
    'Execute fmv_align no gametrans para alinhar legendas do disco 1.',
    'Rode backup_sync do glossário e traduções no gametrans.',
    'Chame export_translation_pack para empacotar a tradução literária.',
  ]) {
    const res = classifyTask({ prompt, kind: 'session', config: cfgNoLog });
    assert.equal(res.isTranslation, false, `mechanical gametrans leaked: ${prompt}`);
    assert.equal(isClaudeModelName(res.modelId), false, `mechanical gametrans got Claude: ${prompt}`);
  }

  // Achado 6: TIERS[3]/TIERS[4] descriptions reflect engineering/fallback rather than claiming Bíblia/Glossário
  assert.doesNotMatch(TIERS[3].purpose, /Bíblia\/Glossário/i);
  assert.doesNotMatch(TIERS[4].purpose, /Bíblia\/Glossário/i);
  assert.doesNotMatch(TIERS[4].purposeEn, /localization bible\/glossary/i);
});

test('25. Helium XHigh handles architecture/inserir-iso; Neon High handles root-cause & 1st retry; Helium XHigh/Neon High failure escalates to Neon XHigh', () => {
  for (const [label, prompt] of [
    ['architecture', 'Defina a arquitetura e redesign do subsistema de eventos.'],
    ['inserir-iso', 'Reinserir tabela de ponteiros de texto e gerar patch xdelta via inserir-iso.'],
  ]) {
    const res = classifyTask({ prompt, kind: 'subagent', config: cfgNoLog });
    assert.equal(res.modelId, 'gemini-helium-xhigh', `${label} should route to gemini-helium-xhigh`);
    assert.equal(res.subagentModel, 'Gemini Helium (XHigh)', `${label} subagentModel mismatch`);
  }

  for (const [label, prompt] of [
    ['root-cause', 'Investigue a causa raiz e edge cases desse bug intermitente.'],
    ['first retry', 'O ajuste falhou novamente na segunda tentativa, faça retry.'],
  ]) {
    const res = classifyTask({ prompt, kind: 'subagent', config: cfgNoLog });
    assert.equal(res.modelId, 'gemini-4-neon-high', `${label} should route to gemini-4-neon-high`);
    assert.equal(res.subagentModel, 'Gemini Neon (High)', `${label} subagentModel mismatch`);
  }

  const security = classifyTask({
    prompt: 'Revise vulnerabilidade OAuth/JWT e criptografia HMAC.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(security.modelId, 'gemini-4-neon-xhigh');
  assert.equal(security.subagentModel, 'Gemini Neon (XHigh)');

  const afterXHighFail = classifyTask({
    prompt: 'A correção com Helium XHigh falhou no parser principal, escalar agora.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(afterXHighFail.modelId, 'gemini-4-neon-xhigh');
  assert.equal(afterXHighFail.subagentModel, 'Gemini Neon (XHigh)');

  const afterXHighFailReversed = classifyTask({
    prompt: 'A segunda tentativa falhou mesmo usando Helium XHigh.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(afterXHighFailReversed.modelId, 'gemini-4-neon-xhigh');
  assert.equal(afterXHighFailReversed.subagentModel, 'Gemini Neon (XHigh)');

  // Regression: Helium (XHigh) in parentheses before period/EOL (no other retry keyword) escalates to Neon XHigh
  const parenXHighFail = classifyTask({
    prompt: 'A correção falhou no Helium (XHigh).',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(parenXHighFail.modelId, 'gemini-4-neon-xhigh');
  assert.equal(parenXHighFail.subagentModel, 'Gemini Neon (XHigh)');

  // Regression: Hydrogen High / Helium High failure escalates to Neon High (1st retry), NOT Neon XHigh or Helium XHigh
  const afterHighFail = classifyTask({
    prompt: 'A correção com Hydrogen High falhou, faça retry.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(afterHighFail.modelId, 'gemini-4-neon-high');
  assert.equal(afterHighFail.subagentModel, 'Gemini Neon (High)');

  // Regression: Neon High / Neon (High) failure escalates to Neon XHigh (2nd retry), NOT Carbon High
  const afterNeonHighFail = classifyTask({
    prompt: 'A correção com Neon High falhou, faça retry.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(afterNeonHighFail.modelId, 'gemini-4-neon-xhigh');
  assert.equal(afterNeonHighFail.subagentModel, 'Gemini Neon (XHigh)');

  const afterNeonHighParenFail = classifyTask({
    prompt: 'The fix failed using Neon (High).',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(afterNeonHighParenFail.modelId, 'gemini-4-neon-xhigh');
  assert.equal(afterNeonHighParenFail.subagentModel, 'Gemini Neon (XHigh)');

  // Regression: Neon XHigh / Neon (XHigh) failure escalates to Carbon High (3rd retry)
  const afterNeonXHighFail = classifyTask({
    prompt: 'A correção com Neon (XHigh) falhou no bug.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(afterNeonXHighFail.modelId, 'gemini-4-carbon-high');
  assert.equal(afterNeonXHighFail.subagentModel, 'Gemini Carbon (High)');

  // Regression: multi-file parser + tests + workspace=share stays on Hydrogen High
  const ordinaryMulti = classifyTask({
    prompt: 'Refatore o parser de cache em múltiplos arquivos e adicione testes unitários.',
    workspace: 'share',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(ordinaryMulti.modelId, 'gemini-4-hydrogen-high');
  assert.equal(ordinaryMulti.subagentModel, 'Gemini Hydrogen (High)');

  // Regression: research subagent for inserir-iso reaches Helium XHigh
  const isoResearch = classifyTask({
    prompt: 'Analise a tabela de ponteiros de texto e patch xdelta do inserir-iso.',
    typeName: 'research',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(isoResearch.modelId, 'gemini-helium-xhigh');
  assert.equal(isoResearch.subagentModel, 'Gemini Helium (XHigh)');

  // Regression: legacy unversioned { minTier: 4, maxTier: 5 } clamps minTier <= maxTier (never jumps to Carbon)
  const clampedCfg = { enabled: true, minTier: 4, maxTier: 5, allowCarbonOnExplicitRequest: true, logDecisions: false };
  const clampedList = classifyTask({
    prompt: 'Liste os arquivos do repo.',
    typeName: 'research',
    kind: 'subagent',
    config: clampedCfg,
  });
  assert.equal(clampedList.modelId, 'gemini-4-neon-xhigh');
  assert.notEqual(clampedList.modelId, 'gemini-4-carbon-high');
});

test('26. Asymmetric /analise routing, Carbon/Orchestrator inherit guard, 2-gear /auditoria brief, and agy-vision QA cap', () => {
  // resolveParentModelMeta covers Pareto tiers, synonyms, Hydrogen, Orchestrator, Claude, and empty/unknown
  assert.equal(resolveParentModelMeta('gemini-helium-medium')?.modelId, 'gemini-helium-medium');
  assert.equal(resolveParentModelMeta('Helium High')?.modelId, 'gemini-helium-high');
  assert.equal(resolveParentModelMeta('Gemini Helium (XHigh)')?.modelId, 'gemini-helium-xhigh');
  assert.equal(resolveParentModelMeta('helium x-high')?.modelId, 'gemini-helium-xhigh');
  assert.equal(resolveParentModelMeta('Neon High')?.modelId, 'gemini-4-neon-high');
  assert.equal(resolveParentModelMeta('Neon XHigh')?.modelId, 'gemini-4-neon-xhigh');
  assert.equal(resolveParentModelMeta('Carbon High')?.modelId, 'gemini-4-carbon-high');
  assert.equal(resolveParentModelMeta('Carbon High')?.isCarbonOrOrchestrator, true);
  assert.equal(resolveParentModelMeta('gemini-pro-orchestrator')?.isCarbonOrOrchestrator, true);
  assert.equal(resolveParentModelMeta('Orchestrator (Carbon)')?.isCarbonOrOrchestrator, true);
  assert.equal(resolveParentModelMeta('gemini-4-hydrogen-high')?.modelId, 'gemini-4-hydrogen-high');
  assert.equal(resolveParentModelMeta('claude-sonnet-5-5-high')?.isClaude, true);
  assert.equal(resolveParentModelMeta('claude-opus-5-5-high')?.isClaude, true);
  assert.equal(resolveParentModelMeta('pro')?.modelId, 'gemini-4-neon-xhigh');
  assert.equal(resolveParentModelMeta('flash')?.modelId, 'gemini-helium-medium');
  assert.equal(resolveParentModelMeta('flash_lite')?.modelId, 'gemini-helium-low');
  assert.equal(resolveParentModelMeta('flash-lite')?.modelId, 'gemini-helium-low');
  assert.equal(resolveParentModelMeta('flash lite')?.modelId, 'gemini-helium-low');
  assert.equal(resolveParentModelMeta(''), null);
  assert.equal(resolveParentModelMeta('unknown-model-xyz'), null);
  assert.equal(inferSubagentTierFromModelName('helium x-high'), 'Gemini Helium (XHigh)');
  assert.equal(inferSubagentTierFromModelName('helium-x-high'), 'Gemini Helium (XHigh)');
  assert.equal(inferSubagentTierFromModelName('gemini-4-hydrogen-xhigh'), 'Gemini Hydrogen (XHigh)');
  assert.equal(inferSubagentTierFromModelName('gemini-helium (x-high)'), 'Gemini Helium (XHigh)');

  // Generic deep code review without /analise follows normal domain scoring
  const genericReview = classifyTask({
    prompt: 'Run a deep code review of README wording typos.',
    typeName: 'research',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(genericReview.modelId, 'gemini-helium-medium');
  assert.equal(genericReview.subagentModel, 'flash');

  // Broad Portuguese "analise completa/profunda" on critical domains is not hijacked into /analise inherit
  const spu2Deadlock = classifyTask({
    prompt: 'Faca uma analise completa do deadlock no SPU2.',
    typeName: 'research',
    parentModel: 'gemini-helium-medium',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(spu2Deadlock.modelId, 'gemini-4-neon-xhigh');
  assert.equal(spu2Deadlock.subagentModel, 'Gemini Neon (XHigh)');

  const vulkanClaude = classifyTask({
    prompt: 'Faca uma analise profunda do bug no shader Vulkan.',
    typeName: 'research',
    parentModel: 'claude-sonnet-5-5-high',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(vulkanClaude.modelId, 'gemini-4-neon-xhigh');
  assert.equal(vulkanClaude.subagentModel, 'Gemini Neon (XHigh)');

  // Hyphenated/underscored gemini-helium-xhigh failure escalates to Neon XHigh
  const hyphenRetry = classifyTask({
    prompt: 'A correcao com gemini-helium-xhigh falhou.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(hyphenRetry.modelId, 'gemini-4-neon-xhigh');
  assert.equal(hyphenRetry.subagentModel, 'Gemini Neon (XHigh)');

  assert.equal(resolveParentModelMeta('Neon High')?.tierIndex, 3);
  assert.equal(resolveParentModelMeta('Neon XHigh')?.tierIndex, 4);
  assert.equal(resolveParentModelMeta('Carbon High')?.tierIndex, 5);
  assert.equal(resolveParentModelMeta('pro')?.tierIndex, 4);
  assert.match(TIERS[4].purpose, /\/auditoria/i);

  // Asymmetric cross-model /analise across worker tiers + omitted parentModel
  for (const [parentModel, expectedId, expectedSubagent] of [
    ['gemini-helium-medium', 'gemini-4-hydrogen-high', 'Gemini Hydrogen (High)'],
    ['gemini-4-hydrogen-high', 'gemini-4-neon-high', 'Gemini Neon (High)'],
    ['gemini-helium-high', 'gemini-4-neon-high', 'Gemini Neon (High)'],
    ['gemini-helium-xhigh', 'gemini-4-neon-high', 'Gemini Neon (High)'],
    ['gemini-4-neon-high', 'gemini-4-neon-high', 'Gemini Neon (High)'],
    ['gemini-4-neon-xhigh', 'gemini-4-neon-xhigh', 'Gemini Neon (XHigh)'],
    ['claude-sonnet-5-5-high', 'gemini-4-neon-high', 'Gemini Neon (High)'],
    ['', 'gemini-4-neon-high', 'Gemini Neon (High)'],
  ]) {
    const res = classifyTask({
      role: 'Clean Code Reviewer',
      typeName: 'research',
      requestedModel: 'pro',
      parentModel,
      prompt: '/analise — post-session review (ponytail-review).',
      kind: 'subagent',
      config: cfgNoLog,
    });
    assert.equal(res.isTranslation, false);
    assert.equal(res.subagentModel, expectedSubagent, `parent=${parentModel || '(empty)'} subagentModel mismatch`);
    assert.equal(res.modelId, expectedId, `parent=${parentModel || '(empty)'} modelId mismatch`);
  }

  // Active Claude parent inherits safely on literary translation /analise
  const claudeLiteraryAnalise = classifyTask({
    role: 'Clean Code Reviewer',
    typeName: 'research',
    requestedModel: 'inherit',
    parentModel: 'claude-sonnet-5-5-high',
    prompt: '/analise — post-session review (ponytail-review) da revisão literária de diálogos e glossário.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(claudeLiteraryAnalise.subagentModel, 'inherit');
  assert.equal(claudeLiteraryAnalise.modelId, 'claude-sonnet-5-5-high');
  assert.equal(claudeLiteraryAnalise.label, 'Claude Sonnet High (inherit)');

  // Carbon / Orchestrator parent guard: /analise NEVER inherits Carbon (routes to Neon High, or Neon XHigh on critical systems)
  for (const carbonParent of ['gemini-4-carbon-high', 'Gemini Carbon (High)', 'gemini-pro-orchestrator', 'Orchestrator (Carbon)']) {
    const stdOut = processPreToolUse(
      {
        toolCall: {
          name: 'invoke_subagent',
          args: {
            TypeName: 'research',
            Role: 'Clean Code Reviewer',
            Prompt: '/analise — post-session review (ponytail-review) das mudanças no CLI e parser.',
            Model: 'inherit',
          },
        },
        modelName: carbonParent,
      },
      cfgNoLog,
    );
    assert.equal(stdOut.overwrite?.Model, 'Gemini Neon (High)', `parent=${carbonParent} must overwrite inherit to Gemini Neon (High)`);

    const critOut = processPreToolUse(
      {
        toolCall: {
          name: 'invoke_subagent',
          args: {
            TypeName: 'research',
            Role: 'Clean Code Reviewer',
            Prompt: '/analise — post-session review (ponytail-review) do deadlock SPU2 e shader Vulkan no ps2recomp.',
            Model: 'inherit',
          },
        },
        modelName: carbonParent,
      },
      cfgNoLog,
    );
    assert.equal(critOut.overwrite?.Model, 'Gemini Neon (XHigh)', `parent=${carbonParent} critical /analise must overwrite inherit to Gemini Neon (XHigh)`);
  }

  // Deterministic agy-vision QA tools stay on Helium Medium (flash), while editing agy-vision Rust code scales to Hydrogen High
  for (const qaPrompt of [
    'Rode av_check_dump e av_run_scene nos dumps Vulkan/SPU2 do ps2recomp.',
    'Execute av_check_l10n e av_ocr_status para validar OCR ONNX do agy-vision.',
    'Rode insert_qa_vision sobre as cenas traduzidas.',
  ]) {
    const qaRes = classifyTask({ prompt: qaPrompt, kind: 'subagent', config: cfgNoLog });
    assert.equal(qaRes.modelId, 'gemini-helium-medium', `agy-vision QA should cap at Helium Medium: ${qaPrompt}`);
    assert.equal(qaRes.subagentModel, 'flash');
  }
  const agyVisionCode = classifyTask({
    prompt: 'Implemente recommended_model em audit.rs e mcp.rs para av_check_dump no agy-vision e rode cargo test.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(agyVisionCode.modelId, 'gemini-4-hydrogen-high');
  assert.equal(agyVisionCode.subagentModel, 'Gemini Hydrogen (High)');

  // PreToolUse overwrites 'pro', 'flash', and 'inherit' -> 'Gemini Neon (High)' for Tier 1 Hydrogen High worker /analise
  for (const wrongModel of ['pro', 'flash', 'inherit']) {
    const out = processPreToolUse(
      {
        toolCall: {
          name: 'invoke_subagent',
          args: {
            TypeName: 'research',
            Role: 'Clean Code Reviewer',
            Prompt: '/analise — worktree review (ponytail-review).',
            Model: wrongModel,
          },
        },
        modelName: 'gemini-4-hydrogen-high',
      },
      cfgNoLog,
    );
    assert.equal(out.decision, 'allow');
    assert.equal(out.overwrite?.Model, 'Gemini Neon (High)', `Model=${wrongModel} under Hydrogen High must route to Gemini Neon (High)`);
  }

  // PreToolUse is a no-op when Neon High worker /analise passes Model='inherit' (already resolves to Gemini Neon (High))
  const noOp = processPreToolUse(
    {
      toolCall: {
        name: 'invoke_subagent',
        args: {
          TypeName: 'research',
          Role: 'Clean Code Reviewer',
          Prompt: '/analise — post-session review (ponytail-review).',
          Model: 'inherit',
        },
      },
      modelName: 'gemini-4-neon-high',
    },
    cfgNoLog,
  );
  assert.equal(noOp.decision, 'allow');
  assert.equal(noOp.overwrite, undefined);

  // Swarm /analise worker upgrades Tier 1 Hydrogen High master cross-model to Neon High
  const swarmAnalise = processPreToolUse(
    {
      toolCall: {
        name: 'swarm',
        args: {
          action: 'add',
          name: 'analise-review',
          model: 'gemini-4-neon-xhigh',
          brief: '/analise — pre-merge review (ponytail-review).',
        },
      },
      modelName: 'gemini-4-hydrogen-high',
    },
    cfgNoLog,
  );
  assert.equal(swarmAnalise.overwrite?.model, 'gemini-4-neon-high');

  // Claude parent with exhausted quota falls back safely to Neon High instead of inheriting exhausted Claude quota
  const exhaustedOut = processPreToolUse(
    {
      toolCall: {
        name: 'invoke_subagent',
        args: {
          TypeName: 'research',
          Role: 'Clean Code Reviewer',
          Prompt: '/analise — post-session review (ponytail-review).',
          Model: 'inherit',
        },
      },
      modelName: 'claude-sonnet-5-5-high',
    },
    { ...cfgNoLog, claudeQuotaExhausted: true },
  );
  assert.equal(exhaustedOut.decision, 'allow');
  assert.equal(exhaustedOut.overwrite?.Model, 'Gemini Neon (High)');

  // Also test allowClaudeForTranslation: false on Claude parent
  const disabledClaude = classifyTask({
    role: 'Clean Code Reviewer',
    typeName: 'research',
    requestedModel: 'inherit',
    parentModel: 'claude-opus-5-5-high',
    prompt: '/analise — post-session review (ponytail-review).',
    kind: 'subagent',
    config: { ...cfgNoLog, allowClaudeForTranslation: false },
  });
  assert.equal(disabledClaude.subagentModel, 'Gemini Neon (High)');
  assert.equal(disabledClaude.modelId, 'gemini-4-neon-high');

  // Regression: real /auditoria brief referencing skills/analise/references/guias/AVISOS.md must NOT be hijacked into /analise (1st gear general -> Neon High)
  const repoRoot = path.resolve(PLUGIN_ROOT, '..', '..');
  const auditoriaSkill = fs.readFileSync(path.join(repoRoot, 'skills', 'auditoria', 'SKILL.md'), 'utf8');
  const auditoriaBrief = auditoriaSkill.split('```text')[1]?.split('```')[0] || '';
  assert.match(auditoriaBrief, /skills\/analise\/references\/guias\/AVISOS\.md/);
  const realAuditoria = classifyTask({
    role: 'Repo Auditor src',
    typeName: 'research',
    requestedModel: 'pro',
    parentModel: 'gemini-helium-medium',
    prompt: auditoriaBrief,
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(realAuditoria.subagentModel, 'Gemini Neon (High)');
  assert.equal(realAuditoria.modelId, 'gemini-4-neon-high');

  // Regression: routine doc reader referencing skills/analise/SKILL.md stays on flash
  const docReader = classifyTask({
    role: 'Docs Helper',
    typeName: 'research',
    requestedModel: 'flash',
    parentModel: 'gemini-4-neon-xhigh',
    prompt: 'Leia ~/.gemini/config/plugins/agy-toolkit/skills/analise/SKILL.md e resuma as seções.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(docReader.subagentModel, 'flash');
  assert.equal(docReader.modelId, 'gemini-helium-medium');

  // Regression: /analise brief whose diff quotes /auditoria routes via asymmetric /analise (Neon High), not hijacked to /auditoria XHigh
  const analiseMentionsAuditoria = classifyTask({
    role: 'Clean Code Reviewer',
    typeName: 'research',
    requestedModel: 'pro',
    parentModel: 'gemini-4-hydrogen-high',
    prompt: '/analise — worktree review. Pedido original: mantenha /auditoria em Neon XHigh.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(analiseMentionsAuditoria.subagentModel, 'Gemini Neon (High)');
  assert.equal(analiseMentionsAuditoria.modelId, 'gemini-4-neon-high');

  // Regression: English reversed failure phrasing escalates Helium (XHigh) -> Neon XHigh
  const enReversedXHighFail = classifyTask({
    prompt: 'The fix failed using Helium (XHigh).',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(enReversedXHighFail.modelId, 'gemini-4-neon-xhigh');
  assert.equal(enReversedXHighFail.subagentModel, 'Gemini Neon (XHigh)');
});

test('27. Phase 4 routing fixes: add/update + mcp servers, research subtle bugs/edge-cases, and glossary reference vs authoring', () => {
  // 1. add/update + plural MCP servers route to Hydrogen High (not Helium Medium)
  const mcpAdd = classifyTask({
    prompt: 'Add compact JSON formatting and update tool schemas across the MCP servers.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(mcpAdd.modelId, 'gemini-4-hydrogen-high');
  assert.equal(mcpAdd.subagentModel, 'Gemini Hydrogen (High)');

  // 2. type=research deep subtle bugs / edge-cases / intermittent sweeps route to Helium XHigh (not clamped to Medium)
  for (const prompt of [
    'Scan modules/ for subtle bugs in queue locking and cleanup.',
    'Audit cache invalidation edge-cases across the dashboard snapshot.',
    'Investigate intermittent startup hangs on Windows PowerShell 5.1.',
  ]) {
    const r = classifyTask({ typeName: 'research', kind: 'subagent', prompt, config: cfgNoLog });
    assert.equal(r.modelId, 'gemini-helium-xhigh', prompt);
    assert.equal(r.subagentModel, 'Gemini Helium (XHigh)', prompt);
  }

  // 3. Glossary reference-only translation routes to Helium High; glossary/bible authoring stays on Carbon High
  for (const prompt of [
    'Translate 25 NPC lines in Harbor Town following the existing glossary.',
    'Translate quest dialogue per the glossary while keeping casual voice.',
    'Translate menu strings with the glossary.',
    'Traduzir as falas dos NPCs usando o glossário.',
    'Traduzir diálogos da vila seguindo o glossário existente.',
  ]) {
    const r = classifyTask({ kind: 'session', prompt, config: cfgNoLog });
    assert.equal(r.modelId, 'gemini-helium-high', prompt);
    assert.equal(r.isTranslation, true, prompt);
  }

  for (const prompt of [
    'Create the Localization Bible and update the living glossary for Chapter 1.',
    'Update the glossary with the new faction terms.',
    'Translate dialogue per the glossary and update the glossary with new NPC names.',
    'Traduzir falas seguindo o glossário e atualize o glossário com novos termos.',
    'Atualize o glossário com os novos nomes de magias.',
  ]) {
    const r = classifyTask({ kind: 'session', prompt, config: cfgNoLog });
    assert.equal(r.modelId, 'gemini-4-carbon-high', prompt);
    assert.equal(r.isTranslation, true, prompt);
  }
});

test('28. AGY-EVAL-2026 Tier 0..5 calibration: hard optimization -> Neon High, code-fix vs read-only research, and explicit v2 maxTier=3 cap', () => {
  // Hard algorithmic & hot-path optimization -> Neon High (Tier 3)
  for (const prompt of [
    'Optimize branch-and-bound solver and dynamic programming hot-path for algorithmic speedup.',
    'Profile frametime hitches, SIMD loop bottleneck, and lock-contention profiling in the audio mixer.',
  ]) {
    const r = classifyTask({ kind: 'session', prompt, config: cfgNoLog });
    assert.equal(r.modelId, 'gemini-4-neon-high', prompt);
    assert.equal(r.subagentModel, 'Gemini Neon (High)', prompt);
  }

  // Active code-fixing heisenbug / subtle bug -> Neon High, while read-only research sweep -> Helium XHigh
  const fixHeisenbug = classifyTask({
    typeName: 'self',
    kind: 'subagent',
    prompt: 'Debug and fix the intermittent heisenbug and subtle bugs in queue cleanup.',
    config: cfgNoLog,
  });
  assert.equal(fixHeisenbug.modelId, 'gemini-4-neon-high');
  assert.equal(fixHeisenbug.subagentModel, 'Gemini Neon (High)');

  const researchSweep = classifyTask({
    typeName: 'research',
    kind: 'subagent',
    prompt: 'Scan modules/ for subtle bugs and intermittent hangs in startup.',
    config: cfgNoLog,
  });
  assert.equal(researchSweep.modelId, 'gemini-helium-xhigh');
  assert.equal(researchSweep.subagentModel, 'Gemini Helium (XHigh)');

  // Explicit v2 { tierScaleVersion: 2, maxTier: 3 } caps at Neon High, whereas unversioned { maxTier: 3 } migrates to Neon XHigh (Tier 4)
  const v2Cap = classifyTask({
    kind: 'session',
    prompt: 'Execute auditoria completa com ponytail-audit no ps2recomp.',
    config: { enabled: true, tierScaleVersion: 2, minTier: 0, maxTier: 3, logDecisions: false },
  });
  assert.equal(v2Cap.modelId, 'gemini-4-neon-high');

  const legacyV1Max3 = classifyTask({
    kind: 'session',
    prompt: 'Execute auditoria completa com ponytail-audit no ps2recomp.',
    config: { enabled: true, minTier: 0, maxTier: 3, logDecisions: false },
  });
  assert.equal(legacyV1Max3.modelId, 'gemini-4-neon-xhigh');

  // Regression (/analise finding #1): stacked Tier 1 modifiers must not spill Tier 1->2, Tier 2->3, or Tier 3->4
  const heavyTier1 = classifyTask({
    kind: 'session',
    workspace: 'share',
    prompt: 'Implement a multi-file CLI tool and MCP server parser across parser.mjs and cli.mjs with unit tests and refactor.',
    config: cfgNoLog,
  });
  assert.equal(heavyTier1.modelId, 'gemini-4-hydrogen-high');

  const heavyTier2 = classifyTask({
    kind: 'session',
    workspace: 'share',
    prompt: 'Architect and redesign the multi-file parser and MCP server across a.mjs and b.mjs with unit tests.',
    config: cfgNoLog,
  });
  assert.equal(heavyTier2.modelId, 'gemini-helium-xhigh');

  const heavyTier3 = classifyTask({
    kind: 'session',
    workspace: 'share',
    prompt: 'Implement transactional MVCC/WAL crash recovery with CRC32 checksum and compaction across wal.mjs and mvcc.mjs with unit tests and multi-file refactor.',
    config: cfgNoLog,
  });
  assert.equal(heavyTier3.modelId, 'gemini-4-neon-high');
});

test('29. Asymmetric cross-model /analise, 2-gear /auditoria, and high-craft visual/DSP feature floor', () => {
  // 1. Asymmetric /analise: Tier 0 -> Hydrogen High; micro-edits/docs/pure CSS -> Hydrogen High;
  //    Hydrogen High / Helium XHigh / Neon High / Carbon parent -> Neon High;
  //    Neon XHigh parent or critical domain -> Neon XHigh.
  for (const [label, opts, expectedModel, expectedSubagent] of [
    [
      'Tier 0 parent (Helium Medium) -> Hydrogen High',
      { parentModel: 'gemini-helium-medium', prompt: '/analise — post-session review (ponytail-review).' },
      'gemini-4-hydrogen-high',
      'Gemini Hydrogen (High)',
    ],
    [
      'Tier 0 parent (flash_lite / Helium Low) -> Hydrogen High',
      { parentModel: 'flash_lite', prompt: '/analise — post-session review (ponytail-review).' },
      'gemini-4-hydrogen-high',
      'Gemini Hydrogen (High)',
    ],
    [
      'Micro-edit 1 simple file under Hydrogen High -> Hydrogen High',
      { parentModel: 'gemini-4-hydrogen-high', prompt: '/analise — worktree review of micro-edit in 1 simple file helper.mjs.' },
      'gemini-4-hydrogen-high',
      'Gemini Hydrogen (High)',
    ],
    [
      'Docs-only README update -> Hydrogen High',
      { parentModel: 'gemini-4-hydrogen-high', prompt: '/analise — post-commit review (ponytail-review) of docs-only README.md update.' },
      'gemini-4-hydrogen-high',
      'Gemini Hydrogen (High)',
    ],
    [
      'Pure CSS tweak -> Hydrogen High',
      { parentModel: '', prompt: '/analise — worktree review of pure CSS button spacing in styles.css.' },
      'gemini-4-hydrogen-high',
      'Gemini Hydrogen (High)',
    ],
    [
      'Multi-file Hydrogen High -> Neon High',
      { parentModel: 'gemini-4-hydrogen-high', prompt: '/analise — worktree review across parser.mjs and router.mjs (multi-file).' },
      'gemini-4-neon-high',
      'Gemini Neon (High)',
    ],
    [
      'Helium XHigh parent -> Neon High',
      { parentModel: 'gemini-helium-xhigh', prompt: '/analise — pre-merge review (ponytail-review).' },
      'gemini-4-neon-high',
      'Gemini Neon (High)',
    ],
    [
      'Neon High parent -> Neon High',
      { parentModel: 'gemini-4-neon-high', prompt: '/analise — pre-merge review (ponytail-review).' },
      'gemini-4-neon-high',
      'Gemini Neon (High)',
    ],
    [
      'Neon XHigh parent -> Neon XHigh',
      { parentModel: 'gemini-4-neon-xhigh', prompt: '/analise — post-session review (ponytail-review) of ordinary helper.mjs.' },
      'gemini-4-neon-xhigh',
      'Gemini Neon (XHigh)',
    ],
    [
      'Critical domain under Tier 0 -> Neon XHigh',
      { parentModel: 'gemini-helium-medium', prompt: '/analise — post-session review (ponytail-review) of Vulkan shader barrier and deadlock.' },
      'gemini-4-neon-xhigh',
      'Gemini Neon (XHigh)',
    ],
    [
      'Security/crypto domain under Tier 1 -> Neon XHigh',
      { parentModel: 'gemini-4-hydrogen-high', prompt: '/analise — post-commit review of OAuth JWT HMAC cryptography checks.' },
      'gemini-4-neon-xhigh',
      'Gemini Neon (XHigh)',
    ],
    [
      'Carbon parent non-critical -> Neon High',
      { parentModel: 'gemini-4-carbon-high', prompt: '/analise — post-session review (ponytail-review) of CLI parser changes.' },
      'gemini-4-neon-high',
      'Gemini Neon (High)',
    ],
    [
      'Carbon parent critical -> Neon XHigh',
      { parentModel: 'gemini-4-carbon-high', prompt: '/analise — post-session review (ponytail-review) of ps2recomp SPU2 race condition.' },
      'gemini-4-neon-xhigh',
      'Gemini Neon (XHigh)',
    ],
  ]) {
    const res = classifyTask({
      role: 'Clean Code Reviewer',
      typeName: 'research',
      requestedModel: 'inherit',
      kind: 'subagent',
      config: cfgNoLog,
      ...opts,
    });
    assert.equal(res.modelId, expectedModel, `${label}: modelId mismatch`);
    assert.equal(res.subagentModel, expectedSubagent, `${label}: subagentModel mismatch`);
  }

  // PreToolUse upgrades Tier 0 /analise inherit -> Gemini Hydrogen (High)
  const tier0Hook = processPreToolUse(
    {
      toolCall: {
        name: 'invoke_subagent',
        args: {
          TypeName: 'research',
          Role: 'Clean Code Reviewer',
          Prompt: '/analise — worktree review (ponytail-review).',
          Model: 'inherit',
        },
      },
      modelName: 'gemini-helium-medium',
    },
    cfgNoLog,
  );
  assert.equal(tier0Hook.overwrite?.Model, 'Gemini Hydrogen (High)');

  // 2. 2-gear /auditoria: general repos -> Neon High (1st gear); critical domains -> Neon XHigh (2nd gear)
  for (const generalAuditPrompt of [
    'Execute /auditoria com ponytail-audit nos módulos Node/JS/TS e CLI/MCP.',
    'Auditoria de repositório (ponytail-audit) na camada de UI, persistência comum e pipeline L10N Python.',
    'Run full repository audit with ponytail-audit on the web dashboard and settings module.',
  ]) {
    const res = classifyTask({
      role: 'Repo Auditor general',
      typeName: 'research',
      prompt: generalAuditPrompt,
      kind: 'subagent',
      config: cfgNoLog,
    });
    assert.equal(res.modelId, 'gemini-4-neon-high', `1st gear /auditoria mismatch: ${generalAuditPrompt}`);
    assert.equal(res.subagentModel, 'Gemini Neon (High)', `1st gear /auditoria subagentModel mismatch: ${generalAuditPrompt}`);
  }

  for (const criticalAuditPrompt of [
    'Execute /auditoria com ponytail-audit no ps2recomp e pipeline Vulkan/shaders.',
    'Auditoria de repositório (ponytail-audit) buscando concorrência, código unsafe e corrupção de memória em Rust/C++.',
    'Run ponytail-audit on the real-time audio DSP resampling and ring buffer engine.',
    'Auditoria de repositório (ponytail-audit) focada em segurança, OAuth/JWT e criptografia HMAC.',
    'Execute auditoria pré-release máxima com ponytail-audit em todo o repositório.',
    'Run explicit maximum pre-release audit with ponytail-audit across the codebase.',
  ]) {
    const res = classifyTask({
      role: 'Repo Auditor critical',
      typeName: 'research',
      prompt: criticalAuditPrompt,
      kind: 'subagent',
      config: cfgNoLog,
    });
    assert.equal(res.modelId, 'gemini-4-neon-xhigh', `2nd gear /auditoria mismatch: ${criticalAuditPrompt}`);
    assert.equal(res.subagentModel, 'Gemini Neon (XHigh)', `2nd gear /auditoria subagentModel mismatch: ${criticalAuditPrompt}`);
  }

  // 3. High-craft visual/interpolation/DSP/graphics feature floor -> Neon High (Neon XHigh with extremeSystems)
  for (const highCraftPrompt of [
    'Implement frame interpolation with optical flow and motion compensation for 60fps playback.',
    'Implemente interpolação de quadros com fluxo ótico e compensação de movimento.',
    'Implement post-processing shaders for ACES filmic tone mapping, bloom pass, and SMAA anti-aliasing.',
    'Implement audio DSP polyphase sinc resampling pipeline for the mixer.',
    'Implement Lanczos video scaling and upscaling filter with edge-preserving kernel.',
  ]) {
    const res = classifyTask({
      prompt: highCraftPrompt,
      kind: 'session',
      config: cfgNoLog,
    });
    assert.equal(res.modelId, 'gemini-4-neon-high', `High-craft floor mismatch: ${highCraftPrompt}`);
    assert.equal(res.subagentModel, 'Gemini Neon (High)', `High-craft subagentModel mismatch: ${highCraftPrompt}`);
  }

  // High-craft combined with Vulkan/SPIR-V/WGSL/recomp -> Neon XHigh
  const highCraftVulkan = classifyTask({
    prompt: 'Implement frame interpolation with optical flow and motion compensation in a Vulkan WGSL compute shader.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(highCraftVulkan.modelId, 'gemini-4-neon-xhigh');
  assert.equal(highCraftVulkan.subagentModel, 'Gemini Neon (XHigh)');

  // Regression (/analise findings #3, #4, #6, #7, #8):
  // - Real skills/analise/SKILL.md brief template with docs/CSS --stat must NOT be polluted by template boilerplate ("algoritmo/arquitetura/hot-path/AVISOS.md")
  const repoRoot = path.resolve(PLUGIN_ROOT, '..', '..');
  const analiseSkill = fs.readFileSync(path.join(repoRoot, 'skills', 'analise', 'SKILL.md'), 'utf8');
  const analiseTemplate = analiseSkill.split('```text')[1]?.split('```')[0] || '';
  assert.match(analiseTemplate, /Barra de Qualidade e Otimização/);
  const realDocsAnaliseBrief = analiseTemplate
    .replace('<saída de git diff --stat + arquivos novos se worktree>', 'docs/guide.md | 8 ++++----\n1 file changed, 4 insertions(+), 4 deletions(-)')
    .replace('<texto literal>', 'Atualizar guia de uso da ferramenta.');
  for (const kind of ['subagent', 'session']) {
    const res = classifyTask({
      role: 'Clean Code Reviewer',
      typeName: 'research',
      requestedModel: 'inherit',
      parentModel: 'gemini-4-hydrogen-high',
      prompt: realDocsAnaliseBrief,
      kind,
      config: cfgNoLog,
    });
    assert.equal(res.modelId, 'gemini-4-hydrogen-high', `Real /analise template docs-only (${kind}) should stay at Hydrogen High`);
    assert.equal(res.subagentModel, 'Gemini Hydrogen (High)');
  }

  const realCssAnaliseBrief = analiseTemplate
    .replace('<saída de git diff --stat + arquivos novos se worktree>', 'styles/theme.css | 6 +++---\n1 file changed, 3 insertions(+), 3 deletions(-)')
    .replace('<texto literal>', 'Ajustar espaçamento dos botões.');
  const cssBriefRes = classifyTask({
    role: 'Clean Code Reviewer',
    typeName: 'research',
    requestedModel: 'inherit',
    parentModel: 'gemini-4-hydrogen-high',
    prompt: realCssAnaliseBrief,
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(cssBriefRes.modelId, 'gemini-4-hydrogen-high');

  // - Distinct files with identical basenames (src/a/index.ts + src/b/index.ts) or dotted suffixes (foo.test.mjs + bar.test.mjs) must count as multi-file (Neon High)
  for (const multiStat of [
    'src/a/index.ts | 4 ++--\nsrc/b/index.ts | 4 ++--',
    'tests/foo.test.mjs | 2 +-\ntests/bar.test.mjs | 2 +-',
  ]) {
    const res = classifyTask({
      role: 'Clean Code Reviewer',
      typeName: 'research',
      requestedModel: 'inherit',
      parentModel: 'gemini-4-hydrogen-high',
      prompt: `/analise — worktree review of trivial fix.\nResumo de arquivos (--stat):\n${multiStat}`,
      kind: 'subagent',
      config: cfgNoLog,
    });
    assert.equal(res.modelId, 'gemini-4-neon-high', `Multi-file basename/dotted diff must not downgrade: ${multiStat}`);
  }

  // - Singular post-processing shader stays on Neon High (high-craft floor), while plural rendering shaders in /analise escalate to Neon XHigh
  for (const singularPostProc of [
    'Implement a post-processing shader for ACES filmic tone mapping.',
    'Implemente pós-processamento shader de bloom.',
    'Implemente interpolação de quadros com fluxo óptico.',
  ]) {
    const res = classifyTask({ prompt: singularPostProc, kind: 'session', config: cfgNoLog });
    assert.equal(res.modelId, 'gemini-4-neon-high', `High-craft singular/PT-BR mismatch: ${singularPostProc}`);
  }
  const pluralShadersAnalise = classifyTask({
    role: 'Clean Code Reviewer',
    typeName: 'research',
    requestedModel: 'inherit',
    parentModel: 'gemini-4-hydrogen-high',
    prompt: '/analise — worktree review of custom rendering shaders.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(pluralShadersAnalise.modelId, 'gemini-4-neon-xhigh');
  assert.equal(pluralShadersAnalise.subagentModel, 'Gemini Neon (XHigh)');

  // - PT-BR critical /auditoria word orders + [audit-max] tag route to 2nd gear Neon XHigh
  for (const ptCriticalAudit of [
    'Auditoria de repositório (ponytail-audit) no código unsafe em Rust.',
    'Auditoria de repositório (ponytail-audit) buscando vazamento de memória em C++.',
    'Auditoria de repositório (ponytail-audit) na camada GPU do renderizador.',
    'Auditoria de repositório (ponytail-audit) [audit-max]. Área: modules/.',
  ]) {
    const res = classifyTask({
      role: 'Repo Auditor critical',
      typeName: 'research',
      prompt: ptCriticalAudit,
      kind: 'subagent',
      config: cfgNoLog,
    });
    assert.equal(res.modelId, 'gemini-4-neon-xhigh', `PT-BR / [audit-max] 2nd-gear audit mismatch: ${ptCriticalAudit}`);
  }

  // Guardrails: read-only lookup, trivial typo, and visual screenshot QA mentioning optical flow stay on Helium Medium (flash)
  for (const cappedPrompt of [
    'List all files in the optical flow directory.',
    'Fix typo in comment inside optical_flow.cpp.',
    'Take screenshots of the post-processing shaders settings panel to check alignment and clipped text.',
  ]) {
    const res = classifyTask({
      typeName: 'research',
      prompt: cappedPrompt,
      kind: 'subagent',
      config: cfgNoLog,
    });
    assert.equal(res.modelId, 'gemini-helium-medium', `Guardrail failed for: ${cappedPrompt}`);
    assert.equal(res.subagentModel, 'flash', `Guardrail subagentModel failed for: ${cappedPrompt}`);
  }

  // Regression (/analise findings #1-#5):
  // #1: research audits using "entire codebase audit", "maximum pre-release audit", or "[audit-max]" must NOT clamp to flash
  const entireCodebaseResearch = classifyTask({
    role: 'Repo Auditor',
    typeName: 'research',
    prompt: 'Run an entire codebase audit on the Node/TS modules.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(entireCodebaseResearch.modelId, 'gemini-4-neon-high');
  assert.equal(entireCodebaseResearch.subagentModel, 'Gemini Neon (High)');

  for (const maxAuditPrompt of [
    'Run a maximum pre-release audit on modules/.',
    'Inspect modules/ for release blockers [audit-max].',
  ]) {
    const res = classifyTask({
      role: 'Repo Auditor',
      typeName: 'research',
      prompt: maxAuditPrompt,
      kind: 'subagent',
      config: cfgNoLog,
    });
    assert.equal(res.modelId, 'gemini-4-neon-xhigh', `Research [audit-max] mismatch: ${maxAuditPrompt}`);
    assert.equal(res.subagentModel, 'Gemini Neon (XHigh)');
  }

  // #2: high-craft implementation with visual QA / screenshots keeps Neon High floor (screenshot-only remains flash above)
  const highCraftWithVisualQa = classifyTask({
    prompt: 'Implement frame interpolation with optical flow and motion compensation, then run visual QA and take screenshots to verify zero ghosting.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(highCraftWithVisualQa.modelId, 'gemini-4-neon-high');
  assert.equal(highCraftWithVisualQa.subagentModel, 'Gemini Neon (High)');

  // #3: mixed compute/vertex + bloom shader keeps Neon XHigh, while PT-BR noun-first post-processing shader stays Neon High
  const mixedComputeBloom = classifyTask({
    prompt: 'Implement custom vertex shader, compute shader, and bloom shader for the renderer.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(mixedComputeBloom.modelId, 'gemini-4-neon-xhigh');

  const ptNounFirstPostProc = classifyTask({
    prompt: 'Implemente um shader de pós-processamento de vídeo.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(ptNounFirstPostProc.modelId, 'gemini-4-neon-high');

  // #4: PT-BR "DSP em tempo real" / "áudio em tempo real" route cleanly to 2nd-gear /auditoria (Neon XHigh) and high-craft floor (Neon High)
  const ptDspAudit = classifyTask({
    role: 'Repo Auditor',
    typeName: 'research',
    prompt: 'Execute /auditoria com ponytail-audit no módulo de DSP em tempo real.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(ptDspAudit.modelId, 'gemini-4-neon-xhigh');

  const ptAudioEngine = classifyTask({
    prompt: 'Implemente o motor de áudio em tempo real com ring buffer.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(ptAudioEngine.modelId, 'gemini-4-neon-high');

  // #5: single-file --stat + basename in prose must not double-count, and Node.js prose in README diff stays Hydrogen High
  const singleFileStatWithProseBasename = classifyTask({
    role: 'Clean Code Reviewer',
    typeName: 'research',
    requestedModel: 'inherit',
    parentModel: 'gemini-4-hydrogen-high',
    prompt: '/analise — worktree review.\nResumo de arquivos (--stat):\n src/helper.mjs | 2 +-\nPedido original:\nFix typo in helper.mjs.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(singleFileStatWithProseBasename.modelId, 'gemini-4-hydrogen-high');
  assert.equal(singleFileStatWithProseBasename.subagentModel, 'Gemini Hydrogen (High)');

  const docsMentioningNodeJs = classifyTask({
    role: 'Clean Code Reviewer',
    typeName: 'research',
    requestedModel: 'inherit',
    parentModel: 'gemini-4-hydrogen-high',
    prompt: '/analise — post-commit review.\nFile summary (--stat):\n README.md | 4 ++--\nOriginal user request:\nUpdate README.md for Node.js 22 compatibility.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(docsMentioningNodeJs.modelId, 'gemini-4-hydrogen-high');
  assert.equal(docsMentioningNodeJs.subagentModel, 'Gemini Hydrogen (High)');
});

test('30. Vision-aware routing: QA inspection -> flash; UI_*/FONT_* fixes -> Hydrogen High; TEX_*/VIS_* fixes -> Neon High (XHigh for recomp/Vulkan)', () => {
  // Visual QA Inspector subagent & av_verify_visual / diag_summary.png / contact sheet -> flash
  for (const tc of [
    { role: 'Visual QA Inspector', prompt: 'Inspect diag_summary.png contact sheet from av_verify_visual run.' },
    { role: 'UI Checker', prompt: 'Run visual verification using agy-vision verify-visual on the captured screens.' },
  ]) {
    const r = classifyTask({ role: tc.role, prompt: tc.prompt, typeName: 'self', kind: 'subagent', config: cfgNoLog });
    assert.equal(r.modelId, 'gemini-helium-medium', tc.prompt);
    assert.equal(r.subagentModel, 'flash', tc.prompt);
  }

  // UI_* / FONT_* layout/CSS/typography fixes -> Hydrogen High
  const uiFix = classifyTask({
    prompt: 'Fix UI_TEXT_CLIPPING_EDGE and UI_LOW_CONTRAST_LEGIBILITY in monitor.html header.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(uiFix.modelId, 'gemini-4-hydrogen-high');
  assert.equal(uiFix.subagentModel, 'Gemini Hydrogen (High)');

  const fontFix = classifyTask({
    prompt: 'Corrija UI_FONT_BASELINE_DRIFT e FONT_FALLBACK na barra lateral.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(fontFix.modelId, 'gemini-4-hydrogen-high');
  assert.equal(fontFix.subagentModel, 'Gemini Hydrogen (High)');

  // TEX_* / VIS_* fixes (general) -> Neon High
  const texFix = classifyTask({
    prompt: 'Fix TEX_ALPHA_FRINGE_HALO and TEX_SEAM_TILING_DISCONTINUITY on menu atlas.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(texFix.modelId, 'gemini-4-neon-high');
  assert.equal(texFix.subagentModel, 'Gemini Neon (High)');

  // TEX_* / VIS_* fixes in recomp/Vulkan -> Neon XHigh
  const texVulkanFix = classifyTask({
    prompt: 'Fix TEX_STRIDE_PITCH_SHEAR corruption in the ps2recomp Vulkan texture decoder.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(texVulkanFix.modelId, 'gemini-4-neon-xhigh');
  assert.equal(texVulkanFix.subagentModel, 'Gemini Neon (XHigh)');

  // Engineering implementation brief mentioning agy-vision / av_verify_visual must NOT be downgraded to flash
  const engBrief = classifyTask({
    role: 'Runtime Integrator',
    prompt: 'Build and integrate av_verify_visual into agy-vision MCP server and update dashboard telemetry.',
    typeName: 'self',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.notEqual(engBrief.modelId, 'gemini-helium-medium');
  assert.notEqual(engBrief.subagentModel, 'flash');
});

test('31. /revisar-traducao routing: general shards -> Helium High, Stage 3A/3B & Blind A/B Judge & voice_blind_audit -> Neon High, Bible/VoiceProfile/comedy/puns/poetry -> Carbon High', () => {
  // 1. General scene revision shards, triage_legacy, and Phase 2 glossary drift/VWF fixes -> Helium High
  for (const [label, input] of [
    [
      'revisar-traducao general NPC shard',
      {
        typeName: 'self',
        workspace: 'share',
        role: 'Translation Shard Worker 01',
        prompt: '/revisar-traducao: revise R2/R3 NPC dialogues in scenes sc_01..sc_12 and write exclusively to scratch/l10n_shards/shard_01.json.',
      },
    ],
    [
      'triage_legacy + align_legacy',
      {
        typeName: 'self',
        role: 'Legacy Triage',
        prompt: 'Run align_legacy and triage_legacy on the translated script for /revisar-traducao.',
      },
    ],
    [
      'Phase 2 glossary drift & VWF reflow',
      {
        typeName: 'self',
        role: 'Structural Reflow Worker',
        prompt: '/revisar-traducao Fase 2: corrigir desvios de glossário contra glossario.md travado e aplicar refluxo VWF sintático em l10n_shards/shard_03.json.',
      },
    ],
    [
      'auditoria de traducao (non-code)',
      {
        typeName: 'self',
        role: 'Legacy Auditor',
        prompt: '/revisar-traducao: auditoria de tradução das falas gerais em shard_04.json.',
      },
    ],
  ]) {
    const r = classifyTask({ ...input, kind: 'subagent', config: cfgNoLog });
    assert.equal(r.isTranslation, true, `${label} should be isTranslation=true`);
    assert.equal(r.modelId, 'gemini-helium-high', `${label} modelId`);
    assert.equal(r.subagentModel, 'Gemini Helium (High)', `${label} subagentModel`);
  }

  // 2. Stage 3A/3B Blind Spoken Table-Read, Monotonic Blind A/B Judge, voice_blind_audit, and key-character contrast -> Neon High (even on typeName=research!)
  for (const [label, input] of [
    [
      'Stage 3A Blind Spoken Table-Read (research)',
      {
        typeName: 'research',
        role: 'Blind Table-Read & A/B Judge',
        prompt: 'Execute Stage 3A Blind Spoken Table-Read (target script ONLY, zero CJK access -> oral_flow_verdict) and Stage 3B confrontation on l10n_shards/shard_01.json.',
      },
    ],
    [
      'Monotonic Blind A/B Judge (research)',
      {
        typeName: 'research',
        role: 'Monotonic Blind A/B Judge',
        prompt: 'Run Monotonic Blind A/B Judge (Legacy vs. Candidate) for shard_02.json and check if candidate strictly beats legacy.',
      },
    ],
    [
      'voice_blind_audit & anti-voice-bleed',
      {
        typeName: 'research',
        role: 'Voice Contrast Auditor',
        prompt: 'Run voice_blind_audit across scenes to resolve voice_similarity_alerts and anti-voice-bleed on key characters.',
      },
    ],
    [
      'Stage 3B checking Bible and Glossary (stays Neon High, not Bible authoring)',
      {
        typeName: 'research',
        role: 'Stage 3B Judge',
        prompt: 'Stage 3B: check candidate lines against the locked Bible and Glossary and emit A/B Judge verdict.',
      },
    ],
  ]) {
    const r = classifyTask({ ...input, kind: 'subagent', config: cfgNoLog });
    assert.equal(r.isTranslation, true, `${label} should be isTranslation=true`);
    assert.equal(r.modelId, 'gemini-4-neon-high', `${label} modelId`);
    assert.equal(r.subagentModel, 'Gemini Neon (High)', `${label} subagentModel`);
  }

  // 3. Localization Bible / VoiceProfile bible_sync and comedy/jokes/wordplay/puns/poetry shards -> Carbon High
  for (const [label, input] of [
    [
      'bible_sync VoiceProfile completion',
      {
        typeName: 'self',
        role: 'Bible Sync Lead',
        prompt: '/revisar-traducao Fase 0: complete 100% of recurring VoiceProfiles via bible_sync and lock glossario.md.',
      },
    ],
    [
      'Phase 1 comedy & puns shard',
      {
        typeName: 'self',
        workspace: 'share',
        role: 'Comedy Shard Worker',
        prompt: '/revisar-traducao Fase 1: revisar piadas, trocadilhos e comédia com janela conversacional completa em scratch/l10n_shards/shard_05.json.',
      },
    ],
    [
      'Blind A/B Judge for puns & poetry',
      {
        typeName: 'research',
        role: 'Blind Table-Read & A/B Judge',
        prompt: 'Monotonic Blind A/B Judge (Legacy vs. Candidate) for poetry and wordplay puns in l10n_shards/shard_06.json.',
      },
    ],
  ]) {
    const r = classifyTask({ ...input, kind: 'subagent', config: cfgNoLog });
    assert.equal(r.isTranslation, true, `${label} should be isTranslation=true`);
    assert.equal(r.modelId, 'gemini-4-carbon-high', `${label} modelId`);
    assert.equal(r.subagentModel, 'Gemini Carbon (High)', `${label} subagentModel`);
  }

  // 4. Claude opt-in still routes to Opus/Sonnet on /revisar-traducao
  const claudeOptInJudge = classifyTask({
    typeName: 'research',
    role: 'Blind A/B Judge',
    prompt: 'Monotonic Blind A/B Judge (Legacy vs. Candidate) for key scenes [use-claude].',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(claudeOptInJudge.isTranslation, true);
  assert.equal(claudeOptInJudge.modelId, 'claude-opus-5-5-high');

  // 5. Engineering implementation tasks mentioning /revisar-traducao or classifier.mjs stay on engineering tiers
  const engCheck = classifyTask({
    typeName: 'self',
    role: 'Router Engineer',
    prompt: 'Implement /revisar-traducao routing rules in modules/model-router/lib/classifier.mjs and add unit tests.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(engCheck.isTranslation, false);
  assert.equal(engCheck.modelId, 'gemini-4-hydrogen-high');

  // 6. Read-only references to biblia.md / localization bible / glossario.md in general shards & Phase 2 stay on Helium High
  for (const [label, prompt] of [
    [
      'shard referencing biblia.md & glossario.md',
      '/revisar-traducao Fase 3: polir cenas R2/R3 de NPCs em scratch/l10n_shards/shard_01.json respeitando a biblia.md e o glossario.md travado.',
    ],
    [
      'EN shard following localization bible and locked glossary',
      '/revisar-traducao: polish R2 NPC dialogues in scratch/l10n_shards/shard_01.json following the localization bible and locked glossary.',
    ],
    [
      'Phase 2 real glossary drift vs glossario.md',
      '/revisar-traducao Fase 2: corrigir estouros de caixa/linha, desvios reais contra o glossario.md travado e refluxo VWF sintatico.',
    ],
    [
      'EN shard respecting locked glossario.md',
      '/revisar-traducao: polish R2 NPC dialogues in scratch/l10n_shards/shard_02.json respecting locked glossario.md.',
    ],
    [
      'mood humor (mau humor) does not escalate to Carbon High',
      '/revisar-traducao: polir falas do mercador que esta de mau humor nesta cena em l10n_shards/shard_03.json.',
    ],
    [
      'plural PT auditoria das traducoes',
      'Fazer auditoria das traduções do capítulo 3.',
    ],
    [
      'PT aderencia ao VoiceProfile e ao glossario.md travado (verbatim SKILL.md)',
      '/revisar-traducao Fase 3: polir falas de NPCs em l10n_shards/shard_01.json com aderência ao VoiceProfile e ao glossario.md travado.',
    ],
    [
      'PT verificando glossario.md travado',
      '/revisar-traducao Fase 3: polir falas de NPCs em l10n_shards/shard_02.json verificando o glossario.md travado.',
    ],
  ]) {
    const r = classifyTask({ typeName: 'self', prompt, kind: 'subagent', config: cfgNoLog });
    assert.equal(r.isTranslation, true, `${label} should be isTranslation=true`);
    assert.equal(r.modelId, 'gemini-helium-high', `${label} modelId`);
  }

  // 7. Plural PT auditoria das vozes & Blind A/B Judge checking edge cases stay on Neon High
  const pluralVoices = classifyTask({
    typeName: 'research',
    prompt: 'Fazer auditoria das vozes dos personagens principais.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(pluralVoices.isTranslation, true);
  assert.equal(pluralVoices.modelId, 'gemini-4-neon-high');

  const judgeEdgeCases = classifyTask({
    typeName: 'research',
    role: 'Monotonic Blind A/B Judge',
    prompt: 'Run Monotonic Blind A/B Judge (Legacy vs. Candidate) on l10n_shards/shard_01.json checking edge cases in dialogue tags.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(judgeEdgeCases.isTranslation, true);
  assert.equal(judgeEdgeCases.modelId, 'gemini-4-neon-high');

  // 8. Negative guard: generic docs/scripts/installer/cluster prompts & 2nd-gear critical audits must NEVER be hijacked to isTranslation=true
  for (const prompt of [
    'Revise the lines in README.md and update the intro.',
    'Audit the script for any missing error handling.',
    'Audit the game scripts for missing null checks and uninitialized state.',
    'Legacy review of the installer workflow and rollback behavior.',
    'Revisão de legado no instalador Windows.',
    'Auditoria de shard_01 e shard_02 do cluster distribuido.',
    'Compare o fluxo legado vs novo no instalador.',
  ]) {
    const r = classifyTask({ prompt, kind: 'session', config: cfgNoLog });
    assert.equal(r.isTranslation, false, `non-translation prompt hijacked: ${prompt} -> ${r.modelId}`);
  }

  const criticalAuditOnTranslation = classifyTask({
    typeName: 'research',
    kind: 'subagent',
    prompt: '[audit-max] auditoria pré-release máxima no módulo revisar-traducao',
    config: cfgNoLog,
  });
  assert.equal(criticalAuditOnTranslation.isTranslation, false);
  assert.equal(criticalAuditOnTranslation.modelId, 'gemini-4-neon-xhigh');

  // 9. /analise regression guards: imperative read-only glossary/bible references, EN mood humor, PT VoiceProfile quantifiers,
  //    natural PT translation/voice audits, Phase 0 0-token read-only diagnostics, and 1st-gear code/module audits mentioning revisar-traducao.
  for (const [label, prompt] of [
    [
      'imperative PT respeitar glossario.md',
      '/revisar-traducao Fase 3: polir falas de NPCs em l10n_shards/shard_01.json e respeitar o glossario.md travado.',
    ],
    [
      'imperative PT seguir biblia.md e glossario.md',
      '/revisar-traducao Fase 3: revisar falas de NPCs em l10n_shards/shard_01.json; seguir a biblia.md e o glossario.md.',
    ],
    [
      'imperative PT conferir glossario.md',
      '/revisar-traducao Fase 2: corrigir falas de NPCs em shard_01.json e conferir o glossario.md.',
    ],
    [
      'imperative EN follow locked glossary',
      '/revisar-traducao: polish R2 NPC dialogues in l10n_shards/shard_01.json and follow the locked glossary.',
    ],
    [
      'imperative EN respect localization bible',
      '/revisar-traducao: polish R2 NPC dialogues in l10n_shards/shard_01.json and respect the localization bible.',
    ],
    [
      'EN bad humor mood idiom stays Helium High',
      '/revisar-traducao: polish R2 merchant dialogues where he is in a bad humor in l10n_shards/shard_02.json.',
    ],
    [
      'PT compound title Revisao, auditoria e elevacao de traducoes',
      'Revisão, auditoria e elevação de traduções existentes das cenas de NPCs.',
    ],
    [
      'PT auditoria e polimento da traducao',
      'Fazer auditoria e polimento da tradução existente do jogo.',
    ],
  ]) {
    const r = classifyTask({ typeName: 'self', prompt, kind: 'subagent', config: cfgNoLog });
    assert.equal(r.isTranslation, true, `${label} should be isTranslation=true`);
    assert.equal(r.modelId, 'gemini-helium-high', `${label} modelId`);
  }

  for (const [label, prompt] of [
    ['PT singular auditoria de voz', 'Fazer auditoria de voz dos personagens principais.'],
    ['PT auditoria cega de vozes', 'Fazer auditoria cega de vozes dos personagens principais.'],
  ]) {
    const r = classifyTask({ typeName: 'research', prompt, kind: 'subagent', config: cfgNoLog });
    assert.equal(r.isTranslation, true, `${label} should be isTranslation=true`);
    assert.equal(r.modelId, 'gemini-4-neon-high', `${label} modelId`);
  }

  const ptPluralVoiceProfile = classifyTask({
    typeName: 'self',
    prompt: '/revisar-traducao Fase 0: preencher todos os VoiceProfiles recorrentes sem células vazias.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(ptPluralVoiceProfile.isTranslation, true);
  assert.equal(ptPluralVoiceProfile.modelId, 'gemini-4-carbon-high');

  const phase0Diagnostic = classifyTask({
    typeName: 'research',
    prompt: 'Diagnóstico Fase 0 somente leitura (triagem rápida 0-token): gerar DIAGNOSTICO_V2_COMPLETO.md + diagnostico_v2.json com triagem R1/R2/R3, voice_similarity_alerts e estimativa de escopo.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(phase0Diagnostic.isTranslation, false);
  assert.equal(phase0Diagnostic.modelId, 'gemini-helium-medium');

  for (const [label, prompt] of [
    [
      '1st-gear code audit touching revisar-traducao + .mjs',
      'Auditoria no código do módulo revisar-traducao em scripts/build-claude-skills.mjs',
    ],
    [
      '1st-gear module audit touching revisar-traducao',
      'Auditoria do módulo revisar-traducao no repositório',
    ],
    [
      'security & bug audit touching revisar-traducao module',
      'Auditoria de segurança e bugs no módulo revisar-traducao',
    ],
  ]) {
    const r = classifyTask({ typeName: 'research', prompt, kind: 'subagent', config: cfgNoLog });
    assert.equal(r.isTranslation, false, `${label} should be isTranslation=false`);
    assert.equal(r.modelId, 'gemini-4-neon-high', `${label} modelId`);
  }
});

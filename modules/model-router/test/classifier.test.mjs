import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { loadRouterConfig, normalizeRouterTier, TIERS, VALID_MODEL_IDS } from '../lib/catalog.mjs';
import { classifyTask } from '../lib/classifier.mjs';
import { rewriteAgyCliCommand, rewriteCreateConversationCommand } from '../lib/rewriter.mjs';
import { processPreToolUse } from '../hooks/pre-tool-use.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.AGY_TOOLKIT_DISABLE_ACTIVITY = '1';
const cfgNoLog = { enabled: true, minTier: 0, maxTier: 2, allowCarbonOnExplicitRequest: true, logDecisions: false };

test('1. Trivial read-only & huge pasted log stay on Hydrogen Medium (flash)', () => {
  const bigLog = '```\n' + 'INFO step ok\n'.repeat(120) + '```';
  const res = classifyTask({
    prompt: `Resuma os erros encontrados nesse log e liste os arquivos citados:\n${bigLog}`,
    typeName: 'research',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(res.modelId, 'gemini-4-hydrogen-medium');
  assert.equal(res.subagentModel, 'flash');
});

test('2. UI visual screenshot verification maps to Hydrogen Medium (flash)', () => {
  const res = classifyTask({
    prompt: 'Fotografar a tela principal nos estados vazia e cheia em janela escondida para conferir alinhamento e texto cortado.',
    role: 'UI Visual Checker',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(res.modelId, 'gemini-4-hydrogen-medium');
  assert.equal(res.subagentModel, 'flash');
});

test('3. Non-trivial parser/algorithm/ETE pipeline scales to Hydrogen High (flash)', () => {
  const res = classifyTask({
    prompt: 'Implemente o parser de binário VWF com índice de busca binária e pipeline de validação de texturas ETE em 4 arquivos.',
    workspace: 'share',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(res.modelId, 'gemini-4-hydrogen-high');
  assert.equal(res.subagentModel, 'flash');
});

test('4. Localization Bible/Glossary & watcher land on Neon High (pro)', () => {
  const resBible = classifyTask({
    prompt: 'Crie a Bíblia de Localização e Glossário garantindo tom narrativo e alto valor de prosa para os diálogos do capítulo 1.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(resBible.modelId, 'gemini-4-neon-high');
  assert.equal(resBible.subagentModel, 'pro');

  const resWatcher = classifyTask({
    prompt: 'Rode o watcher sobre o diff atual e verifique requisitos objetivos.',
    role: 'Objective Watcher',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(resWatcher.modelId, 'gemini-4-neon-high');
  assert.equal(resWatcher.subagentModel, 'pro');
});

test('5. Critical recomp/Vulkan/MVCC/WAL/security require Neon High (pro)', () => {
  const recomp = classifyTask({
    prompt: 'Investigue e corrija o deadlock no DMA do SPU2 e sincronização de shaders Vulkan no ps2recomp.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(recomp.modelId, 'gemini-4-neon-high');
  assert.equal(recomp.subagentModel, 'pro');

  const mvcc = classifyTask({
    prompt: 'Implemente engine transacional MVCC com WAL CRC32, crash recovery e snapshot isolation.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(mvcc.modelId, 'gemini-4-neon-high');
});

test('6. Full repository audit scales to Neon High (Pareto cap, no Neon XHigh)', () => {
  const res = classifyTask({
    prompt: 'Execute auditoria completa com ponytail-audit em todo o repositório buscando race condition e falhas de segurança.',
    kind: 'session',
    config: cfgNoLog,
  });
  assert.equal(res.modelId, 'gemini-4-neon-high');
  assert.equal(res.subagentModel, 'pro');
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
      lastUserInput: 'Faça um teste A/B com Neon Medium e Hydrogen High',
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
  assert.equal(browserRes.modelId, 'gemini-4-hydrogen-medium');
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
      modelName: 'gemini-4-hydrogen-medium',
    },
    cfgNoLog,
  );
  assert.equal(upgrade.overwrite?.Model, 'pro');
});

test('10. Rewrites agy CLI and CreateConversation HTTP commands cleanly', () => {
  const cli = rewriteAgyCliCommand('agy --model gemini-4-carbon-high -p "Listar os arquivos da pasta docs"', {
    config: cfgNoLog,
  });
  assert.equal(cli.changed, true);
  assert.match(cli.commandLine, /--model gemini-4-hydrogen-medium/);
  assert.doesNotMatch(cli.commandLine, /carbon/);

  const nonSession = rewriteAgyCliCommand('agy plugin list', { config: cfgNoLog });
  assert.equal(nonSession.changed, false);

  const http = rewriteCreateConversationCommand(
    `curl -sS http://localhost:60301/product.v1.ConversationService/CreateConversation -d '{"title":"SPU2","model":"flash_lite","prompt":[{"text":"Corrigir deadlock no SPU2 e pipeline Vulkan"}]}'`,
    { config: cfgNoLog },
  );
  assert.equal(http.changed, true);
  assert.match(http.commandLine, /"model":"gemini-4-neon-high"/);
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
  assert.equal(out.overwrite?.model, 'gemini-4-neon-high');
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
  assert.equal(routeResult.modelId, 'gemini-4-neon-high');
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

  // Deep audit research STILL escalates to pro when explicitly requested
  const deepAudit = classifyTask({
    role: 'Pre-Merge Code Reviewer',
    typeName: 'research',
    requestedModel: 'flash',
    prompt: 'Execute analise do diff com ponytail-review no ps2recomp buscando deadlock e race condition.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(deepAudit.subagentModel, 'pro');
});

test('14. Regression: Portuguese write verbs, bare "analise" in research, and safe CLI/HTTP rewrites', () => {
  // "buscar ... e corrigir" must NOT be capped as read-only!
  const fixCrit = classifyTask({
    prompt: 'Buscar o deadlock no WAL e corrigir o race condition no SPU2.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(fixCrit.subagentModel, 'pro');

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
  // Read-only English log summary -> Hydrogen Medium (flash)
  const enRead = classifyTask({
    prompt: 'Summarize the build log warnings and list all files in src.',
    typeName: 'research',
    kind: 'subagent',
    lang: 'en',
    config: cfgNoLog,
  });
  assert.equal(enRead.modelId, 'gemini-4-hydrogen-medium');
  assert.equal(enRead.subagentModel, 'flash');

  // Visual screenshot QA in English -> capped at flash (Hydrogen Medium/High)
  const enVisual = classifyTask({
    prompt: 'Take screenshots of the settings page in empty state and check alignment, clipped text, and hover/focus.',
    role: 'UI Visual Reviewer',
    kind: 'subagent',
    lang: 'en',
    config: cfgNoLog,
  });
  assert.equal(enVisual.subagentModel, 'flash');

  // Localization bible & narrative prose in English -> Neon High (pro)
  const enProse = classifyTask({
    prompt: 'Create a localization bible and glossary with high prose quality to translate dialogues for chapter 1.',
    kind: 'session',
    lang: 'en',
    config: cfgNoLog,
  });
  assert.equal(enProse.modelId, 'gemini-4-neon-high');
  assert.equal(enProse.subagentModel, 'pro');

  // Deep pre-merge code review in English -> Neon High+ (pro)
  const enReview = classifyTask({
    prompt: 'Run a deep code review of the diff looking for subtle edge cases and race conditions.',
    typeName: 'research',
    kind: 'subagent',
    lang: 'en',
    config: cfgNoLog,
  });
  assert.equal(enReview.subagentModel, 'pro');

  // English A/B benchmark opt-out
  const enBench = classifyTask({
    prompt: 'Implement transactional WAL',
    lastUserInput: 'Run an A/B test to compare models Neon High and Hydrogen High',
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
  assert.equal(analiseBrief.subagentModel, 'pro');
  assert.equal(analiseBrief.modelId, 'gemini-4-neon-high');

  const auditBrief = classifyTask({
    role: 'Repo Auditor core',
    typeName: 'research',
    requestedModel: 'inherit',
    prompt: 'Auditoria de repositório (ponytail-audit). Área: modules/.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(auditBrief.subagentModel, 'pro');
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


test('17. Regression: /watcher, /desempenho, full /analise briefs, and deep systems research with TypeName="research" never get clamped to flash', () => {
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
  assert.equal(watcherFull.subagentModel, 'pro');
  assert.equal(watcherFull.modelId, 'gemini-4-neon-high');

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
  assert.equal(watcherHookOut.overwrite, undefined, 'watcher inheriting from pro parent must not be downgraded to flash');

  // Full /analise brief mentioning visual QA check clause stays on Neon High (pro)
  const analiseFull = classifyTask({
    role: 'Clean Code Reviewer',
    typeName: 'research',
    requestedModel: 'pro',
    prompt: '/analise — pre-merge review (ponytail-review). Duas partes: "Fez o que ela pediu" (se UI tocada=sim, conferir evidência de verificação visual) e "Qualidade".',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(analiseFull.subagentModel, 'pro');
  assert.equal(analiseFull.modelId, 'gemini-4-neon-high');

  // /desempenho study research subagent stays on Neon High (pro)
  const perfStudy = classifyTask({
    role: 'Vulkan Performance Researcher',
    typeName: 'research',
    requestedModel: 'pro',
    prompt: 'Estudo de desempenho (/desempenho): meça onde o tempo vai por passe no GS Vulkan e feche a conta do atraso contra a referência.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(perfStudy.subagentModel, 'pro');
  assert.equal(perfStudy.modelId, 'gemini-4-neon-high');

  // Deep systems research without explicit flash cap stays on pro, while explicit Model="flash" lookup respects flash
  const deepSys = classifyTask({
    role: 'SPU2 DMA Analyzer',
    typeName: 'research',
    requestedModel: 'inherit',
    parentModel: 'gemini-4-neon-high',
    prompt: 'Analise a sincronização de DMA do SPU2 e interrupções R5900 no ps2recomp.',
    kind: 'subagent',
    config: cfgNoLog,
  });
  assert.equal(deepSys.subagentModel, 'pro');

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

test('18. Pareto TIERS (4 entries), legacy model-router.json migration, and VALID_MODEL_IDS manual overrides', () => {
  assert.equal(TIERS.length, 4);
  assert.deepEqual(
    TIERS.map((t) => t.modelId),
    ['gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-4-neon-high', 'gemini-4-carbon-high'],
  );

  // Legacy model IDs remain valid for lockModel=true manual overrides
  for (const id of ['gemini-4-hydrogen-low', 'gemini-4-neon-medium', 'gemini-4-neon-xhigh']) {
    assert.ok(VALID_MODEL_IDS.has(id), `expected VALID_MODEL_IDS to retain ${id}`);
  }

  // Legacy 0..6 tier normalization
  assert.equal(normalizeRouterTier(4, 2, { role: 'max' }), 2);
  assert.equal(normalizeRouterTier(5, 2, { role: 'max' }), 2);
  assert.equal(normalizeRouterTier(6, 2, { role: 'max' }), 3);
  assert.equal(normalizeRouterTier(4, 0, { role: 'min' }), 2);
  assert.equal(normalizeRouterTier(6, 0, { role: 'min' }), 2);

  // loadRouterConfig migrates legacy model-router.json cleanly
  const tmpCfg = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mr-legacy-'));
  const prevCfgDir = process.env.AGY_TOOLKIT_CONFIG_DIR;
  process.env.AGY_TOOLKIT_CONFIG_DIR = tmpCfg;
  try {
    fs.writeFileSync(path.join(tmpCfg, 'model-router.json'), JSON.stringify({ enabled: true, minTier: 4, maxTier: 5 }), 'utf8');
    const c1 = loadRouterConfig();
    assert.equal(c1.minTier, 2);
    assert.equal(c1.maxTier, 2);

    fs.writeFileSync(path.join(tmpCfg, 'model-router.json'), JSON.stringify({ enabled: true, minTier: 0, maxTier: 6 }), 'utf8');
    const c2 = loadRouterConfig();
    assert.equal(c2.minTier, 0);
    assert.equal(c2.maxTier, 3);
  } finally {
    if (prevCfgDir === undefined) delete process.env.AGY_TOOLKIT_CONFIG_DIR;
    else process.env.AGY_TOOLKIT_CONFIG_DIR = prevCfgDir;
    fs.rmSync(tmpCfg, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  classifyVisualFile,
  isDirectlyAuditableArtifact,
  recommendedProfileForCategories,
} from '../lib/classifier.mjs';
import {
  computeWorkspaceHash,
  getVisionAutoQaDashboardSummary,
  getWorkspaceStatePath,
  loadWorkspaceState,
  markVisualDirty,
  recordVerificationAttempt,
  recordVerificationResult,
  writeVerifySidecar,
} from '../lib/state.mjs';
import { buildVerifyArgs, parseVerifyVisualOutput, runVerifyVisualSync } from '../lib/runner.mjs';
import {
  checkVisualCommitGate,
  extractGitCommitOrPush,
  getVisionAutoQaSessionLine,
  normalizeVisionToolName,
  processVisionAutoQaPreInvocation,
  processVisionAutoQaPreToolUse,
} from '../hooks/autoqa.mjs';
import { processPreToolUse as unifiedPreToolUse } from '../../shared/hooks/pre-tool-use.mjs';
import { processPreInvocation as unifiedPreInvocation } from '../../shared/hooks/pre-invocation.mjs';
import { buildWorkspaceSnapshot } from '../../shared/hooks/session-start.mjs';
import { loadToolkitSettings, saveToolkitSettings } from '../../shared/settings.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function approxTokens(text) {
  return Math.ceil(String(text || '').trim().split(/\s+/).filter(Boolean).length * 1.35);
}

test('1. classifier categorizes all 5 visual domains accurately with zero false positives on tests/docs/artifacts', () => {
  const cases = [
    // html_ui
    ['modules/dashboard/ui/monitor.html', 'html_ui', true],
    ['web/index.htm', 'html_ui', true],
    ['styles/theme.css', 'html_ui', false],
    ['styles/layout.scss', 'html_ui', false],
    ['src/App.jsx', 'html_ui', false],
    ['src/components/Panel.tsx', 'html_ui', false],
    ['src/View.vue', 'html_ui', false],
    ['src/Button.svelte', 'html_ui', false],
    // desktop_ui
    ['ui/main.slint', 'desktop_ui', false],
    ['qml/overlay.qml', 'desktop_ui', false],
    ['Views/MainWindow.xaml', 'desktop_ui', false],
    ['src/ui/widget.rs', 'desktop_ui', false],
    ['src/hud/hp_bar.cpp', 'desktop_ui', false],
    ['include/theme_dark.h', 'desktop_ui', false],
    ['app/monitor_panel.py', 'desktop_ui', false],
    ['src/ui/renderer.rs', 'desktop_ui', false],
    // recomp_gfx
    ['shaders/bloom.wgsl', 'recomp_gfx', false],
    ['shaders/crt.glsl', 'recomp_gfx', false],
    ['shaders/copy.hlsl', 'recomp_gfx', false],
    ['shaders/post.slang', 'recomp_gfx', false],
    ['shaders/quad.vert', 'recomp_gfx', false],
    ['shaders/quad.frag', 'recomp_gfx', false],
    ['shaders/downsample.comp', 'recomp_gfx', false],
    ['src/gs/gs_upload.cpp', 'recomp_gfx', false],
    ['src/gpu/pipeline.rs', 'recomp_gfx', false],
    ['src/ppu/tile_draw.c', 'recomp_gfx', false],
    ['src/vulkan/swapchain.h', 'recomp_gfx', false],
    ['src/d3d12/render_pass.cpp', 'recomp_gfx', false],
    ['src/renderer/frame_pass.cpp', 'recomp_gfx', false],
    // texture_asset
    ['assets/sprites/hero.png', 'texture_asset', true],
    ['assets/icons/logo.webp', 'texture_asset', true],
    ['assets/tex/floor.dds', 'texture_asset', false],
    ['assets/tex/font.tga', 'texture_asset', true],
    ['assets/tex/splash.bmp', 'texture_asset', true],
    ['disc/title.tim', 'texture_asset', false],
    ['disc/menu.tm2', 'texture_asset', false],
    ['patch/font.sf2', 'texture_asset', false],
    ['patch/ui.tsf', 'texture_asset', false],
    // game_l10n
    ['.gametrans/scene01/dialogue.json', 'game_l10n', false],
    ['work/prepared_ch01.json', 'game_l10n', false],
    ['data/font_widths.json', 'game_l10n', false],
    ['src/vwf_table.cpp', 'game_l10n', false],
    ['locales/pt_BR.po', 'game_l10n', false],
    ['translations/menu.tsv', 'game_l10n', false],
  ];

  for (const [file, expectedCat, expectedDirect] of cases) {
    const res = classifyVisualFile(file);
    assert.equal(res.visual, true, `expected visual=true for ${file}`);
    assert.equal(res.category, expectedCat, `expected category=${expectedCat} for ${file}, got ${res.category}`);
    assert.equal(res.directlyAuditable, expectedDirect, `expected directlyAuditable=${expectedDirect} for ${file}`);
    assert.equal(isDirectlyAuditableArtifact(file), expectedDirect);
  }

  // Non-visual & false-positive guards
  const nonVisual = [
    'README.md',
    'modules/shared/settings.mjs',
    'modules/dashboard/lib/monitor.mjs',
    'src/core/math.rs',
    'src/audio/spu2.cpp',
    'src/args.rs',
    'reports/benchmark_results.tsv',
    'modules/dashboard/tests/dashboard.test.mjs',
    'src/components/Panel.test.tsx',
    'tests/ui/widget.rs',
    'out/diag_summary.png',
    'out/diag_UI_CLIP.png',
    'out/contact_sheet_01.png',
    'node_modules/pkg/index.html',
    'target/release/ui.rs',
    '.git/index',
  ];
  for (const file of nonVisual) {
    const res = classifyVisualFile(file);
    assert.equal(res.visual, false, `expected non-visual for ${file}, got ${res.category}`);
  }

  assert.equal(recommendedProfileForCategories(['html_ui']), 'ui');
  assert.equal(recommendedProfileForCategories(['html_ui', 'desktop_ui']), 'ui');
  assert.equal(recommendedProfileForCategories(['texture_asset']), 'texture');
  assert.equal(recommendedProfileForCategories(['game_l10n']), 'l10n');
  assert.equal(recommendedProfileForCategories(['recomp_gfx']), 'game');
  assert.equal(recommendedProfileForCategories(['html_ui', 'texture_asset']), 'auto');
});

test('2. state machine handles dirty -> failed (iter 1..4) -> passed transitions, stats, and multi-workspace sidecars', () => {
  const tmp = makeTempDir('vision-autoqa-state-');
  const stateDir = path.join(tmp, 'state');
  const wsA = path.join(tmp, 'repo-a');
  const wsB = path.join(tmp, 'repo-b');
  fs.mkdirSync(path.join(wsA, 'ui'), { recursive: true });
  fs.mkdirSync(path.join(wsB, 'shaders'), { recursive: true });

  try {
    const htmlFile = path.join(wsA, 'ui', 'panel.html');
    const shaderFile = path.join(wsB, 'shaders', 'bloom.wgsl');
    fs.writeFileSync(htmlFile, '<html><body>v1</body></html>', 'utf8');
    fs.writeFileSync(shaderFile, '@fragment fn main() {}', 'utf8');

    // Initial state is clean
    const init = loadWorkspaceState(wsA, { stateDir });
    assert.equal(init.status, 'clean');
    assert.equal(init.iteration, 0);
    assert.equal(init.maxIterations, 4);

    // Edit marks dirty & deduplicates same file
    let t = 1_700_000_000_000;
    const d1 = markVisualDirty(wsA, htmlFile, classifyVisualFile(htmlFile, { workspaceDir: wsA }), { stateDir, now: t });
    assert.equal(d1.status, 'dirty');
    assert.equal(d1.dirtyFiles.length, 1);
    assert.deepEqual(d1.categories, ['html_ui']);
    assert.ok(d1.changeFingerprint.length === 16);
    assert.ok(fs.existsSync(getWorkspaceStatePath(wsA, { stateDir })));

    const d2 = markVisualDirty(wsA, htmlFile, classifyVisualFile(htmlFile, { workspaceDir: wsA }), { stateDir, now: t + 10 });
    assert.equal(d2.dirtyFiles.length, 1, 'same file must be deduplicated');
    assert.notEqual(d2.changeFingerprint, d1.changeFingerprint, 'subsequent edit updates fingerprint');

    // Also dirty wsB to test multi-workspace sidecar isolation
    markVisualDirty(wsB, shaderFile, classifyVisualFile(shaderFile, { workspaceDir: wsB }), { stateDir, now: t + 20 });

    // Failed iterations 1 -> 2 -> 3 -> 4 (capped at maxIterations=4)
    for (let iter = 1; iter <= 4; iter++) {
      const f = recordVerificationResult(
        wsA,
        {
          tsMs: t + 100 * iter,
          verdict: iter === 4 ? 'STAGNATED_ESCALATE' : 'FIX_AND_RETRY',
          passed: false,
          defectCount: 2,
          defectSummary: `UI_LOW_CONTRAST_LEGIBILITY, UI_TEXT_CLIPPING_EDGE (iter ${iter})`,
          diagSheet: path.join(wsA, 'out', 'diag_summary.png'),
          estimatedTokensSaved: 2000,
        },
        { stateDir, now: t + 100 * iter },
      );
      assert.equal(f.status, 'failed');
      assert.equal(f.iteration, iter);
      assert.equal(f.lastDefectCount, 2);
      assert.ok(f.lastDefectSummary.length <= 120);
      assert.equal(f.stats.totalChecks, iter);
      assert.equal(f.stats.totalDefectsCaught, iter * 2);
      assert.equal(f.stats.totalAutoFixes, 0);
    }

    // Sidecar PASS for wsA followed immediately by sidecar FAIL for wsB (tests verify-events.jsonl concurrency)
    writeVerifySidecar(
      {
        tsMs: t + 1000,
        tool: 'av_verify_visual',
        profile: 'ui',
        workspaceDir: wsA,
        targets: [htmlFile],
        verdict: 'PASS',
        passed: true,
        defectCount: 0,
        defectSummary: '',
        diagSheet: null,
        estimatedTokensSaved: 2500,
      },
      { stateDir },
    );
    writeVerifySidecar(
      {
        tsMs: t + 1010,
        tool: 'av_verify_visual',
        profile: 'game',
        workspaceDir: wsB,
        targets: [shaderFile],
        verdict: 'FIX_AND_RETRY',
        passed: false,
        defectCount: 1,
        defectSummary: 'TEX_STRIDE_PITCH_SHEAR',
        diagSheet: path.join(wsB, 'out', 'diag_summary.png'),
        estimatedTokensSaved: 1800,
      },
      { stateDir },
    );

    // Even though last-verify.json now belongs to wsB, wsA still reconciles its PASS from verify-events.jsonl!
    const afterPassA = loadWorkspaceState(wsA, { stateDir });
    assert.equal(afterPassA.status, 'passed');
    assert.equal(afterPassA.iteration, 0);
    assert.equal(afterPassA.dirtyFiles.length, 0);
    assert.equal(afterPassA.lastVerdict, 'PASS');
    assert.equal(afterPassA.stats.totalChecks, 5);
    assert.equal(afterPassA.stats.totalAutoFixes, 1);
    assert.equal(afterPassA.stats.estimatedTokensSaved, 10_500);

    const afterFailB = loadWorkspaceState(wsB, { stateDir });
    assert.equal(afterFailB.status, 'failed');
    assert.equal(afterFailB.iteration, 1);
    assert.equal(afterFailB.lastDefectCount, 1);

    // Dashboard summary aggregates both workspaces accurately
    const dash = getVisionAutoQaDashboardSummary(wsA, {
      stateDir,
      settings: { visualAutoQa: true, visualAutoQaGateCommit: true },
    });
    assert.equal(dash.enabled, true);
    assert.equal(dash.gateCommit, true);
    assert.equal(dash.dirtyWorkspaces, 1);
    assert.equal(dash.activeWorkspace.workspaceHash, computeWorkspaceHash(wsA));
    assert.equal(dash.stats.totalChecks, 6);
    assert.equal(dash.stats.totalDefectsCaught, 9);
    assert.equal(dash.stats.totalAutoFixes, 1);
    assert.equal(dash.stats.estimatedTokensSaved, 12_300);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. commit/push gate blocks when dirty or failed, ignores non-commits, and allows on PASS or AGY_VISION_SKIP=1', () => {
  const tmp = makeTempDir('vision-autoqa-gate-');
  const stateDir = path.join(tmp, 'state');
  const repo = path.join(tmp, 'app');
  fs.mkdirSync(path.join(repo, 'ui'), { recursive: true });
  const prevActivity = process.env.AGY_TOOLKIT_DISABLE_ACTIVITY;
  process.env.AGY_TOOLKIT_DISABLE_ACTIVITY = '1';

  try {
    // Parser precision checks
    assert.equal(extractGitCommitOrPush('git status').matched, false);
    assert.equal(extractGitCommitOrPush('git diff --stat').matched, false);
    assert.equal(extractGitCommitOrPush('git commit --help').matched, false);
    assert.equal(extractGitCommitOrPush('git push --dry-run').matched, false);
    assert.equal(extractGitCommitOrPush('echo "git commit -m hi"').matched, false);
    assert.equal(extractGitCommitOrPush("cat <<'EOF'\ngit commit -m x\nEOF\necho ok").matched, false);
    assert.deepEqual(extractGitCommitOrPush('git commit -m "fix ui"'), {
      matched: true,
      action: 'commit',
      targetDir: '',
      skipByInlineEnv: false,
    });
    assert.equal(extractGitCommitOrPush('git -C "C:\\repo" push origin main').action, 'push');
    assert.equal(extractGitCommitOrPush('AGY_VISION_SKIP=1 git commit -m "wip"').skipByInlineEnv, true);
    assert.equal(extractGitCommitOrPush("$env:AGY_VISION_SKIP='1'; git commit -m 'wip'").skipByInlineEnv, true);

    const cssFile = path.join(repo, 'ui', 'app.css');
    fs.writeFileSync(cssFile, 'body { color: #fff; }', 'utf8');
    const visionOptions = {
      stateDir,
      settings: { visualAutoQa: true, visualAutoQaGateCommit: true },
      env: {},
      log: false,
    };

    // Clean workspace -> commit allowed
    const cleanRes = unifiedPreToolUse(
      { cwd: repo, toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "docs"' } } },
      { visionOptions, routerConfig: { enabled: false }, cacheOptions: { config: { enabled: false } } },
    );
    assert.equal(cleanRes.decision, 'allow');

    // Edit visual file via PreToolUse -> marks dirty, never blocks edit
    const editRes = unifiedPreToolUse(
      { cwd: repo, toolCall: { name: 'edit_file', args: { Path: cssFile } } },
      { visionOptions },
    );
    assert.equal(editRes.decision, 'allow');

    // git commit while dirty -> DENIED with crisp 1-line actionable reason (even without conversationId!)
    const dirtyCommit = unifiedPreToolUse(
      { cwd: repo, toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "style update"' } } },
      { visionOptions, routerConfig: { enabled: false }, cacheOptions: { config: { enabled: false } } },
    );
    assert.equal(dirtyCommit.decision, 'deny');
    assert.match(dirtyCommit.reason || '', /\[agy-vision auto-qa\].*Commit blocked.*av_verify_visual/);
    assert.equal(dirtyCommit.reason.includes('\n'), false, 'reason must be a crisp single line');

    // git push while dirty -> also DENIED
    const dirtyPush = checkVisualCommitGate({ cwd: repo }, 'git push origin main', visionOptions);
    assert.equal(dirtyPush.decision, 'deny');
    assert.match(dirtyPush.reason || '', /Push blocked/);

    // git status while dirty -> ALLOWED
    const gitStatus = checkVisualCommitGate({ cwd: repo }, 'git status -s', visionOptions);
    assert.equal(gitStatus.decision, 'allow');

    // AGY_VISION_SKIP=1 (env or inline) -> ALLOWED
    const envSkip = checkVisualCommitGate({ cwd: repo }, 'git commit -m "wip"', {
      ...visionOptions,
      env: { AGY_VISION_SKIP: '1' },
    });
    assert.equal(envSkip.decision, 'allow');

    const inlineSkip = checkVisualCommitGate({ cwd: repo }, 'AGY_VISION_SKIP=1 git commit -m "wip"', visionOptions);
    assert.equal(inlineSkip.decision, 'allow');

    // visualAutoQaGateCommit=false -> ALLOWED
    const gateDisabled = checkVisualCommitGate({ cwd: repo }, 'git commit -m "wip"', {
      ...visionOptions,
      settings: { visualAutoQa: true, visualAutoQaGateCommit: false },
    });
    assert.equal(gateDisabled.decision, 'allow');

    // Verification FAILED -> STILL DENIED with defect summary
    recordVerificationResult(
      repo,
      { passed: false, verdict: 'FIX_AND_RETRY', defectCount: 3, defectSummary: 'UI_LOW_CONTRAST_LEGIBILITY' },
      { stateDir },
    );
    const failedCommit = checkVisualCommitGate({ cwd: repo }, 'git commit -m "still broken"', visionOptions);
    assert.equal(failedCommit.decision, 'deny');
    assert.match(failedCommit.reason || '', /visual QA failed \(3 defects, iter 1\/4: UI_LOW_CONTRAST_LEGIBILITY\)/);

    // Verification PASSED via sidecar -> ALLOWED!
    writeVerifySidecar(
      {
        tsMs: Date.now() + 50,
        tool: 'av_verify_visual',
        workspaceDir: repo,
        targets: [cssFile],
        verdict: 'PASS',
        passed: true,
        defectCount: 0,
      },
      { stateDir },
    );
    const passedCommit = unifiedPreToolUse(
      { cwd: repo, toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "verified ui"' } } },
      { visionOptions, routerConfig: { enabled: false }, cacheOptions: { config: { enabled: false } } },
    );
    assert.equal(passedCommit.decision, 'allow');
  } finally {
    if (prevActivity === undefined) delete process.env.AGY_TOOLKIT_DISABLE_ACTIVITY;
    else process.env.AGY_TOOLKIT_DISABLE_ACTIVITY = prevActivity;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. PreInvocation is prompt-cache safe: zero tokens when clean/deduped/subagent, ~45-65 tokens once per fingerprint+iteration', () => {
  const tmp = makeTempDir('vision-autoqa-preinv-');
  const stateDir = path.join(tmp, 'state');
  const repo = path.join(tmp, 'web');
  fs.mkdirSync(repo, { recursive: true });
  const prevActivity = process.env.AGY_TOOLKIT_DISABLE_ACTIVITY;
  process.env.AGY_TOOLKIT_DISABLE_ACTIVITY = '1';

  try {
    const html = path.join(repo, 'index.html');
    fs.writeFileSync(html, '<h1>Hello</h1>', 'utf8');
    const visionOptions = {
      stateDir,
      settings: { visualAutoQa: true, visualAutoQaGateCommit: true },
      env: {},
      log: false,
    };

    // Clean workspace -> ZERO injection
    assert.deepEqual(
      unifiedPreInvocation(
        { workspacePaths: [repo], invocationNum: 0, lastUserInput: 'hello' },
        { mediaConfig: { enabled: false }, inboxOptions: { config: { enabled: false } }, visionOptions },
      ),
      {},
    );

    // Mark dirty via PreToolUse write_file
    processVisionAutoQaPreToolUse(
      { workspacePaths: [repo], toolCall: { name: 'write_file', args: { Path: html } } },
      visionOptions,
    );

    // Subagent transcript (both real non-<USER_REQUEST> transcript file AND subagent path) -> ZERO injection
    const realSubTranscript = path.join(tmp, 'worker_transcript.jsonl');
    fs.writeFileSync(
      realSubTranscript,
      JSON.stringify({ type: 'USER_INPUT', content: 'Inspect diag_summary.png and report visual defects.' }) + '\n',
      'utf8',
    );
    assert.deepEqual(
      processVisionAutoQaPreInvocation(
        { workspacePaths: [repo], transcriptPath: realSubTranscript, lastUserInput: 'inspect' },
        visionOptions,
      ),
      {},
    );
    assert.deepEqual(
      processVisionAutoQaPreInvocation(
        { workspacePaths: [repo], transcriptPath: path.join(tmp, 'subagents', 'subagent_1.jsonl'), lastUserInput: 'inspect' },
        visionOptions,
      ),
      {},
    );

    // /compact turn -> ZERO injection
    assert.deepEqual(
      processVisionAutoQaPreInvocation({ workspacePaths: [repo], lastUserInput: '/compact' }, visionOptions),
      {},
    );

    // First PreInvocation on dirty workspace -> injects ONE ultra-compact (~45-65 tokens) message
    const first = unifiedPreInvocation(
      { workspacePaths: [repo], invocationNum: 1, lastUserInput: 'build ui' },
      { mediaConfig: { enabled: false }, inboxOptions: { config: { enabled: false } }, visionOptions },
    );
    assert.equal(first.injectSteps?.length, 1);
    const msg1 = first.injectSteps[0].systemMessage.systemMessage;
    assert.match(msg1, /^\[agy-vision auto-qa\] Visual changes pending verification \(html_ui: index\.html\)/);
    assert.match(msg1, /av_verify_visual/);
    assert.match(msg1, /flash subagent/);
    const tok1 = approxTokens(msg1);
    assert.ok(tok1 >= 35 && tok1 <= 75, `expected compact ~45-65 token notice, got ~${tok1} tokens: ${msg1}`);

    // Second PreInvocation with SAME changeFingerprint & iteration -> ZERO injection (prompt-cache safe!)
    const dup = processVisionAutoQaPreInvocation({ workspacePaths: [repo], invocationNum: 2 }, visionOptions);
    assert.deepEqual(dup, {});

    // Failed verification increments iteration 0 -> 1 -> injects ONCE with failure details
    recordVerificationResult(
      repo,
      {
        passed: false,
        verdict: 'FIX_AND_RETRY',
        defectCount: 2,
        defectSummary: 'UI_TEXT_CLIPPING_EDGE',
        diagSheet: path.join(repo, 'diag_summary.png'),
      },
      { stateDir },
    );
    const failInject = processVisionAutoQaPreInvocation({ workspacePaths: [repo], invocationNum: 3 }, visionOptions);
    assert.equal(failInject.injectSteps?.length, 1);
    const msgFail = failInject.injectSteps[0].systemMessage.systemMessage;
    assert.match(msgFail, /Visual QA failed \(2 defects, iter 1\/4/);
    assert.match(msgFail, /diag_summary\.png/);

    // Repeat at same failed iteration -> ZERO injection
    assert.deepEqual(processVisionAutoQaPreInvocation({ workspacePaths: [repo], invocationNum: 4 }, visionOptions), {});

    // Pass verification -> ZERO injection
    recordVerificationResult(repo, { passed: true, verdict: 'PASS', defectCount: 0 }, { stateDir });
    assert.deepEqual(processVisionAutoQaPreInvocation({ workspacePaths: [repo], invocationNum: 5 }, visionOptions), {});
  } finally {
    if (prevActivity === undefined) delete process.env.AGY_TOOLKIT_DISABLE_ACTIVITY;
    else process.env.AGY_TOOLKIT_DISABLE_ACTIVITY = prevActivity;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. SessionStart appends 1 compact vision-qa line ONLY when pending or failed', () => {
  const tmp = makeTempDir('vision-autoqa-ss-');
  const stateDir = path.join(tmp, 'state');
  const repo = path.join(tmp, 'proj');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'index.html'), '<div>ok</div>', 'utf8');
  fs.writeFileSync(path.join(repo, 'style.css'), 'div { color: red; }', 'utf8');

  try {
    const visionOptions = { stateDir, settings: { visualAutoQa: true, visualAutoQaGateCommit: true }, env: {} };

    // Clean -> no vision-qa line
    assert.equal(getVisionAutoQaSessionLine(repo, visionOptions), '');
    const snapClean = buildWorkspaceSnapshot(repo, { memoryCheckpoint: false, visionOptions });
    assert.equal(snapClean.includes('vision-qa:'), false);

    // Dirty (2 files) -> 1 short pending line
    markVisualDirty(repo, path.join(repo, 'index.html'), { category: 'html_ui' }, { stateDir });
    markVisualDirty(repo, path.join(repo, 'style.css'), { category: 'html_ui' }, { stateDir });
    const snapDirty = buildWorkspaceSnapshot(repo, { memoryCheckpoint: false, visionOptions });
    assert.match(snapDirty, /vision-qa: pending \(2 files\) \| run av_verify_visual/);

    // Failed -> 1 short failed line
    recordVerificationResult(repo, { passed: false, defectCount: 3, verdict: 'FIX_AND_RETRY' }, { stateDir });
    const snapFailed = buildWorkspaceSnapshot(repo, { memoryCheckpoint: false, visionOptions });
    assert.match(snapFailed, /vision-qa: failed \(3 defects, iter 1\/4\) \| run av_verify_visual/);

    // Passed -> back to zero vision-qa line
    recordVerificationResult(repo, { passed: true, defectCount: 0, verdict: 'PASS' }, { stateDir });
    const snapPassed = buildWorkspaceSnapshot(repo, { memoryCheckpoint: false, visionOptions });
    assert.equal(snapPassed.includes('vision-qa:'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('6. hooks.json matcher, settings toggles, vision tool tracking, runner.mjs, and AGENTS.md size (<16 KB)', () => {
  // hooks.json matcher verification
  const hooks = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8'));
  const matcher = hooks['agy-toolkit']?.PreToolUse?.[0]?.matcher || '';
  for (const token of [
    'edit_file',
    'write_file',
    'replace_file_content',
    'multi_replace_file_content',
    'av_verify_visual',
    'av_capture_html',
    'av_check_dump',
    'av_check_l10n',
    'av_run_scene',
  ]) {
    assert.ok(matcher.split('|').includes(token), `hooks.json PreToolUse matcher missing ${token}`);
  }

  // Tool name normalization (raw + MCP-prefixed)
  assert.equal(normalizeVisionToolName('av_verify_visual'), 'av_verify_visual');
  assert.equal(normalizeVisionToolName('mcp__agy-toolkit_vision__av_verify_visual'), 'av_verify_visual');
  assert.equal(normalizeVisionToolName('agy-toolkit_vision/av_capture_html'), 'av_capture_html');
  assert.equal(normalizeVisionToolName('read_file'), '');

  // AGENTS.md stays under 16 KB and documents av_verify_visual
  const agentsPath = path.join(REPO_ROOT, 'rules', 'AGENTS.md');
  const agentsBytes = fs.statSync(agentsPath).size;
  assert.ok(agentsBytes < 16 * 1024, `rules/AGENTS.md must stay < 16 KB, got ${agentsBytes} B`);
  assert.match(fs.readFileSync(agentsPath, 'utf8'), /av_verify_visual/);

  // settings.mjs defaults & persistence
  const tmp = makeTempDir('vision-autoqa-cfg-');
  const prevCfg = process.env.AGY_TOOLKIT_CONFIG_DIR;
  process.env.AGY_TOOLKIT_CONFIG_DIR = tmp;
  try {
    const def = loadToolkitSettings();
    assert.equal(def.visualAutoQa, true);
    assert.equal(def.visualAutoQaGateCommit, true);

    const updated = saveToolkitSettings({ visualAutoQa: false, visualAutoQaGateCommit: false });
    assert.equal(updated.visualAutoQa, false);
    assert.equal(updated.visualAutoQaGateCommit, false);
    assert.throws(() => saveToolkitSettings({ visualAutoQa: 'yes' }), /boolean/);
    assert.throws(() => saveToolkitSettings({ visualAutoQaGateCommit: 1 }), /boolean/);

    // Runner CLI args match agy-vision verify-visual (no invalid --json flag, --project, isolated ledger)
    const built = buildVerifyArgs(['page.html'], {
      profile: 'ui',
      projectId: 'demo',
      loopId: 'loop1',
      stateDir: tmp,
    });
    assert.equal(built.args.includes('--json'), false);
    assert.equal(built.args.includes('--project'), true);
    assert.equal(built.args.includes('--ledger'), true);

    // Runner JSON output parser (matches av_cli compact JSON: diag_summary, defects[].rule, cache_hits, fix_model)
    const parsedFail = parseVerifyVisualOutput(
      JSON.stringify({
        verdict: 'FIX_AND_RETRY',
        passed: false,
        defect_count: 2,
        cache_hits: 1,
        defects: [
          { rule: 'UI_TEXT_CLIPPING_EDGE', msg: 'clipped' },
          { rule: 'UI_LOW_CONTRAST_LEGIBILITY', msg: 'low contrast' },
        ],
        diag_summary: 'C:/tmp/diag_summary.png',
        visual_inspector_model: 'flash',
        fix_model: 'Gemini Hydrogen (High)',
        elapsed_ms: 14.5,
      }),
    );
    assert.equal(parsedFail.passed, false);
    assert.equal(parsedFail.defectCount, 2);
    assert.equal(parsedFail.cacheHit, true);
    assert.match(parsedFail.defectSummary, /UI_TEXT_CLIPPING_EDGE/);
    assert.equal(parsedFail.diagSheet, 'C:/tmp/diag_summary.png');
    assert.equal(parsedFail.visualInspectorModel, 'flash');
    assert.equal(parsedFail.fixModel, 'Gemini Hydrogen (High)');

    // Runner fails open cleanly when binary is missing
    const targetHtml = path.join(tmp, 'page.html');
    fs.writeFileSync(targetHtml, '<p>hi</p>', 'utf8');
    const missing = runVerifyVisualSync([targetHtml], { binPath: path.join(tmp, 'no-such-bin.exe') });
    assert.equal(missing.available, false);
    assert.equal(missing.skipped, true);

    // Runner executes fake binary at BelowNormal priority and updates state + sidecar
    const stateDir = path.join(tmp, 'autoqa-state');
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const wsHtml = path.join(ws, 'app.html');
    fs.writeFileSync(wsHtml, '<main>ok</main>', 'utf8');
    markVisualDirty(ws, wsHtml, { category: 'html_ui' }, { stateDir });

    // Record attempt via MCP-prefixed vision tool ignores unrelated targets and marks matching targets verifying
    const ignoredAttempt = recordVerificationAttempt(
      ws,
      { toolName: 'av_verify_visual', targets: [path.join(tmp, 'other-repo', 'x.html')] },
      { stateDir },
    );
    assert.equal(ignoredAttempt.updated, false);
    assert.equal(loadWorkspaceState(ws, { stateDir }).status, 'dirty');

    processVisionAutoQaPreToolUse(
      {
        cwd: ws,
        toolCall: { name: 'mcp__agy-toolkit_vision__av_verify_visual', args: { targets: [wsHtml] } },
      },
      { stateDir, settings: { visualAutoQa: true, visualAutoQaGateCommit: true }, env: {}, log: false },
    );
    assert.equal(loadWorkspaceState(ws, { stateDir }).status, 'verifying');

    // Fake agy-vision CLI shim (.mjs works reliably across Windows/Linux/macOS with Node 22+)
    const fakeBin = path.join(tmp, 'fake-agy-vision.mjs');
    fs.writeFileSync(
      fakeBin,
      'process.stdout.write(JSON.stringify({ verdict: "PASS", passed: true, defect_count: 0, elapsed_ms: 9 }) + "\\n");\n',
      'utf8',
    );
    const fakeRun = runVerifyVisualSync([wsHtml], {
      binPath: fakeBin,
      workspaceDir: ws,
      stateDir,
    });
    assert.equal(fakeRun.ok, true);
    assert.equal(fakeRun.passed, true);
    assert.equal(loadWorkspaceState(ws, { stateDir }).status, 'passed');
  } finally {
    if (prevCfg === undefined) delete process.env.AGY_TOOLKIT_CONFIG_DIR;
    else process.env.AGY_TOOLKIT_CONFIG_DIR = prevCfg;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('7. hot-path hook latency stays well under 10ms budget and live CLI hook handles edit + commit gate end-to-end', () => {
  const tmp = makeTempDir('vision-autoqa-perf-');
  const stateDir = path.join(tmp, 'state');
  const repo = path.join(tmp, 'perf-repo');
  fs.mkdirSync(path.join(repo, 'ui'), { recursive: true });
  const prevActivity = process.env.AGY_TOOLKIT_DISABLE_ACTIVITY;
  process.env.AGY_TOOLKIT_DISABLE_ACTIVITY = '1';

  try {
    const htmlFile = path.join(repo, 'ui', 'view.html');
    const jsFile = path.join(repo, 'core.mjs');
    fs.writeFileSync(htmlFile, '<div>fast</div>', 'utf8');
    fs.writeFileSync(jsFile, 'export const x = 1;\n', 'utf8');

    const visionOptions = {
      stateDir,
      settings: { visualAutoQa: true, visualAutoQaGateCommit: true },
      env: {},
      log: false,
    };

    // Warmup JIT
    processVisionAutoQaPreToolUse({ cwd: repo, toolCall: { name: 'edit_file', args: { Path: jsFile } } }, visionOptions);
    processVisionAutoQaPreToolUse({ cwd: repo, toolCall: { name: 'edit_file', args: { Path: htmlFile } } }, visionOptions);

    // Non-visual edit: < 2ms
    const t0 = performance.now();
    for (let i = 0; i < 20; i++) {
      processVisionAutoQaPreToolUse({ cwd: repo, toolCall: { name: 'edit_file', args: { Path: jsFile } } }, visionOptions);
    }
    const nonVisualAvgMs = (performance.now() - t0) / 20;
    assert.ok(nonVisualAvgMs < 2, `non-visual edit avg must be <2ms, got ${nonVisualAvgMs.toFixed(2)}ms`);

    // Visual edit: < 10ms
    const t1 = performance.now();
    for (let i = 0; i < 10; i++) {
      processVisionAutoQaPreToolUse({ cwd: repo, toolCall: { name: 'edit_file', args: { Path: htmlFile } } }, visionOptions);
    }
    const visualAvgMs = (performance.now() - t1) / 10;
    assert.ok(visualAvgMs < 10, `visual edit avg must be <10ms, got ${visualAvgMs.toFixed(2)}ms`);

    // PreInvocation deduped hot-path: < 5ms
    processVisionAutoQaPreInvocation({ cwd: repo, invocationNum: 0 }, visionOptions);
    const t2 = performance.now();
    for (let i = 0; i < 20; i++) {
      processVisionAutoQaPreInvocation({ cwd: repo, invocationNum: i + 1 }, visionOptions);
    }
    const preInvAvgMs = (performance.now() - t2) / 20;
    assert.ok(preInvAvgMs < 5, `deduped PreInvocation avg must be <5ms, got ${preInvAvgMs.toFixed(2)}ms`);

    // Commit gate check: < 10ms
    const t3 = performance.now();
    for (let i = 0; i < 10; i++) {
      const g = checkVisualCommitGate({ cwd: repo }, 'git commit -m "test"', visionOptions);
      assert.equal(g.decision, 'deny');
    }
    const gateAvgMs = (performance.now() - t3) / 10;
    assert.ok(gateAvgMs < 10, `commit gate avg must be <10ms, got ${gateAvgMs.toFixed(2)}ms`);

    // End-to-end subprocess check through unified shared/hooks/pre-tool-use.mjs
    const subEnv = {
      ...process.env,
      AGY_VISION_AUTOQA_DIR: stateDir,
      AGY_TOOLKIT_DISABLE_ACTIVITY: '1',
      AGY_TOOLKIT_DISABLE_LS_BRIDGE: '1',
    };
    const subCommit = spawnSync(
      process.execPath,
      ['--no-warnings', path.join(REPO_ROOT, 'modules', 'shared', 'hooks', 'pre-tool-use.mjs')],
      {
        cwd: REPO_ROOT,
        input: JSON.stringify({
          cwd: repo,
          toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "blocked"' } },
        }),
        encoding: 'utf8',
        env: subEnv,
      },
    );
    assert.equal(subCommit.status, 0, subCommit.stderr);
    const parsedSub = JSON.parse(subCommit.stdout);
    assert.equal(parsedSub.decision, 'deny');
    assert.match(parsedSub.reason || '', /\[agy-vision auto-qa\]/);
  } finally {
    if (prevActivity === undefined) delete process.env.AGY_TOOLKIT_DISABLE_ACTIVITY;
    else process.env.AGY_TOOLKIT_DISABLE_ACTIVITY = prevActivity;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

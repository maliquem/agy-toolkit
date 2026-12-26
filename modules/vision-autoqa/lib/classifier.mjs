import path from 'node:path';

export const VISUAL_CATEGORIES = Object.freeze([
  'html_ui',
  'desktop_ui',
  'recomp_gfx',
  'texture_asset',
  'game_l10n',
]);

const HTML_UI_EXTS = new Set([
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.jsx',
  '.tsx',
  '.vue',
  '.svelte',
]);

const DESKTOP_UI_EXTS = new Set(['.slint', '.qml', '.xaml']);

const RECOMP_SHADER_EXTS = new Set([
  '.wgsl',
  '.glsl',
  '.hlsl',
  '.slang',
  '.vert',
  '.frag',
  '.comp',
  '.fx',
  '.psh',
  '.vsh',
]);

const TEXTURE_ASSET_EXTS = new Set([
  '.png',
  '.webp',
  '.dds',
  '.tga',
  '.bmp',
  '.tim',
  '.tm2',
  '.sf2',
  '.tsf',
]);

const DIRECT_AUDIT_EXTS = new Set([
  '.html',
  '.htm',
  '.png',
  '.webp',
  '.bmp',
  '.tga',
  '.rqabuf',
]);

const CODE_EXTS = new Set([
  '.rs',
  '.cpp',
  '.cc',
  '.cxx',
  '.c',
  '.h',
  '.hpp',
  '.hh',
  '.py',
]);

const IGNORED_SEGMENTS = new Set([
  'node_modules',
  '.git',
  'target',
  'dist',
  'build',
  'build-dev',
  'build-pgogen',
  '.next',
  '.nuxt',
  '.cache',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  'scratch',
  '.gemini',
  'agy-guard-stubs',
  'media-slim-cache',
]);

const TEST_SEGMENTS = new Set([
  'test',
  'tests',
  '__tests__',
  'fixtures',
  'testdata',
  'mocks',
  '__mocks__',
]);

const TEST_BASENAME_RE = /(?:\.(?:test|spec)\.[^./]+$|_(?:test|spec)\.[^./]+$|^test_)/i;
const DIAG_OUTPUT_RE = /^(?:diag_.*|contact_sheet.*|qa_dump.*)\.(?:png|webp|bmp|jpg|jpeg)$/i;

const GAMETRANS_SEGMENT_RE = /(?:^|\/)\.gametrans(?:\/|$)/i;
const L10N_DIR_RE = /(?:^|\/)(?:l10n|i18n|locales?|translations?|traducao|traducoes|lang)(?:\/|$)/i;
const L10N_TSV_HINT_RE = /(?:l10n|i18n|locale|locales|lang|transl|traduc|dialog|script|strings?|pt[_-]?br|en[_-]?us|gametrans)/i;
const PREPARED_JSON_RE = /^prepared_.*\.json$/i;
const VWF_NAME_RE = /^vwf/i;
const L10N_DATA_EXTS = new Set(['.json', '.tsv', '.csv', '.ftl', '.xlf', '.xliff']);

const RECOMP_GFX_STRICT_RE =
  /(?:^|[/_.-])(?:shaders?|gs|gpu|ppu|vulkan|vk|d3d(?:9|11|12)?|dx12|dxgi|gfx|swapchain|framebuffer|vram|raster(?:izer)?|blitter|postproc|sprite|tilemap)(?:[/_.-]|$)/i;
const RECOMP_RENDERER_RE = /(?:^|[/_.-])renderer(?:[/_.-]|$)/i;
const DESKTOP_UI_PATH_RE =
  /(?:^|[/_.-])(?:ui|hud|render|widget|widgets|monitor|theme|themes|overlay|window|layout|panel|canvas|direct2d|d2d|dwrite|gpui|egui|imgui|qt|gtk|tkinter|font|fonts|glyph|typography)(?:[/_.-]|$)/i;

/**
 * Normalizes a file path to forward slashes for fast, cross-platform classification.
 */
export function normalizeMatchPath(rawPath, workspaceDir = '') {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  let target = s;
  if (workspaceDir && path.isAbsolute(s) && path.isAbsolute(workspaceDir)) {
    const rel = path.relative(workspaceDir, s);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      target = rel;
    }
  }
  return target.replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * Maps a list of visual categories to the optimal `agy-vision verify-visual --profile`.
 */
export function recommendedProfileForCategories(categories = []) {
  const unique = [...new Set(Array.isArray(categories) ? categories.filter(Boolean) : [])];
  if (unique.length === 0) return 'auto';
  if (unique.every((c) => c === 'html_ui' || c === 'desktop_ui')) return 'ui';
  if (unique.length === 1) {
    if (unique[0] === 'texture_asset') return 'texture';
    if (unique[0] === 'game_l10n') return 'l10n';
    if (unique[0] === 'recomp_gfx') return 'game';
  }
  return 'auto';
}

/**
 * True when the file itself can be handed directly to `agy-vision verify-visual`.
 */
export function isDirectlyAuditableArtifact(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return DIRECT_AUDIT_EXTS.has(ext);
}

/**
 * Fast (<0.1ms) visual-change classifier with zero external deps and strict false-positive guards.
 */
export function classifyVisualFile(filePath, options = {}) {
  const raw = String(filePath || '').trim();
  if (!raw) return { visual: false, category: null, profile: null, directlyAuditable: false, reason: 'empty' };

  const matchPath = normalizeMatchPath(raw, options.workspaceDir || '');
  const lowerPath = matchPath.toLowerCase();
  const segments = lowerPath.split('/').filter(Boolean);
  const basename = segments[segments.length - 1] || '';
  const ext = path.extname(basename).toLowerCase();

  // Ignore build outputs, caches, git metadata, and generated scratch dirs (except .gametrans)
  for (let i = 0; i < segments.length - 1; i++) {
    if (IGNORED_SEGMENTS.has(segments[i])) {
      return { visual: false, category: null, profile: null, directlyAuditable: false, reason: 'ignored_dir' };
    }
  }

  // Ignore diagnostic/contact-sheet outputs so QA artifacts never re-dirty the workspace
  if (DIAG_OUTPUT_RE.test(basename)) {
    return { visual: false, category: null, profile: null, directlyAuditable: false, reason: 'diag_artifact' };
  }

  // Ignore test/spec/fixture files by default so editing unit tests does not trigger visual QA
  if (options.includeTests !== true) {
    for (let i = 0; i < segments.length - 1; i++) {
      if (TEST_SEGMENTS.has(segments[i])) {
        return { visual: false, category: null, profile: null, directlyAuditable: false, reason: 'test_dir' };
      }
    }
    if (TEST_BASENAME_RE.test(basename)) {
      return { visual: false, category: null, profile: null, directlyAuditable: false, reason: 'test_file' };
    }
  }

  const directlyAuditable = DIRECT_AUDIT_EXTS.has(ext);
  const makeMatch = (category) => ({
    visual: true,
    category,
    profile: recommendedProfileForCategories([category]),
    directlyAuditable,
    reason: category,
  });

  // 1. Game localization / VWF / font width tables (highest precedence even for JSON/C/Python)
  if (
    GAMETRANS_SEGMENT_RE.test(lowerPath) ||
    PREPARED_JSON_RE.test(basename) ||
    basename === 'font_widths.json' ||
    VWF_NAME_RE.test(basename) ||
    ext === '.po' ||
    ext === '.pot' ||
    (ext === '.tsv' && (L10N_DIR_RE.test(lowerPath) || L10N_TSV_HINT_RE.test(lowerPath))) ||
    (L10N_DIR_RE.test(lowerPath) && L10N_DATA_EXTS.has(ext))
  ) {
    return makeMatch('game_l10n');
  }

  // 2. Shader extensions -> recomp_gfx
  if (RECOMP_SHADER_EXTS.has(ext)) {
    return makeMatch('recomp_gfx');
  }

  // 3. Texture & raster/console image assets -> texture_asset
  if (TEXTURE_ASSET_EXTS.has(ext)) {
    return makeMatch('texture_asset');
  }

  // 4. Web / HTML / CSS / component UI -> html_ui
  if (HTML_UI_EXTS.has(ext)) {
    return makeMatch('html_ui');
  }

  // 5. Declarative desktop UI formats -> desktop_ui
  if (DESKTOP_UI_EXTS.has(ext)) {
    return makeMatch('desktop_ui');
  }

  // 6. Native/scripting code files matching graphics or desktop UI/HUD patterns
  if (CODE_EXTS.has(ext)) {
    if (RECOMP_GFX_STRICT_RE.test(lowerPath)) {
      return makeMatch('recomp_gfx');
    }
    if (DESKTOP_UI_PATH_RE.test(lowerPath)) {
      return makeMatch('desktop_ui');
    }
    if (RECOMP_RENDERER_RE.test(lowerPath)) {
      return makeMatch('recomp_gfx');
    }
  }

  return { visual: false, category: null, profile: null, directlyAuditable: false, reason: 'non_visual' };
}

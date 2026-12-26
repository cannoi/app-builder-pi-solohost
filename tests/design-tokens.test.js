import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DESIGN_PRESETS,
  SPACING_SCALE,
  contrastRatio,
  meetsWcagAA,
  getDesignPreset,
} from '../src/design/presets/index.js';
import {
  generateTokensCss,
  generateComponentsCss,
  lintCssTokens,
  applyDesignPresetToDir,
} from '../src/design/tokens.js';
import {
  VIEWPORT_MATRIX,
  chooseNavigationLayout,
  generateResponsiveLayoutCss,
  buildHtmlDocumentMeta,
} from '../src/design/layouts.js';

test('all 10 design presets satisfy WCAG AA contrast (>= 4.5:1) in light and dark modes', () => {
  assert.equal(DESIGN_PRESETS.length, 10);
  for (const preset of DESIGN_PRESETS) {
    for (const mode of ['light', 'dark']) {
      const p = preset[mode];
      const textOnBg = contrastRatio(p.text, p.bg);
      const textOnSurface = contrastRatio(p.text, p.surface);
      const mutedOnSurface = contrastRatio(p.textMuted, p.surface);
      const primaryContrast = contrastRatio(p.primaryContrast, p.primary);
      assert.equal(meetsWcagAA(p.text, p.bg), true, `${preset.id}.${mode} text/bg contrast=${textOnBg}`);
      assert.equal(meetsWcagAA(p.text, p.surface), true, `${preset.id}.${mode} text/surface contrast=${textOnSurface}`);
      assert.equal(meetsWcagAA(p.textMuted, p.surface), true, `${preset.id}.${mode} muted/surface contrast=${mutedOnSurface}`);
      assert.equal(meetsWcagAA(p.primaryContrast, p.primary), true, `${preset.id}.${mode} primaryContrast/primary contrast=${primaryContrast}`);
    }
  }
  assert.deepEqual(SPACING_SCALE, [0, 4, 8, 12, 16, 20, 24, 32, 40, 48, 64]);
});

test('generateComponentsCss and generateResponsiveLayoutCss pass token CSS linter without magic hex/spacing', () => {
  const compCss = generateComponentsCss();
  const layoutCss = generateResponsiveLayoutCss();
  assert.equal(lintCssTokens(compCss).ok, true, JSON.stringify(lintCssTokens(compCss).violations));
  assert.equal(lintCssTokens(layoutCss).ok, true, JSON.stringify(lintCssTokens(layoutCss).violations));

  const badCss = '.box { color: #ff00aa; padding: 13px; margin: 7px; }';
  const badLint = lintCssTokens(badCss);
  assert.equal(badLint.ok, false);
  assert.ok(badLint.violations.some((v) => v.rule === 'css.no-raw-hex'));
  assert.ok(badLint.violations.some((v) => v.rule === 'css.magic-spacing'));
});

test('applyDesignPresetToDir performs 1-click preset & color swap with 0 AI calls', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'design-swap-'));
  try {
    await fs.mkdir(path.join(tmpDir, 'metadata'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'metadata', 'blueprint.json'), JSON.stringify({ designPreset: 'solo-modern' }), 'utf8');

    const res = await applyDesignPresetToDir(tmpDir, { presetId: 'clinical-calm', primaryColor: '#1e3a8a' });
    assert.equal(res.ok, true);
    assert.equal(res.aiCalls, 0);
    assert.equal(res.presetId, getDesignPreset('clinical-calm').id);

    const tokensCss = await fs.readFile(res.tokensPath, 'utf8');
    assert.match(tokensCss, /--preset-id:\s*"clinical-calm"/);
    assert.match(tokensCss, /--primary:\s*#1e3a8a/i);

    const bp = JSON.parse(await fs.readFile(path.join(tmpDir, 'metadata', 'blueprint.json'), 'utf8'));
    assert.equal(bp.designPreset, 'clinical-calm');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('layout selector, 3 viewports, and RTL HTML metadata work across languages', () => {
  assert.deepEqual(VIEWPORT_MATRIX.map((v) => v.width), [1440, 820, 390]);
  assert.equal(chooseNavigationLayout({ industry: 'clinic' }), 'sidebar_admin');
  assert.equal(chooseNavigationLayout({ industry: 'community' }), 'bottom_tab_mobile');
  assert.equal(chooseNavigationLayout({ industry: 'education' }), 'top_nav_content');

  assert.deepEqual(buildHtmlDocumentMeta({ title: 'X', language: 'Arabic' }).dir, 'rtl');
  assert.deepEqual(buildHtmlDocumentMeta({ title: 'X', language: 'Vietnamese' }).dir, 'ltr');
  assert.match(generateTokensCss('arcade-neon'), /--bg:\s*#/);
});

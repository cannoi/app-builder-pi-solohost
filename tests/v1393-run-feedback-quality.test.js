import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDesignPreset } from '../src/design/presets/index.js';
import { generateComponentsCss, lintCssTokens } from '../src/design/tokens.js';
import { generateResponsiveLayoutCss } from '../src/design/layouts.js';
import { scaffoldCoreAppFromBlueprint } from '../src/backend-arch/architect.js';
import { professionalUiMetrics } from '../src/templates/first-run-quality.js';

test('v1.39.3 removes embedded Live preview ("Xem trực tiếp") cleanly', () => {
  const indexHtml = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
  const stylesCss = fs.readFileSync(path.resolve('public/styles.css'), 'utf8');
  const appJs = fs.readFileSync(path.resolve('public/app.js'), 'utf8');
  const panelJs = fs.readFileSync(path.resolve('public/ai-panel.js'), 'utf8');

  assert.doesNotMatch(indexHtml, /livePreviewPane|btnPreviewToggle|preview\.liveTitle/);
  assert.doesNotMatch(stylesCss, /\.live-preview-/);
  assert.doesNotMatch(appJs, /updateLivePreview|scheduleLivePreviewReload|toggleLivePreviewPane|paf-preview-refresh/);
  assert.doesNotMatch(panelJs, /paf-preview-refresh/);

  for (const file of fs.readdirSync('public/locales').filter((f) => f.endsWith('.json'))) {
    const data = JSON.parse(fs.readFileSync(path.join('public/locales', file), 'utf8'));
    assert.equal('preview.liveTitle' in data, false, `${file} should not contain preview.liveTitle`);
  }
});

test('v1.39.3 Run preview enforces cache-busting freshness across proxy, static files, and UI link', () => {
  const previewJs = fs.readFileSync(path.resolve('src/preview.js'), 'utf8');
  const pipelineJs = fs.readFileSync(path.resolve('src/jobs/pipeline.js'), 'utf8');
  const appJs = fs.readFileSync(path.resolve('public/app.js'), 'utf8');

  assert.match(previewJs, /if-none-match/);
  assert.match(previewJs, /if-modified-since/);
  assert.match(previewJs, /no-store, no-cache, must-revalidate, max-age=0/);
  assert.match(previewJs, /reloadPreviewBtn/);
  assert.match(previewJs, /__app__\/\?v=\$\{stamp\}/);
  assert.match(pipelineJs, /runtime\.runStamp\s*=\s*runStamp/);
  assert.match(pipelineJs, /runtime\.previewPath\s*=\s*`\$\{basePreviewPath\}\?v=\$\{runStamp\}`/);
  assert.match(appJs, /freshPreviewUrl/);
});

test('v1.39.3 decouples AI FAB unread badge from Feedback tab badge (fixes Góp ý 9+)', () => {
  const panelJs = fs.readFileSync(path.resolve('public/ai-panel.js'), 'utf8');
  assert.match(panelJs, /function setFabUnread\(n\)/);
  assert.match(panelJs, /function setFeedbackUnread\(n\)/);
  assert.match(panelJs, /onUnread:\s*setFeedbackUnread/);
  assert.match(panelJs, /if \(!sync \|\| sync\.connected === false\) setFeedbackUnread\(0\)/);
  assert.match(panelJs, /setFabUnread\(totalFabUnread\)/);
  assert.doesNotMatch(panelJs, /function setUnread\(n\)[\s\S]{0,400}fbTabBadge/);
});

test('v1.39.3 design system & template quality upgrades stay token-clean and catch raw template dumps', async () => {
  assert.equal(getDesignPreset('commerce-warm').layout, 'top_nav_content');
  assert.equal(lintCssTokens(generateComponentsCss()).ok, true, 'components.css must stay token-compliant');
  assert.equal(lintCssTokens(generateResponsiveLayoutCss()).ok, true, 'layout.css must stay token-compliant');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-v1393-arch-'));
  try {
    await scaffoldCoreAppFromBlueprint({
      blueprint: { name: 'Tea Shop', industry: 'commerce', designPreset: 'commerce-warm' },
      targetDir: tmp,
      appSlug: 'tea-shop-test',
    });
    const html = fs.readFileSync(path.join(tmp, 'public', 'index.html'), 'utf8');
    assert.match(html, /class="app-shell layout-top_nav_content"/);
    assert.doesNotMatch(html, /class="app-shell layout-sidebar_admin"/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const badBabaLikeHtml = `<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body>
    <div id="appShell" class="app-shell layout-sidebar_admin">
      <div id="productGrid" class="product-grid"></div>
      <nav class="app-sidebar">
        <button data-screen="list"><span data-i18n="nav.list">Records</span></button>
      </nav>
      <button data-i18n="dashboard.viewAll">View all records</button>
      <h2>Visual Style (Instant · 0 AI calls)</h2>
    </div>
  </body></html>`;
  const res = professionalUiMetrics(badBabaLikeHtml, '', '.app-shell{display:grid}');
  assert.equal(res.metrics.hasRawTemplateLeftovers, true);
  assert.equal(res.metrics.hasBrokenShellInjection, true);
  assert.ok(res.issues.includes('ui_raw_template_leftovers'));
  assert.ok(res.issues.includes('ui_broken_shell_grid'));
});

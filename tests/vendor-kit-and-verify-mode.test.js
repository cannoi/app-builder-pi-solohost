import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { installVendorKit } from '../src/projects/vendor-kit.js';
import { getVerifyProfile, isFastPreviewEnabled, isFastAgentEnabled, buildFastAgentDiagnosis } from '../src/jobs/verify-mode.js';
import { runAgentTools } from '../src/ai/agent-tools.js';
import { icon, AVAILABLE_ICONS } from '../templates/assets/vendor/icons.js';
import { renderBarChart, renderLineChart, renderDonutChart } from '../templates/assets/vendor/charts.js';
import { professionalUiGuard } from '../src/templates/first-run-quality.js';

test('1. installVendorKit copies solohost-ui.css, icons.js, charts.js into public/vendor/ without overwriting custom edits', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vendor-kit-'));
  try {
    const res = await installVendorKit(tmp);
    assert.equal(res.installed, true);
    assert.equal(res.files.length, 3);
    const css = await fs.readFile(path.join(tmp, 'public/vendor/solohost-ui.css'), 'utf8');
    assert.match(css, /\[hidden\]\s*\{\s*display\s*:\s*none\s*!important\s*;/);

    // Custom edit should be preserved when force=false
    await fs.writeFile(path.join(tmp, 'public/vendor/solohost-ui.css'), '/* custom */', 'utf8');
    const res2 = await installVendorKit(tmp);
    assert.equal(res2.files.length, 0);
    assert.equal(await fs.readFile(path.join(tmp, 'public/vendor/solohost-ui.css'), 'utf8'), '/* custom */');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('2. Local Vendor icons.js and charts.js render valid SVG output with zero dependencies', () => {
  assert.ok(AVAILABLE_ICONS.length >= 20);
  const svg = icon('cart', { size: 20, label: 'Cart' });
  assert.match(svg, /^<svg\b[^>]*aria-label="Cart"/);
  assert.match(svg, /<\/svg>$/);

  const mockEl = { innerHTML: '' };
  renderBarChart(mockEl, [{ label: 'Mon', value: 12 }, { label: 'Tue', value: 25 }]);
  assert.match(mockEl.innerHTML, /<svg\b[^>]*role="img"/);
  renderLineChart(mockEl, [{ label: 'W1', value: 10 }, { label: 'W2', value: 30 }]);
  assert.match(mockEl.innerHTML, /<polyline\b/);
  renderDonutChart(mockEl, [{ label: 'Paid', value: 8 }, { label: 'Pending', value: 2 }]);
  assert.match(mockEl.innerHTML, /<circle\b/);
});

test('3. getVerifyProfile switches cleanly between fast_preview and full_verify', () => {
  assert.equal(isFastPreviewEnabled({ PIPELINE_FAST_PREVIEW: 'on' }), true);
  assert.equal(isFastPreviewEnabled({ PIPELINE_FAST_PREVIEW: 'off' }), false);
  assert.equal(isFastAgentEnabled({ BUILDER_FAST_AGENT: 'on' }), true);

  const uiStep = getVerifyProfile({
    specKind: 'code',
    filesChanged: ['public/app.js', 'public/index.html'],
    env: { PIPELINE_FAST_PREVIEW: 'on' },
  });
  assert.equal(uiStep.mode, 'fast_preview');
  assert.equal(uiStep.runApiRoundTrip, false);
  assert.equal(uiStep.viewportMode, 'single_desktop');

  const backendStep = getVerifyProfile({
    specKind: 'code',
    filesChanged: ['src/server.js'],
    env: { PIPELINE_FAST_PREVIEW: 'on' },
  });
  assert.equal(backendStep.mode, 'full_verify');
  assert.equal(backendStep.runApiRoundTrip, true);
  assert.equal(backendStep.viewportMode, 'matrix_3');

  const finalStep = getVerifyProfile({
    specKind: 'verify',
    filesChanged: ['public/app.js'],
    env: { PIPELINE_FAST_PREVIEW: 'on' },
  });
  assert.equal(finalStep.mode, 'full_verify');
  assert.equal(finalStep.runApiRoundTrip, true);
});

test('4. professionalUiGuard advertises Local Vendor Kit paths', () => {
  const guard = professionalUiGuard();
  assert.match(guard, /\/vendor\/solohost-ui\.css/);
  assert.match(guard, /\/vendor\/icons\.js/);
  assert.match(guard, /\/vendor\/charts\.js/);
});

test('5. buildFastAgentDiagnosis reads real file excerpt on attempt 1 and skips AI Evaluator', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fast-agent-'));
  try {
    await fs.mkdir(path.join(tmp, 'src'), { recursive: true });
    await fs.writeFile(path.join(tmp, 'src/server.js'), 'const port = 3000;\napp.listen(port);\n', 'utf8');
    const diag = await buildFastAgentDiagnosis({
      errors: [{ code: 'API_ROUNDTRIP_FAILED', message: 'POST /api/scores failed at src/server.js:2' }],
      sourceDir: tmp,
      runAgentTools,
      attempt: 1,
      maxAttempts: 2,
      occurrences: 1,
    });
    assert.ok(diag);
    assert.equal(diag.source, 'fast_agent_skip_ai');
    assert.equal(diag.decision, 'retry_with_hint');
    assert.match(diag.hint, /src\/server\.js/);
    assert.match(diag.hint, /app\.listen/);

    const diag2 = await buildFastAgentDiagnosis({
      errors: [{ code: 'API_ROUNDTRIP_FAILED', message: 'POST /api/scores failed' }],
      attempt: 2,
      maxAttempts: 2,
    });
    assert.equal(diag2, null);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

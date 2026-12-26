import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  shouldShowEmbeddedPlanCard,
  isTerminalMission,
  parsePlanStepsFromText,
  mountPlanView,
} from '../public/plan-view.js';
import { runPrePlanRecon, clearReconCache } from '../src/panel/recon.js';
import { personalizeApp } from '../src/jobs/originality.js';
import {
  hashImageBuffer,
  getCachedVisionDescription,
  setCachedVisionDescription,
  clearVisionDescriptionCache,
} from '../src/panel/attachment-digest.js';

test('v1.44.1 — preview has Mobile/Desktop toggle defaulting to Mobile in HTML/CSS/JS', async () => {
  const html = await fs.readFile('public/index.html', 'utf8');
  const css = await fs.readFile('public/styles.css', 'utf8');
  const js = await fs.readFile('public/app.js', 'utf8');

  assert.match(html, /id="previewModeMobileBtn"[^>]*data-viewport-mode="mobile"[^>]*aria-pressed="true"/);
  assert.match(html, /id="previewModeDesktopBtn"[^>]*data-viewport-mode="desktop"[^>]*aria-pressed="false"/);
  assert.match(html, /id="previewFullscreenLabel"[^>]*>Full</);
  assert.match(html, /styles\.css\?v=1\.\d+\.\d+/);

  assert.match(css, /\.previewBody\.is-mobile-viewport\s+\.previewFrameStage/);
  assert.match(css, /width:\s*min\(390px,\s*100%\)/);
  assert.match(css, /\.previewBody\.is-desktop-viewport/);
  assert.match(css, /\.pvAutoToggle/);

  assert.match(js, /PREVIEW_VIEWPORT_KEY\s*=\s*'paf\.previewViewport'/);
  assert.match(js, /return\s+'mobile'/);
  assert.match(js, /window\.pafGetPreviewViewport\s*=/);
  assert.match(js, /window\.pafSetPreviewViewport\s*=/);
  assert.match(js, /previewModeMobileBtn\?\.addEventListener\('click'/);
  assert.match(js, /previewModeDesktopBtn\?\.addEventListener\('click'/);
});

test('v1.44.1 — embedded plan view parses steps, shows Auto toggle, and mounts for new-app jobs', async () => {
  assert.equal(shouldShowEmbeddedPlanCard({ status: 'running' }), true);
  assert.equal(shouldShowEmbeddedPlanCard({ status: 'paused' }), true);
  assert.equal(shouldShowEmbeddedPlanCard({ status: 'waiting_user' }), true);
  assert.equal(shouldShowEmbeddedPlanCard({ status: 'blocked' }), true);
  assert.equal(shouldShowEmbeddedPlanCard({ status: 'completed' }), false);
  assert.equal(isTerminalMission({ status: 'completed' }), true);

  const steps = parsePlanStepsFromText([
    'Plan:',
    '1. **Create database schema** for tasks',
    '2. Build REST API routes',
    '- Add responsive mobile UI',
    '• Verify health endpoint',
  ].join('\n'));
  assert.equal(steps.length, 4);
  assert.equal(steps[0].status, 'running');
  assert.equal(steps[1].status, 'pending');
  assert.match(steps[0].title, /Create database schema/);

  // Minimal DOM mock for mountPlanView
  const container = {
    hidden: true,
    innerHTML: '',
    querySelectorAll: () => [],
    querySelector: () => ({ ok: true }),
  };
  mountPlanView(container, {
    mission: {
      id: 'job-123',
      source: 'builder_job',
      title: 'Building new app from plan',
      status: 'running',
      autoRun: true,
      tasks: steps,
    },
  });
  assert.equal(container.hidden, false);
  assert.match(container.innerHTML, /pvAutoToggle is-on/);
  assert.match(container.innerHTML, /data-plan-action="toggle_auto"/);
  assert.match(container.innerHTML, /aria-pressed="true"/);
  assert.match(container.innerHTML, /Building new app from plan/);
  // builder_job running should NOT render Panel-only Pause / Accept partial buttons
  assert.doesNotMatch(container.innerHTML, /data-plan-action="pause"/);
  assert.doesNotMatch(container.innerHTML, /data-plan-action="accept_partial"/);
  assert.match(container.innerHTML, /data-plan-action="cancel"/);

  const appJs = await fs.readFile('public/app.js', 'utf8');
  // v1.46.0: #embeddedPlanHost retired in favor of chat Plan cards (.orchPlanCard / .orch-plan-card); legacy hooks kept as safe no-ops
  assert.match(appJs, /window\.pafSetSyntheticPlan\s*=\s*noop/);
  assert.match(appJs, /window\.pafUpdateSyntheticPlan\s*=\s*noop/);
  assert.match(appJs, /window\.pafFinalizeSyntheticPlan\s*=\s*noop/);
  assert.match(appJs, /function renderPlanApprovalCard\(planData\)/);
});

test('v1.44.1 — recon cache hits on identical sourceHash and invalidates on change or clear', async () => {
  clearReconCache();
  let currentHash = 'abc123def456';
  let fullScanCalls = 0;
  const mockTools = {
    async run(name) {
      if (name === 'project_stats') {
        return { fileCount: 3, totalLines: 120, sourceHash: currentHash };
      }
      if (name === 'get_project') {
        fullScanCalls += 1;
        return { name: 'Demo App', status: 'ready' };
      }
      if (name === 'tree') return { files: ['package.json', 'src/server.js', 'public/index.html'], total: 3, sourceHash: currentHash };
      return null;
    },
  };

  const first = await runPrePlanRecon({ tools: mockTools, projectKey: 'proj-cache-test', goal: 'Fix header' });
  assert.equal(first.cacheHit, false);
  assert.equal(fullScanCalls, 1);

  const second = await runPrePlanRecon({ tools: mockTools, projectKey: 'proj-cache-test', goal: 'Fix header' });
  assert.equal(second.cacheHit, true);
  assert.equal(fullScanCalls, 1, 'second call with same sourceHash should hit cache');

  currentHash = 'changed999999';
  const third = await runPrePlanRecon({ tools: mockTools, projectKey: 'proj-cache-test', goal: 'Fix header' });
  assert.equal(third.cacheHit, false);
  assert.equal(fullScanCalls, 2, 'changed sourceHash must invalidate cache');

  clearReconCache('proj-cache-test');
  const fourth = await runPrePlanRecon({ tools: mockTools, projectKey: 'proj-cache-test', goal: 'Fix header' });
  assert.equal(fourth.cacheHit, false);
  assert.equal(fullScanCalls, 3);
  clearReconCache();
});

test('v1.44.1 — personalizeApp writes APP_STORAGE_PREFIX, strips template hints, and fixes wildcard CORS credentials', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1441-orig-'));
  const secretsFile = path.join(dir, 'app-secrets.env');
  try {
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'starter', version: '1.0.0' }), 'utf8');
    await fs.writeFile(path.join(dir, 'README.md'), '# My Cafe\n\nGenerated from the domain template `cafe`.\nSee templates/domains/cafe for details.\n', 'utf8');
    await fs.writeFile(path.join(dir, 'server.js'), "const cors = { origin: '*', credentials: true };\n", 'utf8');

    const res = await personalizeApp({
      sourceDir: dir,
      project: { id: 'p-1', slug: 'sunny-cafe', name: 'Sunny Cafe' },
      secretsFile,
    });
    assert.equal(res.ok, true);
    assert.ok(res.appPrefix && res.appPrefix.startsWith('sunny_cafe_'));

    const envText = await fs.readFile(secretsFile, 'utf8');
    assert.match(envText, /APP_STORAGE_PREFIX=sunny_cafe_/);

    const readme = await fs.readFile(path.join(dir, 'README.md'), 'utf8');
    assert.doesNotMatch(readme, /generated from the domain template/i);
    assert.doesNotMatch(readme, /templates\/domains\/cafe/i);

    const serverJs = await fs.readFile(path.join(dir, 'server.js'), 'utf8');
    assert.match(serverJs, /credentials:\s*false/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v1.44.1 — image vision description cache hashes buffers and reuses entries deterministically', () => {
  clearVisionDescriptionCache();
  const bufA = Buffer.from('fake-png-bytes-alpha');
  const bufB = Buffer.from('fake-png-bytes-beta');
  const hA = hashImageBuffer(bufA);
  const hB = hashImageBuffer(bufB);
  assert.ok(hA && hB && hA !== hB);
  assert.equal(getCachedVisionDescription(hA), null);
  assert.equal(setCachedVisionDescription(hA, 'Login screen with dark header'), true);
  assert.equal(getCachedVisionDescription(hA), 'Login screen with dark header');
  assert.equal(getCachedVisionDescription(hB), null);
  clearVisionDescriptionCache();
  assert.equal(getCachedVisionDescription(hA), null);
});

test('v1.44.1 — dispatcher wires buildHandoffPacketV2 and validateReturnReport', async () => {
  const disp = await fs.readFile('src/panel/dispatcher.js', 'utf8');
  assert.match(disp, /import\s*\{[^}]*buildHandoffPacketV2[^}]*validateReturnReport[^}]*\}\s*from\s*'\.\/task-contract-v3\.js'/);
  assert.match(disp, /evidencePack\.handoffPacket\s*=\s*buildHandoffPacketV2\(/);
  assert.match(disp, /const returnCheck\s*=\s*validateReturnReport\(structuredResult\)/);
  assert.match(disp, /structuredResult\.returnReportValidation\s*=\s*returnCheck/);
});

test('v1.44.1 — all 14 locale files contain new preview & plan keys', async () => {
  const required = [
    'preview.modeMobile',
    'preview.modeDesktop',
    'preview.switchToDesktop',
    'preview.switchToMobile',
    'preview.fullscreen',
    'preview.exitFullscreen',
    'plan.newAppTitle',
    'plan.updateTitle',
    'plan.autoBadge',
  ];
  const files = (await fs.readdir('public/locales')).filter((f) => f.endsWith('.json')).sort();
  assert.equal(files.length, 14);
  for (const f of files) {
    const json = JSON.parse(await fs.readFile(path.join('public/locales', f), 'utf8'));
    for (const k of required) {
      assert.ok(typeof json[k] === 'string' && json[k].trim().length > 0, `${f} missing ${k}`);
    }
  }
});

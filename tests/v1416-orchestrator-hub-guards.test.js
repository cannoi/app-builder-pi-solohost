import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { FULL_PROVIDER_CATALOG, PROVIDER_CATALOG, SEED_MODELS, BEST_PICKS } from '../src/ai/hub/catalog.js';
import { validateCatalogData } from '../src/ai/hub/catalog-validator.js';
import { runNativeToolLoop } from '../src/agent/native-tool-loop.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

test('AI Provider Hub restores full catalog, models, best picks, and guide links', () => {
  assert.equal(PROVIDER_CATALOG.length, 17, 'all 17 built-ins stay first and intact');
  assert.ok(FULL_PROVIDER_CATALOG.length >= 60, `expected full catalog >= 60 providers, got ${FULL_PROVIDER_CATALOG.length}`);
  assert.ok(SEED_MODELS.length >= 200, `expected >= 200 seed models, got ${SEED_MODELS.length}`);
  assert.ok(BEST_PICKS.length >= 6, `expected >= 6 best picks, got ${BEST_PICKS.length}`);
  for (const p of FULL_PROVIDER_CATALOG) {
    if (p.id === 'custom') continue;
    assert.ok(p.keyUrl || p.docsUrl, `provider ${p.id} missing keyUrl/docsUrl`);
    assert.ok(Array.isArray(p.guide?.steps) && p.guide.steps.length >= 3, `provider ${p.id} missing guide steps`);
  }
  const v = validateCatalogData({ providers: FULL_PROVIDER_CATALOG, models: SEED_MODELS, ended: [], localIds: ['ollama', 'custom'] });
  assert.equal(v.ok, true, `catalog validation failed: ${v.errors.join('; ')}`);
});

test('gitignore anchors /data/ so nested seed directories are not stripped', async () => {
  const gi = await fs.readFile(path.join(ROOT, '.gitignore'), 'utf8');
  assert.match(gi, /^\/data\/$/m, '.gitignore must anchor /data/ to root');
  assert.doesNotMatch(gi, /^data\/$/m, '.gitignore must not contain bare data/');
});

test('native-tool-loop stops early on zero writes (no_progress) and blocks false finish', async () => {
  let calls = 0;
  const fakeAi = {
    async complete() {
      calls += 1;
      return {
        text: '',
        toolCalls: [{ name: 'list_files', args: { path: `dir-${calls}` } }],
        provider: 'mock',
        model: 'mock-1',
      };
    },
  };
  let flip = 0;
  const exec = async () => [{ tool: 'list_files', ok: true, files: [`f${++flip}.js`] }];
  const res = await runNativeToolLoop({
    ai: fakeAi,
    executeTools: exec,
    prompt: 'Build an app',
    allowWrite: true,
    limits: { maxIterations: 12, maxNoWriteIterations: 3, maxToolCalls: 20 },
    completionCheck: async () => false,
  });
  assert.equal(res.ok, false);
  assert.equal(res.stopReason, 'no_progress');
  assert.equal(res.errorCode, 'NO_PROGRESS');
  assert.ok(calls <= 4, `expected early stop <= 4 calls, got ${calls}`);
});

test('native-tool-loop blocks finish when zero files were written and completionCheck is false', async () => {
  const fakeAi = {
    async complete() {
      return {
        text: '',
        toolCalls: [{ name: 'finish', args: { summary: 'All done!' } }],
        provider: 'mock',
        model: 'mock-1',
      };
    },
  };
  const res = await runNativeToolLoop({
    ai: fakeAi,
    executeTools: async () => [],
    prompt: 'Build an app',
    allowWrite: true,
    completionCheck: async () => false,
  });
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, 'INCOMPLETE_BUILD');
});

test('UI removes Simple mode toggle & welcomeChips and routes requests via AI Coordinator approval flow', async () => {
  const appJs = await fs.readFile(path.join(ROOT, 'public/app.js'), 'utf8');
  assert.doesNotMatch(appJs, /class="welcomeChips"/, 'welcomeChips row must be removed');
  assert.doesNotMatch(appJs, /input\.id = 'simpleModeToggle'/, 'banner simpleModeToggle must be removed');
  assert.match(appJs, /\/api\/panel\/chat/, 'sendMessage must route through /api/panel/chat');
  assert.match(appJs, /renderPlanApprovalCard/, 'must render explicit Plan Approval Card');
  assert.match(appJs, /executeApprovedPlan/, 'must execute only after approval');
  const html = await fs.readFile(path.join(ROOT, 'public/index.html'), 'utf8');
  assert.match(html, /id="planModeBtn"[^>]*hidden/, 'manual planModeBtn should be hidden because approval is always active');
});

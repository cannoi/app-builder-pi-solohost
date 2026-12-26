import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

import { FULL_PROVIDER_CATALOG, PROVIDER_CATALOG, SEED_MODELS, BEST_PICKS } from '../src/ai/hub/catalog.js';
import { validateCatalogData } from '../src/ai/hub/catalog-validator.js';
import { resolveEmptyUpgradePlan, planHasFileChanges } from '../src/upgrade/engine.js';
import { mountPlanView } from '../public/plan-view.js';

test('v1.45.0 — Desktop tab opens fullscreen preview and Mobile exits fullscreen', async () => {
  const appJs = await fs.readFile(path.resolve('public/app.js'), 'utf8');
  assert.match(appJs, /previewModeDesktopBtn\?\.addEventListener\('click',\s*\(\)\s*=>\s*\{\s*setPreviewViewport\('desktop'\);\s*setDesktopFullscreen\(true\);/);
  assert.match(appJs, /previewModeMobileBtn\?\.addEventListener\('click',\s*\(\)\s*=>\s*\{\s*if\s*\(desktopFullscreen\)\s*setDesktopFullscreen\(false\);\s*setPreviewViewport\('mobile'\);/);
});

test('v1.45.0 — ⌖ symbol removed; element picker uses 👆 and short label visible on mobile & desktop', async () => {
  const html = await fs.readFile(path.resolve('public/index.html'), 'utf8');
  const appJs = await fs.readFile(path.resolve('public/app.js'), 'utf8');
  const css = await fs.readFile(path.resolve('public/styles.css'), 'utf8');
  assert.equal(html.includes('⌖'), false, 'public/index.html must not contain ⌖');
  assert.equal(appJs.includes('⌖'), false, 'public/app.js must not contain ⌖');
  assert.match(html, /id="previewInspectBtn"[\s\S]*?👆[\s\S]*?id="previewInspectLabel"/);
  assert.equal(css.includes('#previewInspectLabel,'), false, 'mobile CSS must not hide #previewInspectLabel');

  const localesDir = path.resolve('public/locales');
  const files = (await fs.readdir(localesDir)).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 14);
  for (const f of files) {
    const json = JSON.parse(await fs.readFile(path.join(localesDir, f), 'utf8'));
    assert.ok(typeof json['preview.pickElement'] === 'string' && json['preview.pickElement'].trim().length > 0, `${f}: missing preview.pickElement`);
    assert.ok(json['preview.pickElement'].length <= 16, `${f}: preview.pickElement should stay short`);
  }
  const vi = JSON.parse(await fs.readFile(path.join(localesDir, 'vi.json'), 'utf8'));
  const en = JSON.parse(await fs.readFile(path.join(localesDir, 'en.json'), 'utf8'));
  assert.equal(vi['preview.pickElement'], 'Chọn');
  assert.equal(en['preview.pickElement'], 'Pick');
});

test('v1.45.0 — Chat Plan card restored in v1.46.0 while plan-view.js helper stays tested', async () => {
  const appJs = await fs.readFile(path.resolve('public/app.js'), 'utf8');
  const planView = await fs.readFile(path.resolve('public/plan-view.js'), 'utf8');
  assert.match(appJs, /className = 'msg ai orchPlanCard'/);
  assert.match(appJs, /orchLiveControls/);
  assert.doesNotMatch(appJs, /suppress duplicate \.orch-plan-card checklists/);
  assert.match(planView, /isBuilderPlan = mission\.source === 'builder_plan'/);
  assert.match(planView, /pvPlanText/);

  // Verify mountPlanView renders approval text + Auto toggle + Approve/Revise/Cancel on mock container
  const mockContainer = { hidden: true, innerHTML: '', querySelectorAll: () => [], querySelector: () => null };
  mountPlanView(mockContainer, {
    mission: {
      id: 'plan-1',
      source: 'builder_plan',
      status: 'waiting_user',
      title: 'Kế hoạch chờ duyệt',
      planText: '1. Kiểm tra giao diện\n2. Sửa nút bấm',
      autoRun: true,
      tasks: [{ id: 's1', title: 'Kiểm tra giao diện', status: 'pending' }],
    },
  });
  assert.equal(mockContainer.hidden, false);
  assert.match(mockContainer.innerHTML, /pvPlanText/);
  assert.match(mockContainer.innerHTML, /data-plan-action="approve"/);
  assert.match(mockContainer.innerHTML, /data-plan-action="toggle_auto"/);
  assert.match(mockContainer.innerHTML, /aria-pressed="true"/);
});

test('v1.45.0 — Upgrade/Fix planner counts edits and detects Vietnamese change requests', async () => {
  const editOnlyPlan = { edits: [{ path: 'src/app.js', search: 'a', replace: 'b' }] };
  assert.equal(planHasFileChanges(editOnlyPlan), true);
  const resEdit = await resolveEmptyUpgradePlan({ plan: editOnlyPlan, request: 'sửa lỗi' });
  assert.equal(resEdit.noChange, false);
  assert.equal(resEdit.edits.length, 1);

  // Vietnamese diagnosis claiming something needs fixing must NOT prematurely return NO_CHANGE at replanCount 0
  let replanCalled = false;
  const projects = {
    sourceDir: () => process.cwd(),
    readMetadata: async () => ({}),
    saveMetadata: async () => {},
  };
  const ai = {
    completeJson: async () => {
      replanCalled = true;
      return {
        json: {
          root_cause: 'Cần sửa nút lưu',
          recommendation: 'Cập nhật xử lý sự kiện lưu',
          expected_result: 'Lưu thành công',
          files: [],
          edits: [{ path: 'public/app.js', search: 'old', replace: 'new' }],
        },
        provider: 'mock',
      };
    },
  };
  const resVi = await resolveEmptyUpgradePlan({
    project: { id: 'p1', slug: 'p1' },
    projects,
    ai,
    plan: { root_cause: 'Cần sửa nút lưu vì bị lỗi không hoạt động', recommendation: 'Sửa nút lưu', files: [] },
    request: 'sửa nút lưu không hoạt động',
    replanCount: 0,
  });
  assert.equal(replanCalled, true, 'Vietnamese fix diagnosis must trigger replan rather than NO_CHANGE');
  assert.equal(resVi.noChange, false);
  assert.equal(resVi.edits.length, 1);
});

test('v1.45.0 — .gitignore anchors /data/ and full 90+ provider catalog & 10 domain seeds are restored', async () => {
  const gi = await fs.readFile(path.resolve('.gitignore'), 'utf8');
  assert.match(gi, /^\/data\/$/m, '.gitignore must anchor /data/ so source seed folders remain tracked');

  assert.equal(PROVIDER_CATALOG.length, 17);
  assert.ok(FULL_PROVIDER_CATALOG.length >= 90, `Expected >= 90 providers, got ${FULL_PROVIDER_CATALOG.length}`);
  assert.ok(SEED_MODELS.length >= 400, `Expected >= 400 models, got ${SEED_MODELS.length}`);
  assert.ok(BEST_PICKS.length >= 6, `Expected >= 6 best picks, got ${BEST_PICKS.length}`);
  const check = validateCatalogData({ providers: FULL_PROVIDER_CATALOG, models: SEED_MODELS, localIds: ['ollama', 'custom'] });
  assert.equal(check.ok, true, check.errors.join('; '));

  const domains = ['clinic', 'cms', 'commerce', 'community', 'crm', 'education', 'finance', 'games', 'restaurant', 'tasks'];
  for (const d of domains) {
    const raw = await fs.readFile(path.resolve('templates/domains', d, 'data/seed.json'), 'utf8');
    const parsed = JSON.parse(raw);
    assert.ok(parsed.en && parsed.vi, `${d}/data/seed.json must contain en and vi`);
  }
});

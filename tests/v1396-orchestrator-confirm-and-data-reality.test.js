/**
 * v1.39.6 — Reproduces & verifies fixes for every root cause observed in MilkTeaGo:
 * 1. filterPatchFiles allows static data/seed*.json while still blocking data/*.db*, .env, .git, node_modules.
 * 2. checkUiDataReality catches state.activeCategory vs state.category mismatches AND unrendered DB data on DOM.
 * 3. PanelService enforces brief Confirmation Card before planning when requireBriefConfirmation=true,
 *    preserves original pendingGoal on explicit confirmation, and answers pure Q&A directly without blocking.
 * 4. detectRequestedAppLocale & applyRequestedAppLanguage sync Vietnamese requests cleanly (and syncSeedByKey avoids count===0 trap).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { filterPatchFiles } from '../src/jobs/path-safety.js';
import { detectStatePropertyMismatches, evaluateDataRenderedOnDom, checkUiDataReality } from '../src/quality/ui-data-reality.js';
import { openDb } from '../src/storage/db.js';
import { PanelService, isExplicitConfirmReply } from '../src/panel/service.js';
import { detectRequestedAppLocale } from '../src/templates/library.js';
import { openAppDatabase } from '../templates/domains/commerce/src/db.js';

const ROOT = process.cwd();

test('filterPatchFiles allows static data/seed.json while still blocking runtime DBs and secrets', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1396-seed-'));
  try {
    await fs.mkdir(path.join(dir, 'data'), { recursive: true });
    await fs.writeFile(path.join(dir, 'data/seed.json'), '{"en":{"products":[]}}');
    await fs.writeFile(path.join(dir, 'data/app.db'), 'sqlite');

    const okSeed = await filterPatchFiles({
      sourceDir: dir,
      files: [{ path: 'data/seed.json', content: '{"vi":{"products":[]}}' }],
    });
    assert.equal(okSeed.ok, true, `Expected data/seed.json allowed, rejected=${JSON.stringify(okSeed.rejected)}`);

    const badDb = await filterPatchFiles({
      sourceDir: dir,
      files: [
        { path: 'data/app.db', content: 'corrupt' },
        { path: 'data/app.db-wal', content: 'corrupt' },
        { path: 'data/secrets.json', content: '{}' },
        { path: '.env', content: 'KEY=1' },
      ],
    });
    assert.equal(badDb.ok, false);
    assert.deepEqual(badDb.rejected.sort(), ['.env', 'data/app.db', 'data/app.db-wal', 'data/secrets.json']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ui-data-reality catches MilkTeaGo state.activeCategory vs state.category bug and empty DOM with DB rows', async () => {
  const brokenJs = `
    const state = {
      lang: 'vi',
      products: [],
      activeCategory: 'all',
    };
    function filtered() {
      return state.products.filter((p) => state.category === 'all' || p.category === state.category);
    }
  `;
  const mismatches = detectStatePropertyMismatches(brokenJs, 'public/app.js');
  assert.equal(mismatches.length, 1);
  assert.equal(mismatches[0].readProperty, 'category');
  assert.equal(mismatches[0].declaredProperty, 'activeCategory');

  const domFail = evaluateDataRenderedOnDom({ apiCount: 10, domItemCount: 0, emptyStateVisible: true });
  assert.equal(domFail.ok, false);
  assert.equal(domFail.code, 'DATA_NOT_RENDERED_ON_UI');

  const domPass = evaluateDataRenderedOnDom({ apiCount: 10, domItemCount: 10, emptyStateVisible: false });
  assert.equal(domPass.ok, true);

  // Confirm our real commerce template has ZERO state mismatches
  const realCheck = await checkUiDataReality(path.join(ROOT, 'templates/domains/commerce'), { apiCount: 6, domItemCount: 6 });
  assert.equal(realCheck.ok, true, `Expected commerce template clean, got ${realCheck.reason}`);
});

test('AI Orchestrator always returns a short Confirmation Card when requireBriefConfirmation=true and plans original goal after confirm', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1396-panel-'));
  const db = await openDb(path.join(dir, 'factory.db'));
  try {
    const svc = new PanelService({
      cfg: { dataDir: dir },
      db,
      ai: {
        status: () => ({ configured: true, primary: 'gemini' }),
        complete: async () => ({
          text: 'Tôi hiểu bạn muốn thêm 6 món trà sữa mẫu kèm ảnh. Hiện DB có 10 món nhưng UI hiện 0 món. Sẽ sửa data/seed.json và public/app.js (tiếng Việt). Bạn xác nhận nhé?',
          provider: 'gemini',
          model: 'test-model',
        }),
      },
      jobs: { isBusy: () => false, enqueue: () => ({ id: 'j1' }), get: () => null },
    });

    // 1. User request with requireBriefConfirmation=true must NOT create a mission yet
    const first = await svc.handleChat({
      projectKey: 'proj_milktea',
      message: 'Thêm nhiều món trà sữa mẫu kèm ảnh và mô tả',
      makePlan: true,
      uiLocale: 'vi',
      context: { requireBriefConfirmation: true },
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.lane, 'confirm_brief');
    assert.equal(first.body.mission, undefined);
    assert.ok(first.body.options.some((o) => o.value === '__CONFIRM_AND_PLAN__'));

    // 2. Explicit reply "Tôi xác nhận" creates the mission using the ORIGINAL pendingGoal
    assert.equal(isExplicitConfirmReply('Tôi xác nhận'), true);
    assert.equal(isExplicitConfirmReply('Thêm topping trân châu'), false);
    const second = await svc.handleChat({
      projectKey: 'proj_milktea',
      message: 'Tôi xác nhận',
      makePlan: true,
      uiLocale: 'vi',
      context: { confirmBrief: true },
    });
    assert.equal(second.status, 200);
    assert.equal(second.body.lane, 'full_plan');
    assert.ok(second.body.mission, 'Expected mission created after explicit confirmation');
    assert.ok(String(second.body.mission.goal || '').includes('Thêm nhiều món trà sữa mẫu'));

    // 3. Pure Q&A question bypasses confirmation gate directly
    const qa = await svc.handleChat({
      projectKey: 'proj_milktea',
      message: 'Vì sao tôi chưa thấy món trà sữa hiển thị trên UI?',
      makePlan: false,
      uiLocale: 'vi',
      context: { requireBriefConfirmation: true },
    });
    assert.equal(qa.status, 200);
    assert.equal(qa.body.lane, 'diagnosis');
  } finally {
    db.close?.();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('detectRequestedAppLocale and syncSeedByKey handle Vietnamese default language and incremental seeding', async () => {
  assert.equal(detectRequestedAppLocale('Ngôn ngữ: Tiếng Việt hoàn toàn. Tạo app bán trà sữa.'), 'vi');
  assert.equal(detectRequestedAppLocale('Create a boutique coffee storefront in English only'), 'en');

  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1396-sync-'));
  const repo = openAppDatabase({ dataDir });
  try {
    repo.seedIfEmpty('products', [{ name: 'Trà sữa A', sku: 'TEA-001', price: 35000, stock: 10, status: 'in_stock' }]);
    // Second seedIfEmpty is skipped because table is non-empty
    const skipped = repo.seedIfEmpty('products', [{ name: 'Trà sữa B', sku: 'TEA-002', price: 39000, stock: 12, status: 'in_stock' }]);
    assert.equal(skipped, 0);
    // syncSeedByKey cleanly adds ONLY the missing SKU without duplicating TEA-001
    const added = repo.syncSeedByKey('products', [
      { name: 'Trà sữa A', sku: 'TEA-001', price: 35000, stock: 10, status: 'in_stock' },
      { name: 'Trà sữa B', sku: 'TEA-002', price: 39000, stock: 12, status: 'in_stock' },
    ], 'sku');
    assert.equal(added, 1);
    assert.equal(repo.listRecords('products').total, 2);
  } finally {
    repo.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

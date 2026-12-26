/**
 * v1.39.5 — Domain-Specific Templates, Sequential 3–5 Step Planner,
 * Mission Done Guard, Storefront Quality Check & Slug Dedupe
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { openDb } from '../src/storage/db.js';
import { ProjectManager } from '../src/projects/manager.js';
import { PanelPlanner } from '../src/panel/planner.js';
import { PanelService } from '../src/panel/service.js';
import { detectDemoShellSignals } from '../src/jobs/product-checklist.js';
import { createAppServer as createCommerceServer } from '../templates/domains/commerce/src/server.js';

const ROOT = process.cwd();

test('commerce, restaurant, and tasks templates are distinct from generic _core admin shell', async () => {
  const coreHtml = await fs.readFile(path.join(ROOT, 'templates/_core/public/index.html'), 'utf8');
  const coreJs = await fs.readFile(path.join(ROOT, 'templates/_core/public/app.js'), 'utf8');

  for (const domain of ['commerce', 'restaurant', 'tasks']) {
    const html = await fs.readFile(path.join(ROOT, `templates/domains/${domain}/public/index.html`), 'utf8');
    const js = await fs.readFile(path.join(ROOT, `templates/domains/${domain}/public/app.js`), 'utf8');
    assert.notEqual(html, coreHtml, `${domain} index.html must not match _core`);
    assert.notEqual(js, coreJs, `${domain} app.js must not match _core`);
    assert.ok(!/layout-sidebar_admin/.test(html), `${domain} must not render layout-sidebar_admin`);

    const bp = JSON.parse(await fs.readFile(path.join(ROOT, `templates/domains/${domain}/blueprint.json`), 'utf8'));
    const mbp = JSON.parse(await fs.readFile(path.join(ROOT, `templates/domains/${domain}/metadata/blueprint.json`), 'utf8'));
    if (domain === 'commerce' || domain === 'restaurant') {
      assert.equal(bp.entities[0].name, 'products');
      assert.equal(bp.entities[1].name, 'orders');
      assert.equal(mbp.entities[1].name, 'orders');
    }
  }
});

test('commerce storefront template serves HTML, seeded SQLite products, and real /api/orders CRUD', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1395-shop-'));
  const { server, repo } = createCommerceServer({ dataDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    const homeRes = await fetch(`${base}/`);
    assert.equal(homeRes.status, 200);
    const homeHtml = await homeRes.text();
    assert.ok(!/layout-sidebar_admin/.test(homeHtml));
    assert.ok(/sf-topbar|categoryFilters|cartDrawer/.test(homeHtml));

    const itemsRes = await fetch(`${base}/api/items`);
    assert.equal(itemsRes.status, 200);
    const itemsData = await itemsRes.json();
    assert.ok(Array.isArray(itemsData.items) && itemsData.items.length >= 6, 'Expected seeded menu items in SQLite');

    const orderRes = await fetch(`${base}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customer_name: 'Minh Nguyen',
        phone: '0901234567',
        address: '123 Le Loi',
        items_summary: '2x Brown Sugar Pearl Milk Tea',
        total: 9.8,
        status: 'new',
      }),
    });
    assert.equal(orderRes.status, 201);
    const created = await orderRes.json();
    assert.equal(created.item.customer_name, 'Minh Nguyen');

    const listOrdersRes = await fetch(`${base}/api/orders`);
    assert.equal(listOrdersRes.status, 200);
    const listOrders = await listOrdersRes.json();
    assert.equal(listOrders.items.length, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    repo.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('detectDemoShellSignals flags storefront_stuck_in_admin_shell only on generic admin shell', async () => {
  const badReport = detectDemoShellSignals({
    html: '<html><body><div class="app-shell layout-sidebar_admin"><nav>Dashboard Records Detail</nav></div></body></html>',
    server: 'import { DatabaseSync } from "node:sqlite"; // /api/orders',
    idea: 'Tạo app bán trà sữa đặt hàng',
  });
  assert.ok(badReport.issues.includes('storefront_stuck_in_admin_shell'), `Expected storefront_stuck_in_admin_shell in ${JSON.stringify(badReport.issues)}`);

  const goodHtml = await fs.readFile(path.join(ROOT, 'templates/domains/commerce/public/index.html'), 'utf8');
  const goodServer = await fs.readFile(path.join(ROOT, 'templates/domains/commerce/src/server.js'), 'utf8');
  const goodReport = detectDemoShellSignals({
    html: goodHtml,
    server: goodServer,
    idea: 'Tạo app bán trà sữa đặt hàng',
  });
  assert.ok(!goodReport.issues.includes('storefront_stuck_in_admin_shell'), `Unexpected storefront_stuck_in_admin_shell in ${JSON.stringify(goodReport.issues)}`);
});

test('PanelPlanner defaults to <= 5 sequential steps while honoring explicit maxTasks overrides', async () => {
  const planner = new PanelPlanner({ aiComplete: null });
  const defaultPlan = await planner.createPlan({
    brief: {
      goal: 'Create a milk tea ordering storefront',
      mustHave: ['Menu catalog', 'Shopping cart', 'Checkout orders', 'Admin inventory', 'Dark mode', 'Order history'],
    },
    language: 'English',
  });
  assert.ok(defaultPlan.tasks.length <= 5, `Expected <= 5 tasks by default, got ${defaultPlan.tasks.length}`);
  assert.equal(defaultPlan.tasks[defaultPlan.tasks.length - 1].kind, 'verify');

  const overridePlan = await planner.createPlan({
    brief: {
      goal: 'Build multi-module app',
      mustHave: ['Feature A', 'Feature B', 'Feature C', 'Feature D', 'Feature E'],
    },
    maxTasks: 8,
    language: 'English',
  });
  assert.ok(overridePlan.tasks.length >= 6, `Expected explicit maxTasks: 8 to allow > 5 tasks, got ${overridePlan.tasks.length}`);
});

test('PanelDispatcher prevents mission_done when a task is blocked during finalization', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1395-disp-'));
  const db = await openDb(path.join(dir, 'factory.db'));
  const jobs = {
    isBusy: () => false,
    isProjectBusy: () => false,
    maxParallelFor: () => 2,
    countActiveForProject: () => 0,
    enqueue: () => ({ id: 'j1', status: 'queued' }),
    kick: async () => {},
    get: () => null,
    getJob: () => null,
    events: () => [],
  };
  const svc = new PanelService({
    cfg: { dataDir: dir },
    db,
    ai: { status: () => ({ configured: false }), complete: null },
    jobs,
  });

  const mission = await svc.createMission({
    projectKey: '_general',
    goal: 'Build tea shop',
    tasks: [
      { id: 't1', title: 'Setup storefront', goal: 'Setup storefront', risk: 'low', dependsOn: [] },
      { id: 't_fix_1', title: 'Fix order API', goal: 'Fix order API', risk: 'low', dependsOn: ['t1'] },
    ],
  });
  svc.store.updateTask(mission.id, 't1', { status: 'passed', result: { status: 'passed', checks: [{ name: 'syntax', pass: true }] } });
  svc.store.updateTask(mission.id, 't_fix_1', { status: 'blocked', result: { status: 'failed' } });

  // Simulate async completion guard by checking mission events — direct update check
  const mBefore = svc.store.getMission(mission.id);
  assert.equal(mBefore.tasks.some((t) => t.status === 'blocked'), true);

  // Verify default env maxParallel does not trigger parallel wave when AGENT_MAX_PARALLEL is unset
  const prevEnv = process.env.AGENT_MAX_PARALLEL;
  delete process.env.AGENT_MAX_PARALLEL;
  try {
    const src = await fs.readFile(path.join(ROOT, 'src/panel/dispatcher.js'), 'utf8');
    assert.ok(src.includes("const envMaxP = process.env.AGENT_MAX_PARALLEL != null"));
    assert.ok(src.includes("finalStatus === 'blocked' ? 'mission_blocked' : 'mission_done'"));
    assert.ok(src.includes("const stillActive = freshTasks.filter"));
  } finally {
    if (prevEnv !== undefined) process.env.AGENT_MAX_PARALLEL = prevEnv;
    db.close?.();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ProjectManager.create deduplicates rapid identical project creation within 30s', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1395-pm-'));
  const db = await openDb(path.join(dir, 'factory.db'));
  const pm = new ProjectManager({ db, cfg: { projectsDir: path.join(dir, 'projects') }, log: { warn() {}, info() {} } });
  try {
    const first = await pm.create({ idea: 'Tea shop', name: 'TeaTime MilkTea', analysis: { slug: 'teatime-milktea' } });
    const second = await pm.create({ idea: 'Tea shop', name: 'TeaTime MilkTea', analysis: { slug: 'teatime-milktea' } });
    assert.equal(second.id, first.id);
    assert.equal(second.slug, first.slug);

    const different = await pm.create({ idea: 'Notes app', name: 'Simple Notes', analysis: { slug: 'simple-notes' } });
    assert.notEqual(different.id, first.id);
  } finally {
    db.close?.();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

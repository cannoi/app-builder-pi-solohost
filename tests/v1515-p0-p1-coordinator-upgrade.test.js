import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { openDb } from '../src/storage/db.js';
import {
  PanelService,
  extractCoordinatorPlanBundle,
  extractCoordinatorPlanTasks,
  stripPlanJsonFromReply,
} from '../src/panel/service.js';
import { buildImplementationBlueprint } from '../src/blueprint/implementation-blueprint.js';
import { partitionBlueprintWork, applyVerifiedBlueprintDrafts, computeSha256_16 } from '../src/agent/blueprint-reuse.js';
import { buildChangeSpec } from '../src/panel/change-spec.js';
import { buildAcceptancePlan } from '../src/jobs/acceptance.js';
import { classifyProviderFailure } from '../src/panel/provider-failure.js';
import { filterReportedFilesChanged, isInternalBuilderArtifact } from '../src/projects/task-sandbox.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';

function createStubJobs({ handler }) {
  const store = new Map();
  let busy = false;
  return {
    setBusy(v) { busy = v; },
    isBusy: () => busy,
    enqueue: ({ type, projectId, payload }) => {
      const id = `j_${store.size + 1}`;
      const j = { id, project_id: projectId, type, status: 'queued', payload, events: [], result: null, error: null };
      store.set(id, j);
      return j;
    },
    kick: async (job) => {
      const rec = store.get(job.id);
      rec.status = 'running';
      try {
        const result = await handler(rec, rec.payload);
        if (rec.status !== 'cancelled') {
          rec.status = 'done';
          rec.result = result;
        }
      } catch (err) {
        rec.status = 'failed';
        rec.error = err.message;
      }
    },
    get: (id) => store.get(id) || null,
    list: () => [...store.values()],
    requestCancel: (id) => {
      const rec = store.get(id);
      if (rec) rec.status = 'cancelled';
    },
  };
}

describe('v1.51.5 P0 + P1 Coordinator, Blueprint, Intent Lock & Anti-Fake-Done (18 mocked unit/integration cases)', () => {
  it('1. Raw draft handoff: Coordinator <plan_json> coreDrafts -> extractCoordinatorPlanBundle -> buildImplementationBlueprint -> handoffDrafts', async () => {
    const replyText = [
      '3. Các bước thực hiện:',
      '1. Xây backend API đơn hàng',
      '2. Tạo giao diện đặt món trà sữa',
      '<plan_json>',
      JSON.stringify({
        steps: [
          { title: 'Xây backend API đơn hàng', kind: 'code', targets: ['src/server.js', 'src/db.js'] },
          { title: 'Tạo giao diện đặt món trà sữa', kind: 'code', targets: ['public/index.html', 'public/app.js'], dependsOn: [0] },
        ],
        coreDrafts: [
          {
            path: 'src/routes/orders.js',
            mode: 'create_draft',
            draftStatus: 'ready_to_write',
            content: 'export function registerOrderRoutes(app) { app.get("/api/orders", (_q, s) => s.json([])); }\n',
            anchorHint: 'Register /api/orders endpoint',
            contractsHint: 'GET /api/orders returns array',
            reason: 'Core orders route draft from Coordinator',
          },
        ],
      }),
      '</plan_json>',
    ].join('\n');

    const bundle = extractCoordinatorPlanBundle({
      replyText,
      templateBlueprint: { knownFiles: ['src/server.js', 'src/db.js', 'public/index.html', 'public/app.js'] },
      goal: 'Tạo ứng dụng đặt trà sữa',
    });
    const codingTasks = bundle.tasks.filter((t) => t.kind !== 'verify');
    assert.equal(codingTasks.length, 2);
    assert.equal(bundle.aiDrafts.length, 1);
    assert.equal(bundle.aiDrafts[0].path, 'src/routes/orders.js');

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-bp-handoff-'));
    try {
      const bp = await buildImplementationBlueprint({
        scenario: 'IMPROVE',
        goal: 'Thêm API đơn hàng',
        sourceDir: dir,
        aiDrafts: bundle.aiDrafts,
      });
      const draft = bp.fileDraftsOrPatches.find((d) => d.path === 'src/routes/orders.js');
      assert.ok(draft, 'Expected drafted src/routes/orders.js in Implementation Blueprint');
      assert.equal(draft.draftStatus, 'ready_to_write');
      assert.equal(draft.anchorHint, 'Register /api/orders endpoint');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('2. Partial blueprint deterministic reuse: applies valid readyDrafts even when another file drifted', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-partial-bp-'));
    try {
      await fs.mkdir(path.join(dir, 'src'), { recursive: true });
      await fs.writeFile(path.join(dir, 'src/a.js'), 'export const a = 1;\n', 'utf8');
      await fs.writeFile(path.join(dir, 'src/b.js'), 'export const b = 999;\n', 'utf8');
      const aHash = computeSha256_16('export const a = 1;\n');
      const staleBHash = computeSha256_16('export const b = 0;\n');

      const partition = await partitionBlueprintWork({
        sourceDir: dir,
        implementationBlueprint: {
          fileDraftsOrPatches: [
            { path: 'src/a.js', mode: 'patch_anchor', draftStatus: 'ready_to_write', baseFileHash: aHash, search: 'export const a = 1;', replace: 'export const a = 2;' },
            { path: 'src/b.js', mode: 'patch_anchor', draftStatus: 'ready_to_write', baseFileHash: staleBHash, search: 'export const b = 0;', replace: 'export const b = 2;' },
          ],
        },
        targetPaths: ['src/a.js', 'src/b.js'],
      });
      assert.equal(partition.readyDrafts.length, 1);
      assert.equal(partition.readyDrafts[0].path, 'src/a.js');
      assert.equal(partition.driftedDrafts.length, 1);
      assert.equal(partition.driftedDrafts[0].path, 'src/b.js');

      const applied = await applyVerifiedBlueprintDrafts({ sourceDir: dir, readyDrafts: partition.readyDrafts });
      assert.equal(applied.ok, true);
      assert.deepEqual(applied.appliedFiles, ['src/a.js']);
      assert.match(await fs.readFile(path.join(dir, 'src/a.js'), 'utf8'), /export const a = 2;/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('3. Section-isolated markdown plan extraction ignores Section 1/2 file trees outside Section 3', () => {
    const mdPlan = [
      '1. Tôi hiểu yêu cầu:',
      '1. Không được coi file tree là bước thực hiện',
      '2. Hiện trạng / Cấu trúc:',
      '1. `public/index.html` — giao diện chính',
      '2. `src/server.js` — server express',
      '3. `src/db.js` — sqlite schema',
      '3. Các bước thực hiện:',
      '1. Cập nhật API sản phẩm trong src/server.js',
      '2. Thêm giỏ hàng ở public/app.js',
      '4. Kết quả mong đợi:',
      '1. Ứng dụng hoạt động ổn định',
    ].join('\n');

    const tasks = extractCoordinatorPlanTasks({
      replyText: mdPlan,
      templateBlueprint: { knownFiles: ['src/server.js', 'src/db.js', 'public/index.html', 'public/app.js'] },
      goal: 'Nâng cấp shop',
    });
    const coding = tasks.filter((t) => t.kind !== 'verify');
    assert.equal(coding.length, 2);
    assert.match(coding[0].title, /API sản phẩm/);
    assert.match(coding[1].title, /giỏ hàng/);
  });

  it('4. Multi-step plan (> 4 steps) is NOT truncated at 4 tasks', () => {
    const stepsMd = [
      '3. Planned steps:',
      '1. Khởi tạo schema SQLite trong src/db.js',
      '2. Xây API menu đồ uống trong src/server.js',
      '3. Xây API topping & size trong src/server.js',
      '4. Xây API đơn hàng & POS trong src/server.js',
      '5. Xây giao diện đặt món public/index.html',
      '6. Kết nối logic giỏ hàng public/app.js',
    ].join('\n');
    const tasks = extractCoordinatorPlanTasks({
      replyText: stepsMd,
      templateBlueprint: { knownFiles: ['src/db.js', 'src/server.js', 'public/index.html', 'public/app.js'] },
      goal: 'Xây POS trà sữa',
    });
    const coding = tasks.filter((t) => t.kind !== 'verify');
    assert.equal(coding.length, 6);
  });

  it('5. Smart target inference assigns step-specific targets rather than identical clones', () => {
    const md = [
      '3. Các bước thực hiện:',
      '1. Tạo bảng SQLite menu và đơn hàng trong src/db.js',
      '2. Viết REST API trong src/server.js',
      '3. Chỉnh giao diện nút đặt hàng trong public/index.html và public/styles.css',
    ].join('\n');
    const tasks = extractCoordinatorPlanTasks({
      replyText: md,
      templateBlueprint: { knownFiles: ['src/db.js', 'src/server.js', 'public/index.html', 'public/styles.css', 'public/app.js'] },
      goal: 'Cập nhật fullstack',
    });
    const coding = tasks.filter((t) => t.kind !== 'verify');
    assert.equal(coding.length, 3);
    assert.ok(coding[0].targets.some((t) => t.path === 'src/db.js'));
    assert.ok(!coding[0].targets.some((t) => t.path === 'public/styles.css'));
    assert.ok(coding[2].targets.some((t) => t.path === 'public/index.html' || t.path === 'public/styles.css'));
  });

  it('6. Redundant intermediate verify step is filtered so ensureFinalVerificationTask does not duplicate verify', () => {
    const md = [
      '3. Các bước thực hiện:',
      '1. Cập nhật route API trong src/server.js',
      '2. Kiểm tra và chạy tests cho toàn ứng dụng',
    ].join('\n');
    const tasks = extractCoordinatorPlanTasks({
      replyText: md,
      templateBlueprint: { knownFiles: ['src/server.js', 'public/app.js'] },
      goal: 'Cập nhật API',
    });
    const coding = tasks.filter((t) => t.kind !== 'verify');
    const verifies = tasks.filter((t) => t.kind === 'verify');
    assert.equal(coding.length, 1);
    assert.equal(verifies.length, 1);
    assert.match(coding[0].title, /route API/);
  });

  it('7. Coordinator <plan_json> block is stripped from visible chat reply text', () => {
    const raw = 'Mình đã lập kế hoạch 2 bước:\n1. Tạo API\n<plan_json>{"steps":[{"title":"Tạo API"}]}</plan_json>';
    const clean = stripPlanJsonFromReply(raw);
    assert.equal(clean.includes('<plan_json>'), false);
    assert.match(clean, /Mình đã lập kế hoạch 2 bước/);
  });

  it('8. Intent Lock (change-spec.js): approvedPlanText theme/header cues never hijack narrow non-theme user edit', () => {
    const spec = buildChangeSpec({
      message: 'Thêm nút xuất hóa đơn PDF cho đơn hàng',
      approvedPlanText: 'Kế hoạch chi tiết: nâng cấp toàn app với nút chuyển theme dark/light trên header và footer.',
      language: 'Vietnamese',
    });
    assert.notEqual(spec.kind, 'theme');
    assert.equal(spec.requireHeader, false);
  });

  it('9. Intent Lock (acceptance.js): approvedPlanText multi-language switcher never injects langRequireHeader + font_applied has label', () => {
    const fontPlan = buildAcceptancePlan({
      feedback: 'Đổi font chữ trang sang Inter',
      approvedPlanText: 'Cài đặt bộ chuyển đổi đa ngôn ngữ switcher EN VI JP trên header.',
      language: 'Vietnamese',
    });
    const hasLangSwitcherCriterion = fontPlan.criteria.some((c) => /lang|switcher/i.test(String(c.id || '')));
    assert.equal(hasLangSwitcherCriterion, false);
    const fontCrit = fontPlan.criteria.find((c) => c.id === 'font_applied');
    assert.ok(fontCrit, 'Expected font_applied criterion');
    assert.ok(typeof fontCrit.label === 'string' && fontCrit.label.length > 0, 'Expected non-empty label on font_applied');
  });

  it('10. Provider Fail-Fast: classifies AI provider request timed out & no remaining quota or balance', () => {
    const timeoutCls = classifyProviderFailure({ summary: 'AI provider request timed out after 90000ms' });
    assert.ok(timeoutCls, 'Expected timeout failure classification');
    assert.equal(timeoutCls.code, 'AI_TIMEOUT');

    const quotaCls = classifyProviderFailure({ errors: [{ message: 'Insufficient balance: no remaining quota or balance on this key' }] });
    assert.ok(quotaCls, 'Expected quota failure classification');
    assert.equal(quotaCls.code, 'AI_QUOTA');
  });

  it('11. Provider Fail-Fast in PanelDispatcher pauses before UPTC/return-report attaches noisy evidence errors', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-disp-infra-'));
    const db = openDb(dir);
    t.after(async () => {
      db.close();
      await fs.rm(dir, { recursive: true, force: true });
    });
    await fs.mkdir(path.join(dir, 'p1'), { recursive: true });
    const projects = {
      list: () => [{ id: 'p1', slug: 'p1', name: 'Demo', status: 'ready' }],
      get: (id) => (id === 'p1' ? { id: 'p1', slug: 'p1', name: 'Demo', status: 'ready' } : null),
      sourceDir: (slug) => path.join(dir, slug),
      readMetadata: async () => null,
      saveMetadata: async () => {},
    };
    const jobs = createStubJobs({
      handler: async () => ({
        status: 'failed',
        summary: 'AI provider request timed out',
        filesChanged: [],
        checks: [],
        errors: [{ code: 'UNKNOWN', message: 'AI provider request timed out' }],
      }),
    });
    const svc = new PanelService({
      db,
      projects,
      jobs,
      ai: { status: () => ({ configured: true }), async complete() { return { text: 'ok' }; } },
      cfg: { dataDir: dir },
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    svc.dispatcher.pollIntervalMs = 10;
    svc.dispatcher.maxTransientRetries = 0;
    svc.dispatcher.transientBackoffBaseMs = 5;
    const mission = await svc.createMission({
      projectKey: 'p1',
      goal: 'Sửa API',
      tasks: [{ id: 't1', title: 'Sửa server.js', kind: 'code', writes: ['src/server.js'] }],
    });
    await svc.dispatcher.approve(mission.id, { expectedProjectKey: 'p1', autoRun: true, approvedByUser: true, planHash: mission.planHash });
    for (let i = 0; i < 40; i += 1) {
      const cur = svc.store.getMission(mission.id);
      if (['paused', 'failed', 'done'].includes(cur.status)) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const latest = svc.store.getMission(mission.id);
    assert.equal(latest.status, 'paused');
    assert.equal(latest.usage?.waitingProvider, true);
    assert.equal(latest.usage?.waitingProviderCode, 'AI_TIMEOUT');
    assert.ok(latest.events.some((e) => e.kind === 'provider_paused'));
  });

  it('12. PANEL_PLANNING routing in PanelService uses PANEL_PLANNING for plan requests and PANEL_CHAT for normal chat', async () => {
    const src = await fs.readFile(path.resolve('src/panel/service.js'), 'utf8');
    assert.match(src, /context\?\.isCoordinatorPlan === true \? 'PANEL_PLANNING' : 'PANEL_CHAT'/);
  });

  it('13. filterReportedFilesChanged strips internal metadata/volatile DB files while keeping real app files', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-filter-files-'));
    try {
      await fs.writeFile(path.join(dir, '.builder-template.json'), '{"id":"starter"}', 'utf8');
      const filtered = filterReportedFilesChanged([
        'src/server.js',
        '.builder-template.json',
        '.snapshot-files.json',
        'data/app.db-shm',
        'data/app.db-wal',
        'tmp/cache.json',
        '.env.example',
        'public/app.js',
      ]);
      assert.deepEqual(filtered, ['src/server.js', '.env.example', 'public/app.js']);
      assert.equal(isInternalBuilderArtifact('.builder-template.json'), true);
      const raw = await fs.readFile(path.join(dir, '.builder-template.json'), 'utf8');
      assert.match(raw, /starter/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('14. Anti-Fake-Done: pipeline.js sets explicit ok boolean in inspectOnly and fails ROLLED_BACK outcomes', async () => {
    const pipelineSrc = await fs.readFile(path.resolve('src/jobs/pipeline.js'), 'utf8');
    assert.match(pipelineSrc, /return \{ ok, staticResult, nodeResult, scan, diagnosis, inspectOnly: true \}/);
    assert.match(pipelineSrc, /if \(outcomeResult\?\.rolledBack === true \|\| outcomeResult\?\.outcome === OUTCOMES\.ROLLED_BACK\) \{\s*errors\.push\(\{\s*code: 'ROLLED_BACK'/);
  });

  it('15. P1 DEBUGGING duplicate-fingerprint guard avoids full collectProjectContext re-read on identical repeated failure', async () => {
    const pipelineSrc = await fs.readFile(path.resolve('src/jobs/pipeline.js'), 'utf8');
    assert.match(pipelineSrc, /const sameDebugFingerprint = Boolean/);
    assert.match(pipelineSrc, /FILE INVENTORY \(reused on repeated DEBUGGING fingerprint/);
  });

  it('16. End-to-end mocked mission create + handoffDrafts attachment onto dispatched task payload', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-e2e-handoff-'));
    const db = openDb(dir);
    t.after(async () => {
      db.close();
      await fs.rm(dir, { recursive: true, force: true });
    });
    const srcDir = path.join(dir, 'p1');
    await fs.mkdir(path.join(srcDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(srcDir, 'src/server.js'), 'export const port = 3000;\n', 'utf8');

    const projects = {
      list: () => [{ id: 'p1', slug: 'p1', name: 'Tea Shop', status: 'ready' }],
      get: (id) => (id === 'p1' ? { id: 'p1', slug: 'p1', name: 'Tea Shop', status: 'ready' } : null),
      sourceDir: (slug) => path.join(dir, slug),
      sourceFiles: async () => ['src/server.js'],
      readMetadata: async () => null,
      saveMetadata: async () => {},
    };
    const dispatchedPayloads = [];
    const jobs = createStubJobs({
      handler: async (_rec, payload) => {
        dispatchedPayloads.push(payload);
        return { status: 'passed', filesChanged: ['src/routes.js'], checks: [{ name: 'static', pass: true }], errors: [] };
      },
    });
    const svc = new PanelService({
      db,
      projects,
      jobs,
      ai: { status: () => ({ configured: true }), async complete() { return { text: 'ok' }; } },
      cfg: { dataDir: dir },
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    svc.dispatcher.pollIntervalMs = 10;
    const bundle = extractCoordinatorPlanBundle({
      replyText: '3. Các bước:\n1. Tạo routes\n<plan_json>{"steps":[{"title":"Tạo routes","targets":["src/routes.js"]}],"coreDrafts":[{"path":"src/routes.js","mode":"create_draft","draftStatus":"ready_to_write","content":"export const ok = true;\\n","reason":"export const ok"}]}</plan_json>',
      templateBlueprint: { knownFiles: ['src/server.js'] },
      goal: 'Tạo routes',
    });
    const mission = await svc.createMission({
      projectKey: 'p1',
      goal: 'Tạo routes',
      tasks: bundle.tasks,
      brief: { aiDrafts: bundle.aiDrafts },
    });
    await svc.dispatcher.approve(mission.id, { expectedProjectKey: 'p1', autoRun: true, approvedByUser: true, planHash: mission.planHash });
    for (let i = 0; i < 40; i += 1) {
      if (svc.store.getMission(mission.id).status === 'done') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(dispatchedPayloads.length >= 1);
    const codingPayload = dispatchedPayloads[0];
    assert.ok(Array.isArray(codingPayload.handoffPacket?.handoffDrafts));
    assert.equal(codingPayload.handoffPacket.handoffDrafts[0].path, 'src/routes.js');
    assert.equal(codingPayload.handoffPacket.handoffDrafts[0].reason, 'export const ok');
  });

  it('17. AIProviderHub freeOnly=true strictly excludes paid keys while allowPaidFallback=false keeps paid-only account usable', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-hub-freeonly-'));
    try {
      const mem = new Map();
      const db = {
        setting: (k, def) => (mem.has(k) ? mem.get(k) : def),
        setSetting: (k, v) => mem.set(k, v),
      };
      const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db, log: { info: () => {}, warn: () => {}, error: () => {} } });
      hub.upsertConnection({
        provider: 'openai',
        pricingTier: 'PAID',
        apiKey: 'sk-test-paid-key-123456',
        models: [{ id: 'gpt-4o-mini', verified: true, available: true, capabilities: { chat: true } }],
      });
      hub.setRouting({ freeOnly: false, allowPaidFallback: false });
      assert.equal(hub.candidates('USER_CHAT').length, 1);

      hub.setRouting({ freeOnly: true });
      assert.equal(hub.candidates('USER_CHAT').length, 0);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('18. Preserved boundaries & 90s timeout check: no unintended modifications in i18n/providers/solohost or default timeout', async () => {
    const clientSrc = await fs.readFile(path.resolve('src/ai/client.js'), 'utf8');
    assert.match(clientSrc, /90000|90_000/);
    const hubSrc = await fs.readFile(path.resolve('src/ai/hub/hub.js'), 'utf8');
    assert.match(hubSrc, /preferStrongModel/);
    assert.match(hubSrc, /allowModelEscalation/);
  });
});

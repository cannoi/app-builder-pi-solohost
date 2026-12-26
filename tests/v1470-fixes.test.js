import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import { openDb } from '../src/storage/db.js';
import { MissionStore } from '../src/panel/missions.js';
import { PanelMemory } from '../src/panel/memory.js';
import { PanelService } from '../src/panel/service.js';
import { analyzeNaturalRequest, looksLikePlanRevision } from '../src/panel/intent.js';

function createTempPanelService(t, { aiImpl } = {}) {
  const tmpDir = fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1470-'));
  return tmpDir.then(async (dir) => {
    const srcDir = path.join(dir, 'source');
    await fs.mkdir(path.join(srcDir, 'public'), { recursive: true });
    await fs.writeFile(path.join(srcDir, 'public', 'index.html'), '<!doctype html><html><body><header><h1>Expense Tracker</h1></header><script src="/app.js"></script></body></html>\n', 'utf8');
    await fs.writeFile(path.join(srcDir, 'public', 'app.js'), 'console.log("ready");\n', 'utf8');
    await fs.writeFile(path.join(srcDir, 'server.js'), 'import express from "express";\nconst app = express();\napp.use(express.static("public"));\napp.listen(process.env.PORT || 3000);\n', 'utf8');
    const db = openDb(dir);
    const store = new MissionStore({ db });
    const memory = new PanelMemory({ db });
    const projects = {
      get: (id) => ({ id, slug: id, name: id, idea: 'Quản lý chi tiêu cá nhân' }),
      sourceDir: () => srcDir,
      listFiles: async () => ['public/index.html', 'public/app.js', 'server.js'],
      readMetadata: async () => ({}),
    };
    const defaultComplete = async () => ({
      provider: 'mock',
      model: 'mock-1',
      text: JSON.stringify({
        title: 'Kế hoạch mẫu',
        tasks: [{ id: 't1', title: 'Cập nhật giao diện', goal: 'Cập nhật giao diện theo yêu cầu', kind: 'code', targets: ['public/index.html'] }],
      }),
      json: {
        title: 'Kế hoạch mẫu',
        tasks: [{ id: 't1', title: 'Cập nhật giao diện', goal: 'Cập nhật giao diện theo yêu cầu', kind: 'code', targets: ['public/index.html'] }],
      },
    });
    const ai = aiImpl || {
      isConfigured: () => true,
      status: () => ({ configured: true, primary: 'mock', gemini: true }),
      hub: { listProviders: () => [], listModels: () => [] },
      complete: defaultComplete,
      completeJson: defaultComplete,
    };
    if (typeof ai.status !== 'function') {
      ai.status = () => ({ configured: true, primary: 'mock', gemini: true });
    }
    if (typeof ai.completeJson !== 'function' && typeof ai.complete === 'function') {
      ai.completeJson = async (opts) => {
        const res = await ai.complete(opts);
        let parsed = res?.json || null;
        if (!parsed && res?.text) {
          try { parsed = JSON.parse(res.text); } catch {}
        }
        return { ...res, json: parsed };
      };
    }
    const service = new PanelService({ db, store, ai, projects, jobs: {} });
    t.after(async () => {
      try { db.close(); } catch {}
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    });
    return { dir, db, store, memory, service };
  });
}

test('v1.47.0 — MissionStore.replaceTasks replaces old tasks cleanly and supersedeDraftMissions cancels stale drafts', async (t) => {
  const { store } = await createTempPanelService(t);
  const m1 = store.createMission({
    projectId: 'proj-a',
    title: 'Thêm giao diện màu tím',
    goal: 'Thêm giao diện màu tím',
    status: 'draft',
  });
  store.savePlanTasks(m1.id, 1, [
    { id: 't1', title: 'Đổi màu tím cho giao diện', kind: 'code', targets: ['public/styles.css'] },
  ]);
  const m2 = store.createMission({
    projectId: 'proj-a',
    title: 'Thêm 7 ngôn ngữ phổ biến',
    goal: 'Thêm nút chọn 7 ngôn ngữ phổ biến',
    status: 'draft',
  });
  store.savePlanTasks(m2.id, 1, [
    { id: 't1', title: 'Tạo bộ chuyển đổi 7 ngôn ngữ', kind: 'code', targets: ['public/app.js'] },
  ]);

  const cancelledCount = store.supersedeDraftMissions('proj-a', { keepMissionId: m2.id });
  assert.equal(cancelledCount, 1);
  assert.equal(store.getMission(m1.id).status, 'cancelled');
  assert.equal(store.getMission(m2.id).status, 'draft');

  const replaced = store.replaceTasks(m2.id, [
    { id: 't1', title: 'Cập nhật danh sách 7 ngôn ngữ + nút cờ', kind: 'code', targets: ['public/index.html', 'public/app.js'] },
    { id: 't2', title: 'Kiểm tra chuyển đổi ngôn ngữ chạy thật', kind: 'test', targets: ['public/app.js'] },
  ]);
  assert.equal(replaced.length, 2);
  assert.equal(replaced[0].title, 'Cập nhật danh sách 7 ngôn ngữ + nút cờ');
  assert.doesNotMatch(JSON.stringify(replaced), /màu tím/);
});

test('v1.47.0 — analyzeNaturalRequest and looksLikePlanRevision extract concrete items without false revision positives', () => {
  assert.equal(looksLikePlanRevision('Sửa lại kế hoạch: thêm chế độ tối'), true);
  assert.equal(looksLikePlanRevision('revise plan to add CSV export'), true);
  assert.equal(looksLikePlanRevision('Hãy thêm nút chọn 7 ngôn ngữ phổ biến vào app'), false);

  const viNlu = analyzeNaturalRequest('Hãy thêm nút chọn 7 ngôn ngữ phổ biến cho ứng dụng', {
    hasProject: true,
    hasPendingPlan: false,
    language: 'Vietnamese',
  });
  assert.equal(viNlu.actionKind, 'modify_app');
  assert.equal(viNlu.isPlanRevisionCue, false);
  assert.ok(viNlu.extractedItems.some((item) => /7 ngôn ngữ/i.test(item)), JSON.stringify(viNlu.extractedItems));
  assert.ok(viNlu.expectations.length >= 1);
  assert.match(viNlu.understoodSummary, /7 ngôn ngữ/);

  const enNlu = analyzeNaturalRequest('Fix the missing save button in purple dark mode', {
    hasProject: true,
    hasPendingPlan: false,
    language: 'English',
  });
  assert.equal(enNlu.actionKind, 'fix_bug');
  assert.ok(enNlu.expectations.length >= 2);
});

test('v1.47.0 — PanelService prevents stale draft hijacking when isRevision is false and returns full planDetails', async (t) => {
  const aiCalls = [];
  const plannerJson = {
    title: 'Thêm nút chọn 7 ngôn ngữ phổ biến',
    tasks: [
      {
        id: 't1',
        title: 'Thêm nút chọn 7 ngôn ngữ',
        displayGoal: 'Gắn nút chuyển 7 ngôn ngữ phổ biến (VI, EN, JA, KO, ZH, FR, ES) lên thanh đầu trang',
        goal: 'Implement 7-language switcher button in public/index.html and public/app.js',
        kind: 'code',
        targets: [{ path: 'public/index.html', lines: '1-60' }, { path: 'public/app.js', lines: '1-60' }],
        scope: { allowedPaths: ['public/index.html', 'public/app.js'], forbiddenPaths: ['.env*'] },
        acceptance: ['7 language options switch visible UI text cleanly'],
        risk: 'low',
      },
    ],
  };
  const { store, service } = await createTempPanelService(t, {
    aiImpl: {
      isConfigured: () => true,
      status: () => ({ configured: true, primary: 'mock', gemini: true }),
      hub: { listProviders: () => [], listModels: () => [] },
      complete: async ({ prompt }) => {
        aiCalls.push(String(prompt || ''));
        return {
          provider: 'mock',
          model: 'mock-plan',
          text: JSON.stringify(plannerJson),
          json: plannerJson,
        };
      },
      completeJson: async ({ prompt }) => {
        aiCalls.push(String(prompt || ''));
        return {
          provider: 'mock',
          model: 'mock-plan',
          json: plannerJson,
          text: JSON.stringify(plannerJson),
        };
      },
    },
  });

  // Old unapproved draft from earlier topic
  const stale = store.createMission({
    projectId: 'proj-expense',
    title: 'Thêm giao diện màu tím',
    goal: 'Đổi toàn bộ sang giao diện màu tím',
    status: 'draft',
  });
  store.savePlanTasks(stale.id, 1, [
    { id: 't1', title: 'Đổi nền sang màu tím', kind: 'code', targets: ['public/styles.css'] },
  ]);

  // Brand-new unrelated request explicitly NOT a revision
  const res = await service.handleChat({
    projectKey: 'proj-expense',
    message: 'Thêm nút chọn 7 ngôn ngữ phổ biến cho app quản lý chi tiêu',
    makePlan: true,
    uiLocale: 'vi',
    context: {
      isCoordinatorPlan: true,
      isRevision: false,
      projectId: 'proj-expense',
    },
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.ok(res.body.mission, `Expected mission, got source=${res.body.source} reply=${res.body.reply}`);
  assert.notEqual(res.body.mission.id, stale.id);
  assert.equal(store.getMission(stale.id).status, 'cancelled', 'Old unapproved draft must be superseded');
  assert.doesNotMatch(res.body.mission.title, /màu tím/i);
  assert.doesNotMatch(res.body.reply, /màu tím/i);
  assert.ok(res.body.planDetails, 'Response must include structured planDetails payload for Details UI');
  assert.ok(Array.isArray(res.body.planDetails.tasks) && res.body.planDetails.tasks.length >= 1);
  assert.ok(res.body.nlu && res.body.nlu.extractedItems.some((x) => /7 ngôn ngữ/i.test(x)));
  assert.ok(aiCalls.length >= 1);
});

test('v1.47.0 — PanelService updates and replaces tasks cleanly on explicit plan revision', async (t) => {
  const revisedPlan = {
    title: 'Thêm 7 ngôn ngữ và lưu cài đặt',
    tasks: [
      {
        id: 't1',
        title: 'Thêm nút 7 ngôn ngữ',
        displayGoal: 'Render danh sách 7 ngôn ngữ trên header',
        goal: 'Render 7-language switcher on header',
        kind: 'code',
        targets: [{ path: 'public/index.html', lines: '1-60' }],
        scope: { allowedPaths: ['public/index.html'], forbiddenPaths: ['.env*'] },
        acceptance: ['Header renders 7 language selector'],
        risk: 'low',
      },
      {
        id: 't2',
        title: 'Lưu lựa chọn ngôn ngữ',
        displayGoal: 'Ghi lựa chọn vào localStorage và khôi phục khi mở lại',
        goal: 'Persist selected language across reload in localStorage',
        kind: 'code',
        targets: [{ path: 'public/app.js', lines: '1-60' }],
        scope: { allowedPaths: ['public/app.js'], forbiddenPaths: ['.env*'] },
        acceptance: ['Reload preserves chosen language'],
        risk: 'low',
      },
    ],
  };
  const { store, service } = await createTempPanelService(t, {
    aiImpl: {
      isConfigured: () => true,
      status: () => ({ configured: true, primary: 'mock', gemini: true }),
      hub: { listProviders: () => [], listModels: () => [] },
      complete: async () => ({ provider: 'mock', model: 'mock-plan', text: JSON.stringify(revisedPlan), json: revisedPlan }),
      completeJson: async () => ({ provider: 'mock', model: 'mock-plan', json: revisedPlan, text: JSON.stringify(revisedPlan) }),
    },
  });

  const draft = store.createMission({
    projectId: 'proj-rev',
    title: 'Thêm 7 ngôn ngữ',
    goal: 'Thêm 7 ngôn ngữ',
    status: 'draft',
  });
  store.savePlanTasks(draft.id, 1, [
    { id: 't1', title: 'Nhiệm vụ cũ cần thay thế hoàn toàn', kind: 'code', targets: ['old.js'] },
  ]);

  const res = await service.handleChat({
    projectKey: 'proj-rev',
    message: 'Sửa lại kế hoạch: nhớ lưu lựa chọn ngôn ngữ khi tải lại trang',
    makePlan: true,
    uiLocale: 'vi',
    context: {
      isCoordinatorPlan: true,
      isRevision: true,
      pendingMissionId: draft.id,
      projectId: 'proj-rev',
    },
  });

  assert.equal(res.status, 200);
  assert.ok(res.body.mission, `Expected revised mission, got source=${res.body.source}`);
  assert.equal(res.body.mission.id, draft.id);
  assert.ok(res.body.mission.tasks.length >= 2);
  assert.doesNotMatch(JSON.stringify(res.body.mission.tasks), /Nhiệm vụ cũ cần thay thế/);
});

test('v1.47.0 — Chat Plan Card has functional Details drawer, non-mixing send flow, and all 14 locale keys', async () => {
  const [appJs, css, agentCreate, pipeline, routesJs] = await Promise.all([
    fs.readFile(path.resolve('public/app.js'), 'utf8'),
    fs.readFile(path.resolve('public/styles.css'), 'utf8'),
    fs.readFile(path.resolve('src/agent/agent-create.js'), 'utf8'),
    fs.readFile(path.resolve('src/jobs/pipeline.js'), 'utf8'),
    fs.readFile(path.resolve('src/api/routes.js'), 'utf8'),
  ]);

  assert.match(appJs, /function buildPlanDetailsDom\(planData, isVi\)/);
  assert.match(appJs, /className = 'orchDetailsBtn'/);
  assert.match(appJs, /className = 'orchPlanDetailsPanel'/);
  assert.match(appJs, /const PLAN_REVISION_CUE_RE =/);
  assert.match(appJs, /form\.append\('missionId', String\(planData\.missionId\)\)/);
  assert.match(appJs, /isRevisingPrior/);

  assert.match(css, /\.orchPlanDetailsPanel\s*\{/);
  assert.match(css, /\.orchDetailsBtn\.is-open/);
  assert.match(css, /\.orchReviseBtn\.is-revising/);

  assert.match(agentCreate, /maxIterations:\s*5,\s*maxToolCalls:\s*14,\s*maxWrites:\s*10,\s*maxNoWriteIterations:\s*2/);
  assert.match(agentCreate, /maxIterations:\s*8,\s*maxToolCalls:\s*28,\s*maxWrites:\s*14,\s*maxNoWriteIterations:\s*4,\s*maxReadOnlyConsecutive:\s*2/);
  assert.match(agentCreate, /maxIterations:\s*4,\s*maxToolCalls:\s*14,\s*maxWrites:\s*6,\s*maxNoWriteIterations:\s*4,\s*maxReadOnlyConsecutive:\s*2/);
  assert.match(agentCreate, /maxIterations:\s*6,\s*maxToolCalls:\s*20,\s*maxWrites:\s*8,\s*maxNoWriteIterations:\s*4,\s*maxReadOnlyConsecutive:\s*2/);

  assert.match(pipeline, /const actionableNoChange =/);
  assert.match(pipeline, /payload\.result\?\.outcome === OUTCOMES\.NO_CHANGE && payload\.result\?\.alreadySatisfied !== true/);
  assert.match(routesJs, /const closeApprovedDraftMission =/);

  const requiredKeys = [
    'plan.details',
    'plan.hideDetails',
    'plan.detailsUnderstood',
    'plan.detailsSteps',
    'plan.detailsFiles',
    'plan.detailsChecks',
    'plan.detailsInspected',
  ];
  const files = (await fs.readdir(path.resolve('public/locales'))).filter((f) => f.endsWith('.json')).sort();
  assert.equal(files.length, 14);
  for (const f of files) {
    const json = JSON.parse(await fs.readFile(path.resolve('public/locales', f), 'utf8'));
    for (const k of requiredKeys) {
      assert.ok(typeof json[k] === 'string' && json[k].trim().length > 0, `${f} missing ${k}`);
    }
  }
});

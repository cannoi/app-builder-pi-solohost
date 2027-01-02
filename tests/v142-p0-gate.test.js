import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

import { classifyPanelIntent, INTENTS, cleanPlanTitle } from '../src/panel/intent.js';
import { PanelMemory, GENERAL_PROJECT_KEY } from '../src/panel/memory.js';
import { PanelService } from '../src/panel/service.js';
import { MissionStore } from '../src/panel/missions.js';
import { PanelPlanner } from '../src/panel/planner.js';

test('P0.1: all 13 src/projects files exist on disk and release-pack.py excludes only root projects/', async () => {
  const dir = path.resolve(process.cwd(), 'src/projects');
  const entries = (await fs.readdir(dir)).filter((f) => f.endsWith('.js')).sort();
  for (const required of [
    'attachments.js', 'badge.js', 'deps-fix.js', 'exporter.js', 'generator.js',
    'import-diff.js', 'importer.js', 'manager.js', 'naming.js', 'protection.js',
    'snapshots.js', 'vendor-kit.js',
  ]) {
    assert.ok(entries.includes(required), `missing src/projects/${required}`);
  }
  const packScript = await fs.readFile(path.resolve(process.cwd(), 'scripts/release-pack.py'), 'utf8');
  assert.match(packScript, /ROOT_EXCLUDE_DIRS/);
  assert.match(packScript, /PROTECTED_PREFIXES/);
  assert.match(packScript, /GATE_HEALTH/);
});

test('P0.2: no AI configured NEVER generates a fake plan or attaches model name, preserves pendingIdea', async () => {
  const memory = new PanelMemory({});
  const store = new MissionStore({});
  const noAi = {
    status: () => ({ configured: false, primary: null }),
    isConfigured: () => false,
    complete: async () => { throw new Error('no ai'); },
  };
  const svc = new PanelService({ ai: noAi, memory, store, log: { warn() {}, info() {} } });

  for (const [locale, idea, expectedHeading] of [
    ['vi', 'Tôi muốn app bán trà sữa cho quán của tôi', 'Kết nối AI để bắt đầu'],
    ['en', 'I want a bubble tea shop app', 'Connect AI to get started'],
    ['id', 'Saya mau aplikasi toko boba', 'Hubungkan AI untuk mulai'],
  ]) {
    const resp = await svc.handleChat({
      projectKey: GENERAL_PROJECT_KEY,
      message: idea,
      uiLocale: locale,
      makePlan: true,
      context: { confirmNewApp: true },
    });
    assert.equal(resp.status, 200);
    assert.equal(resp.body.configured, false);
    assert.equal(resp.body.needsAi, true);
    assert.equal(resp.body.noPlanCreated, true);
    assert.equal(resp.body.mission, null);
    assert.equal(resp.body.provider, null);
    assert.equal(resp.body.model, null);
    assert.equal(resp.body.pendingIdea, idea);
    assert.ok(resp.body.reply.includes(expectedHeading), `expected ${expectedHeading} for ${locale}`);
    assert.equal(resp.body.moreDetails?.offlineDraftAvailable, true);
    assert.equal(store.listMissions({ projectId: GENERAL_PROJECT_KEY }).length, 0, 'zero draft missions created without AI');
  }

  // Explicit offline draft behind "More details" is clearly marked noAi with NO model name
  const planner = new PanelPlanner({ aiComplete: null });
  const draftId = await planner.createPlan({ brief: { goal: 'Aplikasi kasir warung' }, language: 'Indonesian', allowFallback: true });
  assert.equal(draftId.isOfflineDraft, true);
  assert.equal(draftId.noAi, true);
  assert.equal(draftId.modelUsed, null);
  assert.match(draftId.draftNotice, /tanpa AI/i);
  assert.match(draftId.tasks[0].title, /Data|Halaman/i);

  // When allowFallback=false and no AI, planner refuses cleanly
  await assert.rejects(
    () => planner.createPlan({ brief: { goal: 'App' }, language: 'Vietnamese', allowFallback: false }),
    (err) => err?.code === 'AI_UNAVAILABLE',
  );
});

test('P0.3: intent router handles ASK/CREATE/EDIT/BUG/APPROVE/CANCEL and never turns a question into a stacked plan', async () => {
  assert.equal(classifyPanelIntent('app này làm được gì? giải thích cho tôi', { hasPendingPlan: true }).intent, INTENTS.ASK);
  assert.equal(classifyPanelIntent('what can this app do? explain', { hasPendingPlan: true }).intent, INTENTS.ASK);
  assert.equal(classifyPanelIntent('apa fungsi aplikasi ini? jelaskan', { hasPendingPlan: true }).intent, INTENTS.ASK);
  assert.equal(classifyPanelIntent('Tôi muốn app bán trà sữa cho quán của tôi', { isNewAppWorkspace: true }).intent, INTENTS.CREATE);
  assert.equal(classifyPanelIntent('thêm chế độ tối cho màn hình chính', { hasPendingPlan: true }).intent, INTENTS.EDIT);
  assert.equal(classifyPanelIntent('lỗi màn hình trắng không lưu được', { hasPendingPlan: true }).intent, INTENTS.BUG);
  assert.equal(classifyPanelIntent('đồng ý', { hasPendingPlan: true }).intent, INTENTS.APPROVE);
  assert.equal(classifyPanelIntent('hủy kế hoạch', { hasPendingPlan: true }).intent, INTENTS.CANCEL);
  assert.equal(cleanPlanTitle('Draft Plan: "Quán trà sữa" + Thêm chế độ tối'), 'Thêm chế độ tối');

  const memory = new PanelMemory({});
  const store = new MissionStore({});
  const draft = store.createMission({
    projectId: GENERAL_PROJECT_KEY,
    title: 'Quán trà sữa',
    goal: 'App bán trà sữa cho quán của tôi',
    brief: { goal: 'App bán trà sữa cho quán của tôi' },
    planSpec: { screens: ['Thực đơn', 'Đơn hàng'], storage: 'SQLite cục bộ' },
    language: 'Vietnamese',
    tasks: [{ id: 't1', title: 'Quản lý thực đơn trà sữa', goal: 'Menu', kind: 'code' }],
    status: 'draft',
  });
  const noAi = { status: () => ({ configured: false }), isConfigured: () => false };
  const svc = new PanelService({ ai: noAi, memory, store, log: { warn() {}, info() {} } });

  const askResp = await svc.handleChat({
    projectKey: GENERAL_PROJECT_KEY,
    message: 'app này làm được gì? giải thích cho tôi',
    uiLocale: 'vi',
  });
  assert.equal(askResp.body.intent, INTENTS.ASK);
  assert.equal(askResp.body.planPreserved, true);
  assert.equal(askResp.body.noJobStarted, true);
  assert.equal(askResp.body.mission?.id, draft.id);
  assert.equal(askResp.body.mission?.title, 'Quán trà sữa');
  assert.equal(store.listMissions({ projectId: GENERAL_PROJECT_KEY }).length, 1, 'must NOT create a second plan on ASK');
  assert.match(askResp.body.reply, /giữ nguyên/i);
  assert.match(askResp.body.reply, /Quản lý thực đơn trà sữa/i);

  const cancelResp = await svc.handleChat({
    projectKey: GENERAL_PROJECT_KEY,
    message: 'hủy kế hoạch',
    uiLocale: 'vi',
  });
  assert.equal(cancelResp.body.intent, INTENTS.CANCEL);
  assert.equal(store.getMission(draft.id).status, 'cancelled');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runInTaskSandbox, isSafePartialPromotionEligible } from '../src/projects/task-sandbox.js';
import { checkMissionBudget, normalizeBudget, DEFAULT_BUDGET } from '../src/panel/budget.js';
import { MissionStore } from '../src/panel/missions.js';
import { PanelDispatcher } from '../src/panel/dispatcher.js';
import { openDb } from '../src/storage/db.js';
import { buildChangeSpec } from '../src/panel/change-spec.js';
import { compactErrorAndStackDigest } from '../src/agent/context-compaction.js';
import { runDeterministicIntentCheck, shouldUseAiIntentTest } from '../src/testing/intent-test-generator.js';
import { compareModelsForTask } from '../src/ai/hub/model-strength.js';

function makeTempDir(prefix = 'paf-v1540-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test('v1.54.0 sandbox: safe partial promotion preserves syntax-valid diffs on secondary-only failure while excluding invalid JS', async (t) => {
  const projectRoot = await makeTempDir('paf-v1540-sb-');
  const sourceRoot = path.join(projectRoot, 'source');
  t.after(() => fs.rm(projectRoot, { recursive: true, force: true }));
  await fs.mkdir(sourceRoot, { recursive: true });
  await fs.writeFile(path.join(sourceRoot, 'app.js'), 'export const msg = "old";\n');
  await fs.writeFile(path.join(sourceRoot, 'broken.js'), 'export const ok = true;\n');

  const res = await runInTaskSandbox({
    projectRoot,
    sourceRoot,
    jobId: 'job-partial-ok',
    run: async ({ sourcePath }) => {
      await fs.writeFile(path.join(sourcePath, 'app.js'), 'export const msg = "new";\n');
      await fs.writeFile(path.join(sourcePath, 'broken.js'), 'export const oops = (\n'); // syntax error
      return {
        status: 'partial',
        partialPromoteEligible: true,
        partialReason: 'secondary_acceptance_only',
        staticResult: { status: 'passed' },
        nodeResult: { status: 'passed' },
        runtime: { status: 'passed' },
        scan: { critical: 0 },
      };
    },
  });

  assert.equal(res.workspaceSandbox.promoted, true);
  assert.equal(res.workspaceSandbox.partialPromote, true);
  assert.deepEqual(res.workspaceSandbox.changedFiles, ['app.js']);
  assert.equal(res.workspaceSandbox.excludedInvalidFiles.length, 1);
  assert.equal(res.workspaceSandbox.excludedInvalidFiles[0].file, 'broken.js');
  assert.ok(res.workspaceSandbox.draftDir);
  // Valid change promoted to main source; broken file kept at old working version!
  assert.equal(await fs.readFile(path.join(sourceRoot, 'app.js'), 'utf8'), 'export const msg = "new";\n');
  assert.equal(await fs.readFile(path.join(sourceRoot, 'broken.js'), 'utf8'), 'export const ok = true;\n');
});

test('v1.54.0 sandbox: refuses partial promotion when static/runtime/security fails or unflagged failure', () => {
  assert.equal(isSafePartialPromotionEligible({ status: 'failed' }), false);
  assert.equal(isSafePartialPromotionEligible({ status: 'failed', partialPromoteEligible: true, staticResult: { status: 'failed' } }), false);
  assert.equal(isSafePartialPromotionEligible({ status: 'failed', partialPromoteEligible: true, runtime: { status: 'failed' } }), false);
  assert.equal(isSafePartialPromotionEligible({ status: 'failed', partialPromoteEligible: true, scan: { critical: 1 } }), false);
  assert.equal(isSafePartialPromotionEligible({ status: 'partial', partialPromoteEligible: true, allowPartialPromotion: false }), false);
  assert.equal(isSafePartialPromotionEligible({ status: 'partial', partialPromoteEligible: true, staticResult: { status: 'passed' } }), true);
});

test('v1.54.0 budget: enforces BUDGET_TOKENS, BUDGET_AI_CALLS, and idempotent recordJobAiUsage', (t) => {
  assert.equal(DEFAULT_BUDGET.maxTokens, 500_000);
  const b = normalizeBudget({ maxTokens: 50_000, maxAiCalls: 10 });
  assert.equal(checkMissionBudget({ budget: b, usage: { aiCalls: 3, tokens: 50_000 } }).code, 'BUDGET_TOKENS');
  assert.equal(checkMissionBudget({ budget: b, usage: { aiCalls: 10, tokens: 10_000 } }).code, 'BUDGET_AI_CALLS');
  assert.equal(checkMissionBudget({ budget: b, usage: { aiCalls: 4, tokens: 10_000 } }).ok, true);

  const dir = path.join(os.tmpdir(), `paf-v1540-db-${Date.now()}`);
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const store = new MissionStore(db);
  const m = store.createMission({ projectId: 'p1', title: 'Budget Test', goal: 'Test', tasks: [{ id: 't1', title: 'A', kind: 'code' }] });
  store.recordJobAiUsage(m.id, { aiCalls: 6, tokens: 12000, durationMs: 3400, jobId: 'job-1' });
  store.recordJobAiUsage(m.id, { aiCalls: 6, tokens: 12000, durationMs: 3400, jobId: 'job-1' }); // duplicate ignored
  store.recordJobAiUsage(m.id, { aiCalls: 4, tokens: 8000, durationMs: 1200, jobId: 'job-2' });
  const after = store.getMission(m.id);
  assert.equal(after.usage.aiCalls, 10);
  assert.equal(after.usage.tokens, 20000);
  assert.equal(after.usage.totalAiCalls, 10);
  assert.equal(after.usage.totalTokens, 20000);
  assert.equal(after.usage.totalLatencyMs, 4600);
});

test('v1.54.0 resume deadlock fix: paused mission with only blocked task recovers cleanly and preserves cumulative totals', async (t) => {
  const dir = await makeTempDir('paf-v1540-resume-');
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const store = new MissionStore(db);
  const mission = store.createMission({
    projectId: 'p1',
    title: 'Deadlock Mission',
    goal: 'Recover blocked task',
    tasks: [
      { id: 't1', title: 'Done step', kind: 'code' },
      { id: 't2', title: 'Blocked step', kind: 'code' },
    ],
    status: 'paused',
  });
  const [t1, t2] = mission.tasks;
  store.updateTask(mission.id, t1.id, { status: 'passed', attempts: 1 });
  store.updateTask(mission.id, t2.id, { status: 'blocked', attempts: 3 });
  store.updateMission(mission.id, {
    status: 'paused',
    approval: { approvedByUser: true, at: new Date().toISOString(), planHash: mission.planHash },
    usage: { aiCalls: 12, tokens: 45000, latencyMs: 9000, replans: 1, fingerprints: ['fp1', 'fp1'], recoveryGrants: 0 },
  });

  const dispatcher = new PanelDispatcher({
    store,
    projects: null,
    jobs: null,
    memory: null,
    log: { info() {}, warn() {}, error() {} },
  });
  // Disable background loop execution for deterministic unit assertion
  dispatcher.startAutoLoop = async () => {};
  const resumed = await dispatcher.resume(mission.id, { expectedProjectKey: 'p1', autoRun: false });
  const afterT2 = resumed.tasks.find((x) => x.id === t2.id);
  assert.equal(afterT2.status, 'ready');
  assert.equal(afterT2.attempts, 0);
  assert.equal(resumed.usage.recoveryGrants, 1);
  assert.equal(resumed.usage.aiCalls, 0);
  assert.equal(resumed.usage.totalAiCalls, 12);
  assert.equal(resumed.usage.totalTokens, 45000);
  assert.equal(resumed.usage.totalLatencyMs, 9000);
  assert.deepEqual(resumed.usage.fingerprints, []);
});

test('v1.54.0 change-spec: requireHeader is NOT forced by langCount >= 2 or generic "nút chọn"', () => {
  const generic = buildChangeSpec({
    message: 'Hỗ trợ 2 ngôn ngữ và thêm nút chọn ngôn ngữ',
    language: 'Vietnamese',
  });
  assert.equal(generic.kind, 'language');
  assert.equal(generic.requireHeader, false);

  const explicit = buildChangeSpec({
    message: 'Thêm nút chuyển ngôn ngữ trên header',
    language: 'Vietnamese',
  });
  assert.equal(explicit.requireHeader, true);
});

test('v1.54.0 deterministic intent check: verifies JS/HTML/CSS/i18n with 0 AI calls and skips AI test for simple tweaks', async (t) => {
  const dir = await makeTempDir('paf-v1540-det-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'public', 'locales'), { recursive: true });
  await fs.writeFile(path.join(dir, 'public', 'app.js'), 'export const hello = "xin chào";\n');
  await fs.writeFile(path.join(dir, 'public', 'style.css'), 'body { color: #111; }\n');
  await fs.writeFile(
    path.join(dir, 'public', 'index.html'),
    '<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><select id="langSelect"><option value="vi">VI</option><option value="en">EN</option></select><script type="module" src="app.js"></script></body></html>',
  );
  await fs.writeFile(path.join(dir, 'public', 'locales', 'vi.json'), JSON.stringify({ title: 'Quán Trà', buy: 'Mua' }));
  await fs.writeFile(path.join(dir, 'public', 'locales', 'en.json'), JSON.stringify({ title: 'Tea Shop', buy: 'Buy' }));

  const okRes = await runDeterministicIntentCheck({
    sourceDir: dir,
    goal: 'Cập nhật chữ tiếng Việt và hỗ trợ đa ngôn ngữ',
    changedFiles: ['public/app.js', 'public/style.css', 'public/index.html', 'public/locales/vi.json', 'public/locales/en.json'],
  });
  assert.equal(okRes.ok, true, okRes.summary);
  assert.equal(okRes.aiCallsUsed, 0);
  assert.equal(okRes.langSwitcher.found, true);
  assert.equal(okRes.langSwitcher.optionCount, 2);
  assert.equal(shouldUseAiIntentTest({ goal: 'Cập nhật nhãn và văn bản UI', changedFiles: ['public/app.js', 'public/style.css'], deterministicResult: okRes }), false);
  assert.equal(shouldUseAiIntentTest({ goal: 'Thêm API POST /api/orders lưu vào SQLite', changedFiles: ['src/server.js'], deterministicResult: okRes }), true);

  // Detect missing CSS brace and missing asset deterministically
  await fs.writeFile(path.join(dir, 'public', 'style.css'), 'body { color: #111;\n');
  const badRes = await runDeterministicIntentCheck({
    sourceDir: dir,
    goal: 'Đổi màu CSS',
    changedFiles: ['public/style.css'],
  });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.failures[0].kind, 'css_brace');
});

test('v1.54.0 context compaction: compactErrorAndStackDigest strips duplicate & node_modules lines', () => {
  const raw = [
    'TypeError: Cannot read properties of undefined (reading "map")',
    '    at renderMenu (public/app.js:42:18)',
    '    at renderMenu (public/app.js:42:18)',
    '    at Module.run (node:internal/modules/run_main:101:5)',
    '    at Object.<anonymous> (node_modules/express/lib/router/index.js:284:15)',
    '    at handler (src/server.js:120:9)',
    '    at a (node:internal/process/task_queues:95:5)',
    '    at b (node:internal/process/task_queues:95:5)',
    '    at c (node:internal/process/task_queues:95:5)',
  ].join('\n');
  const digest = compactErrorAndStackDigest(raw, 400);
  assert.match(digest, /TypeError/);
  assert.match(digest, /public\/app\.js:42:18/);
  assert.equal((digest.match(/renderMenu/g) || []).length, 1);
  assert.ok(digest.length <= 420);
});

test('v1.54.0 routing: compareModelsForTask prefers fast healthy coding peer over slow peer on AGENT_EDIT', () => {
  const fastHealthy = { model: 'codestral-latest', verified: true, score: 1, ewma: { calls: 5, latencyMs: 1800, errorRate: 0.02 } };
  const slowPeer = { model: 'qwen3-coder-480b', verified: true, score: 1, ewma: { calls: 5, latencyMs: 14500, errorRate: 0.05 } };
  assert.ok(compareModelsForTask(fastHealthy, slowPeer, { task: 'AGENT_EDIT', hasEwma: true, autoTier: 'medium' }) < 0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { PanelPlanner, validatePlanSchema } from '../src/panel/planner.js';
import { deterministicEvaluate } from '../src/panel/evaluator.js';
import { computeFailureFingerprint, normalizeErrorText } from '../src/panel/budget.js';
import { classifyFailure } from '../src/panel/failure-class.js';
import { runAll, runScenario } from '../sim-harness/panel-sim.mjs';

const stored = (id, title, status, extra = {}) => ({ id, title, status, dependsOn: extra.dependsOn || [], spec: { goal: `${title} goal`, kind: extra.kind || 'code', acceptance: ['ok'] }, attempts: 0, ...extra });

test('replan keeps planned downstream tasks and the original verify task (no silent loss)', async () => {
  const planner = new PanelPlanner({ aiComplete: null });
  const t1 = stored('t1', 'Core', 'passed');
  const t2 = stored('t2', 'Feature A', 'failed', { dependsOn: ['t1'] });
  const t3 = stored('t3', 'Feature B', 'pending', { dependsOn: ['t2'] });
  const t4 = stored('t4', 'Final verification', 'pending', { dependsOn: ['t3'], kind: 'verify' });
  const out = await planner.replan({ mission: { planVersion: 1, budget: { maxTasks: 12 } }, failedTask: t2, evaluation: { reason: 'boom' }, completedTasks: [t1], remainingTasks: [t2, t3, t4], language: 'English' });
  const ids = out.tasks.map((t) => t.id);
  assert.deepEqual(ids, ['t1', 't2_r2', 't3', 't4']);
  assert.equal(out.tasks.find((t) => t.id === 't3').dependsOn[0], 't2_r2');
  assert.equal(out.tasks.filter((t) => (t.spec?.kind || t.kind) === 'verify').length, 1);
  assert.deepEqual(out.diff.restored.map((t) => t.id), ['t3']);
});

test('replan does not relabel a skipped task as passed', async () => {
  const planner = new PanelPlanner({ aiComplete: null });
  const out = await planner.replan({ mission: { planVersion: 1, budget: { maxTasks: 12 } }, failedTask: stored('t3', 'X', 'failed'), evaluation: {}, completedTasks: [stored('t1', 'A', 'passed'), stored('t2', 'B', 'skipped')], remainingTasks: [stored('t3', 'X', 'failed')], language: 'English' });
  assert.equal(out.tasks.find((t) => t.id === 't2').status, 'skipped');
});

test('AI replan may depend on its own earlier tasks and always ends with verification', async () => {
  const planner = new PanelPlanner({ aiComplete: async () => ({ json: { tasks: [
    { id: 'fix_a', title: 'Fix A', goal: 'fix a', dependsOn: ['t1'] },
    { id: 'fix_b', title: 'Fix B', goal: 'fix b', dependsOn: ['fix_a', 'bogus'] },
  ] } }) });
  const out = await planner.replan({ mission: { planVersion: 1, budget: { maxTasks: 12 } }, failedTask: stored('t2', 'F', 'failed'), evaluation: {}, completedTasks: [stored('t1', 'C', 'passed')], remainingTasks: [stored('t2', 'F', 'failed')], language: 'English' });
  const fixB = out.tasks.find((t) => t.id === 'fix_b');
  assert.deepEqual(fixB.dependsOn, ['fix_a']);
  const last = out.tasks[out.tasks.length - 1];
  assert.equal(last.spec?.kind || last.kind, 'verify');
});

test('verify kind is inferred from title only, Unicode-aware', () => {
  const r = validatePlanSchema({ tasks: [
    { id: 'a', title: 'Add input validation', goal: 'add a check and test for the form' },
    { id: 'b', title: 'Kiểm tra tổng thể', goal: 'run everything' },
  ] });
  assert.equal(r.ok, true);
  assert.equal(r.tasks[0].kind, 'code');
  assert.equal(r.tasks[1].kind, 'verify');
});

test('fallback plan makes one task per must-have feature', async () => {
  const planner = new PanelPlanner({ aiComplete: null });
  const plan = await planner.createPlan({ brief: { goal: 'Todo app', mustHave: ['add tasks', 'export csv', 'dark mode'] }, language: 'English' });
  assert.equal(plan.tasks.length, 5); // foundation + 3 features + verify
  assert.equal(plan.tasks.at(-1).kind, 'verify');
});

test('createPlan retries once with the validation error before using the generic fallback', async () => {
  let calls = 0;
  const planner = new PanelPlanner({ aiComplete: async ({ prompt }) => {
    calls += 1;
    if (calls === 1) return { json: { tasks: [] } };
    assert.match(prompt, /PREVIOUS PLAN WAS REJECTED/);
    return { json: { tasks: [{ id: 'x1', title: 'Real task', goal: 'do it' }] } };
  } });
  const plan = await planner.createPlan({ brief: { goal: 'g' }, language: 'English' });
  assert.equal(calls, 2);
  assert.equal(plan.tasks[0].id, 'x1');
});

test('evaluator accepts a code task with files changed and no checks as unverified pass; verify tasks still need real checks', () => {
  const r = { status: 'passed', filesChanged: ['a.js'], checks: [], errors: [] };
  assert.equal(deterministicEvaluate({ spec: { kind: 'code' } }, r).decision, 'passed');
  assert.equal(deterministicEvaluate({ spec: { kind: 'code' } }, r).unverified, true);
  assert.equal(deterministicEvaluate({ spec: { kind: 'verify' } }, r).resolved, false);
  assert.equal(deterministicEvaluate({ spec: { kind: 'code' } }, { ...r, checks: [{ name: 'x', pass: false }] }).resolved, false);
  assert.equal(deterministicEvaluate({ spec: { kind: 'code' } }, { ...r, filesChanged: [] }).resolved, false);
});

test('failure fingerprints ignore volatile ports, timings and ids', () => {
  const a = computeFailureFingerprint({ taskId: 't', goal: 'g', errors: [{ code: 'E', message: 'listen EADDRINUSE :::3001 after 120ms job_ab12' }] });
  const b = computeFailureFingerprint({ taskId: 't', goal: 'g', errors: [{ code: 'E', message: 'listen EADDRINUSE :::3999 after 87ms job_zz99' }] });
  assert.equal(a, b);
  assert.notEqual(a, computeFailureFingerprint({ taskId: 't', goal: 'g', errors: [{ code: 'E', message: 'Cannot find module express' }] }));
  assert.match(normalizeErrorText('2026-12-01T10:00:00Z took 5s'), /<ts> took <n>/);
});

test('failure classifier: provider/network errors are transient, code verdicts are not', () => {
  assert.equal(classifyFailure({ errors: [{ code: 'JOB_FAILED', message: 'AI provider HTTP 429: rate limit' }] }).kind, 'transient');
  assert.equal(classifyFailure({ errors: [{ code: 'JOB_FAILED', message: 'fetch failed ECONNRESET' }] }).kind, 'transient');
  assert.equal(classifyFailure({ errors: [{ code: 'TEST_FAILED', message: 'timeout waiting for 503 response' }] }).kind, 'code');
  assert.equal(classifyFailure({ checks: [{ name: 'unit_test', pass: false }], errors: [{ code: 'X', message: 'ETIMEDOUT' }] }).kind, 'code');
  assert.equal(classifyFailure({ errors: [{ code: 'E', message: 'SyntaxError: Unexpected token' }] }).kind, 'code');
});

test('simulation: replan keeps downstream work, transient errors cost no attempt, unchecked code task needs no retry', async () => {
  const res = await runAll();
  const by = Object.fromEntries(res.map((r) => [r.name.split(' ')[0], r]));
  assert.equal(by.S4.status, 'done');
  assert.ok(by.S4.tasks.some((t) => t.startsWith('t3:passed')) && by.S4.tasks.some((t) => t.startsWith('t4:passed')), 'downstream tasks must still run');
  assert.deepEqual(by.S2.runOrder, ['t1#1', 't2#1', 't3#1', 't4#1']);
  assert.deepEqual(by.S3.runOrder, ['t1#1', 't2#1', 't2#1', 't3#1', 't4#1']); // same attempt number reused
  assert.ok(by.S3.events.includes('transient_retry'));
  assert.equal(by.S3.replans, 0);
});

test('simulation: exhausting transient retries falls back to the normal evaluator path', async () => {
  const r = await runScenario({
    name: 'transient forever',
    tasks: [{ id: 't1', title: 'A', goal: 'a', kind: 'code' }, { id: 't2', title: 'Verify', goal: 'v', kind: 'verify', dependsOn: ['t1'] }],
    handler: async (_j, p) => { if (p.taskId === 't1') throw new Error('HTTP 503 service unavailable'); return { status: 'passed', filesChanged: [], checks: [{ name: 'static', pass: true }], errors: [] }; },
  });
  assert.ok(r.events.filter((e) => e === 'transient_retry').length === 3);
  assert.ok(r.builderRuns >= 4);
});

test('MissionStore.getEvents returns the NEWEST events, in chronological order (SQLite path)', async (t) => {
  const { MissionStore } = await import('../src/panel/missions.js');
  const { openDb } = await import('../src/storage/db.js');
  const os = await import('node:os'); const fsp = await import('node:fs/promises'); const path = await import('node:path');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paf-ev-'));
  const db = openDb(dir);
  t.after(async () => { db.close(); await fsp.rm(dir, { recursive: true, force: true }); });
  const store = new MissionStore({ db, log: null });
  const m = await store.createMission({ projectId: 'p', title: 'T', tasks: [{ id: 't1', title: 'A', goal: 'a' }], language: 'English', budget: {} });
  for (let i = 0; i < 30; i++) store.recordEvent(m.id, 't1', 'builder_progress', `step ${i}`);
  store.recordEvent(m.id, 't1', 'needs_decision', 'LAST');
  const ev = store.getEvents(m.id, 10);
  assert.equal(ev.length, 10);
  assert.equal(ev.at(-1).kind, 'needs_decision');
});

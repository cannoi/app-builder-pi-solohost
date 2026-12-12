import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { openDb } from '../src/storage/db.js';
import { PanelService } from '../src/panel/service.js';

function stubJobs(handler) {
  const store = new Map();
  return {
    isBusy: () => false,
    enqueue: ({ type, projectId, payload }) => { const id = `j_${store.size + 1}`; const j = { id, project_id: projectId, type, status: 'queued', payload, events: [], result: null, error: null }; store.set(id, j); return j; },
    kick: async (job) => { const rec = store.get(job.id); rec.status = 'running'; try { rec.result = await handler(rec, rec.payload); rec.status = 'done'; } catch (e) { rec.status = 'failed'; rec.error = e.message; } },
    get: (id) => store.get(id) || null, list: () => [...store.values()], requestCancel() {},
  };
}

async function setup(t, { builder, evalJson }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-decloop-'));
  const db = openDb(dir);
  t.after(async () => { db.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const projects = { list: () => [{ id: 'p1', slug: 'p1', name: 'Demo', status: 'ready' }], get: (id) => (id === 'p1' ? { id: 'p1', slug: 'p1', name: 'Demo', status: 'ready' } : null), sourceDir: (s) => path.join(dir, s), readMetadata: async () => null };
  const ai = {
    status: () => ({ configured: true, primary: 'x', hub: { connections: [{ id: 'c', provider: 'x', status: 'VERIFIED', models: ['m'] }] } }),
    async complete({ task }) { if (task === 'PANEL_EVAL') return { json: evalJson, provider: 'x', model: 'm' }; return { text: 'ok', provider: 'x', model: 'm' }; },
  };
  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai, projects, jobs: stubJobs(builder) });
  svc.dispatcher.pollIntervalMs = 10;
  const m = await svc.createMission({ projectKey: 'p1', goal: 'Add dark mode', tasks: [{ id: 't1', title: 'Add dark mode', goal: 'Implement', risk: 'low', dependsOn: [], acceptance: ['works'] }] });
  await svc.dispatcher.approve(m.id, { expectedProjectKey: 'p1', autoRun: true, approvedByUser: true, planHash: m.planHash });
  const settle = async () => {
    for (let i = 0; i < 150; i++) { const cur = svc.store.getMission(m.id); if (['blocked', 'done', 'failed'].includes(cur.status)) return cur; await new Promise((r) => setTimeout(r, 20)); }
    return svc.store.getMission(m.id);
  };
  return { svc, m, settle };
}

test('technical failure never becomes a generic user question: auto-recovers, then stops with an evidence report', async (t) => {
  let calls = 0;
  const { svc, m, settle } = await setup(t, {
    builder: async () => { calls += 1; return { status: 'passed', filesChanged: [], checks: [], errors: [{ code: 'NO_CODE_CHANGE', message: 'Builder did not produce any source change' }] }; },
    evalJson: { decision: 'ask_user', reason: 'Retry is FORBIDDEN (hallucinated)', question: '', options: [] },
  });
  const cur = await settle();
  assert.ok(!cur.events.some((e) => e.kind === 'needs_decision'), 'must not ask the user about a technical failure');
  assert.ok(calls >= 2, 'must retry/replan automatically before stopping');
  assert.equal(cur.status, 'blocked');
  assert.ok(cur.events.some((e) => e.kind === 'budget_blocked'), 'stops with an evidence-based report');
  // answering / resuming cannot re-open an endless question loop
  for (let i = 0; i < 3; i++) await svc.dispatcher.runNextTask(m.id, { expectedProjectKey: 'p1', userAnswer: 'Làm đơn giản hơn', autoLoop: true }).catch(() => {});
  const after = await settle();
  assert.ok(!after.events.some((e) => e.kind === 'needs_decision'));
  const msgs = svc.memory.getMessages('p1', 20).filter((x) => /Cần bạn quyết định|needs your decision/i.test(x.content));
  assert.equal(msgs.length, 0);
});

test('a real Builder question is asked once and never repeated verbatim', async (t) => {
  const { svc, m, settle } = await setup(t, {
    builder: async () => ({ status: 'blocked', question: 'Dark mode: follow the system theme or a manual toggle?', options: ['Follow system', 'Manual toggle'], filesChanged: [], checks: [], errors: [] }),
    evalJson: { decision: 'ask_user', reason: 'needs preference', question: 'Dark mode: follow the system theme or a manual toggle?', options: ['Follow system', 'Manual toggle'] },
  });
  let cur = await settle();
  assert.equal(cur.events.filter((e) => e.kind === 'needs_decision').length, 1);
  for (let i = 0; i < 4; i++) {
    await svc.dispatcher.runNextTask(m.id, { expectedProjectKey: 'p1', userAnswer: 'Follow system', autoLoop: true }).catch(() => {});
    cur = await settle();
  }
  assert.ok(cur.events.filter((e) => e.kind === 'needs_decision').length <= 2, 'same question must not loop');
});

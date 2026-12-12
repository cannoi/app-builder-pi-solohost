#!/usr/bin/env node
/**
 * AI Panel planning / replanning / error-recovery simulation (no network, no real AI).
 * Drives the REAL PanelService + MissionStore + PanelDispatcher with a scripted Builder (fake JobQueue)
 * and prints how many Builder runs / AI calls / replans each failure scenario costs and what survives a replan.
 *   node sim-harness/panel-sim.mjs            -> human-readable report
 *   node sim-harness/panel-sim.mjs --json     -> machine-readable (used by tests)
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/storage/db.js';
import { PanelService } from '../src/panel/service.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
void ROOT;

function stubJobs(handler) {
  const store = new Map();
  const runs = [];
  return {
    runs,
    isBusy: () => false,
    enqueue: ({ type, projectId, payload }) => {
      const id = `j_${store.size + 1}`;
      const j = { id, project_id: projectId, type, status: 'queued', payload, events: [], result: null, error: null };
      store.set(id, j);
      return j;
    },
    kick: async (job) => {
      const rec = store.get(job.id);
      rec.status = 'running';
      runs.push({ taskId: rec.payload.taskId, attempt: rec.payload.attempt, hint: rec.payload.hint });
      try {
        rec.result = await handler(rec, rec.payload, runs.filter((r) => r.taskId === rec.payload.taskId).length);
        rec.status = 'done';
      } catch (err) {
        rec.status = 'failed';
        rec.error = err.message;
      }
    },
    get: (id) => store.get(id) || null,
    list: () => [...store.values()],
    requestCancel: () => {},
  };
}

const ok = (files = ['a.js']) => ({ status: 'passed', summary: 'ok', filesChanged: files, checks: [{ name: 'static', pass: true }, { name: 'unit_test', pass: true }], errors: [] });
const bad = (msg, code = 'TEST_FAILED') => ({ status: 'failed', summary: msg, filesChanged: ['a.js'], checks: [{ name: 'unit_test', pass: false }], errors: [{ code, message: msg }] });

export async function runScenario({ name, tasks, handler, aiEval = null, aiPlan = null, budget = {} }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panelsim-'));
  const db = openDb(dir);
  const projects = {
    list: () => [{ id: 'p1', slug: 'p1', name: 'Demo' }],
    get: (id) => (id === 'p1' ? { id: 'p1', slug: 'p1', name: 'Demo' } : null),
    sourceDir: (s) => path.join(dir, s),
    readMetadata: async () => null,
  };
  const jobs = stubJobs(handler);
  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai: { status: () => ({ configured: true, hub: {} }) }, projects, jobs, log: null });
  svc.dispatcher.pollIntervalMs = 5; svc.dispatcher.transientBackoffBaseMs = 20;
  let aiCalls = 0;
  svc.planner.aiComplete = aiPlan ? async (o) => { aiCalls++; return aiPlan(o); } : null;
  svc.evaluator.aiComplete = aiEval ? async (o) => { aiCalls++; return aiEval(o); } : null;
  const mission = await svc.createMission({ projectKey: 'p1', title: name, goal: name, tasks, budget, uiLocale: 'vi' });
  await svc.dispatcher.approve(mission.id, { autoRun: true, approvedByUser: true, planHash: mission.planHash });
  const t0 = Date.now();
  while (svc.dispatcher.isLoopActive(mission.id) && Date.now() - t0 < 20000) await new Promise((r) => setTimeout(r, 20));
  const final = svc.store.getMission(mission.id);
  const out = {
    name,
    status: final.status,
    planVersion: final.planVersion,
    replans: final.usage?.replans || 0,
    builderRuns: jobs.runs.length,
    aiCalls,
    tasks: final.tasks.map((t) => `${t.id}:${t.status}`),
    runOrder: jobs.runs.map((r) => `${r.taskId}#${r.attempt}`),
    events: final.events.map((e) => e.kind),
  };
  db.close();
  await fs.rm(dir, { recursive: true, force: true });
  return out;
}

const T = (id, title, extra = {}) => ({ id, title, goal: `${title} goal`, kind: extra.kind || 'code', dependsOn: extra.dependsOn || [], acceptance: ['works'], risk: 'low', ...extra });
const plan4 = () => [T('t1', 'Core server'), T('t2', 'Todo feature', { dependsOn: ['t1'] }), T('t3', 'Export feature', { dependsOn: ['t2'] }), T('t4', 'Final verification', { kind: 'verify', dependsOn: ['t3'] })];

export async function runAll() {
  const results = [];
  // S1: t2 keeps failing with volatile error text (port/time differ each run); no AI evaluator (deterministic fallback)
  results.push(await runScenario({
    name: 'S1 volatile-error loop',
    tasks: plan4(),
    handler: async (_j, p, n) => (p.taskId === "t2" && n < 4 ? bad(`listen EADDRINUSE :::${3000 + n * 7} at ${Date.now()}ms`) : ok()),
  }));
  // S2: code task passes but Builder reports no checks at all
  results.push(await runScenario({
    name: 'S2 passed-without-checks',
    tasks: plan4(),
    handler: async (_j, p) => (p.taskId === 't2' ? { status: 'passed', summary: 'done', filesChanged: ['x.js'], checks: [], errors: [] } : ok()),
  }));
  // S3: transient provider error (rate limit / network)
  results.push(await runScenario({
    name: 'S3 transient provider error',
    tasks: plan4(),
    handler: async (_j, p, n) => {
      if (p.taskId === 't2' && n < 2) throw new Error('AI provider HTTP 429: rate limit exceeded, retry later');
      return ok();
    },
  }));
  // S4: hard failure on t2 -> replan; later tasks (t3, t4) must survive
  results.push(await runScenario({
    name: 'S4 replan keeps downstream work',
    tasks: plan4(),
    handler: async (_j, p, n) => (p.taskId === 't2' && n <= 2 ? bad(`Assertion mismatch case ${n}: expected ${n} got 0`) : ok()),
  }));
  return results;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const res = await runAll();
  if (process.argv.includes('--json')) console.log(JSON.stringify(res, null, 2));
  else for (const r of res) {
    console.log(`\n== ${r.name}\n  mission=${r.status} planVersion=${r.planVersion} replans=${r.replans} builderRuns=${r.builderRuns} aiCalls=${r.aiCalls}`);
    console.log(`  runOrder: ${r.runOrder.join(' ')}\n  tasks: ${r.tasks.join(' ')}`);
  }
  process.exit(0);
}

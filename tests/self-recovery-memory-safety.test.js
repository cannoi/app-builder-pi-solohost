import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { openDb } from '../src/storage/db.js';
import { JobQueue } from '../src/jobs/queue.js';
import {
  DEFAULT_RETRY_DELAY_MS,
  classifyJobFailure,
} from '../src/jobs/retry-policy.js';
import {
  buildFunctionalMap,
  detectCheckpointConflict,
  filterResumableSteps,
  validateAdditiveFeatureSafety,
  appendProjectWorkLog,
  saveTaskState,
  readTaskState,
  prepareProjectIntelligence,
  recordVerifiedCheckpoint,
} from '../src/agent/project-intelligence.js';
import { buildProjectModel } from '../src/agent/project-model.js';

function createTempLogger() {
  return {
    info() {},
    warn() {},
    error() {},
    debug() {},
  };
}

function makeFakeProjects(baseDir, slug = 'sample-app') {
  const projectRoot = path.join(baseDir, slug);
  const srcDir = path.join(projectRoot, 'source');
  return {
    project: {
      id: 'proj-test-1',
      name: 'Sample App',
      slug,
      idea: 'Build a personal expense tracker with SQLite API and dashboard',
      status: 'BUILT',
    },
    projectRoot,
    srcDir,
    projectsApi: {
      sourceDir: (s) => path.join(baseDir, s, 'source'),
      projectDir: (p) => path.join(baseDir, typeof p === 'string' ? p : p.slug),
    },
  };
}

async function seedSampleProjectFiles(srcDir) {
  await fs.mkdir(path.join(srcDir, 'src'), { recursive: true });
  await fs.mkdir(path.join(srcDir, 'public'), { recursive: true });
  await fs.writeFile(path.join(srcDir, 'package.json'), JSON.stringify({
    name: 'sample-app',
    version: '1.0.0',
    type: 'module',
    scripts: { start: 'node src/server.js' },
    dependencies: { express: '^4.21.0' },
  }, null, 2));
  await fs.writeFile(path.join(srcDir, 'src', 'db.js'), `
export function initSchema(db) {
  db.exec(\`
    CREATE TABLE IF NOT EXISTS expenses (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      amount REAL NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );
  \`);
}
`);
  await fs.writeFile(path.join(srcDir, 'src', 'server.js'), `
import express from 'express';
import { initSchema } from './db.js';
const app = express();
app.use(express.json());
app.get('/health', (_req, res) => res.json({ status: 'ok' }));
app.get('/api/expenses', (_req, res) => res.json({ items: [] }));
app.post('/api/expenses', (req, res) => res.status(201).json({ ok: true }));
export default app;
`);
  await fs.writeFile(path.join(srcDir, 'public', 'index.html'), `<!doctype html>
<html><head><title>Sample App</title></head>
<body><h1>Expense Tracker</h1><div id="app"></div><script src="/app.js"></script></body></html>
`);
  await fs.writeFile(path.join(srcDir, 'public', 'app.js'), `
async function loadExpenses() {
  const res = await fetch('/api/expenses');
  return res.json();
}
loadExpenses();
`);
}

test('classifyJobFailure classifies recoverable vs non-recoverable, respects Retry-After > 5m, preserves freeOnly, and redacts secrets', () => {
  assert.equal(DEFAULT_RETRY_DELAY_MS, 60 * 1000);

  const rateLimited = classifyJobFailure({
    err: Object.assign(new Error('HTTP 429 rate limit with secret sk-or-v1-1234567890abcdef1234567890abcdef'), {
      status: 429,
      retryAfterMs: 7 * 60 * 1000,
    }),
    job: { payload: { freeOnly: true }, max_retries: 3 },
    retryCount: 0,
  });
  assert.equal(rateLimited.recoverable, true);
  assert.equal(rateLimited.shouldRetry, true);
  assert.equal(rateLimited.delayMs, 7 * 60 * 1000);
  assert.equal(rateLimited.freeOnly, true);
  assert.equal(rateLimited.rawReason.includes('sk-or-v1-1234567890'), false);

  const shortRateLimit = classifyJobFailure({
    err: Object.assign(new Error('503 Service Unavailable'), { status: 503, retryAfterMs: 15_000 }),
    retryCount: 0,
  });
  assert.equal(shortRateLimit.shouldRetry, true);
  assert.equal(shortRateLimit.delayMs, DEFAULT_RETRY_DELAY_MS);

  const badAuth = classifyJobFailure({
    err: Object.assign(new Error('HTTP 401 Invalid API key provided'), { status: 401, code: 'AI_AUTH' }),
    retryCount: 0,
  });
  assert.equal(badAuth.recoverable, false);
  assert.equal(badAuth.shouldRetry, false);
  assert.equal(badAuth.stopReason, 'auth_or_permission');

  const maxExceeded = classifyJobFailure({
    err: Object.assign(new Error('ETIMEDOUT network timeout'), { code: 'ETIMEDOUT' }),
    retryCount: 3,
    job: { max_retries: 3 },
  });
  assert.equal(maxExceeded.recoverable, true);
  assert.equal(maxExceeded.shouldRetry, false);
  assert.equal(maxExceeded.stopReason, 'max_retries_exceeded');
});

test('JobQueue WAITING_RETRY survives SQLite restart, prevents duplicates, and handles retry-now / pause', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-retry-queue-'));
  t.after(async () => { await fs.rm(tmpDir, { recursive: true, force: true }); });
  const log = createTempLogger();

  // First process lifecycle: enqueue -> recoverable 429 -> WAITING_RETRY
  const db1 = openDb(tmpDir);
  const transitions = [];
  const q1 = new JobQueue({
    db: db1,
    log,
    cfg: { jobs: { retryDelayMs: 60_000, maxAutoRetries: 3 } },
    onRetryStateChange: async (job, phase) => transitions.push({ id: job.id, phase, retryCount: job.retry_count }),
  });

  let execCount = 0;
  q1.on('improve', async () => {
    execCount += 1;
    if (execCount === 1) {
      const err = new Error('HTTP 429 upstream rate limit reached');
      err.status = 429;
      err.code = 'AI_RATE_LIMIT';
      throw err;
    }
    return { status: 'done', feedback: 'Completed on retry' };
  });

  const job = q1.enqueue({
    type: 'improve',
    projectId: 'proj-1',
    payload: { projectId: 'proj-1', feedback: 'Add CSV export', freeOnly: true, checkpointStep: 'apply_patch' },
  });

  await q1.kick(job);
  const afterFail = q1.get(job.id);
  assert.equal(afterFail.status, 'WAITING_RETRY');
  assert.equal(afterFail.stage, 'waiting_retry');
  assert.equal(afterFail.retry_count, 1);
  assert.ok(Date.parse(afterFail.retry_at) > Date.now());
  assert.equal(afterFail.retry_meta?.freeOnly, true);
  assert.equal(afterFail.retry_meta?.checkpointStep, 'apply_patch');
  assert.equal(transitions[0]?.phase, 'waiting_retry');

  // Duplicate check while WAITING_RETRY
  const waiting = q1.waitingRetryJob('proj-1');
  assert.equal(waiting?.id, job.id);
  const runningIncl = q1.runningJob('proj-1', { includeWaitingRetry: true });
  assert.equal(runningIncl?.id, job.id);

  // Also test findActiveCreateJob includes WAITING_RETRY
  const cJob = q1.enqueue({
    type: 'create_app',
    payload: { idea: 'Build a family inventory manager app' },
  });
  db1.run("UPDATE jobs SET status='WAITING_RETRY', retry_at=? WHERE id=?", new Date(Date.now() + 60_000).toISOString(), cJob.id);
  assert.equal(q1.findActiveCreateJob('Build a family inventory manager app')?.id, cJob.id);

  db1.close();

  // Simulated server restart: fresh DB handle & fresh JobQueue instance
  const db2 = openDb(tmpDir);
  const q2 = new JobQueue({ db: db2, log, cfg: { jobs: { retryDelayMs: 60_000, maxAutoRetries: 3 } } });
  let resumedExecCount = 0;
  q2.on('improve', async () => {
    resumedExecCount += 1;
    return { status: 'done', feedback: 'Resumed after restart' };
  });

  q2.resumeInterrupted();
  const stillWaiting = q2.get(job.id);
  // WAITING_RETRY must NOT be wiped to failed on restart
  assert.equal(stillWaiting.status, 'WAITING_RETRY');

  // Move retry_at into the past -> recoverScheduledRetries executes cleanly once
  db2.run('UPDATE jobs SET retry_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), job.id);
  await q2.recoverScheduledRetries();
  // Wait briefly for detached kick promise to finish
  for (let i = 0; i < 30; i++) {
    if (q2.get(job.id)?.status === 'done') break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(resumedExecCount, 1);
  assert.equal(q2.get(job.id)?.status, 'done');

  // Pause & retryNow semantics
  const job2 = q2.enqueue({ type: 'improve', projectId: 'proj-2', payload: { feedback: 'Add filter' } });
  db2.run("UPDATE jobs SET status='WAITING_RETRY', stage='waiting_retry', retry_at=?, retry_count=1 WHERE id=?", new Date(Date.now() + 300_000).toISOString(), job2.id);
  const paused = q2.pauseRetry(job2.id);
  assert.equal(paused.status, 'paused');

  // Put job2 back into WAITING_RETRY and invoke retryNow twice concurrently -> atomic claim prevents duplicate execution
  db2.run("UPDATE jobs SET status='WAITING_RETRY', stage='waiting_retry', retry_at=? WHERE id=?", new Date(Date.now() + 300_000).toISOString(), job2.id);
  const [r1, r2] = await Promise.all([
    Promise.resolve(q2.retryNow(job2.id)),
    Promise.resolve(q2.retryNow(job2.id)),
  ]);
  assert.equal(r1?.status, 'queued');
  assert.equal(r2?.status, 'queued');
  for (let i = 0; i < 30; i++) {
    if (q2.get(job2.id)?.status === 'done') break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(resumedExecCount, 2);
  db2.close();
});

test('openDb safely migrates legacy jobs table lacking retry columns', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-legacy-db-'));
  t.after(async () => { await fs.rm(tmpDir, { recursive: true, force: true }); });
  const dbPath = path.join(tmpDir, 'factory.db');

  // Create old schema without retry_* columns
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT UNIQUE NOT NULL, idea TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE jobs (id TEXT PRIMARY KEY, project_id TEXT, type TEXT NOT NULL, status TEXT NOT NULL, stage TEXT, payload TEXT, result TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO jobs VALUES ('j-old', NULL, 'create_app', 'done', 'done', '{}', '{}', NULL, '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z');
  `);
  legacy.close();

  const migrated = openDb(tmpDir);
  const cols = migrated.all('PRAGMA table_info(jobs)').map((c) => c.name);
  assert.ok(cols.includes('retry_at'));
  assert.ok(cols.includes('retry_count'));
  assert.ok(cols.includes('max_retries'));
  assert.ok(cols.includes('retry_reason'));
  assert.ok(cols.includes('retry_meta'));
  const oldRow = migrated.get('SELECT * FROM jobs WHERE id = ?', 'j-old');
  assert.equal(oldRow?.status, 'done');
  migrated.close();
});

test('ProjectIntelligence: cold/warm/incremental benchmark, Functional Map, Feature Safety guard, and Checkpoint conflict detection', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-intel-'));
  t.after(async () => { await fs.rm(tmpDir, { recursive: true, force: true }); });

  const { project, projectRoot, srcDir, projectsApi } = makeFakeProjects(tmpDir);
  await seedSampleProjectFiles(srcDir);

  // 1) Cold scan builds Functional Map + Project Model + Memory
  const cold = await prepareProjectIntelligence({
    project,
    projects: projectsApi,
    query: 'Add recurring bills table',
  });
  assert.ok(cold.functionalMap);
  assert.ok(cold.functionalMap.invariants.protectedRoutes.includes('GET /api/expenses'));
  assert.ok(cold.functionalMap.invariants.protectedRoutes.includes('POST /api/expenses'));
  assert.ok(cold.functionalMap.invariants.protectedTables.includes('expenses'));
  assert.equal(cold.metrics.cacheHit, false);

  // 2) Warm hit skips re-parsing files completely
  const warm = await prepareProjectIntelligence({
    project,
    projects: projectsApi,
    query: 'Add recurring bills table',
  });
  assert.equal(warm.metrics.cacheHit, true);
  assert.equal(warm.metrics.filesReanalyzed, 0);
  assert.ok(warm.metrics.filesSkippedByCache >= 4);

  // 3) Single-file edit triggers incremental delta only for modified file
  await fs.writeFile(path.join(srcDir, 'public', 'app.js'), `
async function loadExpenses() {
  const res = await fetch('/api/expenses');
  return res.json();
}
function filterExpenses(list, q) { return list.filter(x => x.title.includes(q)); }
loadExpenses();
`);
  const deltaRun = await prepareProjectIntelligence({
    project,
    projects: projectsApi,
    query: 'Filter expenses in UI',
    targetFiles: ['public/app.js'],
  });
  assert.equal(deltaRun.metrics.incremental, true);
  assert.equal(deltaRun.metrics.filesReanalyzed, 1);
  assert.ok(deltaRun.metrics.filesSkippedByCache >= 3);

  // 4) Record checkpoint with SHA-256 hashes & test skipping completed step on resume
  const cpState = await recordVerifiedCheckpoint({
    project,
    projects: projectsApi,
    stepId: 'step-1',
    stepTitle: 'Add filter UI',
    filesChanged: ['public/app.js'],
    testEvidence: ['smoke:pass'],
    nextStep: 'step-2',
    status: 'done',
    action: 'improve',
    summary: 'Added search filter UI and verified API calls',
  });
  assert.ok(cpState.completedSteps.includes('step-1'));
  assert.ok(cpState.fileHashes['public/app.js']);

  const resumePlan = await filterResumableSteps(
    [{ id: 'step-1', title: 'Add filter UI' }, { id: 'step-2', title: 'Add CSV export' }],
    await readTaskState(projectRoot),
    srcDir,
  );
  assert.equal(resumePlan.skippedSteps.length, 1);
  assert.equal(resumePlan.skippedSteps[0].stepId, 'step-1');
  assert.equal(resumePlan.remainingSteps.length, 1);
  assert.equal(resumePlan.remainingSteps[0].stepId, 'step-2');
  assert.equal(resumePlan.conflict.hasConflict, false);

  // 5) Manual edit to disk after checkpoint -> detectCheckpointConflict catches drift
  await fs.appendFile(path.join(srcDir, 'public', 'app.js'), '\n// manual user tweak\n');
  const afterDrift = await filterResumableSteps(
    [{ id: 'step-1', title: 'Add filter UI' }, { id: 'step-2', title: 'Add CSV export' }],
    await readTaskState(projectRoot),
    srcDir,
  );
  assert.equal(afterDrift.conflict.hasConflict, true);
  assert.equal(afterDrift.conflict.conflictingFiles[0].path, 'public/app.js');
  // Conflict invalidates blindly skipping step-1
  assert.equal(afterDrift.remainingSteps.length, 2);

  // 6) Feature Safety Guard: detect accidental removal of route or DB table
  const beforeMap = cold.functionalMap;
  // Simulate regression where POST /api/expenses & categories table disappeared
  await fs.writeFile(path.join(srcDir, 'src', 'server.js'), `
import express from 'express';
const app = express();
app.get('/health', (_req, res) => res.json({ status: 'ok' }));
app.get('/api/expenses', (_req, res) => res.json({ items: [] }));
`);
  await fs.writeFile(path.join(srcDir, 'src', 'db.js'), `
export function initSchema(db) {
  db.exec('CREATE TABLE IF NOT EXISTS expenses (id TEXT PRIMARY KEY);');
}
`);
  const brokenModel = await buildProjectModel(srcDir, { force: true });
  const safetyBad = validateAdditiveFeatureSafety({
    beforeMap,
    afterModel: brokenModel,
    requestText: 'Add a print button to the dashboard',
    changedFiles: ['src/server.js', 'src/db.js'],
  });
  assert.equal(safetyBad.ok, false);
  assert.ok(safetyBad.regressions.some((r) => r.kind === 'route_removed' && r.target === 'POST /api/expenses'));
  assert.ok(safetyBad.regressions.some((r) => r.kind === 'db_table_removed' && r.target === 'categories'));

  // Explicit additive route + table works cleanly
  const safetyExplicitDelete = validateAdditiveFeatureSafety({
    beforeMap,
    afterModel: brokenModel,
    requestText: 'Remove POST /api/expenses and drop categories table',
  });
  assert.equal(safetyExplicitDelete.ok, true);

  // 7) Work log & secret redaction in task-state
  await appendProjectWorkLog(projectRoot, {
    action: 'improve',
    status: 'done',
    summary: 'Tested safety with Bearer secret-token-value-123456',
    filesChanged: ['src/server.js'],
  });
  const mdLog = await fs.readFile(path.join(projectRoot, 'metadata', 'work-log.md'), 'utf8');
  assert.equal(mdLog.includes('secret-token-value'), false);

  await saveTaskState(projectRoot, { error: 'Authorization: Bearer my-super-secret-jwt-token-xyz' });
  const savedTask = await readTaskState(projectRoot);
  assert.equal(String(savedTask.error || '').includes('my-super-secret-jwt-token'), false);
});

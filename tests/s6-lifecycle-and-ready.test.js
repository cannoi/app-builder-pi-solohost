import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import http from 'node:http';
import { openDb } from '../src/storage/db.js';
import { JobQueue } from '../src/jobs/queue.js';
import { checkSystemReadiness, handleFatalException } from '../src/runtime/lifecycle.js';

function startTestServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

test('S6: handleFatalException ignores benign network teardown and triggers graceful shutdown + exit(1) on real fatal error', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 's6-fatal-'));
  const db = openDb(dir);
  const queue = new JobQueue({ db });
  const logs = [];
  const log = {
    warn: (m, meta) => logs.push({ level: 'warn', m, meta }),
    error: (m, meta) => logs.push({ level: 'error', m, meta }),
    info: (m, meta) => logs.push({ level: 'info', m, meta }),
  };

  try {
    const state = { degraded: false };
    let exits = [];
    let shutdownCalls = 0;

    // 1) Benign write EOF / ECONNRESET must NOT degrade or exit
    await handleFatalException({
      err: new Error('write EOF'),
      log,
      jobs: queue,
      state,
      shutdownFn: async () => { shutdownCalls += 1; },
      exitFn: (code) => exits.push(code),
    });
    assert.equal(state.degraded, false);
    assert.equal(shutdownCalls, 0);
    assert.equal(exits.length, 0);

    // 2) Active running job gets paused safely and exit(1) is called on real fatal uncaughtException
    const job = queue.enqueue({ type: 'improve', payload: { projectId: 'p1' } });
    db.run("UPDATE jobs SET status='running', stage='editing', last_progress_at=?, updated_at=? WHERE id=?",
      new Date().toISOString(), new Date().toISOString(), job.id);
    queue.active.add(job.id);

    await handleFatalException({
      err: new ReferenceError('somethingTotallyBroken is not defined'),
      log,
      jobs: queue,
      state,
      shutdownFn: async () => { shutdownCalls += 1; },
      exitFn: (code) => exits.push(code),
      timeoutMs: 50,
    });

    assert.equal(state.degraded, true);
    assert.equal(shutdownCalls, 1);
    assert.deepEqual(exits, [1]);
    assert.equal(queue.get(job.id).status, 'paused');
  } finally {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('S6: checkSystemReadiness and /ready return 200 when healthy and 503 when degraded, DB unwritable, or stalled', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 's6-ready-'));
  const db = openDb(dir);
  const queue = new JobQueue({ db });
  const state = { degraded: false };

  const { server, port } = await startTestServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    const r = checkSystemReadiness({ db, jobs: queue, state });
    res.writeHead(r.ready ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(r));
  });

  try {
    // Healthy -> 200
    const r1 = await fetch(`http://127.0.0.1:${port}/ready`);
    assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.equal(j1.ready, true);
    assert.equal(j1.dbWritable, true);

    // Stalled job exceeding deadline -> 503
    const jStalled = queue.enqueue({ type: 'improve', payload: { projectId: 'p-stall' } });
    const oldIso = new Date(Date.now() - 10 * 60_000).toISOString();
    db.run("UPDATE jobs SET status='running', stage='editing', last_progress_at=?, updated_at=? WHERE id=?", oldIso, oldIso, jStalled.id);
    const r2 = await fetch(`http://127.0.0.1:${port}/ready`);
    assert.equal(r2.status, 503);
    const j2 = await r2.json();
    assert.equal(j2.ready, false);
    assert.ok(j2.reasons.includes('stalled_jobs_detected'));

    // Reap stalled job -> back to 200
    queue.reapStalledJobs({ nowMs: Date.now() });
    const r3 = await fetch(`http://127.0.0.1:${port}/ready`);
    assert.equal(r3.status, 200);

    // Degraded process state -> 503 on /ready while /health stays 200
    state.degraded = true;
    const r4 = await fetch(`http://127.0.0.1:${port}/ready`);
    assert.equal(r4.status, 503);
    const h = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(h.status, 200);

    // Closed DB -> DB writeability check fails -> 503
    state.degraded = false;
    db.close();
    const r5 = checkSystemReadiness({ db, jobs: queue, state });
    assert.equal(r5.ready, false);
    assert.ok(r5.reasons.includes('db_not_writable'));
  } finally {
    server.close();
    try { db.close(); } catch {}
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('S6: Windows start script has single-instance Mutex lock and bounded 3-crash restart guard', async () => {
  const ps1 = await fs.readFile(path.resolve('start window.ps1'), 'utf8');
  assert.match(ps1, /System\.Threading\.Mutex/i);
  assert.match(ps1, /WaitOne\s*\(/i);
  assert.match(ps1, /maxCrashes\s*=\s*3|3.*10\s*min/i);
  assert.match(ps1, /ReleaseMutex/i);
});

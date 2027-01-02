import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { openDb } from '../src/storage/db.js';
import { JobQueue } from '../src/jobs/queue.js';
import { createLogger } from '../src/utils/logger.js';
import { applyEdits } from '../src/agent/apply-edit.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('S3: hung handler with no progress transitions to paused and frees slot', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 's3-stall-'));
  const db = openDb(dir);
  const log = createLogger('info');
  const queue = new JobQueue({ db, log });
  let sawAbort = false;

  try {
    queue.on('hung_task', async (_job, ctx) => {
      await new Promise((resolve) => {
        ctx.signal.addEventListener('abort', () => {
          sawAbort = true;
          resolve();
        }, { once: true });
      });
      return { ok: true };
    });

    const job = queue.enqueue({ type: 'hung_task', projectId: 'proj-stall-1' });
    const kickPromise = queue.kick(job);
    await sleep(40);

    // Simulate keepalive heartbeat (updated_at changes) without updating last_progress_at
    const oldProgress = new Date(Date.now() - 5000).toISOString();
    db.run('UPDATE jobs SET last_progress_at=?, updated_at=? WHERE id=?', oldProgress, new Date().toISOString(), job.id);

    const reaped = queue.reapStalledJobs({
      nowMs: Date.now(),
      stageDeadlines: { defaultMs: 100 },
    });
    await kickPromise;

    assert.equal(reaped.length, 1);
    assert.equal(sawAbort, true, 'Stalled handler should receive AbortSignal');
    const saved = queue.get(job.id);
    assert.equal(saved.status, 'paused');
    assert.equal(queue.isBusy('proj-stall-1'), false, 'Slot must be freed after pause');
  } finally {
    queue.stopRetryScheduler();
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('S3: long streaming turn that emits progress is NOT aborted when elapsed < deadline from last_progress_at', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 's3-stream-'));
  const db = openDb(dir);
  const log = createLogger('info');
  const queue = new JobQueue({ db, log });

  try {
    queue.on('stream_task', async (job, ctx) => {
      // Simulate job created earlier, but active streaming keeps touching progress
      db.run('UPDATE jobs SET created_at=? WHERE id=?', new Date(Date.now() - 600_000).toISOString(), job.id);
      ctx.touchProgress('streaming', 'chunk 1');
      await sleep(30);
      const reaped = queue.reapStalledJobs({
        nowMs: Date.now(),
        stageDeadlines: { defaultMs: 500, streaming: 500 },
      });
      assert.equal(reaped.length, 0, 'Active streaming job with fresh last_progress_at must NOT be reaped');
      return { ok: true };
    });

    const job = queue.enqueue({ type: 'stream_task', projectId: 'proj-stream-1' });
    await queue.kick(job);
    const saved = queue.get(job.id);
    assert.equal(saved.status, 'done');
  } finally {
    queue.stopRetryScheduler();
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('S3: stale generation handler refuses to overwrite files via applyEdits after pause/new run', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 's3-gen-'));
  const srcDir = path.join(dir, 'src');
  await fs.mkdir(srcDir, { recursive: true });
  const targetFile = path.join(srcDir, 'app.js');
  await fs.writeFile(targetFile, 'console.log("v1");\n', 'utf8');

  const db = openDb(dir);
  const log = createLogger('info');
  const queue = new JobQueue({ db, log });
  let staleWriteErr = null;
  let capturedWriteFn = null;

  try {
    queue.on('stubborn_task', async () => {
      const { getUsageContext } = await import('../src/ai/usage-context.js');
      const ctxSnap = { ...getUsageContext() };
      capturedWriteFn = async () => {
        const { runWithUsageContext } = await import('../src/ai/usage-context.js');
        return runWithUsageContext(ctxSnap, () =>
          applyEdits(srcDir, [{ path: 'app.js', content: 'console.log("STALE_OVERWRITE");\n' }]),
        );
      };
      // Wait without listening to signal (simulating an uncooperative handler)
      await sleep(120);
      return { ok: true };
    });

    const job = queue.enqueue({ type: 'stubborn_task', projectId: 'proj-gen-1' });
    const kickP = queue.kick(job);
    await sleep(30);

    // Pause the job (invalidates active generation token)
    queue.pauseRetry(job.id, 'Paused due to stall');

    // Now the old handler tries to write anyway using its stale generationToken
    try {
      await capturedWriteFn();
    } catch (e) {
      staleWriteErr = e;
    }
    await kickP.catch(() => {});

    assert.ok(staleWriteErr, 'Stale generation write must throw');
    assert.equal(staleWriteErr.code, 'STALE_GENERATION');
    const disk = await fs.readFile(targetFile, 'utf8');
    assert.equal(disk, 'console.log("v1");\n', 'File on disk must remain intact');
  } finally {
    queue.stopRetryScheduler();
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

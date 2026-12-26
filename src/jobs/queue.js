import { uuid } from '../utils/ids.js';

export class JobQueue {
  constructor({ db, log, history = null, onInterrupt = null }) {
    this.db = db;
    this.log = log;
    this.history = history;
    /** Optional async/sync (projectId, jobType, reason) => void for pause-session hooks */
    this.onInterrupt = typeof onInterrupt === 'function' ? onInterrupt : null;
    this.handlers = new Map();
    this.active = new Set();
    /** jobId -> AbortController. requestCancel() aborts it so in-flight fetch/child processes stop at once. */
    this.controllers = new Map();
  }

  on(type, handler) {
    this.handlers.set(type, handler);
  }

  enqueue({ type, projectId = null, payload = {} }) {
    const id = uuid();
    const now = new Date().toISOString();
    this.db.run(
      `INSERT INTO jobs(id,project_id,type,status,stage,payload,result,error,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      id, projectId, type, 'queued', 'queued', JSON.stringify(payload), null, null, now, now,
    );
    this.emit(id, 'queued', 'queued', 'Job started.');
    return this.get(id);
  }

  get(id) {
    const job = this.db.get('SELECT * FROM jobs WHERE id = ?', id);
    if (!job) return null;
    job.payload = safe(job.payload, {});
    job.result = safe(job.result, null);
    job.events = this.db.all(
      'SELECT stage,status,message,created_at FROM job_events WHERE job_id = ? ORDER BY id ASC',
      id,
    );
    return job;
  }

  list({ projectId, limit = 30 } = {}) {
    if (projectId) {
      return this.db.all(
        'SELECT id,project_id,type,status,stage,error,created_at,updated_at FROM jobs WHERE project_id = ? ORDER BY created_at DESC LIMIT ?',
        projectId, limit,
      );
    }
    return this.db.all(
      'SELECT id,project_id,type,status,stage,error,created_at,updated_at FROM jobs ORDER BY created_at DESC LIMIT ?',
      limit,
    );
  }

  findActiveCreateJob(idea) {
    const norm = String(idea || '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (!norm || norm.length < 8) return null;
    const rows = this.db.all(
      "SELECT id, project_id, type, status, stage, payload, created_at FROM jobs WHERE type = 'create_app' AND status IN ('queued','running') ORDER BY created_at DESC LIMIT 20",
    );
    for (const row of rows) {
      const payload = safe(row.payload, {});
      const rowIdea = String(payload?.idea || '').toLowerCase().replace(/\s+/g, ' ').trim();
      if (rowIdea && rowIdea === norm) return { ...row, payload };
    }
    return null;
  }

  emit(jobId, stage, status, message) {
    this.db.run(
      'INSERT INTO job_events(job_id,stage,status,message,created_at) VALUES(?,?,?,?,?)',
      jobId, stage, status, message, new Date().toISOString(),
    );
    // Event status "done" means a step finished. The job stays running until
    // finish()/fail()/requestCancel(). Otherwise Publish disappears from chat
    // as soon as the first validate step emits "done".
    const current = this.db.get('SELECT status FROM jobs WHERE id = ?', jobId);
    const terminal = current && ['done', 'failed', 'cancelled', 'paused'].includes(current.status);
    if (!terminal) {
      const nextStatus = status === 'queued' ? 'queued' : 'running';
      this.db.run(
        'UPDATE jobs SET stage=?, status=?, updated_at=? WHERE id=?',
        stage, nextStatus, new Date().toISOString(), jobId,
      );
    }
  }

  latestJob(projectId = null) {
    return projectId
      ? this.db.get('SELECT id,project_id,type,status,stage,error,created_at,updated_at FROM jobs WHERE project_id = ? ORDER BY created_at DESC LIMIT 1', projectId)
      : this.db.get('SELECT id,project_id,type,status,stage,error,created_at,updated_at FROM jobs ORDER BY created_at DESC LIMIT 1');
  }

  runningJob(projectId = null) {
    const rows = this.db.all(
      projectId
        ? "SELECT id,project_id,type,status,stage,error,created_at,updated_at FROM jobs WHERE project_id = ? AND status IN ('queued','running') ORDER BY created_at DESC LIMIT 1"
        : "SELECT id,project_id,type,status,stage,error,created_at,updated_at FROM jobs WHERE status IN ('queued','running') ORDER BY created_at DESC LIMIT 1"
      , ...(projectId ? [projectId] : [])
    );
    return rows[0] || null;
  }

  /** Max concurrent jobs per project (unified parallel). Default 2; legacy effectively 1 via dispatcher. */
  maxParallelFor(projectId = null) {
    const n = Number(process.env.AGENT_MAX_PARALLEL || process.env.JOB_MAX_PARALLEL || 2);
    return Number.isFinite(n) && n >= 1 ? Math.min(4, Math.floor(n)) : 2;
  }

  /** Count non-stale active/queued jobs for a project in this process + DB heartbeats. */
  countActiveForProject(projectId = null) {
    const staleMs = Number(process.env.JOB_STALE_MS || 180000);
    const orphanQueuedMs = Number(process.env.JOB_QUEUED_STALE_MS || 20000);
    const now = Date.now();
    const counted = new Set();
    for (const id of this.active) {
      const job = this.db.get('SELECT project_id, created_at FROM jobs WHERE id = ?', id);
      if (!job) continue;
      const match = !projectId ? !job.project_id : job.project_id === projectId;
      if (match) counted.add(id);
    }
    const rows = projectId
      ? this.db.all("SELECT id,status,created_at,updated_at FROM jobs WHERE project_id = ? AND status IN ('queued','running')", projectId)
      : this.db.all("SELECT id,status,created_at,updated_at FROM jobs WHERE project_id IS NULL AND status IN ('queued','running')");
    for (const row of rows || []) {
      if (counted.has(row.id)) continue;
      if (this.active.has?.(row.id)) { counted.add(row.id); continue; }
      const beat = Date.parse(row.updated_at || row.created_at || '') || 0;
      const maxAge = row.status === 'queued' ? Math.min(staleMs, orphanQueuedMs) : staleMs;
      if (now - beat <= maxAge) counted.add(row.id);
    }
    return counted.size;
  }

  /** True when project has no free parallel slot. */
  isAtParallelCapacity(projectId = null) {
    return this.countActiveForProject(projectId) >= this.maxParallelFor(projectId);
  }

  /**
   * Busy = a job of THIS scope is genuinely progressing. Orphaned rows (no heartbeat for JOB_STALE_MS and not
   * running in this process) are ignored, and the project-less scope (General workspace) only looks at project-less jobs.
   * When AGENT_PARALLEL=1 (default under unified), "busy" means at capacity, not "any job running".
   */
  isBusy(projectId = null) {
    if (projectId) return this.isProjectBusy(projectId);
    const staleMs = Number(process.env.JOB_STALE_MS || 180000);
    const orphanQueuedMs = Number(process.env.JOB_QUEUED_STALE_MS || 20000);
    const now = Date.now();
    for (const id of this.active) {
      const job = this.db.get('SELECT project_id FROM jobs WHERE id = ?', id);
      if (job || this.active.size > 0) return true;
    }
    const rows = this.db.all("SELECT id,status,created_at,updated_at FROM jobs WHERE status IN ('queued','running')");
    for (const row of rows || []) {
      if (this.active.has?.(row.id)) return true;
      const beat = Date.parse(row.updated_at || row.created_at || '') || 0;
      const maxAge = row.status === 'queued' ? Math.min(staleMs, orphanQueuedMs) : staleMs;
      if (now - beat <= maxAge) return true;
    }
    return false;
  }

  /** Scoped, heartbeat-aware busy check used by the Panel dispatcher (ignores orphaned rows). */
  isProjectBusy(projectId = null) {
    const parallel = String(process.env.AGENT_PARALLEL || '1').toLowerCase() !== '0';
    if (parallel) return this.isAtParallelCapacity(projectId);
    return Boolean(this.activeSummary(projectId));
  }

  activeSummary(projectId = null) {
    const staleMs = Number(process.env.JOB_STALE_MS || 180000);
    const orphanQueuedMs = Number(process.env.JOB_QUEUED_STALE_MS || 20000);
    const now = Date.now();
    for (const id of this.active) {
      const job = this.db.get('SELECT type, project_id, created_at FROM jobs WHERE id = ?', id);
      if (!projectId ? !job?.project_id : job?.project_id === projectId) {
        return { id, type: job?.type || 'job', ageMs: now - (Date.parse(job?.created_at || new Date().toISOString()) || now) };
      }
    }
    const rows = projectId
      ? this.db.all("SELECT id,type,status,created_at,updated_at FROM jobs WHERE project_id = ? AND status IN ('queued','running')", projectId)
      : this.db.all("SELECT id,type,status,created_at,updated_at FROM jobs WHERE project_id IS NULL AND status IN ('queued','running')");
    for (const row of rows || []) {
      if (this.active.has?.(row.id)) continue;
      const beat = Date.parse(row.updated_at || row.created_at || '') || 0;
      const maxAge = row.status === 'queued' ? Math.min(staleMs, orphanQueuedMs) : staleMs;
      if (now - beat > maxAge) continue; // orphaned: no heartbeat or never kicked
      return { id: row.id, type: row.type, status: row.status, ageMs: now - (Date.parse(row.created_at || '') || now) };
    }
    return null;
  }

  attachProject(jobId, projectId) {
    if (!jobId || !projectId) return;
    this.db.run('UPDATE jobs SET project_id=?, updated_at=? WHERE id=?', projectId, new Date().toISOString(), jobId);
  }

  finish(jobId, result) {
    this.db.run(
      'UPDATE jobs SET status=?, stage=?, result=?, updated_at=? WHERE id=?',
      'done', 'done', JSON.stringify(result || {}), new Date().toISOString(), jobId,
    );
    this.emit(jobId, 'done', 'done', 'Job finished.');
  }

  fail(jobId, error, result = null) {
    this.db.run(
      result !== null
        ? 'UPDATE jobs SET status=?, stage=?, error=?, result=?, updated_at=? WHERE id=?'
        : 'UPDATE jobs SET status=?, stage=?, error=?, updated_at=? WHERE id=?',
      ...(result !== null
        ? ['failed', 'failed', String(error).slice(0, 2000), JSON.stringify(result), new Date().toISOString(), jobId]
        : ['failed', 'failed', String(error).slice(0, 2000), new Date().toISOString(), jobId]),
    );
    this.emit(jobId, 'failed', 'failed', String(error).slice(0, 1800));
  }

  /**
   * Mark a job as cancelled from the user's perspective. The underlying async work
   * (a Docker build, a GitHub push) may already be running and cannot be killed
   * mid-flight safely, so this does not abort the OS process — it flags the job so
   * the UI can stop waiting on it and the user can start a new action immediately.
   */
  requestCancel(jobId) {
    const job = this.get(jobId);
    if (!job) return null;
    if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') return job;
    this.db.run('UPDATE jobs SET status=?, updated_at=? WHERE id=?', 'cancelled', new Date().toISOString(), jobId);
    this.emit(jobId, job.stage || 'running', 'failed', 'Cancelled by user. Saved progress can be resumed when available.');
    // v1.25: abort in-flight work (AI fetch, child processes) and release the busy slot immediately, so a cancelled
    // or paused job can never leave a zombie in `active` that keeps isProjectBusy() true.
    try { this.controllers.get(jobId)?.abort(Object.assign(new Error('Job cancelled'), { name: 'AbortError', code: 'JOB_CANCELLED' })); } catch { /* already aborted */ }
    this.active.delete(jobId);
    // Persist upgrade session as paused so ▶ Continue Upgrade still appears after Stop.
    try {
      const projectId = job.project_id || job.payload?.projectId || null;
      const type = String(job.type || '');
      if (projectId && (type.startsWith('upgrade_') || type === 'improve' || type === 'repair')) {
        this.onInterrupt?.(projectId, type, 'Cancelled by user. Resume to continue from the saved step.');
      }
    } catch { /* non-fatal */ }
    return this.get(jobId);
  }

  resumeInterrupted() {
    const rows = this.db.all(`SELECT id, type, project_id, payload FROM jobs WHERE status IN ('queued','running')`);
    for (const row of rows) {
      const type = String(row.type || '');
      let payload = {};
      try { payload = typeof row.payload === 'string' ? JSON.parse(row.payload || '{}') : (row.payload || {}); } catch { payload = {}; }
      const projectId = row.project_id || payload.projectId || null;
      if (type.startsWith('upgrade_')) {
        this.db.run('UPDATE jobs SET status=?, error=?, updated_at=? WHERE id=?', 'paused', 'Upgrade interrupted by application restart. The saved Upgrade session can be resumed.', new Date().toISOString(), row.id);
        this.emit(row.id, 'paused', 'done', 'Upgrade paused safely after restart. Continue Upgrade to resume from the saved session.');
        try { if (projectId) this.onInterrupt?.(projectId, type, 'Upgrade interrupted by application restart. Continue Upgrade to resume.'); } catch {}
      } else if (type === 'improve' || type === 'repair' || type === 'continue_build') {
        // Soft-fail: keep last payload in error so the UI can offer re-run, and pause any session metadata.
        this.db.run('UPDATE jobs SET status=?, error=?, updated_at=? WHERE id=?', 'paused', 'Interrupted by application restart. Open the project and continue the last action (Improve / Repair / Continue build).', new Date().toISOString(), row.id);
        this.emit(row.id, 'paused', 'done', 'Work paused after restart. You can continue from the last saved step.');
        try { if (projectId) this.onInterrupt?.(projectId, type, 'Interrupted by application restart.'); } catch {}
      } else {
        this.fail(row.id, 'Interrupted by application restart. Re-run the action.');
      }
    }
    return rows.length;
  }

  async kick(job) {
    if (this.active.has(job.id)) return;
    const handler = this.handlers.get(job.type);
    if (!handler) {
      this.fail(job.id, `No handler for job type ${job.type}`);
      return;
    }
    this.active.add(job.id);
    const controller = new AbortController();
    this.controllers.set(job.id, controller);
    this.emit(job.id, job.stage || 'running', 'running', 'Working…');
    // Long Publish/Upgrade jobs may spend minutes waiting on GitHub Actions. Keep
    // the persisted owner alive so refresh/reconnect can always recover the same job
    // instead of treating a quiet job as lost or starting a duplicate.
    const heartbeat = setInterval(() => {
      const current = this.db.get('SELECT status FROM jobs WHERE id = ?', job.id);
      if (current && ['queued', 'running'].includes(current.status)) {
        this.db.run('UPDATE jobs SET updated_at=? WHERE id=?', new Date().toISOString(), job.id);
      }
    }, 5000);
    heartbeat.unref?.();
    try {
      const result = await handler(job, {
        emit: (stage, status, message) => this.emit(job.id, stage, status, message),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return; // cancelled while running: requestCancel already recorded the final state
      if (result && (result.failed === true || (result.discarded === true && String(result.status || '').toLowerCase() === 'failed'))) {
        const failReason = String(result.discardReason || result.error || result.message || result.brief || result.code || 'Job failed.');
        this.fail(job.id, failReason, result);
        if (this.history && (job.payload?.projectId || result.projectId)) {
          Promise.resolve(this.history({ ...job, result, error: failReason }, 'failed')).catch(() => {});
        }
      } else {
        this.finish(job.id, result);
        if (this.history && job.payload?.projectId) Promise.resolve(this.history({ ...job, result }, 'done')).catch(() => {});
      }
    } catch (err) {
      if (controller.signal.aborted) return; // abort-triggered rejection is not a failure
      this.log.error('Job failed', { job: job.id, error: err.message });
      this.fail(job.id, err.message);
      if (this.history && job.payload?.projectId) Promise.resolve(this.history({ ...job, error: err.message }, 'failed')).catch(() => {});
    } finally {
      clearInterval(heartbeat);
      this.controllers.delete(job.id);
      this.active.delete(job.id);
    }
  }
}

function safe(s, fallback) {
  try { return s ? JSON.parse(s) : fallback; } catch { return fallback; }
}

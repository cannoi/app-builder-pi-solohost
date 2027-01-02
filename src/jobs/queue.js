import { uuid } from '../utils/ids.js';
import {
  classifyJobFailure,
  getDefaultRetryDelayMs,
  getMaxRetries,
  sanitizeReasonText,
} from './retry-policy.js';
import { agentLifecycleHooks } from '../agent/lifecycle-hooks.js';
import { runWithUsageContext } from '../ai/usage-context.js';
import { JobTokenBudgetStore } from '../ai/job-token-budget.js';
import { buildFaultRecord } from './fault.js';

export class JobQueue {
  constructor({ db, log, cfg = null, history = null, onInterrupt = null, onRetryStateChange = null }) {
    this.db = db;
    this.log = log;
    this.cfg = cfg;
    this.jobTokenBudgetStore = db?.raw ? new JobTokenBudgetStore({ db }) : null;
    const withoutGenGuard = (fn) => (typeof fn === 'function'
      ? (...args) => runWithUsageContext({ assertGeneration: null }, () => fn(...args))
      : null);
    this.history = withoutGenGuard(history);
    /** Optional async/sync (projectId, jobType, reason) => void for pause-session hooks */
    this.onInterrupt = withoutGenGuard(onInterrupt);
    /** Optional async/sync (job, phase) => void for syncing TASK_STATE.json / project memory */
    this.onRetryStateChange = withoutGenGuard(onRetryStateChange);
    this.handlers = new Map();
    this.active = new Set();
    this.retryInFlight = new Set();
    this.projectMutations = new Set();
    /** jobId -> AbortController. requestCancel() aborts it so in-flight fetch/child processes stop at once. */
    this.controllers = new Map();
    this._schedulerTimer = null;
    this._nextDueTimer = null;
  }

  on(type, handler) {
    this.handlers.set(type, handler);
  }

  findByIdempotencyKey(key, { type = null, projectId = null } = {}) {
    const k = String(key || '').trim();
    if (!k) return null;
    try {
      const clauses = ['idempotency_key = ?'];
      const params = [k];
      if (type) { clauses.push('type = ?'); params.push(String(type)); }
      if (projectId) { clauses.push('project_id = ?'); params.push(String(projectId)); }
      const row = this.db.get(
        `SELECT id FROM jobs WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT 1`,
        ...params,
      );
      return row?.id ? this.get(row.id) : null;
    } catch {
      return null;
    }
  }

  enqueue({ type, projectId = null, payload = {}, maxRetries = null, idempotencyKey = null }) {
    const lockedProjectId = projectId || payload?.projectId || null;
    if (lockedProjectId && this.projectMutations.has(String(lockedProjectId))) {
      throw Object.assign(new Error('Project files are being restored. Retry after the rollback completes.'), {
        code: 'PROJECT_MUTATION_IN_PROGRESS',
        statusCode: 409,
      });
    }
    const idemKey = String(idempotencyKey ?? payload?.idempotencyKey ?? '').trim().slice(0, 160) || null;
    if (idemKey) {
      const existing = this.findByIdempotencyKey(idemKey, { type, projectId });
      if (existing) {
        return { ...existing, deduplicated: true };
      }
    }
    const id = uuid();
    const now = new Date().toISOString();
    const maxR = Math.max(1, Number(maxRetries || payload?.maxRetries || getMaxRetries(this.cfg)));
    const storedPayload = idemKey ? { ...(payload || {}), idempotencyKey: idemKey } : payload;
    this.db.run(
      `INSERT INTO jobs(id,project_id,type,status,stage,payload,result,error,retry_at,retry_count,max_retries,retry_reason,retry_meta,idempotency_key,created_at,updated_at,last_progress_at,run_generation)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, projectId, type, 'queued', 'queued', JSON.stringify(storedPayload), null, null, null, 0, maxR, null, null, idemKey, now, now, now, 0,
    );
    this.emit(id, 'queued', 'queued', 'Job started.');
    return { ...this.get(id), deduplicated: false };
  }

  get(id) {
    const job = this.db.get('SELECT * FROM jobs WHERE id = ?', id);
    if (!job) return null;
    job.payload = safe(job.payload, {});
    job.result = safe(job.result, null);
    job.retry_meta = safe(job.retry_meta, null);
    job.retry_count = Number(job.retry_count || 0);
    job.max_retries = Number(job.max_retries || getMaxRetries(this.cfg));
    job.events = this.db.all(
      'SELECT stage,status,message,meta,created_at FROM job_events WHERE job_id = ? ORDER BY id ASC',
      id,
    ).map((ev) => {
      const parsedMeta = safe(ev.meta, null);
      return {
        stage: ev.stage,
        status: ev.status,
        message: ev.message,
        created_at: ev.created_at,
        ...(parsedMeta ? { meta: parsedMeta } : {}),
        ...(parsedMeta?.fault ? { fault: parsedMeta.fault } : {}),
      };
    });
    return job;
  }

  list({ projectId, limit = 30 } = {}) {
    if (projectId) {
      return this.db.all(
        'SELECT id,project_id,type,status,stage,error,retry_at,retry_count,max_retries,retry_reason,created_at,updated_at FROM jobs WHERE project_id = ? ORDER BY created_at DESC LIMIT ?',
        projectId, limit,
      );
    }
    return this.db.all(
      'SELECT id,project_id,type,status,stage,error,retry_at,retry_count,max_retries,retry_reason,created_at,updated_at FROM jobs ORDER BY created_at DESC LIMIT ?',
      limit,
    );
  }

  findActiveCreateJob(idea) {
    const norm = String(idea || '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (!norm || norm.length < 8) return null;
    const rows = this.db.all(
      "SELECT id, project_id, type, status, stage, payload, retry_at, retry_count, max_retries, retry_reason, created_at FROM jobs WHERE type = 'create_app' AND status IN ('queued','running','cancelling','WAITING_RETRY') ORDER BY created_at DESC LIMIT 20",
    );
    for (const row of rows) {
      const payload = safe(row.payload, {});
      const rowIdea = String(payload?.idea || '').toLowerCase().replace(/\s+/g, ' ').trim();
      if (rowIdea && rowIdea === norm) return { ...row, payload };
    }
    return null;
  }

  emit(jobId, stage, status, message, meta = null) {
    const metaJson = meta && typeof meta === 'object' ? JSON.stringify(meta) : null;
    const now = new Date().toISOString();
    this.db.run(
      'INSERT INTO job_events(job_id,stage,status,message,meta,created_at) VALUES(?,?,?,?,?,?)',
      jobId, stage, status, message, metaJson, now,
    );
    const current = this.db.get('SELECT status FROM jobs WHERE id = ?', jobId);
    // Event status "done" means a step finished, not the whole job; only terminal/locked job statuses lock updates.
    const lockedStatuses = new Set(['done', 'failed', 'cancelled', 'cancelling', 'paused', 'WAITING_RETRY']);
    const terminal = current && lockedStatuses.has(current.status);
    if (!terminal) {
      const nextStatus = status === 'queued' ? 'queued' : 'running';
      this.db.run(
        'UPDATE jobs SET stage=?, status=?, updated_at=?, last_progress_at=? WHERE id=?',
        stage, nextStatus, now, now, jobId,
      );
    }
  }

  touchProgress(jobId, stage = null, _message = '', expectedGeneration = null) {
    if (!jobId) return false;
    const row = this.db.get('SELECT status, stage, run_generation FROM jobs WHERE id = ?', jobId);
    if (!row || !['queued', 'running'].includes(row.status)) return false;
    if (expectedGeneration != null && Number(row.run_generation || 0) !== Number(expectedGeneration)) return false;
    const now = new Date().toISOString();
    const nextStage = stage && typeof stage === 'string' ? stage : row.stage;
    this.db.run(
      'UPDATE jobs SET stage=?, last_progress_at=?, updated_at=? WHERE id=? AND status IN (\'queued\',\'running\')',
      nextStage, now, now, jobId,
    );
    return true;
  }

  isGenerationActive(jobId, generationToken) {
    if (!jobId) return true;
    const row = this.db.get('SELECT status, run_generation FROM jobs WHERE id = ?', jobId);
    if (!row) return false;
    if (!['queued', 'running'].includes(row.status)) return false;
    if (generationToken == null) return true;
    return Number(row.run_generation || 0) === Number(generationToken);
  }

  assertGeneration(jobId, generationToken) {
    if (!this.isGenerationActive(jobId, generationToken)) {
      throw Object.assign(
        new Error(`Stale job generation (${generationToken}) rejected for job ${jobId}`),
        { code: 'STALE_GENERATION', origin: 'builder' },
      );
    }
    return true;
  }

  stageDeadlineMs(stage = '', overrides = null) {
    if (overrides && typeof overrides === 'object') {
      const s = String(stage || '').toLowerCase();
      if (Number.isFinite(Number(overrides[s])) && Number(overrides[s]) > 0) return Number(overrides[s]);
      if (Number.isFinite(Number(overrides.defaultMs)) && Number(overrides.defaultMs) > 0) return Number(overrides.defaultMs);
    }
    const baseMs = Number(process.env.JOB_STALL_MS || 0);
    if (Number.isFinite(baseMs) && baseMs > 0) return baseMs;
    const s = String(stage || '').toLowerCase();
    if (s === 'queued') return Number(process.env.JOB_QUEUED_STALL_MS || 60_000);
    if (/ai|stream|plan|code|edit|repair|architect|analy/.test(s)) return Number(process.env.JOB_STALL_AI_MS || 240_000);
    if (/install|build|test|verify|preview/.test(s)) return Number(process.env.JOB_STALL_BUILD_MS || 300_000);
    return 180_000;
  }

  reapStalledJobs({ nowMs = Date.now(), stageDeadlines = null } = {}) {
    const rows = this.db.all(
      "SELECT id, type, stage, status, project_id, payload, last_progress_at, updated_at, created_at, run_generation FROM jobs WHERE status = 'running'",
    );
    const reaped = [];
    for (const row of rows || []) {
      const progressIso = row.last_progress_at || row.created_at;
      const progressMs = Date.parse(progressIso || '') || 0;
      if (!progressMs) continue;
      const deadline = this.stageDeadlineMs(row.stage, stageDeadlines);
      const elapsed = nowMs - progressMs;
      if (elapsed <= deadline) continue;
      const nowIso = new Date(nowMs).toISOString();
      const reason = `Job stalled in stage "${row.stage || 'running'}" with no progress for ${Math.round(elapsed / 1000)}s. Paused safely with checkpoint preserved.`;
      const res = this.db.run(
        "UPDATE jobs SET status='paused', stage='paused', retry_at=NULL, error=?, run_generation=COALESCE(run_generation,0)+1, updated_at=? WHERE id=? AND status='running'",
        reason,
        nowIso,
        row.id,
      );
      if (!res || Number(res.changes || 0) !== 1) continue;
      const fault = buildFaultRecord({
        origin: 'builder',
        code: 'JOB_STALLED',
        status: 'DETECTED',
        evidence: reason,
        action: 'paused_preserve_checkpoint',
        attempts: 0,
        verifyResult: 'PAUSED_SLOT_FREED',
      });
      this.emit(row.id, 'paused', 'done', reason, { fault });
      try {
        this.controllers.get(row.id)?.abort(Object.assign(new Error(reason), { name: 'AbortError', code: 'JOB_STALLED', origin: 'builder' }));
      } catch { /* already aborted */ }
      this.active.delete(row.id);
      this.retryInFlight.delete(row.id);
      try {
        let payload = {};
        try { payload = typeof row.payload === 'string' ? JSON.parse(row.payload || '{}') : (row.payload || {}); } catch { payload = {}; }
        const projectId = row.project_id || payload.projectId || null;
        if (projectId) this.onInterrupt?.(projectId, row.type, reason);
      } catch { /* non-fatal */ }
      const paused = this.get(row.id);
      if (paused && this.onRetryStateChange) {
        Promise.resolve(this.onRetryStateChange(paused, 'paused')).catch(() => {});
      }
      reaped.push(paused || { id: row.id, status: 'paused', elapsedMs: elapsed, deadlineMs: deadline });
    }
    return reaped;
  }

  countStalledJobs({ nowMs = Date.now(), stageDeadlines = null } = {}) {
    const rows = this.db.all(
      "SELECT id, stage, last_progress_at, created_at FROM jobs WHERE status = 'running'",
    );
    let stalled = 0;
    for (const row of rows || []) {
      const progressIso = row.last_progress_at || row.created_at;
      const progressMs = Date.parse(progressIso || '') || 0;
      if (!progressMs) continue;
      const deadline = this.stageDeadlineMs(row.stage, stageDeadlines);
      if ((nowMs - progressMs) > deadline) stalled += 1;
    }
    return stalled;
  }

  pauseAllActive(reason = 'Paused safely before server restart.') {
    const rows = this.db.all("SELECT id FROM jobs WHERE status IN ('queued','running')");
    const paused = [];
    for (const row of rows || []) {
      const p = this.pauseRetry(row.id, reason);
      if (p) paused.push(p);
    }
    return paused;
  }

  latestJob(projectId = null) {
    return projectId
      ? this.db.get('SELECT id,project_id,type,status,stage,error,retry_at,retry_count,max_retries,retry_reason,created_at,updated_at FROM jobs WHERE project_id = ? ORDER BY created_at DESC LIMIT 1', projectId)
      : this.db.get('SELECT id,project_id,type,status,stage,error,retry_at,retry_count,max_retries,retry_reason,created_at,updated_at FROM jobs ORDER BY created_at DESC LIMIT 1');
  }

  waitingRetryJob(projectId = null) {
    const rows = this.db.all(
      projectId
        ? "SELECT id,project_id,type,status,stage,error,retry_at,retry_count,max_retries,retry_reason,retry_meta,created_at,updated_at FROM jobs WHERE project_id = ? AND status = 'WAITING_RETRY' ORDER BY updated_at DESC LIMIT 1"
        : "SELECT id,project_id,type,status,stage,error,retry_at,retry_count,max_retries,retry_reason,retry_meta,created_at,updated_at FROM jobs WHERE status = 'WAITING_RETRY' ORDER BY updated_at DESC LIMIT 1",
      ...(projectId ? [projectId] : []),
    );
    if (!rows[0]) return null;
    return { ...rows[0], retry_meta: safe(rows[0].retry_meta, null) };
  }

  runningJob(projectId = null, { includeWaitingRetry = false } = {}) {
    const statuses = includeWaitingRetry ? "('queued','running','cancelling','WAITING_RETRY')" : "('queued','running','cancelling')";
    const rows = this.db.all(
      projectId
        ? `SELECT id,project_id,type,status,stage,error,retry_at,retry_count,max_retries,retry_reason,created_at,updated_at FROM jobs WHERE project_id = ? AND status IN ${statuses} ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'cancelling' THEN 1 WHEN 'queued' THEN 2 ELSE 3 END, created_at DESC LIMIT 1`
        : `SELECT id,project_id,type,status,stage,error,retry_at,retry_count,max_retries,retry_reason,created_at,updated_at FROM jobs WHERE status IN ${statuses} ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'cancelling' THEN 1 WHEN 'queued' THEN 2 ELSE 3 END, created_at DESC LIMIT 1`,
      ...(projectId ? [projectId] : []),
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
      ? this.db.all("SELECT id,status,created_at,updated_at FROM jobs WHERE project_id = ? AND status IN ('queued','running','cancelling')", projectId)
      : this.db.all("SELECT id,status,created_at,updated_at FROM jobs WHERE project_id IS NULL AND status IN ('queued','running','cancelling')");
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

  isBusy(projectId = null) {
    if (projectId) return this.isProjectBusy(projectId);
    const staleMs = Number(process.env.JOB_STALE_MS || 180000);
    const orphanQueuedMs = Number(process.env.JOB_QUEUED_STALE_MS || 20000);
    const now = Date.now();
    for (const id of this.active) {
      const job = this.db.get('SELECT project_id FROM jobs WHERE id = ?', id);
      if (job || this.active.size > 0) return true;
    }
    const rows = this.db.all("SELECT id,status,created_at,updated_at FROM jobs WHERE status IN ('queued','running','cancelling')");
    for (const row of rows || []) {
      if (this.active.has?.(row.id)) return true;
      const beat = Date.parse(row.updated_at || row.created_at || '') || 0;
      const maxAge = row.status === 'queued' ? Math.min(staleMs, orphanQueuedMs) : staleMs;
      if (now - beat <= maxAge) return true;
    }
    return false;
  }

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
      ? this.db.all("SELECT id,type,status,created_at,updated_at FROM jobs WHERE project_id = ? AND status IN ('queued','running','cancelling')", projectId)
      : this.db.all("SELECT id,type,status,created_at,updated_at FROM jobs WHERE project_id IS NULL AND status IN ('queued','running','cancelling')");
    for (const row of rows || []) {
      if (this.active.has?.(row.id)) continue;
      const beat = Date.parse(row.updated_at || row.created_at || '') || 0;
      const maxAge = row.status === 'queued' ? Math.min(staleMs, orphanQueuedMs) : staleMs;
      if (now - beat > maxAge) continue;
      return { id: row.id, type: row.type, status: row.status, ageMs: now - (Date.parse(row.created_at || '') || now) };
    }
    return null;
  }

  attachProject(jobId, projectId) {
    if (!jobId || !projectId) return;
    this.db.run('UPDATE jobs SET project_id=?, updated_at=? WHERE id=?', projectId, new Date().toISOString(), jobId);
  }

  updatePayload(jobId, patch = {}) {
    if (!jobId || !patch || typeof patch !== 'object') return null;
    const job = this.get(jobId);
    if (!job) return null;
    const merged = { ...(job.payload || {}), ...patch };
    this.db.run('UPDATE jobs SET payload=?, updated_at=? WHERE id=?', JSON.stringify(merged), new Date().toISOString(), jobId);
    return this.get(jobId);
  }

  finish(jobId, result) {
    this.db.run(
      'UPDATE jobs SET status=?, stage=?, retry_at=NULL, updated_at=?, result=? WHERE id=?',
      'done', 'done', new Date().toISOString(), JSON.stringify(result || {}), jobId,
    );
    this.emit(jobId, 'done', 'done', 'Job finished.');
    const finishedJob = this.get(jobId);
    if (finishedJob && this.onRetryStateChange) {
      Promise.resolve(this.onRetryStateChange(finishedJob, 'done')).catch(() => {});
    }
    if (finishedJob && (finishedJob.retry_count > 0 || finishedJob.payload?.resumedFromRetry || finishedJob.payload?.resumedAfterInterrupt)) {
      agentLifecycleHooks.emit('recovery:complete', {
        mode: 'job_retry',
        jobId,
        type: finishedJob.type,
        projectId: finishedJob.project_id || null,
        ok: true,
        retryCount: finishedJob.retry_count || 0,
      }).catch(() => {});
    }
  }

  fail(jobId, error, result = null, faultMeta = null) {
    const safeErr = sanitizeReasonText(error, 1900) || 'Job failed.';
    this.db.run(
      result !== null
        ? 'UPDATE jobs SET status=?, stage=?, retry_at=NULL, error=?, result=?, updated_at=? WHERE id=?'
        : 'UPDATE jobs SET status=?, stage=?, retry_at=NULL, error=?, updated_at=? WHERE id=?',
      ...(result !== null
        ? ['failed', 'failed', safeErr, JSON.stringify(result), new Date().toISOString(), jobId]
        : ['failed', 'failed', safeErr, new Date().toISOString(), jobId]),
    );
    this.emit(jobId, 'failed', 'failed', safeErr.slice(0, 1800), faultMeta ? { fault: faultMeta } : null);
    const failedJob = this.get(jobId);
    if (failedJob && this.onRetryStateChange) {
      Promise.resolve(this.onRetryStateChange(failedJob, 'failed')).catch(() => {});
    }
    if (failedJob && (failedJob.retry_count > 0 || failedJob.payload?.resumedFromRetry || failedJob.payload?.resumedAfterInterrupt)) {
      agentLifecycleHooks.emit('recovery:complete', {
        mode: 'job_retry',
        jobId,
        type: failedJob.type,
        projectId: failedJob.project_id || null,
        ok: false,
        error: safeErr.slice(0, 240),
        retryCount: failedJob.retry_count || 0,
      }).catch(() => {});
    }
  }

  /**
   * Transition a recoverable failed job into durable `WAITING_RETRY` state.
   * Persists `retry_at` in SQLite so countdown & resume survive process restarts.
   */
  scheduleRetry(jobId, { decision = null, err = null, result = null, delayMs = null, nowMs = Date.now() } = {}) {
    const job = this.get(jobId);
    if (!job) return null;
    const prevMeta = job.retry_meta && typeof job.retry_meta === 'object' ? job.retry_meta : {};
    const nextRetryCount = Number(job.retry_count || 0) + 1;
    const maxRetries = Math.max(1, Number(decision?.maxRetries || job.max_retries || getMaxRetries(this.cfg)));
    const waitMs = Math.max(50, Number(delayMs ?? decision?.delayMs ?? getDefaultRetryDelayMs(this.cfg)));
    const retryAt = new Date(nowMs + waitMs).toISOString();
    const firstFailedAt = prevMeta.firstFailedAt || new Date(nowMs).toISOString();
    const reason = decision?.plainReason || sanitizeReasonText(err?.message || result?.error || result?.brief || 'Temporary issue. Automatic retry scheduled.', 400);
    const savedFiles = Array.isArray(result?.fileWrites)
      ? result.fileWrites
      : (Array.isArray(result?.filesChanged) ? result.filesChanged : (Array.isArray(prevMeta.fileWrites) ? prevMeta.fileWrites : []));
    const recoveryState = decision?.recoveryState || (savedFiles.length ? 'PARTIAL_CHECKPOINT' : 'RETRY_SCHEDULED');
    const checkpointId = result?.checkpointId || prevMeta.checkpointId || `cp_${jobId}_${nextRetryCount}`;
    const meta = {
      ...prevMeta,
      firstFailedAt,
      lastAttemptAt: new Date(nowMs).toISOString(),
      code: decision?.code || String(err?.code || result?.providerCode || 'RECOVERABLE_ERROR'),
      errorCategory: decision?.errorCategory || prevMeta.errorCategory || null,
      recoveryState,
      strategy: decision?.strategy || (nextRetryCount === 1 ? 'retry_same_model' : (nextRetryCount === 2 ? 'switch_compatible_model_if_allowed' : 'final_safe_recovery')),
      checkpointId,
      baselineDigest: result?.baselineDigest || prevMeta.baselineDigest || null,
      currentDiff: typeof result?.currentDiff === 'string' ? result.currentDiff.slice(0, 16_000) : (prevMeta.currentDiff || null),
      fileWrites: savedFiles.slice(0, 100),
      completedToolCalls: Array.isArray(result?.completedToolCalls) ? result.completedToolCalls.slice(0, 100) : (prevMeta.completedToolCalls || []),
      pendingToolCalls: Array.isArray(result?.pendingToolCalls) ? result.pendingToolCalls.slice(0, 50) : (prevMeta.pendingToolCalls || []),
      provider: result?.provider || err?.provider || prevMeta.provider || null,
      model: result?.model || err?.model || prevMeta.model || null,
      tokenUsage: result?.tokenUsage || result?.tokensUsed || prevMeta.tokenUsage || 0,
      lastErrorClass: decision?.errorCategory || decision?.code || prevMeta.lastErrorClass || null,
      scheduleLadderMs: decision?.scheduleLadderMs || [60_000, 180_000, 600_000],
      rawReason: sanitizeReasonText(decision?.rawReason || err?.message || result?.error || '', 400),
      providerRetryAfterMs: Number(decision?.providerRetryAfterMs || 0),
      delayMs: waitMs,
      freeOnly: Boolean(decision?.freeOnly || prevMeta.freeOnly || job.payload?.freeOnly),
      checkpointStep: result?.checkpointStep || prevMeta.checkpointStep || job.payload?.checkpointStep || (job.stage && job.stage !== 'queued' ? job.stage : null) || null,
      origin: decision?.origin || prevMeta.origin || 'builder',
      fault: decision?.fault || prevMeta.fault || null,
      projectId: job.project_id || job.payload?.projectId || result?.projectId || null,
      autoResumeOnRestart: true,
    };
    const mergedResult = result && typeof result === 'object'
      ? { ...result, waitingRetry: true, recoveryState, checkpointId, retryAt, retryCount: nextRetryCount, maxRetries, savedFiles: meta.fileWrites, ...(meta.fault ? { fault: meta.fault } : {}) }
      : (job.result && typeof job.result === 'object'
        ? { ...job.result, waitingRetry: true, recoveryState, checkpointId, retryAt, retryCount: nextRetryCount, maxRetries, savedFiles: meta.fileWrites, ...(meta.fault ? { fault: meta.fault } : {}) }
        : { waitingRetry: true, recoveryState, checkpointId, retryAt, retryCount: nextRetryCount, maxRetries, savedFiles: meta.fileWrites, ...(meta.fault ? { fault: meta.fault } : {}) });

    this.db.run(
      `UPDATE jobs
       SET status=?, stage=?, error=?, result=?, retry_at=?, retry_count=?, max_retries=?, retry_reason=?, retry_meta=?, updated_at=?
       WHERE id=?`,
      'WAITING_RETRY',
      'waiting_retry',
      reason.slice(0, 1900),
      JSON.stringify(mergedResult),
      retryAt,
      nextRetryCount,
      maxRetries,
      reason.slice(0, 600),
      JSON.stringify(meta),
      new Date(nowMs).toISOString(),
      jobId,
    );

    const mins = Math.max(1, Math.round(waitMs / 60000));
    const waitLabel = waitMs < 60000 ? `${Math.max(1, Math.ceil(waitMs / 1000))}s` : `${mins}m`;
    this.emit(
      jobId,
      'waiting_retry',
      'paused',
      `${reason} Auto-retry ${nextRetryCount}/${maxRetries} scheduled in ${waitLabel} (${retryAt}).`,
      meta.fault ? { fault: meta.fault } : null,
    );

    const updated = this.get(jobId);
    try {
      const projectId = updated?.project_id || updated?.payload?.projectId || null;
      if (projectId) {
        this.onInterrupt?.(projectId, updated.type, `Waiting auto-retry (${nextRetryCount}/${maxRetries}): ${reason}`);
      }
      if (this.onRetryStateChange && updated) {
        Promise.resolve(this.onRetryStateChange(updated, 'waiting_retry')).catch(() => {});
      }
    } catch { /* non-fatal */ }

    this.#armNextDueTimer();
    return updated;
  }

  pauseRetry(jobId, reason = 'Paused by user. Saved checkpoint is preserved.') {
    const job = this.get(jobId);
    if (!job) return null;
    if (['done', 'failed', 'cancelled'].includes(job.status)) return job;
    const safeReason = sanitizeReasonText(reason, 400);
    const now = new Date().toISOString();
    this.db.run(
      'UPDATE jobs SET status=?, stage=?, retry_at=NULL, error=?, run_generation=COALESCE(run_generation,0)+1, updated_at=? WHERE id=?',
      'paused', 'paused', safeReason, now, jobId,
    );
    this.emit(jobId, 'paused', 'done', safeReason);
    try {
      this.controllers.get(jobId)?.abort(Object.assign(new Error('Job paused by user'), { name: 'AbortError', code: 'JOB_PAUSED' }));
    } catch { /* already aborted */ }
    this.active.delete(jobId);
    this.retryInFlight.delete(jobId);
    try {
      const projectId = job.project_id || job.payload?.projectId || null;
      if (projectId) this.onInterrupt?.(projectId, job.type, safeReason);
    } catch { /* non-fatal */ }
    const paused = this.get(jobId);
    if (paused && this.onRetryStateChange) {
      Promise.resolve(this.onRetryStateChange(paused, 'paused')).catch(() => {});
    }
    return paused;
  }

  /**
   * Atomically claim and re-kick a WAITING_RETRY or paused job without spawning duplicates.
   */
  retryNow(jobId, { manual = true } = {}) {
    if (!jobId || this.active.has(jobId) || this.retryInFlight.has(jobId)) {
      return this.get(jobId);
    }
    this.retryInFlight.add(jobId);
    try {
      const job = this.get(jobId);
      if (!job) return null;
      if (!['WAITING_RETRY', 'paused'].includes(job.status)) {
        return job;
      }
      const projectId = job.project_id || job.payload?.projectId || null;
      if (projectId && this.projectMutations.has(String(projectId))) {
        throw Object.assign(new Error('Project files are being restored. Retry after the rollback completes.'), {
          code: 'PROJECT_MUTATION_IN_PROGRESS',
          statusCode: 409,
        });
      }
      const now = new Date().toISOString();
      const nextPayload = {
        ...(job.payload || {}),
        resumedFromRetry: true,
        retryAttempt: Number(job.retry_count || 0),
        manualRetry: Boolean(manual),
      };
      const prevMeta = job.retry_meta && typeof job.retry_meta === 'object' ? job.retry_meta : {};
      const nextMeta = {
        ...prevMeta,
        manualRetry: Boolean(manual),
        resumedAt: now,
      };
      const res = this.db.run(
        `UPDATE jobs
         SET status='queued', stage='resuming', retry_at=NULL, error=NULL, payload=?, retry_meta=?, updated_at=?
         WHERE id=? AND status IN ('WAITING_RETRY','paused')`,
        JSON.stringify(nextPayload),
        JSON.stringify(nextMeta),
        now,
        jobId,
      );
      if (!res || Number(res.changes || 0) !== 1) {
        return this.get(jobId);
      }
      this.emit(
        jobId,
        'resuming',
        'queued',
        manual
          ? `Retrying immediately from saved checkpoint (attempt ${Number(job.retry_count || 0) + 1})…`
          : `Auto-retrying now from saved checkpoint (attempt ${Number(job.retry_count || 0) + 1})…`,
      );
      const fresh = this.get(jobId);
      if (fresh && this.onRetryStateChange) {
        Promise.resolve(this.onRetryStateChange(fresh, 'resuming')).catch(() => {});
      }
      if (fresh) {
        agentLifecycleHooks.emit('recovery:start', {
          mode: 'job_retry',
          jobId,
          type: fresh.type,
          projectId: fresh.project_id || null,
          manual: Boolean(manual),
          retryCount: fresh.retry_count || 0,
        }).catch(() => {});
        setImmediate(() => {
          this.retryInFlight.delete(jobId);
          this.kick(fresh);
        });
      } else {
        this.retryInFlight.delete(jobId);
      }
      return fresh;
    } catch (err) {
      this.retryInFlight.delete(jobId);
      throw err;
    }
  }

  /**
   * Recover WAITING_RETRY jobs persisted in SQLite across restarts, kicking due jobs immediately
   * and re-arming timer scheduling for future ones.
   */
  recoverScheduledRetries({ nowMs = Date.now() } = {}) {
    const waiting = this.db.all(
      "SELECT id, retry_at FROM jobs WHERE status = 'WAITING_RETRY' ORDER BY retry_at ASC",
    );
    let kicked = 0;
    let armed = 0;
    for (const row of waiting) {
      const dueMs = row.retry_at ? Date.parse(row.retry_at) : 0;
      if (!dueMs || dueMs <= nowMs) {
        const claimed = this.retryNow(row.id, { manual: false });
        if (claimed && claimed.status === 'queued') kicked += 1;
      } else {
        armed += 1;
      }
    }
    this.#armNextDueTimer(nowMs);
    return { total: waiting.length, kicked, armed };
  }

  #armNextDueTimer(nowMs = Date.now()) {
    if (this._nextDueTimer) {
      clearTimeout(this._nextDueTimer);
      this._nextDueTimer = null;
    }
    try {
      const next = this.db.get(
        "SELECT id, retry_at FROM jobs WHERE status = 'WAITING_RETRY' AND retry_at IS NOT NULL ORDER BY retry_at ASC LIMIT 1",
      );
      if (!next?.retry_at) return;
      const dueMs = Date.parse(next.retry_at);
      if (!Number.isFinite(dueMs)) return;
      const delay = Math.max(20, Math.min(dueMs - nowMs, 60_000));
      this._nextDueTimer = setTimeout(() => {
        this._nextDueTimer = null;
        try { this.recoverScheduledRetries({ nowMs: Date.now() }); } catch { /* non-fatal */ }
      }, delay);
      this._nextDueTimer.unref?.();
    } catch { /* non-fatal if db closed during shutdown */ }
  }

  startRetryScheduler({ intervalMs = 5000 } = {}) {
    this.stopRetryScheduler();
    const sweepMs = Math.max(100, Number(intervalMs || 5000));
    this._schedulerTimer = setInterval(() => {
      try { this.reapStalledJobs({ nowMs: Date.now() }); } catch { /* non-fatal */ }
      try { this.recoverScheduledRetries({ nowMs: Date.now() }); } catch { /* non-fatal */ }
    }, sweepMs);
    this._schedulerTimer.unref?.();
    this.#armNextDueTimer();
    return this._schedulerTimer;
  }

  stopRetryScheduler() {
    if (this._schedulerTimer) {
      clearInterval(this._schedulerTimer);
      this._schedulerTimer = null;
    }
    if (this._nextDueTimer) {
      clearTimeout(this._nextDueTimer);
      this._nextDueTimer = null;
    }
  }

  requestCancel(jobId) {
    const job = this.get(jobId);
    if (!job) return null;
    if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') return job;
    const controller = this.controllers.get(jobId);
    const active = this.active.has(jobId) && controller;
    const status = active ? 'cancelling' : 'cancelled';
    const message = active
      ? 'Cancellation requested; waiting for the current step to stop.'
      : 'Cancelled before execution. Saved progress can be resumed when available.';
    this.db.run('UPDATE jobs SET status=?, retry_at=NULL, run_generation=COALESCE(run_generation,0)+1, updated_at=? WHERE id=?', status, new Date().toISOString(), jobId);
    this.emit(jobId, status, active ? 'running' : 'done', message);
    if (active) {
      try { controller.abort(Object.assign(new Error('Job cancelled'), { name: 'AbortError', code: 'JOB_CANCELLED' })); } catch { /* already aborted */ }
      return this.get(jobId);
    }
    this.active.delete(jobId);
    this.retryInFlight.delete(jobId);
    try {
      const projectId = job.project_id || job.payload?.projectId || null;
      const type = String(job.type || '');
      if (projectId && (type.startsWith('upgrade_') || type === 'improve' || type === 'repair' || type === 'create_app' || type === 'continue_build')) {
        this.onInterrupt?.(projectId, type, 'Cancelled before execution. Resume to continue from the saved step.');
      }
    } catch { /* non-fatal */ }
    const cancelled = this.get(jobId);
    if (cancelled && this.onRetryStateChange) {
      Promise.resolve(this.onRetryStateChange(cancelled, 'cancelled')).catch(() => {});
    }
    return cancelled;
  }

  async cancelProjectAndWait(projectId, { timeoutMs = 30_000 } = {}) {
    const jobs = this.db.all(
      "SELECT id,project_id,payload FROM jobs WHERE status IN ('queued','running','cancelling','WAITING_RETRY')",
    );
    const ids = (jobs || []).filter((job) => {
      const payload = safe(job.payload, {});
      return String(job.project_id || payload?.projectId || '') === String(projectId);
    }).map((job) => job.id);
    for (const id of ids) this.requestCancel(id);

    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    while (true) {
      const stillActive = ids.filter((id) => {
        const row = this.db.get('SELECT status FROM jobs WHERE id = ?', id);
        return this.active.has(id) || row?.status === 'cancelling';
      });
      if (!stillActive.length) return { ok: true, cancelledJobIds: ids };
      if (Date.now() >= deadline) return { ok: false, activeJobIds: stillActive };
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async withProjectMutation(projectId, operation, { timeoutMs = 30_000 } = {}) {
    const key = String(projectId || '').trim();
    if (!key) throw new Error('Project id is required for a project mutation.');
    if (this.projectMutations.has(key)) return { ok: false, activeJobIds: [] };
    this.projectMutations.add(key);
    try {
      const stopped = await this.cancelProjectAndWait(key, { timeoutMs });
      if (!stopped.ok) return stopped;
      return { ok: true, value: await operation() };
    } finally {
      this.projectMutations.delete(key);
    }
  }

  resumeInterrupted() {
    const rows = this.db.all(`SELECT id, type, status, project_id, payload, retry_count, max_retries FROM jobs WHERE status IN ('queued','running','cancelling')`);
    for (const row of rows) {
      const type = String(row.type || '');
      let payload = {};
      try { payload = typeof row.payload === 'string' ? JSON.parse(row.payload || '{}') : (row.payload || {}); } catch { payload = {}; }
      const projectId = row.project_id || payload.projectId || null;
      if (row.status === 'cancelling') {
        this.db.run('UPDATE jobs SET status=?, retry_at=NULL, updated_at=? WHERE id=?', 'cancelled', new Date().toISOString(), row.id);
        this.emit(row.id, 'cancelled', 'done', 'Cancellation completed during application restart; no work was resumed.');
        try {
          if (projectId && (type.startsWith('upgrade_') || type === 'improve' || type === 'repair' || type === 'create_app' || type === 'continue_build')) {
            this.onInterrupt?.(projectId, type, 'Cancelled before the application restarted. Resume only if you want to continue.');
          }
        } catch { /* non-fatal */ }
        const cancelledJob = this.get(row.id);
        if (cancelledJob && this.onRetryStateChange) {
          Promise.resolve(this.onRetryStateChange(cancelledJob, 'cancelled')).catch(() => {});
        }
        continue;
      }
      if (type.startsWith('upgrade_')) {
        this.db.run('UPDATE jobs SET status=?, error=?, updated_at=? WHERE id=?', 'paused', 'Upgrade interrupted by application restart. The saved Upgrade session can be resumed.', new Date().toISOString(), row.id);
        this.emit(row.id, 'paused', 'done', 'Upgrade paused safely after restart. Continue Upgrade to resume from the saved session.');
        try { if (projectId) this.onInterrupt?.(projectId, type, 'Upgrade interrupted by application restart. Continue Upgrade to resume.'); } catch {}
        const pausedJob = this.get(row.id);
        if (pausedJob && this.onRetryStateChange) {
          Promise.resolve(this.onRetryStateChange(pausedJob, 'paused')).catch(() => {});
        }
      } else if (type === 'create_app' || type === 'improve' || type === 'repair' || type === 'continue_build') {
        const msg = type === 'create_app'
          ? 'Interrupted by application restart during app creation. Resume to continue from the saved files without overwriting valid progress.'
          : 'Interrupted by application restart. Open the project and continue the last action (Improve / Repair / Continue build).';
        this.db.run('UPDATE jobs SET status=?, stage=?, retry_at=NULL, error=?, updated_at=? WHERE id=?', 'paused', 'paused', msg, new Date().toISOString(), row.id);
        this.emit(row.id, 'paused', 'done', 'Work paused safely after restart. You can resume from the last saved step.');
        try { if (projectId) this.onInterrupt?.(projectId, type, 'Interrupted by application restart.'); } catch {}
        const pausedJob = this.get(row.id);
        if (pausedJob && this.onRetryStateChange) {
          Promise.resolve(this.onRetryStateChange(pausedJob, 'paused')).catch(() => {});
        }
      } else {
        this.fail(row.id, 'Interrupted by application restart. Re-run the action.');
      }
    }
    if (this.jobTokenBudgetStore) {
      const orphaned = this.db.all(
        `SELECT DISTINCT r.job_id
         FROM job_ai_token_reservations r
         LEFT JOIN jobs j ON j.id = r.job_id
         WHERE j.id IS NULL OR j.status NOT IN ('running','cancelling')`,
      );
      for (const row of orphaned) {
        this.jobTokenBudgetStore.settleOutstandingAiReservationsAsEstimate(row.job_id);
      }
    }
    // Preserve & re-arm WAITING_RETRY jobs persisted in SQLite across restarts
    this.recoverScheduledRetries({ nowMs: Date.now() });
    return rows.length;
  }

  async kick(job) {
    if (!job || this.active.has(job.id)) return;
    const current = this.db.get('SELECT status FROM jobs WHERE id = ?', job.id);
    if (!current || current.status !== 'queued') return;
    const handler = this.handlers.get(job.type);
    if (!handler) {
      this.fail(job.id, `No handler for job type ${job.type}`);
      return;
    }
    const nowIso = new Date().toISOString();
    this.db.run(
      "UPDATE jobs SET status='running', run_generation=COALESCE(run_generation,0)+1, last_progress_at=?, updated_at=? WHERE id=?",
      nowIso, nowIso, job.id,
    );
    const freshRow = this.db.get('SELECT run_generation FROM jobs WHERE id = ?', job.id);
    const generationToken = Number(freshRow?.run_generation || 1);
    const controller = new AbortController();
    const corrCtx = {
      jobId: job.id,
      projectId: job.project_id || job.payload?.projectId || null,
      missionId: job.payload?.missionId || null,
      signal: controller.signal,
      generationToken,
      assertGeneration: () => this.assertGeneration(job.id, generationToken),
      onProgress: (st, msg) => this.touchProgress(job.id, st, msg, generationToken),
    };
    return runWithUsageContext(corrCtx, async () => {
      this.active.add(job.id);
      this.controllers.set(job.id, controller);
      this.emit(job.id, job.stage || 'running', 'running', 'Working…');
      const heartbeat = setInterval(() => {
        const current = this.db.get('SELECT status, run_generation FROM jobs WHERE id = ?', job.id);
        if (current && ['queued', 'running'].includes(current.status) && Number(current.run_generation || 0) === generationToken) {
          this.db.run('UPDATE jobs SET updated_at=? WHERE id=?', new Date().toISOString(), job.id);
        }
      }, 5000);
      heartbeat.unref?.();
      try {
        const result = await handler(job, {
          emit: (stage, status, message, meta) => this.emit(job.id, stage, status, message, meta),
          touchProgress: (stage, message) => this.touchProgress(job.id, stage, message, generationToken),
          generationToken,
          assertGeneration: () => this.assertGeneration(job.id, generationToken),
          signal: controller.signal,
        });
        if (controller.signal.aborted || !this.isGenerationActive(job.id, generationToken)) return;

      const latestRow = this.get(job.id) || job;
      const prevMeta = latestRow.retry_meta && typeof latestRow.retry_meta === 'object' ? latestRow.retry_meta : {};
      const resultIndicatesFailure = Boolean(
        result && (
          result.failed === true
          || (result.discarded === true && String(result.status || '').toLowerCase() === 'failed')
          || (result.providerBlocked === true && String(result.outcome || '') === 'NEEDS_ACTION')
        ),
      );

      if (resultIndicatesFailure) {
        const decision = classifyJobFailure({
          result,
          job: latestRow,
          cfg: this.cfg,
          retryCount: Number(latestRow.retry_count || 0),
          firstFailedAt: prevMeta.firstFailedAt || null,
        });
        const fault = buildFaultRecord({
          origin: decision.origin,
          code: decision.code,
          status: 'DETECTED',
          evidence: decision.rawReason,
          action: decision.faultAction || decision.strategy,
          attempts: Number(latestRow.retry_count || 0) + 1,
          verifyResult: decision.shouldRetry ? 'RETRY_SCHEDULED' : 'UNRESOLVED',
        });
        decision.fault = fault;
        if (decision.shouldRetry) {
          this.scheduleRetry(job.id, { decision, result });
          if (this.history && (job.payload?.projectId || result?.projectId)) {
            Promise.resolve(this.history({ ...job, result, error: decision.plainReason }, 'waiting_retry')).catch(() => {});
          }
          return;
        }
        const failReason = String(decision.plainReason || result.discardReason || result.error || result.message || result.brief || result.code || 'Job failed.');
        this.fail(job.id, failReason, { ...(result || {}), fault }, fault);
        if (this.history && (job.payload?.projectId || result?.projectId)) {
          Promise.resolve(this.history({ ...job, result, error: failReason }, 'failed')).catch(() => {});
        }
      } else {
        this.finish(job.id, result);
        if (this.history && (job.payload?.projectId || result?.projectId)) {
          Promise.resolve(this.history({ ...job, result }, 'done')).catch(() => {});
        }
      }
    } catch (err) {
      if (controller.signal.aborted || !this.isGenerationActive(job.id, generationToken)) return;
      const latestRow = this.get(job.id) || job;
      const prevMeta = latestRow.retry_meta && typeof latestRow.retry_meta === 'object' ? latestRow.retry_meta : {};
      const decision = classifyJobFailure({
        err,
        job: latestRow,
        cfg: this.cfg,
        retryCount: Number(latestRow.retry_count || 0),
        firstFailedAt: prevMeta.firstFailedAt || null,
      });
      const fault = buildFaultRecord({
        origin: decision.origin,
        code: decision.code,
        status: 'DETECTED',
        evidence: decision.rawReason,
        action: decision.faultAction || decision.strategy,
        attempts: Number(latestRow.retry_count || 0) + 1,
        verifyResult: decision.shouldRetry ? 'RETRY_SCHEDULED' : 'UNRESOLVED',
      });
      decision.fault = fault;
      if (decision.shouldRetry) {
        this.log.warn('Job scheduled for auto-retry', {
          job: job.id,
          origin: decision.origin,
          code: decision.code,
          retryCount: Number(latestRow.retry_count || 0) + 1,
          delayMs: decision.delayMs,
        });
        this.scheduleRetry(job.id, { decision, err });
        if (this.history && (job.payload?.projectId || latestRow.project_id)) {
          Promise.resolve(this.history({ ...job, error: decision.plainReason }, 'waiting_retry')).catch(() => {});
        }
        return;
      }
      this.log.error('Job failed', { job: job.id, origin: decision.origin, code: decision.code, error: err.message });
      this.fail(job.id, decision.plainReason || err.message, { fault }, fault);
      if (this.history && (job.payload?.projectId || latestRow.project_id)) {
        Promise.resolve(this.history({ ...job, error: err.message }, 'failed')).catch(() => {});
      }
    } finally {
      clearInterval(heartbeat);
      if (this.controllers.get(job.id) === controller) this.controllers.delete(job.id);
      this.active.delete(job.id);
      this.retryInFlight.delete(job.id);
      if (controller.signal.aborted) {
        const latest = this.get(job.id);
        if (latest?.status === 'cancelling') {
          this.db.run('UPDATE jobs SET status=?, retry_at=NULL, updated_at=? WHERE id=?', 'cancelled', new Date().toISOString(), job.id);
          this.emit(job.id, 'cancelled', 'done', 'Cancelled. The current step has stopped; no further work will be started.');
          try {
            const projectId = latest.project_id || latest.payload?.projectId || null;
            const type = String(latest.type || '');
            if (projectId && (type.startsWith('upgrade_') || type === 'improve' || type === 'repair' || type === 'create_app' || type === 'continue_build')) {
              this.onInterrupt?.(projectId, type, 'Cancelled by user. Resume to continue from the saved step.');
            }
          } catch { /* non-fatal */ }
          const cancelled = this.get(job.id);
          if (cancelled && this.onRetryStateChange) {
            Promise.resolve(this.onRetryStateChange(cancelled, 'cancelled')).catch(() => {});
          }
        }
      }
    }
    });
  }
}

function safe(s, fallback) {
  try { return s ? JSON.parse(s) : fallback; } catch { return fallback; }
}

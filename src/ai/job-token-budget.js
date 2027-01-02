import { uuid } from '../utils/ids.js';

export const DEFAULT_JOB_TOKEN_BUDGET = 500_000;

function withImmediateTransaction(db, fn) {
  const raw = db?.raw;
  if (!raw || typeof raw.exec !== 'function') return fn();
  raw.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    raw.exec('COMMIT');
    return result;
  } catch (error) {
    try { raw.exec('ROLLBACK'); } catch { /* preserve the original error */ }
    throw error;
  }
}

export class JobTokenBudgetStore {
  constructor({ db, maxTokens = DEFAULT_JOB_TOKEN_BUDGET } = {}) {
    this.db = db;
    this.maxTokens = Math.max(1, Math.ceil(Number(maxTokens) || DEFAULT_JOB_TOKEN_BUDGET));
  }

  reserveAiTokens({
    jobId,
    reservationId = uuid(),
    estimatedTokens = null,
    estimatedInputTokens = 0,
    requestedOutputTokens = 0,
    minOutputTokens = 1,
  } = {}) {
    const id = String(reservationId || uuid());
    const job = String(jobId || '').trim();
    if (!job) return { ok: false, code: 'JOB_ID_REQUIRED', reason: 'AI job token budget requires a job id.' };
    const inputTokens = Math.max(0, Math.ceil(Number(estimatedInputTokens) || 0));
    const requestedOutput = Math.max(0, Math.ceil(Number(requestedOutputTokens) || 0));
    const requestedEstimate = estimatedTokens == null ? null : Math.max(0, Math.ceil(Number(estimatedTokens) || 0));

    return withImmediateTransaction(this.db, () => {
      const now = new Date().toISOString();
      this.db.run(
        'INSERT OR IGNORE INTO job_ai_token_usage (job_id, max_tokens, updated_at) VALUES (?, ?, ?)',
        job,
        this.maxTokens,
        now,
      );
      const usage = this.db.get('SELECT * FROM job_ai_token_usage WHERE job_id = ?', job);
      const existing = this.db.get(
        'SELECT id, estimated_tokens, max_output_tokens FROM job_ai_token_reservations WHERE id = ? AND job_id = ?',
        id,
        job,
      );
      if (existing) {
        return {
          ok: true,
          reservationId: id,
          estimatedTokens: existing.estimated_tokens,
          maxOutputTokens: existing.max_output_tokens,
          deduplicated: true,
        };
      }

      const reservations = this.db.all(
        'SELECT estimated_tokens FROM job_ai_token_reservations WHERE job_id = ?',
        job,
      );
      const reservedTokens = reservations.reduce((sum, entry) => sum + Math.max(0, Number(entry.estimated_tokens) || 0), 0);
      const remainingTokens = Number(usage.max_tokens) - Number(usage.used_tokens) - reservedTokens;
      const maxOutputTokens = requestedOutput
        ? Math.min(requestedOutput, Math.max(0, remainingTokens - inputTokens))
        : 0;
      const estimate = requestedEstimate == null ? inputTokens + maxOutputTokens : requestedEstimate;
      const minimum = requestedOutput ? Math.max(1, Math.ceil(Number(minOutputTokens) || 1)) : 0;
      if (remainingTokens <= 0 || estimate > remainingTokens || (requestedOutput && maxOutputTokens < minimum)) {
        const attempted = Number(usage.used_tokens) + reservedTokens + Math.max(estimate, inputTokens + minimum);
        return {
          ok: false,
          code: 'BUDGET_TOKENS',
          reason: `AI job token budget reached (${attempted}/${usage.max_tokens}; ${reservedTokens} reserved; internal token enforcement count, not provider billing).`,
        };
      }

      this.db.run(
        `INSERT INTO job_ai_token_reservations
          (id, job_id, estimated_tokens, estimated_input_tokens, max_output_tokens, created_at)
          VALUES (?, ?, ?, ?, ?, ?)`,
        id,
        job,
        estimate,
        inputTokens,
        maxOutputTokens,
        now,
      );
      return {
        ok: true,
        reservationId: id,
        estimatedTokens: estimate,
        maxOutputTokens,
        remainingTokens: remainingTokens - estimate,
      };
    });
  }

  settleAiTokens(jobId, reservationId, { providerTokens = null, usageSource = 'unknown' } = {}) {
    const job = String(jobId || '').trim();
    const id = String(reservationId || '');
    return withImmediateTransaction(this.db, () => {
      const reservation = this.db.get(
        'SELECT * FROM job_ai_token_reservations WHERE id = ? AND job_id = ?',
        id,
        job,
      );
      if (!reservation) return { ok: false, code: 'TOKEN_RESERVATION_NOT_FOUND' };
      const measured = providerTokens != null && Number.isFinite(Number(providerTokens))
        && Number(providerTokens) >= 0 && usageSource !== 'unknown';
      const consumedTokens = measured
        ? Math.ceil(Number(providerTokens))
        : Math.max(0, Number(reservation.estimated_tokens) || 0);
      const now = new Date().toISOString();
      this.db.run(
        `UPDATE job_ai_token_usage
         SET used_tokens = used_tokens + ?, provider_tokens = provider_tokens + ?,
             estimated_tokens = estimated_tokens + ?, ai_calls = ai_calls + 1, updated_at = ?
         WHERE job_id = ?`,
        consumedTokens,
        measured ? consumedTokens : 0,
        measured ? 0 : consumedTokens,
        now,
        job,
      );
      this.db.run('DELETE FROM job_ai_token_reservations WHERE id = ? AND job_id = ?', id, job);
      const usage = this.getUsage(job);
      return {
        ok: true,
        consumedTokens,
        usageSource: measured ? 'provider' : 'estimate',
        overrun: usage.usedTokens > usage.maxTokens,
        totalTokens: usage.usedTokens,
      };
    });
  }

  releaseAiTokens(jobId, reservationId, { accountCall = false } = {}) {
    const job = String(jobId || '').trim();
    const id = String(reservationId || '');
    return withImmediateTransaction(this.db, () => {
      const result = this.db.run(
        'DELETE FROM job_ai_token_reservations WHERE id = ? AND job_id = ?',
        id,
        job,
      );
      if (!Number(result?.changes || 0)) return { ok: false, code: 'TOKEN_RESERVATION_NOT_FOUND' };
      if (accountCall) {
        this.db.run(
          'UPDATE job_ai_token_usage SET ai_calls = ai_calls + 1, updated_at = ? WHERE job_id = ?',
          new Date().toISOString(),
          job,
        );
      }
      return { ok: true };
    });
  }

  settleOutstandingAiReservationsAsEstimate(jobId) {
    const job = String(jobId || '').trim();
    if (!job) return { ok: false, code: 'JOB_ID_REQUIRED' };
    return withImmediateTransaction(this.db, () => {
      const reservations = this.db.all(
        'SELECT id, estimated_tokens FROM job_ai_token_reservations WHERE job_id = ?',
        job,
      );
      if (!reservations.length) return { ok: true, settled: 0 };
      const estimate = reservations.reduce((sum, entry) => sum + Math.max(0, Number(entry.estimated_tokens) || 0), 0);
      this.db.run(
        `UPDATE job_ai_token_usage
         SET used_tokens = used_tokens + ?, estimated_tokens = estimated_tokens + ?,
             ai_calls = ai_calls + ?, updated_at = ?
         WHERE job_id = ?`,
        estimate,
        estimate,
        reservations.length,
        new Date().toISOString(),
        job,
      );
      this.db.run('DELETE FROM job_ai_token_reservations WHERE job_id = ?', job);
      const usage = this.getUsage(job);
      return {
        ok: true,
        settled: reservations.length,
        consumedTokens: estimate,
        totalTokens: usage.usedTokens,
        overrun: usage.usedTokens > usage.maxTokens,
      };
    });
  }

  getUsage(jobId) {
    const job = String(jobId || '').trim();
    if (!job) return null;
    const usage = this.db.get('SELECT * FROM job_ai_token_usage WHERE job_id = ?', job);
    if (!usage) return null;
    const reservations = this.db.all(
      'SELECT estimated_tokens FROM job_ai_token_reservations WHERE job_id = ?',
      job,
    );
    return {
      jobId: job,
      maxTokens: Number(usage.max_tokens),
      usedTokens: Number(usage.used_tokens),
      providerTokens: Number(usage.provider_tokens),
      estimatedTokens: Number(usage.estimated_tokens),
      aiCalls: Number(usage.ai_calls),
      reservedTokens: reservations.reduce((sum, entry) => sum + Math.max(0, Number(entry.estimated_tokens) || 0), 0),
    };
  }
}

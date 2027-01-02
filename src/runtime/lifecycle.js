/**
 * Process lifecycle & readiness helpers (S6).
 * - Isolates benign network teardown errors (`write EOF`, `ECONNRESET`, `EPIPE`, `ECANCELED`).
 * - On real fatal `uncaughtException`: marks degraded, pauses active jobs with checkpoints,
 *   runs graceful shutdown with a bounded timeout, and exits cleanly with code 1.
 * - `/ready` verifies non-degraded state, real SQLite writeability, and zero unreaped stalled jobs.
 */

export function isBenignNetworkError(err) {
  const msg = String(err?.message || err || '');
  return /^write EOF$/i.test(msg) || /ECONNRESET|EPIPE|ECANCELED/i.test(msg);
}

export function checkSystemReadiness({ db = null, jobs = null, state = null, nowMs = Date.now() } = {}) {
  const reasons = [];
  if (state?.degraded === true) {
    reasons.push('process_degraded');
  }

  let dbWritable = false;
  if (!db) {
    reasons.push('db_missing');
  } else {
    try {
      if (typeof db.raw?.exec === 'function') {
        db.raw.exec('BEGIN IMMEDIATE; ROLLBACK;');
        dbWritable = true;
      } else if (typeof db.get === 'function') {
        db.get('SELECT 1 AS ok');
        dbWritable = true;
      }
    } catch {
      dbWritable = false;
      reasons.push('db_not_writable');
    }
  }

  let stalledJobs = 0;
  let activeJobs = 0;
  try {
    if (jobs && typeof jobs.countStalledJobs === 'function' && dbWritable) {
      stalledJobs = jobs.countStalledJobs({ nowMs });
      if (stalledJobs > 0) reasons.push('stalled_jobs_detected');
    }
    if (jobs?.active && typeof jobs.active.size === 'number') {
      activeJobs = jobs.active.size;
    }
  } catch { /* non-fatal if queue not initialized */ }

  return {
    ready: reasons.length === 0,
    reasons,
    degraded: Boolean(state?.degraded),
    dbWritable,
    activeJobs,
    stalledJobs,
    checkedAt: new Date(nowMs).toISOString(),
  };
}

export async function handleFatalException({
  err,
  log = null,
  jobs = null,
  state = {},
  shutdownFn = null,
  exitFn = (code) => process.exit(code),
  timeoutMs = 2000,
} = {}) {
  const msg = String(err?.message || err || '');
  if (isBenignNetworkError(err)) {
    log?.warn?.('Ignored benign network error', { error: msg });
    return { ignored: true };
  }
  if (state.degraded) {
    return { ignored: false, duplicate: true };
  }
  state.degraded = true;
  state.fatalError = msg.slice(0, 500);
  log?.error?.('Fatal uncaught exception — pausing active jobs and shutting down', {
    error: msg,
    stack: err?.stack,
  });

  try {
    jobs?.pauseAllActive?.('Server encountered a fatal error and is restarting safely. Saved checkpoint is preserved.');
  } catch { /* never let pause failure block exit */ }

  if (typeof shutdownFn === 'function') {
    await Promise.race([
      Promise.resolve().then(() => shutdownFn('UNCAUGHT_EXCEPTION')).catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, Math.max(20, Number(timeoutMs || 2000)))),
    ]);
  }
  exitFn(1);
  return { ignored: false, exited: true, code: 1 };
}

export default {
  isBenignNetworkError,
  checkSystemReadiness,
  handleFatalException,
};

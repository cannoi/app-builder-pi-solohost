import { classifyFailure } from '../testing/classify-failure.js';

export const DEFAULT_REPAIR_BUDGET = Object.freeze({ maxDeterministicAttempts: 1, maxAiAttemptsPerFingerprint: 2, maxTotalAttempts: 6 });

export function fingerprintRepairFailure(error) {
  const text = String(error?.message || error || '').trim().toLowerCase();
  if (!text) return 'UNKNOWN';
  const normalized = text
    .replace(/\b\d{2,}\b/g, '#')
    .replace(/[a-f0-9]{8,}/g, '<hash>')
    .replace(/\s+/g, ' ')
    .slice(0, 500);
  return `${classifyFailure(text).class}:${normalized}`;
}

export function createRepairLedger({ history = [], budget = {} } = {}) {
  return {
    attempts: Array.isArray(history) ? history.slice(-40) : [],
    budget: { ...DEFAULT_REPAIR_BUDGET, ...budget },
    stopped: false,
    reason: null,
  };
}

export function canAttemptRepair(ledger, fingerprint, kind = 'deterministic') {
  const attempts = (ledger?.attempts || []).filter((a) => a.fingerprint === fingerprint);
  const max = kind === 'ai' ? ledger?.budget?.maxAiAttemptsPerFingerprint : ledger?.budget?.maxDeterministicAttempts;
  if ((ledger?.attempts || []).length >= (ledger?.budget?.maxTotalAttempts || DEFAULT_REPAIR_BUDGET.maxTotalAttempts)) return { allowed: false, reason: 'GLOBAL_REPAIR_BUDGET_EXHAUSTED' };
  if (attempts.filter((a) => a.kind === kind).length >= max) return { allowed: false, reason: 'FINGERPRINT_REPAIR_BUDGET_EXHAUSTED' };
  return { allowed: true, reason: null };
}

export async function runRepairController({ failure, ledger = createRepairLedger(), deterministic = null, aiRepair = null, verify = null, checkpoint = null, rollback = null, deterministicOnly = false } = {}) {
  const fingerprint = fingerprintRepairFailure(failure);
  const classification = classifyFailure(failure);
  const record = (entry) => { ledger.attempts.push({ at: new Date().toISOString(), fingerprint, ...entry }); };
  const verified = (check) => {
    const status = String(check?.status || '').toUpperCase().replaceAll('_', ' ');
    return status === 'PASSED' || (!status && check?.ok === true);
  };
  const restore = async (checkpointRef, patch, kind) => {
    if (typeof rollback !== 'function') return { ok: false, reason: `${kind.toUpperCase()}_ROLLBACK_UNAVAILABLE` };
    try {
      await rollback(checkpointRef, patch);
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: `${kind.toUpperCase()}_ROLLBACK_FAILED`, error: String(error?.message || error).slice(0, 400) };
    }
  };
  let lastPatch = null;
  let deterministicStatus = 'NOT_REPAIRED';
  if (!classification.aiRepair && classification.class.startsWith('ENV_')) {
    ledger.stopped = true; ledger.reason = 'ENVIRONMENT_FAILURE_NOT_REPAIRABLE';
    return { status: 'BLOCKED', fingerprint, classification, ledger, reason: ledger.reason };
  }
  const checkpointRef = typeof checkpoint === 'function' ? await checkpoint() : null;
  if (typeof deterministic === 'function') {
    const allowed = canAttemptRepair(ledger, fingerprint, 'deterministic');
    if (allowed.allowed) {
      try {
        const patch = await deterministic({ failure, fingerprint, classification });
        lastPatch = patch || null;
        if (patch?.applied) {
          const check = typeof verify === 'function' ? await verify(patch) : { status: 'NOT TESTED' };
          if (verified(check)) {
            record({ kind: 'deterministic', status: 'PASSED', evidence: check });
            deterministicStatus = 'PASSED';
            return { status: 'PASSED', fingerprint, classification, patch, verification: check, ledger };
          }
          const restored = await restore(checkpointRef, patch, 'deterministic');
          record({ kind: 'deterministic', status: restored.ok ? 'ROLLED_BACK' : 'ROLLBACK_FAILED', evidence: check, rollback: restored });
          deterministicStatus = restored.ok ? 'ROLLED_BACK' : 'BLOCKED';
          if (!restored.ok) {
            ledger.stopped = true; ledger.reason = restored.reason;
            return { status: 'BLOCKED', fingerprint, classification, patch, verification: check, ledger, reason: restored.reason, rollbackError: restored.error };
          }
        } else record({ kind: 'deterministic', status: 'NO_MATCH', reason: patch?.reason || 'No validated deterministic rule matched.' });
      } catch (error) {
        const restored = lastPatch?.applied ? await restore(checkpointRef, lastPatch, 'deterministic') : { ok: true };
        record({ kind: 'deterministic', status: restored.ok ? 'FAILED' : 'ROLLBACK_FAILED', error: String(error?.message || error).slice(0, 500), rollback: restored });
        deterministicStatus = restored.ok ? 'FAILED' : 'BLOCKED';
        if (!restored.ok) {
          ledger.stopped = true; ledger.reason = restored.reason;
          return { status: 'BLOCKED', fingerprint, classification, ledger, reason: restored.reason, rollbackError: restored.error };
        }
      }
    }
  }
  if (deterministicOnly) return { status: deterministicStatus, fingerprint, classification, patch: lastPatch, ledger };
  if (typeof aiRepair !== 'function' || !classification.aiRepair) {
    ledger.stopped = true; ledger.reason = 'NO_SAFE_DETERMINISTIC_REPAIR_OR_AI_UNAVAILABLE';
    return { status: 'FAILED', fingerprint, classification, ledger, reason: ledger.reason };
  }
  const permission = canAttemptRepair(ledger, fingerprint, 'ai');
  if (!permission.allowed) {
    ledger.stopped = true; ledger.reason = permission.reason;
    return { status: 'BLOCKED', fingerprint, classification, ledger, reason: permission.reason };
  }
  let patch = null;
  try {
    patch = await aiRepair({ failure, fingerprint, classification, checkpointRef });
    lastPatch = patch || null;
    const check = typeof verify === 'function' ? await verify(patch) : { status: 'NOT TESTED' };
    if (verified(check)) {
      record({ kind: 'ai', status: 'PASSED', evidence: check });
      return { status: 'PASSED', fingerprint, classification, patch, verification: check, ledger };
    }
    const restored = await restore(checkpointRef, patch, 'ai');
    record({ kind: 'ai', status: restored.ok ? 'ROLLED_BACK' : 'ROLLBACK_FAILED', evidence: check, rollback: restored });
    if (!restored.ok) {
      ledger.stopped = true; ledger.reason = restored.reason;
      return { status: 'BLOCKED', fingerprint, classification, patch, verification: check, ledger, reason: restored.reason, rollbackError: restored.error };
    }
    return { status: 'FAILED', fingerprint, classification, patch, verification: check, ledger, reason: 'AI_PATCH_DID_NOT_PASS_VERIFICATION' };
  } catch (error) {
    const restored = patch?.applied ? await restore(checkpointRef, patch, 'ai') : { ok: true };
    record({ kind: 'ai', status: restored.ok ? 'FAILED' : 'ROLLBACK_FAILED', error: String(error?.message || error).slice(0, 500), rollback: restored });
    if (!restored.ok) {
      ledger.stopped = true; ledger.reason = restored.reason;
      return { status: 'BLOCKED', fingerprint, classification, ledger, reason: restored.reason, rollbackError: restored.error };
    }
    return { status: 'FAILED', fingerprint, classification, ledger, error: String(error?.message || error) };
  }
}

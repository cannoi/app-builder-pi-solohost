/**
 * Governor — deterministic decision layer for the Unified Agent (plan P2/P4/P5).
 * Rules are transparent, logged, and never grant extra system privileges.
 */
import { createHash } from 'node:crypto';

function textSig(s) {
  return createHash('sha256').update(String(s || '').slice(0, 4000)).digest('hex').slice(0, 12);
}

/**
 * @typedef {object} GovernorInput
 * @property {object} [taskContext]
 * @property {object} [projectModel]
 * @property {object} [understanding]  // from understandingGate()
 * @property {object} [lastResult]
 * @property {string[]} [errorSignatures]
 * @property {number} [attempt]
 * @property {number} [budgetRemaining]
 * @property {boolean} [providerBlocked]
 * @property {string} [providerBlockReason]
 * @property {boolean} [planComplete]
 * @property {object} [verifySummary]
 */

/**
 * Decide next high-level action.
 * @returns {{ action: string, reason: string, details?: object }}
 */
export function decide(input = {}) {
  const {
    understanding,
    lastResult,
    errorSignatures = [],
    attempt = 0,
    budgetRemaining = 99,
    providerBlocked = false,
    providerBlockReason = '',
    planComplete = false,
    verifySummary = null,
    taskContext = null,
  } = input;

  // 1. Provider / quota — stop cleanly
  if (providerBlocked) {
    return {
      action: 'wait_provider',
      reason: providerBlockReason || 'AI provider quota, rate limit, or auth requires attention.',
      details: { userVisible: true },
    };
  }

  // 2. Budget exhausted
  if (budgetRemaining <= 0) {
    return {
      action: 'stop_budget',
      reason: 'Mission or task budget exhausted. Stopping to avoid wasteful retries.',
      details: { userVisible: true },
    };
  }

  // 3. Understanding Gate not satisfied — research more, do not write
  if (understanding && understanding.ok === false) {
    return {
      action: 'research',
      reason: `Understanding coverage ${(understanding.coverage * 100).toFixed(0)}% below threshold; unread affected files remain.`,
      details: {
        unreadAffected: (understanding.unreadAffected || []).slice(0, 12),
        coverage: understanding.coverage,
      },
    };
  }

  // 4. Same error fingerprint repeated → escalate / stop
  const sigs = Array.isArray(errorSignatures) ? errorSignatures.filter(Boolean) : [];
  if (sigs.length >= 3) {
    const last3 = sigs.slice(-3);
    if (last3[0] === last3[1] && last3[1] === last3[2]) {
      return {
        action: 'stop_no_progress',
        reason: 'Same failure signature repeated 3 times. Stopping to avoid infinite repair loops.',
        details: { signature: last3[0], userVisible: true },
      };
    }
  }

  // 5. NO_CODE_CHANGE / empty patch loop
  const lastCode = String(lastResult?.code || lastResult?.status || '').toUpperCase();
  if (['NO_CODE_CHANGE', 'EMPTY_PATCH', 'NO_OP'].includes(lastCode) && attempt >= 2) {
    return {
      action: 'change_strategy',
      reason: 'Repeated no-op patches. Expand context or switch strategy before more AI calls.',
      details: { attempt },
    };
  }

  // 6. Plan complete → centralized verification
  if (planComplete) {
    if (verifySummary?.passed === true && verifySummary?.hasEvidence) {
      return {
        action: 'complete',
        reason: 'Plan complete and verification evidence accepted.',
        details: { evidenceIds: verifySummary.evidenceIds || [] },
      };
    }
    if (verifySummary?.passed === false) {
      return {
        action: 'repair',
        reason: 'Central verification found failures; creating a bounded repair plan.',
        details: { failures: (verifySummary.failures || []).slice(0, 8) },
      };
    }
    return {
      action: 'verify',
      reason: 'Plan steps finished; run centralized verification before completion.',
    };
  }

  // 7. Need more research if very little context
  const readCount = Number(taskContext?.modifiedFiles?.length || 0) + Number(taskContext?.events?.length || 0);
  if (attempt === 0 && readCount < 2 && !(understanding?.ok)) {
    return {
      action: 'research',
      reason: 'Insufficient project understanding at start of task; gather evidence first.',
    };
  }

  // 8. Default: act
  return {
    action: 'act',
    reason: 'Sufficient understanding and budget; proceed with planned changes.',
    details: { attempt },
  };
}

/** Build a stable error signature for progress detection. */
export function errorSignature(result) {
  const code = String(result?.code || result?.status || 'ERR').toUpperCase();
  const msg = String(result?.summary || result?.message || result?.error || '').slice(0, 200);
  return `${code}:${textSig(msg)}`;
}

/** Whether Governor says we must not apply writes. */
export function blocksWrites(decision) {
  return ['wait_provider', 'stop_budget', 'stop_no_progress', 'research', 'verify'].includes(
    String(decision?.action || ''),
  );
}

export default { decide, errorSignature, blocksWrites };

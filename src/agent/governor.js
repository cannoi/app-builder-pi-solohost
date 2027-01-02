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
    toolBudgetRemaining = 99,
    providerBlocked = false,
    providerBlockReason = '',
    planComplete = false,
    verifySummary = null,
    verificationPlan = null,
    impact = null,
    protectedTouched = [],
    consecutiveReads = 0,
    maxResearchStreak = 6,
    readCount = null,
    taskContext = null,
  } = input;

  const impactDetails = {};
  const touchedProt = Array.isArray(protectedTouched) && protectedTouched.length
    ? protectedTouched
    : (Array.isArray(impact?.touchedProtected) ? impact.touchedProtected : []);
  if (touchedProt.length) impactDetails.protectedWarning = touchedProt.slice(0, 12);
  if (Number.isFinite(Number(impact?.blastRadius))) impactDetails.blastRadius = Number(impact.blastRadius);
  if (impact?.riskLevel) impactDetails.riskLevel = impact.riskLevel;

  // 1. Provider / quota — stop cleanly
  if (providerBlocked) {
    return {
      action: 'wait_provider',
      reason: providerBlockReason || 'AI provider quota, rate limit, or auth requires attention.',
      details: { userVisible: true, ...impactDetails },
    };
  }

  // 2. Budget exhausted (round or tool budget)
  if (budgetRemaining <= 0 || toolBudgetRemaining <= 0) {
    return {
      action: 'stop_budget',
      reason: 'Mission or tool budget exhausted. Stopping to avoid wasteful retries.',
      details: { userVisible: true, budgetRemaining, toolBudgetRemaining, ...impactDetails },
    };
  }

  // 3. Understanding Gate not satisfied — research more, do not write (unless over-reading cap hit)
  if (understanding && understanding.ok === false) {
    const unread = Array.isArray(understanding.unreadAffected) ? understanding.unreadAffected : [];
    return {
      action: 'research',
      reason: `Understanding coverage ${(Number(understanding.coverage || 0) * 100).toFixed(0)}% below threshold; unread affected files remain.`,
      details: {
        unreadAffected: unread.slice(0, 12),
        coverage: understanding.coverage,
        ...impactDetails,
      },
    };
  }

  // 4. Repeated error fingerprint → change strategy at 2x, stop at 3x
  const sigs = Array.isArray(errorSignatures) ? errorSignatures.filter(Boolean) : [];
  if (sigs.length >= 3) {
    const last3 = sigs.slice(-3);
    if (last3[0] === last3[1] && last3[1] === last3[2]) {
      return {
        action: 'stop_no_progress',
        reason: 'Same failure signature repeated 3 times. Stopping to avoid infinite repair loops.',
        details: { signature: last3[0], userVisible: true, ...impactDetails },
      };
    }
  }
  if (sigs.length >= 2) {
    const last2 = sigs.slice(-2);
    if (last2[0] === last2[1]) {
      return {
        action: 'change_strategy',
        reason: 'Same failure signature repeated twice; switch strategy instead of repeating the same edit.',
        details: { signature: last2[0], ...impactDetails },
      };
    }
  }

  // 5. NO_CODE_CHANGE / empty patch loop
  const lastCode = String(lastResult?.code || lastResult?.status || '').toUpperCase();
  if (['NO_CODE_CHANGE', 'EMPTY_PATCH', 'NO_OP'].includes(lastCode) && attempt >= 2) {
    return {
      action: 'change_strategy',
      reason: 'Repeated no-op patches. Expand context or switch strategy before more AI calls.',
      details: { attempt, ...impactDetails },
    };
  }

  // 6. Plan complete → centralized impact-aware verification
  if (planComplete) {
    const requiredLayers = Array.isArray(verificationPlan?.requiredLayers) ? verificationPlan.requiredLayers : [];
    const covered = Array.isArray(verifySummary?.coveredLayers) ? new Set(verifySummary.coveredLayers) : null;
    const missingLayers = (requiredLayers.length && covered)
      ? requiredLayers.filter((l) => !covered.has(l))
      : [];
    if (verifySummary?.passed === false) {
      return {
        action: 'repair',
        reason: 'Central verification found failures; creating a bounded repair plan.',
        details: { failures: (verifySummary.failures || []).slice(0, 8), missingLayers, ...impactDetails },
      };
    }
    if (missingLayers.length > 0) {
      return {
        action: 'verify',
        reason: `Required verification layers still missing: ${missingLayers.join(', ')}.`,
        details: { missingLayers, ...impactDetails },
      };
    }
    if (verifySummary?.passed === true && verifySummary?.hasEvidence) {
      return {
        action: 'complete',
        reason: 'Plan complete and verification evidence accepted.',
        details: { evidenceIds: verifySummary.evidenceIds || [], ...impactDetails },
      };
    }
    return {
      action: 'verify',
      reason: 'Plan steps finished; run centralized verification before completion.',
      details: { ...impactDetails },
    };
  }

  // 7b. Anti-blanket-read guard when research streak exceeds bound without unread affected files
  if (Number(consecutiveReads) >= Number(maxResearchStreak) && !(understanding?.ok === false && (understanding?.unreadAffected || []).length > 0)) {
    return {
      action: 'act',
      reason: `Reached research streak limit (${consecutiveReads}/${maxResearchStreak}); move from reading to targeted action.`,
      details: { attempt, stopOverReading: true, consecutiveReads, ...impactDetails },
    };
  }

  // 7. Need more research if very little real file context has been read
  const observedReads = readCount !== null && readCount !== undefined
    ? Number(readCount)
    : (Array.isArray(taskContext?.readFiles)
      ? taskContext.readFiles.length
      : Number(taskContext?.modifiedFiles?.length || 0) + Number(taskContext?.events?.length || 0));
  if (attempt === 0 && observedReads < 2 && !(understanding?.ok)) {
    return {
      action: 'research',
      reason: 'Insufficient project understanding at start of task; gather evidence first.',
      details: { observedReads, ...impactDetails },
    };
  }

  // 8. Default: act
  return {
    action: 'act',
    reason: 'Sufficient understanding and budget; proceed with planned changes.',
    details: { attempt, ...impactDetails },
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

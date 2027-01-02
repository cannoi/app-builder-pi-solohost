/**
 * Glue between the pipeline/dispatcher and the Self-Tuning engine.
 * Everything here is best-effort and never throws into the caller.
 */
import { appendAuditEvent } from './ledger.js';
import { getSelfTuningMode } from './mode.js';
import { recordRuleObservation, getActiveRules } from './rules.js';
import { FlakyVerifyTracker } from './evidence-stamp.js';

const flakyTracker = new FlakyVerifyTracker(100);
export function getFlakyTracker() { return flakyTracker; }

/** Fields the native preview really returns (hostPort/stdout/stderr/rootStatus), with legacy fallbacks. */
export function stampInputsFromRuntime(runtime = null) {
  const r = runtime || {};
  return {
    port: r.hostPort ?? r.port ?? null,
    exitCode: r.exitCode ?? null,
    rootStatus: r.rootStatus ?? null,
    stdoutTail: String(r.stdout ?? r.stdoutTail ?? ''),
    stderrTail: String(r.stderr ?? r.stderrTail ?? r.error ?? ''),
  };
}

/** True when an active learned rule asks the verifier to open the create modal first. */
export function openModalFirstActive(dataDir = null) {
  try {
    return getActiveRules(dataDir).some((r) => r.kind === 'verifier_strategy' && r.action?.strategy === 'open_modal_first');
  } catch { return false; }
}

/**
 * Called after acceptance evaluation. Records VERIFIER_WEAK / flaky evidence in the ledger and
 * feeds the rule learner (shadow-safe: observations only count, nothing is applied here).
 */
export async function recordAcceptanceAudit({ acceptance = null, stamp = null, ok = false, ids = {} } = {}) {
  if (getSelfTuningMode() === 'off' || !acceptance) return { weak: false };
  try {
    const weakList = Array.isArray(acceptance.verifierWeak) ? acceptance.verifierWeak : [];
    const sourceHash = stamp?.sourceHash || null;
    if (weakList.length) {
      await appendAuditEvent({
        source: 'pipeline', stage: 'verify', code: 'VERIFIER_WEAK', sourceHash,
        message: 'Interaction check failed without any real click/input being performed.',
        meta: { mode: getSelfTuningMode(), skipped: (acceptance.actionResults || []).filter((a) => a?.performed === false).map((a) => ({ kind: a.kind, why: a.skippedReason || a.note || '' })).slice(0, 6), inventory: (acceptance.interactiveInventory || []).slice(0, 8) },
        ...ids,
      });
      await recordRuleObservation({
        id: 'verifier:open_modal_first', kind: 'verifier_strategy', scope: 'global',
        condition: { signal: 'interaction_failed_without_real_action' },
        action: { strategy: 'open_modal_first' },
        missionId: ids.missionId || null, projectId: ids.projectId || null, ok: true,
      });
    }
    const verdict = flakyTracker.record(sourceHash, ok);
    if (verdict.flakyDetected) {
      await appendAuditEvent({
        source: 'pipeline', stage: 'verify', code: verdict.code || 'FLAKY_VERIFY', sourceHash,
        message: 'Same source hash produced different verification outcomes.', meta: verdict, ...ids,
      });
    }
    return { weak: weakList.length > 0, flaky: verdict };
  } catch {
    return { weak: false };
  }
}

export default { getFlakyTracker, stampInputsFromRuntime, openModalFirstActive, recordAcceptanceAudit };

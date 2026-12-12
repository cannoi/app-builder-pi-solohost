/**
 * M5: Self-Tuning Effectiveness KPIs & Audit Reporting.
 * Computes metrics directly from the structured ledger + rules store.
 */
import { readRecentAuditEvents } from './ledger.js';
import { listRules } from './rules.js';
import { getSelfTuningMode } from './mode.js';

export async function computeSelfAuditMetrics({ dataDir = null, limit = 500 } = {}) {
  const events = await readRecentAuditEvents({ dataDir, limit });
  const rules = listRules(dataDir);

  let totalVerifyFailures = 0;
  let falseVerifyFailures = 0;
  let noCodeChangeCount = 0;
  let totalTaskFailures = 0;
  let cancelledMisclassified = 0;
  let diagnosesTotal = 0;
  let diagnosesWithUngroundedClaim = 0;
  let aiCallsOnRepairs = 0;
  let fixedErrors = 0;
  const bottleneckCounts = {};
  const errorStartByTask = new Map();
  const fixDurationsMs = [];

  for (const ev of [...events].reverse()) {
    const code = String(ev.code || '');
    const stage = String(ev.stage || '');

    if (stage === 'verify' || stage === 'preview') {
      if (/FAILED|ERROR|WEAK|UNSTABLE/i.test(code)) totalVerifyFailures += 1;
      if (code === 'VERIFIER_WEAK' || code === 'VERIFY_UNSTABLE' || code === 'FLAKY_VERIFY') falseVerifyFailures += 1;
    }
    if (code === 'NO_CODE_CHANGE') noCodeChangeCount += 1;
    if (/FAILED|ERROR/i.test(code) && code !== 'USER_CANCELLED') {
      totalTaskFailures += 1;
      if (ev.taskId && !errorStartByTask.has(ev.taskId)) {
        errorStartByTask.set(ev.taskId, Date.parse(ev.ts));
      }
    }
    if (code === 'USER_CANCELLED' && (stage === 'diagnose' || ev.meta?.aiDiagnosisUsed || ev.meta?.autoRecoveryUsed)) {
      cancelledMisclassified += 1;
    }
    if (code === 'MISSION_ERROR_DIAGNOSED' || stage === 'diagnose') {
      diagnosesTotal += 1;
      if (ev.meta?.unverifiedClaimsCount > 0) diagnosesWithUngroundedClaim += 1;
      if (ev.meta?.aiUsed !== false) aiCallsOnRepairs += 1;
    }
    if (code === 'TASK_PASSED' || code === 'PASSED') {
      fixedErrors += 1;
      if (ev.taskId && errorStartByTask.has(ev.taskId)) {
        const dt = Date.parse(ev.ts) - errorStartByTask.get(ev.taskId);
        if (Number.isFinite(dt) && dt >= 0) fixDurationsMs.push(dt);
        errorStartByTask.delete(ev.taskId);
      }
    }
    if (/FAILED|WEAK|UNSTABLE|NO_CODE_CHANGE|HALLUCINATION|LOOP|SAFE_EXIT/i.test(code)) {
      bottleneckCounts[code] = (bottleneckCounts[code] || 0) + 1;
    }
  }

  const topBottlenecks = Object.entries(bottleneckCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([code, count]) => ({ code, count }));

  const avgErrorToPassMs = fixDurationsMs.length
    ? Math.round(fixDurationsMs.reduce((a, b) => a + b, 0) / fixDurationsMs.length)
    : 0;

  return {
    ok: true,
    mode: getSelfTuningMode(),
    totalEventsScanned: events.length,
    kpis: {
      falseFailRate: totalVerifyFailures ? Number((falseVerifyFailures / totalVerifyFailures).toFixed(3)) : 0,
      aiCallsPerFixedError: fixedErrors ? Number((aiCallsOnRepairs / fixedErrors).toFixed(2)) : aiCallsOnRepairs,
      noCodeChangeRate: totalTaskFailures ? Number((noCodeChangeCount / totalTaskFailures).toFixed(3)) : 0,
      cancelledMisclassifiedCount: cancelledMisclassified,
      ungroundedClaimRate: diagnosesTotal ? Number((diagnosesWithUngroundedClaim / diagnosesTotal).toFixed(3)) : 0,
      avgErrorToPassMs,
    },
    topBottlenecks,
    rules: {
      active: rules.filter((r) => r.status === 'active'),
      shadow: rules.filter((r) => r.status === 'shadow'),
      candidate: rules.filter((r) => r.status === 'candidate'),
      retiredCount: rules.filter((r) => r.status === 'retired').length,
    },
  };
}

export default { computeSelfAuditMetrics };

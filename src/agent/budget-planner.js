/**
 * Adaptive Execution Budget Planner (v1.37.0 — Phase 4B).
 *
 * Replaces static uniform budgets with a bounded, task-aware budget computed from:
 *   - related file count & dependency fan-out
 *   - estimated change magnitude
 *   - regression risk ('low' | 'medium' | 'high')
 *   - acceptance criteria count
 *   - failing test count & prior repair attempts
 *   - explicit provider / time ceilings and env overrides
 *
 * Small tasks finish quickly; complex cross-layer tasks get boundedly sufficient headroom.
 */

export const BUDGET_HARD_CAPS = Object.freeze({
  minSteps: 3,
  maxSteps: 28,
  minToolCalls: 6,
  maxToolCalls: 60,
  minLoops: 0,
  maxLoops: 5,
  minAiCalls: 1,
  maxAiCalls: 24,
  minDeterministic: 1,
  maxDeterministic: 8,
  minElapsedMs: 20_000,
  maxElapsedMs: 600_000,
  minFiles: 1,
  maxFiles: 40,
});

function clamp(n, min, max, fallback) {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, Math.round(v)));
}

function normRisk(risk) {
  const r = String(risk || 'low').trim().toLowerCase();
  if (r === 'high' || r === 'critical') return 'high';
  if (r === 'medium' || r === 'moderate') return 'medium';
  return 'low';
}

function normMagnitude(mag) {
  if (typeof mag === 'number' && Number.isFinite(mag)) {
    if (mag >= 250) return 'large';
    if (mag >= 60) return 'medium';
    return 'small';
  }
  const s = String(mag || 'small').trim().toLowerCase();
  if (s === 'large' || s === 'major' || s === 'xl') return 'large';
  if (s === 'medium' || s === 'moderate') return 'medium';
  return 'small';
}

/**
 * Compute a bounded adaptive execution budget for a single engineering task.
 */
export function computeAdaptiveBudget({
  mode = 'IMPROVE',
  relatedFiles = 1,
  dependencyCount = 0,
  changeMagnitude = 'small',
  regressionRisk = 'low',
  acceptanceCriteriaCount = 1,
  failingTests = 0,
  priorRepairs = 0,
  providerBudget = null,
  maxMinutes = null,
  respectEnv = true,
} = {}) {
  const normMode = String(mode || 'IMPROVE').trim().toUpperCase();
  const files = Math.max(0, Number(relatedFiles || 0));
  const deps = Math.max(0, Number(dependencyCount || 0));
  const criteria = Math.max(0, Number(acceptanceCriteriaCount || 0));
  const failing = Math.max(0, Number(failingTests || 0));
  const prior = Math.max(0, Number(priorRepairs || 0));
  const risk = normRisk(regressionRisk);
  const mag = normMagnitude(changeMagnitude);

  let score = 0;
  const reasons = [];

  if (files <= 1) { score += 1; }
  else if (files <= 3) { score += 3; }
  else if (files <= 8) { score += 6; reasons.push(`${files} related files`); }
  else { score += 10; reasons.push(`${files} related files (wide)`); }

  if (deps >= 12) { score += 5; reasons.push(`${deps} dependency links`); }
  else if (deps >= 4) { score += 3; }
  else if (deps >= 1) { score += 1; }

  if (mag === 'large') { score += 6; reasons.push('large change magnitude'); }
  else if (mag === 'medium') { score += 3; }
  else { score += 1; }

  if (risk === 'high') { score += 5; reasons.push('high regression risk'); }
  else if (risk === 'medium') { score += 2; }

  if (criteria >= 6) { score += 4; reasons.push(`${criteria} acceptance criteria`); }
  else if (criteria >= 3) { score += 2; }

  if (failing >= 3) { score += 3; reasons.push(`${failing} failing tests`); }
  else if (failing >= 1) { score += 1; }

  if (normMode === 'CREATE' || normMode === 'UPGRADE') {
    score += 2;
    reasons.push(`mode=${normMode}`);
  } else if (normMode === 'DEBUG' && failing > 0) {
    score += 1;
    reasons.push('active debug failures');
  }

  let band = 'tiny';
  let steps = 5;
  let toolCalls = 10;
  let maxLoops = 1;
  let maxAiCalls = 3;
  let maxDeterministic = 2;
  let maxElapsedMs = 60_000;
  let maxFiles = 4;

  if (score >= 22) {
    band = 'large';
    steps = 18;
    toolCalls = 40;
    maxLoops = 4;
    maxAiCalls = 12;
    maxDeterministic = 5;
    maxElapsedMs = 360_000;
    maxFiles = 20;
  } else if (score >= 13) {
    band = 'medium';
    steps = 12;
    toolCalls = 24;
    maxLoops = 3;
    maxAiCalls = 7;
    maxDeterministic = 4;
    maxElapsedMs = 240_000;
    maxFiles = 10;
  } else if (score >= 6) {
    band = 'small';
    steps = 8;
    toolCalls = 16;
    maxLoops = 2;
    maxAiCalls = 4;
    maxDeterministic = 3;
    maxElapsedMs = 120_000;
    maxFiles = 6;
  }

  // Account for already-spent prior repairs (do not give endless fresh retries)
  if (prior > 0) {
    maxLoops = Math.max(1, maxLoops - Math.min(prior, Math.max(0, maxLoops - 1)));
    reasons.push(`${prior} prior repair(s) accounted`);
  }

  // Respect explicit caller / provider / time caps (strictly monotonic downward when tighter)
  if (providerBudget && typeof providerBudget === 'object') {
    if (Number.isFinite(Number(providerBudget.maxAiCalls))) {
      maxAiCalls = Math.min(maxAiCalls, Math.max(1, Number(providerBudget.maxAiCalls)));
    }
    if (Number.isFinite(Number(providerBudget.remainingAiCalls))) {
      maxAiCalls = Math.min(maxAiCalls, Math.max(1, Number(providerBudget.remainingAiCalls)));
    }
    if (Number.isFinite(Number(providerBudget.maxLoops))) {
      maxLoops = Math.min(maxLoops, Math.max(0, Number(providerBudget.maxLoops)));
    }
    if (Number.isFinite(Number(providerBudget.maxElapsedMs))) {
      maxElapsedMs = Math.min(maxElapsedMs, Math.max(BUDGET_HARD_CAPS.minElapsedMs, Number(providerBudget.maxElapsedMs)));
    }
    if (Number.isFinite(Number(providerBudget.maxSteps))) {
      steps = Math.min(steps, Math.max(BUDGET_HARD_CAPS.minSteps, Number(providerBudget.maxSteps)));
    }
    if (Number.isFinite(Number(providerBudget.maxToolCalls))) {
      toolCalls = Math.min(toolCalls, Math.max(BUDGET_HARD_CAPS.minToolCalls, Number(providerBudget.maxToolCalls)));
    }
  } else if (Number.isFinite(Number(providerBudget)) && providerBudget !== null) {
    maxAiCalls = Math.min(maxAiCalls, Math.max(1, Number(providerBudget)));
  }

  if (Number.isFinite(Number(maxMinutes)) && maxMinutes !== null && Number(maxMinutes) > 0) {
    maxElapsedMs = Math.min(maxElapsedMs, Math.round(Number(maxMinutes) * 60_000));
  }

  // Respect explicit environment overrides so existing tests & operator settings stay deterministic
  if (respectEnv && process.env.IMPROVE_MAX_CORRECTIONS !== undefined && process.env.IMPROVE_MAX_CORRECTIONS !== '') {
    maxLoops = Number(process.env.IMPROVE_MAX_CORRECTIONS);
  }
  if (respectEnv && process.env.TASK_MAX_AI_CALLS !== undefined && process.env.TASK_MAX_AI_CALLS !== '') {
    maxAiCalls = Number(process.env.TASK_MAX_AI_CALLS);
  }

  const bounded = {
    band,
    complexityScore: score,
    mode: normMode,
    steps: clamp(steps, BUDGET_HARD_CAPS.minSteps, BUDGET_HARD_CAPS.maxSteps, 8),
    toolCalls: clamp(toolCalls, BUDGET_HARD_CAPS.minToolCalls, BUDGET_HARD_CAPS.maxToolCalls, 16),
    maxLoops: clamp(maxLoops, BUDGET_HARD_CAPS.minLoops, BUDGET_HARD_CAPS.maxLoops, 2),
    maxAiCalls: clamp(maxAiCalls, BUDGET_HARD_CAPS.minAiCalls, BUDGET_HARD_CAPS.maxAiCalls, 4),
    maxDeterministic: clamp(maxDeterministic, BUDGET_HARD_CAPS.minDeterministic, BUDGET_HARD_CAPS.maxDeterministic, 3),
    maxElapsedMs: clamp(maxElapsedMs, BUDGET_HARD_CAPS.minElapsedMs, BUDGET_HARD_CAPS.maxElapsedMs, 120_000),
    ms: clamp(maxElapsedMs, BUDGET_HARD_CAPS.minElapsedMs, BUDGET_HARD_CAPS.maxElapsedMs, 120_000),
    maxFiles: clamp(maxFiles, BUDGET_HARD_CAPS.minFiles, BUDGET_HARD_CAPS.maxFiles, 6),
    factors: {
      relatedFiles: files,
      dependencyCount: deps,
      changeMagnitude: mag,
      regressionRisk: risk,
      acceptanceCriteriaCount: criteria,
      failingTests: failing,
      priorRepairs: prior,
    },
    rationale: reasons.length
      ? `${band} budget (score ${score}): ${reasons.join(', ')}`
      : `${band} budget (score ${score}): small focused task`,
  };

  return bounded;
}

export default {
  BUDGET_HARD_CAPS,
  computeAdaptiveBudget,
};

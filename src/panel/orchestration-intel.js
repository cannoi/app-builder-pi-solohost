/**
 * Phase 4 — Intelligent AI Orchestration helpers (lightweight, deterministic-first).
 * Does not replace AI Provider Hub. Advises model tier and whether AI is needed.
 */

/** Classify task difficulty for routing. */
export function classifyTaskDifficulty(task = {}, result = null) {
  const kind = task?.kind || task?.spec?.kind || 'code';
  if (kind === 'verify') return 'low';
  const goal = String(task?.spec?.goal || task?.goal || task?.title || '');
  const errors = Array.isArray(result?.errors) ? result.errors.length : 0;
  const files = Array.isArray(result?.filesChanged) ? result.filesChanged.length : 0;
  if (/migrat|auth|security|payment|schema|refactor/i.test(goal) || errors > 3 || files > 8) return 'high';
  if (/ui|style|copy|label|i18n|typo|rename/i.test(goal) || errors <= 1) return 'low';
  return 'medium';
}

/**
 * Recommend whether to skip AI evaluator (deterministic already conclusive).
 */
export function shouldSkipAiEvaluator({ result, deterministic } = {}) {
  if (deterministic?.resolved && deterministic.decision === 'passed') return true;
  if (result?.dareApplied) return true; // just applied DARE; re-run checks first
  if (result?.status === 'passed' && Array.isArray(result.checks) && result.checks.length
      && result.checks.every((c) => c.pass === true || c.skipped === true)
      && !(result.errors || []).length) {
    return true;
  }
  return false;
}

/**
 * Suggest provider routing preference (hint only — Hub still decides).
 * @returns {'fast'|'balanced'|'strong'}
 */
export function suggestModelTier(difficulty = 'medium', { rateLimited = false } = {}) {
  if (rateLimited) return 'fast';
  if (difficulty === 'high') return 'strong';
  if (difficulty === 'low') return 'fast';
  return 'balanced';
}

/**
 * Context reuse: if source hash unchanged and prior analysis exists, reuse.
 */
export function canReuseAnalysis({ sourceHash, priorSourceHash, priorAnalysis } = {}) {
  if (!sourceHash || !priorSourceHash || !priorAnalysis) return false;
  return sourceHash === priorSourceHash;
}

export default {
  classifyTaskDifficulty,
  shouldSkipAiEvaluator,
  suggestModelTier,
  canReuseAnalysis,
};

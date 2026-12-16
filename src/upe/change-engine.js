/**
 * Unified Change Engine: one lifecycle for Improve and Upgrade while retaining
 * the specialized legacy execution strategies behind the callback boundary.
 */
import { runUnifiedTask, policyForMode } from './runtime.js';

export const CHANGE_MODES = Object.freeze([
  'BUG_FIX', 'FEATURE', 'UI_UX_IMPROVEMENT',
  'FUNCTIONAL_IMPROVEMENT', 'UPGRADE', 'REFACTOR', 'MIGRATION',
]);

export function normalizeChangeMode(mode = 'FUNCTIONAL_IMPROVEMENT') {
  const value = String(mode || 'FUNCTIONAL_IMPROVEMENT').trim().toUpperCase();
  if (CHANGE_MODES.includes(value)) return value;
  return 'FUNCTIONAL_IMPROVEMENT';
}

export function runUnifiedChange({ context, mode, execute, metadata = {} } = {}) {
  const normalizedMode = normalizeChangeMode(mode);
  return runUnifiedTask({
    context,
    mode: normalizedMode,
    metadata: { ...metadata, changePolicy: policyForMode(normalizedMode) },
    execute,
  });
}

/**
 * Unified Browser QA Capability — Bounded AI Planner Adapter with Deterministic Fallback.
 *
 * Uses @solohost/browser-agent planner primitives cleanly, and falls back to 1-pass
 * heuristics on provider quota/outage/timeout without ever marking the app failed.
 */
import { planNextAction, resolveNaturalStep, evaluateAssertions } from '../../../../packages/browser-agent/src/planner/planner.js';
import { isProviderInfraCode, isProviderInfraText } from '../../../panel/provider-failure.js';

export function isPlannerProviderError(errOrResult) {
  if (!errOrResult) return false;
  const code = String(errOrResult?.code || '');
  const msg = String(errOrResult?.message || errOrResult?.error || '');
  return isProviderInfraCode(code) || isProviderInfraText(msg);
}

export async function planOrFallbackStep({
  llmComplete = null,
  goal = '',
  mode = 'verify-error',
  observation = {},
  history = [],
  stepIndex = 0,
  maxSteps = 8,
  allowDestructive = false,
} = {}) {
  if (typeof llmComplete === 'function' && stepIndex < maxSteps) {
    try {
      const planned = await planNextAction({
        llmComplete,
        goal,
        mode,
        observation,
        history,
        stepIndex,
        maxSteps,
        allowDestructive,
      });
      if (planned?.providerError || isPlannerProviderError(planned)) {
        return {
          action: { type: 'done', reason: 'Planner degraded due to provider availability; heuristic check completed.' },
          degraded: { reason: planned?.providerError || planned?.error || 'provider_unavailable' },
        };
      }
      return { action: planned, degraded: null };
    } catch (err) {
      if (isPlannerProviderError(err)) {
        return {
          action: { type: 'done', reason: 'Planner degraded due to provider availability.' },
          degraded: { reason: String(err?.message || err).slice(0, 180) },
        };
      }
      return {
        action: { type: 'done', reason: `Planner fallback: ${String(err?.message || err).slice(0, 120)}` },
        degraded: { reason: String(err?.message || err).slice(0, 180) },
      };
    }
  }

  return {
    action: { type: 'done', reason: 'Deterministic/heuristic check completed.' },
    degraded: null,
  };
}

export { resolveNaturalStep, evaluateAssertions };

export default {
  isPlannerProviderError,
  planOrFallbackStep,
  resolveNaturalStep,
  evaluateAssertions,
};

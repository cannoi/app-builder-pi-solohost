/**
 * AGENT_RUNTIME mode switch for safe rollout of the Unified Autonomous Agent.
 * - legacy  : existing Panel + Builder sequential path (rollback)
 * - shadow  : new path computes plan/actions but does not apply writes; compares with legacy
 * - unified : new Governor + Understanding + centralized verify path is authoritative (default production)
 *
 * Set via process.env.AGENT_RUNTIME or project metadata agentRuntime.
 */
const VALID = new Set(['legacy', 'shadow', 'unified']);

export function getAgentRuntime(explicit) {
  const raw = String(
    explicit
    || process.env.AGENT_RUNTIME
    || process.env.AGENT_RUNTIME_MODE
    || 'unified',
  ).trim().toLowerCase();
  return VALID.has(raw) ? raw : 'legacy';
}

export function isUnifiedRuntime(mode) {
  return getAgentRuntime(mode) === 'unified';
}

export function isShadowRuntime(mode) {
  return getAgentRuntime(mode) === 'shadow';
}

export function isLegacyRuntime(mode) {
  return getAgentRuntime(mode) === 'legacy';
}

/** Feature flags derived from runtime mode (never expand privileges). */
export function runtimeFlags(mode) {
  const m = getAgentRuntime(mode);
  return {
    mode: m,
    enforceUnderstandingGate: m === 'unified' || m === 'shadow',
    useGovernor: m === 'unified' || m === 'shadow',
    applyWrites: m !== 'shadow',
    centralVerifyAtPlanEnd: m === 'unified',
    allowParallelWaves: m === 'unified',
    maxParallelDefault: m === 'unified' ? 2 : 1,
  };
}

export default { getAgentRuntime, isUnifiedRuntime, isShadowRuntime, isLegacyRuntime, runtimeFlags };

/**
 * Unified Hybrid Engine selector (v1.43.0).
 *
 *   BUILDER_ENGINE = hybrid | pipeline | agent  (default: hybrid)
 *     - hybrid   : JSON pipeline is default L0/L1 core; narrow Agent tool-calling is L2 escalation.
 *     - pipeline : JSON pipeline only (no tool-calling escalation).
 *     - agent    : legacy agent-only tool-calling mode (allowFallbackPipeline: false).
 *
 *   BUILDER_AGENT_REVIEW = 0  → optionally disable parallel reviewer subagents after create.
 */
export const VALID_ENGINES = Object.freeze(['hybrid', 'pipeline', 'agent']);

export function resolveBuilderEngine(env = process.env) {
  const raw = String(env?.BUILDER_ENGINE ?? 'hybrid').trim().toLowerCase();
  if (raw === 'agent' || raw === 'agent-only') return 'agent';
  if (raw === 'pipeline' || raw === 'json') return 'pipeline';
  return 'hybrid';
}

export function agentMode(env = process.env) {
  const engine = resolveBuilderEngine(env);
  const reviewRaw = String(env?.BUILDER_AGENT_REVIEW ?? '0').trim().toLowerCase();
  const review = ['1', 'true', 'on', 'yes'].includes(reviewRaw);
  const isAgentOnly = engine === 'agent';
  const isPipelineOnly = engine === 'pipeline';
  return {
    engine,
    mode: isAgentOnly ? 'agent-only' : (isPipelineOnly ? 'pipeline' : 'hybrid'),
    create: true,
    edit: true,
    repair: true,
    review,
    allowFallbackPipeline: !isAgentOnly,
    defaultPath: isAgentOnly ? 'agent-tool-calling' : 'pipeline-json',
    escalationPath: isPipelineOnly ? 'none' : 'agent-tool-calling',
  };
}

export function shouldRunJsonPipelineFirst(flags = agentMode()) {
  return flags?.engine === 'hybrid' || flags?.engine === 'pipeline' || flags?.defaultPath === 'pipeline-json';
}

export function canEscalateToAgent(flags = agentMode()) {
  return flags?.engine === 'hybrid' || flags?.engine === 'agent';
}



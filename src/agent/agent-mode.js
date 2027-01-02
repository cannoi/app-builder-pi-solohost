/**
 * Unified Agent Engine selector.
 *
 *   BUILDER_ENGINE = hybrid | pipeline | agent  (default: hybrid)
 *     - hybrid   : CREATE runs Native Tool-calling First (no silent JSON/file-block fallback);
 *                  IMPROVE/UPGRADE/FIX retain deterministic recipes & narrow L1 JSON maintenance.
 *     - pipeline : explicit legacy JSON pipeline mode for CREATE and maintenance.
 *     - agent    : agent-only tool-calling mode across CREATE and maintenance.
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
    createEngine: isPipelineOnly ? 'pipeline-json' : 'tool-calling',
    allowFallbackPipeline: false,
    allowRecipeForEdit: !isAgentOnly,
    defaultPath: isPipelineOnly ? 'pipeline-json' : 'agent-tool-calling',
    escalationPath: isPipelineOnly ? 'none' : 'agent-tool-calling',
  };
}

export function shouldRunToolFirstForCreate(flags = agentMode()) {
  return flags?.createEngine === 'tool-calling' || flags?.defaultPath === 'agent-tool-calling';
}

/**
 * Legacy helper for CREATE path selection.
 * Returns true ONLY when BUILDER_ENGINE=pipeline is explicitly requested.
 */
export function shouldRunJsonPipelineFirst(flags = agentMode()) {
  return flags?.engine === 'pipeline' || flags?.createEngine === 'pipeline-json';
}

/**
 * Keeps deterministic recipes and narrow L1 JSON patches enabled for IMPROVE / UPGRADE / FIX
 * unless BUILDER_ENGINE=agent is explicitly configured.
 */
export function shouldRunJsonFirstForMaintenance(flags = agentMode()) {
  return flags?.engine === 'hybrid' || flags?.engine === 'pipeline' || flags?.allowRecipeForEdit === true;
}

export function canEscalateToAgent(flags = agentMode()) {
  return flags?.engine === 'hybrid' || flags?.engine === 'agent';
}

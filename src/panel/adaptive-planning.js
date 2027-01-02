/**
 * Adaptive Planning, Capability Profiling & Continuous Project Contract helpers (v1.51.12-opt).
 *
 * Reuses existing model-strength tiers, TaskContractV3, Mission, Blueprint, UPTC,
 * and completed-work-lock without duplicating Planner / Coordinator / Agent pipelines.
 */
import { modelTier as resolveModelTier, modelTierRank, isWeakCodingModel } from '../ai/hub/model-strength.js';

export const MAX_PER_CALL_TIMEOUT_MS = 90_000;

export const EVIDENCE_STATUSES = Object.freeze({
  VERIFIED_SOURCE: 'verified_source',
  VERIFIED_RUNTIME: 'verified_runtime',
  INFERRED: 'inferred',
  UNVERIFIED: 'unverified',
});

export const QA_STATUSES = Object.freeze({
  PASS: 'PASS',
  FAIL: 'FAIL',
  NOT_TESTED: 'NOT_TESTED',
  BLOCKED: 'BLOCKED',
  PARTIAL: 'PARTIAL',
});

const SOURCE_TOOLS = new Set([
  'tree',
  'read_file',
  'search_code',
  'outline',
  'project_stats',
  'find_relevant_files',
  'check_backend_contract',
  'get_project',
  'inspect_selected_element',
  'inspect_import_graph',
  'inspect_routes',
  'analyze_impact',
  'find_callers',
  'trace_execution_flow',
  'get_intelligence_map',
]);

const RUNTIME_TOOLS = new Set([
  'get_preview_logs',
  'get_browser_checks',
  'get_test_results',
  'get_jobs',
  'inspect_app_db',
  'start_preview',
]);

/**
 * Capability-based model profiling (does NOT rely solely on model name or param count).
 * Observed runtime telemetry (errorRate, invalidJsonRate, toolFailureRate, avgLatencyMs)
 * can dynamically downgrade a nominally strong model to balanced/weak.
 */
export function profileModelCapability({
  modelId = '',
  modelSelection = null,
  supportsTools = null,
  contextWindow = null,
  history = null,
} = {}) {
  const resolvedId = String(modelId || modelSelection?.ref || modelSelection?.model || 'auto').trim();
  const cleanId = resolvedId.includes(':') ? resolvedId.split(':').slice(1).join(':') : resolvedId;
  const tier = resolveModelTier(cleanId);
  const rank = modelTierRank(cleanId);
  const nominalWeak = isWeakCodingModel(cleanId) || tier === 'C';

  const obsCalls = Number(history?.calls || 0);
  const obsErrorRate = Number(history?.errorRate ?? 0);
  const obsInvalidJsonRate = Number(history?.invalidJsonRate ?? 0);
  const obsToolFailRate = Number(history?.toolFailureRate ?? 0);
  const obsAvgLatencyMs = Number(history?.avgLatencyMs ?? 0);
  const hasObserved = obsCalls >= 2;

  let capabilityLevel = nominalWeak ? 'weak' : (rank >= 3 ? 'strong' : 'balanced');
  const reasons = [];

  if (nominalWeak) {
    reasons.push(`tier_${tier}_compact_model`);
  } else if (rank >= 3) {
    reasons.push(`tier_${tier}_multi_file_capable`);
  } else {
    reasons.push(`tier_${tier}_balanced`);
  }

  // Dynamic downgrade when actual runtime behavior reveals weak adherence
  if (hasObserved) {
    if (obsInvalidJsonRate >= 0.35 || obsToolFailRate >= 0.4 || obsErrorRate >= 0.5) {
      capabilityLevel = 'weak';
      reasons.push('observed_reliability_downgrade');
    } else if ((obsInvalidJsonRate >= 0.15 || obsToolFailRate >= 0.2 || obsErrorRate >= 0.25 || obsAvgLatencyMs >= 45_000) && capabilityLevel === 'strong') {
      capabilityLevel = 'balanced';
      reasons.push('observed_latency_or_schema_downgrade');
    }
  }

  if (supportsTools === false && capabilityLevel === 'strong') {
    capabilityLevel = 'balanced';
    reasons.push('no_native_tool_calling');
  }

  if (Number.isFinite(contextWindow) && contextWindow > 0 && contextWindow < 16_000) {
    capabilityLevel = 'weak';
    reasons.push('small_context_window');
  }

  const maxFilesPerBatch = capabilityLevel === 'weak' ? 2 : (capabilityLevel === 'balanced' ? 4 : 6);
  const maxContextChars = capabilityLevel === 'weak' ? 10_000 : (capabilityLevel === 'balanced' ? 18_000 : 28_000);
  const toolResultBudgetChars = capabilityLevel === 'weak' ? 6_000 : (capabilityLevel === 'balanced' ? 14_000 : 24_000);

  return {
    modelId: resolvedId,
    modelTier: tier,
    capabilityLevel,
    supportsTools: supportsTools !== false,
    maxFilesPerBatch,
    maxContextChars,
    toolResultBudgetChars,
    multiFileSynthesis: capabilityLevel !== 'weak',
    structuredJsonReliable: capabilityLevel !== 'weak' && (!hasObserved || obsInvalidJsonRate < 0.25),
    basis: hasObserved ? 'observed_and_tier' : 'tier_heuristic',
    reasons,
    observed: hasObserved ? {
      calls: obsCalls,
      errorRate: Number(obsErrorRate.toFixed(3)),
      invalidJsonRate: Number(obsInvalidJsonRate.toFixed(3)),
      toolFailureRate: Number(obsToolFailRate.toFixed(3)),
      avgLatencyMs: Math.round(obsAvgLatencyMs),
    } : null,
  };
}

/**
 * Select adaptive planning strategy (`one_shot` | `progressive` | `hybrid`).
 * - Never skips planning for weak models.
 * - Never forces wasteful extra passes on clear requests with strong models.
 * - Keeps per-call timeout strictly capped at 90s; uses checkpoints for multi-step synthesis.
 */
export function selectPlanningStrategy({
  goal = '',
  isExistingApp = false,
  isNewApp = false,
  fileCount = 0,
  capability = null,
  hasRuntimeUnknowns = false,
  hasHighRisk = false,
  priorCheckpoint = null,
  estimatedTasks = 0,
} = {}) {
  const cap = capability || profileModelCapability();
  const text = String(goal || '');
  const wordCount = text.trim() ? text.trim().split(/\s+/).length : 0;
  const isComplexGoal = wordCount >= 45
    || estimatedTasks >= 6
    || /(?:architecture|refactor|migration|security|database|multi-?user|auth|payment|upgrade|toàn bộ|hệ thống|kiến trúc|bảo mật|cơ sở dữ liệu|nâng cấp)/iu.test(text);
  const isLargeRepo = Number(fileCount) >= 25;
  const hasUncertainty = Boolean(hasRuntimeUnknowns)
    || /\b(?:unknown|maybe|not sure|investigate|debug|why|intermittent|không rõ|tại sao|điều tra|chưa chắc)\b/iu.test(text);

  let mode = 'one_shot';
  let reason = 'clear_scoped_request';

  if (cap.capabilityLevel === 'weak') {
    mode = (hasUncertainty && isExistingApp) ? 'hybrid' : 'progressive';
    reason = 'weak_or_struggling_model_needs_checkpointed_steps';
  } else if (isLargeRepo || (isComplexGoal && isExistingApp) || (priorCheckpoint?.phase === 'in_progress')) {
    mode = hasUncertainty ? 'hybrid' : 'progressive';
    reason = priorCheckpoint?.phase === 'in_progress'
      ? 'resuming_from_planning_checkpoint'
      : 'large_or_complex_scope_benefits_from_progressive_checkpoints';
  } else if (hasUncertainty && isExistingApp) {
    mode = 'hybrid';
    reason = 'partial_evidence_plan_verified_scope_and_investigate_unknowns';
  } else if (isNewApp && isComplexGoal) {
    mode = 'progressive';
    reason = 'complex_new_app_requires_phased_verification';
  } else {
    mode = 'one_shot';
    reason = 'clear_request_with_capable_model_single_deep_pass';
  }

  const requiresCheckpoints = mode !== 'one_shot';
  const criticEnabled = Boolean(hasHighRisk || isComplexGoal || mode === 'progressive' || cap.capabilityLevel === 'weak');

  return {
    mode,
    reason,
    capabilityLevel: cap.capabilityLevel,
    modelTier: cap.modelTier,
    maxFilesPerBatch: cap.maxFilesPerBatch,
    requiresCheckpoints,
    criticEnabled,
    allowParallelWaves: cap.capabilityLevel === 'strong' && !hasHighRisk,
    perCallTimeoutMs: MAX_PER_CALL_TIMEOUT_MS,
    checkpointPolicy: requiresCheckpoints ? 'persist_each_synthesis_step' : 'on_handoff',
    evidenceRequirements: {
      requireSourceRefs: isExistingApp || Number(fileCount) > 0,
      markUnknownsExplicitly: mode === 'hybrid' || hasUncertainty,
    },
  };
}

/**
 * Classify an evidence ledger entry or tool observation honestly.
 */
export function classifyEvidenceItem(item = {}) {
  const tool = String(item?.tool || '').trim().toLowerCase();
  const explicit = String(item?.verificationStatus || '').trim().toLowerCase();
  if (Object.values(EVIDENCE_STATUSES).includes(explicit)) return explicit;
  if (item?.ok === false || item?.error) return EVIDENCE_STATUSES.UNVERIFIED;
  if (SOURCE_TOOLS.has(tool)) return EVIDENCE_STATUSES.VERIFIED_SOURCE;
  if (RUNTIME_TOOLS.has(tool)) return EVIDENCE_STATUSES.VERIFIED_RUNTIME;
  if (item?.path && item?.lines) return EVIDENCE_STATUSES.VERIFIED_SOURCE;
  if (item?.inferred === true) return EVIDENCE_STATUSES.INFERRED;
  return EVIDENCE_STATUSES.UNVERIFIED;
}

/**
 * Summarize evidence confidence counts so Planner/Coordinator never blur facts vs guesses.
 */
export function summarizeEvidenceConfidence(evidenceLedger = []) {
  const counts = {
    verified_source: 0,
    verified_runtime: 0,
    inferred: 0,
    unverified: 0,
  };
  for (const item of Array.isArray(evidenceLedger) ? evidenceLedger : []) {
    const status = classifyEvidenceItem(item);
    counts[status] = (counts[status] || 0) + 1;
  }
  return counts;
}

/**
 * Create a durable intermediate planning checkpoint so weak models or multi-turn
 * progressive planning never drop verified facts or decisions.
 */
export function buildPlanningCheckpoint({
  missionId = null,
  projectKey = '_general',
  strategy = null,
  goal = '',
  verifiedFacts = [],
  decisions = [],
  openQuestions = [],
  partialTasks = [],
  phase = 'completed',
  evidenceLedger = [],
} = {}) {
  const dedupeStrings = (arr, limit = 30) => [...new Set(
    (Array.isArray(arr) ? arr : [])
      .map((x) => String(typeof x === 'string' ? x : (x?.summary || x?.text || x?.conclusion || '')).trim())
      .filter(Boolean),
  )].slice(0, limit);

  return {
    version: 1,
    missionId: missionId ? String(missionId) : null,
    projectKey: String(projectKey || '_general'),
    strategyMode: strategy?.mode || 'one_shot',
    phase: ['collecting', 'in_progress', 'synthesizing', 'completed'].includes(phase) ? phase : 'completed',
    goal: String(goal || '').slice(0, 1200),
    verifiedFacts: dedupeStrings(verifiedFacts, 40),
    decisions: dedupeStrings(decisions, 25),
    openQuestions: dedupeStrings(openQuestions, 20),
    partialTaskIds: (Array.isArray(partialTasks) ? partialTasks : []).map((t) => String(t?.id || '')).filter(Boolean).slice(0, 60),
    evidenceSummary: summarizeEvidenceConfidence(evidenceLedger),
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Merge two planning checkpoints without losing previously verified facts or decisions.
 */
export function mergePlanningCheckpoint(prev = null, next = null) {
  if (!prev) return next ? buildPlanningCheckpoint(next) : null;
  if (!next) return prev;
  return buildPlanningCheckpoint({
    missionId: next.missionId || prev.missionId,
    projectKey: next.projectKey || prev.projectKey,
    strategy: next.strategy || { mode: next.strategyMode || prev.strategyMode || 'one_shot' },
    goal: prev.goal || next.goal,
    verifiedFacts: [...(prev.verifiedFacts || []), ...(next.verifiedFacts || [])],
    decisions: [...(prev.decisions || []), ...(next.decisions || [])],
    openQuestions: Array.isArray(next.openQuestions) ? next.openQuestions : (prev.openQuestions || []),
    partialTasks: [
      ...(Array.isArray(prev.partialTaskIds) ? prev.partialTaskIds.map((id) => ({ id })) : []),
      ...(Array.isArray(next.partialTasks) ? next.partialTasks : (Array.isArray(next.partialTaskIds) ? next.partialTaskIds.map((id) => ({ id })) : [])),
    ],
    phase: next.phase || prev.phase || 'completed',
    evidenceLedger: next.evidenceLedger || [],
  });
}

/**
 * Consolidate a Continuous Project Contract snapshot from existing Mission / PlanSpec /
 * TaskContractV3 / completed-work-lock records (single source of truth).
 */
export function buildContinuousContractSnapshot({
  originalGoal = '',
  language = 'English',
  functionalRequirements = [],
  nonFunctionalRequirements = [],
  allowedPaths = [],
  protectedPaths = ['.env*', '.git/**', 'node_modules/**'],
  decisions = [],
  tasks = [],
  lockedPaths = [],
  openIssues = [],
  conflicts = [],
  planningStrategy = null,
} = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  const completedWork = list.filter((t) => t?.status === 'passed').map((t) => ({
    id: String(t.id),
    title: String(t.title || ''),
    filesChanged: Array.isArray(t.result?.filesChanged) ? t.result.filesChanged.slice(0, 20) : [],
    unverified: Boolean(t.result?.unverified),
  }));
  const pendingWork = list.filter((t) => t?.status !== 'passed' && t?.status !== 'skipped').map((t) => ({
    id: String(t.id),
    title: String(t.title || ''),
    status: String(t.status || 'pending'),
    dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn : [],
  }));
  const taskLinks = list.map((t) => ({
    taskId: String(t.id || ''),
    goalRef: String(originalGoal || '').slice(0, 140),
    acceptanceCount: Array.isArray(t.spec?.acceptance || t.acceptance) ? (t.spec?.acceptance || t.acceptance).length : 0,
    targets: (t.targets || t.spec?.targets || []).map((x) => String(x?.path || x)).filter(Boolean).slice(0, 12),
  }));

  return {
    version: 1,
    originalGoal: String(originalGoal || '').trim().slice(0, 2000),
    language: String(language || 'English'),
    functionalRequirements: [...new Set((functionalRequirements || []).map(String).filter(Boolean))].slice(0, 40),
    nonFunctionalRequirements: [...new Set((nonFunctionalRequirements || []).map(String).filter(Boolean))].slice(0, 20),
    allowedPaths: [...new Set((allowedPaths || []).map(String).filter(Boolean))].slice(0, 80),
    protectedPaths: [...new Set([...(protectedPaths || []), ...(lockedPaths || [])].map(String).filter(Boolean))].slice(0, 100),
    decisions: [...new Set((decisions || []).map(String).filter(Boolean))].slice(0, 30),
    completedWork,
    pendingWork,
    openIssues: [...new Set((openIssues || []).map(String).filter(Boolean))].slice(0, 25),
    conflicts: Array.isArray(conflicts) ? conflicts.slice(0, 20) : [],
    taskLinks,
    strategyMode: planningStrategy?.mode || 'one_shot',
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Deterministic continuity guard run on replan / split / edit.
 * Ensures original goal, already-passed tasks, and final verification are never silently dropped.
 */
export function validateContractContinuity(prevTasks = [], nextTasks = [], { originalGoal = '', protectedPaths = [] } = {}) {
  const prevList = Array.isArray(prevTasks) ? prevTasks : [];
  const nextList = Array.isArray(nextTasks) ? nextTasks : [];
  const nextIds = new Set(nextList.map((t) => String(t?.id || '')));
  const nextPassedIds = new Set(nextList.filter((t) => t?.status === 'passed').map((t) => String(t?.id || '')));
  const issues = [];

  for (const prev of prevList) {
    if (prev?.status === 'passed') {
      const id = String(prev.id || '');
      if (!nextIds.has(id)) {
        issues.push({ code: 'DROPPED_PASSED_TASK', taskId: id, detail: `Passed task "${id}" disappeared during plan update.` });
      } else if (!nextPassedIds.has(id)) {
        issues.push({ code: 'REGRESSED_PASSED_TASK', taskId: id, detail: `Passed task "${id}" lost its passed status.` });
      }
    }
  }

  const hasVerify = nextList.some((t) => (t?.spec?.kind || t?.kind) === 'verify');
  if (!hasVerify && nextList.length > 0) {
    issues.push({ code: 'MISSING_FINAL_VERIFY', detail: 'Updated plan is missing a final verification task.' });
  }

  // Flag protected-path edits only when explicitly marked as target
  const protectedSet = new Set((protectedPaths || []).map((p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '')));
  for (const t of nextList) {
    if (t?.status === 'passed') continue;
    for (const tgt of (t?.targets || t?.spec?.targets || [])) {
      const p = String(tgt?.path || tgt || '').replace(/\\/g, '/').replace(/^\.\//, '');
      if (p && protectedSet.has(p)) {
        issues.push({ code: 'PROTECTED_PATH_TARGETED', taskId: String(t.id || ''), path: p, detail: `Task "${t.id}" targets locked/protected path "${p}".` });
      }
    }
  }

  return {
    ok: issues.length === 0,
    originalGoalPreserved: Boolean(String(originalGoal || '').trim()) || prevList.length === 0,
    issues,
  };
}

/**
 * Compact & normalize tool results according to the active model capability profile
 * so weak models receive clear bounded evidence instead of overwhelming raw JSON blobs.
 */
export function normalizeToolResultForCapability(toolName, rawData, capability = null, { ok = true, error = null } = {}) {
  const cap = capability || profileModelCapability();
  const status = !ok ? 'error' : (rawData == null ? 'empty' : 'ok');
  const verificationStatus = classifyEvidenceItem({ tool: toolName, ok, error });

  if (!ok) {
    return {
      tool: String(toolName || ''),
      status,
      verificationStatus,
      ok: false,
      error: String(error || 'Tool call failed').slice(0, 400),
    };
  }

  const perToolMax = cap.capabilityLevel === 'weak' ? 1800 : (cap.capabilityLevel === 'balanced' ? 4000 : 8000);
  const serialized = typeof rawData === 'string' ? rawData : JSON.stringify(rawData);
  const truncated = serialized.length > perToolMax;

  return {
    tool: String(toolName || ''),
    status: truncated ? 'truncated' : 'ok',
    verificationStatus,
    ok: true,
    ...(truncated ? { truncated: true, originalChars: serialized.length } : {}),
    data: truncated ? serialized.slice(0, perToolMax) : rawData,
  };
}

export default {
  MAX_PER_CALL_TIMEOUT_MS,
  EVIDENCE_STATUSES,
  QA_STATUSES,
  profileModelCapability,
  selectPlanningStrategy,
  classifyEvidenceItem,
  summarizeEvidenceConfidence,
  buildPlanningCheckpoint,
  mergePlanningCheckpoint,
  buildContinuousContractSnapshot,
  validateContractContinuity,
  normalizeToolResultForCapability,
};

/**
 * Unified Agent Communication Protocol — Task Contract + Builder Response (v1).
 * Panel → Builder handoff schema with validation, planHash, scope deny-by-default.
 */
import { createHash } from 'node:crypto';

export const CONTRACT_VERSION = '1.0';

const VALID_STATUS = new Set(['accepted', 'running', 'passed', 'failed', 'blocked']);

/** Build a stable plan hash from mission plan elements (tasks + scope + acceptance + optional blueprintHash). */
export function computePlanHash({ title = '', goal = '', planVersion = 1, tasks = [], blueprintHash = null } = {}) {
  const payload = JSON.stringify({
    title: String(title || ''),
    goal: String(goal || ''),
    planVersion: Number(planVersion || 1),
    ...(blueprintHash ? { blueprintHash: String(blueprintHash) } : {}),
    tasks: (tasks || []).map((t) => {
      const kind = t.kind || t.spec?.kind || 'code';
      const taskGoal = t.goal || t.spec?.goal || t.title || '';
      const rawScope = t.scope || t.spec?.scope || {};
      const allowedPaths = Array.isArray(rawScope.allowedPaths) && rawScope.allowedPaths.length
        ? rawScope.allowedPaths.map(String)
        : ['**/*'];
      const forbiddenPaths = Array.isArray(rawScope.forbiddenPaths) ? rawScope.forbiddenPaths.map(String) : [];
      const acceptance = Array.isArray(t.acceptance)
        ? t.acceptance.map(String)
        : (Array.isArray(t.spec?.acceptance) ? t.spec.acceptance.map(String) : []);
      const dependsOn = Array.isArray(t.dependsOn) ? t.dependsOn.map(String) : [];
      return {
        id: String(t.id || ''),
        title: String(t.title || ''),
        kind,
        goal: String(taskGoal),
        scope: { allowedPaths, forbiddenPaths },
        acceptance,
        dependsOn,
      };
    }),
  });
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

/**
 * Build Mission Task Contract from Panel mission + task.
 */
export function buildTaskContract({
  mission,
  task,
  jobId = null,
  attempt = 1,
  evidencePack = null,
  completedTasksSummary = [],
  previousFailureEvidence = null,
  resourceBudget = null,
} = {}) {
  const spec = task?.spec || {};
  const scope = spec.scope || task?.scope || {};
  const allowedPaths = Array.isArray(scope.allowedPaths) ? scope.allowedPaths.map(String) : [];
  const forbiddenPaths = Array.isArray(scope.forbiddenPaths) ? scope.forbiddenPaths.map(String) : [];
  const targets = Array.isArray(spec.targets) && spec.targets.length
    ? spec.targets
    : (Array.isArray(task?.targets) ? task.targets : []);
  const acceptance = Array.isArray(spec.acceptance) && spec.acceptance.length
    ? spec.acceptance
    : (Array.isArray(task?.acceptance) ? task.acceptance : []);
  const kind = task?.kind || spec.kind || 'code';
  const blueprintHash = mission?.brief?.blueprintHash || mission?.planSpec?.blueprintHash || mission?.brief?.blueprint?.blueprintHash || null;
  const designPreset = mission?.brief?.blueprint?.designPreset || mission?.brief?.designPreset || null;
  const planHash = computePlanHash({
    title: mission?.title,
    goal: mission?.goal,
    planVersion: mission?.planVersion || 1,
    tasks: mission?.tasks || [],
    blueprintHash,
  });

  return {
    contractVersion: CONTRACT_VERSION,
    missionId: mission?.id || null,
    taskId: task?.id || null,
    jobId,
    projectId: mission?.projectId || null,
    planVersion: mission?.planVersion || 1,
    planHash,
    ...(blueprintHash ? { blueprintHash } : {}),
    ...(designPreset ? { designPreset } : {}),
    goal: String(spec.goal || task?.goal || task?.title || '').slice(0, 4000),
    title: String(task?.title || '').slice(0, 240),
    kind,
    scope: {
      allowedPaths,
      forbiddenPaths,
    },
    targets,
    dependencies: Array.isArray(task?.dependsOn) ? task.dependsOn.map(String) : [],
    acceptance: acceptance.map(String).slice(0, 20),
    contextRefs: {
      completedTasksSummary: (completedTasksSummary || []).slice(0, 8),
      evidencePack: evidencePack || null,
      previousFailureEvidence: previousFailureEvidence || null,
      language: mission?.language || 'English',
      missionGoal: String(mission?.goal || mission?.title || '').slice(0, 2000),
      ...(blueprintHash ? { blueprintRef: 'metadata/blueprint.json', blueprintHash, designPreset } : {}),
    },
    evidenceRefs: Array.isArray(spec.evidenceRefs) ? spec.evidenceRefs.slice(0, 12) : [],
    attempt: Number(attempt) || 1,
    resourceBudget: resourceBudget || {
      maxAiCalls: mission?.budget?.maxAiCalls ?? 80,
      maxMinutes: mission?.budget?.maxMinutes ?? 60,
      maxAttemptsPerTask: mission?.budget?.maxAttemptsPerTask ?? 2,
    },
    createdAt: new Date().toISOString(),
  };
}

/**
 * Validate Task Contract before Builder execution.
 * Code tasks require non-empty allowedPaths (deny-by-default).
 */
export function validateTaskContract(contract) {
  if (!contract || typeof contract !== 'object') {
    return { ok: false, reason: 'Contract must be an object.' };
  }
  if (contract.contractVersion !== CONTRACT_VERSION) {
    // soft allow unknown version with adapter note
    if (!contract.contractVersion) {
      return { ok: false, reason: 'contractVersion is required.' };
    }
  }
  if (!contract.missionId || !contract.taskId) {
    return { ok: false, reason: 'missionId and taskId are required.' };
  }
  if (!contract.goal || !String(contract.goal).trim()) {
    return { ok: false, reason: 'goal is required.' };
  }
  const kind = contract.kind || 'code';
  const allowed = contract.scope?.allowedPaths;
  if (kind !== 'verify') {
    if (!Array.isArray(allowed) || allowed.length === 0) {
      return { ok: false, reason: 'Code tasks require non-empty scope.allowedPaths (deny-by-default).' };
    }
  }
  if (!Array.isArray(contract.acceptance) || contract.acceptance.length === 0) {
    return { ok: false, reason: 'acceptance criteria required.' };
  }
  return { ok: true, contract };
}

/**
 * Migration / version adapter for legacy mission_task payloads lacking full v1.0 contract fields.
 */
export function legacyContractAdapter(rawPayload = {}) {
  if (!rawPayload || typeof rawPayload !== 'object') return null;
  if (rawPayload.contract && typeof rawPayload.contract === 'object') {
    const c = rawPayload.contract;
    return {
      ...c,
      contractVersion: c.contractVersion || CONTRACT_VERSION,
      missionId: c.missionId || rawPayload.missionId || null,
      taskId: c.taskId || rawPayload.taskId || null,
      jobId: c.jobId || rawPayload.jobId || null,
      projectId: c.projectId || rawPayload.projectId || null,
      planVersion: Number(c.planVersion || rawPayload.planVersion || 1),
      planHash: c.planHash || rawPayload.planHash || null,
      scope: {
        allowedPaths: Array.isArray(c.scope?.allowedPaths) ? c.scope.allowedPaths.map(String) : [],
        forbiddenPaths: Array.isArray(c.scope?.forbiddenPaths) ? c.scope.forbiddenPaths.map(String) : [],
      },
      acceptance: Array.isArray(c.acceptance) && c.acceptance.length
        ? c.acceptance.map(String)
        : ['Verify implemented changes pass automated checks'],
      contextRefs: c.contextRefs || {},
      evidenceRefs: Array.isArray(c.evidenceRefs) ? c.evidenceRefs : [],
      attempt: Number(c.attempt || rawPayload.attempt || 1),
    };
  }
  // Pre-v1.0 legacy flat mission_task payload
  const rawScope = rawPayload.scope || rawPayload.spec?.scope || null;
  const hasExplicitScope = Boolean(rawScope || rawPayload.allowedPaths !== undefined);
  const allowed = Array.isArray(rawScope?.allowedPaths)
    ? rawScope.allowedPaths.map(String)
    : (Array.isArray(rawPayload.allowedPaths)
      ? rawPayload.allowedPaths.map(String)
      : (hasExplicitScope ? [] : ['**/*']));
  const forbidden = Array.isArray(rawScope?.forbiddenPaths)
    ? rawScope.forbiddenPaths.map(String)
    : (Array.isArray(rawPayload.forbiddenPaths) ? rawPayload.forbiddenPaths.map(String) : []);
  const kind = rawPayload.kind || rawPayload.taskKind || rawPayload.spec?.kind || 'code';
  const rawGoal = rawPayload.goal || rawPayload.spec?.goal || rawPayload.spec?.title || rawPayload.title || '';
  const rawTitle = rawPayload.title || rawPayload.spec?.title || '';
  const rawAcceptance = Array.isArray(rawPayload.acceptance) && rawPayload.acceptance.length
    ? rawPayload.acceptance
    : (Array.isArray(rawPayload.spec?.acceptance) && rawPayload.spec.acceptance.length ? rawPayload.spec.acceptance : null);
  return {
    contractVersion: CONTRACT_VERSION,
    legacyAdapted: true,
    missionId: rawPayload.missionId || null,
    taskId: rawPayload.taskId || null,
    jobId: rawPayload.jobId || null,
    projectId: rawPayload.projectId || null,
    planVersion: Number(rawPayload.planVersion || 1),
    planHash: rawPayload.planHash || null,
    goal: String(rawGoal).slice(0, 4000),
    title: String(rawTitle).slice(0, 240),
    kind,
    scope: {
      allowedPaths: allowed,
      forbiddenPaths: forbidden,
    },
    targets: Array.isArray(rawPayload.targets) ? rawPayload.targets : (Array.isArray(rawPayload.spec?.targets) ? rawPayload.spec.targets : []),
    dependencies: Array.isArray(rawPayload.dependsOn) ? rawPayload.dependsOn.map(String) : [],
    acceptance: rawAcceptance
      ? rawAcceptance.map(String)
      : ['Task completes within allowedPaths and passes checks'],
    contextRefs: {
      completedTasksSummary: Array.isArray(rawPayload.completedTasksSummary) ? rawPayload.completedTasksSummary : [],
      evidencePack: rawPayload.evidencePack || null,
      previousFailureEvidence: rawPayload.previousFailureEvidence || null,
      language: rawPayload.language || 'English',
      missionGoal: String(rawPayload.missionGoal || rawGoal).slice(0, 2000),
    },
    evidenceRefs: Array.isArray(rawPayload.evidenceRefs) ? rawPayload.evidenceRefs : [],
    attempt: Number(rawPayload.attempt || 1),
    resourceBudget: rawPayload.resourceBudget || { maxAiCalls: 80, maxMinutes: 60, maxAttemptsPerTask: 2 },
    createdAt: new Date().toISOString(),
  };
}

/**
 * Normalize / validate Builder Response.
 */
export function validateBuilderResponse(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, reason: 'Builder response must be an object.' };
  }
  const status = String(raw.status || '').toLowerCase();
  if (!VALID_STATUS.has(status)) {
    return { ok: false, reason: `Invalid status: ${status}. Expected one of ${[...VALID_STATUS].join(', ')}.` };
  }
  return {
    ok: true,
    response: {
      status,
      summary: String(raw.summary || '').slice(0, 2000),
      filesChanged: Array.isArray(raw.filesChanged) ? raw.filesChanged.map(String).slice(0, 80) : [],
      checks: Array.isArray(raw.checks) ? raw.checks.slice(0, 50) : [],
      evidence: raw.evidence && typeof raw.evidence === 'object' ? raw.evidence : null,
      sourceHashBefore: raw.sourceHashBefore ? String(raw.sourceHashBefore) : null,
      sourceHashAfter: raw.sourceHashAfter ? String(raw.sourceHashAfter) : null,
      failureFingerprint: raw.failureFingerprint ? String(raw.failureFingerprint).slice(0, 240) : null,
      recommendedNextAction: raw.recommendedNextAction ? String(raw.recommendedNextAction).slice(0, 240) : null,
      contractVersion: raw.contractVersion || CONTRACT_VERSION,
      taskId: raw.taskId || null,
      jobId: raw.jobId || null,
      ...(typeof raw.noChange === 'boolean' ? { noChange: raw.noChange } : {}),
      ...(typeof raw.alreadySatisfied === 'boolean' ? { alreadySatisfied: raw.alreadySatisfied } : {}),
    },
  };
}

/**
 * Apply an audited, validated scope expansion to a Task Contract without mutating the original.
 */
export function applyScopeExpansionToContract(contract, expansion = {}) {
  if (!contract || typeof contract !== 'object') return contract;
  const added = Array.isArray(expansion.addedPaths) ? expansion.addedPaths.map(String).filter(Boolean) : [];
  const prevAllowed = Array.isArray(contract.scope?.allowedPaths) ? contract.scope.allowedPaths.map(String) : [];
  const prevForbidden = Array.isArray(contract.scope?.forbiddenPaths) ? contract.scope.forbiddenPaths.map(String) : [];
  const prevExpansions = Array.isArray(contract.scope?.expansions) ? contract.scope.expansions : [];
  const nextAllowed = [...new Set([...prevAllowed, ...added])];
  const entry = {
    at: expansion.at || new Date().toISOString(),
    addedPaths: added,
    rejectedPaths: Array.isArray(expansion.rejectedPaths) ? expansion.rejectedPaths : [],
    reason: String(expansion.reason || '').slice(0, 500),
    dependencyLinks: Array.isArray(expansion.dependencyLinks) ? expansion.dependencyLinks.slice(0, 40) : [],
    evidenceRefs: Array.isArray(expansion.evidenceRefs) ? expansion.evidenceRefs.slice(0, 20) : [],
    actor: String(expansion.actor || 'unified-agent'),
  };
  return {
    ...contract,
    scope: {
      allowedPaths: nextAllowed,
      forbiddenPaths: prevForbidden,
      expansions: [...prevExpansions, entry].slice(-30),
    },
    updatedAt: new Date().toISOString(),
  };
}

/** Idempotency key for a mission task attempt. */
export function taskIdempotencyKey({ missionId, taskId, attempt, planHash }) {
  return createHash('sha256')
    .update([missionId, taskId, String(attempt), planHash || ''].join('|'))
    .digest('hex')
    .slice(0, 24);
}

export default {
  CONTRACT_VERSION,
  computePlanHash,
  buildTaskContract,
  validateTaskContract,
  legacyContractAdapter,
  validateBuilderResponse,
  applyScopeExpansionToContract,
  taskIdempotencyKey,
};

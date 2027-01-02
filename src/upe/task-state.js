/**
 * Canonical UPE task-state contract.
 * Legacy task-context fields remain authoritative through an adapter; this
 * bounded envelope gives engines one stable shape without a destructive migration.
 */
export const UPE_TASK_SCHEMA = 1;
export const UPE_STATUSES = Object.freeze([
  'CREATED', 'RUNNING', 'WAITING_RETRY', 'PAUSED', 'COMPLETED', 'FAILED', 'BLOCKED', 'ROLLED_BACK',
]);

const isoNow = () => new Date().toISOString();
const list = (v, max = 100) => (Array.isArray(v) ? v : []).slice(-max);

export function createUnifiedTaskState(input = {}) {
  return {
    schemaVersion: UPE_TASK_SCHEMA,
    taskId: String(input.taskId || input.sessionId || ''),
    projectId: input.projectId ?? null,
    originalRequest: String(input.originalRequest || '').slice(0, 4000),
    executionMode: String(input.executionMode || input.taskType || 'IMPROVE').toUpperCase(),
    stage: String(input.stage || input.currentStage || 'init'),
    status: UPE_STATUSES.includes(input.status) ? input.status : 'RUNNING',
    requirements: list(input.requirements, 100),
    acceptanceCriteria: list(input.acceptanceCriteria, 100),
    plan: list(input.plan || input.executionPlan, 80),
    completedSteps: list(input.completedSteps || input.completedTasks, 80),
    decisions: list(input.decisions || input.technicalDecisions, 40),
    projectContext: list(input.projectContext, 40),
    filesInspected: list(input.filesInspected, 100),
    filesChanged: list(input.filesChanged || input.modifiedFiles, 100),
    evidence: list(input.evidence || input.verificationResults, 100),
    toolOperations: list(input.toolOperations, 100),
    errors: list(input.errors || input.detectedErrors, 40),
    repairAttempts: list(input.repairAttempts || input.repairHistory, 40),
    checkpoints: list(input.checkpoints, 40),
    budget: {
      aiCalls: Math.max(0, Number(input.budget?.aiCalls || 0)),
      tokens: Math.max(0, Number(input.budget?.tokens || 0)),
      elapsedMs: Math.max(0, Number(input.budget?.elapsedMs || 0)),
      maxAiCalls: Math.max(0, Number(input.budget?.maxAiCalls || 0)),
    },
    provider: input.provider || null,
    model: input.model || null,
    createdAt: input.createdAt || isoNow(),
    updatedAt: isoNow(),
    resumedFrom: input.resumedFrom || null,
    rollbackCheckpoint: input.rollbackCheckpoint || null,
  };
}

export function updateUnifiedTaskState(state, patch = {}) {
  const next = createUnifiedTaskState({ ...state, ...patch });
  next.createdAt = state?.createdAt || next.createdAt;
  next.updatedAt = isoNow();
  return next;
}

export function addTaskEvidence(state, evidence) {
  if (!evidence || typeof evidence !== 'object') return state;
  return updateUnifiedTaskState(state, { evidence: [...list(state?.evidence), {
    at: isoNow(), kind: String(evidence.kind || 'observation'),
    status: String(evidence.status || 'NOT_TESTED'),
    source: String(evidence.source || 'runtime'),
    summary: String(evidence.summary || '').slice(0, 600),
    ref: evidence.ref ? String(evidence.ref).slice(0, 240) : null,
  }] });
}

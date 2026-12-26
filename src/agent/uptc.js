/**
 * Universal Persistent Task Context (UPTC) — shared intelligence bridge
 * between AI Panel (Mission) and AI Builder (Task Context).
 *
 * Does NOT replace PanelMemory / MissionStore / task-context.js.
 * Syncs identifiers and critical decisions across both sides.
 */
import {
  createTaskContext,
  saveTaskCheckpoint,
  loadTaskCheckpoint,
  updateTaskProgress,
  appendTaskEvent,
  getActiveTaskContext,
  runWithTaskContext,
  enterTaskContext,
  closeTaskContext,
  compactTaskContext,
} from './task-context.js';
import { computePlanHash, buildTaskContract, validateTaskContract, taskIdempotencyKey } from './task-contract.js';

const UPTC_META = 'uptc-mission-context.json';

/**
 * Assemble shared context from Panel mission for Builder handoff.
 */
export function assembleFromMission({ mission, task, jobId = null, attempt = 1, evidencePack = null, completedTasksSummary = [], previousFailureEvidence = null } = {}) {
  const contract = buildTaskContract({
    mission,
    task,
    jobId,
    attempt,
    evidencePack,
    completedTasksSummary,
    previousFailureEvidence,
  });
  const validation = validateTaskContract(contract);
  const planHash = contract.planHash;
  const idempotencyKey = taskIdempotencyKey({
    missionId: contract.missionId,
    taskId: contract.taskId,
    attempt: contract.attempt,
    planHash,
  });

  const ctx = createTaskContext({
    taskType: 'MISSION_TASK',
    originalRequest: contract.goal,
    projectId: contract.projectId,
    projectSlug: null,
    protectedFiles: (contract.scope?.forbiddenPaths || []).slice(0, 40),
    executionPlan: (mission?.tasks || []).map((t) => ({ id: t.id, title: t.title, status: t.status })),
  });

  // Attach stable UPTC identifiers
  ctx.missionId = contract.missionId;
  ctx.taskId = contract.taskId;
  ctx.jobId = jobId;
  ctx.planVersion = contract.planVersion;
  ctx.planHash = planHash;
  ctx.blueprintHash = contract.blueprintHash || null;
  ctx.implementationBlueprintHash = mission?.brief?.implementationBlueprintHash || mission?.implementationBlueprintHash || null;
  ctx.implementationBlueprintVariant = mission?.brief?.implementationBlueprintVariant || mission?.implementationBlueprintVariant || null;
  ctx.completedFiles = mission?.brief?.completedFiles || mission?.completedFiles || {};
  ctx.designPreset = contract.designPreset || null;
  ctx.idempotencyKey = idempotencyKey;
  ctx.contract = contract;
  ctx.technicalDecisions = Array.isArray(mission?.brief?.decisions)
    ? mission.brief.decisions.map(String).slice(0, 20)
    : [];
  ctx.failureFingerprints = Array.isArray(mission?.usage?.fingerprints)
    ? mission.usage.fingerprints.slice(-16)
    : [];
  ctx.evidenceRefs = Array.isArray(contract.evidenceRefs) ? contract.evidenceRefs : [];
  if (completedTasksSummary?.length) {
    ctx.completedTasks = completedTasksSummary.map((c) => c.id || c.title).filter(Boolean);
  }
  if (previousFailureEvidence) {
    ctx.detectedErrors = [
      String(previousFailureEvidence.summary || previousFailureEvidence.message || previousFailureEvidence).slice(0, 400),
    ];
  }
  ctx.currentStage = 'mission_task';
  ctx.status = 'active';
  return { ctx, contract, validation, planHash, idempotencyKey };
}

/**
 * Prune bulky event/result logs inside UPTC without dropping critical technical decisions,
 * failure fingerprints, protected files, or completed task history.
 */
export function pruneUptcContext(ctx, { maxEvents = 30, maxResults = 10, maxFiles = 40 } = {}) {
  if (!ctx || typeof ctx !== 'object') return ctx;
  const pruned = { ...ctx };
  if (Array.isArray(pruned.events) && pruned.events.length > maxEvents) {
    pruned.events = pruned.events.slice(-maxEvents);
  }
  if (Array.isArray(pruned.previousResults) && pruned.previousResults.length > maxResults) {
    pruned.previousResults = pruned.previousResults.slice(-maxResults);
  }
  if (Array.isArray(pruned.modifiedFiles) && pruned.modifiedFiles.length > maxFiles) {
    pruned.modifiedFiles = pruned.modifiedFiles.slice(-maxFiles);
  }
  // Never prune technicalDecisions, failureFingerprints, completedTasks, or protectedFiles
  return pruned;
}

/**
 * Persist UPTC snapshot bound to project metadata (survives restart).
 */
export async function persistUptc(projects, project, { mission, task, jobId = null, ctx, contract, recoveryState = null, nextAction = null, sourceHashBefore = null, sourceHashAfter = null } = {}) {
  if (!projects || !project) return null;
  const prunedCtx = ctx ? pruneUptcContext(ctx) : null;
  const resolvedJobId = jobId || prunedCtx?.jobId || contract?.jobId || task?.jobId || null;
  if (prunedCtx && resolvedJobId) prunedCtx.jobId = resolvedJobId;
  const snapshot = {
    missionId: mission?.id || prunedCtx?.missionId || null,
    taskId: task?.id || prunedCtx?.taskId || null,
    jobId: resolvedJobId,
    projectId: project.id || mission?.projectId || prunedCtx?.projectId || null,
    planVersion: mission?.planVersion || prunedCtx?.planVersion || 1,
    planHash: prunedCtx?.planHash || contract?.planHash || null,
    blueprintHash: prunedCtx?.blueprintHash || contract?.blueprintHash || mission?.brief?.blueprintHash || null,
    implementationBlueprintHash: prunedCtx?.implementationBlueprintHash || mission?.brief?.implementationBlueprintHash || mission?.implementationBlueprintHash || null,
    implementationBlueprintVariant: prunedCtx?.implementationBlueprintVariant || mission?.brief?.implementationBlueprintVariant || mission?.implementationBlueprintVariant || null,
    completedFiles: prunedCtx?.completedFiles || mission?.brief?.completedFiles || mission?.completedFiles || {},
    designPreset: prunedCtx?.designPreset || contract?.designPreset || mission?.brief?.designPreset || null,
    idempotencyKey: prunedCtx?.idempotencyKey || null,
    taskMode: prunedCtx?.taskMode || null,
    technicalDecisions: prunedCtx?.technicalDecisions || [],
    failureFingerprints: prunedCtx?.failureFingerprints || mission?.usage?.fingerprints || [],
    evidenceRefs: prunedCtx?.evidenceRefs || contract?.evidenceRefs || [],
    scopeExpansions: prunedCtx?.scopeExpansions || [],
    strategyHistory: prunedCtx?.strategyHistory || [],
    browserEvidence: Array.isArray(prunedCtx?.browserEvidence) ? prunedCtx.browserEvidence.slice(-10) : [],
    taskEvidence: prunedCtx?.taskEvidence || null,
    sourceHashBefore: sourceHashBefore || null,
    sourceHashAfter: sourceHashAfter || null,
    nextAction: nextAction || null,
    recoveryState: recoveryState || null,
    taskContext: prunedCtx ? compactTaskContext(prunedCtx) : null,
    contract: contract || prunedCtx?.contract || null,
    updatedAt: new Date().toISOString(),
  };
  await projects.saveMetadata(project, UPTC_META, snapshot);
  // also checkpoint classic task-context
  if (prunedCtx) {
    try { await saveTaskCheckpoint(projects, project, prunedCtx); } catch { /* non-fatal */ }
  }
  return snapshot;
}

/**
 * Restore UPTC after restart with strict workspace isolation check.
 */
export async function restoreUptc(projects, project, { expectedMissionId = null } = {}) {
  if (!projects || !project) return null;
  const snap = await projects.readMetadata(project, UPTC_META, null);
  if (!snap || typeof snap !== 'object') {
    // fallback to classic checkpoint
    const legacy = await loadTaskCheckpoint(projects, project);
    if (legacy && project.id && legacy.projectId && legacy.projectId !== project.id) return null;
    return legacy ? { taskContext: legacy, legacy: true } : null;
  }
  if (project.id && snap.projectId && snap.projectId !== project.id) {
    return null;
  }
  if (expectedMissionId && snap.missionId && snap.missionId !== expectedMissionId) {
    return null;
  }
  return snap;
}

/**
 * Sync Builder progress back into a compact UPTC patch for Panel events.
 */
export function builderProgressToUptcPatch({
  status,
  filesChanged = [],
  summary = '',
  failureFingerprint = null,
  recommendedNextAction = null,
  sourceHashBefore = null,
  sourceHashAfter = null,
  checks = [],
} = {}) {
  const patch = {
    currentStage: status === 'passed' ? 'verified' : status === 'failed' ? 'repair' : 'implement',
    status: 'active',
  };
  if (filesChanged.length) patch.modifiedFiles = filesChanged;
  if (summary) patch.previousResults = [summary];
  if (failureFingerprint) patch.detectedErrors = [String(failureFingerprint).slice(0, 400)];
  if (recommendedNextAction) patch.nextAction = String(recommendedNextAction).slice(0, 240);
  if (sourceHashBefore) patch.sourceHashBefore = sourceHashBefore;
  if (sourceHashAfter) patch.sourceHashAfter = sourceHashAfter;
  if (checks.length) {
    patch.verificationResults = checks.slice(0, 20).map((c) => ({
      name: c.name || c.id || 'check',
      pass: c.pass === true,
      skipped: c.skipped === true,
    }));
  }
  return patch;
}

export {
  createTaskContext,
  runWithTaskContext,
  enterTaskContext,
  closeTaskContext,
  getActiveTaskContext,
  updateTaskProgress,
  appendTaskEvent,
  saveTaskCheckpoint,
  loadTaskCheckpoint,
  computePlanHash,
  buildTaskContract,
  validateTaskContract,
  taskIdempotencyKey,
};

export default {
  assembleFromMission,
  pruneUptcContext,
  persistUptc,
  restoreUptc,
  builderProgressToUptcPatch,
};

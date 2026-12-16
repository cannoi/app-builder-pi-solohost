/**
 * UPE shared runtime adapter over the existing AsyncLocalStorage task context.
 * Engines retain their specialized implementation; lifecycle, state and evidence
 * are normalized here to prevent parallel task-context systems.
 */
import {
  appendTaskEvent, getActiveTaskContext, runWithTaskContext, updateTaskProgress,
} from '../agent/task-context.js';
import { createUnifiedTaskState, updateUnifiedTaskState, addTaskEvidence } from './task-state.js';

export const UPE_EXECUTION_MODES = Object.freeze([
  'CREATE', 'BUG_FIX', 'FEATURE', 'UI_UX_IMPROVEMENT',
  'FUNCTIONAL_IMPROVEMENT', 'UPGRADE', 'REFACTOR', 'MIGRATION',
  'IMPORT', 'DIAGNOSE', 'REPAIR', 'MISSION', 'QUALITY', 'RELEASE', 'PUBLISH', 'EXPORT',
]);

const POLICIES = Object.freeze({
  BUG_FIX: { minimizeChanges: true, requireCheckpoint: true, requireRegression: true },
  FEATURE: { minimizeChanges: false, requireCheckpoint: true, requireRegression: true },
  UI_UX_IMPROVEMENT: { minimizeChanges: true, requireCheckpoint: true, requireRegression: true },
  FUNCTIONAL_IMPROVEMENT: { minimizeChanges: true, requireCheckpoint: true, requireRegression: true },
  UPGRADE: { minimizeChanges: true, requireCheckpoint: true, requireRegression: true },
  REFACTOR: { minimizeChanges: true, requireCheckpoint: true, requireRegression: true },
  MIGRATION: { minimizeChanges: true, requireCheckpoint: true, requireRegression: true },
  CREATE: { minimizeChanges: false, requireCheckpoint: true, requireRegression: true },
  IMPORT: { readOnlyAnalysisFirst: true, preserveSource: true, requireCheckpoint: true },
  DIAGNOSE: { readOnly: true, requireEvidence: true },
  REPAIR: { evidenceFirst: true, requireCheckpoint: true, requireVerification: true, maxAiAttemptsPerFingerprint: 2 },
  MISSION: { sharedContext: true, boundedBudget: true, requireAcceptance: true },
  QUALITY: { evidenceOnly: true, neverPromoteUntested: true },
  RELEASE: { requireSoloHostValidation: true, requireVerifiedImage: true },
  EXPORT: { preserveProjectData: true },
  PUBLISH: { requireAcceptance: true, requireSoloHostValidation: true },
});

export function policyForMode(mode = 'IMPROVE') {
  const key = String(mode || 'IMPROVE').toUpperCase();
  return POLICIES[key] || { minimizeChanges: true, requireCheckpoint: true, requireRegression: true };
}

export function getUnifiedTaskState(ctx = getActiveTaskContext()) {
  if (!ctx) return null;
  if (!ctx.unifiedState) {
    ctx.unifiedState = createUnifiedTaskState({
      taskId: ctx.sessionId, projectId: ctx.projectId, taskType: ctx.taskType,
      originalRequest: ctx.originalRequest, currentStage: ctx.currentStage,
      status: ctx.status, executionPlan: ctx.executionPlan, completedTasks: ctx.completedTasks,
      technicalDecisions: ctx.technicalDecisions, modifiedFiles: ctx.modifiedFiles,
      detectedErrors: ctx.detectedErrors, repairHistory: ctx.repairHistory,
      verificationResults: ctx.verificationResults, provider: ctx.provider, model: ctx.model,
    });
  }
  return ctx.unifiedState;
}

export function syncUnifiedTaskState(ctx = getActiveTaskContext()) {
  if (!ctx) return null;
  const prev = getUnifiedTaskState(ctx);
  ctx.unifiedState = updateUnifiedTaskState(prev, {
    projectId: ctx.projectId, originalRequest: ctx.originalRequest,
    executionMode: ctx.executionMode || ctx.taskType, stage: ctx.currentStage,
    status: ctx.status === 'active' ? 'RUNNING' : String(ctx.status || 'RUNNING').toUpperCase(),
    plan: ctx.executionPlan, completedSteps: ctx.completedTasks,
    decisions: ctx.technicalDecisions, filesChanged: ctx.modifiedFiles,
    errors: ctx.detectedErrors, repairAttempts: ctx.repairHistory,
    evidence: [...(prev.evidence || []), ...(ctx.verificationResults || [])], provider: ctx.provider, model: ctx.model,
  });
  return ctx.unifiedState;
}

export function recordUnifiedEvidence(evidence, ctx = getActiveTaskContext()) {
  if (!ctx) return null;
  ctx.unifiedState = addTaskEvidence(getUnifiedTaskState(ctx), evidence);
  appendTaskEvent({ type: 'evidence', stage: ctx.currentStage, summary: evidence?.summary || evidence?.kind || 'Evidence recorded', ok: ['PASS', 'PASSED'].includes(String(evidence?.status || '').toUpperCase()) });
  return ctx.unifiedState;
}

export function recordUnifiedToolOperation(operation, ctx = getActiveTaskContext()) {
  if (!ctx || !operation || typeof operation !== 'object') return null;
  const state = getUnifiedTaskState(ctx);
  const entry = {
    at: new Date().toISOString(),
    tool: String(operation.tool || 'unknown').slice(0, 80),
    operation: String(operation.operation || '').slice(0, 80),
    target: operation.target ? String(operation.target).slice(0, 240) : null,
    status: String(operation.status || 'COMPLETED').slice(0, 40),
    summary: String(operation.summary || '').slice(0, 300),
  };
  ctx.unifiedState = updateUnifiedTaskState(state, {
    toolOperations: [...(state.toolOperations || []), entry],
    filesInspected: operation.operation === 'read' && operation.target
      ? [...(state.filesInspected || []), String(operation.target)].slice(-100)
      : state.filesInspected,
  });
  appendTaskEvent({ type: 'tool_operation', stage: ctx.currentStage, summary: `${entry.tool}.${entry.operation}: ${entry.target || entry.summary || entry.status}`, ok: entry.status === 'COMPLETED' });
  return entry;
}

export function recordUnifiedCheckpoint(checkpoint, ctx = getActiveTaskContext()) {
  if (!ctx || !checkpoint) return null;
  const state = getUnifiedTaskState(ctx);
  const entry = { at: new Date().toISOString(), id: String(checkpoint.id || checkpoint).slice(0, 160), label: String(checkpoint.label || checkpoint.reason || '').slice(0, 160) };
  ctx.unifiedState = updateUnifiedTaskState(state, { checkpoints: [...(state.checkpoints || []), entry] });
  return entry;
}

export async function runUnifiedTask({
  context, mode = context?.taskType || 'IMPROVE', execute, metadata = {},
} = {}) {
  if (typeof execute !== 'function') throw new TypeError('UPE task execution requires an execute callback.');
  if (!context) return execute({ mode: String(mode).toUpperCase(), policy: policyForMode(mode), state: null });
  context.executionMode = String(mode || context.taskType || 'IMPROVE').toUpperCase();
  const previousState = getUnifiedTaskState(context);
  context.unifiedState = updateUnifiedTaskState(previousState, {
    taskId: context.sessionId, projectId: context.projectId,
    originalRequest: context.originalRequest, executionMode: context.executionMode,
    stage: 'starting', status: 'RUNNING', plan: context.executionPlan,
    provider: context.provider, model: context.model,
  });
  return runWithTaskContext(context, async () => {
    appendTaskEvent({ type: 'upe_start', stage: 'starting', summary: `UPE ${context.executionMode} started` });
    updateTaskProgress({ currentStage: 'starting', status: 'active' });
    try {
      const result = await execute({
        mode: context.executionMode, policy: policyForMode(context.executionMode),
        state: getUnifiedTaskState(context), metadata,
      });
      syncUnifiedTaskState(context);
      const failed = result?.failed === true || result?.ok === false || result?.status === 'failed';
      context.unifiedState = updateUnifiedTaskState(context.unifiedState, {
        stage: failed ? 'failed' : 'complete', status: failed ? 'FAILED' : 'COMPLETED',
        filesChanged: result?.files || result?.changedFiles || context.modifiedFiles,
      });
      appendTaskEvent({ type: 'upe_finish', stage: failed ? 'failed' : 'complete', summary: failed ? 'UPE task finished with failure' : 'UPE task completed', ok: !failed });
      return result;
    } catch (error) {
      context.unifiedState = updateUnifiedTaskState(context.unifiedState, {
        stage: 'failed', status: 'FAILED',
        errors: [...(context.unifiedState?.errors || []), String(error?.message || error).slice(0, 400)],
      });
      appendTaskEvent({ type: 'upe_error', stage: 'failed', summary: String(error?.message || error).slice(0, 400), ok: false });
      throw error;
    }
  });
}

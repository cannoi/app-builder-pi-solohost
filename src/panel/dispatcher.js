/**
 * Panel Mission Dispatcher (Manual Step P2 + Auto Dependency Loop P3 + Browser QA P4).
 * - One active job at a time per project (matches JobQueue rule)
 * - Polls job_events instead of holding HTTP open
 * - Supports background multi-project execution across workspace switches
 * - Requires explicit user confirmation before executing any `risk === 'high'` task
 * - Pause & Cancel call `jobs.requestCancel` so no orphaned Builder jobs remain
 */
import { checkMissionBudget, checkTaskAttemptAllowed, computeFailureFingerprint, computeFailureIncidentKey, computeFailureEvidenceKey, recordFailureOccurrence } from './budget.js';
import { classifyFailure, transientBackoffMs, isRateLimitFailure } from './failure-class.js';
import { classifyProviderFailure } from './provider-failure.js';
import { builderModeForMissionTask } from './builder-mode.js';
import { expandAllowedPaths, extractErrorFilePaths, isForbiddenWorkspacePath, isOutsideWorkspacePath, reconcileAllowedPaths } from './scope.js';
import { redactText } from './redact.js';
import { buildFastAgentDiagnosis } from '../jobs/verify-mode.js';
import { runAgentTools } from '../ai/agent-tools.js';
import { isNonErrorSummaryMessage, unifyStageErrors } from './error-standard.js';
import { guardDiagnosisAgainstHallucination, recordBuilderFrictionAndAutoTune } from './self-tuner.js';
import { detectUserCancelled, groundPanelClaims, nextNoCodeChangeStep, applyDeterministicCodemod, evaluateProgress } from '../selftune/detectors.js';
import { appendAuditEvent } from '../selftune/ledger.js';
import { getSelfTuningMode } from '../selftune/mode.js';
import { buildAuditBrief } from '../selftune/brief.js';
import { GENERAL_PROJECT_KEY, normalizeProjectKey } from './memory.js';
import { classifyPanelFailureLayer } from './evaluator.js';
import { runDare } from '../dare/engine.js';
import { summarizePreviewEvidence, compareEvidenceFingerprints, recordAttempt } from '../agent/attempt-ledger.js';
import { assembleFromMission, persistUptc, restoreUptc, builderProgressToUptcPatch } from '../agent/uptc.js';
import { buildAcceptanceMatrix, summarizeAcceptanceMatrix, acceptanceDisposition, formatAcceptanceReport } from './acceptance-matrix.js';
import { computePlanHash, validateTaskContract, validateBuilderResponse } from '../agent/task-contract.js';
import { buildCompletionVerdict } from '../agent/verification-orchestrator.js';
import { getAgentRuntime, runtimeFlags } from '../agent/runtime-mode.js';
import { planWaves, inferReadsWrites } from '../agent/scheduler.js';
import { buildProjectModel, isProjectModelStale, refreshProjectModel } from '../agent/project-model.js';
import {
  extractRuntimeArchitectureSignals,
  buildProjectIntelligenceMap,
  updateProjectIntelligenceMapIncremental,
  INTELLIGENCE_MAP_FILE,
} from './diagnosis.js';
import { acquireLeases, releaseLeases, merge3Way } from '../agent/file-lease.js';
import { decide as governorDecide } from '../agent/governor.js';
import { runVerifiedRepairLoop } from '../engineering/orchestrator/repair-loop.js';
import { runValidationPipeline } from '../engineering/validation/pipeline.js';
import { shouldSkipAiEvaluator } from './orchestration-intel.js';
import { localeFromLanguage } from '../ai/language.js';
import { t } from '../i18n/index.js';
import { invalidateProjectIndex } from '../services/project-index.js';
import { syncPanelBuilderContext } from './realtime-sync.js';
import { verifyRealBackendContract } from '../quality/backend-contract.js';
import { insertMicroFixTask } from '../agent/micro-fix.js';
import { resolveBuilderEngine } from '../agent/agent-mode.js';
import { selectEscalationTier } from './engine-router.js';
import { modelTier as resolveHubModelTier } from '../ai/hub/model-strength.js';
import { recordPriorTaskResult, buildHandoffPacketV2, buildTaskContractV3, validateReturnReport } from './task-contract-v3.js';
import { buildStallRecoveryPack } from './template-inspector.js';
import { saveWorkingMemory, loadWorkingMemory } from '../agent/working-memory.js';
import { runWithUsageContext } from '../ai/usage-context.js';
import { lockCompletedDeliverables } from '../jobs/completed-work-lock.js';
import { evaluateProductDepth } from '../jobs/product-checklist.js';
import { validateContractContinuity, profileModelCapability } from './adaptive-planning.js';
import { transferStagedAttachments } from './attachment-staging.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  saveWorkflowCheckpointPy,
  loadWorkflowCheckpointPy,
  prepareResumeWorkflowPy,
  scheduleNextPy,
  propagateFailurePy,
  replanWorkflowPy,
  verifyTaskEvidencePy,
  verifyWorkflowCompletionPy,
} from '../workflow/python-bridge.js';

function sleep(ms, { unref = false } = {}) {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    if (unref && typeof t.unref === 'function') t.unref();
  });
}

function hasTechnicalFailure(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.status === 'failed' || (Array.isArray(result.errors) && result.errors.length > 0)) return true;
  return (Array.isArray(result.checks) ? result.checks : [])
    .some((check) => check && check.pass === false && check.skipped !== true);
}

export function summarizePreviousFailure(result) {
  if (!result || typeof result !== 'object') return null;
  const clean = (value, limit = 800) => redactText(String(value ?? '').trim()).slice(0, limit);
  const errors = (Array.isArray(result.errors) ? result.errors : [])
    .slice(0, 6)
    .map((error) => ({
      code: clean(error?.code, 100),
      message: clean(error?.message || error),
    }))
    .filter((error) => error.code || error.message);
  const failedChecks = (Array.isArray(result.checks) ? result.checks : [])
    .filter((check) => check && (check.pass === false || ['failed', 'timeout'].includes(String(check.status || '').toLowerCase())) && check.skipped !== true)
    .slice(0, 6)
    .map((check) => ({
      name: clean(check.name, 120),
      status: clean(check.status || 'failed', 80),
      detail: clean(check.detail || check.reason || '', 500),
    }));
  const hybridGate = result.hybrid_gate || result.gate?.hybrid_gate || null;
  const failedStages = (hybridGate?.mandatory_failures || []).slice(0, 6).map((stage) => ({
    stage,
    status: clean(hybridGate?.stages?.[stage]?.status || 'FAIL', 40),
    summary: clean(hybridGate?.stages?.[stage]?.summary || '', 400),
    evidencePath: clean(hybridGate?.stages?.[stage]?.evidencePath || '', 240),
  }));
  const summary = clean(result.summary || '', 800);
  if (!summary && !errors.length && !failedChecks.length && !failedStages.length) return null;
  return {
    status: clean(result.status || 'failed', 80),
    summary,
    errors,
    failedChecks,
    ...(hybridGate ? {
      hybridGate: {
        outcome: clean(hybridGate.outcome || '', 40),
        mandatory_failures: hybridGate.mandatory_failures || [],
        mandatory_not_tested: hybridGate.mandatory_not_tested || [],
        failedStages,
      },
    } : {}),
    filesChanged: (Array.isArray(result.filesChanged) ? result.filesChanged : []).slice(0, 20).map((file) => clean(file, 240)),
  };
}

const RECOVERED_MONITOR_WARNING_RE = /Trying another verified model|switching to fallback/i;

function isFailureEvent(event) {
  if (!['failed', 'error'].includes(String(event?.status || '').toLowerCase())) return false;
  const msg = String(event?.message || '');
  if (RECOVERED_MONITOR_WARNING_RE.test(msg) || isNonErrorSummaryMessage(msg)) return false;
  return true;
}

export function hasExecutionApproval(mission) {
  if (mission?.approval?.approvedByUser === true || mission?.approval?.by === 'user') return true;
  return Boolean(
    mission?.approval?.approvedByCoordinator === true
    && mission?.approval?.by === 'coordinator'
    && (mission?.brief?.isCoordinatorPlan === true || mission?.brief?.lane === 'quick_fix' || mission?.brief?.lane === 'full_plan')
  );
}

export const MAX_USER_RECOVERY_GRANTS = 3;
const HARD_MISSION_BUDGET_CODES = new Set([
  'BUDGET_TOKENS',
  'BUDGET_AI_CALLS',
  'BUDGET_REPLANS',
  'BUDGET_TIME',
  'BUDGET_TASKS',
]);

export class PanelDispatcher {
  constructor({
    store,
    planner,
    evaluator,
    memory = null,
    tools = null,
    jobs = null,
    projects = null,
    aiComplete = null,
    pollIntervalMs = 250,
    jobTimeoutMs = 10 * 60 * 1000,
    transientBackoffBaseMs = 1500,
    maxTransientRetries = 3,
    interTaskDelayMs = null,
    postFailurePauseMs = null,
    log = null,
  } = {}) {
    this.transientBackoffBaseMs = transientBackoffBaseMs;
    this.maxTransientRetries = maxTransientRetries;
    this.store = store;
    this.planner = planner;
    this.evaluator = evaluator;
    this.memory = memory;
    this.tools = tools;
    this.jobs = jobs;
    this.projects = projects;
    this.aiComplete = aiComplete;
    this.pollIntervalMs = pollIntervalMs;
    this.jobTimeoutMs = jobTimeoutMs;
    this._interTaskDelayMs = interTaskDelayMs;
    this._postFailurePauseMs = postFailurePauseMs;
    this.log = log;
    this.attachedFromGeneral = new Set(); // missions re-attached from General to the project they created
    this.busyNoted = new Map(); // missionId -> last time a 'project_busy' event was recorded
    this.activeLoops = new Map();
    this.missionLocks = new Map(); // missionId -> Promise chain for status mutations; // missionId -> { cancelRequested: boolean, currentJobId: string|null }
  }

  #workflowCheckpointDir(mission) {
    const pid = normalizeProjectKey(mission?.projectId);
    if (this.projects && pid && pid !== GENERAL_PROJECT_KEY) {
      const proj = this.projects.get?.(pid);
      if (proj && typeof this.projects.projectDir === 'function') {
        return path.join(this.projects.projectDir(proj), 'metadata', 'wf-checkpoints');
      }
    }
    return path.join(process.env.DATA_DIR || os.tmpdir(), 'paf-wf-checkpoints', pid);
  }

  async #saveWorkflowCheckpoint(mission, { modelSwitch = null, context = null } = {}) {
    if (!mission?.id) return null;
    try {
      return await saveWorkflowCheckpointPy(this.#workflowCheckpointDir(mission), mission, {
        context: context || {
          goal: mission.goal || mission.title || '',
          language: mission.language || 'English',
          panelModel: mission.panelModel || null,
        },
        modelSwitch,
      });
    } catch {
      return null;
    }
  }

  async #cascadeBlockDependents(missionId) {
    const cur = this.store.getMission(missionId);
    if (!cur) return [];
    try {
      const prop = await propagateFailurePy(cur);
      if (!prop?.ok || !Array.isArray(prop.cascade_blocked_ids) || !prop.cascade_blocked_ids.length) {
        return [];
      }
      for (const blockedTid of prop.cascade_blocked_ids) {
        const prevTask = (cur.tasks || []).find((t) => t.id === blockedTid);
        if (!prevTask || ['passed', 'skipped', 'failed'].includes(prevTask.status)) continue;
        const blockers = prop.blocked_reasons?.[blockedTid] || [];
        this.store.updateTask(missionId, blockedTid, {
          status: 'blocked',
          result: {
            ...(prevTask.result || {}),
            status: 'blocked',
            blockedBy: blockers,
            summary: `Blocked because prerequisite task(s) failed/blocked: ${blockers.join(', ')}`,
          },
        });
        this.store.recordEvent(missionId, blockedTid, 'dependency_cascade_blocked', `Cascade-blocked dependent task ${blockedTid} after upstream failure (${blockers.join(', ')}).`, {
          blockedBy: blockers,
        });
      }
      return prop.cascade_blocked_ids;
    } catch {
      return [];
    }
  }

  #effectiveInterTaskDelayMs() {
    if (typeof this._interTaskDelayMs === 'number' && Number.isFinite(this._interTaskDelayMs)) {
      return Math.max(0, this._interTaskDelayMs);
    }
    if (this.pollIntervalMs < 100 || process.env.NODE_TEST_CONTEXT) return 0;
    return 60;
  }

  #effectivePostFailurePauseMs() {
    if (typeof this._postFailurePauseMs === 'number' && Number.isFinite(this._postFailurePauseMs)) {
      return Math.max(0, this._postFailurePauseMs);
    }
    if (this.pollIntervalMs < 100 || process.env.NODE_TEST_CONTEXT) return 0;
    return 150;
  }

  async #sleepInterruptible(missionId, ms, { allowErrorPaused = false } = {}) {
    if (!ms || ms <= 0) return true;
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const loop = this.activeLoops.get(missionId);
      const cur = this.store.getMission(missionId);
      if (loop?.cancelRequested || loop?.pauseRequested || cur?.status === 'cancelled') return false;
      if (!allowErrorPaused && cur?.status === 'paused') return false;
      if (allowErrorPaused && cur?.events?.at?.(-1)?.kind === 'mission_paused') return false;
      await sleep(Math.min(150, Math.max(10, until - Date.now())));
    }
    return true;
  }

  isLoopActive(missionId) {
    return this.activeLoops.has(missionId);
  }

  isProjectMissionActive(projectId) {
    if (!projectId) return null;
    const key = normalizeProjectKey(projectId);
    for (const [missionId, loop] of this.activeLoops.entries()) {
      if (loop?.cancelRequested || loop?.pauseRequested) continue;
      const m = this.store?.getMission?.(missionId);
      if (m && normalizeProjectKey(m.projectId) === key && ['running', 'approved'].includes(m.status)) {
        return { missionId, status: m.status, currentJobId: loop?.currentJobId || null };
      }
    }
    const recent = this.store?.listMissions?.({ projectId: key, limit: 3 }) || [];
    const running = recent.find((m) => m && m.status === 'running' && this.activeLoops.has(m.id));
    return running ? { missionId: running.id, status: running.status } : null;
  }

  async approve(missionId, { expectedProjectKey = null, autoRun = false, approvedByUser = false, approvedByCoordinator = false, planHash = null } = {}) {
    const m = this.store.getMission(missionId, { expectedProjectKey });
    if (!m) throw Object.assign(new Error('Mission not found'), { code: 'NOT_FOUND' });
    // Idempotent: already running/approved — return current mission instead of hard error
    // (UI may still show an Approve button from a race with Coordinator auto-start).
    if (m.status === 'running' || m.status === 'approved') {
      if (autoRun && m.status === 'approved') {
        this.store.updateMission(missionId, {
          status: 'running',
          usage: { ...(m.usage || {}), autoRun: true, startedAt: m.usage?.startedAt || new Date().toISOString() },
        });
        this.store.recomputeReadiness(missionId);
        try {
          Promise.resolve(this.runNextTask(missionId, {
            expectedProjectKey,
            confirmHighRisk: false,
            autoLoop: true,
          })).catch((e) => this.log?.warn?.('panel.approve.kick_failed', { error: e?.message }));
        } catch {}
        return this.store.getMission(missionId, { expectedProjectKey }) || m;
      }
      return m;
    }
    if (m.status === 'cancelled' || m.status === 'done') {
      throw Object.assign(new Error(`Cannot approve mission in status ${m.status}`), { code: 'INVALID_STATE' });
    }
    const coordinatorOwnsPlan = Boolean(
      approvedByCoordinator === true
      && (m.brief?.isCoordinatorPlan === true || m.brief?.lane === 'quick_fix' || m.brief?.lane === 'full_plan')
    );
    if (approvedByUser !== true && !coordinatorOwnsPlan) {
      throw Object.assign(new Error('Plan must be approved by the user or by the trusted AI Coordinator.'), { code: 'PLAN_NOT_APPROVED' });
    }
    const currentHash = this.#computePlanHash(m);
    if (!planHash || !String(planHash).trim()) {
      throw Object.assign(new Error('planHash is required to approve this plan.'), { code: 'PLAN_HASH_MISSING' });
    }
    if (currentHash && String(planHash).trim() !== currentHash) {
      throw Object.assign(new Error('Plan has changed since the draft was shown. Re-review and approve the latest plan.'), { code: 'PLAN_HASH_MISMATCH' });
    }
    if (autoRun && m.projectId && normalizeProjectKey(m.projectId) !== GENERAL_PROJECT_KEY) {
      const activeOther = this.isProjectMissionActive(m.projectId);
      if (activeOther && activeOther.missionId !== missionId) {
        throw Object.assign(
          new Error(`Another mission (${activeOther.missionId}) is already running for this project. Wait for it to finish or pause it before starting another.`),
          { code: 'PROJECT_MISSION_ACTIVE', activeMissionId: activeOther.missionId },
        );
      }
    }
    const usage = { ...(m.usage || {}), autoRun: Boolean(autoRun), startedAt: m.usage?.startedAt || new Date().toISOString() };
    const approval = {
      at: new Date().toISOString(),
      planHash: currentHash || String(planHash).trim(),
      by: coordinatorOwnsPlan ? 'coordinator' : 'user',
      approvedByUser: approvedByUser === true,
      ...(coordinatorOwnsPlan ? { approvedByCoordinator: true } : {}),
    };
    this.store.updateMission(missionId, { status: autoRun ? 'running' : 'approved', usage, approval });
    this.store.recomputeReadiness(missionId);
    // Mark matching open/drafted discussion topics as approved in workspace ledger
    if (this.memory?.markTopicsApprovedForMission) {
      try {
        this.memory.markTopicsApprovedForMission(m.projectId, m);
      } catch { /* non-fatal */ }
    }
    this.store.recordEvent(missionId, null, 'mission_approved', autoRun
      ? (coordinatorOwnsPlan ? 'Coordinator validated the plan and auto-execution started.' : 'Mission approved by user and auto-execution started.')
      : (coordinatorOwnsPlan ? 'Coordinator validated the plan; ready for execution.' : 'Mission approved by user (ready for step-by-step run).'), { approval });
    // Continuity: seed agent working memory so Upgrade/Fix resume does not restart from zero
    if (this.projects && m.projectId) {
      try {
        const project = await this.projects.get?.(m.projectId) || await this.projects.getProject?.(m.projectId) || { id: m.projectId };
        const prevMem = await loadWorkingMemory(this.projects, project).catch(() => null);
        const prevDecisions = Array.isArray(prevMem?.decisions) ? prevMem.decisions : [];
        const newDecision = { at: approval.at, type: 'mission_approved', planHash: approval.planHash };
        const alreadyRecorded = prevDecisions.some((d) => d?.type === 'mission_approved' && d?.planHash === approval.planHash);
        const mergedDecisions = alreadyRecorded ? prevDecisions : [...prevDecisions, newDecision].slice(-40);
        await saveWorkingMemory(this.projects, project, {
          goal: m.goal || m.title || prevMem?.goal || '',
          phase: autoRun ? 'execute' : 'approved',
          status: autoRun ? 'running' : 'approved',
          plan: Array.isArray(m.tasks) ? m.tasks.map((t) => ({ id: t.id, title: t.title || t.name || '', status: t.status || 'pending' })) : (prevMem?.plan || []),
          currentTask: prevMem?.currentTask || {},
          decisions: mergedDecisions,
          definitionOfDone: Array.isArray(m.tasks) ? m.tasks.map((t) => t.title || t.id).filter(Boolean).slice(0, 20) : (prevMem?.definitionOfDone || []),
          nextAction: autoRun ? 'run_next_task' : 'await_step_run',
        });
      } catch { /* non-fatal */ }
    }
    if (autoRun) {
      this.startAutoLoop(missionId, { expectedProjectKey }).catch((e) => {
        this.log?.error?.('panel.dispatcher.autoloop_err', { missionId, error: e?.message });
      });
    }
    return this.store.getMission(missionId);
  }

  #computePlanHash(mission) {
    try {
      return computePlanHash({
        title: mission?.title || '',
        goal: mission?.goal || '',
        planVersion: mission?.planVersion || 1,
        tasks: mission?.tasks || [],
        blueprintHash: mission?.brief?.blueprintHash || mission?.planSpec?.blueprintHash || mission?.brief?.blueprint?.blueprintHash || null,
      });
    } catch {
      return null;
    }
  }

  async #loadProjectModel(projectId) {
    if (!projectId || projectId === GENERAL_PROJECT_KEY || !this.projects) return null;
    try {
      const proj = this.projects.get?.(projectId);
      if (!proj) return null;
      const sourceDir = typeof this.projects.sourceDir === 'function' ? this.projects.sourceDir(proj.slug) : null;
      if (!sourceDir) return null;
      const cacheDir = typeof this.projects.projectDir === 'function'
        ? path.join(this.projects.projectDir(proj), 'metadata')
        : undefined;
      return await buildProjectModel(sourceDir, { cacheDir });
    } catch {
      return null;
    }
  }

  #withinApprovedScope(mission, candidateTasks = []) {
    // Dynamic Workspace Permissions: any valid in-workspace file (frontend, backend, DB, tests, config)
    // is within approved workspace scope. Re-approval is required ONLY if a replan targets forbidden/secret
    // paths or paths outside the project workspace.
    for (const ct of candidateTasks) {
      const nextAllowed = Array.isArray(ct.spec?.scope?.allowedPaths) ? ct.spec.scope.allowedPaths : (ct.scope?.allowedPaths || []);
      const nextTargets = Array.isArray(ct.targets) ? ct.targets.map((t) => t?.path).filter(Boolean) : [];
      const forbidden = Array.isArray(ct.spec?.scope?.forbiddenPaths)
        ? ct.spec.scope.forbiddenPaths
        : (Array.isArray(ct.scope?.forbiddenPaths) ? ct.scope.forbiddenPaths : []);
      for (const p of [...nextAllowed, ...nextTargets]) {
        const clean = String(p || '').trim();
        if (!clean || clean === '**/*' || clean === '*') continue;
        if (isOutsideWorkspacePath(clean)) return false;
        if (!/[*?{[]/.test(clean) && isForbiddenWorkspacePath(clean, forbidden)) return false;
      }
    }
    return true;
  }

  async editPlan(missionId, { expectedProjectKey = null, title = undefined, goal = undefined, tasks = null, action = null, chatInstruction = '', modelSelection = null } = {}) {
    const m = this.store.getMission(missionId, { expectedProjectKey });
    if (!m) throw Object.assign(new Error('Mission not found'), { code: 'NOT_FOUND' });
    if (m.status === 'running') {
      throw Object.assign(new Error('Pause the Mission before editing its plan.'), { code: 'INVALID_STATE' });
    }
    const patchHeader = {};
    if (title !== undefined) patchHeader.title = title;
    if (goal !== undefined) patchHeader.goal = goal;

    let nextTasks = m.tasks || [];
    if (Array.isArray(tasks)) {
      nextTasks = tasks;
    } else if (action && action.type) {
      nextTasks = applyTaskListEdit(nextTasks, action);
    } else if (chatInstruction) {
      const pmForEdit = await this.#loadProjectModel(m.projectId);
      const replanned = await runWithUsageContext({
        missionId: m.id,
        jobId: m.jobId || `mission:${m.id}:control`,
        projectId: m.projectId || null,
      }, () => this.planner.replan({
        mission: m,
        failedTask: null,
        evaluation: { decision: 'replan', hint: chatInstruction, reason: 'User requested plan revision' },
        completedTasks: nextTasks.filter((t) => t.status === 'passed'),
        remainingTasks: nextTasks.filter((t) => t.status !== 'passed'),
        projectModel: pmForEdit,
        language: m.language,
        modelSelection,
      }));
      nextTasks = replanned.tasks;
    }

    const nextVer = m.planVersion + 1;
    // Any plan edit invalidates prior approval and returns mission to draft for explicit re-approval
    this.store.updateMission(missionId, {
      ...patchHeader,
      planVersion: nextVer,
      status: 'draft',
      approval: null,
    });
    this.store.savePlanTasks(missionId, nextVer, nextTasks);
    const updated = this.store.getMission(missionId);
    this.store.recordEvent(missionId, null, 'plan_edited', `Plan updated to v${nextVer}; re-approval required.`, {
      planVersion: nextVer,
      previousHash: m.planHash || null,
      newHash: updated?.planHash || null,
      previousTaskCount: (m.tasks || []).length,
      newTaskCount: nextTasks.length,
    });
    return updated;
  }

  async pause(missionId, { expectedProjectKey = null } = {}) {
    const m = this.store.getMission(missionId, { expectedProjectKey });
    if (!m) throw Object.assign(new Error('Mission not found'), { code: 'NOT_FOUND' });
    const loop = this.activeLoops.get(missionId);
    if (loop) {
      loop.pauseRequested = true;
      if (loop.currentJobId && this.jobs?.requestCancel) {
        this.jobs.requestCancel(loop.currentJobId);
      }
    }
    for (const t of m.tasks || []) {
      if (t.status === 'running') {
        if (t.jobId && this.jobs?.requestCancel) this.jobs.requestCancel(t.jobId);
        // The cancelled job id must not stay on the task: the UI would keep watching a dead job (flicker).
        this.store.updateTask(missionId, t.id, { status: 'paused', jobId: null });
      }
    }
    this.store.updateMission(missionId, { status: 'paused' });
    this.#updateBadges(m.projectId, { running: false });
    this.store.recordEvent(missionId, null, 'mission_paused', 'Mission paused by user.');
    const pausedMission = this.store.getMission(missionId);
    await this.#saveWorkflowCheckpoint(pausedMission);
    return pausedMission;
  }

  async setAutoRun(missionId, { expectedProjectKey = null, enabled = false } = {}) {
    const m = this.store.getMission(missionId, { expectedProjectKey });
    if (!m) throw Object.assign(new Error('Mission not found'), { code: 'NOT_FOUND' });
    const nextEnabled = Boolean(enabled);
    const usage = { ...(m.usage || {}), autoRun: nextEnabled };
    this.store.updateMission(missionId, { usage });
    if (this.memory && m.projectId) {
      try {
        this.memory.updateWorkspace(m.projectId, { autonomyLevel: nextEnabled ? 'auto' : 'balanced' });
      } catch { /* non-fatal */ }
    }
    const loop = this.activeLoops.get(missionId);
    if (!nextEnabled && loop) {
      loop.pauseRequested = false;
      loop.autoRunEnabled = false;
    }
    this.store.recordEvent(
      missionId,
      null,
      nextEnabled ? 'auto_enabled' : 'auto_disabled',
      nextEnabled ? 'Auto mode turned ON by user.' : 'Auto mode turned OFF by user.',
      { autoRun: nextEnabled },
    );
    if (nextEnabled && m.status === 'running' && !this.isLoopActive(missionId)) {
      this.startAutoLoop(missionId, { expectedProjectKey }).catch((e) => {
        this.log?.error?.('panel.dispatcher.autoloop_err', { missionId, error: e?.message });
      });
    }
    return this.store.getMission(missionId);
  }

  async resume(missionId, { expectedProjectKey = null, autoRun = true, grantRecovery = false } = {}) {
    let m = this.store.getMission(missionId, { expectedProjectKey });
    if (!m) throw Object.assign(new Error('Mission not found'), { code: 'NOT_FOUND' });
    if (m.status === 'rolled_back') {
      throw Object.assign(new Error('This mission was invalidated by a project rollback and cannot be resumed.'), { code: 'MISSION_ROLLED_BACK' });
    }
    if (m.status === 'cancelled' || m.status === 'done') {
      throw Object.assign(new Error(`Cannot resume mission in status ${m.status}`), { code: 'INVALID_STATE' });
    }
    const grants = Number(m.usage?.recoveryGrants || 0);
    const hasBlockedTasks = (m.tasks || []).some((task) => task.status === 'blocked');
    const hasRunnableTasks = (m.tasks || []).some((task) => task.status === 'ready' || task.status === 'queued' || task.status === 'pending');
    const needsPausedDeadlockRecovery = m.status === 'paused' && hasBlockedTasks && !hasRunnableTasks;
    const shouldGrantRecovery = (m.status === 'blocked' && grantRecovery)
      || (m.status === 'paused' && hasBlockedTasks && (grantRecovery || needsPausedDeadlockRecovery));

    if (!shouldGrantRecovery) {
      const hardBudget = checkMissionBudget(m);
      if (!hardBudget.ok && HARD_MISSION_BUDGET_CODES.has(hardBudget.code)) {
        throw Object.assign(new Error(`Mission cannot be resumed: ${hardBudget.reason}`), { code: hardBudget.code });
      }
    }
    if (['draft', 'awaiting_approval'].includes(m.status) || !hasExecutionApproval(m)) {
      throw Object.assign(new Error('Plan must be approved by the user before resuming execution.'), { code: 'PLAN_NOT_APPROVED' });
    }
    // Phase 1: Restore UPTC snapshot on resume if project exists
    if (this.projects && m.projectId && m.projectId !== GENERAL_PROJECT_KEY) {
      const proj = this.projects.get?.(m.projectId);
      if (proj) {
        const restored = await restoreUptc(this.projects, proj, { expectedMissionId: missionId }).catch(() => null);
        if (restored?.failureFingerprints?.length && !(m.usage?.fingerprints || []).length) {
          this.store.updateMission(missionId, { usage: { fingerprints: restored.failureFingerprints } });
          m = this.store.getMission(missionId, { expectedProjectKey });
        }
      }
    }
    // A budget-blocked Mission (or a `paused` Mission stuck with only `blocked`/`failed` tasks)
    // previously deadlocked when the user clicked Resume. Allow bounded user-authorized recovery
    // without erasing cumulative totalAiCalls / totalTokens / totalLatencyMs accounting.
    let recoveredFailureSummary = null;
    let recoveredTargetTaskId = null;
    if (shouldGrantRecovery) {
      if (grants >= MAX_USER_RECOVERY_GRANTS) {
        throw Object.assign(new Error(`Recovery grant limit reached (${grants}/${MAX_USER_RECOVERY_GRANTS}). Create a new plan.`), { code: 'RECOVERY_BUDGET_EXHAUSTED' });
      }
      const prevUsage = m.usage || {};
      const lastIncident = Array.isArray(prevUsage.failureIncidents) ? prevUsage.failureIncidents.slice(-1)[0] : null;
      const lastEpoch = lastIncident?.epochs?.slice(-1)?.[0] || null;
      const failedOrBlocked = (m.tasks || []).find((task) => task.status === 'failed' || task.status === 'blocked' || task.status === 'paused');
      recoveredTargetTaskId = failedOrBlocked?.id || null;
      recoveredFailureSummary = lastEpoch?.diagnosis || lastEpoch?.summary || failedOrBlocked?.result?.summary || null;
      const prevFingerprints = Array.isArray(prevUsage.fingerprints) ? prevUsage.fingerprints.slice(-6) : [];
      for (const task of m.tasks || []) {
        if (task.status === 'blocked' || task.status === 'failed' || task.status === 'paused') {
          const isCascadeBlocked = /^Blocked because prerequisite task/i.test(String(task.result?.summary || ''));
          const nextSpec = task.spec && typeof task.spec === 'object' ? { ...task.spec } : {};
          if (!isCascadeBlocked && recoveredFailureSummary) {
            nextSpec.recoveryStrategyShift = {
              grant: grants + 1,
              previousFailure: String(recoveredFailureSummary).slice(0, 600),
              previousFingerprints: prevFingerprints,
              at: new Date().toISOString(),
            };
            nextSpec.hint = [
              String(nextSpec.hint || '').trim(),
              `RECOVERY #${grants + 1}: Previous attempt failed (${String(recoveredFailureSummary).slice(0, 260)}). Do NOT repeat the exact same approach — inspect actual files on disk and apply the missing implementation directly.`,
            ].filter(Boolean).join(' | ').slice(0, 900);
          }
          this.store.updateTask(missionId, task.id, {
            status: 'ready',
            attempts: 0,
            jobId: null,
            spec: nextSpec,
          });
        }
      }
      this.store.updateMission(missionId, {
        usage: {
          ...prevUsage,
          // Keep cumulative totals intact; preserve recovery context for strategy shifting
          // while resetting per-window loop guards & retry window.
          totalAiCalls: Number(prevUsage.totalAiCalls ?? prevUsage.aiCalls ?? 0),
          totalTokens: Number(prevUsage.totalTokens ?? prevUsage.tokens ?? 0),
          totalLatencyMs: Number(prevUsage.totalLatencyMs ?? prevUsage.latencyMs ?? 0),
          aiCalls: 0,
          tokens: 0,
          replans: 0,
          fingerprints: [],
          failureIncidents: [],
          lastRecoveryFailure: recoveredFailureSummary ? {
            taskId: recoveredTargetTaskId,
            summary: String(recoveredFailureSummary).slice(0, 600),
            fingerprints: prevFingerprints,
            at: new Date().toISOString(),
          } : (prevUsage.lastRecoveryFailure || null),
          startedAt: new Date().toISOString(),
          recoveryGrants: grants + 1,
        },
      });
      this.store.recordEvent(missionId, recoveredTargetTaskId, 'recovery_granted', `User granted a fresh recovery window (${grants + 1}/${MAX_USER_RECOVERY_GRANTS}) with preserved diagnosis context.`);
      m = this.store.getMission(missionId, { expectedProjectKey });
    }
    const failedTask = (m.tasks || []).find((task) => task.status === 'failed');
    if (failedTask) {
      const budgetCheck = checkMissionBudget(m);
      const replansUsed = Number(m.usage?.replans || 0);
      const maxReplans = Number(m.budget?.maxReplans ?? 3);
      if (!budgetCheck.ok || replansUsed >= maxReplans) {
        const reason = !budgetCheck.ok ? budgetCheck.reason : `Replan limit reached (${replansUsed}/${maxReplans}).`;
        throw Object.assign(new Error(`Mission cannot be auto-recovered: ${reason}`), { code: 'RECOVERY_BUDGET_EXHAUSTED' });
      }

      const completed = (m.tasks || []).filter((task) => task.status === 'passed' || task.status === 'skipped');
      const remaining = (m.tasks || []).filter((task) => task.status !== 'passed' && task.status !== 'skipped');
      const pmForRecover = await this.#loadProjectModel(m.projectId);
      const replanned = await runWithUsageContext({
        missionId: m.id,
        jobId: m.jobId || `mission:${m.id}:control`,
        projectId: m.projectId || null,
      }, () => this.planner.replan({
        mission: m,
        failedTask: { ...failedTask, result: failedTask.result },
        evaluation: {
          decision: 'replan',
          hint: failedTask.result?.summary || recoveredFailureSummary || 'Recover the failed task using the current Builder fixes.',
          reason: failedTask.result?.summary || recoveredFailureSummary || 'Resume failed task with a bounded alternative plan.',
        },
        completedTasks: completed,
        remainingTasks: remaining,
        projectModel: pmForRecover,
        language: m.language,
        modelSelection: m.panelModel,
      }));
      const nextVersion = m.planVersion + 1;
      const scopeOk = this.#withinApprovedScope(m, replanned.tasks);
      this.store.updateMission(missionId, {
        planVersion: nextVersion,
        usage: { replans: replansUsed + 1 },
      });
      this.store.savePlanTasks(missionId, nextVersion, replanned.tasks);
      m = this.store.getMission(missionId, { expectedProjectKey });
      if (scopeOk && m.approval) {
        this.store.updateMission(missionId, {
          approval: { ...m.approval, planHash: this.#computePlanHash(m), at: new Date().toISOString() },
        });
      } else {
        this.store.updateMission(missionId, { status: 'draft', approval: null });
        this.store.recordEvent(missionId, failedTask.id, 'plan_reapproval_required', 'Recovery replan expanded file scope; explicit user re-approval required.');
        return this.store.getMission(missionId, { expectedProjectKey });
      }
      this.store.recordEvent(missionId, failedTask.id, 'mission_replanned', `Recovered failed Mission with bounded replan v${nextVersion}.`, {
        planVersion: nextVersion,
        diff: replanned.diff,
        recovery: true,
      });
      m = this.store.getMission(missionId, { expectedProjectKey });
    }
    await this.#retireStoppingLoop(missionId);
    if (!this.isLoopActive(missionId)) {
      for (const t of m.tasks || []) {
        const orphanRunning = t.status === 'running' && (!t.jobId || !this.jobs?.active?.has?.(t.jobId));
        // paused tasks restart cleanly: no stale cancelled jobId, fresh idempotency nonce (resumeNonce)
        if (orphanRunning || t.status === 'paused') {
          this.store.updateTask(missionId, t.id, { status: 'ready', jobId: null });
        }
      }
    }
    const usage = { ...(m.usage || {}), autoRun: Boolean(autoRun), phase: null, resumeNonce: Number(m.usage?.resumeNonce || 0) + 1, startedAt: m.usage?.startedAt || new Date().toISOString() };
    this.store.updateMission(missionId, { status: autoRun ? 'running' : 'approved', usage });
    try {
      const ckptRes = await loadWorkflowCheckpointPy(this.#workflowCheckpointDir(m), missionId, { expectedProjectId: m.projectId });
      const activeModel = m.panelModel || null;
      const resumeMeta = await prepareResumeWorkflowPy(ckptRes?.ok ? ckptRes.checkpoint : this.store.getMission(missionId), {
        newModel: activeModel,
      });
      if (resumeMeta?.ok && resumeMeta.handoff_digest) {
        const curBrief = this.store.getMission(missionId)?.brief || {};
        this.store.updateMission(missionId, {
          brief: {
            ...curBrief,
            handoffDigest: {
              ...resumeMeta.handoff_digest,
              skip_done_ids: resumeMeta.skip_done_ids || [],
              model_switched: Boolean(resumeMeta.model_switched),
            },
          },
        });
        if (resumeMeta.model_switched) {
          this.store.recordEvent(missionId, null, 'model_switch_handoff', `Switched model cleanly with preserved DONE state (${JSON.stringify(resumeMeta.previous_model)} -> ${JSON.stringify(resumeMeta.current_model)}).`, {
            skipDoneIds: resumeMeta.skip_done_ids || [],
          });
        }
        await this.#saveWorkflowCheckpoint(this.store.getMission(missionId), {
          modelSwitch: resumeMeta.model_switched
            ? { from: resumeMeta.previous_model, to: resumeMeta.current_model, reason: 'resume_model_switch' }
            : null,
        });
      }
    } catch { /* non-fatal resume checkpoint sync */ }
    this.#updateBadges(m.projectId, { running: autoRun, needsDecision: false });
    this.store.recordEvent(missionId, null, 'mission_resumed', 'Mission resumed.');
    if (autoRun) {
      this.startAutoLoop(missionId, { expectedProjectKey }).catch((e) => {
        this.log?.error?.('panel.dispatcher.resume_err', { missionId, error: e?.message });
      });
    }
    return this.store.getMission(missionId);
  }

  async cancel(missionId, { expectedProjectKey = null } = {}) {
    const m = this.store.getMission(missionId, { expectedProjectKey });
    if (!m) throw Object.assign(new Error('Mission not found'), { code: 'NOT_FOUND' });
    const loop = this.activeLoops.get(missionId);
    if (loop) {
      loop.cancelRequested = true;
      if (loop.currentJobId && this.jobs?.requestCancel) {
        this.jobs.requestCancel(loop.currentJobId);
      }
    }
    for (const t of m.tasks || []) {
      if (t.status === 'running' || t.status === 'paused') {
        if (t.jobId && this.jobs?.requestCancel) this.jobs.requestCancel(t.jobId);
        this.store.updateTask(missionId, t.id, { status: 'skipped', result: { status: 'cancelled', summary: 'Cancelled by user.' } });
      }
    }
    this.store.updateMission(missionId, { status: 'cancelled' });
    this.#updateBadges(m.projectId, { running: false, needsDecision: false });
    this.store.recordEvent(missionId, null, 'mission_cancelled', 'Mission cancelled by user.');
    return this.store.getMission(missionId);
  }

  async runNextTask(missionId, {
    expectedProjectKey = null,
    confirmHighRisk = false,
    userAnswer = null,
    modelSelection = null,
    autoLoop = false,
    forcedTaskId = null,
  } = {}) {
    let m = this.store.getMission(missionId, { expectedProjectKey: this.#key(missionId, expectedProjectKey) });
    if (!m) throw Object.assign(new Error('Mission not found'), { code: 'NOT_FOUND' });
    if (['done', 'cancelled', 'failed'].includes(m.status)) {
      return { ok: false, finished: true, mission: m };
    }
    if (['awaiting_approval', 'draft', 'acceptance_review'].includes(m.status)) {
      throw Object.assign(new Error('Mission must be approved before executing tasks.'), { code: 'APPROVAL_REQUIRED' });
    }
    if (!hasExecutionApproval(m)) {
      throw Object.assign(new Error('Plan must be approved by the user before execution.'), { code: 'PLAN_NOT_APPROVED' });
    }
    const curPlanHash = this.#computePlanHash(m);
    if (m.approval?.planHash && curPlanHash && m.approval.planHash !== curPlanHash) {
      throw Object.assign(new Error('Plan has changed since user approval; re-approval is required.'), { code: 'PLAN_HASH_MISMATCH' });
    }

    const budgetCheck = checkMissionBudget(m);
    if (!budgetCheck.ok) {
      const mission = await this.#blockForBudget(missionId, null, budgetCheck.reason, budgetCheck.code);
      return { ok: false, blocked: true, budgetBlocked: true, reason: budgetCheck.reason, mission };
    }

    const answeredTask = userAnswer
      ? (m.tasks || []).find((candidate) => candidate.status === 'blocked')
      : null;
    const forcedTask = forcedTaskId
      ? (m.tasks || []).find((candidate) => candidate.id === forcedTaskId && ['ready', 'queued'].includes(candidate.status))
      : null;
    let task = answeredTask || forcedTask || this.store.nextRunnableTask(missionId);
    if (!task) {
      const activeLoopJobId = this.activeLoops.get(missionId)?.currentJobId;
      const orphanedRunning = (m.tasks || []).find(
        (candidate) => candidate.status === 'running'
          && (!candidate.jobId || (candidate.jobId !== activeLoopJobId && !this.jobs?.active?.has?.(candidate.jobId))),
      );
      if (orphanedRunning) {
        this.store.updateTask(missionId, orphanedRunning.id, { status: 'ready' });
        task = this.store.nextRunnableTask(missionId);
      }
    }
    if (!task) {
      const done = await this.#finalizeIfComplete(missionId);
      if (!done.finished) {
        const mCur = done.mission || this.store.getMission(missionId);
        const curTasks = mCur?.tasks || [];
        const hasBlockedForUser = curTasks.some((candidate) => candidate.status === 'blocked');
        const hasFailedStop = curTasks.some((candidate) => candidate.status === 'failed');
        const stuckTasks = curTasks.filter((candidate) => candidate.status === 'pending' || candidate.status === 'ready');
        if (!hasBlockedForUser && !hasFailedStop && stuckTasks.length > 0) {
          const doneIds = new Set(curTasks.filter((c) => c.status === 'passed' || c.status === 'skipped').map((c) => c.id));
          const healTarget = stuckTasks.find((c) => (c.spec?.kind || c.kind) !== 'verify') || stuckTasks[0];
          const safeDeps = (healTarget.dependsOn || []).filter((d) => doneIds.has(d));
          this.store.updateTask(missionId, healTarget.id, { dependsOn: safeDeps, status: 'ready' });
          this.store.recordEvent(
            missionId,
            healTarget.id,
            'deadlock_repaired',
            `Auto-repaired cyclic/broken task dependencies on ${healTarget.id} so execution can continue.`,
            { clearedDeps: (healTarget.dependsOn || []).filter((d) => !doneIds.has(d)) },
          );
          task = this.store.nextRunnableTask(missionId);
        }
      }
      if (!task) {
        const doneAfterHeal = await this.#finalizeIfComplete(missionId);
        if (!doneAfterHeal.finished && autoLoop) {
          const mCur = doneAfterHeal.mission || this.store.getMission(missionId);
          const unresolved = (mCur?.tasks || []).filter((candidate) => ['blocked', 'failed'].includes(candidate.status));
          const terminalBlock = unresolved.length > 0;
          const unresolvedSummary = unresolved
            .slice(0, 5)
            .map((candidate) => `${candidate.title || candidate.id} (${candidate.status})`)
            .join(', ');
          const pauseMessage = terminalBlock
            ? `No runnable tasks remain because ${unresolved.length} task(s) are blocked or failed${unresolvedSummary ? `: ${unresolvedSummary}` : ''}. Completed work is preserved; review the blockers, undo, or start a new focused action.`
            : 'No runnable tasks remain in the current plan state; Plan paused cleanly.';
          this.store.updateMission(missionId, { status: terminalBlock ? 'blocked' : 'paused' });
          this.#updateBadges(mCur?.projectId, { running: false, needsDecision: false });
          this.store.recordEvent(missionId, null, terminalBlock ? 'mission_blocked_no_runnable_tasks' : 'mission_error_paused', pauseMessage, {
            unresolvedTaskIds: unresolved.map((candidate) => candidate.id).slice(0, 20),
          });
          return {
            ok: false,
            blocked: terminalBlock,
            paused: !terminalBlock,
            finished: false,
            reason: pauseMessage,
            mission: this.store.getMission(missionId),
          };
        }
        return { ok: true, finished: doneAfterHeal.finished, mission: doneAfterHeal.mission };
      }
    }

    if (answeredTask) {
      const decisionLine = `User decision: ${String(userAnswer).trim()}`;
      const attemptGate = checkTaskAttemptAllowed(m, answeredTask, null);
      if (!attemptGate.ok) {
        const hint = [answeredTask.spec?.hint, decisionLine].filter(Boolean).join('\n');
        const recoveryTask = {
          ...answeredTask,
          spec: { ...(answeredTask.spec || {}), hint },
        };
        const priorResult = answeredTask.result || {};
        const recoveryResult = {
          ...priorResult,
          status: 'failed',
          question: null,
          errors: Array.isArray(priorResult.errors) && priorResult.errors.length
            ? priorResult.errors
            : [{ code: 'TASK_ATTEMPTS_EXCEEDED', message: priorResult.summary || attemptGate.reason }],
        };
        this.store.recordEvent(missionId, answeredTask.id, 'user_answered', 'User supplied recovery guidance after the task attempt limit; switching to an alternative plan.');
        const evaluation = await runWithUsageContext({
          missionId: m.id,
          jobId: m.jobId || `mission:${m.id}:control`,
          projectId: m.projectId || null,
        }, () => this.evaluator.evaluate({
          mission: m,
          task: recoveryTask,
          result: recoveryResult,
          modelSelection: modelSelection || m.panelModel,
        }));
        this.store.updateMission(missionId, { status: 'running' });
        await this.#applyEvaluation(missionId, recoveryTask, recoveryResult, evaluation, modelSelection || m.panelModel);
        let recoveryMission = this.store.getMission(missionId, { expectedProjectKey: this.#key(missionId, expectedProjectKey) });
        if (!autoLoop && recoveryMission?.status === 'running') {
          this.store.updateMission(missionId, { status: 'approved' });
          this.#updateBadges(recoveryMission.projectId, { running: false, needsDecision: false });
          recoveryMission = this.store.getMission(missionId, { expectedProjectKey: this.#key(missionId, expectedProjectKey) });
        }
        return {
          ok: ['replan', 'split_task'].includes(evaluation.decision) && recoveryMission?.status !== 'blocked',
          blocked: recoveryMission?.status === 'blocked',
          budgetBlocked: evaluation.decision === 'budget_blocked' || recoveryMission?.events?.at(-1)?.kind === 'budget_blocked',
          replanned: ['replan', 'split_task'].includes(evaluation.decision),
          evaluation,
          mission: recoveryMission,
        };
      }

      const previousHint = String(answeredTask.spec?.hint || '').trim();
      const hint = previousHint.includes(decisionLine)
        ? previousHint
        : [previousHint, decisionLine].filter(Boolean).join('\n');
      this.store.updateTask(missionId, answeredTask.id, {
        status: 'ready',
        spec: { ...(answeredTask.spec || {}), hint },
      });
      this.store.recordEvent(missionId, answeredTask.id, 'user_answered', 'User supplied the requested decision; continuing the task.');
      task = this.store.getTasks(missionId, m.planVersion).find((candidate) => candidate.id === answeredTask.id);
      m = this.store.getMission(missionId, { expectedProjectKey: this.#key(missionId, expectedProjectKey) });
    }

    // High-risk task always requires explicit per-task confirmation right before execution
    const wsForAutonomy = this.memory?.getWorkspace?.(normalizeProjectKey(m.projectId));
    const isFullAutoLoop = Boolean(autoLoop && wsForAutonomy?.autonomyLevel === 'auto');
    if (task.risk === 'high' && !confirmHighRisk && !isFullAutoLoop) {
      this.store.updateMission(missionId, { status: 'blocked' });
      this.#updateBadges(m.projectId, { running: false, needsDecision: true });
      this.store.recordEvent(missionId, task.id, 'high_risk_confirmation', `Explicit confirmation required for high-risk task: ${task.title}`, { taskId: task.id, risk: 'high' });
      return {
        ok: false,
        needsConfirmation: true,
        risk: 'high',
        task,
        mission: this.store.getMission(missionId),
      };
    }

    const jobProjectId = m.projectId && m.projectId !== GENERAL_PROJECT_KEY ? m.projectId : null;
    const atCapacity = this.jobs?.isProjectBusy
      ? this.jobs.isProjectBusy(jobProjectId)
      : (this.jobs?.isBusy && this.jobs.isBusy(jobProjectId));
    if (atCapacity) {
      const nowMs = Date.now();
      if (nowMs - (this.busyNoted.get(missionId) || 0) >= 15000) {
        this.busyNoted.set(missionId, nowMs);
        const who = this.jobs.activeSummary?.(jobProjectId);
        const count = this.jobs.countActiveForProject?.(jobProjectId);
        const maxP = this.jobs.maxParallelFor?.(jobProjectId);
        this.store.recordEvent(missionId, task.id, 'project_busy', who
          ? `Parallel capacity full (${count}/${maxP}): waiting (${who.type}, ${Math.round(who.ageMs / 1000)}s).`
          : `Parallel capacity full (${count || '?'}/${maxP || '?'}); waiting before queueing task.`, { ...(who || {}), count, maxP });
      }
      return { ok: false, busy: true, task, mission: this.store.getMission(missionId) };
    }

    if (!m.usage?.startedAt) {
      this.store.updateMission(missionId, { usage: { startedAt: new Date().toISOString() } });
    }
    this.store.updateMission(missionId, { status: 'running' });
    this.#updateBadges(m.projectId, { running: true, needsDecision: false });

    const attempt = Number(task.attempts || 0) + 1;
    const specWithHint = { ...(task.spec || {}), title: task.title };
    const builderMode = builderModeForMissionTask({ missionTitle: m.title, task, attempt });
    const completedTasksSummary = (m.tasks || [])
      .filter((candidate) => candidate.status === 'passed')
      .slice(-8)
      .map((candidate) => ({
        id: candidate.id,
        title: String(candidate.title || '').slice(0, 120),
        summary: redactText(String(candidate.result?.summary || '').slice(0, 280)),
        filesChanged: (Array.isArray(candidate.result?.filesChanged) ? candidate.result.filesChanged : []).slice(0, 12),
        fileDiffs: (Array.isArray(candidate.result?.fileDiffs) ? candidate.result.fileDiffs : []).slice(0, 8).map((d) => ({
          path: d.path,
          action: d.action,
          addedLines: d.addedLines,
          removedLines: d.removedLines,
        })),
      }));

    const basePack = m.brief?.evidencePack && typeof m.brief.evidencePack === 'object'
      ? { ...m.brief.evidencePack }
      : null;
    const taskTargets = Array.isArray(specWithHint.targets) && specWithHint.targets.length
      ? specWithHint.targets
      : (Array.isArray(task.targets) && task.targets.length ? task.targets : (basePack?.targets || []));
    let evidencePack = basePack || (taskTargets.length ? {
      targets: taskTargets,
      evidenceRefs: Array.isArray(specWithHint.evidenceRefs) ? specWithHint.evidenceRefs : [],
      rootCauseHypothesis: '',
      acceptanceProbes: [],
      sourceHash: m.brief?.sourceHash || null,
    } : null);

    let evidenceBefore = m.brief?.evidencePack?.evidenceBefore || null;
    let runtimeSnapshot = null;
    if (this.tools && jobProjectId && !evidenceBefore) {
      const [preLogs, preChecks, rtMeta] = await Promise.all([
        this.tools.run('get_preview_logs', { projectId: jobProjectId, tail: 80 }, { boundProjectKey: m.projectId }).catch(() => null),
        this.tools.run('get_browser_checks', { projectId: jobProjectId, last: 1 }, { boundProjectKey: m.projectId }).catch(() => null),
        this.tools.run('get_runtime', { projectId: jobProjectId }, { boundProjectKey: m.projectId }).catch(() => null),
      ]);
      if (rtMeta?.runtimeProfile || rtMeta?.hybrid_gate) runtimeSnapshot = rtMeta;
      if (preLogs || preChecks) {
        evidenceBefore = summarizePreviewEvidence({ previewLogs: preLogs, browserChecks: preChecks });
      }
    }
    if ((evidenceBefore || runtimeSnapshot) && !evidencePack) {
      evidencePack = {
        targets: taskTargets,
        evidenceRefs: Array.isArray(specWithHint.evidenceRefs) ? specWithHint.evidenceRefs : [],
        rootCauseHypothesis: '',
        acceptanceProbes: [],
        sourceHash: m.brief?.sourceHash || null,
      };
    }
    if (evidenceBefore && evidencePack && !evidencePack.evidenceBefore) {
      evidencePack = { ...evidencePack, evidenceBefore };
    }
    if (runtimeSnapshot && evidencePack) {
      if (runtimeSnapshot.runtimeProfile && !evidencePack.runtimeProfile) {
        evidencePack.runtimeProfile = {
          runtime_id: runtimeSnapshot.runtimeProfile.runtime_id,
          support_status: runtimeSnapshot.runtimeProfile.support_status || runtimeSnapshot.support_status || null,
          database_requirements: runtimeSnapshot.runtimeProfile.database_requirements || [],
          service_strategy: runtimeSnapshot.runtimeProfile.service_strategy || null,
        };
      }
      if (runtimeSnapshot.hybrid_gate && !evidencePack.hybrid_gate) {
        evidencePack.hybrid_gate = {
          outcome: runtimeSnapshot.hybrid_gate.outcome,
          mandatory_failures: runtimeSnapshot.hybrid_gate.mandatory_failures || [],
          mandatory_not_tested: runtimeSnapshot.hybrid_gate.mandatory_not_tested || [],
        };
      }
    }
    // Verify sourceHash and refresh target line snippets / contentHashes (Evidence Pack v2) before running Builder
    if (this.tools && jobProjectId && evidencePack) {
      try {
        const stats = await this.tools.run('project_stats', { projectId: jobProjectId }, { boundProjectKey: m.projectId }).catch(() => null);
        const expectedHash = evidencePack.sourceHash || m.brief?.sourceHash || null;
        if (stats?.sourceHash && expectedHash && stats.sourceHash !== expectedHash) {
          const refreshedRel = await this.tools.run('find_relevant_files', {
            projectId: jobProjectId,
            query: `${task.title || ''} ${specWithHint.goal || m.goal || ''}`.trim(),
            mode: 'improve',
            limit: 6,
          }, { boundProjectKey: m.projectId }).catch(() => null);
          const refreshedTargets = taskTargets.length
            ? taskTargets
            : (refreshedRel?.files || []).slice(0, 4).map((f) => ({ path: f.path }));
          evidencePack = {
            ...evidencePack,
            sourceHash: stats.sourceHash,
            staleFromHash: expectedHash,
            driftNote: `Project files changed since planning (old=${expectedHash.slice(0, 8)}, current=${stats.sourceHash.slice(0, 8)}); re-verified target paths before executing step.`,
            targets: refreshedTargets,
          };
          this.store.updateMission(missionId, { brief: { ...(m.brief || {}), sourceHash: stats.sourceHash } });
          if (task.spec?.evidencePack) {
            this.store.updateTask(missionId, task.id, { spec: { ...task.spec, evidencePack: { ...task.spec.evidencePack, sourceHash: stats.sourceHash } } });
          }
          this.store.recordEvent(missionId, task.id, 'evidence_refreshed', evidencePack.driftNote, {
            oldHash: expectedHash,
            newHash: stats.sourceHash,
          });
        } else if (stats?.sourceHash && !evidencePack.sourceHash) {
          evidencePack.sourceHash = stats.sourceHash;
        }
        // Attach compact, budget-capped Handoff Packet v2 governed by actual execution capability
        const handoffExecCap = task.spec?.capabilityProfile || m.brief?.executionCapabilityProfile || profileModelCapability({
          modelId: m.panelModel?.ref || m.panelModel?.model || task.spec?.executionModel || '',
          modelSelection: m.panelModel || null,
        });
        evidencePack.handoffPacket = buildHandoffPacketV2({
          intent: specWithHint.goal || task.title || m.goal || '',
          taskKind: task.kind || specWithHint.kind || 'edit',
          scope: {
            targets: (Array.isArray(evidencePack.targets) ? evidencePack.targets : []).map((t) => (typeof t === 'string' ? t : t?.path)).filter(Boolean),
          },
          acceptance: Array.isArray(specWithHint.acceptance) ? specWithHint.acceptance : [],
          sourceHash: evidencePack.sourceHash || m.brief?.sourceHash || '',
          evidence: [evidencePack.driftNote, evidencePack.rootCauseHypothesis].filter(Boolean),
          capabilityProfile: handoffExecCap,
        });
        // Refresh stale target excerpts/contentHashes from disk
        const projNow = this.projects?.get?.(jobProjectId);
        if (projNow && this.projects?.sourceDir && Array.isArray(evidencePack.targets) && evidencePack.targets.length) {
          const sDir = this.projects.sourceDir(projNow.slug);
          const enriched = [];
          for (const tgt of evidencePack.targets.slice(0, 8)) {
            if (!tgt?.path) continue;
            try {
              const raw = await fs.readFile(path.join(sDir, tgt.path), 'utf8');
              const linesArr = raw.split('\n');
              const fileHash = createHash('sha256').update(raw).digest('hex').slice(0, 12);
              let startL = 1;
              let endL = Math.min(linesArr.length, 40);
              if (tgt.lines) {
                const parts = String(tgt.lines).match(/(\d+)(?:\s*-\s*(\d+))?/);
                if (parts) {
                  startL = Math.max(1, Number(parts[1]));
                  endL = Math.min(linesArr.length, Number(parts[2] || startL + 39));
                  if (endL - startL + 1 > 40) endL = startL + 39;
                }
              }
              const excerpt = linesArr.slice(startL - 1, endL).join('\n');
              enriched.push({
                ...tgt,
                lines: tgt.lines || `${startL}-${endL}`,
                excerpt,
                contentHash: fileHash,
              });
            } catch {
              enriched.push(tgt);
            }
          }
          if (enriched.length) evidencePack = { ...evidencePack, targets: enriched };
        }
      } catch { /* non-fatal drift check */ }
    }

    // UPTC + Task Contract (Unified Agent Communication Protocol)
    const prevFail = summarizePreviousFailure(task.result);
    // v1.25: a repair may always touch the file named by its own evidence (stack trace / syntax error), so it is never
    // blocked by ALLOWED_SCOPE_VIOLATION and rolled back for fixing exactly what the diagnosis pointed at.
    try {
      // Attach the code around the failing line so ONE repair task has everything it needs (no rescan, no fan-out).
      if (prevFail && builderMode === 'DIAGNOSE_AND_FIX' && this.projects?.get && jobProjectId) {
        const proj0 = this.projects.get(jobProjectId);
        const dir0 = proj0 && typeof this.projects.sourceDir === 'function' ? this.projects.sourceDir(proj0.slug) : null;
        const first = extractErrorFilePaths(prevFail.summary, prevFail.errors, prevFail.failedChecks)[0];
        if (dir0 && first) {
          const full0 = path.join(dir0, first);
          if (full0.startsWith(path.resolve(dir0) + path.sep)) {
            const text0 = await fs.readFile(full0, 'utf8').catch(() => null);
            if (text0 != null) {
              const lineNo = Number((JSON.stringify([prevFail.summary, prevFail.errors]).match(new RegExp(`${first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:(\\d+)`)) || [])[1]) || 1;
              const lines0 = text0.split('\n');
              const from = Math.max(0, lineNo - 16);
              prevFail.codeAround = { path: first, startLine: from + 1, excerpt: redactText(lines0.slice(from, lineNo + 15).join('\n')).slice(0, 3500) };
            }
          }
        }
      }
      // Reconcile guessed pre-creation paths (e.g. server.js -> src/server.js) against real project files on disk
      if (jobProjectId && this.projects?.get && typeof this.projects?.sourceFiles === 'function') {
        const projRec = this.projects.get(jobProjectId);
        const projFiles = projRec ? await this.projects.sourceFiles(projRec).catch(() => []) : [];
        if (projFiles.length) {
          const reconciled = reconcileAllowedPaths(specWithHint.scope || {}, projFiles);
          if (reconciled.reconciledAliases?.length) {
            specWithHint.scope = { allowedPaths: reconciled.allowedPaths, forbiddenPaths: reconciled.forbiddenPaths || specWithHint.scope?.forbiddenPaths };
            const aliasMap = new Map(reconciled.reconciledAliases.map((a) => [a.from, a.to]));
            for (const tgt of taskTargets) {
              if (tgt?.path && aliasMap.has(tgt.path)) tgt.path = aliasMap.get(tgt.path);
            }
            this.store.recordEvent(
              missionId,
              task.id,
              'scope_reconciled',
              `Reconciled task paths to actual project files: ${reconciled.reconciledAliases.map((a) => `${a.from} -> ${a.to}`).join(', ')}`,
              { aliases: reconciled.reconciledAliases },
            );
          }
        }
      }
      const projFilesForExists = (jobProjectId && this.projects?.get && typeof this.projects?.sourceFiles === 'function')
        ? await this.projects.sourceFiles(this.projects.get(jobProjectId)).catch(() => [])
        : [];
      const existsSet = projFilesForExists.length ? new Set(projFilesForExists) : null;
      const widened = expandAllowedPaths(specWithHint.scope || {}, {
        builderMode,
        evidence: prevFail,
        errorTexts: [specWithHint.hint, specWithHint.goal, specWithHint.displayGoal],
        existsFn: existsSet ? (rel) => existsSet.has(rel) : null,
        allowEvidenceExpand: builderMode === 'DIAGNOSE_AND_FIX' || Boolean(prevFail),
      });
      if (widened.expandedFromEvidence?.length) {
        specWithHint.scope = {
          ...widened,
          expansions: [
            ...(Array.isArray(specWithHint.scope?.expansions) ? specWithHint.scope.expansions : []),
            {
              at: new Date().toISOString(),
              addedPaths: widened.expandedFromEvidence,
              rejectedPaths: [],
              reason: prevFail ? 'Auto-expanded from prior failure evidence' : `Auto-expanded in ${builderMode} mode`,
              actor: 'panel-dispatcher',
            },
          ].slice(-20),
        };
        const existingTargetPaths = new Set(taskTargets.map((t) => t?.path).filter(Boolean));
        for (const relPath of widened.expandedFromEvidence) {
          if (!relPath || existingTargetPaths.has(relPath)) continue;
          existingTargetPaths.add(relPath);
          taskTargets.push({ path: relPath });
          if (evidencePack && Array.isArray(evidencePack.targets)) {
            evidencePack.targets.push({ path: relPath });
          }
        }
        this.store.recordEvent(missionId, task.id, 'scope_expanded_from_evidence', `Allowed paths extended with ${widened.expandedFromEvidence.join(', ')} (named by the error evidence).`, { added: widened.expandedFromEvidence });
      }
    } catch { /* scope expansion is best-effort */ }
    const { ctx: uptcCtx, contract, validation: contractValidation, idempotencyKey: baseIdempotencyKey } = assembleFromMission({
      mission: m,
      task: { ...task, spec: specWithHint, targets: taskTargets },
      attempt,
      evidencePack,
      completedTasksSummary,
      previousFailureEvidence: prevFail,
    });
    const idempotencyKey = `${baseIdempotencyKey}:r${Number(m.usage?.resumeNonce || 0)}:t${Number(task.spec?.transientRetries || 0)}`;
    if (!contractValidation.ok) {
      this.store.updateTask(missionId, task.id, { status: 'blocked', result: { summary: contractValidation.reason } });
      this.store.recordEvent(missionId, task.id, 'contract_rejected', contractValidation.reason, { reason: contractValidation.reason });
      this.store.updateMission(missionId, { status: 'blocked' });
      this.#updateBadges(m.projectId, { running: false, needsDecision: true });
      return {
        ok: false,
        code: 'CONTRACT_INVALID',
        reason: contractValidation.reason,
        task,
        mission: this.store.getMission(missionId),
      };
    }

    const isCurrentVerify = (task.spec?.kind || task.kind || 'code') === 'verify';
    const hasPendingDownstreamCodingTasks = !isCurrentVerify && (m.tasks || []).some(
      (candidate) => candidate
        && candidate.id !== task.id
        && (candidate.spec?.kind || candidate.kind || 'code') !== 'verify'
        && !['passed', 'skipped'].includes(candidate.status),
    );
    const hasPendingVerifyTask = !isCurrentVerify && (m.tasks || []).some(
      (candidate) => candidate
        && candidate.id !== task.id
        && (candidate.spec?.kind || candidate.kind || 'code') === 'verify'
        && !['passed', 'skipped'].includes(candidate.status),
    );
    const deferFinalVerify = !isCurrentVerify && (hasPendingDownstreamCodingTasks || hasPendingVerifyTask);

    const payload = {
      missionId,
      taskId: task.id,
      projectId: jobProjectId,
      builderMode,
      hasPendingDownstreamCodingTasks,
      hasPendingVerifyTask,
      deferFinalVerify,
      spec: specWithHint,
      targets: taskTargets,
      evidencePack,
      acceptance: Array.isArray(specWithHint.acceptance) ? specWithHint.acceptance : [],
      completedTasksSummary,
      attempt,
      hint: specWithHint.hint || '',
      previousFailureEvidence: prevFail,
      language: m.language,
      preferTemplate: m.brief?.preferTemplate !== false,
      templateId: m.brief?.templateId || null,
      templateChoice: m.brief?.templateChoice || null,
      templateBlueprint: m.brief?.templateBlueprint || null,
      selectedElement: m.brief?.selectedElement || null,
      nlu: m.brief?.nlu || null,
      blueprint: m.brief?.blueprint || null,
      implementationBlueprint: m.brief?.implementationBlueprint || m.implementationBlueprint || null,
      handoffPacket: specWithHint.handoffPacket || evidencePack?.handoffPacket || null,
      executionCapability: task.spec?.capabilityProfile || m.brief?.executionCapabilityProfile || profileModelCapability({
        modelId: m.panelModel?.ref || m.panelModel?.model || task.spec?.executionModel || '',
        modelSelection: m.panelModel || null,
      }),
      contractV3: specWithHint.contractV3 || buildTaskContractV3({
        task: { ...task, spec: specWithHint, targets: taskTargets },
        verifiedTargets: taskTargets.map((t) => (typeof t === 'string' ? t : t?.path)).filter(Boolean),
        capabilityProfile: task.spec?.capabilityProfile || m.brief?.executionCapabilityProfile || profileModelCapability({
          modelId: m.panelModel?.ref || m.panelModel?.model || task.spec?.executionModel || '',
          modelSelection: m.panelModel || null,
        }),
        originalGoal: m.goal || m.title || '',
        diagnosisContext: m.diagnosisContext || null,
      }),
      missionHasValidatedPlan: Boolean(
        m.brief?.implementationBlueprint
        || m.implementationBlueprint
        || m.brief?.isCoordinatorPlan
        || (m.planSpec && Array.isArray(m.tasks) && m.tasks.length >= 1)
      ),
      projectName: m.brief?.projectName || null,
      missionGoal: String(m.goal || m.title || '').slice(0, 3500),
      missionTitle: String(m.title || '').slice(0, 160),
      missionPlanOutline: (m.tasks || []).slice(0, 20).map((t) => String(t.title || '').slice(0, 120)).filter(Boolean),
      preferredTier: (task?.spec?.preferredTier || ((task?.kind === 'micro_fix' && task?.spec?.allowModelEscalation !== false) ? 'strong' : null) || null),
      preferStrongModel: Boolean(task?.spec?.preferStrongModel || (task?.kind === 'micro_fix' && task?.spec?.allowModelEscalation !== false)),
      allowModelEscalation: task?.spec?.allowModelEscalation !== false,
      ...(task?.spec?.lockModel !== undefined ? { lockModel: Boolean(task.spec.lockModel) } : {}),
      ...(task?.spec?.escalationReason ? { escalationReason: task.spec.escalationReason } : {}),
      expandWorkspace: Boolean(task?.spec?.expandWorkspace || task?.kind === 'micro_fix'),
      // Protocol v1
      contract,
      contractVersion: contract.contractVersion,
      planHash: contract.planHash,
      idempotencyKey,
      uptc: {
        missionId: contract.missionId,
        taskId: contract.taskId,
        planHash: contract.planHash,
        planVersion: contract.planVersion,
      },
    };

    // Idempotency guard: avoid re-enqueuing an identical STILL-ACTIVE job for the same contract hash.
    // Never return deduplicated=true for an already-settled ('done') job while task.status is 'ready' (prevents infinite tight loop).
    if (task.jobId && this.jobs?.get) {
      const priorJob = this.jobs.get(task.jobId);
      if (priorJob && priorJob.payload?.idempotencyKey === idempotencyKey && ['queued', 'running', 'cancelling', 'WAITING_RETRY'].includes(priorJob.status)) {
        return { ok: false, busy: true, deduplicated: true, jobId: priorJob.id, mission: this.store.getMission(missionId) };
      }
    }

    // P5: file leases for write targets (unified/shadow). Blocks conflicting concurrent writers.
    const rtFlags = runtimeFlags(getAgentRuntime(m?.agentRuntime || process.env.AGENT_RUNTIME));
    const writeTargets = [
      ...((task.spec?.writes || task.writes || []).map(String)),
      ...((taskTargets || []).map((t) => (typeof t === 'string' ? t : t?.path)).filter(Boolean)),
    ].filter(Boolean);
    let leaseOwner = `${missionId}:${task.id}`;
    if (rtFlags.allowParallelWaves || rtFlags.mode === 'unified' || rtFlags.mode === 'shadow') {
      const pmForLease = await this.#loadProjectModel(m.projectId);
      const inferred = writeTargets.length ? { writes: writeTargets } : inferReadsWrites(task, { projectModel: pmForLease });
      const leaseNs = m.projectId || 'default';
      const lease = acquireLeases(leaseOwner, inferred.writes || writeTargets, { ttlMs: 180_000, namespace: leaseNs });
      if (!lease.ok) {
        this.store.recordEvent(missionId, task.id, 'file_lease_blocked', `Write lease blocked by concurrent task`, {
          blocked: lease.blocked,
        });
        // Soft fail: requeue as ready later rather than corrupt files
        this.store.updateTask(missionId, task.id, { status: 'ready' });
        return { ok: false, busy: true, leaseBlocked: true, mission: this.store.getMission(missionId) };
      }
      payload.lease = { owner: leaseOwner, writes: lease.acquired };
      // Log wave plan once per mission tick
      try {
        const allTasks = (m.tasks || []).map((t) => ({
          id: t.id,
          dependsOn: t.dependsOn || [],
          reads: t.spec?.reads || [],
          writes: t.spec?.writes || [],
        }));
        const envMaxP = process.env.AGENT_MAX_PARALLEL != null && process.env.AGENT_MAX_PARALLEL !== ''
          ? Math.min(4, Math.max(1, Number(process.env.AGENT_MAX_PARALLEL) || 1))
          : 1;
        const wavePlan = planWaves(allTasks, { maxParallel: Math.min(envMaxP, rtFlags.maxParallelDefault || 1), projectModel: pmForLease });
        this.store.recordEvent(missionId, task.id, 'scheduler_waves', `Wave plan: ${wavePlan.waves.length} wave(s), ${wavePlan.conflicts.length} conflict(s)`, {
          waves: wavePlan.waves.slice(0, 12),
          conflicts: wavePlan.conflicts.slice(0, 12),
        });
      } catch { /* non-fatal */ }
    }

    const job = this.jobs.enqueue({ type: 'mission_task', projectId: jobProjectId, payload });
    // Persist UPTC with actual jobId so restarts resume cleanly
    try {
      if (this.projects && jobProjectId) {
        const project = this.projects.get?.(jobProjectId) || { id: jobProjectId };
        await persistUptc(this.projects, project, { mission: m, task, jobId: job.id, ctx: uptcCtx, contract });
      }
    } catch { /* non-fatal */ }

    this.store.updateTask(missionId, task.id, { status: 'running', attempts: attempt, jobId: job.id });
    this.store.recordEvent(missionId, task.id, 'task_started', `Started task (${attempt}): ${task.title}`, { jobId: job.id, attempt, idempotencyKey });

    const loopCtrl = this.activeLoops.get(missionId) || {};
    loopCtrl.currentJobId = job.id;

    // Start job execution cleanly via JobQueue
    this.jobs.kick(job).catch(() => {});

    const monitor = { detected: false, signals: [], recordedSignals: 0 };
    const settledJob = await this.#pollJobUntilDone(missionId, task.id, job.id, monitor);
    loopCtrl.currentJobId = null;
    try { releaseLeases(`${missionId}:${task.id}`, null, { namespace: m.projectId || 'default' }); } catch { /* non-fatal */ }

    // Use this job's own result only; project/time windows can include unrelated work.
    try {
      const resultAiCalls = Number(settledJob?.result?.aiCalls || settledJob?.result?.usage?.aiCalls || 0);
      const resultTokens = Number(settledJob?.result?.tokens || settledJob?.result?.usage?.totalTokens || settledJob?.result?.usage?.tokens || 0);
      const resultDurationMs = Number(settledJob?.result?.durationMs || 0);
      if (typeof this.store?.recordJobAiUsage === 'function') {
        this.store.recordJobAiUsage(missionId, {
          aiCalls: resultAiCalls,
          tokens: resultTokens,
          durationMs: resultDurationMs,
          jobId: job.id,
        });
      }
    } catch { /* non-fatal usage sync */ }

    const latestMission = this.store.getMission(missionId);
    if (latestMission?.status === 'cancelled' || loopCtrl.cancelRequested) {
      return { ok: false, cancelled: true, mission: latestMission };
    }
    if (latestMission?.status === 'paused' || loopCtrl.pauseRequested) {
      return { ok: false, paused: true, mission: latestMission };
    }
    const cancelCheck = detectUserCancelled({ job: settledJob, mission: latestMission, message: settledJob?.error });
    if (cancelCheck.detected) {
      this.store.updateTask(missionId, task.id, { status: 'ready', result: { status: 'cancelled', code: 'USER_CANCELLED', summary: 'Cancelled by user.' } });
      this.store.updateMission(missionId, { status: 'paused' });
      this.#updateBadges(m.projectId, { running: false, needsDecision: false });
      this.store.recordEvent(missionId, task.id, 'user_cancelled', 'Cancelled by user; mission paused cleanly and ready to resume.', { code: 'USER_CANCELLED', jobId: job.id });
      appendAuditEvent({ source: 'dispatcher', stage: 'run', code: 'USER_CANCELLED', missionId, taskId: task.id, jobId: job.id, projectId: m.projectId, meta: { aiDiagnosisUsed: false, autoRecoveryUsed: false } }).catch(() => {});
      return { ok: false, cancelled: true, userCancelled: true, mission: this.store.getMission(missionId) };
    }

    // Re-attach project idempotently if not already attached during mid-run polling
    const createdPid = settledJob?.result?.projectId || settledJob?.project_id || settledJob?.projectId;
    if (createdPid) {
      await this.#attachCreatedProject(missionId, task.id, createdPid);
    }

    let structuredResult = settledJob.status === 'done'
      ? (settledJob.result || { status: 'failed', summary: 'Empty job result', checks: [], errors: [{ code: 'EMPTY_RESULT', message: 'Missing structured task result' }] })
      : {
          status: 'failed',
          summary: settledJob.error || 'Builder job failed.',
          filesChanged: [],
          checks: [],
          errors: [{ code: 'JOB_FAILED', message: settledJob.error || 'Job failed' }],
        };
    const monitorProviderEvents = (Array.isArray(settledJob?.events) ? settledJob.events : [])
      .filter((ev) => /AI quota\/rate limit was reached|temporarily rate-limited|temporarily unavailable|no remaining quota/i.test(String(ev?.message || ''))
        && !/Trying another verified model|switching to fallback|recovered/i.test(String(ev?.message || '')));
    const noFilesChanged = !Array.isArray(structuredResult.filesChanged) || structuredResult.filesChanged.length === 0;
    const providerProbeErrors = Array.isArray(structuredResult.errors) && structuredResult.errors.length
      ? (
        // If only a generic JOB_FAILED / No verified changes message survived sandbox unwind, surface the real provider event error.
        noFilesChanged && monitorProviderEvents.length
          && structuredResult.errors.every((e) => /^(?:JOB_FAILED|EMPTY_RESULT)$/i.test(String(e?.code || '')) || /No verified changes were promoted/i.test(String(e?.message || '')))
          ? monitorProviderEvents.slice(-1).map((ev) => ({ code: 'AI_RATE_LIMIT', message: String(ev.message || '') }))
          : structuredResult.errors
      )
      : (structuredResult.providerCode
        ? [{ code: structuredResult.providerCode, message: structuredResult.summary || settledJob.error || '' }]
        : (noFilesChanged && monitorProviderEvents.length
          ? monitorProviderEvents.slice(-1).map((ev) => ({ code: 'AI_RATE_LIMIT', message: String(ev.message || '') }))
          : []));
    const providerProbeInput = {
      ...structuredResult,
      errors: providerProbeErrors,
    };
    const preMonitorInfra = classifyProviderFailure(providerProbeInput);
    const rawEvidenceStamp = settledJob?.result?.evidenceStamp || structuredResult?.evidenceStamp || null;
    const respCheck = validateBuilderResponse(structuredResult);
    if (respCheck.ok) {
      structuredResult = { ...structuredResult, ...respCheck.response, errors: structuredResult.errors || [], ...(rawEvidenceStamp ? { evidenceStamp: rawEvidenceStamp } : {}) };
    } else if (rawEvidenceStamp) {
      structuredResult = { ...structuredResult, evidenceStamp: rawEvidenceStamp };
    }
    const urOut = settledJob?.result?.unifiedRuntime || null;
    if (urOut) {
      try {
        this.store.recordEvent(missionId, task.id, 'unified_stages_recorded', `Unified stages (${urOut.mode || 'IMPROVE'}/${urOut.status || 'unknown'}): ${(urOut.stagesCompleted || []).join(' -> ')}`, {
          jobId: job.id,
          mode: urOut.mode || null,
          status: urOut.status || null,
          stagesCompleted: Array.isArray(urOut.stagesCompleted) ? urOut.stagesCompleted.slice(0, 12) : [],
          taskOutcome: urOut.taskOutcome || structuredResult.taskOutcome || null,
          verificationStatus: settledJob?.result?.verificationStatus || urOut.taskOutcome?.verificationStatus || null,
          sessionId: urOut.sessionId || null,
        });
      } catch { /* non-fatal */ }
    }
    if (!preMonitorInfra) {
      try {
        const pidForUptc = createdPid || jobProjectId;
        if (this.projects && pidForUptc) {
          const pObj = this.projects.get?.(pidForUptc) || { id: pidForUptc };
          const pSourceDir = pObj.slug && this.projects?.sourceDir ? this.projects.sourceDir(pObj.slug) : null;
          const syncOut = await syncPanelBuilderContext({
            project: pObj,
            projects: this.projects,
            memory: this.memory,
            sourceDir: pSourceDir,
            filesChanged: structuredResult.filesChanged,
            fileDiffs: structuredResult.fileDiffs,
            checks: structuredResult.checks,
            summary: structuredResult.summary,
            status: structuredResult.status,
            taskId: task.id,
            missionId,
            jobId: job.id,
            action: 'mission_task',
            backendContract: structuredResult.backendContract || null,
          }).catch(() => null);
          if (syncOut?.sourceHash) {
            structuredResult.sourceHashAfter = structuredResult.sourceHashAfter || syncOut.sourceHash;
            structuredResult.sourceHash = structuredResult.sourceHash || syncOut.sourceHash;
          }
          if (syncOut?.compactContract && !structuredResult.backendContract) {
            structuredResult.backendContract = syncOut.compactContract;
          }
          const returnCheck = validateReturnReport(structuredResult);
          const detailedReturnCheck = validateReturnReport(structuredResult, {
            job: settledJob,
            providerInfra: preMonitorInfra,
            writes: Array.isArray(structuredResult.filesChanged) ? structuredResult.filesChanged.length : 0,
            toolTrace: structuredResult.toolTrace || null,
          });
          structuredResult.returnReportValidation = returnCheck;
          if (detailedReturnCheck) {
            Object.assign(structuredResult.returnReportValidation, detailedReturnCheck);
          }
          const patchUptc = builderProgressToUptcPatch({
            status: structuredResult.status,
            filesChanged: structuredResult.filesChanged,
            summary: structuredResult.summary,
            failureFingerprint: structuredResult.failureFingerprint,
            recommendedNextAction: structuredResult.recommendedNextAction,
            sourceHashBefore: structuredResult.sourceHashBefore,
            sourceHashAfter: structuredResult.sourceHashAfter,
            checks: structuredResult.checks,
          });
          await persistUptc(this.projects, pObj, {
            mission: this.store.getMission(missionId),
            task,
            jobId: job.id,
            ctx: { ...uptcCtx, ...patchUptc, ...(urOut ? { unifiedRuntime: urOut } : {}) },
            contract,
            sourceHashBefore: structuredResult.sourceHashBefore,
            sourceHashAfter: structuredResult.sourceHashAfter,
            nextAction: structuredResult.recommendedNextAction,
          });
        }
      } catch { /* non-fatal */ }
    }

    if (!preMonitorInfra && hasTechnicalFailure(structuredResult)) {
      const unifiedErrors = unifyStageErrors({
        errors: structuredResult.errors,
        checks: structuredResult.checks,
        monitorSignals: monitor.signals.filter((s) => !RECOVERED_MONITOR_WARNING_RE.test(String(s?.message || ''))),
      });
      structuredResult = { ...structuredResult, errors: unifiedErrors };
    }

    const technicalFailure = Boolean(preMonitorInfra) || settledJob.status === 'failed' || hasTechnicalFailure(structuredResult);

    // Transient provider/network failure (429, 5xx, timeout, DNS): wait and re-run the SAME task. It does not consume
    // a task attempt, an evaluator AI call or a replan — those are reserved for real code/verification failures.
    if (technicalFailure && settledJob.status !== 'cancelled') {
      const cls = classifyFailure(structuredResult);
      const used = Number(task.spec?.transientRetries || 0);
      const rateLimited = isRateLimitFailure(cls.text);
      const maxForFailure = rateLimited ? Math.min(1, this.maxTransientRetries) : this.maxTransientRetries;
      if (cls.kind === 'transient' && used < maxForFailure && !loopCtrl.cancelRequested && !loopCtrl.pauseRequested) {
        const waitMs = transientBackoffMs(used + 1, this.transientBackoffBaseMs, { rateLimited });
        this.store.updateTask(missionId, task.id, {
          status: 'ready',
          jobId: null,
          attempts: Math.max(0, attempt - 1),
          spec: { ...(task.spec || {}), transientRetries: used + 1 },
        });
        this.store.recordEvent(missionId, task.id, 'transient_retry', redactText(`Temporary provider/network error; retrying in ${Math.round(waitMs / 1000)}s (${used + 1}/${this.maxTransientRetries}): ${cls.text.slice(0, 300)}`), {
          jobId: job.id, waitMs, retry: used + 1,
        });
        const until = Date.now() + waitMs;
        while (Date.now() < until && !loopCtrl.cancelRequested && !loopCtrl.pauseRequested) {
          await sleep(Math.min(200, Math.max(10, until - Date.now())));
        }
        let afterMission = this.store.getMission(missionId);
        if (!autoLoop && afterMission?.status === 'running') {
          this.store.updateMission(missionId, { status: 'approved' });
          this.#updateBadges(afterMission.projectId, { running: false, needsDecision: false });
          afterMission = this.store.getMission(missionId);
        }
        return { ok: false, transientRetry: true, taskId: task.id, mission: afterMission };
      }
      // v1.35.1: transient retries are used up (or the provider is out of quota / unreachable). That is an AI
      // INFRASTRUCTURE problem, not a plan or code problem: pause the Mission with the plan and verified work
      // intact. Never fall through to the evaluator (-> retry/split/replan), which would rewrite a healthy plan
      // only because the model could not answer.
      const infra = preMonitorInfra || classifyProviderFailure(structuredResult);
      if (infra && !loopCtrl.cancelRequested) {
        const detail = redactText(String(infra.message || cls.text || 'AI provider unavailable').slice(0, 400));
        this.store.recordEvent(missionId, task.id, 'provider_failure_plan_preserved', `AI provider failure [${infra.code}] — plan v${m.planVersion ?? ''} preserved, no replan, no attempt consumed: ${detail}`, {
          jobId: job.id, code: infra.code, transientRetriesUsed: used,
        });
        await this.#pauseForProvider(missionId, task.id, detail, {
          code: infra.code,
          retryAfterMs: infra.retryAfterMs || 0,
          providerFailures: infra.providerFailures || [],
        });
        if (this.store.getMission(missionId)?.usage?.phase) this.store.updateMission(missionId, { usage: { phase: null } });
        return { ok: false, paused: true, providerPaused: true, taskId: task.id, mission: this.store.getMission(missionId) };
      }
    }

    if (technicalFailure) {
      if (!monitor.detected) {
        const evidence = redactText(String(
          structuredResult.errors?.map((error) => error?.message || error).filter(Boolean).join('; ')
          || structuredResult.summary
          || settledJob.error
          || 'Builder verification failed.',
        ).slice(0, 1000));
        this.store.recordEvent(missionId, task.id, 'monitor_error_detected', evidence, {
          jobId: job.id,
          source: 'task_result',
        });
      }
      if (autoLoop) {
        // v1.25: diagnosis is a PHASE of a running mission, not a pause. Flipping running->paused->running made the UI
        // blink "Working…" on/off. The mission only becomes `paused` when it genuinely stops.
        this.store.updateMission(missionId, { usage: { phase: 'diagnosing' } });
      } else {
        this.store.updateMission(missionId, { status: 'paused' });
        this.#updateBadges(m.projectId, { running: false, needsDecision: false });
      }
      const errDetail = redactText(String(
        structuredResult.errors?.map((e) => `${e?.code ? `[${e.code}] ` : ''}${e?.message || e}`).filter(Boolean).join(' | ')
        || structuredResult.summary
        || settledJob.error
        || 'Unknown verification failure',
      ).slice(0, 600));
      const failedChecks = (Array.isArray(structuredResult.checks) ? structuredResult.checks : [])
        .filter((c) => c && c.pass === false && !c.skipped)
        .map((c) => `${c.name}${c.detail ? `: ${String(c.detail).slice(0, 120)}` : ''}`);
      this.store.recordEvent(missionId, task.id, 'mission_error_paused', `AI Panel paused task "${task.title}" (attempt ${Number(task.attempts || 0) + 1}) to diagnose error: ${errDetail}`, {
        jobId: job.id,
        taskId: task.id,
        failedChecks,
        signals: monitor.signals.slice(0, 5),
      });
      const pauseMs = this.#effectivePostFailurePauseMs();
      if (pauseMs > 0) {
        const continued = await this.#sleepInterruptible(missionId, pauseMs, { allowErrorPaused: true });
        if (!continued) {
          const latestAfterWait = this.store.getMission(missionId);
          if (latestAfterWait?.status === 'cancelled' || loopCtrl.cancelRequested) {
            return { ok: false, cancelled: true, mission: latestAfterWait };
          }
          return { ok: false, paused: true, mission: latestAfterWait };
        }
      }
    }

    // Load attempt ledger & verify before/after preview fingerprints when project exists
    let ledger = null;
    const pidNow = this.store.getMission(missionId)?.projectId;
    if (pidNow && pidNow !== GENERAL_PROJECT_KEY && this.projects?.get) {
      const proj = this.projects.get(pidNow);
      if (proj) {
        let evidenceAfter = null;
        let fpCompare = null;
        if (this.tools && !deferFinalVerify && Array.isArray(structuredResult?.filesChanged) && structuredResult.filesChanged.length) {
          const checkRes = evidenceBefore?.fingerprints?.length
            ? await this.tools.run('run_preview_check', { projectId: pidNow, dryRun: !process.env.PLAYWRIGHT_LIVE_IN_DISPATCHER }, { boundProjectKey: m.projectId }).catch(() => null)
            : null;
          const [afterLogs, afterChecks] = await Promise.all([
            this.tools.run('get_preview_logs', { projectId: pidNow, tail: 80 }, { boundProjectKey: m.projectId }).catch(() => null),
            this.tools.run('get_browser_checks', { projectId: pidNow, last: 1 }, { boundProjectKey: m.projectId }).catch(() => null),
          ]);
          const useLiveCheck = checkRes && !checkRes.dryRun && checkRes.verdict && checkRes.verdict !== 'NOT_VERIFIED';
          evidenceAfter = summarizePreviewEvidence({
            previewLogs: afterLogs,
            browserChecks: useLiveCheck ? { latest: checkRes } : afterChecks,
          });
          if (evidenceBefore?.fingerprints?.length) {
            fpCompare = compareEvidenceFingerprints(evidenceBefore, evidenceAfter);
            structuredResult.evidenceCheck = { evidenceBefore, evidenceAfter, ...fpCompare };
            if (!fpCompare.resolved && structuredResult.status !== 'failed') {
              structuredResult.status = 'failed';
              structuredResult.errors = [
                ...(Array.isArray(structuredResult.errors) ? structuredResult.errors : []),
                { code: 'FINGERPRINT_PERSISTS', message: `Reported error fingerprint still present after edit: ${fpCompare.remainingFingerprints[0]}` },
              ];
            }
          }
        }
        if (typeof this.projects?.readMetadata === 'function' && typeof this.projects?.saveMetadata === 'function') {
          await recordAttempt(this.projects, proj, {
            taskId: task.id,
            sourceHash: structuredResult?.sourceHash || evidencePack?.sourceHash || '',
            result: (settledJob.status === 'failed' || hasTechnicalFailure(structuredResult)) ? 'failed' : 'passed',
            failureFingerprint: evidenceBefore?.fingerprints?.[0] || '',
            evidenceBefore,
            evidenceAfter,
            fingerprintComparison: fpCompare,
          }).catch(() => {});
        }
        if (typeof this.projects?.readMetadata === 'function') {
          ledger = await this.projects.readMetadata(proj, 'agent-attempt-ledger.json', null).catch(() => null);
        }
      }
    }

    const effectiveTechnicalFailure = technicalFailure || settledJob.status === 'failed' || hasTechnicalFailure(structuredResult);
    let evalMission = this.store.getMission(missionId);
    let incidentEpoch = null;
    let incidentKey = null;
    if (effectiveTechnicalFailure) {
      const incidentErrors = structuredResult?.errors?.length ? structuredResult.errors : [structuredResult?.summary || 'Verification failed'];
      incidentKey = computeFailureIncidentKey({ errors: incidentErrors, filesChanged: structuredResult?.filesChanged || [] });
      structuredResult.sourceHash = structuredResult.sourceHash || await this.#projectSourceHash(evalMission);
      const evidence = {
        checks: (Array.isArray(structuredResult?.checks) ? structuredResult.checks : []).slice(0, 10),
        fileDiffs: (Array.isArray(structuredResult?.fileDiffs) ? structuredResult.fileDiffs : []).slice(0, 10),
        sourceHash: structuredResult?.sourceHash || '',
        summary: String(structuredResult?.summary || '').slice(0, 500),
      };
      const evidenceKey = computeFailureEvidenceKey({ evidence, sourceHash: structuredResult?.sourceHash || '' });
      const layer = classifyPanelFailureLayer(structuredResult);
      const recorded = recordFailureOccurrence(evalMission?.usage || {}, {
        failureKey: incidentKey,
        evidenceKey,
        layer,
        summary: redactText((incidentErrors.map((e) => e?.message || e).join('; ') || structuredResult?.summary || '').slice(0, 500)),
      });
      this.store.updateMission(missionId, { usage: { failureIncidents: recorded.incidents } });
      // Phase 3 — DARE 2.0 first: deterministic repair before AI evaluator on known source/deps layers.
      // Attempt on first occurrence; skip if same fingerprint already patched (engine enforces max 1).
      if (['SOURCE_ERROR', 'DEPENDENCY_ERROR', 'ENV_ERROR', 'RUNTIME_ERROR'].includes(layer) || recorded.epoch.occurrences >= 1) {
        const project = evalMission?.projectId && evalMission.projectId !== GENERAL_PROJECT_KEY ? this.projects?.get?.(evalMission.projectId) : null;
        const sourceDir = project && this.projects?.sourceDir ? this.projects.sourceDir(project.slug) : null;
        if (sourceDir) {
          const logsText = incidentErrors.map((e) => e?.message || e).join('\n');
          const dareResult = await this.#tryDareFirstRepair({
            sourceDir,
            logs: logsText,
            missionId,
            taskId: task.id,
            history: Array.isArray(evalMission?.usage?.dareHistory) ? evalMission.usage.dareHistory : [],
          });
          if (dareResult?.applied) {
            invalidateProjectIndex(sourceDir);
            await syncPanelBuilderContext({
              project,
              projects: this.projects,
              memory: this.memory,
              sourceDir,
              filesChanged: dareResult.changed || [],
              checks: structuredResult.checks,
              summary: dareResult.reason,
              status: 'running',
              taskId: task.id,
              missionId,
              action: 'dare_patch',
            }).catch(() => {});
            structuredResult.dareApplied = {
              ruleId: dareResult.ruleId,
              changed: dareResult.changed || [],
              reason: dareResult.reason,
            };
            this.store.recordEvent(missionId, task.id, 'dare_applied', `DARE applied ${dareResult.ruleId || 'rule'}: ${dareResult.reason || ''}`.slice(0, 400), dareResult);
            // Reset task to ready for one free re-run after deterministic fix (does not consume replan budget)
            if (!dareResult.stopped && dareResult.next !== 'AI') {
              this.store.updateTask(missionId, task.id, {
                status: 'ready',
                attempts: Math.max(0, attempt - 1),
                result: { ...structuredResult, dareApplied: structuredResult.dareApplied },
              });
              this.store.recordEvent(missionId, task.id, 'dare_retry_scheduled', 'Task re-queued after successful DARE patch.');
              // Keep mission running so auto-loop continues without AI evaluator this round
              this.store.updateMission(missionId, { status: 'running' });
              this.#updateBadges(evalMission.projectId, { running: true, needsDecision: false });
              return { ok: true, dareApplied: true, mission: this.store.getMission(missionId) };
            }
          } else if (dareResult?.candidate) {
            structuredResult.dareCandidate = dareResult.candidate;
          }
        }
      }
      evalMission = this.store.getMission(missionId);
      incidentEpoch = recorded.epoch;
    }

    const skipAiEval = !effectiveTechnicalFailure && shouldSkipAiEvaluator({ result: structuredResult });
    const projForTools = m.projectId && this.projects?.get?.(m.projectId);
    const srcDirForTools = projForTools?.slug && this.projects?.sourceDir ? this.projects.sourceDir(projForTools.slug) : null;
    const fastAgentEval = (!skipAiEval && effectiveTechnicalFailure)
      ? await buildFastAgentDiagnosis({
          errors: structuredResult.errors || [],
          summary: structuredResult.summary || '',
          sourceDir: srcDirForTools,
          runAgentTools,
          attempt,
          maxAttempts: Math.max(1, Number(evalMission?.budget?.maxAttemptsPerTask ?? task.maxAttempts ?? 2)),
          occurrences: Number(incidentEpoch?.occurrences || 1),
        }).catch(() => null)
      : null;
    let evaluation = skipAiEval
      ? { decision: 'passed', source: 'deterministic_skip_ai', reason: structuredResult.summary || 'All checks passed.' }
      : (fastAgentEval || (this.evaluator?.evaluate
        ? await runWithUsageContext({
            missionId: m.id,
            jobId: m.jobId || `mission:${m.id}:control`,
            projectId: m.projectId || null,
          }, () => this.evaluator.evaluate({
            mission: evalMission,
            task: { ...task, attempts: attempt },
            result: structuredResult,
            ledger,
            modelSelection: modelSelection || m.panelModel,
            onDeepAnalysisStart: technicalFailure && incidentEpoch?.occurrences >= 2
              ? async ({ key, evidenceKey }) => this.#updateIncidentEpoch(missionId, key, evidenceKey, { analysisStatus: 'started' })
              : null,
          }))
        : { decision: effectiveTechnicalFailure ? 'failed' : 'passed', source: 'deterministic_no_evaluator', reason: structuredResult.summary || 'Evaluated without evaluator.' }));
    if (effectiveTechnicalFailure && evaluation.incident) {
      await this.#updateIncidentEpoch(missionId, evaluation.incident.key, evaluation.incident.evidenceKey, {
        analysisStatus: evaluation.incident.analysisStatus,
        diagnosis: evaluation.incident.diagnosis || evaluation.reason || '',
      });
      if (evaluation.analysisMode === 'deep' || evaluation.source === 'incident_guard') {
        this.store.recordEvent(missionId, task.id, evaluation.source === 'incident_guard' ? 'repeat_failure_stopped' : 'repeat_failure_analyzed', evaluation.reason, {
          failureKey: evaluation.incident.key,
          evidenceKey: evaluation.incident.evidenceKey,
          occurrence: evaluation.incident.occurrences,
          layer: evaluation.incident.layer,
          analysisMode: evaluation.analysisMode || 'reused',
        });
      }
    }

    if (effectiveTechnicalFailure) {
      const rootCause = redactText(String(evaluation.reason || structuredResult.summary || 'The verification failure needs investigation.').slice(0, 600));
      const builderHint = redactText(String(
        evaluation.hint
        || 'Inspect the error output and relevant source/configuration, identify the root cause, make the smallest corrective change, then rerun the failing check and related tests.',
      ).slice(0, 1200));
      this.store.recordEvent(missionId, task.id, 'mission_error_diagnosed', rootCause, {
        jobId: job.id,
        decision: evaluation.decision,
        builderHint,
        signals: monitor.signals.slice(0, 5),
      });
    }

    // Self-Tuning (0 AI calls). SELF_TUNING=off: nothing. shadow: record what WOULD change. on: apply.
    const stMode = getSelfTuningMode();
    const stApply = stMode === 'on';
    const stamp = rawEvidenceStamp || structuredResult.evidenceStamp || null;
    const stShadow = (kind, text, data) => {
      if (stMode === 'off') return;
      this.store.recordEvent(missionId, task.id, kind, `${stApply ? '' : '[shadow] '}${text}`, { ...data, shadow: !stApply });
    };
    if (effectiveTechnicalFailure && stMode !== 'off') {
      // Ledger: one structured event per verified error so KPIs/bottlenecks are computed from real data.
      for (const e of (structuredResult.errors || []).slice(0, 4)) {
        const code = String(e?.code || 'TASK_FAILED');
        const stage = /PREVIEW|ROUNDTRIP|API|BROWSER|VERIFY|PERSIST/i.test(code) ? 'verify' : (/BOOT|PORT|START/i.test(code) ? 'run' : 'task');
        appendAuditEvent({
          source: 'dispatcher', stage, code, message: String(e?.message || '').slice(0, 300),
          missionId, taskId: task.id, jobId: job.id, projectId: m.projectId, sourceHash: stamp?.sourceHash || null,
        }).catch(() => {});
      }
      const hasNoChange = (structuredResult.errors || []).some((e) => e?.code === 'NO_CODE_CHANGE') || /NO_CODE_CHANGE/i.test(String(structuredResult.summary || ''));
      const prevNoChange = Number(task.spec?.consecutiveNoChange || 0);
      const consecutiveNoChange = hasNoChange ? prevNoChange + 1 : 0;

      const checksArr = Array.isArray(structuredResult.checks) ? structuredResult.checks : [];
      const errTextAll = (structuredResult.errors || []).map((e) => String(e?.message || '')).join(' ');
      const nextVec = {
        boot: checksArr.some((c) => /http|boot|start/i.test(c?.name || '') && c?.pass) || stamp?.rootStatus === 200,
        no_errors: !checksArr.some((c) => /console|js/i.test(c?.name || '') && c?.pass === false),
        api_roundtrip: checksArr.some((c) => c?.name === 'api_roundtrip' && c?.pass),
        persistence: !/missing from GET|not really persisted|did not persist/i.test(errTextAll),
        interaction: checksArr.some((c) => c?.name === 'browser_qa' && c?.pass),
        scroll: checksArr.some((c) => /scroll|layout/i.test(c?.name || '') && c?.pass) || Boolean(stamp?.rootStatus === 200),
      };
      const prevVec = task.spec?.lastProgressVec || null;
      const curHttp = Number(errTextAll.match(/\bHTTP\s+(\d{3})\b|returned\s+(?:HTTP\s+)?(\d{3})\b/i)?.slice(1).find(Boolean) || 0) || null;
      const prevHttp = task.spec?.lastHttpStatus || null;
      const sameStateCount = (JSON.stringify(prevVec) === JSON.stringify(nextVec) && prevHttp === curHttp)
        ? Number(task.spec?.consecutiveSameState || 0) + 1
        : 1;
      const prog = evaluateProgress({ prevVector: prevVec, nextVector: nextVec, prevHttpStatus: prevHttp, nextHttpStatus: curHttp, consecutiveSameState: sameStateCount });
      this.store.updateTask(missionId, task.id, {
        spec: { ...(task.spec || {}), consecutiveNoChange, lastProgressVec: nextVec, lastHttpStatus: curHttp, consecutiveSameState: sameStateCount },
      });
      stShadow('selftune_progress', `ProgressMeter: ${prog.status} (${prog.prevScore} -> ${prog.nextScore}, action=${prog.action})`, prog);
      if (prog.action === 'switch_strategy' && evaluation.decision === 'retry_with_hint') {
        stShadow('selftune_strategy_switch', `Stalled loop (${sameStateCount} identical runs): would switch retry -> replan`, prog);
        if (stApply) evaluation = { ...evaluation, decision: 'replan', reason: `Stalled loop (${sameStateCount} identical runs): ${evaluation.reason || ''}` };
      }

      if (consecutiveNoChange >= 2) {
        const ladder = nextNoCodeChangeStep({
          consecutiveNoChange,
          routeTable: stamp?.routeTable || [],
          sourceFiles: stamp?.files || [],
          errors: structuredResult.errors || [],
          dbMode: stamp?.dbMode || null,
          stamp,
        });
        stShadow('selftune_ladder_step', `NO_CODE_CHANGE Ladder step ${ladder.step}: ${ladder.mode}`, ladder);
        appendAuditEvent({ source: 'dispatcher', stage: 'repair', code: 'NO_CODE_CHANGE_LADDER', message: `step ${ladder.step}: ${ladder.mode}`, missionId, taskId: task.id, jobId: job.id, projectId: m.projectId, meta: { mode: stMode } }).catch(() => {});
        if (stApply) {
          const wsLadder = this.memory?.getWorkspace?.(normalizeProjectKey(m.projectId));
          if (ladder.mode === 'ask_user' && wsLadder?.autonomyLevel === 'auto') {
            const hasMoreTasks = (this.store.getMission(missionId)?.tasks || []).some((tk) => tk.id !== task.id && ['pending', 'ready'].includes(tk.status));
            evaluation = {
              ...evaluation,
              decision: hasMoreTasks ? 'skip_with_reason' : 'budget_blocked',
              reason: `Full-Auto skipped stalled step (${ladder.instruction || 'no code change'}) to continue remaining tasks.`,
            };
          } else if (ladder.mode === 'ask_user') {
            evaluation = { ...evaluation, decision: 'ask_user', question: ladder.instruction, options: [] };
          } else {
            if (ladder.mode === 'deterministic_codemod' && Array.isArray(ladder.codemods)) {
              const pid = this.store.getMission(missionId)?.projectId;
              const proj = pid && this.projects?.get?.(pid);
              const srcDir = proj?.slug && this.projects?.sourceDir ? this.projects.sourceDir(proj.slug) : null;
              if (srcDir) {
                for (const cm of ladder.codemods) {
                  const res = await applyDeterministicCodemod(srcDir, cm).catch((err) => ({ applied: false, error: String(err?.message || err) }));
                  this.store.recordEvent(missionId, task.id, 'selftune_codemod', `Codemod ${cm}: ${res.applied ? `applied to ${res.file} (backup kept)` : `not applied (${res.reason || res.error || 'n/a'})`}`, res);
                }
              }
            }
            evaluation = {
              ...evaluation,
              hint: `[D2 Ladder Step ${ladder.step}: ${ladder.mode}${ladder.anchor ? ` @ ${ladder.anchor}` : ''}] ${ladder.instruction}\n${evaluation.hint || ''}`.trim().slice(0, 1400),
            };
          }
        }
      }
    }
    if (effectiveTechnicalFailure && stMode !== 'off' && (evaluation.hint || evaluation.reason)) {
      const groundedEval = groundPanelClaims({
        hint: evaluation.hint || '',
        diagnosis: evaluation.reason || '',
        routeTable: stamp?.routeTable || [],
        sourceFiles: stamp?.files || [],
        stamp,
        errors: structuredResult.errors || [],
      });
      const briefPack = buildAuditBrief({
        errorClass: evaluation.incident?.layer || 'SOURCE_ERROR',
        stamp,
        unverifiedClaims: groundedEval.unverifiedClaims,
        errors: structuredResult.errors || [],
        failing: groundedEval.deterministicTaskTitle,
      });
      if (groundedEval.unverifiedClaims.length) {
        stShadow('selftune_claims_rejected', `Rejected ${groundedEval.unverifiedClaims.length} ungrounded claim(s): ${groundedEval.unverifiedClaims.map((c) => `${c.type}:${c.value}`).join(' | ').slice(0, 300)}`, { unverifiedClaims: groundedEval.unverifiedClaims, failing: groundedEval.deterministicTaskTitle });
      }
      if (stApply && (!groundedEval.grounded || groundedEval.cleanedHint !== (evaluation.hint || ''))) {
        evaluation = {
          ...evaluation,
          hint: `${groundedEval.cleanedHint}\n[AuditBrief] ${briefPack.text}`.trim().slice(0, 1400),
          unverifiedClaimsCount: groundedEval.unverifiedClaims.length,
        };
      }
      if (evaluation.code !== 'REPEATED_FAILURE_STOP' && evaluation.code !== 'NO_CODE_CHANGE_STOP') {
        appendAuditEvent({
          source: 'panel-evaluator',
          stage: 'diagnose',
          code: 'MISSION_ERROR_DIAGNOSED',
          message: evaluation.reason || '',
          missionId,
          taskId: task.id,
          jobId: job.id,
          projectId: m.projectId,
          meta: { unverifiedClaimsCount: groundedEval.unverifiedClaims.length, aiUsed: evaluation.source === 'ai_eval', mode: stMode },
        }).catch(() => {});
      }
    } else if (evaluation.decision === 'passed' && stMode !== 'off') {
      appendAuditEvent({
        source: 'dispatcher',
        stage: 'verify',
        code: 'TASK_PASSED',
        missionId,
        taskId: task.id,
        jobId: job.id,
        projectId: m.projectId,
      }).catch(() => {});
    }
    await this.#applyEvaluation(missionId, task, structuredResult, evaluation, modelSelection || m.panelModel);
    if (this.store.getMission(missionId)?.usage?.phase) this.store.updateMission(missionId, { usage: { phase: null } });
    if (effectiveTechnicalFailure && autoLoop && !loopCtrl.pauseRequested && !loopCtrl.cancelRequested
      && ['retry_with_hint', 'micro_fix', 'replan', 'split_task', 'targeted_repair'].includes(evaluation.decision)) {
      const recovered = this.store.getMission(missionId);
      if (recovered?.status === 'paused') {
        this.store.updateMission(missionId, { status: 'running' });
        this.#updateBadges(recovered.projectId, { running: true, needsDecision: false });
        this.store.recordEvent(missionId, task.id, 'mission_recovery_resumed', 'AI Panel prepared bounded Builder repair guidance and resumed the Plan automatically.', {
          decision: evaluation.decision,
        });
      }
    }
    if (effectiveTechnicalFailure) {
      const diagnosedMission = this.store.getMission(missionId);
      await this.#notifyErrorDiagnosis(diagnosedMission || m, task, evaluation, {
        automaticallyResumed: diagnosedMission?.status === 'running' && autoLoop,
      });
    }

    const doneCheck = await this.#finalizeIfComplete(missionId);
    let finalMission = doneCheck.mission;
    if (!autoLoop && !doneCheck.finished && finalMission?.status === 'running') {
      this.store.updateMission(missionId, { status: 'approved' });
      this.#updateBadges(finalMission.projectId, { running: false, needsDecision: false });
      finalMission = this.store.getMission(missionId);
    }
    return {
      ok: evaluation.decision === 'passed',
      taskId: task.id,
      evaluation,
      result: structuredResult,
      finished: doneCheck.finished,
      paused: effectiveTechnicalFailure && !autoLoop && finalMission?.status === 'paused',
      mission: finalMission,
    };
  }

  /** A Mission that started in General is legitimately re-attached to the project its first task created. */
  #key(missionId, key) {
    if (this.attachedFromGeneral.has(missionId)) {
      const raw = this.store.getMission(missionId);
      if (raw && normalizeProjectKey(raw.projectId) !== GENERAL_PROJECT_KEY) return raw.projectId;
    }
    return key;
  }


  /**
   * Start additional ready tasks that do not conflict with currently running ones,
   * up to JobQueue parallel capacity. Falls back to sequential on any lease conflict.
   */
  
  async withMissionLock(missionId, fn) {
    if (!this.missionLocks) this.missionLocks = new Map();
    const prev = this.missionLocks.get(missionId) || Promise.resolve();
    let release;
    const gate = new Promise((r) => { release = r; });
    const next = prev.then(() => gate, () => gate);
    this.missionLocks.set(missionId, next);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.missionLocks.get(missionId) === next) this.missionLocks.delete(missionId);
    }
  }

  async #kickParallelWave(missionId, { expectedProjectKey = null, modelSelection = null, ctrl = null } = {}) {
    return this.withMissionLock(missionId, async () => {
    const m = this.store.getMission(missionId, { expectedProjectKey: this.#key(missionId, expectedProjectKey) });
    if (!m) return;
    const rt = runtimeFlags(getAgentRuntime(m?.agentRuntime || process.env.AGENT_RUNTIME));
    if (!rt.allowParallelWaves && rt.mode !== 'unified') return;
    const projectId = m.projectId && m.projectId !== GENERAL_PROJECT_KEY ? m.projectId : null;
    const envMaxP = process.env.AGENT_MAX_PARALLEL != null && process.env.AGENT_MAX_PARALLEL !== ''
      ? Math.min(4, Math.max(1, Number(process.env.AGENT_MAX_PARALLEL) || 1))
      : 1;
    const queueMaxP = this.jobs?.maxParallelFor ? this.jobs.maxParallelFor(projectId) : envMaxP;
    const maxP = Math.min(envMaxP, queueMaxP);
    const activeCount = this.jobs?.countActiveForProject ? this.jobs.countActiveForProject(projectId) : 0;
    if (activeCount >= maxP) return;

    const pmForWaves = await this.#loadProjectModel(m.projectId);
    const tasks = (m.tasks || []).map((t) => ({
      id: t.id,
      status: t.status,
      dependsOn: t.dependsOn || [],
      reads: t.spec?.reads || [],
      writes: t.spec?.writes || inferReadsWrites(t, { projectModel: pmForWaves }).writes,
      risk: t.risk,
    }));
    const ready = tasks.filter((t) => t.status === 'ready' || t.status === 'pending');
    // pending becomes ready only via dependsOn resolution — use store helper
    const runnable = [];
    const seen = new Set();
    let guard = 0;
    while (guard++ < maxP * 2) {
      const t = this.store.nextRunnableTask(missionId);
      if (!t || seen.has(t.id)) break;
      // skip high risk without confirmation in parallel path
      if (t.risk === 'high') break;
      seen.add(t.id);
      runnable.push(t);
      // temporarily mark so nextRunnableTask advances — restore if we don't start
      this.store.updateTask(missionId, t.id, { status: 'running' });
    }
    // restore all to ready first
    for (const t of runnable) {
      this.store.updateTask(missionId, t.id, { status: 'ready' });
    }
    if (runnable.length <= 1) return;

    const wavePlan = planWaves(
      runnable.map((t) => ({
        id: t.id,
        dependsOn: t.dependsOn || [],
        reads: t.spec?.reads || [],
        writes: t.spec?.writes || inferReadsWrites(t, { projectModel: pmForWaves }).writes,
      })),
      { maxParallel: maxP, projectModel: pmForWaves },
    );
    let firstWave = wavePlan.waves[0] || [];
    let waveConflicts = wavePlan.conflicts || [];
    try {
      const pySched = await scheduleNextPy({
        ...m,
        tasks: (m.tasks || []).map((t) => ({
          ...t,
          spec: {
            ...(t.spec || {}),
            writes: t.spec?.writes?.length ? t.spec.writes : inferReadsWrites(t, { projectModel: pmForWaves }).writes,
          },
        })),
      }, { maxConcurrency: maxP });
      if (pySched?.ok && Array.isArray(pySched.dispatch) && pySched.dispatch.length) {
        firstWave = pySched.dispatch;
        waveConflicts = pySched.conflicts || waveConflicts;
      }
    } catch { /* retain JS wave plan fallback */ }
    if (firstWave.length <= 1) return;

    const slots = Math.max(0, maxP - activeCount);
    const toStart = firstWave.slice(0, slots);
    // Reserve secondary tasks atomically inside withMissionLock so primary/sibling ticks cannot double-pick them
    const secondary = toStart.slice(1);
    for (const tid of secondary) {
      this.store.updateTask(missionId, tid, { status: 'queued' });
    }
    for (const tid of secondary) {
      Promise.resolve(this.runNextTask(missionId, {
        expectedProjectKey: this.#key(missionId, expectedProjectKey),
        confirmHighRisk: false,
        modelSelection,
        autoLoop: true,
        forcedTaskId: tid,
      })).then((res) => {
        if (ctrl?.parallelJobs) ctrl.parallelJobs.add(tid);
        this.store.recordEvent(missionId, tid, 'parallel_task_started', `Parallel wave started task ${tid}`, {
          wave: firstWave,
          resultBusy: !!res?.busy,
        });
      }).catch((err) => {
        this.store.updateTask(missionId, tid, { status: 'ready' });
        this.store.recordEvent(missionId, tid, 'parallel_task_error', String(err?.message || err).slice(0, 200), {});
      });
    }
    if (secondary.length) {
      this.store.recordEvent(missionId, null, 'parallel_wave', `Kicked ${secondary.length} parallel task(s) in wave of ${firstWave.length}`, {
        wave: firstWave,
        secondary,
        conflicts: waveConflicts.slice(0, 8),
      });
    }
    }); // withMissionLock
  }

  async startAutoLoop(missionId, { expectedProjectKey = null, modelSelection = null } = {}) {
    if (this.activeLoops.has(missionId)) return this.store.getMission(missionId);
    const ctrl = { cancelRequested: false, pauseRequested: false, currentJobId: null, parallelJobs: new Set() };
    this.activeLoops.set(missionId, ctrl);
    try {
      let busyTries = 0;
      let busyWaitStart = 0;
      let lastSpinKey = '';
      let sameSpinCount = 0;
      while (!ctrl.cancelRequested && !ctrl.pauseRequested) {
        const cur = this.store.getMission(missionId, { expectedProjectKey: this.#key(missionId, expectedProjectKey) });
        if (!cur || ['done', 'failed', 'cancelled', 'paused', 'blocked'].includes(cur.status)) break;
        const nextBefore = this.store.nextRunnableTask(missionId);
        const spinKey = nextBefore ? `${nextBefore.id}:${nextBefore.attempts || 0}:${nextBefore.jobId || 'none'}` : '';
        // P5 parallel: try to start additional non-conflicting ready tasks while slots free
        try {
          await this.#kickParallelWave(missionId, { expectedProjectKey, modelSelection, ctrl });
        } catch { /* non-fatal */ }
        const step = await this.runNextTask(missionId, { expectedProjectKey: this.#key(missionId, expectedProjectKey), confirmHighRisk: false, modelSelection, autoLoop: true });
        if (step.finished || step.blocked || step.needsConfirmation || step.cancelled || step.paused) break;
        const nextAfter = this.store.nextRunnableTask(missionId);
        const afterKey = nextAfter ? `${nextAfter.id}:${nextAfter.attempts || 0}:${nextAfter.jobId || 'none'}` : '';
        if (!step.busy && !step.transientRetry && spinKey && afterKey === spinKey) {
          sameSpinCount = lastSpinKey === spinKey ? sameSpinCount + 1 : 1;
          lastSpinKey = spinKey;
          if (sameSpinCount >= 3) {
            this.store.updateMission(missionId, { status: 'paused' });
            this.#updateBadges(cur.projectId, { running: false, needsDecision: false });
            this.store.recordEvent(missionId, nextBefore?.id || null, 'loop_guard_paused', 'Auto-execution paused cleanly because the same step repeated without state progress.');
            break;
          }
        } else {
          sameSpinCount = 0;
          lastSpinKey = '';
        }
        if (!step.busy) {
          busyTries = 0;
          busyWaitStart = 0;
        }
        if (step.busy) {
          busyTries += 1;
          if (!busyWaitStart) busyWaitStart = Date.now();
          if (Date.now() - busyWaitStart > 180000) {
            const stuckMission = this.store.getMission(missionId);
            if (stuckMission) {
              this.store.updateMission(missionId, { status: 'paused' });
              this.#updateBadges(stuckMission.projectId, { running: false, needsDecision: false });
              this.store.recordEvent(missionId, null, 'mission_error_paused', 'Builder stayed busy for more than 3 minutes; Plan paused so you can Resume when ready.');
            }
            break;
          }
          await sleep(Math.min(4000, Math.max(200, this.pollIntervalMs * 2) * (2 ** Math.min(4, busyTries - 1))), { unref: true });
          continue;
        }
        const gapMs = this.#effectiveInterTaskDelayMs();
        if (gapMs > 0) {
          const okToContinue = await this.#sleepInterruptible(missionId, gapMs);
          if (!okToContinue) break;
        }
      }
    } catch (err) {
      let mNow = null;
      try { mNow = this.store.getMission(missionId); } catch { /* store/DB closed */ }
      if (mNow && mNow.status === 'running') {
        try {
          this.store.updateMission(missionId, { status: 'paused' });
          this.#updateBadges(mNow.projectId, { running: false, needsDecision: false });
          this.store.recordEvent(missionId, null, 'mission_error_paused', redactText(String(err?.message || err || 'Auto execution paused due to error.').slice(0, 400)));
        } catch { /* non-fatal */ }
      }
      this.log?.error?.('panel.dispatcher.autoloop_catch', { missionId, error: err?.message });
    } finally {
      // Only remove OUR entry: a quick Resume may already have installed a newer loop for this mission.
      if (this.activeLoops.get(missionId) === ctrl) this.activeLoops.delete(missionId);
    }
    try { return this.store.getMission(missionId); } catch { return null; }
  }

  /** Wait (bounded) for a stopping loop to exit so Resume can never be swallowed by a zombie loop. */
  async #retireStoppingLoop(missionId, maxMs = 6000) {
    const loop = this.activeLoops.get(missionId);
    if (!loop) return;
    if (!(loop.pauseRequested || loop.cancelRequested)) return; // genuinely running: never start a second loop
    const until = Date.now() + maxMs;
    while (this.activeLoops.get(missionId) === loop && Date.now() < until) await sleep(40);
    if (this.activeLoops.get(missionId) === loop) this.activeLoops.delete(missionId); // stuck loop: drop it, its finally is identity-guarded
  }

  async #attachCreatedProject(missionId, taskId, createdPid) {
    if (!missionId || !createdPid || this.attachedFromGeneral.has(missionId)) return false;
    const m = this.store.getMission(missionId);
    if (!m || normalizeProjectKey(m.projectId) !== GENERAL_PROJECT_KEY) return false;
    const createdProj = this.projects?.get?.(createdPid);
    if (!createdProj) return false;
    this.attachedFromGeneral.add(missionId);
    if (this.memory) {
      await this.memory.attachGeneralToProject(createdProj).catch(() => {});
    }
    this.store.updateMission(missionId, { projectId: createdPid });
    this.store.recordEvent(missionId, taskId || null, 'workspace_attached', `Workspace attached to created project "${createdProj.name}".`, {
      projectId: createdPid,
    });
    if (m.brief?.attachmentStagingId && this.memory?.dataDir) {
      await transferStagedAttachments(this.memory.dataDir, m.brief.attachmentStagingId, this.projects, createdProj).catch(() => {});
    }
    return true;
  }

  async #pollJobUntilDone(missionId, taskId, jobId, monitor = { detected: false, signals: [], recordedSignals: 0 }) {
    let started = Date.now();
    let seenEvents = 0;
    while (Date.now() - started < this.jobTimeoutMs) {
      const loop = this.activeLoops.get(missionId);
      const missionRow = this.store.getMission(missionId);
      if (loop?.cancelRequested || loop?.pauseRequested || ['cancelled', 'paused'].includes(missionRow?.status)) {
        return this.jobs.get(jobId) || { status: 'cancelled' };
      }
      const job = this.jobs.get(jobId);
      if (!job) return { status: 'failed', error: 'Job disappeared from queue' };
      if (job.status === 'WAITING_RETRY') {
        started = Math.max(started, Date.now() - 1000);
      }
      const midRunPid = job.project_id || job.projectId || job.result?.projectId;
      if (midRunPid) {
        await this.#attachCreatedProject(missionId, taskId, midRunPid);
      }
      const evs = job.events || [];
      while (seenEvents < evs.length) {
        const ev = evs[seenEvents++];
        if (ev?.message) {
          this.store.recordEvent(missionId, taskId, 'builder_progress', `[${ev.stage || 'step'}] ${ev.message}`, { jobId });
        }
        if (String(ev?.stage || '') === 'verify' && /(?:4\/4|Acceptance check \(\d+\/\d+\)|Nghiệm thu \(\d+\/\d+\)|Interactive verification passed)/i.test(String(ev?.message || '')) && !isFailureEvent(ev)) {
          for (let idx = monitor.signals.length - 1; idx >= 0; idx--) {
            if (monitor.signals[idx]?.stage === 'verify' || /Interactive verification failed/i.test(String(monitor.signals[idx]?.message || ''))) {
              monitor.signals.splice(idx, 1);
            }
          }
        }
        if (isFailureEvent(ev) && !detectUserCancelled({ event: ev, message: ev?.message }).detected) {
          const signal = {
            stage: String(ev.stage || 'builder').slice(0, 80),
            status: String(ev.status || 'failed').slice(0, 24),
            message: redactText(String(ev.message || 'Builder reported an error.').slice(0, 600)),
          };
          monitor.detected = true;
          if (monitor.recordedSignals < 5) {
            monitor.signals.push(signal);
            monitor.recordedSignals += 1;
            this.store.recordEvent(missionId, taskId, 'monitor_error_detected', signal.message, {
              jobId,
              stage: signal.stage,
              status: signal.status,
            });
          }
        }
      }
      if (['done', 'failed', 'cancelled', 'paused'].includes(job.status)) {
        if (job.status === 'failed' && !monitor.detected) {
          const signal = {
            stage: String(job.stage || 'builder').slice(0, 80),
            status: 'failed',
            message: redactText(String(job.error || 'Builder job failed.').slice(0, 600)),
          };
          monitor.detected = true;
          monitor.signals.push(signal);
          this.store.recordEvent(missionId, taskId, 'monitor_error_detected', signal.message, {
            jobId,
            stage: signal.stage,
            status: signal.status,
          });
        }
        return job;
      }
      await sleep(this.pollIntervalMs);
    }
    this.jobs.requestCancel?.(jobId);
    return { status: 'failed', error: 'Mission task timed out.' };
  }


  /**
   * Phase 3: Unified DARE 2.0 + Repair Loop (deterministic before AI).
   * 1) dry-run plan 2) apply only SAFE rules 3) runVerifiedRepairLoop validation/rollback check 4) record history.
   */
  async #tryDareFirstRepair({ sourceDir, logs = '', missionId = null, taskId = null, history = [] } = {}) {
    if (!sourceDir) return null;
    try {
      const dry = await runDare({ sourceDir, logs, history, dryRun: true }).catch(() => null);
      if (dry && (dry.matched || dry.next === 'DARE_APPLY') && (dry.risk === 'SAFE' || dry.risk === 'LOW')) {
        const applied = await runDare({ sourceDir, logs, history, dryRun: false }).catch((e) => ({ ok: false, reason: e?.message }));
        if (applied && !(applied.ok === false && !applied.changed?.length && !applied.files?.length)) {
          if (missionId && this.store) {
            const m = this.store.getMission(missionId);
            const prev = Array.isArray(m?.usage?.dareHistory) ? m.usage.dareHistory : [];
            const entry = {
              at: new Date().toISOString(),
              taskId,
              ruleId: applied.ruleId || dry.ruleId,
              fingerprint: applied.fingerprint || dry.fingerprint,
              result: 'patched',
              sourceHash: applied.sourceHash || null,
            };
            this.store.updateMission(missionId, {
              usage: { dareHistory: [...prev, entry].slice(-20) },
            });
          }
          return {
            applied: true,
            ruleId: applied.ruleId || dry.ruleId,
            changed: applied.changed || applied.files || dry.wouldChange || [],
            reason: String(applied.reason || dry.reason || 'DARE patch applied').slice(0, 400),
            next: applied.next || 'CONTINUE',
            stopped: Boolean(applied.stopped),
          };
        }
      }
      // Also consult Engineering Toolkit Verified Repair Loop (DARE v2 rules, checkpointed rollback)
      const loopRes = await runVerifiedRepairLoop({
        sourceDir,
        validate: () => runValidationPipeline({ sourceDir }),
        budget: { deterministic: 2, ai: 0 },
        task: `Mission ${missionId || ''} task ${taskId || ''}`,
      }).catch(() => null);
      if (loopRes && loopRes.deterministicApplied > 0) {
        const appliedSteps = (loopRes.history || []).filter((h) => h.step === 'dare' && h.status !== 'ROLLED_BACK' && h.status !== 'REJECTED');
        const changedFiles = appliedSteps.flatMap((h) => h.files || []);
        return {
          applied: true,
          ruleId: appliedSteps.map((h) => h.ruleId).filter(Boolean).join(',') || 'dare_v2',
          changed: changedFiles,
          reason: `Verified repair loop applied ${loopRes.deterministicApplied} deterministic DARE v2 rule(s).`,
          next: loopRes.ok ? 'CONTINUE' : 'RETEST',
          stopped: false,
        };
      }
      if (dry?.ruleId) {
        return {
          applied: false,
          candidate: {
            ruleId: dry.ruleId,
            wouldChange: dry.wouldChange || dry.changed || [],
            reason: String(dry.reason || '').slice(0, 300),
            verifiedByDryRun: true,
            risk: dry.risk || null,
            next: dry.next || null,
          },
          reason: dry.reason,
          next: dry.next,
        };
      }
      return dry ? { applied: false, candidate: null, reason: dry.reason, next: dry.next } : null;
    } catch (err) {
      this.log?.warn?.('panel.dare.try_failed', { error: err?.message });
      return null;
    }
  }

  async #notifyErrorDiagnosis(mission, task, evaluation, { automaticallyResumed = false } = {}) {
    if (!this.memory || !mission) return;
    const loc = localeFromLanguage(mission.language || 'English');
    const rootCause = redactText(String(evaluation.reason || 'The failure needs further investigation.').slice(0, 600));
    const builderHint = redactText(String(
      evaluation.hint
      || 'Inspect the failing output, locate the underlying cause, apply the smallest fix, and rerun the failed verification.',
    ).slice(0, 1200));
    const next = automaticallyResumed
      ? t(loc, 'dispatcher.diagnosis_next_auto')
      : (evaluation.decision === 'budget_blocked' || (mission.status === 'blocked' && evaluation.decision !== 'ask_user')
          ? t(loc, 'dispatcher.diagnosis_next_blocked')
          : evaluation.decision === 'ask_user'
            ? t(loc, 'dispatcher.diagnosis_next_ask')
            : t(loc, 'dispatcher.diagnosis_next_paused'));
    const content = t(loc, 'dispatcher.diagnosis_alert', {
      title: task.title,
      rootCause,
      builderHint,
      next,
    });
    this.memory.appendMessage(mission.projectId, {
      role: 'assistant',
      content: redactText(content),
      source: 'panel-dispatcher',
      meta: { missionId: mission.id, taskId: task.id, status: mission.status, kind: 'mission_error_diagnosed' },
    });
    this.memory.markUnread(mission.projectId, 1);
  }

  async #updateIncidentEpoch(missionId, failureKey, evidenceKey, patch = {}) {
    const mission = this.store.getMission(missionId);
    const incidents = Array.isArray(mission?.usage?.failureIncidents) ? mission.usage.failureIncidents : [];
    const next = incidents.map((incident) => incident?.key !== failureKey ? incident : ({
      ...incident,
      epochs: (Array.isArray(incident.epochs) ? incident.epochs : []).map((epoch) => epoch?.evidenceKey !== evidenceKey
        ? epoch
        : { ...epoch, ...patch, updatedAt: new Date().toISOString() }),
    }));
    this.store.updateMission(missionId, { usage: { failureIncidents: next } });
  }

  async #projectSourceHash(mission) {
    const project = mission?.projectId && mission.projectId !== GENERAL_PROJECT_KEY ? this.projects?.get?.(mission.projectId) : null;
    if (!project || typeof this.projects?.sourceFiles !== 'function' || typeof this.projects?.sourceDir !== 'function') return '';
    const root = this.projects.sourceDir(project.slug);
    const files = (await this.projects.sourceFiles(project).catch(() => [])).slice().sort();
    if (!files.length) return '';
    const hash = createHash('sha256');
    for (const rel of files) {
      hash.update(String(rel)).update('\0');
      const content = await fs.readFile(path.join(root, rel)).catch(() => null);
      if (content) hash.update(content);
    }
    return hash.digest('hex').slice(0, 24);
  }

  async #applyEvaluation(missionId, task, result, evaluation, modelSelection) {
    const m = this.store.getMission(missionId);
    // v1.35.1 safety net: whatever the evaluator (or an escalation path) decided, a pure AI-provider failure
    // (quota / outage / timeout / auth / no model) must never change the plan or burn recovery budget.
    if (evaluation?.decision && !['passed', 'provider_paused', 'abort'].includes(evaluation.decision)) {
      const infra = classifyProviderFailure(result);
      if (infra) {
        evaluation = {
          resolved: true,
          decision: 'provider_paused',
          code: infra.code,
          source: 'provider_guard',
          reason: redactText(String(infra.message || evaluation.reason || '').slice(0, 400)),
          providerFailures: infra.providerFailures || [],
          retryAfterMs: infra.retryAfterMs || 0,
        };
      }
    }
    if (evaluation.decision === 'passed') {
      const taskKind = task.spec?.kind || task.kind || 'code';
      const isFixOrEditTask = taskKind !== 'verify' && (
        task.spec?.builderMode === 'DIAGNOSE_AND_FIX'
        || /(?<![\p{L}\p{N}_])(fix|repair|patch|persist|persistence|route|api|sửa|khắc phục|lỗi)(?![\p{L}\p{N}_])/iu.test(`${task.title || ''} ${task.spec?.goal || ''}`)
      );
      const changedCount = Array.isArray(result?.filesChanged) ? result.filesChanged.length : 0;
      if (isFixOrEditTask && changedCount === 0 && !result?.verifiedNoOp) {
        evaluation = {
          ...evaluation,
          decision: Number(task.attempts || 1) < Number(m.budget?.maxAttemptsPerTask ?? 2) ? 'retry_with_hint' : 'replan',
          reason: 'Task Pass Gate blocked: 0 changed files promoted for a code/fix task.',
          hint: `${evaluation.hint ? `${evaluation.hint} | ` : ''}No files were modified (0 changed files promoted). Return concrete edits to fix the issue.`,
        };
      } else {
        this.store.updateTask(missionId, task.id, { status: 'passed', result: evaluation.unverified ? { ...result, unverified: true } : result });
        try {
          const priorResults = recordPriorTaskResult(m.usage?.priorTaskResults || [], {
            taskId: task.id,
            status: 'passed',
            filesChanged: result.filesChanged || [],
            checkResults: (result.checks || []).slice(0, 6).map((c) => `${c?.name || 'check'}:${c?.pass === false ? 'fail' : 'pass'}`),
          });
          this.store.updateMission(missionId, { usage: { ...(m.usage || {}), priorTaskResults: priorResults } });
        } catch { /* non-fatal */ }
        // Auto-lock genuinely verified deliverables so later repair cycles cannot wipe finished work.
        // Never lock uncustomized starter baseline files (TEMPLATE_BASELINE_ONLY) or subsequent UI tasks cannot rewrite them.
        const isBaselineOnlyResult = Boolean(
          result?.templateBaselineOnly
          || (Array.isArray(result?.checks) && result.checks.some((c) => /TEMPLATE_BASELINE_ONLY/i.test(String(c?.detail || '')))),
        );
        const isIncompleteStop = Boolean(
          result?.incomplete === true
          || ['iteration_limit', 'tool_budget', 'no_progress', 'repeated_tool_batch', 'consecutive_failures'].includes(String(result?.stopReason || '')),
        );
        const hasVerifiedChecks = !evaluation.unverified
          && !isBaselineOnlyResult
          && !isIncompleteStop
          && Array.isArray(result?.checks)
          && result.checks.some((c) => c && c.pass === true && c.skipped !== true);
        const changedPathsForIntel = (Array.isArray(result.filesChanged) ? result.filesChanged : [])
          .map((f) => String(typeof f === 'string' ? f : f?.path || '').trim())
          .filter(Boolean);
        if (hasVerifiedChecks && m.projectId && m.projectId !== GENERAL_PROJECT_KEY && this.projects?.projectRoot) {
          try {
            const proj = this.projects.get?.(m.projectId);
            if (proj?.slug) {
              const pRoot = this.projects.projectRoot(proj.slug);
              const apiRoutes = (Array.isArray(result.apiRoutes) ? result.apiRoutes : []).filter(Boolean);
              if (changedPathsForIntel.length || apiRoutes.length) {
                await lockCompletedDeliverables(pRoot, {
                  stepId: task.id,
                  stepTitle: task.title || task.id,
                  paths: changedPathsForIntel,
                  apiRoutes,
                  note: `Auto-locked after verified task pass (mission ${missionId}).`,
                });
              }
            }
          } catch { /* non-fatal lock persistence */ }
        }
        // Incrementally refresh Project Intelligence Map after verified code edits so subsequent tasks/diagnosis never see stale state.
        let intelMapRefreshed = false;
        let intelMapStrategy = null;
        if (changedPathsForIntel.length && m.projectId && m.projectId !== GENERAL_PROJECT_KEY && this.projects?.sourceDir) {
          try {
            const proj = this.projects.get?.(m.projectId);
            if (proj?.slug) {
              const srcDir = this.projects.sourceDir(proj.slug);
              const cacheDir = typeof this.projects.projectDir === 'function'
                ? path.join(this.projects.projectDir(proj), 'metadata')
                : undefined;
              let model = await buildProjectModel(srcDir, { cacheDir }).catch(() => null);
              const staleInfo = model
                ? await isProjectModelStale(srcDir, model).catch(() => ({ stale: false, changedFiles: [] }))
                : { stale: false, changedFiles: [] };
              if (model && staleInfo?.stale) {
                model = await refreshProjectModel(srcDir, model, { cacheDir }).catch(() => model);
              }
              if (model) {
                const effectiveChanged = [...new Set([
                  ...changedPathsForIntel,
                  ...(Array.isArray(staleInfo?.changedFiles) ? staleInfo.changedFiles : []),
                ])].filter(Boolean);
                const prevMap = typeof this.projects.readMetadata === 'function'
                  ? await Promise.resolve(this.projects.readMetadata(proj, INTELLIGENCE_MAP_FILE, null)).catch(() => null)
                  : null;
                const runtimeSignals = await extractRuntimeArchitectureSignals(
                  srcDir,
                  model,
                  prevMap && effectiveChanged.length ? { onlyFiles: effectiveChanged } : {},
                ).catch(() => null);
                const updatedMap = prevMap
                  ? updateProjectIntelligenceMapIncremental(prevMap, model, {
                      changedFiles: effectiveChanged,
                      runtimeSignals,
                      evidenceLedger: Array.isArray(result.checks) ? result.checks : [],
                    })
                  : buildProjectIntelligenceMap(model, { runtimeSignals });
                intelMapStrategy = updatedMap?.incrementalStrategy || (prevMap ? 'incremental_delta' : 'full_build');
                if (typeof this.projects.saveMetadata === 'function') {
                  await Promise.resolve(this.projects.saveMetadata(proj, INTELLIGENCE_MAP_FILE, updatedMap)).catch(() => {});
                  intelMapRefreshed = true;
                }
              }
            }
          } catch { /* non-fatal incremental map refresh */ }
        }
        this.store.recordEvent(missionId, task.id, 'task_passed', `Passed${evaluation.unverified ? ' (no individual checks; covered by final verification)' : ''}: ${task.title}`, {
          filesChanged: result.filesChanged || [],
          checks: result.checks || [],
          unverified: Boolean(evaluation.unverified),
          deliverablesLocked: Boolean(hasVerifiedChecks),
          intelMapRefreshed,
          intelMapStrategy,
        });
        try {
          const pyTaskVerdict = await verifyTaskEvidencePy(task, { ...result, status: 'passed', unverified: Boolean(evaluation.unverified) });
          await this.#saveWorkflowCheckpoint(this.store.getMission(missionId), {
            context: { lastVerifiedTask: task.id, lastVerdict: pyTaskVerdict?.status || 'DONE' },
          });
        } catch { /* non-fatal checkpoint */ }
        return;
      }
    }

    const fp = evaluation.fingerprint || computeFailureFingerprint({
      taskId: task.id,
      goal: task.spec?.goal,
      errors: result.errors,
      filesChanged: result.filesChanged,
    });
    const fps = [...(m.usage?.fingerprints || []), fp].slice(-40);
    this.store.updateMission(missionId, { usage: { fingerprints: fps } });

    if (evaluation.decision === 'retry_with_hint' || evaluation.decision === 'micro_fix') {
      const gate = checkTaskAttemptAllowed(m, task, null);
      if (evaluation.decision === 'retry_with_hint' && gate.ok) {
        const nextHintRaw = String(evaluation.hint || evaluation.reason || '').trim();
        const prevHintRaw = String(task.spec?.hint || '').trim();
        const gateSig = result?.hybrid_gate?.mandatory_failures?.join(',') || '';
        const alreadyHasGateHint = Boolean(gateSig && prevHintRaw.includes(gateSig));
        const rawFinalHint = alreadyHasGateHint
          ? `${prevHintRaw}\n[Focus on a different root-cause edit than the previous attempt for: ${gateSig}]`.slice(0, 1200)
          : nextHintRaw;
        const guarded = guardDiagnosisAgainstHallucination(rawFinalHint, result?.errors);
        const finalHint = guarded.hint;
        if (guarded.guarded) {
          this.store.recordEvent(missionId, task.id, 'self_tuner_guarded', `Self-Tuner prevented route hallucination (${guarded.hallucinatedTarget} -> ${guarded.actualTarget}).`);
        }
        recordBuilderFrictionAndAutoTune({
          errors: result?.errors,
          checks: result?.checks,
          hint: finalHint,
          missionId,
          taskId: task.id,
          hallucinationGuarded: guarded.guarded,
        }).catch(() => {});
        const nextSpec = { ...(task.spec || {}), hint: finalHint };
        this.store.updateTask(missionId, task.id, { status: 'ready', spec: nextSpec, result });
        this.store.recordEvent(missionId, task.id, 'task_retry', `Retrying with hint: ${finalHint}`);
        return;
      }
      // Hybrid L2 escalation: insert a scoped `fix-N` child task WITHOUT deleting or regenerating the plan.
      const engineMode = resolveBuilderEngine();
      if (engineMode === 'hybrid' && task?.kind !== 'micro_fix') {
        const ms = modelSelection || m.panelModel || {};
        const modelsUsed = Array.isArray(m.usage?.modelsUsed) ? m.usage.modelsUsed : [];
        const rawModelHint = String(
          result?.model
          || result?.providerModel
          || task?.result?.model
          || modelsUsed[modelsUsed.length - 1]
          || ms.ref
          || ms.model
          || ms.modelId
          || ms.preferredModel
          || m.panelModel?.ref
          || m.panelModel?.model
          || '',
        ).trim();
        const modelIdHint = rawModelHint.includes(':') ? rawModelHint.split(':').slice(1).join(':') : rawModelHint;
        let resolvedTier = 'A';
        try {
          resolvedTier = modelIdHint
            ? resolveHubModelTier(modelIdHint)
            : (task?.spec?.preferredTier === 'fast' ? 'C' : 'A');
        } catch { resolvedTier = 'A'; }
        const rawAttempt = Number(task.attempts || 1) + 1;
        const tierPlan = selectEscalationTier({
          engineMode,
          attempt: evaluation.decision === 'micro_fix' ? Math.max(2, rawAttempt) : rawAttempt,
          failureFingerprint: fp,
          prevFingerprint: m.usage?.fingerprints?.at(-1) || '',
          taskKind: task.kind || 'code',
          needsRuntimeObservation: Boolean(evaluation?.needsRuntimeObservation || result?.needsRuntimeObservation),
          modelTier: resolvedTier,
          microFixCount: (m.tasks || []).filter((t) => t?.parentTaskId === task.id && t?.kind === 'micro_fix').length,
        });
        if (tierPlan.tier === 'L2') {
          const projMem = typeof this.memory?.getProjectMemory === 'function'
            ? this.memory.getProjectMemory(m.projectId)
            : null;
          const explicitLockedByUser = Boolean(m.panelModel?.locked || modelSelection?.locked);
          const fallbackDisabled = modelSelection?.fallbackAuto === false || m.panelModel?.fallbackAuto === false;
          const allowPaidBlocked = modelSelection?.allowPaidFallback === false || m.panelModel?.allowPaidFallback === false;
          const allowModelEscalate = !explicitLockedByUser && !fallbackDisabled && !allowPaidBlocked && Boolean(tierPlan.preferStrongModel !== false);
          const stallPack = buildStallRecoveryPack({
            failedTask: task,
            result,
            evaluation,
            projectMemory: projMem,
            failureFingerprint: fp,
            attempt: Number(task.attempts || 1),
          });
          const baseTargets = Array.isArray(task.spec?.allowedPaths) && task.spec.allowedPaths.length
            ? task.spec.allowedPaths
            : (Array.isArray(task.targets) ? task.targets : []);
          const repairTargets = (tierPlan.expandWorkspace || allowModelEscalate)
            ? ['**/*'].concat(baseTargets)
            : baseTargets;
          const prevErrSummary = String(
            (Array.isArray(result?.errors) ? result.errors.map((e) => e?.message || e).filter(Boolean).join('; ') : '')
            || result?.summary
            || evaluation.reason
            || '',
          ).slice(0, 600);
          const ins = insertMicroFixTask(
            { tasks: m.tasks || [] },
            task.id,
            {
              reason: evaluation.reason || gate.reason || 'Repeated task failure',
              evidence: (String(stallPack.directive || '') + '\n\n' + String((result && result.errors && result.errors.join('\n')) || evaluation.hint || '')).slice(0, 3200),
              targets: repairTargets,
              maxRounds: tierPlan.maxRounds,
              maxWrites: tierPlan.maxWrites,
            },
          );
          if (ins.inserted && ins.fixTask) {
            ins.fixTask.status = (task.dependsOn || []).length ? 'pending' : 'ready';
            ins.fixTask.dependsOn = task.dependsOn || [];
            ins.fixTask.spec = {
              ...(task.spec || {}),
              ...(ins.fixTask.spec || {}),
              goal: ins.fixTask.goal,
              displayGoal: ins.fixTask.title,
              hint: redactText(String(evaluation.hint || evaluation.reason || '').slice(0, 1200)),
              kind: 'micro_fix',
              builderMode: 'DIAGNOSE_AND_FIX',
              stallRecovery: stallPack,
              preserveContext: true,
              allowModelEscalation: allowModelEscalate,
              preferStrongModel: allowModelEscalate && tierPlan.preferStrongModel === true,
              preferredTier: (allowModelEscalate && tierPlan.preferStrongModel) ? 'strong' : null,
              lockModel: explicitLockedByUser ? true : (tierPlan.lockModel === true),
              escalationReason: tierPlan.reason || 'l2_repair_escalation',
              previousFailure: prevErrSummary,
              failureFingerprint: fp,
              expandWorkspace: tierPlan.expandWorkspace === true,
              scope: {
                allowedPaths: ['**/*'],
                forbiddenPaths: ['.env*', '**/*.pem', '**/*.key', '**/secrets.*', '**/credentials.*'],
              },
              priorFilesChanged: Array.isArray(result?.filesChanged) ? result.filesChanged.slice(0, 20) : [],
            };
            const updatedTasks = ins.plan.tasks.map((tk) => {
              if (tk.id === task.id) {
                return { ...tk, status: 'skipped', result: { ...(result || {}), escalatedTo: ins.fixTask.id } };
              }
              if (tk.id !== ins.fixTask.id && Array.isArray(tk.dependsOn) && tk.dependsOn.includes(task.id)) {
                return { ...tk, dependsOn: tk.dependsOn.map((d) => (d === task.id ? ins.fixTask.id : d)) };
              }
              return tk;
            });
            this.store.savePlanTasks(missionId, m.planVersion, updatedTasks);
            const afterMicroFix = this.store.getMission(missionId);
            if (afterMicroFix?.approval) {
              this.store.updateMission(missionId, {
                approval: { ...afterMicroFix.approval, planHash: this.#computePlanHash(afterMicroFix), at: new Date().toISOString() },
              });
            }
            this.store.recordEvent(missionId, task.id, 'micro_fix_inserted', `Inserted ${ins.fixTask.id} (L2) with Stall Recovery Pack (context preserved, modelEscalation=${allowModelEscalate ? 'allowed' : 'locked'}, reason=${tierPlan.reason}).`);
            return;
          }
        }
      }
      // Retry no longer allowed: never fall through to a dead-end "ask the user" — replan while budget remains.
      const replansLeft = Number(m.usage?.replans || 0) < Number(m.budget?.maxReplans ?? 3);
      evaluation = { ...evaluation, decision: replansLeft ? 'replan' : 'budget_blocked', reason: evaluation.reason || gate.reason, code: replansLeft ? undefined : 'BUDGET_RECOVERY' };
    }

    if (evaluation.decision === 'skip_with_reason') {
      this.store.updateTask(missionId, task.id, { status: 'skipped', result: { ...result, skipReason: evaluation.reason } });
      this.store.recordEvent(missionId, task.id, 'task_skipped', `Skipped: ${evaluation.reason}`);
      return;
    }

    if (evaluation.decision === 'split_task' && Array.isArray(evaluation.subTasks) && evaluation.subTasks.length) {
      const curTasks = m.tasks || [];
      const nextVer = m.planVersion + 1;
      const idx = curTasks.findIndex((t) => t.id === task.id);
      const maxTasks = Number(m.budget?.maxTasks ?? 12);
      const maxInserted = Math.max(0, Math.min(3, maxTasks - curTasks.length + 1));
      const inserted = evaluation.subTasks.slice(0, maxInserted).map((st, sIdx) => ({
        id: `${task.id}_s${sIdx + 1}`,
        title: st.title || `${task.title} (${sIdx + 1})`,
        spec: {
          goal: st.goal || task.spec?.goal,
          displayGoal: st.title || `${task.title} (${sIdx + 1})`,
          scope: task.spec?.scope,
          acceptance: st.acceptance || task.spec?.acceptance || ['Verification passes'],
          kind: task.spec?.kind || 'code',
          estimate: task.spec?.estimate || { minutes: 4, complexity: 'medium' },
          hint: st.hint || evaluation.hint || '',
        },
        dependsOn: sIdx === 0 ? (task.dependsOn || []) : [`${task.id}_s${sIdx}`],
        risk: task.risk,
      }));
      if (inserted.length < 2) {
        await this.#blockForBudget(
          missionId,
          task.id,
          `Task limit reached (${curTasks.length}/${maxTasks}); no room for an alternative task plan.`,
          'BUDGET_TASKS',
        );
        return;
      }
      const merged = [
        ...curTasks.slice(0, idx),
        ...inserted,
        ...curTasks.slice(idx + 1).map((t) => ({
          ...t,
          dependsOn: (t.dependsOn || []).map((d) => (d === task.id ? inserted[inserted.length - 1].id : d)),
        })),
      ];
      this.store.updateMission(missionId, { planVersion: nextVer });
      this.store.savePlanTasks(missionId, nextVer, merged);
      const afterSplit = this.store.getMission(missionId);
      if (afterSplit?.approval) {
        this.store.updateMission(missionId, {
          approval: { ...afterSplit.approval, planHash: this.#computePlanHash(afterSplit), at: new Date().toISOString() },
        });
      }
      this.store.recordEvent(missionId, task.id, 'task_split', `Split task into ${inserted.length} smaller subtasks (plan v${nextVer}).`);
      return;
    }

    if (evaluation.decision === 'targeted_repair') {
      const replansUsed = Number(m.usage?.replans || 0);
      const lineageDepth = Number(task.spec?.replanDepth || 0);
      if (replansUsed < Number(m.budget?.maxReplans ?? 3) && lineageDepth < 2) {
        const currentTasks = m.tasks || [];
        const maxTasks = Number(m.budget?.maxTasks ?? 12);
        if (currentTasks.length <= maxTasks) {
          const nextVer = m.planVersion + 1;
          const repairId = `${task.id}_deepfix${replansUsed + 1}`;
          const repairTask = {
            id: repairId,
            title: `Apply analyzed repair: ${task.title}`.slice(0, 240),
            spec: {
              ...(task.spec || {}),
              goal: task.spec?.goal || task.title,
              displayGoal: `Apply analyzed repair: ${task.title}`,
              hint: redactText(String(evaluation.hint || evaluation.reason || '').slice(0, 1200)),
              replanDepth: lineageDepth + 1,
            },
            dependsOn: task.dependsOn || [],
            risk: task.risk || 'low',
            status: (task.dependsOn || []).length ? 'pending' : 'ready',
            attempts: 0,
          };
          const merged = currentTasks
            .filter((candidate) => candidate.id !== task.id)
            .map((candidate) => ({
              ...candidate,
              dependsOn: (candidate.dependsOn || []).map((id) => id === task.id ? repairId : id),
            }));
          const insertAt = Math.max(0, currentTasks.findIndex((candidate) => candidate.id === task.id));
          merged.splice(insertAt, 0, repairTask);
          this.store.updateMission(missionId, { planVersion: nextVer, usage: { replans: replansUsed + 1 } });
          this.store.savePlanTasks(missionId, nextVer, merged);
          const afterRepair = this.store.getMission(missionId);
          if (afterRepair?.approval) {
            this.store.updateMission(missionId, {
              approval: { ...afterRepair.approval, planHash: this.#computePlanHash(afterRepair), at: new Date().toISOString() },
            });
          }
          this.store.recordEvent(missionId, task.id, 'targeted_repair_created', `Created one bounded repair task from deep analysis (plan v${nextVer}) without another Planner call.`, {
            planVersion: nextVer,
            taskId: repairId,
            failureKey: evaluation.incident?.key || fp,
            evidenceKey: evaluation.incident?.evidenceKey || '',
          });
          return;
        }
      }
      await this.#blockForBudget(missionId, task.id, evaluation.reason || 'No bounded repair budget remains after deep analysis.', 'BUDGET_RECOVERY');
      return;
    }

    if (evaluation.decision === 'replan') {
      const replansUsed = Number(m.usage?.replans || 0);
      // The same failure lineage may be re-planned at most twice; after that the user gets concrete options instead of a
      // third near-identical plan that burns the whole recovery budget.
      const lineageDepth = Number(task.spec?.replanDepth || 0);
      if (replansUsed < Number(m.budget?.maxReplans ?? 3) && lineageDepth < 2) {
        const completed = (m.tasks || []).filter((t) => t.status === 'passed' || t.status === 'skipped');
        const remaining = (m.tasks || []).filter((t) => t.status !== 'passed' && t.status !== 'skipped');
        const projForReplan = m.projectId && m.projectId !== GENERAL_PROJECT_KEY ? this.projects?.get?.(m.projectId) : null;
        const knownFilesForReplan = projForReplan && typeof this.projects?.sourceFiles === 'function'
          ? await this.projects.sourceFiles(projForReplan).catch(() => [])
          : [];
        const pmForReplan = await this.#loadProjectModel(m.projectId);
        const replanned = await runWithUsageContext({
          missionId: m.id,
          jobId: m.jobId || `mission:${m.id}:control`,
          projectId: m.projectId || null,
        }, () => this.planner.replan({
          mission: m,
          failedTask: { ...task, result },
          evaluation,
          completedTasks: completed,
          remainingTasks: remaining,
          knownFiles: knownFilesForReplan,
          projectFiles: knownFilesForReplan,
          projectModel: pmForReplan,
          language: m.language,
          modelSelection,
        }));
        const nextVer = m.planVersion + 1;
        const scopeOk = this.#withinApprovedScope(m, replanned.tasks);
        this.store.updateMission(missionId, {
          planVersion: nextVer,
          usage: { replans: replansUsed + 1 },
        });
        this.store.savePlanTasks(missionId, nextVer, replanned.tasks);
        const afterReplan = this.store.getMission(missionId);
        if (scopeOk && afterReplan?.approval) {
          this.store.updateMission(missionId, {
            approval: { ...afterReplan.approval, planHash: this.#computePlanHash(afterReplan), at: new Date().toISOString() },
          });
        } else {
          this.store.updateMission(missionId, { status: 'draft', approval: null });
          this.store.recordEvent(missionId, task.id, 'plan_reapproval_required', `Replan v${nextVer} changed task scope; explicit user re-approval required.`, {
            planVersion: nextVer,
            diff: replanned.diff,
          });
          return;
        }
        const continuityCheck = replanned.continuityReport || validateContractContinuity(m.tasks || [], replanned.tasks || [], { originalGoal: m.goal || m.title || '' });
        if (!continuityCheck.ok) {
          this.store.recordEvent(missionId, task.id, 'contract_continuity_warning', `Replan v${nextVer} flagged continuity issues: ${continuityCheck.issues.map((i) => i.code).join(', ')}`, {
            issues: continuityCheck.issues,
          });
        }
        try {
          const pyReplan = await replanWorkflowPy(m, replanned.tasks || []);
          if (pyReplan?.ok === false && pyReplan.error) {
            this.store.recordEvent(missionId, task.id, 'workflow_replan_warning', `Python DAG replan check: ${pyReplan.error}`, {
              cycles: pyReplan.cycles || [],
            });
          }
          await this.#saveWorkflowCheckpoint(this.store.getMission(missionId), {
            context: { replanVersion: nextVer, preservedDoneIds: pyReplan?.preserved_done_ids || [] },
          });
        } catch { /* non-fatal python replan audit */ }
        this.store.recordEvent(missionId, task.id, 'mission_replanned', `Replanned to v${nextVer}: ${evaluation.reason}`, {
          planVersion: nextVer,
          diff: replanned.diff,
          continuityOk: continuityCheck.ok,
        });
        return;
      }
    }

    if (evaluation.decision === 'provider_paused') {
      await this.#pauseForProvider(
        missionId,
        task.id,
        evaluation.reason || 'AI provider quota, rate limit, or credential needs attention before continuing.',
        {
          code: evaluation.code || 'AI_QUOTA',
          retryAfterMs: evaluation.retryAfterMs || 0,
          providerFailures: evaluation.providerFailures || [],
        },
      );
      return;
    }

    if (evaluation.decision === 'budget_blocked') {
      await this.#blockForBudget(
        missionId,
        task.id,
        evaluation.reason || 'The Mission recovery budget is exhausted.',
        evaluation.code || 'BUDGET_RECOVERY',
      );
      return;
    }

    if (evaluation.decision === 'abort') {
      this.store.updateTask(missionId, task.id, { status: 'failed', result });
      await this.#cascadeBlockDependents(missionId);
      this.store.updateMission(missionId, { status: 'failed' });
      this.#updateBadges(m.projectId, { running: false, needsDecision: false, unread: 1 });
      this.store.recordEvent(missionId, task.id, 'mission_aborted', evaluation.reason || 'Mission aborted.');
      await this.#saveWorkflowCheckpoint(this.store.getMission(missionId));
      await this.#notifyBlocked(m, evaluation.reason || 'Mission aborted.');
      return;
    }

    // Default: ask_user / blocked. Only reachable for a real question that Builder raised (technical failures are converted to
    // retry / replan / split / budget_blocked by the evaluator). Options are never generic: only options that belong to the
    // actual question are shown, otherwise the user simply types an answer.
    const builderQuestion = String(result?.question || '').trim();
    const wsAutoCheck = this.memory?.getWorkspace?.(normalizeProjectKey(m.projectId));
    if (wsAutoCheck?.autonomyLevel === 'auto' && evaluation.decision === 'ask_user') {
      const hasOtherPending = (this.store.getMission(missionId)?.tasks || []).some((tk) => tk.id !== task.id && ['pending', 'ready'].includes(tk.status));
      if (hasOtherPending) {
        const skipReason = evaluation.reason || builderQuestion || 'Skipped in Full-Auto mode after exhausting automatic fixes; requires follow-up in next pass.';
        this.store.updateTask(missionId, task.id, { status: 'skipped', result: { ...result, skipReason } });
        this.store.recordEvent(missionId, task.id, 'task_skipped', `Full-Auto skipped stalled task to finish remaining steps: ${skipReason}`);
        return;
      }
      await this.#blockForBudget(
        missionId,
        task.id,
        evaluation.reason || builderQuestion || 'Task could not be completed automatically; remaining completed parts are preserved.',
        'FULL_AUTO_MAX_EFFORT',
      );
      return;
    }
    if (!builderQuestion && evaluation.decision !== 'ask_user') {
      // Technical failure with every automatic recovery used up: stop with an evidence-based report. Do NOT turn it into a
      // generic question for the user (that is what produced endless "choose an option" loops).
      const evidence = (Array.isArray(result?.errors) ? result.errors : []).map((e) => String(e?.message || e)).filter(Boolean).slice(0, 3).join('; ');
      await this.#blockForBudget(
        missionId,
        task.id,
        [String(evaluation.reason || 'The task could not be completed automatically.').slice(0, 500), evidence ? `Evidence: ${evidence.slice(0, 300)}` : ''].filter(Boolean).join('\n'),
        'RECOVERY_EXHAUSTED',
      );
      return;
    }
    const question = String(builderQuestion || evaluation.question || evaluation.reason || '').trim();
    // Keyed by the question text across the whole Mission (a replan gives tasks new ids, so a per-task key would not catch repeats).
    const qKey = question.toLowerCase().replace(/\s+/g, ' ').slice(0, 200);
    const priorAsks = (this.store.getEvents(missionId, 300) || []).filter((e) => e.kind === 'needs_decision');
    const repeated = priorAsks.some((e) => e.data?.qKey === qKey) || priorAsks.length >= 3;
    if (repeated || evaluation._escalated) {
      // Never ask the same question again: escalate to an automatic recovery, or stop with an evidence-based report.
      const replansLeft = Number(m.usage?.replans || 0) < Number(m.budget?.maxReplans ?? 3);
      if (replansLeft && !evaluation._escalated) {
        const loc = localeFromLanguage(m.language || 'English');
        this.store.recordEvent(missionId, task.id, 'decision_loop_prevented', t(loc, 'dispatcher.decision_loop_prevented'));
        return this.#applyEvaluation(missionId, task, result, { ...evaluation, decision: 'replan', _escalated: true, question: '', options: [], reason: evaluation.reason || question }, modelSelection);
      }
      await this.#blockForBudget(
        missionId,
        task.id,
        String(evaluation.reason || question || 'The task could not be completed automatically.').slice(0, 600),
        'DECISION_LOOP',
      );
      return;
    }
    const options = (Array.isArray(evaluation.options) && evaluation.options.length
      ? evaluation.options
      : (Array.isArray(result?.options) ? result.options : [])).map(String).filter(Boolean).slice(0, 4);
    this.store.updateTask(missionId, task.id, { status: 'blocked', result });
    await this.#cascadeBlockDependents(missionId);
    this.store.updateMission(missionId, { status: 'blocked' });
    this.#updateBadges(m.projectId, { running: false, needsDecision: true });
    this.store.recordEvent(missionId, task.id, 'needs_decision', question, { question, options, qKey });
    await this.#saveWorkflowCheckpoint(this.store.getMission(missionId));
    await this.#notifyBlocked(m, question, options);
  }

  async #finalizeIfComplete(missionId) {
    const m = this.store.getMission(missionId);
    if (!m) return { finished: false, mission: null };
    const tasks = m.tasks || [];
    const remaining = tasks.filter((t) => !['passed', 'skipped'].includes(t.status));
    if (remaining.length > 0) return { finished: false, mission: m };

    const checksAll = [];
    const changedFilesSet = new Set();
    let addedLines = 0;
    let removedLines = 0;
    let browserUnavailable = false;
    for (const t of tasks) {
      if (Array.isArray(t.result?.checks)) checksAll.push(...t.result.checks);
      if (Array.isArray(t.result?.filesChanged)) {
        for (const f of t.result.filesChanged) {
          if (f) changedFilesSet.add(String(f));
        }
      }
      if (Array.isArray(t.result?.fileDiffs)) {
        for (const d of t.result.fileDiffs) {
          if (d?.path) changedFilesSet.add(String(d.path));
          addedLines += Number(d?.addedLines || 0);
          removedLines += Number(d?.removedLines || 0);
        }
      }
      if (t.result?.browserQaUnavailable) browserUnavailable = true;
    }
    const changedFiles = [...changedFilesSet];

    const openTopics = this.memory?.getOpenTopics ? this.memory.getOpenTopics(m.projectId) : [];
    const projectMemory = this.memory?.getProjectMemory ? this.memory.getProjectMemory(m.projectId) : null;

    // Optional browser smoke probe + preview logs + quality-report when project exists (non-blocking)
    let browserProbe = null;
    let previewEvidence = null;
    let qualityReport = null;
    const pid = m.projectId && m.projectId !== GENERAL_PROJECT_KEY ? m.projectId : null;
    try {
      if (pid && this.projects?.get) {
        const projObj = this.projects.get(pid);
        if (projObj && this.projects.readMetadata) {
          qualityReport = await this.projects.readMetadata(projObj, 'quality-report.json', null).catch(() => null);
        }
      }
      if (pid && this.tools?.run) {
        const [checks, logsRes] = await Promise.all([
          this.tools.run('get_browser_checks', { projectId: pid, last: 1 }, { boundProjectKey: m.projectId }).catch(() => null),
          this.tools.run('get_preview_logs', { projectId: pid, tail: 80, level: 'error' }, { boundProjectKey: m.projectId }).catch(() => null),
        ]);
        if (logsRes) previewEvidence = logsRes;
        const latest = checks?.latest || checks?.checks?.[0] || null;
        if (latest) {
          browserProbe = {
            verdict: latest.verdict || null,
            consoleErrors: (latest.consoleErrors || []).slice(0, 5),
            pageErrors: (latest.pageErrors || []).slice(0, 5),
          };
          if (latest.verdict === 'fail' || (latest.pageErrors || []).length) {
            browserUnavailable = false;
          }
        }
      }
    } catch { /* non-fatal */ }

    let backendContract = null;
    let productDepth = null;
    if (pid && this.projects?.get && this.projects?.sourceDir) {
      const projObj = this.projects.get(pid);
      if (projObj?.slug) {
        const srcDir = this.projects.sourceDir(projObj.slug);
        const ideaText = projObj.idea || m.goal || '';
        [backendContract, productDepth] = await Promise.all([
          verifyRealBackendContract(srcDir, { idea: ideaText }).catch(() => null),
          evaluateProductDepth(srcDir, { name: projObj.name || '', idea: ideaText }).catch(() => null),
        ]);
        if (productDepth && Number(productDepth?.metrics?.files || 0) === 0) {
          productDepth = null;
        }
      }
    }

    // P4 — Full Acceptance Review (NO auto_accept_mechanical shortcut)
    const matrixRows = buildAcceptanceMatrix(m, {
      openTopics,
      projectMemory,
      previewEvidence,
      browserProbe,
      qualityReport,
      backendContract,
      productDepth,
      fileContentHints: {
        hasI18n: Boolean(
          productDepth?.metrics?.hasLanguageFoundation
          || changedFiles.some((f) => /locale|i18n|lang/i.test(f)),
        ),
      },
    });
    const matrixSummary = summarizeAcceptanceMatrix(matrixRows);
    const adjustmentRound = Number(m.usage?.acceptanceAdjustmentRounds || 0);
    const disposition = acceptanceDisposition(matrixSummary, {
      maxAdjustmentRounds: 3,
      adjustmentRound,
      language: m.language,
    });
    const reportText = formatAcceptanceReport(matrixSummary, matrixRows, m.language || 'English');

    // If adjustment needed, prepare a DRAFT follow-up proposal (never auto-started)
    let adjustmentProposal = null;
    if (disposition.action === 'adjust_plan') {
      const gapReqs = matrixRows.filter((r) => r.status === 'FAIL' || r.status === 'PARTIAL').slice(0, 6);
      const fixGoal = `Fix remaining acceptance gaps:\n${gapReqs.map((g) => `- [${g.level}] ${g.requirement}`).join('\n')}`;
      adjustmentProposal = {
        title: `Adjustment round ${adjustmentRound + 1}: ${m.title}`.slice(0, 180),
        goal: fixGoal.slice(0, 2000),
        gaps: gapReqs,
        requiresApproval: true,
        status: 'draft',
      };
    }

    const acceptanceSnapshot = {
      at: new Date().toISOString(),
      status: matrixSummary.status,
      reportText,
      matrix: matrixRows.slice(0, 50),
      summary: matrixSummary,
      disposition,
      adjustmentProposal,
      browserProbe,
      changedFiles: changedFiles.slice(0, 40),
      mechanicalOk: matrixSummary.mechanicalOk,
    };

    if (disposition.action === 'adjust_plan') {
      this.store.updateMission(missionId, {
        status: 'acceptance_review',
        acceptance: acceptanceSnapshot,
        usage: { acceptanceAdjustmentRounds: adjustmentRound + 1 },
      });
      this.#updateBadges(m.projectId, { running: false, needsDecision: true, unread: 1 });
      this.store.recordEvent(missionId, null, 'acceptance_review', disposition.reason, acceptanceSnapshot);
      if (this.memory) {
        this.memory.appendMessage(m.projectId, {
          role: 'assistant',
          content: redactText(`${reportText}\n\n${disposition.reason}`),
          source: 'panel-dispatcher',
          meta: { missionId, status: 'acceptance_review', acceptanceSummary: matrixSummary },
        });
        this.memory.markUnread(m.projectId, 1);
      }
      return { finished: false, acceptanceReview: true, mission: this.store.getMission(missionId) };
    }

    const collectedEvidenceIds = [];
    for (const tItem of tasks) {
      const r = tItem.result || {};
      if (Array.isArray(r.checks)) {
        for (const c of r.checks) {
          if (c && c.pass && !c.skipped && (c.name || c.id)) collectedEvidenceIds.push(String(c.name || c.id));
        }
      }
      if (r.cheapGate?.evidenceIds) collectedEvidenceIds.push(...r.cheapGate.evidenceIds);
      if (r.evidenceId) collectedEvidenceIds.push(String(r.evidenceId));
    }
    if (browserProbe) collectedEvidenceIds.push('browser_probe');
    if (qualityReport) collectedEvidenceIds.push('quality_report');
    if (checksAll.some((c) => c.pass && !c.skipped)) collectedEvidenceIds.push('task_checks');
    acceptanceSnapshot.evidenceIds = [...new Set(collectedEvidenceIds)].slice(0, 30);

    // Re-read fresh mission tasks after async checks/probes so we never emit
    // mission_done while a repair/follow-up task is still running, pending, or blocked.
    const freshMission = this.store.getMission(missionId);
    const freshTasks = freshMission?.tasks || tasks;
    const stillActive = freshTasks.filter((tItem) => ['running', 'queued', 'ready', 'pending'].includes(tItem.status));
    if (stillActive.length > 0) {
      return { finished: false, pending: true, mission: freshMission };
    }
    const failedOrBlocked = freshTasks.filter((tItem) => ['failed', 'blocked', 'paused'].includes(tItem.status));

    // Unified Agent Completion Contract (P4): never mark pure success without evidence.
    let finalStatus = (disposition.nextStatus === 'blocked' || failedOrBlocked.length > 0) ? 'blocked' : 'done';
    const rt = runtimeFlags(getAgentRuntime(m?.agentRuntime || process.env.AGENT_RUNTIME));
    if (rt.centralVerifyAtPlanEnd && finalStatus === 'done') {
      const evidenceIds = acceptanceSnapshot.evidenceIds;
      const verdict = buildCompletionVerdict({
        acceptance: (matrixRows || []).map((row) => ({
          id: row.id,
          text: row.requirement,
          required: row.level === 'MUST',
          met: row.status === 'PASS',
        })),
        testResults: evidenceIds.length
          ? { ok: matrixSummary.mechanicalOk !== false, evidenceId: evidenceIds[0], summary: 'mission checks' }
          : { ok: false, summary: 'no checks recorded' },
        diffSummary: changedFiles.length
          ? { evidenceId: `diff_${changedFiles.length}`, files: changedFiles.length }
          : null,
        cheapGate: evidenceIds.length ? { evidenceIds: evidenceIds.slice(0, 20) } : null,
      });
      acceptanceSnapshot.completionVerdict = verdict;
      if (verdict.status === 'completed_unverified' || (verdict.status === 'failed' && !verdict.hasEvidence)) {
        finalStatus = 'completed_unverified';
        this.store.recordEvent(missionId, null, 'completion_contract', verdict.message || 'Completed without verification evidence', {
          verdict,
        });
      } else if (verdict.status === 'failed') {
        finalStatus = disposition.nextStatus === 'blocked' ? 'blocked' : 'done';
        // Keep done for backward compatibility when matrix already accepted; attach verdict for UI.
      } else if (verdict.status === 'completed') {
        finalStatus = 'done';
      }
    }
    const loc = localeFromLanguage(m.language || 'English');
    const verifiedList = [...new Set(checksAll.filter((c) => c.pass && !c.skipped).map((c) => c.name))];
    const verifySkipped = tasks.filter((tItem) => (tItem.spec?.kind === 'verify') && tItem.status === 'skipped').map((tItem) => tItem.title);
    const unverifiedTasks = tasks.filter((tItem) => tItem.result?.unverified).map((tItem) => tItem.title);
    const filesStr = `${changedFiles.slice(0, 6).join(', ')}${changedFiles.length > 6 ? '…' : ''}`;
    const linesStr = (addedLines || removedLines) ? t(loc, 'dispatcher.mission_done_diff_lines', { added: addedLines, removed: removedLines }) : '';
    const diffLine = changedFiles.length
      ? t(loc, 'dispatcher.mission_done_diff', { count: changedFiles.length, files: filesStr, lines: linesStr })
      : '';
    const doneCount = freshTasks.filter((tItem) => ['passed', 'skipped'].includes(tItem.status)).length;
    const summary = finalStatus === 'blocked'
      ? [
          `${m.title} — ${doneCount}/${freshTasks.length} (${failedOrBlocked.map((tItem) => `${tItem.id}:${tItem.status}`).join(', ') || 'blocked'})`,
          diffLine,
          verifiedList.length ? t(loc, 'dispatcher.mission_done_verified', { list: verifiedList.join(', ') }) : '',
        ].filter(Boolean).join('\n')
      : [
          t(loc, 'dispatcher.mission_done_header', { title: m.title, done: doneCount, total: freshTasks.length }),
          diffLine,
          t(loc, 'dispatcher.mission_done_verified', { list: verifiedList.join(', ') || 'build/static' }),
          browserUnavailable ? t(loc, 'dispatcher.mission_done_browser_unavail') : '',
          verifySkipped.length ? t(loc, 'dispatcher.mission_done_verify_skipped', { list: verifySkipped.join(', ') }) : '',
          unverifiedTasks.length ? t(loc, 'dispatcher.mission_done_unverified_tasks', { list: unverifiedTasks.join(', ') }) : '',
        ].filter(Boolean).join('\n');

    this.store.recordEvent(missionId, null, finalStatus === 'blocked' ? 'mission_blocked' : 'mission_done', summary, {
      verifiedList,
      browserUnavailable,
      changedFiles: changedFiles.slice(0, 40),
      diffStats: { files: changedFiles.length, addedLines, removedLines },
      acceptanceStatus: matrixSummary.status,
      finalStatus,
    });
    if (this.memory) {
      this.memory.appendMessage(m.projectId, {
        role: 'assistant',
        content: redactText(summary),
        source: 'panel-dispatcher',
        meta: { missionId, status: finalStatus },
      });
      this.memory.markUnread(m.projectId, 1);
    }

    try {
      const pyFinalVerdict = await verifyWorkflowCompletionPy(freshMission);
      if (pyFinalVerdict && pyFinalVerdict.status) {
        acceptanceSnapshot.pythonWorkflowVerdict = pyFinalVerdict;
        if (pyFinalVerdict.status === 'NOT_TESTED' && finalStatus === 'done') {
          finalStatus = 'completed_unverified';
        } else if (pyFinalVerdict.status === 'FAILED' && finalStatus === 'done') {
          finalStatus = 'failed';
        } else if (pyFinalVerdict.status === 'BLOCKED' && finalStatus === 'done') {
          finalStatus = 'blocked';
        }
      }
    } catch { /* non-fatal python final verdict */ }

    this.store.updateMission(missionId, {
      status: finalStatus,
      acceptance: acceptanceSnapshot,
    });
    await this.#saveWorkflowCheckpoint(this.store.getMission(missionId));
    this.#updateBadges(m.projectId, {
      running: false,
      needsDecision: finalStatus === 'blocked',
      unread: 1,
    });
    if (finalStatus === 'done' && m.projectId && m.projectId !== GENERAL_PROJECT_KEY && this.projects?.get && this.projects?.setStatus) {
      try {
        const curProj = this.projects.get(m.projectId);
        if (curProj && ['PLANNING', 'DRAFT', 'BUILDING'].includes(String(curProj.status || '').toUpperCase())) {
          this.projects.setStatus(curProj, 'WAITING_APPROVAL');
        }
      } catch { /* non-fatal */ }
    }

    // Update Tier-2 Project Memory automatically on completion
    if (finalStatus === 'done' && this.memory?.syncFromMissionCompletion) {
      try {
        await Promise.resolve(this.memory.syncFromMissionCompletion(m.projectId, {
          mission: this.store.getMission(missionId),
          changedFiles,
          filesChanged: changedFiles,
          acceptance: acceptanceSnapshot,
        }));
      } catch { /* non-fatal */ }
    }
    if (finalStatus === 'done' && typeof this.memory?.reconcileProjectMemoryWithModel === 'function') {
      try {
        const pmDone = await this.#loadProjectModel(m.projectId);
        if (pmDone) await Promise.resolve(this.memory.reconcileProjectMemoryWithModel(m.projectId, pmDone));
      } catch { /* non-fatal */ }
    }

    return { finished: true, mission: this.store.getMission(missionId) };
  }

  /**
   * P4: Explicitly accept remaining PARTIAL/FAIL gaps from Acceptance Review,
   * record them in Project Memory + Version metadata, and mark Mission done.
   */
  async acceptPartial(missionId, { expectedProjectKey = null, reason = '' } = {}) {
    const m = this.store.getMission(missionId, { expectedProjectKey });
    if (!m) throw Object.assign(new Error('Mission not found'), { code: 'NOT_FOUND' });
    if (!['acceptance_review', 'blocked', 'paused'].includes(m.status)) {
      throw Object.assign(new Error(`Cannot accept partial result from status ${m.status}`), { code: 'INVALID_STATE' });
    }
    const gaps = (m.acceptance?.matrix || []).filter((r) => r.status === 'FAIL' || r.status === 'PARTIAL');
    const now = new Date().toISOString();
    const updatedAcceptance = {
      ...(m.acceptance || {}),
      acceptedPartial: true,
      acceptedPartialAt: now,
      acceptedReason: redactText(String(reason || 'Accepted partial result by user').slice(0, 400)),
      acceptedGaps: gaps.map((g) => ({ id: g.id, level: g.level, status: g.status, requirement: g.requirement })),
    };

    if (this.memory) {
      const mem = this.memory.getProjectMemory(m.projectId);
      const nextIssues = [
        ...(mem.knownIssues || []),
        ...gaps.map((g) => ({
          id: `gap_${m.id}_${g.id}`.slice(0, 64),
          title: g.requirement,
          severity: g.level === 'MUST' ? 'accepted_gap' : 'minor',
          resolved: false,
          missionId: m.id,
          at: now,
        })),
      ].slice(-40);
      await Promise.resolve(this.memory.updateProjectMemory(m.projectId, { knownIssues: nextIssues }));
      await Promise.resolve(this.memory.addProjectDecision(m.projectId, {
        decision: `Accepted partial completion for "${m.title}" with ${gaps.length} noted gap(s)`,
        reason: updatedAcceptance.acceptedReason,
      }));
      if (this.memory.syncFromMissionCompletion) {
        try {
          await Promise.resolve(this.memory.syncFromMissionCompletion(m.projectId, {
            mission: m,
            filesChanged: updatedAcceptance.changedFiles || [],
            acceptance: updatedAcceptance,
          }));
        } catch { /* non-fatal */ }
      }
      if (typeof this.memory.flushProjectMemory === 'function') {
        await this.memory.flushProjectMemory().catch(() => {});
      }
    }

    if (this.projects && m.projectId && m.projectId !== GENERAL_PROJECT_KEY) {
      const proj = this.projects.get?.(m.projectId);
      if (proj && this.projects.saveMetadata) {
        await this.projects.saveMetadata(proj, `acceptance-partial-${m.id}.json`, updatedAcceptance).catch(() => {});
      }
    }

    this.store.updateMission(missionId, { status: 'done', acceptance: updatedAcceptance });
    this.#updateBadges(m.projectId, { running: false, needsDecision: false, unread: 1 });
    this.store.recordEvent(missionId, null, 'mission_accepted_partial', `User accepted partial completion (${gaps.length} noted gap(s)).`, {
      gaps: updatedAcceptance.acceptedGaps,
      reason: updatedAcceptance.acceptedReason,
    });
    return this.store.getMission(missionId);
  }

  async #notifyBlocked(mission, reason, options = []) {
    if (!this.memory) return;
    const loc = localeFromLanguage(mission.language || 'English');
    const content = t(loc, 'dispatcher.blocked_needs_decision', { title: mission.title, reason });
    this.memory.appendMessage(mission.projectId, {
      role: 'assistant',
      content: redactText(content),
      source: 'panel-dispatcher',
      meta: {
        missionId: mission.id,
        status: 'blocked',
        options: (options || []).slice(0, 4).map((o) => ({ label: String(o), value: String(o) })),
      },
    });
    this.memory.markUnread(mission.projectId, 1);
  }

  async #blockForBudget(missionId, taskId, reason, code = 'BUDGET_RECOVERY') {
    const mission = this.store.getMission(missionId);
    if (!mission) return null;
    const ws = this.memory?.getWorkspace?.(normalizeProjectKey(mission.projectId));
    const isFullAuto = ws?.autonomyLevel === 'auto';
    const grants = Number(mission.usage?.recoveryGrants || 0);
    const lastFp = String((mission.usage?.fingerprints || []).slice(-1)[0] || '');
    const routeMatch = String(reason || '').match(/\b(?:GET|POST|PUT|DELETE|PATCH)\s+\/api\/[A-Za-z0-9_/-]+/i)?.[0]?.toLowerCase() || '';
    const grantReasonKey = routeMatch || lastFp || String(reason || code || '').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 120);
    const prevGrantKeys = Array.isArray(mission.usage?.grantFingerprints) ? mission.usage.grantFingerprints : [];
    const prevGrantKey = String(mission.usage?.lastGrantReasonKey || '');
    const repeatedGrantCount = (prevGrantKey === grantReasonKey || (grantReasonKey && prevGrantKeys.includes(grantReasonKey)))
      ? Number(mission.usage?.repeatedGrantCount || 1) + 1
      : 1;
    // Never grant recovery windows for hard budget exhaustion or repeated no-progress stops.
    // Resetting startedAt / attempts previously allowed missions to loop with identical sourceHash.
    const hardBudget = HARD_MISSION_BUDGET_CODES.has(String(code || '').toUpperCase())
      || /REPEATED_FAILURE_STOP|NO_CODE_CHANGE_STOP/i.test(String(code || ''));
    if (isFullAuto && !hardBudget && grants < MAX_USER_RECOVERY_GRANTS && taskId && repeatedGrantCount < 2) {
      const targetTask = (mission.tasks || []).find((tk) => tk.id === taskId);
      const isNoChange = /NO_CODE_CHANGE|no concrete code changes/i.test(String(reason || ''));
      const extraInstruction = isNoChange
        ? 'Do NOT return empty files:[]. Explicitly write the required file edits (e.g. public/index.html or target files in the task goal).'
        : 'Inspect the exact error and apply a fresh targeted patch.';
      this.store.updateTask(missionId, taskId, {
        status: 'ready',
        attempts: 0,
        spec: {
          ...(targetTask?.spec || {}),
          hint: `[Full-Auto recovery ${grants + 1}/${MAX_USER_RECOVERY_GRANTS}] ${extraInstruction} Latest diagnosis: ${String(reason || '').slice(0, 500)}`.slice(0, 1400),
        },
      });
      this.store.updateMission(missionId, {
        status: 'running',
        usage: {
          // Preserve original startedAt so wall-clock budget still applies.
          aiCalls: Number(mission.usage?.aiCalls || 0),
          replans: Number(mission.usage?.replans || 0),
          fingerprints: Array.isArray(mission.usage?.fingerprints) ? mission.usage.fingerprints : [],
          startedAt: mission.usage?.startedAt || new Date().toISOString(),
          recoveryGrants: grants + 1,
          lastGrantReasonKey: grantReasonKey,
          grantFingerprints: [...prevGrantKeys, grantReasonKey].slice(-6),
          repeatedGrantCount,
        },
      });
      this.store.recordEvent(missionId, taskId, 'auto_recovery_granted', `Full-Auto mode automatically granted recovery window (${grants + 1}/${MAX_USER_RECOVERY_GRANTS}) for "${targetTask?.title || taskId}" without user prompt. [${code}] ${String(reason || '').slice(0, 280)}`, {
        code,
        autonomyLevel: 'auto',
        recoveryGrants: grants + 1,
      });
      return this.store.getMission(missionId);
    }
    if (taskId) {
      this.store.updateTask(missionId, taskId, { status: 'blocked' });
      await this.#cascadeBlockDependents(missionId);
    }
    this.store.updateMission(missionId, { status: 'blocked' });
    this.#updateBadges(mission.projectId, { running: false, needsDecision: false, unread: 1 });
    const blockedTask = (mission.tasks || []).find((tk) => tk.id === taskId);
    const loopBroken = isFullAuto && repeatedGrantCount >= 2;
    const taskContext = blockedTask
      ? `Task "${blockedTask.title || blockedTask.id}" (attempts=${blockedTask.attempts ?? 0})`
      : taskId ? `Task "${taskId}" (attempts=unknown)` : 'Mission-level budget guard';
    const detailedReason = `[${code}] ${taskContext} (replans=${mission.usage?.replans ?? 0}, lastFp=${(mission.usage?.fingerprints || []).slice(-1)[0] || 'none'}${loopBroken ? ', safeExit=loop_broken' : ''}): ${reason}`;
    const isSafeExit = hardBudget || loopBroken || code === 'RECOVERY_EXHAUSTED';
    this.store.recordEvent(missionId, taskId, 'budget_blocked', detailedReason, { code, taskId, attempts: blockedTask?.attempts ?? 0, replans: mission.usage?.replans ?? 0, safeExit: isSafeExit });
    await this.#saveWorkflowCheckpoint(this.store.getMission(missionId));
    recordBuilderFrictionAndAutoTune({
      errors: [{ code, message: reason }],
      missionId,
      taskId,
      safeExit: isSafeExit,
    }).catch(() => {});
    await this.#notifyBudgetBlocked(mission, reason, { code, task: blockedTask, safeExit: loopBroken || code === 'RECOVERY_EXHAUSTED' });
    return this.store.getMission(missionId);
  }

  async #pauseForProvider(missionId, taskId, reason, { code = 'AI_QUOTA', retryAfterMs = 0, providerFailures = [] } = {}) {
    const mission = this.store.getMission(missionId);
    if (!mission) return null;
    if (taskId) {
      // A provider outage must not consume the task's attempt budget: refund the attempt and reset the transient counter
      // so that, after Resume, the SAME task runs again from the same plan version.
      const t0 = (mission.tasks || []).find((x) => x.id === taskId);
      this.store.updateTask(missionId, taskId, {
        status: 'ready',
        jobId: null,
        ...(t0 ? {
          attempts: Math.max(0, Number(t0.attempts || 0) - 1),
          spec: { ...(t0.spec || {}), transientRetries: 0 },
        } : {}),
      });
    }
    this.store.updateMission(missionId, {
      status: 'paused',
      usage: {
        ...(mission.usage || {}),
        waitingProvider: true,
        waitingProviderCode: code,
        waitingProviderUntil: retryAfterMs ? Date.now() + Number(retryAfterMs) : null,
      },
    });
    this.#updateBadges(mission.projectId, { running: false, needsDecision: false, unread: 1 });
    this.store.recordEvent(missionId, taskId, 'provider_paused', `[${code}] ${reason}`, {
      code,
      taskId,
      retryAfterMs,
      providerFailures,
      waiting_provider: true,
    });
    this.store.recordEvent(missionId, taskId, 'waiting_provider', reason, {
      code,
      retryAfterMs,
    });
    if (this.memory) {
      const loc = localeFromLanguage(mission.language || 'English');
      const content = redactText(t(loc, 'evaluator.fatal_ai', { detail: reason }));
      this.memory.appendMessage(mission.projectId, {
        role: 'assistant',
        content,
        source: 'panel-dispatcher',
        meta: {
          missionId: mission.id,
          status: 'provider_paused',
          code,
          retryAfterMs,
          providerFailures,
          options: [{
            value: t(loc, 'dispatcher.budget_blocked_option_value'),
            label: t(loc, 'dispatcher.budget_blocked_option_label'),
          }],
        },
      });
      this.memory.markUnread(mission.projectId, 1);
    }
    return this.store.getMission(missionId);
  }

  async #notifyBudgetBlocked(mission, reason, { code = 'BUDGET_RECOVERY', safeExit = false } = {}) {
    if (!this.memory) return;
    const loc = localeFromLanguage(mission.language || 'English');
    const content = safeExit
      ? t(loc, 'dispatcher.safe_exit_notice', { title: mission.title, code, reason: String(reason || '').slice(0, 320) })
      : t(loc, 'dispatcher.budget_blocked_notice', { title: mission.title, reason });
    const options = [{
      value: t(loc, 'dispatcher.budget_blocked_option_value'),
      label: t(loc, 'dispatcher.budget_blocked_option_label'),
    }];
    if (safeExit) {
      options.unshift({
        value: t(loc, 'dispatcher.safe_exit_keep_value'),
        label: t(loc, 'dispatcher.safe_exit_keep_label'),
      });
    }
    this.memory.appendMessage(mission.projectId, {
      role: 'assistant',
      content: redactText(content),
      source: 'panel-dispatcher',
      meta: {
        missionId: mission.id,
        status: 'budget_blocked',
        safeExit,
        options,
      },
    });
    this.memory.markUnread(mission.projectId, 1);
  }

  #updateBadges(projectId, patch) {
    if (!this.memory) return;
    const key = normalizeProjectKey(projectId);
    const cur = this.memory.getWorkspace(key).badges || {};
    this.memory.setWorkspaceBadges(key, {
      ...cur,
      ...(patch.running !== undefined ? { running: patch.running } : {}),
      ...(patch.needsDecision !== undefined ? { needsDecision: patch.needsDecision } : {}),
      ...(patch.unread !== undefined ? { unread: Number(cur.unread || 0) + Number(patch.unread) } : {}),
    });
  }
}

function applyTaskListEdit(tasks = [], action = {}) {
  const list = tasks.map((t) => ({ ...t }));
  if (action.type === 'rename' && action.taskId) {
    return list.map((t) => (t.id === action.taskId ? { ...t, title: String(action.title || t.title).slice(0, 200) } : t));
  }
  if (action.type === 'delete' && action.taskId) {
    return list.filter((t) => t.id !== action.taskId).map((t) => ({
      ...t,
      dependsOn: (t.dependsOn || []).filter((d) => d !== action.taskId),
    }));
  }
  if (action.type === 'move' && action.taskId && typeof action.toIndex === 'number') {
    const idx = list.findIndex((t) => t.id === action.taskId);
    if (idx < 0) return list;
    const [item] = list.splice(idx, 1);
    const dest = Math.max(0, Math.min(list.length, action.toIndex));
    list.splice(dest, 0, item);
    return list;
  }
  if (action.type === 'add' && action.task) {
    const t = action.task;
    list.push({
      id: String(t.id || `t${list.length + 1}`),
      title: String(t.title || 'New task').slice(0, 200),
      goal: String(t.goal || t.title || 'Execute task').slice(0, 1200),
      displayGoal: String(t.displayGoal || t.title || ''),
      scope: t.scope || { allowedPaths: ['**/*'], forbiddenPaths: ['.env*'] },
      dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn : [],
      acceptance: Array.isArray(t.acceptance) ? t.acceptance : ['Verification passes'],
      risk: ['low', 'medium', 'high'].includes(t.risk) ? t.risk : 'low',
    });
    return list;
  }
  return list;
}

export default PanelDispatcher;

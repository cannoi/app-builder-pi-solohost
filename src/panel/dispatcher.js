/**
 * Panel Mission Dispatcher (Manual Step P2 + Auto Dependency Loop P3 + Browser QA P4).
 * - One active job at a time per project (matches JobQueue rule)
 * - Polls job_events instead of holding HTTP open
 * - Supports background multi-project execution across workspace switches
 * - Requires explicit user confirmation before executing any `risk === 'high'` task
 * - Pause & Cancel call `jobs.requestCancel` so no orphaned Builder jobs remain
 */
import { checkMissionBudget, checkTaskAttemptAllowed, computeFailureFingerprint } from './budget.js';
import { classifyFailure, transientBackoffMs } from './failure-class.js';
import { builderModeForMissionTask } from './builder-mode.js';
import { redactText } from './redact.js';
import { GENERAL_PROJECT_KEY, normalizeProjectKey } from './memory.js';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function hasTechnicalFailure(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.status === 'failed' || (Array.isArray(result.errors) && result.errors.length > 0)) return true;
  return (Array.isArray(result.checks) ? result.checks : [])
    .some((check) => check && check.pass === false && check.skipped !== true);
}

function summarizePreviousFailure(result) {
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
  const summary = clean(result.summary || '', 800);
  if (!summary && !errors.length && !failedChecks.length) return null;
  return {
    status: clean(result.status || 'failed', 80),
    summary,
    errors,
    failedChecks,
    filesChanged: (Array.isArray(result.filesChanged) ? result.filesChanged : []).slice(0, 20).map((file) => clean(file, 240)),
  };
}

function isFailureEvent(event) {
  return ['failed', 'error'].includes(String(event?.status || '').toLowerCase());
}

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
    this.activeLoops = new Map(); // missionId -> { cancelRequested: boolean, currentJobId: string|null }
  }

  #effectiveInterTaskDelayMs() {
    if (typeof this._interTaskDelayMs === 'number' && Number.isFinite(this._interTaskDelayMs)) {
      return Math.max(0, this._interTaskDelayMs);
    }
    if (this.pollIntervalMs < 100 || process.env.NODE_TEST_CONTEXT) return 0;
    return 2000;
  }

  #effectivePostFailurePauseMs() {
    if (typeof this._postFailurePauseMs === 'number' && Number.isFinite(this._postFailurePauseMs)) {
      return Math.max(0, this._postFailurePauseMs);
    }
    if (this.pollIntervalMs < 100 || process.env.NODE_TEST_CONTEXT) return 0;
    return 1800;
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

  async approve(missionId, { expectedProjectKey = null, autoRun = false } = {}) {
    const m = this.store.getMission(missionId, { expectedProjectKey });
    if (!m) throw Object.assign(new Error('Mission not found'), { code: 'NOT_FOUND' });
    if (m.status === 'cancelled' || m.status === 'done') {
      throw Object.assign(new Error(`Cannot approve mission in status ${m.status}`), { code: 'INVALID_STATE' });
    }
    const usage = { ...(m.usage || {}), startedAt: m.usage?.startedAt || new Date().toISOString() };
    const updated = this.store.updateMission(missionId, { status: autoRun ? 'running' : 'approved', usage });
    this.store.recomputeReadiness(missionId);
    this.store.recordEvent(missionId, null, 'mission_approved', autoRun ? 'Mission approved and auto-execution started.' : 'Mission approved (ready for step-by-step run).');
    if (autoRun) {
      this.startAutoLoop(missionId, { expectedProjectKey }).catch((e) => {
        this.log?.error?.('panel.dispatcher.autoloop_err', { missionId, error: e?.message });
      });
    }
    return this.store.getMission(missionId);
  }

  async editPlan(missionId, { expectedProjectKey = null, title = undefined, tasks = null, action = null, chatInstruction = '', modelSelection = null } = {}) {
    const m = this.store.getMission(missionId, { expectedProjectKey });
    if (!m) throw Object.assign(new Error('Mission not found'), { code: 'NOT_FOUND' });
    if (m.status === 'running') {
      throw Object.assign(new Error('Pause the Mission before editing its plan.'), { code: 'INVALID_STATE' });
    }
    if (title !== undefined) this.store.updateMission(missionId, { title });

    let nextTasks = m.tasks || [];
    if (Array.isArray(tasks)) {
      nextTasks = tasks;
    } else if (action && action.type) {
      nextTasks = applyTaskListEdit(nextTasks, action);
    } else if (chatInstruction) {
      const replanned = await this.planner.replan({
        mission: m,
        failedTask: null,
        evaluation: { decision: 'replan', hint: chatInstruction, reason: 'User requested plan revision' },
        completedTasks: nextTasks.filter((t) => t.status === 'passed'),
        remainingTasks: nextTasks.filter((t) => t.status !== 'passed'),
        language: m.language,
        modelSelection,
      });
      nextTasks = replanned.tasks;
    }

    const nextVer = m.planVersion + 1;
    this.store.updateMission(missionId, { planVersion: nextVer });
    this.store.savePlanTasks(missionId, nextVer, nextTasks);
    this.store.recordEvent(missionId, null, 'plan_edited', `Plan updated to v${nextVer}.`, { planVersion: nextVer });
    return this.store.getMission(missionId);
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
        this.store.updateTask(missionId, t.id, { status: 'paused' });
      }
    }
    this.store.updateMission(missionId, { status: 'paused' });
    this.#updateBadges(m.projectId, { running: false });
    this.store.recordEvent(missionId, null, 'mission_paused', 'Mission paused by user.');
    return this.store.getMission(missionId);
  }

  async resume(missionId, { expectedProjectKey = null, autoRun = true } = {}) {
    let m = this.store.getMission(missionId, { expectedProjectKey });
    if (!m) throw Object.assign(new Error('Mission not found'), { code: 'NOT_FOUND' });
    if (m.status === 'cancelled' || m.status === 'done') {
      throw Object.assign(new Error(`Cannot resume mission in status ${m.status}`), { code: 'INVALID_STATE' });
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
      const replanned = await this.planner.replan({
        mission: m,
        failedTask: { ...failedTask, result: failedTask.result },
        evaluation: {
          decision: 'replan',
          hint: failedTask.result?.summary || 'Recover the failed task using the current Builder fixes.',
          reason: failedTask.result?.summary || 'Resume failed task with a bounded alternative plan.',
        },
        completedTasks: completed,
        remainingTasks: remaining,
        language: m.language,
        modelSelection: m.panelModel,
      });
      const nextVersion = m.planVersion + 1;
      this.store.updateMission(missionId, {
        planVersion: nextVersion,
        usage: { replans: replansUsed + 1 },
      });
      this.store.savePlanTasks(missionId, nextVersion, replanned.tasks);
      this.store.bumpAiCall(missionId, 1);
      this.store.recordEvent(missionId, failedTask.id, 'mission_replanned', `Recovered failed Mission with bounded replan v${nextVersion}.`, {
        planVersion: nextVersion,
        diff: replanned.diff,
        recovery: true,
      });
      m = this.store.getMission(missionId, { expectedProjectKey });
    }
    const usage = { ...(m.usage || {}), startedAt: m.usage?.startedAt || new Date().toISOString() };
    this.store.updateMission(missionId, { status: autoRun ? 'running' : 'approved', usage });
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
  } = {}) {
    let m = this.store.getMission(missionId, { expectedProjectKey });
    if (!m) throw Object.assign(new Error('Mission not found'), { code: 'NOT_FOUND' });
    if (['done', 'cancelled', 'failed'].includes(m.status)) {
      return { ok: false, finished: true, mission: m };
    }
    if (m.status === 'awaiting_approval' || m.status === 'draft') {
      throw Object.assign(new Error('Mission must be approved before executing tasks.'), { code: 'APPROVAL_REQUIRED' });
    }

    const budgetCheck = checkMissionBudget(m);
    if (!budgetCheck.ok) {
      const mission = await this.#blockForBudget(missionId, null, budgetCheck.reason, budgetCheck.code);
      return { ok: false, blocked: true, budgetBlocked: true, reason: budgetCheck.reason, mission };
    }

    const answeredTask = userAnswer
      ? (m.tasks || []).find((candidate) => candidate.status === 'blocked')
      : null;
    let task = answeredTask || this.store.nextRunnableTask(missionId);
    if (!task) {
      const done = await this.#finalizeIfComplete(missionId);
      return { ok: true, finished: done.finished, mission: done.mission };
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
        const evaluation = await this.evaluator.evaluate({
          mission: m,
          task: recoveryTask,
          result: recoveryResult,
          modelSelection: modelSelection || m.panelModel,
        });
        if (evaluation.source === 'ai_eval') this.store.bumpAiCall(missionId, 1);
        this.store.updateMission(missionId, { status: 'running' });
        await this.#applyEvaluation(missionId, recoveryTask, recoveryResult, evaluation, modelSelection || m.panelModel);
        let recoveryMission = this.store.getMission(missionId, { expectedProjectKey });
        if (!autoLoop && recoveryMission?.status === 'running') {
          this.store.updateMission(missionId, { status: 'approved' });
          this.#updateBadges(recoveryMission.projectId, { running: false, needsDecision: false });
          recoveryMission = this.store.getMission(missionId, { expectedProjectKey });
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
      m = this.store.getMission(missionId, { expectedProjectKey });
    }

    // High-risk task always requires explicit per-task confirmation right before execution
    if (task.risk === 'high' && !confirmHighRisk) {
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
    if (this.jobs?.isBusy && this.jobs.isBusy(jobProjectId)) {
      this.store.recordEvent(missionId, task.id, 'project_busy', 'Project has an active Builder job; waiting before queueing task.');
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

    // Verify sourceHash before running a code task; if source files drifted since planning, refresh Evidence Pack.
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
          this.store.recordEvent(missionId, task.id, 'evidence_refreshed', evidencePack.driftNote, {
            oldHash: expectedHash,
            newHash: stats.sourceHash,
          });
        } else if (stats?.sourceHash && !evidencePack.sourceHash) {
          evidencePack.sourceHash = stats.sourceHash;
        }
      } catch { /* non-fatal drift check */ }
    }

    const payload = {
      missionId,
      taskId: task.id,
      projectId: jobProjectId,
      builderMode,
      spec: specWithHint,
      targets: taskTargets,
      evidencePack,
      acceptance: Array.isArray(specWithHint.acceptance) ? specWithHint.acceptance : [],
      completedTasksSummary,
      attempt,
      hint: specWithHint.hint || '',
      previousFailureEvidence: summarizePreviousFailure(task.result),
      language: m.language,
    };

    const job = this.jobs.enqueue({ type: 'mission_task', projectId: jobProjectId, payload });
    this.store.updateTask(missionId, task.id, { status: 'running', attempts: attempt, jobId: job.id });
    this.store.recordEvent(missionId, task.id, 'task_started', `Started task (${attempt}): ${task.title}`, { jobId: job.id, attempt });

    const loopCtrl = this.activeLoops.get(missionId) || {};
    loopCtrl.currentJobId = job.id;

    // Start job execution cleanly via JobQueue
    this.jobs.kick(job).catch(() => {});

    const monitor = { detected: false, signals: [], recordedSignals: 0 };
    const settledJob = await this.#pollJobUntilDone(missionId, task.id, job.id, monitor);
    loopCtrl.currentJobId = null;

    const latestMission = this.store.getMission(missionId);
    if (latestMission?.status === 'cancelled' || loopCtrl.cancelRequested) {
      return { ok: false, cancelled: true, mission: latestMission };
    }
    if (latestMission?.status === 'paused' || loopCtrl.pauseRequested) {
      return { ok: false, paused: true, mission: latestMission };
    }

    // Re-attach project if a Builder task created one from _general
    const createdPid = settledJob?.result?.projectId || settledJob?.project_id;
    if (createdPid && normalizeProjectKey(m.projectId) === GENERAL_PROJECT_KEY && this.projects?.get?.(createdPid)) {
      const createdProj = this.projects.get(createdPid);
      if (this.memory) await this.memory.attachGeneralToProject(createdProj);
      this.store.updateMission(missionId, { projectId: createdPid });
      this.store.recordEvent(missionId, task.id, 'workspace_attached', `Workspace attached to created project "${createdProj.name}".`, { projectId: createdPid });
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

    if (hasTechnicalFailure(structuredResult) && monitor.signals.length) {
      const errors = Array.isArray(structuredResult.errors) ? [...structuredResult.errors] : [];
      const knownMessages = new Set(errors.map((error) => String(error?.message || error)));
      for (const signal of monitor.signals) {
        const message = `[${signal.stage}] ${signal.message}`;
        if (!knownMessages.has(message) && errors.length < 8) {
          errors.push({ code: 'MONITORED_BUILDER_ERROR', message });
          knownMessages.add(message);
        }
      }
      structuredResult = { ...structuredResult, errors };
    }

    const technicalFailure = settledJob.status === 'failed' || hasTechnicalFailure(structuredResult);

    // Transient provider/network failure (429, 5xx, timeout, DNS): wait and re-run the SAME task. It does not consume
    // a task attempt, an evaluator AI call or a replan — those are reserved for real code/verification failures.
    if (technicalFailure && settledJob.status !== 'cancelled') {
      const cls = classifyFailure(structuredResult);
      const used = Number(task.spec?.transientRetries || 0);
      if (cls.kind === 'transient' && used < this.maxTransientRetries && !loopCtrl.cancelRequested && !loopCtrl.pauseRequested) {
        const waitMs = transientBackoffMs(used + 1, this.transientBackoffBaseMs);
        this.store.updateTask(missionId, task.id, {
          status: 'ready',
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
      this.store.updateMission(missionId, { status: 'paused' });
      this.#updateBadges(m.projectId, { running: false, needsDecision: false });
      this.store.recordEvent(missionId, task.id, 'mission_error_paused', 'AI Panel paused the Plan at the failed task boundary to diagnose the error.', {
        jobId: job.id,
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

    // Load attempt ledger if project exists
    let ledger = null;
    const pidNow = this.store.getMission(missionId)?.projectId;
    if (pidNow && pidNow !== GENERAL_PROJECT_KEY && this.projects?.get) {
      const proj = this.projects.get(pidNow);
      if (proj) ledger = await this.projects.readMetadata(proj, 'agent-attempt-ledger.json', null).catch(() => null);
    }

    const evaluation = await this.evaluator.evaluate({
      mission: this.store.getMission(missionId),
      task: { ...task, attempts: attempt },
      result: structuredResult,
      ledger,
      modelSelection: modelSelection || m.panelModel,
    });
    if (evaluation.source === 'ai_eval') this.store.bumpAiCall(missionId, 1);

    if (technicalFailure) {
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

    await this.#applyEvaluation(missionId, task, structuredResult, evaluation, modelSelection || m.panelModel);
    if (technicalFailure && autoLoop && !loopCtrl.pauseRequested && !loopCtrl.cancelRequested
      && ['retry_with_hint', 'replan', 'split_task'].includes(evaluation.decision)) {
      const recovered = this.store.getMission(missionId);
      if (recovered?.status === 'paused') {
        this.store.updateMission(missionId, { status: 'running' });
        this.#updateBadges(recovered.projectId, { running: true, needsDecision: false });
        this.store.recordEvent(missionId, task.id, 'mission_recovery_resumed', 'AI Panel prepared bounded Builder repair guidance and resumed the Plan automatically.', {
          decision: evaluation.decision,
        });
      }
    }
    if (technicalFailure) {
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
      paused: technicalFailure && !autoLoop && finalMission?.status === 'paused',
      mission: finalMission,
    };
  }

  async startAutoLoop(missionId, { expectedProjectKey = null, modelSelection = null } = {}) {
    if (this.activeLoops.has(missionId)) return this.store.getMission(missionId);
    const ctrl = { cancelRequested: false, pauseRequested: false, currentJobId: null };
    this.activeLoops.set(missionId, ctrl);
    try {
      while (!ctrl.cancelRequested && !ctrl.pauseRequested) {
        const cur = this.store.getMission(missionId, { expectedProjectKey });
        if (!cur || ['done', 'failed', 'cancelled', 'paused', 'blocked'].includes(cur.status)) break;
        const step = await this.runNextTask(missionId, { expectedProjectKey, confirmHighRisk: false, modelSelection, autoLoop: true });
        if (step.finished || step.blocked || step.needsConfirmation || step.cancelled || step.paused) break;
        if (step.busy) {
          await sleep(Math.max(200, this.pollIntervalMs * 2));
          continue;
        }
        const gapMs = this.#effectiveInterTaskDelayMs();
        if (gapMs > 0) {
          const okToContinue = await this.#sleepInterruptible(missionId, gapMs);
          if (!okToContinue) break;
        }
      }
    } finally {
      this.activeLoops.delete(missionId);
    }
    return this.store.getMission(missionId);
  }

  async #pollJobUntilDone(missionId, taskId, jobId, monitor = { detected: false, signals: [], recordedSignals: 0 }) {
    const started = Date.now();
    let seenEvents = 0;
    while (Date.now() - started < this.jobTimeoutMs) {
      const loop = this.activeLoops.get(missionId);
      const missionRow = this.store.getMission(missionId);
      if (loop?.cancelRequested || loop?.pauseRequested || ['cancelled', 'paused'].includes(missionRow?.status)) {
        return this.jobs.get(jobId) || { status: 'cancelled' };
      }
      const job = this.jobs.get(jobId);
      if (!job) return { status: 'failed', error: 'Job disappeared from queue' };
      const evs = job.events || [];
      while (seenEvents < evs.length) {
        const ev = evs[seenEvents++];
        if (ev?.message) {
          this.store.recordEvent(missionId, taskId, 'builder_progress', `[${ev.stage || 'step'}] ${ev.message}`, { jobId });
        }
        if (isFailureEvent(ev)) {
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

  async #notifyErrorDiagnosis(mission, task, evaluation, { automaticallyResumed = false } = {}) {
    if (!this.memory || !mission) return;
    const vi = String(mission.language || '').toLowerCase().includes('vietnam');
    const rootCause = redactText(String(evaluation.reason || 'The failure needs further investigation.').slice(0, 600));
    const builderHint = redactText(String(
      evaluation.hint
      || 'Inspect the failing output, locate the underlying cause, apply the smallest fix, and rerun the failed verification.',
    ).slice(0, 1200));
    const next = automaticallyResumed
      ? (vi
          ? 'AI Builder sẽ áp dụng hướng dẫn sửa lỗi và tiếp tục trong giới hạn phục hồi đã cấu hình.'
          : 'AI Builder will apply this guidance and continue within the configured recovery budget.')
      : (evaluation.decision === 'budget_blocked' || (mission.status === 'blocked' && evaluation.decision !== 'ask_user')
          ? (vi ? 'Plan đang bị chặn; xem thông báo chặn phục hồi để biết giới hạn hoặc hành động cần thiết.' : 'The Plan remains blocked; see the recovery notice for the limit or action required.')
          : evaluation.decision === 'ask_user'
            ? (vi ? 'Plan đang chờ quyết định cần thiết của bạn.' : 'The Plan is waiting for your required decision.')
            : (vi ? 'Plan đã tạm dừng; tiếp tục để áp dụng hướng dẫn sửa lỗi.' : 'The Plan remains paused; resume it to apply the repair guidance.'));
    const content = vi
      ? `⚠ AI Panel phát hiện lỗi khi chạy “${task.title}” và đã tạm dừng Plan.\nNguyên nhân / bằng chứng: ${rootCause}\nHướng dẫn cho AI Builder: ${builderHint}\n${next}`
      : `⚠ AI Panel detected an error while running “${task.title}” and paused the Plan.\nRoot cause / evidence: ${rootCause}\nGuidance for AI Builder: ${builderHint}\n${next}`;
    this.memory.appendMessage(mission.projectId, {
      role: 'assistant',
      content: redactText(content),
      source: 'panel-dispatcher',
      meta: { missionId: mission.id, taskId: task.id, status: mission.status, kind: 'mission_error_diagnosed' },
    });
    this.memory.markUnread(mission.projectId, 1);
  }

  async #applyEvaluation(missionId, task, result, evaluation, modelSelection) {
    const m = this.store.getMission(missionId);
    if (evaluation.decision === 'passed') {
      this.store.updateTask(missionId, task.id, { status: 'passed', result: evaluation.unverified ? { ...result, unverified: true } : result });
      this.store.recordEvent(missionId, task.id, 'task_passed', `Passed${evaluation.unverified ? ' (no individual checks; covered by final verification)' : ''}: ${task.title}`, {
        filesChanged: result.filesChanged || [],
        checks: result.checks || [],
        unverified: Boolean(evaluation.unverified),
      });
      return;
    }

    const fp = evaluation.fingerprint || computeFailureFingerprint({
      taskId: task.id,
      goal: task.spec?.goal,
      errors: result.errors,
      filesChanged: result.filesChanged,
    });
    const fps = [...(m.usage?.fingerprints || []), fp].slice(-40);
    this.store.updateMission(missionId, { usage: { fingerprints: fps } });

    if (evaluation.decision === 'retry_with_hint') {
      const gate = checkTaskAttemptAllowed(m, task, null);
      if (gate.ok) {
        const nextSpec = { ...(task.spec || {}), hint: evaluation.hint || evaluation.reason };
        this.store.updateTask(missionId, task.id, { status: 'ready', spec: nextSpec, result });
        this.store.recordEvent(missionId, task.id, 'task_retry', `Retrying with hint: ${evaluation.hint || evaluation.reason}`);
        return;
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
      this.store.recordEvent(missionId, task.id, 'task_split', `Split task into ${inserted.length} smaller subtasks (plan v${nextVer}).`);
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
        const replanned = await this.planner.replan({
          mission: m,
          failedTask: { ...task, result },
          evaluation,
          completedTasks: completed,
          remainingTasks: remaining,
          language: m.language,
          modelSelection,
        });
        this.store.bumpAiCall(missionId, 1);
        const nextVer = m.planVersion + 1;
        this.store.updateMission(missionId, {
          planVersion: nextVer,
          usage: { replans: replansUsed + 1 },
        });
        this.store.savePlanTasks(missionId, nextVer, replanned.tasks);
        this.store.recordEvent(missionId, task.id, 'mission_replanned', `Replanned to v${nextVer}: ${evaluation.reason}`, {
          planVersion: nextVer,
          diff: replanned.diff,
        });
        return;
      }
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
      this.store.updateMission(missionId, { status: 'failed' });
      this.#updateBadges(m.projectId, { running: false, needsDecision: false, unread: 1 });
      this.store.recordEvent(missionId, task.id, 'mission_aborted', evaluation.reason || 'Mission aborted.');
      await this.#notifyBlocked(m, evaluation.reason || 'Mission aborted.');
      return;
    }

    // Default: ask_user / blocked. Only reachable for a real question that Builder raised (technical failures are converted to
    // retry / replan / split / budget_blocked by the evaluator). Options are never generic: only options that belong to the
    // actual question are shown, otherwise the user simply types an answer.
    const builderQuestion = String(result?.question || '').trim();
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
        const vi = String(m.language || '').toLowerCase().includes('vietnam');
        this.store.recordEvent(missionId, task.id, 'decision_loop_prevented', vi
          ? 'Câu hỏi này đã được hỏi trước đó; AI Panel không hỏi lại mà tự lập lại kế hoạch với quyết định của bạn.'
          : 'This question was already asked; AI Panel will not ask it again and re-plans using your earlier decision.');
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
    this.store.updateMission(missionId, { status: 'blocked' });
    this.#updateBadges(m.projectId, { running: false, needsDecision: true });
    this.store.recordEvent(missionId, task.id, 'needs_decision', question, { question, options, qKey });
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

    this.store.updateMission(missionId, { status: 'done' });
    this.#updateBadges(m.projectId, { running: false, needsDecision: false, unread: 1 });

    const vi = String(m.language || '').toLowerCase().includes('vietnam');
    const verifiedList = [...new Set(checksAll.filter((c) => c.pass && !c.skipped).map((c) => c.name))];
    const verifySkipped = tasks.filter((t) => (t.spec?.kind === 'verify') && t.status === 'skipped').map((t) => t.title);
    const unverifiedTasks = tasks.filter((t) => t.result?.unverified).map((t) => t.title);
    const diffLine = changedFiles.length
      ? (vi
          ? `- Thay đổi thực tế: ${changedFiles.length} tệp (${changedFiles.slice(0, 6).join(', ')}${changedFiles.length > 6 ? '…' : ''})${(addedLines || removedLines) ? ` · +${addedLines} / -${removedLines} dòng` : ''}.`
          : `- Changed files: ${changedFiles.length} (${changedFiles.slice(0, 6).join(', ')}${changedFiles.length > 6 ? '…' : ''})${(addedLines || removedLines) ? ` · +${addedLines} / -${removedLines} lines` : ''}.`)
      : '';
    const summary = vi
      ? [`✅ Mission \"${m.title}\" đã hoàn tất (${tasks.length}/${tasks.length} bước).`,
        diffLine,
        `- Đã xác minh: ${verifiedList.join(', ') || 'build/static'}.`,
        browserUnavailable ? '- Chưa xác minh bằng trình duyệt (môi trường chưa có Chromium).' : '',
        verifySkipped.length ? `- ⚠ Bước kiểm thử đã bị bỏ qua: ${verifySkipped.join(', ')}. Hãy chạy kiểm thử thủ công.` : '',
        unverifiedTasks.length ? `- Chưa có kiểm tra riêng cho: ${unverifiedTasks.join(', ')} (đã có bước kiểm thử tổng thể).` : ''].filter(Boolean).join('\n')
      : [`✅ Mission \"${m.title}\" completed (${tasks.length}/${tasks.length} tasks).`,
        diffLine,
        `- Verified: ${verifiedList.join(', ') || 'build/static'}.`,
        browserUnavailable ? '- Browser QA not verified (Chromium unavailable in this environment).' : '',
        verifySkipped.length ? `- ⚠ Verification step was skipped: ${verifySkipped.join(', ')}. Please test manually.` : '',
        unverifiedTasks.length ? `- No individual checks for: ${unverifiedTasks.join(', ')} (covered by the final verification).` : ''].filter(Boolean).join('\n');

    this.store.recordEvent(missionId, null, 'mission_done', summary, {
      verifiedList,
      browserUnavailable,
      changedFiles: changedFiles.slice(0, 40),
      diffStats: { files: changedFiles.length, addedLines, removedLines },
    });
    if (this.memory) {
      this.memory.appendMessage(m.projectId, {
        role: 'assistant',
        content: redactText(summary),
        source: 'panel-dispatcher',
        meta: { missionId, status: 'done' },
      });
      this.memory.markUnread(m.projectId, 1);
    }
    return { finished: true, mission: this.store.getMission(missionId) };
  }

  async #notifyBlocked(mission, reason, options = []) {
    if (!this.memory) return;
    const vi = String(mission.language || '').toLowerCase().includes('vietnam');
    const content = vi
      ? `⚠ Mission "${mission.title}" đang cần bạn quyết định:\n${reason}`
      : `⚠ Mission "${mission.title}" needs your decision:\n${reason}`;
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
    if (taskId) this.store.updateTask(missionId, taskId, { status: 'blocked' });
    this.store.updateMission(missionId, { status: 'blocked' });
    this.#updateBadges(mission.projectId, { running: false, needsDecision: false, unread: 1 });
    this.store.recordEvent(missionId, taskId, 'budget_blocked', reason, { code });
    await this.#notifyBudgetBlocked(mission, reason);
    return this.store.getMission(missionId);
  }

  async #notifyBudgetBlocked(mission, reason) {
    if (!this.memory) return;
    const vi = String(mission.language || '').toLowerCase().includes('vietnam');
    const content = vi
      ? `⏸ Mission "${mission.title}" đã hết ngân sách phục hồi:\n${reason}\nHãy tạo kế hoạch mới để tiếp tục; hệ thống sẽ không tự ý vượt giới hạn lần thử.`
      : `⏸ Mission "${mission.title}" exhausted its recovery budget:\n${reason}\nCreate a new plan to continue; the system will not exceed the configured attempt limits.`;
    this.memory.appendMessage(mission.projectId, {
      role: 'assistant',
      content: redactText(content),
      source: 'panel-dispatcher',
      meta: {
        missionId: mission.id,
        status: 'budget_blocked',
        // One concrete next step (the one that works in practice): let the Panel read the real project and plan a fix.
        options: [{ value: vi ? 'Hãy kiểm tra thực trạng của app (đọc mã nguồn thật, xem lỗi vừa rồi) và lập kế hoạch sửa lỗi để tiếp tục xây app hoàn thiện.' : 'Inspect the real state of the app (read the actual source and the last failure) and plan a fix so we can finish the app.', label: vi ? 'Kiểm tra thực trạng & lập kế hoạch sửa' : 'Inspect real state & plan a fix' }],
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

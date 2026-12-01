/**
 * Panel Mission Dispatcher (Manual Step P2 + Auto Dependency Loop P3 + Browser QA P4).
 * - One active job at a time per project (matches JobQueue rule)
 * - Polls job_events instead of holding HTTP open
 * - Supports background multi-project execution across workspace switches
 * - Requires explicit user confirmation before executing any `risk === 'high'` task
 * - Pause & Cancel call `jobs.requestCancel` so no orphaned Builder jobs remain
 */
import { checkMissionBudget, checkTaskAttemptAllowed, computeFailureFingerprint } from './budget.js';
import { redactText } from './redact.js';
import { GENERAL_PROJECT_KEY, normalizeProjectKey } from './memory.js';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export class PanelDispatcher {
  constructor({
    store,
    planner,
    evaluator,
    memory = null,
    jobs = null,
    projects = null,
    aiComplete = null,
    pollIntervalMs = 250,
    jobTimeoutMs = 10 * 60 * 1000,
    log = null,
  } = {}) {
    this.store = store;
    this.planner = planner;
    this.evaluator = evaluator;
    this.memory = memory;
    this.jobs = jobs;
    this.projects = projects;
    this.aiComplete = aiComplete;
    this.pollIntervalMs = pollIntervalMs;
    this.jobTimeoutMs = jobTimeoutMs;
    this.log = log;
    this.activeLoops = new Map(); // missionId -> { cancelRequested: boolean, currentJobId: string|null }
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
    const m = this.store.getMission(missionId, { expectedProjectKey });
    if (!m) throw Object.assign(new Error('Mission not found'), { code: 'NOT_FOUND' });
    if (m.status === 'cancelled' || m.status === 'done') {
      throw Object.assign(new Error(`Cannot resume mission in status ${m.status}`), { code: 'INVALID_STATE' });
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
  } = {}) {
    const m = this.store.getMission(missionId, { expectedProjectKey });
    if (!m) throw Object.assign(new Error('Mission not found'), { code: 'NOT_FOUND' });
    if (['done', 'cancelled', 'failed'].includes(m.status)) {
      return { ok: false, finished: true, mission: m };
    }
    if (m.status === 'awaiting_approval' || m.status === 'draft') {
      throw Object.assign(new Error('Mission must be approved before executing tasks.'), { code: 'APPROVAL_REQUIRED' });
    }

    const budgetCheck = checkMissionBudget(m);
    if (!budgetCheck.ok) {
      this.store.updateMission(missionId, { status: 'blocked' });
      this.#updateBadges(m.projectId, { running: false, needsDecision: true });
      this.store.recordEvent(missionId, null, 'budget_blocked', budgetCheck.reason, { code: budgetCheck.code });
      await this.#notifyBlocked(m, budgetCheck.reason);
      return { ok: false, blocked: true, reason: budgetCheck.reason, mission: this.store.getMission(missionId) };
    }

    const task = this.store.nextRunnableTask(missionId);
    if (!task) {
      const done = await this.#finalizeIfComplete(missionId);
      return { ok: true, finished: done.finished, mission: done.mission };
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
    const specWithHint = {
      ...(task.spec || {}),
      title: task.title,
      ...(userAnswer ? { hint: `${task.spec?.hint || ''}\nUser decision: ${userAnswer}`.trim() } : {}),
    };

    const payload = {
      missionId,
      taskId: task.id,
      projectId: jobProjectId,
      spec: specWithHint,
      attempt,
      hint: specWithHint.hint || '',
      language: m.language,
    };

    const job = this.jobs.enqueue({ type: 'mission_task', projectId: jobProjectId, payload });
    this.store.updateTask(missionId, task.id, { status: 'running', attempts: attempt, jobId: job.id });
    this.store.recordEvent(missionId, task.id, 'task_started', `Started task (${attempt}): ${task.title}`, { jobId: job.id, attempt });

    const loopCtrl = this.activeLoops.get(missionId) || {};
    loopCtrl.currentJobId = job.id;

    // Start job execution cleanly via JobQueue
    this.jobs.kick(job).catch(() => {});

    const settledJob = await this.#pollJobUntilDone(missionId, task.id, job.id);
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

    const structuredResult = settledJob.status === 'done'
      ? (settledJob.result || { status: 'failed', summary: 'Empty job result', checks: [], errors: [{ code: 'EMPTY_RESULT', message: 'Missing structured task result' }] })
      : {
          status: 'failed',
          summary: settledJob.error || 'Builder job failed.',
          filesChanged: [],
          checks: [],
          errors: [{ code: 'JOB_FAILED', message: settledJob.error || 'Job failed' }],
        };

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

    await this.#applyEvaluation(missionId, task, structuredResult, evaluation, modelSelection || m.panelModel);
    const doneCheck = await this.#finalizeIfComplete(missionId);
    return {
      ok: evaluation.decision === 'passed',
      taskId: task.id,
      evaluation,
      result: structuredResult,
      finished: doneCheck.finished,
      mission: doneCheck.mission,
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
        const step = await this.runNextTask(missionId, { expectedProjectKey, confirmHighRisk: false, modelSelection });
        if (step.finished || step.blocked || step.needsConfirmation || step.cancelled || step.paused) break;
        if (step.busy) {
          await sleep(Math.max(200, this.pollIntervalMs * 2));
          continue;
        }
      }
    } finally {
      this.activeLoops.delete(missionId);
    }
    return this.store.getMission(missionId);
  }

  async #pollJobUntilDone(missionId, taskId, jobId) {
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
      }
      if (['done', 'failed', 'cancelled', 'paused'].includes(job.status)) {
        return job;
      }
      await sleep(this.pollIntervalMs);
    }
    this.jobs.requestCancel?.(jobId);
    return { status: 'failed', error: 'Mission task timed out.' };
  }

  async #applyEvaluation(missionId, task, result, evaluation, modelSelection) {
    const m = this.store.getMission(missionId);
    if (evaluation.decision === 'passed') {
      this.store.updateTask(missionId, task.id, { status: 'passed', result });
      this.store.recordEvent(missionId, task.id, 'task_passed', `Passed: ${task.title}`, {
        filesChanged: result.filesChanged || [],
        checks: result.checks || [],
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
      const inserted = evaluation.subTasks.slice(0, 3).map((st, sIdx) => ({
        id: `${task.id}_s${sIdx + 1}`,
        title: st.title || `${task.title} (${sIdx + 1})`,
        goal: st.goal || task.spec?.goal,
        scope: task.spec?.scope,
        dependsOn: sIdx === 0 ? (task.dependsOn || []) : [`${task.id}_s${sIdx}`],
        acceptance: st.acceptance || task.spec?.acceptance || ['Verification passes'],
        risk: task.risk,
      }));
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
      if (replansUsed < Number(m.budget?.maxReplans ?? 3)) {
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

    if (evaluation.decision === 'abort') {
      this.store.updateTask(missionId, task.id, { status: 'failed', result });
      this.store.updateMission(missionId, { status: 'failed' });
      this.#updateBadges(m.projectId, { running: false, needsDecision: false, unread: 1 });
      this.store.recordEvent(missionId, task.id, 'mission_aborted', evaluation.reason || 'Mission aborted.');
      await this.#notifyBlocked(m, evaluation.reason || 'Mission aborted.');
      return;
    }

    // Default: ask_user / blocked
    this.store.updateTask(missionId, task.id, { status: 'blocked', result });
    this.store.updateMission(missionId, { status: 'blocked' });
    this.#updateBadges(m.projectId, { running: false, needsDecision: true });
    this.store.recordEvent(missionId, task.id, 'needs_decision', evaluation.question || evaluation.reason, {
      question: evaluation.question || evaluation.reason,
      options: evaluation.options || [],
    });
    await this.#notifyBlocked(m, evaluation.question || evaluation.reason, evaluation.options);
  }

  async #finalizeIfComplete(missionId) {
    const m = this.store.getMission(missionId);
    if (!m) return { finished: false, mission: null };
    const tasks = m.tasks || [];
    const remaining = tasks.filter((t) => !['passed', 'skipped'].includes(t.status));
    if (remaining.length > 0) return { finished: false, mission: m };

    const checksAll = [];
    let browserUnavailable = false;
    for (const t of tasks) {
      if (Array.isArray(t.result?.checks)) checksAll.push(...t.result.checks);
      if (t.result?.browserQaUnavailable) browserUnavailable = true;
    }

    this.store.updateMission(missionId, { status: 'done' });
    this.#updateBadges(m.projectId, { running: false, needsDecision: false, unread: 1 });

    const vi = String(m.language || '').toLowerCase().includes('vietnam');
    const verifiedList = checksAll.filter((c) => c.pass && !c.skipped).map((c) => c.name);
    const summary = vi
      ? `✅ Mission "${m.title}" đã hoàn tất (${tasks.length}/${tasks.length} bước).\n- Đã xác minh: ${verifiedList.join(', ') || 'build/static'}.\n${browserUnavailable ? '- Chưa xác minh bằng trình duyệt (môi trường chưa có Chromium).' : ''}`.trim()
      : `✅ Mission "${m.title}" completed (${tasks.length}/${tasks.length} tasks).\n- Verified: ${verifiedList.join(', ') || 'build/static'}.\n${browserUnavailable ? '- Browser QA not verified (Chromium unavailable in this environment).' : ''}`.trim();

    this.store.recordEvent(missionId, null, 'mission_done', summary, { verifiedList, browserUnavailable });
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

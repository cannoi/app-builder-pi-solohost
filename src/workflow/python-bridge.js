/**
 * Node.js <-> Python Workflow Engine Bridge (`src/workflow/python-bridge.js`).
 *
 * Uses a single lightweight Python 3 stdlib worker (`python3 -u -m workflow_engine.cli --worker`)
 * over stdin/stdout JSONL with:
 *   - zero shell interpolation (`shell: false`)
 *   - idle auto-termination + `.unref()` so SoloHost Raspberry Pi frees RAM cleanly
 *   - strict request timeouts & zero orphan child processes
 *   - exact mapping between MissionStore statuses and Universal JSON Task Contract v1.0
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const PYTHON_BIN = process.env.PYTHON_WORKFLOW_BIN || 'python3';
const DEFAULT_TIMEOUT_MS = Math.max(1000, Number(process.env.PYTHON_WORKFLOW_TIMEOUT_MS) || 8000);
const IDLE_SHUTDOWN_MS = Math.max(1000, Number(process.env.PYTHON_WORKFLOW_IDLE_MS) || 12000);

const MISSION_TO_CANONICAL_STATUS = Object.freeze({
  passed: 'DONE',
  skipped: 'DONE',
  done: 'DONE',
  failed: 'FAILED',
  aborted: 'FAILED',
  blocked: 'BLOCKED',
  completed_unverified: 'NOT_TESTED',
  not_tested: 'NOT_TESTED',
  pending: 'NOT_DONE',
  ready: 'NOT_DONE',
  running: 'NOT_DONE',
  paused: 'NOT_DONE',
  queued: 'NOT_DONE',
  not_done: 'NOT_DONE',
});

export function missionStatusToCanonical(status = 'pending') {
  return MISSION_TO_CANONICAL_STATUS[String(status || 'pending').trim().toLowerCase()] || 'NOT_DONE';
}

export function canonicalToMissionStatus(status = 'NOT_DONE', { currentRuntimeStatus = 'pending' } = {}) {
  const s = String(status || 'NOT_DONE').trim().toUpperCase();
  if (s === 'DONE') return 'passed';
  if (s === 'FAILED') return 'failed';
  if (s === 'BLOCKED') return 'blocked';
  if (s === 'NOT_TESTED') return 'completed_unverified';
  return ['ready', 'running', 'paused', 'pending'].includes(currentRuntimeStatus) ? currentRuntimeStatus : 'pending';
}

export function missionToWorkflowPayload(mission = {}, overrides = {}) {
  const tasks = Array.isArray(mission?.tasks) ? mission.tasks : [];
  const envMaxP = process.env.AGENT_MAX_PARALLEL != null && process.env.AGENT_MAX_PARALLEL !== ''
    ? Math.min(4, Math.max(1, Number(process.env.AGENT_MAX_PARALLEL) || 1))
    : 1;
  return {
    workflow_id: String(mission?.id || overrides.workflowId || 'wf_mission'),
    project_id: String(mission?.projectId || overrides.projectId || '_general'),
    plan_version: Number(mission?.planVersion || 1),
    goal: String(mission?.goal || mission?.title || ''),
    language: String(mission?.language || 'English'),
    max_concurrency: Number(overrides.maxConcurrency || mission?.budget?.maxConcurrency || envMaxP || 1),
    current_model: mission?.panelModel || overrides.currentModel || null,
    root_cause_report: mission?.brief?.diagnosisReport || mission?.brief?.rootCauseReport || overrides.rootCauseReport || null,
    tasks: tasks.map((t, idx) => ({
      task_id: String(t.id || t.task_id || `t${idx + 1}`),
      title: t.title || '',
      objective: t.spec?.goal || t.goal || t.title || `Task ${idx + 1}`,
      kind: t.spec?.kind || t.kind || 'code',
      dependencies: Array.isArray(t.dependsOn) ? t.dependsOn : (Array.isArray(t.dependencies) ? t.dependencies : []),
      targets: t.spec?.targets || t.targets || [],
      reads: t.spec?.reads || t.reads || [],
      writes: t.spec?.writes || t.writes || [],
      scope: t.spec?.scope || t.scope || {},
      acceptance: t.spec?.acceptance || t.acceptance || ['Verification passes'],
      risk: t.risk || 'low',
      status: missionStatusToCanonical(t.status),
      runtime_status: String(t.status || 'pending').toLowerCase(),
      attempts: Number(t.attempts || 0),
      result: t.result || null,
      evidence: t.evidence || undefined,
      error: t.error || undefined,
      blocked_by: t.blockedBy || t.blocked_by || undefined,
      execution_constraints: t.execution_constraints || {
        allow_parallel: (t.spec?.kind || t.kind) !== 'verify' && t.risk !== 'high',
        requires_approval: t.risk === 'high',
        max_retries: Number(mission?.budget?.maxAttemptsPerTask || 2),
      },
      spec: t.spec || {},
    })),
    ...overrides,
  };
}

class PythonWorkflowWorker {
  constructor() {
    this.proc = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.idleTimer = null;
    this.queue = Promise.resolve();
  }

  #clearIdle() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  #armIdle() {
    this.#clearIdle();
    if (this.pending.size > 0) return;
    if (this.proc) {
      try { this.proc.unref?.(); } catch { /* ignore */ }
      try { this.proc.stdout?.unref?.(); } catch { /* ignore */ }
      try { this.proc.stderr?.unref?.(); } catch { /* ignore */ }
      try { this.proc.stdin?.unref?.(); } catch { /* ignore */ }
    }
    const idleMs = process.env.NODE_TEST_CONTEXT ? Math.min(IDLE_SHUTDOWN_MS, 500) : IDLE_SHUTDOWN_MS;
    this.idleTimer = setTimeout(() => {
      this.shutdown();
    }, idleMs);
    if (typeof this.idleTimer.unref === 'function') this.idleTimer.unref();
  }

  #setActiveRef(active) {
    if (!this.proc) return;
    const m = active ? 'ref' : 'unref';
    try { this.proc[m]?.(); } catch { /* ignore */ }
    try { this.proc.stdout?.[m]?.(); } catch { /* ignore */ }
    try { this.proc.stdin?.[m]?.(); } catch { /* ignore */ }
  }

  #ensureStarted() {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return;
    const proc = spawn(PYTHON_BIN, ['-u', '-m', 'workflow_engine.cli', '--worker'], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      env: {
        ...process.env,
        PYTHONDONTWRITEBYTECODE: '1',
        PYTHONPATH: REPO_ROOT,
      },
    });
    if (typeof proc.stderr?.unref === 'function') proc.stderr.unref();

    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = String(line || '').trim();
      if (!trimmed) return;
      let msg = null;
      try { msg = JSON.parse(trimmed); } catch { return; }
      const entry = this.pending.get(msg?.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (this.pending.size === 0) this.#setActiveRef(false);
      if (msg.ok === false && !msg.result) {
        entry.resolve({ ok: false, error: msg.error || 'PYTHON_WORKER_ERROR' });
      } else {
        entry.resolve(msg.result ?? { ok: true });
      }
      this.#armIdle();
    });

    const stderrChunks = [];
    proc.stderr.on('data', (d) => {
      stderrChunks.push(String(d));
      if (stderrChunks.length > 20) stderrChunks.shift();
    });

    const onTerminate = (reason) => {
      if (this.proc === proc) {
        this.#clearIdle();
        this.proc = null;
        this.rl = null;
      }
      try { rl.close(); } catch { /* ignore */ }
      for (const [id, entry] of this.pending.entries()) {
        if (entry.proc !== proc) continue;
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.resolve({ ok: false, error: `${reason}: ${stderrChunks.join('').slice(-300)}` });
      }
      if (this.pending.size === 0) this.#setActiveRef(false);
    };

    proc.once('exit', (code, sig) => onTerminate(`PYTHON_WORKER_EXITED(${code ?? sig ?? 'unknown'})`));
    proc.once('error', (err) => onTerminate(`PYTHON_WORKER_SPAWN_ERROR(${err?.message || err})`));

    this.proc = proc;
    this.rl = rl;
  }

  call(cmd, payload = {}, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const task = () => new Promise((resolve) => {
      this.#clearIdle();
      try {
        this.#ensureStarted();
      } catch (err) {
        resolve({ ok: false, error: `PYTHON_START_FAILED: ${err?.message || err}` });
        return;
      }
      if (!this.proc?.stdin?.writable) {
        resolve({ ok: false, error: 'PYTHON_STDIN_CLOSED' });
        return;
      }
      const ownerProc = this.proc;
      this.#setActiveRef(true);
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // Kill hung worker so next call gets a clean fresh process
        this.shutdown();
        resolve({ ok: false, error: `PYTHON_WORKFLOW_TIMEOUT(${cmd}, ${timeoutMs}ms)` });
      }, timeoutMs);
      this.pending.set(id, { resolve, timer, proc: ownerProc });
      try {
        const line = JSON.stringify({ id, cmd, payload }) + '\n';
        ownerProc.stdin.write(line, 'utf8');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        if (this.pending.size === 0) this.#armIdle();
        resolve({ ok: false, error: `PYTHON_WRITE_ERROR: ${err?.message || err}` });
      }
    });

    const p = this.queue.then(task, task);
    this.queue = p.catch(() => {});
    return p;
  }

  shutdown() {
    this.#clearIdle();
    const proc = this.proc;
    this.proc = null;
    if (this.rl) {
      try { this.rl.close(); } catch { /* ignore */ }
      this.rl = null;
    }
    if (proc) {
      try { proc.stdin?.end?.(); } catch { /* ignore */ }
      try {
        if (proc.exitCode === null && !proc.killed) proc.kill('SIGTERM');
      } catch { /* ignore */ }
    }
  }
}

const singletonWorker = new PythonWorkflowWorker();

let exitHookBound = false;
function ensureExitCleanup() {
  if (exitHookBound) return;
  exitHookBound = true;
  process.once('exit', () => singletonWorker.shutdown());
}

export async function callPythonWorkflowEngine(cmd, payload = {}, opts = {}) {
  ensureExitCleanup();
  return singletonWorker.call(cmd, payload, opts);
}

export function shutdownPythonWorkflowWorker() {
  singletonWorker.shutdown();
}

export function healthCheckPy(opts = {}) {
  return callPythonWorkflowEngine('health', {}, opts);
}

export function validateWorkflowPy(workflowOrMission, { externalIds = [], ...opts } = {}) {
  const wf = workflowOrMission?.tasks && !workflowOrMission?.workflow_id
    ? missionToWorkflowPayload(workflowOrMission)
    : workflowOrMission;
  return callPythonWorkflowEngine('validate', { workflow: wf, external_ids: externalIds }, opts);
}

export function planMissionWavesPy(workflowOrMission, { maxConcurrency = null, ...opts } = {}) {
  const wf = workflowOrMission?.tasks && !workflowOrMission?.workflow_id
    ? missionToWorkflowPayload(workflowOrMission)
    : workflowOrMission;
  return callPythonWorkflowEngine('plan_waves', { workflow: wf, max_concurrency: maxConcurrency }, opts);
}

export function scheduleNextPy(workflowOrMission, { runningTaskIds = [], maxConcurrency = null, ...opts } = {}) {
  const wf = workflowOrMission?.tasks && !workflowOrMission?.workflow_id
    ? missionToWorkflowPayload(workflowOrMission)
    : workflowOrMission;
  return callPythonWorkflowEngine('schedule_next', {
    workflow: wf,
    running_task_ids: runningTaskIds,
    max_concurrency: maxConcurrency,
  }, opts);
}

export function propagateFailurePy(workflowOrMission, opts = {}) {
  const wf = workflowOrMission?.tasks && !workflowOrMission?.workflow_id
    ? missionToWorkflowPayload(workflowOrMission)
    : workflowOrMission;
  return callPythonWorkflowEngine('propagate_failures', { workflow: wf }, opts);
}

export function replanWorkflowPy(existingMissionOrWorkflow, proposedTasks = [], { newGoal = null, ...opts } = {}) {
  const wf = existingMissionOrWorkflow?.tasks && !existingMissionOrWorkflow?.workflow_id
    ? missionToWorkflowPayload(existingMissionOrWorkflow)
    : existingMissionOrWorkflow;
  return callPythonWorkflowEngine('replan', {
    workflow: wf,
    proposed_tasks: proposedTasks,
    new_goal: newGoal,
  }, opts);
}

export function verifyTaskEvidencePy(task, result = {}, opts = {}) {
  return callPythonWorkflowEngine('verify_task', { task, result }, opts);
}

export function verifyWorkflowCompletionPy(workflowOrMission, opts = {}) {
  const wf = workflowOrMission?.tasks && !workflowOrMission?.workflow_id
    ? missionToWorkflowPayload(workflowOrMission)
    : workflowOrMission;
  return callPythonWorkflowEngine('verify_workflow', { workflow: wf }, opts);
}

export function saveWorkflowCheckpointPy(checkpointDir, workflowOrMission, { context = null, modelSwitch = null, ...opts } = {}) {
  const wf = workflowOrMission?.tasks && !workflowOrMission?.workflow_id
    ? missionToWorkflowPayload(workflowOrMission)
    : workflowOrMission;
  return callPythonWorkflowEngine('checkpoint_save', {
    checkpoint_dir: checkpointDir,
    workflow: wf,
    context,
    model_switch: modelSwitch,
  }, opts);
}

export function loadWorkflowCheckpointPy(checkpointDir, workflowId, { expectedProjectId = null, ...opts } = {}) {
  return callPythonWorkflowEngine('checkpoint_load', {
    checkpoint_dir: checkpointDir,
    workflow_id: workflowId,
    expected_project_id: expectedProjectId,
  }, opts);
}

export function prepareResumeWorkflowPy(checkpointOrWorkflow, { newModel = null, resetFailed = false, ...opts } = {}) {
  return callPythonWorkflowEngine('prepare_resume', {
    checkpoint: checkpointOrWorkflow,
    new_model: newModel,
    reset_failed: resetFailed,
  }, opts);
}

export function validateRootCausePy(reportOrTask, { workflow = null, requireApproval = false, ...opts } = {}) {
  if (reportOrTask && (reportOrTask.task_id || reportOrTask.action)) {
    return callPythonWorkflowEngine('validate_root_cause', { task: reportOrTask, workflow }, opts);
  }
  return callPythonWorkflowEngine('validate_root_cause', { report: reportOrTask, require_approval: requireApproval }, opts);
}

export default {
  missionStatusToCanonical,
  canonicalToMissionStatus,
  missionToWorkflowPayload,
  callPythonWorkflowEngine,
  shutdownPythonWorkflowWorker,
  healthCheckPy,
  validateWorkflowPy,
  planMissionWavesPy,
  scheduleNextPy,
  propagateFailurePy,
  replanWorkflowPy,
  verifyTaskEvidencePy,
  verifyWorkflowCompletionPy,
  saveWorkflowCheckpointPy,
  loadWorkflowCheckpointPy,
  prepareResumeWorkflowPy,
  validateRootCausePy,
};

/**
 * Unified Engineering Agent Runtime (v1.37.0 — Phase 1).
 *
 * Single canonical 9-stage orchestration loop shared across CREATE, IMPROVE, UPGRADE, and DEBUG:
 *   1. REQUEST_UNDERSTANDING
 *   2. PROJECT_DISCOVERY
 *   3. ARCHITECTURE_UNDERSTANDING
 *   4. TASK_PLANNING
 *   5. TOOL_SELECTION
 *   6. CODE_EXECUTION
 *   7. VERIFICATION
 *   8. FEEDBACK_REASONING
 *   9. COMPLETION
 *
 * Compatibility-adapter first: wraps existing pipeline/upgrade/UPE engines without deleting them.
 * Reuses task-context.js (ALS + checkpoints), scheduler.js (waves), and file-lease.js (locks).
 */
import {
  createTaskContext,
  runWithTaskContext,
  updateTaskProgress,
  appendTaskEvent,
  saveTaskCheckpoint,
  loadTaskCheckpoint,
  closeTaskContext,
  getActiveTaskContext,
} from './task-context.js';
import { planWaves } from './scheduler.js';
import { acquireLeases, releaseLeases } from './file-lease.js';

export const AGENT_STAGES = Object.freeze([
  'REQUEST_UNDERSTANDING',
  'PROJECT_DISCOVERY',
  'ARCHITECTURE_UNDERSTANDING',
  'TASK_PLANNING',
  'TOOL_SELECTION',
  'CODE_EXECUTION',
  'VERIFICATION',
  'FEEDBACK_REASONING',
  'COMPLETION',
]);

export const TASK_MODES = Object.freeze({
  CREATE: 'CREATE',
  IMPROVE: 'IMPROVE',
  UPGRADE: 'UPGRADE',
  DEBUG: 'DEBUG',
});

const VALID_MODES = new Set(Object.values(TASK_MODES));

export function normalizeTaskMode(raw = 'IMPROVE') {
  const s = String(raw || '').trim().toUpperCase();
  if (VALID_MODES.has(s)) return s;
  if (/CREATE|NEW|SCAFFOLD|BOOTSTRAP/.test(s)) return TASK_MODES.CREATE;
  if (/UPGRADE|FEATURE|MIGRAT/.test(s)) return TASK_MODES.UPGRADE;
  if (/DEBUG|REPAIR|FIX|DIAGNOS/.test(s)) return TASK_MODES.DEBUG;
  return TASK_MODES.IMPROVE;
}

export function stageIndex(stage) {
  return AGENT_STAGES.indexOf(String(stage || '').toUpperCase());
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * Returns true if the Task Context already contains verified passing evidence
 * matching `key` (so the runtime avoids redundant AI confirmation calls).
 */
export function hasSufficientEvidence(ctx = getActiveTaskContext(), key = null) {
  if (!ctx || typeof ctx !== 'object') return false;
  const verifications = Array.isArray(ctx.verificationResults) ? ctx.verificationResults : [];
  if (key) {
    return verifications.some((v) => v && (v.key === key || v.id === key || v.name === key) && (v.pass === true || v.ok === true || v.verdict === 'PASS'));
  }
  const latest = verifications[verifications.length - 1];
  if (!latest) return false;
  return latest.pass === true || latest.ok === true || latest.verdict === 'PASS' || latest.acceptancePassed === true;
}

/**
 * Execute plan steps in parallel waves for independent tasks and sequentially
 * for dependent or write-conflicting tasks, backed by exclusive file leases.
 */
export async function executePlanWaves(steps = [], executor, {
  maxParallel = 2,
  namespace = 'default',
  leaseTtlMs = 120_000,
  ownerPrefix = 'wave',
  signal = null,
  projectModel = null,
} = {}) {
  const list = Array.isArray(steps) ? steps : [];
  if (!list.length) {
    return { ok: true, waves: [], conflicts: [], results: [], failed: [] };
  }
  if (typeof executor !== 'function') {
    throw new TypeError('executePlanWaves requires an executor function');
  }

  const byId = new Map(list.map((s, idx) => {
    const id = String(s?.id || `step_${idx + 1}`);
    return [id, { ...s, id }];
  }));
  const normalized = [...byId.values()];
  const { waves, conflicts } = planWaves(normalized, { maxParallel: Math.max(1, Number(maxParallel || 2)), projectModel });

  const results = [];
  const failed = [];
  const aborted = () => Boolean(signal?.aborted);

  for (let wIdx = 0; wIdx < waves.length; wIdx += 1) {
    if (aborted()) break;
    const waveIds = waves[wIdx];

    const runOne = async (stepId) => {
      const step = byId.get(stepId);
      if (!step) return { id: stepId, ok: false, error: 'step_not_found' };
      if (aborted()) return { id: stepId, ok: false, cancelled: true, error: 'CANCELLED' };

      const owner = `${ownerPrefix}:${wIdx}:${stepId}:${Date.now().toString(36)}`;
      const writePaths = Array.isArray(step.writes) ? step.writes.filter(Boolean) : [];
      let leaseAcquired = false;

      if (writePaths.length) {
        let lock = acquireLeases(owner, writePaths, { ttlMs: leaseTtlMs, namespace });
        // Brief bounded retry if an external worker holds the path; then fail safely rather than overwrite.
        let waitAttempts = 0;
        while (!lock.ok && waitAttempts < 3 && !aborted()) {
          await new Promise((r) => setTimeout(r, 25 * (waitAttempts + 1)));
          lock = acquireLeases(owner, writePaths, { ttlMs: leaseTtlMs, namespace });
          waitAttempts += 1;
        }
        if (!lock.ok) {
          return {
            id: stepId,
            ok: false,
            code: 'LEASE_CONFLICT',
            blocked: lock.blocked,
            error: `Write lease busy for ${lock.blocked.map((b) => b.path).join(', ')}`,
          };
        }
        leaseAcquired = true;
      }

      try {
        const output = await executor(step, { waveIndex: wIdx, owner, signal });
        const ok = output?.ok !== false;
        return { id: stepId, ok, output, ...(ok ? {} : { error: output?.error || 'step_failed' }) };
      } catch (err) {
        return {
          id: stepId,
          ok: false,
          error: String(err?.message || err).slice(0, 400),
          code: err?.code || 'STEP_ERROR',
        };
      } finally {
        if (leaseAcquired) releaseLeases(owner, writePaths, { namespace });
      }
    };

    const settled = await Promise.all(waveIds.map((id) => runOne(id)));
    for (const r of settled) {
      results.push(r);
      if (!r.ok) failed.push(r);
    }
    if (failed.length && steps.some((s) => s?.stopOnError !== false)) {
      // Check whether any remaining step depends on a failed step; always halt when a wave failed critically.
      const failedIds = new Set(failed.map((f) => f.id));
      const nextWaves = waves.slice(wIdx + 1).flat();
      const blocksDownstream = nextWaves.some((nid) => {
        const st = byId.get(nid);
        const deps = Array.isArray(st?.dependsOn) ? st.dependsOn : (Array.isArray(st?.depends_on) ? st.depends_on : []);
        return deps.some((d) => failedIds.has(String(d)));
      });
      if (blocksDownstream) break;
    }
  }

  return {
    ok: failed.length === 0 && !aborted(),
    cancelled: aborted(),
    waves,
    conflicts,
    results,
    failed,
  };
}

function makeStageAbort(parentSignal, timeoutMs) {
  const controller = new AbortController();
  let timer = null;
  let timedOut = false;

  const onParentAbort = () => {
    controller.abort(parentSignal?.reason || Object.assign(new Error('Cancelled'), { code: 'CANCELLED' }));
  };
  if (parentSignal) {
    if (parentSignal.aborted) onParentAbort();
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  if (Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(Object.assign(new Error(`Task timed out after ${timeoutMs}ms`), { code: 'TIMEOUT' }));
    }, Number(timeoutMs));
    if (typeof timer.unref === 'function') timer.unref();
  }

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup() {
      if (timer) clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
}

/**
 * Run a task through the canonical 9-stage Unified Engineering Agent Runtime.
 *
 * Handlers (all optional — missing stage is recorded as skipped or delegated):
 *   - understand, discover, architecture, plan, selectTools, execute, verify, reason, complete
 *   OR keyed by uppercase stage name (e.g. handlers.TASK_PLANNING).
 */
export async function runUnifiedAgentTask({
  mode = TASK_MODES.IMPROVE,
  request = '',
  project = null,
  projects = null,
  taskContext = null,
  resume = false,
  acceptanceCriteria = [],
  protectedFiles = [],
  handlers = {},
  timeoutMs = 0,
  signal = null,
  maxFeedbackRounds = 3,
  budget = null,
  skipRedundantVerify = true,
  onStage = null,
  projectModel = null,
  impact = null,
  relevantMemory = null,
  verificationPlan = null,
  memory = null,
} = {}) {
  const startedAt = Date.now();
  const taskMode = normalizeTaskMode(mode);
  let resumed = false;
  let reusedPlan = false;

  let ctx = taskContext || null;
  if (!ctx && resume && projects && project) {
    const loaded = await loadTaskCheckpoint(projects, project).catch(() => null);
    if (loaded && loaded.status !== 'closed' && loaded.fullStatus !== 'closed' && loaded.fullStatus !== 'completed') {
      ctx = loaded;
      ctx.resumedFrom = loaded.currentStage || 'checkpoint';
      ctx.status = 'active';
      ctx.taskMode = taskMode;
      resumed = true;
    }
  }
  if (!ctx) {
    ctx = createTaskContext({
      taskType: taskMode,
      taskMode,
      originalRequest: String(request || ''),
      projectId: project?.id || null,
      projectSlug: project?.slug || null,
      protectedFiles,
      acceptanceCriteria,
    });
  } else {
    ctx.taskMode = ctx.taskMode || taskMode;
    if (request && !ctx.originalRequest) ctx.originalRequest = String(request).slice(0, 4000);
    if (acceptanceCriteria.length && (!ctx.acceptanceCriteria || !ctx.acceptanceCriteria.length)) {
      ctx.acceptanceCriteria = acceptanceCriteria.slice(0, 40);
    }
  }

  const handlerAlias = {
    REQUEST_UNDERSTANDING: 'understand',
    PROJECT_DISCOVERY: 'discover',
    ARCHITECTURE_UNDERSTANDING: 'architecture',
    TASK_PLANNING: 'plan',
    TOOL_SELECTION: 'selectTools',
    CODE_EXECUTION: 'execute',
    VERIFICATION: 'verify',
    FEEDBACK_REASONING: 'reason',
    COMPLETION: 'complete',
  };

  const getHandler = (stage) => {
    const fn = handlers?.[stage] || handlers?.[handlerAlias[stage]];
    return typeof fn === 'function' ? fn : null;
  };

  const abortCtx = makeStageAbort(signal, timeoutMs);
  const outputs = {};
  const stagesCompleted = [];
  const priorCompletedStages = new Set(
    (Array.isArray(ctx.stageHistory) ? ctx.stageHistory : [])
      .filter((h) => h && h.ok === true && h.stage)
      .map((h) => String(h.stage).toUpperCase()),
  );
  let lastWrittenCount = Array.isArray(ctx.modifiedFiles) ? ctx.modifiedFiles.length : 0;
  let lastVerifiedWriteCount = hasSufficientEvidence(ctx) ? lastWrittenCount : -1;

  const checkpoint = async () => {
    if (projects && project) {
      await saveTaskCheckpoint(projects, project, ctx).catch(() => {});
    }
  };

  const recordStage = async (stage, fn) => {
    if (abortCtx.signal.aborted) {
      const code = abortCtx.isTimedOut() ? 'TIMEOUT' : 'CANCELLED';
      const err = Object.assign(new Error(code === 'TIMEOUT' ? 'Task timed out' : 'Task cancelled'), { code });
      throw err;
    }
    const entryStart = nowIso();
    updateTaskProgress({ currentStage: stage });
    appendTaskEvent({ type: 'stage_start', stage, summary: `${taskMode}:${stage}` });
    if (typeof onStage === 'function') {
      try { await onStage({ stage, status: 'running', mode: taskMode, ctx }); } catch { /* non-fatal */ }
    }
    const res = await fn();
    const entry = {
      stage,
      startedAt: entryStart,
      finishedAt: nowIso(),
      ok: res?.ok !== false,
      skipped: Boolean(res?.skipped),
      ...(res?.reason ? { reason: String(res.reason).slice(0, 240) } : {}),
    };
    updateTaskProgress({ stageHistory: [entry] });
    appendTaskEvent({
      type: 'stage_done',
      stage,
      ok: entry.ok,
      summary: entry.reason || (entry.skipped ? 'skipped' : 'completed'),
    });
    if (entry.ok) stagesCompleted.push(stage);
    await checkpoint();
    if (typeof onStage === 'function') {
      try { await onStage({ stage, status: entry.ok ? 'done' : 'failed', mode: taskMode, entry, ctx }); } catch { /* non-fatal */ }
    }
    return res;
  };

  const invokeWithAbort = (fn, payload) => {
    const p = Promise.resolve().then(() => fn(payload));
    if (!abortCtx.signal) return p;
    return Promise.race([
      p,
      new Promise((_, reject) => {
        if (abortCtx.signal.aborted) {
          reject(Object.assign(new Error(abortCtx.isTimedOut() ? 'Task timed out' : 'Task cancelled'), {
            code: abortCtx.isTimedOut() ? 'TIMEOUT' : 'CANCELLED',
          }));
          return;
        }
        abortCtx.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error(abortCtx.isTimedOut() ? 'Task timed out' : 'Task cancelled'), {
            code: abortCtx.isTimedOut() ? 'TIMEOUT' : 'CANCELLED',
          }));
        }, { once: true });
      }),
    ]);
  };

  const state = {
    mode: taskMode,
    request: ctx.originalRequest,
    project,
    projects,
    ctx,
    outputs,
    budget,
    round: 0,
    signal: abortCtx.signal,
    projectModel,
    impact,
    relevantMemory,
    verificationPlan,
  };

  try {
    return await runWithTaskContext(ctx, async () => {
      // Stages 1–3: front-loaded understanding (skip if already completed in a resumed checkpoint)
      for (const stage of ['REQUEST_UNDERSTANDING', 'PROJECT_DISCOVERY', 'ARCHITECTURE_UNDERSTANDING']) {
        const fn = getHandler(stage);
        if (resumed && priorCompletedStages.has(stage)) {
          await recordStage(stage, async () => ({ ok: true, skipped: true, reason: 'resumed_from_checkpoint' }));
          continue;
        }
        if (!fn) {
          await recordStage(stage, async () => ({ ok: true, skipped: true, reason: 'no_handler' }));
          continue;
        }
        const out = await recordStage(stage, () => invokeWithAbort(fn, state));
        outputs[stage] = out;
      }

      // Stage 4: TASK_PLANNING — NEVER recreate plan if resumable context already has one
      await recordStage('TASK_PLANNING', async () => {
        if (Array.isArray(ctx.executionPlan) && ctx.executionPlan.length > 0 && (resumed || priorCompletedStages.has('TASK_PLANNING'))) {
          reusedPlan = true;
          outputs.TASK_PLANNING = { reused: true, plan: ctx.executionPlan };
          return { ok: true, skipped: true, reason: 'reused_existing_plan' };
        }
        const fn = getHandler('TASK_PLANNING');
        if (!fn) return { ok: true, skipped: true, reason: 'no_handler' };
        const out = await invokeWithAbort(fn, state);
        const planList = Array.isArray(out?.plan)
          ? out.plan
          : (Array.isArray(out?.steps) ? out.steps : (Array.isArray(out) ? out : null));
        if (planList) {
          updateTaskProgress({ executionPlan: planList });
        }
        outputs.TASK_PLANNING = out;
        return out;
      });

      // Stages 5–8: bounded execution / verification / feedback reasoning loop
      const maxRounds = Math.max(1, Number(maxFeedbackRounds || 3));
      let loopStatus = 'completed';
      let feedbackReason = null;

      for (let round = 0; round < maxRounds; round += 1) {
        state.round = round;

        // 5. TOOL_SELECTION
        const selFn = getHandler('TOOL_SELECTION');
        if (selFn) {
          outputs.TOOL_SELECTION = await recordStage('TOOL_SELECTION', () => invokeWithAbort(selFn, state));
        } else {
          await recordStage('TOOL_SELECTION', async () => ({ ok: true, skipped: true, reason: 'no_handler' }));
        }

        // 6. CODE_EXECUTION
        const execFn = getHandler('CODE_EXECUTION');
        if (execFn) {
          const execOut = await recordStage('CODE_EXECUTION', () => invokeWithAbort(execFn, state));
          outputs.CODE_EXECUTION = execOut;
          if (Array.isArray(execOut?.filesChanged) && execOut.filesChanged.length) {
            updateTaskProgress({ modifiedFiles: execOut.filesChanged });
          } else if (Array.isArray(execOut?.written) && execOut.written.length) {
            updateTaskProgress({ modifiedFiles: execOut.written });
          }
          if (execOut?.status === 'paused' || execOut?.providerBlocked) {
            loopStatus = 'paused';
            ctx.status = 'paused';
            feedbackReason = execOut?.reason || 'provider_blocked';
            await checkpoint();
            break;
          }
        } else {
          await recordStage('CODE_EXECUTION', async () => ({ ok: true, skipped: true, reason: 'no_handler' }));
        }

        const curWrittenCount = Array.isArray(ctx.modifiedFiles) ? ctx.modifiedFiles.length : 0;
        const wroteSinceVerify = curWrittenCount !== lastVerifiedWriteCount || Boolean(outputs.CODE_EXECUTION?.filesChanged?.length || outputs.CODE_EXECUTION?.written?.length);
        lastWrittenCount = curWrittenCount;

        // 7. VERIFICATION (avoid redundant AI confirmation if evidence already valid & no writes occurred)
        const verFn = getHandler('VERIFICATION');
        if (skipRedundantVerify && !wroteSinceVerify && hasSufficientEvidence(ctx) && round === 0 && resumed) {
          await recordStage('VERIFICATION', async () => ({ ok: true, skipped: true, reason: 'already_evidenced' }));
        } else if (verFn) {
          const verOut = await recordStage('VERIFICATION', () => invokeWithAbort(verFn, state));
          outputs.VERIFICATION = verOut;
          if (verOut && typeof verOut === 'object') {
            updateTaskProgress({
              verificationResults: [{
                stage: 'VERIFICATION',
                round,
                ok: verOut.ok === true,
                verdict: verOut.verdict || (verOut.ok === true ? 'PASS' : 'FAIL'),
                summary: String(verOut.summary || '').slice(0, 240),
              }],
            });
            if (verOut.ok === true || verOut.verdict === 'PASS') {
              lastVerifiedWriteCount = curWrittenCount;
            }
          }
        } else {
          await recordStage('VERIFICATION', async () => ({ ok: true, skipped: true, reason: 'no_handler' }));
        }

        // 8. FEEDBACK_REASONING
        const reasonFn = getHandler('FEEDBACK_REASONING');
        if (!reasonFn) {
          await recordStage('FEEDBACK_REASONING', async () => ({ ok: true, skipped: true, reason: 'no_handler' }));
          if (outputs.VERIFICATION?.ok === false) loopStatus = 'failed';
          break;
        }
        const reasonOut = await recordStage('FEEDBACK_REASONING', () => invokeWithAbort(reasonFn, state));
        outputs.FEEDBACK_REASONING = reasonOut;
        if (reasonOut?.retry === true && round + 1 < maxRounds) {
          if (reasonOut.strategy) {
            updateTaskProgress({ strategyHistory: [{ round, strategy: reasonOut.strategy, reason: reasonOut.reason || '' }] });
          }
          continue;
        }
        if (reasonOut?.status === 'blocked' || reasonOut?.status === 'paused' || reasonOut?.status === 'failed') {
          loopStatus = reasonOut.status;
          feedbackReason = reasonOut.reason || null;
        } else if (outputs.VERIFICATION?.ok === false) {
          loopStatus = 'failed';
        }
        break;
      }

      // 9. COMPLETION
      if (loopStatus !== 'paused') {
        const compFn = getHandler('COMPLETION');
        if (compFn) {
          outputs.COMPLETION = await recordStage('COMPLETION', () => invokeWithAbort(compFn, state));
          if (outputs.COMPLETION?.ok === false && loopStatus === 'completed') {
            loopStatus = outputs.COMPLETION?.status || 'failed';
          }
        } else {
          await recordStage('COMPLETION', async () => ({ ok: loopStatus === 'completed', skipped: true, reason: 'no_handler' }));
        }
        // Selective verified memory recording — only when completed AND explicit lesson or evidenceIds exist
        if (loopStatus === 'completed') {
          const explicitLesson = outputs.COMPLETION?.lesson || null;
          const verEvidenceIds = Array.isArray(outputs.VERIFICATION?.evidenceIds) ? outputs.VERIFICATION.evidenceIds.filter(Boolean) : [];
          if (explicitLesson || verEvidenceIds.length > 0) {
            try {
              const lessonPayload = explicitLesson && typeof explicitLesson === 'object'
                ? {
                  ...explicitLesson,
                  verified: explicitLesson.verified !== undefined ? Boolean(explicitLesson.verified) : verEvidenceIds.length > 0,
                  evidenceIds: explicitLesson.evidenceIds?.length ? explicitLesson.evidenceIds : verEvidenceIds,
                }
                : {
                  kind: 'verified_fix',
                  summary: `${taskMode}: ${String(ctx.originalRequest || '').slice(0, 140)}`,
                  files: (ctx.modifiedFiles || []).slice(0, 12),
                  evidenceIds: verEvidenceIds,
                  verified: true,
                };
              if (memory && typeof memory.recordVerifiedLesson === 'function' && project?.id) {
                await memory.recordVerifiedLesson(project.id, lessonPayload, { projectModel });
              } else if (project?.dir) {
                const { recordVerifiedLessonToDisk } = await import('../panel/memory.js');
                await recordVerifiedLessonToDisk(project.dir, lessonPayload, { projectModel });
              }
            } catch { /* non-fatal */ }
          }
        }
        closeTaskContext({ status: loopStatus, summary: feedbackReason || `Finished (${loopStatus})` });
        await checkpoint();
      } else {
        ctx.status = 'paused';
        await checkpoint();
      }

      return {
        ok: loopStatus === 'completed',
        status: loopStatus,
        mode: taskMode,
        stagesCompleted,
        stageHistory: [...(ctx.stageHistory || [])],
        reusedPlan,
        resumed,
        taskContext: ctx,
        outputs,
        error: feedbackReason,
        cancelled: false,
        timedOut: false,
        durationMs: Date.now() - startedAt,
      };
    });
  } catch (err) {
    const timedOut = abortCtx.isTimedOut() || err?.code === 'TIMEOUT';
    const cancelled = !timedOut && (abortCtx.signal.aborted || err?.code === 'CANCELLED' || err?.name === 'AbortError');
    const finalStatus = timedOut ? 'timed_out' : (cancelled ? 'paused' : 'failed');
    ctx.status = finalStatus;
    ctx.detectedErrors = [...(ctx.detectedErrors || []), String(err?.message || err).slice(0, 400)].slice(-30);
    await checkpoint();
    return {
      ok: false,
      status: finalStatus,
      mode: taskMode,
      stagesCompleted,
      stageHistory: [...(ctx.stageHistory || [])],
      reusedPlan,
      resumed,
      taskContext: ctx,
      outputs,
      error: String(err?.message || err).slice(0, 400),
      cancelled,
      timedOut,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    abortCtx.cleanup();
  }
}

/**
 * Compatibility adapter wrapping a legacy CREATE / IMPROVE / UPGRADE / DEBUG executor
 * inside the canonical 9-stage Unified Agent Runtime without altering its return contract.
 */
export function createModeAdapter(mode, legacyFn) {
  const taskMode = normalizeTaskMode(mode);
  if (typeof legacyFn !== 'function') {
    throw new TypeError(`createModeAdapter(${taskMode}) requires a function`);
  }
  return async function adaptedModeRunner(args = {}) {
    let legacyResult = null;
    const run = await runUnifiedAgentTask({
      mode: taskMode,
      request: args.request || args.feedback || args.goal || args.idea || '',
      project: args.project || null,
      projects: args.projects || null,
      taskContext: args.taskContext || null,
      resume: Boolean(args.resume),
      timeoutMs: Number(args.timeoutMs || 0),
      signal: args.signal || null,
      handlers: {
        CODE_EXECUTION: async ({ signal, ctx }) => {
          legacyResult = await legacyFn({ ...args, signal, taskContext: ctx });
          return {
            ok: legacyResult?.ok !== false && !legacyResult?.failed,
            status: legacyResult?.providerBlocked ? 'paused' : undefined,
            providerBlocked: Boolean(legacyResult?.providerBlocked),
            filesChanged: Array.isArray(legacyResult?.files) ? legacyResult.files : [],
            result: legacyResult,
          };
        },
        FEEDBACK_REASONING: async () => {
          if (legacyResult?.providerBlocked) return { retry: false, status: 'paused', reason: 'provider_blocked' };
          return { retry: false, status: legacyResult?.ok === false || legacyResult?.failed ? 'failed' : 'completed' };
        },
      },
    });
    if (legacyResult && typeof legacyResult === 'object') {
      return {
        ...legacyResult,
        unifiedRuntime: {
          mode: run.mode,
          status: run.status,
          resumed: run.resumed,
          reusedPlan: run.reusedPlan,
          stagesCompleted: run.stagesCompleted,
          sessionId: run.taskContext?.sessionId || null,
        },
      };
    }
    return run;
  };
}

export default {
  AGENT_STAGES,
  TASK_MODES,
  normalizeTaskMode,
  stageIndex,
  hasSufficientEvidence,
  executePlanWaves,
  runUnifiedAgentTask,
  createModeAdapter,
};

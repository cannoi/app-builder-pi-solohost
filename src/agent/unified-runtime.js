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
import { planMissionWavesPy } from '../workflow/python-bridge.js';
import { agentLifecycleHooks } from './lifecycle-hooks.js';
import { listFiles } from '../utils/fsx.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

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

/** Required stage contract. FEEDBACK_REASONING is conditionally required after a failed or unverified VERIFICATION. */
export const REQUIRED_STAGES_BY_MODE = Object.freeze({
  CREATE: Object.freeze(['REQUEST_UNDERSTANDING', 'TASK_PLANNING', 'CODE_EXECUTION', 'VERIFICATION', 'COMPLETION']),
  DEBUG: Object.freeze(['REQUEST_UNDERSTANDING', 'PROJECT_DISCOVERY', 'TASK_PLANNING', 'CODE_EXECUTION', 'VERIFICATION', 'COMPLETION']),
  IMPROVE: Object.freeze(['REQUEST_UNDERSTANDING', 'PROJECT_DISCOVERY', 'TASK_PLANNING', 'CODE_EXECUTION', 'VERIFICATION', 'COMPLETION']),
  UPGRADE: Object.freeze(['REQUEST_UNDERSTANDING', 'PROJECT_DISCOVERY', 'TASK_PLANNING', 'CODE_EXECUTION', 'VERIFICATION', 'COMPLETION']),
});
export const CONDITIONAL_REQUIRED_STAGES = Object.freeze({ VERIFICATION_FAIL: 'FEEDBACK_REASONING' });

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
  const cap = Math.max(1, Number(maxParallel || 2));
  let { waves, conflicts } = planWaves(normalized, { maxParallel: cap, projectModel });
  try {
    const pyPlan = await planMissionWavesPy({
      workflow_id: `wf_${ownerPrefix}`,
      max_concurrency: cap,
      tasks: normalized.map((s) => ({
        task_id: s.id,
        objective: String(s.objective || s.goal || s.title || s.id),
        action: String(s.action || 'edit'),
        dependencies: Array.isArray(s.dependsOn) ? s.dependsOn : (Array.isArray(s.depends_on) ? s.depends_on : (Array.isArray(s.dependencies) ? s.dependencies : [])),
        reads: Array.isArray(s.reads) ? s.reads : [],
        writes: Array.isArray(s.writes) ? s.writes : [],
        verification_criteria: Array.isArray(s.verification_criteria) && s.verification_criteria.length ? s.verification_criteria : ['Step succeeds'],
        status: s.status === 'DONE' || s.status === 'passed' ? 'DONE' : 'NOT_DONE',
      })),
    }, { maxConcurrency: cap });
    if (pyPlan?.ok && Array.isArray(pyPlan.waves)) {
      waves = pyPlan.waves;
      conflicts = pyPlan.conflicts || conflicts;
    }
  } catch { /* retain JS wave plan on python fallback */ }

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
  lifecycleHooks = null,
  priorPlan = null,
  constraints = null,
  evidence = null,
} = {}) {
  const startedAt = Date.now();
  const hookBus = lifecycleHooks && typeof lifecycleHooks.emit === 'function' ? lifecycleHooks : agentLifecycleHooks;
  const emitHook = async (event, payload = {}) => {
    if (!hookBus) return null;
    try {
      const result = await hookBus.emit(event, payload);
      if (result?.errors?.length) ctx.lifecycleHookErrors = [...(ctx.lifecycleHookErrors || []), ...result.errors.map((e) => ({ event, ...e }))].slice(-30);
      return result;
    } catch (err) {
      const error = { event, code: err?.code || 'HOOK_ERROR', error: String(err?.message || err).slice(0, 200) };
      ctx.lifecycleHookErrors = [...(ctx.lifecycleHookErrors || []), error].slice(-30);
      return { event, errors: [error] };
    }
  };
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

  const requiredStages = new Set(REQUIRED_STAGES_BY_MODE[taskMode] || REQUIRED_STAGES_BY_MODE.IMPROVE);

  async function defaultVerification(stateArg, outputsArg, ctxArg) {
    const { verifyUnifiedProject } = await import('./stages/verification.js');
    return verifyUnifiedProject({
      project: stateArg?.project || null,
      projects: stateArg?.projects || null,
      checks: ctxArg?.planChecks || [],
      projectDiscovery: ctxArg?.projectDiscovery || null,
      restart: Array.isArray(ctxArg?.modifiedFiles) && ctxArg.modifiedFiles.length > 0,
      signal: stateArg?.signal || null,
    });
  }

  async function defaultFeedbackReasoning(stateArg, outputsArg) {
    const execOut = outputsArg?.CODE_EXECUTION || {};
    if (execOut?.status === 'paused' || execOut?.providerBlocked) {
      return { retry: false, ok: true, decision: 'STOP_PROVIDER_BLOCKED', status: 'paused', reason: execOut?.reason || 'provider_blocked' };
    }
    const ver = outputsArg?.VERIFICATION || {};
    const passed = ver?.ok === true && (
      ver?.verified === true
      || ver?.verdict === 'PASS'
      || ver?.overallStatus === 'PASS'
      || ver?.passed === true
      || (Array.isArray(ver?.checks) && ver.checks.length > 0 && ver.checks.every((c) => c?.pass === true && String(c?.status || 'PASS').toUpperCase() === 'PASS'))
    );
    if (passed) {
      return { retry: false, ok: true, decision: 'NO_RETRY_REQUIRED', status: 'completed' };
    }
    const failedChecks = (Array.isArray(ver?.checks) ? ver.checks : []).filter((c) => c && c.status !== 'PASS');
    const hasHardFail = ver?.verdict === 'FAIL' || ver?.overallStatus === 'FAIL' || failedChecks.some((c) => c.status === 'FAIL');
    const maxRoundsCap = Math.max(1, Number(stateArg?.maxRounds || 3));
    const nextRoundAvailable = Number(stateArg?.round || 0) + 1 < maxRoundsCap;
    if (nextRoundAvailable && hasHardFail && !execOut?.noRetry && ver?.code !== 'VERIFICATION_CONTEXT_UNAVAILABLE') {
      const instructions = failedChecks.map((c) => `${c.id || c.type}: ${c.summary || c.status}`).slice(0, 6);
      return {
        retry: true,
        ok: true,
        decision: 'NARROW_REPLAN_AND_RETRY',
        strategy: 'targeted_fix_from_verification_evidence',
        reason: ver?.reason || instructions[0] || 'verification_failed_retry',
        failedChecks: failedChecks.slice(0, 8),
        narrowPlan: {
          focusChecks: failedChecks.slice(0, 6).map((c) => ({ id: c.id, type: c.type, path: c.path, summary: c.summary })),
          instructions,
        },
      };
    }
    const notTested = !hasHardFail && (ver?.verdict === 'NOT_TESTED' || ver?.overallStatus === 'NOT_TESTED' || ver?.code === 'VERIFICATION_CONTEXT_UNAVAILABLE');
    return {
      retry: false,
      ok: true,
      decision: notTested ? 'STOP_UNVERIFIED' : 'STOP_AFTER_FAILED_CHECK',
      status: 'failed',
      reason: ver?.reason || (notTested ? 'verification_not_tested' : 'verification_failed'),
      failedChecks: failedChecks.slice(0, 8),
    };
  }

  const defaultStage = async (stage) => {
    if (stage === 'REQUEST_UNDERSTANDING') {
      const result = { ok: true, mode: taskMode, goal: String(ctx.originalRequest || '').slice(0, 4000), requestProvided: Boolean(String(ctx.originalRequest || '').trim()) };
      ctx.requestUnderstanding = result;
      return result;
    }
    if (stage === 'PROJECT_DISCOVERY') {
      const discoveryDir = String(
        project?.dir
        || (project?.slug && typeof projects?.sourceDir === 'function' ? projects.sourceDir(project.slug) : '')
        || '',
      ).trim();
      if (!discoveryDir) return { ok: true, skipped: true, reason: taskMode === TASK_MODES.CREATE ? 'new_project_has_no_existing_source' : 'project_discovery_skipped_without_dir' };
      const files = await listFiles(discoveryDir).catch(() => []);
      const bounded = (Array.isArray(files) ? files : []).slice(0, 500);
      if (!bounded.length && [TASK_MODES.DEBUG, TASK_MODES.IMPROVE, TASK_MODES.UPGRADE].includes(taskMode)) {
        return { ok: false, code: 'DISCOVERY_INSUFFICIENT_EVIDENCE', reason: 'Existing-project discovery returned no source files; execution is blocked until source evidence is available.', discovery: { fileCount: 0, files: [] } };
      }
      const packageFiles = bounded.filter((f) => /(^|\/)package\.json$/i.test(String(f)));
      const inspectFiles = bounded.filter((f) => /(^|\/)(routes?|server|app|api)(\/|\.)|\.(js|mjs|cjs|ts|tsx|html|htm)$/i.test(String(f))).slice(0, 80);
      const sourceEvidenceCount = inspectFiles.length + packageFiles.length;
      if (!sourceEvidenceCount && [TASK_MODES.DEBUG, TASK_MODES.IMPROVE, TASK_MODES.UPGRADE].includes(taskMode)) {
        return { ok: false, code: 'DISCOVERY_INSUFFICIENT_EVIDENCE', reason: 'No inspectable source, entrypoint, or package manifest was found; code execution is blocked.', discovery: { fileCount: bounded.length, files: bounded.slice(0, 40), sourceEvidenceCount: 0 } };
      }
      const routes = [];
      const uploadSurfaces = [];
      for (const rel of inspectFiles) {
        const abs = path.resolve(discoveryDir, String(rel));
        if (!abs.startsWith(path.resolve(discoveryDir) + path.sep)) continue;
        const content = await fs.readFile(abs, 'utf8').catch(() => '');
        if (!content) continue;
        const routePattern = /(?:app|router|server)\.(?:get|post|put|patch|delete|use)\s*\(\s*['"`]([^'"`]{1,180})/g;
        let match;
        while ((match = routePattern.exec(content)) && routes.length < 160) routes.push({ file: String(rel), route: match[1] });
        if (/upload|multipart|busboy|multer|formdata/i.test(content)) uploadSurfaces.push(String(rel));
      }
      const packageDigest = [];
      for (const rel of packageFiles.slice(0, 8)) {
        const raw = await fs.readFile(path.resolve(discoveryDir, rel), 'utf8').catch(() => '');
        if (!raw) continue;
        packageDigest.push({ file: rel, sha256: createHash('sha256').update(raw).digest('hex').slice(0, 16), bytes: Buffer.byteLength(raw) });
      }
      const packageScripts = {};
      for (const rel of packageFiles.slice(0, 8)) {
        try { const pkg = JSON.parse(await fs.readFile(path.resolve(discoveryDir, rel), 'utf8')); Object.assign(packageScripts, pkg.scripts || {}); } catch { /* malformed package is recorded by later checks */ }
      }
      const discovery = { fileCount: bounded.length, files: bounded.slice(0, 160), packageFiles, packageDigest, packageScripts, routes, uploadSurfaces, sourceDir: discoveryDir };
      ctx.projectDiscovery = discovery;
      ctx.evidence = [...(Array.isArray(ctx.evidence) ? ctx.evidence : []), { type: 'project_discovery', ...discovery }].slice(-30);
      return { ok: true, discovery };
    }
    if (stage === 'ARCHITECTURE_UNDERSTANDING') {
      const d = ctx.projectDiscovery || {};
      return { ok: true, skipped: !d.fileCount, reason: d.fileCount ? 'architecture_summary_from_discovery' : 'insufficient_architecture_surface', summary: { fileCount: d.fileCount || 0, packageFiles: d.packageFiles || [] } };
    }
    if (stage === 'TASK_PLANNING') {
      const candidate = (Array.isArray(ctx.executionPlan) && ctx.executionPlan.length) ? ctx.executionPlan : (priorPlan || []);
      const source = Array.isArray(candidate)
        ? candidate
        : (Array.isArray(candidate?.tasks) ? candidate.tasks : (Array.isArray(candidate?.steps) ? candidate.steps : (Array.isArray(candidate?.plan) ? candidate.plan : [])));
      const hasSuppliedPlan = Array.isArray(candidate) ? candidate.length > 0 : Boolean(candidate && typeof candidate === 'object');
      if (hasSuppliedPlan && (!source.length || source.length > 40 || source.some((step) => !step || typeof step !== 'object' || Array.isArray(step) || !String(step.objective || step.goal || step.spec?.goal || step.description || '').trim()))) {
        return { ok: false, code: 'INVALID_PRIOR_PLAN', reason: 'The supplied or resumed plan is malformed, empty, too large, or contains a task without a measurable objective.' };
      }
      const routes = Array.isArray(ctx.projectDiscovery?.routes) ? ctx.projectDiscovery.routes : [];
      const hasHealthRoute = routes.some((r) => String(r?.route || '') === '/health');
      const defaultChecks = [
        { id: 'project_syntax', type: 'syntax', tool: 'syntax_check', measurable: true },
        { id: 'preview_http', type: 'http', method: 'GET', path: hasHealthRoute ? '/health' : '/', expectedStatus: [200, 299], measurable: true },
      ];
      if (typeof ctx.projectDiscovery?.packageScripts?.test === 'string' && ctx.projectDiscovery.packageScripts.test.trim()) {
        defaultChecks.push({ id: 'project_tests', type: 'command', command: 'npm test', measurable: true });
      }
      let plan = source.map((step, index) => {
        const suppliedChecks = Array.isArray(step?.checks) ? step.checks.filter(Boolean) : [];
        const hasSyntaxCheck = suppliedChecks.some((check) => String(check?.type || '').toLowerCase() === 'syntax');
        const hasHttpCheck = suppliedChecks.some((check) => ['http', 'preview'].includes(String(check?.type || '').toLowerCase()));
        const requiredEvidenceChecks = [
          ...(hasSyntaxCheck ? [] : [defaultChecks[0]]),
          ...(hasHttpCheck ? [] : [defaultChecks[1]]),
          ...(defaultChecks[2] && !suppliedChecks.some((check) => String(check?.type || '').toLowerCase() === 'command') ? [defaultChecks[2]] : []),
        ];
        const objective = String(step?.objective || step?.goal || step?.spec?.goal || step?.description || '').trim();
        const title = String(step?.title || step?.displayGoal || objective.slice(0, 120) || `Task ${index + 1}`).trim();
        return { ...step, id: String(step?.id || `task_${index + 1}`), title, objective, goal: String(step?.goal || objective), checks: [...suppliedChecks, ...requiredEvidenceChecks] };
      });
      if (!plan.length) plan = [{ id: 'task_1', title: String(ctx.originalRequest || 'Implement requested change').slice(0, 180), objective: String(ctx.originalRequest || '').slice(0, 500), checks: defaultChecks }];
      const checks = plan.flatMap((step) => step.checks || []);
      const normalized = { ok: true, plan, checks, constraints: constraints || {} };
      ctx.planChecks = checks;
      return normalized;
    }
    if (stage === 'TOOL_SELECTION') {
      const checks = Array.isArray(ctx.planChecks) ? ctx.planChecks : [];
      const needsPreview = checks.some((c) => ['http', 'preview'].includes(String(c?.type || '').toLowerCase()));
      const needsExec = checks.some((c) => ['command', 'syntax'].includes(String(c?.type || '').toLowerCase())) || true;
      const tools = {
        allowWrite: true,
        allowExec: needsExec,
        allowBrowser: checks.some((c) => String(c?.type || '').toLowerCase() === 'browser'),
        previewRequired: needsPreview,
        verificationTools: [...new Set(checks.map((c) => c?.tool || c?.type).filter(Boolean))],
      };
      ctx.toolSelection = tools;
      state.toolSelection = tools;
      return { ok: true, tools, source: 'mode_and_plan' };
    }
    if (stage === 'VERIFICATION') {
      return defaultVerification(state, outputs, ctx);
    }
    if (stage === 'COMPLETION') {
      const verification = outputs.VERIFICATION;
      const passed = verification?.ok === true && (verification?.verified === true || verification?.verdict === 'PASS' || verification?.overallStatus === 'PASS' || verification?.passed === true || (Array.isArray(verification?.checks) && verification.checks.length > 0 && verification.checks.every((c) => c?.pass === true || c?.status === 'PASS')));
      return passed ? { ok: true, status: 'completed', taskOutcome: { status: 'PASS' } } : { ok: false, status: 'unverified', taskOutcome: { status: 'UNVERIFIED', reason: 'verification_evidence_missing_or_failed' } };
    }
    return null;
  };

  const abortCtx = makeStageAbort(signal, timeoutMs);
  const outputs = {};
  const stagesCompleted = [];
  const stageDurationsMs = {};
  const priorCompletedStages = new Set(
    (Array.isArray(ctx.stageHistory) ? ctx.stageHistory : [])
      .filter((h) => h && h.ok === true && h.stage)
      .map((h) => String(h.stage).toUpperCase()),
  );
  let lastWrittenCount = Array.isArray(ctx.modifiedFiles) ? ctx.modifiedFiles.length : 0;
  let lastVerifiedWriteCount = hasSufficientEvidence(ctx) ? lastWrittenCount : -1;

  const checkpoint = async () => {
    if (projects && project) {
      const saved = await saveTaskCheckpoint(projects, project, ctx).then(() => true).catch(() => false);
      if (saved) await emitHook('checkpoint:saved', { mode: taskMode, projectId: project?.id || null, stage: ctx.currentStage || null });
    }
  };

  const recordStage = async (stage, fn) => {
    if (abortCtx.signal.aborted) {
      const code = abortCtx.isTimedOut() ? 'TIMEOUT' : 'CANCELLED';
      const err = Object.assign(new Error(code === 'TIMEOUT' ? 'Task timed out' : 'Task cancelled'), { code });
      throw err;
    }
    const entryStart = nowIso();
    await emitHook('stage:start', { stage, mode: taskMode, projectId: project?.id || null });
    updateTaskProgress({ currentStage: stage });
    appendTaskEvent({ type: 'stage_start', stage, summary: `${taskMode}:${stage}` });
    if (typeof onStage === 'function') {
      try { await onStage({ stage, status: 'running', mode: taskMode, ctx }); } catch { /* non-fatal */ }
    }
    const entryStartMs = Date.now();
    const res = await fn();
    const stageMs = Date.now() - entryStartMs;
    stageDurationsMs[stage] = (stageDurationsMs[stage] || 0) + stageMs;
    const entry = {
      stage,
      startedAt: entryStart,
      finishedAt: nowIso(),
      durationMs: stageMs,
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
    await emitHook(entry.ok ? 'stage:complete' : 'stage:error', { stage, mode: taskMode, entry, projectId: project?.id || null });
    if (stage === 'VERIFICATION') await emitHook('verification:complete', { stage, mode: taskMode, result: res, projectId: project?.id || null });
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
    priorPlan,
    constraints,
    evidence,
  };

  try {
    await emitHook('task:start', { mode: taskMode, request: String(request || '').slice(0, 1000), projectId: project?.id || null, resumed });
    return await runWithTaskContext(ctx, async () => {
      // Stages 1–3: front-loaded understanding (skip if already completed in a resumed checkpoint)
      for (const stage of ['REQUEST_UNDERSTANDING', 'PROJECT_DISCOVERY', 'ARCHITECTURE_UNDERSTANDING']) {
        const fn = getHandler(stage);
        if (resumed && priorCompletedStages.has(stage)) {
          await recordStage(stage, async () => ({ ok: true, skipped: true, reason: 'resumed_from_checkpoint' }));
          continue;
        }
        const handler = fn || (['REQUEST_UNDERSTANDING', 'PROJECT_DISCOVERY', 'ARCHITECTURE_UNDERSTANDING'].includes(stage) ? () => defaultStage(stage) : null);
        if (!handler) {
          const missing = requiredStages.has(stage);
          await recordStage(stage, async () => ({ ok: !missing, skipped: !missing, reason: missing ? 'MISSING_STAGE_HANDLER' : 'optional_stage_not_configured', code: missing ? 'MISSING_STAGE_HANDLER' : undefined }));
          if (missing) throw Object.assign(new Error(`Required stage handler missing: ${stage}`), { code: 'MISSING_STAGE_HANDLER' });
          continue;
        }
        const out = await recordStage(stage, () => invokeWithAbort(handler, state));
        outputs[stage] = out;
        if (out?.ok === false) throw Object.assign(new Error(out?.error || `${stage} failed`), { code: out?.code || `${stage}_FAILED` });
        outputs[stage] = out;
      }

      // Stage 4: TASK_PLANNING — NEVER recreate plan if resumable context already has one
      await recordStage('TASK_PLANNING', async () => {
        if (Array.isArray(ctx.executionPlan) && ctx.executionPlan.length > 0 && (resumed || priorCompletedStages.has('TASK_PLANNING'))) {
          reusedPlan = true;
          const validated = await defaultStage('TASK_PLANNING');
          if (validated?.ok !== true || !Array.isArray(validated.plan) || !validated.plan.length) {
            throw Object.assign(new Error('Saved task plan is invalid or has no executable checks.'), { code: 'INVALID_PRIOR_PLAN' });
          }
          updateTaskProgress({ executionPlan: validated.plan });
          outputs.TASK_PLANNING = { ...validated, reused: true };
          return { ...validated, skipped: false, reason: 'reused_and_validated_checkpoint_plan' };
        }
        const fn = getHandler('TASK_PLANNING') || (() => defaultStage('TASK_PLANNING'));
        const out = await invokeWithAbort(fn, state);
        if (out?.ok === false) throw Object.assign(new Error(out?.error || 'Task planning failed'), { code: out?.code || 'TASK_PLANNING_FAILED' });
        const planList = Array.isArray(out?.plan)
          ? out.plan
          : (Array.isArray(out?.steps) ? out.steps : (Array.isArray(out) ? out : null));
        if (planList) {
          const normalizedPlanList = planList.map((s) => (s && typeof s === 'object' && !Array.isArray(s)
            ? { ...s, objective: String(s.objective || s.goal || s.spec?.goal || s.description || s.title || '').trim() }
            : s));
          updateTaskProgress({ executionPlan: normalizedPlanList });
        }
        outputs.TASK_PLANNING = out;
        return out;
      });

      // Stages 5–8: bounded execution / verification / feedback reasoning loop
      const maxRounds = Math.max(1, Number(maxFeedbackRounds || 3));
      state.maxRounds = maxRounds;
      let loopStatus = 'completed';
      let feedbackReason = null;

      for (let round = 0; round < maxRounds; round += 1) {
        state.round = round;
        loopStatus = 'completed';
        feedbackReason = null;

        // 5. TOOL_SELECTION
        const selFn = getHandler('TOOL_SELECTION');
        if (selFn) {
          outputs.TOOL_SELECTION = await recordStage('TOOL_SELECTION', () => invokeWithAbort(selFn, state));
          if (outputs.TOOL_SELECTION?.tools) {
            ctx.toolSelection = outputs.TOOL_SELECTION.tools;
            state.toolSelection = outputs.TOOL_SELECTION.tools;
          }
        } else {
          outputs.TOOL_SELECTION = await recordStage('TOOL_SELECTION', () => defaultStage('TOOL_SELECTION'));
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
          await recordStage('CODE_EXECUTION', async () => ({ ok: false, reason: 'MISSING_STAGE_HANDLER', code: 'MISSING_STAGE_HANDLER' }));
          throw Object.assign(new Error('Required stage handler missing: CODE_EXECUTION'), { code: 'MISSING_STAGE_HANDLER' });
        }

        const curWrittenCount = Array.isArray(ctx.modifiedFiles) ? ctx.modifiedFiles.length : 0;
        const wroteSinceVerify = curWrittenCount !== lastVerifiedWriteCount || Boolean(outputs.CODE_EXECUTION?.filesChanged?.length || outputs.CODE_EXECUTION?.written?.length);
        lastWrittenCount = curWrittenCount;

        // 7. VERIFICATION (avoid redundant AI confirmation if evidence already valid & no writes occurred)
        const verFn = getHandler('VERIFICATION');
        if (skipRedundantVerify && !wroteSinceVerify && hasSufficientEvidence(ctx) && round === 0 && resumed) {
          const priorVerification = (ctx.verificationResults || []).slice(-1)[0] || {};
          outputs.VERIFICATION = { ...priorVerification, ok: true, verified: true, verdict: 'PASS', overallStatus: 'PASS', skipped: true, reason: 'already_evidenced' };
          await recordStage('VERIFICATION', async () => outputs.VERIFICATION);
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
                evidenceIds: Array.isArray(verOut.evidenceIds) ? verOut.evidenceIds.slice(0, 20) : [],
                checks: Array.isArray(verOut.checks) ? verOut.checks.slice(0, 12) : [],
                overallStatus: verOut.overallStatus || verOut.verdict || 'NOT_TESTED',
              }],
            });
            if (verOut.ok === true || verOut.verdict === 'PASS') {
              lastVerifiedWriteCount = curWrittenCount;
            }
          }
        } else {
          const verOut = await recordStage('VERIFICATION', () => defaultStage('VERIFICATION'));
          outputs.VERIFICATION = verOut;
          if (verOut && typeof verOut === 'object') {
            updateTaskProgress({
              verificationResults: [{
                stage: 'VERIFICATION',
                round,
                ok: verOut.ok === true,
                verdict: verOut.verdict || (verOut.ok === true ? 'PASS' : 'NOT_TESTED'),
                summary: String(verOut.summary || verOut.reason || '').slice(0, 240),
                evidenceIds: Array.isArray(verOut.evidenceIds) ? verOut.evidenceIds.slice(0, 20) : [],
                checks: Array.isArray(verOut.checks) ? verOut.checks.slice(0, 12) : [],
                overallStatus: verOut.overallStatus || verOut.verdict || 'NOT_TESTED',
              }],
            });
            if (verOut.ok === true || verOut.verdict === 'PASS') lastVerifiedWriteCount = curWrittenCount;
          }
        }
        const verification = outputs.VERIFICATION;
        const hasPassingEvidence = verification?.ok === true && (verification?.verified === true || verification?.verdict === 'PASS' || verification?.overallStatus === 'PASS' || verification?.passed === true || (Array.isArray(verification?.checks) && verification.checks.length > 0 && verification.checks.every((c) => c?.pass === true && String(c?.status || 'PASS').toUpperCase() === 'PASS')));
        if (!hasPassingEvidence) {
          loopStatus = verification?.code === 'MISSING_STAGE_HANDLER' ? 'unverified' : 'failed';
          feedbackReason = verification?.reason || 'verification_not_passed';
        }

        // 8. FEEDBACK_REASONING
        const reasonFn = getHandler('FEEDBACK_REASONING');
        let reasonOut = null;
        if (!reasonFn) {
          if (verFn && !hasPassingEvidence) {
            await recordStage('FEEDBACK_REASONING', async () => ({ ok: false, skipped: false, reason: 'MISSING_STAGE_HANDLER', code: 'MISSING_STAGE_HANDLER' }));
            loopStatus = 'unverified';
            feedbackReason = 'MISSING_STAGE_HANDLER:FEEDBACK_REASONING';
            outputs.FEEDBACK_REASONING = { ok: false, retry: false, reason: feedbackReason, code: 'MISSING_STAGE_HANDLER' };
            break;
          }
          reasonOut = await recordStage('FEEDBACK_REASONING', () => invokeWithAbort(() => defaultFeedbackReasoning(state, outputs, ctx), state));
        } else {
          reasonOut = await recordStage('FEEDBACK_REASONING', () => invokeWithAbort(reasonFn, state));
        }
        outputs.FEEDBACK_REASONING = reasonOut;
        if (reasonOut?.retry === true && round + 1 < maxRounds) {
          if (reasonOut.strategy) {
            updateTaskProgress({ strategyHistory: [{ round, strategy: reasonOut.strategy, reason: reasonOut.reason || '' }] });
          }
          if (reasonOut.narrowPlan) {
            state.narrowPlan = reasonOut.narrowPlan;
          }
          if (reasonOut.reason) {
            state.feedbackForRetry = reasonOut.reason;
          }
          continue;
        }
        if (reasonOut?.status === 'blocked' || reasonOut?.status === 'paused' || reasonOut?.status === 'failed') {
          loopStatus = reasonOut.status === 'failed' && (outputs.VERIFICATION?.verdict === 'NOT_TESTED' || outputs.VERIFICATION?.overallStatus === 'NOT_TESTED')
            ? 'unverified'
            : reasonOut.status;
          feedbackReason = reasonOut.reason || null;
        } else if (outputs.VERIFICATION?.ok === false) {
          loopStatus = 'failed';
        }
        break;
      }

      const codeExecFailed = outputs.CODE_EXECUTION?.ok === false;
      if (codeExecFailed && loopStatus === 'completed') {
        loopStatus = 'failed';
        if (!feedbackReason) feedbackReason = outputs.CODE_EXECUTION?.reason || outputs.CODE_EXECUTION?.error || 'code_execution_failed';
      }

      const rawVer = outputs.VERIFICATION;
      const verificationStatus = loopStatus === 'blocked'
        ? 'BLOCKED'
        : (rawVer?.overallStatus
          || (rawVer?.verdict === 'PASS' || rawVer?.ok === true ? 'PASS'
            : (rawVer?.ok === false || rawVer?.verdict === 'FAIL' ? 'FAIL' : 'NOT_TESTED')));
      const resolvedTaskOutcome = {
        status: loopStatus === 'completed' && verificationStatus === 'PASS'
          ? 'PASS'
          : (verificationStatus === 'NOT_TESTED' ? 'UNVERIFIED' : String(loopStatus).toUpperCase()),
        verificationStatus,
      };
      ctx.verificationStatus = verificationStatus;
      ctx.taskOutcome = resolvedTaskOutcome;

      // 9. COMPLETION
      if (loopStatus !== 'paused') {
        const compFn = getHandler('COMPLETION');
        if (compFn) {
          outputs.COMPLETION = await recordStage('COMPLETION', () => invokeWithAbort(compFn, state));
          if (outputs.COMPLETION?.ok === false && loopStatus === 'completed') {
            loopStatus = outputs.COMPLETION?.status || 'failed';
          }
        } else {
          outputs.COMPLETION = await recordStage('COMPLETION', () => defaultStage('COMPLETION'));
          if (outputs.COMPLETION?.ok === false && loopStatus === 'completed') loopStatus = outputs.COMPLETION?.status || 'unverified';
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
              const lessonDir = String(project?.dir || (project?.slug && typeof projects?.sourceDir === 'function' ? projects.sourceDir(project.slug) : '') || '').trim();
              if (memory && typeof memory.recordVerifiedLesson === 'function' && project?.id) {
                await memory.recordVerifiedLesson(project.id, lessonPayload, { projectModel });
              } else if (lessonDir) {
                const { recordVerifiedLessonToDisk } = await import('../panel/memory.js');
                await recordVerifiedLessonToDisk(lessonDir, lessonPayload, { projectModel });
              }
            } catch { /* non-fatal */ }
          }
        }
        ctx.verificationStatus = verificationStatus;
        ctx.taskOutcome = {
          status: loopStatus === 'completed' && verificationStatus === 'PASS'
            ? 'PASS'
            : (verificationStatus === 'NOT_TESTED' ? 'UNVERIFIED' : String(loopStatus).toUpperCase()),
          verificationStatus,
        };
        closeTaskContext({ status: loopStatus, summary: feedbackReason || `Finished (${loopStatus})` });
        await checkpoint();
      } else {
        ctx.status = 'paused';
        await checkpoint();
      }

      const finalTaskOutcome = ctx.taskOutcome || resolvedTaskOutcome;
      const finalResult = {
        ok: loopStatus === 'completed' && verificationStatus === 'PASS',
        status: loopStatus === 'completed' && verificationStatus !== 'PASS' ? 'unverified' : loopStatus,
        taskOutcome: finalTaskOutcome,
        verificationStatus,
        mode: taskMode,
        stagesCompleted,
        stageDurationsMs,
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
      await emitHook(loopStatus === 'paused' ? 'task:paused' : 'task:complete', { mode: taskMode, result: finalResult, projectId: project?.id || null });
      return finalResult;
    });
  } catch (err) {
    await emitHook('task:error', { mode: taskMode, code: err?.code || 'TASK_ERROR', error: String(err?.message || err).slice(0, 240), projectId: project?.id || null });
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
      errorCode: err?.code || 'TASK_ERROR',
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
      lifecycleHooks: args.lifecycleHooks || null,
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
        ...(!(args.project?.dir || (args.project?.slug && typeof args.projects?.sourceDir === 'function')) ? {
          VERIFICATION: async () => {
            const passed = legacyResult?.ok !== false && !legacyResult?.failed;
            return {
              ok: passed,
              verified: passed,
              verdict: passed ? 'PASS' : 'FAIL',
              overallStatus: passed ? 'PASS' : 'FAIL',
            };
          },
        } : {}),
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

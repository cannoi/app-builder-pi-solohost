/**
 * Agent Orchestrator: builds and tracks a step-by-step bug-fix/upgrade plan
 * so both the pipeline and UI checklist stay synchronized on real progress.
 */
import { localeOf } from '../jobs/outcomes.js';
import { languageInstructionFor } from '../ai/language.js';
import { t } from '../i18n/index.js';

function nowIso() {
  return new Date().toISOString();
}

export const STAGE_TO_STEP_KEY = Object.freeze({
  inspect: 'reproduce_inspect',
  diagnose: 'reproduce_inspect',
  advisor: 'reproduce_inspect',
  import: 'reproduce_inspect',
  baseline: 'reproduce_inspect',
  plan: 'acceptance_criteria',
  questions: 'acceptance_criteria',
  analyze: 'acceptance_criteria',
  deterministic: 'deterministic_check',
  dare: 'deterministic_check',
  network: 'deterministic_check',
  repair: 'apply_patch',
  ai: 'apply_patch',
  patch: 'apply_patch',
  generate: 'apply_patch',
  template: 'apply_patch',
  package: 'apply_patch',
  test: 'verify_checks',
  security: 'verify_checks',
  static: 'verify_checks',
  quality_gate: 'verify_checks',
  verify: 'live_browser_qa',
  run: 'live_browser_qa',
  browser: 'live_browser_qa',
  live_browser_qa: 'live_browser_qa',
  rollback: 'finalize_or_rollback',
  done: 'finalize_or_rollback',
  failed: 'finalize_or_rollback',
});

export function mapStageToStepKey(stage = '', activeStepKey = null) {
  const clean = String(stage || '').trim().toLowerCase();
  if (!clean) return activeStepKey || 'starting';
  if (STAGE_TO_STEP_KEY[clean]) return STAGE_TO_STEP_KEY[clean];
  for (const [k, v] of Object.entries(STAGE_TO_STEP_KEY)) {
    if (clean.includes(k)) return v;
  }
  return activeStepKey || 'starting';
}

export function inferCurrentAction({ plan = null, events = [], stage = '', status = '', startedAt = null } = {}) {
  const normStatus = String(status || plan?.status || '').trim().toLowerCase();
  const baseStarted = Number(startedAt) || Number(plan?.currentAction?.startedAt) || Date.now();
  const lastEvent = Array.isArray(events) && events.length ? events[events.length - 1] : null;
  const active = Array.isArray(plan?.steps)
    ? (plan.steps.find((s) => s.key === plan.activeStepKey && s.status === 'running') || plan.steps.find((s) => s.status === 'running'))
    : null;
  if (normStatus === 'done') {
    return {
      stepKey: active?.key || 'finalize_or_rollback',
      phraseKey: 'done',
      startedAt: plan?.currentAction?.startedAt || baseStarted,
    };
  }
  if (normStatus === 'failed' || normStatus === 'cancelled') {
    return {
      stepKey: active?.key || mapStageToStepKey(stage || lastEvent?.stage, 'finalize_or_rollback'),
      phraseKey: 'failed',
      startedAt: plan?.currentAction?.startedAt || baseStarted,
    };
  }
  if (active?.key) {
    return {
      stepKey: active.key,
      phraseKey: active.key,
      startedAt: plan?.currentAction?.stepKey === active.key && plan?.currentAction?.startedAt
        ? plan.currentAction.startedAt
        : baseStarted,
    };
  }
  const inferred = mapStageToStepKey(stage || lastEvent?.stage, plan?.currentAction?.stepKey || 'starting');
  return {
    stepKey: inferred,
    phraseKey: inferred,
    startedAt: plan?.currentAction?.stepKey === inferred && plan?.currentAction?.startedAt
      ? plan.currentAction.startedAt
      : baseStarted,
  };
}

function detectFocusArea(feedback = '') {
  const q = String(feedback || '');
  if (/(?<![\p{L}\p{N}_])(play|start|game|canvas|restart|score|key|click|tap|chơi|bắt đầu|khởi động|bấm|nhấn|không chạy)(?![\p{L}\p{N}_])/iu.test(q)) {
    return 'interaction';
  }
  if (/(?<![\p{L}\p{N}_])(api|fetch|404|500|cors|endpoint|save|post|get|database|data|cart|order|checkout|lỗi api|không lưu)(?![\p{L}\p{N}_])/iu.test(q)) {
    return 'api_data';
  }
  if (/(?<![\p{L}\p{N}_])(layout|css|style|mobile|scroll|overflow|ui|button|modal|giao diện|tràn|cuộn|khuất)(?![\p{L}\p{N}_])/iu.test(q)) {
    return 'ui_layout';
  }
  if (/(?<![\p{L}\p{N}_])(security|token|secret|auth|xss|injection|bảo mật)(?![\p{L}\p{N}_])/iu.test(q)) {
    return 'security';
  }
  return 'general';
}

function isBugFixIntent(feedback = '') {
  const q = String(feedback || '');
  if (/(?<![\p{L}\p{N}_])(fix|bug|broken|error|fail|crash|stuck|freeze|dead|not working|doesn't work|can't|cannot|unable|sửa|lỗi|hỏng|không thể|chưa chạy|không bấm|đơ|treo|không hoạt động)(?![\p{L}\p{N}_])/iu.test(q)) {
    return true;
  }
  if (/(?<![\p{L}\p{N}_])(nâng cấp|thêm tính năng|thêm màn|bổ sung|cải tiến|upgrade|add feature|new feature|implement)(?![\p{L}\p{N}_])/iu.test(q)) {
    return false;
  }
  return true;
}

function buildContextualSteps({ feedback = '', language = 'English', runtime = null, acceptancePlan = null, isUpgrade = false } = {}) {
  const loc = localeOf(language);
  const focus = detectFocusArea(feedback);
  const shortGoal = String(feedback || '').replace(/\s+/g, ' ').trim().slice(0, 110);
  const runtimeHint = runtime?.error ? String(runtime.error).slice(0, 90) : '';
  const criteriaCount = Array.isArray(acceptancePlan?.criteria) ? acceptancePlan.criteria.length : 0;

  const inspectDetail = runtimeHint
    ? t(loc, 'orchestrator.inspect_detail_error', { hint: runtimeHint })
    : t(loc, 'orchestrator.inspect_detail_default');

  const patchTitle = isUpgrade
    ? t(loc, 'orchestrator.patch_upgrade')
    : t(loc, `orchestrator.patch_${focus}`);

  const criteriaDetail = criteriaCount
    ? t(loc, 'orchestrator.criteria_count', { count: criteriaCount })
    : t(loc, 'orchestrator.criteria_default');

  const templates = [
    {
      key: 'reproduce_inspect',
      title: t(loc, isUpgrade ? 'orchestrator.step.reproduce_inspect_upgrade' : 'orchestrator.step.reproduce_inspect_bug'),
      detail: inspectDetail,
    },
    {
      key: 'acceptance_criteria',
      title: t(loc, isUpgrade ? 'orchestrator.step.acceptance_criteria_upgrade' : 'orchestrator.step.acceptance_criteria_bug'),
      detail: criteriaDetail,
    },
    {
      key: 'deterministic_check',
      title: t(loc, 'orchestrator.step.deterministic_check'),
      detail: t(loc, 'orchestrator.step.deterministic_check_detail'),
    },
    {
      key: 'apply_patch',
      title: patchTitle,
      detail: shortGoal ? t(loc, 'orchestrator.target_prefix', { goal: shortGoal }) : '',
    },
    {
      key: 'verify_checks',
      title: t(loc, 'orchestrator.step.verify_checks'),
      detail: '',
    },
    {
      key: 'live_browser_qa',
      title: t(loc, 'orchestrator.step.live_browser_qa'),
      detail: '',
    },
    {
      key: 'finalize_or_rollback',
      title: t(loc, 'orchestrator.step.finalize_or_rollback'),
      detail: '',
    },
  ];

  return templates.map((item, idx) => ({
    id: `step-${idx + 1}`,
    order: idx + 1,
    key: item.key,
    title: item.title,
    detail: item.detail,
    status: 'pending',
    updatedAt: nowIso(),
  }));
}

function recount(plan) {
  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  plan.totalCount = steps.length;
  plan.doneCount = steps.filter((s) => s.status === 'done' || s.status === 'skipped').length;
  plan.partialCount = steps.filter((s) => s.status === 'partial').length;
  plan.failedCount = steps.filter((s) => s.status === 'failed').length;
  const active = (plan.activeStepKey && steps.find((s) => s.key === plan.activeStepKey && s.status === 'running'))
    || steps.find((s) => s.status === 'running')
    || null;
  plan.runningStep = active?.key || null;
  if (active && (!plan.currentAction || plan.currentAction.stepKey !== active.key)) {
    plan.currentAction = {
      stepKey: active.key,
      phraseKey: active.key,
      startedAt: plan.currentAction?.startedAt || Date.now(),
    };
  }
  plan.updatedAt = nowIso();
  return plan;
}

export async function createBugFixPlan({
  jobId = null,
  project = null,
  feedback = '',
  language = 'English',
  acceptancePlan = null,
  runtime = null,
  ai = null,
  useAi = false,
} = {}) {
  const loc = localeOf(language);
  const isUpgrade = !isBugFixIntent(feedback);
  let steps = buildContextualSteps({ feedback, language, runtime, acceptancePlan, isUpgrade });

  if (useAi && ai && typeof ai.completeJson === 'function') {
    try {
      const prompt = `${languageInstructionFor(language)}
Create a concise step-by-step ${isUpgrade ? 'feature-upgrade' : 'bug-fix'} checklist (5 to 7 steps) for this request.
Project: ${project?.name || project?.slug || 'app'}
Request: ${String(feedback || '').slice(0, 600)}
Runtime status: ${runtime?.status || 'unknown'}${runtime?.error ? ` | Error: ${String(runtime.error).slice(0, 300)}` : ''}

Return ONLY JSON:
{"steps":[{"key":"inspect|criteria|patch|test|live_qa|finalize","title":"short actionable step","detail":"1 short concrete note"}]}`;
      const res = await Promise.race([
        ai.completeJson({
          task: 'PRODUCT_PLANNING',
          system: 'You create crisp, actionable engineering checklists grounded in the user request.',
          prompt,
          projectId: project?.id || null,
          validateJson: (v) => Array.isArray(v?.steps) && v.steps.length >= 3,
        }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('orchestrator_plan_timeout')), 8000)),
      ]);
      const rawSteps = (res?.json?.steps || [])
        .filter((s) => s && s.title)
        .slice(0, 8);
      if (rawSteps.length >= 3) {
        steps = rawSteps.map((s, idx) => ({
          id: `step-${idx + 1}`,
          order: idx + 1,
          key: normalizeStepKey(s.key || `step_${idx + 1}`),
          title: String(s.title).slice(0, 140),
          detail: String(s.detail || '').slice(0, 200),
          status: 'pending',
          updatedAt: nowIso(),
        }));
      }
    } catch {
      // Keep deterministic contextual steps when AI planning is unavailable or slow
    }
  }

  const plan = {
    id: `orch-${Date.now().toString(36)}`,
    kind: isUpgrade ? 'feature_upgrade' : 'bug_fix',
    jobId: jobId || null,
    projectId: project?.id || null,
    title: t(loc, isUpgrade ? 'orchestrator.plan_title_upgrade' : 'orchestrator.plan_title_bug'),
    goal: String(feedback || '').replace(/\s+/g, ' ').trim().slice(0, 260),
    language,
    locale: loc,
    status: 'running',
    steps,
    currentAction: { stepKey: steps[0]?.key || 'starting', phraseKey: 'starting', startedAt: Date.now() },
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  return recount(plan);
}

const STEP_KEY_ALIASES = Object.freeze({
  inspect: 'reproduce_inspect',
  reproduce: 'reproduce_inspect',
  criteria: 'acceptance_criteria',
  plan: 'acceptance_criteria',
  deterministic: 'deterministic_check',
  dare: 'deterministic_check',
  patch: 'apply_patch',
  fix: 'apply_patch',
  test: 'verify_checks',
  verify: 'verify_checks',
  checks: 'verify_checks',
  live_qa: 'live_browser_qa',
  browser_qa: 'live_browser_qa',
  qa: 'live_browser_qa',
  finalize: 'finalize_or_rollback',
  rollback: 'finalize_or_rollback',
});

function normalizeStepKey(rawKey) {
  const clean = String(rawKey || '').toLowerCase().replace(/[^a-z0-9_]/g, '_');
  return STEP_KEY_ALIASES[clean] || clean;
}

function findStep(plan, keyOrId) {
  if (!plan || !Array.isArray(plan.steps)) return null;
  const normalized = normalizeStepKey(keyOrId);
  return plan.steps.find((s) => s.key === keyOrId || s.id === keyOrId || normalizeStepKey(s.key) === normalized) || null;
}

/**
 * Marks the target step as 'running'. Never auto-marks earlier 'running' steps as 'done';
 * callers must explicitly invoke completeOrchestratorStep() when a step actually finishes.
 */
export function startOrchestratorStep(plan, keyOrId, detail = undefined) {
  if (!plan || !Array.isArray(plan.steps)) return plan;
  const target = findStep(plan, keyOrId);
  if (target) {
    target.status = 'running';
    if (detail !== undefined && detail !== null) target.detail = String(detail).slice(0, 260);
    target.updatedAt = nowIso();
    plan.activeStepKey = target.key;
    plan.currentAction = {
      stepKey: target.key,
      phraseKey: target.key,
      startedAt: Date.now(),
    };
  }
  return recount(plan);
}

export function completeOrchestratorStep(plan, keyOrId, detail = undefined, { verificationStatus = undefined } = {}) {
  if (!plan || !Array.isArray(plan.steps)) return plan;
  const target = findStep(plan, keyOrId);
  if (target) {
    const isHttpOnly = verificationStatus === 'VERIFIED_HTTP';
    target.status = isHttpOnly ? 'partial' : 'done';
    if (verificationStatus) target.verificationStatus = verificationStatus;
    if (detail !== undefined && detail !== null) target.detail = String(detail).slice(0, 260);
    target.updatedAt = nowIso();
    if (plan.activeStepKey === target.key) plan.activeStepKey = null;
  }
  return recount(plan);
}

export function partialOrchestratorStep(plan, keyOrId, detail = undefined, { verificationStatus = 'VERIFIED_HTTP' } = {}) {
  return completeOrchestratorStep(plan, keyOrId, detail, { verificationStatus });
}

export function failOrchestratorStep(plan, keyOrId, detail = undefined) {
  if (!plan || !Array.isArray(plan.steps)) return plan;
  const target = findStep(plan, keyOrId);
  if (target) {
    target.status = 'failed';
    if (detail !== undefined && detail !== null) target.detail = String(detail).slice(0, 260);
    target.updatedAt = nowIso();
    if (plan.activeStepKey === target.key) plan.activeStepKey = null;
    plan.currentAction = { stepKey: target.key, phraseKey: 'failed', startedAt: Date.now() };
  }
  return recount(plan);
}

export function skipOrchestratorStep(plan, keyOrId, detail = undefined) {
  if (!plan || !Array.isArray(plan.steps)) return plan;
  const target = findStep(plan, keyOrId);
  if (target) {
    target.status = 'skipped';
    if (detail !== undefined && detail !== null) target.detail = String(detail).slice(0, 260);
    target.updatedAt = nowIso();
    if (plan.activeStepKey === target.key) plan.activeStepKey = null;
  }
  return recount(plan);
}

export function finalizeOrchestratorPlan(plan, { outcome = 'DONE', verified = false, summary = '', verificationStatus = undefined } = {}) {
  if (!plan || !Array.isArray(plan.steps)) return plan;
  const loc = plan.locale || localeOf(plan.language);
  const normalizedOutcome = String(outcome || '').trim().toUpperCase();
  const hasFailedStep = plan.steps.some((s) => s.status === 'failed');
  const successfulOutcome = normalizedOutcome === 'DONE' || normalizedOutcome === 'APPLIED' || normalizedOutcome === 'NO_CHANGE';
  const ok = successfulOutcome && (verified === true || (normalizedOutcome === 'NO_CHANGE' && !hasFailedStep));
  const partialOutcome = normalizedOutcome === 'PARTIAL' || (verificationStatus === 'VERIFIED_HTTP' && !hasFailedStep && successfulOutcome);
  const finalStep = findStep(plan, 'finalize_or_rollback') || plan.steps[plan.steps.length - 1];
  for (const s of plan.steps) {
    if (s.status === 'running' && s !== finalStep) {
      s.status = ok ? 'done' : (partialOutcome ? 'partial' : 'failed');
      s.updatedAt = nowIso();
    } else if (s.status === 'pending' && s !== finalStep) {
      s.status = 'skipped';
      s.updatedAt = nowIso();
    }
  }
  if (finalStep) {
    finalStep.status = ok ? 'done' : (partialOutcome ? 'partial' : 'failed');
    const defaultSummary = ok
      ? t(loc, 'orchestrator.finalize_ok')
      : t(loc, 'orchestrator.finalize_unverified');
    const detail = ok || partialOutcome || !summary
      ? (summary || defaultSummary)
      : t(loc, 'orchestrator.finalize_unverified_prefix', { summary });
    finalStep.detail = String(detail).slice(0, 260);
    finalStep.updatedAt = nowIso();
  }
  plan.status = ok ? 'done' : (partialOutcome ? 'partial' : 'failed');
  plan.activeStepKey = null;
  plan.currentAction = {
    stepKey: finalStep?.key || 'finalize_or_rollback',
    phraseKey: (ok || partialOutcome) ? 'done' : 'failed',
    startedAt: Date.now(),
  };
  return recount(plan);
}

export function formatPlanChecklistText(plan) {
  if (!plan || !Array.isArray(plan.steps)) return '';
  const icon = (s) => (s === 'done' ? '✅' : s === 'partial' ? '◐' : s === 'failed' ? '⚠️' : s === 'running' ? '⏳' : s === 'skipped' ? '⏭️' : '☐');
  const lines = [`${plan.title || 'Plan'} (${plan.doneCount || 0}/${plan.steps.length})`];
  for (const s of plan.steps) {
    lines.push(`${icon(s.status)} ${s.order}. ${s.title}${s.detail ? ` — ${s.detail}` : ''}`);
  }
  return lines.join('\n');
}

export class AgentOrchestrator {
  constructor({ ai = null, projects = null } = {}) {
    this.ai = ai;
    this.projects = projects;
  }

  async generatePlan(opts = {}) {
    const plan = await createBugFixPlan({ ai: this.ai, ...opts });
    if (this.projects && opts.project) {
      await this.projects.saveMetadata(opts.project, 'orchestrator-plan.json', plan).catch(() => {});
    }
    return plan;
  }

  async start(project, plan, key, detail) {
    startOrchestratorStep(plan, key, detail);
    if (this.projects && project) await this.projects.saveMetadata(project, 'orchestrator-plan.json', plan).catch(() => {});
    return plan;
  }

  async complete(project, plan, key, detail, opts = {}) {
    completeOrchestratorStep(plan, key, detail, opts);
    if (this.projects && project) await this.projects.saveMetadata(project, 'orchestrator-plan.json', plan).catch(() => {});
    return plan;
  }

  async partial(project, plan, key, detail, opts = {}) {
    partialOrchestratorStep(plan, key, detail, opts);
    if (this.projects && project) await this.projects.saveMetadata(project, 'orchestrator-plan.json', plan).catch(() => {});
    return plan;
  }

  async fail(project, plan, key, detail) {
    failOrchestratorStep(plan, key, detail);
    if (this.projects && project) await this.projects.saveMetadata(project, 'orchestrator-plan.json', plan).catch(() => {});
    return plan;
  }

  async skip(project, plan, key, detail) {
    skipOrchestratorStep(plan, key, detail);
    if (this.projects && project) await this.projects.saveMetadata(project, 'orchestrator-plan.json', plan).catch(() => {});
    return plan;
  }

  async finalize(project, plan, opts) {
    finalizeOrchestratorPlan(plan, opts);
    if (this.projects && project) await this.projects.saveMetadata(project, 'orchestrator-plan.json', plan).catch(() => {});
    return plan;
  }
}

export default {
  AgentOrchestrator,
  STAGE_TO_STEP_KEY,
  mapStageToStepKey,
  inferCurrentAction,
  createBugFixPlan,
  startOrchestratorStep,
  completeOrchestratorStep,
  partialOrchestratorStep,
  failOrchestratorStep,
  skipOrchestratorStep,
  finalizeOrchestratorPlan,
  formatPlanChecklistText,
};

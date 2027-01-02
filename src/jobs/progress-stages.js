/**
 * Plain-Language 6-Stage Progress Mapper (Single Source of Truth).
 * Converts internal job stages, task plans, preview readiness, and runtime checks
 * into clear, non-technical progress data with ZERO fake timer percentages.
 *
 * Stages:
 *   1. understand — Understanding your request
 *   2. prepare    — Preparing the app
 *   3. ui         — Building the interface
 *   4. features   — Building features
 *   5. verify     — Testing the app
 *   6. done       — Complete or needs attention
 */

export const PLAIN_STAGES = Object.freeze([
  { id: 'understand', index: 1, key: 'progress.stage.understand', en: 'Understanding your request', vi: 'Đang hiểu yêu cầu' },
  { id: 'prepare', index: 2, key: 'progress.stage.prepare', en: 'Preparing the app', vi: 'Đang chuẩn bị ứng dụng' },
  { id: 'ui', index: 3, key: 'progress.stage.ui', en: 'Building the interface', vi: 'Đang xây dựng giao diện' },
  { id: 'features', index: 4, key: 'progress.stage.features', en: 'Building features', vi: 'Đang xây dựng chức năng' },
  { id: 'verify', index: 5, key: 'progress.stage.verify', en: 'Testing the app', vi: 'Đang kiểm tra ứng dụng' },
  { id: 'done', index: 6, key: 'progress.stage.done', en: 'Complete', vi: 'Đã hoàn thành' },
]);

const STAGE_RULES = [
  { id: 'done', re: /^(done|complete|completed|ready|succeeded|success|failed|error|cancelled|canceled|waiting_approval|blocked|paused)$/i },
  { id: 'verify', re: /test|verify|qa|playwright|browser|preview|health|check|smoke|audit|runtime|accept|lint|syntax|security|gate/i },
  { id: 'ui', re: /\bui\b|design|theme|layout|style|css|html|frontend|component|visual|page|screen|redesign/i },
  { id: 'features', re: /code|build|agent|edit|patch|implement|backend|api|db|database|server|crud|feature|fix|repair|upgrade|improve|write/i },
  { id: 'prepare', re: /template|scaffold|init|setup|prepare|install|dependency|clone|snapshot|workspace|context|intel|map/i },
  { id: 'understand', re: /plan|intake|analy|idea|spec|brief|req|classify|understand|coord|route|queued|pending/i },
];

export function mapStageToPlainId(rawStage = '', status = '') {
  const s = String(status || '').trim().toLowerCase();
  const r = String(rawStage || '').trim().toLowerCase();
  if (['succeeded', 'success', 'completed', 'done', 'ready', 'failed', 'error', 'cancelled', 'canceled', 'blocked', 'waiting_approval'].includes(s)) {
    return 'done';
  }
  for (const rule of STAGE_RULES) {
    if (rule.re.test(r)) return rule.id;
  }
  return r ? 'features' : 'understand';
}

/**
 * Compute real percentage strictly from actual completed/total tasks or verified stage completion.
 * Returns null if no real basis exists (never fabricates timer-based progress).
 */
export function computeRealPercent({ completedTasks = 0, totalTasks = 0, stageId = 'understand', status = '' } = {}) {
  const s = String(status || '').trim().toLowerCase();
  if (['succeeded', 'success', 'completed', 'done', 'ready'].includes(s)) return 100;
  if (totalTasks > 0) {
    return Math.max(0, Math.min(100, Math.round((Math.max(0, completedTasks) / totalTasks) * 100)));
  }
  // If we have an explicit verified stage transition but no task breakdown, return milestone only.
  const idx = PLAIN_STAGES.findIndex((st) => st.id === stageId);
  if (idx < 0) return null;
  if (stageId === 'done') return ['failed', 'error', 'cancelled', 'canceled', 'blocked'].includes(s) ? null : 100;
  return null;
}

export function buildPlainProgress({
  stage = '',
  status = '',
  plan = null,
  events = [],
  previewReady = null,
  productCheck = null,
  aiMetrics = null,
  error = '',
  lang = 'vi',
} = {}) {
  const stLower = String(status || '').trim().toLowerCase();
  const isVi = String(lang || '').toLowerCase().startsWith('vi');
  const stageId = mapStageToPlainId(stage, status);
  const stageMeta = PLAIN_STAGES.find((s) => s.id === stageId) || PLAIN_STAGES[0];

  const tasks = Array.isArray(plan?.tasks)
    ? plan.tasks
    : (Array.isArray(plan?.steps) ? plan.steps : []);
  const featuresDone = [];
  const featuresActive = [];
  const featuresMissing = [];

  for (const t of tasks) {
    const label = String(t?.title || t?.name || t?.label || t?.description || '').trim().slice(0, 90);
    if (!label) continue;
    const ts = String(t?.status || '').trim().toLowerCase();
    if (['done', 'completed', 'passed', 'succeeded', 'success', 'verified'].includes(ts)) {
      featuresDone.push(label);
    } else if (['running', 'in_progress', 'active', 'working'].includes(ts)) {
      featuresActive.push(label);
    } else {
      featuresMissing.push(label);
    }
  }

  const totalTasks = tasks.length;
  const completedTasks = featuresDone.length;
  const percent = computeRealPercent({ completedTasks, totalTasks, stageId, status });
  const failed = ['failed', 'error', 'blocked'].includes(stLower);
  const cancelled = ['cancelled', 'canceled'].includes(stLower);
  const complete = ['succeeded', 'success', 'completed', 'done', 'ready', 'waiting_approval'].includes(stLower);

  const stageLabel = stageId === 'done'
    ? (failed
      ? (isVi ? 'Cần xử lý lỗi' : 'Needs attention')
      : (cancelled
        ? (isVi ? 'Đã tạm dừng / hủy' : 'Stopped')
        : (isVi ? 'Đã hoàn thành' : 'Complete')))
    : (isVi ? stageMeta.vi : stageMeta.en);

  let effectiveStageIndex = stageMeta.index;
  if ((failed || cancelled) && stageId === 'done') {
    const evs = Array.isArray(events) ? events : [];
    let inferred = null;
    for (let i = evs.length - 1; i >= 0; i -= 1) {
      const es = String(evs[i]?.stage || '').trim().toLowerCase();
      if (!es || ['queued', 'done', 'failed', 'error', 'cancelled', 'canceled'].includes(es)) continue;
      inferred = mapStageToPlainId(es, 'running');
      break;
    }
    if (inferred && inferred !== 'done') {
      const meta = PLAIN_STAGES.find((x) => x.id === inferred);
      if (meta) effectiveStageIndex = meta.index;
    } else {
      effectiveStageIndex = 1;
    }
  }

  const recentErr = error || (() => {
    const evs = Array.isArray(events) ? events : [];
    for (let i = evs.length - 1; i >= 0; i -= 1) {
      if (String(evs[i]?.status || '').toLowerCase() === 'failed' && evs[i]?.message) {
        return String(evs[i].message).slice(0, 220);
      }
    }
    return '';
  })();

  const testStatus = productCheck?.verdict
    || (stageId === 'verify' ? 'RUNNING' : (complete && previewReady === true ? 'UNVERIFIED' : 'PENDING'));

  return {
    schemaVersion: 1,
    stageId,
    stageIndex: stageMeta.index,
    stageCount: PLAIN_STAGES.length,
    stageKey: stageMeta.key,
    stageLabel,
    percent,
    hasRealPercent: percent !== null,
    complete,
    failed,
    cancelled,
    completedTasks,
    totalTasks,
    featuresDone: featuresDone.slice(0, 12),
    featuresActive: featuresActive.slice(0, 4),
    featuresMissing: featuresMissing.slice(0, 12),
    previewReady: typeof previewReady === 'boolean' ? previewReady : null,
    testStatus,
    zeroAiRuntime: typeof productCheck?.zeroAiRuntimeCost === 'boolean' ? productCheck.zeroAiRuntimeCost : null,
    attentionMessage: failed ? (recentErr || (isVi ? 'Có bước gặp lỗi, hãy mở chi tiết để kiểm tra.' : 'A step failed. Open details to review.')) : '',
    stages: PLAIN_STAGES.map((s) => ({
      id: s.id,
      index: s.index,
      label: isVi ? s.vi : s.en,
      state: complete
        ? 'done'
        : (failed
          ? (s.index < effectiveStageIndex ? 'done' : (s.index === effectiveStageIndex ? 'failed' : 'pending'))
          : (cancelled
            ? (s.index < effectiveStageIndex ? 'done' : 'pending')
            : (s.index < stageMeta.index ? 'done' : (s.index === stageMeta.index ? 'active' : 'pending')))),
    })),
    technical: aiMetrics ? {
      aiCalls: Number(aiMetrics.aiCalls || 0),
      tokens: Number(aiMetrics.tokens || 0),
      provider: aiMetrics.provider || null,
      model: aiMetrics.model || null,
      stickyHits: Number(aiMetrics.stickyHits || 0),
      readCacheHits: Number(aiMetrics.readCacheHits || 0),
      readCacheSavedBytes: Number(aiMetrics.readCacheSavedBytes || 0),
      productCheckAiCalls: Number(productCheck?.aiCallsUsed || 0),
      durationMs: Number(aiMetrics.durationMs || 0),
    } : null,
  };
}

export default {
  PLAIN_STAGES,
  mapStageToPlainId,
  computeRealPercent,
  buildPlainProgress,
};

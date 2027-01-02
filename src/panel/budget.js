/**
 * Safety Budget & Loop Guardrails for Panel Missions.
 * Panel cannot increase its own budget limits once a Mission is created.
 */
import { fingerprint } from '../agent/attempt-ledger.js';
import { computeAdaptiveBudget } from '../agent/budget-planner.js';

export { computeAdaptiveBudget };

export const DEFAULT_BUDGET = Object.freeze({
  maxAttemptsPerTask: 2,
  maxReplans: 3,
  maxTasks: 200,
  maxMinutes: 60,
  maxAiCalls: 80,
  maxTokens: 500_000,
});

export function normalizeBudget(raw = {}) {
  const b = { ...DEFAULT_BUDGET, ...(raw && typeof raw === 'object' ? raw : {}) };
  return {
    maxAttemptsPerTask: clampInt(b.maxAttemptsPerTask, 1, 5, DEFAULT_BUDGET.maxAttemptsPerTask),
    maxReplans: clampInt(b.maxReplans, 0, 6, DEFAULT_BUDGET.maxReplans),
    maxTasks: clampInt(b.maxTasks, 1, 200, DEFAULT_BUDGET.maxTasks),
    maxMinutes: clampInt(b.maxMinutes, 1, 240, DEFAULT_BUDGET.maxMinutes),
    maxAiCalls: clampInt(b.maxAiCalls, 2, 200, DEFAULT_BUDGET.maxAiCalls),
    maxTokens: clampInt(b.maxTokens, 20_000, 2_000_000, DEFAULT_BUDGET.maxTokens),
  };
}

export function checkMissionBudget(mission) {
  const budget = normalizeBudget(mission?.budget);
  const usage = {
    aiCalls: Number(mission?.usage?.aiCalls || 0),
    tokens: Number(mission?.usage?.tokens || 0),
    totalTokens: Number(mission?.usage?.totalTokens ?? mission?.usage?.tokens ?? 0),
    reservedTokens: Number(mission?.usage?.reservedTokens || 0),
    latencyMs: Number(mission?.usage?.latencyMs || 0),
    replans: Number(mission?.usage?.replans || 0),
    startedAt: mission?.usage?.startedAt || mission?.createdAt || null,
    fingerprints: Array.isArray(mission?.usage?.fingerprints) ? mission.usage.fingerprints : [],
  };

  if (usage.aiCalls >= budget.maxAiCalls) {
    return {
      ok: false,
      code: 'BUDGET_AI_CALLS',
      reason: `AI call budget reached (${usage.aiCalls}/${budget.maxAiCalls}).`,
    };
  }
  const budgetedTokens = Math.max(usage.tokens, usage.totalTokens) + usage.reservedTokens;
  if (budget.maxTokens > 0 && budgetedTokens >= budget.maxTokens) {
    return {
      ok: false,
      code: 'BUDGET_TOKENS',
      reason: `AI token budget reached (internal token-enforcement count: ${budgetedTokens}/${budget.maxTokens}; ${usage.reservedTokens} reserved; not provider billing).`,
    };
  }
  if (usage.replans > budget.maxReplans) {
    return {
      ok: false,
      code: 'BUDGET_REPLANS',
      reason: `Replan limit reached (${usage.replans}/${budget.maxReplans}).`,
    };
  }
  if (usage.startedAt) {
    const elapsedMin = (Date.now() - Date.parse(usage.startedAt)) / 60000;
    if (Number.isFinite(elapsedMin) && elapsedMin >= budget.maxMinutes) {
      return {
        ok: false,
        code: 'BUDGET_TIME',
        reason: `Mission time limit reached (${Math.round(elapsedMin)}/${budget.maxMinutes} min).`,
      };
    }
  }
  return { ok: true, budget, usage };
}

/**
 * Strip volatile tokens (ports, durations, timestamps, ids, temp paths, counters) so that the SAME failure
 * produces the SAME fingerprint across attempts. Without this, `EADDRINUSE :::3007` vs `:::3014` looked
 * "new" every time and loop detection never fired.
 */
export function normalizeErrorText(text = '') {
  return String(text)
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<ts>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/(?:\/tmp|\/var\/folders|[A-Z]:\\Users)[^\s'")]*/g, '<tmp>')
    .replace(/\b(?:att|job|j|task)_[A-Za-z0-9_-]+\b/g, '<id>')
    .replace(/\d+(?:\.\d+)?\s?(?:ms|s|sec|seconds|MB|KB)\b/gi, '<n>')
    .replace(/:\d{2,5}\b/g, ':<n>')
    .replace(/\b\d+\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim();
}

export function computeFailureFingerprint({ taskId = '', goal = '', errors = [], filesChanged = [] } = {}) {
  const errStr = normalizeErrorText((Array.isArray(errors) ? errors : [errors])
    .map((e) => (typeof e === 'string' ? e : `${e?.code || ''}:${e?.message || ''}`))
    .join('|'))
    .slice(0, 1200);
  return fingerprint({
    prompt: `${taskId}:${String(goal || '').slice(0, 300)}`,
    patch: (filesChanged || []).join(','),
    failure: errStr,
  });
}

/** Stable incident identity across replans, where task IDs and titles commonly change. */
export function computeFailureIncidentKey({ errors = [] } = {}) {
  const errStr = normalizeErrorText((Array.isArray(errors) ? errors : [errors])
    .map((e) => (typeof e === 'string' ? e : `${e?.code || ''}:${e?.message || ''}`))
    .join('|'))
    .slice(0, 1200);
  // Changed filenames belong to the evidence epoch, not incident identity; fixes often touch
  // different files while the same runtime error persists.
  return fingerprint({ prompt: 'panel-failure-incident-v1', failure: errStr });
}

export function computeFailureEvidenceKey({ evidence = null, sourceHash = '' } = {}) {
  return fingerprint({
    prompt: 'panel-failure-evidence-v1',
    sourceHash,
    failure: typeof evidence === 'string' ? evidence : JSON.stringify(evidence || {}),
  });
}

/** Record one failed run in bounded mission metadata and return its current evidence epoch. */
export function recordFailureOccurrence(usage = {}, { failureKey, evidenceKey, layer = 'UNKNOWN', summary = '' } = {}) {
  const incidents = Array.isArray(usage.failureIncidents) ? [...usage.failureIncidents] : [];
  let incident = incidents.find((entry) => entry?.key === failureKey);
  if (!incident) {
    incident = { key: failureKey, epochs: [] };
    incidents.push(incident);
  }
  const epochs = Array.isArray(incident.epochs) ? [...incident.epochs] : [];
  let epoch = epochs.find((entry) => entry?.evidenceKey === evidenceKey);
  if (!epoch) {
    epoch = { evidenceKey, occurrences: 0, analysisStatus: 'pending' };
    epochs.push(epoch);
  }
  epoch = {
    ...epoch,
    occurrences: Number(epoch.occurrences || 0) + 1,
    layer: String(layer || 'UNKNOWN').slice(0, 60),
    summary: String(summary || '').slice(0, 500),
    updatedAt: new Date().toISOString(),
  };
  const nextEpochs = [...epochs.filter((entry) => entry !== epoch && entry?.evidenceKey !== evidenceKey), epoch].slice(-6);
  const nextIncident = { ...incident, epochs: nextEpochs };
  const nextIncidents = [...incidents.filter((entry) => entry !== incident && entry?.key !== failureKey), nextIncident].slice(-20);
  return { incidents: nextIncidents, incident: nextIncident, epoch };
}

export function checkTaskAttemptAllowed(mission, task, nextFingerprint = '') {
  const budget = normalizeBudget(mission?.budget);
  const attempts = Number(task?.attempts || 0);
  if (attempts >= budget.maxAttemptsPerTask) {
    return {
      ok: false,
      code: 'TASK_ATTEMPTS_EXCEEDED',
      reason: `Task reached max attempts (${attempts}/${budget.maxAttemptsPerTask}).`,
    };
  }
  const seen = Array.isArray(mission?.usage?.fingerprints) ? mission.usage.fingerprints : [];
  if (nextFingerprint && seen.includes(nextFingerprint)) {
    return {
      ok: false,
      code: 'LOOP_DETECTED',
      reason: 'Identical error/patch fingerprint repeated — refusing identical retry.',
      fingerprint: nextFingerprint,
    };
  }
  return { ok: true };
}

export function budgetForPlan(tasks = [], brief = {}, rawOverride = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  const base = normalizeBudget(rawOverride);
  const taskCount = Math.max(1, list.length);
  const minSum = list.reduce((sum, t) => sum + Math.max(1, Number(t?.estimate?.minutes || 4)), 0);
  const hasHighRisk = list.some((t) => t?.risk === 'high' || /high/i.test(String(t?.estimate?.complexity || '')));
  const maxAttemptsPerTask = rawOverride?.maxAttemptsPerTask ?? (hasHighRisk ? 2 : base.maxAttemptsPerTask);
  const maxTasks = Math.max(base.maxTasks, Math.min(200, taskCount + 4));
  const estimatedAiCalls = Math.min(200, Math.max(4, taskCount * 4 + 2));
  const maxAiCalls = Math.max(base.maxAiCalls, Math.min(200, estimatedAiCalls + 16));
  const maxMinutes = Math.max(base.maxMinutes, Math.min(240, Math.max(20, minSum * 2)));
  return {
    ...base,
    maxAttemptsPerTask,
    maxTasks,
    maxAiCalls,
    maxMinutes,
    estimatedMinutes: minSum,
    estimatedAiCalls,
    estimatedCostBand: estimatedAiCalls <= 16 ? 'low' : estimatedAiCalls <= 40 ? 'medium' : 'high',
    briefSizeChars: JSON.stringify(brief || {}).length,
  };
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export default {
  DEFAULT_BUDGET,
  normalizeBudget,
  budgetForPlan,
  checkMissionBudget,
  checkTaskAttemptAllowed,
  computeFailureFingerprint,
  computeFailureIncidentKey,
  computeFailureEvidenceKey,
  recordFailureOccurrence,
};

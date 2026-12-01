/**
 * Safety Budget & Loop Guardrails for Panel Missions.
 * Panel cannot increase its own budget limits once a Mission is created.
 */
import { fingerprint } from '../agent/attempt-ledger.js';

export const DEFAULT_BUDGET = Object.freeze({
  maxAttemptsPerTask: 2,
  maxReplans: 3,
  maxTasks: 12,
  maxMinutes: 30,
  maxAiCalls: 40,
});

export function normalizeBudget(raw = {}) {
  const b = { ...DEFAULT_BUDGET, ...(raw && typeof raw === 'object' ? raw : {}) };
  return {
    maxAttemptsPerTask: clampInt(b.maxAttemptsPerTask, 1, 5, DEFAULT_BUDGET.maxAttemptsPerTask),
    maxReplans: clampInt(b.maxReplans, 0, 6, DEFAULT_BUDGET.maxReplans),
    maxTasks: clampInt(b.maxTasks, 1, 24, DEFAULT_BUDGET.maxTasks),
    maxMinutes: clampInt(b.maxMinutes, 1, 180, DEFAULT_BUDGET.maxMinutes),
    maxAiCalls: clampInt(b.maxAiCalls, 2, 120, DEFAULT_BUDGET.maxAiCalls),
  };
}

export function checkMissionBudget(mission) {
  const budget = normalizeBudget(mission?.budget);
  const usage = {
    aiCalls: Number(mission?.usage?.aiCalls || 0),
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

export function computeFailureFingerprint({ taskId = '', goal = '', errors = [], filesChanged = [] } = {}) {
  const errStr = (Array.isArray(errors) ? errors : [errors])
    .map((e) => (typeof e === 'string' ? e : `${e?.code || ''}:${e?.message || ''}`))
    .join('|')
    .slice(0, 1200);
  return fingerprint({
    prompt: `${taskId}:${String(goal || '').slice(0, 300)}`,
    patch: (filesChanged || []).join(','),
    failure: errStr,
  });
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

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export default {
  DEFAULT_BUDGET,
  normalizeBudget,
  checkMissionBudget,
  checkTaskAttemptAllowed,
  computeFailureFingerprint,
};

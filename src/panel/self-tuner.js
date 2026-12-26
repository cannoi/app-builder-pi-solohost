/**
 * Autonomous Builder Self-Tuning & Log-Audit Engine.
 * Uses config.dataDir (DATA_DIR) instead of process.cwd()/data and respects SELF_TUNING=shadow|on|off.
 */
import path from 'node:path';
import { getSelfTuningMode, safeReadJsonSync, atomicWriteJson, selfTuneDir } from '../selftune/mode.js';
import { appendAuditEvent } from '../selftune/ledger.js';
import { computeSelfAuditMetrics } from '../selftune/metrics.js';
import { getActiveRules, recordRuleObservation } from '../selftune/rules.js';

const SAFE_CORE_ROUTES = new Set(['products', 'items', 'menu', 'menus', 'tasks', 'todos', 'notes', 'users', 'posts', 'categories']);

function resolveStorePath(customPath = null, dataDir = null) {
  if (customPath) return customPath;
  return path.join(selfTuneDir(dataDir), 'builder-self-tuning.json');
}

function defaultState() {
  return {
    version: 2,
    updatedAt: null,
    stats: {
      totalAudits: 0,
      hallucinationsGuarded: 0,
      loopsPrevented: 0,
      falsePositivesLearned: 0,
    },
    excludedRoundTripRoutes: [],
    bottlenecks: [],
  };
}

export function loadSelfTuningStateSync(storePath = null, dataDir = null) {
  const parsed = safeReadJsonSync(resolveStorePath(storePath, dataDir), null);
  if (!parsed || typeof parsed !== 'object') return defaultState();
  return {
    ...defaultState(),
    ...parsed,
    stats: { ...defaultState().stats, ...(parsed.stats || {}) },
    excludedRoundTripRoutes: Array.isArray(parsed.excludedRoundTripRoutes) ? parsed.excludedRoundTripRoutes : [],
    bottlenecks: Array.isArray(parsed.bottlenecks) ? parsed.bottlenecks : [],
  };
}

export async function saveSelfTuningState(state, storePath = null, dataDir = null) {
  const target = resolveStorePath(storePath, dataDir);
  const next = {
    ...state,
    updatedAt: new Date().toISOString(),
    excludedRoundTripRoutes: (state.excludedRoundTripRoutes || []).slice(-60),
    bottlenecks: (state.bottlenecks || []).slice(-100),
  };
  await atomicWriteJson(target, next);
  return next;
}

export function getLearnedExcludedRoutes(storePath = null, dataDir = null) {
  if (getSelfTuningMode() !== 'on' && !storePath) return new Set();
  const state = loadSelfTuningStateSync(storePath, dataDir);
  const activeRuleRoutes = !storePath
    ? getActiveRules(dataDir)
        .filter((r) => r.kind === 'roundtrip_exclusion')
        .map((r) => String(r.action?.excludeRoute || '').toLowerCase())
    : [];
  return new Set(
    [...(state.excludedRoundTripRoutes || []), ...activeRuleRoutes]
      .map((r) => String(r || '').trim().toLowerCase())
      .filter((r) => r && !SAFE_CORE_ROUTES.has(r)),
  );
}

export function guardDiagnosisAgainstHallucination(hint = '', errors = []) {
  const hintStr = String(hint || '').trim();
  const errList = Array.isArray(errors) ? errors : [];
  const primaryErr = errList.find((e) => e?.code && e.code !== 'NO_CODE_CHANGE' && e.code !== 'MONITORED_BUILDER_ERROR') || errList[0];
  const errText = String(primaryErr?.message || primaryErr || '');
  const errRouteMatch = errText.match(/\b(GET|POST|PUT|DELETE|PATCH)\s+(\/api\/[A-Za-z0-9_/-]+)/i);
  if (!errRouteMatch) return { hint: hintStr, guarded: false };

  const actualMethod = errRouteMatch[1].toUpperCase();
  const actualRoute = errRouteMatch[2];
  const hintRoutes = [...hintStr.matchAll(/\/api\/[A-Za-z0-9_/-]+/gi)].map((m) => m[0].toLowerCase());

  const normRoute = (r) => String(r || '').toLowerCase().replace(/\/+$/, '');
  const actualNorm = normRoute(actualRoute);
  // '/api/products/:id' is the same resource as '/api/products' (the char class above drops ':id')
  const relatesToActual = hintRoutes.some((r) => { const n = normRoute(r); return n === actualNorm || n.startsWith(`${actualNorm}/`) || actualNorm.startsWith(`${n}/`); });
  if (hintRoutes.length > 0 && !relatesToActual) {
    const guardPrefix = `[SELF-TUNER GUARD] The actual failing endpoint is ${actualMethod} ${actualRoute} (do NOT waste edits on unrelated routes like ${hintRoutes[0]}). `;
    return {
      hint: `${guardPrefix}${hintStr}`.slice(0, 1400),
      guarded: true,
      actualTarget: `${actualMethod} ${actualRoute}`,
      hallucinatedTarget: hintRoutes[0],
    };
  }
  return { hint: hintStr, guarded: false };
}

export async function recordBuilderFrictionAndAutoTune({
  errors = [],
  checks = [],
  hint = '',
  missionId = null,
  taskId = null,
  projectId = null,
  safeExit = false,
  hallucinationGuarded = false,
  storePath = null,
  dataDir = null,
} = {}) {
  const mode = getSelfTuningMode();
  if (mode === 'off') return defaultState();

  const state = loadSelfTuningStateSync(storePath, dataDir);
  state.stats.totalAudits += 1;
  if (hallucinationGuarded) state.stats.hallucinationsGuarded += 1;
  if (safeExit) state.stats.loopsPrevented += 1;

  const checkList = Array.isArray(checks) ? checks : [];
  const errList = Array.isArray(errors) ? errors : [];
  const uiPassed = checkList.some((c) => c && (c.name === 'browser_qa' || c.name === 'ui_not_skeleton') && c.pass === true);
  const now = new Date().toISOString();

  for (const err of errList) {
    const code = String(err?.code || 'ERROR');
    const msg = String(err?.message || err || '');

    await appendAuditEvent({
      source: 'self-tuner',
      stage: 'verify',
      code,
      message: msg,
      missionId,
      taskId,
      projectId,
    }, { dataDir }).catch(() => {});

    if (code === 'API_ROUNDTRIP_FAILED' && uiPassed) {
      const m = msg.match(/\bPOST\s+\/api\/([A-Za-z0-9_-]+)\s+returned\s+(404|405)\b/i);
      if (m) {
        const colName = m[1].toLowerCase();
        if (!SAFE_CORE_ROUTES.has(colName)) {
          await recordRuleObservation({
            id: `excl-route-${colName}`,
            kind: 'roundtrip_exclusion',
            condition: { route: colName, status: Number(m[2]) },
            action: { excludeRoute: colName },
            missionId,
            projectId,
            ok: true,
            helped: true,
            dataDir,
          }).catch(() => {});

          if ((mode === 'on' || storePath) && !state.excludedRoundTripRoutes.includes(colName)) {
            state.excludedRoundTripRoutes.push(colName);
            state.stats.falsePositivesLearned += 1;
            state.bottlenecks.push({
              at: now,
              kind: 'AUTO_LEARNED_NON_CRUD_ROUTE',
              route: `/api/${colName}`,
              missionId,
              taskId,
              action: `Added "${colName}" to learned non-CRUD exclusion list.`,
            });
          } else if (mode === 'shadow') {
            state.bottlenecks.push({
              at: now,
              kind: 'SHADOW_WOULD_EXCLUDE_ROUTE',
              route: `/api/${colName}`,
              missionId,
              taskId,
              action: `[shadow] Would exclude "/api/${colName}" after 3+ independent confirmations.`,
            });
          }
        }
      }
    }

    if (code === 'NO_CODE_CHANGE') {
      state.bottlenecks.push({
        at: now,
        kind: 'BUILDER_NO_CODE_CHANGE',
        missionId,
        taskId,
        detail: msg.slice(0, 180),
      });
    }
  }

  if (hallucinationGuarded) {
    state.bottlenecks.push({
      at: now,
      kind: 'HALLUCINATED_ROUTE_GUARDED',
      missionId,
      taskId,
      detail: String(hint || '').slice(0, 180),
    });
  }

  if (safeExit) {
    state.bottlenecks.push({
      at: now,
      kind: 'SAFE_EXIT_TRIGGERED',
      missionId,
      taskId,
      detail: errList.map((e) => `${e?.code || 'ERR'}: ${String(e?.message || e).slice(0, 80)}`).join(' | ').slice(0, 220),
    });
  }

  return saveSelfTuningState(state, storePath, dataDir);
}

export function getSelfAuditReport(storePath = null, dataDir = null) {
  const state = loadSelfTuningStateSync(storePath, dataDir);
  const countsByKind = {};
  for (const b of state.bottlenecks || []) {
    countsByKind[b.kind] = (countsByKind[b.kind] || 0) + 1;
  }
  return {
    ok: true,
    mode: getSelfTuningMode(),
    updatedAt: state.updatedAt,
    stats: state.stats,
    learnedExcludedRoutes: state.excludedRoundTripRoutes,
    bottleneckCounts: countsByKind,
    recentBottlenecks: (state.bottlenecks || []).slice(-15).reverse(),
  };
}

export { computeSelfAuditMetrics };

export default {
  loadSelfTuningStateSync,
  saveSelfTuningState,
  getLearnedExcludedRoutes,
  guardDiagnosisAgainstHallucination,
  recordBuilderFrictionAndAutoTune,
  getSelfAuditReport,
  computeSelfAuditMetrics,
};

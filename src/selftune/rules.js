/**
 * M4: Safe Rule Learning & Lifecycle ({dataDir}/self-tuning/rules.json).
 * Enforces strict safety gates so core quality/security checks can NEVER be weakened.
 */
import path from 'node:path';
import { redactDeep } from '../panel/redact.js';
import { atomicWriteJson, getSelfTuningMode, safeReadJsonSync, selfTuneDir } from './mode.js';

const ALLOWED_RULE_KINDS = new Set([
  'timeout_threshold',
  'ladder_order',
  'context_width',
  'roundtrip_exclusion',
  'verifier_strategy',
]);

const CORE_CRUD_ROUTES = new Set([
  'products', 'items', 'menu', 'menus', 'tasks', 'todos', 'notes', 'users', 'posts', 'categories',
]);

const FORBIDDEN_ACTION_RE = /disable[_-]?security|skip[_-]?security|weaken|bypass[_-]?(?:boot|persistence|crud|gate)|modify[_-]?product[_-]?code|ignore[_-]?js[_-]?error/i;

function rulesFilePath(dataDir = null) {
  return path.join(selfTuneDir(dataDir), 'rules.json');
}

export function validateRuleSafety(rule = {}) {
  const kind = String(rule.kind || '').trim();
  if (!ALLOWED_RULE_KINDS.has(kind)) {
    return { safe: false, reason: `Rule kind "${kind}" is not in the allowed learning set.` };
  }
  const actionStr = typeof rule.action === 'string' ? rule.action : JSON.stringify(rule.action || '');
  const condStr = typeof rule.condition === 'string' ? rule.condition : JSON.stringify(rule.condition || '');
  if (FORBIDDEN_ACTION_RE.test(`${actionStr} ${condStr}`)) {
    return { safe: false, reason: 'Rule attempts to weaken core quality or security gates.' };
  }
  if (kind === 'roundtrip_exclusion') {
    const route = String(rule.action?.excludeRoute || rule.condition?.route || '').replace(/^\/?api\//i, '').toLowerCase().trim();
    if (!route || CORE_CRUD_ROUTES.has(route)) {
      return { safe: false, reason: `Core CRUD route "${route}" cannot be excluded.` };
    }
  }
  return { safe: true };
}

export function loadRulesStoreSync(dataDir = null) {
  const parsed = safeReadJsonSync(rulesFilePath(dataDir), null);
  if (!parsed || !Array.isArray(parsed.rules)) {
    return { version: 1, updatedAt: null, rules: [] };
  }
  return parsed;
}

export async function saveRulesStore(store, dataDir = null) {
  const next = {
    version: 1,
    updatedAt: new Date().toISOString(),
    rules: (store.rules || []).slice(-100),
  };
  await atomicWriteJson(rulesFilePath(dataDir), redactDeep(next));
  return next;
}

export function evaluateRuleLifecycle(rule, nowMs = Date.now()) {
  const next = { ...rule };
  const lastUsedMs = Date.parse(next.lastUsedAt || next.createdAt || 0);
  const daysUnused = Number.isFinite(lastUsedMs) ? (nowMs - lastUsedMs) / (86400 * 1000) : 0;

  if (Number(next.hurt || 0) > Number(next.helped || 0) || daysUnused > 30) {
    next.status = 'retired';
    return next;
  }

  const evidence = Array.isArray(next.evidence) ? next.evidence : [];
  const distinctContexts = new Set(evidence.map((e) => e.projectId || e.missionId).filter(Boolean));
  const confirmations = evidence.filter((e) => e.ok !== false).length;
  const contradictions = Number(next.hurt || 0);

  if (next.status === 'candidate' && Number(next.hits || 0) >= 3) {
    next.status = 'shadow';
  }
  if (next.status === 'shadow' && confirmations >= 3 && distinctContexts.size >= 2 && contradictions === 0) {
    next.status = 'active';
  }
  return next;
}

export async function recordRuleObservation({
  id,
  kind,
  scope = 'global',
  condition,
  action,
  missionId = null,
  projectId = null,
  ok = true,
  helped = false,
  hurt = false,
  dataDir = null,
} = {}) {
  const safety = validateRuleSafety({ kind, condition, action });
  if (!safety.safe) return { accepted: false, reason: safety.reason };

  const store = loadRulesStoreSync(dataDir);
  const now = new Date().toISOString();
  let rule = store.rules.find((r) => r.id === id);
  if (!rule) {
    rule = {
      id,
      kind,
      scope,
      condition,
      action,
      evidence: [],
      createdAt: now,
      lastUsedAt: now,
      hits: 0,
      helped: 0,
      hurt: 0,
      status: 'candidate',
    };
    store.rules.push(rule);
  }
  rule.hits += 1;
  rule.lastUsedAt = now;
  if (helped) rule.helped += 1;
  if (hurt) rule.hurt += 1;
  if (missionId || projectId) {
    rule.evidence.push({ at: now, missionId, projectId, ok });
    rule.evidence = rule.evidence.slice(-20);
  }
  const updated = evaluateRuleLifecycle(rule);
  Object.assign(rule, updated);
  await saveRulesStore(store, dataDir);
  return { accepted: true, rule };
}

export function getActiveRules(dataDir = null) {
  if (getSelfTuningMode() !== 'on') return [];
  const store = loadRulesStoreSync(dataDir);
  return store.rules.filter((r) => r.status === 'active' && validateRuleSafety(r).safe);
}

export function listRules(dataDir = null) {
  return loadRulesStoreSync(dataDir).rules;
}

export async function toggleRule(id, enabled, dataDir = null) {
  const store = loadRulesStoreSync(dataDir);
  const rule = store.rules.find((r) => r.id === id);
  if (!rule) return null;
  if (enabled) {
    const safety = validateRuleSafety(rule);
    if (!safety.safe) return { error: safety.reason };
    rule.status = 'active';
  } else {
    rule.status = 'retired';
  }
  await saveRulesStore(store, dataDir);
  return rule;
}

export async function deleteRule(id, dataDir = null) {
  const store = loadRulesStoreSync(dataDir);
  const before = store.rules.length;
  store.rules = store.rules.filter((r) => r.id !== id);
  if (store.rules.length === before) return false;
  await saveRulesStore(store, dataDir);
  return true;
}

export default {
  validateRuleSafety,
  loadRulesStoreSync,
  saveRulesStore,
  evaluateRuleLifecycle,
  recordRuleObservation,
  getActiveRules,
  listRules,
  toggleRule,
  deleteRule,
};

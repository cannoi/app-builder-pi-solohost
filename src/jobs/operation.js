/**
 * Thin operation-state contract shared by Create/Improve/Repair/Upgrade/Publish.
 * Does not replace JobQueue — persists resumable metadata beside jobs.
 */
import { uuid } from '../utils/ids.js';
import { sha256 } from '../utils/hash.js';
import { t } from '../i18n/index.js';
import { localeFromLanguage } from '../ai/language.js';

export const TERMINAL = Object.freeze({
  DONE: 'DONE',
  FAILED: 'FAILED',
  NEEDS_USER_ACTION: 'NEEDS_USER_ACTION',
  BLOCKED: 'BLOCKED',
  NO_CHANGE: 'NO_CHANGE',
  ROLLED_BACK: 'ROLLED_BACK',
  PAUSED: 'PAUSED',
  ALREADY_PUBLISHED: 'ALREADY_PUBLISHED',
});

export function makeIdempotencyKey({ projectId, action, sourceHash, request }) {
  const normalized = String(request || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
  return sha256(`${projectId || ''}|${action || ''}|${sourceHash || ''}|${normalized}`);
}

export function createOperationRecord({
  projectId,
  operationType,
  parentOperationId = null,
  sourceHashBefore = null,
  request = '',
  fingerprint = null,
} = {}) {
  const now = new Date().toISOString();
  const operationId = uuid();
  return {
    operationId,
    projectId,
    operationType,
    parentOperationId,
    sourceHashBefore,
    sourceHashAfter: null,
    evidenceHash: null,
    fingerprint,
    fingerprintHistory: fingerprint ? [fingerprint] : [],
    attempt: 0,
    maxAttempts: 3,
    changedFiles: [],
    expectedFiles: [],
    validationResults: {},
    runtimeEvidence: null,
    progressState: 'CREATED',
    rollbackCheckpoint: null,
    terminalState: null,
    security: { notices: [], warnings: [], critical: [] },
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    idempotencyKey: makeIdempotencyKey({ projectId, action: operationType, sourceHash: sourceHashBefore, request }),
    request: String(request || '').slice(0, 2000),
  };
}

export function markProgress(op, progressState, extra = {}) {
  return {
    ...op,
    ...extra,
    progressState,
    updatedAt: new Date().toISOString(),
  };
}

export function finishOperation(op, terminalState, extra = {}) {
  const now = new Date().toISOString();
  return {
    ...op,
    ...extra,
    terminalState,
    progressState: terminalState,
    finishedAt: now,
    updatedAt: now,
  };
}

export function recordFingerprint(op, fingerprint) {
  if (!fingerprint) return op;
  const history = Array.isArray(op.fingerprintHistory) ? op.fingerprintHistory.slice(-20) : [];
  if (history[history.length - 1] !== fingerprint) history.push(fingerprint);
  return {
    ...op,
    fingerprint,
    fingerprintHistory: history,
    attempt: op.fingerprint === fingerprint ? Number(op.attempt || 0) + 1 : 1,
    updatedAt: new Date().toISOString(),
  };
}

export function hasNoProgressLoop(op, { maxSame = 2 } = {}) {
  if (!op?.fingerprint) return false;
  return Number(op.attempt || 0) >= maxSame;
}

export function formatUserReport(op, {
  problem = '',
  changed = [],
  effect = '',
  verify = {},
  next = '',
  language = 'English',
} = {}) {
  const loc = localeFromLanguage(language);
  const result = op.terminalState || op.progressState || 'UNKNOWN';
  const changedText = changed?.length ? changed.join(', ') : t(loc, 'op.report.none');
  const lines = [
    t(loc, 'op.report.result', { result }),
    problem ? t(loc, 'op.report.problem', { problem }) : null,
    t(loc, 'op.report.changed', { changed: changedText }),
    effect ? t(loc, 'op.report.effect', { effect }) : null,
    t(loc, 'op.report.verify', {
      build: verify.build || '—',
      run: verify.run || '—',
      smoke: verify.smoke || '—',
      http: verify.http || '—',
    }),
  ];
  if (op.security?.warnings?.length || op.security?.notices?.length) {
    lines.push(t(loc, 'op.report.security', {
      warnings: (op.security.warnings || []).length,
      notices: (op.security.notices || []).length,
    }));
  }
  if (op.rollbackCheckpoint) {
    lines.push(t(loc, 'op.report.rollback', { checkpoint: op.rollbackCheckpoint }));
  }
  if (next && (result === TERMINAL.NEEDS_USER_ACTION || result === TERMINAL.FAILED || result === TERMINAL.PAUSED)) {
    lines.push(t(loc, 'op.report.next', { next }));
  }
  return lines.filter(Boolean).join('\n');
}

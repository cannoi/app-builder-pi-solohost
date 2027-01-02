/**
 * Async usage context: binds missionId/jobId/generationToken to the current async chain so
 * AIGateway.record, loggers, file writers, and progress trackers share context cleanly.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const store = new AsyncLocalStorage();

export function runWithUsageContext(ctx, fn) {
  const parent = store.getStore() || {};
  return store.run({ ...parent, ...(ctx || {}) }, fn);
}

export function getUsageContext() {
  return store.getStore() || {};
}

export function setUsageContextFields(fields = {}) {
  const cur = store.getStore();
  if (!cur) return;
  Object.assign(cur, fields);
}

export function assertActiveGeneration() {
  const cur = store.getStore();
  if (cur && typeof cur.assertGeneration === 'function') {
    cur.assertGeneration();
  }
}

export function touchUsageProgress(stage = null, message = '') {
  const cur = store.getStore();
  if (cur && typeof cur.onProgress === 'function') {
    try { cur.onProgress(stage, message); } catch { /* non-fatal */ }
  }
}

/**
 * Preview Gateway — fixed SoloHost-facing entry for concurrent previews.
 *
 * Design:
 *  - SoloHost only needs one stable port (the Builder HTTP port).
 *  - Each running preview is registered under /preview/<slug>/…
 *  - Internal host ports are allocated dynamically and never exposed
 *    as extra SoloHost port mappings.
 *  - Sessions are isolated; cleanup releases ports automatically.
 *
 * This module is the session registry. The actual HTTP reverse-proxy
 * logic already lives in src/preview.js and is extended to consult
 * this registry.
 */

import { previewRuntimeManager } from './preview-runtime-manager.js';

const sessions = new Map(); // slug → { upstream, engine, startedAt, meta }

export function registerPreviewSession(slug, info) {
  const key = String(slug || '').toLowerCase();
  if (!key) return false;
  const upstream = info.upstream || info.url || null; // e.g. http://127.0.0.1:54321
  const hostPort = info.hostPort || null;
  const meta = info.meta || {};
  const rev = meta.sourceRevision || previewRuntimeManager.bumpRevision(key, 'preview_registered');
  sessions.set(key, {
    upstream,
    hostPort,
    engine: info.engine || 'unknown',
    containerId: info.containerId || null,
    runtime_id: info.runtime_id || null,
    startedAt: Date.now(),
    sourceRevision: rev,
    meta: { ...meta, sourceRevision: rev },
  });
  previewRuntimeManager.markRunning(key, {
    port: hostPort,
    url: upstream,
    pid: meta.pid || null,
    engine: info.engine || 'unknown',
    sourceRevision: rev,
    verification: meta.verification || (meta.pipelineStatus ? {
      status: meta.verificationPassed ? 'PASS' : 'WARNING',
      reasons: Array.isArray(meta.reasons) ? meta.reasons : [],
    } : null),
  });
  return true;
}

export function unregisterPreviewSession(slug, { state = 'stopped', exitCode = null, reason = '' } = {}) {
  const key = String(slug || '').toLowerCase();
  if (state === 'crashed') {
    previewRuntimeManager.markState(key, 'crashed', { exitCode, reason });
  } else {
    previewRuntimeManager.markState(key, 'stopped', { exitCode, reason });
  }
  return sessions.delete(key);
}

export function getPreviewSession(slug) {
  return sessions.get(String(slug || '').toLowerCase()) || null;
}

export function listPreviewSessions() {
  return [...sessions.entries()].map(([slug, s]) => ({
    slug,
    engine: s.engine,
    hostPort: s.hostPort,
    upstream: s.upstream,
    sourceRevision: s.sourceRevision || 0,
    startedAt: s.startedAt,
    ageMs: Date.now() - s.startedAt,
  }));
}

export function clearAllPreviewSessions() {
  const n = sessions.size;
  sessions.clear();
  previewRuntimeManager.clear();
  return n;
}

/**
 * Resolve the upstream base URL for a project slug.
 * Used by the existing preview HTTP handler.
 */
export function resolveUpstream(slug) {
  const s = getPreviewSession(slug);
  if (s?.upstream) return s.upstream;
  if (s?.hostPort) return `http://127.0.0.1:${s.hostPort}`;
  return null;
}

export default {
  registerPreviewSession,
  unregisterPreviewSession,
  getPreviewSession,
  listPreviewSessions,
  clearAllPreviewSessions,
  resolveUpstream,
};

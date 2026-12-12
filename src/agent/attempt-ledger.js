/**
 * Attempt ledger — no identical retry without new evidence.
 */
import { createHash } from 'node:crypto';

const META = 'agent-attempt-ledger.json';

export function fingerprint({ prompt = '', sourceHash = '', patch = '', failure = '' } = {}) {
  return createHash('sha256')
    .update([prompt, sourceHash, patch, failure].map(String).join('|'))
    .digest('hex')
    .slice(0, 24);
}

export async function loadLedger(projects, project) {
  return (await projects.readMetadata(project, META, null)) || { attempts: [] };
}

export function summarizePreviewEvidence({ previewLogs = null, browserChecks = null } = {}) {
  const topErrors = Array.isArray(previewLogs?.topErrors) ? previewLogs.topErrors : [];
  const latestCheck = browserChecks?.latest || null;
  const fingerprints = [];
  for (const e of topErrors) {
    if (e?.fingerprint) fingerprints.push(String(e.fingerprint));
    else if (e?.location || e?.message) fingerprints.push(`${e.location || ''}:${String(e.message || '').slice(0, 80)}`);
  }
  for (const c of (latestCheck?.consoleErrors || [])) {
    if (c) fingerprints.push(`console:${String(c).slice(0, 80)}`);
  }
  for (const p of (latestCheck?.pageErrors || [])) {
    if (p) fingerprints.push(`page:${String(p).slice(0, 80)}`);
  }
  for (const r of (latestCheck?.failedRequests || [])) {
    if (r?.url) fingerprints.push(`http:${r.status || 0}:${String(r.url).slice(0, 60)}`);
  }
  for (const dup of (latestCheck?.domDiagnostics?.duplicateIds || [])) {
    if (dup) fingerprints.push(`dom_dup_id:${String(dup).slice(0, 40)}`);
  }
  return {
    epoch: Number(previewLogs?.epoch || 0),
    verdict: latestCheck?.verdict || null,
    fingerprints: [...new Set(fingerprints)].slice(0, 10),
    topLocations: topErrors.map((e) => e.location).filter(Boolean).slice(0, 6),
    capturedAt: new Date().toISOString(),
  };
}

export function compareEvidenceFingerprints(before = null, after = null) {
  const prev = Array.isArray(before?.fingerprints) ? before.fingerprints : [];
  const next = Array.isArray(after?.fingerprints) ? after.fingerprints : [];
  const nextSet = new Set(next);
  const remainingFingerprints = prev.filter((fp) => nextSet.has(fp));
  const clearedFingerprints = prev.filter((fp) => !nextSet.has(fp));
  return {
    hadBeforeEvidence: prev.length > 0,
    resolved: prev.length > 0 ? remainingFingerprints.length === 0 : next.length === 0,
    remainingFingerprints,
    clearedFingerprints,
  };
}

export async function recordAttempt(projects, project, attempt) {
  const ledger = await loadLedger(projects, project);
  const entry = {
    attemptId: attempt.attemptId || `att_${Date.now()}`,
    taskId: attempt.taskId || '',
    provider: attempt.provider || '',
    model: attempt.model || '',
    promptHash: attempt.promptHash || fingerprint({ prompt: attempt.prompt || '' }),
    sourceHash: attempt.sourceHash || '',
    patchHash: attempt.patchHash || fingerprint({ patch: attempt.patch || '' }),
    toolCalls: attempt.toolCalls || [],
    tests: attempt.tests || [],
    result: attempt.result || '',
    failureFingerprint: attempt.failureFingerprint || '',
    ...(attempt.evidenceBefore ? { evidenceBefore: attempt.evidenceBefore } : {}),
    ...(attempt.evidenceAfter ? { evidenceAfter: attempt.evidenceAfter } : {}),
    ...(attempt.fingerprintComparison ? { fingerprintComparison: attempt.fingerprintComparison } : {}),
    at: new Date().toISOString(),
  };
  ledger.attempts = [...(ledger.attempts || []), entry].slice(-40);
  await projects.saveMetadata(project, META, ledger);
  return entry;
}

/**
 * Returns true if the same failure fingerprint already exists without new evidence key.
 */
export function isDuplicateFailure(ledger, failureFingerprint) {
  if (!failureFingerprint) return false;
  return (ledger?.attempts || []).some((a) => a.failureFingerprint === failureFingerprint && a.result === 'failed');
}

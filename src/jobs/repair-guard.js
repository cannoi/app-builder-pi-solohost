/**
 * Audit Phase 3: Unified Repair Orchestrator guard.
 * Coordinates retry bounds, fingerprint deduplication, and ENV/provider-error AI skipping.
 */
import { createHash } from 'node:crypto';
import { classifyFailure, shouldTriggerAiRepair } from '../testing/classify-failure.js';
import { fingerprintError } from '../dare/fingerprint.js';
import { classifyError } from '../ai/client.js';

export function computePatchFingerprint(files = []) {
  const list = Array.isArray(files) ? files : [files];
  const normalized = list
    .map((item) => {
      if (typeof item === 'string') return item.replace(/\r\n/g, '\n').trim();
      const rel = String(item?.path || item?.file || '').replace(/\\/g, '/').trim();
      const body = String(item?.content ?? item?.replace ?? item?.patch ?? '').replace(/\r\n/g, '\n').trim();
      return `${rel}\n${body}`;
    })
    .filter(Boolean)
    .sort()
    .join('\n---\n');
  if (!normalized) return 'EMPTY';
  return createHash('sha256').update(normalized).digest('hex').slice(0, 20);
}

export function createFailedPatchMemory(maxEntries = 32) {
  const seenErrorFingerprints = new Set();
  const seenPatchFingerprints = new Set();
  const attempts = [];
  return {
    seenErrorFingerprints,
    seenPatchFingerprints,
    attempts,
    hasPatch(filesOrFp) {
      const fp = typeof filesOrFp === 'string' && /^[a-f0-9]{20}$/.test(filesOrFp)
        ? filesOrFp
        : computePatchFingerprint(filesOrFp);
      return fp !== 'EMPTY' && seenPatchFingerprints.has(fp);
    },
    record({ errorFingerprint = '', files = [], strategy = '', reason = '' } = {}) {
      const errFp = String(errorFingerprint || '').trim();
      const patchFp = computePatchFingerprint(files);
      if (errFp && errFp !== 'NONE') seenErrorFingerprints.add(errFp);
      if (patchFp && patchFp !== 'EMPTY') seenPatchFingerprints.add(patchFp);
      attempts.push({ errorFingerprint: errFp, patchFingerprint: patchFp, strategy, reason, ts: Date.now() });
      if (attempts.length > maxEntries) attempts.shift();
      return { errorFingerprint: errFp, patchFingerprint: patchFp };
    },
  };
}

export function selectRepairStrategy({
  errorText = '',
  attempt = 0,
  deterministicAvailable = false,
  previousStrategies = [],
} = {}) {
  const text = String(errorText || '');
  const prev = new Set(Array.isArray(previousStrategies) ? previousStrategies : []);
  if (deterministicAvailable && !prev.has('deterministic')) return 'deterministic';
  if (/AST_DUPLICATE_DECLARATION|AST_IMPORT_CONFLICT|already been declared|SyntaxError/i.test(text)) {
    return !prev.has('ast_targeted_edit') ? 'ast_targeted_edit' : 'stop_escalate';
  }
  if (/dom-id-mismatch|getElementById|querySelector|Cannot read propert/i.test(text)) {
    return !prev.has('dom_parity_sync') ? 'dom_parity_sync' : 'full_context_patch';
  }
  if (/EADDRINUSE|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|Cannot find package/i.test(text)) {
    return !prev.has('env_or_deps_fix') ? 'env_or_deps_fix' : 'stop_escalate';
  }
  if (Number(attempt) <= 0 && !prev.has('surgical_edit')) return 'surgical_edit';
  if (!prev.has('full_context_patch')) return 'full_context_patch';
  return 'stop_escalate';
}

export function buildFailureFingerprint(text = '') {
  const raw = String(text || '');
  const base = fingerprintError(raw);
  if (base && base !== 'NONE' && base !== 'UNKNOWN') {
    // Distinguish distinct live-QA progress stages so moving from GET-non-JSON -> POST+GET -> PUT/DELETE or CSP does not collide.
    if (/Applying inline style violates|Executing inline event handler violates|style-src 'self'|script-src 'self'/i.test(raw)) {
      return `${base}:CSP_INLINE`;
    }
    if (/PUT and DELETE did not remove or update/i.test(raw)) {
      return `${base}:CRUD_UPDATE_DELETE`;
    }
    if (/SPA catch-all|expected 200 JSON/i.test(raw)) {
      return `${base}:API_NON_JSON`;
    }
    return base;
  }
  const norm = String(text || '')
    .toLowerCase()
    .replace(/\d{2,}/g, '#')
    .replace(/https?:\/\/\S+/g, 'URL')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
  return norm || 'NONE';
}

export function assessRepairEligibility({
  errorText = '',
  err = null,
  seenFingerprints = null,
  seenPatchFingerprints = null,
  patchContent = null,
  deterministicAvailable = false,
  deterministicFirst = false,
  previousStrategies = [],
  attempt = 0,
  maxAttempts = 2,
} = {}) {
  const combined = [errorText, err?.message].filter(Boolean).join('\n');
  const classification = classifyFailure(combined);
  const aiErrCode = err?.code || (err ? classifyError(err) : null);
  const providerErr = ['AI_RATE_LIMIT', 'AI_AUTH', 'AI_QUOTA', 'AI_NO_KEY', 'AI_MODEL_UNAVAILABLE', 'AI_LOCKED_MODEL_EXHAUSTED', 'AI_LOCKED_MODEL_FAILED'].includes(aiErrCode)
    || /No verified AI model is available|Connect a provider or refresh its models/i.test(combined)
    || /\b(registry_unauthorized|github_workflow_permission|GITHUB_TOKEN_REQUIRED)\b/i.test(combined);
  const fp = buildFailureFingerprint(combined);
  const patchFp = patchContent != null ? computePatchFingerprint(patchContent) : null;
  const duplicate = Boolean(seenFingerprints && fp && fp !== 'NONE' && seenFingerprints.has(fp));
  const duplicatePatch = Boolean(seenPatchFingerprints && patchFp && patchFp !== 'EMPTY' && seenPatchFingerprints.has(patchFp));
  const budgetReached = Number(attempt) >= Number(maxAttempts);
  const strategy = selectRepairStrategy({
    errorText: combined,
    attempt,
    deterministicAvailable: deterministicAvailable || deterministicFirst,
    previousStrategies,
  });

  if (providerErr) {
    return {
      allowAi: false,
      isEnvFailure: false,
      isProviderError: true,
      duplicate,
      duplicatePatch,
      budgetReached,
      fingerprint: fp,
      patchFingerprint: patchFp,
      strategy: 'stop_provider_error',
      classification,
      skipReason: `Provider/credential error (${aiErrCode || 'AUTH'}) — AI repair skipped.`,
    };
  }
  if (!shouldTriggerAiRepair(classification)) {
    return {
      allowAi: false,
      isEnvFailure: true,
      isProviderError: false,
      duplicate,
      duplicatePatch,
      budgetReached,
      fingerprint: fp,
      patchFingerprint: patchFp,
      strategy: 'stop_env_failure',
      classification,
      skipReason: `${classification.class}: ${classification.userEn} — AI code repair skipped.`,
    };
  }
  if (duplicatePatch) {
    return {
      allowAi: false,
      isEnvFailure: false,
      isProviderError: false,
      duplicate,
      duplicatePatch: true,
      budgetReached,
      fingerprint: fp,
      patchFingerprint: patchFp,
      strategy: 'stop_duplicate_patch',
      classification,
      skipReason: `Identical repair patch (${patchFp}) was already tried and failed — stopping retry.`,
    };
  }
  if (duplicate) {
    return {
      allowAi: false,
      isEnvFailure: false,
      isProviderError: false,
      duplicate: true,
      duplicatePatch,
      budgetReached,
      fingerprint: fp,
      patchFingerprint: patchFp,
      strategy: 'stop_duplicate_error',
      classification,
      skipReason: `Identical failure fingerprint (${fp.slice(0, 80)}) repeated without progress — stopping retry.`,
    };
  }
  if (budgetReached) {
    return {
      allowAi: false,
      isEnvFailure: false,
      isProviderError: false,
      duplicate: false,
      duplicatePatch,
      budgetReached: true,
      fingerprint: fp,
      patchFingerprint: patchFp,
      strategy: 'stop_budget',
      classification,
      skipReason: `Repair retry limit (${maxAttempts}) reached.`,
    };
  }
  return {
    allowAi: true,
    isEnvFailure: false,
    isProviderError: false,
    duplicate: false,
    duplicatePatch: false,
    budgetReached: false,
    fingerprint: fp,
    patchFingerprint: patchFp,
    strategy,
    classification,
    skipReason: null,
  };
}

export default {
  computePatchFingerprint,
  createFailedPatchMemory,
  selectRepairStrategy,
  buildFailureFingerprint,
  assessRepairEligibility,
};

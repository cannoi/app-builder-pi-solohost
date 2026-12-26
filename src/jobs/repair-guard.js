/**
 * Audit Phase 3: Unified Repair Orchestrator guard.
 * Coordinates retry bounds, fingerprint deduplication, and ENV/provider-error AI skipping.
 */
import { classifyFailure, shouldTriggerAiRepair } from '../testing/classify-failure.js';
import { fingerprintError } from '../dare/fingerprint.js';
import { classifyError } from '../ai/client.js';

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
  const duplicate = Boolean(seenFingerprints && fp && fp !== 'NONE' && seenFingerprints.has(fp));
  const budgetReached = Number(attempt) >= Number(maxAttempts);

  if (providerErr) {
    return {
      allowAi: false,
      isEnvFailure: false,
      isProviderError: true,
      duplicate,
      budgetReached,
      fingerprint: fp,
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
      budgetReached,
      fingerprint: fp,
      classification,
      skipReason: `${classification.class}: ${classification.userEn} — AI code repair skipped.`,
    };
  }
  if (duplicate) {
    return {
      allowAi: false,
      isEnvFailure: false,
      isProviderError: false,
      duplicate: true,
      budgetReached,
      fingerprint: fp,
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
      budgetReached: true,
      fingerprint: fp,
      classification,
      skipReason: `Repair retry limit (${maxAttempts}) reached.`,
    };
  }
  return {
    allowAi: true,
    isEnvFailure: false,
    isProviderError: false,
    duplicate: false,
    budgetReached: false,
    fingerprint: fp,
    classification,
    skipReason: null,
  };
}

export default { buildFailureFingerprint, assessRepairEligibility };

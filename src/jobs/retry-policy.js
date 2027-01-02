/**
 * Unified Auto-Recovery Manager & Retry Policy (`WAITING_RETRY`).
 *
 * Implements the graduated recovery ladder:
 *   - Attempt 1: T+1 minute  (60_000 ms) — classify & retry transient errors
 *   - Attempt 2: T+3 minutes (180_000 ms) — retry with compatible model/strategy if allowed
 *   - Attempt 3: T+10 minutes (600_000 ms) — final automatic attempt before stopping safely
 *
 * Strictly distinguishes 8 explicit recovery states:
 *   PARTIAL_CHECKPOINT | RECOVERABLE_ERROR | RETRY_SCHEDULED | WAITING_FOR_USER |
 *   AUTH_ERROR | BILLING_LIMIT | FAILED_FINAL | PRODUCT_ACCEPTED
 *
 * Never retries 401/402/403 infinitely, never deletes or overwrites API keys,
 * and never switches to another paid service automatically.
 */
import { classifyError } from '../ai/client.js';
import { classifyFault, checkFaultBudget } from './fault.js';
import { redactText } from '../panel/redact.js';

export const RECOVERY_STATES = Object.freeze({
  PARTIAL_CHECKPOINT: 'PARTIAL_CHECKPOINT',
  RECOVERABLE_ERROR: 'RECOVERABLE_ERROR',
  RETRY_SCHEDULED: 'RETRY_SCHEDULED',
  WAITING_FOR_USER: 'WAITING_FOR_USER',
  AUTH_ERROR: 'AUTH_ERROR',
  BILLING_LIMIT: 'BILLING_LIMIT',
  FAILED_FINAL: 'FAILED_FINAL',
  PRODUCT_ACCEPTED: 'PRODUCT_ACCEPTED',
});

// Graduated recovery schedule: T+1m -> T+3m -> T+10m
export const RETRY_SCHEDULE_MS = Object.freeze([60_000, 180_000, 600_000]);
export const DEFAULT_RETRY_DELAY_MS = RETRY_SCHEDULE_MS[0];
export const MAX_AUTO_RETRIES = RETRY_SCHEDULE_MS.length;
export const MAX_RETRY_WINDOW_MS = 45 * 60 * 1000;

const NON_RECOVERABLE_CODES = new Set([
  'AI_AUTH',
  'AI_NO_KEY',
  'INVALID_CREDENTIAL',
  'BILLING_LIMIT',
  'QUOTA_EXHAUSTED',
  'AI_QUOTA',
  'FREE_DAILY_LIMIT',
  'JOB_CANCELLED',
  'AI_CANCELLED',
  'CONTRACT_INVALID',
  'TEMPLATE_REQUIRED',
  'PERMISSION_DENIED',
  'VALIDATION_ERROR',
  'IMPROVE_NOT_RESUMABLE',
  'UPGRADE_NOT_RESUMABLE',
  'PROMOTE_NO_CHANGE',
  'TASK_SANDBOX_CONFLICT',
  'NO_VERIFIED_PROMOTE',
  'INTERNAL_AGENT_ERROR',
  'MODEL_TOOL_CALLING_UNSUPPORTED',
  'MODEL_INCOMPATIBLE',
  'MODEL_OR_ENDPOINT_UNAVAILABLE',
  'INCOMPLETE_BUILD',
  'NO_TOOL_CALL',
  'REPEATED_TOOL_BATCH',
]);

const RECOVERABLE_CODES = new Set([
  'AI_RATE_LIMIT',
  'RATE_LIMITED',
  'AI_TIMEOUT',
  'TIMEOUT',
  'AI_UNAVAILABLE',
  'AI_MODEL_UNAVAILABLE',
  'AI_RESPONSE_MALFORMED',
  'MALFORMED_JSON',
  'CONTEXT_OVERFLOW',
  'AI_LOCKED_MODEL_EXHAUSTED',
  'PROVIDER_TEMPORARY_ERROR',
  'PROVIDER_PAUSED',
  'PAUSED_AI_UNAVAILABLE',
  'TOOL_GENERATION_FAILED',
  'TOOL_PROTOCOL_ERROR',
  'NETWORK_ERROR',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'STATE_DB_LOCKED',
  'SQLITE_BUSY',
]);

// Narrow, HTTP/provider-scoped regex — never falsely matches app-level "auth" or "unauthorized access to /api/admin".
const NON_RECOVERABLE_RE = /\bHTTP\s*(?:400|401|402|403)\b|\b(invalid[_ ]?(?:api[_ ]?)?key|API[_ ]KEY[_ ]INVALID|incorrect api key|no auth credentials found|billing[_ ]?(?:disabled|account|suspended|hard[_ ]?limit)|account[_ ]?suspended|out of credits|no credits remaining|insufficient[_ ]?(?:balance|credit|funds)|free-models-per-day|openrouter_free_tier_daily|FREE_DAILY_LIMIT|daily free-model request quota|cancelled by user|describe your idea first|tell ai what to improve|write a message first|No verified changes were promoted|settled without source promotion|TASK_SANDBOX_CONFLICT|requires a verified payment card|management key does not have permission)\b/i;

const RECOVERABLE_MSG_RE = /\bHTTP\s*(?:408|422|429|500|502|503|504|529)\b|\b(rate[ -]?limit|too many requests|timed? ?out|timeout|deadline exceeded|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|overloaded|temporarily unavailable|tool_use_failed|tool_generation_failed|invalid json|malformed json|context[_\s-]*length[_\s-]*exceeded)\b/i;

export function getRetryDelayForAttempt(retryCount = 0, cfg = null) {
  const envMs = Number(process.env.JOB_RETRY_DELAY_MS || 0);
  if (Number.isFinite(envMs) && envMs > 0) return envMs;
  const cfgMs = Number(cfg?.jobs?.retryDelayMs || 0);
  if (Number.isFinite(cfgMs) && cfgMs > 0) return cfgMs;
  const idx = Math.max(0, Math.min(RETRY_SCHEDULE_MS.length - 1, Math.floor(Number(retryCount || 0))));
  return RETRY_SCHEDULE_MS[idx];
}

export function getDefaultRetryDelayMs(cfg = null) {
  return getRetryDelayForAttempt(0, cfg);
}

export function getMaxRetries(cfg = null) {
  const envMax = Number(process.env.JOB_MAX_AUTO_RETRIES || 0);
  if (Number.isFinite(envMax) && envMax >= 1) return Math.min(10, Math.floor(envMax));
  const cfgMax = Number(cfg?.jobs?.maxAutoRetries || 0);
  if (Number.isFinite(cfgMax) && cfgMax >= 1) return Math.min(10, Math.floor(cfgMax));
  return MAX_AUTO_RETRIES;
}

export function sanitizeReasonText(raw, maxLen = 360) {
  return redactText(String(raw || '').trim())
    .replace(/\s+/g, ' ')
    .slice(0, maxLen);
}

export function resolveRecoveryState({
  code = '',
  status = 0,
  canRetry = false,
  recoverable = false,
  hasPartialWrites = false,
  stopReason = null,
  productAccepted = false,
} = {}) {
  if (productAccepted) return RECOVERY_STATES.PRODUCT_ACCEPTED;
  if (canRetry) return RECOVERY_STATES.RETRY_SCHEDULED;
  if (code === 'AI_AUTH' || code === 'AI_NO_KEY' || code === 'INVALID_CREDENTIAL' || status === 401) {
    return RECOVERY_STATES.AUTH_ERROR;
  }
  if (code === 'BILLING_LIMIT' || code === 'QUOTA_EXHAUSTED' || code === 'AI_QUOTA' || code === 'FREE_DAILY_LIMIT' || status === 402) {
    return RECOVERY_STATES.BILLING_LIMIT;
  }
  if (code === 'PERMISSION_DENIED' || status === 403) {
    return RECOVERY_STATES.WAITING_FOR_USER;
  }
  if (hasPartialWrites && (stopReason === 'max_retries_exceeded' || stopReason === 'retry_window_exceeded' || recoverable)) {
    return RECOVERY_STATES.PARTIAL_CHECKPOINT;
  }
  if (stopReason === 'max_retries_exceeded' || stopReason === 'retry_window_exceeded' || stopReason === 'auto_retry_disabled') {
    return RECOVERY_STATES.WAITING_FOR_USER;
  }
  if (recoverable) return RECOVERY_STATES.RECOVERABLE_ERROR;
  return RECOVERY_STATES.FAILED_FINAL;
}

/**
 * Determine whether a failed job should enter `WAITING_RETRY` or stop safely with checkpoint.
 */
export function classifyJobFailure({
  err = null,
  result = null,
  job = null,
  cfg = null,
  retryCount = 0,
  firstFailedAt = null,
  nowMs = Date.now(),
} = {}) {
  const combinedText = [
    err?.message,
    result?.error,
    result?.brief,
    result?.message,
    result?.discardReason,
  ].filter(Boolean).join('\n');

  const status = Number(
    err?.status
    || err?.statusCode
    || result?.statusCode
    || (/\bHTTP\s+(\d{3})\b/i.exec(combinedText) || [])[1]
    || 0,
  );

  const fault = classifyFault({ err, result });
  const origin = fault.origin;
  const providerCls = fault.providerFault ? fault.providerCls : null;
  const code = fault.code || (status ? `HTTP_${status}` : 'RUNTIME_ERROR');

  const errorCategory = fault.providerFault
    ? (providerCls?.errorCategory || (status ? `HTTP_${status}` : code))
    : `${origin.toUpperCase()}_${code}`;
  const safeText = sanitizeReasonText(combinedText, 500);
  const maxRetries = Math.max(1, Number(job?.max_retries || getMaxRetries(cfg)));
  const maxWindowMs = Number(process.env.JOB_MAX_RETRY_WINDOW_MS || MAX_RETRY_WINDOW_MS);
  const firstFailMs = firstFailedAt ? Date.parse(firstFailedAt) : 0;
  const windowExceeded = Boolean(firstFailMs && (nowMs - firstFailMs) >= maxWindowMs);
  const attemptsExceeded = Number(retryCount || 0) >= maxRetries;

  const autoRetryDisabled = Boolean(
    job?.payload?.disableAutoRetry === true
    || result?.disableAutoRetry === true
    || err?.disableAutoRetry === true
    || result?.alreadySatisfied === true,
  );

  const subCode = String(err?.subCode || result?.subCode || providerCls?.subCode || '').trim().toUpperCase();
  const isFreeDailyLimit = fault.providerFault && (
    subCode === 'FREE_DAILY_LIMIT' || code === 'FREE_DAILY_LIMIT' || /free-models-per-day|openrouter_free_tier_daily|free[_ -]?daily[_ -]?limit|daily free-model request quota/i.test(combinedText)
  );

  const isAuthOrBilling = fault.providerFault && (
    code === 'AI_AUTH'
    || code === 'AI_NO_KEY'
    || code === 'INVALID_CREDENTIAL'
    || code === 'PERMISSION_DENIED'
    || code === 'BILLING_LIMIT'
    || code === 'QUOTA_EXHAUSTED'
    || code === 'AI_QUOTA'
    || isFreeDailyLimit
    || status === 401
    || status === 402
    || status === 403
  );

  const isModelIncompat = fault.providerFault && (
    code === 'MODEL_TOOL_CALLING_UNSUPPORTED'
    || code === 'MODEL_INCOMPATIBLE'
    || code === 'MODEL_OR_ENDPOINT_UNAVAILABLE'
    || status === 404
    || status === 410
  );

  const explicitNonRecoverable = (
    !fault.providerFault
      ? (origin !== 'state' && !fault.recoverable)
      : (
        isAuthOrBilling
        || isModelIncompat
        || NON_RECOVERABLE_CODES.has(code)
        || status === 400
        || (err?.name === 'AbortError' && code !== 'TIMEOUTERROR' && code !== 'TIMEOUT')
        || NON_RECOVERABLE_RE.test(combinedText)
      )
  );

  const explicitRecoverable = !explicitNonRecoverable && (
    fault.providerFault
      ? (
        err?.recoverable === true
        || result?.retryable === true
        || (result?.providerBlocked === true && !NON_RECOVERABLE_CODES.has(code))
        || RECOVERABLE_CODES.has(code)
        || [408, 422, 429, 500, 502, 503, 504, 529].includes(status)
        || RECOVERABLE_MSG_RE.test(combinedText)
      )
      : Boolean(fault.recoverable || RECOVERABLE_CODES.has(code))
  );

  const scheduledDelayMs = getRetryDelayForAttempt(retryCount, cfg);
  const providerRetryAfterMs = Math.max(
    0,
    Number(err?.retryAfterMs || result?.retryAfterMs || providerCls?.retryAfterMs || 0) || 0,
  );
  // Honor provider Retry-After when longer than the ladder step; otherwise use T+1m -> T+3m -> T+10m.
  const delayMs = providerRetryAfterMs > scheduledDelayMs
    ? Math.min(providerRetryAfterMs, 60 * 60 * 1000)
    : scheduledDelayMs;

  const metaObj = job?.retry_meta && typeof job.retry_meta === 'object' ? job.retry_meta : {};
  const tokensUsed = Number(metaObj.tokensUsed ?? metaObj.tokenUsage ?? result?.tokenUsage ?? result?.tokensUsed ?? 0);
  const elapsedMs = firstFailMs ? Math.max(0, nowMs - firstFailMs) : 0;
  const budgetCap = checkFaultBudget({
    origin,
    attempts: Number(retryCount || 0),
    elapsedMs,
    tokensUsed,
    budget: metaObj.faultBudget || null,
  });
  const budgetExhausted = !budgetCap.allowed && fault.providerFault;

  const canRetry = Boolean(
    explicitRecoverable
    && !explicitNonRecoverable
    && !autoRetryDisabled
    && !attemptsExceeded
    && !windowExceeded
    && !budgetExhausted,
  );

  let stopReason = null;
  if (explicitNonRecoverable) {
    stopReason = isAuthOrBilling
      ? ((status === 402 || code === 'BILLING_LIMIT' || code === 'QUOTA_EXHAUSTED' || code === 'AI_QUOTA' || isFreeDailyLimit) ? 'billing_limit' : 'auth_or_permission')
      : (isModelIncompat ? 'model_incompatible' : 'non_recoverable');
  }
  else if (autoRetryDisabled) stopReason = 'auto_retry_disabled';
  else if (budgetExhausted && budgetCap.stopReason === 'fault_tokens_exceeded') stopReason = 'fault_tokens_exceeded';
  else if (budgetExhausted && budgetCap.stopReason === 'fault_duration_exceeded') stopReason = 'fault_duration_exceeded';
  else if (attemptsExceeded) stopReason = 'max_retries_exceeded';
  else if (windowExceeded) stopReason = 'retry_window_exceeded';
  else if (!explicitRecoverable) stopReason = 'not_classified_recoverable';

  const hasPartialWrites = Boolean(
    (Array.isArray(result?.filesChanged) && result.filesChanged.length > 0)
    || (Array.isArray(result?.fileWrites) && result.fileWrites.length > 0)
    || (Array.isArray(err?.preservedFiles) && err.preservedFiles.length > 0)
    || Number(result?.writes || 0) > 0,
  );

  const recoveryState = resolveRecoveryState({
    code,
    status,
    canRetry,
    recoverable: explicitRecoverable && !explicitNonRecoverable,
    hasPartialWrites,
    stopReason,
  });

  const freeOnly = Boolean(
    job?.payload?.freeOnly
    || job?.payload?.mode === 'free'
    || result?.freeOnly,
  );

  const compatibleSuggestions = Array.isArray(err?.compatibleSuggestions)
    ? err.compatibleSuggestions.slice(0, 6)
    : (Array.isArray(result?.compatibleSuggestions) ? result.compatibleSuggestions.slice(0, 6) : []);

  const strategy = !fault.providerFault
    ? (fault.action || 'stop_notify_user')
    : (isModelIncompat
      ? 'fail_fast_model_incompatible'
      : (retryCount === 0
        ? 'retry_same_model'
        : (retryCount === 1 ? 'switch_compatible_model_if_allowed' : 'final_safe_recovery')));

  const plainReason = buildPlainRetryReason({ origin, code, subCode, isFreeDailyLimit, status, safeText, canRetry, stopReason, errorCategory, compatibleSuggestions });

  return {
    origin,
    faultAction: fault.action,
    providerFault: Boolean(fault.providerFault),
    allowModelSwitch: Boolean(fault.allowModelSwitch),
    markProviderBroken: Boolean(fault.markProviderBroken),
    preserveProduct: Boolean(fault.preserveProduct),
    recoverable: explicitRecoverable && !explicitNonRecoverable,
    shouldRetry: canRetry,
    stopReason,
    recoveryState,
    errorCategory,
    strategy,
    code: code || (status ? `HTTP_${status}` : 'RUNTIME_ERROR'),
    status,
    delayMs: canRetry ? delayMs : 0,
    scheduleLadderMs: [...RETRY_SCHEDULE_MS],
    providerRetryAfterMs,
    maxRetries,
    freeOnly,
    hasPartialWrites,
    compatibleSuggestions,
    recoveryHint: providerCls?.recoveryHint || fault.action || (canRetry ? 'retry_with_backoff' : (isModelIncompat ? 'select_compatible_model' : 'inspect_checkpoint')),
    plainReason,
    rawReason: safeText,
  };
}

function buildPlainRetryReason({ origin = 'builder', code, subCode = '', isFreeDailyLimit = false, status, safeText, canRetry, stopReason, compatibleSuggestions = [] }) {
  if (origin === 'env') {
    if (code === 'DISK_FULL') return 'Disk space is full (ENOSPC). Free disk space and retry from the preserved checkpoint.';
    if (code === 'FS_PERMISSION_DENIED') return 'Filesystem permission denied (EACCES/EPERM). Check folder write permissions — your API key is unaffected.';
    if (code === 'PORT_IN_USE') return 'Required network port is already in use (EADDRINUSE). Stop the conflicting process or change port.';
    if (code === 'ENV_NETWORK_UNAVAILABLE') return 'Host package registry network is unreachable. Check internet/DNS connectivity and retry.';
    return `Environment limitation (${code}): ${safeText.slice(0, 200)}`;
  }
  if (origin === 'state') {
    return canRetry
      ? 'Local state database was temporarily busy (SQLite lock). Retrying safely without touching product files.'
      : `Local state database error (${code}): ${safeText.slice(0, 200)}`;
  }
  if (origin === 'preview') {
    return `Preview runtime health check failed (${code}). Inspect preview logs or restart preview — not an AI provider issue.`;
  }
  if (origin === 'tool') {
    return `Builder tool execution failed (${code}): ${safeText.slice(0, 200)}`;
  }
  if (origin === 'product') {
    return `Generated app verification issue (${code}): ${safeText.slice(0, 220)}`;
  }
  if (origin === 'builder') {
    return safeText
      ? `Internal Builder error (${code}, product files untouched): ${safeText.slice(0, 200)}`
      : 'Internal Builder error (product files untouched). Your saved checkpoint is preserved.';
  }
  const sugHint = compatibleSuggestions.length ? ` Compatible options: ${compatibleSuggestions.slice(0, 4).join(', ')}.` : '';
  if (!canRetry && (code === 'AI_AUTH' || code === 'AI_NO_KEY' || code === 'INVALID_CREDENTIAL' || status === 401)) {
    return 'API key was rejected by the AI provider (HTTP 401). Your key was not deleted — check Settings to verify it.';
  }
  if (!canRetry && (isFreeDailyLimit || subCode === 'FREE_DAILY_LIMIT' || code === 'FREE_DAILY_LIMIT')) {
    return 'Daily free-model request quota is exhausted on this provider. Builder stopped immediately and will not switch to a paid model without your permission.';
  }
  if (!canRetry && (code === 'BILLING_LIMIT' || code === 'QUOTA_EXHAUSTED' || code === 'AI_QUOTA' || status === 402)) {
    return 'Billing or credit limit reached (HTTP 402). Builder stopped safely and will not switch to another paid service.';
  }
  if (!canRetry && (code === 'PERMISSION_DENIED' || status === 403)) {
    return 'This credential lacks permission for the selected model (HTTP 403). Your API key is intact — pick an allowed model or review account permissions.';
  }
  if (!canRetry && stopReason === 'max_retries_exceeded') {
    return `Stopped safely after maximum automatic retry attempts.${safeText ? ` (${safeText.slice(0, 180)})` : ''}`;
  }
  if (!canRetry && stopReason === 'retry_window_exceeded') {
    return `Stopped safely after maximum retry duration window.${safeText ? ` (${safeText.slice(0, 180)})` : ''}`;
  }
  if (code === 'CONTEXT_OVERFLOW' || status === 413) {
    return 'Request exceeded the model context limit. Builder saved your checkpoint and can retry with compacted context or a larger-context model.';
  }
  if (code === 'MODEL_OR_ENDPOINT_UNAVAILABLE' || status === 404 || status === 410) {
    return `Selected model is unavailable or deprecated (HTTP ${status || 404}).${sugHint || ' Pick another compatible model in Settings.'}`;
  }
  if (code === 'MODEL_TOOL_CALLING_UNSUPPORTED' || code === 'MODEL_INCOMPATIBLE') {
    return `Selected model does not support required tool-calling capabilities.${sugHint || ' Select a tool-capable model and retry.'}`;
  }
  if (code === 'TOOL_GENERATION_FAILED' || code === 'TOOL_PROTOCOL_ERROR' || status === 422) {
    return 'Tool-calling schema mismatch occurred. Builder saved your checkpoint and will adjust protocol before retrying.';
  }
  if (code === 'MALFORMED_JSON' || code === 'AI_RESPONSE_MALFORMED') {
    return 'AI returned malformed JSON. Builder saved your checkpoint and will retry automatically.';
  }
  if (code === 'AI_RATE_LIMIT' || code === 'RATE_LIMITED' || status === 429) {
    return 'AI provider temporarily hit rate limit (HTTP 429). Builder saved your checkpoint and will retry automatically following Retry-After.';
  }
  if (code === 'AI_TIMEOUT' || code === 'TIMEOUT' || status === 408 || status === 504) {
    return 'AI provider timed out while responding. Builder saved your progress and will retry automatically.';
  }
  if (status >= 500 || code === 'AI_UNAVAILABLE' || code === 'PROVIDER_TEMPORARY_ERROR' || code === 'NETWORK_ERROR' || /ECONN|ENOTFOUND|fetch failed/i.test(safeText)) {
    return 'Temporary connection or AI provider outage. Builder will retry automatically without losing completed steps.';
  }
  if (code === 'INTERNAL_AGENT_ERROR') {
    return safeText
      ? `Internal Agent Loop error (not an API key issue): ${safeText.slice(0, 200)}`
      : 'Internal Agent Loop error (not an API key issue). Your saved checkpoint is preserved.';
  }
  if (canRetry) {
    return safeText
      ? `Temporary issue: ${safeText.slice(0, 220)}`
      : 'Temporary execution issue. Builder will retry automatically from the saved checkpoint.';
  }
  return safeText || 'Task stopped safely. Review the error and saved checkpoint.';
}

export default {
  RECOVERY_STATES,
  RETRY_SCHEDULE_MS,
  DEFAULT_RETRY_DELAY_MS,
  MAX_AUTO_RETRIES,
  MAX_RETRY_WINDOW_MS,
  getRetryDelayForAttempt,
  getDefaultRetryDelayMs,
  getMaxRetries,
  sanitizeReasonText,
  resolveRecoveryState,
  classifyJobFailure,
};

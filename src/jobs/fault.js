import { randomUUID } from 'node:crypto';
import { classifyProviderError } from '../ai/hub/errors.js';
import { classifyError } from '../ai/client.js';
import { redactText } from '../panel/redact.js';
import { t } from '../i18n/index.js';

export const FAULT_ORIGINS = Object.freeze({
  PROVIDER: 'provider',
  TOOL: 'tool',
  PRODUCT: 'product',
  PREVIEW: 'preview',
  BUILDER: 'builder',
  ENV: 'env',
  STATE: 'state',
});

export const VALID_ORIGINS = new Set(Object.values(FAULT_ORIGINS));

export const FAULT_STATUSES = Object.freeze({
  DETECTED: 'DETECTED',
  SUSPECTED: 'SUSPECTED',
  VERIFIED: 'VERIFIED',
  UNRESOLVED: 'UNRESOLVED',
});

const OS_ENV_CODES = new Set(['ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'EADDRINUSE', 'ENV_SANDBOX_UNAVAILABLE']);
const STATE_SQLITE_CODES = new Set(['SQLITE_BUSY', 'SQLITE_LOCKED', 'SQLITE_CORRUPT', 'SQLITE_CANTOPEN', 'SQLITE_IOERR', 'SQLITE_FULL']);
const PROVIDER_CODES = new Set([
  'AI_AUTH', 'AI_NO_KEY', 'INVALID_CREDENTIAL', 'PERMISSION_DENIED', 'BILLING_LIMIT',
  'QUOTA_EXHAUSTED', 'AI_QUOTA', 'FREE_DAILY_LIMIT', 'RATE_LIMITED', 'AI_RATE_LIMIT',
  'PROVIDER_TEMPORARY_ERROR', 'PROVIDER_PAUSED', 'PAUSED_AI_UNAVAILABLE', 'AI_UNAVAILABLE',
  'AI_MODEL_UNAVAILABLE', 'AI_TIMEOUT', 'AI_RESPONSE_MALFORMED', 'MODEL_TOOL_CALLING_UNSUPPORTED',
  'MODEL_INCOMPATIBLE', 'MODEL_OR_ENDPOINT_UNAVAILABLE', 'CONTEXT_OVERFLOW',
  'AI_LOCKED_MODEL_EXHAUSTED', 'AI_LOCKED_MODEL_FAILED', 'TOOL_GENERATION_FAILED',
  'TOOL_PROTOCOL_ERROR', 'EMPTY_OUTPUT',
]);
const PRODUCT_VERIFICATION_CODES = new Set([
  'STATIC_FAILED', 'TEST_FAILED', 'SECURITY_CRITICAL', 'MINIMAL_SYNTAX_OR_IMPORT_FAILED',
  'API_ROUNDTRIP_FAILED', 'UI_DATA_REALITY_FAILED', 'SKELETON_UI', 'NO_CODE_CHANGE',
  'BACKEND_CONTRACT_VIOLATION', 'INTENT_FUNCTIONAL_TEST_FAILED', 'INTENT_FUNCTIONAL_TEST_TIMEOUT',
  'STEP_LIMIT', 'ITERATION_LIMIT', 'TASK_ERROR', 'ROLLED_BACK', 'TEMPLATE_BASELINE_ONLY',
  'RAW_I18N_KEY_RENDERED', 'EMPTY_CHART_CONTAINER', 'BROWSER_QA_FAILED', 'DIFF_GUARD_WEAKENED_RULES',
  'PRODUCT_VERIFICATION_FAILED', 'PRODUCT_SYNTAX_ERROR',
]);

/** Attach explicit failure origin at the source without altering message text. */
export function tagOrigin(err, origin, extra = {}) {
  if (!err || typeof err !== 'object') return err;
  if (!err.origin && VALID_ORIGINS.has(origin)) err.origin = origin;
  for (const [k, v] of Object.entries(extra || {})) {
    if (v !== undefined && err[k] === undefined) err[k] = v;
  }
  return err;
}

/**
 * Resolve fault origin deterministically from explicit origin tags, OS/SQLite/HTTP error codes,
 * or Error subclass — never by guessing from natural-language phrasing.
 */
export function resolveFaultOrigin({ err = null, result = null } = {}) {
  const explicit = String(err?.origin || result?.origin || '').trim().toLowerCase();
  if (VALID_ORIGINS.has(explicit)) return explicit;

  const rawCode = String(err?.code || result?.code || result?.reasonCode || result?.classification?.origin || '').trim().toUpperCase();
  const status = Number(err?.status || err?.statusCode || result?.statusCode || 0);
  const cmd = String(err?.command || result?.command || '').toLowerCase();

  // State / DB locks
  if (STATE_SQLITE_CODES.has(rawCode) || rawCode.startsWith('STATE_')) return FAULT_ORIGINS.STATE;
  if (!rawCode && /\bSQLITE_BUSY\b|database is locked/i.test(String(err?.message || ''))) return FAULT_ORIGINS.STATE;

  // OS / host environment errors
  if (OS_ENV_CODES.has(rawCode) || rawCode.startsWith('ENV_')) return FAULT_ORIGINS.ENV;
  if ((cmd.startsWith('npm') || cmd.startsWith('pip')) && ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(rawCode)) {
    return FAULT_ORIGINS.ENV;
  }

  // Preview runtime / port health
  if (rawCode.startsWith('PREVIEW_')) return FAULT_ORIGINS.PREVIEW;

  // Tool executor / sandbox tool errors
  if (rawCode.startsWith('TOOL_') && rawCode !== 'TOOL_GENERATION_FAILED' && rawCode !== 'TOOL_PROTOCOL_ERROR') {
    return FAULT_ORIGINS.TOOL;
  }

  // Product code syntax / test / build / verification failures
  if (err instanceof SyntaxError && err?.provider == null && !err?.classify) return FAULT_ORIGINS.PRODUCT;
  if (rawCode.startsWith('PRODUCT_') || PRODUCT_VERIFICATION_CODES.has(rawCode)) return FAULT_ORIGINS.PRODUCT;
  if (result?.discarded === true) return FAULT_ORIGINS.PRODUCT;

  // Builder internal runtime faults (TypeError / ReferenceError / RangeError in builder code)
  if ((err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError) && err?.provider == null && !err?.classify) {
    return FAULT_ORIGINS.BUILDER;
  }
  if (rawCode.startsWith('BUILDER_') || rawCode === 'INTERNAL_AGENT_ERROR') return FAULT_ORIGINS.BUILDER;

  // Provider HTTP / Hub signals
  if (
    err?.classify
    || err?.providerFailures
    || err?.provider
    || result?.providerCode
    || result?.providerBlocked
    || PROVIDER_CODES.has(rawCode)
    || [401, 402, 403, 408, 410, 413, 422, 429, 500, 502, 503, 504, 529].includes(status)
    || ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'TIMEOUT', 'TIMEOUTERROR'].includes(rawCode)
  ) {
    return FAULT_ORIGINS.PROVIDER;
  }

  return FAULT_ORIGINS.BUILDER;
}

/**
 * Thin origin-aware fault classifier.
 * Calls `classifyProviderError` ONLY when `origin === 'provider'`.
 */
export function classifyFault({ err = null, result = null, fallbackOrigin = null } = {}) {
  const origin = resolveFaultOrigin({ err, result }) || (VALID_ORIGINS.has(fallbackOrigin) ? fallbackOrigin : FAULT_ORIGINS.BUILDER);
  const rawCode = String(err?.code || result?.code || result?.reasonCode || '').trim().toUpperCase();
  const status = Number(err?.status || err?.statusCode || result?.statusCode || 0);
  const evidence = redactText(String(err?.message || result?.error || result?.message || '')).replace(/\s+/g, ' ').trim().slice(0, 400);

  if (origin === FAULT_ORIGINS.PROVIDER) {
    const providerCls = (err || evidence)
      ? classifyProviderError(err || evidence, status, err?.headers || null)
      : null;
    const rawFallback = rawCode || (err ? classifyError(err) : '');
    const code = (rawFallback === 'AI_UNAVAILABLE' || !rawFallback) && providerCls?.code && providerCls.code !== 'UNKNOWN_PROVIDER_ERROR'
      ? providerCls.code
      : (providerCls?.code && providerCls.code !== 'UNKNOWN_PROVIDER_ERROR' && [401, 402, 403, 404, 410, 413, 422, 429, 500, 502, 503, 504, 529].includes(status)
        ? providerCls.code
        : (rawFallback || (status ? `HTTP_${status}` : 'PROVIDER_ERROR')));
    return {
      origin,
      code,
      status,
      providerCls,
      providerFault: true,
      allowModelSwitch: !['INVALID_CREDENTIAL', 'AI_AUTH', 'QUOTA_EXHAUSTED', 'BILLING_LIMIT', 'PERMISSION_DENIED', 'FREE_DAILY_LIMIT'].includes(code) && ![401, 402, 403].includes(status),
      markProviderBroken: true,
      action: 'provider_policy',
      evidence,
    };
  }

  // Deterministic code + action mapping for non-provider origins (NEVER calls classifyProviderError)
  if (origin === FAULT_ORIGINS.ENV) {
    let code = rawCode || 'ENV_ERROR';
    let action = 'stop_notify_user';
    if (rawCode === 'EACCES' || rawCode === 'EPERM' || rawCode === 'EROFS') code = 'FS_PERMISSION_DENIED';
    else if (rawCode === 'ENOSPC') code = 'DISK_FULL';
    else if (rawCode === 'EADDRINUSE') code = 'PORT_IN_USE';
    else if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(rawCode)) code = 'ENV_NETWORK_UNAVAILABLE';
    return {
      origin,
      code,
      status,
      providerCls: null,
      providerFault: false,
      allowModelSwitch: false,
      markProviderBroken: false,
      action,
      recoverable: false,
      evidence,
    };
  }

  if (origin === FAULT_ORIGINS.STATE) {
    const code = (STATE_SQLITE_CODES.has(rawCode) || rawCode === 'STATE_DB_LOCKED' || /locked/i.test(evidence))
      ? 'STATE_DB_LOCKED'
      : (rawCode || 'STATE_ERROR');
    return {
      origin,
      code,
      status,
      providerCls: null,
      providerFault: false,
      allowModelSwitch: false,
      markProviderBroken: false,
      action: 'retry_state_op',
      recoverable: code === 'STATE_DB_LOCKED',
      evidence,
    };
  }

  if (origin === FAULT_ORIGINS.PRODUCT) {
    const code = (err instanceof SyntaxError || rawCode === 'SYNTAX_ERROR' || rawCode === 'PRODUCT_SYNTAX_ERROR')
      ? 'PRODUCT_SYNTAX_ERROR'
      : (rawCode || 'PRODUCT_VERIFICATION_FAILED');
    return {
      origin,
      code,
      status,
      providerCls: null,
      providerFault: false,
      allowModelSwitch: false,
      markProviderBroken: false,
      action: 'product_repair_loop',
      recoverable: false,
      evidence,
    };
  }

  if (origin === FAULT_ORIGINS.PREVIEW) {
    const code = rawCode === 'EADDRINUSE' ? 'PORT_IN_USE' : (rawCode || 'PREVIEW_HEALTH_FAILED');
    return {
      origin,
      code,
      status,
      providerCls: null,
      providerFault: false,
      allowModelSwitch: false,
      markProviderBroken: false,
      action: 'restart_preview',
      recoverable: false,
      evidence,
    };
  }

  if (origin === FAULT_ORIGINS.TOOL) {
    const code = (rawCode === 'ETIMEDOUT' || rawCode === 'TOOL_TIMEOUT') ? 'TOOL_TIMEOUT' : (rawCode || 'TOOL_FAILED');
    const idempotent = Boolean(err?.idempotent ?? result?.idempotent);
    return {
      origin,
      code,
      status,
      providerCls: null,
      providerFault: false,
      allowModelSwitch: false,
      markProviderBroken: false,
      action: idempotent ? 'retry_idempotent_tool' : 'stop_tool_error',
      recoverable: false,
      evidence,
    };
  }

  // FAULT_ORIGINS.BUILDER
  return {
    origin: FAULT_ORIGINS.BUILDER,
    code: rawCode && rawCode !== 'INTERNAL_AGENT_ERROR' ? rawCode : 'BUILDER_INTERNAL_ERROR',
    status,
    providerCls: null,
    providerFault: false,
    allowModelSwitch: false,
    markProviderBroken: false,
    action: 'preserve_checkpoint_report_internal',
    recoverable: false,
    preserveProduct: true,
    evidence,
  };
}

export const DEFAULT_FAULT_BUDGETS = Object.freeze({
  preview: Object.freeze({ maxAttempts: 1, maxDurationMs: 45_000, maxTokens: 0 }),
  tool: Object.freeze({ maxAttempts: 1, maxDurationMs: 20_000, maxTokens: 0 }),
  provider: Object.freeze({ maxAttempts: 3, maxDurationMs: 45 * 60_000, maxTokens: 64_000 }),
  product: Object.freeze({ maxAttempts: 3, maxDurationMs: 120_000, maxTokens: 64_000 }),
  state: Object.freeze({ maxAttempts: 3, maxDurationMs: 15_000, maxTokens: 0 }),
  env: Object.freeze({ maxAttempts: 0, maxDurationMs: 0, maxTokens: 0 }),
  builder: Object.freeze({ maxAttempts: 0, maxDurationMs: 0, maxTokens: 0 }),
});

export const IDEMPOTENT_TOOL_NAMES = new Set([
  'list_files',
  'list_directory',
  'search_text',
  'grep',
  'read_file',
  'read_range',
  'inspect_package',
  'inspect_compose',
  'inspect_config_options',
  'inspect_diff',
  'get_workspace_status',
  'list_sandbox_tools',
  'git.status',
]);

export function isIdempotentTool(toolName) {
  const name = String(toolName || '').trim().toLowerCase();
  return Boolean(name && IDEMPOTENT_TOOL_NAMES.has(name));
}

export function checkFaultBudget({
  origin = FAULT_ORIGINS.BUILDER,
  attempts = 0,
  elapsedMs = 0,
  tokensUsed = 0,
  budget = null,
} = {}) {
  const defaults = DEFAULT_FAULT_BUDGETS[origin] || DEFAULT_FAULT_BUDGETS.builder;
  const merged = {
    maxAttempts: Number.isFinite(Number(budget?.maxAttempts)) ? Math.max(0, Number(budget.maxAttempts)) : defaults.maxAttempts,
    maxDurationMs: Number.isFinite(Number(budget?.maxDurationMs)) ? Math.max(0, Number(budget.maxDurationMs)) : defaults.maxDurationMs,
    maxTokens: Number.isFinite(Number(budget?.maxTokens)) ? Math.max(0, Number(budget.maxTokens)) : defaults.maxTokens,
  };
  if (Number(attempts || 0) >= merged.maxAttempts) {
    return { allowed: false, stopReason: 'fault_attempts_exceeded', budget: merged };
  }
  if (merged.maxDurationMs > 0 && Number(elapsedMs || 0) >= merged.maxDurationMs) {
    return { allowed: false, stopReason: 'fault_duration_exceeded', budget: merged };
  }
  if (merged.maxTokens > 0 && Number(tokensUsed || 0) >= merged.maxTokens) {
    return { allowed: false, stopReason: 'fault_tokens_exceeded', budget: merged };
  }
  return { allowed: true, stopReason: null, budget: merged };
}

export function recommendEnvUserAction(code = '', evidence = '') {
  const c = String(code || '').toUpperCase();
  if (c === 'DISK_FULL' || c === 'ENOSPC') return 'Free disk space on the host volume, then run Re-check / Resume.';
  if (c === 'FS_PERMISSION_DENIED' || c === 'EACCES' || c === 'EPERM' || c === 'EROFS') {
    return 'Grant write permission to the workspace/data directory, then run Re-check / Resume.';
  }
  if (c === 'PORT_IN_USE' || c === 'EADDRINUSE') return 'Stop the conflicting process using the port (or configure PORT), then retry.';
  if (c === 'ENV_NETWORK_UNAVAILABLE') return 'Verify host internet/DNS access to package registries, then retry.';
  return evidence ? `Resolve environment issue (${c || 'ENV'}): ${String(evidence).slice(0, 140)}` : 'Resolve the host environment issue and re-check.';
}

/**
 * Origin-specific bounded recovery coordinator with strict verification gates.
 * Uses injected action callbacks for preview/provider/tool/product/env/state
 * and strictly isolates builder faults from mutating product files.
 */
export async function executeFaultRecovery({
  err = null,
  result = null,
  actions = {},
  budget = null,
  checkpoint = null,
  startedAt = Date.now(),
  tokensUsed = 0,
} = {}) {
  const cls = classifyFault({ err, result });
  const origin = cls.origin;
  const elapsed = () => Math.max(0, Date.now() - startedAt);
  let attempts = 0;

  if (origin === FAULT_ORIGINS.BUILDER) {
    // Hard isolation: NEVER call repairProduct or mutate any product file on builder fault.
    return {
      ...buildFaultRecord({
        origin,
        code: cls.code,
        status: FAULT_STATUSES.UNRESOLVED,
        evidence: cls.evidence,
        action: 'preserve_checkpoint_report_internal',
        attempts: 0,
        verifyResult: { ok: false, productUntouched: true },
      }),
      preserveProduct: true,
      checkpoint: checkpoint || { preserved: true },
      stopReason: 'builder_fault_isolated',
    };
  }

  if (origin === FAULT_ORIGINS.ENV) {
    const userAction = recommendEnvUserAction(cls.code, cls.evidence);
    const recheck = typeof actions.recheckEnv === 'function' ? await actions.recheckEnv().catch(() => null) : null;
    if (recheck?.ok === true) {
      return {
        ...buildFaultRecord({
          origin,
          code: cls.code,
          status: FAULT_STATUSES.VERIFIED,
          evidence: cls.evidence,
          action: 'env_recheck_passed',
          attempts: 0,
          verifyResult: recheck,
          userAction,
        }),
        checkpoint: checkpoint || null,
      };
    }
    return {
      ...buildFaultRecord({
        origin,
        code: cls.code,
        status: FAULT_STATUSES.UNRESOLVED,
        evidence: cls.evidence,
        action: 'stop_notify_user',
        attempts: 0,
        verifyResult: recheck || { ok: false },
        userAction,
      }),
      checkpoint: checkpoint || null,
      stopReason: 'env_requires_user_action',
    };
  }

  if (origin === FAULT_ORIGINS.PREVIEW) {
    const cap = checkFaultBudget({ origin, attempts, elapsedMs: elapsed(), tokensUsed, budget });
    const inspected = typeof actions.inspectPreview === 'function' ? await actions.inspectPreview().catch(() => null) : null;
    if (!cap.allowed || typeof actions.restartPreview !== 'function') {
      return buildFaultRecord({
        origin,
        code: cls.code,
        status: FAULT_STATUSES.UNRESOLVED,
        evidence: cls.evidence,
        action: 'restart_preview_skipped',
        attempts,
        verifyResult: inspected || { ok: false },
      });
    }
    attempts = 1;
    const restarted = await actions.restartPreview(inspected).catch((e) => ({ ok: false, error: e?.message || String(e) }));
    const verify = typeof actions.verifyPreviewHealth === 'function'
      ? await actions.verifyPreviewHealth(restarted).catch((e) => ({ ok: false, error: e?.message || String(e) }))
      : { ok: Boolean(restarted?.ok && restarted?.status === 200) };
    const isValidBody = verify?.body == null || (!/\b(Bad Gateway|502 Bad Gateway|ECONNREFUSED)\b/i.test(String(verify.body)));
    const verifiedOk = Boolean(verify?.ok === true && Number(verify?.status || 200) === 200 && isValidBody);
    return buildFaultRecord({
      origin,
      code: cls.code,
      status: verifiedOk ? FAULT_STATUSES.VERIFIED : FAULT_STATUSES.UNRESOLVED,
      evidence: cls.evidence,
      action: 'restart_preview_once',
      attempts,
      verifyResult: verify,
    });
  }

  if (origin === FAULT_ORIGINS.TOOL) {
    const toolName = String(err?.tool || result?.tool || '');
    const idempotent = Boolean(err?.idempotent ?? result?.idempotent ?? isIdempotentTool(toolName));
    const cap = checkFaultBudget({ origin, attempts, elapsedMs: elapsed(), tokensUsed, budget });
    if (!idempotent || !cap.allowed || typeof actions.retryTool !== 'function') {
      return buildFaultRecord({
        origin,
        code: cls.code,
        status: FAULT_STATUSES.UNRESOLVED,
        evidence: cls.evidence,
        action: 'stop_tool_error',
        attempts: 0,
        verifyResult: { ok: false, idempotent },
      });
    }
    attempts = 1;
    const out = await actions.retryTool().catch((e) => ({ ok: false, error: e?.message || String(e) }));
    const schemaOk = typeof actions.validateToolResult === 'function'
      ? Boolean(actions.validateToolResult(out))
      : Boolean(out && typeof out === 'object' && out.ok === true);
    return buildFaultRecord({
      origin,
      code: cls.code,
      status: schemaOk ? FAULT_STATUSES.VERIFIED : FAULT_STATUSES.UNRESOLVED,
      evidence: cls.evidence,
      action: 'retry_idempotent_tool',
      attempts,
      verifyResult: out,
    });
  }

  if (origin === FAULT_ORIGINS.PROVIDER) {
    const cap = checkFaultBudget({ origin, attempts, elapsedMs: elapsed(), tokensUsed, budget });
    if (!cap.allowed || typeof actions.recoverProvider !== 'function') {
      return buildFaultRecord({
        origin,
        code: cls.code,
        status: FAULT_STATUSES.UNRESOLVED,
        evidence: cls.evidence,
        action: 'provider_policy',
        attempts: 0,
        verifyResult: { ok: false, stopReason: cap.stopReason },
      });
    }
    attempts = 1;
    const out = await actions.recoverProvider({ allowModelSwitch: cls.allowModelSwitch }).catch((e) => ({ ok: false, error: e?.message || String(e) }));
    const hasVerifiedContent = Boolean(out?.ok === true && out?.aiRequestId && String(out?.content || '').trim().length > 0);
    return buildFaultRecord({
      origin,
      code: cls.code,
      status: hasVerifiedContent ? FAULT_STATUSES.VERIFIED : FAULT_STATUSES.UNRESOLVED,
      evidence: cls.evidence,
      action: 'provider_recover_verify',
      attempts,
      verifyResult: out,
    });
  }

  if (origin === FAULT_ORIGINS.PRODUCT) {
    const cap = checkFaultBudget({ origin, attempts, elapsedMs: elapsed(), tokensUsed, budget });
    if (!cap.allowed || typeof actions.repairProduct !== 'function') {
      return buildFaultRecord({
        origin,
        code: cls.code,
        status: FAULT_STATUSES.UNRESOLVED,
        evidence: cls.evidence,
        action: 'product_repair_loop',
        attempts: 0,
        verifyResult: { ok: false, stopReason: cap.stopReason },
      });
    }
    attempts = 1;
    const rep = await actions.repairProduct().catch((e) => ({ ok: false, error: e?.message || String(e) }));
    const verify = typeof actions.verifyProduct === 'function'
      ? await actions.verifyProduct(rep).catch((e) => ({ ok: false, error: e?.message || String(e) }))
      : { ok: Boolean(rep?.ok && rep?.buildOk !== false && rep?.testsOk !== false) };
    const passed = Boolean(verify?.ok === true && verify?.buildOk !== false && verify?.testsOk !== false);
    return buildFaultRecord({
      origin,
      code: cls.code,
      status: passed ? FAULT_STATUSES.VERIFIED : FAULT_STATUSES.UNRESOLVED,
      evidence: cls.evidence,
      action: 'product_repair_loop',
      attempts,
      verifyResult: verify,
    });
  }

  // FAULT_ORIGINS.STATE
  const cap = checkFaultBudget({ origin, attempts, elapsedMs: elapsed(), tokensUsed, budget });
  if (!cap.allowed || typeof actions.retryState !== 'function') {
    return buildFaultRecord({
      origin,
      code: cls.code,
      status: FAULT_STATUSES.UNRESOLVED,
      evidence: cls.evidence,
      action: 'retry_state_op',
      attempts: 0,
      verifyResult: { ok: false },
    });
  }
  attempts = 1;
  const out = await actions.retryState().catch((e) => ({ ok: false, error: e?.message || String(e) }));
  return buildFaultRecord({
    origin,
    code: cls.code,
    status: out?.ok === true ? FAULT_STATUSES.VERIFIED : FAULT_STATUSES.UNRESOLVED,
    evidence: cls.evidence,
    action: 'retry_state_op',
    attempts,
    verifyResult: out,
  });
}

export function buildFaultRecord({
  faultId = randomUUID(),
  origin,
  code,
  status = FAULT_STATUSES.DETECTED,
  evidence = '',
  action = 'none',
  attempts = 0,
  verifyResult = null,
  userAction = null,
} = {}) {
  return {
    faultId,
    origin: VALID_ORIGINS.has(origin) ? origin : FAULT_ORIGINS.BUILDER,
    code: String(code || 'UNKNOWN_FAULT'),
    status: Object.values(FAULT_STATUSES).includes(status) ? status : FAULT_STATUSES.DETECTED,
    evidence: redactText(String(evidence || '')).slice(0, 400),
    action: String(action || 'none'),
    attempts: Math.max(0, Number(attempts || 0)),
    verifyResult: verifyResult ?? null,
    ...(userAction ? { userAction: String(userAction).slice(0, 300) } : {}),
  };
}

export function buildFaultSummary({ fault = null, job = null, lang = 'en' } = {}) {
  const f = fault || job?.result?.fault || job?.retry_meta?.fault || null;
  const origin = VALID_ORIGINS.has(f?.origin) ? f.origin : FAULT_ORIGINS.BUILDER;
  const code = String(f?.code || job?.retry_meta?.code || (job?.status === 'paused' ? 'JOB_PAUSED' : 'RUNTIME_ERROR'));
  const rawWhat = f?.evidence || job?.error || job?.result?.error || job?.result?.brief || code;
  const whatFailed = redactText(String(rawWhat || code)).replace(/\s+/g, ' ').trim().slice(0, 220);
  const originLabel = t(lang, `fault.origin.${origin}`);
  const attempts = Math.max(0, Number(f?.attempts ?? job?.retry_count ?? 0));
  const actionCode = String(f?.action || job?.retry_meta?.strategy || 'none').replace(/_/g, ' ');
  const tried = attempts > 0
    ? `${actionCode} (${attempts}x)`
    : `${actionCode} (0x)`;
  const rm = job?.retry_meta && typeof job.retry_meta === 'object' ? job.retry_meta : {};
  const checkpointId = rm.checkpointId || job?.result?.checkpointId || null;
  const checkpointPreserved = Boolean(
    checkpointId
    || (Array.isArray(rm.fileWrites) && rm.fileWrites.length > 0)
    || origin === FAULT_ORIGINS.BUILDER
    || job?.status === 'paused'
    || job?.status === 'WAITING_RETRY',
  );
  const userAction = f?.userAction
    ? redactText(String(f.userAction)).slice(0, 220)
    : (origin === FAULT_ORIGINS.ENV
      ? recommendEnvUserAction(code, whatFailed)
      : (origin === FAULT_ORIGINS.PROVIDER
        ? t(lang, 'recovery.bodySafe')
        : t(lang, 'recovery.bodySafe')));
  return {
    faultId: f?.faultId || null,
    origin,
    originLabel,
    code,
    status: f?.status || (job?.status === 'WAITING_RETRY' ? FAULT_STATUSES.DETECTED : FAULT_STATUSES.UNRESOLVED),
    whatFailed,
    tried,
    attempts,
    checkpointPreserved,
    checkpointLabel: checkpointPreserved ? t(lang, 'fault.checkpointSafe') : '-',
    checkpointId,
    userAction,
  };
}

export default {
  FAULT_ORIGINS,
  FAULT_STATUSES,
  DEFAULT_FAULT_BUDGETS,
  IDEMPOTENT_TOOL_NAMES,
  isIdempotentTool,
  checkFaultBudget,
  recommendEnvUserAction,
  executeFaultRecovery,
  tagOrigin,
  resolveFaultOrigin,
  classifyFault,
  buildFaultRecord,
  buildFaultSummary,
};

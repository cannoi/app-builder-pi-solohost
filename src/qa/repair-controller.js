/**
 * Unified Repair Controller (v1.36.0 — Phase 5).
 *
 * Centralizes repair budgeting, strict entry gating, prompt size budgeting,
 * validation/test diff guarding, fingerprint/strategy deduplication, and
 * conditional rollback that preserves already-passing changes.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { assessRepairEligibility } from '../jobs/repair-guard.js';
import { computeEvidenceFingerprint } from './evidence.js';
import { providerCodeFromError } from '../panel/provider-failure.js';

export const DEFAULT_REPAIR_BUDGET = Object.freeze({
  maxLoops: 2,
  maxAiCalls: 4,
  maxDeterministic: 3,
  maxElapsedMs: 240_000,
  maxNoCodeChangeRetries: 1,
  maxRepairPromptBytes: 8192,
});

/**
 * Single shared Task Budget counter consumed by pipeline, mission_task,
 * browser-repair-loop, and engineering/orchestrator/repair-loop.
 */
export function createTaskBudget({
  maxLoops = Number(process.env.IMPROVE_MAX_CORRECTIONS ?? DEFAULT_REPAIR_BUDGET.maxLoops),
  maxAiCalls = Number(process.env.TASK_MAX_AI_CALLS ?? DEFAULT_REPAIR_BUDGET.maxAiCalls),
  maxDeterministic = DEFAULT_REPAIR_BUDGET.maxDeterministic,
  maxElapsedMs = DEFAULT_REPAIR_BUDGET.maxElapsedMs,
} = {}) {
  const state = {
    startedAt: Date.now(),
    maxLoops: Math.max(0, Number(maxLoops)),
    maxAiCalls: Math.max(1, Number(maxAiCalls)),
    maxDeterministic: Math.max(0, Number(maxDeterministic)),
    maxElapsedMs: Math.max(10_000, Number(maxElapsedMs)),
    loopsUsed: 0,
    aiCallsUsed: 0,
    deterministicUsed: 0,
  };

  return {
    canAttemptLoop() {
      if (Date.now() - state.startedAt > state.maxElapsedMs) return false;
      return state.loopsUsed < state.maxLoops && state.aiCallsUsed < state.maxAiCalls;
    },
    canSpendAi() {
      if (Date.now() - state.startedAt > state.maxElapsedMs) return false;
      return state.aiCallsUsed < state.maxAiCalls;
    },
    consumeLoop() {
      state.loopsUsed += 1;
      return state.loopsUsed;
    },
    consumeAi(n = 1) {
      state.aiCallsUsed += Math.max(0, Number(n || 1));
      return state.aiCallsUsed;
    },
    refundAi(n = 1) {
      state.aiCallsUsed = Math.max(0, state.aiCallsUsed - Math.max(0, Number(n || 1)));
      return state.aiCallsUsed;
    },
    consumeDeterministic() {
      state.deterministicUsed += 1;
      return state.deterministicUsed;
    },
    remainingLoops() {
      return Math.max(0, state.maxLoops - state.loopsUsed);
    },
    remainingAiCalls() {
      return Math.max(0, state.maxAiCalls - state.aiCallsUsed);
    },
    snapshot() {
      return {
        ...state,
        elapsedMs: Date.now() - state.startedAt,
        remainingLoops: Math.max(0, state.maxLoops - state.loopsUsed),
        remainingAiCalls: Math.max(0, state.maxAiCalls - state.aiCallsUsed),
      };
    },
  };
}


function isExplicitlyTargetedBaselineFailure(goal = '', detail = '') {
  const request = String(goal || '').toLowerCase();
  const evidence = String(detail || '').toLowerCase();
  const asksForFix = /\b(fix|repair|resolve|debug|diagnose|correct)\b|sửa|khắc phục|điều tra.*lỗi|chẩn đoán.*lỗi/i.test(request);
  if (!asksForFix) return false;
  const domains = [
    { request: /upload|multipart|tải lên|tải ảnh|đăng ảnh/, evidence: /upload|multipart|file upload|tải lên|tải ảnh/ },
    { request: /login|log in|đăng nhập|xác thực|authentication|auth/, evidence: /login|authentication|auth|session|đăng nhập/ },
    { request: /image|photo|ảnh|hình ảnh|gallery|thư viện ảnh/, evidence: /image|photo|ảnh|gallery|multipart/ },
    { request: /database|sqlite|sql|cơ sở dữ liệu|lưu trữ/, evidence: /database|sqlite|sql|storage|lưu trữ/ },
    { request: /preview|runtime|khởi chạy|chạy ứng dụng/, evidence: /preview|runtime|server|process|khởi chạy/ },
    { request: /payment|billing|thanh toán|hóa đơn/, evidence: /payment|billing|checkout|thanh toán/ },
  ];
  return domains.some((domain) => domain.request.test(request) && domain.evidence.test(evidence));
}

/**
 * Strict Entry Gate (Spec Section 3.5):
 * Only allow AI code repair when:
 *   verdict === 'FAIL' && origin === 'APP' && relation === 'IN_SCOPE'
 *   && not duplicate (fingerprint + strategy) && budget remaining && AI configured.
 */
export function canAttemptRepair({
  qaEvidence = null,
  errorText = '',
  err = null,
  budget = null,
  seenFingerprints = null,
  strategy = 'default',
  hasAiConfigured = true,
  attempt = 0,
  maxAttempts = DEFAULT_REPAIR_BUDGET.maxLoops,
  requestedGoal = '',
} = {}) {
  const providerErr = err ? providerCodeFromError(err) : null;
  if (providerErr) {
    return {
      allow: false,
      allowAi: false,
      reasonCode: 'PROVIDER_BLOCKED',
      providerPaused: true,
      refundTurn: true,
      providerCode: providerErr,
      fingerprint: null,
      skipReason: `Provider blocked (${providerErr}) — paused without consuming repair budget.`,
    };
  }

  const checks = Array.isArray(qaEvidence?.checks) ? qaEvidence.checks : [];
  if (checks.length > 0) {
    const providerBlocked = checks.find((c) => c.origin === 'PROVIDER' && c.verdict === 'BLOCKED');
    if (providerBlocked) {
      return {
        allow: false,
        allowAi: false,
        reasonCode: 'PROVIDER_BLOCKED',
        providerPaused: true,
        refundTurn: true,
        fingerprint: providerBlocked.fingerprint,
        skipReason: providerBlocked.detail || 'AI provider unavailable/quota',
      };
    }

    const appInScopeFails = checks.filter((c) => {
      if (c.verdict !== 'FAIL' || c.origin !== 'APP') return false;
      if (c.relation === 'IN_SCOPE') return true;
      // A defect can be pre-existing relative to the project baseline yet still be
      // the exact defect the user explicitly asked us to fix. Do not let baseline
      // isolation suppress an explicitly targeted repair.
      return c.relation === 'PRE_EXISTING' && isExplicitlyTargetedBaselineFailure(requestedGoal, c.detail);
    });
    if (appInScopeFails.length === 0) {
      const preExisting = checks.some((c) => c.verdict === 'FAIL' && c.relation === 'PRE_EXISTING');
      const harness = checks.some((c) => c.origin === 'QA_HARNESS' && c.verdict === 'BLOCKED');
      const envMissing = checks.some((c) => c.origin === 'ENVIRONMENT' && c.verdict === 'NOT_TESTED');
      const code = harness
        ? 'QA_HARNESS_BLOCKED'
        : (envMissing ? 'ENVIRONMENT_NOT_TESTED' : (preExisting ? 'PRE_EXISTING_ONLY' : 'NO_IN_SCOPE_APP_FAIL'));
      return {
        allow: false,
        allowAi: false,
        reasonCode: code,
        isEnvFailure: envMissing || harness,
        preExistingOnly: preExisting,
        fingerprint: null,
        skipReason: `No IN_SCOPE APP failure to repair (${code}).`,
      };
    }

    const fpBase = appInScopeFails.map((c) => c.fingerprint).sort().join(':');
    const fp = computeEvidenceFingerprint({ kind: strategy, message: fpBase });
    const strategyKey = `${fp}::${strategy}`;
    if (seenFingerprints && (seenFingerprints.has(strategyKey) || seenFingerprints.has(fpBase))) {
      return {
        allow: false,
        allowAi: false,
        reasonCode: 'DUPLICATE_FINGERPRINT',
        duplicate: true,
        fingerprint: strategyKey,
        skipReason: `Identical IN_SCOPE failure fingerprint (${fpBase.slice(0, 12)}) repeated under strategy "${strategy}".`,
      };
    }

    if (budget && !budget.canAttemptLoop()) {
      return {
        allow: false,
        allowAi: false,
        reasonCode: 'BUDGET_EXHAUSTED',
        budgetReached: true,
        fingerprint: strategyKey,
        skipReason: 'Task repair budget exhausted.',
      };
    }
    if (!budget && Number(attempt) >= Number(maxAttempts)) {
      return {
        allow: false,
        allowAi: false,
        reasonCode: 'BUDGET_EXHAUSTED',
        budgetReached: true,
        fingerprint: strategyKey,
        skipReason: `Repair retry limit (${maxAttempts}) reached.`,
      };
    }
    if (!hasAiConfigured) {
      return {
        allow: false,
        allowAi: false,
        reasonCode: 'NO_AI_CONFIGURED',
        fingerprint: strategyKey,
        skipReason: 'No AI provider configured for repair.',
      };
    }

    return {
      allow: true,
      allowAi: true,
      reasonCode: 'ELIGIBLE',
      fingerprint: strategyKey,
      rawFingerprint: fpBase,
      targetChecks: appInScopeFails,
      skipReason: null,
    };
  }

  // Fallback to legacy errorText gate when qaEvidence checks are empty
  const legacy = assessRepairEligibility({
    errorText,
    err,
    seenFingerprints,
    attempt: budget ? budget.snapshot().loopsUsed : attempt,
    maxAttempts: budget ? budget.snapshot().maxLoops : maxAttempts,
  });
  const allowed = Boolean(legacy.allowAi && hasAiConfigured && (!budget || budget.canAttemptLoop()));
  return {
    allow: allowed,
    allowAi: allowed,
    reasonCode: allowed ? 'ELIGIBLE' : (legacy.isProviderError ? 'PROVIDER_BLOCKED' : (legacy.duplicate ? 'DUPLICATE_FINGERPRINT' : 'SKIPPED')),
    providerPaused: Boolean(legacy.isProviderError),
    refundTurn: Boolean(legacy.isProviderError),
    isEnvFailure: Boolean(legacy.isEnvFailure),
    duplicate: Boolean(legacy.duplicate),
    budgetReached: Boolean(legacy.budgetReached || (budget && !budget.canAttemptLoop())),
    fingerprint: legacy.fingerprint,
    skipReason: legacy.skipReason,
  };
}

/**
 * Truncate arbitrary UTF-8 text cleanly below maxBytes.
 */
function clampUtf8(str, maxBytes) {
  const s = String(str || '');
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(s.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return s.slice(0, lo);
}

/**
 * Build compact repair context strictly capped at <= 8 KB (Spec Section 3.5).
 * Includes ONLY IN_SCOPE failing checks, relevant source line windows (+-20 lines),
 * recent failed diff file names, and guidance. Never dumps the entire repo.
 */
export async function buildCompactRepairContext({
  qaEvidence = null,
  failureEvidence = '',
  changedFiles = [],
  sourceDir = null,
  regressed = false,
  maxBytes = DEFAULT_REPAIR_BUDGET.maxRepairPromptBytes,
} = {}) {
  const checks = Array.isArray(qaEvidence?.checks) ? qaEvidence.checks : [];
  const inScopeFails = checks.filter(
    (c) => c.verdict === 'FAIL' && c.origin === 'APP' && c.relation === 'IN_SCOPE',
  );

  const lines = [];
  if (inScopeFails.length) {
    lines.push('IN-SCOPE APP FAILURES:');
    for (const c of inScopeFails.slice(0, 6)) {
      lines.push(`- [${c.layer}/${c.severity}] ${c.id}: ${String(c.detail || '').slice(0, 600)}`);
    }
  }
  if (failureEvidence) {
    const rawEv = String(failureEvidence).trim();
    const stderrIdx = rawEv.indexOf('SERVER STDERR TAIL');
    const accIdx = rawEv.indexOf('FAILED ACCEPTANCE CRITERIA');
    const parts = [];
    if (accIdx >= 0) parts.push(rawEv.slice(accIdx, accIdx + 1200).trim());
    if (stderrIdx >= 0) parts.push(rawEv.slice(stderrIdx, stderrIdx + 1400).trim());
    const snippet = parts.length ? parts.join('\n\n') : rawEv.slice(0, inScopeFails.length ? 1600 : 2600);
    if (snippet) {
      lines.push(inScopeFails.length ? `FAILURE EVIDENCE:\n${snippet}` : `FAILURE EVIDENCE:\n${snippet}`);
    }
  }

  if (changedFiles.length) {
    lines.push(`FILES MODIFIED LAST ATTEMPT: ${changedFiles.slice(0, 8).join(', ')}`);
  }
  lines.push(
    regressed
      ? 'ROLLBACK NOTE: Regressed patch was reverted; fix the failure without repeating the regression.'
      : 'WORKSPACE NOTE: Passing changes were preserved. Fix only the failing root cause above.',
  );

  // Extract narrow +-20 line window for any explicitly referenced file:line
  if (sourceDir && failureEvidence) {
    const match = String(failureEvidence).match(/([A-Za-z0-9_./-]+\.(?:m?js|cjs|html|css)):(\d+)/);
    if (match) {
      const rel = match[1].replace(/^\/+/, '');
      const errLine = Math.max(1, Number(match[2] || 1));
      const body = await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => null);
      if (body != null) {
        const allLines = body.split('\n');
        const start = Math.max(0, errLine - 21);
        const end = Math.min(allLines.length, errLine + 20);
        const excerpt = allLines.slice(start, end).map((l, i) => `${start + i + 1}: ${l}`).join('\n');
        lines.push(`RELEVANT EXCERPT (${rel}:${start + 1}-${end}):\n${excerpt.slice(0, 2200)}`);
      }
    }
  }

  const header = lines.join('\n\n');
  const reserve = 64;
  return clampUtf8(header, Math.max(256, Number(maxBytes) - reserve));
}

const GUARDED_FILE_RE = /(?:^|\/)(?:tests?\/.*|.*\.test\.[cm]?js|.*validate.*\.[cm]?js|.*auth.*\.[cm]?js|.*security.*\.[cm]?js)$/i;
const SENSITIVE_RULE_RE = /\b(validate\w*|auth\w*|expect|assert)\b/i;

/**
 * Diff Guard (Spec Section 3.5):
 * Flags patches that weaken or strip existing validation/auth/test assertions
 * just to force a false PASS against QA probes.
 */
export async function inspectRepairDiffGuard(proposedFiles = [], {
  beforeLines = null,
  sourceDir = null,
  allowTestRuleEdits = false,
} = {}) {
  if (allowTestRuleEdits) return { ok: true, flagged: false, violations: [] };
  const list = Array.isArray(proposedFiles) ? proposedFiles : [];
  const violations = [];

  for (const f of list) {
    const rel = String(f?.path || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const nextContent = String(f?.content || '');
    if (!rel) continue;

    let prevContent = null;
    if (beforeLines instanceof Map && beforeLines.has(rel)) {
      const rawPrev = beforeLines.get(rel);
      prevContent = Array.isArray(rawPrev) ? rawPrev.join('\n') : String(rawPrev || '');
    } else if (sourceDir) {
      prevContent = await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => null);
    }

    if (prevContent == null) continue;
    if (prevContent === nextContent) continue;

    const prevSensitiveCount = (prevContent.match(/\b(?:validate\w*|auth\w*|expect|assert)\b/gi) || []).length;
    const nextSensitiveCount = (nextContent.match(/\b(?:validate\w*|auth\w*|expect|assert)\b/gi) || []).length;

    const isGuardedFile = GUARDED_FILE_RE.test(rel);
    const removedGuardLines = prevSensitiveCount > nextSensitiveCount && SENSITIVE_RULE_RE.test(prevContent);
    const neutralizedAssertion = isGuardedFile && (
      /assert\.(?:ok|equal|deepEqual)\(\s*true\s*\)|\.skip\(/i.test(nextContent) && !/\.skip\(/i.test(prevContent)
    );

    if (removedGuardLines || neutralizedAssertion || (isGuardedFile && SENSITIVE_RULE_RE.test(prevContent) && nextContent.length < prevContent.length * 0.6)) {
      violations.push({
        file: rel,
        code: 'DIFF_GUARD_WEAKENED_RULES',
        reason: neutralizedAssertion
          ? `Patch skipped/neutralized assertions in ${rel}`
          : `Patch removed or reduced validation/auth/assertion statements (${prevSensitiveCount} -> ${nextSensitiveCount}) in ${rel}`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    flagged: violations.length > 0,
    violations,
  };
}

/**
 * Conditional Rollback Decision (Spec Section 3.5):
 * Never wipe out working, passing progress (e.g., a verified dark mode) when
 * a subsequent repair attempt regresses or hits an unrelated failure.
 */
export function decideRollback({
  baselineScore = 0,
  currentScore = 0,
  bestCheckpoint = null,
  initialCheckpoint = null,
  currentPatchCheckpoint = null,
  regressed = false,
} = {}) {
  const hasImprovedBest = Boolean(
    bestCheckpoint?.snapshotId
    && Number(bestCheckpoint.score) > Number(baselineScore),
  );
  if (hasImprovedBest) {
    return {
      action: 'preserve_best',
      preservePartial: true,
      rollbackTargetId: bestCheckpoint.snapshotId,
      preservedFiles: Array.isArray(bestCheckpoint.files) ? [...bestCheckpoint.files] : [],
      reason: 'Preserving verified partial progress that improved over baseline.',
    };
  }
  if (regressed && currentPatchCheckpoint?.snapshot?.id) {
    return {
      action: 'rollback_increment',
      preservePartial: false,
      rollbackTargetId: currentPatchCheckpoint.snapshot.id,
      preservedFiles: [],
      reason: 'Rolled back only the regressed repair attempt.',
    };
  }
  const fallbackId = initialCheckpoint?.id || currentPatchCheckpoint?.snapshot?.id || null;
  return {
    action: fallbackId ? 'rollback_initial' : 'none',
    preservePartial: false,
    rollbackTargetId: fallbackId,
    preservedFiles: [],
    reason: fallbackId ? 'Restoring pre-task clean checkpoint.' : 'No checkpoint available.',
  };
}

export const REPAIR_STRATEGIES = Object.freeze([
  'targeted_patch',
  'dependency_and_contract_sync',
  'schema_or_route_alignment',
  'minimal_rollback_rewrite',
]);

function diagnoseFailureCategory(text = '', checks = []) {
  const combined = `${text} ${(checks || []).map((c) => `${c.id || ''} ${c.layer || ''} ${c.detail || ''}`).join(' ')}`;
  if (/SQLITE|schema|no such table|no such column|migration|Cannot\s+(?:GET|POST|PUT|DELETE|PATCH)\s+\/api\/|NO_DB_PERSISTENCE|SEED_DRIFT|API_4XX|API_5XX/i.test(combined)) {
    return {
      probableCause: 'Database schema, seed synchronization, or backend API route mismatch.',
      order: ['schema_or_route_alignment', 'targeted_patch', 'dependency_and_contract_sync', 'minimal_rollback_rewrite'],
    };
  }
  if (/ERR_MODULE_NOT_FOUND|Cannot find module|SyntaxError|ReferenceError|export|import|TypeError|does not provide an export/i.test(combined)) {
    return {
      probableCause: 'Broken import/export contract, missing symbol, or syntax error across modules.',
      order: ['dependency_and_contract_sync', 'targeted_patch', 'minimal_rollback_rewrite', 'schema_or_route_alignment'],
    };
  }
  return {
    probableCause: 'Localized runtime, UI rendering, or interaction logic defect in modified scope.',
    order: ['targeted_patch', 'dependency_and_contract_sync', 'schema_or_route_alignment', 'minimal_rollback_rewrite'],
  };
}

/**
 * Structured Repair Strategy Planner (v1.37.0 — Phase 4C).
 * Diagnoses error + probable cause -> checks evidence sufficiency -> picks an unused
 * named strategy for the current failure fingerprint -> returns BLOCKED when evidence
 * is insufficient, the failure is non-app (env/provider/harness), or all strategies failed.
 */
export function planRepairStrategy({
  qaEvidence = null,
  failureText = '',
  changedFiles = [],
  strategyHistory = [],
  attempt = 0,
  relevantMemory = null,
} = {}) {
  const checks = Array.isArray(qaEvidence?.checks) ? qaEvidence.checks : [];
  const providerBlocked = checks.find((c) => c.origin === 'PROVIDER' && c.verdict === 'BLOCKED');
  if (providerBlocked) {
    return {
      ok: false,
      blocked: true,
      blockedReason: 'PROVIDER_BLOCKED',
      strategy: null,
      evidenceSufficient: true,
      fingerprint: providerBlocked.fingerprint,
      errorSummary: providerBlocked.detail || 'AI provider blocked',
      probableCause: 'AI provider quota/rate-limit/outage — pause instead of modifying app code.',
      triedStrategies: [],
      rationale: 'Refusing to edit app code for a provider infrastructure block.',
    };
  }

  const appInScopeFails = checks.filter(
    (c) => c.verdict === 'FAIL' && c.origin === 'APP' && c.relation === 'IN_SCOPE',
  );
  const nonAppOnly = checks.length > 0 && appInScopeFails.length === 0 && checks.some(
    (c) => (c.origin === 'ENVIRONMENT' || c.origin === 'QA_HARNESS' || c.relation === 'PRE_EXISTING')
      && (c.verdict === 'FAIL' || c.verdict === 'BLOCKED' || c.verdict === 'NOT_TESTED'),
  );
  if (nonAppOnly) {
    const first = checks.find((c) => c.verdict !== 'PASS') || checks[0];
    return {
      ok: false,
      blocked: true,
      blockedReason: first?.relation === 'PRE_EXISTING' ? 'PRE_EXISTING_ONLY' : 'ENVIRONMENT_OR_HARNESS_FAILURE',
      strategy: null,
      evidenceSufficient: true,
      fingerprint: first?.fingerprint || null,
      errorSummary: first?.detail || 'Non-app failure',
      probableCause: `Failure originated outside current app edit (${first?.origin}/${first?.relation}).`,
      triedStrategies: [],
      rationale: 'Do not edit app code for environment, QA harness, or pre-existing failures.',
    };
  }

  const cleanText = String(failureText || '').trim();
  const hasEvidence = appInScopeFails.length > 0 || cleanText.length >= 8;
  if (!hasEvidence) {
    return {
      ok: false,
      blocked: true,
      blockedReason: 'INSUFFICIENT_EVIDENCE',
      strategy: null,
      evidenceSufficient: false,
      fingerprint: null,
      errorSummary: '',
      probableCause: 'Insufficient diagnostic evidence to select a safe repair strategy.',
      triedStrategies: [],
      rationale: 'Collect failing logs, browser telemetry, or reproduction steps before editing code.',
    };
  }

  const errorSummary = appInScopeFails.length
    ? appInScopeFails.slice(0, 3).map((c) => `[${c.layer}] ${c.detail || c.id}`).join(' | ').slice(0, 400)
    : cleanText.slice(0, 400);
  const fp = appInScopeFails.length
    ? appInScopeFails.map((c) => c.fingerprint).sort().join(':')
    : computeEvidenceFingerprint({ kind: 'repair', message: cleanText, file: (changedFiles || [])[0] || '' });

  const history = Array.isArray(strategyHistory) ? strategyHistory : [];
  const triedStrategies = [...new Set(
    history
      .filter((h) => h && h.strategy && (!h.fingerprint || h.fingerprint === fp))
      .map((h) => String(h.strategy)),
  )];

  const { probableCause, order } = diagnoseFailureCategory(cleanText, appInScopeFails);

  // Incorporate selective verified Project Memory: avoid failed strategies, prioritize verified fixes
  const memLessons = Array.isArray(relevantMemory?.lessons) ? relevantMemory.lessons : [];
  const avoidedFromMemory = new Set();
  let preferredFromMemory = null;
  let memoryHint = null;
  for (const lesson of memLessons) {
    if (!lesson || lesson.stale === true) continue;
    if (lesson.avoidStrategy && typeof lesson.avoidStrategy === 'string') {
      avoidedFromMemory.add(lesson.avoidStrategy);
    }
    if (lesson.kind === 'verified_fix' && lesson.strategy && REPAIR_STRATEGIES.includes(lesson.strategy)) {
      const fpMatch = !lesson.fingerprint || lesson.fingerprint === fp;
      if (fpMatch && !triedStrategies.includes(lesson.strategy) && !avoidedFromMemory.has(lesson.strategy)) {
        preferredFromMemory = lesson.strategy;
        memoryHint = {
          lessonId: lesson.id || null,
          kind: lesson.kind,
          strategy: lesson.strategy,
          summary: String(lesson.summary || '').slice(0, 180),
        };
        break;
      }
    }
  }
  const orderedWithMemory = preferredFromMemory
    ? [preferredFromMemory, ...order.filter((s) => s !== preferredFromMemory)]
    : order;
  const chosen = orderedWithMemory.find((s) => !triedStrategies.includes(s) && !avoidedFromMemory.has(s))
    || orderedWithMemory.find((s) => !triedStrategies.includes(s))
    || null;

  if (!chosen) {
    return {
      ok: false,
      blocked: true,
      blockedReason: 'STRATEGIES_EXHAUSTED',
      strategy: null,
      evidenceSufficient: true,
      fingerprint: fp,
      errorSummary,
      probableCause,
      triedStrategies,
      ...(avoidedFromMemory.size ? { avoidedFromMemory: [...avoidedFromMemory] } : {}),
      rationale: `All ${REPAIR_STRATEGIES.length} distinct repair strategies were already attempted for this failure fingerprint.`,
    };
  }

  return {
    ok: true,
    blocked: false,
    blockedReason: null,
    strategy: chosen,
    evidenceSufficient: true,
    fingerprint: fp,
    errorSummary,
    probableCause,
    triedStrategies,
    ...(avoidedFromMemory.size ? { avoidedFromMemory: [...avoidedFromMemory] } : {}),
    ...(memoryHint ? { memoryHint } : {}),
    attempt: Number(attempt || 0),
    rationale: `Selected "${chosen}" (${probableCause}) after excluding [${triedStrategies.join(', ') || 'none'}]${memoryHint ? ' [guided by verified memory]' : ''}.`,
  };
}

export default {
  DEFAULT_REPAIR_BUDGET,
  REPAIR_STRATEGIES,
  createTaskBudget,
  canAttemptRepair,
  planRepairStrategy,
  buildCompactRepairContext,
  inspectRepairDiffGuard,
  decideRollback,
};

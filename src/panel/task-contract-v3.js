/**
 * Hybrid v1.43.0 — Task Contract v3 (H3).
 *
 * Makes every plan task self-contained so switching models (or retrying after flaky AI calls)
 * preserves continuity without losing requirements or context:
 *   - goal, acceptance[] (machine-checkable), targets[] (verified), constraints[], doNotTouch[]
 *   - contextDigest <= 1,500 chars built from recon + project + priorResults
 *   - priorResults[] recorded by the SYSTEM (never self-reported by AI)
 *   - outputSchema + concrete retryPrompt on invalid JSON
 *   - idempotent: true with checkpoint metadata
 *   - smaller maxFiles for weak/free models
 *   - preserves requirementsMatrix from plan spec v2
 */
export const MAX_CONTEXT_DIGEST_CHARS = 3500;
export const DEFAULT_MAX_FILES_STRONG = 6;
export const DEFAULT_MAX_FILES_WEAK = 2;

export const DEFAULT_TASK_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  requiredOneOf: ['files', 'edits', 'need_files'],
  properties: {
    files: 'Array<{ path: string, content: string }>',
    edits: 'Array<{ path: string, search: string, replace: string }>',
    need_files: 'string[]',
    root_cause: 'string',
    explanation: 'string',
  },
});

export function buildContextDigest({
  project = null,
  recon = null,
  priorResults = [],
  attachments = '',
  language = 'en',
  maxChars = MAX_CONTEXT_DIGEST_CHARS,
} = {}) {
  const parts = [];
  if (project?.name || project?.idea) {
    parts.push(`App: ${String(project.name || '').trim() || 'App'} — ${String(project.idea || '').slice(0, 220)}`);
  }
  if (language) parts.push(`Lang: ${language}`);
  if (recon?.stack || recon?.architecture) {
    parts.push(`Arch: ${String(recon.architecture || recon.stack).slice(0, 200)}`);
  }
  if (Array.isArray(recon?.routes) && recon.routes.length) {
    parts.push(`APIs: ${recon.routes.slice(0, 10).join(', ')}`);
  }
  if (recon?.theme || recon?.conventions) {
    parts.push(`Style: ${String(recon.theme || recon.conventions).slice(0, 160)}`);
  }
  const files = Array.isArray(recon?.files) ? recon.files.slice(0, 16).map((f) => (typeof f === 'string' ? f : f?.path)).filter(Boolean) : [];
  if (files.length) parts.push(`Files: ${files.join(', ')}`);
  if (Array.isArray(priorResults) && priorResults.length) {
    const recent = priorResults.slice(-4).map((r) => {
      const ch = Array.isArray(r.filesChanged) ? r.filesChanged.slice(0, 4).join(',') : '';
      return `${r.taskId}:${r.status}${ch ? `[${ch}]` : ''}`;
    });
    parts.push(`Prior: ${recent.join('; ')}`);
  }
  // v1.43.1: what the user attached (read by the Panel) — compact so it survives every model switch.
  const attach = String(attachments || '').replace(/\s+/g, ' ').trim();
  if (attach) parts.push(`Docs: ${attach.replace(/^ATTACHMENT DIGEST[^:]*:\s*/i, '').slice(0, 420)}`);
  const text = parts.join('\n').trim();
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function normalizeAcceptanceList(rawAcceptance = []) {
  const arr = Array.isArray(rawAcceptance) ? rawAcceptance : [];
  return arr
    .map((item, idx) => {
      if (typeof item === 'string') {
        return { id: `ac-${idx + 1}`, check: 'assertion', description: item.trim() };
      }
      if (item && typeof item === 'object') {
        return {
          id: String(item.id || `ac-${idx + 1}`),
          check: String(item.check || item.type || 'assertion'),
          description: String(item.description || item.label || item.criterion || '').trim(),
          ...(item.target ? { target: String(item.target) } : {}),
        };
      }
      return null;
    })
    .filter((a) => a && a.description);
}

export function buildTaskContractV3({
  task = {},
  spec = null,
  verifiedTargets = [],
  contextDigest = '',
  priorResults = [],
  requirementsMatrix = [],
  constraints = [],
  doNotTouch = [],
  modelTier = 'A',
  checkpoint = null,
  outputSchema = DEFAULT_TASK_OUTPUT_SCHEMA,
  capabilityProfile = null,
  planningStrategy = null,
  lockedPaths = [],
  originalGoal = '',
  evidenceSummary = null,
  diagnosisContext = null,
  requirementRef = '',
  rootCauseRef = null,
  affectedComponents = [],
  diagnosisEvidence = [],
  regressionTests = [],
} = {}) {
  const capLevel = capabilityProfile?.capabilityLevel || null;
  const isWeakModel = capLevel
    ? capLevel === 'weak'
    : (modelTier === 'C' || modelTier === 'free' || modelTier === 'weak');
  const maxFiles = isWeakModel
    ? DEFAULT_MAX_FILES_WEAK
    : (Number(capabilityProfile?.maxFilesPerBatch) > 0 ? Number(capabilityProfile.maxFilesPerBatch) : DEFAULT_MAX_FILES_STRONG);
  const targets = [...new Set(
    (Array.isArray(verifiedTargets) && verifiedTargets.length ? verifiedTargets : (task.targets || task.files || []))
      .map((p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').trim())
      .filter(Boolean)
  )].slice(0, maxFiles);

  const safeDigest = String(contextDigest || '').slice(0, isWeakModel ? Math.min(1500, MAX_CONTEXT_DIGEST_CHARS) : MAX_CONTEXT_DIGEST_CHARS);
  const safePrior = (Array.isArray(priorResults) ? priorResults : []).slice(-8).map((r) => ({
    taskId: String(r.taskId || ''),
    status: String(r.status || 'unknown'),
    filesChanged: Array.isArray(r.filesChanged) ? r.filesChanged.slice(0, 12) : [],
    decisions: Array.isArray(r.decisions) ? r.decisions.slice(0, 6) : [],
    checkResults: Array.isArray(r.checkResults) ? r.checkResults.slice(0, 6) : [],
    recordedBy: 'system',
  }));
  const normalizedAcceptance = normalizeAcceptanceList(task.acceptance || spec?.acceptance || []);
  const taskId = String(task.id || spec?.id || 'task');
  const effAffected = (Array.isArray(affectedComponents) && affectedComponents.length)
    ? affectedComponents
    : (Array.isArray(diagnosisContext?.affectedComponents) ? diagnosisContext.affectedComponents : []);
  const effDiagEv = (Array.isArray(diagnosisEvidence) && diagnosisEvidence.length)
    ? diagnosisEvidence
    : (Array.isArray(diagnosisContext?.diagnosisEvidence) ? diagnosisContext.diagnosisEvidence : []);
  const effRegTests = (Array.isArray(regressionTests) && regressionTests.length)
    ? regressionTests
    : (Array.isArray(diagnosisContext?.regressionTests) ? diagnosisContext.regressionTests : []);
  const safeAffected = [...new Set(effAffected.map(String).filter(Boolean))].slice(0, 24);
  const safeDiagEvidence = effDiagEv.map(String).filter(Boolean).slice(0, 16);
  const safeRegressionTests = [...new Set(effRegTests.map(String).filter(Boolean))].slice(0, 16);
  const safeReqRef = String(requirementRef || diagnosisContext?.requirementRef || '').trim().slice(0, 300);
  const safeRootCauseRef = (rootCauseRef || diagnosisContext?.rootCauseRef)
    ? String(rootCauseRef || diagnosisContext.rootCauseRef).trim().slice(0, 500)
    : null;
  const toolGuidance = {
    preferOneFilePerCall: isWeakModel || capabilityProfile?.supportsTools === false,
    useSearchReplace: true,
    parallelBatchAllowed: !isWeakModel && capabilityProfile?.multiFileSynthesis !== false,
    verifyEveryTask: true,
  };

  return {
    contractVersion: 3,
    taskId,
    goal: String(task.goal || task.title || task.prompt || spec?.goal || '').trim(),
    acceptance: normalizedAcceptance,
    targets,
    constraints: [...new Set([
      ...(Array.isArray(constraints) ? constraints : []),
      ...(Array.isArray(spec?.constraints) ? spec.constraints : []),
      `Touch at most ${maxFiles} file(s) in this task.`,
    ])],
    doNotTouch: [...new Set([
      '.env',
      ...(Array.isArray(doNotTouch) ? doNotTouch : []),
      ...(Array.isArray(spec?.doNotTouch) ? spec.doNotTouch : []),
      ...(Array.isArray(lockedPaths) ? lockedPaths.slice(0, 40) : []),
    ])],
    contextDigest: safeDigest,
    priorResults: safePrior,
    requirementsMatrix: Array.isArray(requirementsMatrix) ? requirementsMatrix : (Array.isArray(spec?.requirementsMatrix) ? spec.requirementsMatrix : []),
    outputSchema,
    idempotent: true,
    checkpoint: checkpoint || { snapshotId: null, createdAt: null },
    maxFiles,
    modelTier: capabilityProfile?.modelTier || modelTier,
    toolGuidance,
    ...(originalGoal ? { originalGoal: String(originalGoal).slice(0, 1000) } : {}),
    ...(capabilityProfile ? { capabilityLevel: capabilityProfile.capabilityLevel, capabilityBasis: capabilityProfile.basis } : {}),
    ...(planningStrategy ? { planningStrategyMode: planningStrategy.mode } : {}),
    ...(evidenceSummary ? { evidenceSummary } : {}),
    ...(safeReqRef ? { requirementRef: safeReqRef } : {}),
    ...(safeRootCauseRef ? { rootCauseRef: safeRootCauseRef } : {}),
    ...(safeAffected.length ? { affectedComponents: safeAffected } : {}),
    ...(safeDiagEvidence.length ? { diagnosisEvidence: safeDiagEvidence } : {}),
    ...(safeRegressionTests.length ? { regressionTests: safeRegressionTests } : {}),
    taskLinks: {
      taskId,
      goalRef: String(originalGoal || spec?.goal || task.goal || '').slice(0, 160),
      acceptanceIds: normalizedAcceptance.map((a) => a.id),
      ...(safeReqRef ? { requirementRef: safeReqRef } : {}),
      ...(safeRootCauseRef ? { rootCauseRef: safeRootCauseRef } : {}),
      ...(safeAffected.length ? { affectedComponents: safeAffected } : {}),
      ...(safeRegressionTests.length ? { regressionTests: safeRegressionTests } : {}),
    },
  };
}

export function validateTaskContractOutput(rawJson, outputSchema = DEFAULT_TASK_OUTPUT_SCHEMA) {
  const errors = [];
  if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
    errors.push('Output must be a JSON object.');
  } else {
    const reqAny = Array.isArray(outputSchema?.requiredOneOf) ? outputSchema.requiredOneOf : ['files', 'edits', 'need_files'];
    const hasAny = reqAny.some((k) => Array.isArray(rawJson[k]));
    if (!hasAny) errors.push(`JSON must include at least one array field: ${reqAny.join(', ')}.`);
    if (Array.isArray(rawJson.files)) {
      rawJson.files.forEach((f, i) => {
        if (!f || typeof f.path !== 'string' || typeof f.content !== 'string') {
          errors.push(`files[${i}] requires string "path" and "content".`);
        }
      });
    }
    if (Array.isArray(rawJson.edits)) {
      rawJson.edits.forEach((e, i) => {
        if (!e || typeof e.path !== 'string' || (typeof e.content !== 'string' && (typeof e.search !== 'string' || typeof e.replace !== 'string'))) {
          errors.push(`edits[${i}] requires "path" plus {search, replace} or {content}.`);
        }
      });
    }
  }
  const ok = errors.length === 0;
  return {
    ok,
    errors,
    retryPrompt: ok ? '' : `Your previous JSON violated Task Contract v3: ${errors.join(' ')} Reply ONLY with valid JSON matching the schema.`,
  };
}

/**
 * Append a system-recorded result from a completed task (never trusting AI self-report).
 */
export function recordPriorTaskResult(priorResults = [], {
  taskId = '',
  status = 'done',
  filesChanged = [],
  decisions = [],
  checkResults = [],
} = {}) {
  const next = Array.isArray(priorResults) ? [...priorResults] : [];
  next.push({
    taskId: String(taskId || ''),
    status: String(status || 'done'),
    filesChanged: [...new Set((filesChanged || []).map(String).filter(Boolean))].slice(0, 20),
    decisions: (decisions || []).map(String).filter(Boolean).slice(0, 8),
    checkResults: (checkResults || []).map(String).filter(Boolean).slice(0, 8),
    recordedBy: 'system',
    at: new Date().toISOString(),
  });
  return next.slice(-12);
}

export const MAX_HANDOFF_CHARS_STRONG = 9000;
export const MAX_HANDOFF_CHARS_WEAK = 3000;

export const RETURN_REPORT_SCHEMA = Object.freeze({
  type: 'object',
  required: ['filesChanged', 'assumptions', 'unverified', 'decisionsMade', 'risks', 'nextSuggestions'],
});

/**
 * Handoff Packet v2 (v1.44.0): structured, budget-capped Panel -> Builder handoff payload.
 * When trimming is required, drops lowest-priority fields first:
 *   style -> attachments -> evidence -> facts -> scope -> acceptance (acceptance is preserved last).
 */
export function buildHandoffPacketV2({
  intent = '',
  taskKind = 'edit',
  facts = [],
  decisions = [],
  acceptance = [],
  scope = {},
  evidence = [],
  attachments = '',
  style = '',
  outputSchema = DEFAULT_TASK_OUTPUT_SCHEMA,
  modelTier = 'A',
  capabilityProfile = null,
  sourceHash = '',
} = {}) {
  const capLevel = capabilityProfile?.capabilityLevel || null;
  const isWeak = capLevel
    ? capLevel === 'weak'
    : (modelTier === 'C' || modelTier === 'free' || modelTier === 'weak');
  const maxTargets = isWeak ? 2 : (Number(capabilityProfile?.maxFilesPerBatch) > 0 ? Number(capabilityProfile.maxFilesPerBatch) : 6);
  const budgetChars = isWeak ? MAX_HANDOFF_CHARS_WEAK : MAX_HANDOFF_CHARS_STRONG;
  const toolGuidance = {
    preferOneFilePerCall: isWeak || capabilityProfile?.supportsTools === false,
    useSearchReplace: true,
    parallelBatchAllowed: !isWeak && capabilityProfile?.multiFileSynthesis !== false,
    verifyEveryTask: true,
  };

  const packet = {
    version: 2,
    intent: String(intent || '').trim().slice(0, 600),
    taskKind: String(taskKind || 'edit'),
    ...(sourceHash ? { sourceHash: String(sourceHash).slice(0, 40) } : {}),
    acceptance: normalizeAcceptanceList(acceptance),
    scope: {
      targets: Array.isArray(scope?.targets) ? scope.targets.map(String).slice(0, maxTargets) : [],
      doNotTouch: Array.isArray(scope?.doNotTouch) ? scope.doNotTouch.map(String).slice(0, 12) : ['.env'],
    },
    decisions: (Array.isArray(decisions) ? decisions : []).map(String).filter(Boolean).slice(0, 12),
    facts: (Array.isArray(facts) ? facts : []).map(String).filter(Boolean).slice(0, 20),
    evidence: (Array.isArray(evidence) ? evidence : []).map((e) => (typeof e === 'string' ? e : `${e?.id || 'ev'}: ${e?.summary || ''}`)).filter(Boolean).slice(0, 12),
    attachments: String(attachments || '').replace(/\s+/g, ' ').trim().slice(0, 1400),
    style: String(style || '').trim().slice(0, 400),
    outputSchema,
    budgetChars,
    toolGuidance,
    ...(capabilityProfile ? { capabilityLevel: capabilityProfile.capabilityLevel, capabilityBasis: capabilityProfile.basis } : {}),
  };

  const size = () => JSON.stringify(packet).length;
  if (size() > budgetChars) packet.style = '';
  if (size() > budgetChars) packet.attachments = packet.attachments.slice(0, 320);
  if (size() > budgetChars) packet.evidence = packet.evidence.slice(0, 4);
  if (size() > budgetChars) packet.facts = packet.facts.slice(0, 6);
  if (size() > budgetChars) packet.attachments = '';
  if (size() > budgetChars) packet.evidence = [];
  if (size() > budgetChars) packet.facts = packet.facts.slice(0, 3);
  if (size() > budgetChars) packet.decisions = packet.decisions.slice(0, 4);
  return {
    ...packet,
    actualChars: size(),
    withinBudget: size() <= budgetChars,
  };
}

/**
 * Validate a Builder -> Panel Return Report. Classifies all 7 outcome categories
 * BEFORE checking schema arrays so timeout / provider / infra / tool failures
 * are never mislabeled as invalid_output.
 */
export function validateReturnReport(raw = null, context = {}) {
  const fields = RETURN_REPORT_SCHEMA.required;
  const errItems = Array.isArray(raw?.errors) ? raw.errors : [];
  const errBlob = [
    context?.job?.error,
    raw?.summary,
    raw?.error,
    ...errItems.map((e) => `${e?.code || ''} ${e?.message || e || ''}`),
  ].filter(Boolean).join(' | ');

  // 1) Provider infrastructure failures (quota, auth, rate limit, unreachable)
  if (context?.providerInfra || /\b(?:AI_RATE_LIMIT|AI_QUOTA_EXHAUSTED|AI_AUTH_ERROR|AI_PROVIDER_UNAVAILABLE|insufficient_quota|rate[_\s-]?limit|http\s*429)\b/i.test(errBlob)) {
    return {
      ok: false,
      category: 'provider_failure',
      errors: [context?.providerInfra?.message || errBlob || 'AI provider unavailable'],
      report: null,
      retryPrompt: '',
      shouldReplan: false,
      shouldPauseForRetry: true,
      blocksDone: true,
    };
  }

  // 2) Timeout failures
  if (/\b(?:AI_TIMEOUT|TIMED_OUT|TIMEOUT)\b|timed out/i.test(errBlob)) {
    return {
      ok: false,
      category: 'timeout',
      errors: [errBlob || 'Task timed out'],
      report: null,
      retryPrompt: '',
      shouldReplan: false,
      shouldPauseForRetry: true,
      blocksDone: true,
    };
  }

  // 3) Host/disk/OS infrastructure failures
  if (/\b(?:ENOSPC|EACCES|EROFS|ENOMEM|SIGKILL|EPIPE|SQLITE_FULL)\b|no space left on device|disk full/i.test(errBlob)) {
    return {
      ok: false,
      category: 'infrastructure_failure',
      errors: [errBlob || 'Host infrastructure failure'],
      report: null,
      retryPrompt: '',
      shouldReplan: false,
      shouldPauseForRetry: true,
      blocksDone: true,
    };
  }

  // 4) Tool execution / no-write failures
  const hasToolErr = errItems.some((e) => /^(?:NO_TOOL_CALL|REPEATED_TOOL_BATCH|TOOL_|ALLOWED_SCOPE|EMPTY_OUTPUT)/i.test(String(e?.code || '')))
    || /\b(?:NO_TOOL_CALL|REPEATED_TOOL_BATCH|ALLOWED_SCOPE_VIOLATION)\b/i.test(errBlob)
    || (raw?.status === 'failed' && context?.writes === 0 && !Array.isArray(raw?.checks && raw.checks.some((c) => c?.pass === false)));
  if (hasToolErr || (Array.isArray(context?.toolTrace) && context.toolTrace.some((t) => t?.fatal === true))) {
    return {
      ok: false,
      category: 'tool_execution_failure',
      errors: [errBlob || 'Tool execution did not produce valid edits'],
      report: null,
      retryPrompt: '',
      shouldReplan: true,
      shouldPauseForRetry: false,
      blocksDone: true,
    };
  }

  // 5) Runtime/verification check failures (smoke test, syntax, DB/API roundtrip)
  const failedChecks = Array.isArray(raw?.checks) ? raw.checks.filter((c) => c && c.pass === false) : [];
  if (failedChecks.length > 0) {
    return {
      ok: false,
      category: 'verification_failure',
      errors: failedChecks.map((c) => `${c.name || 'check'}: ${c.detail || c.message || 'failed'}`),
      report: null,
      retryPrompt: '',
      shouldReplan: true,
      shouldPauseForRetry: false,
      blocksDone: true,
    };
  }

  // 6) Schema validation of structured Return Report arrays
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push('Return report must be a JSON object.');
  } else {
    for (const k of fields) {
      if (!Array.isArray(raw[k])) {
        errors.push(`"${k}" must be an array.`);
      }
    }
  }
  const ok = errors.length === 0;
  return {
    ok,
    category: ok ? 'completed' : 'invalid_output',
    errors,
    report: ok
      ? Object.fromEntries(fields.map((k) => [k, raw[k].map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 30)]))
      : null,
    retryPrompt: ok
      ? ''
      : `Your Return Report is invalid (${errors.join(' ')}). Reply ONLY with JSON containing arrays: ${fields.join(', ')}.`,
    shouldReplan: !ok,
    shouldPauseForRetry: false,
    blocksDone: !ok,
  };
}

/**
 * Simple deterministic contradiction check for requirementsMatrix rows.
 */
export function detectRequirementContradictions(rows = []) {
  const list = Array.isArray(rows) ? rows : [];
  const contradictions = [];
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9\u00c0-\u024f\u1e00-\u1eff ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const pairs = [
    [/\bno login\b|\bno auth\b|\bkhông đăng nhập\b|\bkhong dang nhap\b/, /\brequire login\b|\blogin required\b|\bbắt buộc đăng nhập\b|\bwith authentication\b/],
    [/\boffline only\b|\blocal only\b|\bchỉ offline\b/, /\bcloud sync\b|\bmulti-?user\b|\bđồng bộ cloud\b|\bnhiều người dùng\b/],
    [/\bno database\b|\bstateless\b|\bkhông cần database\b/, /\bsqlite\b|\bpostgres\b|\bpersist.*database\b|\blưu database\b/],
  ];
  for (let i = 0; i < list.length; i += 1) {
    const a = norm(list[i]?.text || list[i]?.requirement || list[i]);
    if (!a) continue;
    for (let j = i + 1; j < list.length; j += 1) {
      const b = norm(list[j]?.text || list[j]?.requirement || list[j]);
      if (!b) continue;
      for (const [re1, re2] of pairs) {
        if ((re1.test(a) && re2.test(b)) || (re2.test(a) && re1.test(b))) {
          contradictions.push({
            a: String(list[i]?.id || `req-${i + 1}`),
            b: String(list[j]?.id || `req-${j + 1}`),
            summary: `Potential conflict between "${String(list[i]?.text || list[i]).slice(0, 60)}" and "${String(list[j]?.text || list[j]).slice(0, 60)}"`,
          });
        }
      }
    }
  }
  return contradictions;
}

/**
 * Format Task Contract v3 diagnosis + impact + regression context for Builder's prompt.
 * Returns '' when contract lacks diagnosis/impact/regression fields and constraints/targets.
 */
export function formatTaskContractV3PromptBlock(contractV3 = null) {
  if (!contractV3 || typeof contractV3 !== 'object') return '';
  const hasDiag = Boolean(
    contractV3.rootCauseRef
    || contractV3.requirementRef
    || (Array.isArray(contractV3.affectedComponents) && contractV3.affectedComponents.length)
    || (Array.isArray(contractV3.diagnosisEvidence) && contractV3.diagnosisEvidence.length)
    || (Array.isArray(contractV3.regressionTests) && contractV3.regressionTests.length)
  );
  if (!hasDiag) return '';

  const lines = ['DIAGNOSIS-TO-PLAN EXECUTION CONTRACT (Contract v3):'];
  if (contractV3.requirementRef) lines.push(`- Requirement: ${String(contractV3.requirementRef).slice(0, 320)}`);
  if (contractV3.rootCauseRef) lines.push(`- Root Cause: ${String(contractV3.rootCauseRef).slice(0, 500)}`);
  if (Array.isArray(contractV3.diagnosisEvidence) && contractV3.diagnosisEvidence.length) {
    lines.push('- Verified Evidence:');
    for (const ev of contractV3.diagnosisEvidence.slice(0, 8)) {
      const ref = ev?.file ? `${ev.file}${ev.line ? `:${ev.line}` : ''}` : '';
      const txt = ev?.note || ev?.detail || ev?.reason || (typeof ev === 'string' ? ev : JSON.stringify(ev));
      lines.push(`  • ${ref ? `[${ref}] ` : ''}${String(txt).slice(0, 200)}`);
    }
  }
  if (Array.isArray(contractV3.affectedComponents) && contractV3.affectedComponents.length) {
    lines.push(`- Affected Components & Impact: ${contractV3.affectedComponents.slice(0, 12).join(', ')}`);
  }
  if (Array.isArray(contractV3.targets) && contractV3.targets.length) {
    lines.push(`- Primary Files to Change: ${contractV3.targets.slice(0, 10).join(', ')}`);
  }
  if (Array.isArray(contractV3.constraints) && contractV3.constraints.length) {
    lines.push(`- Constraints: ${contractV3.constraints.slice(0, 8).join(' | ')}`);
  }
  if (Array.isArray(contractV3.doNotTouch) && contractV3.doNotTouch.length) {
    lines.push(`- Do Not Touch: ${contractV3.doNotTouch.slice(0, 12).join(', ')}`);
  }
  if (Array.isArray(contractV3.regressionTests) && contractV3.regressionTests.length) {
    lines.push('- Required Regression Tests (must verify fix + unaffected callers):');
    for (const rt of contractV3.regressionTests.slice(0, 8)) {
      lines.push(`  • ${String(rt).slice(0, 200)}`);
    }
  }
  return lines.join('\n');
}

export default {
  MAX_CONTEXT_DIGEST_CHARS,
  MAX_HANDOFF_CHARS_STRONG,
  MAX_HANDOFF_CHARS_WEAK,
  DEFAULT_MAX_FILES_STRONG,
  DEFAULT_MAX_FILES_WEAK,
  DEFAULT_TASK_OUTPUT_SCHEMA,
  RETURN_REPORT_SCHEMA,
  buildContextDigest,
  normalizeAcceptanceList,
  buildTaskContractV3,
  validateTaskContractOutput,
  formatTaskContractV3PromptBlock,
  recordPriorTaskResult,
  buildHandoffPacketV2,
  validateReturnReport,
  detectRequirementContradictions,
};


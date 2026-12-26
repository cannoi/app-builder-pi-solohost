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
} = {}) {
  const isWeakModel = modelTier === 'C' || modelTier === 'free' || modelTier === 'weak';
  const maxFiles = isWeakModel ? DEFAULT_MAX_FILES_WEAK : DEFAULT_MAX_FILES_STRONG;
  const targets = [...new Set(
    (Array.isArray(verifiedTargets) && verifiedTargets.length ? verifiedTargets : (task.targets || task.files || []))
      .map((p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').trim())
      .filter(Boolean)
  )].slice(0, maxFiles);

  const safeDigest = String(contextDigest || '').slice(0, MAX_CONTEXT_DIGEST_CHARS);
  const safePrior = (Array.isArray(priorResults) ? priorResults : []).slice(-8).map((r) => ({
    taskId: String(r.taskId || ''),
    status: String(r.status || 'unknown'),
    filesChanged: Array.isArray(r.filesChanged) ? r.filesChanged.slice(0, 12) : [],
    decisions: Array.isArray(r.decisions) ? r.decisions.slice(0, 6) : [],
    checkResults: Array.isArray(r.checkResults) ? r.checkResults.slice(0, 6) : [],
    recordedBy: 'system',
  }));

  return {
    contractVersion: 3,
    taskId: String(task.id || spec?.id || 'task'),
    goal: String(task.goal || task.title || task.prompt || spec?.goal || '').trim(),
    acceptance: normalizeAcceptanceList(task.acceptance || spec?.acceptance || []),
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
    ])],
    contextDigest: safeDigest,
    priorResults: safePrior,
    requirementsMatrix: Array.isArray(requirementsMatrix) ? requirementsMatrix : (Array.isArray(spec?.requirementsMatrix) ? spec.requirementsMatrix : []),
    outputSchema,
    idempotent: true,
    checkpoint: checkpoint || { snapshotId: null, createdAt: null },
    maxFiles,
    modelTier,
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
  sourceHash = '',
} = {}) {
  const isWeak = modelTier === 'C' || modelTier === 'free' || modelTier === 'weak';
  const budgetChars = isWeak ? MAX_HANDOFF_CHARS_WEAK : MAX_HANDOFF_CHARS_STRONG;

  const packet = {
    version: 2,
    intent: String(intent || '').trim().slice(0, 600),
    taskKind: String(taskKind || 'edit'),
    ...(sourceHash ? { sourceHash: String(sourceHash).slice(0, 40) } : {}),
    acceptance: normalizeAcceptanceList(acceptance),
    scope: {
      targets: Array.isArray(scope?.targets) ? scope.targets.map(String).slice(0, isWeak ? 3 : 6) : [],
      doNotTouch: Array.isArray(scope?.doNotTouch) ? scope.doNotTouch.map(String).slice(0, 12) : ['.env'],
    },
    decisions: (Array.isArray(decisions) ? decisions : []).map(String).filter(Boolean).slice(0, 12),
    facts: (Array.isArray(facts) ? facts : []).map(String).filter(Boolean).slice(0, 20),
    evidence: (Array.isArray(evidence) ? evidence : []).map((e) => (typeof e === 'string' ? e : `${e?.id || 'ev'}: ${e?.summary || ''}`)).filter(Boolean).slice(0, 12),
    attachments: String(attachments || '').replace(/\s+/g, ' ').trim().slice(0, 1400),
    style: String(style || '').trim().slice(0, 400),
    outputSchema,
    budgetChars,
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
 * Validate a Builder -> Panel Return Report. Produces a concrete retry prompt for same-model retry
 * when required arrays are missing or malformed.
 */
export function validateReturnReport(raw = null) {
  const errors = [];
  const fields = RETURN_REPORT_SCHEMA.required;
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
    errors,
    report: ok
      ? Object.fromEntries(fields.map((k) => [k, raw[k].map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 30)]))
      : null,
    retryPrompt: ok
      ? ''
      : `Your Return Report is invalid (${errors.join(' ')}). Reply ONLY with JSON containing arrays: ${fields.join(', ')}.`,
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
  recordPriorTaskResult,
  buildHandoffPacketV2,
  validateReturnReport,
  detectRequirementContradictions,
};

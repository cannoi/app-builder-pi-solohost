/**
 * Hybrid v1.43.0 — AI Panel Observation-First Engine Router (H2).
 *
 * Strictly ordered decision gates (stops at first match):
 *   1. CONTROL   — approve / cancel / pause / resume (no AI call).
 *   2. ASK       — question/explanation; wins over CREATE/EDIT even when a plan is pending;
 *                  read-only tools allowed; NEVER creates plan or job.
 *   3. AMBIGUOUS — vague request with no actionable verb → single clarifying question with buttons.
 *   4. ACTION    — CREATE / EDIT / BUG: when a project exists, MUST observe first via
 *                  runPrePlanRecon + read-only tools; plan may only reference verified files.
 *
 * Also owns escalation tier selection (L0 → L1 → L2 → L3) and safe model failover policy
 * without hard-blocking small models by name.
 */
import { classifyPanelIntent, INTENTS } from './intent.js';
import { resolveBuilderEngine } from '../agent/agent-mode.js';

export const CONTROL_COMMANDS = Object.freeze({
  APPROVE: 'APPROVE',
  CANCEL: 'CANCEL',
  PAUSE: 'PAUSE',
  RESUME: 'RESUME',
});

/**
 * Hard allowlist of read-only tools permitted inside the AI Panel.
 * Write/mutation/shell tools MUST NEVER appear here.
 */
export const PANEL_READ_ONLY_TOOLS = Object.freeze([
  'list_files',
  'read_file',
  'search_text',
  'get_routes',
  'get_logs',
  'get_preview_status',
  'get_test_results',
  'get_metadata',
  'inspect_element',
]);

const PAUSE_RE = /^\s*(?:__PAUSE_MISSION__|pause(?:\s+plan|\s+mission)?|t[aạ]m\s+d[uừ]ng(?:\s+k[eế]\s+ho[aạ]ch|\s+plan)?|jeda(?:\s+rencana)?)\s*[.!]*$/iu;
const RESUME_RE = /^\s*(?:__RESUME_MISSION__|resume(?:\s+plan|\s+mission)?|continue(?:\s+plan|\s+mission)?|ti[eế]p\s+t[uụ]c(?:\s+k[eế]\s+ho[aạ]ch|\s+plan)?|lanjutkan(?:\s+rencana)?)\s*[.!]*$/iu;

const WRITE_TOOL_RE = /(?:write|edit|patch|delete|remove|unlink|mkdir|rename|mv|cp|exec|shell|bash|run_command|install|deploy|publish|git_push)/i;

export function isReadOnlyTool(toolName = '') {
  const n = String(toolName || '').trim();
  if (!n || WRITE_TOOL_RE.test(n)) return false;
  return PANEL_READ_ONLY_TOOLS.includes(n);
}

export function detectControlCommand(message = '') {
  const raw = String(message || '').trim();
  if (!raw) return null;
  if (PAUSE_RE.test(raw)) return CONTROL_COMMANDS.PAUSE;
  if (RESUME_RE.test(raw)) return CONTROL_COMMANDS.RESUME;
  const cls = classifyPanelIntent(raw);
  if (cls.intent === INTENTS.APPROVE) return CONTROL_COMMANDS.APPROVE;
  if (cls.intent === INTENTS.CANCEL) return CONTROL_COMMANDS.CANCEL;
  return null;
}

export function isAmbiguousActionRequest(message = '', intentInfo = {}) {
  const raw = String(message || '').trim();
  if (!raw) return true;
  if (raw.length <= 2) return true;
  // Very short generic prompts like "sửa đi", "fix", "do it", "làm đẹp hơn" without target detail
  if (intentInfo.intent === INTENTS.EDIT || intentInfo.intent === INTENTS.BUG) {
    const genericOnly = /^(?:fix|s[uử]a|s[uử]a\s+đi|s[uử]a\s+l[oỗ]i|improve|n[aâ]ng\s+c[aấ]p|l[aà]m\s+đ[eẹ]p|l[aà]m\s+l[aạ]i|update|c[aậ]p\s+nh[aậ]t|t[oố]i\s+[uư]u|perbaiki|ubah)[.!,\s]*$/iu;
    if (genericOnly.test(raw)) return true;
  }
  return false;
}

function buildVerifiedFileSet(recon = null, readResults = null) {
  const out = new Set();
  const add = (p) => {
    const clean = String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (clean && !clean.includes('..')) out.add(clean);
  };
  for (const f of (recon?.files || recon?.inventory || recon?.allFiles || [])) {
    if (typeof f === 'string') add(f);
    else if (f?.path) add(f.path);
  }
  for (const f of (readResults?.verifiedFiles || readResults?.files || [])) {
    if (typeof f === 'string') add(f);
    else if (f?.path) add(f.path);
  }
  return out;
}

/**
 * Reject any plan target that was NOT verified in recon/read observation evidence.
 */
export function verifyPlanTargets(plan = null, verifiedFiles = new Set()) {
  const allowed = verifiedFiles instanceof Set ? verifiedFiles : new Set(verifiedFiles || []);
  const invalid = [];
  const valid = [];
  const tasks = Array.isArray(plan?.tasks) ? plan.tasks : (Array.isArray(plan?.taskSpecs) ? plan.taskSpecs : []);
  for (const t of tasks) {
    const targets = Array.isArray(t?.targets) ? t.targets : (Array.isArray(t?.files) ? t.files : []);
    for (const raw of targets) {
      const clean = String(raw || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
      if (!clean) continue;
      if (allowed.size > 0 && !allowed.has(clean)) {
        invalid.push({ taskId: t.id || t.title || 'task', target: clean });
      } else {
        valid.push(clean);
      }
    }
  }
  return {
    ok: invalid.length === 0,
    valid: [...new Set(valid)],
    invalid,
  };
}

/**
 * Execute Panel routing decision (gates 1 → 4).
 */
export async function routePanelMessage({
  message = '',
  project = null,
  hasPendingPlan = false,
  isNewAppWorkspace = false,
  reconFn = null,
  readToolsFn = null,
} = {}) {
  const raw = String(message || '').trim();

  // Gate 1: Control commands — direct handling, 0 AI calls
  const control = detectControlCommand(raw);
  if (control) {
    return {
      route: 'CONTROL',
      control,
      createPlan: false,
      createJob: false,
      allowReadTools: false,
      allowWriteTools: false,
      evidence: null,
    };
  }

  // Gate 2: ASK always wins over CREATE/EDIT even with pending plan
  const intentInfo = classifyPanelIntent(raw, {
    hasPendingPlan,
    isNewAppWorkspace: isNewAppWorkspace || !project,
    hasProject: Boolean(project),
  });
  if (intentInfo.intent === INTENTS.ASK) {
    return {
      route: 'ASK',
      intent: INTENTS.ASK,
      confidence: intentInfo.confidence,
      reason: intentInfo.reason,
      createPlan: false,
      createJob: false,
      allowReadTools: Boolean(project),
      allowWriteTools: false,
      evidence: null,
    };
  }

  // Gate 3: Ambiguous directive → one clarifying question with buttons, never a write job
  if (isAmbiguousActionRequest(raw, intentInfo)) {
    return {
      route: 'AMBIGUOUS',
      intent: intentInfo.intent,
      createPlan: false,
      createJob: false,
      allowReadTools: false,
      allowWriteTools: false,
      needsClarification: true,
      suggestedChoices: [
        { id: 'fix_bug', labelKey: 'clarify.fixBug', fallback: 'Fix a bug' },
        { id: 'edit_ui', labelKey: 'clarify.editUi', fallback: 'Change layout or colors' },
        { id: 'add_feature', labelKey: 'clarify.addFeature', fallback: 'Add a new feature' },
      ],
      evidence: null,
    };
  }

  // Gate 4: CREATE / EDIT / BUG → observe first when a project exists
  let recon = null;
  let readResults = null;
  const requiresRecon = Boolean(project) && intentInfo.intent !== INTENTS.CREATE;
  if (requiresRecon) {
    if (typeof reconFn === 'function') {
      recon = await reconFn({ project, message: raw, intent: intentInfo.intent }).catch((err) => ({ error: String(err?.message || err), files: [] }));
    }
    if (typeof readToolsFn === 'function') {
      readResults = await readToolsFn({
        project,
        message: raw,
        intent: intentInfo.intent,
        allowedTools: PANEL_READ_ONLY_TOOLS,
        recon,
      }).catch((err) => ({ error: String(err?.message || err), verifiedFiles: [] }));
    }
  }
  const verifiedFiles = buildVerifiedFileSet(recon, readResults);

  return {
    route: 'ACTION',
    intent: intentInfo.intent,
    confidence: intentInfo.confidence,
    reason: intentInfo.reason,
    createPlan: true,
    createJob: false,
    allowReadTools: Boolean(project),
    allowWriteTools: false,
    requiresRecon,
    hasEvidence: !requiresRecon || verifiedFiles.size > 0 || Boolean(recon?.summary),
    verifiedFiles: [...verifiedFiles],
    evidence: requiresRecon ? { recon, readResults, verifiedFileCount: verifiedFiles.size } : null,
  };
}

/**
 * Escalation tier selector (L0 → L1 → L2 → L3).
 * Never hard-blocks small models by name — scales task size and engine path by capability.
 */
export function selectEscalationTier({
  engineMode = resolveBuilderEngine(),
  attempt = 0,
  failureFingerprint = '',
  prevFingerprint = '',
  taskKind = 'code',
  needsRuntimeObservation = false,
  modelTier = 'A',
  microFixCount = 0,
  maxMicroFixPerTask = 2,
} = {}) {
  if (engineMode === 'agent') {
    return {
      tier: 'L2',
      path: 'agent-tool-calling',
      maxRounds: 10,
      maxWrites: 16,
      lockModel: false,
      allowModelEscalation: true,
      preferStrongModel: true,
      expandWorkspace: true,
      reason: 'engine_agent_only',
    };
  }
  if (engineMode === 'pipeline') {
    if (attempt <= 0) return { tier: 'L0', path: 'pipeline-json', maxRounds: 2, maxWrites: 12, lockModel: true, allowModelEscalation: false, preferStrongModel: false, expandWorkspace: false, reason: 'pipeline_l0' };
    if (attempt === 1) return { tier: 'L1', path: 'pipeline-json', maxRounds: 2, maxWrites: 12, lockModel: true, allowModelEscalation: false, preferStrongModel: false, expandWorkspace: false, reason: 'pipeline_l1_evidence' };
    // Pipeline exhausted JSON attempts → still allow one strong tool-calling repair if budget remains
    if (microFixCount < maxMicroFixPerTask) {
      return {
        tier: 'L2',
        path: 'agent-tool-calling',
        maxRounds: 8,
        maxWrites: 14,
        lockModel: false,
        allowModelEscalation: true,
        preferStrongModel: true,
        expandWorkspace: true,
        reason: 'pipeline_escalate_strong_tools',
      };
    }
    return { tier: 'L3', path: 'stop-report', maxRounds: 0, maxWrites: 0, lockModel: true, allowModelEscalation: false, preferStrongModel: false, expandWorkspace: false, reason: 'pipeline_exhausted' };
  }

  // Hybrid mode
  const tier = String(modelTier || 'A').toUpperCase();
  const isWeakModel = tier === 'C' || tier === 'FREE' || tier === 'WEAK' || tier === 'D';
  const sameFingerprint = Boolean(failureFingerprint && prevFingerprint && failureFingerprint === prevFingerprint);

  if (attempt <= 0 && taskKind !== 'investigate' && !needsRuntimeObservation) {
    return {
      tier: 'L0',
      path: 'pipeline-json',
      maxRounds: 2,
      maxWrites: isWeakModel ? 4 : 10,
      lockModel: true,
      allowModelEscalation: false,
      preferStrongModel: false,
      expandWorkspace: false,
      reason: 'hybrid_l0_default',
    };
  }

  if (attempt === 1 && !needsRuntimeObservation && taskKind !== 'investigate' && !sameFingerprint && !isWeakModel) {
    return {
      tier: 'L1',
      path: 'pipeline-json',
      maxRounds: 2,
      maxWrites: 10,
      lockModel: true,
      allowModelEscalation: false,
      preferStrongModel: false,
      expandWorkspace: false,
      reason: 'hybrid_l1_evidence_retry',
    };
  }

  // Weak model OR repeated failure OR observation needed → escalate to strong tool-calling
  // (Do NOT stop weak models at L3 without giving a strong Tool-calling model a repair turn.)
  if (microFixCount < maxMicroFixPerTask) {
    const escalateStrong = isWeakModel || sameFingerprint || needsRuntimeObservation || attempt >= 2 || taskKind === 'investigate';
    return {
      tier: 'L2',
      path: escalateStrong ? 'agent-tool-calling' : 'micro-fix',
      maxRounds: escalateStrong ? 8 : 5,
      maxWrites: escalateStrong ? 14 : 8,
      lockModel: false,
      allowModelEscalation: true,
      preferStrongModel: true,
      expandWorkspace: true,
      reason: isWeakModel
        ? 'weak_model_escalate_strong_tools'
        : (sameFingerprint ? 'same_fingerprint_escalate' : (taskKind === 'investigate' ? 'investigate_requires_tools' : 'needs_runtime_observation')),
    };
  }

  return {
    tier: 'L3',
    path: 'stop-report',
    maxRounds: 0,
    maxWrites: 0,
    lockModel: true,
    allowModelEscalation: false,
    preferStrongModel: false,
    expandWorkspace: false,
    reason: 'micro_fix_cap_reached',
  };
}

/**
 * Only fail over to another model on hard provider errors (auth/quota/dead tool support).
 * NEVER switch models because of a single `no_tool_call` or schema glitch.
 */
export function shouldFailoverModel(err) {
  const code = String(err?.code || '').toUpperCase();
  const msg = String(err?.message || err || '');
  if (/NO_TOOL_CALL|SCHEMA_INVALID|NO_PROGRESS/i.test(code)) return false;
  if (/AUTH_ERROR|QUOTA_EXCEEDED|RATE_LIMIT|MODEL_UNAVAILABLE|NOT_FOUND|HTTP 401|HTTP 403|HTTP 404|HTTP 429|TOOL_CALL_UNSUPPORTED/i.test(`${code} ${msg}`)) {
    return true;
  }
  return false;
}

export default {
  CONTROL_COMMANDS,
  PANEL_READ_ONLY_TOOLS,
  isReadOnlyTool,
  detectControlCommand,
  isAmbiguousActionRequest,
  verifyPlanTargets,
  routePanelMessage,
  selectEscalationTier,
  shouldFailoverModel,
};

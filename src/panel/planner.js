/**
 * Panel Mission Planner (`PANEL_PLANNING`):
 * - Uses Brief + chosen Proposal + project digest + template hints (`templates/`)
 * - Validates strict TaskSpec schema
 * - Always includes a final verification/QA task
 * - Human-facing titles/summaries in user language; Builder `spec.goal` in English
 * - Supports replanning while preserving `passed` tasks and producing a diff
 */
import { extractJson } from '../utils/validate.js';
import { languageInstructionFor } from '../ai/language.js';
import { matchTemplates } from '../templates/library.js';
import { fenceUntrusted } from './prompts.js';
import { redactDeep, redactText } from './redact.js';
import { extractErrorFilePaths } from './scope.js';
import { DEFAULT_BUDGET, budgetForPlan } from './budget.js';
import { PI_SDK_RULEBOOK_SNIPPET, wantsPiIntegration } from '../pi-sdk/rulebook-snippet.js';
import { ensurePiIntegration } from '../pi-sdk/ensure-pi-integration.js';
import { buildProjectIntelligenceBrief } from '../agent/project-model.js';
import { cleanPlanTitle } from './intent.js';
import { buildContextDigest, buildTaskContractV3 } from './task-contract-v3.js';
import { shortLangCode } from '../shared/everyday-copy.js';
import {
  buildImplementationBlueprint,
  validateImplementationBlueprint,
  summarizeImplementationBlueprintForPlan,
} from '../blueprint/implementation-blueprint.js';
import {
  profileModelCapability,
  selectPlanningStrategy,
  buildPlanningCheckpoint,
  validateContractContinuity,
  summarizeEvidenceConfidence,
} from './adaptive-planning.js';
import { diagnosisToPlanContext } from './diagnosis.js';
import { deriveIntentBehaviorContract } from '../testing/intent-test-generator.js';

const VALID_RISKS = new Set(['low', 'medium', 'high']);
const MISSION_PROTECTED_PATHS = Object.freeze([
  '.env*',
  '.git/**',
  '.ssh/**',
  'node_modules/**',
  '**/*.pem',
  '**/*.key',
  '**/id_rsa*',
  '**/secrets.*',
  '**/credentials.*',
]);
const VERIFY_WORD = /(?<![\p{L}\p{N}])(?:verify|verification|qa|kiểm tra|kiểm thử|xác minh|nghiệm thu)(?![\p{L}\p{N}])/iu;
const EDITABLE_PRODUCT_PATH = /(^|\/)(?:dockerfile|docker-compose(?:\.ya?ml)?|compose(?:\.ya?ml)?|config_options\.yml)$/i;
const EDITABLE_SOLOHOST_DIRECTORY = /(^|\/)solohost(?:-kit)?(?:\/|$)/i;

function normalizeTargets(rawTargets) {
  if (!Array.isArray(rawTargets)) return [];
  const out = [];
  for (const item of rawTargets) {
    if (!item) continue;
    if (typeof item === 'string') {
      const m = /^([^:]+):(.+)$/.exec(item.trim());
      const p = (m ? m[1] : item).trim().replace(/\\/g, '/').replace(/^\/+/, '');
      if (p) out.push({ path: p, ...(m ? { lines: m[2].trim() } : {}) });
    } else if (typeof item === 'object') {
      const p = String(item.path || item.file || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
      if (p) {
        out.push({
          path: p,
          ...(item.lines ? { lines: String(item.lines).trim() } : {}),
          ...(item.create ? { create: true } : {}),
        });
      }
    }
  }
  return out;
}

export function validatePlanSchema(raw, maxTasks = DEFAULT_BUDGET.maxTasks, { externalIds = null, knownFiles = null, requireVerify = true } = {}) {
  const obj = typeof raw === 'string' ? extractJson(raw) : raw;
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.tasks) || !obj.tasks.length) {
    return { ok: false, reason: 'Plan must contain a non-empty tasks array.' };
  }
  if (obj.tasks.length > maxTasks) {
    return { ok: false, reason: `Plan has ${obj.tasks.length} tasks, exceeding limit ${maxTasks}.` };
  }

  const knownSet = knownFiles instanceof Set
    ? knownFiles
    : (Array.isArray(knownFiles) && knownFiles.length ? new Set(knownFiles.map((f) => String(f).replace(/\\/g, '/').replace(/^\/+/, ''))) : null);

  const seenIds = new Set();
  const normalized = [];
  for (let i = 0; i < obj.tasks.length; i++) {
    const t = obj.tasks[i];
    if (!t || typeof t !== 'object') return { ok: false, reason: `Task at index ${i} is not an object.` };
    const id = String(t.id || `t${i + 1}`).replace(/[^a-zA-Z0-9_-]/g, '_');
    if (seenIds.has(id)) return { ok: false, reason: `Duplicate task id: ${id}` };
    seenIds.add(id);

    const title = String(t.title || '').trim();
    const goal = String(t.goal || t.spec?.goal || '').trim();
    if (!title || !goal) {
      return { ok: false, reason: `Task ${id} requires both non-empty title and goal.` };
    }
    const isRepairOrCodingTitle = t.kind === 'repair'
      || /^t_?fix|^r\d+/i.test(id)
      || /^\s*(?:fix|repair|patch|implement|create|add|update|modify|remove|hide|delete|sửa|gỡ|bỏ|xóa|ẩn|thêm|tạo|cập nhật)\b/iu.test(title);
    const kind = (t.kind === 'verify' || (!isRepairOrCodingTitle && VERIFY_WORD.test(`${id} ${title}`)))
      ? 'verify'
      : 'code';

    const targets = normalizeTargets(t.targets || t.spec?.targets);
    const evidenceRefs = Array.isArray(t.evidenceRefs || t.spec?.evidenceRefs)
      ? (t.evidenceRefs || t.spec?.evidenceRefs).slice(0, 12)
      : [];

    // P11: validate non-new targets against real project inventory when provided
    if (knownSet && knownSet.size > 0 && kind !== 'verify' && targets.length) {
      for (const tgt of targets) {
        if (tgt.create) continue;
        if (!knownSet.has(tgt.path)) {
          return { ok: false, reason: `Task ${id} references nonexistent target path "${tgt.path}" not in project inventory.` };
        }
      }
    }

    const scope = t.scope && typeof t.scope === 'object' ? t.scope : {};
    const targetPaths = targets.map((tgt) => tgt.path).filter(Boolean);
    let allowedPaths = Array.isArray(scope.allowedPaths) && scope.allowedPaths.length
      ? scope.allowedPaths.map(String)
      : ['**/*'];
    // Derive advisory focusPaths / allowedPaths from grounded targets for non-verify tasks when unset
    if (kind !== 'verify' && targetPaths.length && (!Array.isArray(scope.allowedPaths) || !scope.allowedPaths.length || (allowedPaths.length === 1 && allowedPaths[0] === '**/*'))) {
      allowedPaths = [...new Set(targetPaths)];
    }
    const focusPaths = Array.isArray(scope.focusPaths) && scope.focusPaths.length
      ? scope.focusPaths.map(String)
      : [...allowedPaths];

    const declaredForbidden = Array.isArray(scope.forbiddenPaths) ? scope.forbiddenPaths.map(String) : [];
    const forbiddenPaths = [...new Set([
      ...MISSION_PROTECTED_PATHS,
      ...declaredForbidden.filter((file) => !EDITABLE_PRODUCT_PATH.test(file) && !EDITABLE_SOLOHOST_DIRECTORY.test(file)),
    ])];
    const dependsOn = Array.isArray(t.dependsOn) ? t.dependsOn.map(String) : [];
    const acceptance = Array.isArray(t.acceptance) && t.acceptance.length
      ? t.acceptance.map(String).filter(Boolean)
      : (Array.isArray(t.spec?.acceptance) && t.spec.acceptance.length
        ? t.spec.acceptance.map(String).filter(Boolean)
        : ['Build and automated verification pass cleanly']);
    const risk = VALID_RISKS.has(t.risk) ? t.risk : 'low';

    const intentContract = t.intentContract && typeof t.intentContract === 'object'
      ? t.intentContract
      : deriveIntentBehaviorContract({
          goal,
          displayGoal: t.displayGoal || title,
          targets,
          kind,
        });

    normalized.push({
      id,
      title: redactText(title.slice(0, 200)),
      goal: redactText(goal.slice(0, 1200)),
      displayGoal: redactText(String(t.displayGoal || title).slice(0, 400)),
      kind,
      targets,
      evidenceRefs,
      scope: { allowedPaths, focusPaths, forbiddenPaths, workspaceAccess: 'dynamic' },
      dependsOn,
      acceptance,
      intentContract,
      risk,
      estimate: t.estimate && typeof t.estimate === 'object'
        ? { minutes: Math.max(1, Number(t.estimate.minutes || 4)), complexity: String(t.estimate.complexity || risk) }
        : { minutes: 4, complexity: risk },
      spec: {
        goal: redactText(goal.slice(0, 1200)),
        displayGoal: redactText(String(t.displayGoal || title).slice(0, 400)),
        scope: { allowedPaths, focusPaths, forbiddenPaths, workspaceAccess: 'dynamic' },
        targets,
        evidenceRefs,
        acceptance,
        intentContract,
        kind,
      },
    });
  }

  // Verify dependency IDs exist & detect cycles
  for (const t of normalized) {
    for (const dep of t.dependsOn) {
      if ((!seenIds.has(dep) && !(externalIds && externalIds.has(dep))) || dep === t.id) {
        return { ok: false, reason: `Task ${t.id} has invalid dependency: ${dep}` };
      }
    }
  }
  if (hasCycle(normalized)) {
    return { ok: false, reason: 'Plan contains circular task dependencies.' };
  }
  const hasVerify = normalized.some((x) => x.kind === 'verify');
  if (requireVerify && !hasVerify) {
    return { ok: false, reason: 'Plan quality gate: missing final verification task (kind: verify).' };
  }
  let evidenceScore = 0, evidenceMax = 0;
  const evidenceWarnings = [];
  for (const task of normalized) {
    if (task.kind === 'verify') continue;
    for (const tgt of task.targets || []) {
      if (tgt.create) continue;
      evidenceMax += 3;
      if (tgt.lines) evidenceScore += 1;
      else evidenceWarnings.push(`Task ${task.id} target ${tgt.path} missing lines`);
      if (tgt.excerpt || tgt.contentHash) evidenceScore += 1;
      if (tgt.anchor || tgt.howToEdit || tgt.why) evidenceScore += 1;
    }
  }
  const qualityScore = evidenceMax > 0 ? Math.round((evidenceScore / evidenceMax) * 100) : 70;
  return { ok: true, tasks: normalized, title: String(obj.title || '').trim(), qualityScore, evidenceWarnings: evidenceWarnings.slice(0, 20), planSpec: obj.planSpec || null };
}

function hasCycle(tasks) {
  const map = new Map(tasks.map((t) => [t.id, t.dependsOn || []]));
  const state = new Map(); // 0=unvisited,1=visiting,2=done
  const visit = (id) => {
    const s = state.get(id) || 0;
    if (s === 1) return true;
    if (s === 2) return false;
    state.set(id, 1);
    for (const d of map.get(id) || []) {
      if (visit(d)) return true;
    }
    state.set(id, 2);
    return false;
  };
  return tasks.some((t) => visit(t.id));
}

export function ensureFinalVerificationTask(tasks, language, maxTasks) {
  const rawList = Array.isArray(tasks) ? [...tasks] : [];
  // Collapse redundant verify tasks (e.g. Coordinator/Critic returning t7 + t8_verify + t8_verify_full) into one final verify task.
  const verifyTasks = rawList.filter((t) => t && (t.kind === 'verify' || t.spec?.kind === 'verify'));
  const codingTasks = rawList.filter((t) => t && t.kind !== 'verify' && t.spec?.kind !== 'verify');
  const cap = Math.max(2, Math.min(200, Number(maxTasks) || DEFAULT_BUDGET.maxTasks));
  let trimmed = codingTasks;
  if (trimmed.length >= cap) {
    // P14: Full plans must always end with a verify task even when AI returns maxTasks
    trimmed = trimmed.slice(0, cap - 1);
    const validIds = new Set(trimmed.map((t) => t.id));
    trimmed = trimmed.map((t) => ({
      ...t,
      dependsOn: (t.dependsOn || []).filter((d) => validIds.has(d)),
    }));
  }
  const codingIds = new Set(trimmed.map((t) => t.id));
  const lastCodingId = trimmed.length ? [trimmed[trimmed.length - 1].id] : [];
  if (verifyTasks.length > 0 && rawList.length - verifyTasks.length === codingTasks.length) {
    const primaryVerify = verifyTasks[verifyTasks.length - 1];
    const mergedAcceptance = [...new Set(verifyTasks.flatMap((v) => Array.isArray(v.acceptance) ? v.acceptance : []).filter(Boolean))];
    const cleanedDeps = (primaryVerify.dependsOn || []).filter((d) => codingIds.has(d));
    const finalDeps = cleanedDeps.length ? cleanedDeps : lastCodingId;
    return [
      ...trimmed,
      {
        ...primaryVerify,
        dependsOn: finalDeps,
        ...(mergedAcceptance.length ? { acceptance: mergedAcceptance } : {}),
        spec: {
          ...(primaryVerify.spec || {}),
          kind: 'verify',
          ...(mergedAcceptance.length ? { acceptance: mergedAcceptance } : {}),
        },
      },
    ];
  }
  const verifyId = `t${trimmed.length + 1}_verify`;
  const title = language === 'Vietnamese'
    ? 'Kiểm thử tổng thể, kiểm tra chạy thử & QA trình duyệt'
    : 'Final end-to-end verification, runtime health & browser QA';
  return [
    ...trimmed,
    {
      id: verifyId,
      title,
      goal: 'Run full static syntax checks, automated unit/API tests, SoloHost package lint, start preview/runtime health check, and run browser QA on the main user flow. Confirm the app reads PORT and binds to 0.0.0.0.',
      displayGoal: title,
      kind: 'verify',
      targets: [],
      evidenceRefs: [],
      scope: { allowedPaths: ['tests/**', '**/*'], forbiddenPaths: ['.env*'] },
      dependsOn: lastCodingId,
      acceptance: ['Static checks pass', 'Automated tests pass', 'SoloHost package lint passes', 'App reads PORT and binds to 0.0.0.0', 'Runtime /health or UI renders with no fatal errors'],
      risk: 'low',
      estimate: { minutes: 3, complexity: 'low' },
      spec: {
        goal: 'Run full static syntax checks, automated unit/API tests, SoloHost package lint, start preview/runtime health check, and run browser QA on the main user flow. Confirm the app reads PORT and binds to 0.0.0.0.',
        displayGoal: title,
        scope: { allowedPaths: ['tests/**', '**/*'], forbiddenPaths: ['.env*'] },
        targets: [],
        evidenceRefs: [],
        acceptance: ['Static checks pass', 'Automated tests pass', 'SoloHost package lint passes', 'App reads PORT and binds to 0.0.0.0', 'Runtime /health or UI renders with no fatal errors'],
        kind: 'verify',
      },
    },
  ];
}

export function buildPlanSpec({
  title = '',
  brief = {},
  proposal = null,
  tasks = [],
  language = 'English',
  budgetEstimate = null,
  rawSpec = null,
} = {}) {
  const mustHave = Array.isArray(brief?.mustHave) ? brief.mustHave : [];
  const niceToHave = Array.isArray(brief?.niceToHave) ? brief.niceToHave : [];
  const list = Array.isArray(tasks) ? tasks : [];
  const codingTasks = list.filter((t) => t.kind !== 'verify');
  const rawReqs = mustHave.length
    ? mustHave
    : [String(brief?.goal || title || 'Deliver functional requested change').trim()];
  const requirementsMatrix = Array.isArray(rawSpec?.requirementsMatrix) && rawSpec.requirementsMatrix.length
    ? rawSpec.requirementsMatrix
    : rawReqs.map((req, idx) => {
        const reqText = String(req?.title || req?.name || req || '').trim();
        const assigned = codingTasks[idx] || codingTasks[codingTasks.length - 1] || list[list.length - 1];
        return {
          id: `REQ-${idx + 1}`,
          requirement: reqText,
          priority: 'MUST',
          taskIds: assigned ? [assigned.id] : [],
          acceptance: assigned?.acceptance || ['Verified pass'],
        };
      });
  for (let i = 0; i < niceToHave.length && requirementsMatrix.length < 16; i++) {
    const reqText = String(niceToHave[i]?.title || niceToHave[i] || '').trim();
    if (!reqText) continue;
    requirementsMatrix.push({
      id: `REQ-N${i + 1}`,
      requirement: reqText,
      priority: 'SHOULD',
      taskIds: codingTasks.length ? [codingTasks[codingTasks.length - 1].id] : [],
      acceptance: ['Covered if within budget'],
    });
  }

  return redactDeep({
    version: 2,
    goals: rawSpec?.goals || {
      primary: String(brief?.goal || title || '').slice(0, 500),
      targetUsers: String(brief?.targetUsers || 'General international users').slice(0, 300),
      constraints: Array.isArray(brief?.constraints) ? brief.constraints.slice(0, 8) : [],
    },
    requirementsMatrix,
    technicalSolution: rawSpec?.technicalSolution || {
      architecture: String(proposal?.summary || 'Minimal modular changes grounded in Project Recon & Evidence Pack v2').slice(0, 600),
      affectedModules: [...new Set(list.flatMap((t) => (t.targets || []).map((tg) => tg.path).filter(Boolean)))].slice(0, 12),
      risk: proposal?.risk || (list.some((t) => t.risk === 'high') ? 'high' : 'low'),
    },
    roadmapPhases: Array.isArray(rawSpec?.roadmapPhases) && rawSpec.roadmapPhases.length
      ? rawSpec.roadmapPhases
      : [
          { phase: 'implementation', taskIds: codingTasks.map((t) => t.id) },
          { phase: 'verification', taskIds: list.filter((t) => t.kind === 'verify').map((t) => t.id) },
        ],
    taskSpecs: list.map((t) => ({
      id: t.id,
      title: t.title,
      kind: t.kind,
      targets: t.targets || [],
      acceptance: t.acceptance || [],
      dependsOn: t.dependsOn || [],
      estimate: t.estimate || { minutes: 4, complexity: 'low' },
    })),
    verificationStrategy: rawSpec?.verificationStrategy || {
      checks: ['static', 'tests', 'security', 'runtime', 'browser_qa'],
      solohostChecks: ['port_0_0_0_0', 'solohost_lint'],
    },
    languageRequirement: {
      uiLanguage: language,
      multilingualSupport: true,
      chatFollowsUserLanguage: true,
    },
    budgetEstimate: budgetEstimate || budgetForPlan(list, brief),
  });
}

export class PanelPlanner {
  constructor({ aiComplete = null, log = null } = {}) {
    this.aiComplete = aiComplete;
    this.log = log;
  }

  async lookupTemplateHints(goal = '') {
    try {
      const matched = await matchTemplates(String(goal || ''), { limit: 2 });
      return (matched || []).map((entry) => ({
        id: entry.id,
        name: entry.name,
        category: entry.category,
        features: (entry.features || []).slice(0, 6),
        capabilities: (entry.capabilities || []).slice(0, 6),
      }));
    } catch {
      return [];
    }
  }

  async reviewCoordinatorPlan({
    title = 'Coordinator plan',
    tasks = [],
    knownFiles = null,
    reconBrief = '',
    language = 'English',
    maxTasks = DEFAULT_BUDGET.maxTasks,
    modelSelection = null,
    skipAiCritic = false,
    isNewApp = false,
  } = {}) {
    const cap = Math.max(2, Math.min(200, Number(maxTasks) || DEFAULT_BUDGET.maxTasks));
    const withVerify = ensureFinalVerificationTask(tasks, language, cap);
    const checked = validatePlanSchema(
      { title, tasks: withVerify },
      cap,
      { knownFiles, requireVerify: true },
    );
    if (!checked.ok) return { ok: false, reason: checked.reason, tasks: [] };

    let finalTasks = checked.tasks;
    let criticNotes = [];
    const codingCount = finalTasks.filter((task) => task.kind !== 'verify').length;
    const capability = profileModelCapability({
      modelSelection,
      history: modelSelection?.capabilityHistory || null,
    });
    const DESTRUCTIVE_RISK_RE = /\b(drop\s+table|truncate\s+table|delete\s+from|wipe\s+production|rm\s+-rf|force\s+push|reset\s+--hard|destroy\s+db|xóa\s+dữ\s+liệu\s+sản\s+xuất)\b/i;
    const hasSemanticRisk = DESTRUCTIVE_RISK_RE.test(String(title || ''))
      || finalTasks.some((task) => DESTRUCTIVE_RISK_RE.test(`${task?.title || ''} ${task?.spec?.goal || ''}`));
    const hasHighRisk = finalTasks.some((task) => task.risk === 'high') || hasSemanticRisk;
    const strategy = selectPlanningStrategy({
      goal: title,
      isExistingApp: !isNewApp && Array.isArray(knownFiles) && knownFiles.length > 0,
      isNewApp: Boolean(isNewApp),
      fileCount: Array.isArray(knownFiles) ? knownFiles.length : 0,
      capability,
      hasHighRisk,
      estimatedTasks: codingCount,
    });
    // Avoid redundant critic calls solely due to task count on cohesive greenfield plans.
    const needsCritic = !skipAiCritic && (
      hasHighRisk
      || (!isNewApp && strategy.criticEnabled && codingCount >= 8)
      || (!isNewApp && Number(checked.qualityScore || 0) < 60)
    );
    const CRITIC_TIMEOUT_MS = 35_000;

    if (needsCritic && typeof this.aiComplete === 'function') {
      let criticTimer = null;
      try {
        const criticCall = this.aiComplete({
          task: 'PANEL_PLANNING',
          json: true,
          timeoutMs: CRITIC_TIMEOUT_MS,
          modelSelection,
          system: 'You are an independent engineering QA reviewer. Return JSON only. Keep the plan lean and cohesive; never add speculative migration/accessibility/i18n split tasks for greenfield apps or duplicate verify tasks.',
          prompt: [
            'Review this Coordinator plan as an independent engineering QA reviewer before it is handed to Builder.',
            'Check complete coverage of the user goal, real missing implementation requirements, exact file targets, valid dependencies, and clear acceptance criteria.',
            isNewApp
              ? 'This is a NEW application: do NOT add existing-data migration tasks or redundant extra verification/split tasks when core tasks already cover the request.'
              : 'Do NOT split working cohesive tasks into tiny synthetic sub-tasks unless there is a genuine missing requirement.',
            'Keep only ONE final verify task covering full functional & browser QA. Never stack multiple verify tasks.',
            'If the plan is already complete and cohesive, return {"ok":true,"issues":[]}.',
            'If material corrections are truly required, return {"ok":false,"issues":["..."],"tasks":[...corrected task array...]}.',
            `ORIGINAL PLAN:\n${JSON.stringify({ title, tasks: finalTasks }, null, 2).slice(0, 24000)}`,
            reconBrief ? `VERIFIED RECON:\n${String(reconBrief).slice(0, 10000)}` : '',
          ].filter(Boolean).join('\n\n'),
        });
        const timeoutPromise = new Promise((_, reject) => {
          criticTimer = setTimeout(() => {
            const err = new Error(`Critic timed out after ${Math.round(CRITIC_TIMEOUT_MS / 1000)}s`);
            err.code = 'CRITIC_TIMEOUT';
            reject(err);
          }, CRITIC_TIMEOUT_MS);
        });
        const criticRes = await Promise.race([criticCall, timeoutPromise]);
        const critic = criticRes?.json || (typeof criticRes?.text === 'string' ? extractJson(criticRes.text) : null);
        if (critic && critic.ok === false && Array.isArray(critic.tasks) && critic.tasks.length) {
          let filteredCriticTasks = critic.tasks;
          if (isNewApp && !/migrat|existing data|di chuyển dữ liệu/i.test(title)) {
            const origIds = new Set(finalTasks.map((t) => t.id));
            filteredCriticTasks = filteredCriticTasks.filter((t) => origIds.has(t.id) || !/(?:^t\d+_migration$|migration|existing data)/i.test(`${t.id || ''} ${t.title || ''}`));
            const validIds = new Set(filteredCriticTasks.map((t) => t.id));
            filteredCriticTasks = filteredCriticTasks.map((t) => ({
              ...t,
              dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn.filter((d) => validIds.has(d)) : [],
            }));
          }
          const corrected = ensureFinalVerificationTask(filteredCriticTasks, language, cap);
          const rechecked = validatePlanSchema(
            { title, tasks: corrected },
            cap,
            { knownFiles, requireVerify: true },
          );
          if (rechecked.ok) finalTasks = rechecked.tasks;
          else criticNotes.push(`critic_rejected_correction:${rechecked.reason}`);
        }
        if (Array.isArray(critic?.issues)) criticNotes.push(...critic.issues.slice(0, 12).map(String));
      } catch (err) {
        const isTimeout = err?.code === 'CRITIC_TIMEOUT' || /timeout|timed out|aborted/i.test(String(err?.message || err));
        criticNotes.push(isTimeout ? 'critic_timeout_skipped' : `critic_unavailable:${String(err?.message || err).slice(0, 180)}`);
        this.log?.warn?.('panel.planner.coordinator_critic_skip', { error: err?.message, timeout: isTimeout });
      } finally {
        if (criticTimer) clearTimeout(criticTimer);
      }
    }

    return {
      ok: true,
      tasks: finalTasks,
      qualityScore: checked.qualityScore,
      criticApplied: needsCritic,
      criticNotes,
      planningStrategy: strategy,
      modelCapability: capability,
    };
  }

  async createPlan({
    brief = {},
    proposal = null,
    digest = null,
    reconBrief = '',
    knownFiles = null,
    evidencePack = null,
    projectModel = null,
    impact = null,
    relevantMemory = null,
    projectMemory = null,
    userHabits = null,
    templateChoice = null,
    templateBlueprint = null,
    changeSpec = null,
    implementationBlueprint = null,
    scenario = null,
    sourceDir = '',
    templateDir = '',
    selectedElement = null,
    language = 'English',
    maxTasks = DEFAULT_BUDGET.maxTasks,
    modelSelection = null,
    allowFallback = true,
    diagnosisReport = null,
  } = {}) {
    const goalText = String(brief?.goal || proposal?.summary || 'Build application');
    const resolvedDiagnosis = diagnosisReport || brief?.diagnosisReport || null;
    const diagnosisContext = resolvedDiagnosis ? diagnosisToPlanContext(resolvedDiagnosis, { userRequirement: goalText }) : null;
    const intelligenceBrief = projectModel ? buildProjectIntelligenceBrief(projectModel, { maxChars: 1400 }) : '';
    const projectMemoryBrief = projectMemory && (projectMemory.purpose || projectMemory.requirements?.length || projectMemory.decisions?.length || projectMemory.knownIssues?.length)
      ? JSON.stringify({
          purpose: projectMemory.purpose || null,
          requirements: (projectMemory.requirements || []).slice(-12),
          decisions: (projectMemory.decisions || []).slice(-10),
          knownIssues: (projectMemory.knownIssues || []).slice(-8),
          rejectedApproaches: (projectMemory.rejectedApproaches || []).slice(-6),
        }).slice(0, 2200)
      : '';
    const userHabitsBrief = userHabits && Object.values(userHabits).some((v) => (Array.isArray(v) ? v.length > 0 : Boolean(v)))
      ? JSON.stringify(userHabits).slice(0, 800)
      : '';
    const impactBrief = impact
      ? [
          `Blast radius: ${impact.blastRadius || impact.riskLevel || 'unknown'} (risk: ${impact.riskLevel || 'low'})`,
          impact.mustModify?.length ? `Must modify: ${impact.mustModify.slice(0, 8).join(', ')}` : '',
          impact.mustInspect?.length ? `Must inspect: ${impact.mustInspect.slice(0, 8).join(', ')}` : '',
          impact.mustVerify?.length ? `Must verify: ${impact.mustVerify.slice(0, 8).join(', ')}` : '',
          impact.mustProtect?.length ? `Must protect (avoid breaking): ${impact.mustProtect.slice(0, 6).join(', ')}` : '',
        ].filter(Boolean).join('\n')
      : '';
    const memLessons = Array.isArray(relevantMemory?.lessons) ? relevantMemory.lessons : [];
    const memAvoid = [...new Set(memLessons.map((l) => l?.avoidStrategy).filter(Boolean))];
    const memoryBrief = memLessons.length
      ? [
          `Verified lessons:\n${memLessons.slice(0, 5).map((l) => `- [${l.kind || 'verified_fix'}] ${l.summary || ''}`).join('\n')}`,
          memAvoid.length
            ? `Avoid repeating failed strategies: ${memAvoid.slice(0, 5).join(', ')}`
            : '',
        ].filter(Boolean).join('\n')
      : '';
    // Deep Planning: never shrink a plan to a fixed 4/5/6-task template.
    // Keep only the mission safety ceiling supplied by the adaptive budget.
    maxTasks = Math.max(2, Math.min(200, Number(maxTasks) || DEFAULT_BUDGET.maxTasks));
    const piRules = wantsPiIntegration(goalText) || wantsPiIntegration(JSON.stringify(brief || {})) ? PI_SDK_RULEBOOK_SNIPPET : '';
    const templateHints = await this.lookupTemplateHints(goalText);
    const inventoryList = Array.isArray(knownFiles) && knownFiles.length
      ? knownFiles
      : (Array.isArray(templateBlueprint?.knownFiles) ? templateBlueprint.knownFiles : []);
    const modelCapability = profileModelCapability({
      modelSelection,
      history: modelSelection?.capabilityHistory || null,
    });
    const planningStrategy = selectPlanningStrategy({
      goal: goalText,
      isExistingApp: inventoryList.length > 0 && brief?.lane !== 'create_app',
      isNewApp: Boolean(brief?.lane === 'create_app' || templateChoice?.templateId),
      fileCount: inventoryList.length,
      capability: modelCapability,
      hasRuntimeUnknowns: Boolean(changeSpec?.isComplaint || brief?.hasRuntimeUnknowns),
      hasHighRisk: Boolean(brief?.highRisk),
      priorCheckpoint: brief?.planningCheckpoint || null,
    });
    const evidenceSummary = summarizeEvidenceConfidence(evidencePack?.evidenceRefs || []);
    const templateBlueprintBrief = templateBlueprint && (templateBlueprint.templateId || templateBlueprint.knownFiles?.length)
      ? JSON.stringify({
          templateId: templateChoice?.templateId || templateBlueprint.templateId || null,
          mode: templateBlueprint.mode || 'snapshot-fallback',
          summary: templateBlueprint.summary || '',
          routes: (templateBlueprint.routes || []).slice(0, 16),
          entities: (templateBlueprint.entities || []).slice(0, 12),
          uiSections: (templateBlueprint.uiSections || []).slice(0, 12),
          keepModifyAdd: templateBlueprint.keepModifyAdd || { keep: [], modify: [], add: [] },
        }).slice(0, 3200)
      : '';
    const changeSpecBrief = changeSpec && typeof changeSpec === 'object'
      ? JSON.stringify({
          id: changeSpec.id,
          kind: changeSpec.kind,
          subject: changeSpec.subject,
          chosen: changeSpec.chosen?.label || null,
          targets: (changeSpec.targets || []).slice(0, 10),
          checks: (changeSpec.checks || []).map((c) => c.id),
          isComplaint: Boolean(changeSpec.isComplaint),
          previousEvidence: changeSpec.previousEvidence || null,
        }).slice(0, 2000)
      : '';

    const isTemplateCreatePlan = Boolean(templateBlueprintBrief || String(brief?.lane || '').toLowerCase() === 'create_app');
    if (typeof this.aiComplete === 'function') {
      const prompt = [
        'Create a small, dependency-ordered Mission execution plan JSON for AI Builder.',
        languageInstructionFor(language),
        'RULES:',
        '- Every task "title" and "displayGoal" MUST be in the user effective language (' + language + ').',
        '- Every task "goal" (sent inside Builder spec) MUST be concise, unambiguous English instructions.',
        '- Ground every task in the REAL project recon brief below. Include exact "targets" ([{path, lines}]) and "evidenceRefs" from recon; set "create": true on a target ONLY when creating a genuinely new file.',
        `- Derive "scope.allowedPaths" as advisory task focus from each task targets. Workspace-level edit permission is a safety capability, NOT permission to expand the user's requested scope; touch adjacent files only when evidence proves they are required to complete the requested behavior.`,
        `- Keep only these secret/generated paths forbidden: ${MISSION_PROTECTED_PATHS.join(', ')}. Product files including Dockerfile, Compose files, config_options.yml, solohost/**, and solohost-kit/** are editable when the task needs them.`,
        '- Preserve SoloHost compatibility: the app must use the injected PORT, bind to 0.0.0.0, and keep the install package valid; final verification must run SoloHost package lint.',
        '- BACKEND-FIRST & ZERO MOCK DATA: For any feature storing/managing records, define REST API endpoints (/api/...) and real SQLite (node:sqlite) or atomic data/*.json persistence FIRST, and wire UI forms/actions via fetch("/api/..."). Before opening new DatabaseSync(dbPath), ALWAYS run fs.mkdirSync(path.dirname(dbPath), { recursive: true }), keep every SQL statement complete and syntactically valid (never omit SELECT), and guard seed inserts with SELECT COUNT(*). Never allow localStorage/sessionStorage or RAM-only arrays to substitute for backend storage.',
        '- TEST ENTRYPOINT CONSISTENCY: Never split off a separate standalone "Create tests/api.test.js" task or write tests that `import { app } from "../src/server.js"`. If package.json sets scripts.test (e.g. "node --test tests/api.test.js"), create that exact standalone HTTP/spawn test file in the backend/API task itself.',
        '- ROOT-CAUSE FLOW-BLOCKER & UI/API ALIGNMENT RULE: Cross-reference (1) User Request + Recent User Messages, (2) Preview Logs, (3) Browser Check (domDiagnostics: duplicateIds, blockingOverlays, visibleControls, failedRequests), and (4) Backend Blueprint entities. When a user reports being blocked by a startup screen, modal, or required form (e.g. name input preventing game launch), NEVER stub out a handler with "return;" — target BOTH the HTML (public/index.html) and JS (public/app.js / public/game.js) to remove duplicate IDs, make optional inputs non-blocking with sensible defaults, ensure the primary Start/Play CTA launches immediately, and align every fetch("/api/...") path & payload field with blueprint entities.',
        '- ANTI-GENERIC PLAN RULE: Never write vague task titles like "Build core features", "Update UI", or "Set up app". Name exact domain entities, screens, REST routes, and files specific to THIS project goal.',
        `- USER-GOAL SCOPE LOCK (HARD RULE): The user's latest explicit request is the source of truth. Every implementation task MUST directly map to a requested behavior or a proven technical dependency required for it. Do NOT add opportunistic cleanup, dependency pinning, metadata/blueprint edits, generic security hardening, unrelated route/status changes, or broad refactors. If a focused bug has one root cause, create ONE cohesive repair task plus the required verification task; do not split the same fix into repeated micro-tasks. If evidence suggests adjacent work, explain why it is necessary and keep it minimal.`,
        '- INTENT-DRIVEN ACCEPTANCE RULE: First understand the exact requested behavior; write task "acceptance" proving ONLY that requested behavior works end-to-end. For simple data/list/channel/UI copy edits, do NOT demand unrelated DB CRUD round-trips, migrations, or full-suite security audits in acceptance criteria.',
        '- Include automated test/verification criteria in "acceptance" tailored to the actual feature change.',
        '- Always include a final verification task (kind: "verify").',
        `- ADAPTIVE PLANNING STRATEGY (${planningStrategy.mode}): ${planningStrategy.mode === 'progressive' ? `Break work into focused, checkpoint-safe tasks (<= ${planningStrategy.maxFilesPerBatch} core files per task) so every step is verifiable and recoverable.` : planningStrategy.mode === 'hybrid' ? 'Plan verified scope immediately with exact targets; isolate unresolved unknowns as explicit investigation steps marked unverified.' : 'Execute one cohesive, complete deep plan with exact targets, true dependencies, and measurable acceptance criteria.'}`,
        '- MODEL ADAPTABILITY & TASK GRANULARITY: Keep each task clear, focused, and self-contained (1-2 core files per task) with exact targets, concrete line/route boundaries, and verifiable acceptance criteria so lightweight or weak AI models (Tier C / local) can complete each step easily without confusion. When executed by stronger models (Tier S / A), they can batch or execute in parallel waves.',
        '- ASSET & IMAGE REALITY: When the app requires photos, illustrations, or graphics (e.g. food/drink items, flashcard diagrams, product banners), specify real local SVG files in public/images/*.svg or verified public web image URLs (found via web_search/web_read) rendered via <img> tags with proper alt text and fallback handlers. Never leave broken image paths or emoji-only stubs.',
        `- SCOPE-BOUNDED COMPLETENESS: Include all work genuinely required to satisfy the user's request, but nothing merely nice-to-have. For a single-function bug fix, prefer one repair task and one final verification task. Expand into multiple implementation tasks only when separate components, dependencies, or migration steps are demonstrably necessary. Never create tasks solely to improve unrelated baseline warnings.`,
        '- Use dependsOn only for real data/file/API dependencies. Independent tasks should remain independent and may execute in parallel when safe; do not force artificial sequential chains.',
        '- Mark high-impact operations (publish, delete data, overwrite auth, destructive migration) as risk: "high".',
        isTemplateCreatePlan
          ? ''
          : '- CONCRETE CODE DRAFTS: Include exact, verified raw code drafts or minimal search/replace patches for high-confidence core files where this materially accelerates Builder. Use up to 6 drafts when justified; never invent existing snippets, use placeholders, or emit incomplete code as a ready-to-write draft.',
        '',
        `BRIEF:\n${(() => {
          const cap = isTemplateCreatePlan ? 9000 : 18000;
          const rawBrief = JSON.stringify(brief, null, 2);
          if (rawBrief.length > cap) {
            return `${fenceUntrusted('brief', rawBrief, cap)}\n[TRUNCATED: kept first ${cap} of ${rawBrief.length} brief chars]`;
          }
          return fenceUntrusted('brief', rawBrief, cap);
        })()}`,
        piRules ? `PI SDK RULEBOOK:\n${piRules}` : '',
        proposal ? `CHOSEN PROPOSAL:\n${fenceUntrusted('proposal', JSON.stringify(proposal, null, 2), 2400)}` : '',
        reconBrief ? `PROJECT RECON & CODEBASE EVIDENCE:\n${fenceUntrusted('project_recon', reconBrief, isTemplateCreatePlan ? 5000 : 9000)}` : '',
        intelligenceBrief ? `PROJECT INTELLIGENCE:\n${fenceUntrusted('project_intelligence', intelligenceBrief, 1500)}` : '',
        impactBrief ? `IMPACT REASONING:\n${fenceUntrusted('impact_reasoning', impactBrief, 1200)}` : '',
        diagnosisContext ? `DIAGNOSIS & ROOT CAUSE CONTRACT:\n${fenceUntrusted('diagnosis_contract', JSON.stringify(diagnosisContext, null, 2), 2000)}` : '',
        Array.isArray(brief?.researchFindings) && brief.researchFindings.length
          ? `COORDINATOR RESEARCH FINDINGS:\n${fenceUntrusted('research_findings', JSON.stringify(brief.researchFindings.slice(0, 6), null, 2), 2000)}`
          : '',
        projectMemoryBrief ? `PROJECT MEMORY (CONTINUOUS — THIS PROJECT ONLY):\n${fenceUntrusted('project_memory', projectMemoryBrief, 1800)}` : '',
        userHabitsBrief ? `USER HABITS (CROSS-PROJECT PREFERENCES ONLY — DO NOT IMPORT OTHER APP IDEAS):\n${fenceUntrusted('user_habits', userHabitsBrief, 700)}` : '',
        memoryBrief ? `VERIFIED PROJECT MEMORY:\n${fenceUntrusted('verified_memory', memoryBrief, 1200)}` : '',
        digest?.summary ? `PROJECT DIGEST:\n${fenceUntrusted('digest', digest.summary, 2200)}` : '',
        evidencePack ? `PANEL EVIDENCE PACK:\n${fenceUntrusted('evidence_pack', JSON.stringify(evidencePack, null, 2), 2800)}` : '',
        templateBlueprintBrief ? `SELECTED & INSPECTED TEMPLATE BLUEPRINT (GROUND EVERY TASK IN THESE REAL FILES/ROUTES):\n${fenceUntrusted('template_blueprint', templateBlueprintBrief, 2600)}` : '',
        changeSpecBrief ? `CHANGE SPEC (KEEP/MODIFY/ADD & ACCEPTANCE CONTRACT):\n${fenceUntrusted('change_spec', changeSpecBrief, 1800)}` : '',
        templateHints.length && !templateBlueprintBrief ? `TEMPLATE HINTS:\n${fenceUntrusted('templates', JSON.stringify(templateHints), 1600)}` : '',
        '',
        'Return ONLY valid JSON:',
        JSON.stringify({
          title: 'Mission title in ' + language,
          tasks: [
            {
              id: 't1',
              title: 'Task 1 title in ' + language,
              displayGoal: 'Short summary in ' + language,
              goal: 'Implement step 1 in English for Builder',
              targets: [{ path: '<target-file-from-recon>', lines: '1-60' }],
              evidenceRefs: ['<target-file-from-recon>:1-60'],
              scope: { allowedPaths: ['<target-file-from-recon>'], forbiddenPaths: ['.env*'] },
              dependsOn: [],
              acceptance: ['Server starts cleanly', 'Tests pass'],
              risk: 'low',
              estimate: { minutes: 4, complexity: 'low' },
            },
          ],
          ...(isTemplateCreatePlan ? {} : {
            coreDrafts: [
              {
                path: '<core-target-file>',
                mode: 'patch_anchor | create_draft | modify_draft',
                search: '<exact existing snippet when patching, omit for full content>',
                replace: '<exact replacement snippet when patching>',
                content: '<complete valid code when creating/replacing a small core file>',
                reason: 'Short rationale for this core draft',
              },
            ],
          }),
        }, null, 2),
      ].filter(Boolean).join('\n');

      try {
        const ask = (extra = '') => this.aiComplete({
          task: 'PANEL_PLANNING',
          json: true,
          modelSelection,
          system: `You are AI Panel Planner. Design safe, evidence-grounded incremental execution plans. Return ONLY JSON.`,
          prompt: extra ? `${prompt}\n\n${extra}` : prompt,
          validateJson: (val) => validatePlanSchema(val, maxTasks, { knownFiles: inventoryList, requireVerify: false }).ok,
        });
        let res = await ask();
        let checked = validatePlanSchema(res?.json || res?.text, maxTasks, { knownFiles: inventoryList, requireVerify: false });
        if (!checked.ok) {
          // One targeted repair attempt with the exact validation error, instead of dropping straight to a generic plan.
          res = await ask(`YOUR PREVIOUS PLAN WAS REJECTED: ${checked.reason} Return a corrected plan using ONLY valid paths from the project recon as JSON.`);
          checked = validatePlanSchema(res?.json || res?.text, maxTasks, { knownFiles: inventoryList, requireVerify: false });
        }
        if (checked.ok) {
          // Deep Planning review: one independent critic pass for complex, risky, or weak-evidence plans.
          let qualityScore = checked.qualityScore;
          let criticNotes = [];
          const codingCount = (checked.tasks || []).filter((x) => x.kind !== 'verify').length;
          const needsPlanCritic = brief?.forcePlanCritic === true && (
            checked.tasks.some((t) => t.risk === 'high')
            || Number(checked.qualityScore || 0) < 60
            || (codingCount >= 12 && Number(checked.qualityScore || 0) < 75)
          );
          const PLAN_CRITIC_TIMEOUT_MS = 35_000;
          if (needsPlanCritic && typeof this.aiComplete === 'function') {
            let planCriticTimer = null;
            try {
              const criticPrompt = [
                'You are a plan critic. Review this Mission plan JSON.',
                'Return ONLY JSON: { "ok": true|false, "issues": string[], "tasks": <corrected tasks array if ok is false else omit> }',
                'Check completeness against every user requirement; inspect task coverage, exact file/route targets, real dependencies, omissions, duplicate work, protected paths, destructive risks, and measurable acceptance. Ensure final verification covers the full user goal. Do not shorten a complete plan merely to reduce task count.',
                'Do NOT invent files not in recon. Prefer minimal corrections.',
                `PLAN:\n${JSON.stringify({ title: checked.title, tasks: checked.tasks }, null, 2).slice(0, 12000)}`,
                reconBrief ? `RECON:\n${String(reconBrief).slice(0, 4000)}` : '',
                templateBlueprintBrief ? `SELECTED & INSPECTED TEMPLATE BLUEPRINT (critic must verify targets against these files/routes):\n${fenceUntrusted('template_blueprint', templateBlueprintBrief, 2400)}` : '',
                changeSpecBrief ? `CHANGE SPEC (critic must preserve KEEP/MODIFY/ADD and acceptance):\n${fenceUntrusted('change_spec', changeSpecBrief, 1600)}` : '',
              ].filter(Boolean).join('\n');
              const call = this.aiComplete({
                task: 'PANEL_PLANNING',
                json: true,
                timeoutMs: PLAN_CRITIC_TIMEOUT_MS,
                modelSelection,
                system: 'Plan critic. Return ONLY JSON. Prefer keeping the plan if issues are minor.',
                prompt: criticPrompt,
              });
              const timeout = new Promise((_, reject) => {
                planCriticTimer = setTimeout(() => {
                  const err = new Error(`Plan critic timed out after ${Math.round(PLAN_CRITIC_TIMEOUT_MS / 1000)}s`);
                  err.code = 'CRITIC_TIMEOUT';
                  reject(err);
                }, PLAN_CRITIC_TIMEOUT_MS);
              });
              const criticRes = await Promise.race([call, timeout]);
              const critic = criticRes?.json || null;
              if (critic && critic.ok === false && Array.isArray(critic.tasks) && critic.tasks.length) {
                const recheck = validatePlanSchema({ title: checked.title, tasks: critic.tasks }, maxTasks, { knownFiles: inventoryList, requireVerify: false });
                if (recheck.ok) {
                  checked = recheck;
                  qualityScore = recheck.qualityScore;
                  criticNotes = Array.isArray(critic.issues) ? critic.issues.slice(0, 8) : ['critic_revised'];
                }
              } else if (critic && Array.isArray(critic.issues)) {
                criticNotes = critic.issues.slice(0, 8);
              }
            } catch (err) {
              const isTimeout = err?.code === 'CRITIC_TIMEOUT' || /timeout|timed out|aborted/i.test(String(err?.message || err));
              if (isTimeout) criticNotes.push('critic_timeout_skipped');
              this.log?.warn?.('panel.planner.critic_skip', { error: err?.message, timeout: isTimeout });
            } finally {
              if (planCriticTimer) clearTimeout(planCriticTimer);
            }
          }
          const withVerify = ensureFinalVerificationTask(checked.tasks, language, maxTasks);
          // Deterministically ensure the final verify task depends on all non-verify leaf tasks (0 AI calls).
          const nonVerify = withVerify.filter((t) => t.kind !== 'verify');
          const referenced = new Set(nonVerify.flatMap((t) => Array.isArray(t.dependsOn) ? t.dependsOn : []));
          const leafIds = nonVerify.filter((t) => !referenced.has(t.id)).map((t) => t.id);
          for (const t of withVerify) {
            if (t.kind === 'verify' && leafIds.length) {
              t.dependsOn = [...new Set([...(Array.isArray(t.dependsOn) ? t.dependsOn : []), ...leafIds])].filter((id) => id !== t.id);
            }
          }
          const finalChecked = validatePlanSchema({ title: checked.title, tasks: withVerify }, maxTasks, { knownFiles: inventoryList, requireVerify: true });
          const finalTasks = finalChecked.ok ? finalChecked.tasks : withVerify;
          const budgetEstimate = budgetForPlan(finalTasks, brief);
          const planTitle = checked.title || brief?.goal || 'Mission';
          const planSpec = buildPlanSpec({
            title: planTitle,
            brief,
            proposal,
            tasks: finalTasks,
            language,
            budgetEstimate,
            rawSpec: checked.planSpec || res?.json?.planSpec || null,
          });
          // Build or reuse Implementation Blueprint v2 (Light/Full) — only fill missing parts if pre-supplied.
          const preCheckBp = validateImplementationBlueprint(implementationBlueprint);
          let resolvedImplBp = implementationBlueprint;
          if (!preCheckBp.ok) {
            const rawAiDrafts = Array.isArray(res?.json?.coreDrafts)
              ? res.json.coreDrafts
              : (Array.isArray(res?.json?.fileDraftsOrPatches) ? res.json.fileDraftsOrPatches : null);
            resolvedImplBp = await buildImplementationBlueprint({
              scenario: scenario || brief?.scenario || null,
              goal: goalText,
              language,
              sourceDir: sourceDir || brief?.sourceDir || '',
              templateDir: templateDir || brief?.templateDir || '',
              templateChoice,
              templateBlueprint,
              blueprintV1: brief?.blueprint || null,
              changeSpec,
              evidencePack,
              recon: inventoryList.length ? { knownFiles: inventoryList, sourceHash: evidencePack?.sourceHash || null } : null,
              selectedElement: selectedElement || brief?.selectedElement || null,
              aiDrafts: rawAiDrafts,
              isNewApp: Boolean(brief?.lane === 'create_app' || templateChoice?.templateId),
              isUpgrade: Boolean(brief?.lane === 'upgrade' || brief?.isUpgrade),
              isQuickFix: Boolean(brief?.lane === 'quick_fix'),
              isRepair: Boolean(changeSpec?.isComplaint || changeSpec?.kind === 'bugfix'),
            });
          }
          const implBpValidation = validateImplementationBlueprint(resolvedImplBp);
          const draftByPath = new Map((resolvedImplBp?.fileDraftsOrPatches || []).map((d) => [d.path, d]));
          // H3 Hybrid Task Contract v3: compact self-contained contract per task so model switches stay reliable.
          const contextDigest = buildContextDigest({
            project: { name: planTitle, idea: brief?.goal || '' },
            recon: { files: inventoryList },
            attachments: brief?.attachmentDigest || '',
            language,
          });
          const tasksWithContracts = finalTasks.map((t, idx) => {
            const matchedStep = Array.isArray(changeSpec?.steps) ? (changeSpec.steps[idx] || changeSpec.steps[0]) : null;
            const targetPaths = (t.targets || []).map((x) => x?.path || x).filter(Boolean);
            const targetDraftHashes = {};
            for (const tp of targetPaths) {
              const d = draftByPath.get(tp);
              if (d) targetDraftHashes[tp] = { baseFileHash: d.baseFileHash, draftStatus: d.draftStatus };
            }
            const handoffPacket = matchedStep?.handoffPacket
              ? {
                  ...matchedStep.handoffPacket,
                  allowedPaths: targetPaths.length ? targetPaths : matchedStep.handoffPacket.allowedPaths,
                  checks: Array.isArray(t.acceptance) && t.acceptance.length ? t.acceptance : matchedStep.handoffPacket.checks,
                  ...(templateBlueprint?.keepModifyAdd ? { keepModifyAdd: templateBlueprint.keepModifyAdd } : {}),
                  ...(resolvedImplBp?.blueprintHash ? { implementationBlueprintHash: resolvedImplBp.blueprintHash, implementationBlueprintVariant: resolvedImplBp.variant } : {}),
                  ...(Object.keys(targetDraftHashes).length ? { baseFileHashes: targetDraftHashes } : {}),
                }
              : {
                  facts: targetPaths.length ? [`Target files: ${targetPaths.join(', ')}`] : [],
                  allowedPaths: targetPaths,
                  forbiddenPaths: ['node_modules/**', '.git/**', '.env*'],
                  checks: Array.isArray(t.acceptance) ? t.acceptance : [],
                  ...(templateBlueprint?.keepModifyAdd ? { keepModifyAdd: templateBlueprint.keepModifyAdd } : {}),
                  ...(resolvedImplBp?.blueprintHash ? { implementationBlueprintHash: resolvedImplBp.blueprintHash, implementationBlueprintVariant: resolvedImplBp.variant } : {}),
                  ...(Object.keys(targetDraftHashes).length ? { baseFileHashes: targetDraftHashes } : {}),
                };
            return {
              ...t,
              spec: {
                ...(t.spec || {}),
                handoffPacket,
                contractV3: buildTaskContractV3({
                  task: t,
                  spec: planSpec,
                  verifiedTargets: targetPaths,
                  contextDigest,
                  requirementsMatrix: planSpec?.requirementsMatrix || [],
                  capabilityProfile: modelCapability,
                  planningStrategy,
                  originalGoal: goalText,
                  evidenceSummary,
                  ...(diagnosisContext ? {
                    requirementRef: diagnosisContext.requirementRef,
                    rootCauseRef: diagnosisContext.rootCauseRef,
                    affectedComponents: diagnosisContext.affectedComponents,
                    diagnosisEvidence: diagnosisContext.diagnosisEvidence,
                    regressionTests: diagnosisContext.regressionTests,
                  } : {}),
                }),
              },
            };
          });
          const planningCheckpoint = buildPlanningCheckpoint({
            projectKey: brief?.projectKey || '_general',
            strategy: planningStrategy,
            goal: goalText,
            verifiedFacts: (evidencePack?.targets || []).map((t) => `${t.path}${t.lines ? `:${t.lines}` : ''} (${t.changeType || 'modify'})`),
            decisions: Array.isArray(brief?.decisions) ? brief.decisions : [],
            partialTasks: tasksWithContracts,
            phase: 'completed',
            evidenceLedger: evidencePack?.evidenceRefs || [],
          });
          return redactDeep({
            title: planTitle,
            tasks: tasksWithContracts,
            planSpec,
            contextDigest,
            contractVersion: 3,
            planningStrategy,
            modelCapability,
            planningCheckpoint,
            evidenceSummary,
            ...(diagnosisContext ? { diagnosisContext } : {}),
            budgetEstimate,
            templateHints,
            ...(templateChoice ? { templateChoice } : {}),
            ...(templateBlueprint ? { inspectionMode: templateBlueprint.mode } : {}),
            implementationBlueprint: resolvedImplBp,
            implementationBlueprintValidation: implBpValidation,
            implementationBlueprintSummary: summarizeImplementationBlueprintForPlan(resolvedImplBp, language),
            qualityScore: finalChecked.qualityScore ?? qualityScore ?? checked.qualityScore,
            evidenceWarnings: finalChecked.evidenceWarnings || checked.evidenceWarnings || [],
            criticNotes,
            multiPass: criticNotes.length > 0 || codingCount >= 3,
            modelUsed: { provider: res?.provider || null, model: res?.model || null },
          });
        }
      } catch (err) {
        this.log?.warn?.('panel.planner.fallback', { error: err?.message });
        if (!allowFallback) {
          throw Object.assign(new Error(err?.message || 'AI planner is unavailable'), {
            code: err?.code || 'AI_PLAN_UNAVAILABLE',
            cause: err,
          });
        }
      }
    }

    if (!allowFallback) {
      throw Object.assign(new Error('No AI provider connected for planning'), { code: 'AI_UNAVAILABLE' });
    }
    return await fallbackPlan({
      brief,
      proposal,
      knownFiles: inventoryList,
      language,
      templateHints,
      maxTasks,
      templateChoice,
      templateBlueprint,
      changeSpec,
      evidencePack,
      sourceDir: sourceDir || brief?.sourceDir || '',
      templateDir: templateDir || brief?.templateDir || '',
      selectedElement: selectedElement || brief?.selectedElement || null,
      scenario: scenario || brief?.scenario || null,
      diagnosisContext,
      modelCapability,
      planningStrategy,
      evidenceSummary,
    });
  }

  async replan({
    mission,
    failedTask,
    evaluation,
    completedTasks = [],
    remainingTasks = [],
    language = 'English',
    modelSelection = null,
    projectFiles = [],
    projectModel = null,
  } = {}) {
    const maxTasks = mission?.budget?.maxTasks || DEFAULT_BUDGET.maxTasks;
    // Keep finished work EXACTLY as it was (a skipped task must not be relabelled "passed").
    const kept = completedTasks.map((t, i) => ({
      ...t,
      ord: i + 1,
      status: t.status === 'skipped' ? 'skipped' : 'passed',
    }));
    const keptIds = new Set(kept.map((t) => t.id));
    const slotsLeft = Math.max(1, maxTasks - kept.length);
    const failedId = failedTask?.id || null;
    const taskKind = (t) => t?.spec?.kind || t?.kind || 'code';
    // Everything still to do EXCEPT the failed task itself: this is planned work that must not vanish silently.
    const downstream = remainingTasks.filter((t) => t && t.id !== failedId && !keptIds.has(t.id));
    const nextVersion = Number(mission?.planVersion || 1) + 1;

    let nextRemaining = null;
    let obsolete = new Set();
    if (typeof this.aiComplete === 'function') {
      const prompt = [
        'Replan ONLY the remaining work for an active Mission after a failure. DO NOT modify or repeat already-passed tasks.',
        languageInstructionFor(language),
        `Keep only these secret/generated paths forbidden: ${MISSION_PROTECTED_PATHS.join(', ')}. Product deployment files are editable when needed; preserve SoloHost compatibility and validate the package.`,
        `Already passed task IDs (keep untouched): ${[...keptIds].join(', ') || '(none)'}`,
        `Failed task: ${fenceUntrusted('failed_task', JSON.stringify({ id: failedTask?.id, title: failedTask?.title, goal: failedTask?.spec?.goal, result: failedTask?.result }), 3000)}`,
        `Evaluator assessment: ${fenceUntrusted('eval', JSON.stringify(evaluation || {}), 2000)}`,
        `Previous remaining tasks: ${fenceUntrusted('remaining', JSON.stringify(remainingTasks.map((t) => ({ id: t.id, title: t.title, goal: t.spec?.goal, kind: taskKind(t) }))), 3000)}`,
        `Produce up to ${slotsLeft} tasks (distinct IDs like t_fix_1, t_fix_2) returning ONLY JSON {"tasks":[...],"obsoleteTaskIds":[]}.`,
        'ROOT-CAUSE RULE: when the failure comes from ONE root cause (e.g. one syntax error, one missing file, one broken SQL query, one broken route) produce ONE consolidated repair task (kind "repair") that fixes it completely and cites the code around the failing line. NEVER split off a synthetic standalone "Create tests/api.test.js" task or write tests that `import { app } from "../src/server.js"`; any smoke test must spawn the server on PORT and check HTTP endpoints.',
        'Each new task may list in dependsOn the IDs of passed tasks and of EARLIER new tasks. The first new task must directly address the root cause of the failure with an approach different from the failed attempt.',
        'Previously planned tasks that are NOT the failed task will be kept automatically; list in "obsoleteTaskIds" ONLY the ids that your new tasks make unnecessary.',
        `Keep titles in ${language} and "goal" in English.`,
      ].join('\n');

      try {
        const res = await this.aiComplete({
          task: 'PANEL_PLANNING',
          json: true,
          modelSelection,
          system: 'You are AI Panel Replanner. Preserve passed tasks and create a corrected minimal remaining plan.',
          prompt,
        });
        const parsed = res?.json || extractJson(res?.text || '');
        if (parsed && Array.isArray(parsed.tasks) && parsed.tasks.length) {
          let picked = parsed.tasks.slice(0, slotsLeft);
          // v1.25: a single root cause (one named file or none) yields ONE repair task, never a fan-out of t_fix_* steps.
          const rootFiles = extractErrorFilePaths(failedTask?.result?.summary, failedTask?.result?.errors, failedTask?.result?.checks);
          if (rootFiles.length <= 1 && picked.length > 1 && (evaluation?.decision === 'targeted_repair' || /syntax|cannot find|is not defined|unexpected token|ALLOWED_SCOPE/i.test(JSON.stringify(failedTask?.result || {})))) {
            picked = [{ ...picked[0], kind: 'repair', goal: `${String(picked[0]?.goal || '')} Also: ${picked.slice(1).map((x) => String(x?.title || x?.goal || '')).filter(Boolean).join('; ')}`.slice(0, 1800) }];
          }
          const ids = picked.map((t, idx) => {
            let id = String(t?.id || `r${nextVersion}_${idx + 1}`).replace(/[^a-zA-Z0-9_-]/g, '_');
            if (keptIds.has(id) || id === failedId) id = `${id}_v${nextVersion}`;
            return id;
          });
          const sanitized = picked.map((t, idx) => {
            const earlier = new Set(ids.slice(0, idx));
            const deps = (Array.isArray(t?.dependsOn) ? t.dependsOn : []).map(String)
              .filter((d) => keptIds.has(d) || earlier.has(d));
            return { ...t, id: ids[idx], dependsOn: deps };
          });
          // Dependencies on already-passed tasks are legal (they are outside the new task list).
          const check = validatePlanSchema({ tasks: sanitized }, slotsLeft, { externalIds: keptIds, requireVerify: false });
          if (check.ok) {
            nextRemaining = check.tasks;
            obsolete = new Set((Array.isArray(parsed.obsoleteTaskIds) ? parsed.obsoleteTaskIds : []).map(String));
          }
        }
      } catch (err) {
        this.log?.warn?.('panel.replanner.fallback', { error: err?.message });
      }
    }

    if (!nextRemaining) {
      const baseId = `${failedId || 'fix'}_r${nextVersion}`;
      const hintText = evaluation?.hint || evaluation?.reason || 'fix root cause';
      const revisedGoal = `Address failure cleanly (${hintText}) for: ${failedTask?.spec?.goal || failedTask?.title}. Use an approach different from the failed attempt and rerun the failing check.`;
      const revised = {
        id: baseId,
        title: language === 'Vietnamese'
          ? `Sửa theo hướng mới: ${failedTask?.title || 'Nhiệm vụ lỗi'}`
          : `Revised approach: ${failedTask?.title || 'Failed task'}`,
        goal: revisedGoal,
        displayGoal: evaluation?.hint || failedTask?.title || 'Revised fix',
        kind: taskKind(failedTask),
        scope: failedTask?.spec?.scope || { allowedPaths: ['**/*'], forbiddenPaths: ['.env*'] },
        dependsOn: failedTask?.dependsOn || failedTask?.spec?.dependsOn || [],
        acceptance: failedTask?.spec?.acceptance || ['Verification passes'],
        risk: failedTask?.risk || 'low',
        estimate: { minutes: 4, complexity: 'medium' },
      };
      revised.dependsOn = (revised.dependsOn || []).filter((d) => keptIds.has(d));
      const fallbackCheck = validatePlanSchema({ tasks: [revised] }, slotsLeft, { externalIds: keptIds, requireVerify: false });
      nextRemaining = fallbackCheck.ok ? fallbackCheck.tasks : [revised];
    }

    // Inherit concrete failure context (errors, endpoint, suspect files) and prevent generic re-init titles when files exist.
    const errList = Array.isArray(failedTask?.result?.errors) ? failedTask.result.errors : [];
    const errSummaryText = [
      failedTask?.result?.summary,
      ...errList.map((e) => `${e?.code || ''} ${e?.message || e || ''}`),
      evaluation?.hint,
      evaluation?.reason,
    ].filter(Boolean).join(' | ');
    const errorEndpoints = [...new Set((errSummaryText.match(/(?:POST|GET|PUT|DELETE|PATCH)?\s*\/api\/[A-Za-z0-9_\/-]+/gi) || []).map((s) => s.trim()))].slice(0, 6);
    const suspectFiles = extractErrorFilePaths(failedTask?.result?.summary, errList, failedTask?.result?.checks, evaluation?.hint, evaluation?.reason);
    const isFrontendDomMismatch = /HTML\/JS DOM ID mismatch|DOM ID mismatch|IDs referenced by JS are missing from HTML|missing from HTML|missing from JS/i.test(errSummaryText);
    const hasBackendDbError = /SQLITE_ERROR|SQLITE_READONLY|NO_DB_PERSISTENCE|API_ROUNDTRIP_FAILED|Cannot\s+(?:POST|GET|PUT|DELETE|PATCH)\s+\/api\//i.test(errSummaryText);
    const existingInventory = Array.isArray(projectFiles) && projectFiles.length
      ? projectFiles
      : (Array.isArray(mission?.projectFiles) ? mission.projectFiles : (Array.isArray(projectModel?.files) ? projectModel.files : []));
    const primaryManifest = projectModel?.ecosystem?.manifests?.[0]
      || existingInventory.find((f) => /(?:^|\/)(?:package\.json|pyproject\.toml|requirements\.txt|go\.mod|Cargo\.toml|Gemfile|composer\.json)$/i.test(String(f)))
      || null;
    const primaryEntry = projectModel?.entrypoints?.[0]
      || existingInventory.find((f) => /(?:^|\/)(?:src\/server|server|app|index|main)\.(?:[cm]?js|ts|py|go|rs|rb|php)$/i.test(String(f)))
      || (existingInventory.includes('src/server.js') ? 'src/server.js' : (primaryManifest || 'project entrypoint'));
    if (isFrontendDomMismatch && !hasBackendDbError) {
      // Never mis-target database files for a pure frontend HTML/JS ID parity failure.
      for (let i = suspectFiles.length - 1; i >= 0; i -= 1) {
        if (/(?:^|\/)(?:src\/)?(?:db|database)\.(?:js|ts|mjs|cjs)$/i.test(suspectFiles[i])) {
          suspectFiles.splice(i, 1);
        }
      }
      for (const fe of ['public/index.html', 'public/app.js']) {
        if (!suspectFiles.includes(fe)) suspectFiles.unshift(fe);
      }
      // Retarget any mis-targeted replanned DB task back to atomic frontend HTML+JS sync.
      nextRemaining = nextRemaining.map((t) => {
        if (t.kind === 'verify') return t;
        const tText = `${t.title || ''} ${t.goal || ''} ${t.spec?.goal || ''}`;
        if (/\b(?:src\/)?(?:db|database)\.js\b/i.test(tText) && !/public\/(?:index\.html|app\.js)/i.test(tText)) {
          return {
            ...t,
            title: language === 'Vietnamese'
              ? 'Đồng bộ DOM ID giữa public/index.html và public/app.js'
              : 'Synchronize DOM IDs between public/index.html and public/app.js',
            goal: 'Fix the HTML/JS DOM ID mismatch by updating public/index.html and public/app.js atomically together using batch_write_files so every ID referenced in JS exists in HTML. Do NOT edit src/db.js or src/database.js.',
            spec: {
              ...(t.spec || {}),
              goal: 'Fix the HTML/JS DOM ID mismatch by updating public/index.html and public/app.js atomically together using batch_write_files so every ID referenced in JS exists in HTML. Do NOT edit src/db.js or src/database.js.',
              scope: {
                ...(t.spec?.scope || {}),
                allowedPaths: ['public/index.html', 'public/app.js', 'public/styles.css'],
                forbiddenPaths: [...(t.spec?.scope?.forbiddenPaths || ['.env*'])],
              },
            },
          };
        }
        return t;
      });
    } else if (/404|Cannot\s+(?:POST|GET|PUT|DELETE)|\/api\/|PREVIEW_FAILED|API_ROUNDTRIP_FAILED|NO_DB_PERSISTENCE/i.test(errSummaryText) && primaryEntry && primaryEntry !== 'project entrypoint' && !suspectFiles.includes(primaryEntry)) {
      suspectFiles.push(primaryEntry);
    }
    const inheritedEvidenceRefs = [...new Set([...suspectFiles, ...errorEndpoints])].slice(0, 12);
    const inheritedHint = [
      evaluation?.hint || evaluation?.reason || '',
      errorEndpoints.length ? `Failing endpoint(s): ${errorEndpoints.join(', ')}` : '',
      errSummaryText ? `Observed failure: ${errSummaryText.slice(0, 400)}` : '',
    ].filter(Boolean).join(' | ').slice(0, 900);
    const hasCoreFilesOnDisk = Boolean(primaryManifest)
      || existingInventory.some((f) => /(?:^|\/)(?:package\.json|pyproject\.toml|go\.mod|Cargo\.toml|Gemfile|composer\.json|(?:src\/)?(?:server|app|main)\.(?:[cm]?js|ts|py|go|rs|rb|php))$/i.test(String(f)))
      || /404|Cannot\s+(?:POST|GET|PUT|DELETE)|\/api\/|PREVIEW_FAILED|API_ROUNDTRIP_FAILED|NO_DB_PERSISTENCE|ReferenceError|SyntaxError/i.test(errSummaryText);
    const INIT_TITLE_RE = /^(?:initialize|init|create|setup|scaffold|kh[ởo]i\s*t[ạa]o|t[ạa]o\s*c[ấa]u\s*tr[úu]c).*(?:project\s*structure|package\.json|backend\s*server|c[ấa]u\s*tr[úu]c\s*d[ựư]\s*[áa]n)/i;

    // Track replan lineage so the dispatcher can stop re-planning the same failure over and over.
    const replanDepth = Number(failedTask?.spec?.replanDepth || 0) + 1;
    nextRemaining = nextRemaining.map((t, idx) => {
      if (t.kind === 'verify') return t;
      let nextTitle = t.title;
      let nextGoal = t.goal || t.spec?.goal || '';
      if (hasCoreFilesOnDisk && (INIT_TITLE_RE.test(String(nextTitle || '')) || INIT_TITLE_RE.test(String(nextGoal || '')))) {
        const focusTarget = errorEndpoints[0] || suspectFiles[0] || primaryEntry;
        nextTitle = language === 'Vietnamese'
          ? `Sửa lỗi thực tế trên ${focusTarget}`
          : `Fix failing ${focusTarget}`;
        nextGoal = `Fix the observed failure on existing files (${errSummaryText.slice(0, 260) || focusTarget}). Do NOT re-initialize ${primaryManifest || 'the project manifest'} from scratch; inspect and patch ${suspectFiles.join(', ') || primaryEntry}.`;
      }
      const prevRefs = Array.isArray(t.spec?.evidenceRefs) ? t.spec.evidenceRefs : (Array.isArray(t.evidenceRefs) ? t.evidenceRefs : []);
      const mergedRefs = [...new Set([...prevRefs, ...inheritedEvidenceRefs])].slice(0, 12);
      return {
        ...t,
        title: nextTitle,
        goal: nextGoal,
        spec: {
          ...(t.spec || {}),
          goal: nextGoal,
          builderMode: 'DIAGNOSE_AND_FIX',
          ...(idx === 0 && inheritedHint ? { hint: t.spec?.hint || inheritedHint } : {}),
          ...(mergedRefs.length ? { evidenceRefs: mergedRefs } : {}),
          ...(failedTask?.result ? { previousFailureEvidence: failedTask.result } : {}),
          replanDepth,
          replanOf: failedTask?.spec?.replanOf || failedId,
        },
      };
    });

    // --- Re-attach planned downstream work that the new tasks did not replace (never lose planned work silently) ---
    const newIds = new Set(nextRemaining.map((t) => t.id));
    const lastFixId = nextRemaining.filter((t) => t.kind !== 'verify').map((t) => t.id).pop() || null;
    const restoredSource = downstream.filter((t) => !newIds.has(t.id) && !obsolete.has(t.id));
    const room = Math.max(0, slotsLeft - nextRemaining.length - 1); // keep one slot for the final verification
    const restoredKept = restoredSource.filter((t) => taskKind(t) !== 'verify').slice(0, room);
    const dropped = restoredSource.filter((t) => taskKind(t) !== 'verify' && !restoredKept.includes(t))
      .map((t) => ({ id: t.id, title: t.title }));
    const knownIds = new Set([...keptIds, ...newIds, ...restoredKept.map((t) => t.id)]);
    const restored = restoredKept.map((t, idx) => {
      let deps = (t.dependsOn || []).map((d) => (d === failedId && lastFixId ? lastFixId : d)).filter((d) => knownIds.has(d) && d !== t.id);
      if (!deps.length) {
        const prev = idx > 0 ? restoredKept[idx - 1].id : lastFixId;
        if (prev) deps = [prev];
      }
      return { ...t, dependsOn: [...new Set(deps)], status: 'ready', attempts: 0, jobId: null, result: null };
    });

    // Verification tasks always run last; guarantee a final verification exists.
    // Ensure ALL repair/coding tasks stay before verify tasks and NO edge creates a backward dependency or cycle.
    const fixes = nextRemaining.filter((t) => taskKind(t) !== 'verify');
    const restoredCoding = restored.filter((t) => taskKind(t) !== 'verify');
    const restoredVerifies = restoredSource.filter((t) => taskKind(t) === 'verify')
      .map((t) => ({ ...t, status: 'ready', attempts: 0, jobId: null, result: null }));
    const verifies = [...nextRemaining.filter((t) => taskKind(t) === 'verify'), ...restoredVerifies];

    const rawOrderedCoding = [...fixes, ...restoredCoding];
    const earlierIds = new Set(keptIds);
    const orderedCoding = rawOrderedCoding.map((t, idx) => {
      const safeDeps = (Array.isArray(t.dependsOn) ? t.dependsOn : [])
        .map((d) => (d === failedId && lastFixId && earlierIds.has(lastFixId) ? lastFixId : String(d)))
        .filter((d) => d !== t.id && earlierIds.has(d));
      const fallbackDep = !safeDeps.length && idx > 0 ? [rawOrderedCoding[idx - 1].id] : [];
      earlierIds.add(t.id);
      return { ...t, dependsOn: [...new Set(safeDeps.length ? safeDeps : fallbackDep)] };
    });

    const lastCodingId = orderedCoding.length ? orderedCoding[orderedCoding.length - 1].id : null;
    let ordered = [
      ...orderedCoding,
      ...verifies.map((v, vIdx) => ({
        ...v,
        dependsOn: vIdx === 0
          ? (lastCodingId ? [lastCodingId] : [])
          : [verifies[vIdx - 1].id],
      })),
    ];
    ordered = ensureFinalVerificationTask(ordered, language, Math.max(slotsLeft, ordered.length + 1));
    if (hasCycle([...kept, ...ordered])) {
      const seenSoFar = new Set(keptIds);
      ordered = ordered.map((t, idx) => {
        const cleanDeps = (t.dependsOn || []).filter((d) => d !== t.id && seenSoFar.has(d));
        const depList = cleanDeps.length ? cleanDeps : (idx > 0 ? [ordered[idx - 1].id] : []);
        seenSoFar.add(t.id);
        return { ...t, dependsOn: [...new Set(depList)] };
      });
    }

    const oldRemIds = new Set(remainingTasks.map((t) => t.id));
    const finalIds = new Set(ordered.map((t) => t.id));
    const diff = {
      keptPassed: kept.map((t) => t.id),
      removed: remainingTasks.filter((t) => !finalIds.has(t.id)).map((t) => ({ id: t.id, title: t.title })),
      added: ordered.filter((t) => !oldRemIds.has(t.id)).map((t) => ({ id: t.id, title: t.title })),
      restored: restored.map((t) => ({ id: t.id, title: t.title })),
      dropped,
      significant: true,
    };

    const combined = [...kept, ...ordered.map((t) => ({ ...t, status: 'ready' }))];
    const continuityReport = validateContractContinuity(
      [...completedTasks, ...remainingTasks],
      combined,
      { originalGoal: mission?.goal || mission?.title || '' },
    );
    return { tasks: combined, diff, continuityReport };
  }
}

async function fallbackPlan({
  brief = {},
  proposal = null,
  knownFiles = [],
  language = 'English',
  templateHints = [],
  maxTasks = DEFAULT_BUDGET.maxTasks,
  templateChoice = null,
  templateBlueprint = null,
  changeSpec = null,
  evidencePack = null,
  sourceDir = '',
  templateDir = '',
  selectedElement = null,
  scenario = null,
  diagnosisContext = null,
  modelCapability = null,
  planningStrategy = null,
  evidenceSummary = null,
}) {
  const effectiveMaxTasks = Math.max(2, Math.min(200, Number(maxTasks) || DEFAULT_BUDGET.maxTasks));
  const langCode = shortLangCode(language);
  const vi = langCode === 'vi';
  const idLang = langCode === 'id';
  const goal = String(brief?.goal || proposal?.summary || (vi ? 'Ứng dụng mới' : idLang ? 'Aplikasi baru' : 'Build application')).trim();
  const resolvedDiag = diagnosisContext || (brief?.diagnosisReport ? diagnosisToPlanContext(brief.diagnosisReport, { userRequirement: goal }) : null);
  const maxFeatures = Math.max(1, effectiveMaxTasks - 1);
  const features = Array.isArray(brief?.mustHave) && brief.mustHave.length
    ? brief.mustHave.map((f) => String(f?.title || f?.name || f).trim()).filter(Boolean).slice(0, maxFeatures)
    : [goal];

  const defaultAllowed = Array.isArray(knownFiles) && knownFiles.length
    ? knownFiles.filter((f) => /\.(?:[cm]?js|tsx?|jsx?|py|go|rs|rb|php|html?|css|scss|json|ya?ml|toml|sql)$/i.test(f)).slice(0, 8)
    : ['**/*'];

  const shortGoal = cleanPlanTitle(goal, vi ? 'Ứng dụng mới' : idLang ? 'Aplikasi baru' : 'New app').slice(0, 72);
  const draftNotice = vi
    ? 'Bản nháp không có AI — không gắn tên model.'
    : idLang
      ? 'Draf tanpa AI — tidak menggunakan nama model.'
      : 'Offline draft without AI — no model attached.';
  const rawTasks = [
    {
      id: 't1',
      title: vi ? `Dữ liệu & lưu trữ: ${shortGoal}` : idLang ? `Data & penyimpanan: ${shortGoal}` : `Data & API: ${shortGoal}`,
      displayGoal: vi ? `Tạo nơi lưu trữ và kiểm tra dữ liệu cho "${shortGoal}"` : idLang ? `Siapkan penyimpanan dan validasi data untuk "${shortGoal}"` : `Build backend persistence and validation for "${shortGoal}"`,
      goal: `Set up or update core server/database/API modules and validation strictly for: ${goal}`,
      kind: 'code',
      targets: defaultAllowed.slice(0, 3).map((p) => ({ path: p })),
      scope: { allowedPaths: defaultAllowed.length ? defaultAllowed : ['**/*'], forbiddenPaths: ['.env*'] },
      dependsOn: [],
      acceptance: [`REST endpoints for "${shortGoal}" persist data cleanly`, 'Entrypoint starts without syntax errors'],
      risk: 'low',
      estimate: { minutes: 4, complexity: 'low' },
    },
    ...features.map((feature, i) => ({
      id: `t${i + 2}`,
      title: vi ? `Màn hình chính: ${cleanPlanTitle(feature, shortGoal).slice(0, 56)}` : idLang ? `Halaman utama: ${cleanPlanTitle(feature, shortGoal).slice(0, 56)}` : `UI & workflows: ${cleanPlanTitle(feature, shortGoal).slice(0, 56)}`,
      displayGoal: cleanPlanTitle(feature, shortGoal).slice(0, 120),
      goal: `Implement the concrete UI screens, forms, and API wiring for: ${feature}. Overall app goal: ${goal.slice(0, 300)}`,
      kind: 'code',
      targets: defaultAllowed.filter((f) => /\.(?:html?|css|js|tsx?|jsx?)$/i.test(f)).slice(0, 3).map((p) => ({ path: p })),
      scope: { allowedPaths: defaultAllowed.length ? defaultAllowed : ['**/*'], forbiddenPaths: ['.env*'] },
      dependsOn: [`t${i + 1}`],
      acceptance: [`"${feature.slice(0, 60)}" works end to end against the live API`, 'Existing tests still pass'],
      risk: 'low',
      estimate: { minutes: 5, complexity: 'medium' },
    })),
  ];
  const checked = validatePlanSchema({ tasks: rawTasks }, effectiveMaxTasks, { knownFiles, requireVerify: false });
  const withVerify = ensureFinalVerificationTask(checked.tasks || rawTasks, language, effectiveMaxTasks);
  const finalChecked = validatePlanSchema({ tasks: withVerify }, effectiveMaxTasks, { knownFiles, requireVerify: true });
  const finalTasks = finalChecked.ok ? finalChecked.tasks : withVerify;
  const planTitle = shortGoal;
  const budgetEstimate = budgetForPlan(finalTasks, brief);
  const planSpec = buildPlanSpec({ title: planTitle, brief, proposal, tasks: finalTasks, language, budgetEstimate });
  const contextDigest = buildContextDigest({
    project: { name: planTitle, idea: brief?.goal || '' },
    recon: { files: knownFiles },
    attachments: brief?.attachmentDigest || '',
    language,
  });
  const cap = modelCapability || profileModelCapability();
  const tasksWithContracts = finalTasks.map((t) => {
    const targetPaths = (t.targets || []).map((x) => x?.path || x).filter(Boolean);
    return {
      ...t,
      spec: {
        ...(t.spec || {}),
        contractV3: buildTaskContractV3({
          task: t,
          spec: planSpec,
          verifiedTargets: targetPaths,
          contextDigest,
          requirementsMatrix: planSpec?.requirementsMatrix || [],
          capabilityProfile: cap,
          planningStrategy,
          originalGoal: goal,
          evidenceSummary,
          diagnosisContext: resolvedDiag,
        }),
      },
    };
  });
  const implementationBlueprint = await buildImplementationBlueprint({
    scenario: scenario || brief?.scenario || null,
    goal,
    language,
    sourceDir: sourceDir || brief?.sourceDir || '',
    templateDir: templateDir || brief?.templateDir || '',
    templateChoice,
    templateBlueprint,
    blueprintV1: brief?.blueprint || null,
    changeSpec,
    evidencePack,
    recon: knownFiles?.length ? { knownFiles, sourceHash: evidencePack?.sourceHash || null } : null,
    selectedElement,
    isNewApp: Boolean(brief?.lane === 'create_app' || templateChoice?.templateId),
    isUpgrade: Boolean(brief?.lane === 'upgrade' || brief?.isUpgrade),
    isQuickFix: Boolean(brief?.lane === 'quick_fix'),
    isRepair: Boolean(changeSpec?.isComplaint || changeSpec?.kind === 'bugfix'),
  }).catch(() => null);
  return {
    title: planTitle,
    tasks: tasksWithContracts,
    planSpec,
    contextDigest,
    contractVersion: 3,
    modelCapability: cap,
    ...(resolvedDiag ? { diagnosisContext: resolvedDiag } : {}),
    budgetEstimate,
    qualityScore: finalChecked.qualityScore ?? checked.qualityScore ?? 70,
    evidenceWarnings: finalChecked.evidenceWarnings || [],
    templateHints,
    ...(implementationBlueprint ? {
      implementationBlueprint,
      implementationBlueprintValidation: validateImplementationBlueprint(implementationBlueprint),
      implementationBlueprintSummary: summarizeImplementationBlueprintForPlan(implementationBlueprint, language),
    } : {}),
    modelUsed: null,
    isOfflineDraft: true,
    noAi: true,
    draftNotice,
  };
}

export default PanelPlanner;

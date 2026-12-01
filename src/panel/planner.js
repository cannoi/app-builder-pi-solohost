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
import { DEFAULT_BUDGET } from './budget.js';

const VALID_RISKS = new Set(['low', 'medium', 'high']);
const MISSION_PROTECTED_PATHS = Object.freeze([
  '.env*',
  '.git/**',
  'node_modules/**',
]);
const EDITABLE_PRODUCT_PATH = /(^|\/)(?:dockerfile|docker-compose(?:\.ya?ml)?|compose(?:\.ya?ml)?|config_options\.yml)$/i;
const EDITABLE_SOLOHOST_DIRECTORY = /(^|\/)solohost(?:-kit)?(?:\/|$)/i;

export function validatePlanSchema(raw, maxTasks = DEFAULT_BUDGET.maxTasks) {
  const obj = typeof raw === 'string' ? extractJson(raw) : raw;
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.tasks) || !obj.tasks.length) {
    return { ok: false, reason: 'Plan must contain a non-empty tasks array.' };
  }
  if (obj.tasks.length > maxTasks) {
    return { ok: false, reason: `Plan has ${obj.tasks.length} tasks, exceeding limit ${maxTasks}.` };
  }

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
    const scope = t.scope && typeof t.scope === 'object' ? t.scope : {};
    const allowedPaths = Array.isArray(scope.allowedPaths) && scope.allowedPaths.length
      ? scope.allowedPaths.map(String)
      : ['**/*'];
    const declaredForbidden = Array.isArray(scope.forbiddenPaths) ? scope.forbiddenPaths.map(String) : [];
    const forbiddenPaths = [...new Set([
      ...MISSION_PROTECTED_PATHS,
      ...declaredForbidden.filter((file) => !EDITABLE_PRODUCT_PATH.test(file) && !EDITABLE_SOLOHOST_DIRECTORY.test(file)),
    ])];
    const dependsOn = Array.isArray(t.dependsOn) ? t.dependsOn.map(String) : [];
    const acceptance = Array.isArray(t.acceptance) && t.acceptance.length
      ? t.acceptance.map(String)
      : ['Build and automated verification pass cleanly'];
    const risk = VALID_RISKS.has(t.risk) ? t.risk : 'low';
    const kind = t.kind === 'verify' || /\b(verify|test|qa|check|kiểm tra|xác minh)\b/i.test(`${id} ${title} ${goal}`)
      ? 'verify'
      : 'code';

    normalized.push({
      id,
      title: redactText(title.slice(0, 200)),
      goal: redactText(goal.slice(0, 1200)),
      displayGoal: redactText(String(t.displayGoal || title).slice(0, 400)),
      kind,
      scope: { allowedPaths, forbiddenPaths },
      dependsOn,
      acceptance,
      risk,
      estimate: t.estimate && typeof t.estimate === 'object'
        ? { minutes: Math.max(1, Number(t.estimate.minutes || 4)), complexity: String(t.estimate.complexity || risk) }
        : { minutes: 4, complexity: risk },
      spec: {
        goal: redactText(goal.slice(0, 1200)),
        displayGoal: redactText(String(t.displayGoal || title).slice(0, 400)),
        scope: { allowedPaths, forbiddenPaths },
        acceptance,
        kind,
      },
    });
  }

  // Verify dependency IDs exist & detect cycles
  for (const t of normalized) {
    for (const dep of t.dependsOn) {
      if (!seenIds.has(dep) || dep === t.id) {
        return { ok: false, reason: `Task ${t.id} has invalid dependency: ${dep}` };
      }
    }
  }
  if (hasCycle(normalized)) {
    return { ok: false, reason: 'Plan contains circular task dependencies.' };
  }

  return { ok: true, tasks: normalized, title: String(obj.title || '').trim() };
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

function ensureFinalVerificationTask(tasks, language, maxTasks) {
  const last = tasks[tasks.length - 1];
  if (last && last.kind === 'verify') return tasks;
  if (tasks.length >= maxTasks) return tasks;
  const verifyId = `t${tasks.length + 1}_verify`;
  const title = language === 'Vietnamese'
    ? 'Kiểm thử tổng thể, kiểm tra chạy thử & QA trình duyệt'
    : 'Final end-to-end verification, runtime health & browser QA';
  const prevIds = tasks.map((t) => t.id);
  return [
    ...tasks,
    {
      id: verifyId,
      title,
      goal: 'Run full static syntax checks, automated unit/API tests, SoloHost package lint, start preview/runtime health check, and run browser QA on the main user flow. Confirm the app reads PORT and binds to 0.0.0.0.',
      displayGoal: title,
      kind: 'verify',
      scope: { allowedPaths: ['tests/**', '**/*'], forbiddenPaths: ['.env*'] },
      dependsOn: prevIds.slice(-1),
      acceptance: ['Static checks pass', 'Automated tests pass', 'SoloHost package lint passes', 'App reads PORT and binds to 0.0.0.0', 'Runtime /health or UI renders with no fatal errors'],
      risk: 'low',
      estimate: { minutes: 3, complexity: 'low' },
      spec: {
        goal: 'Run full static syntax checks, automated unit/API tests, SoloHost package lint, start preview/runtime health check, and run browser QA on the main user flow. Confirm the app reads PORT and binds to 0.0.0.0.',
        displayGoal: title,
        scope: { allowedPaths: ['tests/**', '**/*'], forbiddenPaths: ['.env*'] },
        acceptance: ['Static checks pass', 'Automated tests pass', 'SoloHost package lint passes', 'App reads PORT and binds to 0.0.0.0', 'Runtime /health or UI renders with no fatal errors'],
        kind: 'verify',
      },
    },
  ];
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

  async createPlan({
    brief = {},
    proposal = null,
    digest = null,
    language = 'English',
    maxTasks = DEFAULT_BUDGET.maxTasks,
    modelSelection = null,
  } = {}) {
    const goalText = String(brief?.goal || proposal?.summary || 'Build application');
    const templateHints = await this.lookupTemplateHints(goalText);

    if (typeof this.aiComplete === 'function') {
      const prompt = [
        'Create a small, dependency-ordered Mission execution plan JSON for AI Builder.',
        languageInstructionFor(language),
        'RULES:',
        '- Every task "title" and "displayGoal" MUST be in the user effective language (' + language + ').',
        '- Every task "goal" (sent inside Builder spec) MUST be concise, unambiguous English instructions.',
        '- Keep each task focused on ONE clear objective and scoped allowedPaths.',
        `- Keep only these secret/generated paths forbidden: ${MISSION_PROTECTED_PATHS.join(', ')}. Product files including Dockerfile, Compose files, config_options.yml, solohost/**, and solohost-kit/** are editable when the task needs them.`,
        '- Preserve SoloHost compatibility: the app must use the injected PORT, bind to 0.0.0.0, and keep the install package valid; final verification must run SoloHost package lint.',
        '- Include automated test/verification criteria in "acceptance".',
        '- Always include a final verification task (kind: "verify").',
        `- Maximum ${Math.max(2, maxTasks - 1)} tasks.`,
        '- Mark high-impact operations (publish, delete data, overwrite auth, destructive migration) as risk: "high".',
        '',
        `BRIEF:\n${fenceUntrusted('brief', JSON.stringify(brief, null, 2), 5000)}`,
        proposal ? `CHOSEN PROPOSAL:\n${fenceUntrusted('proposal', JSON.stringify(proposal, null, 2), 3000)}` : '',
        digest?.summary ? `PROJECT DIGEST:\n${fenceUntrusted('digest', digest.summary, 3000)}` : '',
        templateHints.length ? `TEMPLATE HINTS:\n${fenceUntrusted('templates', JSON.stringify(templateHints), 2000)}` : '',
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
              scope: { allowedPaths: ['src/**', 'server.js'], forbiddenPaths: ['.env*'] },
              dependsOn: [],
              acceptance: ['Server starts cleanly', 'Tests pass'],
              risk: 'low',
              estimate: { minutes: 4, complexity: 'low' },
            },
          ],
        }, null, 2),
      ].filter(Boolean).join('\n');

      try {
        const res = await this.aiComplete({
          task: 'PANEL_PLANNING',
          json: true,
          modelSelection,
          system: `You are AI Panel Planner. Design safe, incremental execution plans. Return ONLY JSON.`,
          prompt,
          validateJson: (val) => validatePlanSchema(val, maxTasks).ok,
        });
        const checked = validatePlanSchema(res?.json || res?.text, maxTasks);
        if (checked.ok) {
          const finalTasks = ensureFinalVerificationTask(checked.tasks, language, maxTasks);
          return redactDeep({
            title: checked.title || brief?.goal || 'Mission',
            tasks: finalTasks,
            templateHints,
            modelUsed: { provider: res?.provider || null, model: res?.model || null },
          });
        }
      } catch (err) {
        this.log?.warn?.('panel.planner.fallback', { error: err?.message });
      }
    }

    return fallbackPlan({ brief, proposal, language, templateHints, maxTasks });
  }

  async replan({
    mission,
    failedTask,
    evaluation,
    completedTasks = [],
    remainingTasks = [],
    language = 'English',
    modelSelection = null,
  } = {}) {
    const maxTasks = mission?.budget?.maxTasks || DEFAULT_BUDGET.maxTasks;
    const kept = completedTasks.map((t, i) => ({
      ...t,
      ord: i + 1,
      status: 'passed',
    }));
    const keptIds = new Set(kept.map((t) => t.id));
    const slotsLeft = Math.max(1, maxTasks - kept.length);

    let nextRemaining = null;
    if (typeof this.aiComplete === 'function') {
      const prompt = [
        'Replan ONLY the remaining work for an active Mission after a failure. DO NOT modify or repeat already-passed tasks.',
        languageInstructionFor(language),
        `Keep only these secret/generated paths forbidden: ${MISSION_PROTECTED_PATHS.join(', ')}. Product deployment files are editable when needed; preserve SoloHost compatibility and validate the package.`,
        `Already passed task IDs (keep untouched): ${[...keptIds].join(', ') || '(none)'}`,
        `Failed task: ${fenceUntrusted('failed_task', JSON.stringify({ id: failedTask?.id, title: failedTask?.title, goal: failedTask?.spec?.goal, result: failedTask?.result }), 3000)}`,
        `Evaluator assessment: ${fenceUntrusted('eval', JSON.stringify(evaluation || {}), 2000)}`,
        `Previous remaining tasks: ${fenceUntrusted('remaining', JSON.stringify(remainingTasks.map((t) => ({ id: t.id, title: t.title, goal: t.spec?.goal }))), 3000)}`,
        `Produce up to ${slotsLeft} new remaining tasks (with distinct IDs like t_fix_1, t_fix_2) returning ONLY JSON {"tasks":[...]}. Keep titles in ${language} and "goal" in English.`,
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
          const sanitized = parsed.tasks.slice(0, slotsLeft).map((t, idx) => {
            let id = String(t.id || `r${mission.planVersion + 1}_${idx + 1}`).replace(/[^a-zA-Z0-9_-]/g, '_');
            if (keptIds.has(id)) id = `${id}_v${mission.planVersion + 1}`;
            const validDeps = (Array.isArray(t.dependsOn) ? t.dependsOn : []).filter((d) => keptIds.has(d));
            return {
              ...t,
              id,
              dependsOn: validDeps,
            };
          });
          const check = validatePlanSchema({ tasks: sanitized }, slotsLeft);
          if (check.ok) nextRemaining = check.tasks;
        }
      } catch (err) {
        this.log?.warn?.('panel.replanner.fallback', { error: err?.message });
      }
    }

    if (!nextRemaining) {
      const baseId = `${failedTask?.id || 'fix'}_r${(mission?.planVersion || 1) + 1}`;
      nextRemaining = [
        {
          id: baseId,
          title: language === 'Vietnamese'
            ? `Sửa theo hướng mới: ${failedTask?.title || 'Nhiệm vụ lỗi'}`
            : `Revised approach: ${failedTask?.title || 'Failed task'}`,
          goal: `Address failure cleanly (${evaluation?.hint || evaluation?.reason || 'fix root cause'}) for: ${failedTask?.spec?.goal || failedTask?.title}`,
          displayGoal: evaluation?.hint || failedTask?.title || 'Revised fix',
          kind: failedTask?.spec?.kind || 'code',
          scope: failedTask?.spec?.scope || { allowedPaths: ['**/*'], forbiddenPaths: ['.env*'] },
          dependsOn: [],
          acceptance: failedTask?.spec?.acceptance || ['Verification passes'],
          risk: failedTask?.risk || 'low',
          estimate: { minutes: 4, complexity: 'medium' },
          spec: {
            goal: `Address failure cleanly (${evaluation?.hint || evaluation?.reason || 'fix root cause'}) for: ${failedTask?.spec?.goal || failedTask?.title}`,
            displayGoal: evaluation?.hint || failedTask?.title || 'Revised fix',
            scope: failedTask?.spec?.scope || { allowedPaths: ['**/*'], forbiddenPaths: ['.env*'] },
            acceptance: failedTask?.spec?.acceptance || ['Verification passes'],
            kind: failedTask?.spec?.kind || 'code',
          },
        },
      ];
      const fallbackCheck = validatePlanSchema({ tasks: nextRemaining }, slotsLeft);
      if (fallbackCheck.ok) nextRemaining = fallbackCheck.tasks;
      nextRemaining = ensureFinalVerificationTask(nextRemaining, language, slotsLeft);
    }

    const oldRemIds = new Set(remainingTasks.map((t) => t.id));
    const newRemIds = new Set(nextRemaining.map((t) => t.id));
    const diff = {
      keptPassed: kept.map((t) => t.id),
      removed: remainingTasks.filter((t) => !newRemIds.has(t.id)).map((t) => ({ id: t.id, title: t.title })),
      added: nextRemaining.filter((t) => !oldRemIds.has(t.id)).map((t) => ({ id: t.id, title: t.title })),
      significant: true,
    };

    const combined = [...kept, ...nextRemaining.map((t) => ({ ...t, status: 'ready' }))];
    return { tasks: combined, diff };
  }
}

function fallbackPlan({ brief = {}, proposal = null, language = 'English', templateHints = [], maxTasks = DEFAULT_BUDGET.maxTasks }) {
  const vi = language === 'Vietnamese';
  const goal = String(brief?.goal || proposal?.summary || 'Build application');
  const features = Array.isArray(brief?.mustHave) && brief.mustHave.length
    ? brief.mustHave.slice(0, 2)
    : [goal];

  const rawTasks = [
    {
      id: 't1',
      title: vi ? 'Chuẩn bị cấu trúc & dữ liệu cốt lõi' : 'Set up core application structure and data model',
      displayGoal: vi ? 'Thiết lập nền tảng ứng dụng' : 'Scaffold core structure and state',
      goal: `Set up or update core server/state modules to support: ${goal}`,
      kind: 'code',
      scope: { allowedPaths: ['src/**', 'server.js', 'package.json', 'public/**'], forbiddenPaths: ['.env*'] },
      dependsOn: [],
      acceptance: ['Entrypoint starts without syntax errors', 'Core routes respond cleanly'],
      risk: 'low',
      estimate: { minutes: 4, complexity: 'low' },
    },
    {
      id: 't2',
      title: vi ? `Hoàn thiện tính năng chính: ${features[0].slice(0, 60)}` : `Implement primary workflow: ${features[0].slice(0, 60)}`,
      displayGoal: features[0].slice(0, 120),
      goal: `Implement primary functionality and UI controls for: ${features.join('; ')}`,
      kind: 'code',
      scope: { allowedPaths: ['**/*'], forbiddenPaths: ['.env*'] },
      dependsOn: ['t1'],
      acceptance: ['Primary flow executes cleanly', 'Unit/API tests pass'],
      risk: 'low',
      estimate: { minutes: 5, complexity: 'medium' },
    },
  ];
  const checked = validatePlanSchema({ tasks: rawTasks }, maxTasks);
  const withVerify = ensureFinalVerificationTask(checked.tasks, language, maxTasks);
  return {
    title: brief?.goal || 'Mission Plan',
    tasks: withVerify,
    templateHints,
    modelUsed: null,
  };
}

export default PanelPlanner;

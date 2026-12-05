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

export function validatePlanSchema(raw, maxTasks = DEFAULT_BUDGET.maxTasks, { externalIds = null, knownFiles = null } = {}) {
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
    const kind = t.kind === 'verify' || VERIFY_WORD.test(`${id} ${title}`)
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
    // P11: derive scope.allowedPaths from grounded targets for non-verify tasks when scope is broad or unset
    if (kind !== 'verify' && targetPaths.length && (!Array.isArray(scope.allowedPaths) || !scope.allowedPaths.length || (allowedPaths.length === 1 && allowedPaths[0] === '**/*'))) {
      allowedPaths = [...new Set(targetPaths)];
    }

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

    normalized.push({
      id,
      title: redactText(title.slice(0, 200)),
      goal: redactText(goal.slice(0, 1200)),
      displayGoal: redactText(String(t.displayGoal || title).slice(0, 400)),
      kind,
      targets,
      evidenceRefs,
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
        targets,
        evidenceRefs,
        acceptance,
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
  const list = Array.isArray(tasks) ? [...tasks] : [];
  const last = list[list.length - 1];
  if (last && (last.kind === 'verify' || last.spec?.kind === 'verify')) return list;
  const cap = Math.max(2, Number(maxTasks) || DEFAULT_BUDGET.maxTasks);
  let trimmed = list;
  if (trimmed.length >= cap) {
    // P14: Full plans must always end with a verify task even when AI returns maxTasks
    trimmed = trimmed.slice(0, cap - 1);
    const validIds = new Set(trimmed.map((t) => t.id));
    trimmed = trimmed.map((t) => ({
      ...t,
      dependsOn: (t.dependsOn || []).filter((d) => validIds.has(d)),
    }));
  }
  const verifyId = `t${trimmed.length + 1}_verify`;
  const title = language === 'Vietnamese'
    ? 'Kiểm thử tổng thể, kiểm tra chạy thử & QA trình duyệt'
    : 'Final end-to-end verification, runtime health & browser QA';
  const prevIds = trimmed.map((t) => t.id);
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
      dependsOn: prevIds.slice(-1),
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
    reconBrief = '',
    knownFiles = null,
    evidencePack = null,
    language = 'English',
    maxTasks = DEFAULT_BUDGET.maxTasks,
    modelSelection = null,
  } = {}) {
    const goalText = String(brief?.goal || proposal?.summary || 'Build application');
    const templateHints = await this.lookupTemplateHints(goalText);
    const inventoryList = Array.isArray(knownFiles) ? knownFiles : [];

    if (typeof this.aiComplete === 'function') {
      const prompt = [
        'Create a small, dependency-ordered Mission execution plan JSON for AI Builder.',
        languageInstructionFor(language),
        'RULES:',
        '- Every task "title" and "displayGoal" MUST be in the user effective language (' + language + ').',
        '- Every task "goal" (sent inside Builder spec) MUST be concise, unambiguous English instructions.',
        '- Ground every task in the REAL project recon brief below. Include exact "targets" ([{path, lines}]) and "evidenceRefs" from recon; set "create": true on a target ONLY when creating a genuinely new file.',
        '- Derive "scope.allowedPaths" strictly from each task targets instead of wildcards when editing existing files.',
        `- Keep only these secret/generated paths forbidden: ${MISSION_PROTECTED_PATHS.join(', ')}. Product files including Dockerfile, Compose files, config_options.yml, solohost/**, and solohost-kit/** are editable when the task needs them.`,
        '- Preserve SoloHost compatibility: the app must use the injected PORT, bind to 0.0.0.0, and keep the install package valid; final verification must run SoloHost package lint.',
        '- Include automated test/verification criteria in "acceptance".',
        '- Always include a final verification task (kind: "verify").',
        `- Maximum ${Math.max(2, maxTasks - 1)} coding tasks plus 1 final verify task.`,
        '- Mark high-impact operations (publish, delete data, overwrite auth, destructive migration) as risk: "high".',
        '',
        `BRIEF:\n${fenceUntrusted('brief', JSON.stringify(brief, null, 2), 5000)}`,
        proposal ? `CHOSEN PROPOSAL:\n${fenceUntrusted('proposal', JSON.stringify(proposal, null, 2), 3000)}` : '',
        reconBrief ? `PROJECT RECON & CODEBASE EVIDENCE:\n${fenceUntrusted('project_recon', reconBrief, 10000)}` : '',
        digest?.summary ? `PROJECT DIGEST:\n${fenceUntrusted('digest', digest.summary, 3000)}` : '',
        evidencePack ? `PANEL EVIDENCE PACK:\n${fenceUntrusted('evidence_pack', JSON.stringify(evidencePack, null, 2), 4000)}` : '',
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
              targets: [{ path: '<target-file-from-recon>', lines: '1-60' }],
              evidenceRefs: ['<target-file-from-recon>:1-60'],
              scope: { allowedPaths: ['<target-file-from-recon>'], forbiddenPaths: ['.env*'] },
              dependsOn: [],
              acceptance: ['Server starts cleanly', 'Tests pass'],
              risk: 'low',
              estimate: { minutes: 4, complexity: 'low' },
            },
          ],
        }, null, 2),
      ].filter(Boolean).join('\n');

      try {
        const ask = (extra = '') => this.aiComplete({
          task: 'PANEL_PLANNING',
          json: true,
          modelSelection,
          system: `You are AI Panel Planner. Design safe, evidence-grounded incremental execution plans. Return ONLY JSON.`,
          prompt: extra ? `${prompt}\n\n${extra}` : prompt,
          validateJson: (val) => validatePlanSchema(val, maxTasks, { knownFiles: inventoryList }).ok,
        });
        let res = await ask();
        let checked = validatePlanSchema(res?.json || res?.text, maxTasks, { knownFiles: inventoryList });
        if (!checked.ok) {
          // One targeted repair attempt with the exact validation error, instead of dropping straight to a generic plan.
          res = await ask(`YOUR PREVIOUS PLAN WAS REJECTED: ${checked.reason} Return a corrected plan using ONLY valid paths from the project recon as JSON.`);
          checked = validatePlanSchema(res?.json || res?.text, maxTasks, { knownFiles: inventoryList });
        }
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

    return fallbackPlan({ brief, proposal, knownFiles: inventoryList, language, templateHints, maxTasks });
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
          const picked = parsed.tasks.slice(0, slotsLeft);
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
          const check = validatePlanSchema({ tasks: sanitized }, slotsLeft, { externalIds: keptIds });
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
      const fallbackCheck = validatePlanSchema({ tasks: [revised] }, slotsLeft, { externalIds: keptIds });
      nextRemaining = fallbackCheck.ok ? fallbackCheck.tasks : [revised];
    }

    // Track replan lineage so the dispatcher can stop re-planning the same failure over and over.
    const replanDepth = Number(failedTask?.spec?.replanDepth || 0) + 1;
    nextRemaining = nextRemaining.map((t) => (t.kind === 'verify' ? t : {
      ...t,
      spec: { ...(t.spec || {}), replanDepth, replanOf: failedTask?.spec?.replanOf || failedId },
    }));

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
    const fixes = nextRemaining.filter((t) => t.kind !== 'verify');
    // Keep the ORIGINAL planned verification task(s) instead of replacing them with a generic one.
    const restoredVerifies = restoredSource.filter((t) => taskKind(t) === 'verify')
      .map((t) => ({ ...t, status: 'ready', attempts: 0, jobId: null, result: null }));
    const verifies = [...nextRemaining.filter((t) => t.kind === 'verify'), ...restoredVerifies];
    let ordered = [...fixes, ...restored];
    ordered = [...ordered, ...verifies.map((v) => ({ ...v, dependsOn: ordered.length ? [ordered[ordered.length - 1].id] : v.dependsOn }))];
    ordered = ensureFinalVerificationTask(ordered, language, Math.max(slotsLeft, ordered.length + 1));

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
    return { tasks: combined, diff };
  }
}

function fallbackPlan({ brief = {}, proposal = null, knownFiles = [], language = 'English', templateHints = [], maxTasks = DEFAULT_BUDGET.maxTasks }) {
  const vi = language === 'Vietnamese';
  const goal = String(brief?.goal || proposal?.summary || 'Build application');
  const features = Array.isArray(brief?.mustHave) && brief.mustHave.length
    ? brief.mustHave.map((f) => String(f?.title || f?.name || f).trim()).filter(Boolean).slice(0, Math.max(1, Math.min(4, maxTasks - 2)))
    : [goal];

  const defaultAllowed = Array.isArray(knownFiles) && knownFiles.length
    ? knownFiles.filter((f) => /\.(js|mjs|cjs|ts|html|css|json)$/i.test(f)).slice(0, 8)
    : ['**/*'];

  const rawTasks = [
    {
      id: 't1',
      title: vi ? 'Chuẩn bị cấu trúc & dữ liệu cốt lõi' : 'Set up core application structure and data model',
      displayGoal: vi ? 'Thiết lập nền tảng ứng dụng' : 'Scaffold core structure and state',
      goal: `Set up or update core server/state modules to support: ${goal}`,
      kind: 'code',
      targets: defaultAllowed.slice(0, 3).map((p) => ({ path: p })),
      scope: { allowedPaths: defaultAllowed.length ? defaultAllowed : ['**/*'], forbiddenPaths: ['.env*'] },
      dependsOn: [],
      acceptance: ['Entrypoint starts without syntax errors', 'Core routes respond cleanly'],
      risk: 'low',
      estimate: { minutes: 4, complexity: 'low' },
    },
    ...features.map((feature, i) => ({
      id: `t${i + 2}`,
      title: vi ? `Hoàn thiện tính năng: ${feature.slice(0, 60)}` : `Implement feature: ${feature.slice(0, 60)}`,
      displayGoal: feature.slice(0, 120),
      goal: `Implement the feature and its UI controls: ${feature}. Overall app goal: ${goal.slice(0, 300)}`,
      kind: 'code',
      targets: [],
      scope: { allowedPaths: ['**/*'], forbiddenPaths: ['.env*'] },
      dependsOn: [`t${i + 1}`],
      acceptance: ['Feature works end to end', 'Existing tests still pass'],
      risk: 'low',
      estimate: { minutes: 5, complexity: 'medium' },
    })),
  ];
  const checked = validatePlanSchema({ tasks: rawTasks }, maxTasks, { knownFiles });
  const withVerify = ensureFinalVerificationTask(checked.tasks, language, maxTasks);
  return {
    title: brief?.goal || 'Mission Plan',
    tasks: withVerify,
    templateHints,
    modelUsed: null,
  };
}

export default PanelPlanner;

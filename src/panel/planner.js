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
    // Quick UI/bug fixes should not expand into 7-step coding+browser epics.
    const quickFix = /(?<![\p{L}\p{N}_])(sửa nhanh|fix|bug|modal|form|ẩn|hide|ui|lỗi gì|quick fix|typo)(?![\p{L}\p{N}_])/iu.test(goalText)
      && !/(?<![\p{L}\p{N}_])(build|create app|new app|tạo app|publish|upgrade)(?![\p{L}\p{N}_])/iu.test(goalText);
    if (quickFix) maxTasks = Math.min(Number(maxTasks) || 12, 4);
    const piRules = wantsPiIntegration(goalText) || wantsPiIntegration(JSON.stringify(brief || {})) ? PI_SDK_RULEBOOK_SNIPPET : '';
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
        '- Derive "scope.allowedPaths" as advisory task focus from each task targets; AI Builder has workspace-level permission to fix root-cause dependencies across frontend, backend, API routes, DB/schema, tests, and config inside the project workspace.',
        `- Keep only these secret/generated paths forbidden: ${MISSION_PROTECTED_PATHS.join(', ')}. Product files including Dockerfile, Compose files, config_options.yml, solohost/**, and solohost-kit/** are editable when the task needs them.`,
        '- Preserve SoloHost compatibility: the app must use the injected PORT, bind to 0.0.0.0, and keep the install package valid; final verification must run SoloHost package lint.',
        '- BACKEND-FIRST & ZERO MOCK DATA: For any feature storing/managing records, define REST API endpoints (/api/...) and real SQLite (node:sqlite) or atomic data/*.json persistence FIRST, and wire UI forms/actions via fetch("/api/..."). Before opening new DatabaseSync(dbPath), ALWAYS run fs.mkdirSync(path.dirname(dbPath), { recursive: true }), keep every SQL statement complete and syntactically valid (never omit SELECT), and guard seed inserts with SELECT COUNT(*). Never allow localStorage/sessionStorage or RAM-only arrays to substitute for backend storage.',
        '- TEST ENTRYPOINT CONSISTENCY: Never split off a separate standalone "Create tests/api.test.js" task or write tests that `import { app } from "../src/server.js"`. If package.json sets scripts.test (e.g. "node --test tests/api.test.js"), create that exact standalone HTTP/spawn test file in the backend/API task itself.',
        '- ROOT-CAUSE FLOW-BLOCKER & UI/API ALIGNMENT RULE: Cross-reference (1) User Request + Recent User Messages, (2) Preview Logs, (3) Browser Check (domDiagnostics: duplicateIds, blockingOverlays, visibleControls, failedRequests), and (4) Backend Blueprint entities. When a user reports being blocked by a startup screen, modal, or required form (e.g. name input preventing game launch), NEVER stub out a handler with "return;" — target BOTH the HTML (public/index.html) and JS (public/app.js / public/game.js) to remove duplicate IDs, make optional inputs non-blocking with sensible defaults, ensure the primary Start/Play CTA launches immediately, and align every fetch("/api/...") path & payload field with blueprint entities.',
        '- Include automated test/verification criteria in "acceptance" (verifying API persistence & UI-to-API integration).',
        '- Always include a final verification task (kind: "verify").',
        piRules ? '- When the product needs Pi login/payments, include tasks to mount ensurePiIntegration files and SoloHost compliance (validation-key, CSP, 0.0.0.0:8080).' : '',
        `- Maximum ${Math.max(2, maxTasks - 1)} coding tasks plus 1 final verify task.`,
        '- Mark high-impact operations (publish, delete data, overwrite auth, destructive migration) as risk: "high".',
        '',
        `BRIEF:\n${(() => {
          const rawBrief = JSON.stringify(brief, null, 2);
          if (rawBrief.length > 24000) {
            return `${fenceUntrusted('brief', rawBrief, 24000)}\n[TRUNCATED: kept first 24000 of ${rawBrief.length} brief chars]`;
          }
          return fenceUntrusted('brief', rawBrief, 24000);
        })()}`,
        piRules ? `PI SDK RULEBOOK:\n${piRules}` : '',
        proposal ? `CHOSEN PROPOSAL:\n${fenceUntrusted('proposal', JSON.stringify(proposal, null, 2), 3000)}` : '',
        reconBrief ? `PROJECT RECON & CODEBASE EVIDENCE:\n${fenceUntrusted('project_recon', reconBrief, 10000)}` : '',
        digest?.summary ? `PROJECT DIGEST:\n${fenceUntrusted('digest', digest.summary, 3000)}` : '',
        evidencePack ? `PANEL EVIDENCE PACK:\n${fenceUntrusted('evidence_pack', JSON.stringify(evidencePack, null, 2), 4500)}` : '',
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
          // Phase 4 multi-pass: lightweight critic pass (1 extra AI call max) — only when plan has 3+ coding tasks
          let qualityScore = checked.qualityScore;
          let criticNotes = [];
          const codingCount = (checked.tasks || []).filter((x) => x.kind !== 'verify').length;
          if (codingCount >= 3 && typeof this.aiComplete === 'function') {
            try {
              const criticPrompt = [
                'You are a plan critic. Review this Mission plan JSON.',
                'Return ONLY JSON: { "ok": true|false, "issues": string[], "tasks": <corrected tasks array if ok is false else omit> }',
                'Check: (1) every non-verify task has targets with paths (2) final verify exists (3) dependsOn is acyclic (4) no wild scope **/* on existing-file edits when specific paths known (5) acceptance is concrete.',
                'Do NOT invent files not in recon. Prefer minimal corrections.',
                `PLAN:\n${JSON.stringify({ title: checked.title, tasks: checked.tasks }, null, 2).slice(0, 12000)}`,
                reconBrief ? `RECON:\n${String(reconBrief).slice(0, 4000)}` : '',
              ].filter(Boolean).join('\n');
              const criticRes = await this.aiComplete({
                task: 'PANEL_PLANNING',
                json: true,
                modelSelection,
                system: 'Plan critic. Return ONLY JSON. Prefer keeping the plan if issues are minor.',
                prompt: criticPrompt,
              });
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
              this.log?.warn?.('panel.planner.critic_skip', { error: err?.message });
            }
          }
          const withVerify = ensureFinalVerificationTask(checked.tasks, language, maxTasks);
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
          return redactDeep({
            title: planTitle,
            tasks: finalTasks,
            planSpec,
            budgetEstimate,
            templateHints,
            qualityScore: finalChecked.qualityScore ?? qualityScore ?? checked.qualityScore,
            evidenceWarnings: finalChecked.evidenceWarnings || checked.evidenceWarnings || [],
            criticNotes,
            multiPass: criticNotes.length > 0 || codingCount >= 3,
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
    projectFiles = [],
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
    if (/404|Cannot\s+(?:POST|GET|PUT|DELETE)|\/api\/|PREVIEW_FAILED|API_ROUNDTRIP_FAILED|NO_DB_PERSISTENCE/i.test(errSummaryText) && !suspectFiles.includes('src/server.js')) {
      suspectFiles.push('src/server.js');
    }
    const inheritedEvidenceRefs = [...new Set([...suspectFiles, ...errorEndpoints])].slice(0, 12);
    const inheritedHint = [
      evaluation?.hint || evaluation?.reason || '',
      errorEndpoints.length ? `Failing endpoint(s): ${errorEndpoints.join(', ')}` : '',
      errSummaryText ? `Observed failure: ${errSummaryText.slice(0, 400)}` : '',
    ].filter(Boolean).join(' | ').slice(0, 900);
    const existingInventory = Array.isArray(projectFiles) && projectFiles.length
      ? projectFiles
      : (Array.isArray(mission?.projectFiles) ? mission.projectFiles : []);
    const hasCoreFilesOnDisk = existingInventory.some((f) => /(?:^|\/)(?:package\.json|src\/server\.js|server\.js)$/i.test(String(f)))
      || /404|Cannot\s+(?:POST|GET|PUT|DELETE)|\/api\/|PREVIEW_FAILED|API_ROUNDTRIP_FAILED|NO_DB_PERSISTENCE|ReferenceError|SyntaxError/i.test(errSummaryText);
    const INIT_TITLE_RE = /^(?:initialize|init|create|setup|scaffold|kh[ởo]i\s*t[ạa]o|t[ạa]o\s*c[ấa]u\s*tr[úu]c).*(?:project\s*structure|package\.json|backend\s*server|c[ấa]u\s*tr[úu]c\s*d[ựư]\s*[áa]n)/i;

    // Track replan lineage so the dispatcher can stop re-planning the same failure over and over.
    const replanDepth = Number(failedTask?.spec?.replanDepth || 0) + 1;
    nextRemaining = nextRemaining.map((t, idx) => {
      if (t.kind === 'verify') return t;
      let nextTitle = t.title;
      let nextGoal = t.goal || t.spec?.goal || '';
      if (hasCoreFilesOnDisk && (INIT_TITLE_RE.test(String(nextTitle || '')) || INIT_TITLE_RE.test(String(nextGoal || '')))) {
        const focusTarget = errorEndpoints[0] || suspectFiles[0] || 'src/server.js';
        nextTitle = language === 'Vietnamese'
          ? `Sửa lỗi thực tế trên ${focusTarget}`
          : `Fix failing ${focusTarget}`;
        nextGoal = `Fix the observed failure on existing files (${errSummaryText.slice(0, 260) || focusTarget}). Do NOT re-initialize package.json from scratch; inspect and patch ${suspectFiles.join(', ') || 'src/server.js'}.`;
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
  const checked = validatePlanSchema({ tasks: rawTasks }, maxTasks, { knownFiles, requireVerify: false });
  const withVerify = ensureFinalVerificationTask(checked.tasks || rawTasks, language, maxTasks);
  const finalChecked = validatePlanSchema({ tasks: withVerify }, maxTasks, { knownFiles, requireVerify: true });
  const finalTasks = finalChecked.ok ? finalChecked.tasks : withVerify;
  const planTitle = brief?.goal || 'Mission Plan';
  const budgetEstimate = budgetForPlan(finalTasks, brief);
  return {
    title: planTitle,
    tasks: finalTasks,
    planSpec: buildPlanSpec({ title: planTitle, brief, proposal, tasks: finalTasks, language, budgetEstimate }),
    budgetEstimate,
    qualityScore: finalChecked.qualityScore ?? checked.qualityScore ?? 70,
    evidenceWarnings: finalChecked.evidenceWarnings || [],
    templateHints,
    modelUsed: null,
  };
}

export default PanelPlanner;

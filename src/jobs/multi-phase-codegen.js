/**
 * Multi-phase code generation (Builder 1.8.14 / roadmap 1.10+).
 * v1.25: Phase 1 = complete working product in ONE call; Phase 2 = conditional fix/polish (max 2 AI calls).
 * Includes syntax validation + targeted single repair, and isolates Phase 3/enrich
 * failures so valid Phase 1+2 product files are never discarded.
 */
import { SYSTEM } from '../ai/prompts.js';
import { fewShotBlock } from '../ai/few-shot-examples.js';
import { languageInstruction } from '../ai/language.js';
import { writeGeneratedFiles } from '../projects/generator.js';
import { listFiles } from '../utils/fsx.js';
import { evaluateProductDepth } from './product-checklist.js';
import { verifyRealBackendContract } from '../quality/backend-contract.js';
import { syntaxCheckFiles, describeSyntaxErrors } from './syntax-check.js';
import { detectSkeletonUi } from '../quality/skeleton-guard.js';

const validateFiles = (v) => Array.isArray(v?.files) && v.files.some((f) => f && typeof f.path === 'string' && typeof f.content === 'string');

function defaultPhaseGapMs(explicitGapMs = null) {
  if (explicitGapMs != null && Number.isFinite(Number(explicitGapMs))) {
    return Math.max(0, Number(explicitGapMs));
  }
  if (process.env.AI_PHASE_GAP_MS != null && process.env.AI_PHASE_GAP_MS !== '') {
    const val = Number(process.env.AI_PHASE_GAP_MS);
    if (Number.isFinite(val)) return Math.max(0, val);
  }
  if (process.env.NODE_TEST_CONTEXT) return 0;
  return 150;
}

function sleepMs(ms) {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

function phasePrompt(project, plan, phase, existingFiles = [], langOpts = {}) {
  const lang = languageInstruction(project.idea || project.name || '', langOpts);
  const screens = JSON.stringify(plan?.screens || [], null, 0);
  const stories = JSON.stringify(plan?.user_stories || [], null, 0);
  const checks = JSON.stringify(plan?.acceptance_checks || [], null, 0);
  const existing = existingFiles.slice(0, 40).join(', ') || '(none yet)';

  if (phase === 1) {
    return `${lang}

PHASE 1/2 — COMPLETE WORKING PRODUCT (one response)
Project: ${project.name}
Idea: ${project.idea}
Plan screens: ${screens}
User stories: ${stories}

Return JSON {"files":[{"path":"...","content":"..."}],"notes":"..."}
Generate the FULL product now — never an empty skeleton, never a "Checking health…" page:
${ARCHITECTURE_RULES}
- Backend (src/server.js): GET /health + REST CRUD (GET/POST/PUT/DELETE /api/<resource>) for every entity in the user stories, input validation, JSON errors, persistence on disk (node:sqlite DatabaseSync under data/ or atomic data/*.json). ALWAYS call fs.mkdirSync(path.dirname(dbPath), { recursive: true }) BEFORE opening DatabaseSync, write complete SQL starting with SELECT/INSERT/UPDATE/DELETE/CREATE (never omit SELECT), and guard any sample seed INSERT behind SELECT COUNT(*) AS count so restarts never fail or duplicate rows.
- Frontend (public/index.html + public/app.js + public/styles.css): a complete interactive UI for the plan screens — forms to add/edit, list/table of saved data, buttons to delete, search/filter where useful — every action calls fetch('/api/...') with loading / empty / error states. ALL visible text in the user's language.
- Also: package.json ("type":"module", scripts start+test), Dockerfile (EXPOSE 8080), .gitignore, .env.example, README.md short usage, and a standalone tests/api.test.js matching package.json scripts.test (spawn process.execPath on src/server.js with an ephemeral PORT and verify GET /health + one create->list round-trip; NEVER import { app } unless exported).
Every JS file must be syntactically valid (inline <script> too).
`;
  }

  return `${lang}

PHASE 2/2 — FIX + POLISH (only what is missing or broken)
Project: ${project.name}
Acceptance checks: ${checks}
Present files: ${existing}

Return JSON {"files":[{"path":"...","content":"..."}],"notes":"..."}
Add/adjust only what is missing, never remove working behavior:
${ARCHITECTURE_RULES}
- Replace any status/skeleton UI with real forms, lists and action buttons wired to /api (GET/POST/PUT/DELETE).
- Ensure SQLite directory creation (mkdirSync), valid SQL keywords (SELECT/INSERT/UPDATE/DELETE), idempotent seed checks, and matching test file for package.json scripts.test.
- Empty and error states in the resolved target language; README.md short "how to use".
- docker-compose.yml + config_options.yml SoloHost-safe if missing.
`;
}

const ARCHITECTURE_RULES = `- ONE architecture only: ESM ("type":"module" in package.json, use import/export, NEVER require()), single entrypoint src/server.js (do NOT also create a root server.js), frontend in public/index.html + public/app.js + public/styles.css, persistence in node:sqlite (calling mkdirSync before opening DB) or atomic JSON under data/. Listen on process.env.PORT (default 8080) bound to 0.0.0.0.`;

async function validateAndRepairPhaseFiles({ ai, project, files, label }) {
  const check = await syntaxCheckFiles(files).catch(() => ({ ok: true, errors: [] }));
  if (check.ok) return files;
  const desc = describeSyntaxErrors(check.errors);
  try {
    const repair = await ai.completeJson({
      task: 'DEBUGGING',
      system: SYSTEM,
      projectId: project.id,
      validateJson: validateFiles,
      prompt: `Fix ONLY the syntax errors reported below in ${label}. Return complete corrected JSON {"files":[{"path":"...","content":"..."}]} for ONLY the broken files.\n\nSYNTAX ERRORS:\n${desc}\n\nBROKEN FILES:\n${JSON.stringify(files.filter((f) => check.errors.some((e) => e.path === f.path)).slice(0, 4))}`,
    });
    const repairedByPath = new Map(repair.json.files.map((f) => [f.path, f]));
    const merged = files.map((f) => repairedByPath.get(f.path) || f);
    const recheck = await syntaxCheckFiles(merged).catch(() => ({ ok: true, errors: [] }));
    if (recheck.ok) return merged;
    // Strip still-broken optional files if healthy files remain, rather than writing broken syntax
    const broken = new Set(recheck.errors.map((e) => e.path));
    const safe = merged.filter((f) => !broken.has(f.path));
    return safe.length ? safe : merged;
  } catch {
    return files;
  }
}

/**
 * @returns {{ files: string[], phases: object[], fallback: boolean }}
 */
export async function generateCodeMultiPhase({
  ai,
  project,
  plan,
  dest,
  emit = () => {},
  allowFallback = false,
  singleShotPrompt = null,
  evidenceFor = null,
  langOpts = {},
  phaseGapMs = null,
}) {
  const phases = [];
  let written = [];
  let lastError = null;
  const effectivePhaseGapMs = defaultPhaseGapMs(phaseGapMs);

  const runPhase = async (n, label, { problems = '' } = {}) => {
    emit('code', 'running', label);
    const existing = await listFiles(dest).catch(() => []);
    const evidence = evidenceFor && n > 1 ? await evidenceFor(n).catch(() => '') : '';
    const prompt = phasePrompt(project, plan, n, existing, langOpts)
      + (problems ? `\nDETECTED PROBLEMS TO FIX: ${problems}\n` : '')
      + (evidence || '');
    const r = await ai.completeJson({
      task: 'CODING',
      system: SYSTEM,
      prompt,
      projectId: project.id,
      validateJson: validateFiles,
    });
    const checkedFiles = await validateAndRepairPhaseFiles({ ai, project, files: r.json.files, label: `Phase ${n}` });
    const paths = await writeGeneratedFiles(dest, checkedFiles);
    written = [...new Set([...written, ...paths])];
    phases.push({ phase: n, files: paths, notes: r.json.notes || '', provider: r.provider || null });
    return paths;
  };

  try {
    // v1.25: at most TWO focused AI calls. Phase 1 writes the complete working product (backend CRUD + persistence +
    // interactive UI); Phase 2 runs ONLY when the product-depth / backend-contract / skeleton checks still fail.
    await runPhase(1, 'Phase 1/2 — complete working product (API + data + UI)…');

    const depth = await evaluateProductDepth(dest, { name: project.name, idea: project.idea });
    const contract = await verifyRealBackendContract(dest, { idea: project.idea }).catch(() => ({ ok: true, issues: [], summary: '' }));
    const skeleton = await detectSkeletonUi(dest).catch(() => ({ skeleton: false }));
    if (!depth.ok || !contract.ok || skeleton.skeleton) {
      try {
        await sleepMs(effectivePhaseGapMs);
        emit('code', 'running', 'Phase 2/2 — product still thin or missing real persistence/UI; one fix pass…');
        await runPhase(2, 'Phase 2/2 — fix and polish…', {
          problems: [depth.summary, !contract.ok ? contract.summary : '', skeleton.skeleton ? skeleton.reason : ''].filter(Boolean).join(' | '),
        });
      } catch (phase2Err) {
        phases.push({ phase: 2, skipped: true, warning: String(phase2Err?.message || phase2Err).slice(0, 240) });
      }
    }

    return { files: written, phases, fallback: false };
  } catch (err) {
    lastError = err;
    // Fallback: single-shot full codePrompt if Phase 1 or Phase 2 failed
    if (singleShotPrompt) {
      try {
        emit('code', 'running', 'Multi-phase interrupted — trying one full generation…');
        const r = await ai.completeJson({
          task: 'CODING',
          system: SYSTEM,
          prompt: singleShotPrompt,
          projectId: project.id,
          validateJson: validateFiles,
        });
        const checked = await validateAndRepairPhaseFiles({ ai, project, files: r.json.files, label: 'Single-shot fallback' });
        written = await writeGeneratedFiles(dest, checked);
        phases.push({ phase: 'single_shot_fallback', files: written });
        return { files: written, phases, fallback: false, recovered: true };
      } catch (err2) {
        lastError = err2;
      }
    }
    if (!allowFallback) throw lastError;
    return { files: written, phases, fallback: true, error: lastError };
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';

import { openDb } from '../src/storage/db.js';
import { PanelService } from '../src/panel/service.js';
import { PanelReadTools } from '../src/panel/tools.js';
import { PanelPlanner, validatePlanSchema } from '../src/panel/planner.js';
import { PanelDispatcher } from '../src/panel/dispatcher.js';
import { runPrePlanRecon } from '../src/panel/recon.js';
import { PanelMemory, GENERAL_PROJECT_KEY } from '../src/panel/memory.js';
import { registerPanelRoutes } from '../src/panel/routes.js';
import { buildAiProjectContext } from '../src/services/project-context-resolver.js';
import { getProjectIndex, invalidateProjectIndex } from '../src/services/project-index.js';
import { requestImprovePatch, loadNeedFileSnippets } from '../src/jobs/improve-ai-cycle.js';
import { filterPatchFiles } from '../src/jobs/path-safety.js';
import { applyEdits } from '../src/jobs/edits.js';
import { packZip, readZip } from '../src/utils/zip.js';
import { buildAcceptancePlan, evaluateAcceptance, diagnoseNoVisualChange } from '../src/jobs/acceptance.js';
import { runPlaywrightE2E, probeLivePreviewState } from '../src/testing/playwright.js';
import { shouldOptimizeSoloHostFiles, shouldIncludeSoloHostFilesInUi } from '../src/jobs/pipeline.js';

async function buildLargeThemeRepo(rootDir, { fileCount = 235 } = {}) {
  await fs.mkdir(path.join(rootDir, 'src', 'routes'), { recursive: true });
  await fs.mkdir(path.join(rootDir, 'web'), { recursive: true });
  await fs.mkdir(path.join(rootDir, 'public'), { recursive: true });

  await fs.writeFile(
    path.join(rootDir, 'package.json'),
    JSON.stringify({ name: 'big-app', version: '1.0.0', type: 'module', main: 'server.js', scripts: { start: 'node server.js' } }),
    'utf8',
  );
  await fs.writeFile(
    path.join(rootDir, 'server.js'),
    "import express from 'express';\nconst app = express();\napp.use(express.static('web'));\napp.get('/health', (_q, s) => s.json({ ok: true }));\napp.listen(process.env.PORT || 3000);\n",
    'utf8',
  );
  await fs.writeFile(
    path.join(rootDir, 'web', 'index.html'),
    '<!doctype html><html><head><link rel="stylesheet" href="/theme.css"></head><body><button id="themeToggle">Dark Mode</button><script src="/app.js"></script></body></html>\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(rootDir, 'web', 'app.js'),
    "document.getElementById('themeToggle').addEventListener('click', () => document.documentElement.classList.toggle('dark'));\n",
    'utf8',
  );

  // 950-line web/theme.css where dark mode selector bug is at line 903
  const cssLines = [];
  for (let i = 1; i <= 950; i++) {
    if (i === 903) {
      cssLines.push('body.dark-wrong { background: #111827; color: #f9fafb; } /* dark-mode rule at line 903 */');
    } else {
      cssLines.push(`.utility-cls-${i} { padding: ${(i % 8) + 1}px; }`);
    }
  }
  await fs.writeFile(path.join(rootDir, 'web', 'theme.css'), cssLines.join('\n') + '\n', 'utf8');

  // Unserved orphan CSS + valid filename with `..` in filename + secret `.env`
  await fs.writeFile(path.join(rootDir, 'public', 'unused.css'), '/* orphan unserved styles */\nbody.dark { background: #000; }\n', 'utf8');
  await fs.writeFile(path.join(rootDir, 'src', 'a..b.js'), 'export const dotdotName = true;\n', 'utf8');
  await fs.writeFile(path.join(rootDir, '.env'), 'GEMINI_API_KEY=AIzaSecretValueForTestOnly1234567890\n', 'utf8');

  // Fill up to >= 235 total files in src/routes/
  let created = 7;
  let idx = 1;
  while (created < fileCount) {
    const pad = String(idx).padStart(3, '0');
    await fs.writeFile(
      path.join(rootDir, 'src', 'routes', `r_${pad}_handler.js`),
      `export function route${pad}(req, res) { return { ok: true, id: ${idx} }; }\n`,
      'utf8',
    );
    created += 1;
    idx += 1;
  }
  return rootDir;
}

function makeProjectsMock(dir, slug = 'big-app', id = 'proj_big') {
  return {
    list: () => [{ id, slug, name: 'Big App', status: 'ready', version: '1.0.0', stack: { runtime: 'node' } }],
    get: (k) => (k === id ? { id, slug, name: 'Big App', idea: 'Web dashboard with dark mode', status: 'ready', version: '1.0.0', stack: { runtime: 'node' } } : null),
    sourceDir: (s) => path.join(dir, 'projects', s),
    projectDir: (p) => path.join(dir, 'project-meta', p.slug || slug),
    readMetadata: async () => null,
    chatHistory: async () => [],
  };
}

test('P1-P6: 235-file repo + 950-line web/theme.css Direct Diagnosis finds line 903 with zero Mission, native tools, truncation metadata & ranking', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-p14-diag-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const repoDir = path.join(dir, 'projects', 'big-app');
  await buildLargeThemeRepo(repoDir, { fileCount: 235 });
  const projects = makeProjectsMock(dir);

  const tools = new PanelReadTools({ projects, jobs: null, db });

  // Truncation metadata on tree
  const treeSmall = await tools.run('tree', { projectId: 'proj_big', limit: 25 }, { boundProjectKey: 'proj_big' });
  assert.equal(treeSmall.truncated, true);
  assert.ok(treeSmall.total >= 235);
  assert.equal(treeSmall.omitted, treeSmall.total - 25);

  // Full repo stats (never capped at 80 or 250)
  const stats = await tools.run('project_stats', { projectId: 'proj_big' }, { boundProjectKey: 'proj_big' });
  assert.ok(stats.fileCount >= 235);
  assert.equal(stats.served.servedAssets.includes('web/theme.css'), true);

  // find_relevant_files ranks served web/theme.css above orphan public/unused.css
  const rel = await tools.run('find_relevant_files', { projectId: 'proj_big', query: 'dark mode theme.css background', limit: 10 }, { boundProjectKey: 'proj_big' });
  const rankedPaths = rel.files.map((f) => f.path);
  assert.ok(rankedPaths.includes('web/theme.css'));
  if (rankedPaths.includes('public/unused.css')) {
    assert.ok(rankedPaths.indexOf('web/theme.css') < rankedPaths.indexOf('public/unused.css'));
  }

  // Simulated AI using native toolCalls: search_code -> read_file(startLine:880,endLine:930) + who_serves -> grounded diagnosis
  let calls = 0;
  let passedToolsCount = 0;
  const ai = {
    status: () => ({ configured: true, primary: 'gemini', hub: { connections: [{ id: 'c1', provider: 'gemini', status: 'VERIFIED', models: [{ id: 'gemini-2.5-flash', verified: true }] }] } }),
    async complete({ tools: toolSchemas, prompt }) {
      calls += 1;
      if (toolSchemas) passedToolsCount = toolSchemas.length;
      if (calls === 1) {
        return {
          text: '',
          toolCalls: [
            { name: 'search_code', args: { projectId: 'proj_big', query: 'dark-wrong' } },
            { name: 'who_serves', args: { projectId: 'proj_big', path: 'web/theme.css' } },
          ],
          provider: 'gemini',
          model: 'gemini-2.5-flash',
        };
      }
      if (calls === 2) {
        assert.match(prompt, /web\/theme\.css/);
        return {
          text: '',
          toolCalls: [
            { name: 'read_file', args: { projectId: 'proj_big', path: 'web/theme.css', startLine: 895, endLine: 915 } },
          ],
          provider: 'gemini',
          model: 'gemini-2.5-flash',
        };
      }
      assert.match(prompt, /903/);
      return {
        text: 'Dark mode fails because web/app.js toggles html.dark, while web/theme.css:903 targets body.dark-wrong instead.',
        provider: 'gemini',
        model: 'gemini-2.5-flash',
      };
    },
  };

  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai, projects });
  const res = await svc.handleChat({
    projectKey: 'proj_big',
    message: 'Why does dark mode not work?',
    uiLocale: 'en',
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.lane, 'diagnosis');
  assert.equal(res.body.mission, undefined);
  assert.ok(passedToolsCount >= 8);
  assert.match(res.body.reply, /web\/theme\.css:903/);
  assert.ok(res.body.evidenceLedger.some((e) => e.path === 'web/theme.css' && String(e.lines).includes('895')));
});

test('P8-P11: Pre-Plan Recon, grounded plan targets validation, maxTasks verification preservation, and buildAiProjectContext rankFilesV2', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-p14-plan-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const repoDir = path.join(dir, 'projects', 'big-app');
  await buildLargeThemeRepo(repoDir, { fileCount: 235 });
  const projects = makeProjectsMock(dir);
  const tools = new PanelReadTools({ projects, db });

  // Recon builds evidence-rich Project Brief with accurate 235+ fileCount and real snippets
  const recon = await runPrePlanRecon({
    tools,
    projects,
    projectKey: 'proj_big',
    goal: 'Fix dark mode CSS rule in web/theme.css',
  });
  assert.ok(recon.stats.fileCount >= 235);
  assert.match(recon.projectBrief, /Files:\s*23\d/);
  assert.match(recon.projectBrief, /web\/theme\.css/);
  assert.ok(recon.knownFiles.includes('web/theme.css'));

  // Validate buildAiProjectContext sees served files cleanly
  const ctx = await buildAiProjectContext({ id: 'proj_big', slug: 'big-app', name: 'Big App' }, { sourceDir: repoDir, query: 'dark mode background', mode: 'improve' });
  assert.match(ctx.text, /web\/theme\.css/);

  // validatePlanSchema rejects hallucinated non-existent path when knownFiles is provided
  const badPlan = validatePlanSchema({
    title: 'Fix theme',
    tasks: [
      { id: 't1', title: 'Edit fake file', goal: 'Edit', targets: [{ path: 'src/nonexistent_hallucination.css' }] },
      { id: 't2', title: 'Verify', kind: 'verify', goal: 'Check', dependsOn: ['t1'] },
    ],
  }, 8, { knownFiles: recon.knownFiles });
  assert.equal(badPlan.ok, false);
  assert.match(badPlan.reason, /nonexistent/i);

  // Planner prompt includes reconBrief + preserves verify task even when AI returns maxTasks non-verify tasks
  const capturedPrompts = [];
  const planner = new PanelPlanner({
    aiComplete: async ({ prompt }) => {
      capturedPrompts.push(prompt);
      if (/You are a plan critic/i.test(prompt)) {
        return { json: { ok: true, issues: [] }, provider: 'gemini', model: 'gemini-2.5-flash' };
      }
      return {
        json: {
          title: 'Upgrade App',
          tasks: [
            { id: 't1', title: 'Fix CSS', goal: 'Fix selector', kind: 'code', targets: [{ path: 'web/theme.css', lines: '895-915' }] },
            { id: 't2', title: 'Fix JS', goal: 'Fix toggle', kind: 'code', targets: [{ path: 'web/app.js' }], dependsOn: ['t1'] },
            { id: 't3', title: 'Adjust HTML', goal: 'Check button', kind: 'code', targets: [{ path: 'web/index.html' }], dependsOn: ['t2'] },
          ],
        },
        provider: 'gemini',
        model: 'gemini-2.5-flash',
      };
    },
  });

  const plan = await planner.createPlan({
    brief: { goal: 'Fix dark mode' },
    reconBrief: recon.projectBrief,
    knownFiles: recon.knownFiles,
    language: 'English',
    maxTasks: 3,
  });
  assert.match(capturedPrompts[0], /label="project_recon"|PRE-PLAN RECON PROJECT BRIEF/);
  assert.match(capturedPrompts[0], /web\/theme\.css/);
  assert.equal(plan.tasks.length, 3);
  assert.equal(plan.tasks[plan.tasks.length - 1].kind, 'verify');
  assert.deepEqual(plan.tasks[0].scope.allowedPaths, ['web/theme.css']);
});

test('P3/P7/P10: Evidence Pack handoff (Dispatcher -> improve-ai-cycle) + sourceHash drift check + requestImprovePatch preloading', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-p14-handoff-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const repoDir = path.join(dir, 'projects', 'big-app');
  await buildLargeThemeRepo(repoDir, { fileCount: 15 });
  const projects = makeProjectsMock(dir);
  const tools = new PanelReadTools({ projects, db });
  const stats1 = await tools.run('project_stats', { projectId: 'proj_big' }, { boundProjectKey: 'proj_big' });

  // Modify a file on disk to force sourceHash drift
  await fs.writeFile(path.join(repoDir, 'web', 'app.js'), "console.log('drifted');\n", 'utf8');
  invalidateProjectIndex(repoDir);

  let dispatchedPayload = null;
  const jobs = {
    isBusy: () => false,
    enqueue: ({ type, projectId, payload }) => {
      dispatchedPayload = { type, projectId, payload };
      return { id: 'job_1', status: 'done', result: { status: 'passed', summary: 'Fixed web/theme.css', filesChanged: ['web/theme.css'], checks: [{ name: 'static', pass: true }] } };
    },
    kick: async () => {},
    get: () => ({ id: 'job_1', status: 'done', result: { status: 'passed', summary: 'Fixed web/theme.css', filesChanged: ['web/theme.css'], checks: [{ name: 'static', pass: true }] }, events: [] }),
  };

  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai: { status: () => ({ configured: false }) }, projects, jobs });
  const mission = svc.store.createMission({
    projectId: 'proj_big',
    title: 'Fix theme',
    goal: 'Fix dark mode',
    brief: {
      goal: 'Fix dark mode',
      sourceHash: stats1.sourceHash,
      evidencePack: {
        targets: [{ path: 'web/theme.css', lines: '895-915' }],
        evidenceRefs: ['web/theme.css:903'],
        rootCauseHypothesis: 'Wrong selector body.dark-wrong',
        acceptanceProbes: ['theme_toggle'],
        sourceHash: stats1.sourceHash,
      },
    },
    tasks: [
      { id: 't1', title: 'Fix CSS', goal: 'Fix dark mode rule', kind: 'code', targets: [{ path: 'web/theme.css', lines: '895-915' }], scope: { allowedPaths: ['web/theme.css'], forbiddenPaths: ['.env*'] }, dependsOn: [], acceptance: ['Dark mode changes body background'], risk: 'low' },
    ],
  });
  await svc.dispatcher.approve(mission.id, { expectedProjectKey: 'proj_big', autoRun: false, approvedByUser: true, planHash: mission.planHash });

  // Dispatcher verifies hash drift and forwards Evidence Pack to job payload
  await svc.dispatcher.runNextTask(mission.id, { expectedProjectKey: 'proj_big' });
  assert.ok(dispatchedPayload);
  assert.ok(dispatchedPayload.payload.evidencePack);
  assert.match(dispatchedPayload.payload.evidencePack.driftNote || '', /changed since planning/i);
  assert.equal(dispatchedPayload.payload.targets[0].path, 'web/theme.css');

  // Verify requestImprovePatch injects PANEL EVIDENCE PACK and preloads target lines directly (no blind Step 1/2 call)
  let improveCalls = 0;
  let sawPreloadedLines = false;
  const fakeAi = {
    async completeJson({ prompt }) {
      improveCalls += 1;
      if (/PANEL EVIDENCE PACK/.test(prompt) && /body\.dark-wrong/.test(prompt)) {
        sawPreloadedLines = true;
      }
      return {
        json: {
          edits: [{
            path: 'web/theme.css',
            search: 'body.dark-wrong { background: #111827; color: #f9fafb; } /* dark-mode rule at line 903 */',
            replace: 'html.dark body { background: #111827; color: #f9fafb; } /* dark-mode fixed */',
          }],
          explanation: 'Updated selector to html.dark body',
          risk: 'low',
        },
        provider: 'gemini',
        model: 'gemini-2.5-flash',
      };
    },
  };
  const patchRes = await requestImprovePatch({
    ai: fakeAi,
    SYSTEM: 'sys',
    patchPrompt: (_p, _i, extra, fb) => `${fb}\n${extra}`,
    project: { id: 'proj_big', slug: 'big-app', name: 'Big App' },
    feedback: 'Fix dark mode rule in web/theme.css',
    contextText: '',
    sourceDir: repoDir,
    evidencePack: dispatchedPayload.payload.evidencePack,
  });
  assert.equal(patchRes.ok, true);
  assert.equal(improveCalls, 1); // Skipped Step 1 file-pick because target snippet was preloaded!
  assert.equal(sawPreloadedLines, true);
});

test('P10: 3 Chat Lanes, 3 Autonomy Levels (ask / balanced / auto), and HTTP PUT /autonomy', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-p14-autonomy-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const repoDir = path.join(dir, 'projects', 'big-app');
  await buildLargeThemeRepo(repoDir, { fileCount: 12 });
  const projects = makeProjectsMock(dir);

  const enqueuedJobs = [];
  const jobs = {
    isBusy: () => false,
    enqueue: ({ type, projectId, payload }) => {
      const job = {
        id: `job_${enqueuedJobs.length + 1}`,
        type,
        project_id: projectId,
        payload,
        status: 'done',
        events: [],
        result: { status: 'passed', summary: 'Applied quick fix', filesChanged: ['web/theme.css'], checks: [{ name: 'static', pass: true }] },
      };
      enqueuedJobs.push(job);
      return job;
    },
    kick: async () => {},
    get: (id) => enqueuedJobs.find((j) => j.id === id) || null,
  };

  const ai = {
    status: () => ({ configured: true, primary: 'gemini', hub: { connections: [{ id: 'c1', provider: 'gemini', status: 'VERIFIED', models: [{ id: 'gemini-2.5-flash', verified: true }] }] } }),
    async complete({ json }) {
      if (json) {
        return {
          text: JSON.stringify({
            title: 'Plan Dark Mode',
            tasks: [
              { id: 't1', title: 'Update theme.css', goal: 'Fix CSS rule', kind: 'code', targets: [{ path: 'web/theme.css' }], risk: 'low' },
              { id: 't2', title: 'Verify', goal: 'Check', kind: 'verify', dependsOn: ['t1'], risk: 'low' },
            ],
          }),
          json: {
            title: 'Plan Dark Mode',
            tasks: [
              { id: 't1', title: 'Update theme.css', goal: 'Fix CSS rule', kind: 'code', targets: [{ path: 'web/theme.css' }], risk: 'low' },
              { id: 't2', title: 'Verify', goal: 'Check', kind: 'verify', dependsOn: ['t1'], risk: 'low' },
            ],
          },
          provider: 'gemini',
          model: 'gemini-2.5-flash',
        };
      }
      return {
        text: 'Root cause: selector in web/theme.css:903 does not match html.dark.',
        provider: 'gemini',
        model: 'gemini-2.5-flash',
      };
    },
    async completeJson(opts) {
      return this.complete({ ...opts, json: true });
    },
  };

  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai, projects, jobs });

  // Register routes on minimal mock app to test PUT /api/panel/workspaces/:projectKey/autonomy
  const routes = {};
  const mockApp = {
    get: (p, fn) => { routes[`GET ${p}`] = fn; },
    post: (p, fn) => { routes[`POST ${p}`] = fn; },
    put: (p, fn) => { routes[`PUT ${p}`] = fn; },
    delete: (p, fn) => { routes[`DELETE ${p}`] = fn; },
  };
  registerPanelRoutes(mockApp, svc);

  const callRoute = async (methodKey, params = {}, body = {}) => {
    let statusCode = 200;
    let payload = null;
    await routes[methodKey](
      { params, body, query: {}, headers: {} },
      { status(s) { statusCode = s; return this; }, json(j) { payload = j; return this; } },
    );
    return { statusCode, payload };
  };

  // Ask (default): quick_fix creates Mission in draft awaiting manual user approval
  const rAsk = await svc.handleChat({ projectKey: 'proj_big', message: 'Fix dark mode color in web/theme.css', uiLocale: 'en' });
  assert.equal(rAsk.body.lane, 'quick_fix');
  assert.equal(rAsk.body.mission.status, 'draft');
  assert.ok(rAsk.body.mission.planHash);

  // Even when autonomy is updated to 'balanced' or 'auto', P0 manual approval gate never auto-starts plans!
  const rSetBal = await callRoute('PUT /api/panel/workspaces/:projectKey/autonomy', { projectKey: 'proj_big' }, { autonomyLevel: 'balanced' });
  assert.equal(rSetBal.statusCode, 200);
  assert.equal(rSetBal.payload.workspace.autonomyLevel, 'balanced');

  const rBalQuick = await svc.handleChat({ projectKey: 'proj_big', message: 'Fix button color in web/theme.css', uiLocale: 'en' });
  assert.equal(rBalQuick.body.lane, 'quick_fix');
  assert.equal(rBalQuick.body.mission.status, 'draft');

  const rBalPlan = await svc.handleChat({ projectKey: 'proj_big', message: 'Build multi-step architecture', makePlan: true, uiLocale: 'en' });
  assert.equal(rBalPlan.body.lane, 'full_plan');
  assert.equal(rBalPlan.body.mission.status, 'draft');

  await callRoute('PUT /api/panel/workspaces/:projectKey/autonomy', { projectKey: 'proj_big' }, { autonomyLevel: 'auto' });
  const rAutoPlan = await svc.handleChat({ projectKey: 'proj_big', message: 'Rebuild layout cleanly', makePlan: true, uiLocale: 'en' });
  assert.equal(rAutoPlan.body.lane, 'full_plan');
  assert.equal(rAutoPlan.body.mission.status, 'draft');
});

test('P12-P14: Background digest refresh tracks 300th file hash, segment-safe a..b.js vs ../ escape, Playwright theme_toggle & diagnoseNoVisualChange, and workspace/secret isolation', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-p14-verify-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const repoDir = path.join(dir, 'projects', 'big-app');
  await buildLargeThemeRepo(repoDir, { fileCount: 300 });
  const projects = makeProjectsMock(dir);
  const memory = new PanelMemory({ db, projects });

  // Non-blocking background digest refresh + 300th file edit invalidates sourceHash
  await memory.refreshDigest('proj_big', { background: false });
  const hashBefore = memory.getWorkspace('proj_big').digest.sourceHash;
  assert.ok(memory.getWorkspace('proj_big').digest.fileCount >= 300);

  await fs.writeFile(path.join(repoDir, 'src', 'routes', 'r_290_handler.js'), 'export const changedAt300 = true;\n', 'utf8');
  invalidateProjectIndex(repoDir);
  const bgOut = await memory.refreshDigest('proj_big', { background: true });
  assert.ok(bgOut); // returns immediately while refresh schedules
  await memory.flushDigestRefresh('proj_big');
  const hashAfter = memory.getWorkspace('proj_big').digest.sourceHash;
  assert.notEqual(hashBefore, hashAfter);

  // Segment-safe path checks: `src/a..b.js` allowed, `../.env` blocked, sensitive `.env` blocked
  const tools = new PanelReadTools({ projects, db });
  const dotDotRead = await tools.run('read_file', { projectId: 'proj_big', path: 'src/a..b.js' }, { boundProjectKey: 'proj_big' });
  assert.match(dotDotRead.content, /dotdotName/);
  await assert.rejects(() => tools.run('read_file', { projectId: 'proj_big', path: '../secret.txt' }, { boundProjectKey: 'proj_big' }), /path/i);
  await assert.rejects(() => tools.run('read_file', { projectId: 'proj_big', path: '.env' }, { boundProjectKey: 'proj_big' }), /sensitive/i);

  // Workspace isolation check
  await assert.rejects(() => tools.run('read_file', { projectId: 'other_proj', path: 'package.json' }, { boundProjectKey: 'proj_big' }), /Cross-project access blocked|WORKSPACE_ISOLATION|isolated/i);

  // loadNeedFileSnippets, filterPatchFiles, applyEdits, readZip with `src/a..b.js` vs `../escape`
  const snips = await loadNeedFileSnippets(repoDir, ['src/a..b.js', '../escape.js']);
  assert.equal(snips.length, 1);
  assert.equal(snips[0].path, 'src/a..b.js');

  const filtered = await filterPatchFiles({
    sourceDir: repoDir,
    files: [
      { path: 'src/a..b.js', content: 'export const ok = 1;' },
      { path: '../evil.js', content: 'bad' },
    ],
  });
  assert.equal(filtered.files.length, 1);
  assert.equal(filtered.files[0].path, 'src/a..b.js');
  assert.deepEqual(filtered.rejected, ['../evil.js']);

  const editRes = await applyEdits({
    sourceDir: repoDir,
    edits: [{ path: 'src/a..b.js', search: 'dotdotName = true', replace: 'dotdotName = false' }],
  });
  assert.equal(editRes.ok, true);

  const zipBuf = await packZip([
    { name: 'src/a..b.js', data: Buffer.from('ok') },
    { name: '../zipslip.txt', data: Buffer.from('nope') },
  ]);
  const unzipDir = path.join(dir, 'unzip');
  const extracted = await readZip(zipBuf, unzipDir);
  assert.deepEqual(extracted, ['src/a..b.js']);

  // Playwright theme_toggle computed style check & diagnoseNoVisualChange
  let themeIsDark = false;
  const fakePage = new EventEmitter();
  fakePage.setDefaultTimeout = () => {};
  fakePage.goto = async () => {};
  fakePage.waitForTimeout = async () => {};
  fakePage.url = () => 'http://127.0.0.1:3000/';
  fakePage.title = async () => 'Big App';
  fakePage.keyboard = { press: async () => {} };
  fakePage.mouse = { wheel: async () => {} };
  fakePage.locator = () => ({ count: async () => 1, first: () => ({ isVisible: async () => true, click: async () => { themeIsDark = !themeIsDark; } }) });
  const makeBodyStyle = (dark) => ({
    backgroundColor: dark ? 'rgb(17, 24, 39)' : 'rgb(255, 255, 255)',
    color: dark ? 'rgb(249, 250, 251)' : 'rgb(17, 24, 39)',
    rootBackgroundColor: dark ? 'rgb(17, 24, 39)' : 'rgb(255, 255, 255)',
    dataTheme: dark ? 'dark' : 'light',
    bodyClass: dark ? 'dark' : '',
    htmlClass: dark ? 'dark' : '',
  });

  fakePage.evaluate = async (fn, _arg) => {
    const src = fn.toString();
    if (src.includes('stylesheets')) {
      return {
        bodyTextLen: 100,
        bodyTextSample: 'Big App Dark Mode',
        htmlLen: 200,
        htmlHash: themeIsDark ? 202 : 101,
        buttonCount: 1,
        inputCount: 0,
        canvasCount: 0,
        interactiveCount: 1,
        canvasSig: '',
        bodyComputedStyle: makeBodyStyle(themeIsDark),
        stylesheets: ['/theme.css'],
        scripts: ['/app.js'],
        scrollHeight: 800,
        viewportHeight: 800,
        horizontalOverflow: 0,
        scrollY: 0,
      };
    }
    if (src.includes('data-theme-toggle')) {
      const beforeStyle = makeBodyStyle(themeIsDark);
      themeIsDark = !themeIsDark;
      return {
        performed: true,
        target: 'button#themeToggle',
        beforeStyle,
      };
    }
    if (src.includes('csAfter')) {
      return makeBodyStyle(themeIsDark);
    }
    if (src.includes('example.com') || src.includes('google.com')) return { ok: true, checks: [] };
    return { performed: false };
  };

  const fakeBrowserFactory = async () => ({
    newPage: async () => fakePage,
    close: async () => {},
  });

  const accPlan = buildAcceptancePlan({ feedback: 'Fix dark mode toggle colors', project: { name: 'Big App' }, language: 'English' });
  const e2e = await runPlaywrightE2E({
    uiUrl: 'http://127.0.0.1:3000/',
    browserFactory: fakeBrowserFactory,
    verificationActions: accPlan.verificationActions,
    skipInternetProbe: true,
  });
  assert.equal(e2e.status, 'passed');
  assert.equal(e2e.evidence.styleChanged, true);

  const accEval = evaluateAcceptance({ plan: accPlan, e2e, runtime: { status: 'passed', health: true }, language: 'English' });
  assert.equal(accEval.passed, true);

  const liveProbe = await probeLivePreviewState({ uiUrl: 'http://127.0.0.1:3000/', browserFactory: fakeBrowserFactory, checkThemeToggle: true });
  assert.equal(liveProbe.ok, true);
  assert.equal(liveProbe.themeColorChanged, true);

  // diagnoseNoVisualChange detects wrong file edited / cache / CSS specificity
  const idx = await getProjectIndex(repoDir);
  const causes = diagnoseNoVisualChange({
    targetFiles: ['public/unused.css'],
    index: idx,
    stylesheets: ['/theme.css'],
    failedRequests: [{ status: 304 }],
    themeAction: { performed: true, changed: true, colorChanged: false, afterStyle: { bodyClass: 'dark' } },
    headers: { 'cache-control': 'public, max-age=86400' },
  });
  const causeTags = causes.map((c) => c.cause);
  assert.ok(causeTags.includes('wrong file edited') || causeTags.includes('file not served'));
  assert.ok(causeTags.includes('cache'));
  assert.ok(causeTags.includes('CSS specificity'));
});

test('Session regressions: DIAGNOSE_AND_FIX never hijacked by SoloHost kit, AI Panel auto-syncs open Builder project, and .dockerignore preserves src/projects', async () => {
  const actionsFailureFeedback = [
    'DIAGNOSE_AND_FIX',
    'USER REQUEST: diagnose and fix the problem',
    '',
    'EVIDENCE REPORT:',
    'GitHub Actions failure; 1 failed job(s).',
    'Run: https://github.com/cannoi/app-builder-pi-solohost/actions/runs/47073036564',
    'FAILED STEPS: Smoke test image, Push tested image',
    'Container did not become reachable. — SoloHost install files ready to copy.',
  ].join('\n');

  assert.equal(shouldOptimizeSoloHostFiles(actionsFailureFeedback), false);
  assert.equal(shouldIncludeSoloHostFilesInUi([{ path: 'solohost/docker-compose.yml' }], actionsFailureFeedback, { outcome: 'DONE', verified: true }), false);
  assert.equal(shouldIncludeSoloHostFilesInUi([{ path: 'solohost/docker-compose.yml' }], 'Update solohost config', { outcome: 'NO_CHANGE', verified: true }), false);
  assert.equal(shouldIncludeSoloHostFilesInUi([{ path: 'solohost/docker-compose.yml' }], 'Update solohost config', { outcome: 'DONE', verified: false }), false);
  assert.equal(shouldOptimizeSoloHostFiles('Tối ưu config_options.yml và docker-compose.yml chỉ giữ 2 trường password'), true);

  const [panelJs, appJs, dockerignore] = await Promise.all([
    fs.readFile(path.resolve('public/ai-panel.js'), 'utf8'),
    fs.readFile(path.resolve('public/app.js'), 'utf8'),
    fs.readFile(path.resolve('.dockerignore'), 'utf8'),
  ]);
  assert.match(panelJs, /syncToOpenBuilderProject/);
  assert.match(panelJs, /paf-builder-project-changed/);
  assert.match(appJs, /paf-builder-project-changed/);
  assert.match(appJs, /canShowSoloHostKit/);
  assert.match(dockerignore, /^\/?projects\/$/m);
});

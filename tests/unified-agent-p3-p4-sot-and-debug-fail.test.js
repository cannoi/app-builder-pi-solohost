import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { runUnifiedAgentTask, TASK_MODES } from '../src/agent/unified-runtime.js';
import { verifyUnifiedProject } from '../src/agent/stages/verification.js';
import { readUnifiedLoopState } from '../src/panel/unified-state.js';
import { PanelPlanner } from '../src/panel/planner.js';
import { registerPanelRoutes } from '../src/panel/routes.js';
import { PanelService } from '../src/panel/service.js';
import { createApp } from '../src/http.js';
import { loadConfig } from '../src/config/index.js';
import { openDb } from '../src/storage/db.js';
import { createLogger } from '../src/utils/logger.js';
import { ProjectManager } from '../src/projects/manager.js';
import { SnapshotStore } from '../src/projects/snapshots.js';
import { JobQueue } from '../src/jobs/queue.js';
import { BuildRunner } from '../src/docker/runner.js';
import { Sandbox } from '../src/sandbox/native.js';
import { registerPipeline } from '../src/jobs/pipeline.js';

test('P3 DEBUG/repair with real failing verification runs FEEDBACK_REASONING retry and never reports fake PASS', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-debug-fail-'));
  const cfg = loadConfig();
  cfg.dataDir = path.join(tmpRoot, 'data');
  cfg.projectsDir = path.join(tmpRoot, 'projects');
  cfg.templatesDir = path.resolve('./templates');
  const db = openDb(cfg.dataDir);
  const log = createLogger('error');
  const snapshots = new SnapshotStore({ cfg, db, log });
  const projects = new ProjectManager({ cfg, db, log, snapshots });
  const runner = new BuildRunner({ cfg, log });
  projects.setPreviewRunner(runner);

  const project = await projects.create({ name: 'Broken Health App', idea: 'Debug failing /health endpoint' });
  const srcDir = projects.sourceDir(project.slug);
  await fs.mkdir(path.join(srcDir, 'src'), { recursive: true });
  await fs.writeFile(
    path.join(srcDir, 'package.json'),
    JSON.stringify({ name: 'broken-health', type: 'module', scripts: { start: 'node src/server.js' } }, null, 2),
  );
  // Real broken syntax on round 0; real HTTP 500 on /health on round 1 -> MUST stay FAIL!
  await fs.writeFile(
    path.join(srcDir, 'src', 'server.js'),
    "import http from 'node:http';\nexport const broken = (;\n",
  );

  t.after(async () => {
    await runner.stopApp({ projectSlug: project.slug }).catch(() => {});
    db.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  const roundLog = [];
  const feedbackDecisions = [];

  const result = await runUnifiedAgentTask({
    mode: TASK_MODES.DEBUG,
    request: 'Fix failing /health endpoint in src/server.js',
    project: { ...project, dir: srcDir },
    projects,
    maxFeedbackRounds: 2,
    handlers: {
      CODE_EXECUTION: async ({ round, narrowPlan, feedbackForRetry }) => {
        roundLog.push({ round, hasNarrowPlan: Boolean(narrowPlan), feedbackForRetry: feedbackForRetry || null });
        if (round === 1) {
          // Repair syntax so round 1 proceeds to real live HTTP check, which returns 500
          await fs.writeFile(
            path.join(srcDir, 'src', 'server.js'),
            "import http from 'node:http';\nconst server = http.createServer((req, res) => {\n  res.writeHead(500, { 'content-type': 'application/json' });\n  res.end(JSON.stringify({ ok: false, error: 'db_down' }));\n});\nserver.listen(Number(process.env.PORT || 3000), '0.0.0.0');\n",
          );
        }
        return { ok: true, filesChanged: ['src/server.js'] };
      },
      VERIFICATION: async ({ ctx }) => verifyUnifiedProject({
        project: { ...project, dir: srcDir },
        projects,
        checks: [
          { id: 'project_syntax', type: 'syntax', tool: 'syntax_check', measurable: true },
          { id: 'health_http', type: 'http', method: 'GET', path: '/health', expectedStatus: [200, 299], measurable: true },
        ],
        projectDiscovery: ctx?.projectDiscovery || null,
        restart: true,
      }),
      FEEDBACK_REASONING: async ({ outputs, round, maxRounds }) => {
        const ver = outputs?.VERIFICATION || {};
        const failedChecks = (ver.checks || []).filter((c) => c.status !== 'PASS');
        const hasHardFail = ver.verdict === 'FAIL' || ver.overallStatus === 'FAIL' || failedChecks.some((c) => c.status === 'FAIL');
        if (hasHardFail && round + 1 < maxRounds) {
          const decision = {
            retry: true,
            decision: 'NARROW_REPLAN_AND_RETRY',
            strategy: 'targeted_fix_from_verification_evidence',
            reason: failedChecks[0]?.summary || ver.reason || 'verification_failed',
            failedChecks,
            narrowPlan: { focusChecks: failedChecks.map((c) => ({ id: c.id, status: c.status, summary: c.summary })) },
          };
          feedbackDecisions.push(decision);
          return decision;
        }
        const stop = {
          retry: false,
          decision: 'STOP_AFTER_FAILED_CHECK',
          status: 'failed',
          reason: ver.reason || 'verification_failed',
          failedChecks,
        };
        feedbackDecisions.push(stop);
        return stop;
      },
    },
  });

  // Round 0 syntax FAIL -> FEEDBACK_REASONING retries -> Round 1 HTTP 500 FAIL -> FEEDBACK_REASONING stops
  assert.equal(roundLog.length, 2, 'DEBUG loop must execute initial attempt plus 1 narrow retry');
  assert.equal(roundLog[1].hasNarrowPlan, true, 'Retry round must receive narrowPlan from FEEDBACK_REASONING');
  assert.equal(feedbackDecisions.length, 2);
  assert.equal(feedbackDecisions[0].decision, 'NARROW_REPLAN_AND_RETRY');
  assert.equal(feedbackDecisions[1].decision, 'STOP_AFTER_FAILED_CHECK');

  // MUST NEVER report fake PASS
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.verificationStatus, 'FAIL');
  assert.notEqual(result.taskOutcome?.status, 'PASS');
  assert.ok(result.stagesCompleted.includes('FEEDBACK_REASONING'));

  // Checkpoint persisted authoritative state for Panel SoT
  const savedCtx = await projects.readMetadata(project, 'task-context.json', null);
  assert.ok(savedCtx, 'task-context.json checkpoint must be saved');
  assert.equal(savedCtx.verificationStatus, 'FAIL');
  assert.equal(savedCtx.taskOutcome?.status, 'FAILED');
  assert.ok(Array.isArray(savedCtx.stageHistory) && savedCtx.stageHistory.some((h) => h.stage === 'FEEDBACK_REASONING'));
});

test('P2 thin planning skips pre-loop IDEA_ANALYSIS / PRODUCT_PLANNING / extra Plan Critic AI calls', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-thin-plan-'));
  const cfg = loadConfig();
  cfg.dataDir = path.join(tmpRoot, 'data');
  cfg.projectsDir = path.join(tmpRoot, 'projects');
  cfg.templatesDir = path.resolve('./templates');
  cfg.ai.geminiKey = 'test-key';
  const db = openDb(cfg.dataDir);
  const log = createLogger('error');
  const snapshots = new SnapshotStore({ cfg, db, log });
  const projects = new ProjectManager({ cfg, db, log, snapshots });
  const jobs = new JobQueue({ db, log });
  const runner = new BuildRunner({ cfg, log });
  const sandbox = new Sandbox({ runner });

  const aiTasks = [];
  const ai = {
    hub: { isConfigured: () => true },
    isConfigured: () => true,
    status: () => ({ configured: true, gemini: true, primary: 'gemini' }),
    async completeJson({ task }) {
      aiTasks.push(task);
      return {
        provider: 'mock',
        model: 'mock-flash',
        json: {
          name: 'Simple Notes',
          summary: 'Minimal notes app',
          files: [
            { path: 'package.json', content: JSON.stringify({ name: 'simple-notes', type: 'module', scripts: { start: 'node src/server.js' } }) },
            { path: 'src/server.js', content: "import http from 'node:http';\nhttp.createServer((req, res) => { res.writeHead(200); res.end('ok'); }).listen(Number(process.env.PORT || 3000), '0.0.0.0');\n" },
            { path: 'public/index.html', content: '<!doctype html><html><body><h1>Notes</h1></body></html>' },
          ],
        },
      };
    },
  };

  registerPipeline({ cfg, db, log, ai, projects, snapshots, jobs, runner, sandbox, github: { configured: () => false }, releases: {} });

  t.after(async () => {
    for (const p of projects.list()) {
      await runner.stopApp({ projectSlug: p.slug }).catch(() => {});
    }
    db.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  const job = jobs.enqueue({
    type: 'create_app',
    payload: { idea: 'Simple personal notes app', autoBuild: false },
  });
  await jobs.kick(job);

  assert.equal(aiTasks.includes('IDEA_ANALYSIS'), false, 'create_app must skip pre-loop IDEA_ANALYSIS AI call');
  assert.equal(aiTasks.includes('PRODUCT_PLANNING'), false, 'create_app must skip pre-loop PRODUCT_PLANNING AI call');

  // PanelPlanner.createPlan skips redundant extra Plan Critic call unless forcePlanCritic=true
  let plannerCalls = 0;
  const planner = new PanelPlanner({
    aiComplete: async () => {
      plannerCalls += 1;
      return {
        json: {
          title: 'High-risk update',
          tasks: [{
            id: 't1',
            title: 'Update schema carefully',
            goal: 'Update schema carefully in src/server.js',
            kind: 'code',
            risk: 'high',
            targets: [{ path: 'src/server.js' }],
            dependsOn: [],
            acceptance: ['Server starts cleanly'],
          }],
        },
      };
    },
  });
  const plan = await planner.createPlan({
    brief: { goal: 'Update schema carefully' },
    knownFiles: ['package.json', 'src/server.js'],
    language: 'English',
  });
  assert.ok(plan?.tasks?.length >= 2);
  assert.equal(plannerCalls, 1, 'createPlan must NOT fire a redundant extra AI Plan Critic call by default');
});

test('P4 Panel GET routes expose Unified Agent Loop checkpoint/events as read-only SoT', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-sot-'));
  const cfg = loadConfig();
  cfg.dataDir = path.join(tmpRoot, 'data');
  cfg.projectsDir = path.join(tmpRoot, 'projects');
  cfg.templatesDir = path.resolve('./templates');
  const db = openDb(cfg.dataDir);
  const log = createLogger('error');
  const snapshots = new SnapshotStore({ cfg, db, log });
  const projects = new ProjectManager({ cfg, db, log, snapshots });
  const jobs = new JobQueue({ db, log });
  const runner = new BuildRunner({ cfg, log });

  const project = await projects.create({ name: 'SoT App', idea: 'Verify Panel reads loop SoT' });
  await projects.saveMetadata(project, 'task-context.json', {
    sessionId: 'sess-sot-1',
    taskMode: 'DEBUG',
    taskType: 'DEBUG',
    currentStage: 'finalize',
    status: 'failed',
    fullStatus: 'failed',
    verificationStatus: 'FAIL',
    taskOutcome: { status: 'FAILED', verificationStatus: 'FAIL' },
    stageHistory: [
      { stage: 'REQUEST_UNDERSTANDING', ok: true },
      { stage: 'VERIFICATION', ok: false, reason: 'HTTP 500 for /health' },
      { stage: 'FEEDBACK_REASONING', ok: true, reason: 'STOP_AFTER_FAILED_CHECK' },
    ],
    verificationResults: [{ round: 1, ok: false, verdict: 'FAIL', overallStatus: 'FAIL', summary: '0/1 passed' }],
    modifiedFiles: ['src/server.js'],
    detectedErrors: ['HTTP 500 for /health'],
    updatedAt: new Date().toISOString(),
  });
  await projects.saveMetadata(project, 'uptc-mission-context.json', {
    missionId: 'm-sot-1',
    planHash: 'abc123',
    status: 'failed',
    unifiedRuntime: {
      mode: 'DEBUG',
      status: 'failed',
      stagesCompleted: ['REQUEST_UNDERSTANDING', 'PROJECT_DISCOVERY', 'FEEDBACK_REASONING'],
      taskOutcome: { status: 'FAILED', verificationStatus: 'FAIL' },
      sessionId: 'sess-sot-1',
    },
    completedFiles: { 'src/server.js': 'hash1' },
    updatedAt: new Date().toISOString(),
  });

  const panel = new PanelService({ cfg, db, ai: null, projects, jobs, runner, log });
  const mission = await panel.createMission({
    projectKey: project.id,
    title: 'Debug health failure',
    goal: 'Fix /health HTTP 500',
    allowFallback: true,
    tasks: [{
      id: 't1',
      title: 'Fix health route',
      goal: 'Fix /health route in src/server.js',
      kind: 'repair',
      targets: [{ path: 'src/server.js' }],
      dependsOn: [],
      acceptance: ['GET /health returns 200'],
      risk: 'low',
    }],
  });
  panel.store.recordEvent(mission.id, 't1', 'unified_stages_recorded', 'Unified stages (DEBUG/failed)', {
    mode: 'DEBUG',
    status: 'failed',
    stagesCompleted: ['REQUEST_UNDERSTANDING', 'PROJECT_DISCOVERY', 'FEEDBACK_REASONING'],
    taskOutcome: { status: 'FAILED', verificationStatus: 'FAIL' },
  });

  const app = createApp();
  registerPanelRoutes(app, panel);
  const server = http.createServer((req, res) => app.handle(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await new Promise((r) => server.close(r));
    db.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  const missionRes = await fetch(`${base}/api/panel/missions/${mission.id}?projectKey=${encodeURIComponent(project.id)}`).then((r) => r.json());
  assert.equal(missionRes.ok, true);
  assert.equal(missionRes.unifiedState?.source, 'unified-loop-checkpoint');
  assert.equal(missionRes.unifiedState?.hasCheckpoint, true);
  assert.equal(missionRes.unifiedState?.mode, 'DEBUG');
  assert.equal(missionRes.unifiedState?.verificationStatus, 'FAIL');
  assert.equal(missionRes.unifiedState?.taskOutcome?.status, 'FAILED');
  assert.equal(missionRes.unifiedState?.uptc?.planHash, 'abc123');
  assert.equal(missionRes.unifiedState?.latestStageEvent?.kind, 'unified_stages_recorded');

  const wsRes = await fetch(`${base}/api/panel/workspaces/${encodeURIComponent(project.id)}`).then((r) => r.json());
  assert.equal(wsRes.ok, true);
  assert.equal(wsRes.unifiedState?.source, 'unified-loop-checkpoint');
  assert.equal(wsRes.unifiedState?.verificationStatus, 'FAIL');

  const direct = await readUnifiedLoopState({ projects, projectKey: project.id, mission: missionRes.mission });
  assert.equal(direct.sessionId, 'sess-sot-1');
  assert.equal(direct.uptc?.completedFilesCount, 1);
});

test('P3 caller map audit: all 11 core mutating job handlers use withUnifiedJobRuntime and improve_resume delegates to improve', async () => {
  const src = await fs.readFile(path.resolve('./src/jobs/pipeline.js'), 'utf8');
  const expectedWrapped = [
    'project_diagnose',
    'upgrade_inspect',
    'upgrade_request',
    'upgrade_resume',
    'upgrade_apply',
    'create_app',
    'continue_build',
    'build',
    'improve',
    'apply_patch',
    'mission_task',
  ];
  for (const name of expectedWrapped) {
    const re = new RegExp(`jobs\\.on\\('${name}'\\s*,\\s*withUnifiedJobRuntime\\(`);
    assert.match(src, re, `Expected jobs.on('${name}') to be wrapped with withUnifiedJobRuntime`);
  }
  const startIdx = src.indexOf("jobs.on('improve_resume'");
  assert.ok(startIdx >= 0, 'improve_resume handler must exist');
  const snippet = src.slice(startIdx, startIdx + 1600);
  assert.match(snippet, /jobs\.handlers\.get\('improve'\)/, 'improve_resume must delegate to improve (wrapped by Unified Agent Loop)');
});

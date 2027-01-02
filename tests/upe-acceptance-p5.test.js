import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/storage/db.js';
import { loadConfig } from '../src/config/index.js';
import { createLogger } from '../src/utils/logger.js';
import { ProjectManager } from '../src/projects/manager.js';
import { SnapshotStore } from '../src/projects/snapshots.js';
import { JobQueue } from '../src/jobs/queue.js';
import { BuildRunner } from '../src/docker/runner.js';
import { Sandbox } from '../src/sandbox/native.js';
import { registerPipeline } from '../src/jobs/pipeline.js';
import { PanelReadTools } from '../src/panel/tools.js';
import { PanelService } from '../src/panel/service.js';
import { createTaskContext, runWithTaskContext } from '../src/agent/task-context.js';
import { runRepairController, createRepairLedger } from '../src/upe/repair-controller.js';
import { buildQualityReport, buildRequirementCoverage } from '../src/upe/quality-engine.js';
import { getUnifiedTaskState } from '../src/upe/runtime.js';

test('PanelReadTools connects ProjectContext and records unified tool operations in TaskContext', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-upe-tools-'));
  const cfg = loadConfig();
  cfg.dataDir = path.join(tmpRoot, 'data');
  cfg.projectsDir = path.join(tmpRoot, 'projects');
  const log = createLogger('error');
  const db = openDb(cfg.dataDir);
  const snapshots = new SnapshotStore({ cfg, db, log });
  const projects = new ProjectManager({ cfg, db, log, snapshots });

  t.after(async () => {
    db.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  const project = await projects.create({ name: 'Context Demo', idea: 'Notes app' });
  const src = projects.sourceDir(project.slug);
  await fs.writeFile(path.join(src, 'server.js'), 'console.log("hi");\n');
  await fs.writeFile(path.join(src, 'package.json'), JSON.stringify({ name: 'context-demo' }));

  const tools = new PanelReadTools({ projects, db, snapshots });
  const ctx = createTaskContext({ taskType: 'DIAGNOSE', projectId: project.id, originalRequest: 'Inspect stats' });
  getUnifiedTaskState(ctx);

  await runWithTaskContext(ctx, async () => {
    const stats = await tools.run('project_stats', { projectId: project.id }, { boundProjectKey: project.id });
    assert.equal(stats.projectId, project.id);
    assert.ok(stats.fileCount >= 2);
    const projectCtx = tools.getProjectContext({ projectId: project.id }, { boundProjectKey: project.id });
    const listed = await projectCtx.list();
    assert.ok(listed.some((f) => f.path === 'server.js'));
  });

  assert.equal(ctx.unifiedState.toolOperations.length, 2);
  assert.equal(ctx.unifiedState.toolOperations[0].tool, 'panel-read-tools');
  assert.equal(ctx.unifiedState.toolOperations[0].operation, 'project_stats');
  assert.equal(ctx.unifiedState.toolOperations[1].tool, 'project-context');
  assert.equal(ctx.unifiedState.toolOperations[1].operation, 'list');
});

test('runRepairController blocks ENV failures, rolls back failing repairs, and enforces quality NOT TESTED truthfulness', async () => {
  const envOut = await runRepairController({
    failure: 'Error: listen EACCES: permission denied /app/.env ENOTFOUND',
    ledger: createRepairLedger(),
  });
  assert.equal(envOut.status, 'BLOCKED');

  let rolledBack = false;
  const ledger = createRepairLedger();
  const failVerify = await runRepairController({
    failure: 'TypeError: Cannot read properties of undefined',
    ledger,
    checkpoint: async () => ({ snap: 's1' }),
    rollback: async (ref) => { if (ref?.snap === 's1') rolledBack = true; },
    aiRepair: async () => ({ applied: true, files: ['server.js'] }),
    verify: async () => ({ status: 'FAILED' }),
  });
  assert.equal(failVerify.status, 'FAILED');
  assert.equal(rolledBack, true);
  assert.equal(ledger.attempts.some((a) => a.status === 'ROLLED_BACK'), true);

  const cov = buildRequirementCoverage(
    [{ id: 'REQ-01', description: 'Chat language rule', priority: 'MUST' }],
    { 'REQ-01': { status: 'NOT TESTED' } },
  );
  const report = buildQualityReport(
    [
      { name: 'static', status: 'PASSED' },
      { name: 'browser_qa', status: 'NOT TESTED', summary: 'Chromium unavailable' },
    ],
    { requirements: { results: cov, accepted: false } },
  );
  assert.equal(report.verdict, 'NOT TESTED');
  assert.equal(report.complete, false);
});

test('PanelService and PanelDispatcher forward preferTemplate, templateId, and projectName into mission_task payload', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-dispatch-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const capturedPayloads = [];
  const store = new Map();
  const jobs = {
    isBusy: () => false,
    enqueue: ({ type, projectId, payload }) => {
      const id = `job_${store.size + 1}`;
      const j = { id, project_id: projectId, type, status: 'queued', payload, events: [] };
      store.set(id, j);
      capturedPayloads.push(payload);
      return j;
    },
    kick: async (j) => {
      const rec = store.get(j.id);
      rec.status = 'done';
      rec.result = { status: 'passed', summary: 'done', filesChanged: ['server.js'], checks: [], errors: [], projectId: 'p_created' };
    },
    get: (id) => store.get(id) || null,
    list: () => [...store.values()],
  };
  const ai = {
    status: () => ({ configured: true, primary: 'gemini', hub: { connections: [] } }),
    async complete({ prompt }) {
      if (/EVALUATOR/i.test(prompt)) return { json: { decision: 'accept', reason: 'ok' } };
      return {
        json: {
          title: 'Plan',
          tasks: [{ id: 't1', title: 'Build app', goal: 'Create initial app', kind: 'code', risk: 'low', dependsOn: [] }],
        },
      };
    },
  };

  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai, jobs });
  svc.dispatcher.pollIntervalMs = 10;
  svc.dispatcher._interTaskDelayMs = 10;

  const mission = await svc.createMission({
    projectKey: '_general',
    goal: 'Build a personal workout tracker web app',
    brief: { preferTemplate: false, templateId: 'custom-starter', projectName: 'Fit Track' },
    tasks: [{ id: 't1', title: 'Build app', goal: 'Create initial app', kind: 'code', risk: 'low', dependsOn: [] }],
  });

  await svc.dispatcher.approve(mission.id, { autoRun: true, approvedByUser: true, planHash: mission.planHash });
  for (let i = 0; i < 40; i++) {
    if (svc.store.getMission(mission.id).status === 'done') break;
    await new Promise((r) => setTimeout(r, 20));
  }

  assert.equal(capturedPayloads.length, 1);
  assert.equal(capturedPayloads[0].preferTemplate, false);
  assert.equal(capturedPayloads[0].templateId, 'custom-starter');
  assert.equal(capturedPayloads[0].projectName, 'Fit Track');
});

test('registerPipeline mission_task (!project) runs AI plan, requirement-matrix, quality-report, and testAndMaybeFix repair ledger', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-upe-mission-'));
  const cfg = loadConfig();
  cfg.dataDir = path.join(tmpRoot, 'data');
  cfg.projectsDir = path.join(tmpRoot, 'projects');
  cfg.ai.geminiKey = 'test-key';
  const log = createLogger('error');
  const db = openDb(cfg.dataDir);
  const snapshots = new SnapshotStore({ cfg, db, log });
  const projects = new ProjectManager({ cfg, db, log, snapshots });
  const jobs = new JobQueue({ db, log });
  const runner = {
    run: async () => ({ status: 'passed', health: true, e2e: { status: 'NOT_AVAILABLE', evidence: { browserAvailable: false } } }),
    runApp: async () => ({ status: 'passed', health: true }),
    stopApp: async () => {},
  };
  const sandbox = new Sandbox({ runner: new BuildRunner({ cfg, log }) });

  t.after(async () => {
    db.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  const aiTasks = [];
  const sampleFiles = [
    { path: 'package.json', content: JSON.stringify({ name: 'vi-chat-helper', type: 'commonjs', scripts: { start: 'node server.js', test: 'node test.js' } }) },
    { path: 'server.js', content: "const http=require('http');const s=http.createServer((req,res)=>{if(req.url==='/health'){res.end('ok');return;}res.end('ok');});s.listen(process.env.PORT||8080);\n" },
    { path: 'public/index.html', content: '<!doctype html><html><body><h1>Trợ lý Chat</h1></body></html>' },
    { path: 'test.js', content: 'process.exit(0);\n' },
    { path: 'Dockerfile', content: 'FROM node:22-alpine\nEXPOSE 8080\nCMD ["node","server.js"]\n' },
    { path: '.env.example', content: 'PORT=8080\n' },
    { path: 'README.md', content: '# Vi Chat Helper\n' },
  ];
  const ai = {
    status: () => ({ configured: true, gemini: true, primary: 'gemini' }),
    async completeJson({ task }) {
      aiTasks.push(task);
      if (task === 'IDEA_ANALYSIS') {
        return {
          json: {
            name: 'Vi Chat Helper',
            summary: 'Bilingual chat app',
            core_features: ['chat'],
            questions: [],
            recommended_stack: { language: 'javascript', runtime: 'node', framework: 'none', database: 'none', frontend: 'static-html' },
          },
        };
      }
      if (task === 'PRODUCT_PLANNING') {
        return { json: { name: 'Vi Chat Helper', summary: 'Chat in Vietnamese', features: ['chat'], acceptance_checks: ['Health OK'] } };
      }
      return { json: { files: sampleFiles, notes: 'ok' } };
    },
  };

  registerPipeline({
    cfg, db, log, ai, projects, snapshots, jobs,
    github: { configured: () => false },
    releases: {},
    runner,
    sandbox,
  });

  const job = jobs.enqueue({
    type: 'mission_task',
    payload: {
      missionId: 'm_create',
      taskId: 't1',
      builderMode: 'IMPLEMENT',
      preferTemplate: false,
      projectName: 'Tro Ly Chat VI',
      spec: { kind: 'code', title: 'Tạo app chat tiếng Việt', goal: 'Tạo ứng dụng trò chuyện hỗ trợ người dùng gửi tin nhắn và phản hồi' },
      language: 'Vietnamese',
    },
  });
  await jobs.kick(job);
  const finished = jobs.get(job.id);
  assert.equal(finished.status, 'done');
  assert.equal(finished.result.status, 'passed', JSON.stringify(finished.result.errors));
  assert.ok(aiTasks.includes('IDEA_ANALYSIS'));
  assert.ok(aiTasks.includes('PRODUCT_PLANNING'));

  const created = projects.get(finished.result.projectId);
  assert.equal(created.name, 'Tro Ly Chat VI');
  const matrix = await projects.readMetadata(created, 'requirement-matrix.json', null);
  assert.ok(matrix && matrix.summary.must >= 1);

  const qReport = await projects.readMetadata(created, 'quality-report.json', null);
  assert.ok(qReport);
  assert.equal(qReport.checks.find((c) => c.name === 'browser_qa')?.status, 'NOT TESTED');
  assert.equal(qReport.verdict, 'NOT TESTED');

  const ledger = await projects.readMetadata(created, 'repair-ledger.json', null);
  assert.ok(ledger && Array.isArray(ledger.attempts));
});

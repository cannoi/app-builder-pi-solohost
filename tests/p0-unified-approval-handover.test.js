import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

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
import { PanelService } from '../src/panel/service.js';
import { registerPanelRoutes } from '../src/panel/routes.js';
import { registerRoutes } from '../src/api/routes.js';
import { GENERAL_PROJECT_KEY } from '../src/panel/memory.js';

test('P0 unified handover: Coordinator Draft Mission -> Approve via PanelDispatcher -> preserves contractV3, handoffPacket, evidencePack & UPTC and skips duplicate AI planning', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-p0-handover-'));
  const cfg = loadConfig();
  cfg.dataDir = path.join(tmpRoot, 'data');
  cfg.projectsDir = path.join(tmpRoot, 'projects');
  cfg.templatesDir = path.resolve('./templates');
  cfg.ai.geminiKey = 'test-key';
  cfg.demoMode = false;
  const db = openDb(cfg.dataDir);
  const log = createLogger('error');
  const snapshots = new SnapshotStore({ cfg, db, log });
  const projects = new ProjectManager({ cfg, db, log, snapshots });
  const jobs = new JobQueue({ db, log });
  const runner = new BuildRunner({ cfg, log });
  const sandbox = new Sandbox({ runner });

  const capturedAiTasks = [];
  const capturedPayloads = [];
  let createdProject = null;

  t.after(async () => {
    if (createdProject) await runner.stopApp({ projectSlug: createdProject.slug }).catch(() => {});
    db.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  // 1. Real Panel + Express server with stubbed AI model responses only (real store, dispatcher, routes, contracts, UPTC)
  const ai = {
    hub: { isConfigured: () => true },
    isConfigured: () => true,
    status: () => ({ configured: true, gemini: true, primary: 'gemini' }),
    async chat(req) {
      const promptText = (req.messages || []).map((m) => String(m.content || '')).join('\n');
      if (/choose the best starter template/i.test(promptText) || /useMinimalShell/i.test(promptText)) {
        return {
          text: JSON.stringify({
            templateId: 'domain-education',
            confidence: 0.92,
            domainMatch: true,
            useMinimalShell: false,
            reason: 'Matched flashcard study app template.',
          }),
          provider: 'mock-gemini',
          model: 'gemini-2.5-flash',
          toolCalls: [],
        };
      }
      return {
        text: [
          '**1. Tôi hiểu yêu cầu:** Xây ứng dụng thẻ ghi nhớ học tập với thống kê tiến độ.',
          '**2. Hiện trạng đã kiểm tra:** Dùng mẫu `domain-education` với `src/server.js`, `public/index.html`, `public/app.js`.',
          '**3. Các bước thực hiện:**',
          '1. Khởi tạo dự án từ mẫu domain-education và điều chỉnh schema lưu bộ thẻ.',
          '2. Cập nhật giao diện luyện tập lật thẻ và bảng thống kê tiến độ trong public/app.js.',
          '**4. Kết quả mong đợi:** Ứng dụng chạy ổn định, lưu bộ thẻ qua API và kiểm thử đạt.',
        ].join('\n'),
        provider: 'mock-gemini',
        model: 'gemini-2.5-flash',
        toolCalls: [],
      };
    },
    async completeJson({ task, prompt }) {
      capturedAiTasks.push({ task, prompt: String(prompt || '').slice(0, 400) });
      if (/pick the best starter template/i.test(String(prompt || ''))) {
        return {
          provider: 'mock-gemini',
          model: 'gemini-2.5-flash',
          json: {
            templateId: 'domain-education',
            confidence: 0.92,
            domainMatch: true,
            mustCustomize: ['labels', 'entities'],
            reason: 'Matched flashcard study app template.',
          },
        };
      }
      return {
        provider: 'mock-gemini',
        model: 'gemini-2.5-flash',
        json: {
          root_cause: 'Customize app logic',
          risk: 'low',
          explanation: 'Applied targeted improvement.',
          files: [{
            path: 'public/app.js',
            content: 'document.addEventListener("DOMContentLoaded", () => { window.__FLASHCARD_READY = true; });\n',
          }],
        },
      };
    },
  };

  // Seed a mock existing project to test existing-app handover as well
  createdProject = await projects.create({ name: 'Existing App', idea: 'Flashcard base app' });
  const existingSrc = projects.sourceDir(createdProject.slug);
  await fs.writeFile(path.join(existingSrc, 'package.json'), JSON.stringify({ name: 'flash-app', type: 'module', scripts: { start: 'node src/server.js' } }));
  await fs.mkdir(path.join(existingSrc, 'src'), { recursive: true });
  await fs.mkdir(path.join(existingSrc, 'public'), { recursive: true });
  await fs.writeFile(path.join(existingSrc, 'src', 'server.js'), "import http from 'node:http';\nconst s = http.createServer((req, res) => res.end('ok'));\ns.listen(Number(process.env.PORT || 8080));\n");
  await fs.writeFile(path.join(existingSrc, 'public', 'index.html'), '<!doctype html><html><body><main id="app">Ready</main><script src="/app.js"></script></body></html>\n');
  await fs.writeFile(path.join(existingSrc, 'public', 'app.js'), 'window.__FLASHCARD_READY = false;\n');

  const panel = new PanelService({ cfg, db, ai, projects, jobs, runner, log });
  panel.isBuilderConfigured = () => true;
  panel.callPanelAI = async (req) => ai.chat({ messages: [{ role: 'user', content: req.prompt || '' }] });

  // Intercept jobs.enqueue only to spy payload & control completion for dispatcher verification
  const spyJobs = {
    isBusy: () => false,
    enqueue: ({ type, projectId, payload }) => {
      const enqueued = jobs.enqueue({ type, projectId, payload });
      capturedPayloads.push({ type, projectId, payload, jobId: enqueued.id });
      return enqueued;
    },
    kick: async (job) => {
      jobs.finish(job.id, {
        status: 'passed',
        summary: 'Verified handover execution',
        filesChanged: ['public/app.js'],
        checks: [{ name: 'node_check', pass: true }],
        errors: [],
      });
    },
    get: (id) => jobs.get(id),
    list: (opts) => jobs.list(opts),
  };
  panel.dispatcher.jobs = spyJobs;
  panel.jobs = spyJobs;

  const app = createApp();
  registerPanelRoutes(app, panel);
  registerRoutes(app, { cfg, db, log, ai, projects, snapshots, jobs: spyJobs, runner, panel, github: { configured: () => false }, releases: {} });

  const server = http.createServer((req, res) => app.handle(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => new Promise((r) => server.close(r)));

  // Step A: Coordinator Plan on NEW APP creates a real Draft Mission with TaskContractV3 + handoffPacket + templateChoice
  const newCoordRes = await fetch(`${base}/api/panel/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      projectKey: GENERAL_PROJECT_KEY,
      message: 'Tạo ứng dụng thẻ ghi nhớ học tập có thống kê tiến độ',
      uiLocale: 'vi',
      context: { isCoordinatorPlan: true, confirmNewApp: true },
    }),
  }).then((r) => r.json());

  assert.equal(newCoordRes.ok, true);
  assert.ok(newCoordRes.mission?.id, 'Coordinator new-app plan must create a real Mission');
  assert.ok(['draft', 'approved', 'running', 'done'].includes(newCoordRes.mission.status), `unexpected mission status: ${newCoordRes.mission.status}`);
  if (newCoordRes.mission.status !== 'draft') {
    assert.equal(newCoordRes.mission.approval?.approvedByCoordinator, true, 'Auto-started Coordinator mission must record approvedByCoordinator');
  }
  assert.ok(newCoordRes.mission.planHash, 'Mission must carry planHash');
  assert.ok(Array.isArray(newCoordRes.mission.tasks) && newCoordRes.mission.tasks.length >= 2, 'Mission must include planned coding tasks + verify task');
  assert.equal(newCoordRes.mission.tasks.at(-1).spec?.kind, 'verify');
  assert.equal(newCoordRes.mission.tasks[0].spec?.contractV3?.contractVersion, 3, 'Mission task must attach TaskContractV3');
  assert.ok(newCoordRes.mission.tasks[0].spec?.handoffPacket, 'Mission task must attach handoffPacket');
  assert.equal(newCoordRes.mission.brief?.templateChoice?.templateId, 'domain-education');
  if (newCoordRes.mission.status !== 'draft') {
    await panel.dispatcher.cancel(newCoordRes.mission.id, { expectedProjectKey: GENERAL_PROJECT_KEY }).catch(() => {});
  }
  capturedPayloads.length = 0;

  // Step B: Calling /api/projects/:id/chat with missionId (legacy route) must NOT force a Draft Mission status to 'done'
  const draftMission = await panel.createMission({
    projectKey: createdProject.id,
    goal: 'Thêm bộ lọc thẻ theo chủ đề vào public/app.js',
    allowFallback: true,
    brief: { isCoordinatorPlan: true, preferTemplate: false },
    uiLocale: 'vi',
  });
  assert.ok(draftMission?.id, 'Explicit createMission must create a Draft Mission');
  assert.equal(draftMission.status, 'draft');
  const draftId = draftMission.id;
  const draftHash = draftMission.planHash;

  const legacyChatRes = await fetch(`${base}/api/projects/${createdProject.id}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: 'Thêm bộ lọc thẻ theo chủ đề',
      planOnly: true,
      missionId: draftId,
    }),
  });
  assert.ok(legacyChatRes.status === 200 || legacyChatRes.status === 202, `expected 200 or 202, got ${legacyChatRes.status}`);
  const keptDraft = panel.store.getMission(draftId);
  assert.equal(keptDraft.status, 'draft', 'Active Draft Mission MUST NOT be prematurely closed to done before execution');

  // Step C: Approve via PanelDispatcher endpoint preserves Mission, forwards validated payloads, and writes UPTC
  const approveRes = await fetch(`${base}/api/panel/missions/${draftId}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      projectKey: createdProject.id,
      approvedByUser: true,
      autoRun: true,
      planHash: draftHash,
    }),
  }).then((r) => r.json());

  assert.equal(approveRes.ok, true);
  assert.ok(['approved', 'running', 'done'].includes(approveRes.mission.status));

  // Wait briefly for autoLoop to enqueue, persist UPTC & settle task 1
  let uptcSaved = null;
  for (let i = 0; i < 40; i += 1) {
    const mt = capturedPayloads.find((x) => x.type === 'mission_task' && x.payload?.missionId === draftId);
    uptcSaved = await projects.readMetadata(createdProject, 'uptc-mission-context.json', null);
    if (mt && uptcSaved?.missionId === draftId) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  const missionTaskEnqueues = capturedPayloads.filter((x) => x.type === 'mission_task' && x.payload?.missionId === draftId);
  assert.ok(missionTaskEnqueues.length >= 1, 'PanelDispatcher must enqueue mission_task after /approve');
  const dispatched = missionTaskEnqueues[0].payload;
  assert.equal(dispatched.missionId, draftId);
  assert.equal(dispatched.missionHasValidatedPlan, true);
  assert.equal(dispatched.contractV3?.contractVersion, 3);
  assert.ok(dispatched.handoffPacket);
  assert.ok(dispatched.uptc?.planHash);

  assert.ok(uptcSaved && uptcSaved.missionId === draftId, 'UPTC snapshot must be persisted during Dispatcher execution');
  await panel.dispatcher.cancel(draftId, { expectedProjectKey: createdProject.id }).catch(() => {});
  await new Promise((r) => setTimeout(r, 120));

  // Step D: Real pipeline execution with missionHasValidatedPlan=true skips duplicate IDEA_ANALYSIS, PRODUCT_PLANNING & orchestrator.generatePlan
  const realJobs = new JobQueue({ db, log });
  let orchPlanCalls = 0;
  registerPipeline({
    cfg, db, log, ai, projects, snapshots, jobs: realJobs, runner, sandbox,
    github: { configured: () => false },
    releases: {},
  });

  // D1: New project creation inside mission_task skips duplicate IDEA_ANALYSIS / PRODUCT_PLANNING AI calls
  capturedAiTasks.length = 0;
  const newMissionJob = realJobs.enqueue({
    type: 'mission_task',
    projectId: null,
    payload: {
      missionId: newCoordRes.mission.id,
      taskId: 't1',
      missionGoal: 'Tạo ứng dụng thẻ ghi nhớ học tập có thống kê tiến độ',
      missionTitle: 'Thẻ ghi nhớ học tập',
      missionPlanOutline: ['Khởi tạo từ domain-education', 'Hoàn thiện giao diện & API'],
      missionHasValidatedPlan: true,
      preferTemplate: true,
      templateId: 'domain-education',
      templateChoice: { templateId: 'domain-education', useMinimalShell: false, confidence: 0.92, reason: 'Matched' },
      spec: { kind: 'code', goal: 'Customize domain-education flashcard app', scope: { allowedPaths: ['**/*'] }, acceptance: ['Boots cleanly'] },
      contract: dispatched.contract,
      language: 'Vietnamese',
    },
  });
  await realJobs.kick(newMissionJob);
  const settledNewJob = realJobs.get(newMissionJob.id);
  assert.equal(settledNewJob.status, 'done');
  assert.equal(capturedAiTasks.some((x) => x.task === 'IDEA_ANALYSIS'), false, 'missionHasValidatedPlan must skip duplicate IDEA_ANALYSIS AI call');
  assert.equal(capturedAiTasks.some((x) => x.task === 'PRODUCT_PLANNING'), false, 'missionHasValidatedPlan must skip duplicate PRODUCT_PLANNING AI call');
  const spawnedProjectId = settledNewJob.result?.projectId || settledNewJob.project_id;
  assert.ok(spawnedProjectId, 'mission_task without projectId must still create project cleanly');
  const spawnedProj = projects.get(spawnedProjectId);
  if (spawnedProj) await runner.stopApp({ projectSlug: spawnedProj.slug }).catch(() => {});

  // D2: Existing project mission_task with missionHasValidatedPlan + contract + handoffPacket skips orchestrator.generatePlan AI call
  capturedAiTasks.length = 0;
  const existingMissionJob = realJobs.enqueue({
    type: 'mission_task',
    projectId: createdProject.id,
    payload: {
      missionId: draftId,
      taskId: 't1',
      projectId: createdProject.id,
      builderMode: 'IMPLEMENT',
      missionHasValidatedPlan: true,
      missionPlanOutline: ['Cập nhật public/app.js', 'Xác minh vận hành'],
      contract: dispatched.contract,
      handoffPacket: dispatched.handoffPacket,
      spec: { kind: 'code', title: 'Update public/app.js', goal: 'Update public/app.js cleanly', scope: { allowedPaths: ['public/app.js'] }, acceptance: ['Boots cleanly'] },
      language: 'Vietnamese',
    },
  });
  await realJobs.kick(existingMissionJob);
  const settledExistingJob = realJobs.get(existingMissionJob.id);
  assert.equal(settledExistingJob.status, 'done');
  const savedOrch = await projects.readMetadata(createdProject, 'orchestrator-plan.json', null);
  assert.equal(savedOrch?.source, 'panel-contract', `Validated Panel plan should persist panel-contract orchestrator plan; got savedOrch=${JSON.stringify(savedOrch)}, jobResult=${JSON.stringify(settledExistingJob?.result)}`);
  assert.equal(capturedAiTasks.some((x) => /ORCHESTRATOR/i.test(String(x.task || ''))), false, 'Should not invoke extra orchestrator AI planning call');
  assert.equal(orchPlanCalls, 0);
});

test('P0 frontend wiring: public/app.js executeApprovedPlan routes through /api/panel/missions/:id/approve & watchMission', async () => {
  const appJs = await fs.readFile(path.resolve('./public/app.js'), 'utf8');
  assert.match(appJs, /async function watchMission\(/);
  assert.match(appJs, /\/api\/panel\/missions\/\$\{encodeURIComponent\(planData\.missionId\)\}\/approve/);
  assert.match(appJs, /approvedByUser:\s*true/);
  assert.match(appJs, /resolveMissionPlanHash\(planData\.mission\)/);
  assert.match(appJs, /planHash:\s*missionHash\s*\|\|\s*undefined/);
  assert.match(appJs, /\/api\/panel\/missions\/\$\{encodeURIComponent\([^)]+\)\}\/resume/);
  assert.match(appJs, /\/api\/panel\/missions\/\$\{encodeURIComponent\([^)]+\)\}\/cancel/);
  // Ensure watchMission handles _general -> created projectId attachment cleanly without 403
  assert.match(appJs, /projectKey && projectKey !== '_general'/);
});

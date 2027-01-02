import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { SYSTEM_BUILD } from '../src/ai/prompts.js';
import { runAgentCreate } from '../src/agent/agent-create.js';
import * as webResearchMod from '../src/agent/tools/web-research.js';
import { createDiagnosisReport, diagnosisToPlanContext } from '../src/panel/diagnosis.js';
import { PanelPlanner } from '../src/panel/planner.js';
import { buildTaskContractV3, buildHandoffPacketV2, validateReturnReport } from '../src/panel/task-contract-v3.js';
import { MissionStore } from '../src/panel/missions.js';
import { PanelMemory, GENERAL_PROJECT_KEY } from '../src/panel/memory.js';
import { PanelService } from '../src/panel/service.js';
import * as dispatcherMod from '../src/panel/dispatcher.js';
import { registerPanelRoutes } from '../src/panel/routes.js';
import { registerRoutes } from '../src/api/routes.js';
import { formatUserReport, TERMINAL } from '../src/jobs/operation.js';
import * as pipelineMod from '../src/jobs/pipeline.js';
import * as planViewMod from '../public/plan-view.js';
import * as managerMod from '../src/projects/manager.js';
import { openDb } from '../src/storage/db.js';
import { loadConfig } from '../src/config/index.js';

const { PanelDispatcher } = dispatcherMod;
const { ProjectManager } = managerMod;

function createTestProjects(dir) {
  const cfg = loadConfig();
  cfg.dataDir = dir;
  cfg.projectsDir = path.join(dir, 'projects');
  const db = openDb(dir);
  const projects = new ProjectManager({ cfg, db, log: { info() {}, warn() {}, error() {} } });
  return { projects, db, cfg };
}

async function withTmpDir(prefix, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// A2: Quick-fix syntax, prompt size, and locked non-tool fallback
test('A2: dispatcher exports MAX_USER_RECOVERY_GRANTS & hasExecutionApproval; SYSTEM_BUILD < 6000; agent-create falls back on repeated_tool_batch', async () => {
  assert.equal(dispatcherMod.MAX_USER_RECOVERY_GRANTS, 3);
  assert.equal(typeof dispatcherMod.hasExecutionApproval, 'function');
  assert.ok(SYSTEM_BUILD.length < 6000, `Expected SYSTEM_BUILD < 6000 chars, got ${SYSTEM_BUILD.length}`);
  for (const token of ['0.0.0.0', 'PORT || 8080', '/health', 'escapeHtml', 'node:sqlite', 'paf-made-by', 'batch_write_files', 'search_replace']) {
    assert.ok(SYSTEM_BUILD.includes(token), `SYSTEM_BUILD missing critical invariant: ${token}`);
  }

  await withTmpDir('paf-a2-create-', async (dest) => {
    let calls = 0;
    const ai = {
      status: () => ({ configured: true, hub: { lockPreferredModel: true, preferredModel: 'local:no-tools' } }),
      complete: async ({ requireTools, avoidModels = [] }) => {
        calls += 1;
        if (requireTools) {
          return {
            text: '',
            toolCalls: [
              { id: 'c1', name: 'list_files', args: {} },
              { id: 'c2', name: 'list_files', args: {} },
              { id: 'c3', name: 'list_files', args: {} },
              { id: 'c4', name: 'list_files', args: {} },
              { id: 'c5', name: 'list_files', args: {} },
            ],
            provider: 'local',
            model: 'no-tools',
          };
        }
        assert.deepEqual(avoidModels, [], 'Locked model 1-shot file-block must run on SAME locked model');
        return {
          provider: 'local',
          model: 'no-tools',
          text: [
            '=== FILE: package.json ===',
            '{"name":"demo-app","type":"module","dependencies":{"express":"^4.21.2"},"scripts":{"start":"node src/server.js"}}',
            '=== END FILE ===',
            '=== FILE: src/server.js ===',
            "import express from 'express'; const app = express(); app.get('/health', (_q,r)=>r.json({ok:true})); app.listen(process.env.PORT||8080,'0.0.0.0');",
            '=== END FILE ===',
            '=== FILE: public/index.html ===',
            '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Demo</title></head><body><h1>Demo</h1></body></html>',
            '=== END FILE ===',
          ].join('\n'),
        };
      },
    };
    const res = await runAgentCreate({
      ai,
      project: { id: 'p-a2', slug: 'demo-app', name: 'Demo App', idea: 'Simple counter app' },
      dest,
      idea: 'Simple counter app',
      language: 'English',
      enableFileBlockFallback: true,
      emit: () => {},
    });
    assert.ok(res.files.includes('src/server.js'), 'Expected 1-shot fallback to create src/server.js');
    assert.equal(res.protocol, 'file-block');
    assert.ok(calls >= 2);
  });
});

// A3: Diagnosis runtime validation & flow into Planner -> ContractV3
test('A3: diagnosisToPlanContext gates unverified claims and flows verified root cause into TaskContractV3 (even in fallbackPlan)', async () => {
  const unverifiedReport = {
    symptom: 'Save button fails',
    layer: 'api',
    rootCause: 'Guessed bug without evidence',
    evidence: [],
    evidenceGaps: ['Missing server logs'],
  };
  const gatedCtx = diagnosisToPlanContext(unverifiedReport, { userRequirement: 'Fix save button' });
  assert.equal(gatedCtx.rootCauseRef, null, 'Unverified diagnosis with empty evidence must nullify rootCauseRef');
  assert.equal(gatedCtx.confidence, 'unverified');
  assert.equal(gatedCtx.evidenceInsufficient, true);
  assert.ok(gatedCtx.evidenceGaps.includes('Missing server logs'));

  const validReport = createDiagnosisReport({
    symptom: 'POST /api/items returns 500',
    layer: 'database',
    rootCause: 'Missing data directory before new DatabaseSync',
    evidence: [{ file: 'src/server.js', line: 12, summary: 'new DatabaseSync("data/app.db") without mkdirSync', confidence: 'confirmed' }],
    impact: { directlyAffected: ['src/server.js'], affectedApis: ['/api/items'], affectedTables: ['items'] },
    regressionTests: ['POST /api/items persists record on fresh data dir'],
  });
  const planner = new PanelPlanner({ aiComplete: null });
  const plan = await planner.createPlan({
    brief: { goal: 'Fix POST /api/items 500 error', diagnosisReport: validReport },
    knownFiles: ['src/server.js', 'public/app.js'],
    allowFallback: true,
  });
  assert.ok(plan.diagnosisContext, 'fallbackPlan must include diagnosisContext');
  assert.equal(plan.diagnosisContext.rootCauseRef, 'Missing data directory before new DatabaseSync');
  const firstContract = plan.tasks[0]?.spec?.contractV3;
  assert.ok(firstContract, 'Task 1 must carry contractV3');
  assert.equal(firstContract.rootCauseRef, 'Missing data directory before new DatabaseSync');
  assert.ok(firstContract.affectedComponents.includes('src/server.js'));
  assert.ok(firstContract.regressionTests.includes('POST /api/items persists record on fresh data dir'));
});

// A4: Mid-run idempotent project attachment from _general
test('A4: PanelDispatcher attaches project_id inside #pollJobUntilDone immediately and idempotently', async () => {
  await withTmpDir('paf-a4-attach-', async (dir) => {
    const store = new MissionStore({ dataDir: dir });
    const memory = new PanelMemory({ cfg: { dataDir: dir } });
    const { projects, db } = createTestProjects(dir);
    try {
      const createdProj = await projects.create({ name: 'Cafe Shop', idea: 'Cafe POS' });
      const m = store.createMission({
        projectId: GENERAL_PROJECT_KEY,
        title: 'Create Cafe POS',
        goal: 'Create Cafe POS',
        brief: { goal: 'Create Cafe POS', isCoordinatorPlan: true },
        tasks: [{ id: 't1', title: 'Create app', goal: 'Create app', kind: 'create' }],
      });
      const fakeJob = {
        id: 'job-a4-1',
        status: 'running',
        project_id: null,
        events: [],
      };
      let polls = 0;
      const fakeJobs = {
        enqueue: ({ type, projectId, payload }) => ({ id: 'job-a4-1', type, projectId, payload, status: 'running', events: [] }),
        get: (id) => {
          if (id !== 'job-a4-1') return null;
          polls += 1;
          if (polls === 1) {
            // Still running when project_id is first reported!
            fakeJob.project_id = createdProj.id;
            return { ...fakeJob };
          }
          fakeJob.status = 'done';
          fakeJob.result = { status: 'done', summary: 'Created cleanly', filesChanged: ['src/server.js'], checks: [{ name: 'health', pass: true }], projectId: createdProj.id };
          return { ...fakeJob };
        },
        kick: async () => {},
      };
      let midPollAttachedProjectId = null;
      const origRecordEvent = store.recordEvent.bind(store);
      store.recordEvent = (mid, tid, kind, msg, data) => {
        if (kind === 'workspace_attached' && fakeJob.status === 'running') {
          midPollAttachedProjectId = store.getMission(mid)?.projectId || data?.projectId;
        }
        return origRecordEvent(mid, tid, kind, msg, data);
      };
      const dispatcher = new PanelDispatcher({
        store,
        memory,
        projects,
        jobs: fakeJobs,
        evaluator: { evaluate: async () => ({ decision: 'passed', source: 'test_stub', reason: 'ok' }) },
        pollIntervalMs: 5,
        interTaskDelayMs: 0,
        postFailurePauseMs: 0,
      });
      await dispatcher.approve(m.id, { expectedProjectKey: GENERAL_PROJECT_KEY, approvedByUser: true, autoRun: false, planHash: m.planHash });
      await dispatcher.runNextTask(m.id, { autoLoop: false });
      const finalM = store.getMission(m.id);
      assert.equal(midPollAttachedProjectId, createdProj.id, 'Project must be attached mid-run while job is still running');
      assert.equal(finalM.projectId, createdProj.id);
      const attachEvents = (finalM.events || []).filter((e) => e.kind === 'workspace_attached');
      assert.equal(attachEvents.length, 1, 'Attachment must be idempotent without duplicate workspace_attached events');
    } finally {
      db.close();
    }
  });
});

// A5: Pure computeMissionProgress without stage weight blending
test('A5: computeMissionProgress derives pct cleanly from actual task completion ratio + waiting notice metrics', () => {
  assert.equal(typeof planViewMod.computeMissionProgress, 'function', 'plan-view.js must export computeMissionProgress');
  const now = Date.now();
  const m = {
    createdAt: new Date(now - 25_000).toISOString(),
    usage: { startedAt: new Date(now - 25_000).toISOString() },
    tasks: [
      { id: 't1', title: 'Setup DB', status: 'passed' },
      { id: 't2', title: 'Build API routes', status: 'running' },
      { id: 't3', title: 'Wire frontend', status: 'pending' },
      { id: 't4', title: 'Verify', status: 'pending' },
    ],
    events: [{ kind: 'task_started', at: new Date(now - 22_000).toISOString() }],
  };
  const p = planViewMod.computeMissionProgress(m, { now });
  assert.equal(p.total, 4);
  assert.equal(p.done, 1);
  assert.equal(p.currentIndex, 2);
  assert.equal(p.currentTitle, 'Build API routes');
  assert.ok(p.pct >= 25 && p.pct <= 35, `Expected pct strictly anchored to 1/4 tasks (~25-31%), got ${p.pct}`);
  assert.ok(p.elapsedMs >= 24_000);
  assert.ok(p.silentMs >= 21_000);

  const mDone = {
    ...m,
    tasks: m.tasks.map((t) => ({ ...t, status: 'passed' })),
  };
  assert.equal(planViewMod.computeMissionProgress(mDone, { now }).pct, 100);
});

// A6: Attachment staging persisted on disk + preserved on Dispatcher path
test('A6: /api/panel/attachments/digest stages raw files cleanly on disk and public/app.js uses Dispatcher for new apps with files', async () => {
  const appJs = await fs.readFile(path.resolve('public/app.js'), 'utf8');
  assert.doesNotMatch(appJs, /!\(files\.length\s*>\s*0\s*&&\s*!projectId\)/, 'canUseDispatcher must not disable Dispatcher when new app has files');

  await withTmpDir('paf-a6-stage-', async (dir) => {
    const store = new MissionStore({ dataDir: dir });
    const memory = new PanelMemory({ cfg: { dataDir: dir } });
    const panel = new PanelService({ store, memory, planner: new PanelPlanner({}), cfg: { dataDir: dir } });
    const routes = new Map();
    const miniApp = {
      get: (p, fn) => routes.set(`GET ${p}`, fn),
      post: (p, fn) => routes.set(`POST ${p}`, fn),
      put: (p, fn) => routes.set(`PUT ${p}`, fn),
      delete: (p, fn) => routes.set(`DELETE ${p}`, fn),
    };
    registerPanelRoutes(miniApp, panel);
    const handler = routes.get('POST /api/panel/attachments/digest');
    assert.equal(typeof handler, 'function');
    let statusCode = 200;
    let json = null;
    await handler(
      {
        body: {
          files: [{
            name: '../../spec-notes.txt',
            mime: 'text/plain',
            base64: Buffer.from('Menu: Espresso, Matcha Latte').toString('base64'),
          }],
        },
        headers: {},
      },
      {
        status: (c) => ({ json: (d) => { statusCode = c; json = d; } }),
        json: (d) => { json = d; },
      },
    );
    assert.equal(statusCode, 200);
    assert.equal(json.ok, true);
    assert.ok(json.stagingId, 'Must return stagingId for staged raw files');
    const stagedDir = path.join(dir, 'staged-attachments', json.stagingId);
    const entries = await fs.readdir(stagedDir);
    assert.ok(entries.some((f) => f.endsWith('spec-notes.txt')), `Expected sanitized staged file, got ${entries}`);
  });
});

// A7: TEMPLATE_SAMPLE_PENDING distinct state
test('A7: ProjectManager STATES includes TEMPLATE_SAMPLE_PENDING and pipeline/UI separate sample template status from WAITING_APPROVAL', async () => {
  assert.ok(Array.isArray(managerMod.STATES) && managerMod.STATES.includes('TEMPLATE_SAMPLE_PENDING'), 'ProjectManager STATES must include TEMPLATE_SAMPLE_PENDING');
  const pipeSrc = await fs.readFile(path.resolve('src/jobs/pipeline.js'), 'utf8');
  assert.match(pipeSrc, /onlyCustomizeGap[\s\S]{0,600}projects\.setStatus\(project,\s*'TEMPLATE_SAMPLE_PENDING'\)/);
  const appJs = await fs.readFile(path.resolve('public/app.js'), 'utf8');
  assert.ok(appJs.includes('TEMPLATE_SAMPLE_PENDING'), 'public/app.js must handle TEMPLATE_SAMPLE_PENDING distinctly');
});

// A8: Return Report validation classifies all 7 outcome categories accurately
test('A8: validateReturnReport classifies all 7 categories and never conflates provider/timeout/infra failures with schema errors', () => {
  const valid = validateReturnReport({
    filesChanged: ['src/server.js'],
    assumptions: [],
    unverified: [],
    decisionsMade: ['Added health check'],
    risks: [],
    nextSuggestions: [],
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.category, 'completed');

  const timeoutOut = validateReturnReport({ status: 'failed' }, { job: { status: 'failed', error: 'Mission task timed out (AI_TIMEOUT)' } });
  assert.equal(timeoutOut.ok, false);
  assert.equal(timeoutOut.category, 'timeout');
  assert.equal(timeoutOut.shouldReplan, false);

  const provOut = validateReturnReport({}, { providerInfra: { code: 'AI_RATE_LIMIT', message: 'HTTP 429' } });
  assert.equal(provOut.ok, false);
  assert.equal(provOut.category, 'provider_failure');
  assert.equal(provOut.shouldPauseForRetry, true);

  const infraOut = validateReturnReport({}, { job: { status: 'failed', error: 'ENOSPC: no space left on device' } });
  assert.equal(infraOut.ok, false);
  assert.equal(infraOut.category, 'infrastructure_failure');

  const toolOut = validateReturnReport({ status: 'failed', errors: [{ code: 'NO_TOOL_CALL', message: 'Model returned no edits' }] }, { writes: 0 });
  assert.equal(toolOut.ok, false);
  assert.equal(toolOut.category, 'tool_execution_failure');
  assert.equal(toolOut.blocksDone, true);

  const verifyOut = validateReturnReport({
    filesChanged: ['src/server.js'],
    assumptions: [],
    unverified: [],
    decisionsMade: [],
    risks: [],
    nextSuggestions: [],
    checks: [{ name: 'smoke', pass: false, detail: '500 Internal Server Error' }],
  });
  assert.equal(verifyOut.ok, false);
  assert.equal(verifyOut.category, 'verification_failure');
  assert.equal(verifyOut.blocksDone, true);

  const badSchema = validateReturnReport({ summary: 'missing required arrays' });
  assert.equal(badSchema.ok, false);
  assert.equal(badSchema.category, 'invalid_output');
  assert.match(badSchema.retryPrompt, /Return Report is invalid/);
});

// A9: Duplicate request detection + escalation inside handleChat
test('A9: PanelService.handleChat detects repeated failed request and escalates strategy with localized notice', async () => {
  await withTmpDir('paf-a9-dup-', async (dir) => {
    const { projects, db } = createTestProjects(dir);
    try {
      const proj = await projects.create({ name: 'Todo App', idea: 'Todo list' });
      await projects.saveMetadata(proj, 'turn-report.json', { outcome: 'FAILED', stopReason: 'no_change', filesWritten: [] });
      const store = new MissionStore({ dataDir: dir });
      const memory = new PanelMemory({ cfg: { dataDir: dir }, projects });
      const ai = {
        status: () => ({ configured: true, primary: 'gemini', hub: {} }),
        complete: async () => ({
          text: 'Tôi sẽ dùng chiến lược nâng cấp trực tiếp vào public/styles.css.\n<plan_json>{"steps":[{"title":"Đổi màu chủ đạo xanh dương","goal":"Update styles","targets":["public/styles.css"],"acceptance":["Primary color updated"]}]}</plan_json>',
          provider: 'gemini',
          model: 'gemini-2.5-flash',
        }),
      };
      const panel = new PanelService({
        store,
        memory,
        planner: new PanelPlanner({ aiComplete: ai.complete }),
        ai,
        projects,
        cfg: { dataDir: dir },
      });
      const dispatcher = new PanelDispatcher({ store, memory, projects, pollIntervalMs: 5 });
      dispatcher.approve = async (id) => store.getMission(id);
      panel.dispatcher = dispatcher;

      const first = await panel.handleChat({
        message: 'Đổi màu chủ đạo sang xanh dương giúp tôi',
        projectKey: proj.id,
        uiLocale: 'vi',
        context: { projectId: proj.id, isCoordinatorPlan: true },
      });
      assert.equal(first.status, 200);

      const second = await panel.handleChat({
        message: 'Đổi màu chủ đạo sang xanh dương giúp tôi',
        projectKey: proj.id,
        uiLocale: 'vi',
        context: { projectId: proj.id, isCoordinatorPlan: true },
      });
      assert.equal(second.status, 200);
      assert.ok(second.body.repeatEscalation?.repeated === true, 'Must detect duplicate request within 30 min');
      assert.ok(['L1', 'L2'].includes(second.body.repeatEscalation?.strategy?.label));
      assert.match(second.body.reply, /L1|L2/);
    } finally {
      db.close();
    }
  });
});

// A10: Ephemeral UI messages never pollute project chat.json
test('A10: /api/projects/:id/remember skips ephemeral UI status lines and public/app.js marks transient status add() calls ephemeral', async () => {
  const appJs = await fs.readFile(path.resolve('public/app.js'), 'utf8');
  assert.match(appJs, /add\('system',\s*`Project:\s*\$\{p\.name\}`,\s*\{\s*ephemeral:\s*true\s*\}\)/);
  assert.match(appJs, /add\('system',\s*'⏹[^']*',\s*\{\s*ephemeral:\s*true\s*\}\)/);

  await withTmpDir('paf-a10-rem-', async (dir) => {
    const { projects, db } = createTestProjects(dir);
    try {
      const proj = await projects.create({ name: 'Notes', idea: 'Notes app' });
      const routes = new Map();
      const reg = (m) => (p, fn) => routes.set(`${m} ${p}`, fn);
      const miniRouter = { get: reg('GET'), post: reg('POST'), put: reg('PUT'), delete: reg('DELETE'), use: () => {} };
      registerRoutes(miniRouter, {
        projects,
        jobs: { list: () => [], get: () => null },
        snapshots: {},
        cfg: { dataDir: dir },
        github: {},
        releases: {},
        runner: {},
        ai: {},
        engineering: {},
      });
      const remHandler = routes.get('POST /api/projects/:id/remember');
      assert.equal(typeof remHandler, 'function');
      const callRem = async (body) => {
        let out = null;
        await remHandler(
          { params: { id: proj.id }, body, headers: {} },
          { status: () => ({ json: (d) => { out = d; } }), json: (d) => { out = d; } },
        );
        return out;
      };
      await callRem({ role: 'system', message: '↻ build is still running · step 1', ephemeral: true });
      await callRem({ role: 'system', message: 'Project: Notes' });
      await callRem({ role: 'assistant', message: 'Added search bar.' });
      const hist = await projects.chatHistory(proj);
      assert.equal(hist.length, 1);
      assert.equal(hist[0].message, 'Added search bar.');
    } finally {
      db.close();
    }
  });
});

// A11: 14-locale parity & localized pipeline/operation reports
test('A11: All 14 locales translate new runtime/status keys and briefRun/briefFail/formatUserReport adapt to non-EN locales', async () => {
  const locales = ['ar', 'de', 'en', 'es', 'fil', 'fr', 'hi', 'id', 'ja', 'ko', 'pt-BR', 'tr', 'vi', 'zh'];
  for (const loc of locales) {
    const pub = JSON.parse(await fs.readFile(path.resolve(`public/locales/${loc}.json`), 'utf8'));
    const src = JSON.parse(await fs.readFile(path.resolve(`src/i18n/messages/${loc}.json`), 'utf8'));
    for (const k of ['agent.waitingAiResponse', 'status.templateSamplePending', 'run.openTestUi']) {
      assert.ok(typeof pub[k] === 'string' && pub[k].trim().length > 0, `public/locales/${loc}.json missing ${k}`);
    }
    for (const k of ['pipeline.brief_run.result', 'pipeline.brief_fail.result', 'op.report.result']) {
      assert.ok(typeof src[k] === 'string' && src[k].trim().length > 0, `src/i18n/messages/${loc}.json missing ${k}`);
    }
  }
  assert.equal(typeof pipelineMod.briefRun, 'function', 'pipeline.js must export briefRun');
  assert.equal(typeof pipelineMod.briefFail, 'function', 'pipeline.js must export briefFail');
  const viRun = pipelineMod.briefRun({ previewPath: '/preview/demo/__app__/' }, 'Vietnamese');
  assert.doesNotMatch(viRun, /^RESULT: App is running\./);
  const viFail = pipelineMod.briefFail('Port busy', 'Vietnamese');
  assert.doesNotMatch(viFail, /^RESULT: Not ready\./);
  const viOp = formatUserReport({ terminalState: TERMINAL.DONE }, { changed: ['src/server.js'], language: 'Vietnamese' });
  assert.doesNotMatch(viOp, /^RESULT: DONE/);
});

// A12: Execution model capability governs packet + contract sizes
test('A12: buildHandoffPacketV2 & buildTaskContractV3 adapt to execution capabilityProfile independently of model name strings', () => {
  const weakCap = { modelId: 'custom-endpoint-alpha', capabilityLevel: 'weak', maxFilesPerBatch: 2, maxContextChars: 8000, supportsTools: false, basis: 'observed' };
  const strongCap = { modelId: 'custom-endpoint-omega', capabilityLevel: 'strong', maxFilesPerBatch: 6, maxContextChars: 28000, supportsTools: true, basis: 'observed' };

  const weakPacket = buildHandoffPacketV2({
    intent: 'Update routes',
    scope: { targets: ['a.js', 'b.js', 'c.js', 'd.js', 'e.js'] },
    capabilityProfile: weakCap,
  });
  const strongPacket = buildHandoffPacketV2({
    intent: 'Update routes',
    scope: { targets: ['a.js', 'b.js', 'c.js', 'd.js', 'e.js'] },
    capabilityProfile: strongCap,
  });
  assert.equal(weakPacket.budgetChars, 3000);
  assert.ok(weakPacket.scope.targets.length <= 2);
  assert.equal(weakPacket.toolGuidance?.preferOneFilePerCall, true);
  assert.equal(strongPacket.budgetChars, 9000);
  assert.equal(strongPacket.scope.targets.length, 5);
  assert.equal(strongPacket.toolGuidance?.verifyEveryTask, true);

  const weakContract = buildTaskContractV3({
    task: { id: 't1', goal: 'Edit UI' },
    verifiedTargets: ['a.js', 'b.js', 'c.js', 'd.js'],
    capabilityProfile: weakCap,
  });
  assert.equal(weakContract.maxFiles, 2);
  assert.equal(weakContract.toolGuidance?.preferOneFilePerCall, true);
});

// A13: Coordinator research budget caps + researchFindings persistence + safe image guard
test('A13: Coordinator enforces research token/time budget & persists researchFindings; safeFetchImageAsset enforces SSRF/MIME/size/license checks', async () => {
  assert.equal(typeof webResearchMod.safeFetchImageAsset, 'function', 'web-research.js must export safeFetchImageAsset');
  const blockedLocal = await webResearchMod.safeFetchImageAsset({ url: 'http://127.0.0.1:8080/logo.png', license: 'CC0', attribution: 'local' });
  assert.equal(blockedLocal.status, 'NOT_AVAILABLE');
  assert.equal(blockedLocal.code, 'BLOCKED_LOCAL_URL');

  const unattributed = await webResearchMod.safeFetchImageAsset({ url: 'https://example.com/photo.png' });
  assert.equal(unattributed.status, 'NOT_AVAILABLE');
  assert.equal(unattributed.code, 'LICENSE_OR_ATTRIBUTION_REQUIRED');

  const badMime = await webResearchMod.safeFetchImageAsset({
    url: 'https://example.com/page.html',
    license: 'CC0',
    attribution: 'Example Author',
    resolveSafeUrl: async () => ({ ok: true }),
    fetchImpl: async () => new Response('<html>not image</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
  });
  assert.equal(badMime.status, 'NOT_AVAILABLE');
  assert.equal(badMime.code, 'INVALID_IMAGE_MIME');

  await withTmpDir('paf-a13-coord-', async (dir) => {
    const store = new MissionStore({ dataDir: dir });
    const memory = new PanelMemory({ cfg: { dataDir: dir } });
    let webCalls = 0;
    const tools = {
      run: async (name) => {
        if (name === 'web_search') {
          webCalls += 1;
          return { ok: true, results: [{ title: 'Express 4 guide', url: 'https://expressjs.com/', snippet: 'Official docs' }] };
        }
        return { ok: true };
      },
    };
    const ai = {
      status: () => ({ configured: true, primary: 'gemini', hub: {} }),
      complete: async ({ prompt }) => {
        if (prompt.includes('Tool call limit') || prompt.includes('research budget reached') || webCalls >= 1) {
          return {
            text: 'Đã tra cứu tài liệu chính thức.\n<plan_json>{"steps":[{"title":"Dựng backend Express 4","goal":"Create server","targets":["src/server.js"],"acceptance":["Server responds 200 /health"]}]}</plan_json>',
            provider: 'gemini',
            model: 'gemini-2.5-flash',
          };
        }
        return {
          text: '',
          toolCalls: [{ id: 'w1', name: 'web_search', args: { query: 'express 4 health check' } }],
          provider: 'gemini',
          model: 'gemini-2.5-flash',
        };
      },
    };
    const panel = new PanelService({
      store,
      memory,
      tools,
      planner: new PanelPlanner({ aiComplete: ai.complete }),
      ai,
      cfg: { dataDir: dir },
      coordinatorResearchBudgetMs: 15_000,
      coordinatorResearchTokenBudget: 20_000,
    });
    const dispatcher = new PanelDispatcher({ store, memory, pollIntervalMs: 5 });
    dispatcher.approve = async (id) => store.getMission(id);
    panel.dispatcher = dispatcher;

    const out = await panel.handleChat({
      message: 'Tạo app quản lý lịch khám nha khoa đơn giản',
      projectKey: GENERAL_PROJECT_KEY,
      uiLocale: 'vi',
      context: { isCoordinatorPlan: true, useTemplateLibrary: false },
    });
    assert.equal(out.status, 200);
    assert.ok(Array.isArray(out.body.mission?.brief?.researchFindings) && out.body.mission.brief.researchFindings.length >= 1, 'researchFindings must persist in mission.brief');
    assert.ok(Array.isArray(out.body.planDetails?.researchFindings) && out.body.planDetails.researchFindings.length >= 1, 'researchFindings must persist in planDetails');
  });
});

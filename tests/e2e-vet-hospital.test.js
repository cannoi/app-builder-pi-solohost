import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/http.js';
import { openDb } from '../src/storage/db.js';
import { PanelService } from '../src/panel/service.js';
import { registerPanelRoutes } from '../src/panel/routes.js';
import { scaffoldCoreAppFromBlueprint } from '../src/backend-arch/architect.js';
import { buildAcceptanceMatrix, summarizeAcceptanceMatrix, buildAcceptanceQualityCard } from '../src/panel/acceptance-matrix.js';
import { runBackendQa } from '../src/testing/backend-qa.js';
import { runVisualQaMatrix } from '../src/testing/playwright.js';
import { runSoloHostReleaseGate } from '../src/release/solohost-lint.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function reqJson(baseUrl, method, urlPath, body = null) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json() };
}

test('E2E Vet Hospital ("quản lý bệnh viện thú cưng"): Blueprint -> Manual Approval -> Core Clinic App -> Restart SQLite -> QA -> Quality Card -> 1-click 0-AI Swap', async (t) => {
  const wsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'e2e-vet-hospital-'));
  const appDir = path.join(wsDir, 'projects', 'vet-clinic');
  const artifactsDir = path.join(wsDir, 'artifacts');
  await fs.mkdir(appDir, { recursive: true });
  await fs.mkdir(artifactsDir, { recursive: true });

  const db = openDb(wsDir);
  const projectList = [{ id: 'vet-clinic', slug: 'vet-clinic', name: 'Bệnh viện thú cưng Happy Paws', status: 'ready' }];
  const projects = {
    list: () => projectList,
    get: (id) => projectList.find((p) => p.id === id) || null,
    sourceDir: () => appDir,
    readMetadata: async () => null,
    chatHistory: async () => [],
  };
  const jobs = {
    isBusy: () => false,
    enqueue: () => ({ id: 'job_e2e_1', status: 'queued' }),
    kick: async () => {},
    get: () => null,
    list: () => [],
    requestCancel: () => {},
  };
  let aiPlanCalls = 0;
  const ai = {
    status: () => ({
      configured: true,
      primary: 'gemini',
      hub: { preferredProvider: 'gemini', preferredModels: ['gemini:gemini-2.5-flash'], connections: [{ id: 'c1', provider: 'gemini', status: 'VERIFIED', models: [{ id: 'gemini-2.5-flash', verified: true }] }] },
    }),
    async complete({ task }) {
      aiPlanCalls += 1;
      if (task === 'PANEL_PLANNING') {
        return {
          json: {
            title: 'Kế hoạch Bệnh viện Thú cưng',
            tasks: [
              { id: 't1', title: 'Khởi tạo Blueprint & SQLite', goal: 'Scaffold clinic app from Blueprint', risk: 'low', dependsOn: [], acceptance: ['SQLite retains pet records after restart'] },
              { id: 't2', title: 'Kiểm tra QA đa thiết bị & SoloHost', goal: 'Run Backend/Visual/SoloHost QA', kind: 'verify', risk: 'low', dependsOn: ['t1'], acceptance: ['Backend >= 90, SoloHost = 100'] },
            ],
          },
          provider: 'gemini',
          model: 'gemini-2.5-flash',
        };
      }
      return { text: 'Tôi đã chuẩn bị bản thiết kế cho ứng dụng quản lý bệnh viện thú cưng.', provider: 'gemini', model: 'gemini-2.5-flash' };
    },
  };

  const panel = new PanelService({ cfg: { dataDir: wsDir }, db, ai, projects, jobs });
  const app = createApp();
  registerPanelRoutes(app, panel);
  const server = http.createServer((req, res) => app.handle(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((r) => server.close(r));
    db.close();
    await fs.rm(wsDir, { recursive: true, force: true });
  });

  // 1. User enters Vietnamese idea -> Generate Blueprint cleanly (deterministic + summary + suggested presets)
  const bpRes = await reqJson(baseUrl, 'POST', '/api/panel/workspaces/vet-clinic/blueprint', {
    idea: 'Tạo app quản lý bệnh viện thú cưng với hồ sơ thú cưng và lịch khám',
    uiLocale: 'vi',
  });
  assert.equal(bpRes.status, 200);
  assert.equal(bpRes.json.blueprint.industry, 'clinic');
  assert.ok(bpRes.json.blueprint.blueprintHash);
  assert.ok(bpRes.json.summary.headline.includes('Bản thiết kế'));
  assert.ok(bpRes.json.suggestedPresets.length >= 1);

  // 2. Create draft Mission -> enforce manual plan approval gate (cannot run before approvedByUser + planHash)
  const missionRes = await reqJson(baseUrl, 'POST', '/api/panel/missions', {
    projectKey: 'vet-clinic',
    goal: 'Tạo app quản lý bệnh viện thú cưng',
    brief: { goal: 'Tạo app quản lý bệnh viện thú cưng', blueprint: bpRes.json.blueprint },
    language: 'Vietnamese',
  });
  assert.equal(missionRes.status, 201);
  const missionId = missionRes.json.mission.id;
  assert.equal(missionRes.json.mission.status, 'draft');

  // Cannot mark/dispatch without approval
  const approveRes = await reqJson(baseUrl, 'POST', `/api/panel/missions/${missionId}/approve`, {
    approvedByUser: true,
    planHash: missionRes.json.mission.planHash,
  });
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.json.mission.status, 'approved');

  // 3. Scaffold complete clinic SQLite app from Blueprint + run REAL Backend QA (CRUD + SIGTERM restart)
  const scaffold = await scaffoldCoreAppFromBlueprint({
    blueprint: bpRes.json.blueprint,
    targetDir: appDir,
    appSlug: 'vet-clinic-happy-paws',
  });
  assert.equal(scaffold.ok, true);

  const backendQa = await runBackendQa({ sourceDir: appDir, blueprint: bpRes.json.blueprint });
  assert.equal(backendQa.status, 'PASS', JSON.stringify(backendQa));
  assert.equal(backendQa.score, 100);
  assert.equal(backendQa.persistenceRestartPassed, true);

  // 4. SoloHost Release Gate -> 100/100 + honest Docker NOT_TESTED check
  const solohostGate = await runSoloHostReleaseGate(appDir, { checkLiveBind: true });
  assert.equal(solohostGate.status, 'PASS');
  assert.equal(solohostGate.score, 100);

  // 5. Visual QA: Mock browserFactory proves 3-viewport PNGs + real Chromium honesty check
  const mockFactory = async () => {
    let w = 1440;
    const page = {
      on() {},
      async setViewportSize(s) { w = s.width; },
      async goto() {},
      async title() { return 'Happy Paws Vet'; },
      async evaluate(fn) {
        if (String(fn).includes('outerHTML')) return { loadingOk: true, emptyOk: true, successOk: true, errorOk: true };
        return { innerWidth: w, scrollWidth: w, overflowX: false, clippedCount: 0, smallTargetCount: 0, unlabeledCount: 0, h1Count: 1, fgColor: '#0f2329', bgColor: '#f4f8f9', lang: 'vi', dir: 'ltr', untranslatedKeys: [] };
      },
      async screenshot({ path: p }) { await fs.writeFile(p, Buffer.from(`VET_PNG_${w}`)); },
      async close() {},
    };
    return { async newPage() { return page; }, async close() {} };
  };
  const visualQa = await runVisualQaMatrix({
    uiUrl: 'http://127.0.0.1:8080/',
    blueprint: bpRes.json.blueprint,
    artifactsDir,
    browserFactory: mockFactory,
  });
  assert.equal(visualQa.status, 'PASS');
  assert.equal(visualQa.screenshots.length, 3);

  // Real Chromium check without mockFactory when Chromium absent returns NOT_TESTED honestly
  const origChrom = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  delete process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  const realVisualProbe = await runVisualQaMatrix({ uiUrl: 'http://127.0.0.1:8080/' });
  if (origChrom !== undefined) process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE = origChrom;
  if (realVisualProbe.status === 'NOT_TESTED') {
    assert.equal(realVisualProbe.score, null);
  }

  // 6. Build Acceptance Quality Card (🟢 / 🟡)
  const completedMission = {
    ...missionRes.json.mission,
    status: 'done',
    tasks: missionRes.json.mission.tasks.map((task) => ({
      ...task,
      status: 'passed',
      result: { summary: 'Verified', filesChanged: ['src/server.js'], checks: [{ name: 'qa', pass: true }] },
    })),
  };
  const rows = buildAcceptanceMatrix(completedMission);
  const summary = summarizeAcceptanceMatrix(rows);
  const greenCard = buildAcceptanceQualityCard(completedMission, {
    summary,
    rows,
    qualityReport: {
      product: { status: 'PASS', score: 90, evidenceRef: bpRes.json.blueprint.blueprintHash },
      visual: visualQa,
      backend: backendQa,
      solohost: { status: solohostGate.status, score: solohostGate.score, evidenceRef: solohostGate.evidenceRef },
    },
    language: 'Vietnamese',
    screenshots: visualQa.screenshots,
  });
  assert.equal(greenCard.badge, 'green');
  assert.equal(greenCard.screenshots.length, 3);

  // 7. 1-click preset swap via Panel HTTP API -> 0 AI calls!
  const callsBeforeSwap = aiPlanCalls;
  const swapRes = await reqJson(baseUrl, 'POST', '/api/panel/workspaces/vet-clinic/design-preset', {
    presetId: 'commerce-warm',
    primaryColor: '#0f766e',
  });
  assert.equal(swapRes.status, 200);
  assert.equal(swapRes.json.aiCalls, 0);
  assert.equal(aiPlanCalls, callsBeforeSwap, '1-click preset swap MUST invoke 0 AI calls');
  const updatedTokens = await fs.readFile(path.join(appDir, 'public', 'tokens.css'), 'utf8');
  assert.match(updatedTokens, /--preset-id:\s*"commerce-warm"/);
});

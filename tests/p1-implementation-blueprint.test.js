import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  IMPLEMENTATION_BLUEPRINT_VERSION,
  BLUEPRINT_SCENARIOS,
  inferBlueprintScenario,
  selectBlueprintVariant,
  buildImplementationBlueprint,
  validateImplementationBlueprint,
  summarizeImplementationBlueprintForPlan,
} from '../src/blueprint/implementation-blueprint.js';
import { inspectTemplateForPlanning } from '../src/panel/template-inspector.js';
import { PanelPlanner } from '../src/panel/planner.js';
import { PanelService } from '../src/panel/service.js';
import { loadConfig } from '../src/config/index.js';
import { openDb } from '../src/storage/db.js';
import { createLogger } from '../src/utils/logger.js';
import { ProjectManager } from '../src/projects/manager.js';
import { SnapshotStore } from '../src/projects/snapshots.js';
import { JobQueue } from '../src/jobs/queue.js';
import { BuildRunner } from '../src/docker/runner.js';
import { GENERAL_PROJECT_KEY } from '../src/panel/memory.js';
import { diagnoseUpgradeRequest, inspectUpgrade } from '../src/upgrade/engine.js';
import { getTemplateById } from '../src/templates/library.js';

function shortSha(text) {
  return createHash('sha256').update(String(text)).digest('hex').slice(0, 16);
}

test('P1.1 inferBlueprintScenario & selectBlueprintVariant cover all 5 scenarios with Light/Full selection', () => {
  assert.deepEqual(BLUEPRINT_SCENARIOS, ['CREATE', 'IMPROVE', 'UPGRADE', 'FIX', 'CHANGE_FEATURE']);

  assert.equal(inferBlueprintScenario({ isNewApp: true, message: 'Xây app quản lý chi tiêu' }), 'CREATE');
  assert.equal(inferBlueprintScenario({ isUpgrade: true, message: 'Nâng cấp kiến trúc SoloHost' }), 'UPGRADE');
  assert.equal(inferBlueprintScenario({ isQuickFix: true, message: 'Sửa lỗi bấm nút Lưu không lưu dữ liệu' }), 'FIX');
  assert.equal(inferBlueprintScenario({ changeSpec: { kind: 'theme' }, message: 'Đổi màu nút chính sang xanh dương' }), 'CHANGE_FEATURE');
  assert.equal(inferBlueprintScenario({ message: 'Thêm thống kê điểm theo tuần' }), 'IMPROVE');

  assert.equal(selectBlueprintVariant({ scenario: 'CREATE', targetFiles: ['a.js'] }), 'full');
  assert.equal(selectBlueprintVariant({ scenario: 'UPGRADE', targetFiles: ['a.js'] }), 'full');
  assert.equal(selectBlueprintVariant({ scenario: 'FIX', targetFiles: ['public/app.js', 'public/index.html'] }), 'light');
  assert.equal(selectBlueprintVariant({ scenario: 'FIX', targetFiles: ['src/db.js', 'src/routes/api.js', 'public/app.js', 'public/index.html'], touchesSchemaOrApi: true }), 'full');
  assert.equal(selectBlueprintVariant({ scenario: 'CHANGE_FEATURE', targetFiles: ['public/styles.css'] }), 'light');
  assert.equal(selectBlueprintVariant({ scenario: 'IMPROVE', targetFiles: ['public/app.js', 'public/index.html'] }), 'light');
  assert.equal(selectBlueprintVariant({ scenario: 'IMPROVE', targetFiles: ['src/db.js', 'src/routes/api.js', 'public/app.js', 'public/index.html'], touchesSchemaOrApi: true }), 'full');
});

test('P1.2 template-inspector extracts routeSignatures, domIds, dbTables, and real fileHashes', async () => {
  const tplMeta = await getTemplateById(path.resolve('./templates'), 'domain-education');
  const tplDir = path.resolve('./templates', tplMeta?.source?.path || 'domains/education');
  const inspected = await inspectTemplateForPlanning({
    templateDir: tplDir,
    templateId: 'domain-education',
    idea: 'Tạo app thẻ ghi nhớ học từ vựng tiếng Anh',
    aiCall: null,
    language: 'Vietnamese',
  });

  assert.equal(inspected.templateId, 'domain-education');
  assert.ok(Array.isArray(inspected.knownFiles) && inspected.knownFiles.length >= 3);
  assert.ok(Array.isArray(inspected.routeSignatures));
  assert.ok(Array.isArray(inspected.domIds));
  assert.ok(Array.isArray(inspected.dbTables));
  assert.ok(inspected.fileHashes && typeof inspected.fileHashes === 'object');
  const hashedKeys = Object.keys(inspected.fileHashes);
  assert.ok(hashedKeys.length >= 2, 'Expected template-inspector to hash priority template files');
  for (const rel of hashedKeys) {
    assert.match(inspected.fileHashes[rel], /^[a-f0-9]{16}$/);
    const raw = await fs.readFile(path.join(tplDir, rel), 'utf8');
    assert.equal(inspected.fileHashes[rel], shortSha(raw));
  }
});

test('P1.3 buildImplementationBlueprint & validateImplementationBlueprint compute live baseFileHash, cap core drafts, and forbid unverified PASS', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-p1-bp-'));
  t.after(async () => fs.rm(tmpDir, { recursive: true, force: true }));

  await fs.mkdir(path.join(tmpDir, 'public'), { recursive: true });
  const appJsText = 'export function saveItem() {\n  return fetch("/api/items");\n}\n';
  const cssText = ':root {\n  --primary: #2563eb;\n}\n';
  await fs.writeFile(path.join(tmpDir, 'public/app.js'), appJsText);
  await fs.writeFile(path.join(tmpDir, 'public/styles.css'), cssText);
  await fs.writeFile(path.join(tmpDir, 'public/index.html'), '<div id="main-app"><button id="save-btn">Lưu</button></div>');

  const bpLight = await buildImplementationBlueprint({
    scenario: 'CHANGE_FEATURE',
    goal: 'Đổi màu chính sang xanh lá trên nút Lưu',
    language: 'Vietnamese',
    sourceDir: tmpDir,
    selectedElement: { id: 'save-btn', selector: '#save-btn' },
    changeSpec: { kind: 'theme', targets: [{ path: 'public/styles.css' }, { path: 'public/index.html' }] },
  });

  assert.equal(bpLight.blueprintVersion, IMPLEMENTATION_BLUEPRINT_VERSION);
  assert.equal(bpLight.variant, 'light');
  assert.equal(bpLight.scenario, 'CHANGE_FEATURE');
  assert.ok(bpLight.fileDraftsOrPatches.length <= 2, 'Light variant caps preliminary core drafts at 2');
  assert.equal(bpLight.verificationContract.forbidUnverifiedPass, true);
  assert.deepEqual(bpLight.verificationContract.allowedVerdicts, ['PASS', 'FAIL', 'NOT_VERIFIED']);
  assert.equal(bpLight.uiAndI18nContracts.replyInUserLanguage, true);
  assert.equal(bpLight.uiAndI18nContracts.userLanguage, 'Vietnamese');

  const cssDraft = bpLight.fileDraftsOrPatches.find((d) => d.path === 'public/styles.css');
  assert.ok(cssDraft, 'Expected CSS draft entry');
  assert.equal(cssDraft.baseFileHash, shortSha(cssText));
  assert.equal(cssDraft.draftStatus, 'needs_completion');

  // With verified caller AI patch matching disk hash -> marks ready_to_write
  const bpReady = await buildImplementationBlueprint({
    scenario: 'FIX',
    goal: 'Fix saveItem endpoint call',
    language: 'English',
    sourceDir: tmpDir,
    evidencePack: { targets: [{ path: 'public/app.js' }] },
    aiDrafts: [{
      path: 'public/app.js',
      baseFileHash: shortSha(appJsText),
      search: 'return fetch("/api/items");',
      replace: 'return fetch("/api/items", { method: "POST" });',
      draftConfidence: 0.92,
    }],
  });
  const checkReady = validateImplementationBlueprint(bpReady);
  assert.equal(checkReady.ok, true);
  assert.equal(checkReady.isComplete, true);
  assert.equal(checkReady.needsTargetedFill, false);

  const invalidCheck = validateImplementationBlueprint({ variant: 'light' });
  assert.equal(invalidCheck.ok, false);
  assert.ok(invalidCheck.missingFields.includes('blueprintVersion'));
  assert.ok(invalidCheck.missingFields.includes('verificationContract'));

  const summaryVi = summarizeImplementationBlueprintForPlan(bpLight, 'Vietnamese');
  assert.ok(summaryVi.label.includes('Nhẹ (Light)'));
  assert.equal(summaryVi.forbidUnverifiedPass, true);
});

test('P1.4 PanelPlanner & PanelService attach Implementation Blueprint v2 for CREATE (Coordinator Plan) and FIX/IMPROVE + persist metadata', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-p1-service-'));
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

  t.after(async () => {
    db.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  const ai = {
    hub: { isConfigured: () => true },
    isConfigured: () => true,
    status: () => ({ configured: true, gemini: true, primary: 'gemini' }),
    async complete(req) {
      const promptText = String(req?.prompt || '');
      if (/pick the best starter template|template/i.test(promptText) && req?.json) {
        return {
          provider: 'mock-gemini',
          model: 'gemini-2.5-flash',
          json: {
            templateId: 'domain-education',
            confidence: 0.91,
            domainMatch: true,
            useMinimalShell: false,
            reason: 'Matched flashcard template.',
          },
          text: '{"templateId":"domain-education","confidence":0.91,"domainMatch":true,"useMinimalShell":false}',
          toolCalls: [],
        };
      }
      return {
        provider: 'mock-gemini',
        model: 'gemini-2.5-flash',
        text: [
          '1. Tôi hiểu bạn muốn tạo ứng dụng thẻ ghi nhớ học tập song ngữ Việt - Anh.',
          '2. Hiện trạng đã kiểm tra: Chọn mẫu domain-education với src/server.js, public/index.html, public/app.js.',
          '3. Các bước thực hiện:',
          '1. Cập nhật API lưu bộ thẻ trong src/server.js.',
          '2. Tinh chỉnh giao diện luyện tập thẻ trong public/app.js và public/index.html.',
          '4. Kết quả mong đợi: Ứng dụng chạy tốt trên SoloHost, đa ngôn ngữ.',
        ].join('\n'),
        toolCalls: [],
      };
    },
    async completeJson({ prompt }) {
      if (/pick the best starter template/i.test(String(prompt || ''))) {
        return {
          provider: 'mock-gemini',
          model: 'gemini-2.5-flash',
          json: { templateId: 'domain-education', confidence: 0.9, domainMatch: true, reason: 'Education template' },
        };
      }
      return {
        provider: 'mock-gemini',
        model: 'gemini-2.5-flash',
        json: {
          title: 'Xây dựng ứng dụng thẻ ghi nhớ',
          tasks: [
            {
              id: 't1',
              title: 'Cập nhật API & giao diện mẫu domain-education',
              goal: 'Adapt domain-education server and UI for flashcard learning.',
              targets: [{ path: 'src/server.js', lines: '1-40' }, { path: 'public/app.js', lines: '1-40' }],
              acceptance: ['Server starts and passes /health'],
              dependsOn: [],
              risk: 'low',
            },
          ],
        },
      };
    },
  };

  const panel = new PanelService({ cfg, db, ai, projects, jobs, snapshots, runner, log });

  // Case A: CREATE via Coordinator Plan in general workspace
  const coordRes = await panel.handleChat({
    message: 'Tạo ứng dụng thẻ ghi nhớ học tập đa ngôn ngữ',
    projectKey: GENERAL_PROJECT_KEY,
    uiLocale: 'vi',
    context: { isCoordinatorPlan: true },
  });
  assert.equal(coordRes.status, 200);
  const createBp = coordRes.body?.mission?.brief?.implementationBlueprint;
  assert.ok(createBp, 'Expected implementationBlueprint on Coordinator Plan mission');
  assert.equal(createBp.scenario, 'CREATE');
  assert.equal(createBp.variant, 'full');
  assert.equal(createBp.templateBase.templateId, 'domain-education');
  assert.ok(createBp.fileDraftsOrPatches.length <= 5, 'Full blueprint keeps drafts compact (<=5) before approval');
  assert.equal(coordRes.body?.planDetails?.implementationBlueprint?.blueprintHash, createBp.blueprintHash);
  assert.ok(coordRes.body?.implementationBlueprintSummary?.blueprintHash);

  // Case B: Existing app FIX / IMPROVE via handleChat + createMission + persisted metadata
  const existingProj = await projects.create({ name: 'Flash App', idea: 'Flashcards' });
  const srcDir = projects.sourceDir(existingProj.slug);
  await fs.mkdir(path.join(srcDir, 'public'), { recursive: true });
  await fs.writeFile(path.join(srcDir, 'package.json'), JSON.stringify({ name: 'flash-app', scripts: { start: 'node src/server.js' } }));
  await fs.mkdir(path.join(srcDir, 'src'), { recursive: true });
  await fs.writeFile(path.join(srcDir, 'src/server.js'), 'import http from "node:http";\nconsole.log("hi");\n');
  await fs.writeFile(path.join(srcDir, 'public/app.js'), 'console.log("broken button");\n');
  await fs.writeFile(path.join(srcDir, 'public/index.html'), '<button id="btn">Click</button>');

  const fixMission = await panel.createMission({
    projectKey: existingProj.id,
    goal: 'Sửa lỗi bấm nút trên public/app.js không phản hồi',
    brief: { lane: 'quick_fix', isRepair: true },
    uiLocale: 'vi',
  });
  const fixBp = fixMission.brief?.implementationBlueprint;
  assert.ok(fixBp, 'Expected implementationBlueprint on existing app fix mission');
  assert.equal(fixBp.scenario, 'FIX');
  assert.equal(fixBp.variant, 'light');
  assert.equal(fixMission.planSpec?.implementationBlueprintHash, fixBp.blueprintHash);

  const savedMeta = await projects.readMetadata(existingProj, 'implementation-blueprint.json', null);
  assert.ok(savedMeta && savedMeta.blueprintHash === fixBp.blueprintHash, 'Expected implementation-blueprint.json saved in project metadata');

  // Case C: PanelPlanner offline fallback also produces a valid Implementation Blueprint
  const offlinePlanner = new PanelPlanner({ aiComplete: null, log });
  const offPlan = await offlinePlanner.createPlan({
    brief: { goal: 'Quick color fix on button', scenario: 'CHANGE_FEATURE' },
    knownFiles: ['public/styles.css', 'public/index.html'],
    sourceDir: srcDir,
    language: 'English',
    allowFallback: true,
  });
  assert.equal(offPlan.noAi, true);
  assert.equal(offPlan.implementationBlueprint?.scenario, 'CHANGE_FEATURE');
  assert.equal(offPlan.implementationBlueprint?.variant, 'light');
  assert.equal(offPlan.implementationBlueprintValidation?.ok, false);
  assert.ok((offPlan.implementationBlueprintValidation?.missingFields || []).includes('fileDraftsOrPatches:no_ready_draft'));

  // Case D: Upgrade engine generates & saves Implementation Blueprint (UPGRADE)
  await inspectUpgrade({ project: existingProj, projects, snapshots, log });
  const upgPlan = await diagnoseUpgradeRequest({
    project: existingProj,
    projects,
    request: 'Nâng cấp thêm chế độ ôn tập ngẫu nhiên',
    ai: {
      completeJson: async () => ({
        provider: 'mock-gemini',
        json: {
          root_cause: 'Missing shuffle review mode.',
          recommendation: 'Add shuffle toggle to public/app.js',
          expected_result: 'Users can shuffle cards.',
          files: [{ path: 'public/app.js', content: 'console.log("shuffle ready");\n' }],
        },
      }),
    },
  });
  assert.equal(upgPlan.implementationBlueprint?.scenario, 'UPGRADE');
  assert.equal(upgPlan.implementationBlueprint?.variant, 'full');
  const savedUpgMeta = await projects.readMetadata(existingProj, 'implementation-blueprint.json', null);
  assert.equal(savedUpgMeta?.scenario, 'UPGRADE');
});

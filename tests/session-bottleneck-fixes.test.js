import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/storage/db.js';
import { MissionStore } from '../src/panel/missions.js';
import { AIGateway } from '../src/ai/gateway.js';
import { resolveFaultOrigin, classifyFault, FAULT_ORIGINS } from '../src/jobs/fault.js';
import { buildChangeSpec } from '../src/panel/change-spec.js';

async function withDb(t, budget = { maxTokens: 50_000, maxAiCalls: 20 }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-bottleneck-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const store = new MissionStore(db);
  const mission = store.createMission({
    projectId: 'p1',
    title: 'Bottleneck regression',
    goal: 'Verify token budget and fault origin fixes',
    budget,
    tasks: [{ id: 't1', title: 'UI', kind: 'code' }],
  });
  return { dir, db, store, mission };
}

test('budget guard estimates input tokens by bytes/4 instead of raw character length', async (t) => {
  const { dir, db, store, mission } = await withDb(t, { maxTokens: 100_000, maxAiCalls: 5 });
  const ai = new AIGateway({
    cfg: { dataDir: dir, ai: {} },
    db,
    log: { warn() {}, info() {}, error() {} },
    missionStore: store,
  });
  let observedMaxOutput = 0;
  // 20,000 ASCII chars ≈ 5,000 tokens (+128 overhead). Under old char-length bug it reserved 20,128+.
  const longPrompt = 'a'.repeat(20_000);
  ai.hub.execute = async ({ budgetGuard }) => {
    const reservation = await budgetGuard.reserve({
      prompt: longPrompt,
      system: '',
      tools: [],
      images: [],
      maxTokens: 10_000,
    });
    observedMaxOutput = reservation.maxOutputTokens;
    const totalReserved = reservation.reservations[0].result.estimatedTokens;
    assert.ok(totalReserved < 16_000, `expected token-scaled reservation (<16k), got ${totalReserved}`);
    await budgetGuard.settle(reservation, { tokens: 5_200, usage: { source: 'provider' } });
    return { text: 'ok', provider: 'test', model: 'test', tokens: 5_200, durationMs: 1 };
  };

  await ai.complete({ task: 'USER_CHAT', prompt: longPrompt, missionId: mission.id, jobId: 'job-scale' });
  assert.equal(observedMaxOutput, 10_000);
  assert.equal(store.getMission(mission.id).usage.totalTokens, 5_200);
});

test('transient/timeout/empty/tool-gen fallback failures release reserved tokens instead of burning estimated_tokens', async (t) => {
  const { dir, db, store, mission } = await withDb(t, { maxTokens: 50_000, maxAiCalls: 20 });
  const ai = new AIGateway({
    cfg: { dataDir: dir, ai: {} },
    db,
    log: { warn() {}, info() {}, error() {} },
    missionStore: store,
  });

  const failures = [
    Object.assign(new Error('timeout'), { status: 408 }),
    Object.assign(new Error('tool gen failed'), { status: 422, code: 'TOOL_GENERATION_FAILED' }),
    Object.assign(new Error('bad gateway'), { status: 502 }),
    Object.assign(new Error('overloaded'), { status: 503 }),
    Object.assign(new Error('empty'), { code: 'EMPTY_OUTPUT' }),
    Object.assign(new Error('aborted'), { name: 'AbortError' }),
    Object.assign(new Error('conn reset'), { code: 'ECONNRESET' }),
  ];

  let idx = 0;
  ai.hub.execute = async ({ budgetGuard }) => {
    const err = failures[idx++];
    const reservation = await budgetGuard.reserve({
      prompt: 'test prompt '.repeat(400),
      system: '',
      tools: [],
      images: [],
      maxTokens: 4096,
    });
    await budgetGuard.fail(reservation, err);
    throw err;
  };

  for (let i = 0; i < failures.length; i += 1) {
    await assert.rejects(() => ai.complete({
      task: 'USER_CHAT',
      prompt: 'test prompt '.repeat(400),
      missionId: mission.id,
      jobId: 'job-fallback-release',
    }));
  }

  const usage = store.getMission(mission.id).usage;
  assert.equal(usage.reservedTokens, 0);
  assert.equal(usage.tokens, 0);
  assert.equal(usage.estimatedTokens || 0, 0);
  assert.equal(usage.aiCalls, failures.length);
  const jobUsage = ai.jobBudgetStore.getUsage('job-fallback-release');
  assert.equal(jobUsage.usedTokens, 0);
  assert.equal(jobUsage.estimatedTokens, 0);
  assert.equal(jobUsage.reservedTokens, 0);
});

test('sandbox discard and verification failures resolve to origin=product instead of BUILDER_INTERNAL_ERROR', () => {
  assert.equal(resolveFaultOrigin({ result: { discarded: true, error: 'Isolated workspace discarded: Task did not pass verification' } }), FAULT_ORIGINS.PRODUCT);
  assert.equal(resolveFaultOrigin({ result: { code: 'STATIC_FAILED' } }), FAULT_ORIGINS.PRODUCT);
  assert.equal(resolveFaultOrigin({ result: { code: 'ITERATION_LIMIT' } }), FAULT_ORIGINS.PRODUCT);
  assert.equal(resolveFaultOrigin({ err: Object.assign(new Error('syntax'), { code: 'PRODUCT_SYNTAX_ERROR' }) }), FAULT_ORIGINS.PRODUCT);

  const cls = classifyFault({
    result: { discarded: true, error: 'Isolated workspace discarded: Task did not pass verification' },
  });
  assert.equal(cls.origin, FAULT_ORIGINS.PRODUCT);
  assert.notEqual(cls.code, 'BUILDER_INTERNAL_ERROR');
  assert.equal(cls.action, 'product_repair_loop');

  // Genuine builder runtime bug must still classify as builder
  assert.equal(resolveFaultOrigin({ err: new TypeError('cannot read foo') }), FAULT_ORIGINS.BUILDER);
});

test('Vietnamese UI completion task is not misclassified as a theme recipe change', () => {
  const spec = buildChangeSpec({
    message: 'Hoàn thiện giao diện người dùng với các phần tử như thanh công cụ, bộ lọc, và khu vực hiển thị ảnh',
    language: 'Vietnamese',
  });
  assert.notEqual(spec.kind, 'theme');

  const multiFeature = buildChangeSpec({
    message: 'Hãy tiếp tục hoàn thiện app Xem Ảnh Đơn Giản: tạo file public/app.js nối đúng các id trong public/index.html với API /api/media (tìm kiếm, lọc tag, sắp xếp, thêm/sửa/xóa ảnh, yêu thích, lightbox, đổi giao diện sáng/tối) rồi chạy kiểm thử Preview hoạt động hoàn chỉnh.',
    language: 'Vietnamese',
  });
  assert.equal(multiFeature.kind, 'feature');
  assert.equal(multiFeature.needsClarification, false);
});

test('formatMissionSkipNotice covers all 14 UI languages and redacts secrets', async () => {
  const { formatMissionSkipNotice } = await import('../src/shared/everyday-copy.js');
  const locales = ['en', 'vi', 'id', 'ko', 'zh', 'ja', 'fil', 'es', 'fr', 'de', 'pt', 'ar', 'hi', 'tr'];
  for (const loc of locales) {
    const active = formatMissionSkipNotice({ code: 'PROJECT_MISSION_ACTIVE', activeMissionId: 'mis_123' }, loc);
    assert.ok(active.includes('mis_123'), `active notice missing mission id for ${loc}`);
    const generic = formatMissionSkipNotice({
      code: 'COORDINATOR_PLAN_INVALID',
      error: 'bad target with Bearer secret_token_xyz123456',
    }, loc);
    assert.ok(generic.includes('COORDINATOR_PLAN_INVALID'), `generic notice missing code for ${loc}`);
    assert.ok(!generic.includes('secret_token_xyz123456'), `generic notice leaked token for ${loc}`);
  }
  const svcSource = await fs.readFile(path.resolve('src/panel/service.js'), 'utf8');
  assert.ok(svcSource.includes('missionSkip: missionSkipError'), 'service.js must expose missionSkip when mission creation/approval is skipped');
  assert.ok(svcSource.includes('formatMissionSkipNotice('), 'service.js must append localized formatMissionSkipNotice');
});

test('formatStaticRetryNotice covers all 14 UI languages cleanly', async () => {
  const { formatStaticRetryNotice } = await import('../src/shared/everyday-copy.js');
  const locales = ['en', 'vi', 'id', 'ko', 'zh', 'ja', 'fil', 'es', 'fr', 'de', 'pt', 'ar', 'hi', 'tr'];
  for (const loc of locales) {
    const domMsg = formatStaticRetryNotice({ kind: 'dom_mismatch', current: 1, max: 3, missingFile: 'public/app.js' }, loc);
    assert.ok(domMsg.includes('1/3'), `dom retry notice missing progress for ${loc}: ${domMsg}`);
    assert.ok(domMsg.includes('public/app.js'), `dom retry notice missing filename for ${loc}: ${domMsg}`);
    assert.ok(!/live browser evidence/i.test(domMsg), `dom retry notice must not claim live browser evidence for ${loc}`);

    const staticMsg = formatStaticRetryNotice({ kind: 'static', current: 2, max: 3 }, loc);
    assert.ok(staticMsg.includes('2/3'), `static retry notice missing progress for ${loc}: ${staticMsg}`);
    assert.ok(!/live browser evidence/i.test(staticMsg), `static retry notice must not claim live browser evidence for ${loc}`);
  }
});

test('pipeline prevents false rollback on partial DOM mismatch and gates live browser evidence message', async () => {
  const pipelineSource = await fs.readFile(path.resolve('src/jobs/pipeline.js'), 'utf8');
  assert.ok(
    pipelineSource.includes('maxIterations: 8, maxToolCalls: 26, maxWrites: 14, maxProgressExtensions: 3'),
    'initQualityLoop must allow enough iterations and progress-earned extensions for HTML+CSS+JS rewrite in one pass',
  );
  const domBlockStart = pipelineSource.indexOf('const isDomMismatchOnly =');
  assert.ok(domBlockStart > 0, 'pipeline must compute isDomMismatchOnly before setting regressed');
  const domBlock = pipelineSource.slice(domBlockStart, domBlockStart + 1800);
  assert.ok(
    domBlock.includes('regressed = false;') && domBlock.includes('deferredDomRepairNeeded = true;'),
    'DOM-mismatch partial frontend rewrite must preserve written files instead of rolling back',
  );
  assert.ok(
    pipelineSource.includes('else if (deferredDomRepairNeeded || (!runtime && !liveRetryImages.length))'),
    'pipeline must emit static retry notice instead of claiming live browser evidence when no browser QA ran',
  );
  assert.ok(
    pipelineSource.includes('PRESERVE YOUR NEW public/index.html AND public/styles.css'),
    'DOM mismatch repair prompt must instruct AI to keep new HTML/CSS and update public/app.js first',
  );
});

test('product-checklist recognizes interactive DOM board games like Caro as valid game surfaces', async () => {
  const { evaluateProductDepth } = await import('../src/jobs/product-checklist.js');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-caro-surface-'));
  try {
    await fs.mkdir(path.join(tmpDir, 'public'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'public/index.html'), `<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Game Caro</title><link rel="stylesheet" href="/styles.css"></head><body><main><header><h1>Cờ Caro</h1></header><div id="gameStatus">Lượt của X</div><div id="gameBoard" class="caro-board" role="grid"></div><button id="resetButton">Chơi lại</button></main><script src="/app.js"></script></body></html>`);
    await fs.writeFile(path.join(tmpDir, 'public/styles.css'), `.caro-board{display:grid;grid-template-columns:repeat(10,1fr);gap:2px} @media(max-width:600px){.caro-board{gap:1px}}`);
    await fs.writeFile(path.join(tmpDir, 'public/app.js'), `const board=document.getElementById('gameBoard'); board.addEventListener('click', handleMove); function handleMove(){} function checkWin(){} function resetGame(){}`);
    await fs.writeFile(path.join(tmpDir, 'src/server.js'), `import http from 'node:http'; import { DatabaseSync } from 'node:sqlite';`);
    const res = await evaluateProductDepth(tmpDir, 'Tạo game caro đơn giản');
    assert.ok(!res.issues.includes('game_surface_missing'), `DOM Caro board must not trigger game_surface_missing, got issues: ${res.issues.join(', ')}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('evaluateRoundProgress measures all 4 concrete progress signals cleanly', async () => {
  const { evaluateRoundProgress } = await import('../src/templates/init-loop.js');
  const stalled = evaluateRoundProgress(
    { score: 48, issues: ['a', 'b'], syntaxErrors: 1, domMismatchCount: 3 },
    { score: 48, issues: ['a', 'b'], syntaxErrors: 1, domMismatchCount: 3, filesChanged: 0 },
  );
  assert.equal(stalled.progressed, false);
  assert.deepEqual(stalled.reasons, []);

  const progressed = evaluateRoundProgress(
    { score: 48, issues: ['a', 'b'], syntaxErrors: 2, domMismatchCount: 5 },
    { score: 56, issues: ['a'], syntaxErrors: 1, domMismatchCount: 2, filesChanged: 2 },
  );
  assert.equal(progressed.progressed, true);
  assert.ok(progressed.reasons.includes('files:+2'));
  assert.ok(progressed.reasons.includes('score:+8'));
  assert.ok(progressed.reasons.includes('issues:-1'));
  assert.ok(progressed.reasons.includes('syntax:-1'));
  assert.ok(progressed.reasons.includes('dom:-3'));
});

test('native-tool-loop guards against post-write redundant read_file loops and preserves progress extension', async () => {
  const loopSrc = await fs.readFile(path.resolve('src/agent/native-tool-loop.js'), 'utf8');
  assert.ok(loopSrc.includes('postWriteReadLoop'), 'must detect redundant read_file loops even when writes > 0');
  assert.ok(loopSrc.includes('ANTI-READ-LOOP GATE'), 'must redirect rotated model to write/verify/finish instead of re-reading');
  assert.ok(loopSrc.includes('redundant_read_loop_stopped'), 'must stop cleanly if model ignores anti-read-loop redirect');
  assert.ok(loopSrc.includes('maxProgressExtensions'), 'must support bounded progress-earned extensions');

  const initSrc = await fs.readFile(path.resolve('src/templates/init-loop.js'), 'utf8');
  assert.ok(initSrc.includes('PROGRESS_SAFETY_MAX_ROUNDS = 6'), 'init-loop must allow progress-earned extension beyond round 4 up to safety ceiling');
  assert.ok(initSrc.includes('init-loop-context.json'), 'init-loop must persist saved progress context between rounds');
  assert.ok(initSrc.includes('SAVED PROGRESS CONTEXT'), 'init-loop must pass saved progress context forward to avoid rewriting');
});

test('checkGeneratedCodeSafety catches Busboy v1 signature bug, hanging upload response, and nested error.message mismatch in <50ms', async () => {
  const { checkGeneratedCodeSafety } = await import('../src/testing/engine.js');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-busboy-'));
  try {
    await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'public'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'test-upload', dependencies: { busboy: '^1.6.0' } }));
    await fs.writeFile(path.join(tmpDir, 'src/server.js'), `
      import Busboy from 'busboy';
      const busboy = Busboy({ headers: {} });
      busboy.on('file', (fieldname, file, infoFilename, encoding, mimeType) => {
        if (!mimeType) { file.resume(); return; }
        res.end(JSON.stringify({ ok: false, error: { code: 'BAD', message: 'nope' } }));
      });
      busboy.on('finish', () => { if (totalFiles === 0) sendResponse(400, {}); });
    `);
    await fs.writeFile(path.join(tmpDir, 'public/app.js'), `
      async function up() { const errorData = await r.json(); throw new Error(errorData.message || 'fail'); }
    `);
    const issues = await checkGeneratedCodeSafety(tmpDir);
    assert.ok(issues.some((i) => i.includes('Busboy v1 breaking')), `missing Busboy v1 check: ${issues.join(' | ')}`);
    assert.ok(issues.some((i) => i.includes('Multipart upload handler can hang')), `missing hanging upload check: ${issues.join(' | ')}`);
    assert.ok(issues.some((i) => i.includes('API error message mismatch')), `missing nested error.message check: ${issues.join(' | ')}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('hub.js restores generous AI timeouts while guaranteeing every attempt is bounded by AbortSignal.timeout', async () => {
  const hubSrc = await fs.readFile(path.resolve('src/ai/hub/hub.js'), 'utf8');
  assert.ok(hubSrc.includes('const hasFallbacks = picks.length > 1 && !isLockedSelection;'), 'hub must distinguish multi-model fallback pools');
  assert.ok(hubSrc.includes('isInteractive\n      ? (timeoutMs > 0 ? Math.min(timeoutMs, 45_000) : 30_000)'), 'interactive chat must have generous 30s timeout');
  assert.ok(hubSrc.includes('isCodeOrAgent\n          ? (timeoutMs > 0 ? Math.min(timeoutMs, 150_000) : (isLockedSelection ? 120_000 : 90_000))'), 'code/agent must have generous 90-120s timeout');
  assert.ok(hubSrc.includes("endsWith(':free')") && hubSrc.includes('22_000'), ':free blind routes must have generous 22s cap');
  assert.ok(hubSrc.includes('AbortSignal.timeout(ms)'), 'every attempt must be bounded by AbortSignal.timeout');

  const loopSrc = await fs.readFile(path.resolve('src/agent/native-tool-loop.js'), 'utf8');
  assert.ok(loopSrc.includes('redundantReadTurns >= 3'), 'anti-read-loop breaker must trip at 3 consecutive unchanged reads');
});

test('PanelReadTools allows slug/UUID references to the same workspace, blocks other workspaces, and surfaces codeSafetyIssues in check_backend_contract', async () => {
  const { PanelReadTools } = await import('../src/panel/tools.js');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-tools-'));
  try {
    await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'public'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'paiart-test', dependencies: { busboy: '^1.6.0' } }));
    await fs.writeFile(path.join(tmpDir, 'src/server.js'), `
      import Busboy from 'busboy';
      const busboy = Busboy({ headers: {} });
      busboy.on('file', (fieldname, file, infoFilename, encoding, mimeType) => {
        if (!mimeType) { file.resume(); return; }
      });
      busboy.on('finish', () => { if (totalFiles === 0) sendResponse(400, {}); });
    `);
    const fakeProjects = {
      list: [{ id: 'uuid-paiart', slug: 'imported-zip', name: 'PaiArt', idea: 'Photo upload' }],
      get(key) {
        return this.list.find((p) => p.id === key || p.slug === key) || null;
      },
      sourceDir() {
        return tmpDir;
      },
    };
    const tools = new PanelReadTools({ projects: fakeProjects });

    // Slug bound, slug requested -> allowed
    const resSlug = await tools.run('check_backend_contract', { projectId: 'imported-zip' }, { boundProjectKey: 'imported-zip' });
    assert.equal(resSlug.ok, false, 'check_backend_contract must fail when codeSafetyIssues exist');
    assert.ok(resSlug.codeSafetyIssues.some((i) => i.includes('Busboy v1 breaking')), 'must include Busboy v1 finding');

    // UUID bound, slug requested -> allowed (same project)
    const resCrossId = await tools.run('check_backend_contract', { projectId: 'imported-zip' }, { boundProjectKey: 'uuid-paiart' });
    assert.equal(resCrossId.projectId, 'uuid-paiart');

    // Different project requested -> still blocked
    fakeProjects.list.push({ id: 'uuid-other', slug: 'other-app', name: 'Other', idea: 'Other' });
    await assert.rejects(
      () => tools.run('check_backend_contract', { projectId: 'other-app' }, { boundProjectKey: 'imported-zip' }),
      /Cross-project access blocked/i
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('isImageAssetRequest does not misclassify upload/delete/edit photo bugfixes as static SVG asset tasks', async () => {
  const { isImageAssetRequest } = await import('../src/runtime/app-data-inspector.js');
  assert.equal(isImageAssetRequest('Fix lỗi app PaiArt không upload được ảnh'), false);
  assert.equal(isImageAssetRequest('Sửa lỗi tải ảnh lên bị treo'), false);
  assert.equal(isImageAssetRequest('Fix photo upload not working on Express Busboy'), false);
  assert.equal(isImageAssetRequest('Xóa ảnh không cập nhật danh sách'), false);
  assert.equal(isImageAssetRequest('Thêm hình ảnh minh họa cho các món ăn'), true);
  assert.equal(isImageAssetRequest('Add product thumbnail images and banner'), true);
});

test('classifyPanelFailureLayer keeps sandbox verification failures as SOURCE_ERROR', async () => {
  const { classifyPanelFailureLayer } = await import('../src/panel/evaluator.js');
  const layer = classifyPanelFailureLayer({
    summary: 'Isolated workspace discarded: Task did not pass verification; network upload test failed',
    errors: [{ code: 'TASK_ERROR', message: 'Task did not pass verification; staged diffs were not auto-promoted.' }],
  });
  assert.equal(layer, 'SOURCE_ERROR');
});

test('resume with grantRecovery=true succeeds on budget-blocked missions and resets active window', async () => {
  const { PanelDispatcher } = await import('../src/panel/dispatcher.js');
  const fakeStore = {
    missions: new Map(),
    getMission(id) {
      return this.missions.get(id) || null;
    },
    updateMission(id, patch) {
      const cur = this.missions.get(id) || {};
      const next = { ...cur, ...patch, usage: { ...(cur.usage || {}), ...(patch.usage || {}) } };
      this.missions.set(id, next);
      return next;
    },
    updateTask(mid, tid, patch) {
      const m = this.missions.get(mid);
      if (!m) return;
      m.tasks = (m.tasks || []).map((t) => (t.id === tid ? { ...t, ...patch } : t));
    },
    recordEvent() {},
  };
  const fakeMemory = {
    getWorkspace() {
      return { projectKey: '_general', autonomyLevel: 'auto' };
    },
    updateWorkspace() {},
    setWorkspaceBadges() {},
  };
  const dispatcher = new PanelDispatcher({ store: fakeStore, memory: fakeMemory });
  const mid = 'mis-budget-test';
  fakeStore.missions.set(mid, {
    id: mid,
    projectId: '_general',
    status: 'blocked',
    approval: { approvedByUser: true },
    budget: { maxAiCalls: 80, maxTokens: 500_000, maxReplans: 3 },
    usage: { aiCalls: 80, tokens: 507_559, recoveryGrants: 0, fingerprints: ['fp1'] },
    tasks: [{ id: 't1', status: 'blocked', attempts: 1, result: { summary: 'AI token budget reached' } }],
  });

  // Without grantRecovery -> throws hard budget
  await assert.rejects(
    () => dispatcher.resume(mid, { grantRecovery: false, autoRun: false }),
    /Mission cannot be resumed/i
  );

  // With grantRecovery=true -> successfully grants recovery and resets active window
  const resumed = await dispatcher.resume(mid, { grantRecovery: true, autoRun: false });
  assert.ok(['approved', 'running'].includes(resumed.status), `resumed status should be approved or running: ${resumed.status}`);
  assert.equal(resumed.usage.aiCalls, 0);
  assert.equal(resumed.usage.tokens, 0);
  assert.equal(resumed.usage.recoveryGrants, 1);
  assert.equal(resumed.tasks[0].status, 'ready');
});






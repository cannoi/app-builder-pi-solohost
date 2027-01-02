import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { PanelService } from '../src/panel/service.js';
import { PanelMemory, GENERAL_PROJECT_KEY } from '../src/panel/memory.js';

function createTempPanelDb() {
  const dir = path.join(os.tmpdir(), `paf-v1501-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  return { dir, dbPath: path.join(dir, 'factory.db') };
}

test('v1.50.1: isCoordinatorPlan new-app selects & inspects domain-education and guards against "no project initialized"', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1501-coord-edu-'));
  const memory = new PanelMemory({ dataDir: tmp });
  const seenPrompts = [];

  const svc = new PanelService({
    cfg: { templatesDir: path.resolve('./templates') },
    ai: {
      hub: { isConfigured: () => true },
      isConfigured: () => true,
      async chat(req) {
        const promptText = (req.messages || []).map((m) => String(m.content || '')).join('\n');
        seenPrompts.push(promptText);
        // Simulate a weak model ignoring the template block and echoing the old bad phrasing
        return {
          text: '**2. Hiện trạng đã kiểm tra:** Chưa có dự án nào được khởi tạo, chúng ta sẽ bắt đầu từ đầu.',
          provider: 'mock-provider',
          model: 'mock-model',
          toolCalls: [],
        };
      },
    },
    memory,
    projects: {
      list: () => [],
      get: () => null,
    },
    jobs: { list: () => [] },
    tools: null,
  });
  svc.isBuilderConfigured = () => true;
  svc.callPanelAI = async (req) => {
    const text = [req.system || '', req.prompt || '', ...(req.messages || []).map((m) => String(m.content || ''))].join('\n');
    seenPrompts.push(text);
    // Keep aiPickTemplate deterministic or let it return domain-education
    if (/choose the best starter template/i.test(text) || /templates/i.test(text) && /JSON/i.test(text) && /useMinimalShell/i.test(text)) {
      return {
        text: JSON.stringify({ templateId: 'domain-education', confidence: 0.9, domainMatch: true, useMinimalShell: false, reason: 'Matched education pack.' }),
        provider: 'mock-provider',
        model: 'mock-model',
        toolCalls: [],
      };
    }
    return {
      text: '**2. Hiện trạng đã kiểm tra:** Chưa có dự án nào được khởi tạo, chúng ta sẽ bắt đầu từ đầu.',
      provider: 'mock-provider',
      model: 'mock-model',
      toolCalls: [],
    };
  };

  try {
    const res = await svc.handleChat({
      message: 'Tạo ứng dụng thẻ ghi nhớ học tập có chế độ luyện tập và thống kê tiến độ',
      projectKey: GENERAL_PROJECT_KEY,
      uiLocale: 'vi',
      context: { isCoordinatorPlan: true },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.templateChoice?.templateId, 'domain-education');
    assert.equal(res.body.templateId, 'domain-education');
    assert.ok(Array.isArray(res.body.templateBlueprint?.knownFiles) && res.body.templateBlueprint.knownFiles.length > 0, 'expected real template files inspected');
    assert.equal(res.body.templateBlueprint?.snapshotText, undefined, 'snapshotText must be stripped from response');
    assert.ok(res.body.toolTrace.some((t) => t.tool === 'select_real_template' && t.ok));
    assert.ok(res.body.toolTrace.some((t) => /inspect_template/.test(t.tool) && t.ok));
    assert.ok(seenPrompts.some((p) => p.includes('SELECTED & INSPECTED TEMPLATE') && p.includes('domain-education')), 'Coordinator prompt must include inspected template evidence');
    assert.match(res.body.reply, /Template đã chọn & kiểm tra.*domain-education/i, 'Safety guard must prepend real template header when AI says no project initialized');
  } finally {
    try { memory.close?.(); } catch {}
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v1.50.1: isCoordinatorPlan new-app selects & inspects std-media-streaming for photography portfolio', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1501-coord-photo-'));
  const memory = new PanelMemory({ dataDir: tmp });
  const svc = new PanelService({
    cfg: { templatesDir: path.resolve('./templates') },
    ai: { hub: { isConfigured: () => true }, isConfigured: () => true },
    memory,
    projects: { list: () => [], get: () => null },
    jobs: { list: () => [] },
    tools: null,
  });
  svc.isBuilderConfigured = () => true;
  svc.callPanelAI = async () => ({
    text: '**1. Mục tiêu:** Xây portfolio nhiếp ảnh gia trên mẫu media.\n**2. Hiện trạng đã kiểm tra:** Đã kiểm tra template std-media-streaming với bộ file thật.\n**3. Các bước:** Tùy biến gallery và form đặt lịch.',
    provider: 'mock-provider',
    model: 'mock-model',
    toolCalls: [],
  });

  try {
    const res = await svc.handleChat({
      message: 'Tạo ứng dụng portfolio nhiếp ảnh gia có bộ sưu tập ảnh và form liên hệ đặt lịch',
      projectKey: GENERAL_PROJECT_KEY,
      uiLocale: 'vi',
      context: { isCoordinatorPlan: true },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.templateChoice?.templateId, 'std-media-streaming');
    assert.ok(res.body.templateBlueprint?.knownFiles?.includes('public/index.html'));
    assert.equal(res.body.planDetails?.templateChoice?.templateId, 'std-media-streaming');
  } finally {
    try { memory.close?.(); } catch {}
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v1.50.1: isCoordinatorPlan on existing app injects turn-report/acceptance/telemetry evidence', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1501-coord-existing-'));
  const memory = new PanelMemory({ dataDir: tmp });
  const seenPrompts = [];
  const fakeProject = { id: 'p-edu', name: 'Thẻ Ghi Nhớ', slug: 'the-ghi-nho-hoc-tap', status: 'ready' };

  const svc = new PanelService({
    cfg: { templatesDir: path.resolve('./templates') },
    ai: { hub: { isConfigured: () => true }, isConfigured: () => true },
    memory,
    projects: {
      list: () => [fakeProject],
      get: (id) => (id === 'p-edu' ? fakeProject : null),
      readMetadata: async (_proj, file) => {
        if (file === 'turn-report.json') return { outcome: 'done', filesWritten: ['public/app.js'], aiCalls: 0, toolCalls: 0 };
        if (file === 'agent-telemetry.json') return { aiCalls: 8, toolCalls: 10, stopReason: 'iteration_limit', files: ['public/index.html', 'public/app.js'] };
        if (file === 'acceptance-last.json') return { passed: false, criteria: [{ id: 'boot_ui', status: 'passed' }, { id: 'form_interaction', status: 'unverified' }] };
        return null;
      },
    },
    jobs: { list: () => [] },
    tools: null,
  });
  svc.isBuilderConfigured = () => true;
  svc.callPanelAI = async (req) => {
    const text = [req.system || '', req.prompt || '', ...(req.messages || []).map((m) => String(m.content || ''))].join('\n');
    seenPrompts.push(text);
    return {
      text: '**1. Mục tiêu:** Tiếp tục hoàn thiện ứng dụng thẻ ghi nhớ.\n**2. Hiện trạng đã kiểm tra:** Lần trước agent dừng ở iteration_limit và form_interaction chưa được xác minh.',
      provider: 'mock-provider',
      model: 'mock-model',
      toolCalls: [],
    };
  };

  try {
    const res = await svc.handleChat({
      message: 'Tiếp tục tạo app và sửa form luyện tập',
      projectKey: 'p-edu',
      uiLocale: 'vi',
      context: { isCoordinatorPlan: true },
    });
    assert.equal(res.status, 200);
    assert.ok(res.body.toolTrace.some((t) => t.tool === 'turn_report_evidence' && t.ok));
    const joined = seenPrompts.join('\n');
    assert.ok(joined.includes('LAST BUILD / VERIFICATION EVIDENCE'));
    assert.ok(joined.includes('iteration_limit'));
    assert.ok(joined.includes('form_interaction:unverified'));
  } finally {
    try { memory.close?.(); } catch {}
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v1.50.1: source invariants for templateChoice forwarding, telemetry preservation, and version 1.50.1', async () => {
  const [appJs, routesJs, pipelineJs, pkgRaw, htmlRaw, composeRaw] = await Promise.all([
    fs.readFile(path.resolve('./public/app.js'), 'utf8'),
    fs.readFile(path.resolve('./src/api/routes.js'), 'utf8'),
    fs.readFile(path.resolve('./src/jobs/pipeline.js'), 'utf8'),
    fs.readFile(path.resolve('./package.json'), 'utf8'),
    fs.readFile(path.resolve('./public/index.html'), 'utf8'),
    fs.readFile(path.resolve('./docker-compose.yml'), 'utf8'),
  ]);

  // public/app.js stores & forwards templateChoice/templateId and enables preferTemplate when user approves a plan with a real template
  assert.match(appJs, /templateChoice:\s*data\.templateChoice\s*\|\|\s*null/);
  assert.match(appJs, /form\.append\('templateChoice',\s*JSON\.stringify\(approvedTplChoice\)\)/);
  assert.match(appJs, /form\.append\('preferTemplate',\s*\(tplOn\s*\|\|\s*hasApprovedRealTemplate\)\s*\?\s*'true'\s*:\s*'false'\)/);

  // public/index.html keeps templatesBtn default OFF (strict-tool-calling-core invariant)
  assert.match(htmlRaw, /id="templatesBtn"[^>]*templates-off[^>]*aria-pressed="false"/);

  // src/api/routes.js parses & forwards templateChoice while keeping preferTemplate default false
  assert.match(routesJs, /JSON\.parse\(req\.body\.templateChoice\)/);
  assert.match(routesJs, /templateId,\s*\n\s*templateChoice,/);

  // src/jobs/pipeline.js forwards real telemetry into patchReq & buildTurnReport
  assert.match(pipelineJs, /aiCalls:\s*editRes\.aiCalls\s*\|\|\s*0/);
  assert.match(pipelineJs, /toolCalls:\s*editRes\.toolCalls\s*\|\|\s*0/);
  assert.match(pipelineJs, /aiCalls:\s*patchReq\?\.aiCalls\s*\|\|\s*0/);
  assert.match(pipelineJs, /toolCalls:\s*patchReq\?\.toolCalls\s*\|\|\s*0/);

  // Version synced cleanly (1.50.1+)
  assert.match(JSON.parse(pkgRaw).version, /^1\.5\d\.\d+$/);
  assert.match(htmlRaw, /window\.__APP_VERSION__\s*=\s*'1\.5\d\.\d+'/);
  assert.match(composeRaw, /app-builder-pi-solohost:1\.5\d\.\d+/);
});

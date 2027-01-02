import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { detectBriefDomain, buildStandardBrief, extractUserAcceptanceChecklist } from '../src/panel/brief.js';
import { matchTemplates } from '../src/templates/library.js';
import { selectRealTemplate } from '../src/templates/select-real.js';
import { domainDriftIssues, isStrongTemplateMatchAllowed } from '../src/templates/first-run-quality.js';
import { evaluateDomainAcceptance, GATE_STATUS } from '../src/quality/done-gate.js';
import { runAgentTools } from '../src/ai/agent-tools.js';
import { runIntelTool } from '../src/agent/tools/project-intel-tools.js';
import { runNativeToolLoop } from '../src/agent/native-tool-loop.js';
import { previewRuntimeManager } from '../src/runtime/preview-runtime-manager.js';
import { registerPreviewSession, unregisterPreviewSession, clearAllPreviewSessions } from '../src/runtime/preview-gateway.js';

const PORTFOLIO_IDEA_VI = 'Tạo ứng dụng portfolio nhiếp ảnh gia, thiết kế có bộ sưu tập ảnh và form liên hệ đặt lịch';

test('P0-A (E1): portfolio idea routes to portfolio domain and NEVER selects std-business-crm or std-erp-admin', async () => {
  assert.equal(detectBriefDomain(PORTFOLIO_IDEA_VI), 'portfolio');
  const brief = buildStandardBrief({ idea: PORTFOLIO_IDEA_VI, language: 'vi' });
  assert.equal(brief.domain, 'portfolio');
  assert.ok(brief.screens.some((s) => /bộ sưu tập/i.test(s)));

  const matched = await matchTemplates('./templates', PORTFOLIO_IDEA_VI);
  assert.notEqual(matched.selected_template_id, 'std-business-crm');
  assert.notEqual(matched.selected_template_id, 'std-erp-admin');

  const selected = await selectRealTemplate('./templates', PORTFOLIO_IDEA_VI);
  assert.notEqual(selected.templateId, 'std-business-crm');
  assert.notEqual(selected.templateId, 'std-erp-admin');

  assert.equal(isStrongTemplateMatchAllowed(PORTFOLIO_IDEA_VI, { id: 'std-business-crm', category: 'business-crm' }), false);
  assert.equal(isStrongTemplateMatchAllowed(PORTFOLIO_IDEA_VI, { id: 'std-erp-admin', category: 'erp-admin' }), false);
});

test('P0-A: evaluateDomainAcceptance blocks CRM leftovers and untouched template, passes clean portfolio', async () => {
  const checklist = extractUserAcceptanceChecklist(PORTFOLIO_IDEA_VI, { language: 'vi' });
  assert.equal(checklist.domain, 'portfolio');
  assert.equal(checklist.wantsGallery, true);
  assert.equal(checklist.wantsBookingOrContact, true);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1424-dom-'));
  try {
    await fs.mkdir(path.join(tmp, 'public'), { recursive: true });
    await fs.mkdir(path.join(tmp, 'src'), { recursive: true });
    await fs.writeFile(path.join(tmp, 'public/index.html'), '<html><body><h1>Contacts &amp; pipeline</h1></body></html>');
    await fs.writeFile(path.join(tmp, 'src/server.js'), 'app.get("/api/contacts", () => {});');

    const bad = await evaluateDomainAcceptance(tmp, {
      idea: PORTFOLIO_IDEA_VI,
      meta: { originalTemplateUntouched: true, appCustomized: false },
      language: 'vi',
    });
    assert.equal(bad.ok, false);
    assert.ok(bad.issues.includes('template_untouched'));
    assert.ok(bad.issues.includes('domain_drift_portfolio_as_crm'));
    assert.ok(bad.issues.includes('missing_requested_gallery'));
    assert.ok(bad.issues.includes('missing_requested_contact_form'));

    const drift = domainDriftIssues(PORTFOLIO_IDEA_VI, { 'public/index.html': 'Contacts & pipeline' });
    assert.ok(drift.includes('domain_drift_portfolio_as_crm'));

    await fs.writeFile(
      path.join(tmp, 'public/index.html'),
      '<!doctype html><html lang="vi"><body><section class="gallery-grid"><figure>Photo</figure></section><form id="booking"><input name="email"><button>Đặt lịch</button></form></body></html>',
    );
    await fs.writeFile(path.join(tmp, 'src/server.js'), 'app.post("/api/inquiries", () => {});');
    const good = await evaluateDomainAcceptance(tmp, {
      idea: PORTFOLIO_IDEA_VI,
      meta: { originalTemplateUntouched: false, appCustomized: true },
      language: 'vi',
    });
    assert.equal(good.ok, true);
    assert.equal(good.issues.length, 0);
    assert.ok(good.checks.every((c) => c.status === GATE_STATUS.PASS));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('P0-B: write_file takes snapshot before overwrite and set_theme_tokens updates :root CSS vars safely', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1424-tools-'));
  const snapCalls = [];
  const snapshots = { create: async (proj, reason) => { snapCalls.push({ proj, reason }); } };
  try {
    await fs.mkdir(path.join(tmp, 'public'), { recursive: true });
    await fs.writeFile(path.join(tmp, 'public/styles.css'), ':root {\n  --primary: #111111;\n}\nbody { color: var(--primary); }\n');

    const resTokens = await runAgentTools({
      sourceDir: tmp,
      allowWrite: true,
      actions: [{ tool: 'set_theme_tokens', tokens: { '--primary': '#15803d', '--accent': '#f59e0b' } }],
    });
    assert.equal(resTokens[0].ok, true);
    assert.equal(resTokens[0].changed, true);
    const cssAfter = await fs.readFile(path.join(tmp, 'public/styles.css'), 'utf8');
    assert.match(cssAfter, /--primary:\s*#15803d/);
    assert.match(cssAfter, /--accent:\s*#f59e0b/);

    const resSame = await runAgentTools({
      sourceDir: tmp,
      allowWrite: true,
      actions: [{ tool: 'set_theme_tokens', tokens: { '--primary': '#15803d' } }],
    });
    assert.equal(resSame[0].ok, true);
    assert.equal(resSame[0].unchanged, true);
    assert.equal(resSame[0].changed, false);

    const resOverwrite = await runAgentTools({
      sourceDir: tmp,
      allowWrite: true,
      preferOverwrite: true,
      snapshots,
      project: { id: 'p1' },
      actions: [{ tool: 'write_file', path: 'public/styles.css', content: ':root { --primary: #2563eb; }\n' }],
    });
    assert.equal(resOverwrite[0].ok, true);
    assert.equal(resOverwrite[0].changed, true);
    assert.equal(snapCalls.length, 1);
    assert.match(snapCalls[0].reason, /before-overwrite:public\/styles\.css/);

    const resBadSr = await runAgentTools({
      sourceDir: tmp,
      allowWrite: true,
      actions: [{ tool: 'search_replace', path: 'public/styles.css', search: 'NON_EXISTENT', replace: 'X' }],
    });
    assert.equal(resBadSr[0].ok, false);
    assert.match(resBadSr[0].error, /set_theme_tokens|write_file/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('P0-B: preview_request performs loopback smoke check against local port and blocks path traversal', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  const mockProjects = { readMetadata: async () => ({ hostPort: port, status: 'passed' }) };
  try {
    const okRes = await runIntelTool({ tool: 'preview_request', path: '/health', method: 'GET' }, { sourceDir: '.', project: { id: 'x' }, projects: mockProjects });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.httpStatus, 200);
    assert.match(okRes.bodySnippet, /"ok":true/);

    const badRes = await runIntelTool({ tool: 'preview_request', path: '/../etc/passwd', method: 'GET' }, { sourceDir: '.', project: { id: 'x' }, projects: mockProjects });
    assert.equal(badRes.ok, false);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('P0-B: runNativeToolLoop tracks writesChanged/writesUnchanged/writesFailed separately', async () => {
  let step = 0;
  const ai = {
    complete: async () => {
      step += 1;
      if (step === 1) return { toolCalls: [{ name: 'write_file', args: { path: 'a.txt', content: 'hi' } }, { name: 'write_file', args: { path: 'b.txt', content: 'same' } }, { name: 'write_file', args: { path: 'c.txt', content: 'bad' } }] };
      return { toolCalls: [{ name: 'finish', args: { summary: 'Done' } }] };
    },
  };
  const executeTools = async ([a]) => {
    if (a.path === 'a.txt') return [{ tool: 'write_file', ok: true, changed: true, unchanged: false }];
    if (a.path === 'b.txt') return [{ tool: 'write_file', ok: true, changed: false, unchanged: true }];
    return [{ tool: 'write_file', ok: false, error: 'disk full' }];
  };
  const res = await runNativeToolLoop({ ai, executeTools, prompt: 'test', allowWrite: true, strictTools: true });
  assert.equal(res.writesChanged, 1);
  assert.equal(res.writesUnchanged, 1);
  assert.equal(res.writesFailed, 1);
});

test('P0-C: PreviewRuntimeManager tracks sourceRevision, honest running/crashed/static_only banners', () => {
  clearAllPreviewSessions();
  registerPreviewSession('demo-slug', {
    upstream: 'http://127.0.0.1:45678',
    hostPort: 45678,
    engine: 'native-preview',
    meta: { pid: 12345, pipelineStatus: 'failed', verificationPassed: false, reasons: ['Missing /api/bookings'] },
  });
  const st = previewRuntimeManager.get('demo-slug');
  assert.equal(st.state, 'running');
  assert.equal(st.port, 45678);
  assert.equal(st.pid, 12345);
  assert.ok(st.sourceRevision >= 1);
  assert.equal(st.verification.status, 'WARNING');
  assert.deepEqual(st.verification.reasons, ['Missing /api/bookings']);

  unregisterPreviewSession('demo-slug', { state: 'crashed', exitCode: 1, reason: 'EADDRINUSE' });
  const crashed = previewRuntimeManager.formatBanner('demo-slug', 'vi');
  assert.equal(crashed.state, 'crashed');
  assert.match(crashed.text, /mã 1/);

  previewRuntimeManager.markState('demo-slug', 'static_only', { reason: 'missing npm deps' });
  const staticBanner = previewRuntimeManager.formatBanner('demo-slug', 'vi');
  assert.equal(staticBanner.state, 'static_only');
  assert.match(staticBanner.text, /Chỉ có giao diện tĩnh/);
  clearAllPreviewSessions();
});

test('P1-A & P1-B: all 14 locales contain localized welcome copy and 6 sample ideas with no hardcoded VI/EN pools in app.js', async () => {
  const locales = ['ar', 'de', 'en', 'es', 'fil', 'fr', 'hi', 'id', 'ja', 'ko', 'pt-BR', 'tr', 'vi', 'zh'];
  const requiredKeys = [
    'welcome.title',
    'welcome.body',
    'welcome.idea',
    'welcome.import',
    'welcome.connectAiPrompt',
    'welcome.connectAiBtn',
    'chat.placeholder',
    'ai.autoLabel',
    'ai.manageLabel',
    'st.noProviderConnected',
    'welcome.sample.1',
    'welcome.sample.2',
    'welcome.sample.3',
    'welcome.sample.4',
    'welcome.sample.5',
    'welcome.sample.6',
  ];
  const en = JSON.parse(await fs.readFile('public/locales/en.json', 'utf8'));
  for (const loc of locales) {
    const d = JSON.parse(await fs.readFile(`public/locales/${loc}.json`, 'utf8'));
    for (const k of requiredKeys) {
      assert.ok(typeof d[k] === 'string' && d[k].trim().length > 0, `${loc} missing ${k}`);
      if (loc !== 'en' && k.startsWith('welcome.sample.')) {
        assert.notEqual(d[k], en[k], `${loc}.${k} leaked English text`);
      }
    }
  }
  const appJs = await fs.readFile('public/app.js', 'utf8');
  assert.equal(/const SAMPLE_IDEAS_VI\b|const SAMPLE_IDEAS_EN\b/.test(appJs), false);
  assert.match(appJs, /welcome\.sample\.1/);
  assert.match(appJs, /data-welcome="import"/);
});

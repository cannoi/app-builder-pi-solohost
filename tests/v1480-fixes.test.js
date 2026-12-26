import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { injectPreviewBridge } from '../src/preview.js';
import {
  isSimpleSelectedElementEdit,
  classifyFailureLayer,
  inferAction,
} from '../src/scripts/ops.js';
import {
  checkAntiTruncateGuard,
  checkHtmlJsIdParity,
} from '../src/jobs/syntax-check.js';
import { findJsDeclarationAndSafetyIssues } from '../src/jobs/undef-check.js';
import {
  isMultiLangRequest,
  checkMultiLangAntiStub,
} from '../src/runtime/app-data-inspector.js';
import {
  buildAcceptancePlan,
  evaluateAcceptance,
} from '../src/jobs/acceptance.js';
import { performVerificationAction } from '../src/testing/playwright.js';
import { fingerprintError, classifyLayer } from '../src/dare/fingerprint.js';
import { classifyProviderError, isTransient } from '../src/ai/hub/errors.js';
import { repairFingerprint } from '../src/jobs/loop-guard.js';
import { runNativeToolLoop } from '../src/agent/native-tool-loop.js';

// ---------------------------------------------------------------------------
// 1. Preview Selected UI Element regex escaping
// ---------------------------------------------------------------------------
test('v1.48.0 item 1: injectPreviewBridge preserves /\\s+/g and never emits /s+/g', () => {
  const html = '<!doctype html><html><head></head><body><button class="btn btn-secondary">Export</button></body></html>';
  const injected = injectPreviewBridge(html, 'demo-app');
  assert.doesNotMatch(injected, /\/s\+\/g/, 'Must not contain unescaped /s+/g regex');
  assert.match(injected, /\/\\s\+\/g/, 'Must retain escaped /\\s+/g regex');

  // Verify the injected script snippet actually preserves lowercase "s" in classes & hrefs
  const scriptMatches = [...injected.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(scriptMatches.length >= 1, 'Bridge script tag must be injected');
  const bridgeSrc = scriptMatches[scriptMatches.length - 1][1];
  assert.doesNotMatch(bridgeSrc, /\/s\+\/g/);
  assert.ok(bridgeSrc.includes('replace(/\\s+/g'));
  // Ensure the replacement logic preserves 's' in sample strings
  const clean = (v) => String(v || '').replace(/\s+/g, ' ').trim();
  assert.equal(clean('subtitle'), 'subtitle');
  assert.equal(clean('btn   btn-secondary'), 'btn btn-secondary');
  assert.equal(clean('badge pulse'), 'badge pulse');
  assert.equal(clean('/api/export/csv'), '/api/export/csv');
});

// ---------------------------------------------------------------------------
// 2. Plan -> Builder contract & tightened fastUiEdit
// ---------------------------------------------------------------------------
test('v1.48.0 item 2: isSimpleSelectedElementEdit rejects plans, multi-lang, features, and JS fixes', () => {
  const el = { tag: 'button', selector: '#save-btn', text: 'Save' };
  // Simple targeted edits remain fast
  assert.equal(isSimpleSelectedElementEdit('đổi chữ thành Lưu lại', el), true);
  assert.equal(isSimpleSelectedElementEdit('change color to blue', el), true);
  assert.equal(isSimpleSelectedElementEdit('ẩn nút này đi', el), true);

  // Must decline when any feature / multi-lang / API / JS bugfix / approvedPlan is present
  assert.equal(isSimpleSelectedElementEdit('đổi chữ thành Ngôn ngữ và thêm nút chuyển đa ngôn ngữ', el), false);
  assert.equal(isSimpleSelectedElementEdit('add language switcher here', el), false);
  assert.equal(isSimpleSelectedElementEdit('sửa lỗi SyntaxError khi bấm nút', el), false);
  assert.equal(isSimpleSelectedElementEdit('thêm bộ lọc API theo tháng', el), false);
  assert.equal(isSimpleSelectedElementEdit('đổi chữ thành Lưu', el, { approvedPlanText: 'Step 1: Add i18n' }), false);
  assert.equal(isSimpleSelectedElementEdit('đổi chữ thành Lưu', null), false);
});

test('v1.48.0 item 2: routes.js and pipeline.js wire missionId, approvedPlan, approvedPlanText, selectedElement', async () => {
  const routesSrc = await fs.readFile(path.resolve('src/api/routes.js'), 'utf8');
  const pipelineSrc = await fs.readFile(path.resolve('src/jobs/pipeline.js'), 'utf8');

  assert.match(routesSrc, /missionId/);
  assert.match(routesSrc, /approvedPlan/);
  assert.match(routesSrc, /approvedPlanText/);
  assert.match(routesSrc, /selectedElement/);

  assert.match(pipelineSrc, /approvedPlanText/);
  assert.match(pipelineSrc, /effectiveFastUiEdit/);
  assert.match(pipelineSrc, /approvedPlanBlock/);
  assert.match(pipelineSrc, /computeWorkspaceSourceHash/);
});

// ---------------------------------------------------------------------------
// 3. Routing hijack fix in classifyFailureLayer & inferAction
// ---------------------------------------------------------------------------
test('v1.48.0 item 3: classifyFailureLayer routes explicit code fixes to GENERATED_APP', () => {
  const cases = [
    'Hãy sửa lỗi SyntaxError: Identifier "$" has already been declared trong app.js',
    'Bọc hàm khởi tạo trong IIFE để tránh xung đột biến toàn cục',
    'Fix ReferenceError: renderTable is not defined using document.querySelector("#table")',
    'Sửa lỗi trong public/app.js dòng 42',
  ];
  for (const msg of cases) {
    const res = classifyFailureLayer(msg);
    assert.equal(res.layer, 'GENERATED_APP', `Expected GENERATED_APP for: ${msg} (got ${res.layer})`);
    assert.equal(res.codeChange, true, `Expected codeChange=true for: ${msg}`);
  }
});

test('v1.48.0 item 3: inferAction routes multi-lang & feature prompts to improve', () => {
  assert.equal(inferAction('Thêm tính năng đa ngôn ngữ cho app'), 'improve');
  assert.equal(inferAction('Add a language switcher to the header'), 'improve');
  assert.equal(inferAction('Thêm nút chuyển ngôn ngữ VI/EN'), 'improve');
  assert.equal(inferAction('Bọc hàm render trong IIFE để sửa lỗi'), 'improve');
});

// ---------------------------------------------------------------------------
// 4. Pre-QA Guards
// ---------------------------------------------------------------------------
test('v1.48.0 item 4: checkAntiTruncateGuard blocks >25% shrink and dropped helpers on >=3KB files', () => {
  const filler = '/* padding line to exceed 3KB threshold for realistic app module */\n'.repeat(55);
  const before = `${filler}\nconst $ = (s) => document.querySelector(s);\nfunction formatCurrency(v) { return v; }\nfunction renderSummary() { return $('#sum') && formatCurrency(100); }\n`;
  assert.ok(Buffer.byteLength(before, 'utf8') >= 3072);

  // Truncated rewrite dropping helpers
  const truncated = `function renderSummary() { return $('#sum') && formatCurrency(100); }\n`;
  const blocked = checkAntiTruncateGuard({ path: 'public/app.js', before, after: truncated, request: 'fix bug' });
  assert.equal(blocked.ok, false);
  assert.match(blocked.message, /ANTI_TRUNCATE_GUARD|truncat|shrink|helper|drop/i);

  // Small surgical update preserving size & helpers passes
  const safe = before.replace('formatCurrency(100)', 'formatCurrency(200)');
  const passed = checkAntiTruncateGuard({ path: 'public/app.js', before, after: safe, request: 'update amount' });
  assert.equal(passed.ok, true);

  // Small files (<3KB) are not blocked by size threshold
  const smallCheck = checkAntiTruncateGuard({ path: 'public/tiny.js', before: 'const a = 1;\n', after: 'const a = 2;\n', request: 'tweak' });
  assert.equal(smallCheck.ok, true);
});

test('v1.48.0 item 4: checkHtmlJsIdParity catches single missing DOM ID in strict mode', () => {
  const files = [
    { path: 'public/index.html', content: '<html><body><div id="app"></div><button id="save-btn">Save</button></body></html>' },
    { path: 'public/app.js', content: `$('#app'); document.querySelector('#save-btn'); $('#missing-modal');` },
  ];
  const strict = checkHtmlJsIdParity(files, { strict: true });
  assert.equal(strict.ok, false);
  assert.ok(strict.missingIds.includes('missing-modal'));
  assert.ok(!strict.missingIds.includes('app'));
  assert.ok(!strict.missingIds.includes('save-btn'));
});

test('v1.48.0 item 4: findJsDeclarationAndSafetyIssues catches duplicate declarations, syntax errors, and undeclared $', () => {
  const dup = findJsDeclarationAndSafetyIssues('const $ = (s) => s;\nconst $ = (s) => document.querySelector(s);\n');
  assert.ok(dup.some((i) => i.kind === 'duplicate-declaration'), `Expected duplicate $: ${JSON.stringify(dup)}`);

  const syn = findJsDeclarationAndSafetyIssues('function broken( { return 1;');
  assert.ok(syn.some((i) => i.kind === 'syntax'), `Expected syntax error: ${JSON.stringify(syn)}`);

  const undef = findJsDeclarationAndSafetyIssues('function init() { return $("#app"); }\ninit();\n');
  assert.ok(undef.some((i) => i.kind === 'undeclared-shorthand' && i.name === '$'), `Expected undeclared $: ${JSON.stringify(undef)}`);

  const clean = findJsDeclarationAndSafetyIssues('const $ = (s) => document.querySelector(s);\nfunction init() { return $("#app"); }\ninit();\n');
  assert.equal(clean.length, 0, `Expected no issues for clean script: ${JSON.stringify(clean)}`);
});

test('v1.48.0 item 4: checkMultiLangAntiStub catches stub text, dead EXPANDED_LOCALES, and missing switcher', async () => {
  assert.equal(isMultiLangRequest('thêm nút chọn ngôn ngữ ở header'), true);
  assert.equal(isMultiLangRequest('add dark mode toggle'), false);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-i18n-test-'));
  try {
    await fs.mkdir(path.join(tmp, 'public'), { recursive: true });
    await fs.writeFile(
      path.join(tmp, 'public/index.html'),
      '<html><body><header><h1>App</h1></header><main></main></body></html>',
    );
    await fs.writeFile(
      path.join(tmp, 'public/app.js'),
      [
        'const EXPANDED_LOCALES = ["en", "vi", "ja", "ko"];',
        'const LOCALES = {',
        '  en: { title: "App" },',
        '  vi: { title: "Ứng dụng" }',
        '};',
        'function notify() { return "Ngôn ngữ đã được thêm (dịch máy)"; }',
      ].join('\n'),
    );
    const issues = await checkMultiLangAntiStub({
      sourceDir: tmp,
      cleanRequest: 'Thêm hỗ trợ đa ngôn ngữ (4 ngôn ngữ) và nút chuyển trên header',
    });
    const codes = new Set(issues.map((i) => i.code));
    assert.ok(codes.has('MULTILANG_STUB_DETECTED'), `Missing stub issue: ${JSON.stringify(issues)}`);
    assert.ok(codes.has('MULTILANG_UNUSED_LOCALE_LIST'), `Missing unused locale issue: ${JSON.stringify(issues)}`);
    assert.ok(codes.has('MULTILANG_CONTROL_MISSING'), `Missing control issue: ${JSON.stringify(issues)}`);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Intent-Scoped Acceptance (i18n_switcher_works) & DARE Fingerprints
// ---------------------------------------------------------------------------
test('v1.48.0 item 5: buildAcceptancePlan + evaluateAcceptance verify i18n_switcher_works', () => {
  const plan = buildAcceptancePlan({
    feedback: 'Thêm nút chuyển ngôn ngữ trên header',
    approvedPlanText: 'Add a header language switcher supporting EN and VI with real dictionary translations.',
    language: 'Vietnamese',
  });
  const crit = plan.criteria.find((c) => c.id === 'i18n_switcher_works');
  assert.ok(crit, 'Plan must include i18n_switcher_works criterion');
  assert.equal(crit.type, 'i18n_switcher');
  assert.equal(crit.requireHeader, true);
  assert.ok(plan.verificationActions.some((a) => a.kind === 'i18n_switcher'));

  const baseE2e = { ok: true, passed: true, errors: [], evidence: { pageErrors: [], consoleErrors: [], failedRequests: [] } };

  // Fails if switcher not in header
  const failHeader = evaluateAcceptance({
    plan,
    e2e: {
      ...baseE2e,
      evidence: {
        ...baseE2e.evidence,
        actionResults: [{ kind: 'i18n_switcher', performed: true, target: '#lang-switcher', inHeader: false, optionCount: 2, switchedCount: 1, changed: true, textChanged: true, stubDetected: false }],
      },
    },
  });
  const headerCrit = failHeader.criteria.find((c) => c.id === 'i18n_switcher_works');
  assert.equal(headerCrit?.status, 'failed');
  assert.match(headerCrit?.detail || '', /not placed inside the header/i);

  // Fails if stub detected
  const failStub = evaluateAcceptance({
    plan,
    e2e: {
      ...baseE2e,
      evidence: {
        ...baseE2e.evidence,
        actionResults: [{ kind: 'i18n_switcher', performed: true, target: '#lang-switcher', inHeader: true, optionCount: 2, switchedCount: 1, changed: true, textChanged: true, stubDetected: true, note: 'stub detected' }],
      },
    },
  });
  const stubCrit = failStub.criteria.find((c) => c.id === 'i18n_switcher_works');
  assert.equal(stubCrit?.status, 'failed');
  assert.match(stubCrit?.detail || '', /stub/i);

  // Fails if DOM text did not change
  const failNoChange = evaluateAcceptance({
    plan,
    e2e: {
      ...baseE2e,
      evidence: {
        ...baseE2e.evidence,
        actionResults: [{ kind: 'i18n_switcher', performed: true, target: '#lang-switcher', inHeader: true, optionCount: 2, switchedCount: 1, changed: false, textChanged: false, stubDetected: false }],
      },
    },
  });
  const noChangeCrit = failNoChange.criteria.find((c) => c.id === 'i18n_switcher_works');
  assert.equal(noChangeCrit?.status, 'failed');
  assert.match(noChangeCrit?.detail || '', /did not translate/i);

  // Passes when visible in header with >=2 options and real DOM translation
  const passRes = evaluateAcceptance({
    plan,
    e2e: {
      ...baseE2e,
      evidence: {
        ...baseE2e.evidence,
        actionResults: [{ kind: 'i18n_switcher', performed: true, target: '#lang-switcher', inHeader: true, optionCount: 3, switchedCount: 2, changed: true, textChanged: true, stubDetected: false }],
      },
    },
  });
  assert.equal(passRes.criteria.find((c) => c.id === 'i18n_switcher_works')?.status, 'passed');
});

test('v1.48.0 item 5: performVerificationAction handles i18n_switcher via page.evaluate', async () => {
  const mockPage = {
    async evaluate(fn) {
      assert.equal(typeof fn, 'function');
      return {
        performed: true,
        target: '#lang-switcher',
        optionCount: 3,
        switchedCount: 2,
        changed: true,
        textChanged: true,
        inHeader: true,
        stubDetected: false,
      };
    },
  };
  const out = await performVerificationAction(mockPage, { kind: 'i18n_switcher', requireHeader: true });
  assert.equal(out.performed, true);
  assert.equal(out.textChanged, true);
  assert.equal(out.inHeader, true);
});

test('v1.48.0 item 5: DARE fingerprintError & classifyLayer handle JS_* errors', () => {
  const fpDup = fingerprintError("SyntaxError: Identifier '$' has already been declared");
  assert.equal(fpDup, 'JS_DUPLICATE_DECLARATION:$');
  assert.equal(classifyLayer(fpDup), 'SOURCE_ERROR');

  const fpUndef = fingerprintError('ReferenceError: renderSummary is not defined');
  assert.equal(fpUndef, 'JS_UNDECLARED_IDENTIFIER:renderSummary');
  assert.equal(classifyLayer(fpUndef), 'SOURCE_ERROR');

  const fpSyn = fingerprintError('SyntaxError: Unexpected token } in public/app.js');
  assert.ok(fpSyn === 'JS_SYNTAX_ERROR' || fpSyn === 'NODE_SYNTAX_ERROR', `Unexpected fp: ${fpSyn}`);
  assert.equal(classifyLayer(fpSyn), 'SOURCE_ERROR');
});

// ---------------------------------------------------------------------------
// 6. HTTP 422 rotation, repeated_tool_batch rotation & contextual repairFingerprint
// ---------------------------------------------------------------------------
test('v1.48.0 item 6: classifyProviderError treats HTTP 422 tool generation errors as transient', () => {
  const e422 = Object.assign(new Error('invalid tool generation'), { status: 422 });
  const c1 = classifyProviderError(e422, 422);
  assert.equal(c1.code, 'TOOL_GENERATION_FAILED');
  assert.equal(isTransient(c1.code), true);

  const c2 = classifyProviderError(new Error('tool call validation failed: failed to call a function'), 400);
  assert.equal(c2.code, 'TOOL_GENERATION_FAILED');
  assert.equal(isTransient(c2.code), true);
});

test('v1.48.0 item 6: runNativeToolLoop avoids offending model on repeated_tool_batch', async () => {
  const seenAvoid = [];
  let call = 0;
  const mockAi = {
    async complete(req) {
      call += 1;
      seenAvoid.push(req.avoidModels || []);
      if (call <= 2) {
        return {
          provider: 'groq',
          model: 'bad-tool-model',
          text: '',
          toolCalls: [{ id: `t${call}`, name: 'read_file', arguments: { path: 'public/app.js' } }],
        };
      }
      return {
        provider: 'gemini',
        model: 'good-model',
        text: 'done',
        toolCalls: [{ id: `t${call}`, name: 'finish', arguments: { summary: 'ok' } }],
      };
    },
  };
  const loopRes = await runNativeToolLoop({
    ai: mockAi,
    prompt: 'Inspect and finish',
    allowWrite: true,
    completionCheck: async () => true,
    limits: { maxIterations: 5, maxToolCalls: 10 },
    async executeTools(calls) {
      return calls.map((c) => ({ id: c.id, name: c.name, ok: true, result: { content: 'ok' } }));
    },
  });
  assert.equal(loopRes.ok, true);
  assert.ok(seenAvoid.some((list) => list.includes('groq:bad-tool-model') || list.includes('bad-tool-model')), `Expected model rotation in avoidModels, got: ${JSON.stringify(seenAvoid)}`);
});

test('v1.48.0 item 6: repairFingerprint scopes USER fallback by context while preserving concrete errors', () => {
  const concrete = repairFingerprint({
    feedback: 'Fix error',
    runtime: { error: "EACCES: permission denied, mkdir '/app/data'" },
    selectedElement: { selector: '#btn' },
    approvedPlanText: 'Plan A',
    sourceHash: 'abc123',
  });
  assert.equal(concrete, 'RUNTIME_FILESYSTEM_PERMISSION:/app/data');

  const base = repairFingerprint({ feedback: 'Cải thiện giao diện' });
  const withEl = repairFingerprint({ feedback: 'Cải thiện giao diện', selectedElement: { selector: '#header-lang' } });
  const withPlan = repairFingerprint({ feedback: 'Cải thiện giao diện', approvedPlanText: 'Add VI/EN switcher' });
  const withSrc = repairFingerprint({ feedback: 'Cải thiện giao diện', sourceHash: 'deadbeef' });

  assert.notEqual(base, withEl);
  assert.notEqual(base, withPlan);
  assert.notEqual(base, withSrc);
  assert.match(withEl, /EL:#header-lang/);
  assert.match(withPlan, /PL:/);
  assert.match(withSrc, /SRC:deadbeef/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  buildChangeSpec,
  detectRepeatedRequest,
  formatRepeatEscalationNotice,
} from '../src/panel/change-spec.js';
import {
  buildTurnReport,
  scrubSecretsDeep,
  saveTurnReport,
  buildDiagnosticBundle,
} from '../src/shared/turn-report.js';
import {
  applyThemeRecipe,
  applyFontRecipe,
  applyI18nRecipe,
} from '../src/agent/recipes/index.js';
import {
  buildAcceptancePlan,
  evaluateAcceptance,
} from '../src/jobs/acceptance.js';
import { formatEvidenceBasedAskReply } from '../src/shared/everyday-copy.js';
import { guideCard } from '../src/scripts/ops.js';

// T1 (RC1): Exact user prompts must never fall into fullstack_form or general
test('v1.49.0 T1 (RC1): buildAcceptancePlan classifies real user prompts accurately', () => {
  const purple = buildAcceptancePlan({ feedback: 'Thêm giao diện màu tím', language: 'Vietnamese' });
  assert.equal(purple.scopeMode, 'theme_only');
  assert.ok(purple.criteria.some((c) => c.id === 'theme_visual_change'));

  const lang7 = buildAcceptancePlan({ feedback: 'Thêm nút chọn 7 ngôn ngữ phổ biến', language: 'Vietnamese' });
  assert.equal(lang7.scopeMode, 'i18n');
  const langCrit = lang7.criteria.find((c) => c.id === 'i18n_switcher_works');
  assert.ok(langCrit, 'Must include i18n_switcher_works');
  assert.equal(langCrit.minOptions, 7);

  const font = buildAcceptancePlan({
    feedback: 'Chuyển thành chữ thư pháp',
    selectedElement: { tag: 'h1', selector: 'header h1' },
    language: 'Vietnamese',
  });
  assert.equal(font.scopeMode, 'font');
  const fontCrit = font.criteria.find((c) => c.id === 'font_applied');
  assert.ok(fontCrit, 'Must include font_applied');
  assert.equal(fontCrit.selector, 'header h1');

  const bgPurple = buildAcceptancePlan({ feedback: 'Đổi màu nền sang tím', language: 'Vietnamese' });
  assert.equal(bgPurple.scopeMode, 'theme_only');

  const enPurple = buildAcceptancePlan({ feedback: 'Make the app purple', language: 'English' });
  assert.equal(enPurple.scopeMode, 'theme_only');

  const darkToggle = buildAcceptancePlan({ feedback: 'Add a dark mode toggle', language: 'English' });
  assert.equal(darkToggle.scopeMode, 'theme_only');
});

// T2 (RC1): 0 changed files must NEVER produce passed=true
test('v1.49.0 T2 (RC1): evaluateAcceptance blocks passed=true when changedFilesCount === 0', () => {
  const plan = buildAcceptancePlan({ feedback: 'Thêm giao diện màu tím', language: 'Vietnamese' });
  const res = evaluateAcceptance({
    plan,
    changedFilesCount: 0,
    runtime: { status: 'passed' },
    e2e: {
      ok: true,
      status: 'passed',
      evidence: {
        pageErrors: [],
        consoleErrors: [],
        failedRequests: [],
        actionResults: [{ kind: 'theme_toggle', performed: true, changed: true }],
      },
    },
    language: 'Vietnamese',
  });
  assert.equal(res.passed, false);
  assert.ok(res.criteria.some((c) => c.id === 'files_changed' && c.status === 'failed'));
});

// T4 (RC3): Multi-step decomposition & Handoff Packets for "Thêm 7 ngôn ngữ phổ biến"
test('v1.49.0 T4 (RC3): buildChangeSpec decomposes 7-language request into ordered Handoff Packet steps', () => {
  const spec = buildChangeSpec({
    message: 'Thêm 7 ngôn ngữ phổ biến',
    language: 'Vietnamese',
    availableFiles: ['public/index.html', 'public/styles.css', 'public/app.js'],
  });
  assert.equal(spec.kind, 'language');
  assert.equal(spec.langCount, 7);
  assert.ok(spec.steps.length >= 4, `Expected >=4 steps, got ${spec.steps.length}`);
  for (const s of spec.steps) {
    assert.ok(s.handoffPacket, 'Each step must have a handoffPacket');
    assert.ok(Array.isArray(s.handoffPacket.allowedPaths) && s.handoffPacket.allowedPaths.length >= 1);
    assert.ok(Array.isArray(s.handoffPacket.checks) && s.handoffPacket.checks.length >= 1);
    assert.ok(s.handoffPacket.outputSchema);
  }
});

// T5 (RC4): Ambiguity clarification & complaint linking to previous Spec
test('v1.49.0 T5 (RC4): ambiguous theme asks 1 question when not Auto; complaint links to previousSpec', () => {
  const manual = buildChangeSpec({ message: 'Thêm giao diện màu tím', language: 'Vietnamese', autoMode: false });
  assert.equal(manual.kind, 'theme');
  assert.ok(manual.interpretations.length >= 2);
  assert.equal(manual.needsClarification, true);
  assert.ok(manual.clarificationQuestion.length > 10);

  const auto = buildChangeSpec({ message: 'Thêm giao diện màu tím', language: 'Vietnamese', autoMode: true });
  assert.equal(auto.needsClarification, false);
  assert.ok(auto.assumptions.length >= 1);

  const complaint = buildChangeSpec({
    message: 'Tôi chưa thấy nút bấm chuyển chế độ giao diện sang màu tím',
    language: 'Vietnamese',
    previousSpec: auto,
    previousTurnReport: { outcome: 'no_change', filesWritten: [], stopReason: 'no_progress', model: 'test-model' },
  });
  assert.equal(complaint.isComplaint, true);
  assert.equal(complaint.complaintOfPrev, auto.id);
  assert.equal(complaint.kind, 'theme');
  assert.deepEqual(complaint.previousEvidence?.filesWritten, []);
});

// T6 (RC5): Evidence-based ASK reply cites real filesWritten, stopReason, model, failed checks
test('v1.49.0 T6 (RC5): formatEvidenceBasedAskReply answers with real evidence instead of canned template', () => {
  const reply = formatEvidenceBasedAskReply({
    mission: { id: 'm1', title: 'Thêm giao diện màu tím', tasks: [{ title: 'Thêm biến CSS' }] },
    turnReport: { filesWritten: [], stopReason: 'no_progress', model: 'gemini-test', outcome: 'no_change' },
    acceptance: { criteria: [{ id: 'theme_visual_change', label: 'Đổi màu tím', status: 'failed' }] },
    question: 'Hãy tìm hiểu vì sao tôi yêu cầu mà chưa thấy đâu',
    langOrLocale: 'vi',
  });
  assert.match(reply, /0 tệp/);
  assert.match(reply, /no_progress/);
  assert.match(reply, /gemini-test/);
  assert.match(reply, /Đổi màu tím/);
  assert.doesNotMatch(reply, /chưa chạy gì cả/);
});

// T7 (RC6): guideCard respects turnOutcome and never suggests Publish after NO_CHANGE / FAILED
test('v1.49.0 T7 (RC6): guideCard avoids recommending Publish after no_change or failed turns', () => {
  const gNoChange = guideCard({
    runtime: { status: 'passed', previewPath: '/preview/demo' },
    findings: [],
    action: 'improve',
    turnOutcome: 'no_change',
    language: 'Vietnamese',
  });
  assert.doesNotMatch(gNoChange.detail, /publish|xuất bản/i);
  assert.match(gNoChange.detail, /chưa ghi tệp/i);

  const gFailed = guideCard({
    runtime: { status: 'failed' },
    findings: [],
    action: 'improve',
    turnOutcome: 'failed',
    language: 'Vietnamese',
  });
  assert.doesNotMatch(gFailed.detail, /publish|xuất bản/i);
  assert.match(gFailed.detail, /chưa đạt nghiệm thu/i);
});

// T8 (RC7): /remember dedupe & /diagnostics route presence
test('v1.49.0 T8 (RC7): routes.js deduplicates /remember and exposes /diagnostics', async () => {
  const routesSrc = await fs.readFile(path.resolve('src/api/routes.js'), 'utf8');
  assert.match(routesSrc, /deduped:\s*true/);
  assert.match(routesSrc, /\/api\/projects\/:id\/diagnostics/);
  assert.match(routesSrc, /buildDiagnosticBundle/);
});

// T9 (RC8): Repeat detection escalates L0 -> L1 -> L2 inside 30 min window
test('v1.49.0 T9 (RC8): detectRepeatedRequest escalates strategy on repeats within 30 minutes', () => {
  const spec = buildChangeSpec({ message: 'Thêm giao diện màu tím', language: 'Vietnamese' });
  const now = Date.now();
  const r0 = detectRepeatedRequest([], spec, now);
  assert.equal(r0.repeated, false);
  assert.equal(r0.strategy.level, 0);

  const hist1 = [{ at: new Date(now - 5 * 60_000).toISOString(), spec }];
  const r1 = detectRepeatedRequest(hist1, spec, now);
  assert.equal(r1.repeated, true);
  assert.equal(r1.repeatCount, 1);
  assert.equal(r1.strategy.level, 1);
  assert.match(formatRepeatEscalationNotice({ repeatCount: 1, strategy: r1.strategy, language: 'Vietnamese' }), /lần 2/);

  const hist2 = [
    { at: new Date(now - 10 * 60_000).toISOString(), spec },
    { at: new Date(now - 3 * 60_000).toISOString(), spec },
  ];
  const r2 = detectRepeatedRequest(hist2, spec, now);
  assert.equal(r2.repeatCount, 2);
  assert.equal(r2.strategy.level, 2);

  // Older than 30 min should not escalate
  const histOld = [{ at: new Date(now - 45 * 60_000).toISOString(), spec }];
  const rOld = detectRepeatedRequest(histOld, spec, now);
  assert.equal(rOld.repeated, false);
});

// T10 (RC9): turn-report.json schema & secret scrubbing
test('v1.49.0 T10 (RC9): buildTurnReport and buildDiagnosticBundle redact secrets', async () => {
  const scrubbed = scrubSecretsDeep({
    apiKey: 'sk-1234567890abcdef',
    token: 'ghp_secret',
    note: 'Bearer super-secret-token-value',
    nested: { password: 'pw', ok: true },
  });
  assert.equal(scrubbed.apiKey, '[REDACTED]');
  assert.equal(scrubbed.token, '[REDACTED]');
  assert.equal(scrubbed.nested.password, '[REDACTED]');
  assert.equal(scrubbed.nested.ok, true);

  const meta = new Map();
  const mockProjects = {
    async saveMetadata(_p, k, v) { meta.set(k, v); },
    async readMetadata(_p, k, fb) { return meta.has(k) ? meta.get(k) : fb; },
    async chatHistory() { return []; },
  };
  const proj = { id: 'p1', name: 'Demo', slug: 'demo', status: 'READY' };
  const rep = buildTurnReport({
    spec: buildChangeSpec({ message: 'Thêm giao diện màu tím', language: 'Vietnamese' }),
    engine: 'hybrid',
    tier: 'L0-recipe',
    provider: 'deterministic-recipe',
    model: 'recipe:theme',
    filesWritten: ['public/index.html', 'public/styles.css'],
    outcome: 'done',
    durationMs: 42,
  });
  await saveTurnReport(mockProjects, proj, rep);
  const bundle = await buildDiagnosticBundle(mockProjects, proj);
  assert.equal(bundle.turnReport.tier, 'L0-recipe');
  assert.equal(bundle.turnReports.length, 1);
  assert.deepEqual(bundle.turnReport.filesWritten, ['public/index.html', 'public/styles.css']);
});

// T11: Deterministic recipes for theme, font, i18n
test('v1.49.0 T11: deterministic theme, font, and 7-language i18n recipes transform a real app cleanly', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-recipes-'));
  try {
    await fs.mkdir(path.join(tmp, 'public'), { recursive: true });
    await fs.writeFile(
      path.join(tmp, 'public/index.html'),
      '<!doctype html><html><head><link rel="stylesheet" href="./styles.css"></head><body><header><h1>Quản lý chi tiêu</h1></header><main><button>Thêm</button><button>Lưu</button></main></body></html>',
    );
    await fs.writeFile(path.join(tmp, 'public/styles.css'), 'body { margin: 0; font-family: sans-serif; }\n');

    const themeSpec = buildChangeSpec({ message: 'Thêm giao diện màu tím', language: 'Vietnamese', autoMode: true });
    const tRes = await applyThemeRecipe({ sourceDir: tmp, spec: themeSpec });
    assert.equal(tRes.ok, true);
    assert.ok(tRes.changedFiles.includes('public/styles.css'));
    assert.ok(tRes.changedFiles.includes('public/index.html'));

    const fontSpec = buildChangeSpec({ message: 'Chuyển thành chữ thư pháp', language: 'Vietnamese', selectedElement: { selector: 'header h1' } });
    const fRes = await applyFontRecipe({ sourceDir: tmp, spec: fontSpec, selectedElement: { selector: 'header h1' } });
    assert.equal(fRes.ok, true);

    const langSpec = buildChangeSpec({ message: 'Thêm 7 ngôn ngữ phổ biến', language: 'Vietnamese' });
    const lRes = await applyI18nRecipe({ sourceDir: tmp, spec: langSpec });
    assert.equal(lRes.ok, true);

    const html = await fs.readFile(path.join(tmp, 'public/index.html'), 'utf8');
    const css = await fs.readFile(path.join(tmp, 'public/styles.css'), 'utf8');
    assert.match(css, /data-theme="purple"/);
    assert.match(css, /header h1\s*\{[\s\S]*Palatino Linotype/);
    assert.match(html, /paf-theme-toggle/);
    assert.match(html, /lang-switcher/);
    assert.match(html, /"code":"ja"/);
    assert.match(html, /"code":"fr"/);
    assert.doesNotMatch(html, /dịch máy|coming soon|stub/i);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

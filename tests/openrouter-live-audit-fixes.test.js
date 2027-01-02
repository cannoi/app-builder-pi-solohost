import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { AIProviderHub } from '../src/ai/hub/hub.js';
import {
  isClarifyingQuestionLine,
  isClarifyingQuestionsReply,
  extractCoordinatorPlanBundle,
} from '../src/panel/service.js';
import { detectRepeatedRequest } from '../src/panel/change-spec.js';
import { localAnalysis } from '../src/projects/generator.js';
import { buildAcceptancePlan } from '../src/jobs/acceptance.js';
import { buildCustomizePrompt } from '../src/templates/first-run-quality.js';
import { runNativeToolLoop } from '../src/agent/native-tool-loop.js';
import { safeSlug } from '../src/utils/ids.js';
import { checkAntiTruncateGuard } from '../src/jobs/syntax-check.js';
import { applyRequestedAppLanguage } from '../src/templates/library.js';

const LIVE_VI_CLARIFICATION_REPLY = `Mình đã nhận yêu cầu tạo ứng dụng quản lý chi tiêu gia đình bằng tiếng Việt. Mình sẽ dùng mẫu **domain-finance** (Personal Finance & Ledger) làm nền.

Trước khi lập kế hoạch, mình cần bạn xác nhận vài điểm. Nếu bạn đồng ý với mặc định, chỉ cần trả lời "ok":

1. **Ai sử dụng?** Mặc định: cả gia đình dùng chung một tài khoản, đăng nhập bằng mật khẩu đơn giản.
2. **Đơn vị tiền tệ?** Mặc định: đồng Việt Nam (VND), hiển thị dạng 1.250.000 ₫.
3. **Danh mục mặc định?** Mặc định: Thu: Lương, Thu khác. Chi: Ăn uống, Đi lại, Nhà ở, Điện nước, Học tập, Y tế, Giải trí, Khác. Bạn có thể thêm hoặc bớt sau.

**Bản tóm tắt (Brief):**
- **Tên ứng dụng:** Sổ Chi Tiêu Gia Đình
- **Mục tiêu:** Ghi lại các khoản thu chi hằng ngày của gia đình, xem tổng hợp theo tháng.

Bạn xác nhận bản Brief này chưa? Nếu đồng ý, bạn bấm nút **Xác nhận** hoặc trả lời "đồng ý", mình sẽ lập kế hoạch chi tiết để bạn xem trước và duyệt trước khi bắt đầu xây dựng.`;

test('Bug #1 & #2: OpenRouter FREE_DAILY_LIMIT isolates freeQuotaCooldownUntil and markModelVerified preserves legacy migration order', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-hub-or-fix-'));
  try {
    const storeMap = new Map();
    const db = {
      setting(k, d = null) { return storeMap.has(k) ? storeMap.get(k) : d; },
      setSetting(k, v) { storeMap.set(k, v); },
    };
    const futureMs = Date.now() + 3_600_000;
    const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: { deepseekKey: '', geminiKey: '' } }, db, log: { warn() {} } });
    hub.upsertConnection({
      id: 'openrouter-test',
      provider: 'openrouter',
      apiKey: 'sk-or-test-redacted',
      enabled: true,
      baseUrl: 'https://openrouter.ai/api/v1',
      status: 'VERIFIED',
      quotaCooldownUntil: futureMs,
      freeQuotaCooldownUntil: null,
      lastError: 'Daily free-model request quota is exhausted (free-models-per-day)',
      models: [
        { id: 'openrouter/free', name: 'Free Router', isFree: true, verified: true, tools: true, contextLength: 128000 },
        { id: 'anthropic/claude-haiku-5.5', name: 'Claude Haiku 5.5', isFree: false, verified: true, tools: true, contextLength: 200000, pricing: { prompt: 0.0000001, completion: 0.0000005 } },
      ],
    });
    hub.setRouting({
      activeMode: 'manual',
      routingMode: 'MANUAL',
      allowPaidFallback: true,
      freeOnly: false,
      preferredProvider: 'openrouter',
      preferredModel: 'anthropic/claude-haiku-5.5',
      preferredModels: ['openrouter:anthropic/claude-haiku-5.5'],
      lockPreferredModel: true,
    });
    // Ensure legacy state has quotaCooldownUntil + free-daily lastError on disk before calling candidates / markModelVerified
    const st = hub.state();
    const target = st.connections.find((c) => c.id === 'openrouter-test');
    target.quotaCooldownUntil = futureMs;
    target.freeQuotaCooldownUntil = null;
    target.lastError = 'Daily free-model request quota is exhausted (free-models-per-day)';
    hub.save(st);

    const paidCandidates = hub.candidates('LOW');
    assert.ok(paidCandidates.length >= 1, 'Expected paid OpenRouter model to stay selectable');
    assert.equal(paidCandidates[0].model, 'anthropic/claude-haiku-5.5');

    hub.markModelVerified('openrouter-test', 'anthropic/claude-haiku-5.5');
    const row = hub.state().connections.find((c) => c.id === 'openrouter-test');
    assert.equal(row.quotaCooldownUntil ?? null, null, 'Paid/account quotaCooldownUntil must be cleared');
    assert.equal(row.freeQuotaCooldownUntil, futureMs, 'Legacy free-daily cooldown must move to freeQuotaCooldownUntil');
    assert.equal(row.lastError, null, 'lastError should be cleared after migration');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Bug #3: Clarifying questions with defaults are never converted into coding tasks', () => {
  assert.equal(
    isClarifyingQuestionLine('1. **Ai sử dụng?** Mặc định: cả gia đình dùng chung một tài khoản, đăng nhập bằng mật khẩu đơn giản.'),
    true,
  );
  assert.equal(
    isClarifyingQuestionLine('2. **Đơn vị tiền tệ?** Mặc định: đồng Việt Nam (VND), hiển thị dạng 1.250.000 ₫.'),
    true,
  );
  assert.equal(
    isClarifyingQuestionLine('3. **Danh mục mặc định?** Mặc định: Thu: Lương, Thu khác. Chi: Ăn uống.'),
    true,
  );
  assert.equal(isClarifyingQuestionsReply(LIVE_VI_CLARIFICATION_REPLY), true);

  const bundle = extractCoordinatorPlanBundle({
    replyText: LIVE_VI_CLARIFICATION_REPLY,
    goal: 'Tạo ứng dụng quản lý chi tiêu gia đình đơn giản bằng tiếng Việt',
    language: 'Vietnamese',
    isNewAppWorkspace: true,
  });
  assert.equal(bundle.hadOnlyQuestions, true);
  assert.equal(bundle.ignoredQuestions.length, 3);
  const codingTasks = bundle.tasks.filter((t) => t.kind === 'code');
  assert.equal(codingTasks.length, 1, 'Should emit exactly one goal-based build task instead of 3 question tasks');
  assert.doesNotMatch(codingTasks[0].title, /Ai sử dụng\?|Đơn vị tiền tệ\?|Danh mục mặc định\?/);
});

test('Bug #4: Failed/unexecuted provider error entries do not trigger false L2 escalation', () => {
  const now = Date.now();
  const history = [
    { at: new Date(now - 60_000).toISOString(), executed: false, providerError: true, spec: { kind: 'feature', subject: 'app', rawText: 'Tạo ứng dụng quản lý chi tiêu gia đình' } },
    { at: new Date(now - 45_000).toISOString(), executed: false, providerError: true, spec: { kind: 'feature', subject: 'app', rawText: 'Tạo ứng dụng quản lý chi tiêu gia đình' } },
    { at: new Date(now - 30_000).toISOString(), executed: false, providerError: true, spec: { kind: 'feature', subject: 'app', rawText: 'Tạo ứng dụng quản lý chi tiêu gia đình' } },
  ];
  const res = detectRepeatedRequest(history, { kind: 'feature', subject: 'app', rawText: 'Tạo ứng dụng quản lý chi tiêu gia đình' }, now);
  assert.equal(res.repeated, false);
  assert.equal(res.repeatCount, 0);
  assert.equal(res.strategy.label, 'L0');

  // Executed attempts still escalate normally
  const realHistory = [
    { at: new Date(now - 30_000).toISOString(), executed: true, spec: { kind: 'feature', subject: 'app', rawText: 'Tạo ứng dụng quản lý chi tiêu gia đình' } },
  ];
  const realRes = detectRepeatedRequest(realHistory, { kind: 'feature', subject: 'app', rawText: 'Tạo ứng dụng quản lý chi tiêu gia đình' }, now);
  assert.equal(realRes.repeated, true);
  assert.equal(realRes.repeatCount, 1);
  assert.equal(realRes.strategy.label, 'L1');
});

test('Bug #5A: Finance app checklist score=48 does not trigger game acceptance criteria', () => {
  const plan = buildAcceptancePlan({
    feedback: 'PHASE 1 (REDESIGN)\nChecklist issues: template_untouched; score=48\nUser request: Tạo ứng dụng quản lý chi tiêu gia đình',
    project: { name: 'Quản Lý Chi Tiêu Gia Đình', idea: 'Ứng dụng theo dõi thu chi hằng ngày' },
    language: 'Vietnamese',
  });
  const ids = (plan.criteria || []).map((c) => c.id);
  assert.ok(!ids.includes('interactive_start'), `Finance app must not get game criterion interactive_start (got: ${ids.join(', ')})`);
});

test('Bug #5B: Phase 1 redesign prompt advises 1-2 files max per batch_write_files call', () => {
  const p = buildCustomizePrompt({
    idea: 'Tạo ứng dụng quản lý chi tiêu gia đình',
    templateId: 'domain-finance',
    phase: 1,
    assessment: { depth: { score: 48, issues: ['template_untouched'] } },
    language: 'Vietnamese',
  });
  assert.match(p, /1-2 focused files/i);
  assert.doesNotMatch(p, /Use batch_write_files to rewrite public\/index\.html, public\/styles\.css, and public\/app\.js/i);
});

test('Bug #5C: Native tool loop recovers from EMPTY_OUTPUT (finish_reason: length) by retrying with single-file guidance', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'or-audit-loop-'));
  try {
    let calls = 0;
    const seenPrompts = [];
    const fakeAi = {
      async complete({ prompt }) {
        calls += 1;
        seenPrompts.push(String(prompt || ''));
        if (calls === 1) {
          throw Object.assign(
            new Error('OpenRouter returned empty output (finish_reason: length)'),
            { code: 'EMPTY_OUTPUT', finishReason: 'length', classify: { code: 'EMPTY_OUTPUT', retryAfterMs: 0 } },
          );
        }
        return {
          provider: 'openrouter',
          model: 'test-model',
          text: '',
          toolCalls: [{ name: 'write_file', args: { path: 'public/index.html', content: '<!doctype html><html><body>OK</body></html>', overwrite: true } }],
          usage: { totalTokens: 100 },
        };
      },
    };
    const res = await runNativeToolLoop({
      ai: fakeAi,
      executeTools: async (actions) => actions.map((a) => ({ tool: a.tool, ok: true, changed: a.tool === 'write_file', path: a.path })),
      tools: [{ name: 'write_file', description: 'write', parameters: { type: 'object', properties: {} } }],
      allowedTools: ['write_file'],
      system: 'sys',
      prompt: 'Create index.html',
      allowWrite: true,
      allowExec: false,
      strictTools: true,
      allowTemplateRedesign: true,
      limits: { maxIterations: 3, maxToolCalls: 6, maxWrites: 4 },
    });
    assert.equal(calls >= 2, true, 'Loop must retry after finish_reason:length empty output');
    assert.match(seenPrompts[1], /finish_reason:\s*length/i);
    assert.ok(res.writes >= 1, 'Recovery write_file must succeed');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Bug #6: Vietnamese project naming preserves "Gia Đình" instead of slicing at 5 words', () => {
  const analyzed = localAnalysis('Tạo ứng dụng quản lý chi tiêu gia đình đơn giản bằng tiếng Việt, có thêm/sửa/xóa khoản thu chi');
  assert.equal(analyzed.name, 'Quản Lý Chi Tiêu Gia Đình');
  assert.equal(safeSlug(analyzed.name), 'quan-ly-chi-tieu-gia-dinh');
});

test('Bug #7: Real buildCustomizePrompt never triggers game interactive_start criterion on a finance app', () => {
  const prompt = buildCustomizePrompt({
    idea: 'Tạo ứng dụng quản lý chi tiêu gia đình đơn giản bằng tiếng Việt, có thêm/sửa/xóa khoản thu chi.',
    templateId: 'domain-finance',
    phase: 1,
    assessment: { depth: { score: 48, issues: ['template_untouched', 'ui_raw_template_leftovers'] } },
    language: 'Vietnamese',
  });
  const plan = buildAcceptancePlan({
    feedback: prompt,
    project: { name: 'Quản Lý Chi Tiêu Gia Đình', idea: 'Ứng dụng theo dõi thu chi' },
    language: 'Vietnamese',
  });
  const ids = (plan.criteria || []).map((c) => c.id);
  assert.ok(!ids.includes('interactive_start'), `Real buildCustomizePrompt must not trigger interactive_start (got: ${ids.join(', ')})`);
});

test('Bug #8: checkAntiTruncateGuard allows intentional starter UI redesigns while protecting backend and non-redesign edits', () => {
  const starterHtml = '<!doctype html><html><body>' + 'x'.repeat(8100) + '</body></html>';
  const customHtml = '<!doctype html><html lang="vi"><body>' + 'y'.repeat(4200) + '</body></html>';
  const blockedNormal = checkAntiTruncateGuard({ path: 'public/index.html', before: starterHtml, after: customHtml, allowTemplateRedesign: false });
  assert.equal(blockedNormal.ok, false);
  const allowedRedesign = checkAntiTruncateGuard({ path: 'public/index.html', before: starterHtml, after: customHtml, allowTemplateRedesign: true });
  assert.equal(allowedRedesign.ok, true);
  const blockedBackend = checkAntiTruncateGuard({ path: 'src/server.js', before: 'x'.repeat(8000), after: 'y'.repeat(3000), allowTemplateRedesign: true });
  assert.equal(blockedBackend.ok, false);
  const blockedEmptyUi = checkAntiTruncateGuard({ path: 'public/index.html', before: starterHtml, after: '<html></html>', allowTemplateRedesign: true });
  assert.equal(blockedEmptyUi.ok, false);
});

test('Bug #9: applyRequestedAppLanguage updates public/index.html lang and starter copy for Vietnamese requests', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lang-apply-test-'));
  try {
    await fs.mkdir(path.join(tmpDir, 'public'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'blueprint.json'), JSON.stringify({ appName: 'Demo', languages: ['en'] }, null, 2), 'utf8');
    await fs.writeFile(path.join(tmpDir, 'docker-compose.yml'), 'services:\n  app:\n    environment:\n      DEFAULT_LANG: "${DEFAULT_LANG:-en}"\n', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'public/app.js'), 'const config = { lang: "en" };\n', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'public/index.html'), `<!doctype html>
<html lang="en">
<head><title>Demo</title></head>
<body>
  <h2>Visual Style (Instant · 0 AI calls)</h2>
  <span data-i18n="nav.list">Records</span>
  <span data-i18n="dashboard.viewAll">View all records</span>
  <span data-i18n="nav.dashboard">Dashboard</span>
</body>
</html>`, 'utf8');

    const detected = await applyRequestedAppLanguage(tmpDir, 'Tạo ứng dụng quản lý chi tiêu gia đình bằng tiếng Việt');
    assert.equal(detected, 'vi');

    const html = await fs.readFile(path.join(tmpDir, 'public/index.html'), 'utf8');
    assert.match(html, /<html lang="vi">/);
    assert.match(html, /Đổi phong cách \(1 cú bấm · 0 lượt AI\)/);
    assert.match(html, /data-i18n="nav\.list">Danh sách<\/span>/);
    assert.match(html, /data-i18n="dashboard\.viewAll">Xem toàn bộ<\/span>/);
    assert.match(html, /data-i18n="nav\.dashboard">Tổng quan<\/span>/);

    const bp = JSON.parse(await fs.readFile(path.join(tmpDir, 'blueprint.json'), 'utf8'));
    assert.equal(bp.languages[0], 'vi');

    const js = await fs.readFile(path.join(tmpDir, 'public/app.js'), 'utf8');
    assert.match(js, /lang:\s*'vi'/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});


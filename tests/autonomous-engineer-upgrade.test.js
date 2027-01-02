import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { runFullPlanVerify } from '../src/agent/verification-orchestrator.js';
import { classifyToolFailurePivot, runNativeToolLoop } from '../src/agent/native-tool-loop.js';
import { runUnifiedAgentTask, TASK_MODES } from '../src/agent/unified-runtime.js';
import { detectMessageLanguage, resolveEffectiveLanguage } from '../src/ai/language.js';

test('Verification honesty: baselineDiff alone NEVER produces fake PASS without real verification checks', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ver-honesty-'));
  try {
    await fs.writeFile(path.join(dir, 'README.md'), '# Empty app\n', 'utf8');
    const res = await runFullPlanVerify(dir, {
      touchedFiles: ['README.md'],
      baselineDiff: { filesChanged: 1 },
      runNode: false,
      runStatic: false,
      runBrowser: false,
    });
    assert.equal(res.ok, false, 'diff alone must never mark verification ok=true');
    assert.equal(res.overallStatus, 'NOT_TESTED', 'must honestly report NOT_TESTED when no real checks passed');
    assert.equal(res.verificationEvidenceIds.length, 0, 'verificationEvidenceIds must exclude diff_ IDs');
    assert.equal(res.verdict.passed, false);

    const emptyDiffRes = await runFullPlanVerify(dir, {
      touchedFiles: [],
      baselineDiff: { filesChanged: 0 },
      runNode: false,
      runStatic: false,
    });
    const diffStage = emptyDiffRes.stages.find((s) => s.name === 'diff');
    assert.equal(diffStage.evidenceId, null, '0 changed files must not mint a diff_ evidence ID');
    assert.equal(diffStage.status, 'NOT_TESTED');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Verification honesty: valid JSON cheap gate passes with real evidence ID and PASS status', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ver-pass-'));
  try {
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'ok-app', version: '1.0.0' }), 'utf8');
    const res = await runFullPlanVerify(dir, {
      touchedFiles: ['package.json'],
      runNode: false,
      runStatic: false,
    });
    assert.equal(res.ok, true);
    assert.equal(res.overallStatus, 'PASS');
    assert.ok(res.verificationEvidenceIds.length >= 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Autonomous adaptive pivot: classifies recoverable failure classes and never bypasses security', () => {
  assert.equal(
    classifyToolFailurePivot([{ ok: false, code: 'SEARCH_REPLACE_FAILED', error: 'Target not found', path: 'src/server.js' }])?.strategy,
    'read_before_patch',
  );
  assert.equal(
    classifyToolFailurePivot([{ ok: false, code: 'AST_IMPORT_CONFLICT', error: 'Duplicate import', path: 'src/server.js' }])?.strategy,
    'fix_ast_syntax',
  );
  assert.equal(
    classifyToolFailurePivot([{ ok: false, code: 'ANTI_TRUNCATE_GUARD', error: 'Shrink blocked', path: 'src/server.js' }])?.strategy,
    'surgical_edit',
  );
  assert.equal(
    classifyToolFailurePivot([{ ok: false, code: 'ENOENT', error: 'file does not exist' }])?.strategy,
    'discover_paths',
  );
  assert.equal(
    classifyToolFailurePivot([{ ok: false, code: 'PERMISSION_DENIED', error: 'forbidden path .env' }]),
    null,
    'security boundaries must never trigger adaptive retry nudges',
  );
});

test('Autonomous adaptive loop: pivots on search_replace mismatch and reports strategyPivots & durationMs', async () => {
  const seenPrompts = [];
  let calls = 0;
  const events = [];
  const res = await runNativeToolLoop({
    ai: {
      async complete({ prompt }) {
        calls += 1;
        seenPrompts.push(String(prompt || ''));
        if (calls === 1) {
          return { toolCalls: [{ name: 'search_replace', args: { path: 'src/app.js', search: 'wrong', replace: 'right' } }], usage: { total_tokens: 120 } };
        }
        if (calls === 2) {
          return { toolCalls: [{ name: 'read_range', args: { path: 'src/app.js', startLine: 1, endLine: 20 } }], usage: { total_tokens: 110 } };
        }
        return { toolCalls: [{ name: 'finish', args: { summary: 'Recovered after reading exact lines.' } }], usage: { total_tokens: 80 } };
      },
    },
    executeTools: async (actions) => actions.map((a) => {
      if (a.tool === 'search_replace') return { tool: a.tool, ok: false, code: 'NO_MATCH', error: 'Target not found', path: a.path };
      return { tool: a.tool, ok: true, content: 'export const ok = true;' };
    }),
    prompt: 'Update src/app.js',
    allowWrite: true,
    onProgress: (e) => events.push(e),
  });
  assert.equal(res.activeStrategy, 'read_before_patch');
  assert.equal(res.strategyPivots.length, 1);
  assert.equal(res.strategyPivots[0].strategy, 'read_before_patch');
  assert.match(seenPrompts[1], /ADAPT STRATEGY \(read_before_patch\)/);
  assert.ok(events.some((e) => e.reason === 'adaptive_strategy_pivot' && e.strategy === 'read_before_patch'));
  assert.equal(res.tokensUsed, 310);
  assert.ok(res.durationMs >= 0);
});

test('Unified Runtime tracks stageDurationsMs and truthful verificationStatus', async () => {
  const run = await runUnifiedAgentTask({
    mode: TASK_MODES.IMPROVE,
    request: 'Add a filter button',
    handlers: {
      understand: async () => ({ ok: true }),
      execute: async () => ({ ok: true, filesChanged: ['public/app.js'] }),
      verify: async () => ({ ok: true, overallStatus: 'PASS', evidenceIds: ['static_123'] }),
      reason: async () => ({ retry: false, status: 'completed' }),
    },
  });
  assert.equal(run.ok, true);
  assert.equal(run.verificationStatus, 'PASS');
  assert.equal(typeof run.stageDurationsMs.CODE_EXECUTION, 'number');
  assert.equal(typeof run.stageDurationsMs.VERIFICATION, 'number');

  const unverified = await runUnifiedAgentTask({
    mode: TASK_MODES.IMPROVE,
    request: 'Update docs',
    handlers: {
      execute: async () => ({ ok: true }),
      reason: async () => ({ retry: false, status: 'completed' }),
    },
  });
  assert.equal(unverified.verificationStatus, 'NOT_TESTED');
});

test('agent-create enables Project Intelligence tools for edit, repair, and continue flows', async () => {
  const src = await fs.readFile(path.resolve('src/agent/agent-create.js'), 'utf8');
  assert.match(src, /includeIntel:\s*isContinue/, 'runAgentCreate must enable intel tools when continuing an existing project');
  assert.match(src, /includeIntel:\s*!compactWriteFirst/, 'runAgentEdit must enable intel tools outside compact write-first mode');
  assert.match(src, /includeIntel:\s*true/, 'runAgentRepair must enable intel tools for root-cause analysis');
});

test('Language parity: detects accentless Vietnamese, mixed-tech prompts, all 14 locales, and falls back on neutral inputs', () => {
  // Accentless Vietnamese even when UI locale is English
  assert.equal(detectMessageLanguage('tao ung dung quan ly chi tieu gia dinh'), 'Vietnamese');
  assert.equal(
    resolveEffectiveLanguage({ message: 'tao ung dung quan ly chi tieu gia dinh', uiLocale: 'en' }),
    'Vietnamese',
  );
  assert.equal(detectMessageLanguage('sua loi nut dang nhap khong bam duoc'), 'Vietnamese');
  assert.equal(detectMessageLanguage('fix button dang nhap khong chay'), 'Vietnamese');
  assert.equal(detectMessageLanguage('xin chao ban'), 'Vietnamese');
  assert.equal(detectMessageLanguage('cam on ban da giup minh'), 'Vietnamese');

  // Neutral inputs fall back to uiLocale
  assert.equal(detectMessageLanguage('ok'), null);
  assert.equal(detectMessageLanguage('12345 ???'), null);
  assert.equal(resolveEffectiveLanguage({ message: 'ok', uiLocale: 'vi' }), 'Vietnamese');
  assert.equal(resolveEffectiveLanguage({ message: '12345', uiLocale: 'id' }), 'Indonesian');

  // No false positives on other supported languages
  const samples = [
    ['Build a family budget tracker app', 'English'],
    ['Tạo ứng dụng quản lý chi tiêu gia đình', 'Vietnamese'],
    ['Buat aplikasi pencatat keuangan keluarga', 'Indonesian'],
    ['Gumawa ng aplikasyon para sa badyet ng pamilya', 'Filipino'],
    ['Crea una aplicación de gastos familiares', 'Spanish'],
    ['Crie um aplicativo de orçamento familiar', 'Portuguese'],
    ['एक पारिवारिक बजट ऐप बनाएं', 'Hindi'],
    ['أنشئ تطبيقاً لإدارة ميزانية الأسرة', 'Arabic'],
    ['Aile bütçesi takip uygulaması oluştur', 'Turkish'],
    ['创建一个家庭预算管理应用', 'Chinese'],
    ['家計簿アプリを作成してください', 'Japanese'],
    ['가계부 앱을 만들어 주세요', 'Korean'],
    ['Créer une application de budget familial', 'French'],
    ['Erstelle eine Haushaltsbuch-App', 'German'],
  ];
  for (const [text, expected] of samples) {
    assert.equal(detectMessageLanguage(text), expected, `Failed for: ${text}`);
  }
});

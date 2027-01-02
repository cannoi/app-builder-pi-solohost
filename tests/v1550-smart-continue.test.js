import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { isPublicQueueProvider, compareModelsForTask } from '../src/ai/hub/model-strength.js';
import { isNonErrorSummaryMessage } from '../src/panel/error-standard.js';
import { requestImprovePatch } from '../src/jobs/improve-ai-cycle.js';

test('v1.55.0 — Recovery Card merges Resume and Auto-fix into one smart Continue button', async () => {
  const appJs = await fs.readFile(path.resolve('public/app.js'), 'utf8');
  const start = appJs.indexOf('function renderRecoveryCard(opts = {})');
  const end = appJs.indexOf('window.pafRenderRecoveryCard = renderRecoveryCard;');
  assert.ok(start > 0 && end > start, 'renderRecoveryCard block must exist');
  const fn = appJs.slice(start, end);

  assert.match(fn, /recoveryCopy\('resume'\)/);
  assert.match(fn, /recoveryCopy\('undo'\)/);
  assert.doesNotMatch(fn, /recoveryCopy\('autoFix'\)/);
  assert.doesNotMatch(fn, /actions\.appendChild\(fixBtn\)/);
  assert.match(fn, /grantRecovery:\s*true/);
  assert.match(fn, /triggerQuickAiRepair\(repairEvidence\)/);
});

test('v1.55.0 — all 14 locale files drop "3 options" wording in recovery.bodySafe', async () => {
  const dir = path.resolve('public/locales');
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json')).sort();
  assert.equal(files.length, 14);
  for (const file of files) {
    const json = JSON.parse(await fs.readFile(path.join(dir, file), 'utf8'));
    assert.ok(json['recovery.bodySafe'], `${file} missing recovery.bodySafe`);
    assert.doesNotMatch(json['recovery.bodySafe'], /\b3 (?:options|cách|opções|opsyon|opsi|个|가지|つ)/i, `${file} still mentions 3 options`);
    assert.ok(json['recovery.autoFix'], `${file} should preserve recovery.autoFix key for compatibility`);
  }
});

test('v1.55.0 — model-strength deprioritizes ai-horde and single-sided severely slow EWMA models', () => {
  assert.equal(isPublicQueueProvider('ai-horde'), true);
  assert.equal(isPublicQueueProvider('gemini'), false);

  const directCold = { conn: { provider: 'gemini' }, model: 'gemini-3-flash-preview', verified: true, score: 50, ewma: null };
  const hordeCold = { conn: { provider: 'ai-horde' }, model: 'Qwen/Qwen4-35B-A3B', verified: true, score: 90, ewma: null };
  assert.ok(compareModelsForTask(directCold, hordeCold, { task: 'AGENT_EDIT', autoTier: 'medium' }) < 0);
  assert.ok(compareModelsForTask(hordeCold, directCold, { task: 'AGENT_EDIT', autoTier: 'medium' }) > 0);

  const slowMeasured = { conn: { provider: 'gemini' }, model: 'gemini-helium', verified: true, score: 90, ewma: { calls: 1, latencyMs: 51000, errorRate: 0.5 } };
  assert.ok(compareModelsForTask(directCold, slowMeasured, { task: 'AGENT_EDIT', autoTier: 'medium' }) < 0);
  assert.ok(compareModelsForTask(slowMeasured, directCold, { task: 'AGENT_EDIT', autoTier: 'medium' }) > 0);
});

test('v1.55.0 — improve-ai-cycle deduplicates repeated need_files requests instead of snowballing prompt size', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'solohost-v1550-'));
  try {
    await fs.writeFile(path.join(tmpDir, 'app.js'), 'export const x = 1;\n'.repeat(250), 'utf8');
    const prompts = [];
    let callIdx = 0;
    const fakeAi = {
      async completeJson({ prompt }) {
        prompts.push(prompt);
        callIdx += 1;
        if (callIdx === 1) {
          return { json: { need_files: ['app.js'] }, text: '' };
        }
        if (callIdx === 2) {
          // Request the exact same file again!
          return { json: { need_files: ['app.js'] }, text: '' };
        }
        return { json: { files: [{ path: 'app.js', content: 'export const x = 2;\n' }], explanation: 'updated' }, text: '' };
      },
    };
    const res = await requestImprovePatch({
      ai: fakeAi,
      SYSTEM: 'SYS',
      patchPrompt: (_p, _s, ctx, fb) => `${fb}\n${ctx}`,
      project: { id: 'p1', name: 'demo' },
      feedback: 'update x',
      contextText: '',
      sourceDir: tmpDir,
      language: 'English',
    });
    assert.equal(res.ok, true);
    const occurrences = (prompts[prompts.length - 1].match(/--- app\.js/g) || []).length;
    assert.equal(occurrences, 1, `app.js should be attached once, got ${occurrences}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('v1.55.0 — error-standard ignores applied-and-verified success summaries and pipeline guards provider pauses', async () => {
  assert.equal(isNonErrorSummaryMessage('Đã áp dụng và kiểm tra đạt.\nLet us check state.'), true);
  assert.equal(isNonErrorSummaryMessage('Applied and verified.'), true);
  assert.equal(isNonErrorSummaryMessage('SyntaxError: Unexpected token'), false);

  const pipeline = await fs.readFile(path.resolve('src/jobs/pipeline.js'), 'utf8');
  assert.match(pipeline, /const isProviderPaused = Boolean\(/);
  assert.match(pipeline, /Provider paused — workspace preserved safely without discarding code\./);
  assert.match(pipeline, /const formatIntentDetail = \(raw = ''\)/);

  const dispatcher = await fs.readFile(path.resolve('src/panel/dispatcher.js'), 'utf8');
  assert.match(dispatcher, /failureIncidents:\s*\[\]/);
  assert.match(dispatcher, /const monitorProviderEvents =/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { verifyBlueprintAgainstSource, verifyClientVaultSecurity } from '../src/runtime/blueprint-verify.js';
import { runBackendQa } from '../src/testing/backend-qa.js';
import { evaluateAcceptanceGate, GATE_OUTCOMES } from '../src/runtime/acceptance-gate.js';
import { classifyProviderError, parseRetryAfterMs } from '../src/ai/hub/errors.js';
import { classifyError, call as aiCall, resetBreakers } from '../src/ai/client.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { PanelEvaluator } from '../src/panel/evaluator.js';
import { packZip, readZip, unpackZip } from '../src/utils/zip.js';

const PM_FIXTURE_DIR = path.resolve('..', '..', 'pm_fixture');

test('1. Blueprint/Source Verification & Backend QA on Password Manager fixture', async (t) => {
  const exists = await fs.stat(PM_FIXTURE_DIR).then(() => true).catch(() => false);
  if (!exists) {
    t.skip('pm_fixture directory not present');
    return;
  }

  const bp = await verifyBlueprintAgainstSource(PM_FIXTURE_DIR);
  assert.equal(bp.actualKind, 'client-vault');
  assert.equal(bp.hasRealApiRoutes, false);
  assert.equal(bp.hasServerDb, false);
  assert.ok(bp.mismatch, 'Expected BLUEPRINT_SOURCE_MISMATCH on pm_fixture');
  assert.equal(bp.mismatch.code, 'BLUEPRINT_SOURCE_MISMATCH');

  const qa = await runBackendQa({ sourceDir: PM_FIXTURE_DIR });
  assert.equal(qa.ok, true);
  assert.equal(qa.status, 'NOT_APPLICABLE');
  assert.equal(qa.skipped, true);
  assert.equal(qa.actualKind, 'client-vault');

  const sec = await verifyClientVaultSecurity(PM_FIXTURE_DIR);
  assert.equal(sec.usesAesGcm, true);
  assert.equal(sec.usesPbkdf2, true);
  assert.equal(sec.hasIndexedDbErrorHandling, true);
  assert.ok(Array.isArray(sec.findings));
});

test('2. Acceptance Gate distinguishes HTTP_VERIFIED vs UI_VERIFIED (NOT_TESTED != PASS)', () => {
  const staticProfile = {
    runtime_id: 'static-web',
    preview_supported: true,
    support_status: 'FULLY_SUPPORTED',
    database_requirements: [],
    preview_capabilities: { api: false },
  };

  const gateHttpOnly = evaluateAcceptanceGate({
    SOURCE_VALIDATED: { status: 'PASS' },
    RUNTIME_PASSED: { status: 'PASS' },
    HTTP_VERIFIED: { status: 'PASS' },
    UI_VERIFIED: { status: 'NOT_TESTED' },
    SECURITY_VERIFIED: { status: 'PASS' },
  }, staticProfile);

  assert.equal(gateHttpOnly.http_verified, true);
  assert.equal(gateHttpOnly.ui_verified, false);
  assert.equal(gateHttpOnly.preview_verified, false);
  assert.equal(gateHttpOnly.outcome, GATE_OUTCOMES.NOT_VERIFIED);
  assert.ok(gateHttpOnly.mandatory_not_tested.includes('UI_VERIFIED'));
  assert.equal(gateHttpOnly.stages.DATABASE_VERIFIED.mandatory, false);

  const gateFull = evaluateAcceptanceGate({
    SOURCE_VALIDATED: { status: 'PASS' },
    RUNTIME_PASSED: { status: 'PASS' },
    HTTP_VERIFIED: { status: 'PASS' },
    UI_VERIFIED: { status: 'PASS' },
    SECURITY_VERIFIED: { status: 'PASS' },
  }, staticProfile);

  assert.equal(gateFull.http_verified, true);
  assert.equal(gateFull.ui_verified, true);
  assert.equal(gateFull.preview_verified, true);
  assert.equal(gateFull.outcome, GATE_OUTCOMES.VERIFIED);
});

test('3. Standardized 9-class AI Error Classification & Retry-After parsing', () => {
  assert.equal(classifyError(Object.assign(new Error('No active API key'), { code: 'AI_NO_KEY' })), 'AI_NO_KEY');
  assert.equal(classifyError(Object.assign(new Error('Unauthorized'), { status: 401 })), 'AI_AUTH');
  assert.equal(classifyError(Object.assign(new Error('Forbidden'), { status: 403 })), 'AI_AUTH');
  assert.equal(classifyError(Object.assign(new Error('Insufficient Balance'), { status: 402 })), 'AI_QUOTA');
  assert.equal(classifyError(Object.assign(new Error('RESOURCE_EXHAUSTED: quota exceeded'), { status: 429 })), 'AI_QUOTA');
  assert.equal(classifyError(Object.assign(new Error('Too Many Requests'), { status: 429 })), 'AI_RATE_LIMIT');
  assert.equal(classifyError(Object.assign(new Error('Model not found'), { status: 404 })), 'AI_MODEL_UNAVAILABLE');
  assert.equal(classifyError(Object.assign(new Error('Service Unavailable'), { status: 503 })), 'AI_UNAVAILABLE');
  assert.equal(classifyError(Object.assign(new Error('Request timed out'), { name: 'TimeoutError' })), 'AI_TIMEOUT');
  assert.equal(classifyError(new Error('Could not parse malformed JSON')), 'AI_FORMAT');
  assert.equal(classifyError(Object.assign(new Error('Aborted'), { code: 'AI_CANCELLED' })), 'AI_CANCELLED');

  const rateErr = Object.assign(new Error('Too many requests'), {
    status: 429,
    headers: { 'retry-after': '4' },
  });
  assert.equal(parseRetryAfterMs(rateErr), 4000);
  const cls = classifyProviderError(rateErr, 429);
  assert.equal(cls.code, 'RATE_LIMITED');
  assert.equal(cls.retryAfterMs, 4000);

  const quotaCls = classifyProviderError(new Error('HTTP 402 Insufficient Balance'), 402);
  assert.equal(quotaCls.code, 'QUOTA_EXHAUSTED');
});

test('4. AIProviderHub AUTO mode rotates across providers even when preferredModels is set', async () => {
  resetBreakers();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aihub-rot-'));
  const store = new Map();
  const mockDb = { setting: (k, d) => store.get(k) ?? d, setSetting: (k, v) => store.set(k, v) };
  const hub = new AIProviderHub({ cfg: { dataDir: tmpDir, ai: {} }, db: mockDb, log: { info() {}, warn() {}, error() {} } });
  const gemRef = 'conn-gem';
  const dsRef = 'conn-ds';
  hub.vault.set(gemRef, 'AIza-test-key-1234');
  hub.vault.set(dsRef, 'sk-ds-test-key-1234');
  hub.save({
    mode: 'SELECTED',
    preferredModels: ['gemini:gemini-2.5-flash'],
    connections: [
      {
        id: 'conn-gem',
        provider: 'gemini',
        credentialRef: gemRef,
        status: 'VERIFIED',
        models: [{ id: 'gemini-2.5-flash', verified: true, available: true }],
      },
      {
        id: 'conn-ds',
        provider: 'deepseek',
        credentialRef: dsRef,
        status: 'VERIFIED',
        models: [{ id: 'deepseek-chat', verified: true, available: true }],
      },
    ],
  });

  const calls = [];
  hub.adapter = (conn) => ({
    complete: async ({ model }) => {
      calls.push(`${conn.provider}:${model}`);
      if (conn.provider === 'gemini') {
        throw Object.assign(new Error('HTTP 429 RESOURCE_EXHAUSTED quota exceeded'), { status: 429 });
      }
      return { text: 'OK from DeepSeek', provider: 'deepseek', model, tokens: 12 };
    },
  });

  const res = await hub.execute({ task: 'USER_CHAT', prompt: 'Hello' });
  assert.equal(res.provider, 'deepseek');
  assert.equal(res.text, 'OK from DeepSeek');
  assert.equal(res.fallbackFrom, 'gemini/gemini-2.5-flash');
  assert.deepEqual(calls, ['gemini:gemini-2.5-flash', 'deepseek:deepseek-chat']);

  // Verify client.js breaker isolation across cooldownProviders
  let failCount = 0;
  const mockClient = {
    complete: async ({ cooldownProviders }) => {
      failCount += 1;
      if (!cooldownProviders?.length) {
        throw Object.assign(new Error('HTTP 402 Insufficient Balance'), { status: 402, provider: 'deepseek' });
      }
      return { text: 'Recovered with openai', provider: 'openai', model: 'gpt-4o' };
    },
  };
  await assert.rejects(() => aiCall(mockClient, { task: 'CODE', prompt: 'x' }), { code: 'AI_QUOTA' });
  const okAfterCooldown = await aiCall(mockClient, { task: 'CODE', prompt: 'x', cooldownProviders: ['deepseek'] });
  assert.equal(okAfterCooldown.provider, 'openai');
  assert.ok(failCount >= 2);

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test('5. PanelEvaluator returns provider_paused with 0 AI calls on fatal AI quota/auth errors', async () => {
  let aiEvalCalls = 0;
  const evaluator = new PanelEvaluator({
    aiComplete: async () => {
      aiEvalCalls += 1;
      return { text: '{}' };
    },
  });

  const evalRes = await evaluator.evaluate({
    mission: { id: 'm1', language: 'Vietnamese' },
    task: { id: 't1', title: 'Build UI', spec: { goal: 'Build UI' } },
    result: {
      ok: false,
      errors: [{
        code: 'AI_QUOTA',
        message: 'All configured AI providers are paused because quota is exhausted.',
        providerFailures: [{ provider: 'gemini', code: 'QUOTA_EXHAUSTED' }],
      }],
    },
  });

  assert.equal(evalRes.resolved, true);
  assert.equal(evalRes.decision, 'provider_paused');
  assert.equal(evalRes.code, 'AI_QUOTA');
  assert.equal(aiEvalCalls, 0);
});

test('6. ZIP Security Hardening blocks zip bombs, traversal, and symlinks', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zip-sec-'));

  // 1) Compression ratio / zip-bomb guard
  const compressible = Buffer.alloc(1024 * 1024, 0x41); // 1 MB of 'A' compresses to ~1 KB (>100:1 ratio)
  const bombBuf = await packZip([{ name: 'bomb.txt', data: compressible }]);
  assert.throws(() => unpackZip(bombBuf), { code: 'ZIP_BOMB_LIMIT_EXCEEDED' });

  // 2) Entry count guard
  const manyEntries = Array.from({ length: 12 }, (_, i) => ({ name: `f${i}.txt`, data: Buffer.from('x') }));
  const manyBuf = await packZip(manyEntries);
  assert.throws(() => unpackZip(manyBuf, { maxEntries: 5 }), { code: 'ZIP_BOMB_LIMIT_EXCEEDED' });

  // 3) Traversal skipped & symlink blocked
  const travBuf = await packZip([
    { name: '../evil.txt', data: Buffer.from('bad') },
    { name: 'safe/ok.txt', data: Buffer.from('good') },
  ]);
  const outDir = path.join(dir, 'extract');
  const extracted = await readZip(travBuf, outDir);
  assert.deepEqual(extracted, ['safe/ok.txt']);

  const symDir = path.join(dir, 'sym-out');
  await fs.mkdir(symDir, { recursive: true });
  await fs.symlink(dir, path.join(symDir, 'safe'));
  await assert.rejects(() => readZip(travBuf, symDir), { code: 'ZIP_SYMLINK_FORBIDDEN' });

  await fs.rm(dir, { recursive: true, force: true });
});

test('7. Runtime orchestrator detects static-web vs nodejs-express profiles accurately', async (t) => {
  let detectAppProfile;
  try {
    ({ detectAppProfile } = await import('../src/runtime/runtime-orchestrator.js'));
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND') {
      t.skip(`Missing external dependency in sandbox: ${err.message}`);
      return;
    }
    throw err;
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prof-'));
  const staticDir = path.join(dir, 'static');
  await fs.mkdir(staticDir, { recursive: true });
  await fs.writeFile(path.join(staticDir, 'index.html'), '<!doctype html><html><body>Static</body></html>');
  const profStatic = await detectAppProfile(staticDir);
  assert.equal(profStatic.runtimeProfile.runtime_id, 'static-web');
  assert.equal(profStatic.runtimeProfile.preview_supported, true);

  const nodeDir = path.join(dir, 'node');
  await fs.mkdir(nodeDir, { recursive: true });
  await fs.writeFile(path.join(nodeDir, 'package.json'), JSON.stringify({
    name: 'api-app',
    scripts: { start: 'node server.js' },
    dependencies: { express: '^4.19.2' },
  }));
  await fs.writeFile(path.join(nodeDir, 'server.js'), 'import express from "express";');
  const profNode = await detectAppProfile(nodeDir);
  assert.equal(profNode.runtimeProfile.runtime_id, 'nodejs');
  assert.equal(profNode.runtimeProfile.preview_supported, true);

  await fs.rm(dir, { recursive: true, force: true });
});

test('8. Hang-1 regression: wrapped AI quota/rate-limit errors are not retried as 15s transient loops', async () => {
  const { classifyFailure } = await import('../src/panel/failure-class.js');
  const wrapped = {
    summary: 'AI quota/rate limit was reached. mistral/codestral-2508: The provider is temporarily rate-limited. | mistral/mistral-small-latest: The provider is temporarily rate-limited. Builder will try another verified model when available.',
    errors: [{
      code: 'MONITORED_BUILDER_ERROR',
      message: 'AI quota/rate limit was reached. mistral/codestral-2508: The provider is temporarily rate-limited.',
    }],
  };
  assert.equal(classifyFailure(wrapped).kind, 'code');

  let evalCalls = 0;
  const ev = new PanelEvaluator({ aiComplete: async () => { evalCalls += 1; return { text: '{}' }; } });
  const res = await ev.evaluate({
    mission: { id: 'm-hang1', language: 'Vietnamese' },
    task: { id: 't1', title: 'Update test.js', spec: { goal: 'Update test.js' } },
    result: { ok: false, ...wrapped },
  });
  assert.equal(res.decision, 'provider_paused');
  assert.equal(evalCalls, 0);
});

test('9. Hang-2 & Full-Auto regression: dispatcher.js prevents evidence_refreshed/dedup tight loop and skips ask_user in Full-Auto', async () => {
  const src = await fs.readFile(path.resolve('src/panel/dispatcher.js'), 'utf8');
  assert.match(src, /this\.store\.updateMission\(missionId, \{ brief: \{ \.\.\.\(m\.brief \|\| \{\}\), sourceHash: stats\.sourceHash \} \}\)/);
  assert.match(src, /\['queued', 'running'\]\.includes\(priorJob\.status\)/);
  assert.match(src, /loop_guard_paused/);
  assert.match(src, /isFullAutoLoop/);
  assert.match(src, /FULL_AUTO_MAX_EFFORT/);
});

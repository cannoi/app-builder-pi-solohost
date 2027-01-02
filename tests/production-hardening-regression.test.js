import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { evaluateAcceptanceGate } from '../src/runtime/acceptance-gate.js';
import { detectBackendApiSignals, shouldRunBackendQa } from '../src/runtime/backend-signals.js';
import { classifyProviderError } from '../src/ai/hub/errors.js';
import { classifyError, call as callAiClient } from '../src/ai/client.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';

function memDb() {
  const map = new Map();
  return { setting(k, fallback = null) { return map.has(k) ? map.get(k) : fallback; }, setSetting(k, v) { map.set(k, v); } };
}

test('P0: optional API failure remains non-mandatory for frontend-only preview', () => {
  const profile = { runtime_id: 'static-web', preview_supported: true, support_status: 'FULLY_SUPPORTED' };
  const evidence = {
    SOURCE_VALIDATED: { status: 'PASS' },
    RUNTIME_PASSED: { status: 'PASS' },
    HTTP_VERIFIED: { status: 'PASS' },
    UI_VERIFIED: { status: 'PASS' },
    SECURITY_VERIFIED: { status: 'PASS' },
    API_VERIFIED: { status: 'FAIL', summary: 'No API contract exists' },
  };
  const gate = evaluateAcceptanceGate(evidence, profile);
  assert.notEqual(gate.outcome, 'FAILED');
  assert.equal(gate.stages.API_VERIFIED.mandatory, false);
  assert.ok(gate.partial_stages.includes('API_VERIFIED'));
});

test('P0: blueprint metadata does not count as executable API evidence', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-blueprint-signal-'));
  try {
    await fs.mkdir(path.join(dir, 'metadata'), { recursive: true });
    await fs.writeFile(path.join(dir, 'metadata/blueprint.json'), JSON.stringify({ entities: ['tasks'], endpoints: ['/api/tasks'] }));
    await fs.writeFile(path.join(dir, 'server.js'), "app.get('/health', (req, res) => res.json({ status: 'ok' }));\n");
    const signals = await detectBackendApiSignals(dir);
    assert.equal(signals.hasBlueprint, true);
    assert.equal(signals.hasApiRoutes, false);
    assert.equal(signals.hasCrudRoutes, false);
    assert.equal(shouldRunBackendQa({ acceptancePlan: { blueprint: { entities: ['tasks'], endpoints: ['/api/tasks'] } }, signals, profile: { runtime_id: 'nodejs' } }), false);
    assert.equal(shouldRunBackendQa({ acceptancePlan: { requireBackendQa: true }, signals }), true);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('P0: quota exhaustion is distinct from temporary 429 rate limiting', () => {
  const quota = Object.assign(new Error('HTTP 429 quota exceeded: resource exhausted'), { status: 429 });
  const rate = Object.assign(new Error('HTTP 429 too many requests, retry after 30 seconds'), { status: 429 });
  assert.equal(classifyProviderError(quota).code, 'QUOTA_EXHAUSTED');
  assert.equal(classifyProviderError(rate).code, 'RATE_LIMITED');
  assert.equal(classifyError(quota), 'AI_QUOTA');
  assert.equal(classifyError(rate), 'AI_RATE_LIMIT');
});

test('P0: AI client does not replay the same request after the provider hub reports exhausted rate limits', async () => {
  let calls = 0;
  const ai = { complete: async () => { calls += 1; throw Object.assign(new Error('HTTP 429 rate limit'), { code: 'AI_RATE_LIMIT', status: 429 }); } };
  await assert.rejects(() => callAiClient(ai, { task: 'CODING', prompt: 'same request' }), (err) => err.code === 'AI_RATE_LIMIT');
  assert.equal(calls, 1);
});

test('P0: Provider Hub honors cooldown exclusions and returns structured quota failures', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-quota-hub-'));
  try {
    const cfg = { dataDir: dir, ai: { geminiKey: '', deepseekKey: '' } };
    const hub = new AIProviderHub({ cfg, db: memDb(), log: { info() {}, warn() {}, error() {} } });
    hub.upsertConnection({ id: 'gemini-main', provider: 'gemini', apiKey: 'AIzaTestKey12345678901234567890', models: [{ id: 'gemini-test', verified: true }] });
    hub.upsertConnection({ id: 'deepseek-main', provider: 'deepseek', apiKey: 'sk-test-12345678901234567890', models: [{ id: 'deepseek-test', verified: true }] });
    const filtered = hub.candidates('CODING', '', { cooldownProviders: ['deepseek'] });
    assert.ok(filtered.length > 0);
    assert.ok(filtered.every((x) => x.conn.provider !== 'deepseek'));

    hub.adapter = (conn) => ({ complete: async () => {
      throw Object.assign(new Error('HTTP 429 quota exceeded'), { status: 429, classify: { code: 'RATE_LIMITED', user: 'generic 429' } });
    } });
    await assert.rejects(
      hub.execute({ task: 'CODING', prompt: 'test', cooldownProviders: [] }),
      (err) => {
        assert.equal(err.code, 'AI_QUOTA');
        assert.ok(Array.isArray(err.providerFailures));
        assert.ok(err.providerFailures.length >= 1);
        assert.ok(err.providerFailures.every((x) => x.provider && x.connectionId && x.model));
        return true;
      },
    );
    const quotaRows = hub.state().connections.filter((c) => c.quotaCooldownUntil > Date.now());
    assert.ok(quotaRows.length >= 1);
    let postCooldownCalls = 0;
    hub.adapter = () => ({ complete: async () => { postCooldownCalls += 1; return { text: 'should not run' }; } });
    await assert.rejects(hub.execute({ task: 'CODING', prompt: 'resume too early' }), (err) => err.code === 'AI_QUOTA');
    assert.equal(postCooldownCalls, 0);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

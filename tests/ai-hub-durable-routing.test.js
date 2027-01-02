import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyProviderError } from '../src/ai/hub/errors.js';
import { AIProviderHub, diversifyLadderByConnection, sameFamilyFirstLadder } from '../src/ai/hub/hub.js';

function makeTempHub() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-durable-hub-'));
  const settings = new Map();
  const db = {
    setting(k, fb = null) { return settings.has(k) ? settings.get(k) : fb; },
    setSetting(k, v) { settings.set(k, v); },
    all() { return []; },
  };
  const cfg = { dataDir: dir, ai: {} };
  const hub = new AIProviderHub({ cfg, db, log: { info() {}, warn() {}, error() {}, debug() {} } });
  return { hub, dir, settings };
}

test('classifyProviderError distinguishes OpenRouter management/provisioning keys', () => {
  const cls = classifyProviderError(
    '{"error":{"message":"Management key does not have permission for this request","code":403}}',
    403,
  );
  assert.equal(cls.code, 'PERMISSION_DENIED');
  assert.equal(cls.subCode, 'MANAGEMENT_KEY');
  assert.equal(cls.accountWide, true);
  assert.match(cls.user, /Management\/Provisioning key/i);
});

test('classifyProviderError distinguishes billing payment card verification 403', () => {
  const cls = classifyProviderError(
    '{"error":{"message":"Free-tier access requires a verified payment card. Add one on the Billing page"}}',
    403,
  );
  assert.equal(cls.code, 'PERMISSION_DENIED');
  assert.equal(cls.subCode, 'BILLING_VERIFICATION_REQUIRED');
  assert.equal(cls.accountWide, true);
  assert.match(cls.user, /verified payment card/i);
});

test('classifyProviderError marks HTTP 410 deprecated models as MODEL_OR_ENDPOINT_UNAVAILABLE', () => {
  const cls = classifyProviderError(
    '{"errors":[{"message":"AiError: Model has been deprecated: @cf/meta/infire-llama-3.1-8b-instruct"}]}',
    410,
  );
  assert.equal(cls.code, 'MODEL_OR_ENDPOINT_UNAVAILABLE');
  assert.match(cls.user, /deprecated/i);
});

test('diversifyLadderByConnection and sameFamilyFirstLadder pick distinct providers before repeats', () => {
  const picks = [
    { conn: { id: 'or-1', provider: 'openrouter' }, model: 'a', family: 'gpt' },
    { conn: { id: 'or-1', provider: 'openrouter' }, model: 'b', family: 'gpt' },
    { conn: { id: 'or-1', provider: 'openrouter' }, model: 'c', family: 'claude' },
    { conn: { id: 'cerebras-1', provider: 'cerebras' }, model: 'qwen-3.8-27b', family: 'qwen' },
    { conn: { id: 'groq-1', provider: 'groq' }, model: 'qwen/qwen3.8-27b', family: 'qwen' },
    { conn: { id: 'gemini-1', provider: 'gemini' }, model: 'gemini-2.5-flash', family: 'gemini' },
  ];
  const diverse = diversifyLadderByConnection(picks, 4);
  assert.deepEqual(
    diverse.map((p) => p.conn.id),
    ['or-1', 'cerebras-1', 'groq-1', 'gemini-1'],
  );
  const sf = sameFamilyFirstLadder(picks, 4);
  assert.equal(new Set(sf.map((p) => p.conn.id)).size, 4);
});

test('execute() immediately skips a management-key connection and succeeds on next healthy provider', async () => {
  const { hub, dir } = makeTempHub();
  try {
    hub.vault.set('or-cred', 'sk-or-test-mgmt');
    hub.vault.set('cb-cred', 'csk-test-ok');
    hub.save({
      mode: 'AUTO',
      routingMode: 'AUTO',
      freeOnly: false,
      allowPaidFallback: true,
      allowCrossProvider: true,
      lockPreferredModel: false,
      preferredProvider: '',
      preferredModel: '',
      preferredModels: [],
      connections: [
        {
          id: 'or-mgmt',
          provider: 'openrouter',
          credentialRef: 'or-cred',
          status: 'CONNECTED',
          healthState: 'CONNECTED',
          models: [
            { id: 'openai/gpt-4o', available: true, verified: true, isFree: false },
            { id: 'anthropic/claude-sonnet-4', available: true, verified: true, isFree: false },
            { id: 'google/gemini-2.5-flash', available: true, verified: true, isFree: false },
          ],
        },
        {
          id: 'cb-ok',
          provider: 'cerebras',
          credentialRef: 'cb-cred',
          status: 'CONNECTED',
          healthState: 'CONNECTED',
          models: [
            { id: 'qwen-3.8-27b', available: true, verified: true },
          ],
        },
      ],
    });

    const called = [];
    hub.adapter = (conn) => ({
      async complete({ model }) {
        called.push(`${conn.id}:${model}`);
        if (conn.id === 'or-mgmt') {
          const msg = '{"error":{"message":"Management key does not have permission for this request","code":403}}';
          const err = new Error(`OpenRouter HTTP 403: ${msg}`);
          err.status = 403;
          err.classify = classifyProviderError(msg, 403);
          throw err;
        }
        return { text: 'OK', provider: conn.provider, model, tokens: 5, durationMs: 10 };
      },
    });

    const res = await hub.execute({ task: 'PANEL_PLANNING', prompt: 'Build app' });
    assert.equal(res.text, 'OK');
    assert.equal(res.provider, 'cerebras');
    const orCalls = called.filter((c) => c.startsWith('or-mgmt:'));
    assert.equal(orCalls.length, 1, `Should stop after 1 management-key failure, got ${orCalls.join(', ')}`);

    const orState = hub.state().connections.find((c) => c.id === 'or-mgmt');
    assert.equal(orState.status, 'INVALID');
    assert.equal(orState.healthState, 'AUTH_ERROR');
    assert.match(orState.lastError, /Management\/Provisioning key/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('markModelVerified clears stale QUOTA_EXCEEDED / UNAVAILABLE / revoked / lastErrorCode state', () => {
  const { hub, dir } = makeTempHub();
  try {
    hub.vault.set('gm-cred', 'AIzaTestFakeKey123456789');
    hub.save({
      routingMode: 'AUTO',
      connections: [
        {
          id: 'gm-1',
          provider: 'gemini',
          credentialRef: 'gm-cred',
          status: 'ERROR',
          healthState: 'QUOTA_EXCEEDED',
          lastError: 'Old quota error',
          lastErrorCode: 'QUOTA_EXHAUSTED',
          quotaCooldownUntil: Date.now() + 600_000,
          revoked: true,
          models: [{ id: 'gemini-flash-lite-latest', available: false, verified: false, quotaCooldownUntil: Date.now() + 600_000 }],
        },
      ],
    });
    hub.markModelVerified('gm-1', 'gemini-flash-lite-latest');
    const conn = hub.state().connections[0];
    assert.equal(conn.status, 'VERIFIED');
    assert.equal(conn.healthState, 'HEALTHY');
    assert.equal(conn.lastError, null);
    assert.equal(conn.lastErrorCode, '');
    assert.equal(conn.revoked, undefined);
    assert.equal(conn.quotaCooldownUntil, undefined);
    assert.equal(conn.models[0].verified, true);
    assert.equal(conn.models[0].available, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('testConnection rejects OpenRouter provisioning key immediately via /api/v1/key', async () => {
  const { hub, dir } = makeTempHub();
  const origFetch = globalThis.fetch;
  let chatCalled = false;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes('/api/v1/key')) {
      return new Response(JSON.stringify({ data: { is_provisioning_key: true, is_free_tier: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (s.includes('/chat/completions')) {
      chatCalled = true;
    }
    return new Response('{}', { status: 500 });
  };
  try {
    await assert.rejects(
      () => hub.testConnection({ provider: 'openrouter', apiKey: 'sk-or-test-mgmt-0000' }),
      (err) => err?.classify?.subCode === 'MANAGEMENT_KEY' && /Management\/Provisioning key/i.test(err.message),
    );
    assert.equal(chatCalled, false);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('all 14 international locale JSON files exist and parse cleanly', () => {
  const localesDir = path.resolve('public/locales');
  const expected = ['ar', 'de', 'en', 'es', 'fil', 'fr', 'hi', 'id', 'ja', 'ko', 'pt-BR', 'tr', 'vi', 'zh'];
  for (const code of expected) {
    const fp = path.join(localesDir, `${code}.json`);
    assert.ok(fs.existsSync(fp), `Missing locale file: ${code}.json`);
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
    assert.ok(parsed && typeof parsed === 'object' && Object.keys(parsed).length > 50, `Locale ${code}.json looks incomplete`);
  }
});

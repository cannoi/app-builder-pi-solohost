import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { runVerifiedRepairLoop } from '../src/engineering/orchestrator/repair-loop.js';
import { GeminiProvider, sanitizeGeminiSchema } from '../src/ai/providers/gemini.js';
import { DeepSeekProvider } from '../src/ai/providers/deepseek.js';
import { OpenAICompatProvider } from '../src/ai/hub/openai-compat.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { modelSupportsTools } from '../src/ai/hub/registry.js';
import { isPreFirstByteRetryable } from '../src/ai/streaming/contracts.js';
import { call as clientCall, resetBreakers } from '../src/ai/client.js';

function makeTempHub() {
  const store = new Map();
  const db = {
    setting(k, def = null) { return store.has(k) ? structuredClone(store.get(k)) : def; },
    setSetting(k, v) { store.set(k, structuredClone(v)); },
    all() { return []; },
  };
  const dir = path.join(os.tmpdir(), `paf-audit-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db, log: { info() {}, warn() {}, error() {} } });
  return { hub, dir };
}

test('1. runVerifiedRepairLoop executes validation and rolls back on regression when appliedByAgent is true', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-repair-agent-'));
  try {
    let validCalls = 0;
    let restoredCheckpoint = null;
    const reports = [
      // initial: 1 blocking FAIL
      { status: 'FAIL', steps: [{ id: 'syntax', status: 'FAIL', evidence: { summary: 'Syntax error' } }] },
      // after attempt 1: introduces a new failing step -> regression triggers rollback!
      { status: 'FAIL', steps: [{ id: 'syntax', status: 'FAIL' }, { id: 'runtime', status: 'FAIL' }] },
      // after attempt 2: PASS
      { status: 'PASS', steps: [{ id: 'syntax', status: 'PASS' }] },
    ];
    let aiAttemptCount = 0;
    const res = await runVerifiedRepairLoop({
      sourceDir: dir,
      validate: async () => reports[Math.min(validCalls++, reports.length - 1)],
      aiRepair: async () => {
        aiAttemptCount += 1;
        return { files: [], appliedByAgent: true, changedFiles: ['server.js'], checkpointId: `snap-${aiAttemptCount}` };
      },
      applyFiles: async () => {
        throw new Error('applyFiles must not be called when appliedByAgent is true');
      },
      restore: async (id) => {
        restoredCheckpoint = id;
      },
      budget: { deterministic: 0, ai: 2 },
    });

    assert.equal(aiAttemptCount, 2);
    assert.equal(restoredCheckpoint, 'snap-1');
    assert.equal(res.rolledBack, 1);
    assert.equal(res.ok, true);
    assert.equal(res.history[1].status, 'ROLLED_BACK');
    assert.deepEqual(res.history[1].files, ['server.js']);
    assert.equal(res.history[2].status, 'PASS');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('2. Gemini sanitizeGeminiSchema strips OpenAPI-unsupported keywords & normalizes nullable types, and preserves HTTP status/headers', async () => {
  const cleaned = sanitizeGeminiSchema({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    properties: {
      limit: { type: ['integer', 'null'], default: 10 },
      mode: { const: 'fast' },
    },
  });
  assert.equal(cleaned.$schema, undefined);
  assert.equal(cleaned.additionalProperties, undefined);
  assert.equal(cleaned.properties.limit.type, 'integer');
  assert.equal(cleaned.properties.limit.nullable, true);
  assert.equal(cleaned.properties.limit.default, undefined);
  assert.deepEqual(cleaned.properties.mode, { enum: ['fast'] });

  assert.equal(modelSupportsTools('gemini-flash-latest', { provider: 'gemini' }), true);
  assert.equal(modelSupportsTools('gemini-pro-latest', { provider: 'gemini' }), true);

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('{"error":{"message":"rate limit"}}', {
      status: 429,
      headers: { 'retry-after': '12', 'x-ratelimit-remaining-requests': '0' },
    });
    const gem = new GeminiProvider({ apiKey: 'test-gemini-key', model: 'gemini-2.5-flash' });
    await assert.rejects(
      () => gem.request('gemini-2.5-flash', { prompt: 'hi' }),
      (err) => err.status === 429 && err.headers?.get?.('retry-after') === '12' && err.classify?.code === 'RATE_LIMITED' && err.retryAfterMs === 12000,
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('3. DeepSeek preserves status/headers and marks truncated tool_calls with __parseError + __truncated instead of silent {}', async () => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({
      choices: [{
        finish_reason: 'length',
        message: {
          content: '',
          tool_calls: [{ function: { name: 'write_file', arguments: '{"path":"index.js","content":"unterminated' } }],
        },
      }],
      usage: { total_tokens: 100 },
    }), { status: 200, headers: { 'x-ratelimit-remaining-requests': '9' } });

    const ds = new DeepSeekProvider({ apiKey: 'test-ds-key', model: 'deepseek-chat' });
    const res = await ds.complete({ prompt: 'write index.js', maxTokens: 4096, tools: [{ name: 'write_file', parameters: { type: 'object', properties: {} } }] });
    assert.equal(res.toolCalls.length, 1);
    assert.equal(res.toolCalls[0].args.__parseError, true);
    assert.equal(res.toolCalls[0].args.__truncated, true);
    assert.equal(res.rateLimits?.remainingRequests, 9);

    globalThis.fetch = async () => new Response('quota hit', { status: 402, headers: { 'retry-after': '30' } });
    await assert.rejects(
      () => ds.complete({ prompt: 'hi' }),
      (err) => err.status === 402 && err.classify?.code === 'QUOTA_EXHAUSTED',
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('4. OpenAICompatProvider does not leak raw reasoning_content into final text when content and toolCalls are empty', async () => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({
      choices: [{
        finish_reason: 'length',
        message: {
          content: '',
          reasoning_content: 'Internal private chain of thought that should never be treated as code JSON...',
        },
      }],
    }), { status: 200 });
    const p = new OpenAICompatProvider({ id: 'openrouter', name: 'OpenRouter', apiKey: 'sk-test', baseUrl: 'https://example.test/v1' });
    await assert.rejects(
      () => p.complete({ prompt: 'generate code', model: 'r1-model' }),
      (err) => /empty output/i.test(err.message) && err.finishReason === 'length' && /Internal private chain/.test(err.reasoning || ''),
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('5. hub.stream() enforces lockPreferredModel, retries 402 pre-first-byte only when unlocked, updates _lastRouteSelection, and records rate metrics', async () => {
  assert.equal(isPreFirstByteRetryable(Object.assign(new Error('credits exhausted'), { status: 402 })), true);

  const { hub, dir } = makeTempHub();
  try {
    hub.upsertConnection({
      id: 'c-primary',
      provider: 'groq',
      apiKey: 'gsk-test-1',
      status: 'VERIFIED',
      models: [{ id: 'llama-3.3-70b-versatile', verified: true }],
    });
    hub.upsertConnection({
      id: 'c-backup',
      provider: 'openrouter',
      apiKey: 'sk-or-test-2',
      status: 'VERIFIED',
      models: [{ id: 'qwen/qwen3-coder:free', verified: true, isFree: true }],
    });
    hub.setRouting({
      preferredProvider: 'groq',
      preferredModel: 'groq:llama-3.3-70b-versatile',
      preferredModels: ['groq:llama-3.3-70b-versatile'],
      lockPreferredModel: true,
    });

    const attempted = [];
    hub.adapter = (conn) => ({
      async *stream({ model }) {
        attempted.push(`${conn.provider}:${model}`);
        throw Object.assign(new Error('rate limited'), { status: 429 });
      },
    });
    await assert.rejects(async () => {
      for await (const _c of hub.stream({ prompt: 'hello' })) { /* noop */ }
    });
    assert.deepEqual(attempted, ['groq:llama-3.3-70b-versatile']);

    // Clear cooldown on c-primary? Actually unlock + verify pre-first-byte 402 failover updates _lastRouteSelection to winner!
    hub.setRouting({ lockPreferredModel: false, preferredModel: '', preferredModels: [], preferredProvider: '' });
    const unlockedHub = Object.create(AIProviderHub.prototype);
    unlockedHub.rateTracker = hub.rateTracker;
    unlockedHub.pacer = { waitTurn: async () => {}, noteSuccessCalled: 0, noteSuccess() { this.noteSuccessCalled += 1; } };
    unlockedHub.candidates = () => [
      { conn: { id: 'c1', provider: 'groq', models: [{ id: 'm1' }] }, model: 'm1', selectedReason: 'first' },
      { conn: { id: 'c2', provider: 'openrouter', models: [{ id: 'm2:free', isFree: true }] }, model: 'm2:free', selectedReason: 'fallback' },
    ];
    unlockedHub.adapter = (conn) => conn.id === 'c1'
      ? { async *stream() { throw Object.assign(new Error('credit limit reached'), { status: 402 }); } }
      : { async *stream() { yield { type: 'text', delta: 'ok from m2' }; } };

    const chunks = [];
    for await (const c of unlockedHub.stream({ prompt: 'hi', modelRef: 'Auto' })) chunks.push(c);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].modelRef.model, 'm2:free');
    assert.equal(unlockedHub.lastRouteSelection().model, 'm2:free');
    assert.equal(unlockedHub.pacer.noteSuccessCalled, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('6. client.js preserves explicitModel & modelRef on transient retry and resolves accountId URL templates in Hub', async () => {
  resetBreakers();
  const seenCalls = [];
  const fakeAi = {
    async complete(opts) {
      seenCalls.push({ modelRef: opts.modelRef, explicitModel: opts.explicitModel });
      if (seenCalls.length === 1) {
        throw Object.assign(new Error('temporary upstream 503'), { status: 503 });
      }
      return { text: 'recovered', provider: 'openai', model: 'gpt-4.1', durationMs: 5 };
    },
  };
  const out = await clientCall(fakeAi, { prompt: 'hello', modelRef: 'openai:gpt-4.1', explicitModel: true });
  assert.equal(out.text, 'recovered');
  assert.equal(seenCalls.length, 2);
  assert.deepEqual(seenCalls[0], { modelRef: 'openai:gpt-4.1', explicitModel: true });
  assert.deepEqual(seenCalls[1], { modelRef: 'openai:gpt-4.1', explicitModel: true });

  const { hub, dir } = makeTempHub();
  try {
    hub.upsertConnection({
      id: 'cf-conn',
      provider: 'cloudflare',
      accountId: 'acc-987654321',
      apiKey: 'cf-secret-token',
      status: 'READY',
      models: [{ id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', verified: true }],
    });
    const st = hub.state();
    const cf = st.connections.find((c) => c.id === 'cf-conn');
    assert.equal(cf.accountId, 'acc-987654321');
    assert.equal(cf.baseUrl, 'https://api.cloudflare.com/client/v4/accounts/acc-987654321/ai/v1');
    const adapter = hub.adapter(cf);
    assert.equal(adapter.baseUrl, 'https://api.cloudflare.com/client/v4/accounts/acc-987654321/ai/v1');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

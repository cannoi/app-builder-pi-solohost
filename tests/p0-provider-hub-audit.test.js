import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { catalogEntry, providerFallbackModels } from '../src/ai/hub/catalog.js';
import { getProviderDefinition, resolveProviderIdAlias } from '../src/shared/ai/providerDefinitions.js';
import { OpenAICompatProvider } from '../src/ai/hub/openai-compat.js';
import { GeminiProvider } from '../src/ai/providers/gemini.js';
import { DeepSeekProvider } from '../src/ai/providers/deepseek.js';

function makeTempHub(connections = [], extraRouting = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-p0-audit-'));
  const settings = new Map();
  settings.set('aiHub', {
    mode: 'SELECTED',
    routingMode: 'AUTO',
    autoTier: 'medium',
    allowPaidFallback: true,
    freeOnly: false,
    providerFreeMode: {},
    preferredProvider: '',
    preferredModel: '',
    preferredModels: [],
    connections,
    ...extraRouting,
  });
  const db = {
    setting(k, fb = null) { return settings.has(k) ? settings.get(k) : fb; },
    setSetting(k, v) { settings.set(k, v); },
    all() { return []; },
  };
  const cfg = { dataDir: dir, ai: {} };
  const hub = new AIProviderHub({ cfg, db, log: { info() {}, warn() {}, error() {}, debug() {} } });
  for (const c of connections) {
    if (c.credentialRef) hub.vault.set(c.credentialRef, `test-secret-${c.id}`);
  }
  return { hub, dir };
}

test('OpenRouter /key 401 rejects with INVALID_CREDENTIAL when no model verifies', async () => {
  const { hub, dir } = makeTempHub();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.endsWith('/key')) {
      assert.equal(opts?.headers?.['HTTP-Referer'], 'https://github.com/cannoi/app-builder-pi-solohost');
      assert.equal(opts?.headers?.['X-Title'], 'App Builder Pi SoloHost');
      return new Response(JSON.stringify({ error: { message: 'No auth credentials found', code: 401 } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'openrouter/free' }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: { message: 'No auth credentials found', code: 401 } }), { status: 401 });
  };
  try {
    await assert.rejects(
      () => hub.testConnection({ provider: 'openrouter', apiKey: 'sk-or-v1-bad-0000' }),
      (err) => err?.classify?.code === 'INVALID_CREDENTIAL',
    );
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OpenRouter 450+ model discovery preserves openrouter/free and :free models under 400-cap', async () => {
  const { hub, dir } = makeTempHub();
  const origFetch = globalThis.fetch;
  const manyPaid = Array.from({ length: 440 }, (_, i) => ({
    id: `vendor-${i}/claude-sonnet-4-${i}`,
    name: `Paid ${i}`,
    context_length: 128000,
    pricing: { prompt: '0.000003', completion: '0.000015' },
  }));
  const freeModels = [
    { id: 'openrouter/free', name: 'Free Router', pricing: { prompt: '0', completion: '0' } },
    { id: 'google/gemma-3-27b-it:free', name: 'Gemma 3 Free', pricing: { prompt: '0', completion: '0' } },
    { id: 'meta-llama/llama-3.3-70b-instruct:free', name: 'Llama 3.3 Free', pricing: { prompt: '0', completion: '0' } },
  ];
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/key')) {
      return new Response(JSON.stringify({ data: { is_provisioning_key: false, is_free_tier: true } }), { status: 200 });
    }
    if (u.endsWith('/models')) {
      return new Response(JSON.stringify({ data: [...manyPaid, ...freeModels] }), { status: 200 });
    }
    if (u.endsWith('/chat/completions')) {
      return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  try {
    const res = await hub.testConnection({ provider: 'openrouter', apiKey: 'sk-or-v1-test-1234' });
    assert.equal(res.ok, true);
    assert.equal(res.models.length, 400);
    const ids = new Set(res.models.map((m) => m.id));
    assert.ok(ids.has('openrouter/free'), 'openrouter/free must not be sliced off by 400 cap');
    assert.ok(ids.has('google/gemma-3-27b-it:free'), ':free model must not be sliced off by 400 cap');
    assert.ok(ids.has('meta-llama/llama-3.3-70b-instruct:free'), 'free 70b model must not be sliced off by 400 cap');
    assert.equal(res.healthState, 'HEALTHY');
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('testConnection rejects instead of returning fake CONNECTED when discovery fails and probes return 404/network error', async () => {
  const { hub, dir } = makeTempHub();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{"error":{"message":"Not Found"}}', { status: 404, headers: { 'content-type': 'application/json' } });
  try {
    await assert.rejects(
      () => hub.testConnection({ provider: 'custom', apiKey: 'sk-test-1234', baseUrl: 'https://example.invalid/v1' }),
      (err) => /not found|unavailable|404|endpoint/i.test(String(err?.message || '')),
    );
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('All 16+ providers have aligned schema definitions, aliases, and usable fallback models', () => {
  const required = [
    'gemini', 'openrouter', 'deepseek', 'openai', 'anthropic', 'groq',
    'mistral', 'xai', 'together', 'fireworks', 'cerebras', 'perplexity',
    'nvidia-nim', 'cohere', 'qwen', 'sambanova', 'cloudflare-workers-ai',
    'ollama', 'lmstudio', 'custom',
  ];
  for (const id of required) {
    const def = getProviderDefinition(id);
    assert.ok(def, `Missing provider definition for ${id}`);
    const entry = catalogEntry(id);
    assert.ok(entry, `Missing catalog entry for ${id}`);
    if (id !== 'custom') {
      const fbs = providerFallbackModels(id, entry);
      assert.ok(fbs.length > 0, `Missing fallbackModels for ${id}`);
    }
  }
  assert.equal(resolveProviderIdAlias('nvidia'), 'nvidia-nim');
  assert.equal(resolveProviderIdAlias('lm-studio'), 'lmstudio');
  assert.equal(resolveProviderIdAlias('pplx'), 'perplexity');
  assert.equal(resolveProviderIdAlias('dashscope'), 'qwen');

  const { hub, dir } = makeTempHub([
    { id: 'c-nv', provider: 'nvidia-nim', credentialRef: 'r1', status: 'READY', models: [] },
    { id: 'c-ms', provider: 'mistral', credentialRef: 'r2', status: 'READY', models: [] },
    { id: 'c-tg', provider: 'together', credentialRef: 'r3', status: 'READY', models: [] },
    { id: 'c-qw', provider: 'qwen', credentialRef: 'r4', status: 'READY', models: [] },
  ]);
  try {
    const picks = hub.candidates('USER_CHAT', '', { includeFallbacks: true });
    for (const p of ['nvidia-nim', 'mistral', 'together', 'qwen']) {
      assert.ok(picks.some((x) => x.conn.provider === p), `Expected fallback candidate for ${p}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OpenAICompatProvider.stream() strips unsupported stream_options on HTTP 400 and streams cleanly', async () => {
  const origFetch = globalThis.fetch;
  const payloads = [];
  globalThis.fetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    payloads.push(body);
    if (payloads.length === 1) {
      return new Response(JSON.stringify({ error: { message: 'Unknown parameter: stream_options' } }), { status: 400 });
    }
    const sse = [
      'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"world"},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  try {
    const client = new OpenAICompatProvider({ id: 'custom', name: 'Compat', apiKey: 'k', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' });
    const chunks = [];
    for await (const ch of client.stream({
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello!' },
        { role: 'user', content: 'Say hi' },
      ],
    })) {
      chunks.push(ch);
    }
    assert.equal(payloads.length, 2);
    assert.ok(payloads[0].stream_options);
    assert.equal(payloads[1].stream_options, undefined);
    assert.equal(payloads[1].messages.length, 3);
    assert.equal(chunks.filter((c) => c.type === 'text').map((c) => c.delta).join(''), 'Hello world');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('GeminiProvider and DeepSeekProvider preserve multi-turn messages in complete() and stream()', async () => {
  const origFetch = globalThis.fetch;
  const seenUrls = [];
  const seenBodies = [];
  globalThis.fetch = async (url, opts) => {
    seenUrls.push(String(url));
    const body = opts?.body ? JSON.parse(opts.body) : null;
    seenBodies.push(body);
    if (String(url).includes('generativelanguage.googleapis.com') && String(url).includes(':streamGenerateContent')) {
      const sse = 'data: {"candidates":[{"content":{"parts":[{"text":"Gemini stream ok"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":3,"totalTokenCount":8}}\n\n';
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (String(url).includes('generativelanguage.googleapis.com')) {
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Gemini ok' }] }, finishReason: 'STOP' }] }), { status: 200 });
    }
    if (String(url).includes('api.deepseek.com') && body?.stream) {
      const sse = 'data: {"choices":[{"delta":{"content":"DeepSeek stream ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'DeepSeek ok' }, finish_reason: 'stop' }] }), { status: 200 });
  };
  try {
    const history = [
      { role: 'user', content: 'First question' },
      { role: 'assistant', content: 'First answer' },
      { role: 'user', content: 'Follow up' },
    ];
    const gem = new GeminiProvider({ apiKey: 'AIza-test-1234', model: 'gemini-2.5-flash' });
    const gComp = await gem.complete({ messages: history, system: 'Sys' });
    assert.equal(gComp.text, 'Gemini ok');
    assert.equal(seenBodies[0].contents.length, 3);
    assert.equal(seenBodies[0].contents[1].role, 'model');

    let gStreamText = '';
    for await (const ch of gem.stream({ messages: history, system: 'Sys' })) {
      if (ch.type === 'text') gStreamText += ch.delta;
    }
    assert.equal(gStreamText, 'Gemini stream ok');

    const ds = new DeepSeekProvider({ apiKey: 'sk-ds-test-1234', model: 'deepseek-chat' });
    const dComp = await ds.complete({ messages: history, model: 'deepseek-reasoner' });
    assert.equal(dComp.text, 'DeepSeek ok');
    assert.equal(seenBodies[2].messages.length, 4);
    assert.equal(seenBodies[2].messages[0].role, 'system');
    assert.equal(seenBodies[2].messages[2].role, 'assistant');

    let dStreamText = '';
    for await (const ch of ds.stream({ messages: history })) {
      if (ch.type === 'text') dStreamText += ch.delta;
    }
    assert.equal(dStreamText, 'DeepSeek stream ok');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('AnthropicAdapter supports configurable baseUrl, multi-turn messages, and native SSE stream()', async () => {
  const { hub, dir } = makeTempHub([
    { id: 'ant-1', provider: 'anthropic', credentialRef: 'ant-ref', baseUrl: 'https://proxy.anthropic.example/v1', models: [{ id: 'claude-sonnet-4-20250514', verified: true }] },
  ]);
  const origFetch = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, opts) => {
    assert.ok(String(url).startsWith('https://proxy.anthropic.example/v1/messages'));
    bodies.push(JSON.parse(opts.body));
    const sse = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":7}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Claude streamed"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  try {
    const adapter = hub.adapter(hub.state().connections[0]);
    let text = '';
    let tokens = 0;
    for await (const ch of adapter.stream({
      system: 'Be crisp',
      messages: [
        { role: 'user', content: 'Turn 1' },
        { role: 'assistant', content: 'Reply 1' },
        { role: 'user', content: 'Turn 2' },
      ],
    })) {
      if (ch.type === 'text') text += ch.delta;
      if (ch.type === 'usage') tokens = ch.usage.total_tokens;
    }
    assert.equal(text, 'Claude streamed');
    assert.equal(tokens, 11);
    assert.equal(bodies[0].system, 'Be crisp');
    assert.equal(bodies[0].messages.length, 3);
    assert.equal(bodies[0].stream, true);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

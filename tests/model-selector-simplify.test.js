import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AIProviderHub } from '../src/ai/hub/hub.js';
import { AIGateway } from '../src/ai/gateway.js';
import { collectFreePool, rankFreeModels } from '../src/ai/hub/routing/free-pool.js';
import { routeCandidates } from '../src/ai/hub/routing/index.js';

function makeTempHub(connections = []) {
  const store = new Map();
  const db = {
    setting(k, def = null) { return store.has(k) ? structuredClone(store.get(k)) : def; },
    setSetting(k, v) { store.set(k, structuredClone(v)); },
    all() { return []; },
    run() {},
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-msel-'));
  const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db, log: { info() {}, warn() {}, error() {} } });
  const prepared = connections.map((c) => {
    const ref = c.credentialRef || c.id;
    if (c.apiKey) hub.vault.set(ref, c.apiKey);
    const { apiKey: _unused, ...rest } = c;
    return { ...rest, credentialRef: ref };
  });
  const st = hub.state();
  st.connections = prepared;
  hub.save(st);
  return { hub, db, dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function makeMockAdapter(provider, handler) {
  return {
    provider,
    async complete(opts) {
      return handler({ ...opts, method: 'complete' });
    },
    async *stream(opts) {
      const res = await handler({ ...opts, method: 'stream' });
      if (res?.text) yield { type: 'delta', text: res.text };
      yield { type: 'done', result: res };
    },
  };
}

function sampleConnections() {
  return [
    {
      id: 'c-gemini',
      provider: 'gemini',
      name: 'Google Gemini',
      apiKey: 'g-test-key',
      status: 'VERIFIED',
      models: [
        { id: 'gemini-2.5-pro', verified: true, tools: true, isFree: false },
        { id: 'gemini-2.5-flash', verified: true, tools: true, isFree: true },
        { id: 'gemini-2.0-flash-lite', verified: true, tools: false, isFree: true },
      ],
    },
    {
      id: 'c-groq',
      provider: 'groq',
      name: 'Groq',
      apiKey: 'gr-test-key',
      status: 'VERIFIED',
      models: [
        { id: 'llama-3.3-70b-versatile', verified: true, tools: true, isFree: true },
      ],
    },
    {
      id: 'c-openrouter',
      provider: 'openrouter',
      name: 'OpenRouter',
      apiKey: 'or-test-key',
      status: 'VERIFIED',
      models: [
        { id: 'anthropic/claude-sonnet-4', verified: true, tools: true, isFree: false },
        { id: 'qwen/qwen3-coder:free', verified: true, tools: true, isFree: true },
        { id: 'meta-llama/no-tools-model:free', verified: true, tools: false, isFree: true },
      ],
    },
  ];
}

test('1. AUTO (All Providers): exposes 2-mode state, maps legacy routing modes to AUTO, and allows failover across providers', async () => {
  const { hub, cleanup } = makeTempHub(sampleConnections());
  try {
    hub.setRouting({ routingMode: 'COST_AWARE' });
    assert.equal(hub.publicState().routingMode, 'AUTO');
    assert.equal(hub.publicState().activeMode, 'auto');
    assert.equal(hub.publicState().allowCrossProvider, false);
    assert.equal(hub.publicState().strictProvider, true);

    hub.setRouting({ routingMode: 'QUALITY_AWARE' });
    assert.equal(hub.publicState().routingMode, 'AUTO');

    hub.setRouting({ mode: 'auto', preferredProvider: '', allowPaidFallback: true });
    const calls = [];
    hub.adapter = (conn) => makeMockAdapter(conn.provider, async ({ model }) => {
      calls.push(`${conn.provider}:${model}`);
      if (conn.provider === 'gemini') {
        const err = new Error('quota exceeded');
        err.status = 429;
        throw err;
      }
      return { text: 'ok-from-failover', provider: conn.provider, model };
    });

    const out = await hub.execute({ prompt: 'hi', task: 'CODING', tools: [{ name: 'read_file' }], requireTools: true });
    assert.equal(out.text, 'ok-from-failover');
    assert.ok(calls.some((c) => c.startsWith('gemini:')), 'should attempt Gemini');
    assert.ok(calls.some((c) => !c.startsWith('gemini:')), 'should failover to another provider when scope is all providers');
    assert.equal(hub.publicState().lastRoute?.model, out.model);
  } finally {
    cleanup();
  }
});

test('2. AUTO (Single Provider Scope): never crosses providers when allowCrossProvider=false, even on 429/error in execute, stream, and AIGateway', async () => {
  const { hub, db, cleanup } = makeTempHub(sampleConnections());
  try {
    hub.setRouting({
      mode: 'auto',
      preferredProvider: 'gemini',
      allowCrossProvider: false,
      allowPaidFallback: false,
    });
    assert.equal(hub.publicState().strictProvider, true);
    assert.equal(hub.publicState().allowCrossProvider, false);

    const cands = hub.candidates('CODING', '', { requireTools: true });
    assert.ok(cands.length > 0);
    assert.ok(cands.every((c) => c.conn.provider === 'gemini'), `unexpected non-gemini candidates: ${cands.map((c) => c.conn.provider)}`);

    const called = [];
    hub.adapter = (conn) => makeMockAdapter(conn.provider, async ({ model, method }) => {
      called.push(`${method}:${conn.provider}:${model}`);
      const err = new Error('Rate limit reached');
      err.status = 429;
      throw err;
    });

    await assert.rejects(() => hub.execute({ prompt: 'hello', task: 'CODING' }));
    assert.ok(called.length > 0);
    assert.ok(called.every((x) => x.includes(':gemini:')), `execute crossed provider: ${called.join(', ')}`);

    called.length = 0;
    await assert.rejects(async () => {
      for await (const _chunk of hub.stream({ prompt: 'hello', task: 'CODING' })) {
        // consume stream
      }
    });
    assert.ok(called.length > 0);
    assert.ok(called.every((x) => x.includes(':gemini:')), `stream crossed provider: ${called.join(', ')}`);

    // AIGateway legacySafetyNet must also respect preferredProvider & !allowCrossProvider
    const gw = new AIGateway({
      cfg: { ai: { provider: 'deepseek', deepseekKey: 'ds-legacy-key', geminiKey: 'gm-legacy-key' } },
      db,
      log: { info() {}, warn() {}, error() {} },
    });
    gw.hub = hub;
    called.length = 0;
    gw.deepseek = makeMockAdapter('deepseek', async () => {
      called.push('legacy-deepseek');
      return { text: 'should-not-happen' };
    });
    gw.deepseek.apiKey = 'ds-legacy-key';
    gw.gemini = makeMockAdapter('gemini', async () => {
      called.push('legacy-gemini');
      return { text: 'should-not-happen' };
    });
    gw.gemini.apiKey = 'gm-legacy-key';
    await assert.rejects(() => gw.complete({ prompt: 'hello', task: 'USER_CHAT' }));
    assert.equal(called.includes('legacy-deepseek'), false, 'gateway safety net must not silently cross out of locked provider');
  } finally {
    cleanup();
  }
});

test('3. AUTO (Single Provider Scope + allowCrossProvider=true): fails over to another connected provider when opted in', async () => {
  const { hub, cleanup } = makeTempHub(sampleConnections());
  try {
    hub.setRouting({
      mode: 'auto',
      preferredProvider: 'gemini',
      allowCrossProvider: true,
      allowPaidFallback: true,
    });
    const calls = [];
    hub.adapter = (conn) => makeMockAdapter(conn.provider, async ({ model }) => {
      calls.push(`${conn.provider}:${model}`);
      if (conn.provider === 'gemini') {
        const err = new Error('quota exhausted');
        err.status = 429;
        throw err;
      }
      return { text: 'rescued-by-other-provider', provider: conn.provider, model };
    });
    const res = await hub.execute({ prompt: 'hello', task: 'CODING' });
    assert.equal(res.text, 'rescued-by-other-provider');
    assert.equal(calls[0].startsWith('gemini:'), true, 'should try preferredProvider first');
    assert.notEqual(res.provider, 'gemini');
  } finally {
    cleanup();
  }
});

test('4. Per-provider Free Optimization: excludes paid models (Gemini Pro / OpenRouter paid), prioritizes tool-calling free models, never falls back to paid', async () => {
  const { hub, cleanup } = makeTempHub(sampleConnections());
  try {
    // Test free-pool ranking boosts tool-calling & filters non-tool when requireTools=true
    const samplePicks = [
      { conn: { id: 'co', provider: 'openrouter' }, model: 'meta-llama/no-tools-model:free', isFree: true, tools: false },
      { conn: { id: 'co', provider: 'openrouter' }, model: 'qwen/qwen3-coder:free', isFree: true, tools: true },
      { conn: { id: 'co', provider: 'openrouter' }, model: 'anthropic/claude-sonnet-4', isFree: false, tools: true },
    ];
    const pool = collectFreePool(samplePicks, { requireTools: true });
    assert.ok(pool.every((p) => !String(p.model).includes('claude-sonnet-4')));
    assert.ok(pool.every((p) => !String(p.model).includes('no-tools-model')));
    const ranked = rankFreeModels(pool, { requireTools: true });
    assert.equal(ranked[0].model, 'qwen/qwen3-coder:free');

    // Hub per-provider free optimization for Gemini
    hub.setRouting({
      mode: 'auto',
      preferredProvider: 'gemini',
      setProviderFreeMode: { provider: 'gemini', enabled: true },
      allowCrossProvider: false,
      autoTier: 'max', // even with max tier, free optimization must NEVER choose paid Pro!
    });
    const gemCands = hub.candidates('CODING', '', { requireTools: true });
    assert.ok(gemCands.length > 0);
    assert.ok(gemCands.every((c) => c.model !== 'gemini-2.5-pro'), `paid gemini-2.5-pro leaked into free-optimized Gemini: ${gemCands.map((c) => c.model)}`);

    const streamModels = [];
    hub.adapter = (conn) => makeMockAdapter(conn.provider, async ({ model }) => {
      streamModels.push(`${conn.provider}:${model}`);
      const err = new Error('rate limited');
      err.status = 429;
      throw err;
    });
    await assert.rejects(async () => {
      for await (const _chunk of hub.stream({ prompt: 'build app', task: 'CODING', tools: [{ name: 'write_file' }], requireTools: true })) {
        // consume stream
      }
    });
    assert.ok(streamModels.length > 0);
    assert.ok(streamModels.every((m) => !m.includes('gemini-2.5-pro')), `stream fell back to paid model: ${streamModels.join(', ')}`);

    // Hub per-provider free optimization for OpenRouter
    hub.setRouting({
      mode: 'auto',
      preferredProvider: 'openrouter',
      setProviderFreeMode: { provider: 'openrouter', enabled: true },
      allowCrossProvider: false,
    });
    const orCands = hub.candidates('CODING', '', { requireTools: true });
    assert.ok(orCands.length > 0);
    assert.ok(orCands.every((c) => !String(c.model).includes('claude-sonnet-4')), 'paid OpenRouter model must be excluded');
    assert.equal(orCands[0].model, 'qwen/qwen3-coder:free');

    // routeCandidates respects providerFreeMode directly
    const routed = routeCandidates(samplePicks, {
      preferredProvider: 'openrouter',
      allowCrossProvider: false,
      providerFreeMode: { openrouter: true },
      requireTools: true,
    });
    assert.equal(routed.length, 1);
    assert.equal(routed[0].model, 'qwen/qwen3-coder:free');
  } finally {
    cleanup();
  }
});

test('5. Select Model (MANUAL lock): executes exact chosen provider & model and stops safely with AI_LOCKED_MODEL_* on failure', async () => {
  const { hub, cleanup } = makeTempHub(sampleConnections());
  try {
    hub.setRouting({
      mode: 'manual',
      preferredProvider: 'groq',
      preferredModel: 'groq:llama-3.3-70b-versatile',
      preferredModels: ['groq:llama-3.3-70b-versatile'],
      lockPreferredModel: true,
    });
    const pub = hub.publicState();
    assert.equal(pub.activeMode, 'manual');
    assert.equal(pub.routingMode, 'MANUAL');
    assert.equal(pub.lockPreferredModel, true);

    const calls = [];
    hub.adapter = (conn) => makeMockAdapter(conn.provider, async ({ model }) => {
      calls.push(`${conn.provider}:${model}`);
      return { text: 'exact-locked-ok', provider: conn.provider, model };
    });
    const ok = await hub.execute({ prompt: 'test', task: 'CODING' });
    assert.equal(ok.text, 'exact-locked-ok');
    assert.deepEqual(calls, ['groq:llama-3.3-70b-versatile']);
    assert.equal(hub.publicState().lastRoute?.provider, 'groq');
    assert.equal(hub.publicState().lastRoute?.model, 'llama-3.3-70b-versatile');

    // On error, no fallback is attempted
    calls.length = 0;
    hub.adapter = (conn) => makeMockAdapter(conn.provider, async ({ model }) => {
      calls.push(`${conn.provider}:${model}`);
      const err = new Error('quota exhausted');
      err.status = 429;
      throw err;
    });
    await assert.rejects(
      () => hub.execute({ prompt: 'test', task: 'CODING' }),
      (err) => err.code === 'AI_LOCKED_MODEL_EXHAUSTED' || err.code === 'AI_LOCKED_MODEL_FAILED',
    );
    assert.deepEqual(calls, ['groq:llama-3.3-70b-versatile'], 'manual lock must never call any fallback model');
  } finally {
    cleanup();
  }
});

test('6. UI, Provider Center, AI Panel sync & 14-locale contracts', () => {
  const html = fs.readFileSync(path.join(process.cwd(), 'public/index.html'), 'utf8');
  assert.match(html, /id="aiModeAuto"/);
  assert.match(html, /id="aiModeManual"/);
  assert.doesNotMatch(html, /id="aiModeFree"/, 'old 3rd Free tab must be removed');
  assert.match(html, /id="aiModelConnDot"/);
  assert.match(html, /id="aiActiveSummary"/);
  assert.match(html, /id="aiAutoProviderSelect"/);
  assert.match(html, /id="aiFreeOptimizeCheck"/);
  assert.match(html, /id="aiAllowCrossProviderCheck"/);
  assert.match(html, /id="aiManualProviderSelect"/);
  assert.ok(html.indexOf('id="aiAutoTierSelect"') < html.indexOf('id="aiModelList"'));

  const pc = fs.readFileSync(path.join(process.cwd(), 'public/provider-center.js'), 'utf8');
  assert.match(pc, /id="pcPreferredProvider"/);
  assert.match(pc, /id="pcAllowCrossProvider"/);
  assert.match(pc, /data-pc-free-prov/);
  assert.doesNotMatch(pc, /COST_AWARE|QUALITY_AWARE/);
  assert.doesNotMatch(pc, /id="pcAllowPaid"|id="pcAllowTrain"/);
  assert.match(pc, /paf:hub-updated/);

  const appJs = fs.readFileSync(path.join(process.cwd(), 'public/app.js'), 'utf8');
  assert.match(appJs, /paf:hub-updated/);
  assert.match(appJs, /setAutoProviderScope/);
  assert.match(appJs, /toggleProviderFreeOptimize/);
  assert.match(appJs, /toggleAllowCrossProvider/);
  assert.doesNotMatch(appJs, /renderFreeProviderList|buildFreeProviders|selectFreeProvider/);

  const aiPanel = fs.readFileSync(path.join(process.cwd(), 'public/ai-panel.js'), 'utf8');
  assert.match(aiPanel, /paf:hub-updated/);

  const localeDir = path.join(process.cwd(), 'public/locales');
  const files = fs.readdirSync(localeDir).filter((f) => f.endsWith('.json')).sort();
  assert.equal(files.length, 14);
  const required = [
    'ai.mode.autoTitle', 'ai.mode.autoDesc', 'ai.mode.manualTitle', 'ai.mode.manualDesc',
    'ai.mode.explainAuto', 'ai.mode.explainManual', 'ai.autoProviderLabel', 'ai.allProvidersOpt',
    'ai.allProvidersFilter', 'ai.freeOptimizeTitle', 'ai.freeOptimizeHint', 'ai.freeShortTag',
    'ai.advancedRouting', 'ai.allowCrossProvider', 'ai.toolsSupported',
    'ai.connConnected', 'ai.connDegraded', 'ai.connOffline',
  ];
  for (const file of files) {
    const data = JSON.parse(fs.readFileSync(path.join(localeDir, file), 'utf8'));
    for (const k of required) {
      assert.equal(typeof data[k], 'string', `${file} missing ${k}`);
      assert.ok(data[k].trim().length > 0, `${file} empty ${k}`);
    }
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildInterleavedRankedModels } from '../src/ai/hub/model-strength.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { classifyError } from '../src/ai/client.js';
import { formatLockedModelMessage } from '../src/shared/everyday-copy.js';
import { isProviderInfraCode } from '../src/panel/provider-failure.js';

function makeTempHub(connections, extraRouting = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-v1425-'));
  const store = {
    aiHub: {
      mode: 'SELECTED',
      routingMode: extraRouting.routingMode || 'AUTO',
      allowPaidFallback: true,
      freeOnly: false,
      lockPreferredModel: Boolean(extraRouting.lockPreferredModel),
      preferredProvider: extraRouting.preferredProvider || '',
      preferredModel: extraRouting.preferredModel || '',
      preferredModels: extraRouting.preferredModels || (extraRouting.preferredModel ? [extraRouting.preferredModel] : []),
      connections,
    },
  };
  const db = {
    setting(k, def = null) { return k in store ? store[k] : def; },
    setSetting(k, v) { store[k] = v; },
  };
  const cfg = { dataDir: dir, ai: { minCallGapMs: 0, geminiKey: '', deepseekKey: '' } };
  const log = { info() {}, warn() {}, error() {} };
  const hub = new AIProviderHub({ cfg, db, log });
  hub.pacer.waitTurn = async () => {};
  hub.pacer.noteSuccess = () => {};
  hub.pacer.noteRateLimit = () => {};
  return { hub, store, dir };
}

test('buildInterleavedRankedModels sorts S -> A -> B -> C and interleaves providers within each tier', () => {
  const conns = [
    {
      id: 'c1',
      provider: 'gemini',
      name: 'Gemini',
      status: 'VERIFIED',
      models: [
        { id: 'gemini-2.5-pro', verified: true },
        { id: 'gemini-2.5-flash', verified: true },
        { id: 'gemini-2.5-flash-lite', verified: true },
      ],
    },
    {
      id: 'c2',
      provider: 'openai',
      name: 'OpenAI',
      status: 'VERIFIED',
      models: [
        { id: 'gpt-5', verified: true },
        { id: 'gpt-4.1', verified: true },
        { id: 'gpt-4.1-mini', verified: true },
      ],
    },
    {
      id: 'c3',
      provider: 'anthropic',
      name: 'Anthropic',
      status: 'VERIFIED',
      models: [
        { id: 'claude-sonnet-4', verified: true },
        { id: 'claude-3.5-sonnet', verified: true },
      ],
    },
    {
      id: 'c4',
      provider: 'bad',
      name: 'Invalid',
      status: 'INVALID',
      models: [{ id: 'gpt-5', verified: false }],
    },
  ];
  const list = buildInterleavedRankedModels(conns);
  // Invalid connection excluded
  assert.equal(list.some((m) => m.provider === 'bad'), false);
  // Tier order strictly non-increasing
  const ranks = list.map((m) => m.tierRank);
  for (let i = 1; i < ranks.length; i += 1) {
    assert.ok(ranks[i] <= ranks[i - 1], `Tier out of order at ${i}: ${list.map((x) => `${x.tier}:${x.ref}`).join(', ')}`);
  }
  // Tier S contains 3 distinct providers interleaved at the very top
  const top3Providers = list.slice(0, 3).map((m) => m.provider);
  assert.equal(new Set(top3Providers).size, 3);
  assert.deepEqual(list.slice(0, 3).map((m) => m.tier), ['S', 'S', 'S']);
  // Tier A contains 3 distinct providers interleaved
  const tierA = list.filter((m) => m.tier === 'A');
  assert.equal(new Set(tierA.map((m) => m.provider)).size, 3);
  // Tier C is last
  assert.equal(list[list.length - 1].tier, 'C');
});

test('AIHub.execute with lockPreferredModel=true uses ONLY locked model and stops with zero fallback on quota/rate/auth/unavailable', async () => {
  const cases = [
    { name: 'quota', err: Object.assign(new Error('HTTP 402 insufficient balance'), { status: 402 }), wantCode: 'AI_LOCKED_MODEL_EXHAUSTED' },
    { name: 'rate', err: Object.assign(new Error('HTTP 429 rate limit exceeded'), { status: 429 }), wantCode: 'AI_LOCKED_MODEL_EXHAUSTED' },
    { name: 'auth', err: Object.assign(new Error('HTTP 401 invalid api key'), { status: 401 }), wantCode: 'AI_LOCKED_MODEL_FAILED' },
    { name: 'unavail', err: Object.assign(new Error('HTTP 404 model not found'), { status: 404 }), wantCode: 'AI_LOCKED_MODEL_FAILED' },
  ];

  for (const tc of cases) {
    const called = [];
    const { hub, dir } = makeTempHub([
      {
        id: 'gemini',
        provider: 'gemini',
        name: 'Gemini',
        status: 'VERIFIED',
        credentialRef: 'gem-ref',
        models: [
          { id: 'gemini-2.5-pro', verified: true },
          { id: 'gemini-2.5-flash', verified: true },
        ],
      },
      {
        id: 'openai',
        provider: 'openai',
        name: 'OpenAI',
        status: 'VERIFIED',
        credentialRef: 'oai-ref',
        models: [
          { id: 'gpt-5', verified: true },
        ],
      },
    ], {
      routingMode: 'MANUAL',
      lockPreferredModel: true,
      preferredProvider: 'gemini',
      preferredModel: 'gemini:gemini-2.5-pro',
    });
    hub.vault.set('gem-ref', 'test-gem-key-123');
    hub.vault.set('oai-ref', 'test-oai-key-456');
    hub.adapter = (conn) => ({
      async complete({ model }) {
        called.push(`${conn.provider}:${model}`);
        if (conn.provider === 'gemini' && model === 'gemini-2.5-pro') throw tc.err;
        return { text: 'FALLBACK_SHOULD_NOT_HAPPEN', provider: conn.provider, model, durationMs: 10, tokens: 5 };
      },
    });
    hub.discover = async () => {
      throw new Error('discover must not be called for locked model');
    };

    let caught = null;
    try {
      await hub.execute({ task: 'USER_CHAT', prompt: 'hello' });
    } catch (e) {
      caught = e;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    assert.ok(caught, `case=${tc.name}: expected error`);
    assert.equal(caught.code, tc.wantCode, `case=${tc.name}: code mismatch`);
    assert.equal(caught.noFallback, true, `case=${tc.name}: expected noFallback=true`);
    assert.equal(caught.lockedModel, 'gemini:gemini-2.5-pro', `case=${tc.name}: lockedModel mismatch`);
    assert.deepEqual(called, ['gemini:gemini-2.5-pro'], `case=${tc.name}: must NEVER call any backup model or provider`);
  }
});

test('AIHub.execute in Auto mode (lockPreferredModel=false) still fails over across providers', async () => {
  const called = [];
  const { hub, dir } = makeTempHub([
    {
      id: 'gemini',
      provider: 'gemini',
      name: 'Gemini',
      status: 'VERIFIED',
      credentialRef: 'gem-ref',
      models: [{ id: 'gemini-2.5-pro', verified: true }],
    },
    {
      id: 'openai',
      provider: 'openai',
      name: 'OpenAI',
      status: 'VERIFIED',
      credentialRef: 'oai-ref',
      models: [{ id: 'gpt-5', verified: true }],
    },
  ], {
    routingMode: 'AUTO',
    lockPreferredModel: false,
    preferredProvider: '',
    preferredModel: '',
  });
  hub.vault.set('gem-ref', 'test-gem-key-123');
  hub.vault.set('oai-ref', 'test-oai-key-456');
  hub.adapter = (conn) => ({
    async complete({ model }) {
      called.push(`${conn.provider}:${model}`);
      if (conn.provider === 'gemini') {
        throw Object.assign(new Error('HTTP 429 rate limit exceeded'), { status: 429 });
      }
      return { text: 'OK_FROM_BACKUP', provider: conn.provider, model, durationMs: 10, tokens: 5 };
    },
  });

  try {
    const res = await hub.execute({ task: 'USER_CHAT', prompt: 'hello' });
    assert.equal(res.text, 'OK_FROM_BACKUP');
    assert.ok(called.length >= 2, `expected failover call, got ${called.join(',')}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('publicState exposes availableModels strictly from connected keys', () => {
  const { hub, dir } = makeTempHub([
    {
      id: 'gemini',
      provider: 'gemini',
      name: 'Gemini',
      status: 'VERIFIED',
      credentialRef: 'gem-ref',
      models: [{ id: 'gemini-2.5-pro', verified: true }],
    },
    {
      id: 'openai',
      provider: 'openai',
      name: 'OpenAI',
      status: 'UNVERIFIED',
      credentialRef: '',
      models: [{ id: 'gpt-5', verified: false }],
    },
  ]);
  hub.vault.set('gem-ref', 'test-gem-key-123');
  try {
    const pub = hub.publicState();
    assert.ok(Array.isArray(pub.availableModels));
    assert.equal(pub.availableModels.length, 1);
    assert.equal(pub.availableModels[0].ref, 'gemini:gemini-2.5-pro');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('client classifyError & provider-failure preserve AI_LOCKED_MODEL_* and format localized copy', () => {
  assert.equal(classifyError({ code: 'AI_LOCKED_MODEL_EXHAUSTED' }), 'AI_LOCKED_MODEL_EXHAUSTED');
  assert.equal(classifyError({ code: 'AI_LOCKED_MODEL_FAILED' }), 'AI_LOCKED_MODEL_FAILED');
  assert.equal(isProviderInfraCode('AI_LOCKED_MODEL_EXHAUSTED'), true);
  assert.equal(isProviderInfraCode('AI_LOCKED_MODEL_FAILED'), true);

  const errObj = { code: 'AI_LOCKED_MODEL_EXHAUSTED', reasonCode: 'QUOTA_EXHAUSTED', lockedModelName: 'gemini-2.5-pro', providerName: 'Gemini' };
  const vi = formatLockedModelMessage(errObj, 'vi');
  const en = formatLockedModelMessage(errObj, 'en');
  const id = formatLockedModelMessage(errObj, 'id');
  assert.match(vi, /gemini-2\.5-pro/);
  assert.match(vi, /KHÔNG tự chuyển/);
  assert.match(en, /No fallback model was used/i);
  assert.match(id, /TIDAK berpindah/);
});

test('all 14 locales include searchable model picker and locked-model error keys', () => {
  const required = [
    'ai.autoLabel',
    'ai.autoDesc',
    'ai.manageLabel',
    'ai.searchPlaceholder',
    'ai.noModelsMatch',
    'ai.noConnectedKeys',
    'ai.lockedBadge',
    'ai.tierS',
    'ai.tierA',
    'ai.tierB',
    'ai.tierC',
    'ai.statusVerified',
    'ai.statusReady',
    'ai.statusCooling',
    'ai.modelLockedNotice',
    'ai.modelAutoNotice',
    'ai.modelSwitchError',
    'ai.lockedQuotaStopped',
    'ai.lockedRateLimitStopped',
    'ai.lockedAuthStopped',
    'ai.lockedUnavailableStopped',
    'ai.lockedFailedStopped',
    'ai.lockedHintNext',
  ];
  const localeDir = path.join(process.cwd(), 'public', 'locales');
  const files = fs.readdirSync(localeDir).filter((f) => f.endsWith('.json')).sort();
  assert.equal(files.length, 14);
  for (const file of files) {
    const data = JSON.parse(fs.readFileSync(path.join(localeDir, file), 'utf8'));
    for (const key of required) {
      assert.ok(typeof data[key] === 'string' && data[key].trim().length > 0, `${file} missing ${key}`);
    }
    if (file !== 'en.json') {
      assert.notEqual(data['ai.lockedHintNext'], 'No fallback model was used. Pick another model or switch back to Auto to continue.', `${file} leaked English lockedHintNext`);
      assert.notEqual(data['ai.searchPlaceholder'], 'Search model or provider…', `${file} leaked English searchPlaceholder`);
    }
  }
});

test('UI wires #aiModelPicker, #aiModelSearch, and lockPreferredModel routing', () => {
  const html = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(process.cwd(), 'public', 'app.js'), 'utf8');
  assert.match(html, /id="aiModelPicker"/);
  assert.match(html, /id="aiModelBtn"/);
  assert.match(html, /id="aiModelSearch"/);
  assert.match(html, /id="aiModelList"/);
  assert.doesNotMatch(html, /<select id="aiSelect"/);
  assert.match(js, /lockPreferredModel:\s*true/);
  assert.match(js, /lockPreferredModel:\s*false/);
  assert.match(js, /formatLockedModelErrorUi/);
});
